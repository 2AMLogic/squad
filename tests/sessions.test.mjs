import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Squad } from "../dist/core.js";
import { openDb } from "../dist/db.js";

process.env.SQUAD_IDLE_MINUTES = "5";
process.env.SQUAD_STALE_MINUTES = "30";

function openRoom(t) {
  const dir = mkdtempSync(join(tmpdir(), "squad-sessions-"));
  process.env.SQUAD_DIR = dir;
  const db = openDb();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

test("automatic identities can request a name and pinned identities can refine theirs", (t) => {
  const db = openRoom(t);
  const auto = new Squad(db);
  assert.equal(auto.requestModelLabel("solver").applied, true);
  assert.match(auto.persona, /^solver-[a-f0-9]+$/);
  assert.equal(auto.requestPersona("repo").applied, false);
  assert.deepEqual(auto.requestPersona("editor"), { persona: "editor", applied: true });
  assert.equal(auto.identityId, null);
  auto.touch();
  assert.equal(auto.session().persona, "editor");

  const pinned = new Squad(db, "codex", { sessionId: "seat" });
  assert.equal(pinned.requestModelLabel("solver").applied, false);
  assert.match(pinned.requestPersona("codex2", "codex").note, /not a refinement/);
  assert.deepEqual(pinned.requestPersona("CODEX-2", "codex"), { persona: "CODEX-2", applied: true });
  pinned.touch();
  assert.equal(pinned.session().session_id, "seat");
  assert.equal(pinned.session().persona, "CODEX-2");
});

test("shared personas roll up all present sessions but only unexpired peers collide", (t) => {
  const db = openRoom(t);
  const first = new Squad(db, "shared", { sessionId: "first" });
  const second = new Squad(db, "shared", { sessionId: "second" });
  const observer = new Squad(db, "observer");
  first.touch();
  second.touch();
  assert.deepEqual(first.collidingSessions(), ["second"]);

  const old = "2000-01-01T00:00:00.000Z";
  db.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ? WHERE session_id = ?")
    .run(old, old, "second");
  observer.touch();
  const [shared] = observer.peers();
  assert.equal(shared.persona, "shared");
  assert.equal(shared.sessions, 2);
  assert.equal(shared.last_seen, first.session().last_seen);
  assert.deepEqual(shared.sessions_detail.map((s) => [s.session_id, s.state]), [
    ["first", "active"], ["second", "stale"],
  ]);
  assert.deepEqual(first.collidingSessions(), []);
  second.leave({ ownSessionOnly: true });
  assert.equal(observer.peers()[0].sessions, 1);
  assert.equal(observer.peers()[0].sessions_detail, undefined);
});

test("touch renews a lease and join prunes old sessions and orphan cursors", (t) => {
  const db = openRoom(t);
  const current = new Squad(db, "current");
  const expired = new Squad(db, "expired");
  const peer = new Squad(db, "peer");
  assert.equal(current.session(), null);
  for (const s of [current, expired, peer]) s.touch();
  const initial = current.session();
  const old = "2000-01-01T00:00:00.000Z";
  db.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ? WHERE persona != 'peer'")
    .run(old, old);
  for (const id of [expired.sessionId, "already-gone", peer.sessionId]) {
    db.prepare("INSERT INTO session_cursors (session_id, last_seen_id) VALUES (?, 7)").run(id);
  }
  db.prepare("INSERT INTO cursors (persona, last_seen_id) VALUES ('expired', 7)").run();

  current.touch();
  assert.equal(current.sessionId, initial.session_id);
  assert.equal(current.session().joined_at, initial.joined_at);
  assert.ok(current.session().lease_expires_at > current.session().last_seen);
  assert.ok(current.session().last_seen > old);
  assert.ok(expired.session());
  current.join();
  assert.equal(expired.session(), null);
  const cursor = db.prepare("SELECT last_seen_id FROM session_cursors WHERE session_id = ?");
  assert.equal(cursor.get(expired.sessionId), undefined);
  assert.equal(cursor.get("already-gone"), undefined);
  assert.equal(cursor.get(peer.sessionId).last_seen_id, 7);
  assert.equal(db.prepare("SELECT last_seen_id FROM cursors WHERE persona = 'expired'").get().last_seen_id, 7);
});

test("own-session cleanup and persona-wide leave end the intended leases", (t) => {
  const db = openRoom(t);
  const first = new Squad(db, "editor");
  const second = new Squad(db, "editor");
  const cli = new Squad(db, "editor");
  first.touch();
  second.claim("draft.md");
  const firstId = first.sessionId;
  const secondId = second.sessionId;
  assert.deepEqual(cli.leave({ ownSessionOnly: true }), {
    persona: "editor", sessions_ended: [], left_ts: null, sessions_remaining: 2,
  });
  const own = first.leave({ ownSessionOnly: true });
  assert.deepEqual(own.sessions_ended, [firstId]);
  assert.equal(own.sessions_remaining, 1);
  const notice = db.prepare("SELECT * FROM messages WHERE body LIKE '%left the room%'");
  assert.equal(notice.get(), undefined);

  const all = cli.leave();
  const announcements = notice.all();
  assert.equal(announcements.length, 1);
  const [announcement] = announcements;
  assert.equal(announcement.kind, "system");
  assert.match(announcement.body, /still holding draft\.md/);
  // Sending the notice opens a lease for the fresh CLI, which must end as well.
  assert.notEqual(announcement.session_id, secondId);
  assert.deepEqual(all.sessions_ended.sort(), [secondId, announcement.session_id].sort());
  assert.equal(all.sessions_remaining, 0);
  assert.equal(second.session().left_ts, all.left_ts);
  assert.deepEqual(cli.members(), []);
});

test("holders retain live local PIDs, prune exited ones and leave remote rows alone", (t) => {
  const db = openRoom(t);
  const s = new Squad(db, "server");
  const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(child.status, 0);
  const otherHost = hostname() + "-other";
  db.prepare("INSERT INTO mcp_holders (host, pid) VALUES (?, ?)").run(otherHost, child.pid);
  s.registerHolder();
  s.registerHolder(child.pid);
  assert.deepEqual(s.listHolders().map((r) => [r.host, r.pid]), [[hostname(), process.pid]]);
  s.unregisterHolder();
  const remaining = db.prepare("SELECT host, pid FROM mcp_holders").all();
  assert.deepEqual(remaining.map((r) => [r.host, r.pid]), [[otherHost, child.pid]]);
});

test("withDb copies keep their own model label, lease, announcements and database", (t) => {
  const originalDb = openRoom(t);
  const original = new Squad(originalDb);
  const replacementDb = openRoom(t);
  const copy = original.withDb(replacementDb);
  assert.equal(copy.identityId, original.identityId);
  assert.equal(copy.requestModelLabel("replacement").applied, true);
  assert.equal(original.requestModelLabel("original").applied, true);
  assert.match(copy.persona, /^replacement-/);
  assert.match(original.persona, /^original-/);
  copy.touch();
  assert.equal(original.sessionId, null);
  original.touch();
  assert.notEqual(copy.sessionId, original.sessionId);
  assert.deepEqual(original.members().map((m) => m.persona), [original.persona]);
  assert.deepEqual(copy.members().map((m) => m.persona), [copy.persona]);
  copy.leave();
  assert.equal(original.session().left_ts, null);
  assert.equal(originalDb.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
  assert.equal(replacementDb.prepare("SELECT sender FROM messages").get().sender, copy.persona);
});
