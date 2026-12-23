import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Stateless ±K neighbor-context read (#418): `squad read --around <id>` and
// the lazy MCP tool `squad_read_context`. Rows are aged by rewriting their
// timestamps, so nothing here sleeps to cross the retention window.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(repoRoot, "dist", "index.js");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "squad-read-context-")));
process.env.SQUAD_DIR = join(scratch, "boot");
const { openDb } = await import("../dist/db.js");
const { Squad, DEFAULT_READ_CONTEXT, MAX_READ_CONTEXT } = await import("../dist/core.js");
const { parseReadAroundArgs } = await import("../dist/cli.js");

test.after(() => rmSync(scratch, { recursive: true, force: true }));

const DAY = 86_400_000;
const OLD = "2001-02-03T04:05:06.000Z";
const HARNESS_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
];

let rooms = 0;
function freshRoom() {
  process.env.SQUAD_DIR = join(scratch, `room-${++rooms}`);
  return openDb();
}

/** Presence leases and read cursors: everything a neighbor-context read must leave alone. */
function presenceState(db) {
  return Object.fromEntries(
    ["members", "sessions", "cursors", "session_cursors", "agent_identities"].map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );
}

function presenceStateOf(dir) {
  const db = new DatabaseSync(join(dir, "squad.db"), { readOnly: true });
  try {
    return presenceState(db);
  } finally {
    db.close();
  }
}

/** Nine chat messages from `bob`, then `alice` joins: she holds a lease and a cursor at the end. */
function seed() {
  const db = freshRoom();
  const bob = new Squad(db, "bob");
  const ids = Array.from({ length: 9 }, (_, i) => bob.send(`m${i}`).id);
  const alice = new Squad(db, "alice");
  alice.join();
  // Age both leases, so a renewal by the read shows up as a change.
  db.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ?").run(OLD, OLD);
  db.prepare("UPDATE members SET last_seen = ?").run(OLD);
  return { db, bob, alice, ids };
}

// --- Squad.readContext -----------------------------------------------------

test("readContext returns the target and up to k stored messages on each side, in id order", () => {
  const { alice, ids } = seed();
  const r = alice.readContext(ids[4], 2);
  assert.equal(r.id, ids[4]);
  assert.equal(r.context, 2);
  assert.equal(r.target_index, 2);
  assert.deepEqual(
    r.messages.map((m) => m.id),
    ids.slice(2, 7),
  );
  assert.deepEqual(
    r.messages.map((m) => m.body),
    ["m2", "m3", "m4", "m5", "m6"],
  );
  assert.deepEqual(r.messages, alice.read().slice(2, 7), "the same rows a plain read returns");
});

test("context defaults to 2", () => {
  const { alice, ids } = seed();
  assert.equal(DEFAULT_READ_CONTEXT, 2);
  assert.deepEqual(
    alice.readContext(ids[4]).messages.map((m) => m.id),
    ids.slice(2, 7),
  );
});

test("edge cases: start and end of history, k = 0, k larger than history", () => {
  const { alice, ids } = seed();
  const first = alice.readContext(ids[0], 3);
  assert.equal(first.target_index, 0, "nothing precedes the first message");
  assert.deepEqual(
    first.messages.map((m) => m.id),
    ids.slice(0, 4),
  );
  const last = alice.readContext(ids[8], 3);
  assert.equal(last.target_index, 3);
  assert.deepEqual(
    last.messages.map((m) => m.id),
    ids.slice(5, 9),
    "nothing follows the last message",
  );
  const only = alice.readContext(ids[4], 0);
  assert.equal(only.context, 0);
  assert.equal(only.target_index, 0);
  assert.deepEqual(
    only.messages.map((m) => m.id),
    [ids[4]],
  );
  const all = alice.readContext(ids[4], 50);
  assert.deepEqual(
    all.messages.map((m) => m.id),
    ids,
  );
  assert.equal(all.target_index, 4);
});

test("neighbors are the nearest stored messages, across ids that prune removed", () => {
  const { db, alice, ids } = seed();
  // What `squad prune` leaves behind: the backlog is gone, newer history stays.
  db.prepare("UPDATE messages SET ts = ? WHERE id <= ?").run(
    new Date(Date.now() - 10 * DAY).toISOString(),
    ids[3],
  );
  assert.equal(alice.prune({ olderThanMs: 3 * DAY }).messages, 4);
  const pruned = alice.readContext(ids[4], 2);
  assert.equal(pruned.target_index, 0, "the pruned backlog is not a neighbor");
  assert.deepEqual(
    pruned.messages.map((m) => m.id),
    ids.slice(4, 7),
  );
  // A hole in the middle: an old message prune kept, then removed later.
  db.prepare("DELETE FROM messages WHERE id IN (?, ?)").run(ids[5], ids[6]);
  const hole = alice.readContext(ids[4], 2);
  assert.deepEqual(
    hole.messages.map((m) => m.id),
    [ids[4], ids[7], ids[8]],
  );
});

test("the retention window does not hide the neighbors", () => {
  const { db, alice, ids } = seed();
  const saved = process.env.SQUAD_RETENTION_DAYS;
  process.env.SQUAD_RETENTION_DAYS = "7"; // known window; 0 would disable retention
  try {
    db.prepare("UPDATE messages SET ts = ?").run(new Date(Date.now() - 10 * DAY).toISOString());
    assert.deepEqual(alice.join().recent, [], "join history leaves out what aged out");
    assert.deepEqual(
      alice.readContext(ids[4], 2).messages.map((m) => m.body),
      ["m2", "m3", "m4", "m5", "m6"],
    );
  } finally {
    if (saved === undefined) delete process.env.SQUAD_RETENTION_DAYS;
    else process.env.SQUAD_RETENTION_DAYS = saved;
  }
});

test("routed messages keep their route metadata, as in a plain read", () => {
  const { bob, alice, ids } = seed();
  const reply = bob.reply(ids[4], "an answer").message;
  const slice = alice.readContext(reply.id, 1);
  assert.deepEqual(
    slice.messages.map((m) => m.id),
    [ids[8], reply.id],
  );
  assert.equal(slice.messages[0].route, undefined);
  assert.equal(slice.messages[1].route.direction, "local-reply");
  assert.equal(slice.messages[1].route.reply_to, ids[4]);
});

test("an unknown id and invalid arguments are refused, writing nothing", () => {
  const { db, alice, ids } = seed();
  const before = presenceState(db);
  assert.throws(
    () => alice.readContext(ids[8] + 100),
    /no message #\d+ in this room to read around/,
  );
  for (const id of [0, -1, 1.5, NaN, Infinity])
    assert.throws(() => alice.readContext(id), /positive message id/, String(id));
  for (const context of [-1, 1.5, NaN, MAX_READ_CONTEXT + 1])
    assert.throws(() => alice.readContext(ids[4], context), /context must be an integer/, String(context));
  assert.equal(MAX_READ_CONTEXT, 100);
  assert.deepEqual(
    alice.readContext(ids[4], MAX_READ_CONTEXT).messages.length,
    9,
    "the maximum itself is accepted",
  );
  assert.deepEqual(presenceState(db), before, "a refused read writes nothing either");
});

test("readContext leaves presence leases and read cursors untouched", () => {
  const { db, alice, bob, ids } = seed();
  const before = presenceState(db);
  assert.equal(before.sessions.length, 2, "seeded: bob and alice each hold a lease");
  assert.equal(before.session_cursors.length, 1, "seeded: alice's session cursor");
  assert.equal(before.cursors.length, 1, "seeded: alice's durable cursor");

  // A persona that has never been in the room.
  new Squad(db, "passerby").readContext(ids[4], 3);
  assert.deepEqual(presenceState(db), before, "a fresh reader opens no lease and no cursor");

  // An instance that already holds a lease: it is not renewed.
  alice.readContext(ids[4], 3);
  assert.deepEqual(presenceState(db), before, "an existing lease is not renewed");

  // Nothing is consumed: bob's later messages are still unread afterwards.
  bob.send("late 1");
  const late = bob.send("late 2");
  const withUnread = presenceState(db);
  alice.readContext(late.id, 5);
  assert.deepEqual(presenceState(db), withUnread);
  assert.deepEqual(
    alice.check().map((m) => m.body),
    ["late 1", "late 2"],
  );
});

// --- CLI -------------------------------------------------------------------

function squad(args, env = {}, cwd = scratch) {
  const e = { ...process.env };
  for (const key of Object.keys(e))
    if (key.startsWith("SQUAD_") || HARNESS_MARKERS.includes(key)) delete e[key];
  Object.assign(e, env);
  return spawnSync(process.execPath, [entry, ...args], { cwd, env: e, encoding: "utf8" });
}

/** A room with nine messages from `bob`, posted through the CLI. */
function cliRoom() {
  const dir = mkdtempSync(join(scratch, "cli-room-"));
  for (let i = 0; i < 9; i++) {
    const r = squad(["send", `m${i}`], { SQUAD_DIR: dir, SQUAD_PERSONA: "bob" });
    assert.equal(r.status, 0, r.stderr);
  }
  const db = new DatabaseSync(join(dir, "squad.db"), { readOnly: true });
  try {
    return { dir, ids: db.prepare("SELECT id FROM messages ORDER BY id").all().map((row) => row.id) };
  } finally {
    db.close();
  }
}

test("parseReadAroundArgs: --around, optional --context and --json, usage errors", () => {
  assert.deepEqual(parseReadAroundArgs(["--around", "42"]), { id: 42, context: 2, json: false });
  assert.deepEqual(parseReadAroundArgs(["--around=7", "--context", "5", "--json"]), {
    id: 7,
    context: 5,
    json: true,
  });
  assert.deepEqual(parseReadAroundArgs(["--json", "--context=0", "--around", "1"]), {
    id: 1,
    context: 0,
    json: true,
  });
  assert.equal(
    parseReadAroundArgs(["--around", "3", "--context", String(MAX_READ_CONTEXT)]).context,
    MAX_READ_CONTEXT,
  );
  const bad = [
    [],
    ["--json"],
    ["--context", "3"],
    ["--around"],
    ["--around="],
    ["--around", "x"],
    ["--around", "0"],
    ["--around", "-1"],
    ["--around", "1.5"],
    ["--around", "3", "--context"],
    ["--around", "3", "--context", "-1"],
    ["--around", "3", "--context", "1.5"],
    ["--around", "3", "--context", String(MAX_READ_CONTEXT + 1)],
    ["--around", "3", "--unread"],
    ["--around", "3", "-n", "5"],
    ["--around", "3", "stray"],
    ["--around", "3", "--around", "4"],
    ["--around", "3", "--context", "1", "--context", "2"],
  ];
  for (const args of bad)
    assert.throws(() => parseReadAroundArgs(args), /usage: squad read/, args.join(" "));
});

test("squad read --around prints the slice oldest first, with ids, '>' marking the target", () => {
  const { dir, ids } = cliRoom();
  const r = squad(["read", "--around", String(ids[4]), "--context", "2"], { SQUAD_DIR: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    r.stdout.trimEnd().split("\n").map((line) => line.replace(/\d\d:\d\d:\d\d/, "TIME")),
    ids.slice(2, 7).map((id, i) => `${i === 2 ? ">" : " "} #${id} TIME <bob> m${i + 2}`),
  );
});

test("squad read --around --json prints the slice as one object; --context defaults to 2", () => {
  const { dir, ids } = cliRoom();
  const r = squad(["read", "--around", String(ids[4]), "--json"], { SQUAD_DIR: dir });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(result).sort(), ["context", "id", "messages", "target_index"]);
  assert.deepEqual(
    {
      id: result.id,
      context: result.context,
      target_index: result.target_index,
      messages: result.messages.map((m) => [m.id, m.sender, m.kind, m.body]),
    },
    {
      id: ids[4],
      context: 2,
      target_index: 2,
      messages: ids.slice(2, 7).map((id, i) => [id, "bob", "chat", `m${i + 2}`]),
    },
  );
  assert.ok(result.messages.every((m) => typeof m.ts === "string" && m.occurrences === 1));
});

test("squad read --around: an unknown id and bad arguments exit 1 and say why", () => {
  const { dir, ids } = cliRoom();
  const missing = squad(["read", "--around", String(ids.at(-1) + 1)], { SQUAD_DIR: dir });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /no message #\d+ in this room to read around/);
  for (const args of [
    ["read", "--around"],
    ["read", "--around", "x"],
    ["read", "--context", "3"],
    ["read", "--around", String(ids[4]), "--unread"],
    ["read", "--around", String(ids[4]), "--context", "-1"],
  ]) {
    const r = squad(args, { SQUAD_DIR: dir });
    assert.equal(r.status, 1, args.join(" "));
    assert.equal(r.stdout, "", args.join(" "));
    assert.match(r.stderr, /usage: squad read/, args.join(" "));
  }
});

test("squad read --around reads committed history while another connection holds a WAL write transaction", () => {
  const { db, ids } = seed();
  const id = ids[4];
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE messages SET body = ? WHERE id = ?").run("uncommitted", id);
    const r = squad(["read", "--around", String(id), "--context", "0", "--json"], {
      SQUAD_DIR: process.env.SQUAD_DIR,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).messages.map((m) => [m.id, m.body]), [[id, "m4"]]);
  } finally {
    db.close();
  }
});

test("squad read --around in a checkout without a room leaves the checkout untouched", () => {
  const cwd = mkdtempSync(join(scratch, "checkout-"));
  execFileSync("git", ["init", "-q", cwd]);
  const exclude = join(cwd, ".git", "info", "exclude");
  const readExclude = () => existsSync(exclude) ? readFileSync(exclude, "utf8") : null;
  const before = readExclude();
  const r = squad(["read", "--around", "1"], {}, cwd);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(existsSync(join(cwd, ".squad")), false);
  assert.equal(readExclude(), before);
});

test("squad read --around opens no lease and moves no cursor", () => {
  const { dir, ids } = cliRoom();
  const before = presenceStateOf(dir);
  assert.equal(before.sessions.length, 9, "seeded: one CLI process, so one lease, per send");
  assert.ok(before.sessions.every((s) => s.persona === "bob"));
  for (const identity of [
    { SQUAD_PERSONA: "human" },
    { SQUAD_SESSION_ID: "0f0e0d0c-0401-4401-8401-000000000001" },
  ]) {
    const r = squad(["read", "--around", String(ids[4])], { SQUAD_DIR: dir, ...identity });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(presenceStateOf(dir), before, JSON.stringify(identity));
  }
  // A fresh, unpinned session token: no automatic persona is reserved for it,
  // whether the read succeeds or is refused.
  const fresh = { SQUAD_DIR: dir, SQUAD_SESSION_ID: "0f0e0d0c-0401-4401-8401-000000000002" };
  const missing = squad(["read", "--around", "999999"], fresh);
  assert.equal(missing.status, 1);
  assert.deepEqual(presenceStateOf(dir), before, "a refused read writes nothing either");
  assert.equal(presenceStateOf(dir).agent_identities.length, 0, "no persona reserved");
});

// --- MCP -------------------------------------------------------------------

test("squad_read_context returns the CLI slice, renews no lease and consumes no cursor", async () => {
  const room = join(scratch, `room-${++rooms}`);
  const clients = [];
  async function connect() {
    const env = { ...process.env, SQUAD_DIR: room, SQUAD_PROVIDER: "openai", SQUAD_MODEL: "gpt-6" };
    delete env.SQUAD_PERSONA;
    delete env.SQUAD_SESSION_ID;
    const client = new Client({ name: "read-context-test", version: "1" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], env, stderr: "pipe" }),
    );
    return client;
  }
  const call = async (client, name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  /** What a lease renewal or a cursor move would change. */
  const state = () => JSON.stringify(presenceStateOf(room));
  try {
    const reader = await connect();
    const poster = await connect();
    await call(reader, "squad_join");
    await call(poster, "squad_join");
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push((await call(poster, "squad_send", { body: `m${i}` })).id);

    assert.ok((await reader.listTools()).tools.some((tool) => tool.name === "squad_read_context"));

    const before = state();
    const result = await call(reader, "squad_read_context", { id: ids[2], context: 2 });
    assert.equal(state(), before, "the call renewed no lease and moved no cursor");

    assert.equal(result.id, ids[2]);
    assert.equal(result.context, 2);
    assert.equal(result.target_index, 2);
    assert.deepEqual(
      result.messages.map((m) => m.id),
      ids.slice(0, 5),
    );
    assert.deepEqual(
      result.messages.map((m) => m.body),
      ["m0", "m1", "m2", "m3", "m4"],
    );

    // The same slice the CLI prints.
    const cli = squad(["read", "--around", String(ids[2]), "--context", "2", "--json"], { SQUAD_DIR: room });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), result);

    // Default context.
    const byDefault = await call(reader, "squad_read_context", { id: ids[2] });
    assert.equal(byDefault.context, DEFAULT_READ_CONTEXT);
    assert.deepEqual(byDefault, result);

    // Edge cases over MCP: start of history, end of history, k = 0.
    const first = await call(reader, "squad_read_context", { id: ids[0], context: 3 });
    assert.equal(first.target_index, 0);
    assert.deepEqual(
      first.messages.map((m) => m.id),
      ids.slice(0, 4),
    );
    const last = await call(reader, "squad_read_context", { id: ids[5], context: 3 });
    assert.equal(last.target_index, 3);
    assert.deepEqual(
      last.messages.map((m) => m.id),
      ids.slice(2, 6),
    );
    const only = await call(reader, "squad_read_context", { id: ids[3], context: 0 });
    assert.deepEqual(
      only.messages.map((m) => m.id),
      [ids[3]],
    );
    assert.equal(state(), before, "none of the calls renewed a lease or moved a cursor");

    // An unknown id and out-of-range arguments are tool errors.
    const unknown = await reader.callTool({
      name: "squad_read_context",
      arguments: { id: ids[5] + 1000 },
    });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /no message #\d+ in this room to read around/);
    for (const args of [{ id: 0 }, { id: ids[2], context: -1 }, { id: ids[2], context: MAX_READ_CONTEXT + 1 }]) {
      const failed = await reader.callTool({ name: "squad_read_context", arguments: args });
      assert.equal(failed.isError, true, JSON.stringify(args));
    }

    // Nothing was consumed: the reader's unread is exactly what the poster sent.
    assert.deepEqual(
      (await call(reader, "squad_check")).messages.map((m) => m.body),
      ["m0", "m1", "m2", "m3", "m4", "m5"],
    );
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
  }
});

test("squad_read_context is lazy and documented in the capability matrix", () => {
  const lifecycle = readFileSync(join(repoRoot, "scripts", "install-lifecycle.mjs"), "utf8");
  const eager = /const ANTIGRAVITY_EAGER_TOOLS = \[([\s\S]*?)\];/.exec(lifecycle)?.[1] ?? "";
  assert.match(eager, /"squad_join"/, "the eager list was found");
  assert.doesNotMatch(eager, /squad_read_context/, "a lazy tool is not loaded eagerly in Antigravity");

  const matrix = readFileSync(join(repoRoot, "docs", "capabilities.md"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("|"));
  const mcpTools = new Set(
    matrix.flatMap((line) => [...(line.split("|")[2] ?? "").matchAll(/`(squad_\w+)`/g)].map((m) => m[1])),
  );
  assert.ok(mcpTools.has("squad_read_context"), "the capability matrix describes the MCP tool");
});
