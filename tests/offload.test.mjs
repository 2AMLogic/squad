import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { openDb, openDbReadOnly, openExistingRoom, downgradeToV13 } from "../dist/db.js";
import { Squad } from "../dist/core.js";
import {
  blobConfigFromEnv,
  getBlob,
  loadArtifact,
  putBlob,
  withArchived,
  withOffload,
} from "../dist/blobs.js";
import { parseHandoff } from "../dist/handoff.js";
import { relayOnce, safehouseConfigFromEnv } from "../dist/relay.js";

// Offload of evidence files, handoff attachments and node revision snapshots
// (#455), against a mock safehoused speaking the pinned RPC shapes of
// safehouse 5ff283e (safehoused/src/rpc.rs, rpc/file.rs): `hello` advertises
// `ops` and `max_file_bytes`; `send_file` answers {event_id, room_id, sha256,
// size}; `fetch_file` answers {event_id, size, sha256, data_base64} with a
// null mimetype and no room id.

const ROOM = "#fleet:example.org";
const ROOM_ID = "!fleet:example.org";
const MIB = 1024 * 1024;
const CEILING = 1000;
const CLI = resolve("dist/index.js");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const png = (body) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(body)]);

async function mockSafehoused(t) {
  const dir = mkdtempSync(join(tmpdir(), "squad-offload-sh-"));
  const socketPath = join(dir, "s.sock");
  const state = {
    ops: ["hello", "members", "list_rooms", "send", "send_image", "fetch_media", "send_file", "fetch_file"],
    maxFileBytes: 10 * MIB,
    roomId: ROOM_ID,
    encrypted: true,
    /** "ack", "reject" or "lose" (stored, then the socket closes unanswered). */
    upload: "ack",
    ack: null,
    fetch: null,
  };
  const requests = [];
  const stored = new Map();
  const sockets = [];
  const server = createServer((sock) => {
    sockets.push(sock);
    // Assemble each RPC line once, including the multi-MiB base64 requests.
    const lines = createInterface({ input: sock });
    lines.on("error", () => {});
    lines.on("line", (line) => handle(sock, JSON.parse(line)));
    sock.on("error", () => {});
  });
  const handle = (sock, req) => {
    requests.push(req);
    const reply = (body) => sock.write(`${JSON.stringify({ id: req.id, ...body })}\n`);
    if (req.op === "hello")
      return reply({ ok: true, ops: state.ops, max_file_bytes: state.maxFileBytes, version: "0.0.0" });
    if (req.op === "members") return reply({ ok: true, room_id: state.roomId, members: [] });
    if (req.op === "list_rooms")
      return reply({ ok: true, rooms: [{ room_id: state.roomId, encrypted: state.encrypted }] });
    if (req.op === "send_file" || req.op === "send_image") {
      if (state.upload === "reject") return reply({ ok: false, error: "M_TOO_LARGE: over the upload limit" });
      const data = Buffer.from(req.op === "send_file" ? req.file_base64 : req.image_base64, "base64");
      const eventId = `$e${stored.size + 1}`;
      stored.set(eventId, { data, room: req.room, filename: req.filename, content_type: req.content_type });
      if (state.upload === "lose") return sock.destroy();
      const answer =
        req.op === "send_file"
          ? { ok: true, event_id: eventId, room_id: req.room, sha256: sha256(data), size: data.length }
          : { ok: true, event_id: eventId, room_id: req.room };
      return reply(state.ack ? state.ack(answer) : answer);
    }
    if (req.op === "fetch_file" || req.op === "fetch_media") {
      const file = stored.get(req.event_id);
      if (!file || file.room !== req.room) return reply({ ok: false, error: "M_NOT_FOUND" });
      const common = { ok: true, event_id: req.event_id, size: file.data.length, data_base64: file.data.toString("base64") };
      const answer =
        req.op === "fetch_file"
          ? { ...common, name: file.filename, mimetype: null, sha256: sha256(file.data) }
          : { ...common, content_type: file.content_type };
      return reply(state.fetch ? state.fetch(answer) : answer);
    }
    if (req.op === "send") return reply({ ok: true, event_id: `$m${requests.length}`, room_id: req.room });
    return reply({ ok: false, error: `unknown op ${req.op}` });
  };
  await new Promise((done) => server.listen(socketPath, done));
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });
  const ops = (name) => requests.filter((r) => r.op === name);
  return { socketPath, state, requests, stored, uploads: () => [...ops("send_file"), ...ops("send_image")] };
}

/** A scratch directory removed with the test. */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "squad-offload-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function file(t, name, data) {
  const path = join(scratch(t), name);
  writeFileSync(path, data);
  return path;
}

const SAVED = [
  "SQUAD_DIR",
  "SQUAD_OFFLOAD",
  "SQUAD_OFFLOAD_INLINE_BYTES",
  "SQUAD_RELAY_SAFEHOUSE_SOCKET",
  "SQUAD_RELAY_SAFEHOUSE_ROOM",
  "SQUAD_RELAY_SAFEHOUSE_PERSONA",
];

/** A room on disk, opted in and targeted through its own config files when asked. */
function room(t, { daemon, offload = true, inline = CEILING, encoding } = {}) {
  const dir = join(scratch(t), ".squad");
  const saved = SAVED.map((name) => [name, process.env[name]]);
  for (const name of SAVED) delete process.env[name];
  process.env.SQUAD_DIR = dir;
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  mkdirSync(dir);
  if (encoding) {
    // The encoding is fixed by the first table, so it has to be set before the room is created.
    const seed = new DatabaseSync(join(dir, "squad.db"));
    seed.exec(`PRAGMA encoding = '${encoding}'; CREATE TABLE seed (x)`);
    seed.close();
  }
  if (daemon)
    writeFileSync(join(dir, "safehouse.json"), JSON.stringify({ socket: daemon.socketPath, room: ROOM }));
  if (offload) writeFileSync(join(dir, "offload.json"), JSON.stringify({ enabled: true, inline_bytes: inline }));
  const db = openDb();
  t.after(() => {
    if (db.isOpen) db.close();
  });
  return { dir, db, squad: new Squad(db, "claude") };
}

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const snapshotOf = (db, ...tables) =>
  Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }))]));
const WRITTEN = ["messages", "science_cards", "science_card_evidence", "node_revisions", "node_metadata"];
/** Everything SQLite holds for the room's content, to show offloaded bytes are not in it. */
const dump = (db) => JSON.stringify(snapshotOf(db, ...WRITTEN, "blob_refs"));

const addFile = (db, squad, cardId, path) => {
  const artifact = loadArtifact(path, "card evidence");
  return withOffload(db, () => squad.cardEvidenceAdd(cardId, "experiment", "run log", undefined, artifact));
};
const sendWith = (db, squad, body, paths) => {
  const files = paths.map((path) => loadArtifact(path, "send --handoff"));
  return withOffload(db, () => squad.send(body, "handoff", { artifacts: ["out/result.bin"], files }));
};
const get = (db, hash) => getBlob(db, blobConfigFromEnv(), hash);
const readStaged = (t, got) => {
  t.after(() => rmSync(dirname(got.path), { recursive: true, force: true }));
  return readFileSync(got.path);
};

test("a multi-MiB opaque file and an empty one round-trip through send_file and fetch_file", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db } = room(t, { daemon });
  const data = randomBytes(5 * MIB);
  const put = await putBlob(db, blobConfigFromEnv(), file(t, "dump.tar", data));
  assert.equal(put.sha256, sha256(data));
  assert.equal(put.size, data.length);
  assert.equal(put.content_type, "application/x-tar");
  assert.equal(put.filename, "dump.tar");
  assert.equal(put.transport, "file");
  assert.equal(put.room_id, ROOM_ID);
  assert.deepEqual(Object.keys(daemon.uploads()[0]).sort(), ["file_base64", "filename", "id", "op", "room"]);

  const got = await get(db, put.sha256);
  assert.ok(readStaged(t, got).equals(data));
  const fetch = daemon.requests.find((r) => r.op === "fetch_file");
  assert.deepEqual([fetch.room, fetch.event_id, fetch.sha256], [ROOM_ID, put.event_id, put.sha256]);

  const empty = await putBlob(db, blobConfigFromEnv(), file(t, "empty.bin", Buffer.alloc(0)));
  assert.equal(empty.size, 0);
  assert.equal(readStaged(t, await get(db, empty.sha256)).length, 0);
  assert.ok(!dump(db).includes(data.subarray(0, 30).toString("base64")));
});

test("one reference per content and destination, across concurrent and retried puts", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db } = room(t, { daemon });
  const path = file(t, "same.bin", randomBytes(4096));
  const [a, b] = await Promise.all([putBlob(db, blobConfigFromEnv(), path), putBlob(db, blobConfigFromEnv(), path)]);
  assert.equal(a.event_id, b.event_id);
  const uploads = daemon.uploads().length;
  assert.equal((await putBlob(db, blobConfigFromEnv(), path)).deduplicated, true);
  assert.equal(daemon.uploads().length, uploads);
  assert.equal(count(db, "blob_refs"), 1);

  daemon.state.roomId = "!other:example.org";
  await assert.rejects(get(db, a.sha256), /referenced in !fleet:example\.org, not in the configured room/);
  const other = await putBlob(db, blobConfigFromEnv(), path);
  assert.equal(other.deduplicated, false);
  assert.equal(count(db, "blob_refs"), 2);
});

test("a cached file must be transferable under this daemon's current hello", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon });
  const path = file(t, "cached.bin", Buffer.alloc(32));
  const ref = await putBlob(db, blobConfigFromEnv(), path);
  const ops = daemon.state.ops;
  for (const [advertised, limit, expected] of [
    [ops.filter((op) => op !== "send_file"), 32, /does not advertise/],
    [ops.filter((op) => op !== "fetch_file"), 32, /does not advertise/],
    [ops, 31, /over safehoused's limit of 31 bytes/],
  ]) {
    daemon.state.ops = advertised;
    daemon.state.maxFileBytes = limit;
    await assert.rejects(putBlob(db, blobConfigFromEnv(), path), expected);
    await assert.rejects(sendWith(db, squad, "cached attachment", [path]), expected);
  }
  assert.equal(count(db, "messages"), 0);
  daemon.state.maxFileBytes = 32;
  const accepted = await sendWith(db, squad, "cached attachment", [path]);
  assert.equal(parseHandoff(accepted.body).attachments[0].sha256, ref.sha256);
  assert.equal(daemon.uploads().length, 1);
});

test("a cache hit checks the transport recorded for the event", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon });
  const path = file(t, "opaque.bin", png("opaque"));
  const opaque = { ...loadArtifact(path), media_type: "application/octet-stream" };
  await withOffload(db, () => squad.send("opaque image bytes", "handoff", { files: [opaque] }));
  assert.equal(db.prepare("SELECT transport FROM blob_refs").get().transport, "file");

  // A fresh path-based put recognizes PNG, but this event still needs fetch_file.
  daemon.state.ops = ["hello", "send_image", "fetch_media"];
  await assert.rejects(putBlob(db, blobConfigFromEnv(), path), /does not advertise/);
  assert.equal(daemon.uploads().length, 1);
});

test("evidence: text at the ceiling stays inline, one byte above it and binary files are referenced", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon });
  const card = squad.cardCreate({ title: "t", question: "q" });

  const at = "a".repeat(CEILING);
  const inline = await addFile(db, squad, card.id, file(t, "at.log", at));
  assert.equal(inline.body, at);
  assert.equal(inline.provenance, "run log");
  assert.equal(daemon.requests.length, 0, "nothing inline needs the socket");

  const above = "b".repeat(CEILING + 1);
  const offloaded = await addFile(db, squad, card.id, file(t, "above.log", above));
  assert.deepEqual(JSON.parse(offloaded.body.slice("Attachment: ".length)), {
    name: "above.log",
    media_type: "application/octet-stream",
    size: CEILING + 1,
    sha256: sha256(above),
  });
  assert.equal(offloaded.provenance, "run log");

  const binary = Buffer.concat([Buffer.from([0, 1, 2]), randomBytes(3 * MIB)]);
  await addFile(db, squad, card.id, file(t, "trace.bin", binary));
  const tiny = Buffer.from([0xff, 0x00]);
  await addFile(db, squad, card.id, file(t, "tiny.bin", tiny));
  const image = png("p".repeat(CEILING));
  await addFile(db, squad, card.id, file(t, "plot.png", image));
  assert.equal(daemon.requests.filter((r) => r.op === "send_image").length, 1, "images keep the image RPC");

  for (const data of [Buffer.from(above), binary, tiny, image])
    assert.ok(readStaged(t, await get(db, sha256(data))).equals(data));
  assert.ok(!dump(db).includes(above));
  assert.equal(squad.cardGet(card.id).evidence.length, 5);

  // Inline prose over the ceiling is not a supplied file: refused, not uploaded.
  const before = dump(db);
  const uploads = daemon.uploads().length;
  assert.throws(() => squad.cardEvidenceAdd(card.id, "experiment", "p", "x".repeat(CEILING + 1)), /attach the file/);
  assert.equal(squad.cardEvidenceAdd(card.id, "experiment", "p", "x".repeat(CEILING)).body.length, CEILING);
  assert.notEqual(dump(db), before);
  assert.equal(daemon.uploads().length, uploads);

  // The synchronous write alone never stores what it has not uploaded.
  const artifact = loadArtifact(file(t, "new.log", "z".repeat(CEILING + 1)));
  const rows = count(db, "science_card_evidence");
  assert.throws(() => squad.cardEvidenceAdd(card.id, "experiment", "p", undefined, artifact), /nothing was written/);
  assert.equal(count(db, "science_card_evidence"), rows);
});

test("handoffs: attachments stay inline at the ceiling and are referenced above it", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon });
  const at = "line one\nline two\r\n" + "c".repeat(CEILING - 19);
  const above = "d".repeat(CEILING + 1);
  const binary = randomBytes(2 * MIB);
  const message = await sendWith(db, squad, "done", [
    file(t, "at.txt", at),
    file(t, "above.txt", above),
    file(t, "model.bin", binary),
  ]);
  const parsed = parseHandoff(message.body);
  assert.equal(parsed.body, "done");
  assert.deepEqual(parsed.artifacts, ["out/result.bin"]);
  assert.deepEqual(
    parsed.attachments.map((a) => [a.name, a.size, a.sha256, a.text !== undefined]),
    [
      ["at.txt", CEILING, sha256(at), true],
      ["above.txt", CEILING + 1, sha256(above), false],
      ["model.bin", binary.length, sha256(binary), false],
    ],
  );
  assert.equal(parsed.attachments[0].text, at);
  assert.ok(!dump(db).includes(above));
  const fetches = daemon.requests.length;
  assert.equal(squad.recentHandoffs()[0].attachments.length, 3);
  assert.equal(daemon.requests.length, fetches, "summaries download nothing");
  assert.ok(readStaged(t, await get(db, sha256(binary))).equals(binary));
  assert.equal(count(db, "messages"), 1, "a refused attempt leaves no message");

  await assert.rejects(withOffload(db, () => squad.send("e".repeat(CEILING + 1), "handoff")), /inline ceiling/);
  // A body that merely looks like an attachment header stays a body.
  const lookalike = `Attachment: ${JSON.stringify({ name: "x", media_type: "text/plain", size: 1, sha256: "0".repeat(64) })}\n\nhi`;
  const escaped = squad.send(lookalike, "handoff");
  assert.deepEqual(parseHandoff(escaped.body), { title: null, artifacts: [], body: lookalike });
});

test("Squad.send accepts attachment files and rejects replayed attachment descriptors", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon });
  const path = file(t, "log.bin", Buffer.from([0, 1]));
  const original = await sendWith(db, squad, "done", [path]);
  const fields = parseHandoff(original.body);
  squad.clear();

  await assert.rejects(withOffload(db, () => squad.send(fields.body, "handoff", fields)), /files/);
  assert.equal(count(db, "messages"), 0);
  assert.equal(count(db, "blob_refs"), 0);
  const retry = await sendWith(db, squad, fields.body, [path]);
  assert.deepEqual(parseHandoff(retry.body), fields);
  assert.equal(count(db, "blob_refs"), 1);
});

test("withOffload cannot use a different database's receipts for a handoff", async (t) => {
  const daemon = await mockSafehoused(t);
  const first = room(t, { daemon });
  const second = room(t, { daemon });
  await assert.rejects(
    sendWith(first.db, second.squad, "done", [file(t, "log.bin", Buffer.from([0, 1]))]),
    /same database connection/,
  );
  assert.equal(daemon.uploads().length, 0);
  assert.equal(count(second.db, "messages"), 0);
});

test("a library connection reads its own inline policy and uploads to its own destination", async (t) => {
  const daemon = await mockSafehoused(t);
  const { dir } = room(t, { daemon });
  const other = await mockSafehoused(t);
  room(t, { daemon: other, inline: 12_000 });
  const db = new DatabaseSync(join(dir, "squad.db"));
  t.after(() => db.close());
  const data = "a".repeat(CEILING + 1);
  const msg = await sendWith(db, new Squad(db, "claude"), "done", [file(t, "log.txt", data)]);
  const [attachment] = parseHandoff(msg.body).attachments;
  assert.equal(attachment.text, undefined);
  assert.equal(attachment.sha256, sha256(data));
  assert.equal(daemon.uploads().length, 1);
  assert.equal(other.uploads().length, 0);
});

test("snapshots: inline at the ceiling, archived above it, and read back identically", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon, inline: 10 * MIB });
  const card = squad.cardCreate({ title: "t", question: "q" });
  const stored = (revision) =>
    db.prepare("SELECT content_json FROM node_revisions WHERE card_id = ? AND revision = ?").get(card.id, revision)
      .content_json;
  const ceiling = Buffer.byteLength(stored(1)) + 100;
  writeFileSync(join(process.env.SQUAD_DIR, "offload.json"), JSON.stringify({ enabled: true, inline_bytes: ceiling }));
  await withOffload(db, () => squad.cardUpdate(card.id, { math_model: "" }));
  const base = Buffer.byteLength(stored(2));
  const exactly = "m".repeat(ceiling - base);
  await withOffload(db, () => squad.cardUpdate(card.id, { math_model: exactly }));
  assert.equal(Buffer.byteLength(stored(3)), ceiling);
  assert.equal(daemon.requests.length, 0);

  const above = `${exactly}m`;
  await withOffload(db, () => squad.cardUpdate(card.id, { math_model: above }));
  const stub = JSON.parse(stored(4));
  assert.ok(stub.archived.sha256);
  assert.ok(!stored(4).includes("mmmm"));
  assert.equal(daemon.uploads().length, 1);

  const large = "L".repeat(3 * MIB);
  await withOffload(db, () => squad.cardUpdate(card.id, { math_model: large }));
  const read = (revision) => withArchived(db, (bytes) => squad.nodeRevision(card.id, revision, bytes));
  const fifth = await read(5);
  assert.equal(fifth.content.card.math_model, large);
  assert.equal(fifth.content.card.id, card.id);
  assert.equal(fifth.content.card.created_ts, card.created_ts);
  assert.ok(!stored(5).includes("LLLL"));

  // Evidence after the archive changes the cutoff alone: same bytes, no second upload.
  const uploads = daemon.uploads().length;
  await withOffload(db, () => squad.cardEvidenceAdd(card.id, "experiment", "run", "short"));
  assert.equal(daemon.uploads().length, uploads);
  assert.equal((await read(6)).content.evidence.length, 1);
  assert.equal((await read(5)).content.evidence.length, 0, "the earlier cutoff is unchanged");

  const offline = daemon.requests.length;
  assert.equal(squad.nodeGet(card.id).revisions.length, 6);
  // An edit that changes nothing adds no revision and needs no socket.
  squad.cardUpdate(card.id, { math_model: large });
  assert.equal(daemon.requests.length, offline, "listing downloads nothing");
  assert.equal(count(db, "node_revisions"), 6);
  assert.throws(() => squad.nodeRevision(card.id, 5), /archived in the encrypted room/);

  daemon.state.fetch = (reply) => ({ ...reply, data_base64: Buffer.alloc(reply.size).toString("base64") });
  await assert.rejects(read(5), /SHA-256/);
});

test("an upload that cannot be completed writes nothing, and a retry records one reference", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon });
  const card = squad.cardCreate({ title: "t", question: "q" });
  const source = file(t, "big.log", "f".repeat(CEILING + 1));
  const before = dump(db);
  const attempts = [
    () => addFile(db, squad, card.id, source),
    () => sendWith(db, squad, "done", [source]),
    () => withOffload(db, () => squad.cardUpdate(card.id, { math_model: "g".repeat(CEILING) })),
  ];
  const ok = { ...daemon.state };
  const failures = [
    [{ ops: ["hello", "send_image", "fetch_media"], maxFileBytes: undefined }, /does not advertise send_file/],
    [{ maxFileBytes: 0 }, /max_file_bytes/],
    [{ maxFileBytes: "10" }, /max_file_bytes/],
    [{ maxFileBytes: 100 }, /over safehoused's limit of 100 bytes/],
    [{ encrypted: false }, /encryption is unconfirmed/],
    [{ upload: "reject" }, /refused the file: M_TOO_LARGE/],
    [{ upload: "lose" }, /whether the file reached the room is unknown/],
    [{ ack: (r) => ({ ...r, room_id: "!other:example.org" }) }, /instead of !fleet/],
    [{ ack: (r) => ({ ...r, event_id: "nope" }) }, /without a Matrix event id/],
    [{ ack: (r) => ({ ...r, sha256: "0".repeat(64) }) }, /different SHA-256 or length/],
    [{ ack: (r) => ({ ...r, size: r.size - 1 }) }, /different SHA-256 or length/],
  ];
  for (const [change, expected] of failures) {
    Object.assign(daemon.state, ok, change);
    for (const attempt of attempts) await assert.rejects(attempt, expected);
    assert.equal(dump(db), before, String(expected));
  }
  assert.equal(readFileSync(source, "utf8").length, CEILING + 1);

  Object.assign(daemon.state, ok);
  for (const attempt of attempts) await attempt();
  assert.equal(count(db, "blob_refs"), 2, "one for the file, one for the snapshot");

  // Over the client's own cap: refused before anything is read into a request.
  assert.throws(() => loadArtifact(file(t, "huge.bin", Buffer.alloc(10 * MIB + 1))), /over the limit/);
  process.env.SQUAD_RELAY_SAFEHOUSE_SOCKET = join(scratch(t), "gone.sock");
  await assert.rejects(addFile(db, squad, card.id, file(t, "n.log", "n".repeat(CEILING + 1))), /nothing was written/);
});

test("retrieval publishes nothing for a mismatched, corrupted, malformed or missing file", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db } = room(t, { daemon });
  const put = await putBlob(db, blobConfigFromEnv(), file(t, "x.bin", randomBytes(2048)));
  const staged = () => readdirSync(tmpdir()).filter((n) => /^squad-blob-[A-Za-z0-9]{6}$/.test(n)).length;
  const before = staged();
  for (const [change, expected] of [
    [(r) => ({ ...r, event_id: "$other" }), /answered for event/],
    [(r) => ({ ...r, sha256: "0".repeat(64) }), /reported SHA-256/],
    [(r) => ({ ...r, size: 1 }), /reported 1 bytes/],
    [(r) => ({ ...r, data_base64: "!".repeat(r.data_base64.length) }), /not valid base64/],
    [(r) => ({ ...r, data_base64: r.data_base64.slice(4) }), /shorter than/],
    [(r) => ({ ...r, data_base64: Buffer.alloc(2048).toString("base64") }), /SHA-256 is/],
    [() => ({ ok: false, error: "M_NOT_FOUND" }), /M_NOT_FOUND/],
  ]) {
    daemon.state.fetch = change;
    await assert.rejects(get(db, put.sha256), expected);
  }
  daemon.state.fetch = null;
  daemon.state.ops = ["hello", "send_image", "fetch_media"];
  await assert.rejects(get(db, put.sha256), /does not advertise/);
  assert.equal(staged(), before);
});

test("with offload off or no target, writes stay local and open no socket", async (t) => {
  const daemon = await mockSafehoused(t);
  for (const options of [{ daemon, offload: false }, { offload: true }]) {
    await t.test(options.offload ? "opted in, no target" : "target, not opted in", async (t) => {
      const { db, squad } = room(t, options);
      const card = squad.cardCreate({ title: "t", question: "q", math_model: "m".repeat(5000) });
      const long = "b".repeat(5000);
      assert.equal(squad.cardEvidenceAdd(card.id, "experiment", "p", long).body, long);
      squad.send(long, "handoff", { artifacts: ["missing/file.txt"] });
      const small = await addFile(db, squad, card.id, file(t, "s.log", "small"));
      assert.equal(small.body, "small");
      assert.equal(squad.nodeRevision(card.id, 3).content.card.math_model.length, 5000);
      // A file with no inline form has nowhere to go.
      await assert.rejects(addFile(db, squad, card.id, file(t, "b.bin", Buffer.from([0]))), /offload, which is off here/);
      assert.equal(count(db, "blob_refs"), 0);
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 13);
      assert.ok(!db.prepare("PRAGMA table_info(blob_refs)").all().some((c) => c.name === "transport"));
      assert.equal(daemon.requests.length, 0);
    });
  }
});

test("an unusable offload setting is reported", async (t) => {
  const { dir, squad } = room(t, { offload: false });
  for (const text of ["{", '{"enabled":"yes"}', '{"enabled":true,"inline":1}', '{"inline_bytes":0}']) {
    writeFileSync(join(dir, "offload.json"), text);
    assert.throws(() => squad.cardCreate({ title: "t", question: "q" }), /offload: invalid setting/, text);
  }
});

test("mixed references and archived revisions survive export, import and clear", async (t) => {
  const daemon = await mockSafehoused(t);
  const source = room(t, { daemon });
  const card = source.squad.cardCreate({ title: "t", question: "q" });
  const image = png("an image");
  await putBlob(source.db, blobConfigFromEnv(), file(t, "i.png", image));
  const data = randomBytes(2048);
  await addFile(source.db, source.squad, card.id, file(t, "d.bin", data));
  await withOffload(source.db, () => source.squad.cardUpdate(card.id, { math_model: "m".repeat(CEILING) }));
  const backup = join(scratch(t), "backup.db");
  await source.squad.exportRoom(backup);

  const dest = room(t, { daemon });
  assert.equal(dest.squad.importRoom(backup).blob_refs, 3);
  assert.ok(readStaged(t, await get(dest.db, sha256(image))).equals(image));
  assert.ok(readStaged(t, await get(dest.db, sha256(data))).equals(data));
  const revision = await withArchived(dest.db, (bytes) => dest.squad.nodeRevision(card.id, 3, bytes));
  assert.equal(revision.content.card.math_model, "m".repeat(CEILING));
  assert.equal(revision.content.evidence.length, 1);
  dest.squad.clear();
  assert.equal(count(dest.db, "blob_refs"), 0);

  const local = room(t, { daemon, offload: false });
  assert.throws(() => local.squad.importRoom(backup), /Enable offload/);
  assert.equal(local.db.prepare("PRAGMA user_version").get().user_version, 13);
  assert.equal(count(local.db, "blob_refs"), 0);
  assert.equal(count(local.db, "node_revisions"), 0);
  process.env.SQUAD_OFFLOAD = "1";
  const mismatched = new DatabaseSync(backup);
  mismatched.exec("PRAGMA user_version = 13");
  assert.throws(() => local.squad.importRoom(backup), /blob_refs does not match/);
  mismatched.exec("PRAGMA user_version = 14; ALTER TABLE blob_refs RENAME COLUMN transport TO old_transport");
  assert.throws(() => local.squad.importRoom(backup), /blob_refs does not match/);
  assert.equal(local.db.prepare("PRAGMA user_version").get().user_version, 13);
  assert.equal(count(local.db, "node_revisions"), 0);
  mismatched.exec("ALTER TABLE blob_refs RENAME COLUMN old_transport TO transport");
  mismatched.close();
  assert.equal(local.squad.importRoom(backup).blob_refs, 3);
  assert.equal(local.db.prepare("PRAGMA user_version").get().user_version, 14);
  assert.ok(readStaged(t, await get(local.db, sha256(data))).equals(data));
});

// Frozen v13 schema and positional import from 0d76cc1. Keep independent
// of this build's table definition and named-column import.
const V13_REFS = `
  CREATE TABLE blob_refs (
    sha256 TEXT NOT NULL,
    room_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
    filename TEXT NOT NULL,
    created_ts TEXT NOT NULL,
    PRIMARY KEY (room_id, sha256)
  );
  PRAGMA user_version = 13;`;

async function checkV13Room(dir, backup) {
  // To exercise the full old build, set SQUAD_V13_DIST to its compiled dist
  // directory. The frozen SQL below also runs in shallow CI checkouts.
  if (process.env.SQUAD_V13_DIST) {
    const dist = process.env.SQUAD_V13_DIST;
    const legacy = await import(pathToFileURL(join(dist, "db.js")).href);
    const { Squad: OldSquad } = await import(pathToFileURL(join(dist, "core.js")).href);
    assert.equal(legacy.SCHEMA_VERSION, 13);
    legacy.openDbReadOnly().close();
    legacy.openExistingRoom(dir).close();
    const db = legacy.openDb();
    try {
      const before = snapshotOf(db, "blob_refs");
      const squad = new OldSquad(db, "claude");
      squad.clear();
      assert.equal(squad.importRoom(backup).blob_refs, 1);
      assert.deepEqual(snapshotOf(db, "blob_refs"), before);
    } finally {
      db.close();
    }
  }
  const old = new DatabaseSync(join(dir, "squad.db"));
  try {
    assert.equal(old.prepare("PRAGMA user_version").get().user_version, 13);
    assert.deepEqual(old.prepare("PRAGMA table_info(blob_refs)").all().map((c) => c.name),
      ["sha256", "room_id", "event_id", "size", "content_type", "filename", "created_ts"]);
    old.prepare("ATTACH DATABASE ? AS import_src").run(backup);
    old.exec("BEGIN");
    try {
      old.exec("DELETE FROM main.blob_refs; INSERT INTO main.blob_refs SELECT * FROM import_src.blob_refs");
      assert.equal(count(old, "blob_refs"), 1);
      assert.throws(() => old.exec("UPDATE blob_refs SET content_type = 'text/plain'"), /CHECK constraint failed/);
    } finally {
      old.exec("ROLLBACK");
    }
  } finally {
    old.close();
  }
}

test("offload off preserves a v13 room and its positional import, even with a target", async (t) => {
  const daemon = await mockSafehoused(t);
  const { dir, db } = room(t, { daemon });
  db.exec("DROP TABLE blob_refs;" + V13_REFS);
  db.close();
  process.env.SQUAD_OFFLOAD = "0";
  const refused = await cli(["downgrade", "--to", "13"], envFor(dir));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /disable offload first/);
  const unchanged = openDbReadOnly();
  assert.equal(unchanged.prepare("PRAGMA user_version").get().user_version, 13);
  unchanged.close();
  const reopened = openDb();
  const image = png("legacy");
  const ref = await putBlob(reopened, blobConfigFromEnv(), file(t, "i.png", image));
  assert.equal(ref.transport, "image");
  assert.ok(readStaged(t, await get(reopened, ref.sha256)).equals(image));
  const backup = join(scratch(t), "backup.db");
  await new Squad(reopened, "claude").exportRoom(backup);
  reopened.close();
  await checkV13Room(dir, backup);
  openExistingRoom(dir).close();
  await checkV13Room(dir, backup);
  assert.equal(daemon.uploads().length, 1);
  const local = openDb();
  t.after(() => local.close());
  await assert.rejects(putBlob(local, blobConfigFromEnv(), file(t, "data.bin", "data")), /Enable offload/);
  assert.equal(daemon.uploads().length, 1);
  assert.equal(local.prepare("PRAGMA user_version").get().user_version, 13);
});

test("v13 images survive upgrade, import into a migrated room and explicit downgrade", async (t) => {
  const daemon = await mockSafehoused(t);
  const { dir, db, squad } = room(t, { daemon, offload: false });
  const image = png("legacy");
  const ref = await putBlob(db, blobConfigFromEnv(), file(t, "i.png", image));
  const backup = join(scratch(t), "backup.db");
  await squad.exportRoom(backup);
  db.close();

  process.env.SQUAD_OFFLOAD = "1";
  const migrated = openDb();
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 14);
  assert.equal(migrated.prepare("SELECT transport FROM blob_refs").get().transport, "image");
  assert.ok(readStaged(t, await get(migrated, ref.sha256)).equals(image));
  const dest = new Squad(migrated, "claude");
  dest.clear();
  assert.equal(dest.importRoom(backup).blob_refs, 1);
  assert.ok(readStaged(t, await get(migrated, ref.sha256)).equals(image));
  assert.throws(() => downgradeToV13(migrated), /disable offload first/);
  migrated.close();

  process.env.SQUAD_OFFLOAD = "0";
  const disabled = openDb();
  assert.equal(disabled.prepare("PRAGMA user_version").get().user_version, 14);
  disabled.close();
  const result = await cli(["downgrade", "--to", "13"], envFor(dir, { SQUAD_OFFLOAD: "0" }));
  assert.equal(result.status, 0, result.stderr);
  await checkV13Room(dir, backup);
  const readOnly = openDbReadOnly();
  assert.equal(readOnly.prepare("PRAGMA user_version").get().user_version, 13);
  readOnly.close();
  const reopened = openDb();
  t.after(() => reopened.close());
  assert.ok(readStaged(t, await get(reopened, ref.sha256)).equals(image));
  downgradeToV13(reopened);
  assert.equal(daemon.uploads().length, 1);
});

test("downgrade refuses incompatible records and rolls back a failed table copy", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon });
  const card = await withOffload(db, () => squad.cardCreate({ title: "t", question: "q".repeat(CEILING) }));
  process.env.SQUAD_OFFLOAD = "0";
  const before = dump(db);
  assert.throws(() => downgradeToV13(db), /cannot preserve file references/);
  assert.equal(dump(db), before);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 14);
  assert.equal((await withArchived(db, (bytes) => squad.nodeRevision(card.id, 1, bytes))).content.card.question,
    "q".repeat(CEILING));
  db.exec("DELETE FROM blob_refs");
  assert.throws(() => downgradeToV13(db), /archived node revisions/);
  squad.clear();
  db.exec("INSERT INTO blob_refs VALUES ('a', 'b', 'c', 1, 'text/plain', 'f', 'ts', 'image')");
  assert.throws(() => downgradeToV13(db), /CHECK constraint failed/);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 14);
  assert.equal(db.prepare("SELECT content_type FROM blob_refs").get().content_type, "text/plain");
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'blob_refs_new'").get(), undefined);
});

test("import never puts a backup's column names into SQL", async (t) => {
  const source = room(t, { offload: false });
  const backup = join(scratch(t), "backup.db");
  await source.squad.exportRoom(backup);
  const planted = join(scratch(t), "planted.db");
  // Unescaped, this name closes the column list, completes the INSERT (nine
  // values: the eight columns plus the repeated `sha256`) and runs the ATTACH.
  const hostile =
    `sha256") SELECT 1, 1, 1, 1, 1, 1, 1, 1, 1 WHERE 0; ` + `ATTACH DATABASE '${planted}' AS planted; --`;
  const crafted = new DatabaseSync(backup);
  crafted.exec(`ALTER TABLE blob_refs ADD COLUMN "${hostile.replaceAll('"', '""')}" TEXT`);
  crafted
    .prepare("INSERT INTO blob_refs (sha256, room_id, event_id, size, content_type, filename, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("a".repeat(64), ROOM_ID, "$e1", 1, "image/png", "i.png", "2026-01-01T00:00:00.000Z");
  crafted.close();

  const dest = room(t, { offload: false });
  const counts = dest.squad.importRoom(backup);
  assert.equal(existsSync(planted), false);
  assert.equal(counts.blob_refs, 1);
});

/** Run the CLI without blocking the event loop the mock daemon answers on. */
function cli(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", CLI, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
  });
}

const envFor = (dir, extra = {}) => ({
  PATH: process.env.PATH,
  HOME: dirname(dir),
  TMPDIR: tmpdir(),
  SQUAD_DIR: dir,
  SQUAD_PERSONA: "claude",
  SQUAD_OFFLOAD: "1",
  SQUAD_OFFLOAD_INLINE_BYTES: String(CEILING),
  ...extra,
});

test("the CLI renders a many-line attachment on send and history read", async (t) => {
  const { dir, db } = room(t);
  const env = envFor(dir, { SQUAD_OFFLOAD_INLINE_BYTES: String(MIB) });
  const lineCount = 140_000;
  const path = file(t, "readings.txt", "42\n".repeat(lineCount));
  const sent = await cli(["send", "--handoff", "--attach", path, "done"], env);
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(count(db, "messages"), 1);
  const read = await cli(["read"], env);
  assert.equal(read.status, 0, read.stderr);
  const rendered = "    42\n".repeat(lineCount) + "    \n";
  assert.ok(sent.stdout.endsWith(rendered), "send indents every line including the trailing empty line");
  assert.equal(read.stdout, sent.stdout);
});

test("an upload retry uses the inline ceiling of the open database after its room symlink switches", async (t) => {
  const daemon = await mockSafehoused(t);
  const first = room(t, { daemon });
  const second = room(t, { daemon, inline: 12_000 });
  const link = join(scratch(t), "room");
  symlinkSync(first.dir, link, "dir");
  symlinkSync(second.dir, link + ".next", "dir");
  daemon.state.ack = (ack) => {
    renameSync(link + ".next", link);
    return ack;
  };
  const title = "x".repeat(2600);
  const result = await cli(["node", "create", title], envFor(link, { SQUAD_OFFLOAD_INLINE_BYTES: "" }));
  assert.equal(result.status, 0, result.stderr);
  const revision = JSON.parse(first.db.prepare("SELECT content_json FROM node_revisions").get().content_json);
  assert.equal(revision.archived?.sha256, first.db.prepare("SELECT sha256 FROM blob_refs").get().sha256);
  const announcement = first.db.prepare("SELECT body FROM messages").get().body;
  assert.ok(Buffer.byteLength(announcement) <= CEILING);
  assert.equal(count(second.db, "science_cards"), 0);
});

test("an upload stops if a new room replaces the open database at its original path", async (t) => {
  const daemon = await mockSafehoused(t);
  const first = room(t, { daemon });
  const second = room(t, { daemon, inline: 12_000 });
  daemon.state.ack = (ack) => {
    renameSync(first.dir, first.dir + ".old");
    renameSync(second.dir, first.dir);
    return ack;
  };
  const result = await cli(["node", "create", "x".repeat(2600)], envFor(first.dir, { SQUAD_OFFLOAD_INLINE_BYTES: "" }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /room .*changed|room .*moved/);
  for (const { db } of [first, second]) {
    assert.equal(count(db, "science_cards"), 0);
    assert.equal(count(db, "blob_refs"), 0);
  }
});

test("a symlinked squad.db still uses the settings beside the link", async (t) => {
  const daemon = await mockSafehoused(t);
  const storage = room(t, { offload: false });
  const dir = scratch(t);
  symlinkSync(join(storage.dir, "squad.db"), join(dir, "squad.db"));
  writeFileSync(join(dir, "offload.json"), JSON.stringify({ enabled: true, inline_bytes: CEILING }));
  writeFileSync(join(dir, "safehouse.json"), JSON.stringify({ room: ROOM, socket: daemon.socketPath }));
  const env = envFor(dir, { SQUAD_OFFLOAD: "", SQUAD_OFFLOAD_INLINE_BYTES: "" });
  const result = await cli(["node", "create", "x".repeat(2600)], env);
  assert.equal(result.status, 0, result.stderr);
  const revision = JSON.parse(storage.db.prepare("SELECT content_json FROM node_revisions").get().content_json);
  assert.equal(revision.archived?.sha256, storage.db.prepare("SELECT sha256 FROM blob_refs").get().sha256);
});

test("a handoff checks all references in the consuming transaction after concurrent writes", async (t) => {
  for (const change of ["clear", "remove first reference"]) {
    await t.test(change, async (t) => {
      const daemon = await mockSafehoused(t);
      const { db, dir, squad } = room(t, { daemon });
      const first = Buffer.from([0, 1]);
      const second = Buffer.from([0, 2]);
      const args = ["send", "--handoff", "--attach", file(t, "first.bin", first),
        "--attach", file(t, "second.bin", second), "done"];
      // The CLI has its own database connection. Modify the room while its
      // second upload is awaiting the reply, after its first reference exists.
      daemon.state.ack = (ack) => {
        if (daemon.uploads().length === 2) {
          assert.equal(count(db, "blob_refs"), 1);
          if (change === "clear") squad.clear();
          else db.prepare("DELETE FROM blob_refs WHERE sha256 = ?").run(sha256(first));
        }
        return ack;
      };
      const failed = await cli(args, envFor(dir));
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, change === "clear" ? /room was cleared/ : /reference .* changed/);
      assert.equal(count(db, "messages"), 0);
      if (change === "clear") assert.equal(count(db, "blob_refs"), 0);

      const retry = await cli(args, envFor(dir));
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(count(db, "messages"), 1);
      const { attachments } = parseHandoff(db.prepare("SELECT body FROM messages").get().body);
      assert.deepEqual(attachments.map((a) => a.sha256), [sha256(first), sha256(second)]);
      for (const bytes of [first, second]) assert.deepEqual(readStaged(t, await get(db, sha256(bytes))), bytes);
    });
  }
});

test("a handoff stops before sending further bytes when its Matrix destination changes", async (t) => {
  for (const change of ["configuration", "alias resolution"]) {
    await t.test(change, async (t) => {
      const daemon = await mockSafehoused(t);
      const other = await mockSafehoused(t);
      other.state.roomId = "!other:example.org";
      const { db, dir, squad } = room(t, { daemon });
      daemon.state.ack = (ack) => {
        if (change === "configuration") {
          writeFileSync(join(dir, "safehouse.json"), JSON.stringify({ socket: other.socketPath, room: other.state.roomId }));
        } else {
          daemon.state.roomId = other.state.roomId;
        }
        return ack;
      };
      await assert.rejects(sendWith(db, squad, "done", [
        file(t, "first.bin", Buffer.from([0, 1])), file(t, "second.bin", Buffer.from([0, 2])),
      ]), /destination changed/);
      assert.deepEqual(daemon.uploads().map((r) => r.room), [ROOM_ID]);
      assert.equal(other.uploads().length, 0);
      assert.equal(count(db, "messages"), 0);
    });
  }
});

test("node compact leaves the adopted revision of an upgraded room local", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, dir, squad } = room(t, { daemon, offload: false });
  const question = "old baseline".repeat(CEILING);
  const card = squad.cardCreate({ title: "old", question });
  db.exec("DROP TABLE node_integrations; DROP TABLE node_metadata; DROP TABLE node_revisions; PRAGMA user_version=5");
  db.close();
  const migrated = openDb();
  t.after(() => migrated.close());
  const baseline = () => migrated.prepare("SELECT origin, content_json FROM node_revisions WHERE card_id = ?").get(card.id);
  const before = baseline();
  assert.equal(before.origin, "adopted");
  assert.equal(JSON.parse(before.content_json).card.question, question);
  const compact = await cli(["node", "compact"], envFor(dir));
  assert.equal(compact.status, 0, compact.stderr);
  assert.equal(JSON.parse(compact.stdout).archived_revisions, 0);
  assert.deepEqual(baseline(), before);
  assert.equal(daemon.requests.length, 0);
});

test("node compact rechecks revision origin before each upload and before replacing its content", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, dir, squad } = room(t, { daemon, offload: false });
  for (const name of ["first", "next", "last"]) squad.cardCreate({ title: name, question: name.repeat(CEILING) });
  const rows = () => db.prepare("SELECT content_json FROM node_revisions ORDER BY card_id").all();
  const before = rows();
  daemon.state.ack = (ack) => {
    // Both were candidates at selection. One has an upload in flight, and
    // the next has yet to send any bytes.
    if (daemon.uploads().length === 1)
      db.exec("UPDATE node_revisions SET origin = 'adopted' WHERE card_id IN (1, 2)");
    return ack;
  };
  const compact = await cli(["node", "compact"], envFor(dir));
  assert.equal(compact.status, 0, compact.stderr);
  assert.equal(JSON.parse(compact.stdout).archived_revisions, 1);
  assert.deepEqual(daemon.uploads().map((req) => req.filename), ["node-1-snapshot.json", "node-3-snapshot.json"]);
  const after = rows();
  assert.deepEqual(after.slice(0, 2), before.slice(0, 2));
  assert.ok(JSON.parse(after[2].content_json).archived.sha256);
});

test("room doctor counts exactly the revisions node compact can archive, without the socket or a write", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, dir, squad } = room(t, { offload: false });
  const big = "é".repeat(CEILING);
  const cardIds = Array.from({ length: 10 }, (_, i) => squad.cardCreate({ title: `c${i}`, question: big }).id);
  const small = squad.cardCreate({ title: "small", question: "small" }).id;
  const [created, edited, adopted, legacy, archived, malformed, cardless, atCeiling, textCard, listCard] = cardIds;
  const read = (id) => db.prepare("SELECT content_json FROM node_revisions WHERE card_id = ?").get(id).content_json;
  const write = (id, content_json) =>
    db.prepare("UPDATE node_revisions SET content_json = ? WHERE card_id = ?").run(content_json, id);
  db.prepare("UPDATE node_revisions SET origin = 'edited', ts = '2020-01-02T00:00:00.000Z' WHERE card_id = ?").run(edited);
  db.prepare("UPDATE node_revisions SET origin = 'adopted', ts = '2019-01-01T00:00:00.000Z' WHERE card_id = ?").run(adopted);
  write(legacy, JSON.stringify({ ...JSON.parse(read(legacy)), evidence: [], transitions: [] }));
  write(archived, JSON.stringify({ archived: { sha256: "0".repeat(64), size: 1 }, id: archived, pad: big }));
  write(malformed, `{${big}`);
  write(cardless, JSON.stringify({ card: null, pad: big }));
  write(textCard, JSON.stringify({ ...JSON.parse(read(textCard)), card: big }));
  write(listCard, JSON.stringify({ ...JSON.parse(read(listCard)), card: [big] }));
  // Exactly at the ceiling in bytes: eligibility is strictly above it.
  const padded = (length) => JSON.stringify({ card: { question: "a".repeat(length) } });
  write(atCeiling, padded(CEILING - Buffer.byteLength(padded(0))));
  assert.equal(Buffer.byteLength(read(atCeiling)), CEILING);
  assert.ok(Buffer.byteLength(read(small)) <= CEILING);
  const eligible = [created, edited];
  const bytes = eligible.reduce((sum, id) => sum + Buffer.byteLength(read(id)), 0);
  assert.ok(bytes > eligible.reduce((sum, id) => sum + read(id).length, 0), "the fixture is multibyte");

  const offloadFindings = (report) =>
    report.findings.filter((f) => f.category === "storage_bloat" && /offloaded/.test(f.summary));
  const off = squad.roomDoctor();
  assert.equal(off.storage.archivable_revisions, null);
  assert.deepEqual(offloadFindings(off), []);

  writeFileSync(join(dir, "offload.json"), JSON.stringify({ enabled: true, inline_bytes: CEILING }));
  const noTarget = envFor(dir);
  const withoutTarget = await cli(["doctor", "--room", "--json"], noTarget);
  assert.equal(withoutTarget.status, 0, withoutTarget.stderr);
  assert.equal(JSON.parse(withoutTarget.stdout).storage.archivable_revisions, null);
  assert.deepEqual(offloadFindings(JSON.parse(withoutTarget.stdout)), []);

  const unreachable = envFor(dir, {
    SQUAD_RELAY_SAFEHOUSE_SOCKET: join(dir, "absent.sock"),
    SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM,
  });
  const state = () => ({
    version: db.prepare("PRAGMA user_version").get().user_version,
    schema: db.prepare("SELECT sql FROM sqlite_schema ORDER BY name").all(),
    revisions: db.prepare("SELECT * FROM node_revisions ORDER BY card_id").all(),
    sessions: db.prepare("SELECT * FROM sessions").all(),
    changes: db.prepare("PRAGMA data_version").get().data_version,
  });
  const before = state();
  assert.equal(before.version, 13);
  const json = await cli(["doctor", "--room", "--json"], unreachable);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(report.storage.archivable_revisions, {
    count: 2,
    payload_bytes: bytes,
    oldest_ts: "2020-01-02T00:00:00.000Z",
  });
  const [finding] = offloadFindings(report);
  assert.equal(finding.severity, "info");
  assert.match(finding.next_step, /squad node compact/);
  assert.match(finding.next_step, new RegExp(`^First repair revision 1 of science card ${malformed}:`));
  assert.deepEqual(report.storage.unreadable_revisions, [{ card_id: malformed, revision: 1 }]);
  const text = await cli(["doctor", "--room"], unreachable);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, new RegExp(`archivable node_revisions \\(offload active\\): 2 \\(.*, ${bytes} bytes\\)`));
  assert.match(text.stdout, /can be offloaded/);
  const reachable = await cli(["doctor", "--room", "--json"], {
    ...unreachable,
    SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath,
  });
  assert.equal(reachable.status, 0, reachable.stderr);
  assert.equal(JSON.parse(reachable.stdout).storage.archivable_revisions.count, 2);
  assert.equal(daemon.requests.length, 0);
  assert.deepEqual(state(), before);

  const client = new Client({ name: "offload-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI], env: unreachable }));
  t.after(() => client.close());
  const mcp = await client.callTool({ name: "squad_room_doctor", arguments: {} });
  assert.ok(!mcp.isError, JSON.stringify(mcp));
  assert.deepEqual(
    JSON.parse(mcp.content[0].text).storage.archivable_revisions,
    report.storage.archivable_revisions,
  );

  // The recommended command fails on the damaged row until it is repaired, as the finding says.
  const online = { ...unreachable, SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath };
  const blocked = await cli(["node", "compact"], online);
  assert.equal(blocked.status, 1);
  assert.equal(daemon.requests.length, 0);
  const damaged = read(malformed);
  const kept = [textCard, listCard].map(read);
  write(malformed, JSON.stringify({ card: null }));
  const repaired = squadReport(await cli(["doctor", "--room", "--json"], online));
  assert.deepEqual(repaired.storage.unreadable_revisions, []);
  assert.doesNotMatch(offloadFindings(repaired)[0].next_step, /repair/);
  const compact = await cli(["node", "compact"], online);
  assert.equal(compact.status, 0, compact.stderr);
  for (const id of eligible) assert.ok(JSON.parse(read(id)).archived);
  assert.deepEqual([textCard, listCard].map(read), kept);
  write(malformed, damaged);

  // Unusable settings cost only the offload section.
  const broken = [
    { ...unreachable, SQUAD_OFFLOAD: "yes" },
    { ...unreachable, SQUAD_OFFLOAD_INLINE_BYTES: "none" },
    noTarget, // with a half-configured target, below
    unreachable, // with a malformed offload.json, below
  ];
  broken[2] = { ...noTarget, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM };
  for (const [i, env] of broken.entries()) {
    if (i === 3) writeFileSync(join(dir, "offload.json"), "{not json");
    const result = await cli(["doctor", "--room"], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /== Storage ==/);
    assert.match(result.stdout, /uncompacted snapshot|uncompacted pre-0\.19\.50/);
    assert.doesNotMatch(result.stdout, /can be offloaded|archivable node_revisions/);
  }
});

test("room doctor warns from 10 MiB and clears once node compact has archived the revisions", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, dir, squad } = room(t, { daemon, offload: false });
  squad.cardCreate({ title: "big", question: "q".repeat(CEILING) });
  writeFileSync(join(dir, "offload.json"), JSON.stringify({ enabled: true, inline_bytes: CEILING }));
  const env = envFor(dir, { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM });
  const doctor = async () => {
    const result = await cli(["doctor", "--room", "--json"], env);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    return {
      archivable: report.storage.archivable_revisions,
      findings: report.findings.filter((f) => f.category === "storage_bloat" && /offloaded/.test(f.summary)),
    };
  };
  const stored = () => db.prepare("SELECT content_json FROM node_revisions").get().content_json;
  const resize = (size) => {
    const snapshot = JSON.parse(stored());
    snapshot.card.question = "";
    snapshot.card.question = "q".repeat(size - Buffer.byteLength(JSON.stringify(snapshot)));
    db.prepare("UPDATE node_revisions SET content_json = ?").run(JSON.stringify(snapshot));
    assert.equal(Buffer.byteLength(stored()), size);
  };
  resize(10 * MIB - 1);
  assert.equal((await doctor()).findings[0].severity, "info");
  resize(10 * MIB);
  assert.equal((await doctor()).findings[0].severity, "warning");

  resize(4 * CEILING);
  const compact = await cli(["node", "compact"], env);
  assert.equal(compact.status, 0, compact.stderr);
  assert.equal(JSON.parse(compact.stdout).archived_revisions, 1);
  assert.deepEqual(await doctor(), { archivable: { count: 0, payload_bytes: 0, oldest_ts: null }, findings: [] });
});

function squadReport(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("room doctor and node compact leave out a revision too large to upload", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, dir, squad } = room(t, { daemon, offload: false });
  // The oversized one comes first, so compact has to get past it.
  for (const size of [11 * MIB, 5 * MIB, 5 * MIB]) squad.cardCreate({ title: "big", question: "q".repeat(size) });
  writeFileSync(join(dir, "offload.json"), JSON.stringify({ enabled: true, inline_bytes: CEILING }));
  const env = envFor(dir, { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM });
  const rows = () => db.prepare("SELECT content_json FROM node_revisions ORDER BY card_id").all();
  const before = rows();
  const bytes = before.slice(1).reduce((sum, row) => sum + Buffer.byteLength(row.content_json), 0);
  const report = squadReport(await cli(["doctor", "--room", "--json"], env));
  assert.equal(report.storage.archivable_revisions.count, 2);
  assert.equal(report.storage.archivable_revisions.payload_bytes, bytes);
  assert.equal(report.findings.find((f) => /offloaded/.test(f.summary)).severity, "warning");

  const compact = await cli(["node", "compact"], env);
  assert.equal(compact.status, 0, compact.stderr);
  assert.equal(JSON.parse(compact.stdout).archived_revisions, 2);
  assert.equal(rows()[0].content_json, before[0].content_json);
  const after = squadReport(await cli(["doctor", "--room", "--json"], env));
  assert.equal(after.storage.archivable_revisions.count, 0);
  assert.equal(after.findings.find((f) => /offloaded/.test(f.summary)), undefined);
});

test("room doctor measures archivable revisions in SQLite's stored bytes", async (t) => {
  const { db, dir, squad } = room(t, { offload: false, encoding: "UTF-16le" });
  assert.equal(db.prepare("PRAGMA encoding").get().encoding, "UTF-16le");
  squad.cardCreate({ title: "big", question: "q".repeat(5 * MIB + 1024) });
  writeFileSync(join(dir, "offload.json"), JSON.stringify({ enabled: true, inline_bytes: CEILING }));
  const env = envFor(dir, { SQUAD_RELAY_SAFEHOUSE_SOCKET: join(dir, "absent.sock"), SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM });
  const report = squadReport(await cli(["doctor", "--room", "--json"], env));
  const { bytes } = db.prepare("SELECT LENGTH(CAST(content_json AS BLOB)) AS bytes FROM node_revisions").get();
  assert.ok(bytes >= 10 * MIB);
  assert.equal(report.storage.archivable_revisions.payload_bytes, bytes);
  assert.equal(report.findings.find((f) => /offloaded/.test(f.summary)).severity, "warning");
});

test("positional node create keeps the full question but bounds its announcement in UTF-8 bytes", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, dir, squad } = room(t, { daemon });
  const title = "問🚀".repeat(150);
  const create = await cli(["node", "create", title], envFor(dir));
  assert.equal(create.status, 0, create.stderr);
  const card = squad.cardGet(1);
  assert.equal(card.title, title);
  assert.equal(card.question, title);
  const revision = await withArchived(db, (bytes) => squad.nodeRevision(1, 1, bytes));
  assert.equal(revision.content.card.question, title);
  const messages = db.prepare("SELECT body FROM messages WHERE kind = 'system'").all();
  assert.equal(messages.length, 1);
  const prefix = "claude opened science card #1: ";
  const body = messages[0].body;
  assert.ok(body.startsWith(prefix));
  assert.ok(body.endsWith("…"));
  assert.ok(Buffer.byteLength(body) <= CEILING);
  const preview = body.slice(prefix.length, -1);
  assert.ok(preview.length > 0 && title.startsWith(preview));

  const fits = "a".repeat(CEILING - Buffer.byteLength(prefix));
  const second = await cli(["node", "create", fits], envFor(dir));
  assert.equal(second.status, 0, second.stderr);
  assert.equal(db.prepare("SELECT body FROM messages ORDER BY id DESC LIMIT 1").get().body,
    `claude opened science card #2: ${fits}`);
});

test("the CLI offloads evidence, attachments and snapshots, and reads them back", async (t) => {
  const daemon = await mockSafehoused(t);
  const dir = join(scratch(t), ".squad");
  const env = envFor(dir, { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM });
  const run = async (...args) => {
    const result = await cli(args, env);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  const data = randomBytes(2 * MIB);
  const source = file(t, "run.bin", data);
  const put = JSON.parse(await run("blob", "put", source));
  const got = JSON.parse(await run("blob", "get", put.sha256));
  assert.ok(readStaged(t, got).equals(data));

  await run("card", "create", "does", "it", "offload");
  await run("card", "evidence", "1", "experiment", "bench", "--file", source);
  await run("card", "evidence", "1", "experiment", "bench", `--file=${file(t, "o.log", "o".repeat(CEILING + 1))}`);
  assert.match(await run("card", "show", "1"), new RegExp(`#1 \\[experiment\\] bench .*Attachment: .*${put.sha256}`));
  const note = file(t, "note.txt", "short note");
  await run("send", "--handoff", "--attach", source, "--attach", note, "finished");
  const read = await run("read");
  assert.match(read, new RegExp(`attachment: run\\.bin \\(application/octet-stream, ${data.length} bytes\\): squad blob get ${put.sha256}`));
  assert.match(read, /attachment: note\.txt \(text\/plain, 10 bytes\)\n {4}short note/);

  await run("card", "edit", "1", "--math-model", "M".repeat(CEILING));
  const revision = JSON.parse(await run("node", "revision", "1", "4"));
  assert.equal(revision.content.card.math_model, "M".repeat(CEILING));
  assert.equal(revision.content.evidence.length, 2);
  await run("node", "create", "--json", JSON.stringify({ title: "n", question: "N".repeat(CEILING) }));
  await run("node", "update", "2", "1", JSON.stringify({ dependencies: [1] }));
  await run("card", "transition", "2", "DIVERGE");
  assert.ok(JSON.parse(await run("node", "revision", "2", "3")).content.card.phase === "DIVERGE");

  for (const args of [
    ["card", "evidence", "1", "experiment", "bench", "--file"],
    ["card", "evidence", "1", "experiment", "bench", "--file", source, "and a body"],
    ["send", "--handoff", "--attach"],
  ])
    assert.match((await cli(args, env)).stderr, /usage: squad/, args.join(" "));

  // `node compact` archives the oversized revisions written before the room opted in.
  await cli(["card", "create", "P".repeat(CEILING)], { ...env, SQUAD_OFFLOAD: "0" });
  const report = JSON.parse(await run("node", "compact"));
  assert.equal(report.archived_revisions, 1);
  assert.ok(report.payload_bytes_after < report.payload_bytes_before);
  assert.equal(JSON.parse(await run("node", "revision", "3", "1")).content.card.question, "P".repeat(CEILING));
});

test("the MCP tools offload evidence, attachments and snapshots, and read them back", async (t) => {
  const daemon = await mockSafehoused(t);
  const dir = join(scratch(t), ".squad");
  const env = envFor(dir, { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM });
  const client = new Client({ name: "offload-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI], env }));
  t.after(() => client.close());
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, `${name}: ${JSON.stringify(result)}`);
    return JSON.parse(result.content[0].text);
  };
  const data = randomBytes(2 * MIB);
  const source = file(t, "run.bin", data);
  const put = await call("squad_blob_put", { path: source });
  assert.ok(readStaged(t, await call("squad_blob_get", { sha256: put.sha256 })).equals(data));

  const card = await call("squad_card_create", { title: "t", question: "Q".repeat(CEILING) });
  const evidence = await call("squad_card_evidence_add", {
    card_id: card.id,
    type: "experiment",
    provenance: "bench",
    file: source,
  });
  assert.match(evidence.body, new RegExp(put.sha256));
  const message = await call("squad_send", { body: "finished", kind: "handoff", attachments: [source] });
  assert.equal(parseHandoff(message.body).attachments[0].sha256, put.sha256);
  await call("squad_card_update", { id: card.id, math_model: "m" });
  await call("squad_card_transition", { id: card.id, to_phase: "DIVERGE" });
  const node = await call("squad_node_create", { title: "n", question: "N".repeat(CEILING) });
  await call("squad_node_update", { id: node.id, expected_revision: 1, dependencies: [card.id] });
  assert.equal((await call("squad_node_revision", { id: card.id, revision: 1 })).content.card.question, "Q".repeat(CEILING));
  assert.equal((await call("squad_node_revision", { id: node.id, revision: 2 })).content.dependencies[0], card.id);

  daemon.state.upload = "reject";
  const refused = await client.callTool({
    name: "squad_card_evidence_add",
    arguments: { card_id: card.id, type: "experiment", provenance: "p", file: file(t, "r.bin", randomBytes(64)) },
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /nothing was written: blob put: safehoused refused the file/);
  const chat = await client.callTool({
    name: "squad_send",
    arguments: { body: "x", attachments: [source] },
  });
  assert.equal(chat.isError, true);
});

test("a default-ceiling attachment is relayed within a Matrix event and does not hold back later chat", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, dir, squad } = room(t, { daemon, inline: 64 * 1024 });
  const small = "s".repeat(1024);
  const large = "a".repeat(64 * 1024);
  const message = await sendWith(db, squad, "done", [file(t, "small.txt", small), file(t, "large.txt", large)]);
  squad.send("small chat");
  assert.deepEqual(
    parseHandoff(message.body).attachments.map((a) => [a.name, a.text !== undefined]),
    [["small.txt", true], ["large.txt", false]],
  );
  assert.ok(readStaged(t, await get(db, sha256(large))).equals(Buffer.from(large)));
  const result = await relayOnce(db, safehouseConfigFromEnv(process.env, {}, dir));
  assert.equal(result.shipped, 2, result.error);
  const bodies = daemon.requests.filter((r) => r.op === "send").map((r) => r.body);
  assert.match(bodies[0], new RegExp(sha256(large)));
  assert.match(bodies[1], /small chat/);
  for (const body of bodies) assert.ok(Buffer.byteLength(JSON.stringify(body)) < 20_000);
});

test("with offload off, a room with a safehouse target refuses a handoff the relay could not carry", async (t) => {
  const daemon = await mockSafehoused(t);
  const { db, squad } = room(t, { daemon, offload: false });
  const path = file(t, "large.txt", "a".repeat(20_000));
  await assert.rejects(sendWith(db, squad, "done", [path]), /the safehouse relay carries/);
  assert.equal(count(db, "messages"), 0);
});

test("the MCP relay ships a handoff to the Matrix room of the database that committed it", async (t) => {
  const daemon = await mockSafehoused(t);
  const first = room(t, { daemon });
  const second = room(t, { daemon });
  const other = "#other:example.org";
  writeFileSync(join(second.dir, "safehouse.json"), JSON.stringify({ socket: daemon.socketPath, room: other }));
  const link = join(scratch(t), "room");
  symlinkSync(first.dir, link, "dir");
  symlinkSync(second.dir, link + ".next", "dir");
  daemon.state.ack = (ack) => {
    renameSync(link + ".next", link);
    return ack;
  };
  const env = envFor(link, { SQUAD_OFFLOAD: "", SQUAD_OFFLOAD_INLINE_BYTES: "" });
  const client = new Client({ name: "offload-test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI], env }));
  t.after(() => client.close());
  const result = await client.callTool({
    name: "squad_send",
    arguments: { body: "finished", kind: "handoff", attachments: [file(t, "run.bin", randomBytes(64))] },
  });
  assert.ok(!result.isError, JSON.stringify(result));
  const sends = () => daemon.requests.filter((r) => r.op === "send");
  for (let i = 0; i < 500 && !sends().length; i++) await new Promise((done) => setTimeout(done, 20));
  assert.match(sends()[0]?.body ?? "", /finished/);
  assert.ok(!daemon.requests.some((r) => r.room === other), "nothing reaches the newly selected room");
});

test("a handoff that quoted an attachment record before v14 keeps reading as prose", async (t) => {
  const source = room(t, { offload: false });
  const record = { name: "x", media_type: "text/plain", size: 1, sha256: "0".repeat(64) };
  // Stored verbatim by v13, which had no attachment headers to escape.
  for (const literal of [`Attachment: ${JSON.stringify(record)}\n\nwas cited`,
    `Title: t\nAttachment: ${JSON.stringify(record)}\n\nwas cited`]) {
    source.squad.send("placeholder", "handoff");
    source.db.prepare("UPDATE messages SET body = ? WHERE id = (SELECT MAX(id) FROM messages)").run(literal);
  }
  source.db.exec("PRAGMA user_version = 13");
  const backup = join(scratch(t), "backup.db");
  await source.squad.exportRoom(backup);
  const dest = room(t, { offload: false });
  dest.squad.importRoom(backup);
  for (const { squad } of [source, dest]) {
    for (const handoff of squad.recentHandoffs()) {
      assert.equal(handoff.attachments, undefined);
      assert.match(handoff.body, /Attachment: .*\n\nwas cited$/);
    }
  }
});
