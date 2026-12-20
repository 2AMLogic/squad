import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, backup } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dbPath, openDb } from "../dist/db.js";
import { Squad } from "../dist/core.js";
import * as nodes from "../dist/nodes.js";

// node_revisions storage (#378): a revision keeps the card fields, the node
// metadata and the evidence/transition ids reached so far. Join, integration
// binding and ordinary node reads never load the stored payloads, a single
// revision is read on demand, and `squad node compact` rewrites the full
// snapshots that older builds wrote.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(repoRoot, "dist", "index.js");
const SCRUB = [
  "SQUAD_PERSONA",
  "SQUAD_SESSION_ID",
  "SQUAD_MODEL",
  "SQUAD_PROVIDER",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
];

function room(t) {
  const root = mkdtempSync(join(tmpdir(), "squad-node-revisions-"));
  const previous = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = join(root, "room");
  const db = openDb();
  t.after(() => {
    if (db.isOpen) db.close();
    if (previous === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    db,
    file: dbPath(),
    squad: new Squad(db, "author"),
    peer: new Squad(db, "peer"),
  };
}

/** A room whose integration target accepts node submissions without running Git. */
function bindableRoom(t) {
  const context = room(t);
  execFileSync("git", ["init", "-q", context.root]);
  execFileSync("git", [
    "-C",
    context.root,
    "remote",
    "add",
    "origin",
    "https://example.org/research.git",
  ]);
  context.squad.integrationSet(
    {
      repository: context.root,
      remote: "origin",
      branch: "main",
      build_command: "false",
      steward: "author",
    },
    0,
  );
  return context;
}

/**
 * Rewrites node `id`'s revisions the way a schema-11 build left them: every
 * revision embeds the card's complete evidence and transition lists. A
 * revision this build writes names the two cutoffs, which are exactly the
 * rows the lists held at the time, so the result reproduces the legacy bytes.
 */
function asLegacyRoom(db, id) {
  const rows = db
    .prepare("SELECT revision, content_json FROM node_revisions WHERE card_id = ? ORDER BY revision")
    .all(id);
  for (const { revision, content_json } of rows) {
    const stored = JSON.parse(content_json);
    if (Array.isArray(stored.evidence)) continue;
    const asOf = (table, cutoff) =>
      db
        .prepare(`SELECT * FROM ${table} WHERE card_id = ? AND id <= ? ORDER BY id`)
        .all(id, cutoff);
    db.prepare("UPDATE node_revisions SET content_json = ? WHERE card_id = ? AND revision = ?").run(
      JSON.stringify({
        card: stored.card,
        dependencies: stored.dependencies,
        artifacts: stored.artifacts,
        evidence: asOf("science_card_evidence", stored.evidence_cutoff),
        transitions: asOf("science_card_transitions", stored.transition_cutoff),
      }),
      id,
      revision,
    );
  }
}

const addEvidence = (squad, id, note, bytes = 512) =>
  squad.cardEvidenceAdd(id, "observation", `note-${note}`, "x".repeat(bytes));

const stored = (db, id) =>
  db
    .prepare(
      "SELECT COUNT(*) AS revisions, SUM(LENGTH(content_json)) AS bytes FROM node_revisions WHERE card_id = ?",
    )
    .get(id);

/** How many of node `id`'s revisions each storage format holds. */
const formats = (db, id) => {
  const counts = { legacy: 0, compact: 0 };
  for (const { content_json } of db
    .prepare("SELECT content_json FROM node_revisions WHERE card_id = ? ORDER BY revision")
    .all(id))
    counts[Array.isArray(JSON.parse(content_json).evidence) ? "legacy" : "compact"]++;
  return counts;
};

/** Everything a reader can observe about node `id`'s revisions through the product API. */
function history(db, id) {
  const reader = new Squad(db, "reader");
  const node = reader.nodeGet(id);
  return {
    revision: node.revision,
    revisions: node.revisions,
    content: node.revisions.map(({ revision }) => reader.nodeRevision(id, revision)),
    integrations: node.integrations,
  };
}

/**
 * Records every row that carries a stored snapshot payload (`content_json`)
 * into JavaScript, with the statement and the method that read it.
 */
function watchPayloads(db) {
  const prepare = db.prepare.bind(db);
  const fetched = [];
  db.prepare = (sql) => {
    const statement = prepare(sql);
    const record = (method, rows) => {
      for (const row of rows === undefined ? [] : Array.isArray(rows) ? rows : [rows])
        if (row && "content_json" in row) fetched.push({ sql, method, bytes: row.content_json.length });
    };
    for (const method of ["get", "all"]) {
      const read = statement[method].bind(statement);
      statement[method] = (...values) => {
        const rows = read(...values);
        record(method, rows);
        return rows;
      };
    }
    const iterate = statement.iterate.bind(statement);
    statement.iterate = (...values) => {
      const rows = [...iterate(...values)];
      record("iterate", rows);
      return rows[Symbol.iterator]();
    };
    return statement;
  };
  return {
    fetched,
    restore: () => {
      db.prepare = prepare;
    },
  };
}

function watchWrites(db) {
  const exec = db.exec.bind(db);
  const counts = { begun: 0 };
  db.exec = (sql) => {
    if (sql === "BEGIN IMMEDIATE") counts.begun++;
    return exec(sql);
  };
  return {
    counts,
    restore: () => {
      db.exec = exec;
    },
  };
}

const SCRATCH_CARD = 9001;
const insertRevision = (db) =>
  db.prepare("INSERT INTO node_revisions VALUES (?, ?, ?, NULL, NULL, '2026-01-01T00:00:00.000Z', 'edited')");
const compactRow = (card, revision) =>
  JSON.stringify({
    card: { card, revision },
    dependencies: [],
    artifacts: [],
    evidence_cutoff: revision,
    transition_cutoff: 0,
  });
const legacyRow = (card, revision) =>
  JSON.stringify({
    card: { card, revision },
    dependencies: [],
    artifacts: [],
    evidence: [],
    transitions: [],
  });
const rowsOf = (db, card) =>
  db
    .prepare("SELECT content_json FROM node_revisions WHERE card_id = ? ORDER BY revision")
    .all(card)
    .map((row) => row.content_json);

function leaveFreePages(db, file) {
  const payload = JSON.stringify({
    card: { note: "x".repeat(256 * 1024) },
    dependencies: [],
    artifacts: [],
    evidence_cutoff: 0,
    transition_cutoff: 0,
  });
  const insert = insertRevision(db);
  db.exec("BEGIN");
  for (let revision = 1; revision <= 24; revision++) insert.run(SCRATCH_CARD, revision, payload);
  db.exec("COMMIT");
  db.prepare("DELETE FROM node_revisions WHERE card_id = ?").run(SCRATCH_CARD);
  return statSync(file).size;
}

function childEnv(dir) {
  const env = { ...process.env, SQUAD_DIR: dir };
  for (const key of SCRUB) delete env[key];
  return env;
}

function squadCli(dir, args, { heap } = {}) {
  return spawnSync(
    process.execPath,
    [...(heap ? [`--max-old-space-size=${heap}`] : []), entry, ...args],
    { encoding: "utf8", env: childEnv(dir), timeout: 60_000 },
  );
}

async function connect(t, dir, heap) {
  const client = new Client({ name: "node-revisions", version: "1" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [...(heap ? [`--max-old-space-size=${heap}`] : []), entry],
      env: childEnv(dir),
      stderr: "pipe",
    }),
  );
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  return { client, call };
}

test("join and integration binding read a legacy room without fetching a stored snapshot", (t) => {
  const { db, squad, peer } = bindableRoom(t);
  const node = squad.nodeCreate({
    title: "durable",
    question: "why?",
    artifacts: [{ path: "proof", commit: "a".repeat(40) }],
  });
  for (let i = 0; i < 64; i++) addEvidence(squad, node.id, i);
  asLegacyRoom(db, node.id);
  const legacy = stored(db, node.id);
  assert.equal(legacy.revisions, 65);
  assert.ok(legacy.bytes > 1_000_000, `legacy history carries ${legacy.bytes} bytes`);
  const submission = (request_key) => ({
    request_key,
    config_revision: 1,
    commits: ["a".repeat(40)],
    node_refs: [String(node.id)],
    node_revisions: { [node.id]: 65 },
    selection: { paths: ["proof"] },
  });

  const watch = watchPayloads(db);
  let joined, bound;
  try {
    joined = peer.join();
    bound = squad.integrationSubmit(submission("bind-legacy"));
  } finally {
    watch.restore();
  }
  assert.deepEqual(watch.fetched, [], "join and binding fetched stored snapshots");
  assert.deepEqual(
    joined.nodes.map(({ id, revision }) => [id, revision]),
    [[node.id, 65]],
  );
  assert.equal(bound.node_revisions[node.id], 65);
  assert.equal(peer.nodeGet(node.id).integrations[0].attempt_id, bound.id);

  addEvidence(squad, node.id, 64);
  const stale = watchPayloads(db);
  try {
    assert.throws(() => squad.integrationSubmit(submission("stale-legacy")), /revision/);
  } finally {
    stale.restore();
  }
  assert.deepEqual(stale.fetched, []);
  assert.equal(squad.integrationAttempts().length, 1, "the stale binding left no attempt");
});

test("squad join and squad_join return the node board of a 68 MB legacy room inside a 64 MB heap", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "squad-node-revisions-legacy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  const db = openDb();
  const squad = new Squad(db, "author");
  const node = squad.nodeCreate({ title: "bloated", question: "how large is the history?" });
  for (let i = 0; i < 64; i++) addEvidence(squad, node.id, i, 32 * 1024);
  asLegacyRoom(db, node.id);
  const legacy = stored(db, node.id);
  db.close();
  if (previous === undefined) delete process.env.SQUAD_DIR;
  else process.env.SQUAD_DIR = previous;
  assert.ok(legacy.bytes > 64 * 1024 * 1024, `the room carries ${legacy.bytes} bytes of history`);

  const cli = squadCli(dir, ["join", "--as", "probe", "--json"], { heap: 64 });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(
    JSON.parse(cli.stdout).join.nodes.map(({ id, revision }) => [id, revision]),
    [[node.id, 65]],
  );

  const { call } = await connect(t, dir, 64);
  const joined = await call("squad_join", {});
  assert.deepEqual(
    joined.nodes.map(({ id, revision }) => [id, revision]),
    [[node.id, 65]],
  );
});

test("node reads return ordered revision metadata and a revision's own content stays retrievable", (t) => {
  const { db, squad, peer } = room(t);
  const card = squad.cardCreate({ title: "as-of", question: "first?" });
  addEvidence(squad, card.id, 0, 16);
  squad.cardUpdate(card.id, { question: "second?" });
  peer.cardTransition(card.id, "DIVERGE", "explore");
  const node = peer.nodeGet(card.id);
  assert.deepEqual(
    node.revisions.map(({ revision, actor, origin }) => [revision, actor, origin]),
    [
      [1, "author", "created"],
      [2, "author", "edited"],
      [3, "author", "edited"],
      [4, "peer", "edited"],
    ],
  );
  assert.ok(
    node.revisions.every(
      (revision) => Object.keys(revision).sort().join() === "actor,card_id,origin,revision,session_id,ts",
    ),
    "revisions carry metadata only",
  );
  assert.equal(node.question, "second?");
  assert.equal(node.phase, "DIVERGE");
  assert.equal(node.evidence.length, 1);
  assert.equal(node.transitions.length, 1);

  const asOf = (revision) => peer.nodeRevision(card.id, revision);
  assert.deepEqual(Object.keys(asOf(1)).sort(), ["actor", "card_id", "content", "origin", "revision", "session_id", "ts"]);
  assert.equal(asOf(1).content.card.question, "first?");
  assert.equal(asOf(1).content.card.phase, "QUESTION");
  assert.deepEqual(asOf(1).content, {
    card: asOf(1).content.card,
    dependencies: [],
    artifacts: [],
    evidence: [],
    transitions: [],
  });
  assert.deepEqual(asOf(2).content.evidence.map((e) => e.body), ["x".repeat(16)]);
  assert.equal(asOf(3).content.card.question, "second?");
  assert.equal(asOf(3).content.card.phase, "QUESTION");
  assert.equal(asOf(4).content.card.phase, "DIVERGE");
  assert.equal(asOf(4).content.transitions.length, 1);
  assert.equal(asOf(4).actor, "peer");
  assert.ok(
    [1, 2, 3, 4].every((revision) => !("updated_ts" in asOf(revision).content.card)),
    "a snapshot never carries the mutable timestamp",
  );

  const compactEra = [1, 2, 3, 4].map((revision) => asOf(revision).content);
  asLegacyRoom(db, card.id);
  assert.deepEqual(peer.nodeGet(card.id).revisions, node.revisions);
  assert.deepEqual(
    [1, 2, 3, 4].map((revision) => asOf(revision).content),
    compactEra,
    "a legacy revision reads the same as of each revision",
  );
  addEvidence(squad, card.id, 1, 16);
  assert.deepEqual(
    [1, 2, 3, 4].map((revision) => asOf(revision).content),
    compactEra,
    "a later edit never changes earlier content",
  );
  assert.equal(asOf(5).content.evidence.length, 2);
  assert.equal(peer.nodeGet(card.id).revision, 5);

  const changes = db.prepare("SELECT total_changes() AS n").get().n;
  db.exec("PRAGMA query_only = ON");
  try {
    assert.equal(asOf(5).revision, 5);
  } finally {
    db.exec("PRAGMA query_only = OFF");
  }
  assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changes, "reading a revision never writes");
  assert.throws(() => peer.nodeRevision(card.id, 6), /no revision 6 for science card/);
  assert.throws(() => peer.nodeRevision(999999, 1), /no revision 1 for science card 999999/);
  assert.throws(() => peer.nodeRevision(card.id, 0), /positive integer/);
  assert.throws(() => peer.nodeRevision(card.id, 1.5), /positive integer/);
  assert.throws(() => peer.nodeRevision(0, 1), /node ID/);
});

test("equal-sized evidence grows stored revisions linearly; a material edit advances once and a no-op preserves", (t) => {
  const { db, squad, peer } = room(t);
  const card = squad.cardCreate({ title: "growth", question: "how does it grow?" });
  for (let i = 0; i < 32; i++) addEvidence(squad, card.id, i);
  const half = stored(db, card.id);
  for (let i = 32; i < 64; i++) addEvidence(squad, card.id, i);
  const full = stored(db, card.id);
  assert.equal(full.revisions, 65);
  const growth = full.bytes / half.bytes;
  assert.ok(
    growth < 2.5,
    `doubling the evidence grew the stored history ${growth.toFixed(2)}x; the embedded-list format gave about 3.8x`,
  );
  const sizes = db
    .prepare("SELECT LENGTH(content_json) AS bytes FROM node_revisions WHERE card_id = ? ORDER BY revision")
    .all(card.id)
    .map((row) => row.bytes);
  assert.ok(
    Math.max(...sizes) < sizes[0] * 3,
    `the largest revision is ${Math.max(...sizes)} bytes against a first revision of ${sizes[0]}`,
  );
  assert.ok(full.bytes < 64 * 1024, `65 revisions hold ${full.bytes} bytes`);

  const revision = peer.nodeGet(card.id).revision;
  addEvidence(squad, card.id, 64);
  assert.equal(peer.nodeGet(card.id).revision, revision + 1, "a material edit advances the revision once");
  squad.cardUpdate(card.id, { title: "growth" });
  assert.equal(peer.nodeGet(card.id).revision, revision + 1, "a no-op edit preserves the revision");

  asLegacyRoom(db, card.id);
  squad.cardUpdate(card.id, { title: "growth" });
  assert.equal(
    peer.nodeGet(card.id).revision,
    revision + 1,
    "a no-op edit against a legacy revision preserves the revision",
  );
  addEvidence(squad, card.id, 65);
  const advanced = peer.nodeGet(card.id);
  assert.equal(advanced.revision, revision + 2);
  const written = JSON.parse(
    db
      .prepare("SELECT content_json FROM node_revisions WHERE card_id = ? AND revision = ?")
      .get(card.id, advanced.revision).content_json,
  );
  assert.equal(written.evidence_cutoff, 66);
  assert.equal(written.transition_cutoff, 0);
  assert.ok(!("evidence" in written), "the revision written after a legacy one is stored compactly");
});

test("compaction reclaims a legacy room copy's disk space while revisions, content and bindings survive", async (t) => {
  const { root, db, squad } = bindableRoom(t);
  const node = squad.nodeCreate({
    title: "durable",
    question: "why?",
    artifacts: [{ path: "proof", commit: "a".repeat(40) }],
  });
  addEvidence(squad, node.id, 0);
  const bound = squad.nodeSubmit(node.id, 2, "bound", 1);
  for (let i = 1; i < 64; i++) addEvidence(squad, node.id, i);
  asLegacyRoom(db, node.id);
  const legacy = stored(db, node.id),
    expected = history(db, node.id);
  assert.deepEqual(formats(db, node.id), { legacy: 65, compact: 0 });
  assert.equal(expected.integrations[0].attempt_id, bound.id);
  assert.equal(expected.integrations[0].revision, 2);

  const copy = join(root, "copy.db");
  await backup(db, copy);
  const before = statSync(copy).size;
  const copyDb = new DatabaseSync(copy);
  t.after(() => {
    if (copyDb.isOpen) copyDb.close();
  });
  const watch = watchPayloads(copyDb);
  let report;
  try {
    report = nodes.compactNodeRevisions(copyDb);
  } finally {
    watch.restore();
  }
  assert.equal(report.legacy_revisions, 65);
  assert.equal(report.compacted, 65);
  assert.equal(report.retained, 0);
  assert.equal(report.payload_bytes_before, legacy.bytes);
  assert.ok(report.payload_bytes_after < legacy.bytes / 10, `${report.payload_bytes_after} bytes of history remain`);
  assert.equal(watch.fetched.length, 65);
  assert.ok(watch.fetched.every((fetch) => fetch.method === "get"), "one revision is read at a time");
  assert.deepEqual(formats(copyDb, node.id), { legacy: 0, compact: 65 });
  assert.deepEqual(history(copyDb, node.id), expected, "revision numbers, content and bindings survive");
  copyDb.close();
  const after = statSync(copy).size;
  assert.ok(after < before / 3, `the copy shrank from ${before} to ${after} bytes`);
  assert.ok(report.database_bytes_after < report.database_bytes_before);
  assert.equal(report.database_bytes_after % 4096, 0);

  const reopened = new DatabaseSync(copy);
  t.after(() => {
    if (reopened.isOpen) reopened.close();
  });
  const bloated = leaveFreePages(reopened, copy);
  assert.ok(reopened.prepare("PRAGMA freelist_count").get().freelist_count > 0, "the freed pages are still allocated");
  const reread = watchPayloads(reopened),
    writes = watchWrites(reopened);
  let again;
  try {
    again = nodes.compactNodeRevisions(reopened);
  } finally {
    reread.restore();
    writes.restore();
  }
  assert.equal(again.legacy_revisions, 0);
  assert.equal(again.compacted, 0);
  assert.equal(again.retained, 0);
  assert.deepEqual(reread.fetched, [], "a rerun reads no stored snapshot");
  assert.equal(writes.counts.begun, 0, "a rerun with nothing to compact opens no write transaction");
  assert.equal(reopened.prepare("PRAGMA freelist_count").get().freelist_count, 0, "the rerun still vacuums");
  assert.ok(statSync(copy).size < bloated / 2, `${bloated} -> ${statSync(copy).size} bytes`);
  assert.deepEqual(history(reopened, node.id), expected);
});

test("an interrupted compaction leaves its committed batches readable and resumes where it stopped", async (t) => {
  const { root, db, squad } = bindableRoom(t);
  const node = squad.nodeCreate({ title: "resumable", question: "does it resume?" });
  for (let i = 0; i < 64; i++) addEvidence(squad, node.id, i);
  asLegacyRoom(db, node.id);
  const expected = history(db, node.id);
  const copy = join(root, "interrupted.db");
  await backup(db, copy);
  const copyDb = new DatabaseSync(copy);
  t.after(() => {
    if (copyDb.isOpen) copyDb.close();
  });
  const prepare = copyDb.prepare.bind(copyDb),
    exec = copyDb.exec.bind(copyDb);
  let committed = false;
  copyDb.exec = (sql) => {
    const result = exec(sql);
    if (sql === "COMMIT") committed = true;
    return result;
  };
  copyDb.prepare = (sql) => {
    const statement = prepare(sql);
    if (!/^UPDATE node_revisions/.test(sql)) return statement;
    const run = statement.run.bind(statement);
    statement.run = (...values) => {
      if (committed) throw new Error("simulated interruption");
      return run(...values);
    };
    return statement;
  };
  assert.throws(() => nodes.compactNodeRevisions(copyDb), /simulated interruption/);
  copyDb.exec = exec;
  copyDb.prepare = prepare;
  const partial = formats(copyDb, node.id);
  assert.ok(partial.compact > 0, "batches committed before the interruption stay compact");
  assert.ok(partial.legacy > 0, "the interrupted batch rolled back");
  assert.deepEqual(history(copyDb, node.id), expected, "both formats read identically");

  const resumed = nodes.compactNodeRevisions(copyDb);
  assert.deepEqual(formats(copyDb, node.id), { legacy: 0, compact: 65 });
  assert.equal(resumed.legacy_revisions, partial.legacy);
  assert.equal(resumed.compacted, partial.legacy);
  assert.deepEqual(history(copyDb, node.id), expected);
});

test("a revision whose embedded lists no longer match its rows is kept as written", async (t) => {
  const { db, squad } = room(t);
  const card = squad.cardCreate({ title: "unaligned", question: "what if rows were removed?" });
  addEvidence(squad, card.id, 0);
  addEvidence(squad, card.id, 1);
  asLegacyRoom(db, card.id);
  // An evidence row disappears: revision 3's embedded list can no longer be
  // reproduced from the table, so it must stay embedded.
  db.prepare("DELETE FROM science_card_evidence WHERE card_id = ? AND id = ?").run(
    card.id,
    db.prepare("SELECT MAX(id) AS id FROM science_card_evidence WHERE card_id = ?").get(card.id).id,
  );
  const expected = history(db, card.id);
  assert.equal(expected.content[2].content.evidence.length, 2);
  const report = nodes.compactNodeRevisions(db);
  assert.equal(report.legacy_revisions, 3);
  assert.equal(report.compacted, 2);
  assert.equal(report.retained, 1);
  assert.deepEqual(formats(db, card.id), { legacy: 1, compact: 2 });
  assert.deepEqual(history(db, card.id), expected, "the retained revision still reads its original content");

  const doctor = squad.roomDoctor();
  assert.equal(doctor.storage.uncompacted_revisions.count, 1);
  const finding = doctor.findings.find((f) => f.next_step.includes("squad node compact"));
  assert.match(finding.next_step, /candidate/i);
  assert.match(finding.next_step, /preserves snapshots it cannot reconstruct/i);
});

test("compaction pages through the revisions SQLite can call legacy and reads no other payload", (t) => {
  const { db } = room(t);
  const insert = insertRevision(db);
  const fill = (card, revisions, isLegacy) => {
    for (let revision = 1; revision <= revisions; revision++)
      insert.run(card, revision, isLegacy(revision) ? legacyRow(card, revision) : compactRow(card, revision));
  };
  const edgeCard = SCRATCH_CARD + 3;
  const edge = [
    '{"card":{"title":"escaped key"},"dependencies":[],"artifacts":[],"\\u0065vidence":[],"transitions":[]}',
    '{"card":{"title":"last evidence is the list"},"dependencies":[],"artifacts":[],"evidence":1,"evidence":[],"transitions":[]}',
    '{"card":{"title":"last evidence is not the list"},"dependencies":[],"artifacts":[],"evidence":[],"evidence":1,"transitions":[]}',
  ];
  db.exec("BEGIN");
  fill(SCRATCH_CARD, 1000, (revision) => revision % 2 === 0);
  fill(SCRATCH_CARD + 1, 1000, (revision) => revision % 2 === 1);
  fill(SCRATCH_CARD + 2, 500, (revision) => revision % 50 === 0);
  edge.forEach((payload, index) => insert.run(edgeCard, index + 1, payload));
  insert.run(edgeCard, 4, compactRow(edgeCard, 4));
  db.exec("COMMIT");

  const watch = watchPayloads(db),
    writes = watchWrites(db);
  let report;
  try {
    report = nodes.compactNodeRevisions(db);
  } finally {
    watch.restore();
    writes.restore();
  }
  assert.equal(watch.fetched.length, 1013, "each candidate is read once and nothing else is");
  assert.ok(watch.fetched.every((fetch) => fetch.method === "get"));
  assert.equal(writes.counts.begun, 21, "one write transaction per page of candidates");
  assert.equal(report.legacy_revisions, 1012);
  assert.equal(report.compacted, 1010);
  assert.equal(report.retained, 2);
  for (const [card, revisions, candidates] of [
    [9001, 1000, 500],
    [9002, 1000, 500],
    [9003, 500, 10],
  ]) {
    const rows = rowsOf(db, card).map((payload) => JSON.parse(payload));
    assert.equal(rows.length, revisions);
    assert.ok(rows.every((row) => !("evidence" in row)), `card ${card} keeps no embedded list`);
    assert.deepEqual(
      rows.map((row) => row.card),
      Array.from({ length: revisions }, (_, index) => ({ card, revision: index + 1 })),
    );
    assert.equal(rows.filter((row) => row.evidence_cutoff === 0).length, candidates);
  }
  assert.deepEqual(
    rowsOf(db, edgeCard),
    [...edge, compactRow(edgeCard, 4)],
    "a candidate JavaScript does not rewrite is left as written",
  );
});

for (const [kind, damaged] of [
  ["truncated JSON", '{"card":'],
  ["JSON text followed by a NUL", "{}\0"],
  ["JSON stored as a BLOB", new TextEncoder().encode("{}")],
]) {
  test(`compaction preserves the revision reader's behavior for ${kind}`, (t) => {
    const { db } = room(t);
    const insert = insertRevision(db);
    const legacy = legacyRow(SCRATCH_CARD, 1);
    insert.run(SCRATCH_CARD, 1, legacy);
    insert.run(SCRATCH_CARD, 2, damaged);

    // Node 22's SQLite binding returns only the text before the NUL.
    // Its reader accepts that prefix, but the row must still reach the reader.
    if (rowsOf(db, SCRATCH_CARD)[1] === "{}") {
      const watch = watchPayloads(db);
      try {
        assert.equal(nodes.compactNodeRevisions(db).compacted, 1);
        assert.equal(watch.fetched.length, 2);
      } finally {
        watch.restore();
      }
      return;
    }
    assert.throws(() => nodes.compactNodeRevisions(db), SyntaxError);
    assert.deepEqual(rowsOf(db, SCRATCH_CARD), [legacy, damaged]);
  });
}

test("squad node compact reports the reclaimed history and squad node revision reads one revision", (t) => {
  const { file, db, squad } = room(t);
  const card = squad.cardCreate({ title: "legacy", question: "why so large?" });
  for (let i = 0; i < 64; i++) addEvidence(squad, card.id, i);
  asLegacyRoom(db, card.id);
  const legacy = stored(db, card.id);
  db.close();
  const dir = dirname(file);
  const before = statSync(file).size;
  const compacted = squadCli(dir, ["node", "compact"]);
  assert.equal(compacted.status, 0, compacted.stderr);
  const report = JSON.parse(compacted.stdout);
  assert.equal(report.legacy_revisions, 65);
  assert.equal(report.compacted, 65);
  assert.equal(report.retained, 0);
  assert.equal(report.payload_bytes_before, legacy.bytes);
  assert.ok(statSync(file).size < before / 3, `the room shrank from ${before} to ${statSync(file).size} bytes`);

  const again = JSON.parse(squadCli(dir, ["node", "compact"]).stdout);
  assert.equal(again.legacy_revisions, 0);
  assert.equal(again.compacted, 0);

  const revision = JSON.parse(squadCli(dir, ["node", "revision", String(card.id), "3"]).stdout);
  assert.equal(revision.revision, 3);
  assert.equal(revision.origin, "edited");
  assert.equal(revision.content.card.title, "legacy");
  assert.equal(revision.content.evidence.length, 2);
  assert.equal(JSON.parse(squadCli(dir, ["node", "show", String(card.id)]).stdout).revision, 65);
  const missing = squadCli(dir, ["node", "revision", String(card.id), "999"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no revision 999/);
  for (const sub of ["compact", "revision"]) {
    const usage = squadCli(dir, ["node", sub, "--help"]);
    assert.equal(usage.status, 0, usage.stderr);
    assert.ok(usage.stdout.startsWith(`usage: squad node ${sub}`), usage.stdout);
  }
});

test("squad_node_get lists revision metadata and squad_node_revision returns a revision's original content", async (t) => {
  const { file, db, squad } = room(t);
  const card = squad.cardCreate({ title: "as-of", question: "first?" });
  addEvidence(squad, card.id, 0, 16);
  squad.cardUpdate(card.id, { question: "second?" });
  asLegacyRoom(db, card.id);
  db.close();
  const { client, call } = await connect(t, dirname(file));
  const node = await call("squad_node_get", { id: card.id });
  assert.deepEqual(
    node.revisions.map(({ revision, origin }) => [revision, origin]),
    [
      [1, "created"],
      [2, "edited"],
      [3, "edited"],
    ],
  );
  assert.ok(node.revisions.every((revision) => !("content" in revision)));
  const first = await call("squad_node_revision", { id: card.id, revision: 2 });
  assert.equal(first.content.card.question, "first?");
  assert.equal(first.content.evidence.length, 1);
  const last = await call("squad_node_revision", { id: card.id, revision: 3 });
  assert.equal(last.content.card.question, "second?");
  assert.equal(last.origin, "edited");
  const missing = await client.callTool({ name: "squad_node_revision", arguments: { id: card.id, revision: 9 } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /no revision 9/);
});
