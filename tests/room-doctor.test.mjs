import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { openDb } from "../dist/db.js";
import { Squad } from "../dist/core.js";
import { commitExistsLocally, formatRoomDoctorReport, inspectRoomStorage } from "../dist/room-doctor.js";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** A room with no integration configured -- cheapest fixture, used by
 * scenarios that do not need a real git remote (stale reviews/claims, an
 * unconfigured/partially-observable room, chat claim scanning). */
function bareRoom(t) {
  const root = mkdtempSync(join(tmpdir(), "squad-room-doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.SQUAD_DIR = join(root, "room");
  const db = openDb();
  t.after(() => {
    if (db.isOpen) db.close();
  });
  return { root, db, squad: new Squad(db, "keeper") };
}

/** A room with a real git repository + bare remote configured as the
 * integration target, mirroring tests/bank.test.mjs and tests/nodes.test.mjs. */
function gitRoom(t, buildCommand) {
  const { root, db, squad } = bareRoom(t);
  const repo = join(root, "repo"),
    remote = join(root, "remote.git");
  execFileSync("git", ["init", "--bare", "-q", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.org");
  writeFileSync(join(repo, "base"), "baseline");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "main");
  writeFileSync(join(repo, "proof.txt"), "proof\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "proof");
  const commit = git(repo, "rev-parse", "HEAD");
  squad.integrationSet(
    { repository: repo, remote: "origin", branch: "main", build_command: buildCommand, steward: "keeper" },
    0,
  );
  return { root, repo, remote, commit, db, squad };
}

function findings(report, category) {
  return report.findings.filter((f) => f.category === category);
}

test("healthy room: banked and independently reviewed node, published outline, truthful chat mention -- no drift", async (t) => {
  const { db, squad, commit } = gitRoom(t, "test -f proof.txt");
  const peer = new Squad(db, "reviewer");
  const node = squad.nodeCreate({
    title: "lemma",
    question: "does it hold?",
    artifacts: [{ path: "proof.txt", commit }],
  });
  const attempt = squad.nodeSubmit(node.id, node.revision, "req", 1);
  const receipt = await squad.bank(attempt.id);
  assert.equal(receipt.status, "verified", JSON.stringify(receipt.evidence));
  const request = squad.nodeClaim(node.id, node.revision, "reviewer").review;
  peer.reviewClaim(request.id);
  const review = await peer.nodeReview(request.id, {
    request_key: "independent-review",
    attempt_id: attempt.id,
    verdict: "approve",
    rationale: "Independently inspected the claim and reproduced its configured checks.",
  });
  assert.equal(review.status, "approved", JSON.stringify(review));
  const published = await squad.outlinePublish({ request_key: "outline-req" });
  assert.equal(published.attempt.status, "verified", JSON.stringify(published.attempt.evidence));
  // A truthful chat "banked" claim, correctly referencing the now-banked node,
  // must never be reported as a mismatch.
  squad.send(`keeper banked node #${node.id} after review`);

  const report = squad.roomDoctor();
  assert.equal(report.configured, true);
  assert.equal(report.outline.fresh, true);
  assert.deepEqual(report.summary.by_severity, { info: 0, warning: 0, critical: 0 });
  assert.equal(report.summary.healthy, true, JSON.stringify(report.findings));
  assert.equal(report.findings.length, 0);
  assert.equal(report.branch_observations.length, 1);
  assert.equal(report.branch_observations[0].classification, "verified_clean");

  // Calling again without any write in between must agree exactly on shape.
  const again = squad.roomDoctor();
  assert.deepEqual(
    again.findings.map((f) => f.category),
    report.findings.map((f) => f.category),
  );
  assert.equal(again.summary.healthy, report.summary.healthy);
});

test("drifting room: declared artifact commit unreachable, never submitted", (t) => {
  const { squad } = gitRoom(t, "true");
  const fabricated = "a".repeat(40); // well-formed SHA, but no such object anywhere
  const node = squad.nodeCreate({
    title: "conjecture",
    question: "still open?",
    artifacts: [{ path: "somewhere.lean", commit: fabricated }],
  });

  const report = squad.roomDoctor();
  assert.equal(report.summary.healthy, false);

  const unbanked = findings(report, "unbanked_work");
  assert.equal(unbanked.length, 1);
  assert.match(unbanked[0].evidence, /no submission recorded/);
  assert.match(unbanked[0].next_step, new RegExp(`squad node submit ${node.id}`));

  assert.match(
    findings(report, "outline_divergence")[0].evidence,
    /no verified publication has ever been recorded/,
  );

  assert.equal(report.branch_observations.length, 1);
  assert.equal(report.branch_observations[0].classification, "unreachable");
  assert.match(report.branch_observations[0].evidence, /not present in the configured integration repository/);
});

test("stale room: review request and claim both past the 24h threshold", (t) => {
  const { db, squad } = bareRoom(t);
  const node = squad.nodeCreate({ title: "lemma", question: "why?" });
  // nodeClaim both opens a directed review request AND takes an advisory
  // claim on the node (`node:<id>`) -- both age out together here.
  squad.nodeClaim(node.id, node.revision, "reviewer");
  const oldTs = new Date(Date.now() - 30 * 3600_000).toISOString();
  db.prepare("UPDATE review_requests SET created_ts=?").run(oldTs);
  db.prepare("UPDATE claims SET created_ts=?").run(oldTs);

  const report = squad.roomDoctor();
  const overdue = findings(report, "overdue_review");
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0].severity, "warning"); // aged, not past an explicit expiry
  assert.ok(overdue[0].age_ms >= 24 * 3600_000);
  assert.match(overdue[0].next_step, /squad review claim/);

  // nodeClaim's own advisory claim on `node:<id>` is the only claim here, and
  // it aged out along with the review request above.
  const hygiene = findings(report, "claim_hygiene");
  assert.equal(hygiene.length, 1);
  assert.match(hygiene[0].summary, /node:1/);
  assert.match(hygiene[0].evidence, /older than 24 hours/);

  // missing_review must not also fire: the (aged) request is still open.
  assert.equal(findings(report, "missing_review").length, 0);
});

test("failed-build room: observed locally but not banked, distinct from unreachable", async (t) => {
  const { squad, commit } = gitRoom(t, "echo bad; exit 7");
  const node = squad.nodeCreate({
    title: "lemma",
    question: "does it hold?",
    artifacts: [{ path: "proof.txt", commit }],
  });
  const attempt = squad.nodeSubmit(node.id, node.revision, "req", 1);
  const receipt = await squad.bank(attempt.id);
  assert.equal(receipt.status, "failed");

  const report = squad.roomDoctor();
  const unbanked = findings(report, "unbanked_work");
  assert.equal(unbanked.length, 1);
  assert.equal(unbanked[0].severity, "critical");
  assert.match(unbanked[0].evidence, new RegExp(`attempt ${attempt.id} status=failed`));

  const attemptFindings = findings(report, "integration_attempt");
  assert.equal(attemptFindings.length, 1);
  assert.equal(attemptFindings[0].severity, "critical");
  assert.match(attemptFindings[0].evidence, /exit_code=7/);

  assert.equal(report.branch_observations.length, 1);
  assert.equal(
    report.branch_observations[0].classification,
    "observed_unbanked",
    "a build that ran and failed is observed, not unreachable",
  );
});

test("partially observable room: no integration configured, reachability cannot be determined", (t) => {
  const { squad } = bareRoom(t);
  const node = squad.nodeCreate({
    title: "conjecture",
    question: "still open?",
    artifacts: [{ path: "somewhere.lean", commit: "b".repeat(40) }],
  });

  const report = squad.roomDoctor();
  assert.equal(report.configured, false);
  assert.equal(report.branch_observations.length, 1);
  assert.equal(report.branch_observations[0].classification, "unobserved");
  assert.match(report.branch_observations[0].evidence, /no integration target is configured/);
  assert.match(
    findings(report, "unbanked_work")[0].next_step,
    /squad integration set/,
  );
});

test("chat banking claims are cross-checked against the ledger, not taken on faith", (t) => {
  const { squad } = bareRoom(t);
  const node = squad.nodeCreate({
    title: "conjecture",
    question: "still open?",
    artifacts: [{ path: "somewhere.lean", commit: "c".repeat(40) }],
  });
  squad.send(`alice says this is banked now, right? #${node.id}`);
  squad.send("I believe everything got banked earlier today"); // "banked", no resolvable ref
  squad.send(`node #${node.id} is still WIP, not done`); // no "bank" word: never a finding

  const report = squad.roomDoctor();
  const mismatches = findings(report, "banking_claim_mismatch");
  const warnings = mismatches.filter((f) => f.severity === "warning");
  const info = mismatches.filter((f) => f.severity === "info");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].evidence, new RegExp(`node ${node.id} revision`));
  assert.equal(info.length, 1);
  assert.match(info[0].summary, /does not reference a resolvable node ID/);
});

test("CLI: squad doctor --room is documented, wired, and read-only", (t) => {
  const root = mkdtempSync(join(tmpdir(), "squad-room-doctor-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, SQUAD_DIR: root, SQUAD_PERSONA: "human" };
  const run = (...args) =>
    spawnSync(process.execPath, ["dist/index.js", ...args], { encoding: "utf8", env });

  const help = run("--help");
  assert.match(help.stdout, /squad doctor --room/);

  const before = run("read", "-n", "50");
  const room = run("doctor", "--room");
  assert.equal(room.status, 0, room.stdout + room.stderr);
  assert.match(room.stdout, /read-only room drift report/);
  assert.match(room.stdout, /== Unbanked work/);
  assert.match(room.stdout, /== Branch observations/);
  const after = run("read", "-n", "50");
  assert.equal(before.stdout, after.stdout, "doctor --room must never write to the room");

  const bad = run("doctor", "--room", "extra");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /usage: squad doctor/);
});

test("commitExistsLocally: a confirmed-absent object is distinct from a repository it cannot even inspect", (t) => {
  const root = mkdtempSync(join(tmpdir(), "squad-commit-exists-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.org");
  writeFileSync(join(repo, "f"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "c");
  const commit = git(repo, "rev-parse", "HEAD");

  assert.equal(commitExistsLocally(repo, commit), true);
  // Well-formed SHA, valid repository, object genuinely absent -- a
  // confident "not reachable" answer, so this must return false, not throw.
  assert.equal(commitExistsLocally(repo, "a".repeat(40)), false);
  // Repository path itself is gone -- the check could not even run, so this
  // must throw (the caller reports "unobserved"), never silently return false
  // as if the object had been confidently ruled absent.
  assert.throws(() => commitExistsLocally(join(root, "does-not-exist"), "a".repeat(40)));
});

test("partially observable room: configured repository is inaccessible, distinct from a confirmed-unreachable commit", (t) => {
  // gitRoom's own cleanup (t.after) removes `root`, which still exists after
  // this rmSync -- only the configured `repo` subdirectory vanishes here.
  const { squad, repo } = gitRoom(t, "true");
  // The repository becomes inaccessible after configuration (e.g. an
  // unmounted network drive) -- reachability cannot even be attempted, which
  // must never be reported the same way as a commit that was checked and
  // confirmed absent.
  rmSync(repo, { recursive: true, force: true });
  const node = squad.nodeCreate({
    title: "conjecture",
    question: "still open?",
    artifacts: [{ path: "somewhere.lean", commit: "d".repeat(40) }],
  });

  const report = squad.roomDoctor();
  assert.equal(report.configured, true);
  assert.equal(report.branch_observations.length, 1);
  assert.equal(report.branch_observations[0].node_id, node.id);
  assert.equal(report.branch_observations[0].classification, "unobserved");
  assert.match(report.branch_observations[0].evidence, /could not be inspected/);
});

test("chat mentions of banking that are not assertions of current state never become a mismatch", (t) => {
  const { squad } = bareRoom(t);
  const node = squad.nodeCreate({
    title: "conjecture",
    question: "still open?",
    artifacts: [{ path: "somewhere.lean", commit: "e".repeat(40) }],
  });
  squad.send(`node #${node.id} is not banked yet, still working on it`); // negation
  squad.send(`please bank #${node.id} once you get a chance`); // request/intent
  squad.send(`is #${node.id} banked?`); // genuine question -- uncertain, not asserted

  squad.send(`Banking node #${node.id} failed.`);
  squad.send(`I will bank node #${node.id} tomorrow.`);
  squad.send(`The bank status for node #${node.id} is pending.`);

  const report = squad.roomDoctor();
  assert.equal(
    findings(report, "banking_claim_mismatch").length,
    0,
    JSON.stringify(findings(report, "banking_claim_mismatch")),
  );
});

test("chat claims about a superseded revision are not compared against the current, still-unbanked one", async (t) => {
  const { squad, repo, commit } = gitRoom(t, "test -f proof.txt");
  const node = squad.nodeCreate({
    title: "lemma",
    question: "does it hold?",
    artifacts: [{ path: "proof.txt", commit }],
  });
  const bankedRevision = node.revision;
  const attempt = squad.nodeSubmit(node.id, node.revision, "req", 1);
  const receipt = await squad.bank(attempt.id);
  assert.equal(receipt.status, "verified", JSON.stringify(receipt.evidence));

  squad.send(`node #${node.id} was banked after review`);
  // Ensure this historical message precedes the next durable revision.
  await new Promise((resolve) => setTimeout(resolve, 5));
  writeFileSync(join(repo, "proof.txt"), "revised proof\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "revise proof");
  const revisedCommit = git(repo, "rev-parse", "HEAD");
  const updated = squad.nodeUpdate(node.id, node.revision, {
    artifacts: [{ path: "proof.txt", commit: revisedCommit }],
  });
  assert.equal(updated.banked, false);
  assert.ok(updated.revision > bankedRevision);

  // Historically accurate: revision `bankedRevision` really was banked. The
  // *current* revision is unbanked, but this claim is about the earlier one
  // and must not be compared against the current state.
  squad.send(`node #${node.id} revision ${bankedRevision} was banked after review`);

  const report = squad.roomDoctor();
  assert.equal(
    findings(report, "banking_claim_mismatch").length,
    0,
    JSON.stringify(findings(report, "banking_claim_mismatch")),
  );
});

test("MCP: squad_room_doctor is registered as a read-only tool", () => {
  const mcpSrc = readFileSync("src/mcp.ts", "utf8");
  assert.match(mcpSrc, /registerTool\(\s*"squad_room_doctor"/);
});


test("CLI doctor neither reserves runtime identities nor migrates or creates a room", (t) => {
  const { root, db, squad } = bareRoom(t);
  squad.nodeCreate({ title: "existing work", question: "preserve?" });
  const env = { ...process.env, SQUAD_SESSION_ID: "doctor-read-only-session" };
  delete env.SQUAD_PERSONA;
  const run = (...args) => spawnSync(process.execPath, ["dist/index.js", ...args], { encoding: "utf8", env });
  const snapshot = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]);
  const before = snapshot();
  const result = run("doctor", "--room");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(snapshot(), before, "every durable table must remain unchanged");
  db.exec("PRAGMA user_version = 1");
  const oldSchema = run("doctor", "--room");
  assert.notEqual(oldSchema.status, 0);
  assert.match(oldSchema.stderr, /schema 1.*expected/);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
  assert.deepEqual(snapshot(), before);
  env.SQUAD_DIR = join(root, "absent-room");
  assert.notEqual(run("doctor", "--room").status, 0);
  assert.equal(existsSync(env.SQUAD_DIR), false);
  assert.notEqual(run("doctor", "--room", "extra").status, 0);
  assert.equal(existsSync(env.SQUAD_DIR), false);
});

test("storage breakdown reports db/WAL sizes, top table byte shares, and falls back without dbstat", (t) => {
  const { db, squad } = bareRoom(t);
  for (let i = 0; i < 6; i++) squad.send(`payload-${i} ${"m".repeat(2048)}`);

  const report = squad.roomDoctor();
  assert.ok(report.storage, "roomDoctor report should include storage");
  assert.ok(report.storage.db_bytes > 0, `expected db_bytes > 0, got ${report.storage.db_bytes}`);
  assert.ok(report.storage.wal_bytes >= 0, `expected wal_bytes >= 0, got ${report.storage.wal_bytes}`);
  assert.equal(report.storage.total_bytes, report.storage.db_bytes + report.storage.wal_bytes);
  assert.ok(report.storage.page_size > 0);
  assert.ok(report.storage.page_count > 0);
  assert.ok(report.storage.freelist_bytes >= 0);
  assert.ok(["dbstat", "payload_estimate"].includes(report.storage.table_bytes_source));
  assert.ok(report.storage.tables.length > 0);
  const messagesEntry = report.storage.tables.find((entry) => entry.table === "messages");
  assert.ok(messagesEntry, "messages should appear in storage.tables");
  assert.ok(messagesEntry.bytes > 0);
  assert.ok(messagesEntry.row_count >= 6);
  assert.ok(messagesEntry.share_pct > 0 && messagesEntry.share_pct <= 100);
  for (let i = 1; i < report.storage.tables.length; i++) {
    assert.ok(
      report.storage.tables[i - 1].bytes >= report.storage.tables[i].bytes,
      "tables should be ordered by bytes descending",
    );
  }

  const fallback = inspectRoomStorage(db, { disableDbstat: true, topTables: 100 });
  assert.equal(fallback.table_bytes_source, "payload_estimate");
  assert.ok(fallback.db_bytes > 0);
  assert.equal(fallback.total_bytes, fallback.db_bytes + fallback.wal_bytes);
  const fallbackMessages = fallback.tables.find((entry) => entry.table === "messages");
  assert.ok(fallbackMessages, "messages should appear in payload_estimate fallback");
  assert.ok(fallbackMessages.bytes >= 6 * 2048);
  assert.ok(fallbackMessages.row_count >= 6);
  assert.ok(fallbackMessages.share_pct > 0 && fallbackMessages.share_pct <= 100);
  assert.ok(fallback.tables.some((entry) => entry.table === "messages_fts_data"));
  assert.ok(!fallback.tables.some((entry) => entry.table === "messages_fts"),
    "the virtual search table exposes message bodies already counted in messages");

  const formatted = formatRoomDoctorReport(report);
  assert.match(formatted, /== Storage ==/);
  assert.match(formatted, /squad\.db:/);
  assert.match(formatted, /WAL:/);
  assert.match(formatted, /messages/);
});

test("storage diagnostics flag uncompacted pre-0.19.50 node_revisions and recommend squad node compact", (t) => {
  const { db, squad } = bareRoom(t);
  const node = squad.nodeCreate({ title: "Legacy card", question: "Still uncompacted?" });
  for (let i = 0; i < 4; i++) {
    squad.cardEvidenceAdd(node.id, "observation", `note-${i}`, "e".repeat(1024));
  }
  const rows = db
    .prepare("SELECT revision, content_json FROM node_revisions WHERE card_id = ? ORDER BY revision")
    .all(node.id);
  for (const { revision, content_json } of rows) {
    const stored = JSON.parse(content_json);
    const evidence = db
      .prepare("SELECT * FROM science_card_evidence WHERE card_id = ? AND id <= ? ORDER BY id")
      .all(node.id, stored.evidence_cutoff);
    const transitions = db
      .prepare("SELECT * FROM science_card_transitions WHERE card_id = ? AND id <= ? ORDER BY id")
      .all(node.id, stored.transition_cutoff);
    db.prepare("UPDATE node_revisions SET content_json = ? WHERE card_id = ? AND revision = ?").run(
      JSON.stringify({
        card: stored.card,
        dependencies: stored.dependencies,
        artifacts: stored.artifacts,
        evidence,
        transitions,
      }),
      node.id,
      revision,
    );
  }

  const report = squad.roomDoctor();
  assert.ok(report.storage.uncompacted_revisions.count > 0);
  assert.ok(report.storage.uncompacted_revisions.payload_bytes > 0);
  assert.ok(report.storage.uncompacted_revisions.total_revisions >= report.storage.uncompacted_revisions.count);

  const bloat = findings(report, "storage_bloat");
  const compactFinding = bloat.find((f) => /squad node compact/.test(f.next_step));
  assert.ok(compactFinding, `expected a storage_bloat finding recommending squad node compact: ${JSON.stringify(bloat)}`);
  assert.match(compactFinding.evidence, /\d/);
  assert.match(compactFinding.summary, /uncompacted/i);

  const formatted = formatRoomDoctorReport(report);
  assert.match(formatted, /squad node compact/);
  assert.match(formatted, /uncompacted/i);

  squad.nodeCompactRevisions();
  const afterCompact = squad.roomDoctor();
  assert.equal(afterCompact.storage.uncompacted_revisions.count, 0);
  assert.equal(afterCompact.storage.uncompacted_revisions.payload_bytes, 0);
  assert.equal(
    findings(afterCompact, "storage_bloat").filter((f) => /squad node compact/.test(f.next_step)).length,
    0,
  );
});

test("storage diagnostics ignore malformed and wrong-shape node_revisions when counting legacy snapshots", (t) => {
  const { db, squad } = bareRoom(t);
  const node = squad.nodeCreate({ title: "Damaged card", question: "Which snapshots are legacy?" });
  squad.cardEvidenceAdd(node.id, "observation", "nøte-✓", "e".repeat(1024));
  squad.cardEvidenceAdd(node.id, "observation", "plain-note", "f".repeat(1024));
  squad.cardEvidenceAdd(node.id, "observation", "last-note", "g".repeat(1024));
  const rows = db
    .prepare("SELECT revision, content_json, ts FROM node_revisions WHERE card_id = ? ORDER BY revision")
    .all(node.id);
  assert.equal(rows.length, 4, "one revision per content change");

  const legacySnapshot = ({ content_json }) => {
    const stored = JSON.parse(content_json);
    const evidence = db
      .prepare("SELECT * FROM science_card_evidence WHERE card_id = ? AND id <= ? ORDER BY id")
      .all(node.id, stored.evidence_cutoff);
    const transitions = db
      .prepare("SELECT * FROM science_card_transitions WHERE card_id = ? AND id <= ? ORDER BY id")
      .all(node.id, stored.transition_cutoff);
    return JSON.stringify({
      card: stored.card,
      dependencies: stored.dependencies,
      artifacts: stored.artifacts,
      evidence,
      transitions,
    });
  };
  const firstLegacy = legacySnapshot(rows[0]);
  const utf8Legacy = legacySnapshot(rows[2]);
  assert.ok(
    Buffer.byteLength(utf8Legacy) > utf8Legacy.length,
    "fixture must hold multi-byte UTF-8 so payload_bytes cannot pass as a character count",
  );
  const rewrite = db.prepare("UPDATE node_revisions SET content_json = ? WHERE card_id = ? AND revision = ?");
  rewrite.run(firstLegacy, node.id, rows[0].revision);
  rewrite.run("{not json", node.id, rows[1].revision);
  rewrite.run(utf8Legacy, node.id, rows[2].revision);
  rewrite.run(JSON.stringify({ evidence: "not a list", transitions: [1] }), node.id, rows[3].revision);

  const report = squad.roomDoctor();
  assert.deepEqual(report.storage.uncompacted_revisions, {
    count: 2,
    total_revisions: 4,
    payload_bytes: Buffer.byteLength(firstLegacy) + Buffer.byteLength(utf8Legacy),
    oldest_ts: rows[0].ts,
  });
});

test("storage diagnostics keep the empty-room report when no node revisions exist", (t) => {
  const { squad } = bareRoom(t);
  const report = squad.roomDoctor();
  assert.deepEqual(report.storage.uncompacted_revisions, {
    count: 0,
    total_revisions: 0,
    payload_bytes: 0,
    oldest_ts: null,
  });
});

test("storage diagnostics report prunable-message byte estimate and recommend squad prune", (t) => {
  const { db, squad } = bareRoom(t);
  const oldTs = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const m1 = squad.send(`old-prunable-1 ${"a".repeat(3000)}`);
  const m2 = squad.send(`old-prunable-2 ${"b".repeat(3000)}`);
  const mPending = squad.send(`old-pending ${"c".repeat(2000)}`);
  const mUnshipped = squad.send(`old-unshipped ${"d".repeat(2000)}`);
  db.prepare(
    `INSERT INTO route_deliveries (delivery_id, request_id, message_id, dest_room, recipient, status, created_ts)
     VALUES ('d-storage', 'r-storage', ?, '/elsewhere', 'peer', 'pending', ?)`,
  ).run(mPending.id, oldTs);
  db.prepare(
    "INSERT INTO relay_cursors (target, last_message_id) VALUES ('https://collector/v1/logs', ?), ('safehouse:/a room=b', ?)",
  ).run(mPending.id, mPending.id);
  db.prepare("UPDATE messages SET ts = ? WHERE id <= ?").run(oldTs, mUnshipped.id);
  squad.send("fresh message");

  const report = squad.roomDoctor();
  const prunable = report.storage.prunable_messages;
  assert.equal(prunable.count, 2, "only m1 and m2 are prunable (mPending awaits delivery, mUnshipped awaits relay)");
  assert.ok(prunable.estimated_bytes >= 6000, `expected >= 6000 bytes, got ${prunable.estimated_bytes}`);
  assert.equal(prunable.kept_pending_deliveries, 1);
  assert.equal(prunable.kept_unshipped, 1);
  assert.deepEqual(prunable.relay_floor_targets, ["https://collector/v1/logs", "safehouse:/a room=b"]);
  assert.ok(prunable.older_than !== null);
  assert.ok(prunable.cutoff !== null);

  const bloat = findings(report, "storage_bloat");
  const pruneFinding = bloat.find((f) => /squad prune/.test(f.next_step));
  assert.ok(pruneFinding, `expected a storage_bloat finding recommending squad prune: ${JSON.stringify(bloat)}`);
  assert.ok(pruneFinding.evidence.includes(`${prunable.estimated_bytes} payload bytes`));
  assert.match(pruneFinding.next_step, /remove ~[\d.]+ KiB of message payload/i);
  assert.match(pruneFinding.next_step, /prune report measures disk space reclaimed and explains any deferral/i);

  const formatted = formatRoomDoctorReport(report);
  assert.match(formatted, /squad prune/);
  for (const target of prunable.relay_floor_targets) assert.ok(formatted.includes(target));
});

test("storage diagnostics respect SQUAD_RETENTION_DAYS=0 without emitting a prune finding", (t) => {
  const { db, squad } = bareRoom(t);
  const prev = process.env.SQUAD_RETENTION_DAYS;
  process.env.SQUAD_RETENTION_DAYS = "0";
  t.after(() => {
    if (prev === undefined) delete process.env.SQUAD_RETENTION_DAYS;
    else process.env.SQUAD_RETENTION_DAYS = prev;
  });
  const m = squad.send(`ancient ${"z".repeat(4096)}`);
  db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString(), m.id);

  const report = squad.roomDoctor();
  assert.equal(report.storage.prunable_messages.count, 0);
  assert.equal(report.storage.prunable_messages.estimated_bytes, 0);
  assert.equal(report.storage.prunable_messages.older_than, null);
  assert.equal(report.storage.prunable_messages.cutoff, null);
  assert.equal(
    findings(report, "storage_bloat").filter((f) => /squad prune/.test(f.next_step)).length,
    0,
  );
});

test("storage diagnostics stay strictly read-only with legacy snapshots and prunable messages", (t) => {
  const { root, db, squad } = bareRoom(t);
  const node = squad.nodeCreate({ title: "card", question: "read-only?" });
  squad.cardEvidenceAdd(node.id, "observation", "obs-1", "x".repeat(512));
  const row = db
    .prepare("SELECT revision, content_json FROM node_revisions WHERE card_id = ? ORDER BY revision DESC LIMIT 1")
    .get(node.id);
  const stored = JSON.parse(row.content_json);
  const evidence = db
    .prepare("SELECT * FROM science_card_evidence WHERE card_id = ? AND id <= ? ORDER BY id")
    .all(node.id, stored.evidence_cutoff);
  db.prepare("UPDATE node_revisions SET content_json = ? WHERE card_id = ? AND revision = ?").run(
    JSON.stringify({
      card: stored.card,
      dependencies: stored.dependencies,
      artifacts: stored.artifacts,
      evidence,
      transitions: [],
    }),
    node.id,
    row.revision,
  );
  const old = squad.send(`old message ${"y".repeat(2048)}`);
  db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(new Date(Date.now() - 10 * 86_400_000).toISOString(), old.id);

  const snapshot = () =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]);
  const before = snapshot();
  const userVersionBefore = db.prepare("PRAGMA user_version").get().user_version;

  const env = { ...process.env, SQUAD_DIR: join(root, "room"), SQUAD_SESSION_ID: "storage-ro-session" };
  delete env.SQUAD_PERSONA;
  const cli = spawnSync(process.execPath, ["dist/index.js", "doctor", "--room"], { encoding: "utf8", env });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /== Storage ==/);
  assert.match(cli.stdout, /squad node compact/);
  assert.match(cli.stdout, /squad prune/);

  const report = squad.roomDoctor();
  assert.ok(report.storage.uncompacted_revisions.count > 0);
  assert.ok(report.storage.prunable_messages.count > 0);

  assert.deepEqual(snapshot(), before, "storage diagnostics must never mutate any table (cursors, sessions, messages, etc.)");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, userVersionBefore);
});

test("storage fallback runs automatically when dbstat throws on the connection", (t) => {
  const { db, squad } = bareRoom(t);
  squad.send(`fallback-check ${"f".repeat(1500)}`);
  const origPrepare = db.prepare.bind(db);
  const proxyDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql) => {
          if (typeof sql === "string" && /\bdbstat\b/i.test(sql)) {
            throw new Error("no such table: dbstat");
          }
          return origPrepare(sql);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const storage = inspectRoomStorage(proxyDb);
  assert.equal(storage.table_bytes_source, "payload_estimate");
  assert.ok(storage.db_bytes > 0);
  const msgEntry = storage.tables.find((entry) => entry.table === "messages");
  assert.ok(msgEntry && msgEntry.bytes >= 1500);
});

test("storage dbstat ranking includes empty tables with more allocated bytes than messages", (t) => {
  const { db, squad } = bareRoom(t);
  if (!db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'dbstat'").get()) {
    return t.skip("SQLite was built without dbstat");
  }
  squad.send("room started");

  const { storage } = squad.roomDoctor();
  assert.equal(storage.table_bytes_source, "dbstat");
  const allocated = db.prepare(
    "SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name = ?)",
  );
  const messageBytes = allocated.get("messages").bytes;
  for (const table of ["integration_attempts", "message_routes"]) {
    const bytes = allocated.get(table).bytes;
    assert.ok(bytes > messageBytes, `${table} and its indexes occupy more pages than messages`);
    const entry = storage.tables.find((r) => r.table === table);
    assert.ok(entry, `expected ${table} in the top tables`);
    assert.equal(entry.row_count, 0);
    assert.equal(entry.bytes, bytes);
  }
});
