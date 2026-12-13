import type { DatabaseSync } from "node:sqlite";
import { cardSearchTextSql } from "./db.js";
import type { MessageKind } from "./core.js";

/**
 * Full-history search (#417): `squad search` and the `squad_search` MCP tool.
 *
 * Retention (#404) keeps old messages in the room and only hides them from
 * join and check; search is how they are found again. It reads the FTS5 index
 * that src/db.ts creates over `messages` and Science Cards (see SEARCH_SCHEMA
 * there) and is a pure read of the room: it never opens presence and never
 * moves a read cursor, so an agent can search from a side task without eating
 * what its main loop is waiting for.
 *
 * The index is filled lazily. Triggers index rows as they are written, but a
 * room that predates them starts with an empty index, and backfilling a large
 * one takes seconds -- too long to spend on every open, since the MCP server
 * has five seconds to come up. So opening a room only creates the index
 * objects; {@link ensureSearchIndex} brings the index up to date, in short
 * transactions, and {@link searchRoom} runs it first. Once a room is indexed
 * that costs two row counts.
 */

/** What a search looks through: the message kinds, and Science Cards. */
export const SEARCH_KINDS = ["chat", "system", "handoff", "card"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

/** Hits per source when `limit` is not given, and the most a search returns. */
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;

export const SEARCH_USAGE =
  "usage: squad search <query> [--kind chat,system,handoff,card] [--sender <persona>] [--limit N] [--json] " +
  "(search every stored message and Science Card, including what has aged past the retention window; " +
  "every word must appear, word* matches a prefix and \"...\" a phrase; a read that moves no cursor) | " +
  "squad search --room <repo-path> <query> [the same flags] " +
  "(the same search of another repo's room, read-only; leading argument only, and only when that room's " +
  "routing.json allows context reads from this one)";

/**
 * Rows one backfill transaction adds. Each transaction holds the room's write
 * lock, and a peer waits at most five seconds for it (busy_timeout), so this
 * is set well under what takes a second: measured at about 25 ms per 500
 * messages of 1.2 KB.
 */
const BACKFILL_BATCH = 500;

/**
 * Brief pause between consecutive backfill transactions so a live writer
 * (`squad send`, an MCP tool call) can acquire the room's write lock instead
 * of starving behind a large room's one-time backfill.
 */
const BACKFILL_YIELD_MS = 5;
const YIELD_BUF = new Int32Array(new SharedArrayBuffer(4));

/** Tokens of text a snippet shows around a match. */
const SNIPPET_TOKENS = 16;

/** True when `text` has at least one letter or digit, i.e. one FTS5 token. */
const HAS_WORD = /[\p{L}\p{N}]/u;

const noSearchableWords = (query: string): Error =>
  new Error(`squad search: no searchable words in '${query.trim()}' (words, "phrases" and word* prefixes are searchable)\n${SEARCH_USAGE}`);

/**
 * Compile user text into an FTS5 MATCH expression. Every term is quoted, so
 * nothing a user types can become FTS5 syntax (a column filter, `OR`, `NEAR`,
 * a parenthesised expression) or a syntax error: `foo-bar`, `don't`, `C++`
 * and `a(b)` are just words. Words must all appear; a trailing `*` makes a
 * prefix, text between double quotes an exact phrase. Terms without a word in
 * them (`?`, `--`, a lone `*`) are dropped rather than matched.
 */
export function toFtsQuery(query: string): string {
  const terms: string[] = [];
  const add = (text: string, prefix: boolean): void => {
    if (HAS_WORD.test(text)) terms.push(`"${text}"${prefix ? "*" : ""}`);
  };
  // Splitting on the quote mark alternates bare words with quoted phrases;
  // a missing closing quote runs the phrase to the end.
  const parts = query.split('"');
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      add(part, parts[i + 1]?.startsWith("*") === true);
      return;
    }
    for (const word of part.split(/\s+/).filter(Boolean)) {
      const text = word.replace(/\*+$/, "");
      add(text, text !== word);
    }
  });
  if (!terms.length) throw noSearchableWords(query);
  return terms.join(" ");
}

/** Run `write` in an IMMEDIATE transaction, so it waits for, never interleaves with, a peer's write. */
function inWriteTransaction(db: DatabaseSync, write: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    write();
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // COMMIT itself failed and already ended the transaction.
    }
    throw err;
  }
}

const count = (db: DatabaseSync, sql: string, ...args: Array<string | number>): number =>
  Number((db.prepare(sql).get(...args) as { n: number }).n);

interface SearchIndex {
  readonly table: "messages_fts" | "science_cards_fts";
  /** The room table the index is derived from; both key their rows by `id`. */
  readonly content: "messages" | "science_cards";
  /** The indexed text, as a SELECT expression over row `c` of `content`. */
  readonly body: string;
}

const SEARCH_INDEXES: readonly SearchIndex[] = [
  { table: "messages_fts", content: "messages", body: "c.body" },
  { table: "science_cards_fts", content: "science_cards", body: cardSearchTextSql("c.") },
];

/** Count both sides in one snapshot, even if a peer prunes or sends during the check. */
function indexRowDelta(db: DatabaseSync, index: SearchIndex): number {
  return count(db, `SELECT (SELECT COUNT(*) FROM ${index.table}_docsize) - (SELECT COUNT(*) FROM ${index.content}) AS n`);
}

interface BackfillStep {
  /** Rows this step copied into the index. */
  added: number;
  /** The highest id whose predecessors have all been checked. */
  through: number;
  /** The index and the room agree, as seen from inside the write lock. */
  settled: boolean;
  /** This step cleared stale entries and started the index over. */
  restarted: boolean;
}

/**
 * One transaction of work on `index`: either copies the next rows above
 * `after` that are not indexed yet, or — when none remain above `after` —
 * checks under the write lock whether the index now agrees with the room,
 * needs to wrap around, or holds stale entries and must start over.
 */
function backfillStep(db: DatabaseSync, index: SearchIndex, after: number, batch: number): BackfillStep {
  let step: BackfillStep = { added: 0, through: after, settled: false, restarted: false };
  inWriteTransaction(db, () => {
    // An FTS5 index keeps one `<table>_docsize` row per indexed document: the
    // only place that says which rows an external-content table holds
    // (scanning the index itself walks the content table instead).
    const pending = `NOT IN (SELECT id FROM ${index.table}_docsize)`;
    const next = (from: number) =>
      db
        .prepare(`SELECT c.id FROM ${index.content} c WHERE c.id > ? AND c.id ${pending} ORDER BY c.id LIMIT ?`)
        .all(from, batch) as unknown as Array<{ id: number }>;
    let ids = next(after);
    if (!ids.length) {
      const delta = indexRowDelta(db, index);
      if (delta === 0) {
        step.settled = true;
        return;
      }
      if (delta > 0) {
        // More entries than rows: entries outlived their rows (a writer
        // without the delete trigger, or a hand edit). Start the index over.
        if (index.table === "messages_fts") db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('delete-all')");
        else db.exec("DELETE FROM science_cards_fts");
        after = 0;
        step.restarted = true;
        ids = next(0);
        if (!ids.length) {
          step.settled = true;
          return;
        }
      } else if (after > 0) {
        // Nothing new above `after`, yet rows are missing: a peer restarted
        // the index after this call's cursor passed them. Look from the start.
        after = 0;
        ids = next(0);
      }
      if (!ids.length) return;
    }
    const through = Number(ids[ids.length - 1]!.id);
    const added = db
      .prepare(
        `INSERT INTO ${index.table} (rowid, body)
         SELECT c.id, ${index.body} FROM ${index.content} c
          WHERE c.id > ? AND c.id <= ? AND c.id ${pending}`,
      )
      .run(after, through);
    step = { added: Number(added.changes), through, settled: false, restarted: step.restarted };
  });
  return step;
}

export interface SearchIndexOptions {
  /** Rows one backfill transaction may add (default 500). */
  batch?: number;
  /** Stop after this many transactions; unset means run to completion. */
  maxBatches?: number;
  /**
   * Test-only interleaving seam: called while no lock is held, between two
   * backfill transactions, so a test can let a second connection write in
   * the middle of one call -- the way a peer process would.
   */
  betweenSteps?: () => void;
}

export interface SearchIndexReport {
  /** Rows added to the index by this call. */
  indexed: number;
  /** False when stopped early, with rows still waiting to be indexed. */
  complete: boolean;
}

/**
 * Bring the search index up to date with the room. Idempotent: a row is only
 * ever copied while it has no entry, so re-running, or several processes
 * running at once, adds nothing twice. Each step commits on its own, so an
 * interrupted run is resumed by the next call.
 *
 * The index is complete when it holds exactly as many entries as the room
 * holds rows: every entry has a row behind it, because the triggers remove
 * entries as rows go.
 */
export function ensureSearchIndex(db: DatabaseSync, opts: SearchIndexOptions = {}): SearchIndexReport {
  const batch = opts.batch ?? BACKFILL_BATCH;
  let batches = opts.maxBatches ?? Number.POSITIVE_INFINITY;
  const report: SearchIndexReport = { indexed: 0, complete: true };
  for (const index of SEARCH_INDEXES) {
    // Unlocked and cheap, so an already-indexed room takes no write lock at
    // all; everything after the first step is judged from inside one.
    if (indexRowDelta(db, index) === 0) continue;
    let after = 0;
    let restarted = false;
    for (;;) {
      if (batches <= 0) {
        report.complete = false;
        break;
      }
      const step = backfillStep(db, index, after, batch);
      batches -= 1;
      report.indexed += step.added;
      after = step.through;
      if (step.settled) break;
      // A step that neither added a row nor can explain why is one to leave
      // alone rather than loop on; the search then reports the index as stale.
      if ((step.restarted && restarted) || step.added === 0) {
        report.complete = false;
        break;
      }
      restarted = step.restarted;
      if (opts.betweenSteps) opts.betweenSteps();
      if (batches > 0) Atomics.wait(YIELD_BUF, 0, 0, BACKFILL_YIELD_MS);
    }
  }
  return report;
}

function normalizeKinds(requested: readonly string[]): SearchKind[] {
  const wanted = new Set<SearchKind>();
  for (const kind of requested) {
    if (!(SEARCH_KINDS as readonly string[]).includes(kind))
      throw new Error(`squad search: unknown kind '${kind}' (choose from ${SEARCH_KINDS.join(", ")})`);
    wanted.add(kind as SearchKind);
  }
  if (!wanted.size) throw new Error(`squad search: kind needs at least one of ${SEARCH_KINDS.join(", ")}`);
  return SEARCH_KINDS.filter((k) => wanted.has(k));
}

export interface SearchOptions {
  /** What to look through; unset is everything (`chat`, `system` and `card`). */
  kinds?: readonly SearchKind[] | null;
  /** Only messages from this sender. Cards have no sender, so it skips them. */
  sender?: string | null;
  /** Hits returned per source, 1 to {@link MAX_SEARCH_LIMIT}. */
  limit?: number | null;
  /**
   * Bring the index up to date first (default true). Off for a room opened
   * read-only (#437): a backfill is a write, so an index that is behind is
   * reported instead and the room is left exactly as it was.
   */
  backfill?: boolean;
}

/**
 * Whether the search index is up to date with the room, judged by reads
 * alone: the check {@link ensureSearchIndex} makes before it takes the write
 * lock. False for a room that predates the index, or holds rows its triggers
 * never saw.
 */
export function searchIndexIsCurrent(db: DatabaseSync): boolean {
  return SEARCH_INDEXES.every((index) => {
    try {
      return indexRowDelta(db, index) === 0;
    } catch (err) {
      // A room written before the index existed has no `<table>_docsize`.
      if (err instanceof Error && /no such table/i.test(err.message)) return false;
      throw err;
    }
  });
}

/** A message that matches. Its full text stays in the room: `squad read` shows it. */
export interface MessageHit {
  id: number;
  ts: string;
  sender: string;
  kind: MessageKind;
  /** The passage around the match, each matched term wrapped in `[` `]`. */
  snippet: string;
}

/** A Science Card that matches. */
export interface CardHit {
  id: number;
  title: string;
  question: string;
  phase: string;
  created_by: string;
  /** The card's `updated_ts`. */
  ts: string;
  /** The passage around the match in the card's title, question or narrative fields. */
  snippet: string;
}

export interface SearchResult {
  query: string;
  /** What was searched, in `SEARCH_KINDS` order. */
  kinds: SearchKind[];
  sender: string | null;
  limit: number;
  /** Every matching message, however many were returned. */
  message_matches: number;
  /** Best match first. */
  messages: MessageHit[];
  card_matches: number;
  cards: CardHit[];
}

interface MessageRow {
  id: number;
  ts: string;
  sender: string;
  kind: MessageKind;
  snippet: string;
}

interface CardRow {
  id: number;
  title: string;
  question: string;
  phase: string;
  created_by: string;
  updated_ts: string;
  snippet: string;
}

/**
 * The passage around a match, as one line: line breaks and tabs become
 * spaces and the ends are trimmed, whatever the message's shape.
 */
const snippet = (table: SearchIndex["table"]): string =>
  `trim(replace(replace(replace(snippet(${table}, 0, '[', ']', '…', ${SNIPPET_TOKENS}), char(13), ' '), char(10), ' '), char(9), ' '))`;

/**
 * Search everything the room still stores, backfilling the index first if the
 * room has rows the triggers never saw -- unless `backfill` is off, for a room
 * opened read-only, where a stale index is an error instead of a write. Throws
 * on a query with no searchable words, an unknown kind or a limit out of range.
 */
export function searchRoom(db: DatabaseSync, query: string, opts: SearchOptions = {}): SearchResult {
  const match = toFtsQuery(query);
  const kinds = opts.kinds == null ? [...SEARCH_KINDS] : normalizeKinds(opts.kinds);
  const limit = opts.limit == null ? DEFAULT_SEARCH_LIMIT : opts.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT)
    throw new Error(`squad search: limit must be a whole number from 1 to ${MAX_SEARCH_LIMIT}`);
  const sender = opts.sender == null ? null : opts.sender;
  if (sender !== null && !sender.trim()) throw new Error("squad search: sender must not be empty");
  if (opts.backfill === false) {
    if (!searchIndexIsCurrent(db))
      throw new Error(
        "squad search: the search index of this room is behind its messages, and a read-only connection cannot fill it; " +
          "run 'squad search refresh' once inside that room to bring the index up to date",
      );
  } else if (!ensureSearchIndex(db).complete)
    throw new Error("squad search: the search index could not be brought up to date; try again on a quiet room");

  // Without an explicit `kinds`, every message kind is in scope, including
  // any a later build adds; with one, only the kinds named.
  const messageKinds = kinds.filter((k) => k !== "card");
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (sender !== null) {
    where.push("m.sender = ?");
    params.push(sender);
  }
  if (opts.kinds != null && messageKinds.length > 0) {
    where.push(`m.kind IN (${messageKinds.map(() => "?").join(", ")})`);
    params.push(...messageKinds);
  }
  const scope = `FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
                  WHERE messages_fts MATCH ?${where.length ? ` AND ${where.join(" AND ")}` : ""}`;
  // A peer may commit between selects. Keep both hit lists and totals on the same WAL snapshot.
  db.exec("SAVEPOINT search_results");
  try {
    const rows =
      messageKinds.length === 0
        ? []
        : (db
            .prepare(
              `SELECT m.id, m.ts, m.sender, m.kind, ${snippet("messages_fts")} AS snippet
                 ${scope}
                ORDER BY messages_fts.rank, m.id LIMIT ?`,
            )
            .all(match, ...params, limit) as unknown as MessageRow[]);

    const includeCards = kinds.includes("card") && sender === null;
    const cardRows = includeCards
      ? (db
          .prepare(
            `SELECT c.id, c.title, c.question, c.phase, c.created_by, c.updated_ts,
                    ${snippet("science_cards_fts")} AS snippet
               FROM science_cards_fts JOIN science_cards c ON c.id = science_cards_fts.rowid
              WHERE science_cards_fts MATCH ?
              ORDER BY science_cards_fts.rank, c.id LIMIT ?`,
          )
          .all(match, limit) as unknown as CardRow[])
      : [];

    return {
      query: query.trim(),
      kinds,
      sender,
      limit,
      message_matches: messageKinds.length === 0 ? 0 : count(db, `SELECT COUNT(*) AS n ${scope}`, match, ...params),
      messages: rows.map((m) => ({ id: m.id, ts: m.ts, sender: m.sender, kind: m.kind, snippet: m.snippet })),
      card_matches: includeCards
        ? count(db, "SELECT COUNT(*) AS n FROM science_cards_fts WHERE science_cards_fts MATCH ?", match)
        : 0,
      cards: cardRows.map((c) => ({
        id: c.id,
        title: c.title,
        question: c.question,
        phase: c.phase,
        created_by: c.created_by,
        ts: c.updated_ts,
        snippet: c.snippet,
      })),
    };
  } finally {
    db.exec("RELEASE search_results");
  }
}

/** The human-readable `squad search` output: a count per source, then one line per hit. */
export function formatSearchResult(r: SearchResult): string {
  const notes = [
    r.kinds.length < SEARCH_KINDS.length ? `kind ${r.kinds.join(",")}` : "",
    r.sender !== null ? `sender ${r.sender}` : "",
  ].filter(Boolean);
  const note = notes.length ? ` (${notes.join("; ")})` : "";
  const summary = (total: number, shown: number): string =>
    `${total} match${total === 1 ? "" : "es"}${total > shown ? `, best ${shown} shown` : ""}${note}`;
  const lines: string[] = [];
  if (r.kinds.some((k) => k !== "card") && r.message_matches > 0) {
    lines.push(`messages: ${summary(r.message_matches, r.messages.length)}`);
    for (const m of r.messages) lines.push(`#${m.id}\t${m.ts}\t<${m.sender}>\t${m.kind}\t${m.snippet}`);
  }
  if (r.kinds.includes("card") && r.card_matches > 0) {
    lines.push(`Science Cards: ${summary(r.card_matches, r.cards.length)}`);
    for (const c of r.cards) lines.push(`card #${c.id}\t${c.phase}\t${c.title}\t${c.snippet}`);
  }
  if (!lines.length) return `no matches for '${r.query}'${note}\n`;
  return `${lines.join("\n")}\n`;
}
