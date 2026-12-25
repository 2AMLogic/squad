import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

// Bounded read-only SQL (#431): `squad query "<SELECT ...>"` executes a single
// read-only SELECT on a dedicated read-only SQLite connection (`readOnly: true`
// + `PRAGMA query_only = 1`), rejects writes / ATTACH / multiple statements,
// and enforces row, serialized-byte, and deterministic offset pagination bounds.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(repoRoot, "dist", "index.js");
const scratch = mkdtempSync(join(tmpdir(), "squad-test-query-"));
process.env.SQUAD_DIR = join(scratch, "boot");

const { openDb, openRoomReadOnly, ROOM_TABLES } = await import("../dist/db.js");
const { Squad } = await import("../dist/core.js");
const {
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  DEFAULT_QUERY_BYTES,
  MIN_QUERY_BYTES,
  MAX_QUERY_BYTES,
  QUERY_USAGE,
  validateReadOnlySelect,
  queryRoomAt,
  formatQueryResult,
} = await import("../dist/query.js");
const { parseQueryArgs } = await import("../dist/cli.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

const OLD = "2001-02-03T04:05:06.000Z";

let rooms = 0;
function freshRoomDir() {
  const dir = join(scratch, `room-${++rooms}`);
  process.env.SQUAD_DIR = dir;
  return dir;
}

function runCli(args, { dir, cwd, env = {} } = {}) {
  const merged = { ...process.env, ...env };
  if (dir !== undefined) merged.SQUAD_DIR = dir;
  for (const key of [
    "SQUAD_PERSONA",
    "SQUAD_SESSION_ID",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
  ]) {
    if (!(key in env)) delete merged[key];
  }
  return spawnSync(process.execPath, [entry, ...args], {
    cwd: cwd ?? repoRoot,
    encoding: "utf8",
    env: merged,
    timeout: 30_000,
  });
}

function roomSnapshot(db) {
  return Object.fromEntries(
    ROOM_TABLES.map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );
}

// --- Live WAL reads & read-only guarantees ---------------------------------

test("query works on a live WAL room with uncheckpointed writes and leaves state, presence, and cursors unchanged", () => {
  const dir = freshRoomDir();
  const rw = openDb();
  try {
    // Keep writes in the WAL so the test proves read-only queries read live WAL frames.
    rw.exec("PRAGMA wal_autocheckpoint = 0");
    const bob = new Squad(rw, "bob");
    const alice = new Squad(rw, "alice");
    bob.send("first live wal message");
    bob.send("second live wal message");
    alice.join();
    alice.goalAdd("verify live wal query");
    alice.claim("src/query.ts");
    // Age leases so any accidental renewal would be detected in the snapshot.
    rw.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ?").run(OLD, OLD);
    rw.prepare("UPDATE members SET last_seen = ?").run(OLD);

    const walPath = join(dir, "squad.db-wal");
    assert.ok(existsSync(walPath), "live WAL file should exist while writer is open");
    const walBefore = statSync(walPath);
    assert.ok(walBefore.size > 0, "WAL should hold uncheckpointed writes");
    const before = roomSnapshot(rw);

    // Library path via dedicated read-only connection
    const libRes = queryRoomAt(dir, "SELECT id, sender, body FROM messages ORDER BY id");
    assert.deepEqual(libRes.columns, ["id", "sender", "body"]);
    assert.equal(libRes.row_count, libRes.rows.length);
    assert.ok(
      libRes.rows.some((r) => r.body === "first live wal message") &&
        libRes.rows.some((r) => r.body === "second live wal message"),
      "must read uncheckpointed messages from the live WAL",
    );

    // Confirm PRAGMA query_only = 1 is enforced on the connection itself
    const pragmaRes = queryRoomAt(dir, "SELECT query_only FROM pragma_query_only");
    assert.deepEqual(pragmaRes.rows, [{ query_only: 1 }]);

    // CLI subprocess path (both JSON and text), including with agent harness env vars set
    const cliJson = runCli(
      ["query", "SELECT id, sender, body FROM messages ORDER BY id", "--json"],
      {
        dir,
        env: {
          CLAUDECODE: "1",
          SQUAD_SESSION_ID: "11111111-1111-4111-8111-111111111111",
        },
      },
    );
    assert.equal(cliJson.status, 0, cliJson.stderr);
    const parsed = JSON.parse(cliJson.stdout);
    assert.deepEqual(parsed, libRes);

    const cliText = runCli(["query", "SELECT id, sender, body FROM messages ORDER BY id"], {
      dir,
      env: { SQUAD_PERSONA: "alice" },
    });
    assert.equal(cliText.status, 0, cliText.stderr);
    assert.match(cliText.stdout, /^id\tsender\tbody\n/);
    assert.match(cliText.stdout, /first live wal message/);
    assert.match(cliText.stdout, /\(\d+ rows?, \d+ bytes\)\n$/);

    const after = roomSnapshot(rw);
    assert.deepEqual(after, before, "room tables, presence leases, and cursors must be unchanged");
    const walAfter = statSync(walPath);
    assert.equal(walAfter.mtimeMs, walBefore.mtimeMs, "WAL mtime must not change");
    assert.equal(walAfter.size, walBefore.size, "WAL size must not change");
  } finally {
    rw.close();
  }
});

test("query on a missing room fails cleanly without creating any directory or database", () => {
  const dir = join(scratch, `missing-${++rooms}`);
  assert.throws(() => openRoomReadOnly(dir), /no squad room/);
  assert.equal(existsSync(dir), false, "openRoomReadOnly must not create the directory");

  const res = runCli(["query", "SELECT 1"], { dir });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /no squad room/);
  assert.equal(existsSync(dir), false, "CLI query must not create a missing room");
});

test("queryRoomAt refuses a connection that does not have PRAGMA query_only = 1", (t) => {
  const dir = freshRoomDir();
  openDb().close();

  // queryRoomAt only ever opens read-only connections, so withhold the PRAGMA
  // to reach the guard in withPreparedSelect.
  const exec = DatabaseSync.prototype.exec;
  try {
    t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
      if (sql !== "PRAGMA query_only = 1") return exec.call(this, sql);
    });
    assert.throws(() => queryRoomAt(dir, "SELECT 1"), /must enable PRAGMA query_only = 1/);
  } finally {
    t.mock.restoreAll();
  }

  // openRoomReadOnly enforces both PRAGMA query_only = 1 and SQLITE_OPEN_READONLY.
  const ro = openRoomReadOnly(dir);
  try {
    assert.equal(ro.prepare("PRAGMA query_only").get().query_only, 1);
    ro.exec("PRAGMA query_only = 0");
    assert.throws(
      () => ro.exec("INSERT INTO messages (sender, body, ts) VALUES ('eve', 'bad', '2026-01-01T00:00:00Z')"),
      /readonly/i,
      "readOnly: true must still block writes even if query_only is toggled off on the raw handle",
    );
  } finally {
    ro.close();
  }
});

// --- Valid SELECT forms & data types ---------------------------------------

test("allows valid read-only SELECT shapes including CTEs, comments, strings with semicolons, REPLACE(), FTS5, blobs, and 64-bit ints", () => {
  const dir = freshRoomDir();
  const rw = openDb();
  try {
    const bob = new Squad(rw, "bob");
    bob.send("hello alpha world");
    bob.send("delete; attach; drop table messages");

    // Trailing semicolon + leading/trailing comments
    const commented = queryRoomAt(
      dir,
      "  -- leading note\n/* block comment */ SELECT id, sender FROM messages ORDER BY id; -- trailing",
    );
    assert.equal(commented.row_count, 2);

    // Semicolons and write keywords inside string literals + escaped single quotes
    const literals = queryRoomAt(
      dir,
      "SELECT ';' AS semi, 'DROP TABLE messages; ATTACH' AS txt, 'it''s; ok' AS esc",
    );
    assert.deepEqual(literals.rows, [
      { semi: ";", txt: "DROP TABLE messages; ATTACH", esc: "it's; ok" },
    ]);

    // Built-in REPLACE() scalar function must not trip write detection
    const replaced = queryRoomAt(
      dir,
      "SELECT REPLACE(body, 'alpha', 'beta') AS body FROM messages WHERE body LIKE '%alpha%'",
    );
    assert.deepEqual(replaced.rows, [{ body: "hello beta world" }]);

    // Quoted identifiers (double quotes, backticks, brackets)
    const quoted = queryRoomAt(
      dir,
      'SELECT "id", `sender`, [kind] FROM "messages" ORDER BY "id" LIMIT 1',
    );
    assert.equal(quoted.row_count, 1);

    // WITH CTE, MATERIALIZED / NOT MATERIALIZED, VALUES inside CTE
    const cte = queryRoomAt(
      dir,
      "WITH counts(s, n) AS MATERIALIZED (SELECT sender, COUNT(*) FROM messages GROUP BY sender), " +
        "extra(s, n) AS NOT MATERIALIZED (VALUES ('virtual', 0)) " +
        "SELECT s, n FROM counts UNION ALL SELECT s, n FROM extra ORDER BY n DESC, s ASC",
    );
    assert.deepEqual(cte.rows, [
      { s: "bob", n: 2 },
      { s: "virtual", n: 0 },
    ]);

    // WITH RECURSIVE (even unbounded recursive CTE is stopped by row limit!)
    const rec = queryRoomAt(
      dir,
      "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq) SELECT n FROM seq",
      { limit: 5 },
    );
    assert.deepEqual(
      rec.rows.map((r) => r.n),
      [1, 2, 3, 4, 5],
    );
    assert.equal(rec.truncated, true);
    assert.equal(rec.truncated_by, "rows");
    assert.equal(rec.next_offset, 5);

    // Schema introspection (sqlite_master & pragma_table_info)
    const tables = queryRoomAt(
      dir,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'",
    );
    assert.deepEqual(tables.rows, [{ name: "messages" }]);
    const cols = queryRoomAt(dir, "SELECT name FROM pragma_table_info('messages') ORDER BY cid");
    assert.ok(cols.rows.some((r) => r.name === "body"));

    // FTS5 SELECT (must work even with authorizer enabled on Node 24)
    const fts = queryRoomAt(
      dir,
      "SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'alpha'",
    );
    assert.equal(fts.row_count, 1);

    // BLOB, 64-bit integer, NULL, float, empty result set
    const types = queryRoomAt(
      dir,
      "SELECT X'deadbeef' AS b, 9223372036854775807 AS big, NULL AS n, 3.5 AS f",
    );
    assert.deepEqual(types.rows, [
      { b: "0xdeadbeef", big: "9223372036854775807", n: null, f: 3.5 },
    ]);

    const empty = queryRoomAt(dir, "SELECT id, body FROM messages WHERE 1 = 0");
    assert.equal(empty.row_count, 0);
    assert.deepEqual(empty.rows, []);
    assert.equal(empty.next_offset, null);
    assert.equal(empty.truncated, false);
    assert.equal(empty.bytes, 2);
  } finally {
    rw.close();
  }
});

test("queryRoomAt works cleanly when Node 22 lacks db.setAuthorizer and stmt.columns", (t) => {
  const dir = freshRoomDir();
  const rw = openDb();
  try {
    new Squad(rw, "bob").send("node22 compat check");

    // queryRoomAt opens its own connections, so the older surface has to be
    // reproduced on the prototypes node:sqlite builds them from.
    for (const [proto, name] of [
      [DatabaseSync.prototype, "setAuthorizer"],
      [StatementSync.prototype, "columns"],
    ]) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (!descriptor) continue;
      Object.defineProperty(proto, name, { ...descriptor, value: undefined });
      t.after(() => Object.defineProperty(proto, name, descriptor));
    }
    assert.equal(typeof rw.setAuthorizer, "undefined");
    assert.equal(typeof rw.prepare("SELECT 1").columns, "undefined");

    const r1 = queryRoomAt(dir, "SELECT id, body FROM messages ORDER BY id");
    assert.deepEqual(r1.columns, ["id", "body"]);
    assert.equal(r1.row_count, 1);
    assert.equal(r1.rows[0].body, "node22 compat check");

    const rEmpty = queryRoomAt(dir, "SELECT id, body FROM messages WHERE 1 = 0");
    assert.deepEqual(rEmpty.columns, []);
    assert.equal(rEmpty.row_count, 0);
  } finally {
    rw.close();
  }
});

// --- SQLite value/identifier fidelity ---------------------------------------

test("preserves a column named __proto__ in JSON and text output", () => {
  const dir = freshRoomDir();
  openDb().close();
  const result = queryRoomAt(dir, 'SELECT 7 AS "__proto__", 8 AS other');
  assert.deepEqual(result.columns, ["__proto__", "other"]);
  assert.equal(Object.hasOwn(result.rows[0], "__proto__"), true);
  assert.match(JSON.stringify(result), /"__proto__":7/);
  assert.match(formatQueryResult(result), /^__proto__\tother\n7\t8\n/);

  const cli = runCli(["query", 'SELECT 7 AS "__proto__"', "--json"], { dir });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /"__proto__": 7/);
  const text = runCli(["query", 'SELECT 7 AS "__proto__"'], { dir });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^__proto__\n7\n/);
});

test("rejects duplicate result column names with an alias hint instead of dropping a value", () => {
  const dir = freshRoomDir();
  openDb().close();
  for (const sql of [
    "SELECT 1 AS id, 2 AS id",
    "SELECT a.id, b.id FROM (SELECT 1 AS id) a JOIN (SELECT 2 AS id) b",
  ]) {
    assert.throws(() => queryRoomAt(dir, sql), /duplicate result column name "id".*distinct alias/);
    for (const args of [[sql], [sql, "--json"]]) {
      const cli = runCli(["query", ...args], { dir });
      assert.notEqual(cli.status, 0);
      assert.match(cli.stderr, /duplicate result column name "id"/);
    }
  }
  const ok = queryRoomAt(
    dir,
    "SELECT a.id AS a_id, b.id AS b_id FROM (SELECT 1 AS id) a JOIN (SELECT 2 AS id) b",
  );
  assert.deepEqual(ok.rows, [{ a_id: 1, b_id: 2 }]);
});

test("accepts non-ASCII and single-quoted CTE names and VALUES inside a CTE body", () => {
  const dir = freshRoomDir();
  openDb().close();
  const cases = [
    ["WITH résumé AS (SELECT 1 AS n) SELECT n FROM résumé", 1],
    ["WITH 'group total' AS (SELECT 2 AS n) SELECT n FROM 'group total'", 2],
    ["WITH a AS (WITH b AS (SELECT 3) VALUES (3)) SELECT column1 AS n FROM a", 3],
  ];
  for (const [sql, n] of cases) {
    assert.deepEqual(queryRoomAt(dir, sql).rows, [{ n }], sql);
  }
  assert.throws(() => queryRoomAt(dir, "VALUES (1)"), /not allowed/);
  assert.throws(() => queryRoomAt(dir, "WITH a AS (SELECT 1) VALUES (1)"), /not allowed/);
  assert.throws(() => queryRoomAt(dir, "WITH a AS (INSERT INTO messages DEFAULT VALUES) SELECT 1"), /not allowed/);
  assert.throws(() => queryRoomAt(dir, "WITH a AS (SELECT 1) INSERT INTO messages DEFAULT VALUES"), /not allowed/);
});

test("refuses non-finite REAL values rather than serializing them as null", () => {
  const dir = freshRoomDir();
  openDb().close();
  for (const [sql, shown] of [
    ["SELECT 1e999 AS reading, NULL AS missing", "Infinity"],
    ["SELECT -1e999 AS reading", "-Infinity"],
  ]) {
    assert.throws(() => queryRoomAt(dir, sql), new RegExp(`"reading".*non-finite REAL ${shown}`));
    for (const args of [[sql], [sql, "--json"]]) {
      const cli = runCli(["query", ...args], { dir });
      assert.notEqual(cli.status, 0);
      assert.match(cli.stderr, /non-finite REAL/);
    }
  }
  assert.deepEqual(queryRoomAt(dir, "SELECT NULL AS missing, 1.5 AS ok").rows, [{ missing: null, ok: 1.5 }]);
});

// --- Refusals: writes, ATTACH, multiple statements, non-SELECT -------------

test("rejects writes, DDL, PRAGMA, transactions, ATTACH/DETACH, and multiple statements", () => {
  const dir = freshRoomDir();
  const rw = openDb();
  try {
    new Squad(rw, "bob").send("keep me intact");
    const before = roomSnapshot(rw);

    const rejected = [
      // Writes (DML)
      ["INSERT", "INSERT INTO messages (sender, body, ts) VALUES ('eve', 'bad', '2026-01-01T00:00:00Z')"],
      ["UPDATE", "UPDATE messages SET body = 'hacked' WHERE id = 1"],
      ["DELETE", "DELETE FROM messages WHERE id = 1"],
      ["REPLACE", "REPLACE INTO goals (body, status, created_by, ts) VALUES ('x', 'open', 'eve', '2026-01-01T00:00:00Z')"],
      ["CTE INSERT", "WITH c AS (SELECT 1) INSERT INTO messages (sender, body, ts) VALUES ('eve', 'bad', '2026-01-01T00:00:00Z')"],
      ["CTE UPDATE", "WITH c AS (SELECT 1) UPDATE messages SET body = 'hacked' WHERE id = 1"],
      ["CTE DELETE", "WITH c AS (SELECT 1) DELETE FROM messages WHERE id = 1"],
      ["CTE REPLACE", "WITH c AS (SELECT 1) REPLACE INTO goals (body, status, created_by, ts) VALUES ('x', 'open', 'eve', '2026-01-01T00:00:00Z')"],
      // DDL / Admin / PRAGMA / Transactions
      ["CREATE TABLE", "CREATE TABLE evil (id INTEGER)"],
      ["CREATE TEMP TABLE", "CREATE TEMP TABLE evil (id INTEGER)"],
      ["ALTER TABLE", "ALTER TABLE messages ADD COLUMN evil TEXT"],
      ["DROP TABLE", "DROP TABLE messages"],
      ["VACUUM", "VACUUM"],
      ["REINDEX", "REINDEX"],
      ["ANALYZE", "ANALYZE"],
      ["PRAGMA set", "PRAGMA query_only = 0"],
      ["PRAGMA checkpoint", "PRAGMA wal_checkpoint(FULL)"],
      ["BEGIN", "BEGIN IMMEDIATE"],
      ["COMMIT", "COMMIT"],
      ["ROLLBACK", "ROLLBACK"],
      ["SAVEPOINT", "SAVEPOINT sp1"],
      ["EXPLAIN", "EXPLAIN SELECT 1"],
      // ATTACH / DETACH
      ["ATTACH memory", "ATTACH DATABASE ':memory:' AS aux"],
      ["ATTACH file", "ATTACH DATABASE '/tmp/other.db' AS aux"],
      ["ATTACH ro uri", "ATTACH DATABASE 'file:/tmp/other.db?mode=ro' AS aux"],
      ["ATTACH after block comment", "/* sneaky */ ATTACH ':memory:' AS aux"],
      ["ATTACH after line comment", "-- sneaky\nATTACH ':memory:' AS aux"],
      ["DETACH", "DETACH DATABASE main"],
      // Multiple statements
      ["two SELECTs", "SELECT 1; SELECT 2"],
      ["SELECT + DELETE", "SELECT 1; DELETE FROM messages WHERE id = 1"],
      ["SELECT + ATTACH", "SELECT 1; ATTACH ':memory:' AS aux"],
      ["SELECT + comment + SELECT", "SELECT 1; /* hi */ SELECT 2"],
      ["double semicolon", "SELECT 1;;"],
      ["leading semicolon", "; SELECT 1"],
      // Empty / malformed
      ["empty", ""],
      ["whitespace", "   \n\t  "],
      ["comment only", "-- nothing here"],
      ["block comment only", "/* nothing */"],
      ["semicolon only", ";"],
      ["unterminated string", "SELECT 'oops"],
      ["unterminated block comment", "/* oops SELECT 1"],
      ["unterminated double quote", 'SELECT "oops'],
      ["unterminated backtick", "SELECT `oops"],
      ["unterminated bracket", "SELECT [oops"],
    ];

    for (const [label, sql] of rejected) {
      assert.throws(
        () => validateReadOnlySelect(sql),
        `validateReadOnlySelect must reject ${label}: ${sql}`,
      );
      assert.throws(
        () => queryRoomAt(dir, sql),
        `queryRoomAt must reject ${label}: ${sql}`,
      );
    }

    // Spot-check CLI subprocess refusals across write, ATTACH, and multi-statement
    for (const sql of [
      "DELETE FROM messages WHERE id = 1",
      "ATTACH DATABASE ':memory:' AS aux",
      "SELECT 1; SELECT 2",
      "PRAGMA query_only = 0",
    ]) {
      const res = runCli(["query", sql], { dir });
      assert.notEqual(res.status, 0, `CLI must fail for: ${sql}`);
      assert.equal(res.stdout, "", `CLI must not print rows for rejected SQL: ${sql}`);
      assert.ok(res.stderr.length > 0, `CLI must explain refusal on stderr for: ${sql}`);
    }

    assert.deepEqual(roomSnapshot(rw), before, "refused queries must leave room state unchanged");
  } finally {
    rw.close();
  }
});

// --- Row bounds, serialized byte bounds, and deterministic pagination ------

test("row bounds default to 100, cap at 1,000, and paginate deterministically with next_offset", () => {
  assert.equal(DEFAULT_QUERY_LIMIT, 100);
  assert.equal(MAX_QUERY_LIMIT, 1000);

  const dir = freshRoomDir();
  const rw = openDb();
  try {
    // Insert 150 rows efficiently in one transaction
    rw.exec("BEGIN");
    const ins = rw.prepare("INSERT INTO messages (sender, kind, body, ts) VALUES (?, 'chat', ?, ?)");
    for (let i = 1; i <= 150; i++) {
      ins.run("bob", `msg-${String(i).padStart(4, "0")}`, "2026-12-13T00:00:00.000Z");
    }
    rw.exec("COMMIT");

    const sql = "SELECT id, body FROM messages ORDER BY id";

    // Default limit = 100 -> 100 rows + next_offset = 100
    const p1 = queryRoomAt(dir, sql);
    assert.equal(p1.limit, 100);
    assert.equal(p1.offset, 0);
    assert.equal(p1.row_count, 100);
    assert.equal(p1.truncated, true);
    assert.equal(p1.truncated_by, "rows");
    assert.equal(p1.next_offset, 100);
    assert.equal(p1.rows[0].body, "msg-0001");
    assert.equal(p1.rows[99].body, "msg-0100");

    // Second page -> remaining 50 rows + next_offset = null
    const p2 = queryRoomAt(dir, sql, { offset: p1.next_offset });
    assert.equal(p2.offset, 100);
    assert.equal(p2.row_count, 50);
    assert.equal(p2.truncated, false);
    assert.equal(p2.truncated_by, null);
    assert.equal(p2.next_offset, null);
    assert.equal(p2.rows[0].body, "msg-0101");
    assert.equal(p2.rows[49].body, "msg-0150");

    // Exact boundary: 100 rows matching with limit 100 -> next_offset is null
    const exact = queryRoomAt(dir, "SELECT id, body FROM messages WHERE id <= 100 ORDER BY id");
    assert.equal(exact.row_count, 100);
    assert.equal(exact.truncated, false);
    assert.equal(exact.truncated_by, null);
    assert.equal(exact.next_offset, null);

    // User SQL with LIMIT 5000 cannot bypass the default 100-row bound
    const bypass = queryRoomAt(dir, "SELECT id FROM messages ORDER BY id LIMIT 5000");
    assert.equal(bypass.row_count, 100);
    assert.equal(bypass.next_offset, 100);

    // Offset past end returns empty page with next_offset = null
    const past = queryRoomAt(dir, sql, { offset: 500 });
    assert.equal(past.row_count, 0);
    assert.deepEqual(past.rows, []);
    assert.equal(past.next_offset, null);
    assert.equal(past.truncated, false);

    // Add 900 more rows (1,050 total) to verify the 1,000 hard maximum
    rw.exec("BEGIN");
    for (let i = 151; i <= 1050; i++) {
      ins.run("bob", `m${i}`, "2026-12-13T00:00:00.000Z");
    }
    rw.exec("COMMIT");

    const maxPage1 = queryRoomAt(dir, "SELECT id FROM messages ORDER BY id", { limit: 1000 });
    assert.equal(maxPage1.limit, 1000);
    assert.equal(maxPage1.row_count, 1000);
    assert.equal(maxPage1.truncated, true);
    assert.equal(maxPage1.truncated_by, "rows");
    assert.equal(maxPage1.next_offset, 1000);

    const maxPage2 = queryRoomAt(dir, "SELECT id FROM messages ORDER BY id", {
      limit: 1000,
      offset: maxPage1.next_offset,
    });
    assert.equal(maxPage2.row_count, 50);
    assert.equal(maxPage2.truncated, false);
    assert.equal(maxPage2.next_offset, null);

    // Limit > 1,000 is rejected
    assert.throws(() => queryRoomAt(dir, sql, { limit: 1001 }), /1000/);
    assert.throws(() => queryRoomAt(dir, sql, { limit: 0 }), /limit/i);
    assert.throws(() => queryRoomAt(dir, sql, { offset: -1 }), /offset/i);
  } finally {
    rw.close();
  }
});

test("serialized byte limit bounds results and paginates deterministically across pages via next_offset", () => {
  assert.equal(DEFAULT_QUERY_BYTES, 65_536);

  const dir = freshRoomDir();
  const rw = openDb();
  try {
    // 20 rows * ~5 KB each (~100 KB total) -> under 100 rows, but exceeds default 64 KiB byte limit
    rw.exec("BEGIN");
    const ins = rw.prepare("INSERT INTO messages (sender, kind, body, ts) VALUES (?, 'chat', ?, ?)");
    for (let i = 1; i <= 20; i++) {
      const payload = `row-${String(i).padStart(2, "0")}-${"x".repeat(5000)}`;
      ins.run("bob", payload, "2026-12-13T00:00:00.000Z");
    }
    rw.exec("COMMIT");

    const sql = "SELECT id, body FROM messages ORDER BY id";

    // Walk all pages using default byte limit (64 KiB)
    const collected = [];
    let offset = 0;
    let pages = 0;
    while (true) {
      const page = queryRoomAt(dir, sql, { offset });
      pages++;
      assert.ok(page.row_count > 0, "each page must make forward progress");
      assert.equal(
        page.bytes,
        Buffer.byteLength(JSON.stringify(page.rows), "utf8"),
        "reported bytes must match exact UTF-8 serialized rows byte length",
      );
      assert.ok(page.bytes <= DEFAULT_QUERY_BYTES, `page bytes ${page.bytes} exceeded default ${DEFAULT_QUERY_BYTES}`);
      collected.push(...page.rows);
      if (page.next_offset === null) {
        assert.equal(page.truncated, false);
        assert.equal(page.truncated_by, null);
        break;
      }
      assert.equal(page.truncated, true);
      assert.equal(page.truncated_by, "bytes");
      assert.equal(page.next_offset, offset + page.row_count);
      offset = page.next_offset;
    }
    assert.ok(pages >= 2, `expected multiple pages under 64 KiB bound, got ${pages}`);
    assert.equal(collected.length, 20, "all 20 rows must be retrieved with no gaps or duplicates");
    assert.deepEqual(
      collected.map((r) => r.id),
      Array.from({ length: 20 }, (_, i) => i + 1),
    );

    // Tight --max-bytes via CLI (both --json and text output report next_offset)
    const cliPage1 = runCli(
      ["query", "SELECT id, substr(body, 1, 80) AS body FROM messages ORDER BY id", "--max-bytes", "300", "--json"],
      { dir },
    );
    assert.equal(cliPage1.status, 0, cliPage1.stderr);
    const j1 = JSON.parse(cliPage1.stdout);
    assert.equal(j1.truncated, true);
    assert.equal(j1.truncated_by, "bytes");
    assert.ok(j1.bytes <= 300);
    assert.equal(j1.next_offset, j1.row_count);

    const cliText = runCli(
      ["query", "SELECT id, substr(body, 1, 80) AS body FROM messages ORDER BY id", "--max-bytes=300"],
      { dir },
    );
    assert.equal(cliText.status, 0, cliText.stderr);
    assert.match(cliText.stdout, new RegExp(`truncated by bytes; next_offset: ${j1.next_offset}`));

    // A single row larger than max_bytes fails explicitly instead of overflowing or stalling pagination
    assert.throws(
      () => queryRoomAt(dir, sql, { maxBytes: 512 }),
      /exceeding the 512-byte limit/,
    );

    // Multi-byte UTF-8 characters are counted in UTF-8 bytes, not UTF-16 code units
    const utf8 = queryRoomAt(
      dir,
      "WITH items(n, txt) AS (VALUES (1, 'éééééééééé'), (2, '🚀🚀🚀🚀🚀'), (3, 'éééééééééé')) SELECT n, txt FROM items ORDER BY n",
      { maxBytes: 80 },
    );
    assert.equal(utf8.bytes, Buffer.byteLength(JSON.stringify(utf8.rows), "utf8"));
    assert.ok(utf8.bytes <= 80);
    assert.equal(utf8.truncated, true);
    assert.equal(utf8.truncated_by, "bytes");
    assert.equal(utf8.next_offset, utf8.row_count);
  } finally {
    rw.close();
  }
});

// --- CLI argument parsing & formatting -------------------------------------

test("parseQueryArgs validates flags, bounds, and rejects invalid arguments before opening any room", () => {
  assert.deepEqual(parseQueryArgs(["SELECT 1"]), {
    sql: "SELECT 1",
    limit: DEFAULT_QUERY_LIMIT,
    offset: 0,
    maxBytes: DEFAULT_QUERY_BYTES,
    json: false,
  });

  assert.deepEqual(
    parseQueryArgs(["--limit", "25", "--offset=10", "--max-bytes", "4096", "--json", "SELECT 1"]),
    {
      sql: "SELECT 1",
      limit: 25,
      offset: 10,
      maxBytes: 4096,
      json: true,
    },
  );

  // Supports explicit `--` separator and SQL starting with a `-- comment\n`
  assert.deepEqual(parseQueryArgs(["--", "-- note\nSELECT 1"]), {
    sql: "-- note\nSELECT 1",
    limit: DEFAULT_QUERY_LIMIT,
    offset: 0,
    maxBytes: DEFAULT_QUERY_BYTES,
    json: false,
  });
  assert.deepEqual(parseQueryArgs(["-- note\nSELECT 1", "--json"]), {
    sql: "-- note\nSELECT 1",
    limit: DEFAULT_QUERY_LIMIT,
    offset: 0,
    maxBytes: DEFAULT_QUERY_BYTES,
    json: true,
  });

  const invalid = [
    [],
    ["--json"],
    ["SELECT 1", "--limit", "0"],
    ["SELECT 1", "--limit", "-5"],
    ["SELECT 1", "--limit", "1001"],
    ["SELECT 1", "--limit", "abc"],
    ["SELECT 1", "--limit"],
    ["SELECT 1", "--limit", "10", "--limit", "20"],
    ["SELECT 1", "--offset", "-1"],
    ["SELECT 1", "--offset", "1.5"],
    ["SELECT 1", "--offset"],
    ["SELECT 1", "--offset", "0", "--offset", "5"],
    ["SELECT 1", "--max-bytes", "0"],
    ["SELECT 1", "--max-bytes", String(MIN_QUERY_BYTES - 1)],
    ["SELECT 1", "--max-bytes", String(MAX_QUERY_BYTES + 1)],
    ["SELECT 1", "--max-bytes", "abc"],
    ["SELECT 1", "--max-bytes"],
    ["SELECT 1", "--unknown"],
    ["SELECT 1", "-n", "5"],
  ];
  for (const args of invalid) {
    assert.throws(() => parseQueryArgs(args), `parseQueryArgs must reject ${JSON.stringify(args)}`);
  }

  assert.match(QUERY_USAGE, /^usage: squad query\b/);
});

test("formatQueryResult renders columns, NULLs, escaped tabs/newlines, empty sets, and next_offset footer", () => {
  const empty = formatQueryResult({
    columns: ["id"],
    rows: [],
    row_count: 0,
    limit: 100,
    offset: 0,
    next_offset: null,
    truncated: false,
    truncated_by: null,
    bytes: 2,
    max_bytes: DEFAULT_QUERY_BYTES,
  });
  assert.equal(empty, "0 rows\n");

  const page = formatQueryResult({
    columns: ["id", "note"],
    rows: [
      { id: 1, note: null },
      { id: 2, note: "a\tb\nc" },
    ],
    row_count: 2,
    limit: 2,
    offset: 4,
    next_offset: 6,
    truncated: true,
    truncated_by: "rows",
    bytes: 42,
    max_bytes: DEFAULT_QUERY_BYTES,
  });
  assert.equal(
    page,
    "id\tnote\n1\tNULL\n2\ta\\tb\\nc\n(2 rows, 42 bytes, offset 4; truncated by rows; next_offset: 6)\n",
  );
});
