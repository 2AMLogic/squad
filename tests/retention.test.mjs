import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Retention window and `squad prune` (#404). Rows are aged by rewriting their
// timestamps, so nothing here sleeps.

const scratch = mkdtempSync(join(tmpdir(), "squad-test-retention-"));
process.env.SQUAD_DIR = join(scratch, "boot");
delete process.env.SQUAD_RETENTION_DAYS;
const { openDb, ROOM_TABLES } = await import("../dist/db.js");
const { Squad, receiveCrossRoomRequest } = await import("../dist/core.js");
const { runWait } = await import("../dist/wait.js");
const { parseDuration, formatDuration, retentionDays, formatPruneReport } =
  await import("../dist/retention.js");
const { compactNodeRevisions } = await import("../dist/nodes.js");
const { parsePruneArgs } = await import("../dist/cli.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

let rooms = 0;
function freshRoom() {
  process.env.SQUAD_DIR = join(scratch, `room-${++rooms}`);
  return openDb();
}

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

/** Age every message with id <= maxId by `days`. */
function ageMessages(db, maxId, days) {
  db.prepare("UPDATE messages SET ts = ? WHERE id <= ?").run(ago(days), maxId);
}

/** Make `persona` look gone for `days`: every session expired, member row old. */
function ageHolder(db, persona, days) {
  db.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ? WHERE persona = ?").run(
    ago(days),
    ago(days),
    persona,
  );
  db.prepare("UPDATE members SET last_seen = ? WHERE persona = ?").run(ago(days), persona);
  db.prepare("UPDATE claims SET created_ts = ? WHERE persona = ?").run(ago(days), persona);
}

function snapshot(db) {
  return Object.fromEntries(
    ROOM_TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]),
  );
}

function crossRoom(db, squad, body = "can your room answer this?") {
  return receiveCrossRoomRequest(db, squad.roomDir, {
    body,
    originRoom: join(scratch, "elsewhere"),
    originPersona: "far-agent",
  });
}

test("SQUAD_RETENTION_DAYS defaults to 3 and parses fractions and 0", () => {
  assert.equal(retentionDays(), 3);
  process.env.SQUAD_RETENTION_DAYS = "0.5";
  assert.equal(retentionDays(), 0.5);
  process.env.SQUAD_RETENTION_DAYS = "0";
  assert.equal(retentionDays(), 0);
  process.env.SQUAD_RETENTION_DAYS = "bogus";
  assert.equal(retentionDays(), 3);
  delete process.env.SQUAD_RETENTION_DAYS;
});

test("parseDuration accepts s/m/h/d/w, defaults to days, rejects junk", () => {
  assert.equal(parseDuration("3d"), 3 * DAY);
  assert.equal(parseDuration("36h"), 36 * 3_600_000);
  assert.equal(parseDuration("2w"), 14 * DAY);
  assert.equal(parseDuration("90m"), 90 * 60_000);
  assert.equal(parseDuration("1.5"), 1.5 * DAY);
  for (const bad of ["", "0", "-1d", "3x", "d", "3 days"]) assert.throws(() => parseDuration(bad), /invalid duration/);
  assert.equal(formatDuration(3 * DAY), "3d");
  assert.equal(formatDuration(36 * 3_600_000), "36h");
});

test("parsePruneArgs: flags, default window, usage errors", () => {
  assert.deepEqual(parsePruneArgs([]), { olderThanMs: 3 * DAY, dryRun: false, includeHandoffs: false, json: false });
  assert.deepEqual(parsePruneArgs(["--dry-run", "--older-than", "7d", "--json"]), {
    olderThanMs: 7 * DAY,
    dryRun: true,
    includeHandoffs: false,
    json: true,
  });
  assert.equal(parsePruneArgs(["--older-than=12h"]).olderThanMs, 12 * 3_600_000);
  assert.throws(() => parsePruneArgs(["--older-than"]), /usage: squad prune/);
  assert.throws(() => parsePruneArgs(["everything"]), /usage: squad prune/);
  process.env.SQUAD_RETENTION_DAYS = "0";
  try {
    assert.throws(() => parsePruneArgs([]), /--older-than/);
    assert.equal(parsePruneArgs(["--older-than", "1d"]).olderThanMs, DAY);
  } finally {
    delete process.env.SQUAD_RETENTION_DAYS;
  }
});

test("join returns only messages inside the window and reports the backlog", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  for (let i = 0; i < 5; i++) bob.send(`old ${i}`);
  ageMessages(db, bob.read(1).at(-1).id, 10);
  bob.send("fresh");
  const alice = new Squad(db, "alice");
  const joined = alice.join();
  assert.deepEqual(
    joined.recent.map((m) => m.body),
    ["fresh"],
  );
  assert.equal(joined.backlog.messages, 5);
  assert.match(joined.backlog.hint, /5 message\(s\) older than 3d: run \/squad:prune/);
  // Plain history (`squad read`) is unchanged.
  assert.equal(alice.read(30).length, 6);

  process.env.SQUAD_RETENTION_DAYS = "0";
  try {
    const off = new Squad(db, "carol").join();
    assert.equal(off.recent.length, 6);
    assert.equal(off.backlog, undefined);
  } finally {
    delete process.env.SQUAD_RETENTION_DAYS;
  }
});

test("check and squad wait skip messages older than the window but consume past them", async () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  bob.send("@alice ancient question");
  ageMessages(db, bob.read(1).at(-1).id, 10);
  const alice = new Squad(db, "alice");
  // First touch with no history: cursor seeds at 0, so everything is "unread".
  assert.deepEqual(alice.check({ peek: true }), []);
  assert.deepEqual(alice.peekUnread(), []);
  bob.send("@alice current question");
  assert.deepEqual(
    alice.check({ peek: true }).map((m) => m.body),
    ["@alice current question"],
  );

  const clock = { now: () => Date.now(), sleep: async () => {} };
  const r = await runWait(alice, db, { clock, maxSeconds: 0, sessionKey: "w1", parkMinutes: 45 });
  assert.deepEqual(
    r.messages.map((m) => m.body),
    ["@alice current question"],
  );
  assert.equal(r.backlog.messages, 1);
  assert.deepEqual(alice.check(), [], "the cursor moved past the old message too");
});

test("cross-room requests older than the window expire from join, check, wait and next", async () => {
  const db = freshRoom();
  const alice = new Squad(db, "alice");
  alice.join();
  const old = crossRoom(db, alice, "stale ask from last month");
  db.prepare("UPDATE message_routes SET created_ts = ? WHERE message_id = ?").run(ago(20), old.id);
  db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(ago(20), old.id);

  assert.deepEqual(alice.crossRoomRequests(), []);
  assert.equal(alice.checkSummary().cross_room_request_count, 0);
  assert.deepEqual(alice.join().cross_room_requests, []);
  const clock = { now: () => Date.now(), sleep: async () => {} };
  const r = await runWait(alice, db, { clock, maxSeconds: 0, sessionKey: "w1", parkMinutes: 45 });
  assert.deepEqual(r.board.cross_room_requests, []);
  assert.doesNotMatch(r.next.text, /stale ask/);
  assert.equal(r.backlog.cross_room_requests, 1);
  // Nothing was sent back: no reply route, no delivery.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM route_deliveries").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message_routes WHERE direction = 'reply'").get().n, 0);
  // The read-only doctor still sees it as drift.
  assert.equal(alice.crossRoomRequests(Date.now(), { includeExpired: true }).length, 1);
  assert.ok(alice.roomDoctor().findings.some((f) => f.category === "cross_room_request"));

  const fresh = crossRoom(db, alice, "a live ask");
  assert.deepEqual(
    alice.crossRoomRequests().map((c) => c.message_id),
    [fresh.id],
  );
});

test("join auto-releases claims whose holder has been gone longer than the window, in one line", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  bob.claim("src/a.ts");
  bob.claim("src/b.ts");
  const carol = new Squad(db, "carol");
  carol.claim("src/c.ts");
  const dave = new Squad(db, "dave");
  dave.claim("src/d.ts");
  ageHolder(db, "bob", 10);
  // dave is stale (lease expired) but only for an hour: his claim stays.
  db.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ? WHERE persona = 'dave'").run(
    ago(1 / 24),
    ago(1 / 24),
  );
  db.prepare("UPDATE members SET last_seen = ? WHERE persona = 'dave'").run(ago(1 / 24));

  const alice = new Squad(db, "alice");
  const joined = alice.join();
  assert.deepEqual(
    joined.claims.map((c) => c.path),
    ["src/c.ts", "src/d.ts"],
  );
  const lines = db
    .prepare("SELECT body FROM messages WHERE sender = 'alice' AND kind = 'system' AND body LIKE 'released %'")
    .all();
  assert.equal(lines.length, 1);
  assert.match(lines[0].body, /^released 2 stale claims whose holders have been gone over 3d: src\/a\.ts \(bob\), src\/b\.ts \(bob\)$/);
  // A second join finds nothing more to release and posts nothing.
  alice.join();
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body LIKE 'released %'").get().n,
    1,
  );
});

/** A room with old and new state of every kind prune must tell apart. */
function seededRoom() {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const alice = new Squad(db, "alice");
  alice.join();
  const goal = bob.goalAdd("an old goal still open");
  const done = bob.goalAdd("an old finished goal");
  bob.goalDone(done.id);
  const review = bob.reviewOpen("alice", "please check the parser");
  const card = bob.cardCreate({ title: "Old card", question: "Is it old?" });
  bob.claim("old/stale.ts");
  alice.claim("live/claim.ts");
  for (let i = 0; i < 4; i++) bob.send(`chatter ${i}`);
  const ask = crossRoom(db, alice, "an ancient cross-room ask");
  const lastOld = ask.id;
  // Age everything so far, the goals/review/card included: prune must keep
  // them on status, not on age.
  ageMessages(db, lastOld, 10);
  db.prepare("UPDATE message_routes SET created_ts = ? WHERE message_id = ?").run(ago(10), ask.id);
  db.prepare("UPDATE goals SET created_ts = ?").run(ago(10));
  db.prepare("UPDATE review_requests SET created_ts = ?").run(ago(10));
  db.prepare("UPDATE science_cards SET created_ts = ?, updated_ts = ?").run(ago(10), ago(10));
  ageHolder(db, "bob", 10);
  alice.send("a fresh message");
  return { db, alice, bob, goal, review, card, lastOld };
}

test("prune --dry-run reports counts and changes nothing", () => {
  const { db, alice } = seededRoom();
  const before = snapshot(db);
  const report = alice.prune({ olderThanMs: 3 * DAY, dryRun: true });
  assert.equal(report.dry_run, true);
  assert.ok(report.messages > 5, `messages ${report.messages}`);
  assert.equal(report.cross_room_requests, 1);
  assert.deepEqual(report.claims, [{ path: "old/stale.ts", persona: "bob" }]);
  assert.equal(report.kept.open_goals, 1);
  assert.equal(report.kept.open_reviews, 1);
  assert.equal(report.kept.claims, 1);
  assert.deepEqual(snapshot(db), before);
});

test("prune deletes old rows and keeps goals, live claims, open reviews, cards and cursors", () => {
  const { db, alice, bob, goal, review, card, lastOld } = seededRoom();
  const cursorsBefore = db.prepare("SELECT * FROM cursors ORDER BY persona").all();
  const sessionCursorsBefore = db.prepare("SELECT * FROM session_cursors ORDER BY session_id").all();
  const dry = alice.prune({ olderThanMs: 3 * DAY, dryRun: true });
  const report = alice.prune({ olderThanMs: 3 * DAY });
  assert.equal(report.dry_run, false);
  assert.equal(report.messages, dry.messages, "the dry run predicted the real run");
  assert.equal(report.cross_room_requests, 1);

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id <= ?").get(lastOld).n, 0);
  assert.deepEqual(
    db.prepare("SELECT body FROM messages").all().map((m) => m.body),
    ["a fresh message"],
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message_routes").get().n, 0);
  assert.deepEqual(
    db.prepare("SELECT path FROM claims").all().map((c) => c.path),
    ["live/claim.ts"],
  );
  assert.equal(alice.goals().length, 1);
  assert.equal(alice.goals()[0].id, goal.id);
  assert.equal(alice.goals(true).length, 2, "done goals are not pruned either");
  assert.equal(alice.reviewGet(review.id).status, "pending");
  assert.equal(alice.cardGet(card.id).title, "Old card");
  assert.deepEqual(db.prepare("SELECT * FROM cursors ORDER BY persona").all(), cursorsBefore);
  assert.deepEqual(db.prepare("SELECT * FROM session_cursors ORDER BY session_id").all(), sessionCursorsBefore);

  // Ids are never reused, so cursors stay meaningful.
  const next = bob.send("after the prune");
  assert.ok(next.id > lastOld);
  assert.deepEqual(
    alice.check().map((m) => m.body),
    ["after the prune"],
  );

  // A second run finds nothing.
  const again = alice.prune({ olderThanMs: 3 * DAY });
  assert.equal(again.messages, 0);
  assert.equal(again.claims.length, 0);
  assert.equal(alice.backlog(), null);
});

test("prune keeps old messages a pending reply delivery or a relay still needs", () => {
  const db = freshRoom();
  const alice = new Squad(db, "alice");
  for (let i = 0; i < 3; i++) alice.send(`old ${i}`);
  const [m1, m2, m3] = alice.read(3);
  db.prepare(
    `INSERT INTO route_deliveries (delivery_id, request_id, message_id, dest_room, recipient, status, created_ts)
     VALUES ('d1', 'r1', ?, '/elsewhere', 'far', 'pending', ?)`,
  ).run(m1.id, ago(10));
  db.prepare("INSERT INTO relay_cursors (target, last_message_id) VALUES ('https://collector/v1/logs', ?)").run(m2.id);
  ageMessages(db, m3.id, 10);
  const report = alice.prune({ olderThanMs: 3 * DAY });
  assert.equal(report.messages, 1, "only m2: m1 awaits delivery, m3 is not relayed yet");
  assert.equal(report.kept.pending_deliveries, 1);
  assert.equal(report.kept.unshipped, 1);
  assert.deepEqual(
    db.prepare("SELECT id FROM messages ORDER BY id").all().map((m) => m.id),
    [m1.id, m3.id],
  );
});

// Disk space (#419). SQLite keeps the pages of deleted rows on its free list,
// so the deletions alone leave the room as large as before; the VACUUM after
// them is what hands the space back. Sizes come straight from the filesystem.

/** What the room takes on disk, `squad.db` + `-wal`, read without SQLite. */
function roomBytes(db) {
  const { file } = db.prepare("PRAGMA database_list").get();
  return ["", "-wal"].reduce(
    (bytes, suffix) => bytes + (existsSync(file + suffix) ? statSync(file + suffix).size : 0),
    0,
  );
}

/** Every statement a connection is handed afterwards, through exec() or prepare(). */
function loggedStatements(db) {
  const sql = [];
  for (const method of ["exec", "prepare"]) {
    const original = db[method].bind(db);
    db[method] = (source) => {
      sql.push(String(source));
      return original(source);
    };
  }
  return sql;
}

const reclamation = (sql) => sql.filter((s) => /^(VACUUM|PRAGMA wal_checkpoint)/.test(s));

/** A room holding `count` aged 3 KB messages around one fresh one. */
function bulkyRoom(count = 600) {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  // Rows go in through one transaction: each send() commits on its own.
  const insert = db.prepare("INSERT INTO messages (sender, kind, body, ts) VALUES ('bob', 'chat', ?, ?)");
  db.exec("BEGIN");
  for (let i = 0; i < count; i++) insert.run(`${i} ${"x".repeat(3000)}`, ago(10));
  db.exec("COMMIT");
  bob.send("a fresh message");
  return { db, bob };
}

const freedLine = /disk: [\d.]+ [KM]B before, [\d.]+ [KM]B after \(squad\.db \+ -wal\): [\d.]+ [KM]B freed/;

test("the prune summary reports measured disk changes even when another connection changes the size", () => {
  const db = freshRoom();
  const base = new Squad(db, "alice").prune({ olderThanMs: 3 * DAY });
  db.close();

  for (const [overrides, afterKB, expected] of [
    [{ dry_run: true, messages: 1 }, 276, "grew by 20 KB (dry run)"],
    [{}, 276, "grew by 20 KB (nothing deleted)"],
    [{ messages: 1 }, 276, "grew by 20 KB"],
    [{ dry_run: true }, 240, "shrank by 16 KB (dry run)"],
    [{}, 240, "shrank by 16 KB (nothing deleted)"],
    [{ messages: 1, vacuum_deferred: "room busy" }, 276, "grew by 20 KB; vacuum deferred: room busy"],
  ]) {
    const report = {
      ...base,
      ...overrides,
      bytes_before: 256 * 1024,
      bytes_after: afterKB * 1024,
      bytes_freed: (256 - afterKB) * 1024,
    };
    const line = formatPruneReport(report).trimEnd().split("\n").at(-1);
    assert.equal(line, `disk: 256 KB before, ${afterKB} KB after (squad.db + -wal): ${expected}`);
  }
});

test("a prune that deletes rows returns their pages to the filesystem and reports the bytes", () => {
  const { db, bob } = bulkyRoom();
  const before = roomBytes(db);
  assert.ok(before > 1_000_000, `the room is large enough to shrink (${before} bytes)`);

  const report = bob.prune({ olderThanMs: 3 * DAY });
  const after = roomBytes(db);
  assert.ok(after < before / 2, `squad.db + -wal shrink on disk: ${before} -> ${after}`);
  assert.equal(report.bytes_before, before);
  assert.equal(report.bytes_after, after);
  assert.equal(report.bytes_freed, before - after);
  assert.equal(report.vacuum_deferred, null);
  assert.match(formatPruneReport(report), freedLine);
  assert.deepEqual(
    db.prepare("SELECT body FROM messages").all().map((m) => m.body),
    ["a fresh message"],
  );
});

test("a prune that deletes nothing, and a dry run, never VACUUM", () => {
  // Nothing has aged out: the file is left alone.
  const quiet = freshRoom();
  new Squad(quiet, "bob").send("still live");
  const idleSql = loggedStatements(quiet);
  const idle = new Squad(quiet, "alice").prune({ olderThanMs: 3 * DAY });
  assert.equal(idle.messages, 0);
  assert.equal(idle.bytes_freed, 0);
  assert.equal(idle.bytes_before, idle.bytes_after);
  assert.equal(idle.vacuum_deferred, null);
  assert.match(formatPruneReport(idle), /disk: [\d.]+ [KM]B \(squad\.db \+ -wal\), unchanged \(nothing deleted\)/);
  assert.deepEqual(reclamation(idleSql), []);

  // A dry run writes nothing, so it reclaims nothing either; the real run that
  // follows is the one that does, once.
  const { db, alice } = seededRoom();
  const sql = loggedStatements(db);
  const dry = alice.prune({ olderThanMs: 3 * DAY, dryRun: true });
  assert.ok(dry.messages > 0);
  assert.match(formatPruneReport(dry), /disk: [\d.]+ [KM]B \(squad\.db \+ -wal\), unchanged \(dry run\)/);
  assert.deepEqual(reclamation(sql), []);
  const real = alice.prune({ olderThanMs: 3 * DAY });
  assert.equal(real.messages, dry.messages);
  assert.deepEqual(reclamation(sql), ["VACUUM", "PRAGMA wal_checkpoint(TRUNCATE)"]);
});

test("a busy VACUUM defers to a note and never fails the prune", () => {
  const { db, bob } = bulkyRoom();
  const other = new DatabaseSync(db.prepare("PRAGMA database_list").get().file);
  // A peer takes the room the moment the deletions commit, before the VACUUM.
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    exec(sql);
    if (sql === "RELEASE squad_prune") other.exec("BEGIN IMMEDIATE");
  };
  db.exec("PRAGMA busy_timeout = 20");
  const before = roomBytes(db);

  const report = bob.prune({ olderThanMs: 3 * DAY });
  assert.ok(report.messages >= 600, `the prune itself succeeded (${report.messages} messages)`);
  assert.deepEqual(
    db.prepare("SELECT body FROM messages").all().map((m) => m.body),
    ["a fresh message"],
  );
  assert.equal(report.bytes_before, before);
  assert.ok(report.bytes_after >= before, "no space was returned");
  assert.equal(report.bytes_freed, report.bytes_before - report.bytes_after);
  assert.match(report.vacuum_deferred, /database is locked/);
  assert.match(report.vacuum_deferred, /squad node compact/);
  const text = formatPruneReport(report);
  assert.ok(text.includes(`vacuum deferred: ${report.vacuum_deferred}`), text);
  assert.doesNotMatch(text, freedLine);

  // The note's remedy: once the room is quiet, the space comes back.
  other.exec("ROLLBACK");
  other.close();
  compactNodeRevisions(db);
  assert.ok(roomBytes(db) < before / 2, `${before} -> ${roomBytes(db)}`);
});

test("a reader holding a snapshot defers the space return without failing the prune", () => {
  const { db, bob } = bulkyRoom();
  // A peer in the middle of a read transaction: it keeps the write-ahead log in place.
  const other = new DatabaseSync(db.prepare("PRAGMA database_list").get().file);
  other.exec("BEGIN");
  other.prepare("SELECT COUNT(*) AS n FROM messages").get();
  db.exec("PRAGMA busy_timeout = 20");
  const before = roomBytes(db);

  const report = bob.prune({ olderThanMs: 3 * DAY });
  assert.ok(report.messages >= 600);
  assert.equal(report.bytes_freed, report.bytes_before - report.bytes_after);
  assert.match(report.vacuum_deferred, /write-ahead log/);
  assert.match(report.vacuum_deferred, /squad node compact/);
  assert.ok(roomBytes(db) >= before, "the old file is still there while the reader holds the log");

  // The note's promise: the next checkpoint returns the space.
  other.exec("COMMIT");
  other.close();
  assert.deepEqual(
    db.prepare("SELECT body FROM messages").all().map((m) => m.body),
    ["a fresh message"],
  );
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);
  assert.ok(roomBytes(db) < before / 2, `${before} -> ${roomBytes(db)}`);
});

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

test("squad prune CLI: --dry-run prints counts, then prunes; --help touches nothing", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "squad-prune-")));
  try {
    execFileSync("git", ["init", "-q", repo]);
    const env = { ...process.env, SQUAD_PERSONA: "alice" };
    delete env.SQUAD_DIR;
    delete env.SQUAD_SESSION_ID;
    delete env.SQUAD_RETENTION_DAYS;
    const run = (...args) => spawnSync(process.execPath, [entry, ...args], { cwd: repo, env, encoding: "utf8" });
    assert.equal(run("send", "hello").status, 0);
    const help = run("prune", "--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /usage: squad prune/);

    const roomDb = new DatabaseSync(join(repo, ".squad", "squad.db"));
    roomDb.prepare("UPDATE messages SET ts = ?").run(ago(10));
    roomDb.close();
    const dry = run("prune", "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry run: would prune rows older than/);
    assert.match(dry.stdout, /messages: +1/);
    assert.match(dry.stdout, /disk: .*\(squad\.db \+ -wal\), unchanged \(dry run\)/);
    assert.match(run("read").stdout, /hello/);

    const real = run("prune", "--json");
    assert.equal(real.status, 0, real.stderr);
    const report = JSON.parse(real.stdout);
    assert.equal(report.dry_run, false);
    assert.equal(report.messages, 1);
    assert.equal(report.vacuum_deferred, null);
    for (const key of ["bytes_before", "bytes_after", "bytes_freed"])
      assert.ok(Number.isInteger(report[key]), `${key} is a byte count`);
    assert.equal(report.bytes_freed, report.bytes_before - report.bytes_after);
    assert.doesNotMatch(run("read").stdout, /hello/);

    assert.match(run("prune").stdout, /disk: .*\(squad\.db \+ -wal\), unchanged \(nothing deleted\)/);

    const bad = run("prune", "--older-than", "soon");
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /invalid duration/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
