import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createUnixServer } from "node:net";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { openDb } from "../dist/db.js";
import { Squad } from "../dist/core.js";
import { pruneRoom } from "../dist/retention.js";
import { opportunisticRelay, relayConfigFromEnv, relayOnce, relayStatus } from "../dist/relay.js";
import { parseRelayArgs, RELAY_USAGE, HELP } from "../dist/cli.js";

// #113: the product surface over the #112 relay engine -- `squad relay`
// (--once / --follow / status) and the fire-and-forget hook a live MCP server
// runs after each message insert. As in tests/relay.test.mjs, the only
// collector ever contacted is a mock bound to 127.0.0.1 in this process, so
// CLI subprocesses are spawned asynchronously (spawnSync would block the very
// event loop the mock answers on). The safehouse target (#428) is covered the
// same way against a mock daemon on a Unix socket in a temporary directory.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(repoRoot, "dist", "index.js");
// Node 22 prints an ExperimentalWarning for node:sqlite to stderr (engines is
// >=22.16.0); silence it so stderr assertions see only squad's own output.
const NODE_FLAGS = ["--no-warnings=ExperimentalWarning"];
const RELAY_VARS = [
  "SQUAD_RELAY_ENDPOINT",
  "SQUAD_RELAY_HEADERS",
  "SQUAD_RELAY_ROOM_NAME",
  "SQUAD_RELAY_KINDS",
  "SQUAD_RELAY_SAFEHOUSE_SOCKET",
  "SQUAD_RELAY_SAFEHOUSE_ROOM",
  "SQUAD_RELAY_SAFEHOUSE_PERSONA",
];
const SAFEHOUSE_ROOM = "#fleet:example.org";
const HARNESS_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "OPENCODE",
  "OPENCODE_SESSION_ID",
];

/** A mock OTLP/HTTP+JSON logs receiver (same shape as relay.test.mjs's). */
async function mockOtlp(t, onRequest) {
  const requests = [];
  const state = { status: 200, gate: null };
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      requests.push(raw);
      onRequest?.(requests.length);
      if (state.gate) await state.gate;
      res.writeHead(state.status, { "content-type": "application/json" });
      res.end("");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/v1/logs`,
    requests,
    state,
    bodies() {
      return requests.flatMap((raw) =>
        JSON.parse(raw).resourceLogs.flatMap((rl) =>
          rl.scopeLogs.flatMap((sl) => sl.logRecords.map((rec) => rec.body.stringValue)),
        ),
      );
    },
  };
}

/** An http endpoint on a port nothing is listening on. */
async function deadEndpoint() {
  const server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  return `http://127.0.0.1:${port}/v1/logs`;
}

function freshRoom(t) {
  const root = mkdtempSync(join(tmpdir(), "squad-relay-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, ".squad");
}

/** process.env minus every relay var, persona pin, and agent-harness marker, plus `extra`. */
function envWith(extra) {
  const env = { ...process.env };
  for (const k of [...RELAY_VARS, ...HARNESS_MARKERS, "SQUAD_PERSONA", "SQUAD_SESSION_ID"]) delete env[k];
  return { ...env, ...extra };
}

/** Run the CLI without blocking this process's event loop. */
function runCli(args, env) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [...NODE_FLAGS, entry, ...args], { cwd: repoRoot, env: envWith(env) });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status, signal) => resolvePromise({ status, signal, stdout, stderr }));
  });
}

async function waitFor(predicate, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Seed messages in a room directly, then close the handle. */
function seed(dir, bodies) {
  const saved = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  try {
    const db = openDb();
    const squad = new Squad(db, "claude");
    for (const b of bodies) squad.send(b);
    db.close();
  } finally {
    if (saved === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = saved;
  }
}

test("envWith strips inherited agent-harness markers unless a test sets them", () => {
  const inherited = Object.fromEntries(HARNESS_MARKERS.map((k) => [k, "inherited"]));
  const saved = Object.fromEntries(HARNESS_MARKERS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, inherited);
  try {
    const env = envWith({ SQUAD_DIR: "/tmp/unused" });
    for (const k of HARNESS_MARKERS) assert.equal(k in env, false, `${k} is not passed to a spawned CLI`);
    assert.equal(env.SQUAD_DIR, "/tmp/unused");
    assert.equal(envWith({ CLAUDECODE: "1" }).CLAUDECODE, "1", "an explicit override reaches the child");
  } finally {
    for (const k of HARNESS_MARKERS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// --- argument parsing ------------------------------------------------------

test("squad relay argument parsing", () => {
  assert.deepEqual(parseRelayArgs([]), { mode: "once" });
  assert.deepEqual(parseRelayArgs(["--once"]), { mode: "once" });
  assert.deepEqual(parseRelayArgs(["--follow"]), { mode: "follow", intervalMs: 5000 });
  assert.deepEqual(parseRelayArgs(["--follow", "--interval", "0.5"]), { mode: "follow", intervalMs: 500 });
  assert.deepEqual(parseRelayArgs(["status"]), { mode: "status" });
  assert.deepEqual(parseRelayArgs(["forget", "old"]), { mode: "forget", target: "old" });
  assert.deepEqual(parseRelayArgs(["skip", "a b", "--message", "42"]), { mode: "skip", target: "a b", id: 42 });
  assert.deepEqual(parseRelayArgs(["--help"]), { mode: "help" });
  for (const bad of [
    ["--once", "--follow"],
    ["--follow", "--interval"],
    ["--follow", "--interval", "0"],
    ["--follow", "--interval", "-1"],
    ["--follow", "--interval", "soon"],
    ["status", "--verbose"],
    ["forget"],
    ["forget", "old", "extra"],
    ["skip", "target"],
    ...["0", "-1", "1.5", "1e2", "9007199254740993"].map((id) => ["skip", "target", "--message", id]),
    ["--bogus"],
    ["--interval", "5"],
  ])
    assert.throws(() => parseRelayArgs(bad), { message: RELAY_USAGE }, bad.join(" "));
});

test("help documents the relay command, every relay env var, and the safehouse config file", () => {
  assert.match(HELP, /squad relay \[--once\]/);
  assert.match(HELP, /squad relay --follow/);
  assert.match(HELP, /squad relay status/);
  assert.match(HELP, /squad relay forget <target>/);
  assert.match(HELP, /squad relay skip <target> --message <id>/);
  for (const v of RELAY_VARS) assert.ok(HELP.includes(v), `${v} is in squad help`);
  assert.match(HELP, /sends message bodies off this machine/);
  assert.match(HELP, /\.squad\/safehouse\.json/);
});

// --- status ----------------------------------------------------------------

test("squad relay status with no config reports 'not configured' instead of erroring", async (t) => {
  const dir = freshRoom(t);
  const res = await runCli(["relay", "status"], { SQUAD_DIR: dir });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /relay: not configured/);
  assert.equal(res.stderr, "");
});

test("squad relay --once without config is a clear error", async (t) => {
  const dir = freshRoom(t);
  const res = await runCli(["relay", "--once"], { SQUAD_DIR: dir });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /relay: not configured/);
});

test("squad relay does not open a presence lease for the relaying process", async (t) => {
  const dir = freshRoom(t);
  const receiver = await mockOtlp(t);
  seed(dir, ["one"]);
  await runCli(["relay", "--once"], { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: receiver.endpoint });
  const who = await runCli(["who"], { SQUAD_DIR: dir });
  assert.doesNotMatch(who.stdout, /^human\t/m);
});

// --- --once ------------------------------------------------------------------

test("squad relay --once backfills full history on a newly-enabled room, then status reports no lag", async (t) => {
  const dir = freshRoom(t);
  const receiver = await mockOtlp(t);
  seed(dir, ["first", "second", "third"]);
  const env = { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: receiver.endpoint };

  const before = await runCli(["relay", "status"], env);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /relay: configured/);
  assert.match(before.stdout, new RegExp(`target: +${receiver.endpoint.replace(/[.]/g, "\\.")}`));
  assert.match(before.stdout, /lag: +3 unshipped message\(s\)/);
  assert.match(before.stdout, /cursor: +message #0 \(never advanced\)/);
  assert.match(before.stdout, /last error: none/);
  assert.doesNotMatch(before.stdout, /prune floor/i, "a configured target without a cursor sets no floor");

  const once = await runCli(["relay", "--once"], env);
  assert.equal(once.status, 0, once.stdout + once.stderr);
  assert.match(once.stdout, /shipped 3 message\(s\)/);
  assert.deepEqual(receiver.bodies(), ["first", "second", "third"], "full history, from message id 0");

  const after = await runCli(["relay", "status"], env);
  assert.match(after.stdout, /lag: +0 unshipped message\(s\)/);
  assert.match(after.stdout, /cursor: +message #3 \(last advanced /);
  assert.match(after.stdout, /last error: none/);

  const again = await runCli(["relay", "--once"], env);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /nothing new/);
  assert.equal(receiver.requests.length, 1, "a second --once re-sends nothing");
});

test("status counts only relayed kinds as lag when SQUAD_RELAY_KINDS is set", async (t) => {
  const dir = freshRoom(t);
  seed(dir, ["chat one"]);
  const saved = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = saved;
  });
  const db = openDb();
  t.after(() => db.close());
  new Squad(db, "claude").send("a system notice", "system");
  assert.equal(relayStatus(db, "http://x.example/v1/logs").lag, 2);
  assert.equal(relayStatus(db, "http://x.example/v1/logs", ["chat"]).lag, 1);
});

test("a failed pass is persisted as the last error, and cleared by the next successful one", async (t) => {
  const dir = freshRoom(t);
  seed(dir, ["hello"]);
  const dead = await deadEndpoint();
  const failed = await runCli(["relay", "--once"], { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: dead });
  assert.equal(failed.status, 1, "a failed pass exits non-zero");
  assert.match(failed.stdout, /failed/);

  const status = await runCli(["relay", "status"], { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: dead });
  assert.equal(status.status, 0);
  assert.match(status.stdout, /last error: relay: POST .* failed: .*\(at \d{4}-/);
  assert.match(status.stdout, /lag: +1 unshipped/);

  // Unconfigured status still surfaces targets this room has relayed to.
  const unconfigured = await runCli(["relay", "status"], { SQUAD_DIR: dir });
  assert.match(unconfigured.stdout, /not configured/);
  assert.match(unconfigured.stdout, /previously relayed targets/);
  assert.ok(unconfigured.stdout.includes(dead));

  // Same target, now answering: the error clears.
  const saved = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  try {
    const db = openDb();
    const config = relayConfigFromEnv({ SQUAD_RELAY_ENDPOINT: dead });
    db.prepare("UPDATE relay_cursors SET last_error='old' WHERE target=?").run(config.target);
    const receiver = await mockOtlp(t);
    const ok = await relayOnce(db, { ...config, endpoint: receiver.endpoint });
    assert.equal(ok.status, "ok");
    assert.equal(relayStatus(db, config.target).lastError, null);
    db.close();
  } finally {
    if (saved === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = saved;
  }
});

test("an existing relay_cursors table from #112 gains the last-error columns on open", (t) => {
  const dir = freshRoom(t);
  const saved = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = saved;
  });
  let db = openDb();
  db.exec("DROP TABLE relay_cursors");
  db.exec(
    "CREATE TABLE relay_cursors (target TEXT PRIMARY KEY, last_message_id INTEGER NOT NULL DEFAULT 0, updated_at TEXT, lease_expires INTEGER NOT NULL DEFAULT 0)",
  );
  db.prepare("INSERT INTO relay_cursors (target, last_message_id) VALUES (?, ?)").run("old-target", 7);
  db.close();
  db = openDb();
  const cols = db.prepare("PRAGMA table_info(relay_cursors)").all().map((c) => c.name);
  const row = db.prepare("SELECT * FROM relay_cursors WHERE target='old-target'").get();
  db.close();
  assert.ok(cols.includes("last_error") && cols.includes("last_error_at"), cols.join(","));
  assert.equal(row.last_message_id, 7);
  assert.equal(row.failed_message_id, null);
});

test("relay forget releases the old endpoint's prune floor only after explicit retirement", async (t) => {
  const dir = freshRoom(t);
  const a = await mockOtlp(t);
  const b = await mockOtlp(t);
  seed(dir, ["first"]);
  const env = { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: b.endpoint, SQUAD_RETENTION_DAYS: "3" };
  assert.equal((await runCli(["relay"], { ...env, SQUAD_RELAY_ENDPOINT: a.endpoint })).status, 0);
  seed(dir, ["second", "third"]);
  assert.equal((await runCli(["relay"], env)).status, 0);
  assert.deepEqual(a.bodies(), ["first"]);
  assert.deepEqual(b.bodies(), ["first", "second", "third"]);
  const db = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => db.close());
  db.exec("UPDATE messages SET ts='2000-01-01T00:00:00.000Z'");
  const prune = async () => JSON.parse((await runCli(["prune", "--json"], env)).stdout);
  const held = await prune();
  assert.equal(held.messages, 1);
  assert.equal(held.kept.unshipped, 2);

  const status = (await runCli(["relay", "status"], env)).stdout;
  assert.ok(status.includes(b.endpoint), status);
  assert.match(status, new RegExp(`unconfigured[\\s\\S]*${escaped(a.endpoint)}\\n  cursor:.*prune floor`));
  assert.equal(status.match(/prune floor/g).length, 1);
  const doctor = await runCli(["doctor", "--room"], env);
  assert.ok(doctor.stdout.includes(a.endpoint), doctor.stdout);
  assert.ok(!doctor.stdout.includes(b.endpoint));

  const rows = db.prepare("SELECT * FROM relay_cursors ORDER BY target");
  const refuse = async (args, reason) => {
    const before = rows.all();
    const result = await runCli(["relay", ...args], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.deepEqual(rows.all(), before);
  };
  await refuse(["forget", b.endpoint], /configured/);
  await refuse(["forget", "missing"], /unknown/);
  await refuse(["skip", b.endpoint, "--message", "4"], /OTLP.*batch/i);
  const lease = db.prepare("UPDATE relay_cursors SET lease_expires=? WHERE target=?");
  lease.run(Date.now() + 60_000, a.endpoint);
  await refuse(["forget", a.endpoint], /lease/);
  lease.run(Date.now() - 1, a.endpoint);
  const forgotten = await runCli(["relay", "forget", a.endpoint], env);
  assert.equal(forgotten.status, 0, forgotten.stderr);
  assert.match(forgotten.stdout, /2 message/);
  assert.deepEqual(
    rows.all().map((r) => r.target),
    [b.endpoint],
  );
  assert.equal((await prune()).messages, 2);
});

// --- --follow ------------------------------------------------------------------

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`squad relay --follow keeps shipping new messages until ${signal}, then stops cleanly`, async (t) => {
    const dir = freshRoom(t);
    const receiver = await mockOtlp(t);
    seed(dir, ["backlog"]);
    const child = spawn(process.execPath, [...NODE_FLAGS, entry, "relay", "--follow", "--interval", "0.1"], {
      cwd: repoRoot,
      env: envWith({ SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: receiver.endpoint }),
    });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stdout += c));
    const exited = new Promise((r) => child.on("close", (status, sig) => r({ status, sig })));
    t.after(() => child.kill("SIGKILL"));

    await waitFor(() => receiver.bodies().includes("backlog"), "the backlog to ship");
    seed(dir, ["live one"]);
    await waitFor(() => receiver.bodies().includes("live one"), "a new message to ship");

    child.kill(signal);
    const { status, sig } = await exited;
    assert.equal(sig, null, `exits on its own rather than dying to ${signal}: ${stdout}`);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /relay: stopped \(cursor at #2\)/);
    assert.deepEqual(receiver.bodies(), ["backlog", "live one"]);
  });
}

test("--follow interrupted mid-POST leaves the batch unshipped and resumable", async (t) => {
  const dir = freshRoom(t);
  const receiver = await mockOtlp(t);
  let release;
  receiver.state.gate = new Promise((r) => (release = r));
  t.after(() => release());
  seed(dir, ["stuck"]);
  const env = { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: receiver.endpoint };
  const child = spawn(process.execPath, [...NODE_FLAGS, entry, "relay", "--follow"], { cwd: repoRoot, env: envWith(env) });
  let stdout = "";
  child.stdout.on("data", (c) => (stdout += c));
  const exited = new Promise((r) => child.on("close", (status) => r(status)));
  t.after(() => child.kill("SIGKILL"));

  await waitFor(() => receiver.requests.length === 1, "the POST to be in flight");
  child.kill("SIGINT");
  assert.equal(await exited, 0, stdout);
  assert.match(stdout, /relay: stopped \(cursor at #0\)/);

  // The interrupt is not recorded as an endpoint failure, and nothing moved.
  const status = await runCli(["relay", "status"], env);
  assert.match(status.stdout, /last error: none/);
  assert.match(status.stdout, /cursor: +message #0/);

  release();
  receiver.state.gate = null;
  const resumed = await runCli(["relay", "--once"], env);
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.match(resumed.stdout, /shipped 1 message/);
});

// --- opportunistic hook ----------------------------------------------------------

/** A Squad on a fresh room with the opportunistic hook installed. */
function hookedRoom(t, env, onPass) {
  const dir = freshRoom(t);
  const saved = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = saved;
  });
  const db = openDb();
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const squad = new Squad(db, "claude");
  squad.onMessageInserted = opportunisticRelay(db, { env, onPass });
  return { db, squad };
}

test("an insert succeeds, synchronously, when the relay target is unreachable", async (t) => {
  const passes = [];
  const { db, squad } = hookedRoom(t, { SQUAD_RELAY_ENDPOINT: await deadEndpoint() }, (r) => passes.push(r));
  const m = squad.send("still delivered");
  assert.equal(m.body, "still delivered");
  assert.equal(passes.length, 0, "no relay work runs inside the insert call");
  await waitFor(() => passes.length > 0, "the background pass");
  assert.equal(passes[0].status, "failed");
  assert.equal(squad.read(5).at(-1).body, "still delivered");
  assert.equal(relayStatus(db, passes[0].target).cursor, 0);
  assert.match(relayStatus(db, passes[0].target).lastError, /failed/);
});

test("a hung collector never delays the insert, and bursts coalesce", async (t) => {
  const receiver = await mockOtlp(t);
  let release;
  receiver.state.gate = new Promise((r) => (release = r));
  t.after(() => release());
  const passes = [];
  const { squad } = hookedRoom(t, { SQUAD_RELAY_ENDPOINT: receiver.endpoint }, (r) => passes.push(r));
  squad.send("one");
  await waitFor(() => receiver.requests.length === 1, "the first POST to hang");
  const started = Date.now();
  for (let i = 0; i < 20; i++) squad.send(`burst ${i}`);
  assert.ok(Date.now() - started < 1000, "20 inserts behind a hung collector stay fast");
  assert.equal(receiver.requests.length, 1, "no pile-up of concurrent POSTs");
  release();
  receiver.state.gate = null;
  await waitFor(() => receiver.bodies().length === 21, "the coalesced follow-up pass");
  assert.equal(receiver.requests.length, 2, "one in-flight pass plus exactly one follow-up");
});

test("an invalid relay config or a throwing hook never fails the insert", async (t) => {
  const { squad } = hookedRoom(t, { SQUAD_RELAY_ENDPOINT: "ftp://nope.example" });
  assert.equal(squad.send("fine").body, "fine");
  await new Promise((r) => setImmediate(r));
  squad.onMessageInserted = () => {
    throw new Error("boom");
  };
  assert.equal(squad.send("still fine").body, "still fine");
});

test("the hook is inert when SQUAD_RELAY_ENDPOINT is unset", async (t) => {
  const passes = [];
  const { db, squad } = hookedRoom(t, {}, (r) => passes.push(r));
  squad.send("local only");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(passes.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_cursors").get().n, 0);
});

test("steward reminders, the other insert path, also trigger the hook", async (t) => {
  const { db } = hookedRoom(t, {});
  // Same fixture as tests/steward.test.mjs: a configured steward whose first
  // tick always has a stale-outline reminder to send.
  db.prepare(
    "INSERT INTO integration_configs(config_json, updated_by, updated_ts) VALUES (?, ?, ?)",
  ).run(
    JSON.stringify({ repository: tmpdir(), remote: "origin", branch: "main", build_command: "true", steward: "keeper" }),
    "human",
    new Date().toISOString(),
  );
  const keeper = new Squad(db, "keeper");
  let fired = 0;
  keeper.onMessageInserted = () => fired++;
  const tick = keeper.stewardTick();
  assert.equal(tick.sent.length, 1);
  assert.equal(fired, 1, "fired once, after COMMIT");
  keeper.stewardTick(); // within cadence: sends nothing
  assert.equal(fired, 1, "a tick that inserts nothing does not fire");
});

// --- live MCP server ---------------------------------------------------------------

async function mcpClient(t, dir, extraEnv) {
  const env = envWith({ SQUAD_DIR: dir, SQUAD_PERSONA: "claude", ...extraEnv });
  const client = new Client({ name: "relay-test", version: "1" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [resolve(entry)], env, stderr: "pipe" }),
  );
  t.after(() => client.close());
  return async (name, args = {}) => client.callTool({ name, arguments: args });
}

test("a live MCP server relays squad_send, and an unreachable target does not fail the tool call", async (t) => {
  const receiver = await mockOtlp(t);
  const call = await mcpClient(t, freshRoom(t), { SQUAD_RELAY_ENDPOINT: receiver.endpoint });
  const sent = await call("squad_send", { body: "over the wire" });
  assert.ok(!sent.isError, JSON.stringify(sent));
  await waitFor(() => receiver.bodies().includes("over the wire"), "the opportunistic pass");

  const deadCall = await mcpClient(t, freshRoom(t), { SQUAD_RELAY_ENDPOINT: await deadEndpoint() });
  const res = await deadCall("squad_send", { body: "nobody listening" });
  assert.ok(!res.isError, JSON.stringify(res));
  assert.match(res.content[0].text, /nobody listening/);
});

test("a hung collector does not delay a live MCP server's tool calls", async (t) => {
  const receiver = await mockOtlp(t);
  let release;
  receiver.state.gate = new Promise((r) => (release = r));
  t.after(() => release());
  const call = await mcpClient(t, freshRoom(t), { SQUAD_RELAY_ENDPOINT: receiver.endpoint });
  await call("squad_send", { body: "first" });
  await waitFor(() => receiver.requests.length === 1, "the POST to hang");
  const started = Date.now();
  const res = await call("squad_send", { body: "second" });
  assert.ok(!res.isError);
  assert.ok(Date.now() - started < 2000, "tool call returned while the relay POST is still hung");
});

// --- safehouse target (#428) -----------------------------------------------------------

/** Escape a literal for use inside a RegExp. */
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A mock safehoused on a Unix socket (same protocol as relay-safehouse.test.mjs's). */
async function mockSafehoused(t) {
  const dir = mkdtempSync(join(tmpdir(), "squad-cli-sh-"));
  const socketPath = join(dir, "safehoused.sock");
  const state = {
    send: "ack",
    error: "sending to room: M_UNKNOWN",
    inbox: [],
    retainInbox: false,
    echoSends: false,
  };
  const requests = [];
  const connections = [];
  const server = createUnixServer((sock) => {
    connections.push(sock);
    let buffer = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        requests.push(req);
        const reply = (body) => sock.write(`${JSON.stringify({ id: req.id, ...body })}\n`);
        if (req.op === "hello") {
          if (state.rejectHello) {
            reply({ ok: false, error: "failure at message #1" });
            continue;
          }
          reply({ ok: true, user_id: "@safehoused:example.org" });
          continue;
        }
        if (req.op === "members") {
          reply({ ok: true, room_id: "!fleet:example.org", members: [] });
          continue;
        }
        if (req.op === "list_rooms") {
          const listing = { ok: true, rooms: [{ room_id: "!fleet:example.org", encrypted: true }] };
          if (state.duplicateListing) {
            const line = `${JSON.stringify({ id: req.id, ...listing })}\n`;
            sock.write(line + line);
          } else reply(listing);
          continue;
        }
        if (req.op === "check") {
          const limit = Math.min(req.limit ?? state.inbox.length, state.checkPageSize ?? state.inbox.length);
          const messages = state.inbox.slice(0, limit);
          const remaining = state.inbox.length - messages.length;
          if (!req.peek && !state.retainInbox) state.inbox.splice(0, messages.length);
          const respond = () => reply({ ok: true, advanced: !req.peek, messages, more_available: remaining > 0, remaining });
          if (state.onCheck) state.onCheck(respond);
          else if (state.checkDelay) setTimeout(respond, state.checkDelay);
          else respond();
          continue;
        }
        state.onSend?.();
        if (state.send === "reject") reply({ ok: false, error: state.error });
        else {
          const eventId = `$event_${requests.length}`;
          if (state.echoSends) {
            state.inbox.push({
              room_id: "!fleet:example.org",
              event_id: eventId,
              sender: "@safehoused:example.org",
              envelope: { v: 1, from: "squad", to: req.to ?? "*", type: req.type, body: req.body },
            });
          }
          reply({
            ok: true,
            event_id: eventId,
            room_id: "!fleet:example.org",
            type: req.type,
          });
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((r) => server.listen(socketPath, r));
  t.after(async () => {
    for (const c of connections) c.destroy();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    socketPath,
    state,
    requests,
    bodies: () => requests.filter((r) => r.op === "send").map((r) => r.body),
  };
}

/** A socket path nothing listens on: the directory exists, the socket file does not. */
function missingSafehouseSocket(t) {
  const dir = mkdtempSync(join(tmpdir(), "squad-cli-sh-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "safehoused.sock");
}

const safehouseEnv = (socketPath) => ({
  XDG_STATE_HOME: dirname(socketPath),
  SQUAD_RELAY_SAFEHOUSE_SOCKET: socketPath,
  SQUAD_RELAY_SAFEHOUSE_ROOM: SAFEHOUSE_ROOM,
});

test("the not-configured messages name the safehouse variables too", async (t) => {
  const dir = freshRoom(t);
  const status = await runCli(["relay", "status"], { SQUAD_DIR: dir });
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.equal(status.stderr, "");
  assert.match(
    status.stdout,
    /relay: not configured \(set SQUAD_RELAY_ENDPOINT, or SQUAD_RELAY_SAFEHOUSE_SOCKET and SQUAD_RELAY_SAFEHOUSE_ROOM, to enable; see 'squad help'\)/,
  );
  const once = await runCli(["relay", "--once"], { SQUAD_DIR: dir });
  assert.equal(once.status, 1);
  assert.match(
    once.stderr,
    /relay: not configured -- set SQUAD_RELAY_ENDPOINT, or SQUAD_RELAY_SAFEHOUSE_SOCKET and SQUAD_RELAY_SAFEHOUSE_ROOM/,
  );
});

test("squad relay --once ships to the safehouse target, then status reports no lag", async (t) => {
  const dir = freshRoom(t);
  const daemon = await mockSafehoused(t);
  seed(dir, ["first", "second", "third"]);
  const env = { SQUAD_DIR: dir, ...safehouseEnv(daemon.socketPath) };

  const before = await runCli(["relay", "status"], env);
  assert.equal(before.status, 0, before.stdout + before.stderr);
  assert.match(before.stdout, /relay: configured/);
  assert.match(before.stdout, new RegExp(`  socket: +${escaped(daemon.socketPath)}`));
  assert.match(before.stdout, new RegExp(`  room: +${escaped(SAFEHOUSE_ROOM)}`));
  assert.match(before.stdout, /  persona: +squad/);
  assert.match(before.stdout, new RegExp(`  target: +safehouse:${escaped(daemon.socketPath)} room=${escaped(SAFEHOUSE_ROOM)}`));
  assert.match(before.stdout, /lag: +3 unshipped message\(s\)/);
  assert.match(before.stdout, /cursor: +message #0 \(never advanced\)/);
  assert.doesNotMatch(before.stdout, /transport:/, "a lone target prints no transport line");

  const once = await runCli(["relay", "--once"], env);
  assert.equal(once.status, 0, once.stdout + once.stderr);
  assert.match(once.stdout, /shipped 3 message\(s\) to safehouse:/);
  assert.deepEqual(
    daemon.requests.map((r) => r.op),
    ["hello", "members", "list_rooms", "send", "send", "send"],
    "full history from message id 0, hello first",
  );
  assert.match(daemon.bodies()[0], /^claude: first\n\n\[squad\.message_id=[^\]]+\/1\]$/);

  const after = await runCli(["relay", "status"], env);
  assert.match(after.stdout, /lag: +0 unshipped message\(s\)/);
  assert.match(after.stdout, /cursor: +message #3 \(last advanced /);
  assert.match(after.stdout, /last error: none/);
});

test("relay skip advances only the failed Safehouse send and records the gap atomically", async (t) => {
  const dir = freshRoom(t);
  const daemon = await mockSafehoused(t);
  const env = { SQUAD_DIR: dir, ...safehouseEnv(daemon.socketPath) };
  const target = `safehouse:${daemon.socketPath} room=${SAFEHOUSE_ROOM}`;
  seed(dir, ["too large", "later"]);
  const db = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => db.close());
  db.exec("UPDATE messages SET ts='2000-01-01T00:00:00.000Z'");
  const cursor = () => db.prepare("SELECT * FROM relay_cursors").get();
  const notices = () => db.prepare("SELECT body FROM messages WHERE kind='system'").all();
  const skip = (id, extra) => runCli(["relay", "skip", target, "--message", String(id)], { ...env, ...extra });
  const refuse = async (id, reason, extra) => {
    const before = cursor();
    const result = await skip(id, extra);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.deepEqual(cursor(), before);
    assert.deepEqual(notices(), []);
  };

  await refuse(1, /unknown/);
  daemon.state.send = "reject";
  assert.equal((await runCli(["relay"], env)).status, 1);
  assert.equal(cursor().last_message_id, 0);
  const held = pruneRoom(db, { olderThanMs: 86_400_000 });
  assert.equal(held.messages, 0);
  assert.equal(held.kept.unshipped, 2);
  await refuse(2, /last.*fail/i);
  await refuse(1, /next/i, { SQUAD_RELAY_KINDS: "system" });
  // A 0.19.78 shipper knows only the lease and error columns. Its next
  // pass takes the lease, fails the handshake, then releases and reports it.
  const now = Date.now();
  const token = now + 60_000;
  const legacy = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => legacy.close());
  legacy.prepare(
    "INSERT INTO relay_cursors (target, last_message_id, updated_at, lease_expires) VALUES (?, 0, NULL, ?) " +
      "ON CONFLICT(target) DO UPDATE SET lease_expires=excluded.lease_expires WHERE relay_cursors.lease_expires<=?",
  ).run(target, token, now);
  assert.equal(cursor().failed_message_id, null, "even an interrupted legacy pass invalidates the old failure");
  await refuse(1, /lease/);
  legacy.prepare("UPDATE relay_cursors SET lease_expires=0 WHERE target=? AND lease_expires=?").run(target, token);
  legacy.prepare("UPDATE relay_cursors SET last_error=?, last_error_at=? WHERE target=?").run(
    "legacy handshake failed",
    new Date().toISOString(),
    target,
  );
  await refuse(1, /last.*fail/i);
  assert.doesNotMatch((await runCli(["relay", "status"], env)).stdout, /failed send:/);
  assert.equal((await runCli(["relay"], env)).status, 1);
  assert.equal(cursor().failed_message_id, 1);
  daemon.state.rejectHello = true;
  assert.equal((await runCli(["relay"], env)).status, 1);
  await refuse(1, /last.*fail/i);
  daemon.state.rejectHello = false;
  assert.equal((await runCli(["relay"], env)).status, 1);
  db.exec("CREATE TRIGGER fail_notice BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'notice failed'); END");
  await refuse(1, /notice failed/);
  db.exec("DROP TRIGGER fail_notice");

  const status = (await runCli(["relay", "status"], env)).stdout;
  assert.match(status, /failed send: message #1/);
  const attempts = daemon.bodies().length;
  const skipped = await skip(1);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(cursor().last_message_id, 1);
  assert.equal(cursor().last_error, null);
  assert.equal(cursor().failed_message_id, null);
  assert.equal(cursor().lease_expires, 0);
  assert.equal(notices().length, 1);
  const notice = notices()[0].body;
  assert.match(notice, /skipped message #1/i);
  assert.ok(notice.includes(SAFEHOUSE_ROOM));
  assert.ok(!notice.includes(daemon.socketPath));
  const noticeId = status.match(/notice id: +(safehouse:[a-f0-9]+ room=.+)/);
  assert.ok(noticeId && notice.includes(noticeId[1]), notice);
  assert.equal((await skip(2)).status, 1, "no failure on the next message");
  daemon.state.send = "ack";
  assert.equal(daemon.bodies().length, attempts, "skip itself sends nothing");
  assert.equal((await runCli(["relay"], env)).status, 0);
  const resumed = daemon.bodies().slice(attempts);
  assert.deepEqual(
    resumed.map((b) => b.split("\n")[0]),
    ["claude: later", `relay: ${notice}`],
  );
  assert.equal(notices().length, 1);
});

test("relay skip survives a legacy pass clearing the diagnostic after releasing its lease", async (t) => {
  const dir = freshRoom(t);
  seed(dir, []);
  const daemon = await mockSafehoused(t);
  const env = { SQUAD_DIR: dir, ...safehouseEnv(daemon.socketPath) };
  const target = `safehouse:${daemon.socketPath} room=${SAFEHOUSE_ROOM}`;
  const legacy = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => legacy.close());
  const cursor = () => legacy.prepare("SELECT * FROM relay_cursors WHERE target=?").get(target);

  // Squad 0.19.78 releases the lease for its empty pass before clearing the
  // diagnostic by target. Pause it at that boundary.
  const token = Date.now() + 60_000;
  legacy.prepare(
    "INSERT INTO relay_cursors (target, last_message_id, updated_at, lease_expires) VALUES (?, 0, NULL, ?)",
  ).run(target, token);
  legacy.prepare("UPDATE relay_cursors SET lease_expires=0 WHERE target=? AND lease_expires=?").run(target, token);

  seed(dir, ["too large"]);
  daemon.state.send = "reject";
  const pass = await runCli(["relay"], env);
  assert.equal(pass.status, 1);
  assert.match(cursor().last_error, /rejected message #1/);
  assert.equal(cursor().failed_message_id, 1);

  const cleared = legacy.prepare(
    "UPDATE relay_cursors SET last_error=NULL, last_error_at=NULL WHERE target=? AND last_error IS NOT NULL",
  ).run(target);
  assert.equal(cleared.changes, 1);
  assert.equal(cursor().last_error, null);
  assert.equal(cursor().last_message_id, 0);
  assert.equal(cursor().failed_message_id, 1);
  const status = await runCli(["relay", "status"], env);
  assert.equal(status.status, 0, status.stderr);

  const args = ["relay", "skip", target, "--message", "1"];
  const skipped = await runCli(args, env);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(status.stdout, /failed send: message #1/);
  assert.doesNotMatch(status.stdout, /last error: none/);
  assert.equal(cursor().last_message_id, 1);
  assert.equal(cursor().failed_message_id, null);
  assert.equal(cursor().lease_expires, 0);
  assert.equal((await runCli(args, env)).status, 1, "the same failure cannot be skipped twice");
  const notices = legacy.prepare("SELECT body FROM messages WHERE sender='relay' AND kind='system'").all();
  assert.deepEqual(notices.map((row) => row.body), [skipped.stdout.trim()]);
  assert.match(skipped.stdout, /Skipped message #1 for safehouse:/);
  assert.equal(daemon.bodies().length, 1, "skip never retries the send");
});

test("relay skip refuses a failure before the first Safehouse send is written", async (t) => {
  const dir = freshRoom(t);
  seed(dir, ["still waiting"]);
  const daemon = await mockSafehoused(t);
  daemon.state.duplicateListing = true;
  const env = { SQUAD_DIR: dir, ...safehouseEnv(daemon.socketPath) };
  const target = `safehouse:${daemon.socketPath} room=${SAFEHOUSE_ROOM}`;

  const pass = await runCli(["relay"], env);
  assert.equal(pass.status, 1);
  assert.match(pass.stdout, /could not write message #1/);
  assert.match(pass.stdout, /replied with id 2 where request none was expected/);
  assert.deepEqual(daemon.requests.map((req) => req.op), ["hello", "members", "list_rooms"]);

  const skipped = await runCli(["relay", "skip", target, "--message", "1"], env);
  assert.equal(skipped.status, 1, skipped.stdout);
  assert.match(skipped.stderr, /last pass did not fail sending message #1/);
  const db = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => db.close());
  const row = db.prepare("SELECT last_message_id, failed_message_id, last_error FROM relay_cursors").get();
  assert.equal(row.last_message_id, 0);
  assert.equal(row.failed_message_id, null);
  assert.match(row.last_error, /replied with id 2/);
  assert.deepEqual(db.prepare("SELECT body FROM messages").all().map((r) => r.body), ["still waiting"]);
});

test("relay skip accepts a failed system notice that repeated while the send was in flight", async (t) => {
  const dir = freshRoom(t);
  seed(dir, []);
  const db = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => db.close());
  const squad = new Squad(db, "claude");
  const body = "the same system notice";
  const original = squad.send(body, "system");
  db.prepare("UPDATE messages SET ts=? WHERE id=?").run("2000-01-01T00:00:00.000Z", original.id);
  const daemon = await mockSafehoused(t);
  daemon.state.send = "reject";
  daemon.state.onSend = () => squad.send(body, "system");
  const env = { SQUAD_DIR: dir, ...safehouseEnv(daemon.socketPath) };
  const target = `safehouse:${daemon.socketPath} room=${SAFEHOUSE_ROOM}`;

  const pass = await runCli(["relay"], env);
  assert.equal(pass.status, 1);
  assert.match(pass.stdout, /rejected message #1/);
  assert.equal(daemon.bodies().length, 1);
  assert.equal(db.prepare("SELECT occurrences FROM messages WHERE id=1").get().occurrences, 2);
  const status = await runCli(["relay", "status"], env);
  assert.match(status.stdout, /failed send: message #1/);
  const skipped = await runCli(["relay", "skip", target, "--message", "1"], env);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(db.prepare("SELECT last_message_id FROM relay_cursors").get().last_message_id, 1);
  assert.match(db.prepare("SELECT body FROM messages WHERE sender='relay'").get().body, /Skipped message #1/);
});

test("relay skip refuses a replacement imported with a failed message's ID", async (t) => {
  const dir = freshRoom(t);
  const source = freshRoom(t);
  seed(dir, ["original"]);
  seed(source, ["replacement"]);
  const daemon = await mockSafehoused(t);
  const env = { SQUAD_DIR: dir, ...safehouseEnv(daemon.socketPath) };
  const target = `safehouse:${daemon.socketPath} room=${SAFEHOUSE_ROOM}`;
  daemon.state.send = "reject";
  assert.equal((await runCli(["relay"], env)).status, 1);
  assert.match((await runCli(["relay", "status"], env)).stdout, /failed send: message #1/);

  const backup = join(source, "backup.db");
  assert.equal((await runCli(["export", backup], { SQUAD_DIR: source })).status, 0);
  assert.equal((await runCli(["clear"], env)).status, 0);
  assert.equal((await runCli(["import", backup], env)).status, 0);
  const skipped = await runCli(["relay", "skip", target, "--message", "1"], env);
  assert.equal(skipped.status, 1, skipped.stdout);
  assert.match(skipped.stderr, /last.*fail/i);
  assert.doesNotMatch((await runCli(["relay", "status"], env)).stdout, /failed send:/);
  const db = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT last_message_id FROM relay_cursors WHERE target=?").get(target).last_message_id, 0);
  assert.deepEqual(db.prepare("SELECT body FROM messages").all().map((r) => r.body), ["replacement"]);
  daemon.state.send = "ack";
  assert.equal((await runCli(["relay"], env)).status, 0);
  assert.deepEqual(daemon.bodies().map((b) => b.split("\n")[0]), ["claude: original", "claude: replacement"]);
});

test("relay forget respects file configuration and can retire a Safehouse target with relaying off", async (t) => {
  const dir = freshRoom(t);
  const daemon = await mockSafehoused(t);
  const env = { SQUAD_DIR: dir };
  seed(dir, ["one"]);
  const file = join(dir, "safehouse.json");
  writeFileSync(file, JSON.stringify({ socket: daemon.socketPath, room: SAFEHOUSE_ROOM }));
  assert.equal((await runCli(["relay"], env)).status, 0);
  const args = ["relay", "forget", `safehouse:${daemon.socketPath} room=${SAFEHOUSE_ROOM}`];
  assert.match((await runCli(args, env)).stderr, /configured/);
  renameSync(file, join(dir, "safehouse.disabled"));
  const retired = await runCli(args, env);
  assert.equal(retired.status, 0, retired.stderr);
  assert.match(retired.stdout, /held 0 message/);
  assert.doesNotMatch((await runCli(["relay", "status"], env)).stdout, /previously relayed/);
});

test("a missing safehouse daemon fails squad relay --once, and status keeps the reason and the lag", async (t) => {
  const dir = freshRoom(t);
  seed(dir, ["hello"]);
  const socket = missingSafehouseSocket(t);
  const env = { SQUAD_DIR: dir, ...safehouseEnv(socket) };

  const failed = await runCli(["relay", "--once"], env);
  assert.equal(failed.status, 1, "a failed pass exits non-zero");
  assert.match(failed.stdout, /unreachable: no safehouse daemon is listening there/);
  assert.ok(failed.stdout.includes(socket), "the socket that was tried is named");
  assert.match(failed.stdout, /cursor at #0/);

  const status = await runCli(["relay", "status"], env);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /last error: relay: safehouse .* unreachable: no safehouse daemon is listening there.*\(at \d{4}-/);
  assert.match(status.stdout, /lag: +1 unshipped/);
});

test("a malformed .squad/safehouse.json is reported with the file to fix", async (t) => {
  const dir = freshRoom(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "safehouse.json"), "{not json");
  const res = await runCli(["relay", "--once"], { SQUAD_DIR: dir });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /invalid safehouse config at .*safehouse\.json: not valid JSON/);
});

test("squad relay --follow ships the backlog and live messages to safehouse until SIGTERM", async (t) => {
  const dir = freshRoom(t);
  const daemon = await mockSafehoused(t);
  seed(dir, ["backlog"]);
  const child = spawn(process.execPath, [...NODE_FLAGS, entry, "relay", "--follow", "--interval", "0.1"], {
    cwd: repoRoot,
    env: envWith({ SQUAD_DIR: dir, ...safehouseEnv(daemon.socketPath) }),
  });
  let stdout = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stdout += c));
  const exited = new Promise((r) => child.on("close", (status, sig) => r({ status, sig })));
  t.after(() => child.kill("SIGKILL"));

  await waitFor(() => daemon.bodies().some((b) => b.startsWith("claude: backlog\n")), "the backlog to ship");
  seed(dir, ["live one"]);
  await waitFor(() => daemon.bodies().some((b) => b.startsWith("claude: live one\n")), "a new message to ship");

  child.kill("SIGTERM");
  const { status, sig } = await exited;
  assert.equal(sig, null, `exits on its own rather than dying to SIGTERM: ${stdout}`);
  assert.equal(status, 0, stdout);
  assert.match(stdout, /relay: stopped \(cursor at #2\)/);
  assert.equal(daemon.bodies().length, 2);
});

for (const entryPoint of ["CLI", "MCP"]) {
  test(`${entryPoint} protects both destinations during the first two-target backfill`, async (t) => {
    const dir = freshRoom(t);
    const daemon = await mockSafehoused(t);
    const bodies = Array.from({ length: 101 }, (_, i) => `message ${i + 1}`);
    seed(dir, bodies);
    const db = new DatabaseSync(join(dir, "squad.db"));
    t.after(() => db.close());
    const day = 86_400_000;
    db.prepare("UPDATE messages SET ts=?").run(new Date(Date.now() - 10 * day).toISOString());
    let pruned, cursors;
    const receiver = await mockOtlp(t, (count) => {
      if (count === 2) {
        cursors = db.prepare("SELECT last_message_id FROM relay_cursors ORDER BY target").all();
        pruned = pruneRoom(db, { olderThanMs: 3 * day });
      }
    });
    const env = { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: receiver.endpoint, ...safehouseEnv(daemon.socketPath) };
    if (entryPoint === "CLI") {
      const once = await runCli(["relay", "--once"], env);
      assert.equal(once.status, 0, once.stdout + once.stderr);
    } else {
      const call = await mcpClient(t, dir, env);
      const sent = await call("squad_send", { body: "trigger backfill" });
      assert.ok(!sent.isError, JSON.stringify(sent));
      await waitFor(() => daemon.bodies().some((b) => b.startsWith("claude: trigger backfill\n")), "MCP backfill");
    }
    assert.deepEqual(cursors.map((row) => row.last_message_id), [100, 0]);
    assert.equal(pruned.messages, 0);
    assert.deepEqual(daemon.bodies().slice(0, 101).map((b) => b.split("\n")[0]), bodies.map((b) => `claude: ${b}`));
  });
}

test("squad relay --once drains both targets, and status groups them by transport", async (t) => {
  const dir = freshRoom(t);
  const daemon = await mockSafehoused(t);
  const receiver = await mockOtlp(t);
  seed(dir, ["one"]);
  const env = { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: receiver.endpoint, ...safehouseEnv(daemon.socketPath) };

  const once = await runCli(["relay", "--once"], env);
  assert.equal(once.status, 0, once.stdout + once.stderr);
  assert.match(once.stdout, /shipped 1 message\(s\) to http:\/\/127\.0\.0\.1:\d+\/v1\/logs /);
  assert.match(once.stdout, /shipped 1 message\(s\) to safehouse:/);
  assert.deepEqual(receiver.bodies(), ["one"]);
  assert.equal(daemon.bodies().length, 1);

  const status = await runCli(["relay", "status"], env);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  const lines = status.stdout.split("\n");
  assert.equal(lines.filter((line) => line.includes("[prune floor]")).length, 2, "both cursors set the floor");
  const otlpAt = lines.indexOf("  transport:  otlp");
  const safehouseAt = lines.indexOf("  transport:  safehouse");
  assert.ok(otlpAt > 0 && safehouseAt > otlpAt, status.stdout);
  assert.ok(
    lines.slice(otlpAt, safehouseAt).some((l) => l.startsWith("  target:     http://")),
    "the otlp block names its endpoint",
  );
  assert.ok(
    lines.slice(safehouseAt).some((l) => l.startsWith("  target:     safehouse:")),
    "the safehouse block names its socket and room",
  );
});

test("relay status reads the prune floor, cursors and lag from one snapshot", async (t) => {
  const dir = freshRoom(t);
  seed(dir, ["one", "two", "three"]);
  const dbFile = join(dir, "squad.db");
  const active = "http://active.example/v1/logs";
  const retired = "http://retired.example/v1/logs";
  const db = new DatabaseSync(dbFile);
  t.after(() => db.close());
  db.prepare("INSERT INTO relay_cursors (target, last_message_id) VALUES (?, 1), (?, 2)").run(active, retired);

  // Commit a cursor advance on another WAL connection after the first read.
  const preload = join(dir, "advance-cursor.mjs");
  writeFileSync(preload, `
    import { DatabaseSync, StatementSync } from "node:sqlite";
    let advanced = false;
    for (const method of ["get", "all"]) {
      const read = StatementSync.prototype[method];
      StatementSync.prototype[method] = function (...args) {
        const result = read.apply(this, args);
        if (!advanced && /^SELECT.*FROM relay_cursors/i.test(this.sourceSQL)) {
          advanced = true;
          const writer = new DatabaseSync(${JSON.stringify(dbFile)});
          writer.prepare("UPDATE relay_cursors SET last_message_id=3 WHERE target=?").run(${JSON.stringify(active)});
          writer.close();
        }
        return result;
      };
    }
  `);
  const env = { SQUAD_DIR: dir, SQUAD_RELAY_ENDPOINT: active };
  const status = await runCli(["relay", "status"], { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preload)}` });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(db.prepare("SELECT last_message_id FROM relay_cursors WHERE target=?").get(active).last_message_id, 3);
  assert.match(status.stdout, new RegExp(`${escaped(active)}\\n  cursor: +message #1 .*\\[prune floor\\]\\n  lag: +2`));
  assert.match(status.stdout, new RegExp(`${escaped(retired)}\\n  cursor: +message #2 \\(never advanced\\)\\n  lag: +1`));

  const next = await runCli(["relay", "status"], env);
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, new RegExp(`${escaped(active)}\\n  cursor: +message #3 \\(never advanced\\)\\n  lag: +0`));
  assert.match(next.stdout, new RegExp(`${escaped(retired)}\\n  cursor: +message #2 .*\\[prune floor\\]\\n  lag: +1`));
});

test("a broken safehouse config does not stop the OTLP target", async (t) => {
  const dir = freshRoom(t);
  const receiver = await mockOtlp(t);
  const saved = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = saved;
  });
  const db = openDb();
  t.after(() => db.close());
  const squad = new Squad(db, "claude");
  const passes = [];
  const originalError = console.error;
  const warnings = [];
  console.error = (...args) => warnings.push(args.join(" "));
  try {
    squad.onMessageInserted = opportunisticRelay(db, {
      env: {
        SQUAD_RELAY_ENDPOINT: receiver.endpoint,
        SQUAD_RELAY_SAFEHOUSE_SOCKET: "relative.sock",
        SQUAD_RELAY_SAFEHOUSE_ROOM: SAFEHOUSE_ROOM,
      },
      onPass: (r) => passes.push(r),
    });
    squad.send("still reaches the collector");
    await waitFor(() => receiver.bodies().length === 1, "the OTLP pass");
    await waitFor(() => warnings.length === 1, "the one-time warning");
    assert.match(warnings[0], /absolute path/);
    assert.match(warnings[0], /safehouse relay disabled/);
    assert.deepEqual(
      passes.map((r) => r.status),
      ["ok"],
      "only the target whose config is usable runs",
    );
  } finally {
    console.error = originalError;
  }
});

test("a live MCP server relays squad_send to safehouse, and a missing daemon does not fail the tool call", async (t) => {
  const daemon = await mockSafehoused(t);
  const call = await mcpClient(t, freshRoom(t), safehouseEnv(daemon.socketPath));
  const sent = await call("squad_send", { body: "over the socket" });
  assert.ok(!sent.isError, JSON.stringify(sent));
  await waitFor(
    () => daemon.bodies().some((b) => b.startsWith("claude: over the socket\n")),
    "the opportunistic pass",
  );

  const deadCall = await mcpClient(t, freshRoom(t), safehouseEnv(missingSafehouseSocket(t)));
  const res = await deadCall("squad_send", { body: "nobody listening" });
  assert.ok(!res.isError, JSON.stringify(res));
  assert.match(res.content[0].text, /nobody listening/);
});

// --- Phase 3 (#433): inbound sync across MCP and CLI read paths -------------

for (const tool of ["squad_join", "squad_check"]) {
  test(`${tool} relays inbound Safehouse mail to OTLP without sending it back to Safehouse`, async (t) => {
    const daemon = await mockSafehoused(t);
    const receiver = await mockOtlp(t);
    const dir = freshRoom(t);
    const body = `inbound-only mail for ${tool}`;
    daemon.state.inbox.push({
      room_id: "!fleet:example.org",
      event_id: "$inbound-only",
      sender: "@alice:example.org",
      envelope: { v: 1, from: "alice", type: "chat", body },
    });
    const call = await mcpClient(t, dir, {
      ...safehouseEnv(daemon.socketPath),
      SQUAD_RELAY_ENDPOINT: receiver.endpoint,
    });

    const reply = await call(tool);
    assert.ok(!reply.isError, JSON.stringify(reply));
    const data = JSON.parse(reply.content[0].text);
    const imported = (tool === "squad_join" ? data.recent : data.messages).find((m) => m.body === body);
    assert.ok(imported, reply.content[0].text);

    // Wait for both relay cursors so the no-echo assertion runs after the Safehouse pass.
    const db = new DatabaseSync(join(dir, "squad.db"), { readOnly: true });
    try {
      const progressed = db.prepare("SELECT COUNT(*) AS n FROM relay_cursors WHERE last_message_id >= ?");
      await waitFor(() => progressed.get(imported.id).n === 2, "both relay passes", 2_000);
      assert.deepEqual(receiver.bodies(), [body]);
      assert.deepEqual(daemon.bodies(), []);
    } finally {
      db.close();
    }
  });
}

test("overlapping MCP joins on one connection report each requested persona", async (t) => {
  const daemon = await mockSafehoused(t);
  const call = await mcpClient(t, freshRoom(t), safehouseEnv(daemon.socketPath));
  let answerFirst;
  daemon.state.onCheck = (respond) => {
    answerFirst = respond;
    delete daemon.state.onCheck;
  };
  const first = call("squad_join", { persona: "claude-1" });
  await waitFor(() => answerFirst, "the first join's mailbox check");
  const second = call("squad_join", { persona: "claude-2" });
  await waitFor(() => daemon.requests.filter(r => r.op === "members").length === 2, "the second join's room lookup");
  answerFirst();

  const replies = await Promise.all([first, second]);
  assert.ok(replies.every(reply => !reply.isError), JSON.stringify(replies));
  assert.deepEqual(replies.map(reply => JSON.parse(reply.content[0].text).persona), ["claude-1", "claude-2"]);
});

for (const tool of ["squad_join", "squad_check"]) {
  test(`${tool} finishes in the room it synced when another call switches databases`, async (t) => {
    const daemon = await mockSafehoused(t);
    const dir = freshRoom(t);
    const call = await mcpClient(t, dir, safehouseEnv(daemon.socketPath));
    daemon.state.inbox.push({
      room_id: "!fleet:example.org", event_id: "$before-move", sender: "@alice:example.org",
      envelope: { v: 1, from: "alice", type: "chat", body: "mail for the original room" },
    });
    let resume;
    daemon.state.onCheck = (respond) => {
      resume = respond;
      delete daemon.state.onCheck;
    };
    const pending = call(tool);
    await waitFor(() => resume, "mailbox peek");
    renameSync(dir, join(dirname(dir), "original"));
    const added = await call("squad_goal_add", { body: "goal in the replacement room" });
    resume();
    assert.ok(!added.isError, JSON.stringify(added));
    const reply = await pending;
    assert.ok(!reply.isError, JSON.stringify(reply));
    const data = JSON.parse(reply.content[0].text);
    assert.equal(data.safehouse_warning, undefined);
    const messages = tool === "squad_join" ? data.recent : data.messages;
    assert.ok(messages.some(message => message.body === "mail for the original room"));
    if (tool === "squad_check") assert.equal(data.open_goals, 0);
  });
}

test("a long-polling squad_check syncs mail into the replacement room on its next poll", async (t) => {
  const daemon = await mockSafehoused(t);
  const dir = freshRoom(t);
  const call = await mcpClient(t, dir, safehouseEnv(daemon.socketPath));
  const pending = call("squad_check", { wait_seconds: 5 });
  await waitFor(() => daemon.requests.some(req => req.op === "check"), "the first mailbox poll");
  renameSync(dir, join(dirname(dir), "original"));
  daemon.state.inbox.push({
    room_id: "!fleet:example.org", event_id: "$after-move", sender: "@alice:example.org",
    envelope: { v: 1, from: "alice", type: "chat", body: "mail for the replacement" },
  });
  const reply = await pending;
  assert.ok(!reply.isError, JSON.stringify(reply));
  const data = JSON.parse(reply.content[0].text);
  assert.equal(data.safehouse_warning, undefined);
  assert.ok(data.messages.some(message => message.body === "mail for the replacement"));
  const db = new DatabaseSync(join(dir, "squad.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM safehouse_events WHERE remote_event_id = ?").get("$after-move").n, 1);
  } finally {
    db.close();
  }
});

test("live MCP squad_join and squad_check pull inbound safehouse envelopes, suppress echoes, and degrade when daemon is down", async (t) => {
  const daemon = await mockSafehoused(t);
  daemon.state.echoSends = true;
  daemon.state.inbox.push({
    room_id: "!fleet:example.org",
    event_id: "$join_in_1",
    sender: "@alice:example.org",
    envelope: { v: 1, from: "@alice:example.org", to: "*", type: "chat", body: "hello before join" },
  });

  const dir = freshRoom(t);
  const call = await mcpClient(t, dir, safehouseEnv(daemon.socketPath));

  const joined = await call("squad_join");
  assert.ok(!joined.isError, JSON.stringify(joined));
  const joinPayload = JSON.parse(joined.content[0].text);
  assert.equal(joinPayload.safehouse_warning, undefined);
  assert.ok(
    joinPayload.recent.some((m) => m.sender === "alice@example.org" && m.body === "hello before join"),
    JSON.stringify(joinPayload.recent),
  );

  // Send outbound via MCP; mock echoes it into inbox with the same event_id.
  const sent = await call("squad_send", { body: "outbound from claude" });
  assert.ok(!sent.isError, JSON.stringify(sent));
  await waitFor(
    () => daemon.bodies().some((b) => b.startsWith("claude: outbound from claude\n")),
    "outbound relay to echo",
  );
  // Queue a remote reply from a peer also named `claude` on another host, plus a duplicate.
  daemon.state.inbox.push(
    {
      room_id: "!fleet:example.org",
      event_id: "$check_in_1",
      sender: "@studio:example.org",
      envelope: { v: 1, from: "claude", to: "*", type: "chat", body: "remote peer reply" },
    },
    {
      room_id: "!fleet:example.org",
      event_id: "$check_in_1",
      sender: "@studio:example.org",
      envelope: { v: 1, from: "claude", to: "*", type: "chat", body: "remote peer reply" },
    },
  );

  const checked = await call("squad_check");
  assert.ok(!checked.isError, JSON.stringify(checked));
  const checkPayload = JSON.parse(checked.content[0].text);
  assert.equal(checkPayload.safehouse_warning, undefined);
  assert.equal(checkPayload.messages.length, 1, "outbound echo suppressed and duplicate event_id collapsed");
  assert.equal(checkPayload.messages[0].sender, "claude@studio:example.org");
  assert.equal(checkPayload.messages[0].body, "remote peer reply");

  // Long-poll squad_check wakes promptly when a remote message arrives mid-wait.
  setTimeout(() => {
    daemon.state.inbox.push({
      room_id: "!fleet:example.org",
      event_id: "$longpoll_in_1",
      sender: "@alice:example.org",
      envelope: { v: 1, from: "@alice:example.org", to: "*", type: "chat", body: "arrived during wait_seconds" },
    });
  }, 200);
  const longPolled = await call("squad_check", { wait_seconds: 5 });
  assert.ok(!longPolled.isError, JSON.stringify(longPolled));
  const lpPayload = JSON.parse(longPolled.content[0].text);
  assert.equal(lpPayload.messages.length, 1);
  assert.equal(lpPayload.messages[0].body, "arrived during wait_seconds");

  // Daemon-down degradation: squad_join and squad_check still succeed with a non-fatal warning.
  const deadDir = freshRoom(t);
  seed(deadDir, ["local message still readable"]);
  const deadCall = await mcpClient(t, deadDir, safehouseEnv(missingSafehouseSocket(t)));

  const deadJoin = await deadCall("squad_join");
  assert.ok(!deadJoin.isError, JSON.stringify(deadJoin));
  const deadJoinPayload = JSON.parse(deadJoin.content[0].text);
  assert.match(deadJoinPayload.safehouse_warning, /unreachable/);
  assert.ok(deadJoinPayload.recent.some((m) => m.body === "local message still readable"));

  const deadCheck = await deadCall("squad_check");
  assert.ok(!deadCheck.isError, JSON.stringify(deadCheck));
  const deadCheckPayload = JSON.parse(deadCheck.content[0].text);
  assert.match(deadCheckPayload.safehouse_warning, /unreachable/);
  assert.deepEqual(deadCheckPayload.messages, []);
});

test("MCP squad_check bounds slow pagination and returns committed messages", async (t) => {
  const daemon = await mockSafehoused(t);
  const call = await mcpClient(t, freshRoom(t), safehouseEnv(daemon.socketPath));
  daemon.state.checkPageSize = 1;
  daemon.state.checkDelay = 120;
  for (let i = 0; i < 20; i++) {
    daemon.state.inbox.push({
      room_id: "!fleet:example.org", event_id: `$slow${i}`, sender: "@alice:example.org",
      envelope: { v: 1, from: "alice", type: "chat", body: `slow page ${i}` },
    });
  }
  const start = performance.now();
  const checked = await call("squad_check", { wait_seconds: 1 });
  assert.ok(performance.now() - start < 1800, "pages exceeded the one-second wait");
  const first = JSON.parse(checked.content[0].text);
  assert.ok(first.messages.length > 0 && first.messages.length < 20);
  daemon.state.checkDelay = 0;
  const rest = JSON.parse((await call("squad_check")).content[0].text);
  const bodies = [...first.messages, ...rest.messages].map(m => m.body);
  assert.deepEqual(bodies, Array.from({ length: 20 }, (_, i) => `slow page ${i}`));
});

test("CLI squad read, squad wait, and squad join pull inbound safehouse envelopes and degrade with non-fatal warnings", async (t) => {
  const daemon = await mockSafehoused(t);
  const dir = freshRoom(t);
  const env = { SQUAD_DIR: dir, SQUAD_PERSONA: "claude", ...safehouseEnv(daemon.socketPath) };

  daemon.state.inbox.push({
    room_id: "!fleet:example.org",
    event_id: "$cli_read_1",
    sender: "@alice:example.org",
    envelope: { v: 1, from: "@alice:example.org", to: "*", type: "chat", body: "from element to squad read" },
  });

  const readRes = await runCli(["read"], env);
  assert.equal(readRes.status, 0, readRes.stdout + readRes.stderr);
  assert.equal(readRes.stderr, "");
  assert.match(readRes.stdout, /<alice@example\.org> from element to squad read/);

  // Re-delivering the same event_id on a second `squad read` inserts nothing new.
  daemon.state.inbox.push({
    room_id: "!fleet:example.org",
    event_id: "$cli_read_1",
    sender: "@alice:example.org",
    envelope: { v: 1, from: "@alice:example.org", to: "*", type: "chat", body: "from element to squad read" },
  });
  const readAgain = await runCli(["read"], env);
  assert.equal(readAgain.status, 0, readAgain.stdout + readAgain.stderr);
  assert.equal(readAgain.stdout.trim().split("\n").length, 1, "deduped across squad read invocations");

  // `squad wait` wakes on an inbound safehouse envelope.
  daemon.state.inbox.push({
    room_id: "!fleet:example.org",
    event_id: "$cli_wait_1",
    sender: "@studio:example.org",
    envelope: { v: 1, from: "claude", to: "*", type: "chat", body: "@claude please check" },
  });
  const waitRes = await runCli(["wait", "--max", "0", "--json"], env);
  assert.equal(waitRes.status, 0, waitRes.stdout + waitRes.stderr);
  const waitJson = JSON.parse(waitRes.stdout);
  assert.equal(waitJson.woke, true);
  assert.equal(waitJson.safehouse_warning, undefined);
  assert.ok(waitJson.messages.some((m) => m.sender === "claude@studio:example.org" && m.body === "@claude please check"));

  // `squad join --as` pulls inbound envelopes before printing catch-up.
  const joinDir = freshRoom(t);
  daemon.state.inbox.push({
    room_id: "!fleet:example.org",
    event_id: "$cli_join_1",
    sender: "@alice:example.org",
    envelope: { v: 1, from: "@alice:example.org", to: "*", type: "chat", body: "visible in cli join" },
  });
  const joinRes = await runCli(["join", "--as", "codex", "--json"], {
    SQUAD_DIR: joinDir,
    ...safehouseEnv(daemon.socketPath),
  });
  assert.equal(joinRes.status, 0, joinRes.stdout + joinRes.stderr);
  const joinJson = JSON.parse(joinRes.stdout);
  assert.equal(joinJson.safehouse_warning, undefined);
  assert.ok(joinJson.join.recent.some((m) => m.body === "visible in cli join"));

  // Daemon-down degradation: squad read and squad wait succeed with non-fatal warnings.
  const deadEnv = { SQUAD_DIR: dir, SQUAD_PERSONA: "claude", ...safehouseEnv(missingSafehouseSocket(t)) };
  const deadRead = await runCli(["read"], deadEnv);
  assert.equal(deadRead.status, 0, deadRead.stdout + deadRead.stderr);
  assert.match(deadRead.stderr, /warning:.*unreachable/);
  assert.match(deadRead.stdout, /from element to squad read/);

  const deadWait = await runCli(["wait", "--max", "0"], deadEnv);
  assert.ok([0, 2, 3].includes(deadWait.status), deadWait.stdout + deadWait.stderr);
  assert.match(deadWait.stdout, /warning:.*unreachable/);

  const deadWaitJson = await runCli(["wait", "--max", "0", "--json"], deadEnv);
  assert.ok([0, 2, 3].includes(deadWaitJson.status), deadWaitJson.stdout + deadWaitJson.stderr);
  assert.match(JSON.parse(deadWaitJson.stdout).safehouse_warning, /unreachable/);
});

test("CLI squad wait parks with a fractional millisecond budget when Safehouse is down", async (t) => {
  const result = await runCli(["wait", "--until-wake", "--park-minutes", ".01001", "--json"], {
    SQUAD_DIR: freshRoom(t),
    SQUAD_PERSONA: "claude",
    ...safehouseEnv(missingSafehouseSocket(t)),
  });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.exit, 3);
  assert.equal(data.next.kind, "park");
  assert.match(data.safehouse_warning, /unreachable/);
});
