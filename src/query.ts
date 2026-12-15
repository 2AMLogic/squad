import { constants as sqliteConstants, type DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { openRoomReadOnly, readRoom } from "./db.js";

export const DEFAULT_QUERY_LIMIT = 100;
export const MAX_QUERY_LIMIT = 1000;
export const DEFAULT_QUERY_BYTES = 65_536;
export const MIN_QUERY_BYTES = 64;
export const MAX_QUERY_BYTES = 1_048_576;

export const QUERY_USAGE =
  `usage: squad query "<SELECT ...>" [--limit N] [--offset N] [--max-bytes N] [--json] ` +
  `(run one read-only SELECT on a dedicated read-only connection with PRAGMA query_only = 1; ` +
  `rejects writes, ATTACH and multiple statements; default ${DEFAULT_QUERY_LIMIT} rows / max ${MAX_QUERY_LIMIT}, ` +
  `default ${DEFAULT_QUERY_BYTES} serialized bytes / max ${MAX_QUERY_BYTES}, deterministic --offset pagination with next_offset) | ` +
  `squad query --room <repo-path> "<SELECT ...>" [the same flags] ` +
  `(the same query against another repo's room, read-only; leading argument only, and only when that room's ` +
  `routing.json allows context reads from this one)`;

export type QueryValue = null | number | string;
export type QueryRow = Record<string, QueryValue>;
export type QueryTruncationReason = "rows" | "bytes";

export interface QueryOptions {
  limit?: number;
  offset?: number;
  maxBytes?: number;
}

export interface QueryResult {
  columns: string[];
  rows: QueryRow[];
  row_count: number;
  limit: number;
  offset: number;
  next_offset: number | null;
  truncated: boolean;
  truncated_by: QueryTruncationReason | null;
  bytes: number;
  max_bytes: number;
}

type TokenKind = "word" | "ident" | "string" | "blob" | "semi" | "lparen" | "rparen" | "comma" | "other";

interface SqlToken {
  kind: TokenKind;
  value: string;
  start: number;
  end: number;
}

const ATTACH_KEYWORDS = new Set(["ATTACH", "DETACH"]);
const WRITE_OR_ADMIN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "CREATE",
  "ALTER",
  "DROP",
  "VACUUM",
  "REINDEX",
  "ANALYZE",
  "PRAGMA",
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "EXPLAIN",
]);

const AUTHORIZER_READ_ONLY_PRAGMAS = new Set([
  "collation_list",
  "compile_options",
  "data_version",
  "database_list",
  "foreign_key_list",
  "function_list",
  "index_info",
  "index_list",
  "index_xinfo",
  "journal_mode",
  "module_list",
  "page_count",
  "page_size",
  "pragma_list",
  "query_only",
  "schema_version",
  "table_info",
  "table_list",
  "table_xinfo",
  "user_version",
]);

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      if (close === -1) throw new Error("squad query: unterminated block comment in SQL");
      i = close + 2;
      continue;
    }

    if ((ch === "x" || ch === "X") && sql[i + 1] === "'") {
      const start = i;
      i += 2;
      while (i < n && sql[i] !== "'") i++;
      if (i >= n) throw new Error("squad query: unterminated blob literal in SQL");
      i++;
      tokens.push({ kind: "blob", value: sql.slice(start, i), start, end: i });
      continue;
    }

    if (ch === "'") {
      const start = i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new Error("squad query: unterminated string literal in SQL");
      tokens.push({ kind: "string", value: sql.slice(start, i), start, end: i });
      continue;
    }

    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new Error("squad query: unterminated quoted identifier in SQL");
      tokens.push({ kind: "ident", value: sql.slice(start, i), start, end: i });
      continue;
    }

    if (ch === "[") {
      const start = i;
      const close = sql.indexOf("]", i + 1);
      if (close === -1) throw new Error("squad query: unterminated bracketed identifier in SQL");
      i = close + 1;
      tokens.push({ kind: "ident", value: sql.slice(start, i), start, end: i });
      continue;
    }

    if (ch === ";") {
      tokens.push({ kind: "semi", value: ";", start: i, end: i + 1 });
      i++;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "lparen", value: "(", start: i, end: i + 1 });
      i++;
      continue;
    }

    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ")", start: i, end: i + 1 });
      i++;
      continue;
    }

    if (ch === ",") {
      tokens.push({ kind: "comma", value: ",", start: i, end: i + 1 });
      i++;
      continue;
    }

    // SQLite treats every non-ASCII character as an identifier character.
    if (/[A-Za-z_\u0080-\uFFFF]/.test(ch)) {
      const start = i++;
      while (i < n && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[i]!)) i++;
      tokens.push({ kind: "word", value: sql.slice(start, i), start, end: i });
      continue;
    }

    const start = i++;
    tokens.push({ kind: "other", value: ch, start, end: i });
  }

  return tokens;
}

function skipBalancedParens(tokens: readonly SqlToken[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    const kind = tokens[i]!.kind;
    if (kind === "lparen") depth++;
    else if (kind === "rparen") {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error("squad query: unbalanced parentheses in SQL");
}

function rejectNonSelectKeyword(keyword: string): never {
  if (ATTACH_KEYWORDS.has(keyword)) {
    throw new Error(`squad query: ${keyword} is not allowed; only a single read-only SELECT query is permitted`);
  }
  if (WRITE_OR_ADMIN_KEYWORDS.has(keyword)) {
    throw new Error(
      `squad query: ${keyword} is not allowed; only a single read-only SELECT query is permitted`,
    );
  }
  throw new Error(
    `squad query: statement starting with '${keyword}' is not allowed; only a single read-only SELECT query is permitted`,
  );
}

function validateSelectTokens(tokens: readonly SqlToken[], allowValues: boolean): void {
  // `allowValues` is true inside a CTE body, where a bare VALUES (optionally
  // behind its own WITH) is a read-only subquery of the outer SELECT.
  if (tokens.length === 0) {
    throw new Error("squad query: SQL query must not be empty");
  }
  const first = tokens[0]!;
  if (first.kind !== "word") {
    throw new Error("squad query: only a single read-only SELECT query is permitted");
  }
  const lead = first.value.toUpperCase();
  if (lead === "SELECT") return;
  if (allowValues && lead === "VALUES") return;
  if (lead !== "WITH") rejectNonSelectKeyword(lead);

  let i = 1;
  if (tokens[i]?.kind === "word" && tokens[i]!.value.toUpperCase() === "RECURSIVE") {
    i++;
  }

  while (true) {
    const name = tokens[i];
    // SQLite also accepts a single-quoted string as a CTE name.
    if (!name || (name.kind !== "word" && name.kind !== "ident" && name.kind !== "string")) {
      throw new Error("squad query: malformed WITH clause; expected CTE name");
    }
    i++;

    if (tokens[i]?.kind === "lparen") {
      i = skipBalancedParens(tokens, i) + 1;
    }

    const asTok = tokens[i];
    if (!asTok || asTok.kind !== "word" || asTok.value.toUpperCase() !== "AS") {
      throw new Error("squad query: malformed WITH clause; expected AS");
    }
    i++;

    if (
      tokens[i]?.kind === "word" &&
      tokens[i]!.value.toUpperCase() === "NOT" &&
      tokens[i + 1]?.kind === "word" &&
      tokens[i + 1]!.value.toUpperCase() === "MATERIALIZED"
    ) {
      i += 2;
    } else if (tokens[i]?.kind === "word" && tokens[i]!.value.toUpperCase() === "MATERIALIZED") {
      i += 1;
    }

    if (tokens[i]?.kind !== "lparen") {
      throw new Error("squad query: malformed WITH clause; expected '(' before CTE query");
    }
    const closeIdx = skipBalancedParens(tokens, i);
    validateSelectTokens(tokens.slice(i + 1, closeIdx), true);
    i = closeIdx + 1;

    if (tokens[i]?.kind === "comma") {
      i++;
      continue;
    }
    break;
  }

  const mainTok = tokens[i];
  if (!mainTok) {
    throw new Error("squad query: incomplete WITH query; expected SELECT");
  }
  if (mainTok.kind !== "word") {
    throw new Error("squad query: WITH clause must be followed by a SELECT query");
  }
  const mainVerb = mainTok.value.toUpperCase();
  if (mainVerb === "SELECT" || (allowValues && mainVerb === "VALUES")) return;
  rejectNonSelectKeyword(mainVerb);
}

export function validateReadOnlySelect(sql: string): string {
  const tokens = tokenizeSql(sql);
  if (tokens.length === 0) {
    throw new Error("squad query: SQL query must not be empty");
  }

  let trailingSemi: SqlToken | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "semi") {
      if (i === tokens.length - 1 && i > 0) {
        trailingSemi = tok;
      } else {
        throw new Error("squad query: multiple SQL statements are not allowed");
      }
    }
  }

  const statementTokens = trailingSemi ? tokens.slice(0, -1) : tokens;
  validateSelectTokens(statementTokens, false);
  const normalized = (trailingSemi ? sql.slice(0, trailingSemi.start) : sql).trim();
  if (!normalized) {
    throw new Error("squad query: SQL query must not be empty");
  }
  return normalized;
}

function normalizeCell(value: SQLOutputValue, column: string): QueryValue {
  if (value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    // JSON has no Infinity; serializing it would yield `null` and make a REAL
    // overflow indistinguishable from SQL NULL, so refuse instead.
    if (!Number.isFinite(value)) {
      throw new Error(
        `squad query: column ${JSON.stringify(column)} returned the non-finite REAL ${String(value)}, ` +
          `which cannot be represented in JSON; wrap it (for example CASE WHEN abs(x) > 1e308 THEN NULL ELSE x END or CAST(x AS TEXT))`,
      );
    }
    return value;
  }
  if (typeof value === "bigint") {
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(value);
    }
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex")}`;
  }
  return String(value);
}

function normalizeRow(raw: Record<string, SQLOutputValue>): QueryRow {
  const out: QueryRow = {};
  for (const [key, value] of Object.entries(raw)) {
    // defineProperty, not assignment: `out["__proto__"] = v` would invoke the
    // prototype setter and drop the cell.
    Object.defineProperty(out, key, {
      value: normalizeCell(value, key),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function installReadOnlyAuthorizer(db: DatabaseSync): (() => void) | null {
  if (typeof db.setAuthorizer !== "function") return null;
  const c = sqliteConstants;
  if (typeof c?.SQLITE_OK !== "number" || typeof c?.SQLITE_DENY !== "number") return null;
  const allowed = new Set<number>([
    c.SQLITE_SELECT,
    c.SQLITE_READ,
    c.SQLITE_FUNCTION,
    c.SQLITE_RECURSIVE,
  ]);
  db.setAuthorizer((actionCode, arg1) => {
    if (allowed.has(actionCode)) return c.SQLITE_OK;
    if (
      actionCode === c.SQLITE_PRAGMA &&
      arg1 !== null &&
      AUTHORIZER_READ_ONLY_PRAGMAS.has(arg1.toLowerCase())
    ) {
      return c.SQLITE_OK;
    }
    return c.SQLITE_DENY;
  });
  return () => db.setAuthorizer(null);
}

function resolveBounds(opts: QueryOptions): { limit: number; offset: number; maxBytes: number } {
  const limit = opts.limit ?? DEFAULT_QUERY_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    throw new Error(`squad query: limit must be an integer from 1 to ${MAX_QUERY_LIMIT}`);
  }
  const offset = opts.offset ?? 0;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("squad query: offset must be a non-negative integer");
  }
  const maxBytes = opts.maxBytes ?? DEFAULT_QUERY_BYTES;
  if (
    typeof maxBytes !== "number" ||
    !Number.isInteger(maxBytes) ||
    maxBytes < MIN_QUERY_BYTES ||
    maxBytes > MAX_QUERY_BYTES
  ) {
    throw new Error(
      `squad query: max-bytes must be an integer from ${MIN_QUERY_BYTES} to ${MAX_QUERY_BYTES}`,
    );
  }
  return { limit, offset, maxBytes };
}

function withPreparedSelect<T>(db: DatabaseSync, normalizedSql: string, read: (stmt: StatementSync) => T): T {
  const queryOnlyRow = db.prepare("PRAGMA query_only").get() as { query_only?: number | bigint } | undefined;
  if (Number(queryOnlyRow?.query_only ?? 0) !== 1) {
    throw new Error("squad query: connection must enable PRAGMA query_only = 1");
  }

  const clearAuthorizer = installReadOnlyAuthorizer(db);
  try {
    return read(db.prepare(normalizedSql));
  } finally {
    clearAuthorizer?.();
  }
}

function readQueryResult(stmt: StatementSync, { limit, offset, maxBytes }: Required<QueryOptions>): QueryResult {
  stmt.setReadBigInts(true);

  let columns: string[] | null = null;
  if (typeof stmt.columns === "function") {
    columns = stmt.columns().map((col) => col.name);
    const duplicates = [...new Set(columns.filter((name, idx) => columns!.indexOf(name) !== idx))];
    if (duplicates.length > 0) {
      // node:sqlite returns each row as an object keyed by column name, so a
      // repeated name would silently drop all but the last value.
      throw new Error(
        `squad query: duplicate result column name${duplicates.length > 1 ? "s" : ""} ` +
          `${duplicates.map((name) => JSON.stringify(name)).join(", ")}; ` +
          `give each projected column a distinct alias (for example SELECT a.id AS a_id, b.id AS b_id)`,
      );
    }
  }

  const rows: QueryRow[] = [];
  let bytes = 2;
  let skipped = 0;
  let truncatedBy: QueryTruncationReason | null = null;

  const iter = stmt.iterate();
  try {
    while (true) {
      const next = iter.next();
      if (next.done) break;
      const raw = next.value;
      if (columns === null) {
        columns = Object.keys(raw);
      }
      if (skipped < offset) {
        skipped++;
        continue;
      }
      if (rows.length >= limit) {
        truncatedBy = "rows";
        break;
      }

      const row = normalizeRow(raw);
      const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8");
      const nextBytes = bytes + (rows.length > 0 ? 1 : 0) + rowBytes;
      if (nextBytes > maxBytes) {
        if (rows.length === 0) {
          throw new Error(
            `squad query: row at offset ${offset} serializes to ${rowBytes + 2} bytes, ` +
              `exceeding the ${maxBytes}-byte limit (project fewer columns, use substr(), or raise --max-bytes up to ${MAX_QUERY_BYTES})`,
          );
        }
        truncatedBy = "bytes";
        break;
      }

      rows.push(row);
      bytes = nextBytes;
    }
  } finally {
    iter.return?.();
  }

  const truncated = truncatedBy !== null;
  return {
    columns: columns ?? [],
    rows,
    row_count: rows.length,
    limit,
    offset,
    next_offset: truncated ? offset + rows.length : null,
    truncated,
    truncated_by: truncatedBy,
    bytes,
    max_bytes: maxBytes,
  };
}

export function queryRoom(db: DatabaseSync, sql: string, opts: QueryOptions = {}): QueryResult {
  const normalizedSql = validateReadOnlySelect(sql);
  const bounds = resolveBounds(opts);
  return withPreparedSelect(db, normalizedSql, (stmt) => readQueryResult(stmt, bounds));
}

export function queryRoomAt(dir: string, sql: string, opts: QueryOptions = {}): QueryResult {
  const normalizedSql = validateReadOnlySelect(sql);
  const bounds = resolveBounds(opts);
  // Explicit metadata queries already work without scratch storage, even for
  // a large live WAL. Keep that path before taking a snapshot.
  const metadataModule = /^pragma_(database_list|journal_mode)$/i;
  const explicitMetadata = tokenizeSql(normalizedSql).some((token) =>
    (token.kind === "word" || token.kind === "ident" || token.kind === "string") &&
    metadataModule.test(token.kind === "word" ? token.value : token.value.slice(1, -1)),
  );
  if (!explicitMetadata) {
    const result = readRoom(dir, (db) => withPreparedSelect(db, normalizedSql, (stmt) => {
      // SQLite registers table-valued PRAGMAs on this fresh connection as it
      // prepares the SELECT, including those it resolves through nested views.
      const modules = db.prepare("PRAGMA module_list").all();
      if (modules.some(({ name }) => metadataModule.test(String(name)))) return null;
      return readQueryResult(stmt, bounds);
    }));
    if (result !== null) return result;
  }

  // Only the native connection reports the selected room's path and journal
  // mode. Opening it may initialize WAL sidecars.
  const db = openRoomReadOnly(dir);
  try {
    return withPreparedSelect(db, normalizedSql, (stmt) => readQueryResult(stmt, bounds));
  } finally {
    db.close();
  }
}

function formatCell(value: QueryValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return value.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}

export function formatQueryResult(result: QueryResult): string {
  if (result.rows.length === 0) {
    return result.offset > 0 ? `0 rows (offset ${result.offset})\n` : "0 rows\n";
  }
  const lines: string[] = [result.columns.join("\t")];
  for (const row of result.rows) {
    lines.push(
      result.columns
        .map((col) => formatCell(Object.hasOwn(row, col) ? (row[col] ?? null) : null))
        .join("\t"),
    );
  }
  const rowWord = result.row_count === 1 ? "row" : "rows";
  const meta = [`${result.row_count} ${rowWord}`, `${result.bytes} bytes`];
  if (result.offset > 0 || result.truncated) {
    meta.push(`offset ${result.offset}`);
  }
  let footer = `(${meta.join(", ")}`;
  if (result.truncated && result.next_offset !== null) {
    footer += `; truncated by ${result.truncated_by}; next_offset: ${result.next_offset}`;
  }
  footer += ")";
  lines.push(footer);
  return `${lines.join("\n")}\n`;
}
