import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Handoff messages (#426): the durable tier between chat and Science Cards.
// `squad send --handoff` / `squad_send` with `kind: "handoff"` stores a
// summary with its own message kind; `squad prune` keeps those rows unless it
// is run with `--include-handoffs`; `squad_join` returns the latest handoffs
// whatever their age. Rows are aged by rewriting their timestamps.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(repoRoot, "dist", "index.js");
const scratch = mkdtempSync(join(tmpdir(), "squad-test-handoff-"));
process.env.SQUAD_DIR = join(scratch, "boot");
delete process.env.SQUAD_RETENTION_DAYS;

const { openDb } = await import("../dist/db.js");
const { Squad } = await import("../dist/core.js");
const {
  DEFAULT_JOIN_HANDOFFS,
  MAX_HANDOFF_ARTIFACTS,
  MAX_HANDOFF_ARTIFACT_LENGTH,
  MAX_HANDOFF_TITLE_LENGTH,
  formatHandoff,
  parseHandoff,
} = await import("../dist/handoff.js");
const { ensureSearchIndex, searchRoom } = await import("../dist/search.js");
const { formatPruneReport, prunableMessageSql, relayFloor, retentionMs } = await import("../dist/retention.js");
const { formatRoomDoctorReport } = await import("../dist/room-doctor.js");
const { parseHandoffSendArgs, parsePruneArgs, SUB_USAGE } = await import("../dist/cli.js");
const { runWait } = await import("../dist/wait.js");
const { observeDirectedItems } = await import("../dist/reentry-room.js");
const { observeDirectedWork } = await import("../dist/waker.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const ids = (xs) => xs.map((x) => x.id);
const sorted = (xs) => [...xs].sort((a, b) => a - b);

let rooms = 0;
function freshRoom() {
  process.env.SQUAD_DIR = join(scratch, `room-${++rooms}`);
  return openDb();
}

/** Age every message with id <= maxId by `days`; returns the timestamp they got. */
function ageMessages(db, maxId, days) {
  const ts = ago(days);
  db.prepare("UPDATE messages SET ts = ? WHERE id <= ?").run(ts, maxId);
  return ts;
}

const storedIds = (db) => db.prepare("SELECT id FROM messages ORDER BY id").all().map((m) => m.id);
const storedRows = (db) => db.prepare("SELECT * FROM messages ORDER BY id").all();
const indexed = (db) => db.prepare("SELECT COUNT(*) AS n FROM messages_fts_docsize").get().n;

/** A room with aged and fresh chatter and handoffs of every shape prune must tell apart. */
function seededRoom() {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const oldChatter = [bob.send("old chatter 1"), bob.send("old chatter 2")];
  const oldHandoffs = [
    bob.send("aged summary 1", "handoff", { title: "Aged one", artifacts: ["src/old1.ts"] }),
    bob.send("aged summary 2", "handoff", { title: "Aged two" }),
  ];
  ageMessages(db, oldHandoffs[1].id, 10);
  const freshChatter = bob.send("fresh chatter");
  const freshHandoff = bob.send("fresh summary", "handoff", { title: "Fresh" });
  return { db, bob, oldChatter, oldHandoffs, freshChatter, freshHandoff };
}

// --- the stored form -------------------------------------------------------

test("a handoff's title and artifacts are a short header above the text, and read back exactly", () => {
  const text = "Tokenizer rewrite done.\n\nNext: update docs/parser.md.";
  const stored = formatHandoff(text, {
    title: "Parser fix: tests green",
    artifacts: ["src/parser.ts", "tests/a, b.test.mjs"],
  });
  assert.equal(
    stored,
    "Title: Parser fix: tests green\nArtifact: src/parser.ts\nArtifact: tests/a, b.test.mjs\n\n" + text,
  );
  assert.deepEqual(parseHandoff(stored), {
    title: "Parser fix: tests green",
    artifacts: ["src/parser.ts", "tests/a, b.test.mjs"],
    body: text,
  });

  // Without fields the text is stored as it is; an artifact needs no title.
  assert.equal(formatHandoff("plain", {}), "plain");
  assert.deepEqual(parseHandoff("plain"), { title: null, artifacts: [], body: "plain" });
  assert.equal(formatHandoff("t", { title: "T" }), "Title: T\n\nt");
  assert.equal(formatHandoff("t", { artifacts: ["a"] }), "Artifact: a\n\nt");
  assert.deepEqual(parseHandoff("Artifact: a\n\nt"), { title: null, artifacts: ["a"], body: "t" });

  // Fields are trimmed; the text is left alone.
  assert.equal(
    formatHandoff("  keep my spaces  ", { title: "  T  ", artifacts: [" a "] }),
    "Title: T\nArtifact: a\n\n  keep my spaces  ",
  );
});

test("whatever the text looks like, a handoff reads back as it was written", () => {
  const texts = [
    "",
    " ",
    "\n\nleading blank line",
    "\nleading newline",
    "Title: looks like a header\n\nbut is the sender's own text",
    "Artifact: src/a.ts\nArtifact: src/b.ts\n\nnot ours either",
    "Artifact: src/a.ts",
    "Title: x\r\n\r\nwindows",
    "line one\nline two\n\nline four",
    "Handoff: not a label we use\n\ntext",
    "日本語 の テキスト",
    "a\ttab\tand\r\nCRLF",
    "--force is broken",
  ];
  const fields = [
    {},
    { title: "T" },
    { title: "Title: nested", artifacts: [] },
    { artifacts: ["a", "b"] },
    { title: "T", artifacts: ["Artifact: x", "two words/with spaces.ts"] },
  ];
  for (const body of texts)
    for (const f of fields) {
      const parsed = parseHandoff(formatHandoff(body, f));
      assert.deepEqual(
        parsed,
        { title: f.title ?? null, artifacts: f.artifacts ?? [], body },
        JSON.stringify([body, f]),
      );
    }

  // Text that merely looks like a header is left whole: no blank line after
  // the labels, or a line among them that is not one.
  for (const text of ["Artifact: x is the file", "Title: x\nplain\n\ntext"])
    assert.deepEqual(parseHandoff(text), { title: null, artifacts: [], body: text });
});

test("title and artifacts must be single lines inside their bounds", () => {
  for (const [fields, re] of [
    [{ title: "" }, /handoff title/],
    [{ title: "   " }, /handoff title/],
    [{ title: "two\nlines" }, /handoff title/],
    [{ title: "cr\rline" }, /handoff title/],
    [{ title: "x".repeat(MAX_HANDOFF_TITLE_LENGTH + 1) }, /handoff title/],
    [{ artifacts: [""] }, /handoff artifact/],
    [{ artifacts: ["ok", "two\nlines"] }, /handoff artifact/],
    [{ artifacts: ["x".repeat(MAX_HANDOFF_ARTIFACT_LENGTH + 1)] }, /handoff artifact/],
    [
      { artifacts: Array.from({ length: MAX_HANDOFF_ARTIFACTS + 1 }, (_, i) => `a${i}`) },
      new RegExp(`at most ${MAX_HANDOFF_ARTIFACTS} artifacts`),
    ],
  ])
    assert.throws(() => formatHandoff("text", fields), re, JSON.stringify(fields));

  // The bounds themselves are fine.
  const longest = "x".repeat(MAX_HANDOFF_TITLE_LENGTH);
  assert.equal(formatHandoff("t", { title: longest }), `Title: ${longest}\n\nt`);
  const full = Array.from(
    { length: MAX_HANDOFF_ARTIFACTS },
    (_, i) => "y".repeat(MAX_HANDOFF_ARTIFACT_LENGTH - 2) + String(i).padStart(2, "0"),
  );
  assert.deepEqual(parseHandoff(formatHandoff("t", { artifacts: full })), { title: null, artifacts: full, body: "t" });
});

// --- send ------------------------------------------------------------------

test("Squad.send stores a handoff under its own kind, with its title and artifacts", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const h = bob.send("Parser done. Next: docs.", "handoff", {
    title: "Parser fix",
    artifacts: ["src/parser.ts"],
  });
  assert.equal(h.kind, "handoff");
  assert.equal(h.occurrences, 1);
  assert.equal(h.body, "Title: Parser fix\nArtifact: src/parser.ts\n\nParser done. Next: docs.");
  assert.deepEqual({ ...db.prepare("SELECT sender, kind, body FROM messages WHERE id = ?").get(h.id) }, {
    sender: "bob",
    kind: "handoff",
    body: h.body,
  });
  const [read] = bob.read(1);
  assert.equal(read.kind, "handoff");
  assert.equal(read.body, h.body);
  assert.ok(Date.parse(h.ts) >= Date.now() - 5_000);

  // Only system notices collapse: a repeated handoff is a second handoff.
  const again = bob.send("Parser done. Next: docs.", "handoff", { title: "Parser fix" });
  assert.notEqual(again.id, h.id);
  assert.equal(again.occurrences, 1);

  const bare = bob.send("bare handoff", "handoff");
  assert.equal(bare.kind, "handoff");
  assert.equal(db.prepare("SELECT body FROM messages WHERE id = ?").get(bare.id).body, "bare handoff");
  assert.deepEqual(
    bob.readContext(h.id, 0).messages.map((m) => [m.id, m.kind]),
    [[h.id, "handoff"]],
  );
});

test("send refuses handoff fields on any other kind, and a malformed handoff, before it writes", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  for (const kind of ["chat", "system", undefined])
    assert.throws(() => bob.send("x", kind, { title: "t" }), /handoff/, String(kind));
  assert.throws(() => bob.send("x", "chat", { artifacts: ["a"] }), /handoff/);
  assert.equal(bob.send("x", "chat", {}).kind, "chat", "an empty fields object carries no handoff");
  assert.throws(() => bob.send("x", "handoff", { title: "two\nlines" }), /handoff title/);
  assert.deepEqual(
    db.prepare("SELECT kind, body FROM messages").all().map((r) => ({ ...r })),
    [{ kind: "chat", body: "x" }],
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 1, "a refused handoff opened no presence");
});

// --- the join digest -------------------------------------------------------

test("join returns the latest handoffs whatever their age, oldest first, next to the window-limited history", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const made = [];
  for (let i = 1; i <= DEFAULT_JOIN_HANDOFFS + 2; i++)
    made.push(
      bob.send(`where things stand ${i}`, "handoff", { title: `handoff ${i}`, artifacts: [`src/f${i}.ts`] }),
    );
  const chatter = bob.send("old chatter");
  const aged = ageMessages(db, chatter.id, 10);
  const freshChatter = bob.send("fresh chatter");
  const fresh = bob.send("fresh stand", "handoff", { title: "handoff fresh" });

  const alice = new Squad(db, "alice");
  const joined = alice.join();
  assert.deepEqual(
    joined.recent.map((m) => [m.id, m.kind]),
    [
      [freshChatter.id, "chat"],
      [fresh.id, "handoff"],
    ],
    "history still leaves out everything older than the window, handoffs included",
  );
  assert.equal(joined.backlog.messages, 1, "an aged handoff is not backlog: prune would keep it");
  assert.deepEqual(
    ids(joined.handoffs),
    [...made.slice(3), fresh].map((h) => h.id),
    `the latest ${DEFAULT_JOIN_HANDOFFS}, oldest first`,
  );
  assert.deepEqual(joined.handoffs[0], {
    id: made[3].id,
    ts: aged,
    sender: "bob",
    title: "handoff 4",
    artifacts: ["src/f4.ts"],
    body: "where things stand 4",
  });
  assert.deepEqual(joined.handoffs.at(-1), {
    id: fresh.id,
    ts: fresh.ts,
    sender: "bob",
    title: "handoff fresh",
    artifacts: [],
    body: "fresh stand",
  });

  // A digest of another size, and the sender's own handoffs are in it too.
  assert.deepEqual(ids(new Squad(db, "carol").join(30, 2).handoffs), [made.at(-1).id, fresh.id]);
  const own = alice.send("alice hands off", "handoff", { title: "From alice" });
  assert.deepEqual(
    ids(new Squad(db, "alice").join().handoffs),
    [...ids(made.slice(4)), fresh.id, own.id],
  );

  // With the window off, history has everything and the digest is the same list.
  process.env.SQUAD_RETENTION_DAYS = "0";
  try {
    const off = new Squad(db, "dave").join();
    assert.equal(off.recent.length, DEFAULT_JOIN_HANDOFFS + 6);
    assert.deepEqual(ids(off.handoffs), [...ids(made.slice(4)), fresh.id, own.id]);
  } finally {
    delete process.env.SQUAD_RETENTION_DAYS;
  }

  assert.deepEqual(new Squad(freshRoom(), "erin").join().handoffs, []);
});

test("join leaves messages written by a peer during catch-up unread", (t) => {
  const db = freshRoom();
  const peerDb = openDb();
  t.after(() => {
    peerDb.close();
    db.close();
  });
  const reader = new Squad(db, "alice");
  const peer = new Squad(peerDb, "bob");
  const beforeJoin = peer.send("Before join", "handoff");
  const duringJoin = [];
  const read = reader.read.bind(reader);
  t.mock.method(reader, "read", (...args) => {
    duringJoin.push(peer.send("Chat before the history read"));
    return read(...args);
  }, { times: 1 });
  const recentHandoffs = reader.recentHandoffs.bind(reader);
  t.mock.method(reader, "recentHandoffs", (...args) => {
    duringJoin.push(peer.send("Chat after the history read"), peer.send("Handoff during join", "handoff"));
    return recentHandoffs(...args);
  }, { times: 1 });

  const joined = reader.join();
  assert.deepEqual(ids(reader.check()), ids(duringJoin));
  assert.deepEqual(ids(joined.recent), [beforeJoin.id]);
  assert.deepEqual(ids(joined.handoffs), [beforeJoin.id]);
});

test("a consuming check leaves messages written by a peer during the read unread", (t) => {
  const db = freshRoom();
  const peerDb = openDb();
  t.after(() => {
    peerDb.close();
    db.close();
  });
  const reader = new Squad(db, "alice");
  const peer = new Squad(peerDb, "bob");
  reader.join();
  const beforeCheck = peer.send("Before check");
  const unreadSince = reader.unreadSince.bind(reader);
  let duringCheck;
  t.mock.method(reader, "unreadSince", (...args) => {
    const rows = unreadSince(...args);
    duringCheck = peer.send("During check");
    return rows;
  }, { times: 1 });

  assert.deepEqual(ids(reader.check()), [beforeCheck.id]);
  assert.deepEqual(ids(reader.check()), [duringCheck.id]);
});

// --- prune -----------------------------------------------------------------

test("prune keeps aged handoffs by default and reports how many it kept", () => {
  const { db, bob, oldHandoffs, freshChatter, freshHandoff } = seededRoom();
  const before = storedRows(db);
  const dry = bob.prune({ olderThanMs: 3 * DAY, dryRun: true });
  assert.equal(dry.messages, 2, "only the chatter would go");
  assert.equal(dry.handoffs, 0);
  assert.equal(dry.kept.handoffs, 2);
  assert.equal(dry.kept.messages, before.length - 2);
  assert.deepEqual(storedRows(db), before, "a dry run writes nothing");

  const report = bob.prune({ olderThanMs: 3 * DAY });
  assert.equal(report.messages, 2);
  assert.equal(report.handoffs, 0);
  assert.equal(report.kept.handoffs, 2);
  assert.deepEqual(storedIds(db), [...ids(oldHandoffs), freshChatter.id, freshHandoff.id]);
  assert.deepEqual(ids(bob.recentHandoffs()), [...ids(oldHandoffs), freshHandoff.id]);
  const text = formatPruneReport(report);
  assert.match(text, /^  messages: +2$/m);
  assert.match(text, /^  messages: +4 \(incl\. 2 old handoffs\)$/m);

  // A second run has nothing left to do.
  const again = bob.prune({ olderThanMs: 3 * DAY });
  assert.equal(again.messages, 0);
  assert.equal(again.kept.handoffs, 2);
});

test("--include-handoffs deletes aged handoffs too, and the dry run predicts it", () => {
  const { db, bob, freshChatter, freshHandoff } = seededRoom();
  const before = storedRows(db);
  const dry = bob.prune({ olderThanMs: 3 * DAY, dryRun: true, includeHandoffs: true });
  assert.deepEqual([dry.messages, dry.handoffs, dry.kept.handoffs, dry.kept.messages], [4, 2, 0, 2]);
  assert.deepEqual(storedRows(db), before);

  const report = bob.prune({ olderThanMs: 3 * DAY, includeHandoffs: true });
  assert.deepEqual([report.messages, report.handoffs, report.kept.handoffs], [4, 2, 0]);
  assert.deepEqual(storedIds(db), [freshChatter.id, freshHandoff.id], "a handoff inside the window stays");
  assert.deepEqual(ids(bob.recentHandoffs()), [freshHandoff.id]);
  const text = formatPruneReport(report);
  assert.match(text, /^  messages: +4 \(incl\. 2 handoffs\)$/m);
  assert.match(text, /^  messages: +2$/m);
  assert.doesNotMatch(text, /old handoffs/);
});

test("an aged handoff held by a pending delivery or a relay counts under that rule, not as a kept handoff", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const free = bob.send("free to go", "handoff");
  const pending = bob.send("held for delivery", "handoff");
  const unshipped = bob.send("held for relay", "handoff");
  db.prepare(
    `INSERT INTO route_deliveries (delivery_id, request_id, message_id, dest_room, recipient, status, created_ts)
     VALUES ('d1', 'r1', ?, '/elsewhere', 'far', 'pending', ?)`,
  ).run(pending.id, ago(10));
  // The relay shipped up to `pending`; `unshipped` has not reached it yet.
  db.prepare("INSERT INTO relay_cursors (target, last_message_id) VALUES ('https://collector/v1/logs', ?)").run(pending.id);
  ageMessages(db, unshipped.id, 10);

  const kept = bob.prune({ olderThanMs: 3 * DAY });
  assert.equal(kept.messages, 0);
  assert.deepEqual(
    [kept.kept.pending_deliveries, kept.kept.unshipped, kept.kept.handoffs],
    [1, 1, 1],
    "each kept row is counted once, under the rule that kept it",
  );
  assert.equal(kept.kept.messages, 3);

  const gone = bob.prune({ olderThanMs: 3 * DAY, includeHandoffs: true });
  assert.deepEqual(
    [gone.messages, gone.handoffs, gone.kept.pending_deliveries, gone.kept.unshipped, gone.kept.handoffs],
    [1, 1, 1, 1, 0],
  );
  assert.deepEqual(storedIds(db), [pending.id, unshipped.id]);
});

test("parsePruneArgs takes --include-handoffs", () => {
  assert.deepEqual(parsePruneArgs([]), {
    olderThanMs: 3 * DAY,
    dryRun: false,
    includeHandoffs: false,
    json: false,
  });
  assert.deepEqual(parsePruneArgs(["--include-handoffs", "--dry-run"]), {
    olderThanMs: 3 * DAY,
    dryRun: true,
    includeHandoffs: true,
    json: false,
  });
  assert.throws(() => parsePruneArgs(["--include-handoff"]), /usage: squad prune/);
});

// --- search index ----------------------------------------------------------

test("the search index stays in step with the handoffs a prune keeps and the ones --include-handoffs deletes", () => {
  for (const includeHandoffs of [false, true]) {
    const db = freshRoom();
    const bob = new Squad(db, "bob");
    const alpha = bob.send("needle alpha summary", "handoff", {
      title: "Alphine",
      artifacts: ["src/alpha.ts"],
    });
    const beta = bob.send("needle beta summary", "handoff", { title: "Betazine", artifacts: ["src/beta.ts"] });
    const chatter = bob.send("needle aged chatter");
    ageMessages(db, chatter.id, 10);
    const fresh = bob.send("needle fresh chatter");
    bob.prune({ olderThanMs: 3 * DAY, includeHandoffs });
    const note = `includeHandoffs=${includeHandoffs}`;

    // The triggers maintained the index throughout: nothing is left to backfill.
    assert.equal(indexed(db), storedIds(db).length, note);
    assert.deepEqual(ensureSearchIndex(db), { indexed: 0, complete: true });

    const survivors = includeHandoffs ? [fresh] : [alpha, beta, fresh];
    assert.deepEqual(sorted(ids(searchRoom(db, "needle").messages)), sorted(survivors.map((m) => m.id)), note);
    // While it is stored, a handoff is found by its title and by an artifact.
    assert.deepEqual(sorted(ids(searchRoom(db, "alphine").messages)), includeHandoffs ? [] : [alpha.id]);
    assert.deepEqual(sorted(ids(searchRoom(db, "betazine").messages)), includeHandoffs ? [] : [beta.id]);
    assert.deepEqual(sorted(ids(searchRoom(db, "src/alpha.ts").messages)), includeHandoffs ? [] : [alpha.id]);
    assert.equal(indexed(db), storedIds(db).length);
    assert.doesNotThrow(() => db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('integrity-check')"));
  }
});

test("a search returns a handoff as that kind, with its title and artifacts in the snippet", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const h = bob.send("summary", "handoff", { title: "Parser fix", artifacts: ["src/parser.ts"] });
  const hit = searchRoom(db, "parser").messages.find((m) => m.id === h.id);
  assert.equal(hit.kind, "handoff");
  assert.equal(hit.snippet, "Title: [Parser] fix Artifact: src/[parser].ts  summary");
});

test("prune --include-handoffs works on a room whose index was never backfilled", () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const gone = bob.send("needle goes", "handoff", { title: "Leaving" });
  const stays = bob.send("needle stays", "handoff", { title: "Staying" });
  // Rows on disk, nothing indexed: the room a build without the index left.
  db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('delete-all')");
  assert.equal(indexed(db), 0);
  ageMessages(db, gone.id, 10);

  const report = bob.prune({ olderThanMs: 3 * DAY, includeHandoffs: true });
  assert.deepEqual([report.handoffs, storedIds(db)], [1, [stays.id]]);
  assert.deepEqual(ensureSearchIndex(db), { indexed: 1, complete: true });
  assert.deepEqual(ids(searchRoom(db, "needle").messages), [stays.id]);
  assert.equal(indexed(db), 1);
});

test("squad wait wakes on a peer handoff and recognizes @mentions inside it", async () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const alice = new Squad(db, "alice");
  alice.join();
  const handoff = bob.send("@alice handing off parser fix", "handoff", { title: "Parser handoff" });
  assert.deepEqual(ids(observeDirectedItems(alice, "alice").directed), [handoff.id]);
  assert.deepEqual(observeDirectedWork(db, "alice", Date.now()).messageIds, [handoff.id]);
  const clock = { now: () => Date.now(), sleep: async () => {} };
  const r = await runWait(alice, db, { clock, maxSeconds: 0, sessionKey: "w-handoff", parkMinutes: 45 });
  assert.equal(r.woke, true);
  assert.deepEqual(r.reasons, ["mention", "chat"]);
  assert.equal(r.next.kind, "reply");
  assert.deepEqual(
    r.messages.map((m) => m.kind),
    ["handoff"],
  );
});

test("handoff artifacts do not direct wait, inbox, or waker activity", async () => {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const alice = new Squad(db, "alice");
  const review = alice.reviewOpen("carol", "Review the parser");
  alice.join();
  const handoff = bob.send("Build passed.", "handoff", {
    artifacts: ["packages/@repo/ui/index.ts", "notes/@alice.md", `notes/review #${review.id}.md`],
  });
  const inbox = observeDirectedItems(alice, "alice", ["repo"]);
  const waker = observeDirectedWork(db, "alice", Date.now());
  const clock = { now: () => Date.now(), sleep: async () => {} };
  const r = await runWait(alice, db, { clock, maxSeconds: 0, sessionKey: "w-handoff", parkMinutes: 45 });

  assert.deepEqual(ids(inbox.unread), [handoff.id]);
  assert.deepEqual(ids(inbox.directed), []);
  assert.deepEqual(waker.messageIds, []);
  assert.equal(r.woke, true);
  assert.deepEqual(r.reasons, ["chat"]);
  assert.deepEqual(ids(r.messages), [handoff.id]);
  assert.notEqual(r.next.kind, "reply");
});

test("prune and the doctor count the same rows as prunable, handoffs aside", (t) => {
  const { db, bob, freshHandoff } = seededRoom();
  const heldBelow = bob.send("aged handoff below the relay floor, held for delivery", "handoff");
  const shipped = bob.send("aged handoff the relay shipped", "handoff");
  const heldAbove = bob.send("aged handoff above the relay floor, held for delivery", "handoff");
  const lagging = bob.send("aged handoff the relay has not shipped", "handoff");
  const pending = db.prepare(
    `INSERT INTO route_deliveries (delivery_id, request_id, message_id, dest_room, recipient, status, created_ts)
     VALUES (?, 'r1', ?, '/elsewhere', 'far', 'pending', ?)`,
  );
  pending.run("d1", heldBelow.id, ago(10));
  pending.run("d2", heldAbove.id, ago(10));
  // The relay shipped up to `shipped`: `heldAbove` and `lagging` sit above its floor.
  db.prepare("INSERT INTO relay_cursors (target, last_message_id) VALUES ('https://collector/v1/logs', ?)").run(shipped.id);
  // Age the four added rows to exercise the overlapping exemptions.
  db.prepare("UPDATE messages SET ts = ? WHERE id IN (?, ?, ?, ?)").run(
    ago(10),
    heldBelow.id,
    shipped.id,
    heldAbove.id,
    lagging.id,
  );
  // One clock and one window for both reports: the doctor reads Date.now(), prune takes nowMs.
  const nowMs = Date.now();
  t.mock.method(Date, "now", () => nowMs);
  const olderThanMs = retentionMs();
  const cutoff = new Date(nowMs - olderThanMs).toISOString();
  // This handoff is below the relay floor and exactly at the age cutoff.
  db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(cutoff, freshHandoff.id);
  const count = (includeHandoffs) =>
    db
      .prepare(`SELECT COUNT(*) AS n FROM messages m WHERE ${prunableMessageSql(includeHandoffs)}`)
      .get(cutoff, relayFloor(db)).n;
  assert.deepEqual([count(false), count(true)], [2, 5], "only --include-handoffs makes the handoffs prunable");

  const report = bob.roomDoctor();
  const prunable = report.storage.prunable_messages;
  const pruneOptions = { olderThanMs, dryRun: true, nowMs };
  const dry = bob.prune(pruneOptions);
  assert.equal(prunable.count, 2, "the estimate is what a plain squad prune removes");
  assert.deepEqual(
    [
      prunable.count,
      prunable.kept_pending_deliveries,
      prunable.kept_unshipped,
      prunable.kept_handoffs,
    ],
    [dry.messages, dry.kept.pending_deliveries, dry.kept.unshipped, dry.kept.handoffs],
    "the doctor explains what a prune keeps, row for row",
  );
  // heldBelow is pending before it is a handoff; heldAbove is pending before
  // the relay holds it; lagging is the relay's before it is a handoff.
  assert.deepEqual(
    [prunable.kept_pending_deliveries, prunable.kept_unshipped, prunable.kept_handoffs],
    [2, 1, 3],
    "each kept row is counted once, under the rule that kept it",
  );
  assert.match(formatRoomDoctorReport(report), /held: 3 handoffs, 2 pending delivery, 1 unshipped/);

  const withHandoffs = bob.prune({ ...pruneOptions, includeHandoffs: true });
  assert.equal(withHandoffs.messages, dry.messages + dry.kept.handoffs);
  assert.equal(withHandoffs.handoffs, dry.kept.handoffs);
  assert.deepEqual(withHandoffs.kept, {
    ...dry.kept,
    messages: dry.kept.messages - dry.kept.handoffs,
    handoffs: 0,
  });
});

// --- export / import -------------------------------------------------------

test("a handoff travels with an exported room, header and all", async () => {
  const { db, bob } = seededRoom();
  const file = join(scratch, `export-${++rooms}.db`);
  await bob.exportRoom(file);
  const dest = freshRoom();
  new Squad(dest, "carol").importRoom(file);
  assert.deepEqual(new Squad(dest, "carol").recentHandoffs(), new Squad(db, "carol").recentHandoffs());
  assert.deepEqual(
    dest.prepare("SELECT id, kind, body FROM messages ORDER BY id").all(),
    db.prepare("SELECT id, kind, body FROM messages ORDER BY id").all(),
  );
});

// --- CLI -------------------------------------------------------------------

const MARKERS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID"];

/** A git repo with its own room, as a person or a pinned agent would use it. */
function cliRoom() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "squad-handoff-")));
  execFileSync("git", ["init", "-q", repo]);
  return repo;
}

/** The `squad` CLI in `repo`, with no ambient identity, room or harness marker unless given. */
function run(repo, args, env = {}) {
  const merged = { ...process.env, ...env };
  for (const key of ["SQUAD_PERSONA", "SQUAD_SESSION_ID", "SQUAD_DIR", "SQUAD_RETENTION_DAYS", ...MARKERS])
    if (!(key in env)) delete merged[key];
  return spawnSync(process.execPath, [entry, ...args], { cwd: repo, env: merged, encoding: "utf8" });
}

/** Read the room with SQL; `write` is a function so each use closes the handle. */
function withRoomDb(repo, write) {
  const db = new DatabaseSync(join(repo, ".squad", "squad.db"));
  try {
    return write(db);
  } finally {
    db.close();
  }
}

test("squad send --handoff stores a handoff and prints it; --help and a bad flag post nothing", () => {
  const repo = cliRoom();
  const alice = { SQUAD_PERSONA: "alice" };
  const posted = run(
    repo,
    [
      "send",
      "--handoff",
      "--title",
      "Parser fix: tests green",
      "--artifact",
      "src/parser.ts",
      "--artifact=tests/parser.test.mjs",
      "Tokenizer done.",
      "Next: docs.",
    ],
    alice,
  );
  assert.equal(posted.status, 0, posted.stderr);
  assert.equal(
    posted.stdout,
    `${posted.stdout.slice(0, 8)} <alice> [handoff] Parser fix: tests green\n` +
      "  Tokenizer done. Next: docs.\n" +
      "  artifacts: src/parser.ts, tests/parser.test.mjs\n",
  );
  assert.deepEqual(
    withRoomDb(repo, (db) => db.prepare("SELECT kind, body FROM messages").all().map((r) => ({ ...r }))),
    [
      {
        kind: "handoff",
        body: "Title: Parser fix: tests green\nArtifact: src/parser.ts\nArtifact: tests/parser.test.mjs\n\nTokenizer done. Next: docs.",
      },
    ],
  );

  // Only the leading flags are parsed; the rest is the text.
  const bare = run(repo, ["send", "--handoff", "bare", "--title", "still text"], alice);
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stdout, /^\d\d:\d\d:\d\d <alice> \[handoff\] bare --title still text\n$/);
  assert.match(run(repo, ["read"], alice).stdout, /^ {2}Tokenizer done\. Next: docs\.\n {2}artifacts: src\/parser\.ts, tests\/parser\.test\.mjs$/m);

  assert.match(
    run(repo, ["send", "--help"], alice).stdout,
    /squad send --handoff \[--title <text>\] \[--artifact <path>\]\.\.\. \[--attach <path>\]\.\.\. <text\.\.\.>/,
  );
  assert.match(run(repo, ["help"], alice).stdout, /squad send --handoff /);

  const count = () => withRoomDb(repo, (db) => db.prepare("SELECT COUNT(*) AS n FROM messages").get().n);
  const before = count();
  for (const flag of ["--help", "-h"]) {
    const help = run(repo, ["send", "--handoff", flag], alice);
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.startsWith(SUB_USAGE["send --handoff"]), help.stdout);
  }

  for (const args of [
    ["--handoff"],
    ["--handoff", "--title"],
    ["--handoff", "--title", ""],
    ["--handoff", "--title", "a", "--title", "b", "text"],
    ["--handoff", "--artifact"],
    ["--handoff", "--artifact="],
    ["--handoff", "--titel", "x", "text"],
    ["--handoff", "--reply", "1", "text"],
    ["--handoff", "--room", repo, "text"],
    ["--handoff", "--title", "two\nlines", "text"],
  ]) {
    const res = run(repo, ["send", ...args], alice);
    assert.equal(res.status, 1, `${args.join(" ")}: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /^squad: (squad: )?usage: squad send --handoff|\nusage: squad send --handoff/);
    assert.equal(res.stdout, "");
  }
  assert.equal(count(), before, "nothing was posted by a refused command");

  // From an agent harness with no identity, a handoff is refused like any send.
  const harness = run(repo, ["send", "--handoff", "who am I"], { CLAUDECODE: "1" });
  assert.notEqual(harness.status, 0);
  assert.match(harness.stderr, /refusing to post as 'human'/);
  assert.equal(count(), before);

  // --room posts a request into another room; a handoff is for this one.
  const other = cliRoom();
  try {
    assert.equal(run(other, ["send", "seed"], { SQUAD_PERSONA: "seed" }).status, 0);
    const mixed = run(repo, ["send", "--room", other, "--handoff", "not a request"], alice);
    assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr);
    assert.match(mixed.stderr, /--room cannot be combined with --handoff/);
    assert.deepEqual(
      withRoomDb(other, (db) => db.prepare("SELECT body FROM messages").all().map((m) => m.body)),
      ["seed"],
    );
    assert.equal(count(), before);
  } finally {
    rmSync(other, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("parseHandoffSendArgs takes leading --title/--artifact flags in either spelling", () => {
  assert.deepEqual(parseHandoffSendArgs(["--handoff", "bare"]), { title: null, artifacts: [], body: "bare" });
  assert.deepEqual(
    parseHandoffSendArgs([
      "--handoff",
      "--title=T",
      "--artifact",
      "a b",
      "--artifact=c",
      "text",
      "--artifact",
      "still text",
    ]),
    { title: "T", artifacts: ["a b", "c"], body: "text --artifact still text" },
  );
  assert.throws(
    () => parseHandoffSendArgs(["--handoff", "--json", "text"]),
    /usage: squad send --handoff .*\n?.*\(unrecognized flag '--json'\)$/,
  );
  assert.throws(() => parseHandoffSendArgs(["--handoff", "--force"]), /unrecognized flag '--force'/);
});

test("squad prune keeps handoffs unless --include-handoffs; the report counts them", () => {
  const repo = cliRoom();
  const alice = { SQUAD_PERSONA: "alice" };
  for (const args of [
    ["send", "--handoff", "--title", "Aged one", "aged summary"],
    ["send", "aged chatter"],
    ["send", "fresh message"],
  ])
    assert.equal(run(repo, args, alice).status, 0);
  withRoomDb(repo, (db) => db.prepare("UPDATE messages SET ts = ? WHERE id <= 2").run(ago(10)));

  const dry = run(repo, ["prune", "--dry-run"], alice);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^dry run: would prune rows older than 3d \(before \S+\):$/m);
  assert.match(dry.stdout, /^  messages: +1$/m);
  assert.match(dry.stdout, /^  messages: +2 \(incl\. 1 old handoff\)$/m);

  const aged = run(repo, ["prune", "--dry-run", "--include-handoffs"], alice);
  assert.equal(aged.status, 0, aged.stderr);
  assert.match(aged.stdout, /^  messages: +2 \(incl\. 1 handoff\)$/m);
  assert.match(aged.stdout, /^  messages: +1$/m);

  const kept = run(repo, ["prune", "--json"], alice);
  assert.equal(kept.status, 0, kept.stderr);
  const report = JSON.parse(kept.stdout);
  assert.deepEqual([report.messages, report.handoffs, report.kept.handoffs], [1, 0, 1]);
  assert.match(run(repo, ["read"], alice).stdout, /\[handoff\] Aged one\n {2}aged summary\n/);

  const gone = run(repo, ["prune", "--include-handoffs", "--json"], alice);
  assert.equal(gone.status, 0, gone.stderr);
  const deleted = JSON.parse(gone.stdout);
  assert.deepEqual([deleted.messages, deleted.handoffs, deleted.kept.handoffs], [1, 1, 0]);
  const after = run(repo, ["read"], alice).stdout;
  assert.match(after, /fresh message/);
  assert.doesNotMatch(after, /handoff/);

  assert.match(
    run(repo, ["prune", "--help"], alice).stdout,
    /^usage: squad prune \[--older-than <duration>\] \[--dry-run\] \[--include-handoffs\] \[--json\]/,
  );
  assert.notEqual(run(repo, ["prune", "--include-handoff"], alice).status, 0);
  rmSync(repo, { recursive: true, force: true });
});

test("squad join --as prints the handoff digest next to recent history, and --json carries it", () => {
  const repo = cliRoom();
  const alice = { SQUAD_PERSONA: "alice" };
  assert.equal(
    run(repo, ["send", "--handoff", "--title", "Aged title", "--artifact", "src/old.ts", "aged summary"], alice)
      .status,
    0,
  );
  assert.equal(run(repo, ["send", "fresh message"], alice).status, 0);
  const aged = ago(10);
  withRoomDb(repo, (db) => db.prepare("UPDATE messages SET ts = ? WHERE id = 1").run(aged));

  const joined = run(repo, ["join", "--as", "opencode"]);
  assert.equal(joined.status, 0, joined.stderr);
  assert.match(
    joined.stdout,
    /^recent:\n {2}\d\d:\d\d:\d\d <alice> fresh message\nhandoffs:\n {2}\d\d:\d\d:\d\d <alice> \[handoff\] Aged title\n {4}aged summary\n {4}artifacts: src\/old\.ts\n\nUse this identity/m,
  );

  const json = JSON.parse(run(repo, ["join", "--as", "opencode", "--json"]).stdout);
  assert.deepEqual(
    json.join.recent.map((m) => m.body),
    ["fresh message"],
  );
  assert.deepEqual(json.join.handoffs, [
    { id: 1, ts: aged, sender: "alice", title: "Aged title", artifacts: ["src/old.ts"], body: "aged summary" },
  ]);
  rmSync(repo, { recursive: true, force: true });
});

// --- MCP -------------------------------------------------------------------

test("MCP: squad_send with kind 'handoff' stores a handoff and squad_join returns the digest", async () => {
  const room = join(scratch, `room-${++rooms}`);
  const clients = [];
  async function connect() {
    const env = { ...process.env, SQUAD_DIR: room };
    delete env.SQUAD_PERSONA;
    delete env.SQUAD_SESSION_ID;
    const client = new Client({ name: "handoff-test", version: "1" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" }),
    );
    return client;
  }
  const call = async (client, name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  try {
    const reader = await connect();
    const peer = await connect();
    const tool = (await reader.listTools()).tools.find((t) => t.name === "squad_send");
    assert.deepEqual(
      Object.keys(tool.inputSchema.properties).sort(),
      ["artifacts", "attachments", "body", "kind", "reply_to", "title"],
    );
    assert.deepEqual(tool.inputSchema.required, ["body"]);

    await call(reader, "squad_join");
    await call(peer, "squad_join");
    const sent = await call(peer, "squad_send", {
      body: "Parser done. Next: docs.",
      kind: "handoff",
      title: "Parser fix",
      artifacts: ["src/parser.ts"],
    });
    assert.equal(sent.kind, "handoff");
    assert.equal(sent.body, "Title: Parser fix\nArtifact: src/parser.ts\n\nParser done. Next: docs.");
    const view = {
      id: sent.id,
      ts: sent.ts,
      sender: sent.sender,
      title: "Parser fix",
      artifacts: ["src/parser.ts"],
      body: "Parser done. Next: docs.",
    };

    // The sender's own digest has it too.
    assert.deepEqual((await call(peer, "squad_join")).handoffs, [view]);
    assert.deepEqual(
      (await call(reader, "squad_check")).messages.map((m) => [m.id, m.kind]),
      [[sent.id, "handoff"]],
      "a handoff is unread like any peer message",
    );
    const joined = await call(reader, "squad_join");
    assert.deepEqual(joined.handoffs, [view]);
    assert.deepEqual(joined.recent.map((m) => m.id), [sent.id], "a fresh handoff is in the window's history too");

    // An ordinary send is unchanged, with or without the default kind.
    assert.equal((await call(peer, "squad_send", { body: "plain" })).kind, "chat");
    assert.equal((await call(peer, "squad_send", { body: "plain", kind: "chat" })).kind, "chat");

    // Bad arguments are tool errors, not a crash and not a silent chat message.
    for (const args of [
      { body: "x", kind: "system" },
      { body: "x", kind: "HANDOFF" },
      { body: "x", title: "t" },
      { body: "x", artifacts: ["a"] },
      { body: "x", kind: "handoff", reply_to: sent.id },
      { body: "x", kind: "handoff", title: "two\nlines" },
      { body: "x", kind: "handoff", title: "   " },
      { body: "x", kind: "handoff", title: "x".repeat(MAX_HANDOFF_TITLE_LENGTH + 1) },
      { body: "x", kind: "handoff", artifacts: [""] },
      { body: "x", kind: "handoff", artifacts: ["a\nb"] },
      { body: "x", kind: "handoff", artifacts: Array.from({ length: MAX_HANDOFF_ARTIFACTS + 1 }, (_, i) => `a${i}`) },
      { body: "x", kind: "handoff", artifacts: ["x".repeat(MAX_HANDOFF_ARTIFACT_LENGTH + 1)] },
    ])
      assert.equal((await reader.callTool({ name: "squad_send", arguments: args })).isError, true, JSON.stringify(args));
    const after = await call(peer, "squad_join");
    assert.deepEqual(after.handoffs, [view], "a refused call posted no handoff");
    assert.deepEqual(after.recent.map((m) => m.kind), ["handoff", "chat", "chat"]);

    // handoff_limit controls how many handoffs squad_join returns (and 0 omits them).
    const second = await call(peer, "squad_send", {
      body: "Second handoff body.",
      kind: "handoff",
      title: "Second handoff",
    });
    assert.deepEqual(
      (await call(reader, "squad_join", { handoff_limit: 1 })).handoffs.map((h) => h.id),
      [second.id],
    );
    assert.deepEqual((await call(reader, "squad_join", { handoff_limit: 0 })).handoffs, []);
    assert.deepEqual(
      (await call(reader, "squad_search", { query: "Second", kind: ["handoff"] })).messages.map((m) => m.id),
      [second.id],
    );
    assert.equal((await reader.callTool({ name: "squad_join", arguments: { handoff_limit: -1 } })).isError, true);
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
  }
});
