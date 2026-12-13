import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createUnixServer } from "node:net";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

/** process.env minus every relay var and persona pin, plus `extra`. */
function envWith(extra) {
  const env = { ...process.env };
  for (const k of [...RELAY_VARS, "SQUAD_PERSONA", "SQUAD_SESSION_ID"]) delete env[k];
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

// --- argument parsing ------------------------------------------------------

test("squad relay argument parsing", () => {
  assert.deepEqual(parseRelayArgs([]), { mode: "once" });
  assert.deepEqual(parseRelayArgs(["--once"]), { mode: "once" });
  assert.deepEqual(parseRelayArgs(["--follow"]), { mode: "follow", intervalMs: 5000 });
  assert.deepEqual(parseRelayArgs(["--follow", "--interval", "0.5"]), { mode: "follow", intervalMs: 500 });
  assert.deepEqual(parseRelayArgs(["status"]), { mode: "status" });
  assert.deepEqual(parseRelayArgs(["--help"]), { mode: "help" });
  for (const bad of [
    ["--once", "--follow"],
    ["--follow", "--interval"],
    ["--follow", "--interval", "0"],
    ["--follow", "--interval", "-1"],
    ["--follow", "--interval", "soon"],
    ["status", "--verbose"],
    ["--bogus"],
    ["--interval", "5"],
  ])
    assert.throws(() => parseRelayArgs(bad), { message: RELAY_USAGE }, bad.join(" "));
});

test("help documents the relay command, every relay env var, and the safehouse config file", () => {
  assert.match(HELP, /squad relay \[--once\]/);
  assert.match(HELP, /squad relay --follow/);
  assert.match(HELP, /squad relay status/);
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
  db.close();
  db = openDb();
  const cols = db.prepare("PRAGMA table_info(relay_cursors)").all().map((c) => c.name);
  db.close();
  assert.ok(cols.includes("last_error") && cols.includes("last_error_at"), cols.join(","));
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
  const state = { send: "ack", error: "sending to room: M_UNKNOWN" };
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
          reply({ ok: true, user_id: "@safehoused:example.org" });
          continue;
        }
        if (req.op === "members") {
          reply({ ok: true, room_id: "!fleet:example.org", members: [] });
          continue;
        }
        if (req.op === "list_rooms") {
          reply({ ok: true, rooms: [{ room_id: "!fleet:example.org", encrypted: true }] });
          continue;
        }
        if (state.send === "reject") reply({ ok: false, error: state.error });
        else
          reply({
            ok: true,
            event_id: `$event_${requests.length}`,
            room_id: "!fleet:example.org",
            type: req.type,
          });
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
