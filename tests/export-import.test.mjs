import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { IntegrationLedger } from "../dist/integration-ledger.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Round-trip and safety coverage for `squad export`/`squad import` (#46):
// a WAL-safe way to move a room's full history between repos. Exercises the
// `Squad.exportRoom()`/`Squad.importRoom()` pair directly (the same methods
// the CLI's `export`/`import` subcommands call) rather than the CLI, so
// assertions can inspect row counts/content precisely.

const { openDb, openDbReadOnly, ROOM_TABLES, DEFAULT_SCHEMA_VERSION, SCHEMA_VERSION } = await import("../dist/db.js");
const { Squad, receiveCrossRoomRequest } = await import("../dist/core.js");

const tmpDirs = [];

const REFERENCE = {
  sha256: "",
  room_id: "!fleet:example.org",
  event_id: "",
  size: 1234,
  content_type: "image/png",
  filename: "plot.png",
  created_ts: "2026-12-18T00:00:00.000Z",
};

/** One image reference, written as `squad blob put` records it. */
function insertRef(db, eventId, sha256, roomId = REFERENCE.room_id) {
  const { created_ts, size, content_type, filename } = REFERENCE;
  db.prepare(
    "INSERT INTO blob_refs (sha256, room_id, event_id, size, content_type, filename, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(sha256, roomId, eventId, size, content_type, filename, created_ts);
  return { ...REFERENCE, sha256, room_id: roomId, event_id: eventId };
}

const readRefs = (db) =>
  db
    .prepare("SELECT sha256, room_id, event_id, size, content_type, filename, created_ts FROM blob_refs ORDER BY sha256")
    .all()
    .map((row) => ({ ...row }));

/** A fresh, isolated room directory + its open Squad(db, persona). */
function freshRoom(persona = "claude") {
  const dir = mkdtempSync(join(tmpdir(), "squad-export-import-"));
  tmpDirs.push(dir);
  process.env.SQUAD_DIR = dir;
  const db = openDb();
  return { dir, db, squad: new Squad(db, persona) };
}

test.after(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

test("round-trip export -> import preserves row counts and content across every table", async () => {
  const src = freshRoom("claude");
  const codex = new Squad(src.db, "codex");
  // Durable automatic identity reservations must travel with the room.
  const automatic = new Squad(src.db);
  automatic.join();

  // messages, members, sessions (via send/touch)
  src.squad.send("hello from claude");
  codex.send("hi back from codex");
  // cursors, session_cursors (via check -- advances the reader's cursor)
  src.squad.check();
  codex.check();
  // goals
  const goal = src.squad.goalAdd("prove the lemma");
  src.squad.goalDone(goal.id);
  // claims
  src.squad.claim("src/foo.ts");
  // divergence_rounds, divergence_submissions
  const round = src.squad.divergeOpen("approach", { expectedParticipants: ["claude", "codex"] });
  src.squad.divergeSubmit(round.id, "my independent take");
  // review_requests
  src.squad.reviewOpen("codex", "please check this");
  // message_routes, route_deliveries (#144): a cross-room request from another
  // room, answered here, so a delivery row exists alongside the routes.
  const origin = freshRoom("alice");
  const ask = receiveCrossRoomRequest(src.db, src.dir, {
    body: "cross-room ask",
    originRoom: origin.dir,
    originPersona: "alice",
  });
  assert.equal(src.squad.reply(ask.id, "cross-room answer").delivery.status, "delivered");
  // science_cards, science_card_transitions, science_card_evidence
  const card = src.squad.cardCreate({ title: "t", question: "does it hold?" });
  src.squad.cardTransition(card.id, "DIVERGE", "moving forward");
  src.squad.cardEvidenceAdd(card.id, "literature", "some-paper", "supports it");

  execFileSync("git", ["init", "-q", src.dir]);
  execFileSync("git", ["-C", src.dir, "remote", "add", "origin", "https://example.org/research.git"]);
  src.squad.integrationSet({ repository: src.dir, remote: "origin", branch: "main", build_command: "false", steward: "claude" }, 0);
  const ledger = new IntegrationLedger(src.db, "executor");
  const node = src.squad.nodeUpdate(card.id, src.squad.nodeGet(card.id).revision, { artifacts: [{ path: "proof", commit: "a".repeat(40) }] });
  const attempt = src.squad.nodeSubmit(card.id, node.revision, "export", 1);
  const { token } = ledger.claim(attempt.id);
  ledger.append(attempt.id, 0, { kind: "failure", stage: "build", message: "retained failure evidence" }, token);
  ledger.release(attempt.id, token);
  const review = src.squad.nodeClaim(card.id, node.revision, "codex").review;
  // Storage fixture only; real executor receipt round trips are covered in
  // nodes-review-adversarial.test.mjs. This never represents verified evidence.
  const failedReview = {
    id: "export-failure",
    status: "failed",
    node_id: card.id,
    revision: node.revision,
  };
  src.db
    .prepare("INSERT INTO node_reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      failedReview.id,
      "export-failure",
      review.id,
      card.id,
      node.revision,
      "{}",
      JSON.stringify(failedReview),
      0,
    );
  src.db
    .prepare("INSERT INTO node_review_builds VALUES (?, ?)")
    .run(
      failedReview.id,
      JSON.stringify({ exit_code: 1, clean: false, output: "storage fixture" }),
    );
  // Storage fixture for an unverified archived outline. Real Git publication,
  // restart recovery and export/import are covered in outline.test.mjs.
  const outline = src.squad.outlineRender();
  const outlineAttempt = ledger.submit({
    request_key: "outline:export-storage",
    config_revision: 1,
    commits: ["b".repeat(40)],
    selection: { paths: ["SQUAD_OUTLINE.md"] },
  });
  src.db
    .prepare("INSERT INTO outline_publications VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      "export-storage",
      "SQUAD_OUTLINE.md",
      outline.version,
      outline.content,
      1,
      "a".repeat(40),
      null,
      "b".repeat(40),
      outlineAttempt.id,
    );
  // blob_refs (#454): storage fixture only; real transfers over the safehouse
  // socket are covered in tests/blob.test.mjs.
  const stored = insertRef(src.db, "$stored", "a".repeat(64));
  src.squad.stewardTick();
  src.squad.integrationUnset(1);
  const beforeAttempts = src.squad.integrationAttempts();
  const beforeIntegration = src.squad.integrationGet();

  const beforeCounts = {};
  for (const t of ROOM_TABLES) {
    beforeCounts[t] = src.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    assert.ok(beforeCounts[t] > 0, `expected ${t} to be non-empty before export`);
  }
  const beforeMessages = src.db.prepare("SELECT * FROM messages ORDER BY id").all();
  // Every message carries its posting session (#135), and two personas'
  // sessions are distinct, so the round-trip below exercises real values.
  // A routed arrival (#144) deliberately carries none: its sender's session
  // belongs to another room.
  for (const m of beforeMessages)
    if (m.id !== ask.id) assert.ok(m.session_id, `message ${m.id} has a session_id`);
  const claudeMsg = beforeMessages.find((m) => m.body === "hello from claude");
  const codexMsg = beforeMessages.find((m) => m.body === "hi back from codex");
  assert.notEqual(claudeMsg.session_id, codexMsg.session_id);
  const beforeCards = src.db.prepare("SELECT * FROM science_cards ORDER BY id").all();
  const beforeRefs = readRefs(src.db);

  const exportDir = mkdtempSync(join(tmpdir(), "squad-export-file-"));
  tmpDirs.push(exportDir);
  const exportPath = join(exportDir, "room.db");
  const exportCounts = await src.squad.exportRoom(exportPath);
  assert.ok(existsSync(exportPath), "export file was created");
  assert.deepEqual(exportCounts, beforeCounts, "exportRoom's reported counts match the source room");

  const dest = freshRoom("claude");
  for (const t of ROOM_TABLES) {
    assert.equal(dest.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, `${t} starts empty in a fresh room`);
  }

  const importCounts = dest.squad.importRoom(exportPath);
  assert.deepEqual(importCounts, beforeCounts, "importRoom's reported counts match the source room");

  for (const t of ROOM_TABLES) {
    const n = dest.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    assert.equal(n, beforeCounts[t], `${t} row count preserved after import`);
  }
  assert.deepEqual(dest.squad.integrationGet(), beforeIntegration);
  assert.deepEqual(dest.squad.integrationAttempts(), beforeAttempts);
  const afterMessages = dest.db.prepare("SELECT * FROM messages ORDER BY id").all();
  assert.deepEqual(afterMessages, beforeMessages, "message content (including ids) preserved verbatim");
  assert.deepEqual(
    afterMessages.map((m) => m.session_id),
    beforeMessages.map((m) => m.session_id),
    "messages.session_id round-trips through export/import (#135)",
  );
  const afterCards = dest.db.prepare("SELECT * FROM science_cards ORDER BY id").all();
  assert.deepEqual(afterCards, beforeCards, "science card content preserved verbatim");
  assert.deepEqual(readRefs(dest.db), [stored], "image references round-trip verbatim, ids included");

  // Imported rows keep their original ids, and AUTOINCREMENT correctly
  // resumes past the imported max id (no collision on a post-import write).
  const newMsg = dest.squad.send("post-import message");
  assert.ok(newMsg.id > beforeMessages[beforeMessages.length - 1].id, "new id is past every imported id");
});

test("export captures pending (uncheckpointed) WAL writes", async () => {
  const src = freshRoom("claude");
  src.squad.send("not yet checkpointed");
  // No explicit PRAGMA wal_checkpoint here -- exportRoom must still see it.
  const exportDir = mkdtempSync(join(tmpdir(), "squad-export-file-"));
  tmpDirs.push(exportDir);
  const exportPath = join(exportDir, "room.db");
  await src.squad.exportRoom(exportPath);

  const copy = new DatabaseSync(exportPath, { readOnly: true });
  const rows = copy.prepare("SELECT body FROM messages").all();
  copy.close();
  assert.deepEqual(
    rows.map((r) => r.body),
    ["not yet checkpointed"],
  );
});

test("export refuses to overwrite an existing file", async () => {
  const src = freshRoom("claude");
  src.squad.send("hi");
  const exportDir = mkdtempSync(join(tmpdir(), "squad-export-file-"));
  tmpDirs.push(exportDir);
  const exportPath = join(exportDir, "room.db");
  await src.squad.exportRoom(exportPath);
  await assert.rejects(() => src.squad.exportRoom(exportPath), /refusing to overwrite/);
});

test("import rejects a missing source file", () => {
  const dest = freshRoom("claude");
  assert.throws(() => dest.squad.importRoom("/no/such/path/room.db"), /no such file/);
});

test("import rejects a source with an incompatible schema version", async () => {
  const src = freshRoom("claude");
  src.squad.send("hi");
  const exportDir = mkdtempSync(join(tmpdir(), "squad-export-file-"));
  tmpDirs.push(exportDir);
  const exportPath = join(exportDir, "room.db");
  await src.squad.exportRoom(exportPath);

  // Tamper with the exported artifact's user_version, simulating an export
  // produced by an older/newer, schema-incompatible squad build.
  const tampered = new DatabaseSync(exportPath);
  tampered.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  tampered.close();

  const dest = freshRoom("claude");
  assert.throws(() => dest.squad.importRoom(exportPath), /schema version mismatch/);
  // Rejected cleanly -- no partial writes.
  for (const t of ROOM_TABLES) {
    assert.equal(dest.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, `${t} untouched after rejected import`);
  }
});

test("current exports include routing tables and preserve the messages column order", () => {
  assert.ok(ROOM_TABLES.includes("message_routes"));
  assert.ok(ROOM_TABLES.includes("route_deliveries"));
  const { db } = freshRoom("claude");
  const cols = db.prepare("PRAGMA table_info(messages)").all().map((c) => c.name);
  assert.equal(cols[cols.length - 1], "session_id", "session_id is the last messages column");
});

test("import rejects a schema-9 export (pre-session_id messages) with the clear version error", async () => {
  const src = freshRoom("claude");
  src.squad.send("hi");
  const exportDir = mkdtempSync(join(tmpdir(), "squad-export-file-"));
  tmpDirs.push(exportDir);
  const exportPath = join(exportDir, "room.db");
  await src.squad.exportRoom(exportPath);

  // Reshape the artifact into what a schema-9 build produced: no
  // messages.session_id column, stamped user_version 9. Rebuild the table with
  // the v9 DDL rather than dropping the column in place: an in-place column drop
  // depends on how each SQLite version rewrites the stored schema text.
  const old = new DatabaseSync(exportPath);
  old.exec(`
    CREATE TABLE messages_v9 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'chat',
      body TEXT NOT NULL,
      ts TEXT NOT NULL,
      occurrences INTEGER NOT NULL DEFAULT 1
    );
    INSERT INTO messages_v9 (id, sender, kind, body, ts, occurrences)
      SELECT id, sender, kind, body, ts, occurrences FROM messages;
  `);
  old.exec("DROP TABLE messages");
  old.exec("ALTER TABLE messages_v9 RENAME TO messages");
  old.exec("PRAGMA user_version = 9");
  old.close();

  const dest = freshRoom("claude");
  assert.throws(
    () => dest.squad.importRoom(exportPath),
    /schema version mismatch \(export is v9, this squad build expects v11 or v12 or v13 or v14\)/,
  );
  for (const t of ROOM_TABLES) {
    assert.equal(dest.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, `${t} untouched after rejected import`);
  }
});

test("a v13 room and backup without retry keys retain Safehouse links and image references", async () => {
  const source = freshRoom();
  source.squad.send("existing message");
  const ref = insertRef(source.db, "$image", "a".repeat(64));
  source.db.exec(`
    DROP INDEX safehouse_events_retry_key;
    ALTER TABLE safehouse_events DROP COLUMN retry_key;
    INSERT INTO safehouse_events (room_id, remote_event_id, message_id, direction, target, recorded_at)
      SELECT '!fleet:example.org', '$old', id, 'inbound', 'safehouse:test', ts FROM messages;
  `);
  const path = join(source.dir, "backup.db");
  await source.squad.exportRoom(path);
  source.db.close();

  const reopened = openDb();
  const dest = freshRoom();
  try {
    assert.equal(dest.squad.importRoom(path).messages, 1);
    for (const db of [reopened, dest.db]) {
      assert.deepEqual(readRefs(db), [ref]);
      const row = db.prepare(`SELECT body, retry_key FROM safehouse_events JOIN messages ON messages.id = message_id
        WHERE remote_event_id = '$old'`).get();
      assert.equal(row.body, "existing message");
      assert.equal(row.retry_key, null);
    }
  } finally {
    reopened.close();
    dest.db.close();
  }
});

test("Safehouse provenance is required for v12 exports and optional for legacy v11 exports", async () => {
  const source = freshRoom();
  source.squad.send("before Safehouse");
  const path = join(source.dir, "backup.db");
  await source.squad.exportRoom(path);
  const backup = new DatabaseSync(path);
  const dest = freshRoom();
  try {
    backup.exec(`
      DROP TRIGGER safehouse_events_detach_message;
      DROP TRIGGER safehouse_events_reused_id;
      DROP TABLE safehouse_events;
    `);
    assert.throws(() => dest.squad.importRoom(path), /missing table\(s\): safehouse_events/);
    assert.equal(dest.db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
    backup.exec("PRAGMA user_version = 12");
    assert.throws(() => dest.squad.importRoom(path), /missing table\(s\): safehouse_events/);
    assert.equal(dest.db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
    backup.exec("PRAGMA user_version = 11");
    const legacy = dest.squad.importRoom(path);
    assert.equal(legacy.messages, 1);
    assert.equal(dest.db.prepare("SELECT body FROM messages").get().body, "before Safehouse");
  } finally {
    backup.close();
  }
});

test("image references are required of v13 exports, and a v11 or v12 export imports without them", async () => {
  const source = freshRoom();
  source.squad.send("before image references");
  insertRef(source.db, "$pre existing", "c".repeat(64));
  const path = join(source.dir, "backup.db");
  await source.squad.exportRoom(path);
  const backup = new DatabaseSync(path);
  try {
    // Neither older version had the table.
    backup.exec("DROP TABLE blob_refs");
    assert.throws(() => freshRoom().squad.importRoom(path), /missing table\(s\): blob_refs/);

    for (const version of [12, 11]) {
      backup.exec(`PRAGMA user_version = ${version}`);
      if (version === 11)
        backup.exec("DROP TRIGGER safehouse_events_detach_message; DROP TRIGGER safehouse_events_reused_id; DROP TABLE safehouse_events");
      const dest = freshRoom();
      const counts = dest.squad.importRoom(path);
      assert.equal(counts.messages, 1, `a v${version} export imports`);
      assert.equal(counts.blob_refs, 0, `a v${version} export is reported as holding no references`);
      assert.deepEqual(readRefs(dest.db), [], `v${version}: empty reference state`);
    }
  } finally {
    backup.close();
  }
});

for (const version of [11, 12]) {
  test(`a v${version} backup with a leftover blob_refs table imports no image references`, async () => {
    const source = freshRoom();
    source.squad.send("keep this message");
    insertRef(source.db, "$stale", "a".repeat(64));
    // Model an older CLI reopening a newer database. Its backup retains tables the older CLI never managed.
    source.db.exec(`PRAGMA user_version = ${version}`);
    const path = join(source.dir, "backup.db");
    await source.squad.exportRoom(path);

    const dest = freshRoom();
    const counts = dest.squad.importRoom(path);
    assert.equal(counts.messages, 1);
    assert.equal(counts.blob_refs, 0);
    assert.deepEqual(readRefs(dest.db), []);
  });
}

test("image references are room state: clear empties them, they travel alone, and a room holding only them is not empty", async () => {
  const src = freshRoom("claude");
  const only = insertRef(src.db, "$only", "b".repeat(64));
  const counts = Object.fromEntries(ROOM_TABLES.map((t) => [t, t === "blob_refs" ? 1 : 0]));
  const path = join(src.dir, "refs-only.db");
  assert.deepEqual(await src.squad.exportRoom(path), counts, "a room with no messages still exports its references");

  const dest = freshRoom("claude");
  assert.deepEqual(dest.squad.importRoom(path), counts);
  assert.deepEqual(readRefs(dest.db), [only]);
  assert.throws(() => dest.squad.importRoom(path), /refusing to import into a non-empty room \(blob_refs: 1\)/);

  dest.squad.clear();
  assert.deepEqual(readRefs(dest.db), [], "clear wipes the references with the rest of the room");
  assert.deepEqual(dest.squad.importRoom(path), counts);
});

test("opening a v12 room adds blob_refs and stamps v13 without touching its rows; only v11 to v14 are readable", () => {
  const { db } = freshRoom("claude");
  db.prepare("INSERT INTO messages (sender, kind, body, ts) VALUES ('claude', 'chat', 'older room', '2026-01-01T00:00:00.000Z')").run();
  db.exec("DROP TABLE blob_refs; PRAGMA user_version = 12");
  db.close();

  const v12 = openDbReadOnly();
  assert.equal(v12.prepare("PRAGMA user_version").get().user_version, 12);
  v12.close();
  const reopened = openDb();
  try {
    assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, DEFAULT_SCHEMA_VERSION);
    assert.equal(reopened.prepare("SELECT body FROM messages").get().body, "older room");
    assert.equal(reopened.prepare("SELECT COUNT(*) AS n FROM blob_refs").get().n, 0);
    for (const version of [10, SCHEMA_VERSION + 1]) {
      reopened.exec(`PRAGMA user_version = ${version}`);
      assert.throws(() => openDbReadOnly(), /cannot be inspected by this build/);
    }
  } finally {
    reopened.close();
  }
});

test("import rejects a source missing squad's tables (not a squad export)", () => {
  const dest = freshRoom("claude");
  const notExportDir = mkdtempSync(join(tmpdir(), "squad-not-export-"));
  tmpDirs.push(notExportDir);
  const notExportPath = join(notExportDir, "random.db");
  const random = new DatabaseSync(notExportPath);
  random.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  random.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  random.close();

  assert.throws(() => dest.squad.importRoom(notExportPath), /not a squad export/);
});

test("import rejects a non-empty destination room without touching it", async () => {
  const src = freshRoom("claude");
  src.squad.send("source message");
  const exportDir = mkdtempSync(join(tmpdir(), "squad-export-file-"));
  tmpDirs.push(exportDir);
  const exportPath = join(exportDir, "room.db");
  await src.squad.exportRoom(exportPath);

  const dest = freshRoom("claude");
  dest.squad.send("dest already has a message");

  assert.throws(() => dest.squad.importRoom(exportPath), /non-empty room/);
  const rows = dest.db.prepare("SELECT body FROM messages").all();
  assert.deepEqual(
    rows.map((r) => r.body),
    ["dest already has a message"],
    "destination room left untouched by the rejected import",
  );
});

test("empty (freshly-installed) room exports and imports cleanly", async () => {
  const src = freshRoom("claude");
  const exportDir = mkdtempSync(join(tmpdir(), "squad-export-file-"));
  tmpDirs.push(exportDir);
  const exportPath = join(exportDir, "room.db");
  const exportCounts = await src.squad.exportRoom(exportPath);
  for (const t of ROOM_TABLES) assert.equal(exportCounts[t], 0);

  const dest = freshRoom("claude");
  const importCounts = dest.squad.importRoom(exportPath);
  for (const t of ROOM_TABLES) assert.equal(importCounts[t], 0);
});

test("old- and new-format automatic identities round-trip unchanged through export/import (#96)", async () => {
  const src = freshRoom("claude");
  const legacyId = "abcdef01-2222-4222-8222-222222222222";
  src.db
    .prepare("INSERT INTO agent_identities (identity_id, persona) VALUES (?, ?)")
    .run(legacyId, "unknown-unknown-abcdef01");
  const current = new Squad(src.db, undefined, { model: "opus-5" });
  current.join();
  const dest = join(src.dir, "identities-export.db");
  await src.squad.exportRoom(dest);
  const dst = freshRoom("claude");
  dst.squad.importRoom(dest);
  assert.equal(new Squad(dst.db, undefined, { sessionId: legacyId, model: "opus-5" }).persona, "unknown-unknown-abcdef01");
  assert.equal(new Squad(dst.db, undefined, { sessionId: current.identityId }).persona, current.persona);
});
