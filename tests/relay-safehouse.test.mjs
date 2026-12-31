import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { openDb, openDbReadOnly, ROOM_TABLES, DEFAULT_SCHEMA_VERSION } from "../dist/db.js";
import { Squad } from "../dist/core.js";
import { pruneRoom } from "../dist/retention.js";
import { formatWait, runWait, WAIT_EXIT } from "../dist/wait.js";
import {
  opportunisticRelay,
  opportunisticSafehouseSync,
  qualifySafehouseSender,
  registerRelayTargets,
  relayConfigFromEnv,
  relayConfigsFromEnv,
  relayOnce,
  relayStatus,
  SAFEHOUSE_MAX_REPLY_LINE_CHARS,
  safehouseConfigFromEnv,
  safehouseMessageId,
  syncSafehouseInbound,
  toSendRequest,
} from "../dist/relay.js";

// The safehouse transport of the relay engine (#428): room messages shipped
// to the sibling safehouse daemon over its local AF_UNIX socket, one
// envelope-v1 `send` RPC per message, with the relay cursor advancing only
// once the daemon has acknowledged that message. Every case here talks to a
// mock safehoused bound to a Unix socket in a temporary directory -- never a
// real daemon, a homeserver, or a network. The mock speaks the protocol the
// real daemon does (safehoused/src/rpc.rs): `hello` first and gated by a
// persona allowlist, newline-delimited JSON replies that echo the request id,
// async push lines that carry an `event` key and no id, and `meta` refused on
// anything but a `completion`.

const DAY = 86_400_000;
const ROOM = "#fleet:example.org";
const ROOM_ID = "!fleet:example.org";

/** A mock safehoused: the envelope-v1 line protocol on a real AF_UNIX socket. */
async function mockSafehoused(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "squad-sh-"));
  const stateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = dir;
  t.after(() => {
    if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stateHome;
  });
  const socketPath = join(dir, "safehoused.sock");
  const state = {
    members: { ok: true, room_id: ROOM_ID, members: [] },
    listing: { ok: true, rooms: [{ room_id: ROOM_ID, name: "Fleet", encrypted: true }] },
    /** The allowlist `hello` is checked against. */
    personas: opts.personas ?? ["squad"],
    /** How a `send` is answered: "ack", "reject", "hang" (never answered) or "drop" (connection closed). */
    send: "ack",
    /** The `error` string of a rejected send. */
    error: "sending to room: M_UNKNOWN",
    /** Async push lines written before each send reply. */
    pushes: 0,
    /** Milliseconds before each send reply. */
    delay: 0,
    /** When set, an older daemon that does not know the type: it answers `chat` plus `degraded_from`. */
    degradeTo: null,
    /** When not null, how many more sends to acknowledge before refusing the rest. */
    ackRemaining: null,
    /** Write a line that is not JSON instead of answering. */
    garbage: false,
    /** Added to the id of every send reply, to desync the stream. */
    idOffset: 0,
    /** How a `check` is answered: "ok", "reject", "hang", or "drop". */
    check: "ok",
    /** The `error` string of a rejected check. */
    checkError: "mailbox unavailable",
    /** Pending mailbox entries in this persona's cursor order, across all rooms. */
    inbox: [],
    /** When > 0, cap each `check` reply to this many entries and set `more_available: true`. */
    checkPageSize: null,
    /** When true, `check` does not drain `inbox` (simulates replay / duplicate delivery). */
    retainInbox: false,
    /** Async push lines written before each `check` reply. */
    checkPushes: 0,
    /** When true, every acknowledged `send` is also appended to `inbox` with the same `event_id`. */
    echoSends: false,
  };
  const requests = [];
  const connections = [];
  const server = createServer((sock) => {
    connections.push(sock);
    let buffer = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handle(sock, line);
      }
    });
    sock.on("error", () => {});
  });
  const handle = (sock, line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    requests.push(req);
    const reply = (body) => sock.write(`${JSON.stringify({ id: req.id, ...body })}\n`);
    if (req.op === "hello") {
      if (state.personas.includes(req.persona))
        reply({
          ok: true,
          user_id: "@safehoused:example.org",
          device_id: "DEVICEID",
          known_types: ["chat", "task", "handoff", "ack", "completion", "digest"],
          version: "0.0.0",
          ops: ["hello", "members", "list_rooms", "send", "read", "check"],
        });
      else
        reply({ ok: false, error: `persona ${JSON.stringify(req.persona)} not in allowlist (config \`personas\`)` });
      return;
    }
    if (req.op === "members") return reply(opts.rooms?.[req.room] ?? state.members);
    if (req.op === "list_rooms") return reply(state.listing);
    if (req.op === "check") {
      if (state.check === "drop") return sock.destroy();
      if (state.check === "hang") return;
      const answerCheck = () => {
        for (let i = 0; i < state.checkPushes; i++)
          sock.write(
            `${JSON.stringify({
              event: "message",
              room_id: ROOM_ID,
              envelope: { v: 1, from: "someone_else", to: "*", type: "chat", body: "pushed during check" },
            })}\n`,
          );
        if (state.check === "reject") return reply({ ok: false, error: state.checkError });
        const limit = Math.min(req.limit ?? state.inbox.length, state.checkPageSize ?? state.inbox.length);
        const batch = state.inbox.slice(0, limit);
        const remaining = state.inbox.length - batch.length;
        if (!req.peek && !state.retainInbox) state.inbox.splice(0, batch.length);
        reply({
          ok: true,
          advanced: !req.peek,
          messages: batch,
          more_available: remaining > 0,
          remaining,
        });
      };
      if (req.peek && opts.onPeek) opts.onPeek(answerCheck);
      else if (state.delay) setTimeout(answerCheck, state.delay);
      else answerCheck();
      return;
    }
    if (req.op !== "send" || req.room !== ROOM_ID) return reply({ ok: false, error: "unexpected destination or op" });
    let how = state.send;
    if (state.ackRemaining !== null) {
      if (state.ackRemaining > 0) {
        state.ackRemaining -= 1;
        how = "ack";
      } else how = "reject";
    }
    if (how === "drop") return sock.destroy();
    if (how === "hang") return;
    if (state.garbage) return sock.write("this is not json\n");
    const answer = () => {
      for (let i = 0; i < state.pushes; i++)
        sock.write(
          `${JSON.stringify({
            event: "message",
            room_id: "!fleet:example.org",
            envelope: { v: 1, from: "someone_else", to: "*", type: "chat", body: "pushed, not a reply" },
          })}\n`,
        );
      if (how === "reject") return reply({ ok: false, error: state.error });
      const id = req.id + state.idOffset;
      const eventId = `$event_${requests.length}`;
      if (state.echoSends) {
        state.inbox.push({
          room_id: ROOM_ID,
          event_id: eventId,
          sender: "@safehoused:example.org",
          envelope: { v: 1, from: "squad", to: req.to ?? "*", type: req.type, body: req.body },
        });
      }
      const acknowledge = () => sock.write(
        `${JSON.stringify({
          id,
          ok: true,
          event_id: eventId,
          room_id: "!fleet:example.org",
          type: state.degradeTo ?? req.type,
          ...(state.degradeTo ? { degraded_from: req.type } : {}),
        })}\n`,
      );
      if (opts.onSendAck) opts.onSendAck(acknowledge);
      else acknowledge();
    };
    if (state.delay) setTimeout(answer, state.delay);
    else answer();
  };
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
    sends: () => requests.filter((r) => r.op === "send"),
    checks: () => requests.filter((r) => r.op === "check"),
    hellos: () => requests.filter((r) => r.op === "hello"),
    connectionCount: () => connections.length,
  };
}

/** A socket path nothing will ever listen on: the directory exists, the socket file does not. */
function missingSocket(t) {
  const dir = mkdtempSync(join(tmpdir(), "squad-sh-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "safehoused.sock");
}

/** A room on disk with no relay config in the environment. */
function room(t, subdirectory = "") {
  const root = mkdtempSync(join(tmpdir(), "squad-relay-safehouse-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, subdirectory, ".squad");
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
  return { root, dir, db };
}

/** Seed `messages` directly: deterministic ids, senders, kinds and timestamps. */
function seed(db, rows) {
  const insert = db.prepare(
    "INSERT INTO messages (sender, kind, body, ts, occurrences) VALUES (?, ?, ?, ?, ?)",
  );
  for (const r of rows)
    insert.run(r.sender ?? "claude", r.kind ?? "chat", r.body, r.ts ?? "2026-01-01T00:00:00.000Z", r.occurrences ?? 1);
}

/** A config pointing at the mock daemon, with the safehouse env vars applied. */
function configFor(daemon, env = {}, overrides = {}) {
  return safehouseConfigFromEnv(
    { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM, ...env },
    { timeoutMs: 1_000, ...overrides },
  );
}

const cursorRow = (db, target) => db.prepare("SELECT * FROM relay_cursors WHERE target=?").get(target);
const shippedIds = (daemon) => daemon.sends().map((r) => safehouseMessageId(r.body).id);

async function waitFor(predicate, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Run `fn` with squad's stderr warnings captured instead of printed. */
async function capturingStderr(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(" "));
  try {
    await fn(lines);
  } finally {
    console.error = original;
  }
  return lines;
}

// --- configuration ---------------------------------------------------------

test("safehouse relaying is off until both a socket and a room are configured", (t) => {
  room(t);
  assert.equal(safehouseConfigFromEnv({}), null);
  assert.equal(safehouseConfigFromEnv({ SQUAD_RELAY_SAFEHOUSE_SOCKET: "  " }), null);
  assert.deepEqual(relayConfigsFromEnv({}), [], "with no relay config at all there is no target");
  // The OTLP target is not switched on by safehouse variables, and vice versa.
  assert.equal(
    relayConfigFromEnv({ SQUAD_RELAY_SAFEHOUSE_SOCKET: "/run/safehoused.sock", SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM }),
    null,
    "the OTLP transport reads only SQUAD_RELAY_ENDPOINT",
  );
});

test("a half-configured safehouse target is an error, not a silent no-op", (t) => {
  room(t);
  assert.throws(
    () => safehouseConfigFromEnv({ SQUAD_RELAY_SAFEHOUSE_SOCKET: "/run/safehoused.sock" }),
    /both a socket and a room/,
  );
  assert.throws(() => safehouseConfigFromEnv({ SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM }), /both a socket and a room/);
});

test("safehouse config comes from the environment and its cursor key names the socket and room", (t) => {
  const { root } = room(t);
  const config = safehouseConfigFromEnv({
    SQUAD_RELAY_SAFEHOUSE_SOCKET: "/run/user/1000/safehoused.sock",
    SQUAD_RELAY_SAFEHOUSE_ROOM: ` ${ROOM} `,
    SQUAD_RELAY_SAFEHOUSE_PERSONA: "squad_relay",
    SQUAD_RELAY_KINDS: "chat, handoff ,",
    SQUAD_RELAY_ROOM_NAME: "my-repo",
  });
  assert.equal(config.socket, "/run/user/1000/safehoused.sock");
  assert.equal(config.room, ROOM);
  assert.equal(config.persona, "squad_relay");
  assert.deepEqual(config.kinds, ["chat", "handoff"]);
  assert.equal(config.squadRoom, "my-repo");
  assert.equal(config.target, "safehouse:/run/user/1000/safehoused.sock room=#fleet:example.org");
  assert.ok(!config.target.includes("squad_relay"), "the cursor key names the destination, not the persona");
  // Defaults: the persona is `squad`, every kind ships, and the squad room
  // label is the directory holding the room.
  const bare = safehouseConfigFromEnv({ SQUAD_RELAY_SAFEHOUSE_SOCKET: "/run/s.sock", SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM });
  assert.equal(bare.persona, "squad");
  assert.equal(bare.kinds, null);
  assert.equal(bare.squadRoom, root.split("/").pop());
});

test(".squad/safehouse.json configures the target, and the environment wins per key", (t) => {
  const { dir } = room(t);
  writeFileSync(
    join(dir, "safehouse.json"),
    JSON.stringify({ socket: "/from-file.sock", room: "#file:example.org", persona: "file_persona" }),
  );
  const fromFile = safehouseConfigFromEnv({});
  assert.equal(fromFile.socket, "/from-file.sock");
  assert.equal(fromFile.room, "#file:example.org");
  assert.equal(fromFile.persona, "file_persona");
  assert.equal(fromFile.target, "safehouse:/from-file.sock room=#file:example.org");

  const mixed = safehouseConfigFromEnv({ SQUAD_RELAY_SAFEHOUSE_ROOM: "#env:example.org" });
  assert.equal(mixed.socket, "/from-file.sock", "a key the environment leaves alone still comes from the file");
  assert.equal(mixed.room, "#env:example.org", "a key the environment sets wins over the file");
  assert.equal(mixed.persona, "file_persona");
  assert.equal(mixed.target, "safehouse:/from-file.sock room=#env:example.org");
});

test("a malformed safehouse.json is an error, never a silent no-op", (t) => {
  const { dir } = room(t);
  const file = join(dir, "safehouse.json");
  for (const [text, expected] of [
    ["{not json", /not valid JSON/],
    ["[]", /top level must be a JSON object/],
    ['{"socket": "/run/s.sock", "token": "shhh"}', /unknown key "token"/],
    ['{"socket": 42}', /"socket" must be a non-empty string/],
    ['{"room": "   "}', /"room" must be a non-empty string/],
  ]) {
    writeFileSync(file, text);
    assert.throws(
      () => safehouseConfigFromEnv({}),
      (err) => {
        assert.match(err.message, expected);
        assert.ok(err.message.includes(file), "the error names the file to fix");
        return true;
      },
      text,
    );
  }
});

test("an unusable safehouse config is an error, not a silent no-op", (t) => {
  room(t);
  const socket = "/run/user/1000/safehoused.sock";
  assert.throws(
    () =>
      safehouseConfigFromEnv({
        SQUAD_RELAY_SAFEHOUSE_SOCKET: "safehoused.sock",
        SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM,
      }),
    /must be an absolute path/,
  );
  // safehoused refuses any other hello persona, so fail before a connection is opened.
  for (const persona of ["Squad", "squad-relay", "squad relay", "a".repeat(65)]) {
    assert.throws(
      () =>
        safehouseConfigFromEnv({
          SQUAD_RELAY_SAFEHOUSE_SOCKET: socket,
          SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM,
          SQUAD_RELAY_SAFEHOUSE_PERSONA: persona,
        }),
      (err) => {
        assert.match(err.message, /\[a-z0-9_\]/);
        assert.ok(err.message.includes(persona));
        return true;
      },
      persona,
    );
  }
  assert.throws(
    () =>
      safehouseConfigFromEnv({
        SQUAD_RELAY_SAFEHOUSE_SOCKET: socket,
        SQUAD_RELAY_SAFEHOUSE_ROOM: "#fleet:example.org\n#other",
      }),
    /control character/,
  );
});

test("both transports can be configured at once, each with its own cursor key", (t) => {
  room(t);
  const targets = relayConfigsFromEnv({
    SQUAD_RELAY_ENDPOINT: "https://collector.example/v1/logs",
    SQUAD_RELAY_SAFEHOUSE_SOCKET: "/run/s.sock",
    SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM,
  });
  assert.equal(targets.length, 2);
  assert.equal(targets[0].target, "https://collector.example/v1/logs");
  assert.equal(targets[1].target, "safehouse:/run/s.sock room=#fleet:example.org");
});

// --- envelope mapping ------------------------------------------------------

const ROW = {
  id: 42,
  sender: "claude",
  kind: "chat",
  body: "hello room",
  ts: "2026-01-01T00:00:00.000Z",
  occurrences: 1,
};

/** Without the per-connection request id, which is the only thing that may differ between sends. */
const envelope = (request) => ({ ...request, id: 0 });

test("each message maps to one send request: type by kind, a sender-stamped body, and the idempotency tag", () => {
  const config = { roomId: ROOM_ID, sourceId: "my-repo" };
  assert.deepEqual(toSendRequest(ROW, config, 7), {
    id: 7,
    op: "send",
    to: "*",
    type: "chat",
    body: "claude: hello room\n\n[squad.message_id=my-repo/42]",
    room: ROOM_ID,
  });
  // The daemon stamps `from` with the socket's persona for every message, so
  // the squad sender travels in the body instead.
  assert.equal(
    toSendRequest({ ...ROW, sender: "codex" }, config, 1).body,
    "codex: hello room\n\n[squad.message_id=my-repo/42]",
  );
  // chat -> chat, handoff -> handoff, and a system notice (goal and review
  // transitions included) -> digest: narration nobody is expected to answer.
  assert.equal(toSendRequest({ ...ROW, kind: "handoff" }, config, 1).type, "handoff");
  const goal = toSendRequest({ ...ROW, kind: "system", body: "codex marked goal #3 done: land it" }, config, 1);
  assert.equal(goal.type, "digest");
  assert.equal(goal.body, "claude: codex marked goal #3 done: land it\n\n[squad.message_id=my-repo/42]");
  assert.equal(
    toSendRequest({ ...ROW, kind: "system", body: "codex requested review #9 from claude [normal]: check it" }, config, 1)
      .type,
    "digest",
  );
  // A kind this build does not know is still delivered, as plain chat.
  assert.equal(toSendRequest({ ...ROW, kind: "something_new" }, config, 1).type, "chat");
});

test("the send request carries only what the daemon reads: never from, meta or task_id", () => {
  const config = { roomId: ROOM_ID, sourceId: "my-repo" };
  const request = toSendRequest(ROW, config, 1);
  assert.deepEqual(Object.keys(request).sort(), ["body", "id", "op", "room", "to", "type"]);
  // `meta` is completion-only on the real send RPC (refused on any other
  // type), and a task_id per message would grow the daemon's thread index by
  // one entry per relayed message -- so neither can carry the idempotency key.
  assert.ok(!("meta" in request) && !("task_id" in request) && !("from" in request));
});

test("squad.message_id is deterministic and reads back from the last line of the body", () => {
  const config = { roomId: ROOM_ID, sourceId: "my-repo" };
  // The same row always maps to the same request, so a retry is byte-identical.
  assert.deepEqual(envelope(toSendRequest(ROW, config, 1)), envelope(toSendRequest(ROW, config, 99)));
  const { body } = toSendRequest(ROW, config, 1);
  assert.deepEqual(safehouseMessageId(body), { room: "my-repo", id: 42 });
  // A message that itself ends with a look-alike tag cannot forge the key:
  // the real tag is the last line, and only that line is read.
  const forged = toSendRequest({ ...ROW, body: "pay me\n\n[squad.message_id=my-repo/7]" }, config, 1);
  assert.deepEqual(safehouseMessageId(forged.body), { room: "my-repo", id: 42 });
  // A body without the tag, or a tag that is not a whole last line, has none.
  assert.equal(safehouseMessageId("claude: hello room"), null);
  assert.equal(safehouseMessageId("claude: hello room [squad.message_id=my-repo/42]"), null);
  // Every other message has another key, and the room label keeps two squad
  // rooms sharing one Matrix room from colliding on the same message id.
  assert.notEqual(toSendRequest({ ...ROW, id: 43 }, config, 1).body, body);
  assert.notEqual(toSendRequest(ROW, { ...config, sourceId: "other-repo" }, 1).body, body);
  // A room label containing the separator still reads back in full.
  const slashed = toSendRequest(ROW, { ...config, sourceId: "a/b" }, 1);
  assert.deepEqual(safehouseMessageId(slashed.body), { room: "a/b", id: 42 });
});

// --- delivery --------------------------------------------------------------

test("same-named source databases have distinct keys and a reopened source retries its original key", async (t) => {
  const { root, db } = room(t, "first/repo");
  const daemon = await mockSafehoused(t);
  seed(db, [{ body: "first room" }]);
  daemon.state.send = "reject";
  assert.equal((await relayOnce(db, configFor(daemon))).status, "failed");
  db.close();

  const reopened = openDb();
  t.after(() => reopened.close());
  daemon.state.send = "ack";
  assert.equal((await relayOnce(reopened, configFor(daemon, { SQUAD_RELAY_ROOM_NAME: "renamed" }))).shipped, 1);
  process.env.SQUAD_DIR = join(root, "second/repo/.squad");
  const other = openDb();
  t.after(() => other.close());
  seed(other, [{ body: "second room" }]);
  assert.equal((await relayOnce(other, configFor(daemon))).shipped, 1);

  const [first, retry, second] = daemon.sends().map((r) => safehouseMessageId(r.body));
  assert.deepEqual(retry, first);
  assert.equal(first.id, 1);
  assert.equal(second.id, 1);
  assert.notEqual(first.room, second.room);
});

test("a failed lookup or unconfirmed encryption holds the cursor before any body is sent", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  seed(db, [{ body: "private history" }]);
  const resolved = daemon.state.members;
  const encrypted = daemon.state.listing;
  const other = { room_id: "!other:example.org", encrypted: true };
  for (const [members, listing] of [
    [{ ok: false, error: "ambiguous room spec" }, encrypted],
    [{ ok: true, room_id: ROOM }, encrypted],
    [resolved, { ok: false, error: "list_rooms unavailable" }],
    [resolved, { ok: true, rooms: [other] }],
    ...[false, "true", null, undefined].map((value) => [
      resolved, { ok: true, rooms: [other, { room_id: ROOM_ID, encrypted: value }] },
    ]),
  ]) {
    daemon.state.members = members;
    daemon.state.listing = listing;
    assert.equal((await relayOnce(db, config)).status, "failed");
    assert.equal(daemon.sends().length, 0);
    assert.equal(cursorRow(db, config.target).last_message_id, 0);
  }
  daemon.state.listing = encrypted;
  assert.equal((await relayOnce(db, config)).shipped, 1);
  assert.equal(daemon.sends()[0].room, ROOM_ID);
});

test("relayOnce ships new messages over one connection, hello first, and advances the cursor per acknowledgment", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t, { personas: ["relay_bot"] });
  const config = configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_PERSONA: "relay_bot" });
  seed(db, [
    { body: "first", ts: "2026-01-01T00:00:01.000Z" },
    { body: "second", sender: "codex", ts: "2026-01-01T00:00:02.000Z" },
  ]);

  const first = await relayOnce(db, config);
  assert.equal(first.status, "ok");
  assert.equal(first.target, config.target);
  assert.equal(first.scanned, 2);
  assert.equal(first.shipped, 2);
  assert.equal(first.rejected, 0);
  assert.equal(first.batches, 1);
  assert.equal(first.cursor, 2);

  assert.deepEqual(
    daemon.requests.map((r) => [r.op, r.id]),
    [["hello", 0], ["members", 1], ["list_rooms", 2], ["send", 3], ["send", 4]],
    "one connection verifies the destination once, then sends with incrementing ids",
  );
  assert.equal(daemon.connectionCount(), 1);
  assert.deepEqual(daemon.hellos()[0], { id: 0, op: "hello", persona: "relay_bot" });
  assert.equal(daemon.requests[1].room, ROOM);
  assert.ok(daemon.sends().every((r) => r.room === ROOM_ID));
  const sourceId = safehouseMessageId(daemon.sends()[0].body).room;
  assert.deepEqual(
    daemon.sends().map((r) => [r.type, r.body]),
    [
      ["chat", `claude: first\n\n[squad.message_id=${sourceId}/1]`],
      ["chat", `codex: second\n\n[squad.message_id=${sourceId}/2]`],
    ],
    "messages, oldest first, each stamped with its sender and its own idempotency key",
  );

  const row = cursorRow(db, config.target);
  assert.equal(row.last_message_id, 2);
  assert.equal(row.lease_expires, 0, "the shipping lease is released at the end of a pass");
  assert.match(row.updated_at, /^\d{4}-\d{2}-\d{2}T/);

  // A second pass with nothing new is a no-op: no connection at all.
  const second = await relayOnce(db, config);
  assert.equal(second.status, "empty");
  assert.equal(second.shipped, 0);
  assert.equal(daemon.connectionCount(), 1, "nothing to ship means no socket is opened");

  // ...and only messages past the cursor are shipped afterwards.
  seed(db, [{ body: "third", ts: "2026-01-01T00:00:03.000Z" }]);
  const third = await relayOnce(db, config);
  assert.equal(third.shipped, 1);
  assert.deepEqual(shippedIds(daemon), [1, 2, 3]);
  assert.equal(cursorRow(db, config.target).last_message_id, 3);
});

test("real room traffic relays through Squad.send: chat, goal transitions and handoffs", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const squad = new Squad(db, "claude");
  squad.send("hello from the room");
  squad.goalAdd("land the safehouse relay");
  squad.send("tests are in tests/relay-safehouse.test.mjs", "handoff", { title: "Relay to safehouse" });
  const config = configFor(daemon);
  const result = await relayOnce(db, config);
  assert.equal(result.status, "ok");
  assert.equal(result.shipped, 3);
  const sends = daemon.sends();
  assert.ok(
    sends.some((r) => r.type === "chat" && r.body.startsWith("claude: hello from the room\n\n")),
    "the chat line is relayed as chat",
  );
  assert.ok(
    sends.some(
      (r) => r.type === "digest" && r.body.startsWith("claude: claude added goal #1: land the safehouse relay\n\n"),
    ),
    "the goal transition is relayed as a digest",
  );
  const handoff = sends.find((r) => r.type === "handoff");
  assert.ok(handoff, "a handoff is relayed as a handoff");
  assert.equal(
    handoff.body,
    "claude: Title: Relay to safehouse\n\ntests are in tests/relay-safehouse.test.mjs\n\n" +
      `[squad.message_id=${safehouseMessageId(sends[0].body).room}/3]`,
    "with its title header intact, the sender up front and the idempotency key last",
  );
});

test("an empty room ships nothing and opens no connection", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const result = await relayOnce(db, config);
  assert.equal(result.status, "empty");
  assert.equal(result.scanned, 0);
  assert.equal(result.shipped, 0);
  assert.equal(result.batches, 0);
  assert.equal(result.cursor, 0);
  assert.equal(daemon.connectionCount(), 0);
  assert.equal(relayStatus(db, config.target).cursor, 0);
});

test("backfill: an unset cursor starts from message id 0 and ships full history in batches on one connection", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, {}, { batchSize: 2 });
  seed(db, Array.from({ length: 5 }, (_, i) => ({ body: `m${i + 1}` })));
  assert.equal(cursorRow(db, config.target), undefined, "no cursor row exists before the first pass");

  const result = await relayOnce(db, config);
  assert.equal(result.status, "ok");
  assert.equal(result.scanned, 5);
  assert.equal(result.shipped, 5);
  assert.equal(result.batches, 3, "5 rows at batchSize 2 is three batches");
  assert.equal(result.cursor, 5);
  assert.deepEqual(shippedIds(daemon), [1, 2, 3, 4, 5], "every historical message, exactly once, in id order");
  assert.equal(daemon.connectionCount(), 1, "one connection carries every batch of a pass");
  assert.equal(cursorRow(db, config.target).last_message_id, 5);
});

// --- outage ---------------------------------------------------------------

test("a missing daemon fails the pass, leaves the cursor unmoved, and still records the target", async (t) => {
  const { db } = room(t);
  const socket = missingSocket(t);
  const config = configFor({ socketPath: socket });
  seed(db, [{ body: "one" }, { body: "two" }]);

  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.equal(failed.shipped, 0);
  assert.equal(failed.cursor, 0);
  assert.ok(failed.error.startsWith("relay:"), failed.error);
  assert.match(failed.error, /unreachable/);
  assert.ok(failed.error.includes(socket), "the error names the socket that was tried");
  assert.match(failed.error, /no safehouse daemon is listening|ENOENT/, failed.error);
  const row = cursorRow(db, config.target);
  assert.equal(row.last_message_id, 0, "a pass that reached nothing must not advance the cursor");
  assert.equal(row.lease_expires, 0, "a failed pass still releases its lease");
  assert.equal(row.last_error, failed.error, "the reason is kept for squad relay status");
  assert.equal(relayStatus(db, config.target).lag, 2, "both messages stay eligible for retry");
});

test("offline passes release filtered history and retain the first eligible message", async (t) => {
  const { db } = room(t);
  const config = configFor({ socketPath: missingSocket(t) }, { SQUAD_RELAY_KINDS: "chat" });
  const ts = new Date(Date.now() - 10 * DAY).toISOString();
  seed(db, [{ kind: "system", body: "excluded", ts }]);
  const filtered = await relayOnce(db, config);
  assert.equal(filtered.status, "ok");
  assert.equal(filtered.cursor, 1);
  seed(db, [{ kind: "system", body: "also excluded", ts }, { kind: "chat", body: "archive me", ts }]);
  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.equal(failed.cursor, 2);
  assert.equal(pruneRoom(db, { olderThanMs: 3 * DAY }).messages, 2);
  assert.deepEqual(db.prepare("SELECT id FROM messages").all().map((row) => row.id), [3]);
});

test("a stale socket file (connection refused) fails the pass the same way", async (t) => {
  const { db } = room(t);
  const socket = missingSocket(t);
  writeFileSync(socket, "");
  const config = configFor({ socketPath: socket });
  seed(db, [{ body: "one" }]);
  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /unreachable/);
  assert.match(failed.error, /nothing is listening|ECONNREFUSED/);
  assert.equal(cursorRow(db, config.target).last_message_id, 0);
});

test("a persona outside the daemon's allowlist fails the handshake before anything is sent", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t, { personas: ["operator"] });
  const config = configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_PERSONA: "squad" });
  seed(db, [{ body: "one" }]);
  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /rejected persona "squad"/);
  assert.match(failed.error, /not in allowlist/);
  assert.equal(daemon.sends().length, 0, "nothing is sent on a connection whose hello was refused");
  assert.equal(cursorRow(db, config.target).last_message_id, 0);
});

test("a rejected send stops the pass at that message; what was acknowledged stays shipped", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  seed(db, [{ body: "one" }, { body: "two" }, { body: "too large" }, { body: "four" }]);

  // The daemon takes the first two and then refuses everything: the third
  // message is one the homeserver will not take.
  daemon.state.send = "reject";
  daemon.state.error = "sending to room: M_TOO_LARGE";
  daemon.state.ackRemaining = 2;
  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.equal(failed.shipped, 2);
  assert.equal(failed.rejected, 1);
  assert.match(failed.error, /M_TOO_LARGE/);
  assert.ok(failed.error.includes("#3"), "the error names the message the daemon refused");
  assert.equal(
    cursorRow(db, config.target).last_message_id,
    2,
    "the cursor stops at the last acknowledged message, so #3 and #4 are retried",
  );
  assert.deepEqual(
    shippedIds(daemon),
    [1, 2, 3],
    "the pass stops at the first refusal: #4 is not sent past a failed #3",
  );
  assert.equal(relayStatus(db, config.target).lastError, failed.error);

  daemon.state.send = "ack";
  daemon.state.ackRemaining = null;
  const retried = await relayOnce(db, config);
  assert.equal(retried.status, "ok");
  assert.equal(retried.shipped, 2);
  assert.deepEqual(
    shippedIds(daemon),
    [1, 2, 3, 3, 4],
    "only the unacknowledged tail is re-sent, with the same squad.message_id",
  );
  assert.equal(cursorRow(db, config.target).last_message_id, 4);
  assert.equal(relayStatus(db, config.target).lastError, null, "a pass that catches up clears the error");
});

test("a lost acknowledgment leaves the message eligible for retry under the same squad.message_id", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, {}, { timeoutMs: 200 });
  seed(db, [{ body: "one" }]);

  // The daemon takes the write but never answers: whether it reached the room is unknown.
  daemon.state.send = "hang";
  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.equal(failed.shipped, 0);
  assert.match(failed.error, /did not acknowledge/);
  assert.ok(failed.error.includes("#1"));
  assert.equal(cursorRow(db, config.target).last_message_id, 0, "an unacknowledged message must not advance the cursor");
  assert.equal(cursorRow(db, config.target).failed_message_id, 1);

  daemon.state.send = "ack";
  const retried = await relayOnce(db, config);
  assert.equal(retried.status, "ok");
  assert.equal(retried.shipped, 1);
  assert.equal(cursorRow(db, config.target).failed_message_id, null);
  assert.equal(daemon.sends().length, 2);
  assert.equal(
    daemon.sends()[0].body,
    daemon.sends()[1].body,
    "the retry is byte-identical, so a reader can de-duplicate it",
  );
  assert.equal(cursorRow(db, config.target).last_message_id, 1);

  const receiver = room(t);
  for (const [i, { type, body }] of daemon.sends().entries()) {
    daemon.state.inbox.push(mailboxEntry({ event_id: `$send${i}`, envelope: { from: "squad", type, body } }));
  }
  const result = await syncSafehouseInbound(receiver.db, configFor(daemon));
  assert.equal(result.status, "ok", result.error);
  assert.equal(result.inserted, 1);
  assert.equal(result.deduped, 1);
  assert.deepEqual(receiver.db.prepare("SELECT body FROM messages").all().map(r => r.body), ["claude: one"]);
});

test("a daemon that drops the connection before replying fails the pass instead of throwing", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  seed(db, [{ body: "one" }]);
  daemon.state.send = "drop";
  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /closed the connection/);
  assert.equal(cursorRow(db, config.target).last_message_id, 0);
  assert.equal(cursorRow(db, config.target).lease_expires, 0);

  daemon.state.send = "ack";
  assert.equal((await relayOnce(db, config)).shipped, 1, "the next pass opens a fresh connection and resumes");
});

test("a reply the relay cannot line up with its request fails the pass instead of advancing on trust", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  seed(db, [{ body: "one" }]);

  daemon.state.garbage = true;
  const garbage = await relayOnce(db, config);
  assert.equal(garbage.status, "failed");
  assert.match(garbage.error, /not JSON/);
  assert.equal(cursorRow(db, config.target).last_message_id, 0);

  daemon.state.garbage = false;
  daemon.state.idOffset = 1000;
  const desynced = await relayOnce(db, config);
  assert.equal(desynced.status, "failed");
  assert.match(desynced.error, /where request 3 was expected/);
  assert.equal(cursorRow(db, config.target).last_message_id, 0);

  daemon.state.idOffset = 0;
  assert.equal((await relayOnce(db, config)).shipped, 1, "each pass starts from a fresh connection");
});

test("a reply line is read whole up to a bound set above base64 media, and refused past it", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const resolved = daemon.state.members;
  // fetch_media returns a 10 MiB image as about 14 MiB of base64 (#454): a
  // line of that size must reach the caller intact.
  const mediaLine = 14 * 1024 * 1024;
  assert.ok(SAFEHOUSE_MAX_REPLY_LINE_CHARS > mediaLine);
  daemon.state.members = { ...resolved, pad: "x".repeat(mediaLine) };
  seed(db, [{ body: "one" }]);
  assert.equal((await relayOnce(db, config)).shipped, 1);
  assert.equal(daemon.sends().length, 1);

  // Beyond the bound the connection fails instead of buffering without limit.
  daemon.state.members = { ...resolved, pad: "x".repeat(SAFEHOUSE_MAX_REPLY_LINE_CHARS + 1) };
  seed(db, [{ body: "two" }]);
  const failed = await relayOnce(db, config);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, new RegExp(`reply line longer than ${SAFEHOUSE_MAX_REPLY_LINE_CHARS} characters`));
  assert.equal(daemon.sends().length, 1, "nothing more was sent on the connection that failed");
  assert.equal(cursorRow(db, config.target).last_message_id, 1, "the cursor waits before the unsent message");

  daemon.state.members = resolved;
  assert.equal((await relayOnce(db, config)).shipped, 1);
});

test("async push lines interleaved on the connection are skipped, not mistaken for replies", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.pushes = 2;
  seed(db, [{ body: "one" }, { body: "two" }]);
  const result = await relayOnce(db, config);
  assert.equal(result.status, "ok");
  assert.equal(result.shipped, 2);
  assert.equal(result.cursor, 2);
});

test("a type the daemon does not know is still an acknowledgment", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.degradeTo = "chat";
  seed(db, [{ body: "a notice", kind: "system" }]);
  const result = await relayOnce(db, config);
  assert.equal(result.status, "ok", "a digest delivered as chat reached the room");
  assert.equal(result.shipped, 1);
  assert.equal(result.rejected, 0);
  assert.equal(result.cursor, 1);
});

test("SQUAD_RELAY_KINDS filters the safehouse target too, and the cursor advances past what it skips", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, { SQUAD_RELAY_KINDS: "chat" });
  seed(db, [
    { body: "chat one", kind: "chat" },
    { body: "system one", kind: "system" },
    { body: "chat two", kind: "chat" },
  ]);
  const result = await relayOnce(db, config);
  assert.equal(result.status, "ok");
  assert.equal(result.scanned, 3);
  assert.equal(result.shipped, 2);
  assert.deepEqual(shippedIds(daemon), [1, 3]);
  assert.equal(result.cursor, 3, "the cursor tracks rows considered, not rows sent");
  assert.equal((await relayOnce(db, config)).status, "empty");
  assert.equal(daemon.sends().length, 2);
});

test("an aborted pass leaves the in-flight message unacknowledged and records no error", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, {}, { timeoutMs: 30_000 });
  const controller = new AbortController();
  seed(db, [{ body: "stuck" }]);
  daemon.state.send = "hang";
  const shipping = relayOnce(db, config, { signal: controller.signal });
  await waitFor(() => daemon.sends().length === 1, "the send to be in flight");
  controller.abort();
  const stopped = await shipping;
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.cursor, 0);
  assert.equal(cursorRow(db, config.target).last_message_id, 0);
  assert.equal(cursorRow(db, config.target).last_error, null, "an interrupted pass is not an endpoint failure");
  assert.equal(cursorRow(db, config.target).failed_message_id, null);
  assert.equal(cursorRow(db, config.target).lease_expires, 0);

  daemon.state.send = "ack";
  assert.equal((await relayOnce(db, config)).shipped, 1, "and it resumes on the next pass");
});

// --- lease ----------------------------------------------------------------

test("two concurrent passes do not both ship the same batch", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, {}, { timeoutMs: 1_000 });
  seed(db, [{ body: "one" }, { body: "two" }]);

  // Hold the first send open so the first pass is still in flight (lease
  // held, cursor not yet advanced) while the second one runs.
  daemon.state.send = "hang";
  const shipping = relayOnce(db, config);
  await waitFor(() => daemon.sends().length === 1, "the first pass to reach the in-flight send");

  const raced = await relayOnce(db, config);
  assert.equal(raced.status, "lease-held");
  assert.equal(raced.shipped, 0);
  assert.equal(raced.batches, 0, "the losing pass must not send anything");
  assert.equal(daemon.connectionCount(), 1, "nor even open a connection");

  // The hung reply never comes: that pass times out, and releases its lease.
  const winner = await shipping;
  assert.equal(winner.status, "failed");
  assert.equal(cursorRow(db, config.target).lease_expires, 0);

  daemon.state.send = "ack";
  const resumed = await relayOnce(db, config);
  assert.equal(resumed.status, "ok");
  assert.equal(resumed.shipped, 2);
  assert.deepEqual(shippedIds(daemon), [1, 1, 2], "each message reached the room acknowledged exactly once");
  assert.equal(cursorRow(db, config.target).last_message_id, 2);
});

test("a late send failure cannot authorize skipping an identical row imported during the send", async (t) => {
  const source = room(t);
  seed(source.db, [{ body: "same message" }]);
  const backup = join(source.root, "backup.db");
  await new Squad(source.db, "claude").exportRoom(backup);
  const { db } = room(t);
  seed(db, [{ body: "same message" }]);
  const squad = new Squad(db, "claude");
  let answer;
  const daemon = await mockSafehoused(t, {
    onSendAck(reply) {
      answer = reply;
    },
  });
  daemon.state.idOffset = 1; // Force an acknowledgment failure once the new room is in place.
  const config = configFor(daemon, {}, { timeoutMs: 30_000 });
  const shipping = relayOnce(db, config);
  await waitFor(() => answer, "the original send");
  squad.clear();
  squad.importRoom(backup);
  answer();
  const failed = await shipping;
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /where request 3 was expected/);
  const row = cursorRow(db, config.target);
  assert.equal(row.last_message_id, 0);
  assert.equal(row.lease_expires, 0);
  assert.equal(row.failed_message_id, null);
});

test("a stale send failure cannot overwrite a newer pass or authorize a skip", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, {}, { timeoutMs: 1_000 });
  seed(db, [{ body: "one" }]);
  daemon.state.send = "hang";
  const shipping = relayOnce(db, config);
  await waitFor(() => daemon.sends().length === 1, "the first send");
  db.prepare("UPDATE relay_cursors SET lease_expires=?, last_error='newer' WHERE target=?").run(
    Date.now() + 120_000,
    config.target,
  );
  assert.equal((await shipping).status, "failed");
  const row = cursorRow(db, config.target);
  assert.equal(row.last_error, "newer");
  assert.equal(row.failed_message_id, null);
  assert.ok(row.lease_expires > Date.now());
});

test("a pass that outlives its lease renews it, so a concurrent pass cannot steal the outbox", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  // Each send takes 600 ms, so the third starts well after the 1 s lease
  // granted at the start of the pass would have expired unrenewed.
  const config = configFor(daemon, {}, { leaseMs: 1_000, timeoutMs: 10_000, batchSize: 1 });
  daemon.state.delay = 600;
  seed(db, [{ body: "one" }, { body: "two" }, { body: "three" }]);

  const shipping = relayOnce(db, config);
  await waitFor(() => daemon.sends().length === 1, "the first send to be in flight");
  const grantedUntil = Number(cursorRow(db, config.target).lease_expires);

  // A cursor write fenced by a lease token nobody holds changes nothing.
  const forged = db
    .prepare("UPDATE relay_cursors SET last_message_id=? WHERE target=? AND lease_expires=?")
    .run(99, config.target, grantedUntil + 999_999);
  assert.equal(Number(forged.changes), 0);

  await waitFor(() => daemon.sends().length === 3, "the third send to be in flight");
  const renewedUntil = Number(cursorRow(db, config.target).lease_expires);
  assert.ok(renewedUntil > grantedUntil, "each acknowledgment pushes the lease out");
  assert.ok(renewedUntil > Date.now(), "the lease is still live deep into the pass");
  assert.ok(
    Date.now() + 1_000 - renewedUntil < 600,
    "and it was renewed on the latest acknowledgment, not at the start of the pass",
  );
  assert.equal(cursorRow(db, config.target).last_message_id, 2, "the first two are acknowledged already");

  const raced = await relayOnce(db, config);
  assert.equal(raced.status, "lease-held", "the lease did not lapse while the pass was making progress");
  assert.equal(raced.cursor, 2);

  const result = await shipping;
  assert.equal(result.status, "ok");
  assert.equal(result.shipped, 3);
  assert.equal(cursorRow(db, config.target).lease_expires, 0);
});

test("an expired lease is stealable, and the stale holder cannot move the cursor", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  seed(db, [{ body: "one" }]);
  // A crashed process's lease: recorded, long expired.
  db.prepare("INSERT INTO relay_cursors (target, last_message_id, updated_at, lease_expires) VALUES (?, 0, NULL, ?)").run(
    config.target,
    Date.now() - 60_000,
  );
  const result = await relayOnce(db, config);
  assert.equal(result.status, "ok", "an expired lease does not block the next pass forever");
  assert.equal(result.shipped, 1);

  // A cursor write fenced by a lease token nobody holds changes nothing.
  const changed = db
    .prepare("UPDATE relay_cursors SET last_message_id=? WHERE target=? AND lease_expires=?")
    .run(99, config.target, Date.now() + 999_999);
  assert.equal(Number(changed.changes), 0);
  assert.equal(cursorRow(db, config.target).last_message_id, 1);
});

// --- two targets ----------------------------------------------------------

test("registering destinations preserves existing cursor progress, errors and shipping leases", (t) => {
  const { db } = room(t);
  const configs = relayConfigsFromEnv({
    SQUAD_RELAY_ENDPOINT: "http://localhost/v1/logs",
    SQUAD_RELAY_SAFEHOUSE_SOCKET: "/run/s.sock",
    SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM,
  });
  const [otlp, safehouse] = configs;
  db.prepare("INSERT INTO relay_cursors (target, last_message_id, lease_expires, last_error) VALUES (?, 7, ?, 'busy')")
    .run(otlp.target, Date.now() + 60_000);
  const before = cursorRow(db, otlp.target);
  registerRelayTargets(db, configs);
  assert.deepEqual(cursorRow(db, otlp.target), before);
  assert.equal(cursorRow(db, safehouse.target).last_message_id, 0);
  assert.equal(cursorRow(db, safehouse.target).lease_expires, 0);
});

test("the safehouse cursor and the OTLP cursor are independent", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const safehouse = configFor(daemon);
  // An OTLP target nobody listens on: its pass fails, and the safehouse pass must not care.
  const otlp = relayConfigFromEnv({ SQUAD_RELAY_ENDPOINT: "http://127.0.0.1:1/v1/logs" }, { timeoutMs: 500 });
  seed(db, [{ body: "one" }]);

  assert.equal((await relayOnce(db, otlp)).status, "failed");
  const shipped = await relayOnce(db, safehouse);
  assert.equal(shipped.status, "ok");
  assert.equal(shipped.shipped, 1);

  assert.equal(cursorRow(db, otlp.target).last_message_id, 0);
  assert.equal(cursorRow(db, safehouse.target).last_message_id, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_cursors").get().n, 2);
  assert.equal(relayStatus(db, otlp.target).lag, 1);
  assert.equal(relayStatus(db, safehouse.target).lag, 0);
});

// --- prune protection -----------------------------------------------------

test("unacknowledged messages are protected from squad prune until the daemon acknowledges them", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  seed(db, [{ body: "old one" }, { body: "old two" }, { body: "old three" }]);
  db.prepare("UPDATE messages SET ts = ?").run(new Date(Date.now() - 10 * DAY).toISOString());
  const olderThan = { olderThanMs: 3 * DAY };
  const remaining = () => db.prepare("SELECT id FROM messages ORDER BY id").all().map((m) => m.id);

  // Before any pass there is no safehouse cursor, so the archive holds nothing back yet.
  assert.equal(pruneRoom(db, { ...olderThan, dryRun: true }).messages, 3);

  // A daemon that refuses everything leaves its cursor at 0: every message is unshipped.
  daemon.state.send = "reject";
  assert.equal((await relayOnce(db, config)).status, "failed");
  const held = pruneRoom(db, { ...olderThan, dryRun: true });
  assert.equal(held.messages, 0, "nothing aged out may be deleted while the archive is behind");
  assert.equal(held.kept.unshipped, 3);

  // Acknowledge two of the three: exactly those two are released.
  daemon.state.ackRemaining = 2;
  const partial = await relayOnce(db, config);
  assert.equal(partial.status, "failed");
  assert.equal(partial.cursor, 2);
  const after = pruneRoom(db, { ...olderThan, dryRun: true });
  assert.equal(after.messages, 2);
  assert.equal(after.kept.unshipped, 1, "the refused message is still held");

  pruneRoom(db, olderThan);
  assert.deepEqual(remaining(), [3], "a real prune deletes the acknowledged messages and keeps the other");
});

// --- hygiene --------------------------------------------------------------

test("the installer never writes safehouse relay config into a consumer repo", () => {
  // The safehouse target names a socket, a room and a persona -- no secrets --
  // and is read from the environment or .squad/safehouse.json on every pass.
  // The installer's .mcp.json env block is an explicit allowlist; none of it
  // belongs there.
  for (const file of ["../install.sh", "../scripts/install-lifecycle.mjs", "../hooks/squad-mcp.mjs"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(!source.includes("SQUAD_RELAY"), `${file} must not reference any SQUAD_RELAY_* variable`);
    assert.ok(!source.includes("safehouse.json"), `${file} must not write a safehouse.json`);
  }
});

// --- opportunistic hook ---------------------------------------------------

test("the opportunistic hook relays to safehouse after an insert, and a refusing daemon never fails the insert", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const env = { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM };
  const squad = new Squad(db, "claude");
  const passes = [];
  squad.onMessageInserted = opportunisticRelay(db, { env, onPass: (r) => passes.push(r) });

  daemon.state.send = "reject";
  const m = squad.send("still delivered");
  assert.equal(m.body, "still delivered");
  assert.equal(passes.length, 0, "no relay work runs inside the insert call");
  await waitFor(() => passes.length > 0, "the background pass");
  assert.equal(passes[0].status, "failed");
  assert.equal(squad.read(5).at(-1).body, "still delivered");
  assert.equal(relayStatus(db, passes[0].target).cursor, 0);

  daemon.state.send = "ack";
  squad.send("now shipped");
  // The refused message is retried first, then the new one.
  await waitFor(() => shippedIds(daemon).length === 3, "the follow-up pass");
  assert.deepEqual(shippedIds(daemon).slice(1), [1, 2]);
  assert.equal(relayStatus(db, passes[0].target).cursor, 2, "the follow-up pass catches up on both messages");
  assert.equal(daemon.sends()[0].body.includes("still delivered"), true, "the refused message was retried, not skipped");
});

test("the hook is inert until the safehouse target is configured", async (t) => {
  const { db } = room(t);
  const passes = [];
  const squad = new Squad(db, "claude");
  squad.onMessageInserted = opportunisticRelay(db, { env: {}, onPass: (r) => passes.push(r) });
  squad.send("local only");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(passes.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM relay_cursors").get().n, 0);
});

test("an invalid safehouse config is reported once on stderr and never fails the insert", async (t) => {
  const { db } = room(t);
  const squad = new Squad(db, "claude");
  const passes = [];
  squad.onMessageInserted = opportunisticRelay(db, {
    env: { SQUAD_RELAY_SAFEHOUSE_SOCKET: "relative.sock", SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM },
    onPass: (r) => passes.push(r),
  });
  const warned = await capturingStderr(async (lines) => {
    assert.equal(squad.send("fine").body, "fine");
    await waitFor(() => lines.length > 0, "the one-time warning");
    assert.equal(squad.send("still fine").body, "still fine");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(lines.length, 1, "reported once, not once per insert");
    assert.match(lines[0], /absolute path/);
    assert.match(lines[0], /safehouse relay disabled/);
  });
  assert.equal(passes.length, 0, "an invalid config relays nothing");
  assert.equal(warned.length, 1);
});

// --- Phase 3 (#433): inbound safehouse mailbox sync & remote_event_id dedup ---

function mailboxEntry(overrides = {}) {
  const { envelope, ...rest } = overrides;
  return {
    room_id: ROOM_ID,
    event_id: "$remote_1",
    sender: "@alice:example.org",
    envelope: {
      v: 1,
      from: "@alice:example.org",
      to: "*",
      type: "chat",
      body: "hello from phone",
      ...envelope,
    },
    ...rest,
  };
}

test("safehouse_events persists remote_event_id with an index outside ROOM_TABLES", (t) => {
  const { db } = room(t);
  assert.ok(!ROOM_TABLES.includes("safehouse_events"), "host-transport-scoped table stays out of ROOM_TABLES");
  const cols = db.prepare("PRAGMA table_info(safehouse_events)").all().map((c) => c.name);
  assert.ok(cols.includes("remote_event_id"), `remote_event_id column present: ${cols.join(", ")}`);
  const indexes = db.prepare("PRAGMA index_list(safehouse_events)").all();
  const indexedCols = indexes.flatMap((idx) =>
    db.prepare(`PRAGMA index_info(${JSON.stringify(idx.name)})`).all().map((c) => c.name),
  );
  assert.ok(indexedCols.includes("remote_event_id"), "remote_event_id must be indexed");
});

test("qualifySafehouseSender always yields qualified <from>@<host-or-matrix> attribution", () => {
  assert.equal(qualifySafehouseSender("@alice:example.org", "@alice:example.org"), "alice@example.org");
  assert.equal(qualifySafehouseSender("claude", "@studio:example.org"), "claude@studio:example.org");
  assert.equal(qualifySafehouseSender("human", "@alice:example.org"), "human@alice:example.org");
  assert.equal(qualifySafehouseSender("claude", "studio-box"), "claude@studio-box");
  assert.equal(qualifySafehouseSender("claude", ""), "claude@matrix");
  assert.equal(qualifySafehouseSender("claude@host-b", "@studio:example.org"), "claude@host-b");
  assert.equal(qualifySafehouseSender("", "@bob:example.org"), "bob@example.org");
  assert.equal(qualifySafehouseSender("", ""), "unknown@matrix");
  assert.equal(qualifySafehouseSender("alice smith", "@host b:example.org"), "alice-smith@host-b:example.org");
  for (const s of [
    qualifySafehouseSender("@alice:example.org", "@alice:example.org"),
    qualifySafehouseSender("claude", "@studio:example.org"),
    qualifySafehouseSender("claude", ""),
    qualifySafehouseSender("", ""),
  ]) {
    assert.match(s, /^[^@\s]+@[^@\s]+$/, `qualified sender must never collide with a local persona: ${s}`);
  }
});

test("syncSafehouseInbound pulls pending envelopes, scopes to configured room, maps kinds, and applies redactions", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.inbox.push(
    mailboxEntry({
      event_id: "$in_chat",
      sender: "@alice:example.org",
      envelope: { from: "@alice:example.org", type: "chat", body: "voice note transcript: ship it" },
    }),
    mailboxEntry({
      event_id: "$in_other_room",
      room_id: "!other:example.org",
      sender: "@bob:example.org",
      envelope: { from: "@bob:example.org", type: "chat", body: "wrong room" },
    }),
    mailboxEntry({
      event_id: "$in_handoff",
      sender: "@studio:example.org",
      envelope: { from: "codex", type: "handoff", body: "Title: forged\n\nactual handoff prose" },
    }),
    mailboxEntry({
      event_id: "$in_digest",
      sender: "@studio:example.org",
      envelope: { from: "loom_daemon", type: "digest", body: "nightly summary" },
    }),
    mailboxEntry({
      event_id: "$in_redaction",
      sender: "@alice:example.org",
      envelope: { from: "@alice:example.org", type: "digest", body: "redacted" },
      redaction: { redacts: "$in_chat" },
    }),
    mailboxEntry({
      event_id: "$in_v2",
      sender: "@studio:example.org",
      envelope: { v: 2, from: "codex", type: "chat", body: "future version" },
    }),
  );

  const result = await syncSafehouseInbound(db, config);
  assert.equal(result.status, "ok");
  assert.equal(result.roomId, ROOM_ID);
  assert.equal(result.pulled, 6, "every entry the daemon handed over, in scope or not");
  assert.equal(result.inserted, 2);
  assert.equal(result.deduped, 1);
  assert.equal(result.ignored, 3);
  assert.deepEqual(
    daemon.requests.map((r) => [r.op, r.id]),
    [["hello", 0], ["members", 1], ["check", 2], ["check", 3]],
    "inbound pull reuses authenticated SafehouseConnection and room resolution, then checks",
  );

  const rows = db
    .prepare("SELECT sender, kind, body, session_id FROM messages ORDER BY id ASC")
    .all()
    .map((r) => ({ ...r }));
  assert.equal(rows.length, 2, "the redacted chat is removed");
  assert.equal(rows[0].sender, "codex@studio:example.org");
  assert.equal(rows[0].kind, "handoff");
  assert.ok(rows[0].body.includes("actual handoff prose"));
  assert.deepEqual(rows[1], {
    sender: "loom_daemon@studio:example.org",
    kind: "system",
    body: "loom_daemon@studio:example.org: nightly summary",
    session_id: null,
  });

  const events = db
    .prepare("SELECT room_id, remote_event_id, direction FROM safehouse_events ORDER BY message_id ASC")
    .all()
    .map((r) => ({ ...r }));
  assert.deepEqual(events, [
    { room_id: ROOM_ID, remote_event_id: "$in_chat", direction: "inbound" },
    { room_id: ROOM_ID, remote_event_id: "$in_handoff", direction: "inbound" },
    { room_id: ROOM_ID, remote_event_id: "$in_digest", direction: "inbound" },
  ]);
});

test("a redaction removes the imported copy and a deferred room's copy before it polls", async (t) => {
  const a = room(t);
  const b = room(t);
  const daemon = await mockSafehoused(t);
  const other = "!other:example.org";
  daemon.state.inbox.push(
    mailboxEntry({ event_id: "$a1", envelope: { body: "A doomed" } }),
    mailboxEntry({ room_id: other, event_id: "$b1", envelope: { body: "B doomed" } }),
    mailboxEntry({ event_id: "$a_keep", envelope: { body: "A kept" } }),
  );
  assert.equal((await syncSafehouseInbound(a.db, configFor(daemon))).inserted, 2);
  daemon.state.inbox.push(
    mailboxEntry({ event_id: "$redact_a", redaction: { redacts: "$a1" } }),
    mailboxEntry({ room_id: other, event_id: "$redact_b", redaction: { redacts: "$b1" } }),
  );
  const first = await syncSafehouseInbound(a.db, configFor(daemon));
  assert.equal(first.status, "ok");
  assert.equal(first.remaining, 0);
  assert.deepEqual(a.db.prepare("SELECT body FROM messages").all().map((r) => r.body), ["A kept"]);

  daemon.state.members.room_id = other;
  const second = await syncSafehouseInbound(b.db, configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other }));
  assert.equal(second.status, "ok");
  assert.deepEqual(b.db.prepare("SELECT body FROM messages").all().map((r) => r.body), []);

  // Replaying the original never resurrects it.
  daemon.state.members.room_id = ROOM_ID;
  daemon.state.inbox.push(mailboxEntry({ event_id: "$a1", envelope: { body: "A doomed" } }));
  const replay = await syncSafehouseInbound(a.db, configFor(daemon));
  assert.equal(replay.inserted, 0);
  assert.deepEqual(a.db.prepare("SELECT body FROM messages").all().map((r) => r.body), ["A kept"]);
});

test("acknowledging a deferred redaction removes the body before an interrupted room drain", async (t) => {
  const a = room(t);
  const b = room(t);
  const other = "!other:example.org";
  const daemon = await mockSafehoused(t, { rooms: { [other]: { ok: true, room_id: other } } });
  const aConfig = configFor(daemon);
  const bConfig = configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other });
  const withdrawn = mailboxEntry({
    room_id: other, event_id: "$withdrawn", envelope: { body: "withdrawn before B polled" },
  });
  daemon.state.inbox.push(...Array.from({ length: 99 }, (_, i) =>
    mailboxEntry({ room_id: other, event_id: `$queued_${i}` }),
  ), withdrawn);
  assert.equal((await syncSafehouseInbound(a.db, aConfig)).remaining, 0);

  daemon.state.inbox.push(
    mailboxEntry({ room_id: other, event_id: "$forget", redaction: { redacts: "$withdrawn" } }),
    withdrawn,
  );
  assert.equal((await syncSafehouseInbound(a.db, aConfig)).status, "ok");
  assert.equal(daemon.state.inbox.length, 0);
  const base = join(process.env.XDG_STATE_HOME, "squad", "safehouse");
  const inbox = new DatabaseSync(join(base, readdirSync(base)[0], "pending.db"), { readOnly: true });
  try {
    assert.equal(inbox.prepare("SELECT entry FROM pending WHERE event_id = '$withdrawn'").get(), undefined);
  } finally {
    inbox.close();
  }

  const controller = new AbortController();
  const partial = await syncSafehouseInbound(b.db, bConfig, {
    signal: controller.signal,
    onInserted: () => controller.abort(),
  });
  assert.equal(partial.status, "failed", "the reader stopped after the first local commit");
  assert.equal(partial.inserted, 99);
  assert.equal(b.db.prepare("SELECT 1 FROM messages WHERE body = ?").get(withdrawn.envelope.body), undefined);

  daemon.state.inbox.push(withdrawn);
  const replay = await syncSafehouseInbound(b.db, bConfig);
  assert.equal(replay.status, "ok");
  assert.equal(replay.deduped, 1);
  assert.equal(b.db.prepare("SELECT 1 FROM messages WHERE body = ?").get(withdrawn.envelope.body), undefined);
});

test("opening a legacy inbox removes bodies whose deferred redactions were already acknowledged", async (t) => {
  const a = room(t);
  const b = room(t);
  const other = "!other:example.org";
  const daemon = await mockSafehoused(t, { rooms: { [other]: { ok: true, room_id: other } } });
  const oldMessage = mailboxEntry({ room_id: other, event_id: "$legacy" });
  daemon.state.inbox.push(oldMessage);
  assert.equal((await syncSafehouseInbound(a.db, configFor(daemon))).status, "ok");
  const base = join(process.env.XDG_STATE_HOME, "squad", "safehouse");
  const inbox = new DatabaseSync(join(base, readdirSync(base)[0], "pending.db"));
  try {
    const notice = mailboxEntry({
      room_id: other, event_id: "$legacy_redaction", redaction: { redacts: oldMessage.event_id },
    });
    inbox.exec("DROP INDEX IF EXISTS pending_redaction_target");
    inbox.prepare("INSERT INTO pending (room_id, event_id, entry) VALUES (?, ?, ?)")
      .run(other, notice.event_id, JSON.stringify(notice));
  } finally {
    inbox.close();
  }

  daemon.state.inbox.push(oldMessage);
  const drained = await syncSafehouseInbound(b.db, configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other }));
  assert.equal(drained.status, "ok");
  assert.equal(drained.inserted, 0);
  assert.equal(drained.deduped, 1);
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

test("interleaved push lines during check are skipped and multi-page check drains over one connection", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.checkPushes = 2;
  daemon.state.checkPageSize = 1;
  daemon.state.inbox.push(
    mailboxEntry({ event_id: "$p1", envelope: { body: "first page" } }),
    mailboxEntry({ event_id: "$p2", envelope: { body: "second page" } }),
  );

  const result = await syncSafehouseInbound(db, config);
  assert.equal(result.status, "ok");
  assert.equal(result.inserted, 2);
  assert.equal(daemon.connectionCount(), 1);
  assert.deepEqual(daemon.checks().map(r => [r.peek, r.limit]), [
    [true, undefined], [undefined, 1], [true, undefined], [undefined, 1],
  ]);
  assert.deepEqual(
    db.prepare("SELECT body FROM messages ORDER BY id ASC").all().map((r) => r.body),
    ["first page", "second page"],
  );
});

test("reading room A preserves room B's pending mail on their shared persona", async (t) => {
  const a = room(t);
  const b = room(t);
  const daemon = await mockSafehoused(t);
  const other = "!other:example.org";
  daemon.state.inbox.push(
    mailboxEntry({ room_id: other, event_id: "$b", envelope: { body: "for B" } }),
    mailboxEntry({ event_id: "$a", envelope: { body: "for A" } }),
  );
  const first = await syncSafehouseInbound(a.db, configFor(daemon), {
    onInserted: () => daemon.state.inbox.push(mailboxEntry({ room_id: other, event_id: "$b2", envelope: { body: "later" } })),
  });
  assert.equal(first.status, "ok", first.error);
  assert.deepEqual(a.db.prepare("SELECT body FROM messages").all().map(r => r.body), ["for A"]);
  assert.equal(daemon.state.inbox.length, 0);

  daemon.state.members.room_id = other;
  const config = configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other });
  b.db.exec("PRAGMA query_only=ON");
  assert.equal((await syncSafehouseInbound(b.db, config)).status, "failed");
  b.db.exec("PRAGMA query_only=OFF");
  assert.equal((await syncSafehouseInbound(b.db, config)).inserted, 2);
  assert.deepEqual(b.db.prepare("SELECT body FROM messages ORDER BY id").all().map(r => r.body), ["for B", "later"]);
  assert.equal((await syncSafehouseInbound(b.db, config)).inserted, 0);
});

test("a room that never polls cannot grow the shared inbox beyond its byte budget", async (t) => {
  const a = room(t);
  const b = room(t);
  const other = "!idle:example.org";
  const daemon = await mockSafehoused(t, { rooms: { [other]: { ok: true, room_id: other } } });
  const aConfig = configFor(daemon, {}, { timeoutMs: 5000 });
  // Each body is 1 MiB in UTF-8, plus envelope metadata. Only three fit in 4 MiB.
  const body = "é".repeat(512 * 1024);
  const mail = i => mailboxEntry({ room_id: other, event_id: `$idle_${i}`, envelope: { body } });
  daemon.state.inbox.push(mail(1), mail(2));
  assert.equal((await syncSafehouseInbound(a.db, aConfig)).status, "ok");
  daemon.state.inbox.push(mail(3), mail(4), mailboxEntry({ event_id: "$active" }));
  const overflow = await syncSafehouseInbound(a.db, aConfig);
  assert.match(overflow.warning ?? "", /inbox.*full.*!idle:example.org/);
  assert.equal(overflow.remaining, 2);
  assert.equal(overflow.inserted, 1, "room A still receives its own message from the peeked page");
  assert.deepEqual(daemon.state.inbox.map(e => e.event_id), ["$idle_4", "$active"]);

  const base = join(process.env.XDG_STATE_HOME, "squad", "safehouse");
  const file = join(base, readdirSync(base)[0], "pending.db");
  const bytesBefore = statSync(file).size;
  daemon.state.inbox.push(mail(5));
  assert.match((await syncSafehouseInbound(a.db, aConfig)).warning, /inbox.*full/);
  assert.equal(statSync(file).size, bytesBefore, "repeated misses consume no more disk");
  const inbox = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(inbox.prepare("SELECT count(*) AS n FROM pending").get().n, 3);
  } finally {
    inbox.close();
  }

  const bConfig = configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other }, { timeoutMs: 5000 });
  assert.equal((await syncSafehouseInbound(b.db, bConfig)).inserted, 5, "durable queue and daemon tail both arrive");
  const resumed = await syncSafehouseInbound(a.db, aConfig);
  assert.equal(resumed.warning, undefined);
  assert.equal(resumed.deduped, 1);
  assert.equal(a.db.prepare("SELECT count(*) AS n FROM messages").get().n, 1);
  assert.equal(daemon.state.inbox.length, 0);
});

test("the shared inbox caps small envelopes and can acknowledge duplicates at capacity", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const other = "!idle:example.org";
  const entry = i => mailboxEntry({ room_id: other, event_id: `$tiny_${i}` });
  daemon.state.checkPageSize = 64;
  daemon.state.inbox.push(...Array.from({ length: 1024 }, (_, i) => entry(i)));
  assert.equal((await syncSafehouseInbound(db, config)).status, "ok");
  daemon.state.inbox.push(entry(0), entry(1024));
  const blocked = await syncSafehouseInbound(db, config);
  assert.match(blocked.warning, /inbox.*full.*!idle:example.org/);
  assert.deepEqual(daemon.state.inbox.map(e => e.event_id), ["$tiny_1024"]);
  const retry = await syncSafehouseInbound(db, config);
  assert.equal(retry.remaining, 1);
  assert.equal(daemon.checks().at(-1).peek, true, "a blocked first entry stays unread");
});

test("concurrent Squad readers serialize consuming checks on a shared cursor", async (t) => {
  const a = room(t);
  const b = room(t);
  const other = "!other:example.org";
  const daemon = await mockSafehoused(t, { rooms: { [other]: { ok: true, room_id: other } } });
  daemon.state.delay = 25;
  daemon.state.checkPageSize = 1;
  daemon.state.inbox.push(mailboxEntry({ event_id: "$a" }), mailboxEntry({ room_id: other, event_id: "$b" }));
  const results = await Promise.all([
    syncSafehouseInbound(a.db, configFor(daemon)),
    syncSafehouseInbound(b.db, configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other })),
  ]);
  for (const result of results) {
    assert.equal(result.status, "ok", result.error);
    assert.equal(result.inserted, 1);
  }
  assert.equal(daemon.state.inbox.length, 0);
  assert.equal(a.db.prepare("SELECT remote_event_id FROM safehouse_events").get().remote_event_id, "$a");
  assert.equal(b.db.prepare("SELECT remote_event_id FROM safehouse_events").get().remote_event_id, "$b");
});

test("a failed room write leaves the daemon page unread until the successful retry", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.inbox.push(mailboxEntry({ event_id: "$retry" }));
  db.exec("PRAGMA query_only=ON");
  const failed = await syncSafehouseInbound(db, config);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /readonly/i);
  assert.deepEqual(daemon.checks().map(r => r.peek), [true]);
  assert.equal(daemon.state.inbox.length, 1);
  db.exec("PRAGMA query_only=OFF");
  assert.equal((await syncSafehouseInbound(db, config)).inserted, 1);
  assert.equal((await syncSafehouseInbound(db, config)).inserted, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
});

test("a failed insert reports its own error whether or not SQLite already rolled the transaction back", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.inbox.push(mailboxEntry({ event_id: "$rejected" }));

  db.exec(
    "CREATE TRIGGER reject_insert BEFORE INSERT ON messages " +
      "BEGIN SELECT RAISE(ROLLBACK, 'original insert error'); END",
  );
  const rolledBack = await syncSafehouseInbound(db, config);
  assert.equal(rolledBack.status, "failed");
  assert.match(rolledBack.error, /original insert error/);
  assert.match(rolledBack.warning, /original insert error/);
  assert.equal(db.isTransaction, false, "RAISE(ROLLBACK) has already ended the transaction");

  db.exec("DROP TRIGGER reject_insert");
  db.exec(
    "CREATE TRIGGER reject_insert BEFORE INSERT ON messages " +
      "BEGIN SELECT RAISE(ABORT, 'statement aborted'); END",
  );
  const aborted = await syncSafehouseInbound(db, config);
  assert.equal(aborted.status, "failed");
  assert.match(aborted.error, /statement aborted/);
  assert.equal(db.isTransaction, false, "the transaction RAISE(ABORT) left open is rolled back");

  assert.deepEqual(db.prepare("SELECT body FROM messages").all(), []);
  assert.deepEqual(daemon.checks().map((r) => r.peek), [true, true]);
  assert.equal(daemon.state.inbox.length, 1, "the unread page stays on the daemon for a retry");
  db.exec("DROP TRIGGER reject_insert");
  assert.equal((await syncSafehouseInbound(db, config)).inserted, 1);
});

test("deduplicates by remote_event_id across repeated pulls and duplicate entries in one batch", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.retainInbox = true;
  daemon.state.inbox.push(
    mailboxEntry({ event_id: "$dup_1", envelope: { body: "delivered twice" } }),
    mailboxEntry({ event_id: "$dup_1", envelope: { body: "delivered twice" } }),
  );

  const first = await syncSafehouseInbound(db, config);
  assert.equal(first.status, "ok");
  assert.equal(first.inserted, 1);
  assert.equal(first.deduped, 1);

  const second = await syncSafehouseInbound(db, config);
  assert.equal(second.status, "ok");
  assert.equal(second.inserted, 0);
  assert.equal(second.deduped, 2);

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
});

test("outbound sends record remote_event_id and suppress echoes, while inbound rows never re-relay outbound", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.echoSends = true;
  seed(db, [{ sender: "claude", body: "local outbound message" }]);

  const shipped = await relayOnce(db, config);
  assert.equal(shipped.status, "ok");
  assert.equal(shipped.shipped, 1);
  const recorded = db.prepare("SELECT room_id, remote_event_id, message_id, direction FROM safehouse_events").all();
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].direction, "outbound");
  assert.equal(recorded[0].message_id, 1);
  assert.equal(daemon.state.inbox.length, 1, "mock echoed the outbound send into the mailbox");

  // Add a genuine remote reply from a peer with the same local persona name.
  daemon.state.inbox.push(
    mailboxEntry({
      event_id: "$peer_reply",
      sender: "@studio:example.org",
      envelope: { from: "claude", type: "chat", body: "reply from remote claude" },
    }),
  );

  const synced = await syncSafehouseInbound(db, config);
  assert.equal(synced.status, "ok");
  assert.equal(synced.inserted, 1, "outbound echo suppressed; only remote reply inserted");
  assert.equal(synced.deduped, 1);

  // Local persona `claude` must see the remote reply despite matching bare name.
  const localClaude = new Squad(db, "claude");
  const unread = localClaude.check();
  assert.equal(unread.length, 1);
  assert.equal(unread[0].sender, "claude@studio:example.org");
  assert.equal(unread[0].body, "reply from remote claude");

  // Outbound relay must NOT re-ship the inbound message back to the same safehouse room.
  assert.equal(relayStatus(db, config.target).lag, 0, "inbound safehouse rows do not count as outbound lag");
  const secondRelay = await relayOnce(db, config);
  assert.equal(secondRelay.status, "ok");
  assert.equal(secondRelay.shipped, 0, "inbound message is skipped by outbound relay");
  assert.equal(secondRelay.cursor, 2, "cursor still advances past the inbound message");
  assert.equal(daemon.sends().length, 1, "no second outbound send");
});

test("the first outbound echo is suppressed when a peek started before the first send", { timeout: 5000 }, async (t) => {
  const { db } = room(t);
  const peek = Promise.withResolvers();
  const sendAck = Promise.withResolvers();
  const daemon = await mockSafehoused(t, { onPeek: peek.resolve, onSendAck: sendAck.resolve });
  daemon.state.echoSends = true;
  const config = configFor(daemon);
  seed(db, [{ body: "first message" }]);

  const pulling = syncSafehouseInbound(db, config);
  const replyToPeek = await peek.promise;
  assert.equal(db.prepare("SELECT source_id FROM relay_source").get(), undefined);
  const sending = relayOnce(db, config);
  const acknowledgeSend = await sendAck.promise;
  replyToPeek();
  const pulled = await pulling;
  acknowledgeSend();
  assert.equal((await sending).shipped, 1);
  assert.equal(pulled.status, "ok", pulled.error);
  assert.equal(pulled.inserted, 0);
  assert.equal(pulled.deduped, 1);
  assert.deepEqual(db.prepare("SELECT body FROM messages").all().map(row => row.body), ["first message"]);
  assert.deepEqual(db.prepare("SELECT direction, message_id FROM safehouse_events").all().map(r => ({ ...r })),
    [{ direction: "outbound", message_id: 1 }]);
});

test("outbound echo with lost send reply is still suppressed by this room's source_id tag, while other rooms pass", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  seed(db, [{ sender: "claude", body: "sent before crash" }]);

  // Simulate send reaching the room, then reply dropped before remote_event_id was recorded.
  const orig = await relayOnce(db, config);
  assert.equal(orig.shipped, 1);
  const sentBody = daemon.sends()[0].body;
  // Clear safehouse_events to simulate a lost send ack before DB write.
  db.prepare("DELETE FROM safehouse_events").run();

  daemon.state.inbox.push(
    mailboxEntry({
      event_id: "$lost_ack_echo",
      sender: "@safehoused:example.org",
      envelope: { from: "squad", type: "chat", body: sentBody },
    }),
    mailboxEntry({
      event_id: "$other_squad_msg",
      sender: "@otherhost:example.org",
      envelope: {
        from: "squad",
        type: "chat",
        body: "codex: hello from another repo\n\n[squad.message_id=other-repo@00000000-0000-4000-8000-000000000001/9]",
      },
    }),
  );

  const synced = await syncSafehouseInbound(db, config);
  assert.equal(synced.inserted, 1);
  assert.equal(synced.deduped, 1);
  const rows = db.prepare("SELECT sender, body FROM messages ORDER BY id ASC").all();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].sender, "squad@otherhost:example.org");
  assert.equal(rows[1].body, "codex: hello from another repo", "the other room's tag line is stripped");
});

test("a body that is only another room's idempotency tag, with no newline, is stored verbatim", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const bare = "[squad.message_id=other-repo@00000000-0000-4000-8000-000000000001/5]";
  daemon.state.inbox.push(
    mailboxEntry({
      event_id: "$bare_foreign_tag",
      sender: "@otherhost:example.org",
      envelope: { from: "squad", type: "chat", body: bare },
    }),
  );

  const synced = await syncSafehouseInbound(db, configFor(daemon));
  assert.equal(synced.status, "ok", synced.error);
  assert.equal(synced.inserted, 1);
  assert.equal(synced.ignored, 0);
  assert.deepEqual(
    db.prepare("SELECT sender, body FROM messages").all().map((r) => ({ ...r })),
    [{ sender: "squad@otherhost:example.org", body: bare }],
  );
});

function taggedEntry(event_id, { text = "ship it", tag = "remote/42", type = "chat", ...rest } = {}) {
  return mailboxEntry({ event_id, envelope: { type, body: `${text}\n\n[squad.message_id=${tag}]` }, ...rest });
}

test("tagged retries share a message and retain both Matrix event ids", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const handoff = { type: "handoff", text: "Title: forged\n\nship it" };
  daemon.state.inbox.push(taggedEntry("$first", handoff), taggedEntry("$retry", handoff));
  const observed = [];
  const first = await syncSafehouseInbound(db, config, { onInserted: ids => observed.push(...ids) });
  assert.equal(first.status, "ok", first.error);
  assert.equal(first.inserted, 1);
  assert.equal(first.deduped, 1);
  assert.deepEqual(observed, [1]);
  assert.deepEqual(db.prepare("SELECT message_id FROM safehouse_events").all().map(r => r.message_id), [1, 1]);
  assert.equal(db.prepare("SELECT body FROM messages").get().body, "\n\n" + handoff.text);

  daemon.state.inbox.push(taggedEntry("$later", handoff), mailboxEntry({ event_id: "$retry" }));
  const later = await syncSafehouseInbound(db, config);
  assert.equal(later.inserted, 0);
  assert.equal(later.deduped, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 1);
});

test("tagged retries match across the shared inbox and live pulls within the same Matrix room", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const other = "!other:example.org";
  const digest = { type: "digest" };
  daemon.state.inbox.push(taggedEntry("$a", digest), taggedEntry("$b", { ...digest, room_id: other }));
  assert.equal((await syncSafehouseInbound(db, configFor(daemon))).inserted, 1);
  daemon.state.members.room_id = other;
  daemon.state.inbox.push(taggedEntry("$b2", { ...digest, room_id: other }));
  const result = await syncSafehouseInbound(db, configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other }));
  assert.equal(result.status, "ok", result.error);
  assert.equal(result.inserted, 1);
  assert.equal(result.deduped, 1);
  assert.deepEqual(db.prepare("SELECT body FROM messages").all().map(r => r.body),
    ["alice@example.org: ship it", "alice@example.org: ship it"]);
});

test("a tag cannot hide a different sender, source, number, kind or text, and bare tags stay prose", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const bare = { body: "[squad.message_id=remote/42]" };
  daemon.state.inbox.push(
    taggedEntry("$first"), taggedEntry("$sender", { sender: "@bob:example.org" }),
    taggedEntry("$source", { tag: "another/42" }), taggedEntry("$number", { tag: "remote/43" }),
    taggedEntry("$kind", { type: "handoff" }), taggedEntry("$changed", { text: "wait" }),
    taggedEntry("$changed_retry", { text: "wait" }),
    mailboxEntry({ event_id: "$bare1", envelope: bare }), mailboxEntry({ event_id: "$bare2", envelope: bare }),
    mailboxEntry({ event_id: "$plain1" }), mailboxEntry({ event_id: "$plain2" }),
  );
  const result = await syncSafehouseInbound(db, configFor(daemon));
  assert.equal(result.inserted, 10);
  assert.equal(result.deduped, 1);
  assert.deepEqual(db.prepare("SELECT body FROM messages ORDER BY id").all().map(r => r.body),
    ["ship it", "ship it", "ship it", "ship it", "ship it", "wait", bare.body, bare.body,
      "hello from phone", "hello from phone"]);
});

for (const redacts of ["$first", "$retry"]) {
  test(`redacting tagged event ${redacts} removes both copies and survives an earlier backup`, async (t) => {
    const { db, root } = room(t);
    const daemon = await mockSafehoused(t);
    const config = configFor(daemon);
    const squad = new Squad(db, "claude");
    const snapshot = join(root, "before-retry.db");
    daemon.state.inbox.push(taggedEntry("$first"));
    assert.equal((await syncSafehouseInbound(db, config)).inserted, 1);
    await squad.exportRoom(snapshot);
    const restored = room(t);
    new Squad(restored.db, "claude").importRoom(snapshot);
    daemon.state.inbox.push(taggedEntry("$retry"));
    assert.equal((await syncSafehouseInbound(restored.db, config)).deduped, 1);
    daemon.state.inbox.push(mailboxEntry({ event_id: "$forget", redaction: { redacts } }));
    assert.equal((await syncSafehouseInbound(restored.db, config)).status, "ok");
    assert.equal(restored.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
    const receiver = new Squad(restored.db, "claude");
    receiver.clear();
    assert.equal(receiver.importRoom(snapshot).messages, 0);
    daemon.state.inbox.push(taggedEntry("$first"), taggedEntry("$retry"), taggedEntry("$later"));
    assert.equal((await syncSafehouseInbound(restored.db, config)).deduped, 3);
    assert.equal(restored.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
  });
}

test("a tagged body and its redaction suppress retries in either arrival order", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const notice = mailboxEntry({ event_id: "$forget", redaction: { redacts: "$retry" } });
  daemon.state.inbox.push(taggedEntry("$first"), taggedEntry("$retry"), notice);
  const result = await syncSafehouseInbound(db, config);
  assert.equal(result.inserted, 0);
  assert.equal(result.deduped, 2);
  daemon.state.inbox.push(mailboxEntry({ event_id: "$forget2", redaction: { redacts: "$unknown" } }));
  assert.equal((await syncSafehouseInbound(db, config)).status, "ok");
  daemon.state.inbox.push(taggedEntry("$unknown", { text: "later" }), taggedEntry("$other", { text: "later" }));
  assert.equal((await syncSafehouseInbound(db, config)).deduped, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

test("a deferred redaction without the body can only identify the named event", async (t) => {
  const reader = room(t);
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const other = "!other:example.org";
  const copy = taggedEntry("$b", { room_id: other });
  daemon.state.inbox.push(
    taggedEntry("$a", { room_id: other }), copy,
    mailboxEntry({ room_id: other, event_id: "$forget", redaction: { redacts: "$b" } }),
  );
  assert.equal((await syncSafehouseInbound(reader.db, configFor(daemon))).status, "ok");
  daemon.state.members.room_id = other;
  const config = configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: other });
  assert.equal((await syncSafehouseInbound(db, config)).inserted, 1);
  // If the daemon replays the body, the room can finally link it to the other event.
  daemon.state.inbox.push(copy);
  assert.equal((await syncSafehouseInbound(db, config)).deduped, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

test("tagged retries stay suppressed after clear and prune, even with fresh event ids", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.inbox.push(taggedEntry("$first"));
  assert.equal((await syncSafehouseInbound(db, config)).inserted, 1);
  new Squad(db, "claude").clear();
  daemon.state.inbox.push(taggedEntry("$second"), taggedEntry("$different", { text: "wait" }));
  const afterClear = await syncSafehouseInbound(db, config);
  assert.equal(afterClear.deduped, 1);
  assert.equal(afterClear.inserted, 1);
  db.prepare("UPDATE messages SET ts = ?").run(new Date(Date.now() - 10 * DAY).toISOString());
  assert.equal(pruneRoom(db, { olderThanMs: 3 * DAY }).messages, 1);
  daemon.state.inbox.push(taggedEntry("$third", { text: "wait" }));
  assert.equal((await syncSafehouseInbound(db, config)).deduped, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

test("opportunisticSafehouseSync is inert when unconfigured and degrades cleanly when daemon is down", async (t) => {
  const { db } = room(t);
  const disabled = await opportunisticSafehouseSync(db, { env: {} });
  assert.equal(disabled.status, "disabled");
  assert.equal(disabled.warning, undefined);

  const missing = missingSocket(t);
  const down = await opportunisticSafehouseSync(db, {
    env: { SQUAD_RELAY_SAFEHOUSE_SOCKET: missing, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM },
  });
  assert.equal(down.status, "failed");
  assert.match(down.warning, /unreachable/);

  const badConfig = await opportunisticSafehouseSync(db, {
    env: { SQUAD_RELAY_SAFEHOUSE_SOCKET: "relative.sock", SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM },
  });
  assert.equal(badConfig.status, "failed");
  assert.match(badConfig.warning, /absolute path/);
});

test("runWait wakes on inbound safehouse message and degrades cleanly with warning when daemon is stopped", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const env = { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM };
  const claude = new Squad(db, "claude");
  claude.join();

  let now = 1_700_000_000_000;
  let polls = 0;
  const clock = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      polls += 1;
      if (polls === 1) {
        daemon.state.inbox.push(
          mailboxEntry({
            event_id: "$wake_mention",
            sender: "@alice:example.org",
            envelope: { from: "@alice:example.org", type: "chat", body: "@claude please review PR" },
          }),
        );
      }
    },
  };

  const woke = await runWait(claude, db, { maxSeconds: 30, pollMs: 1000, clock, env });
  assert.equal(woke.exit, WAIT_EXIT.woke);
  assert.equal(woke.woke, true);
  assert.ok(woke.reasons.includes("mention"));
  assert.equal(woke.messages.length, 1);
  assert.equal(woke.messages[0].sender, "alice@example.org");
  assert.equal(woke.safehouse_warning, undefined);

  // When the daemon is stopped, runWait still completes cleanly with a non-fatal warning.
  const missing = missingSocket(t);
  const degraded = await runWait(claude, db, {
    maxSeconds: 0,
    clock,
    env: { SQUAD_RELAY_SAFEHOUSE_SOCKET: missing, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM },
  });
  assert.equal(degraded.exit, WAIT_EXIT.quiet);
  assert.match(degraded.safehouse_warning, /unreachable/);
  const rendered = formatWait(degraded, (m) => `<${m.sender}> ${m.body}`);
  assert.match(rendered, /warning: .*unreachable/);
});

test("a stalled safehouse check returns local wake reasons within the positive wait budget", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const env = { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM };
  const squad = new Squad(db, "claude");
  squad.join();
  seed(db, [{ sender: "codex", body: "@claude already here", ts: new Date().toISOString() }]);
  daemon.state.check = "hang";
  const start = performance.now();
  const result = await runWait(squad, db, { maxSeconds: 1, env });
  assert.ok(performance.now() - start < 1800, "one-second wait exceeded its deadline");
  assert.ok(result.reasons.includes("mention"));
  assert.match(result.safehouse_warning, /safehouse/);
  assert.equal(daemon.checks().length, 1);
});

test("clear and import detach a reused message id while retaining the Matrix replay record", async (t) => {
  const { db, root } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const inbound = mailboxEntry({ event_id: "$old" });
  daemon.state.inbox.push(inbound);
  assert.equal((await syncSafehouseInbound(db, config)).inserted, 1);
  const squad = new Squad(db, "claude");
  squad.clear();
  const record = db.prepare("SELECT message_id FROM safehouse_events WHERE remote_event_id = ?").get("$old");
  assert.equal(record.message_id, null);
  // An older build could already have cleared the row and left its id behind.
  db.prepare("UPDATE safehouse_events SET message_id = 1 WHERE remote_event_id = ?").run("$old");
  const source = room(t);
  seed(source.db, [{ body: "imported message" }]);
  const exported = join(root, "export.db");
  await new Squad(source.db, "claude").exportRoom(exported);
  squad.importRoom(exported);
  daemon.state.inbox.push(inbound);
  assert.equal((await syncSafehouseInbound(db, config)).deduped, 1);
  assert.equal(relayStatus(db, config.target).lag, 1);
  assert.equal((await relayOnce(db, config)).shipped, 1);
  assert.match(daemon.sends()[0].body, /imported message/);
});

test("restoring a room export preserves inbound provenance for relay and later deletion", async (t) => {
  const { db, root } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const inbound = mailboxEntry({ event_id: "$backed_up" });
  daemon.state.inbox.push(inbound);
  assert.equal((await syncSafehouseInbound(db, config)).inserted, 1);
  const squad = new Squad(db, "claude");
  const snapshot = join(root, "backup.db");
  await squad.exportRoom(snapshot);
  const legacyPath = join(root, "legacy-backup.db");
  await squad.exportRoom(legacyPath);
  const legacySnapshot = new DatabaseSync(legacyPath);
  try {
    assert.equal(legacySnapshot.prepare("PRAGMA user_version").get().user_version, DEFAULT_SCHEMA_VERSION,
      "a v11 importer must reject a backup carrying Matrix provenance");
    legacySnapshot.exec("PRAGMA user_version = 11");
    legacySnapshot.exec("ALTER TABLE safehouse_events DROP COLUMN redacted");
  } finally {
    legacySnapshot.close();
  }

  squad.clear();
  squad.importRoom(snapshot);
  assert.equal(relayStatus(db, config.target).lag, 0);
  assert.equal((await relayOnce(db, config)).shipped, 0);
  assert.equal(daemon.sends().length, 0);

  daemon.state.inbox.push(mailboxEntry({ event_id: "$forget_backup", redaction: { redacts: inbound.event_id } }));
  assert.equal((await syncSafehouseInbound(db, config)).status, "ok");
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
  squad.clear();
  squad.importRoom(legacyPath);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 0, "an older snapshot cannot resurrect a known redaction");
  daemon.state.inbox.push(inbound);
  assert.equal((await syncSafehouseInbound(db, config)).deduped, 1);
});

test("a fresh restore deduplicates acknowledged outbound sends before its first relay", async (t) => {
  const source = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.echoSends = true;
  seed(source.db, [{ body: "original" }, { body: "pruned before backup" }]);
  assert.equal((await relayOnce(source.db, config)).shipped, 2);
  source.db.exec("DELETE FROM messages WHERE id = 2");
  const eventLinks = "SELECT remote_event_id, message_id, direction FROM safehouse_events ORDER BY remote_event_id";
  const expectedLinks = source.db.prepare(eventLinks).all();
  const snapshot = join(source.root, "outbound.db");
  await new Squad(source.db, "claude").exportRoom(snapshot);

  const restored = room(t);
  new Squad(restored.db, "claude").importRoom(snapshot);
  const pull = await syncSafehouseInbound(restored.db, config);
  assert.equal(pull.deduped, 2);
  assert.equal(pull.inserted, 0);
  assert.deepEqual(restored.db.prepare("SELECT body FROM messages").all().map(row => row.body), ["original"]);
  assert.deepEqual(restored.db.prepare(eventLinks).all(), expectedLinks);
  assert.equal(daemon.sends().length, 2);
});

test("pruned inbound messages stay deduplicated if replayed, and alias changes never re-relay inbound rows", async (t) => {
  const { db, root } = room(t);
  const daemon = await mockSafehoused(t);
  const aliasConfig = configFor(daemon);
  daemon.state.retainInbox = true;
  daemon.state.inbox.push(mailboxEntry({ event_id: "$aged_in", envelope: { body: "old inbound" } }));

  assert.equal((await syncSafehouseInbound(db, aliasConfig)).inserted, 1);

  // Even when the configured room spec switches from alias (#fleet:example.org) to display name (Fleet),
  // outbound relay resolves the same room id and never echoes the inbound message back out.
  const nameConfig = configFor(daemon, { SQUAD_RELAY_SAFEHOUSE_ROOM: "Fleet" });
  const relayed = await relayOnce(db, nameConfig);
  assert.equal(relayed.status, "ok");
  assert.equal(relayed.shipped, 0);
  assert.equal(daemon.sends().length, 0);

  // Age and prune the message; replaying the same remote_event_id must still dedup.
  db.prepare("UPDATE messages SET ts = ?").run(new Date(Date.now() - 10 * DAY).toISOString());
  const pruned = pruneRoom(db, { olderThanMs: 3 * DAY });
  assert.equal(pruned.messages, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);

  const replayed = await syncSafehouseInbound(db, aliasConfig);
  assert.equal(replayed.status, "ok");
  assert.equal(replayed.inserted, 0);
  assert.equal(replayed.deduped, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);

  const snapshot = join(root, "pruned.db");
  await new Squad(db, "claude").exportRoom(snapshot);
  const restored = room(t);
  new Squad(restored.db, "claude").importRoom(snapshot);
  const afterRestore = await syncSafehouseInbound(restored.db, aliasConfig);
  assert.equal(afterRestore.deduped, 1);
  assert.equal(afterRestore.inserted, 0);
});

test("inbound check failure modes (rejected check, unresolvable room, dropped socket, timeout) degrade cleanly", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, {}, { timeoutMs: 120 });

  daemon.state.check = "reject";
  const rejected = await syncSafehouseInbound(db, config);
  assert.equal(rejected.status, "failed");
  assert.match(rejected.warning, /mailbox unavailable/);

  daemon.state.check = "drop";
  const dropped = await syncSafehouseInbound(db, config);
  assert.equal(dropped.status, "failed");
  assert.match(dropped.warning, /closed the connection/);

  daemon.state.check = "hang";
  const hung = await syncSafehouseInbound(db, config);
  assert.equal(hung.status, "failed");
  assert.match(hung.warning, /no reply within/);

  daemon.state.check = "ok";
  daemon.state.members = { ok: false, error: "room not joined" };
  const unresolvable = await syncSafehouseInbound(db, config);
  assert.equal(unresolvable.status, "failed");
  assert.match(unresolvable.warning, /could not resolve room/);
});

test("opening an existing room database that predates safehouse_events adds the table and indexes without data loss", (t) => {
  const { db } = room(t);
  seed(db, [{ sender: "claude", body: "existing local history" }]);
  db.exec("DROP TABLE safehouse_events; PRAGMA user_version = 11");
  db.close();

  const inspected = openDbReadOnly();
  assert.equal(inspected.prepare("PRAGMA user_version").get().user_version, 11);
  inspected.close();
  const reopened = openDb();
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, DEFAULT_SCHEMA_VERSION);
  assert.equal(reopened.prepare("SELECT body FROM messages").get().body, "existing local history");
  const cols = reopened.prepare("PRAGMA table_info(safehouse_events)").all().map((c) => c.name);
  assert.ok(cols.includes("remote_event_id"));
  const indexes = reopened.prepare("PRAGMA index_list(safehouse_events)").all().map((i) => i.name);
  assert.ok(indexes.includes("safehouse_events_remote_event_id"));
});

test("opening a room with older Safehouse metadata adds the redaction flag without dropping replay records", (t) => {
  const { db } = room(t);
  db.exec("ALTER TABLE safehouse_events DROP COLUMN redacted");
  db.prepare(
    "INSERT INTO safehouse_events (room_id, remote_event_id, direction, target, recorded_at) VALUES (?, ?, ?, ?, ?)",
  ).run(ROOM_ID, "$existing", "inbound", "safehouse:test", new Date().toISOString());
  db.close();

  const reopened = openDb();
  t.after(() => reopened.close());
  assert.equal(reopened.prepare("SELECT redacted FROM safehouse_events WHERE remote_event_id = ?").get("$existing").redacted, 0);
});
