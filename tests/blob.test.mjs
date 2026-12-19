import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { openDb, ROOM_TABLES } from "../dist/db.js";
import {
  MAX_BLOB_BYTES,
  blobConfigFromEnv,
  getBlob,
  putBlob,
  readImageBytes,
  readImageFile,
  safeBlobFilename,
  sniffImageType,
} from "../dist/blobs.js";

// Content-addressed image artifacts over the safehouse socket (#454): every
// case here talks to a mock safehoused bound to a Unix socket in a temporary
// directory -- never a real daemon, a homeserver, or a network. The mock speaks
// the protocol the real daemon does (safehoused/src/rpc.rs): `hello` gated by a
// persona allowlist, newline-delimited JSON replies that echo the request id,
// `send_image` answering `{ok, event_id, room_id}` and `fetch_media` answering
// `{ok, event_id, content_type, name, size, data_base64}` with no room id, and
// the daemon's own validation of an uploaded image.

const ROOM = "#fleet:example.org";
const ROOM_ID = "!fleet:example.org";
const TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG: the eight-byte signature and whatever follows it. */
const png = (payload = "png body") => Buffer.concat([PNG_SIGNATURE, Buffer.from(payload)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg body")]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.from("gif body")]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** What safehoused's fetch_media reports for stored bytes: the type the bytes say, never the sender's claim. */
function sniff(data) {
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  const head = data.subarray(0, 6).toString("latin1");
  if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  if (data.length > 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP")
    return "image/webp";
  return null;
}

/** A mock safehoused that stores uploaded images and serves them back over fetch_media. */
async function mockSafehoused(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "squad-sh-image-"));
  const socketPath = join(dir, "safehoused.sock");
  const state = {
    members: { ok: true, room_id: ROOM_ID, members: [] },
    listing: { ok: true, rooms: [{ room_id: ROOM_ID, name: "Fleet", encrypted: true }] },
    personas: opts.personas ?? ["squad"],
    onHello: null,
    /** How `send_image` is answered once the daemon's own validation passed: "ack", "reject", "hang", "drop", or "loseAck" (stored, then the socket closes before the reply). */
    image: "ack",
    imageError: "sending image to room: M_UNKNOWN",
    /** How `fetch_media` is answered: "ok", "reject", "hang" or "drop". */
    media: "ok",
    mediaError: "M_NOT_FOUND: the event is not in this room",
    /** Replaces the `send_image` reply body: `ack({ ok, event_id, room_id })`. */
    ack: null,
    /** Replaces the `fetch_media` reply body: `fetch({ ok, event_id, content_type, name, size, data_base64 })`. */
    fetch: null,
    /** Milliseconds before each image reply, so two transfers can be in flight at once. */
    delay: 0,
    /** Added to the id of every image reply, to desync the stream after the handshake. */
    idOffset: 0,
    /** Async push lines written before each reply. */
    pushes: 0,
  };
  const requests = [];
  /** event id -> the image the room holds. */
  const stored = new Map();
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
    const reply = (body, offset = 0) => {
      for (let i = 0; i < state.pushes; i++)
        sock.write(`${JSON.stringify({ event: "message", room_id: ROOM_ID, envelope: { body: "pushed, not a reply" } })}\n`);
      sock.write(`${JSON.stringify({ id: req.id + offset, ...body })}\n`);
    };
    const later = (answer) => (state.delay ? setTimeout(answer, state.delay) : answer());
    if (req.op === "hello") {
      const answer = () => {
        if (sock.destroyed) return;
        if (state.personas.includes(req.persona))
          reply({
            ok: true,
            user_id: "@safehoused:example.org",
            device_id: "DEVICEID",
            known_types: ["chat", "handoff", "digest"],
            version: "0.0.0",
            ops: ["hello", "members", "list_rooms", "send", "send_image", "fetch_media", "check"],
          });
        else
          reply({ ok: false, error: `persona ${JSON.stringify(req.persona)} not in allowlist (config \`personas\`)` });
      };
      if (state.onHello) state.onHello(sock, answer);
      else answer();
      return;
    }
    if (req.op === "members") return reply(state.members);
    if (req.op === "list_rooms") return reply(state.listing);
    if (req.op === "send_image") return later(() => sendImage(req, reply, sock));
    if (req.op === "fetch_media") return later(() => fetchMedia(req, reply, sock));
    return reply({ ok: false, error: `unexpected op ${JSON.stringify(req.op)}` });
  };
  const sendImage = (req, reply, sock) => {
    if (state.image === "drop") return sock.destroy();
    if (state.image === "hang") return;
    // parse_send_image's own checks, in its order.
    const refuse = (error) => reply({ ok: false, error });
    if (typeof req.image_base64 !== "string") return refuse("send_image requires `image_base64`");
    if (req.image_base64.length > MAX_BLOB_BYTES / 3 * 4 + 4) return refuse("image larger than 10 MiB");
    const data = Buffer.from(req.image_base64, "base64");
    if (!data.length) return refuse("image is empty");
    if (data.length > MAX_BLOB_BYTES) return refuse("image larger than 10 MiB");
    if (!TYPES.includes(req.content_type)) return refuse(`content_type ${JSON.stringify(req.content_type)} not one of ${TYPES}`);
    if (req.filename !== undefined && (!req.filename.length || Buffer.byteLength(req.filename) > 255 || /[/\\]/.test(req.filename)))
      return refuse(`filename ${JSON.stringify(req.filename)}: 1-255 characters, no path separators`);
    if (state.image === "reject") return refuse(state.imageError);
    const eventId = `$img_${stored.size + 1}`;
    stored.set(eventId, { data, content_type: req.content_type, filename: req.filename, room: req.room });
    if (state.image === "loseAck") return sock.destroy();
    const answer = { ok: true, event_id: eventId, room_id: req.room };
    reply(state.ack ? state.ack(answer) : answer, state.idOffset);
  };
  const fetchMedia = (req, reply, sock) => {
    if (state.media === "drop") return sock.destroy();
    if (state.media === "hang") return;
    const image = stored.get(req.event_id);
    if (state.media === "reject" || !image || image.room !== req.room)
      return reply({ ok: false, error: state.mediaError });
    const content_type = sniff(image.data);
    const answer = {
      ok: true,
      event_id: req.event_id,
      content_type,
      name: image.filename ?? `image.${content_type.split("/")[1]}`,
      size: image.data.length,
      data_base64: image.data.toString("base64"),
    };
    reply(state.fetch ? state.fetch(answer) : answer, state.idOffset);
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
    stored,
    uploads: () => requests.filter((r) => r.op === "send_image"),
    fetches: () => requests.filter((r) => r.op === "fetch_media"),
  };
}

/** A socket path nothing will ever listen on: the directory exists, the socket file does not. */
function missingSocket(t) {
  const dir = mkdtempSync(join(tmpdir(), "squad-sh-image-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "safehoused.sock");
}

/** The blob destination pointing at `daemon`, read like the CLI and MCP tools read it. */
function configFor(daemon, env = {}, overrides = {}) {
  return blobConfigFromEnv(
    { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM, ...env },
    { timeoutMs: 2_000, ...overrides },
  );
}

/** A room on disk with no relay config in the environment. */
function room(t) {
  const root = mkdtempSync(join(tmpdir(), "squad-blob-room-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, ".squad");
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

/** The room's references as plain objects, oldest destination first. */
const refs = (db) =>
  db
    .prepare("SELECT sha256, room_id, event_id, size, content_type, filename, created_ts FROM blob_refs ORDER BY room_id")
    .all()
    .map((row) => ({ ...row }));

/** A scratch directory holding one file with `name` and `bytes`; returns the file's path. */
function scratchFile(t, name, bytes) {
  const dir = mkdtempSync(join(tmpdir(), "squad-blob-src-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

/** Every staging directory in the temp dir, to show a failed fetch left none behind. */
const stagedDirs = () => readdirSync(tmpdir()).filter((name) => /^squad-blob-[A-Za-z0-9]{6}$/.test(name));

const CLI = resolve("dist/index.js");
/** Run the CLI without blocking this process's event loop: the mock daemon answers on it. */
function cli(args, env) {
  return new Promise((done) => {
    // Node 22 prints an ExperimentalWarning for node:sqlite; silence it so stderr holds only squad's words.
    const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", CLI, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, stdout, stderr });
    });
  });
}

/** assert.rejects on the error's own message, so a pattern may anchor at its start. */
function rejects(promise, pattern, message) {
  return assert.rejects(promise, (err) => {
    assert.match(err.message, pattern, message);
    return true;
  });
}

// --- local validation ------------------------------------------------------

test("an image is recognized by its bytes, whatever its file is called", (t) => {
  for (const [data, type] of [
    [png(), "image/png"],
    [JPEG, "image/jpeg"],
    [GIF, "image/gif"],
    [Buffer.concat([Buffer.from("GIF87a"), Buffer.from("gif")]), "image/gif"],
    [WEBP, "image/webp"],
  ]) assert.equal(sniffImageType(data), type);
  for (const data of [
    Buffer.alloc(0),
    PNG_SIGNATURE.subarray(0, 7),
    Buffer.from("RIFF\x04\0\0\0WAVE"),
    Buffer.from("RIFF\x04\0\0\0WEBP"),
    Buffer.from("BM\x00\x00"),
    Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\">"),
    Buffer.from("%PDF-1.4"),
  ])
    assert.equal(sniffImageType(data), null, data.toString("latin1"));

  for (const [data, type, name] of [
    [png(), "image/png", "photo.jpg"],
    [JPEG, "image/jpeg", "diagram.gif"],
    [GIF, "image/gif", "animation.png"],
    [WEBP, "image/webp", "sticker"],
  ]) {
    const path = scratchFile(t, name, data);
    assert.deepEqual(readImageFile(path), { data, contentType: type }, name);
  }
});

test("the name sent to the daemon is a safe basename within safehoused's 255-byte rule", () => {
  assert.equal(safeBlobFilename("/tmp/plot.png", "image/png"), "plot.png");
  assert.equal(safeBlobFilename("C:\\dir\\plot.png", "image/png"), "plot.png");
  assert.equal(safeBlobFilename("..\\..\\plot.png", "image/png"), "plot.png");
  assert.equal(safeBlobFilename("  plot.png\n", "image/png"), "plot.png");
  assert.equal(safeBlobFilename("pl\x00ot\t.png", "image/png"), "pl_ot_.png");
  for (const name of [undefined, null, "", ".", "..", "/", "dir/", "C:\\"])
    assert.equal(safeBlobFilename(name, "image/png"), "image.png", String(name));
  assert.equal(safeBlobFilename("...", "image/jpeg"), "...", "a legal name is kept as it is");
  assert.equal(safeBlobFilename("x".repeat(300), "image/gif"), "x".repeat(255));
  // Truncated on a character boundary: 127 two-byte characters are 254 bytes, one more would be 256.
  assert.equal(safeBlobFilename("é".repeat(200), "image/webp"), "é".repeat(127));
  // Four-byte characters: 63 of them are 252 bytes, and a 64th would be 256.
  assert.equal(safeBlobFilename("🎯".repeat(200), "image/webp"), "🎯".repeat(63));
  for (const type of TYPES) assert.ok(!/[/\\\u0000-\u001f\u007f]/.test(safeBlobFilename("a/b\\c\x01", type)));
});

test("an image over 10 MiB, an empty file, a directory, a missing file and an unrecognized file are refused before any connection", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const dir = mkdtempSync(join(tmpdir(), "squad-blob-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const oversized = join(dir, "huge.png");
  writeFileSync(oversized, PNG_SIGNATURE);
  truncateSync(oversized, MAX_BLOB_BYTES + 1);
  await assert.rejects(putBlob(db, config, oversized), (err) => {
    assert.match(err.message, /^blob put: .*huge\.png is 10485761 bytes, over the limit of 10485760 bytes; resize or recompress it first$/);
    return true;
  });

  const empty = join(dir, "empty.png");
  writeFileSync(empty, "");
  await rejects(putBlob(db, config, empty), /blob put: .*empty\.png is empty; it must hold a PNG, JPEG, WebP or GIF image/);

  await rejects(putBlob(db, config, dir), /blob put: .* is not a regular file/);
  await assert.rejects(putBlob(db, config, join(dir, "missing.png")), (err) => {
    assert.match(err.message, /^blob put: cannot read .*missing\.png: ENOENT: no such file or directory$/);
    return true;
  });

  for (const [name, data] of [
    ["notes.png", Buffer.from("just text, despite the name")],
    ["logo.bmp", Buffer.from("BM\x00\x00\x00\x00")],
    ["vector.png", Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><rect/></svg>")],
    ["cut.png", PNG_SIGNATURE.subarray(0, 7)],
  ]) {
    const path = join(dir, name);
    writeFileSync(path, data);
    await rejects(
      putBlob(db, config, path),
      /blob put: .* is not a PNG, JPEG, WebP or GIF image: its first bytes match none of those formats \(the file extension is not trusted\)\. Convert it to one of them first/,
      name,
    );
  }

  assert.equal(daemon.requests.length, 0, "nothing is asked of the daemon for a file that cannot be put");
  assert.deepEqual(refs(db), []);
});

test("a file that grows after stat is read in chunks up to the cap plus one byte", (t) => {
  const path = scratchFile(t, "growing.png", "");
  const whole = png(Buffer.alloc(128 * 1024));
  const read = fs.readSync;
  let calls = 0;
  t.mock.method(fs, "readSync", (...args) => {
    if (++calls === 1) writeFileSync(path, whole);
    assert.ok(calls <= 16, "reading 128 KiB should take only a handful of reads");
    return read(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.deepEqual(readImageBytes(path, whole.length), whole, "a cap at exactly the length reads the whole file");
  truncateSync(path, 0);
  calls = 0;
  const cap = 96 * 1024;
  assert.throws(
    () => readImageBytes(path, cap),
    { message: `blob put: ${path} is ${cap + 1} bytes, over the limit of ${cap} bytes; resize or recompress it first` },
  );
});

// --- put -------------------------------------------------------------------

test("put authenticates, confirms the encrypted room and records a content-addressed reference; get fetches it back", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const source = scratchFile(t, "plot.png", png("chart"));

  const put = await putBlob(db, config, source);
  assert.deepEqual(daemon.requests.map((r) => r.op), ["hello", "members", "list_rooms", "send_image"]);
  assert.equal(daemon.requests[0].persona, "squad");
  const [request] = daemon.uploads();
  assert.deepEqual(Object.keys(request).sort(), ["content_type", "filename", "id", "image_base64", "op", "room"]);
  assert.equal(request.op, "send_image");
  assert.equal(request.id, 3, "hello, members and list_rooms take 0..2");
  assert.equal(request.room, ROOM_ID, "addressed to the resolved immutable room id, not the configured alias");
  assert.equal(request.content_type, "image/png");
  assert.equal(request.filename, "plot.png");
  assert.equal(request.image_base64, png("chart").toString("base64"));

  const digest = sha256(png("chart"));
  const reference = {
    sha256: digest,
    size: png("chart").length,
    content_type: "image/png",
    filename: "plot.png",
    room_id: ROOM_ID,
    event_id: "$img_1",
    created_ts: put.created_ts,
  };
  assert.deepEqual(put, { ...reference, deduplicated: false });
  assert.ok(!Number.isNaN(Date.parse(put.created_ts)));
  assert.deepEqual(refs(db), [reference]);
  // The reference is all the database keeps: no column can hold image bytes.
  assert.deepEqual(
    db.prepare("PRAGMA table_info(blob_refs)").all().map((c) => c.name).sort(),
    ["content_type", "created_ts", "event_id", "filename", "room_id", "sha256", "size"],
  );
  assert.ok(ROOM_TABLES.includes("blob_refs"), "the references are room state: clear, export and import include them");

  daemon.requests.length = 0;
  const before = stagedDirs();
  const got = await getBlob(db, config, digest.toUpperCase());
  assert.deepEqual(daemon.requests.map((r) => r.op), ["hello", "members", "list_rooms", "fetch_media"]);
  assert.deepEqual(daemon.fetches(), [{ id: 3, op: "fetch_media", room: ROOM_ID, event_id: "$img_1" }]);
  const { path, ...stored } = got;
  assert.deepEqual(stored, reference);
  assert.equal(readFileSync(path).compare(png("chart")), 0, "the staged file holds the original bytes");
  assert.equal(basename(path), `${digest}.png`, "named by its hash: the remote name is never a path");
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700, "staged in a private directory");
  assert.equal(statSync(path).mode & 0o777, 0o600, "staged as a private file");
  assert.deepEqual(readdirSync(dirname(path)), [basename(path)], "no partial file is left beside it");
  assert.deepEqual(stagedDirs().filter((name) => !before.includes(name)), [basename(dirname(path))]);
  rmSync(dirname(path), { recursive: true, force: true });
});

test("every supported format round-trips, and so does an image of exactly 10 MiB", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const limit = Buffer.concat([PNG_SIGNATURE, randomBytes(MAX_BLOB_BYTES - PNG_SIGNATURE.length)]);
  for (const [data, type] of [
    [png(), "image/png"],
    [JPEG, "image/jpeg"],
    [GIF, "image/gif"],
    [WEBP, "image/webp"],
    [Buffer.concat([GIF.subarray(0, 6), randomBytes(3 * 1024 * 1024)]), "image/gif"],
    [limit, "image/png"],
  ]) {
    const path = scratchFile(t, "image.bin", data);
    const put = await putBlob(db, config, path);
    assert.equal(put.content_type, type);
    assert.equal(put.size, data.length);
    assert.equal(put.sha256, sha256(data));
    const got = await getBlob(db, config, put.sha256);
    assert.equal(statSync(got.path).size, data.length);
    assert.ok(readFileSync(got.path).equals(data), `a ${data.length}-byte ${type} comes back byte for byte`);
    rmSync(dirname(got.path), { recursive: true, force: true });
  }
  assert.equal(daemon.uploads().length, 6);
});

test("a repeated put is deduplicated by hash inside the destination, and another room is another destination", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const first = scratchFile(t, "first.png", png("same bytes"));
  const again = scratchFile(t, "renamed.jpeg", png("same bytes"));

  const put = await putBlob(db, config, first);
  daemon.requests.length = 0;
  const repeated = await putBlob(db, config, again);
  assert.deepEqual(daemon.requests.map((r) => r.op), ["hello", "members", "list_rooms"], "a deduplication hit still authenticates, resolves and confirms encryption, then uploads nothing");
  assert.equal(daemon.uploads().length, 0);
  assert.deepEqual(repeated, { ...put, deduplicated: true });
  assert.equal(repeated.filename, "first.png", "the stored reference is returned as it was recorded");
  assert.equal(refs(db).length, 1);

  // The same image put where the configured alias now resolves to another
  // encrypted room: a different destination, so a second upload and reference.
  daemon.state.members = { ...daemon.state.members, room_id: "!other:example.org" };
  daemon.state.listing = { ok: true, rooms: [{ room_id: "!other:example.org", encrypted: true }] };
  const elsewhere = await putBlob(db, config, first);
  assert.equal(elsewhere.room_id, "!other:example.org");
  assert.equal(elsewhere.event_id, "$img_2");
  assert.equal(elsewhere.deduplicated, false);
  assert.deepEqual(
    refs(db).map((row) => [row.sha256, row.room_id, row.event_id]),
    [
      [put.sha256, ROOM_ID, "$img_1"],
      [put.sha256, "!other:example.org", "$img_2"],
    ],
  );

  daemon.state.members = { ...daemon.state.members, room_id: ROOM_ID };
  daemon.state.listing = { ok: true, rooms: [{ room_id: ROOM_ID, encrypted: true }] };
  const fromFleet = await getBlob(db, config, put.sha256);
  assert.equal(fromFleet.event_id, "$img_1", "a get reads the reference of the configured room only");
  rmSync(dirname(fromFleet.path), { recursive: true, force: true });
});

test("concurrent and retried puts of one image never create conflicting references", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  daemon.state.delay = 30;
  const config = configFor(daemon);
  const source = scratchFile(t, "shared.png", png("racing"));

  // Two puts in flight at once: both upload, both are acknowledged, and both return the reference that committed first.
  const [left, right] = await Promise.all([putBlob(db, config, source), putBlob(db, config, source)]);
  assert.equal(daemon.uploads().length, 2, "neither put could know about the other's upload yet");
  assert.equal(daemon.stored.size, 2);
  assert.equal(left.event_id, "$img_1");
  assert.equal(right.event_id, "$img_1");
  assert.deepEqual([left.deduplicated, right.deduplicated].sort(), [false, true]);
  assert.deepEqual(refs(db).map((row) => row.event_id), ["$img_1"], "exactly one reference, the original one");
  const got = await getBlob(db, config, left.sha256);
  assert.ok(readFileSync(got.path).equals(png("racing")));
  rmSync(dirname(got.path), { recursive: true, force: true });

  // An acknowledgement lost after the daemon stored the image leaves no
  // reference, and the retry uploads again: the first copy is orphaned.
  const orphan = scratchFile(t, "orphan.png", png("lost acknowledgement"));
  daemon.state.image = "loseAck";
  daemon.state.delay = 0;
  await assert.rejects(putBlob(db, config, orphan), (err) => {
    assert.match(err.message, /^blob put: safehoused closed the connection; whether the image reached the room is unknown and no reference was recorded; a retry uploads it again and may leave the first copy behind$/);
    return true;
  });
  assert.equal(refs(db).length, 1, "a lost acknowledgement records nothing");
  assert.ok(daemon.stored.has("$img_3"), "but the room already holds the image");
  daemon.state.image = "ack";
  const retried = await putBlob(db, config, orphan);
  assert.equal(retried.event_id, "$img_4");
  assert.equal(daemon.stored.size, 4, "the unacknowledged $img_3 stays in the room as an orphan");
  assert.deepEqual(refs(db).map((row) => row.event_id).sort(), ["$img_1", "$img_4"]);
});

test("refusals before anything is sent: an unlisted persona, an unresolvable room, an unconfirmed encryption", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const source = scratchFile(t, "secret.png", png("never leaves"));
  const resolved = daemon.state.members;
  const encrypted = daemon.state.listing;
  const other = { room_id: "!other:example.org", encrypted: true };
  const refusals = [
    [["operator"], resolved, encrypted, /^blob (put|get): safehoused rejected persona "squad": persona "squad" not in allowlist \(config `personas`\)$/],
    [["squad"], { ok: false, error: "ambiguous room spec" }, encrypted, /^blob (put|get): could not resolve room #fleet:example\.org: ambiguous room spec$/],
    [["squad"], { ok: true, room_id: "#fleet:example.org" }, encrypted, /^blob (put|get): could not resolve room #fleet:example\.org: missing Matrix room id$/],
    [["squad"], resolved, { ok: false, error: "list_rooms unavailable" }, /^blob (put|get): could not check encryption for !fleet:example\.org: list_rooms unavailable$/],
    [["squad"], resolved, { ok: true, rooms: [other] }, /^blob (put|get): encryption is unconfirmed for !fleet:example\.org$/],
    [["squad"], resolved, { ok: true, rooms: [{ room_id: ROOM_ID, encrypted: false }] }, /^blob (put|get): encryption is unconfirmed for !fleet:example\.org$/],
    [["squad"], resolved, { ok: true, rooms: [other, { room_id: ROOM_ID }] }, /^blob (put|get): encryption is unconfirmed for !fleet:example\.org$/],
  ];
  for (const [personas, members, listing, pattern] of refusals) {
    daemon.state.personas = personas;
    daemon.state.members = members;
    daemon.state.listing = listing;
    await rejects(putBlob(db, config, source), pattern);
  }
  assert.equal(daemon.uploads().length, 0, "no image leaves on a connection whose destination was refused");
  assert.deepEqual(refs(db), []);

  // A stored reference is fetched only through the same checks.
  daemon.state.personas = ["squad"];
  daemon.state.members = resolved;
  daemon.state.listing = encrypted;
  const put = await putBlob(db, config, source);
  for (const [personas, members, listing, pattern] of refusals) {
    daemon.state.personas = personas;
    daemon.state.members = members;
    daemon.state.listing = listing;
    await rejects(getBlob(db, config, put.sha256), pattern);
  }
  assert.equal(daemon.fetches().length, 0);
  assert.equal(stagedDirs().length, 0);
});

test("an unreachable daemon or a rejected upload records nothing", async (t) => {
  const { db } = room(t);
  const source = scratchFile(t, "waiting.png", png("stays local"));
  for (const socketPath of [missingSocket(t), staleSocket(t)]) {
    const config = configFor({ socketPath });
    await assert.rejects(putBlob(db, config, source), (err) => {
      assert.match(err.message, /^blob put: safehouse .* unreachable: /);
      assert.ok(err.message.includes(socketPath), "the error names the socket that was tried");
      return true;
    });
  }
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  daemon.state.image = "reject";
  await rejects(putBlob(db, config, source), /^blob put: safehoused refused the image: sending image to room: M_UNKNOWN$/);
  daemon.state.image = "hang";
  const impatient = configFor(daemon, {}, { timeoutMs: 150 });
  await rejects(
    putBlob(db, impatient, source),
    /^blob put: no reply within 150ms; whether the image reached the room is unknown and no reference was recorded; a retry uploads it again and may leave the first copy behind$/,
  );
  assert.equal(daemon.stored.size, 0);
  assert.deepEqual(refs(db), []);
});

function staleSocket(t) {
  const socketPath = missingSocket(t);
  writeFileSync(socketPath, "");
  return socketPath;
}

test("a missing or malformed acknowledgement records no reference", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const source = scratchFile(t, "ack.png", png("acknowledged"));
  const noReference = /no reference was recorded$/;
  for (const [ack, pattern] of [
    [(r) => ({ ...r, event_id: undefined }), /^blob put: safehoused acknowledged the image without a Matrix event id; no reference was recorded$/],
    [(r) => ({ ...r, event_id: 42 }), /acknowledged the image without a Matrix event id; no reference was recorded$/],
    [(r) => ({ ...r, event_id: "  " }), /acknowledged the image without a Matrix event id; no reference was recorded$/],
    [(r) => ({ ...r, event_id: "$img 1" }), /acknowledged the image without a Matrix event id; no reference was recorded$/],
    [(r) => ({ ...r, room_id: "!other:example.org" }), /^blob put: safehoused acknowledged room !other:example\.org instead of !fleet:example\.org; no reference was recorded$/],
    [(r) => ({ ...r, room_id: undefined }), /^blob put: safehoused acknowledged room no room instead of !fleet:example\.org; no reference was recorded$/],
    [(r) => ({ ...r, room_id: 7 }), /^blob put: safehoused acknowledged room no room instead of !fleet:example\.org; no reference was recorded$/],
    [(r) => ({ ok: false, error: "upload failed", event_id: r.event_id }), /^blob put: safehoused refused the image: upload failed$/],
    [(r) => ({ ...r, ok: "true" }), /^blob put: safehoused refused the image: no reason given$/],
  ]) {
    daemon.state.ack = ack;
    await rejects(putBlob(db, config, source), pattern);
  }
  assert.deepEqual(refs(db), []);
  assert.equal(daemon.uploads().length, 9, "every one of those uploads did reach the room: they are orphaned, not referenced");

  // A reply that cannot be lined up with its request is not trusted either.
  daemon.state.ack = null;
  daemon.state.idOffset = 5;
  await rejects(
    putBlob(db, config, source),
    /^blob put: safehoused replied with id 8 where request 3 was expected: \{"id":8,"ok":true,"event_id":"\$img_10"/,
  );
  daemon.state.idOffset = 0;
  const retried = await putBlob(db, config, source);
  assert.equal(retried.event_id, "$img_11", "the desynced upload was stored as $img_10 before its reply was distrusted");
  assert.deepEqual(refs(db).map((row) => row.event_id), [retried.event_id]);
});

test("an unconfigured room reports that no target is configured and opens nothing", async (t) => {
  const { db, root } = room(t);
  const source = scratchFile(t, "local.png", png());
  assert.equal(blobConfigFromEnv({}), null);
  await rejects(
    putBlob(db, null, source),
    /^blob put: no safehouse target is configured for this room\. Set SQUAD_RELAY_SAFEHOUSE_SOCKET and SQUAD_RELAY_SAFEHOUSE_ROOM \(or "socket" and "room" in \.squad\/safehouse\.json\) to send images to or fetch them from its encrypted Matrix room$/,
  );
  await rejects(getBlob(db, null, "0".repeat(64)), /^blob get: no safehouse target is configured for this room\. /);
  assert.deepEqual(refs(db), []);

  // The same through the room's own environment, with no safehouse.json either.
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("SQUAD_RELAY_")) delete process.env[key];
  t.after(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith("SQUAD_RELAY_")) delete process.env[key];
    Object.assign(process.env, saved);
  });
  assert.equal(blobConfigFromEnv(process.env), null);
  await rejects(putBlob(db, blobConfigFromEnv(process.env), source), /no safehouse target is configured/);
  assert.deepEqual(readdirSync(root), [".squad"], "an unconfigured room is left exactly as it was");
});

// --- get -------------------------------------------------------------------

test("a get is refused for an unknown hash, a malformed digest, or a hash of another room", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const digest = sha256(png("elsewhere"));
  db.prepare(
    "INSERT INTO blob_refs (sha256, room_id, event_id, size, content_type, filename, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(digest, "!other:example.org", "$theirs", 17, "image/png", "plot.png", "2026-12-18T00:00:00.000Z");

  daemon.requests.length = 0;
  for (const bad of ["abc", "", "g".repeat(64), `${digest}0`, `${digest}=`])
    await rejects(getBlob(db, config, bad), /^blob get: ".*" is not a SHA-256 digest \(64 hexadecimal characters\)$/);
  assert.equal(daemon.requests.length, 0, "a malformed digest is refused before any connection");

  const unknown = "0".repeat(64);
  await rejects(
    getBlob(db, config, unknown),
    /^blob get: no image with SHA-256 0{64} is referenced in !fleet:example\.org\. Put it first with squad blob put, or import the room that put it$/,
  );
  await rejects(
    getBlob(db, config, digest),
    /^blob get: no image with SHA-256 [0-9a-f]{64} is referenced in !fleet:example\.org\. It is referenced in !other:example\.org, not in the configured room\. Put it first with squad blob put, or import the room that put it$/,
  );
  assert.equal(daemon.fetches().length, 0);

  // A reference of this room does not follow the alias to a different room.
  const put = await putBlob(db, config, scratchFile(t, "here.png", png("here")));
  daemon.state.members = { ...daemon.state.members, room_id: "!moved:example.org" };
  daemon.state.listing = { ok: true, rooms: [{ room_id: "!moved:example.org", encrypted: true }] };
  await rejects(
    getBlob(db, config, put.sha256),
    /^blob get: no image with SHA-256 [0-9a-f]{64} is referenced in !moved:example\.org\. It is referenced in !fleet:example\.org, not in the configured room\. /,
  );
});

test("a malformed or corrupted fetch stages nothing", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon);
  const original = png("trust nothing");
  const put = await putBlob(db, config, scratchFile(t, "kept.png", original));
  const before = stagedDirs();
  const flipped = Buffer.from(original);
  flipped[flipped.length - 1] ^= 0x01;
  const size = original.length;

  for (const [fetch, pattern] of [
    [(r) => ({ ...r, event_id: "$someone_elses" }), /^blob get: safehoused answered for event "\$someone_elses", not the referenced \$img_1; nothing was staged$/],
    [(r) => ({ ...r, event_id: undefined }), /^blob get: safehoused answered for event undefined, not the referenced \$img_1; nothing was staged$/],
    [(r) => ({ ...r, content_type: "image/jpeg" }), /^blob get: the image came back as "image\/jpeg", but the reference records image\/png; nothing was staged$/],
    [(r) => ({ ...r, content_type: undefined }), /^blob get: the image came back as undefined, but the reference records image\/png; nothing was staged$/],
    [(r) => ({ ...r, size: r.size + 1 }), new RegExp(`^blob get: safehoused reported ${size + 1} bytes, but the reference records ${size}; nothing was staged$`)],
    [(r) => ({ ...r, size: String(r.size) }), new RegExp(`^blob get: safehoused reported "${size}" bytes, but the reference records ${size}; nothing was staged$`)],
    [(r) => ({ ...r, size: undefined }), new RegExp(`^blob get: safehoused reported undefined bytes, but the reference records ${size}; nothing was staged$`)],
    [({ data_base64, ...rest }) => rest, /^blob get: the fetch reply carries no data_base64; nothing was staged$/],
    [(r) => ({ ...r, data_base64: Buffer.from([...original, 0]).toString("base64") }), new RegExp(`^blob get: the fetch reply is larger than the referenced ${size} bytes; nothing was staged$`)],
    [(r) => ({ ...r, data_base64: original.subarray(0, -3).toString("base64") }), new RegExp(`^blob get: the fetch reply is shorter than the referenced ${size} bytes; nothing was staged$`)],
    [(r) => ({ ...r, data_base64: "A".repeat(r.data_base64.length - 1) + "!" }), /^blob get: the fetch reply is not valid base64; nothing was staged$/],
    [(r) => ({ ...r, data_base64: ` ${r.data_base64.slice(1)}` }), /^blob get: the fetch reply is not valid base64; nothing was staged$/],
    [(r) => ({ ...r, data_base64: r.data_base64.slice(0, -1) + "=" }), /^blob get: the fetch reply is not valid base64; nothing was staged$/],
    [(r) => ({ ...r, data_base64: flipped.toString("base64") }), /^blob get: the image's SHA-256 is [0-9a-f]{64}, not the referenced [0-9a-f]{64}; the stored image is not what was put; nothing was staged$/],
    [(r) => ({ ...r, ok: false, error: "that event carries no image or file", event_id: undefined }), /^blob get: safehoused could not fetch \$img_1: that event carries no image or file; nothing was staged$/],
  ]) {
    daemon.state.fetch = fetch;
    await rejects(getBlob(db, config, put.sha256), pattern);
  }
  assert.deepEqual(stagedDirs(), before, "a refused fetch leaves no staging directory behind");

  // The stored copy was never altered: the next honest fetch still verifies.
  daemon.state.fetch = null;
  const good = await getBlob(db, config, put.sha256);
  assert.ok(readFileSync(good.path).equals(original));
  rmSync(dirname(good.path), { recursive: true, force: true });
});

test("a dropped or hung fetch stages nothing, and a tampered reference is not fetched", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  const config = configFor(daemon, {}, { timeoutMs: 150 });
  const put = await putBlob(db, configFor(daemon), scratchFile(t, "patient.png", png()));
  const before = stagedDirs();

  daemon.state.media = "reject";
  await rejects(getBlob(db, config, put.sha256), /^blob get: safehoused could not fetch \$img_1: M_NOT_FOUND: the event is not in this room; nothing was staged$/);
  daemon.state.media = "drop";
  await rejects(getBlob(db, config, put.sha256), /^blob get: safehoused closed the connection; nothing was staged$/);
  daemon.state.media = "hang";
  await rejects(getBlob(db, config, put.sha256), /^blob get: no reply within 150ms; nothing was staged$/);
  assert.deepEqual(stagedDirs(), before);

  daemon.state.media = "ok";
  for (const [column, value] of [["size", 0], ["size", MAX_BLOB_BYTES + 1], ["size", 12.5], ["event_id", "not-an-event-id"], ["event_id", ""]]) {
    const restore = db.prepare(`SELECT ${column} AS value FROM blob_refs`).get().value;
    db.prepare(`UPDATE blob_refs SET ${column} = ?`).run(value);
    await rejects(
      getBlob(db, config, put.sha256),
      /^blob get: the stored reference for [0-9a-f]{64} in !fleet:example\.org is not a usable image reference$/,
      `${column} = ${value}`,
    );
    db.prepare(`UPDATE blob_refs SET ${column} = ?`).run(restore);
  }
  assert.equal(daemon.fetches().length, 3, "only the three honest attempts reached the daemon");
  assert.deepEqual(stagedDirs(), before);
});

test("push lines interleaved before a reply are skipped for both transfers", async (t) => {
  const { db } = room(t);
  const daemon = await mockSafehoused(t);
  daemon.state.pushes = 2;
  const config = configFor(daemon);
  const put = await putBlob(db, config, scratchFile(t, "busy.png", png("busy")));
  const got = await getBlob(db, config, put.sha256);
  assert.ok(readFileSync(got.path).equals(png("busy")));
  rmSync(dirname(got.path), { recursive: true, force: true });
});

// --- CLI and MCP -----------------------------------------------------------

/** A subprocess environment pointing at `roomDir`, with `daemon` as its only relay target (none when null). */
function cliEnv(roomDir, daemon) {
  const env = { ...process.env, SQUAD_DIR: roomDir };
  for (const key of Object.keys(env)) if (key.startsWith("SQUAD_RELAY_")) delete env[key];
  if (daemon) Object.assign(env, { SQUAD_RELAY_SAFEHOUSE_SOCKET: daemon.socketPath, SQUAD_RELAY_SAFEHOUSE_ROOM: ROOM });
  return env;
}

test("squad blob put and squad blob get print the reference and the staged path", async (t) => {
  const daemon = await mockSafehoused(t);
  const root = mkdtempSync(join(tmpdir(), "squad-blob-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = scratchFile(t, "cli.png ", png("from the shell"));
  writeFileSync(source.trimEnd(), png("different image"));

  const put = await cli(["blob", "put", source], cliEnv(join(root, "repo", ".squad"), daemon));
  assert.equal(put.status, 0, put.stdout + put.stderr);
  const reference = JSON.parse(put.stdout);
  assert.equal(reference.sha256, sha256(png("from the shell")));
  assert.equal(reference.filename, "cli.png");
  assert.equal(reference.deduplicated, false);

  const got = await cli(["blob", "get", reference.sha256], cliEnv(join(root, "repo", ".squad"), daemon));
  assert.equal(got.status, 0, got.stdout + got.stderr);
  const result = JSON.parse(got.stdout);
  assert.equal(basename(result.path), `${reference.sha256}.png`);
  assert.ok(readFileSync(result.path).equals(png("from the shell")));
  rmSync(dirname(result.path), { recursive: true, force: true });

  const again = await cli(["blob", "put", source], cliEnv(join(root, "repo", ".squad"), daemon));
  assert.equal(JSON.parse(again.stdout).deduplicated, true);
  assert.equal(daemon.uploads().length, 1);
});

test("squad blob put rejects a named pipe with no writer", { skip: process.platform === "win32" }, async (t) => {
  const daemon = await mockSafehoused(t);
  const root = mkdtempSync(join(tmpdir(), "squad-blob-fifo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pipe = join(root, "input");
  execFileSync("mkfifo", [pipe]);
  const result = await cli(["blob", "put", pipe], cliEnv(join(root, ".squad"), daemon));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /is not a regular file/);
  assert.equal(daemon.requests.length, 0);
});

test("squad blob refuses bad usage and an unconfigured room without creating anything", async (t) => {
  const daemon = await mockSafehoused(t);
  const root = mkdtempSync(join(tmpdir(), "squad-blob-cli-bad-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = scratchFile(t, "usage.png", png());
  for (const [args, expected] of [
    [["blob"], /^squad: usage: squad blob put <path> \| squad blob get <sha256>\n$/],
    [["blob", "list"], /^squad: usage: squad blob put <path> \| squad blob get <sha256>\n$/],
    [["blob", "put"], /^squad: usage: squad blob put <path>  \(upload a PNG, JPEG, WebP or GIF of at most 10 MiB to this room's safehouse room; prints the SHA-256 to reference it by\)\n$/],
    [["blob", "put", "--json", source], /^squad: usage: squad blob put <path>  \(upload a PNG/],
    [["blob", "put", "   "], /^squad: usage: squad blob put <path>  \(upload a PNG/],
    [["blob", "get"], /^squad: usage: squad blob get <sha256>  \(fetch a stored image into a private temporary directory; prints its path\)\n$/],
    [["blob", "get", "not-a-digest"], /^squad: blob get: "not-a-digest" is not a SHA-256 digest \(64 hexadecimal characters\)\n$/],
  ]) {
    const res = await cli(args, cliEnv(join(root, "usage", ".squad"), daemon));
    assert.equal(res.status, 1, `${args.join(" ")} must fail: ${res.stdout}`);
    assert.match(res.stderr, expected);
  }
  assert.equal(daemon.uploads().length, 0);
  assert.equal(daemon.fetches().length, 0);
  assert.deepEqual(readdirSync(root), ["usage"], "only the room a real command needed was created");

  // No safehouse target: said out loud, and the room is neither created nor opened.
  const absent = join(root, "never-created", ".squad");
  for (const args of [["blob", "put", source], ["blob", "get", "0".repeat(64)]]) {
    const res = await cli(args, cliEnv(absent, null));
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /^squad: blob (put|get): no safehouse target is configured for this room\. Set SQUAD_RELAY_SAFEHOUSE_SOCKET and SQUAD_RELAY_SAFEHOUSE_ROOM/);
  }
  assert.equal(existsSync(dirname(absent)), false);
});

async function connectBlobMcp(t, env) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "blob-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [CLI],
    env: { ...env, SQUAD_PERSONA: "reader" },
    stderr: "pipe",
  }));
  return client;
}

test("MCP exposes squad_blob_put and squad_blob_get with strict contracts", async (t) => {
  const daemon = await mockSafehoused(t);
  const root = mkdtempSync(join(tmpdir(), "squad-blob-mcp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = scratchFile(t, "tool.png ", png("through MCP"));
  writeFileSync(source.trimEnd(), png("different image"));
  const connect = (daemonForRoom) => connectBlobMcp(t, cliEnv(join(root, "room", ".squad"), daemonForRoom));

  const client = await connect(daemon);
  const { tools } = await client.listTools();
  for (const name of ["squad_blob_put", "squad_blob_get"]) assert.ok(tools.some((tool) => tool.name === name), name);
  const put = await client.callTool({ name: "squad_blob_put", arguments: { path: source } });
  assert.ok(!put.isError, JSON.stringify(put));
  const reference = JSON.parse(put.content[0].text);
  assert.equal(reference.sha256, sha256(png("through MCP")));
  assert.equal(reference.filename, "tool.png");
  assert.equal(reference.event_id, "$img_1");

  const got = await client.callTool({ name: "squad_blob_get", arguments: { sha256: reference.sha256 } });
  assert.ok(!got.isError, JSON.stringify(got));
  const result = JSON.parse(got.content[0].text);
  assert.ok(readFileSync(result.path).equals(png("through MCP")));
  rmSync(dirname(result.path), { recursive: true, force: true });

  const blank = await client.callTool({ name: "squad_blob_put", arguments: { path: "   " } });
  assert.equal(blank.isError, true);
  assert.match(blank.content[0].text, /Image path cannot be blank/);

  // Unknown arguments and bad digests are tool errors, as for every other tool.
  for (const [name, args] of [
    ["squad_blob_put", { path: source, filename: "x.png" }],
    ["squad_blob_get", { sha256: "nope" }],
    ["squad_blob_get", { hash: reference.sha256 }],
  ]) {
    const refused = await client.callTool({ name, arguments: args });
    assert.equal(refused.isError, true, JSON.stringify(args));
  }
  const missing = await client.callTool({ name: "squad_blob_get", arguments: { sha256: "1".repeat(64) } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /blob get: no image with SHA-256 1{64} is referenced in !fleet:example\.org/);

  // A live server for a room without a safehouse target fails the call and touches nothing else.
  const bare = await connect(null);
  const unconfigured = await bare.callTool({ name: "squad_blob_put", arguments: { path: source } });
  assert.equal(unconfigured.isError, true, JSON.stringify(unconfigured));
  assert.match(unconfigured.content[0].text, /^blob put: no safehouse target is configured for this room\. Set SQUAD_RELAY_SAFEHOUSE_SOCKET and SQUAD_RELAY_SAFEHOUSE_ROOM/);
});

for (const action of ["put", "get"]) {
  test(`MCP cancels squad_blob_${action} during the Safehouse handshake`, { timeout: 10_000 }, async (t) => {
    const daemon = await mockSafehoused(t);
    const { root, dir, db } = room(t);
    const staging = mkdtempSync(join(root, "staging-"));
    const path = scratchFile(t, "cancel.png", png());
    let args = { path };
    if (action === "get") {
      const ref = await putBlob(db, configFor(daemon), path);
      args = { sha256: ref.sha256 };
    }
    const initialRefs = refs(db);
    daemon.requests.length = 0;

    const hello = Promise.withResolvers();
    daemon.state.onHello = (socket, reply) => {
      const closed = new Promise((resolve) => socket.once("close", resolve));
      hello.resolve({ reply, closed });
    };
    const client = await connectBlobMcp(t, { ...cliEnv(dir, daemon), TMPDIR: staging });
    const controller = new AbortController();
    const cancelled = assert.rejects(
      client.callTool({ name: `squad_blob_${action}`, arguments: args }, undefined, { signal: controller.signal }),
      /cancel blob transfer/,
    );

    const { reply, closed } = await hello.promise;
    controller.abort(new Error("cancel blob transfer"));
    await cancelled;
    // The ping round trip lets the server process cancellation before the daemon answers hello.
    await client.ping();
    reply();
    await closed;

    assert.equal(daemon.uploads().length, 0);
    assert.equal(daemon.fetches().length, 0);
    assert.deepEqual(refs(db), initialRefs);
    assert.deepEqual(readdirSync(staging), []);
  });
}
