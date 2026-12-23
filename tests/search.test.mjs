import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Full-history search (#417). Retention (#404) hides old messages from join
// and check without deleting them; search is how they are found again. A
// SQLite FTS5 index over `messages` and Science Cards is kept in step by
// triggers and backfilled on demand, and is read through `squad search` and
// the `squad_search` MCP tool without touching a read cursor or presence.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(repoRoot, "dist", "index.js");
const scratch = mkdtempSync(join(tmpdir(), "squad-test-search-"));
process.env.SQUAD_DIR = join(scratch, "boot");

const { openDb, ROOM_TABLES, SCHEMA_VERSION } = await import("../dist/db.js");
const { Squad } = await import("../dist/core.js");
const {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  ensureSearchIndex,
  formatSearchResult,
  searchRoom,
  toFtsQuery,
} = await import("../dist/search.js");
const { parseSearchArgs } = await import("../dist/cli.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

let rooms = 0;
function freshRoom() {
  process.env.SQUAD_DIR = join(scratch, `room-${++rooms}`);
  return openDb();
}

/** The index tables (#417), which stay outside ROOM_TABLES. */
const FTS_TABLES = ["messages_fts", "science_cards_fts"];

/** Rows of the room that the FTS5 table `table` holds an entry for. */
const indexed = (db, table) =>
  db.prepare(`SELECT COUNT(*) AS n FROM ${table}_docsize`).get().n;

/** Bytes of index data in the FTS5 table `table`: a repeated backfill must not grow it. */
const indexBytes = (db, table) =>
  db.prepare(`SELECT COALESCE(SUM(LENGTH(block)), 0) AS n FROM ${table}_data`).get().n;

/** Message ids a query finds, best match first. */
const ids = (r) => r.messages.map((m) => m.id);
const cardIds = (r) => r.cards.map((c) => c.id);
const sorted = (xs) => [...xs].sort((a, b) => a - b);

/** Commit a peer write immediately after the first matching SQLite read finishes. */
function afterFirstRead(t, db, pattern, method, write) {
  const prepare = db.prepare.bind(db);
  const prepareMock = t.mock.method(db, "prepare", (sql) => {
    const statement = prepare(sql);
    if (pattern.test(sql)) {
      prepareMock.mock.restore();
      const read = statement[method].bind(statement);
      statement[method] = (...args) => {
        const result = read(...args);
        write();
        return result;
      };
    }
    return statement;
  });
}

/**
 * The two indexed tables as this build writes them, in a room that has never
 * seen the search index: rows on disk, no FTS tables, no triggers. Hand-copied
 * like the fixtures in tests/migration.test.mjs, so it stays a fixed snapshot.
 * WAL mode because that is how the build that wrote the room left it.
 */
const PRE_SEARCH_SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  body TEXT NOT NULL,
  ts TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  session_id TEXT
);
CREATE TABLE science_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  question TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'QUESTION',
  claim_kind TEXT NOT NULL DEFAULT 'empirical',
  origin_method TEXT,
  origin_contributors TEXT NOT NULL DEFAULT '[]',
  changed_assumptions TEXT NOT NULL DEFAULT '[]',
  proposed_mechanism TEXT,
  math_model TEXT,
  standard_prediction TEXT,
  discriminating_prediction TEXT,
  decisive_falsifier TEXT,
  cheapest_test TEXT,
  prior_art_status TEXT,
  confidence REAL,
  novelty REAL,
  attempts TEXT NOT NULL DEFAULT '[]',
  attacks TEXT NOT NULL DEFAULT '[]',
  insights TEXT NOT NULL DEFAULT '[]',
  post_mortems TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_ts TEXT NOT NULL,
  updated_ts TEXT NOT NULL
);
PRAGMA user_version = 11;
`;

/** A room written by a build without the search index, then opened by this one. */
function preIndexRoom(messages = [], cards = []) {
  const dir = join(scratch, `room-${++rooms}`);
  mkdirSync(dir, { recursive: true });
  const seed = new DatabaseSync(join(dir, "squad.db"));
  seed.exec(PRE_SEARCH_SCHEMA);
  for (const [sender, body, kind = "chat"] of messages)
    seed
      .prepare("INSERT INTO messages (sender, kind, body, ts) VALUES (?, ?, ?, '2020-01-01T00:00:00.000Z')")
      .run(sender, kind, body);
  for (const [title, question, mechanism] of cards)
    seed
      .prepare(
        "INSERT INTO science_cards (title, question, proposed_mechanism, created_by, created_ts, updated_ts) VALUES (?, ?, ?, 'codex', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')",
      )
      .run(title, question, mechanism);
  seed.close();
  process.env.SQUAD_DIR = dir;
  return openDb();
}

/** The `squad` CLI as a subprocess, with no ambient identity or harness marker. */
function cli(args, env = {}) {
  const merged = { ...process.env, ...env };
  for (const key of [
    "SQUAD_PERSONA",
    "SQUAD_SESSION_ID",
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "OPENCODE",
    "OPENCODE_SESSION_ID",
  ])
    if (!(key in env)) delete merged[key];
  return spawnSync(process.execPath, [entry, ...args], {
    cwd: scratch,
    env: merged,
    encoding: "utf8",
  });
}

test("toFtsQuery quotes user text into FTS5 terms: words are ANDed, word* is a prefix, \"...\" a phrase", () => {
  assert.equal(toFtsQuery("retention window"), '"retention" "window"');
  assert.equal(toFtsQuery('"retention window"'), '"retention window"');
  assert.equal(toFtsQuery("prun*"), '"prun"*');
  assert.equal(toFtsQuery('"retention win"*'), '"retention win"*');
  assert.equal(toFtsQuery("  extra   spaces\tand\nnewlines "), '"extra" "spaces" "and" "newlines"');
  assert.equal(toFtsQuery("日本語 の テキスト"), '"日本語" "の" "テキスト"');
  // Everything the FTS5 query grammar treats as an operator is quoted, so no
  // input can become syntax, a column filter or a boolean expression.
  assert.equal(toFtsQuery("don't (e.g.) a-b C++ foo:bar"), `"don't" "(e.g.)" "a-b" "C++" "foo:bar"`);
  assert.equal(toFtsQuery("cat OR dog -NOT near"), '"cat" "OR" "dog" "-NOT" "near"');
  assert.equal(toFtsQuery('say "hi" twice'), '"say" "hi" "twice"');
  // Tokens without a word in them are dropped; a lone * is not a prefix.
  assert.equal(toFtsQuery("prune ? -- * - ???"), '"prune"');
  assert.equal(toFtsQuery("word* * ***"), '"word"*');
  for (const empty of ["", "   ", '"???"', "*", "---"]) assert.throws(() => toFtsQuery(empty), /no searchable words/);
});

test("parseSearchArgs accepts the flags in any order and rejects what it cannot parse", () => {
  assert.deepEqual(parseSearchArgs(["retention", "window"]), {
    query: "retention window",
    kinds: null,
    sender: null,
    limit: DEFAULT_SEARCH_LIMIT,
    json: false,
  });
  assert.deepEqual(
    parseSearchArgs([
      "--json",
      "retention",
      "window",
      "--kind",
      "chat, card",
      "--sender=opus-1f2e",
      "--limit",
      "5",
    ]),
    { query: "retention window", kinds: ["chat", "card"], sender: "opus-1f2e", limit: 5, json: true },
  );
  assert.equal(parseSearchArgs(["--kind=card", "--limit", String(MAX_SEARCH_LIMIT), "x"]).limit, MAX_SEARCH_LIMIT);
  // A single dash is text (a negative number, a short flag someone quoted).
  assert.equal(parseSearchArgs(["-5", "degrees", "below"]).query, "-5 degrees below");

  const usage = /usage: squad search/;
  for (const bad of [
    [],
    ["--json"],
    ["--kind", "chat"],
    ["a", "--kind"],
    ["a", "--kind", "bogus"],
    ["a", "--kind", "chat,"],
    ["a", "--kind", ""],
    ["a", "--sender"],
    ["a", "--sender", ""],
    ["a", "--sender", "--json"],
    ["a", "--limit"],
    ["a", "--limit", "0"],
    ["a", "--limit", "-1"],
    ["a", "--limit", "2.5"],
    ["a", "--limit", "abc"],
    ["a", "--limit", String(MAX_SEARCH_LIMIT + 1)],
    ["a", "--unknown"],
    ["git", "push", "--force"],
    ["a", "--kind", "chat", "--kind", "card"],
  ])
    assert.throws(() => parseSearchArgs(bad), usage, JSON.stringify(bad));
  assert.throws(() => parseSearchArgs(["?", "???"]), /no searchable words/);
});

test("search finds stored messages of any age, with id, time, sender, kind and a marked snippet", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  new Squad(db, "human").send("unrelated chatter about the weather");
  const old = codex.send("the retention window hides old messages");
  const system = codex.send("retention window pruning starts", "system");
  // Far past the retention window that join and check apply: search ignores it.
  const oldTs = ago(400);
  db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(oldTs, old.id);

  const r = searchRoom(db, "retention window");
  assert.equal(r.query, "retention window");
  assert.deepEqual(r.kinds, ["chat", "system", "handoff", "card"]);
  assert.equal(r.sender, null);
  assert.equal(r.limit, DEFAULT_SEARCH_LIMIT);
  assert.equal(r.message_matches, 2);
  assert.deepEqual(sorted(ids(r)), sorted([old.id, system.id]));
  for (const hit of r.messages) assert.deepEqual(Object.keys(hit).sort(), ["id", "kind", "sender", "snippet", "ts"]);
  const hit = r.messages.find((m) => m.id === old.id);
  assert.equal(hit.sender, "codex");
  assert.equal(hit.kind, "chat");
  assert.equal(hit.ts, oldTs);
  assert.equal(hit.snippet, "the [retention] [window] hides old messages");
  assert.equal(r.messages.find((m) => m.id === system.id).kind, "system");
  assert.deepEqual(r.cards, []);
  assert.equal(r.card_matches, 0);

  // Every word must appear; an absent word finds nothing rather than less.
  assert.deepEqual(searchRoom(db, "retention zebra").messages, []);
  assert.deepEqual(searchRoom(db, "zebra").messages, []);
});

test("a long message comes back as a snippet around the match, not its whole body", () => {
  const db = freshRoom();
  const filler = "lorem ipsum dolor sit amet ".repeat(6);
  new Squad(db, "codex").send(`${filler}the needle sits here ${filler}`);
  const [hit] = searchRoom(db, "needle").messages;
  assert.match(hit.snippet, /^….* \[needle\] sits here .*…$/);
  assert.ok(hit.snippet.length < 200);
});

test("results are ranked best match first, oldest id first among equals", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const once = codex.send("prune me once");
  const tied = codex.send("prune me twice");
  const heavy = codex.send("prune and prune and prune and prune and prune again");
  assert.deepEqual(ids(searchRoom(db, "prune")), [heavy.id, once.id, tied.id]);
});

test("prefix and phrase queries do what their spelling says", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const pruned = codex.send("we pruned the backlog");
  const pruning = codex.send("pruning starts now");
  const phrase = codex.send("a retention window discussion");
  const apart = codex.send("retention of the window");
  assert.deepEqual(sorted(ids(searchRoom(db, "prun*"))), sorted([pruned.id, pruning.id]));
  assert.deepEqual(sorted(ids(searchRoom(db, "prun"))), []);
  assert.deepEqual(ids(searchRoom(db, '"retention window"')), [phrase.id]);
  assert.deepEqual(sorted(ids(searchRoom(db, "retention window"))), sorted([apart.id, phrase.id]));
  assert.deepEqual(ids(searchRoom(db, '"window retention"')), []);
  assert.deepEqual(ids(searchRoom(db, '"retention win"*')), [phrase.id]);
});

test("kinds, sender and limit narrow a search while the totals count every match", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const peer = new Squad(db, "peer");
  const chat = [codex.send("needle one"), codex.send("needle two"), peer.send("needle three")];
  const system = codex.send("needle four", "system");

  assert.equal(searchRoom(db, "needle").message_matches, 4);
  assert.deepEqual(sorted(ids(searchRoom(db, "needle"))), sorted([...chat, system].map((m) => m.id)));

  assert.deepEqual(ids(searchRoom(db, "needle", { kinds: ["system"] })), [system.id]);
  assert.deepEqual(sorted(ids(searchRoom(db, "needle", { kinds: ["chat"] }))), sorted(chat.map((m) => m.id)));
  assert.deepEqual(searchRoom(db, "needle", { kinds: ["card"] }).messages, []);
  assert.equal(searchRoom(db, "needle", { kinds: ["card"] }).message_matches, 0);

  assert.deepEqual(ids(searchRoom(db, "needle", { sender: "peer" })), [chat[2].id]);
  assert.equal(searchRoom(db, "needle", { sender: "peer" }).message_matches, 1);
  assert.equal(searchRoom(db, "needle", { sender: "peer" }).sender, "peer");
  assert.deepEqual(searchRoom(db, "needle", { sender: "nobody" }).messages, []);

  const two = searchRoom(db, "needle", { limit: 2 });
  assert.equal(two.messages.length, 2);
  assert.equal(two.limit, 2);
  assert.equal(two.message_matches, 4, "the total still counts what the limit left out");
  assert.equal(searchRoom(db, "needle", { limit: 1 }).messages.length, 1);

  assert.throws(() => searchRoom(db, "needle", { limit: 0 }), /limit/);
  assert.throws(() => searchRoom(db, "needle", { limit: MAX_SEARCH_LIMIT + 1 }), /limit/);
  assert.throws(() => searchRoom(db, "needle", { limit: 1.5 }), /limit/);
  assert.throws(() => searchRoom(db, "needle", { kinds: [] }), /kind/);
  assert.throws(() => searchRoom(db, "needle", { kinds: ["bogus"] }), /kind/);
  assert.throws(() => searchRoom(db, "???"), /no searchable words/);
  assert.equal(searchRoom(db, "needle", { kinds: ["chat", "chat", "card"] }).kinds.join(","), "chat,card");

  const handoff = peer.send("needle handoff", "handoff");
  assert.deepEqual(ids(searchRoom(db, "needle", { kinds: ["handoff"] })), [handoff.id]);

  // A kind this build does not name (one a later build adds) is in the default
  // scope; an explicit --kind means exactly the kinds named.
  const later = Number(
    db
      .prepare("INSERT INTO messages (sender, kind, body, ts) VALUES ('peer', 'future', 'needle five', '2026-01-01T00:00:00.000Z')")
      .run().lastInsertRowid,
  );
  assert.deepEqual(
    sorted(ids(searchRoom(db, "needle"))),
    sorted([...chat, system, handoff].map((m) => m.id).concat([later])),
  );
  assert.equal(searchRoom(db, "needle", { kinds: ["chat", "system"] }).message_matches, 4);
});

test("Science Cards are searched by title, question and narrative fields, and follow edits", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const lru = codex.cardCreate({ title: "Cache invalidation", question: "Does the LRU evict one entry too many?" });
  const resize = codex.cardCreate({
    title: "Unrelated investigation",
    question: "Something else entirely?",
    proposed_mechanism: "a stale read of size() during resize",
    cheapest_test: "rerun with a single worker",
  });
  // Messages so far: each card's announcement in chat (id 1, id 2).

  const r = searchRoom(db, "evict");
  assert.deepEqual(cardIds(r), [lru.id]);
  for (const hit of r.cards) assert.deepEqual(Object.keys(hit).sort(), ["created_by", "id", "phase", "question", "snippet", "title", "ts"]);
  const [hit] = r.cards;
  assert.equal(hit.title, "Cache invalidation");
  assert.equal(hit.question, "Does the LRU evict one entry too many?");
  assert.equal(hit.phase, "QUESTION");
  assert.equal(hit.created_by, "codex");
  assert.equal(hit.ts, codex.cardGet(lru.id).updated_ts);
  assert.match(hit.snippet, /\[evict\] one entry/);
  // The card's announcement in chat carries its title only, so it does not match.
  assert.deepEqual(r.messages, []);

  assert.deepEqual(cardIds(searchRoom(db, "stale")), [resize.id]);
  assert.deepEqual(cardIds(searchRoom(db, "single")), [resize.id]);
  // A word of the title does match the announcement: that is a message hit.
  assert.deepEqual(cardIds(searchRoom(db, "invalidation")), [lru.id]);
  assert.deepEqual(ids(searchRoom(db, "invalidation")), [1]);
  assert.deepEqual(searchRoom(db, "invalidation", { kinds: ["chat", "system"] }).cards, []);
  assert.deepEqual(searchRoom(db, "invalidation", { kinds: ["card"] }).messages, []);
  // sender narrows messages and skips Science Cards altogether.
  const bySender = searchRoom(db, "evict", { sender: "codex" });
  assert.deepEqual(bySender.cards, []);
  assert.equal(bySender.card_matches, 0);

  // Editing indexed fields re-indexes the card; a phase-only edit leaves it findable.
  codex.cardUpdate(lru.id, { title: "Renamed investigation" });
  assert.deepEqual(cardIds(searchRoom(db, "invalidation")), []);
  assert.deepEqual(cardIds(searchRoom(db, "Renamed")), [lru.id]);
  codex.cardTransition(lru.id, "DIVERGE");
  const moved = searchRoom(db, "evict");
  assert.deepEqual(cardIds(moved), [lru.id]);
  assert.equal(moved.cards[0].phase, "DIVERGE");
  assert.equal(moved.cards[0].title, "Renamed investigation");
  assert.equal(searchRoom(db, "investigation").card_matches, 2);
  assert.equal(searchRoom(db, "investigation", { limit: 1 }).cards.length, 1);
});

test("search never touches cursors, session_cursors or presence", () => {
  const db = freshRoom();
  const reader = new Squad(db, "reader");
  const peer = new Squad(db, "peer");
  peer.send("retention window one");
  assert.deepEqual(
    reader.check().map((m) => m.body),
    ["retention window one"],
  );
  peer.send("retention window two");
  const tables = ["cursors", "session_cursors", "members", "sessions"];
  const snapshot = () => JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  const before = snapshot();
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM cursors").get().n >= 1);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM session_cursors").get().n >= 1);

  assert.equal(searchRoom(db, "retention window").message_matches, 2);
  assert.deepEqual(searchRoom(db, "nothing here").messages, []);
  assert.equal(snapshot(), before);
  // The second message is still unread, so the search consumed nothing.
  assert.deepEqual(
    reader.check().map((m) => m.body),
    ["retention window two"],
  );
  // Control: the snapshot above really does move when a cursor or presence is written.
  assert.notEqual(snapshot(), before);
});

test("opening a room that predates the index creates it empty; a backfill fills it once and is idempotent", () => {
  const db = preIndexRoom(
    [
      ["codex", "legacy retention window note"],
      ["peer", "another legacy note about pruning"],
      ["human", "unrelated legacy chatter"],
    ],
    [["Legacy LRU card", "Does it evict?", null]],
  );
  for (const t of FTS_TABLES) {
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(t), `${t} exists after open`);
    assert.equal(indexed(db, t), 0, "opening a room indexes nothing");
  }

  assert.deepEqual(ensureSearchIndex(db), { indexed: 4, complete: true });
  assert.equal(indexed(db, "messages_fts"), 3);
  assert.equal(indexed(db, "science_cards_fts"), 1);
  const bytes = FTS_TABLES.map((t) => indexBytes(db, t));

  // Idempotent: a second run adds nothing and does not grow the index.
  assert.deepEqual(ensureSearchIndex(db), { indexed: 0, complete: true });
  assert.deepEqual(FTS_TABLES.map((t) => indexBytes(db, t)), bytes);
  assert.equal(indexed(db, "messages_fts"), 3);

  assert.deepEqual(searchRoom(db, "retention").messages.map((m) => m.id), [1]);
  assert.deepEqual(cardIds(searchRoom(db, "evict")), [1]);
  assert.deepEqual(searchRoom(db, "legacy").messages.map((m) => m.ts), Array(3).fill("2020-01-01T00:00:00.000Z"));
});

test("searching a room that predates the index backfills it first, without a separate step", () => {
  const db = preIndexRoom([["codex", "backfilled on demand"]]);
  assert.equal(indexed(db, "messages_fts"), 0);
  assert.deepEqual(ids(searchRoom(db, "backfilled")), [1]);
  assert.equal(indexed(db, "messages_fts"), 1);
});

test("an interrupted backfill resumes where it stopped", () => {
  const db = preIndexRoom(["one", "two", "three", "four", "five", "six"].map((n) => ["codex", `legacy row ${n}`]));
  assert.deepEqual(ensureSearchIndex(db, { batch: 2, maxBatches: 1 }), { indexed: 2, complete: false });
  assert.equal(indexed(db, "messages_fts"), 2);

  // Whatever runs next finishes it through the same entry point, then stops.
  assert.deepEqual(ensureSearchIndex(db, { batch: 2 }), { indexed: 4, complete: true });
  assert.equal(searchRoom(db, "legacy").message_matches, 6);
  assert.deepEqual(ensureSearchIndex(db), { indexed: 0, complete: true });
  assert.equal(indexed(db, "messages_fts"), 6);
});

test("the first search finds retained history when a peer prunes during the backfill check", (t) => {
  const db = preIndexRoom([["codex", "retained history"]]);
  const peer = openDb();
  t.after(() => {
    peer.close();
    db.close();
  });
  db.prepare("UPDATE messages SET ts = ? WHERE id = 1").run(ago(0));
  db.prepare("INSERT INTO messages (sender, body, ts) VALUES ('peer', 'expired', ?)").run(ago(20));
  afterFirstRead(t, db, /FROM messages_fts_docsize/i, "get", () => {
    assert.equal(new Squad(peer, "peer").prune({ olderThanMs: 10 * DAY }).messages, 1);
  });

  assert.deepEqual(ids(searchRoom(db, "retained")), [1]);
  assert.equal(indexed(db, "messages_fts"), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
});

test("message and card hits and totals share a snapshot across a peer write", (t) => {
  const db = freshRoom();
  const peer = openDb();
  t.after(() => {
    peer.close();
    db.close();
  });
  // Creating the card also sends a matching system announcement.
  afterFirstRead(t, db, /FROM messages_fts JOIN messages/i, "all", () => {
    new Squad(peer, "peer").cardCreate({ title: "Discovery", question: "Can it wait?" });
  });

  const before = searchRoom(db, "discovery");
  assert.deepEqual(before.messages, []);
  assert.equal(before.message_matches, 0);
  assert.deepEqual(before.cards, []);
  assert.equal(before.card_matches, 0);
  const after = searchRoom(db, "discovery");
  assert.deepEqual(ids(after), [1]);
  assert.equal(after.message_matches, 1);
  assert.deepEqual(cardIds(after), [1]);
  assert.equal(after.card_matches, 1);
});

test("a process that finds nothing left to add because a peer just finished does not rebuild", () => {
  // Two connections to one room, as two squad processes would have. The
  // interleaving that matters: A sees the counts disagree, then B commits the
  // last rows before A takes the write lock. A must conclude "done", not
  // "the index is stale, start over" -- starting over would re-index rows B
  // just added, leaving every one of them in the index twice.
  const db = preIndexRoom(["one", "two", "three", "four", "five", "six"].map((n) => ["codex", `legacy row ${n}`]));
  const peer = openDb();
  try {
    // A copies five rows and, before it takes the lock again, B commits the
    // sixth on another connection. A's next step finds nothing to add.
    assert.deepEqual(
      ensureSearchIndex(db, {
        batch: 5,
        betweenSteps: () => assert.deepEqual(ensureSearchIndex(peer, { batch: 5 }), { indexed: 1, complete: true }),
      }),
      { indexed: 5, complete: true },
    );

    const bytes = indexBytes(db, "messages_fts");
    assert.equal(indexed(db, "messages_fts"), 6);
    assert.deepEqual(ensureSearchIndex(db, { batch: 5 }), { indexed: 0, complete: true });
    assert.equal(indexBytes(db, "messages_fts"), bytes, "nothing was indexed a second time");
    assert.equal(searchRoom(db, "legacy").message_matches, 6);
  } finally {
    peer.close();
  }
});

test("processes that backfill the same room at once never index a row twice", async () => {
  const dir = join(scratch, `room-${++rooms}`);
  mkdirSync(dir, { recursive: true });
  const seed = new DatabaseSync(join(dir, "squad.db"));
  seed.exec(PRE_SEARCH_SCHEMA);
  const insert = seed.prepare(
    "INSERT INTO messages (sender, kind, body, ts) VALUES ('codex', 'chat', ?, '2020-01-01T00:00:00.000Z')",
  );
  for (let i = 0; i < 600; i++) insert.run(`legacy row ${i} of the shared room vocabulary`);
  seed.close();

  // Several fresh squad processes open the room for the first time together:
  // they race to create the index objects and then share the backfill. Files
  // arrange both. Timing decided them before: a process still waiting out
  // that race in SQLite's busy handler could find every row indexed already.
  // None opens the room until all are up. The backfill is a relay: the
  // process whose turn it is copies one batch, then passes the baton to the
  // next process and waits for its own next turn, so each copies a batch
  // before any copies a second. A wait gives up after 30 s, so a process
  // that died cannot hang the rest.
  const workers = 4;
  const signals = join(scratch, "signals");
  const script = join(scratch, "backfill-once.mjs");
  writeFileSync(
    script,
    [
      `import { closeSync, existsSync, openSync } from "node:fs";`,
      `import { openDb } from ${JSON.stringify(pathToFileURL(join(repoRoot, "dist", "db.js")).href)};`,
      `import { ensureSearchIndex } from ${JSON.stringify(pathToFileURL(join(repoRoot, "dist", "search.js")).href)};`,
      "const [signals, me, workers] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];",
      "const nap = new Int32Array(new SharedArrayBuffer(4));",
      // A signal is a file: made once, by one process, and never rewritten.
      "const signal = (name) => closeSync(openSync(`${signals}-${name}`, \"wx\"));",
      "const waitFor = (name) => {",
      "  const giveUp = Date.now() + 30000;",
      "  while (!existsSync(`${signals}-${name}`)) {",
      "    if (Date.now() > giveUp) throw new Error(`timed out waiting for ${name}`);",
      "    Atomics.wait(nap, 0, 0, 1);",
      "  }",
      "};",
      "signal(`ready-${me}`);",
      "for (let i = 0; i < workers; i++) waitFor(`ready-${i}`);",
      "const db = openDb();",
      "let turn = me;",
      "const waitForTurn = () => waitFor(`turn-${turn}`);",
      "const pass = () => signal(`turn-${turn + 1}`);",
      "if (me > 0) waitForTurn();",
      "const report = ensureSearchIndex(db, {",
      "  batch: 25,",
      "  betweenSteps: () => {",
      "    pass();",
      "    turn += workers;",
      "    waitForTurn();",
      "  },",
      "});",
      // The step that finds the index complete is followed by no other: pass here too.
      "pass();",
      "db.close();",
      "process.stdout.write(JSON.stringify(report));",
      "",
    ].join("\n"),
  );
  const children = [];
  const runOne = (me) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [script, signals, String(me), String(workers)], {
        env: { ...process.env, SQUAD_DIR: dir },
      });
      children.push(child);
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.on("close", (code, signal) => {
        // A process that failed cannot pass the baton: stop the peers waiting for it.
        if (code !== 0) for (const other of children) other.kill();
        resolve({ code, signal, out, err });
      });
    });
  const runs = await Promise.all(Array.from({ length: workers }, (_, me) => runOne(me)));
  assert.ok(
    runs.every((run) => run.code === 0),
    runs
      .map((run, me) => `backfill process ${me} exited with ${run.code ?? run.signal}: ${run.out}${run.err}`)
      .join("\n"),
  );
  const reports = runs.map((run) => JSON.parse(run.out));
  assert.ok(reports.every((r) => r.complete), JSON.stringify(reports));
  assert.equal(reports.reduce((sum, r) => sum + r.indexed, 0), 600, "each row was indexed exactly once");
  // The processes really did share the work, so the relay above was followed.
  assert.ok(reports.filter((r) => r.indexed > 0).length >= 2, JSON.stringify(reports));

  process.env.SQUAD_DIR = dir;
  const db = openDb();
  try {
    assert.equal(indexed(db, "messages_fts"), 600);
    assert.equal(searchRoom(db, "legacy").message_matches, 600);
    assert.deepEqual(ensureSearchIndex(db), { indexed: 0, complete: true });
  } finally {
    db.close();
  }
});

test("the index follows sends, edits, deletes, prune, clear and import", async () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const peer = new Squad(db, "peer");
  const a = codex.send("alpha retention note");
  const b = peer.send("beta retention note");

  // New rows are indexed as they are written: no backfill runs for them.
  assert.equal(ensureSearchIndex(db).indexed, 0);
  assert.deepEqual(sorted(ids(searchRoom(db, "retention"))), sorted([a.id, b.id]));

  // An edited body is re-indexed: its old words stop matching, the new ones start.
  db.prepare("UPDATE messages SET body = ? WHERE id = ?").run("delta rewritten note", a.id);
  assert.deepEqual(ids(searchRoom(db, "retention")), [b.id]);
  assert.deepEqual(ids(searchRoom(db, "delta")), [a.id]);
  assert.equal(indexed(db, "messages_fts"), 2);

  // A collapsed system message (ts/occurrences refreshed, body unchanged) stays indexed.
  const sys = codex.send("zeta notice", "system");
  codex.send("zeta notice", "system");
  assert.deepEqual(ids(searchRoom(db, "zeta")), [sys.id]);

  // A raw delete leaves no entry behind.
  db.prepare("DELETE FROM messages WHERE id = ?").run(b.id);
  assert.deepEqual(ids(searchRoom(db, "retention")), []);
  assert.equal(indexed(db, "messages_fts"), 2);

  // prune: what it deletes stops matching, what it keeps is still found.
  const pruned = codex.send("eta prunable note");
  const kept = codex.send("theta kept note");
  const card = codex.cardCreate({ title: "Survivor card", question: "Does it stay?" });
  db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(ago(30), pruned.id);
  codex.prune({ olderThanMs: 10 * DAY });
  assert.deepEqual(ids(searchRoom(db, "prunable")), []);
  assert.deepEqual(ids(searchRoom(db, "kept")), [kept.id]);
  assert.deepEqual(cardIds(searchRoom(db, "stay")), [card.id]);
  assert.equal(indexed(db, "messages_fts"), db.prepare("SELECT COUNT(*) AS n FROM messages").get().n);

  // clear: the index empties with the room, and refills from the next write.
  codex.clear();
  for (const t of FTS_TABLES) assert.equal(indexed(db, t), 0, `${t} is empty after clear`);
  assert.deepEqual(searchRoom(db, "kept").messages, []);
  const after = codex.send("iota after the reset");
  assert.deepEqual(ids(searchRoom(db, "iota")), [after.id]);

  // import: imported rows are searchable in the destination, at their original ids.
  const source = freshRoom();
  const exporter = new Squad(source, "codex");
  const moved = exporter.send("kappa moved across repos");
  const movedCard = exporter.cardCreate({ title: "Moved card", question: "Did it travel?" });
  const file = join(scratch, `export-${++rooms}.db`);
  await exporter.exportRoom(file);
  source.close();
  codex.clear();
  codex.importRoom(file);
  assert.deepEqual(ids(searchRoom(db, "kappa")), [moved.id]);
  assert.deepEqual(cardIds(searchRoom(db, "travel")), [movedCard.id]);
  for (const [t, content] of [
    ["messages_fts", "messages"],
    ["science_cards_fts", "science_cards"],
  ])
    assert.equal(indexed(db, t), db.prepare(`SELECT COUNT(*) AS n FROM ${content}`).get().n);
});

test("an export written before the index existed imports and is searchable", async () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const file = join(scratch, `export-${++rooms}.db`);
  await codex.exportRoom(file);
  // Reshape the export into what a build without the index produced: the
  // room tables as they are, and none of the derived index objects.
  const old = new DatabaseSync(file);
  for (const name of [
    "messages_fts_ai",
    "messages_fts_ad",
    "messages_fts_au",
    "science_cards_fts_ai",
    "science_cards_fts_ad",
    "science_cards_fts_au",
  ])
    old.exec(`DROP TRIGGER ${name}`);
  for (const t of FTS_TABLES) old.exec(`DROP TABLE ${t}`);
  old.prepare("INSERT INTO messages (sender, kind, body, ts) VALUES ('peer', 'chat', 'omega came from the old build', '2020-01-01T00:00:00.000Z')").run();
  old.close();

  const dest = freshRoom();
  new Squad(dest, "codex").importRoom(file);
  assert.deepEqual(ids(searchRoom(dest, "omega")), [1]);
  assert.equal(indexed(dest, "messages_fts"), dest.prepare("SELECT COUNT(*) AS n FROM messages").get().n);
});

test("rows written while the triggers were missing are indexed by the next search", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const first = codex.send("one retention");
  const card = codex.cardCreate({ title: "Kept card", question: "Does it stay?" });
  // A writer that knows nothing of the index: the objects exist, nothing maintained them.
  for (const name of [
    "messages_fts_ai",
    "messages_fts_ad",
    "messages_fts_au",
    "science_cards_fts_ai",
    "science_cards_fts_ad",
    "science_cards_fts_au",
  ])
    db.exec(`DROP TRIGGER ${name}`);
  const orphan = codex.send("two retention");
  const orphanCard = codex.cardCreate({ title: "Orphan card", question: "Was it indexed?" });

  openDb().close(); // the next open restores the triggers
  const last = codex.send("three retention");
  assert.equal(indexed(db, "messages_fts"), 3, "only rows written with triggers present");
  assert.equal(indexed(db, "science_cards_fts"), 1);

  assert.deepEqual(sorted(ids(searchRoom(db, "retention"))), sorted([first.id, orphan.id, last.id]));
  assert.deepEqual(sorted(cardIds(searchRoom(db, "card"))), sorted([card.id, orphanCard.id]));
  assert.equal(indexed(db, "messages_fts"), 5);
  assert.equal(indexed(db, "science_cards_fts"), 2);
});

test("index entries with no row behind them are rebuilt from the room", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  const gone = codex.send("alpha stale entry");
  const kept = codex.send("beta survivor");
  const card = codex.cardCreate({ title: "Kept card", question: "Does it stay?" });
  const goneCard = codex.cardCreate({ title: "Removed card", question: "Did it vanish?" });
  db.exec("DROP TRIGGER messages_fts_ad; DROP TRIGGER science_cards_fts_ad");
  db.prepare("DELETE FROM messages WHERE id = ?").run(gone.id);
  db.prepare("DELETE FROM science_cards WHERE id = ?").run(goneCard.id);
  openDb().close(); // restores the delete triggers
  assert.equal(indexed(db, "messages_fts"), 4, "one entry too many");
  assert.equal(indexed(db, "science_cards_fts"), 2, "one entry too many");

  assert.deepEqual(ensureSearchIndex(db), { indexed: 4, complete: true });
  assert.equal(indexed(db, "messages_fts"), db.prepare("SELECT COUNT(*) AS n FROM messages").get().n);
  assert.equal(indexed(db, "science_cards_fts"), 1);
  assert.equal(searchRoom(db, "vanish").card_matches, 0);
  assert.deepEqual(searchRoom(db, "stale").messages, []);
  assert.deepEqual(ids(searchRoom(db, "survivor")), [kept.id]);
  assert.deepEqual(cardIds(searchRoom(db, "stay")), [card.id]);

  // Even when every row was removed without the delete trigger (empty room,
  // non-empty index), rebuilding settles cleanly to zero entries.
  db.exec("DROP TRIGGER messages_fts_ad; DROP TRIGGER science_cards_fts_ad");
  db.exec("DELETE FROM messages; DELETE FROM science_cards");
  openDb().close();
  assert.ok(indexed(db, "messages_fts") > 0);
  assert.deepEqual(ensureSearchIndex(db), { indexed: 0, complete: true });
  assert.equal(indexed(db, "messages_fts"), 0);
  assert.equal(indexed(db, "science_cards_fts"), 0);
  assert.deepEqual(searchRoom(db, "survivor").messages, []);
});

test("prune, update and clear work cleanly on a room that has not been backfilled yet", () => {
  const db = preIndexRoom(
    [
      ["codex", "legacy alpha to prune"],
      ["codex", "legacy beta to edit"],
      ["codex", "legacy gamma to keep"],
    ],
    [["Legacy card", "Does pre-backfill edit work?", null]],
  );
  // Before any search runs, the FTS tables are empty while the triggers exist.
  assert.equal(indexed(db, "messages_fts"), 0);
  assert.equal(indexed(db, "science_cards_fts"), 0);
  const codex = new Squad(db, "codex");

  // Keep gamma recent; prune alpha (unindexed!) — must not trip FTS5 corruption.
  db.prepare("UPDATE messages SET ts = ? WHERE id = 2").run(new Date().toISOString());
  db.prepare("UPDATE messages SET ts = ? WHERE id = 3").run(new Date().toISOString());
  const report = codex.prune({ olderThanMs: 10 * DAY });
  assert.equal(report.messages, 1);

  // Edit an unindexed message and an unindexed card.
  db.prepare("UPDATE messages SET body = ? WHERE id = 2").run("rewritten beta");
  codex.cardUpdate(1, { title: "Rewritten card" });

  // Half-backfilled room: id 2 + the card-edit system announcement are indexed,
  // id 3 is still unindexed. Searching backfills only what is missing.
  assert.deepEqual(ids(searchRoom(db, "alpha")), []);
  assert.deepEqual(ids(searchRoom(db, "rewritten")), [2]);
  assert.deepEqual(ids(searchRoom(db, "gamma")), [3]);
  assert.deepEqual(cardIds(searchRoom(db, "Rewritten")), [1]);
  assert.doesNotThrow(() => db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('integrity-check')"));

  // Clearing an unbackfilled room works cleanly too and leaves both indexes empty.
  const unbackfilled = preIndexRoom([
    ["codex", "unindexed one"],
    ["codex", "unindexed two"],
  ]);
  new Squad(unbackfilled, "codex").clear();
  assert.equal(indexed(unbackfilled, "messages_fts"), 0);
  assert.doesNotThrow(() =>
    unbackfilled.exec("INSERT INTO messages_fts (messages_fts) VALUES ('integrity-check')"),
  );
});

test("the index stays outside ROOM_TABLES and does not move SCHEMA_VERSION", () => {
  // 13 since blob_refs joined ROOM_TABLES (#454); the index itself has never moved it.
  assert.equal(SCHEMA_VERSION, 13);
  for (const t of FTS_TABLES) assert.ok(!ROOM_TABLES.includes(t), `${t} must not travel as room content`);
  const names = freshRoom()
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')")
    .all()
    .map((r) => r.name);
  for (const name of [
    ...FTS_TABLES,
    "messages_fts_ai",
    "messages_fts_ad",
    "messages_fts_au",
    "science_cards_fts_ai",
    "science_cards_fts_ad",
    "science_cards_fts_au",
  ])
    assert.ok(names.includes(name), `${name} is created on open`);
});

test("formatSearchResult prints one line per hit and says when nothing matched", () => {
  const db = freshRoom();
  const codex = new Squad(db, "codex");
  // A newline and a tab in the body must not break the line-per-hit, tab-separated shape.
  const m = codex.send("retention window\nwith a\tnewline and tab");
  const card = codex.cardCreate({ title: "Pruning card", question: "Does pruning hold?" });
  const ts = m.ts;

  const both = searchRoom(db, "window");
  assert.equal(both.message_matches, 1, "the card's announcement does not say window");
  assert.equal(both.card_matches, 0);
  assert.equal(formatSearchResult(both), `messages: 1 match\n#${m.id}\t${ts}\t<codex>\tchat\tretention [window] with a newline and tab\n`);
  assert.equal(formatSearchResult(both).trimEnd().split("\n").length, 2);

  const narrowed = searchRoom(db, "retention", { sender: "codex", limit: 1 });
  assert.equal(
    formatSearchResult(narrowed),
    `messages: 1 match (sender codex)\n#${m.id}\t${ts}\t<codex>\tchat\t[retention] window with a newline and tab\n`,
  );

  const cardsOnly = searchRoom(db, "hold", { kinds: ["card"] });
  assert.equal(
    formatSearchResult(cardsOnly),
    `Science Cards: 1 match (kind card)\ncard #${card.id}\tQUESTION\tPruning card\tPruning card Does pruning [hold]?\n`,
  );

  const announcement = searchRoom(db, "pruning", { kinds: ["system"] });
  assert.equal(
    formatSearchResult(announcement),
    `messages: 1 match (kind system)\n#2\t${announcement.messages[0].ts}\t<codex>\tsystem\tcodex opened science card #1: [Pruning] card\n`,
  );

  assert.equal(formatSearchResult(searchRoom(db, "zebra")), "no matches for 'zebra'\n");
  assert.equal(formatSearchResult(searchRoom(db, "window", { sender: "peer" })), "no matches for 'window' (sender peer)\n");
  assert.equal(formatSearchResult(searchRoom(db, "zebra", { kinds: ["card"], limit: 3 })), "no matches for 'zebra' (kind card)\n");
});

test("squad search prints hits, or the same result as JSON, and opens no presence to do it", () => {
  const dir = mkdtempSync(join(scratch, "cli-room-"));
  const env = { SQUAD_DIR: dir, SQUAD_PERSONA: "codex" };
  assert.equal(cli(["send", "retention window in the cli"], env).status, 0);
  assert.equal(cli(["send", "nothing to see"], env).status, 0);

  const text = cli(["search", "retention window"], env);
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /^messages: 1 match\n#1\t\S+\t<codex>\tchat\t\[retention\] \[window\] in the cli\n$/);

  const json = cli(["search", "retention window", "--json"], env);
  assert.equal(json.status, 0, json.stdout + json.stderr);
  process.env.SQUAD_DIR = dir;
  assert.deepEqual(JSON.parse(json.stdout), searchRoom(openDb(), "retention window"));

  // No query, a flag typo, a bad kind or a bad limit is a usage error, exit 1,
  // printed before the room is opened.
  for (const args of [
    ["search"],
    ["search", "--json"],
    ["search", "needle", "--kind", "bogus"],
    ["search", "needle", "--kind", ""],
    ["search", "needle", "--limit", "0"],
    ["search", "needle", "--limit", String(MAX_SEARCH_LIMIT + 1)],
    ["search", "needle", "--sendr", "codex"],
    ["search", "???"],
  ]) {
    const res = cli(args, env);
    assert.equal(res.status, 1, `${args.join(" ")}: ${res.stdout}${res.stderr}`);
    assert.match(res.stderr, /^squad: (squad search: .*\n)?usage: squad search/m);
    assert.equal(res.stdout, "");
  }
  assert.match(cli(["search", "???", "--json"], env).stderr, /no searchable words/);

  const none = cli(["search", "zebra"], env);
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.equal(none.stdout, "no matches for 'zebra'\n");

  const narrowed = cli(["search", "window", "--kind", "chat", "--sender", "codex", "--limit", "1"], env);
  assert.equal(narrowed.status, 0, narrowed.stdout + narrowed.stderr);
  assert.match(narrowed.stdout, /^messages: 1 match \(kind chat; sender codex\)\n#1\t/);

  // Search is a read: with or without a pinned persona it joins nobody and
  // consumes nothing. (The two sends above left codex present with a cursor.)
  const db = openDb();
  const tables = ["cursors", "session_cursors", "members", "sessions"];
  const footprint = () => JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  const before = footprint();
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n >= 1, "codex is present from the sends");
  assert.equal(cli(["search", "window"], env).status, 0);
  assert.equal(cli(["search", "window"]).status, 0);
  assert.equal(cli(["search", "zebra", "--json"], env).status, 0);
  assert.equal(footprint(), before);
  // Control: the footprint does move when something joins or reads.
  assert.equal(cli(["send", "one more"], env).status, 0);
  assert.equal(cli(["send", "as a peer"], { ...env, SQUAD_PERSONA: "peer" }).status, 0);
  assert.notEqual(footprint(), before);
});

test("squad search ranks a better match first and searches Science Cards from the shell", () => {
  const dir = mkdtempSync(join(scratch, "cli-room-"));
  const env = { SQUAD_DIR: dir, SQUAD_PERSONA: "codex" };
  for (const args of [
    ["send", "prune me once"],
    ["send", "prune and prune and prune and prune and prune again"],
    ["card", "create", "--title", "Pruning policy", "Does pruning keep handoffs?"],
  ])
    assert.equal(cli(args, env).status, 0);

  const chat = JSON.parse(cli(["search", "prune", "--json", "--kind", "chat"], env).stdout);
  assert.deepEqual(
    chat.messages.map((m) => m.id),
    [2, 1],
    "the message that says prune more often ranks first",
  );
  assert.deepEqual(chat.kinds, ["chat"]);
  const all = JSON.parse(cli(["search", "prun*", "--json"], env).stdout);
  assert.deepEqual(sorted(ids(all)), [1, 2, 3], "a prefix also matches the card's announcement");
  assert.deepEqual(cardIds(all), [1]);

  const cards = cli(["search", "prun*", "--kind", "card"], env);
  assert.equal(cards.status, 0, cards.stdout + cards.stderr);
  assert.equal(
    cards.stdout,
    "Science Cards: 1 match (kind card)\ncard #1\tQUESTION\tPruning policy\t[Pruning] policy Does [pruning] keep handoffs?\n",
  );
  assert.equal(cli(["search", "prune", "--kind", "system"], env).stdout, "no matches for 'prune' (kind system)\n");
});

test("the MCP tool squad_search reads the same index and leaves the caller's cursor alone", async () => {
  const room = join(scratch, `room-${++rooms}`);
  const clients = [];
  async function connect() {
    const env = { ...process.env, SQUAD_DIR: room };
    delete env.SQUAD_PERSONA;
    delete env.SQUAD_SESSION_ID;
    const client = new Client({ name: "search-test", version: "1" });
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
  const footprint = () => {
    const db = new DatabaseSync(join(room, "squad.db"), { readOnly: true });
    try {
      return JSON.stringify(
        ["cursors", "session_cursors", "members", "sessions"].map((t) =>
          db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all(),
        ),
      );
    } finally {
      db.close();
    }
  };
  try {
    const reader = await connect();
    const peer = await connect();
    const { tools } = await reader.listTools();
    const tool = tools.find((t) => t.name === "squad_search");
    assert.ok(tool, "squad_search is registered");
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["kind", "limit", "query", "room", "sender"]);
    assert.deepEqual(tool.inputSchema.required, ["query"]);

    await call(reader, "squad_join");
    await call(peer, "squad_join");
    await call(peer, "squad_send", { body: "retention window over mcp" });
    await call(reader, "squad_check");
    await call(peer, "squad_send", { body: "retention window, second one" });
    const before = footprint();

    const r = await call(reader, "squad_search", { query: "retention window" });
    assert.deepEqual(Object.keys(r).sort(), [
      "card_matches",
      "cards",
      "kinds",
      "limit",
      "message_matches",
      "messages",
      "query",
      "sender",
    ]);
    assert.equal(r.message_matches, 2);
    assert.deepEqual(
      r.messages.map((m) => m.snippet),
      ["[retention] [window] over mcp", "[retention] [window], second one"],
    );
    assert.equal(footprint(), before, "search wrote no cursor and no presence");

    const narrowed = await call(reader, "squad_search", { query: "retention window", kind: ["chat"], limit: 1 });
    assert.equal(narrowed.messages.length, 1);
    assert.equal(narrowed.message_matches, 2);
    assert.equal(narrowed.kinds.join(","), "chat");
    assert.equal((await call(reader, "squad_search", { query: "retention", sender: "nobody" })).messages.length, 0);
    assert.equal((await call(reader, "squad_search", { query: "zzz" })).message_matches, 0);
    assert.equal(footprint(), before, "a narrowed search wrote nothing either");

    // Bad arguments are tool errors, not a crash and not an empty success.
    for (const args of [
      {},
      { query: "" },
      { query: "???" },
      { query: "retention", kind: ["bogus"] },
      { query: "retention", limit: 0 },
      { query: "retention", limit: MAX_SEARCH_LIMIT + 1 },
      { query: "retention", bogus: true },
    ])
      assert.equal((await reader.callTool({ name: "squad_search", arguments: args })).isError, true, JSON.stringify(args));

    // The second message is still unread: the search consumed nothing.
    assert.deepEqual(
      (await call(reader, "squad_check")).messages.map((m) => m.body),
      ["retention window, second one"],
    );
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
  }
});
