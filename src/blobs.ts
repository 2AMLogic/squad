import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  SafehouseConnection,
  SafehouseRequestError,
  safehouseConfigFromEnv,
  type SafehouseRelayConfig,
  type SafehouseReply,
} from "./relay.js";

/**
 * Image artifacts in the room's encrypted Safehouse room (#454). `putBlob()`
 * uploads a PNG, JPEG, WebP or GIF through the local safehoused's
 * `send_image` RPC and records a content-addressed reference; `getBlob()`
 * fetches the bytes back through `fetch_media` into a private temporary file.
 * The callers are `squad blob` in src/cli.ts and the `squad_blob_put` /
 * `squad_blob_get` MCP tools in src/mcp.ts.
 *
 * Everything here is explicit. Nothing runs on its own -- not from a message
 * insert, not from a relay pass -- and a room with no Safehouse target
 * configured reports that and does nothing else. No image byte ever reaches
 * squad.db: the database keeps one row per content hash per destination
 * (`blob_refs`, src/db.ts) with the SHA-256, the byte length, the media type,
 * the name that was sent, and the Matrix room and event ids that locate the
 * image. The event id is the retrieval key.
 *
 * Both directions open the destination exactly as an outbound relay pass does
 * (`SafehouseConnection.open`, src/relay.ts): authenticate, resolve the
 * configured room to its immutable Matrix id, and confirm that room is
 * encrypted, before any byte or stored reference crosses the socket. A
 * reference is written only after the daemon acknowledged the upload for that
 * same room id, and a fetched image is written to disk only after it matched
 * the stored length, media type and hash. A failure is reported, never turned
 * into a local fallback.
 */

/** Decoded cap of one image: safehoused's own `send_image` limit. */
export const MAX_BLOB_BYTES = 10 * 1024 * 1024;

/** The formats `send_image` accepts, each recognized by its bytes, never by its file extension. */
export const BLOB_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type BlobMediaType = (typeof BLOB_MEDIA_TYPES)[number];

/** A transfer waits longer than a message send: the daemon uploads or downloads the whole image before it answers. */
export const BLOB_TIMEOUT_MS = 120_000;

const SHA256_RE = /^[0-9a-f]{64}$/;
/** A Matrix event id: `$` followed by the id's own opaque text. */
const EVENT_ID_RE = /^\$\S+$/;
const READ_CHUNK_BYTES = 64 * 1024;
const FILENAME_MAX_BYTES = 255;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const SUBTYPE: Record<BlobMediaType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** One stored image reference: a row of `blob_refs`. */
export interface BlobRef {
  sha256: string;
  size: number;
  content_type: BlobMediaType;
  /** The safe basename that was sent to the daemon. */
  filename: string;
  /** The resolved Matrix room id the image was sent to. */
  room_id: string;
  /** The Matrix event id `fetch_media` retrieves the image by. */
  event_id: string;
  created_ts: string;
}

export type BlobPutResult = BlobRef & {
  /** The destination already held a reference for this hash, and that one was returned. */
  deduplicated: boolean;
};

export type BlobGetResult = BlobRef & {
  /** The verified image, named `<sha256>.<ext>`, in a private temporary directory. */
  path: string;
};

export interface BlobOptions {
  signal?: AbortSignal;
}

type BlobAction = "put" | "get";

/**
 * The safehouse destination for image transfer, or null when the room has
 * none. The relay target's config with a transfer's longer timeout: an image
 * is uploaded to the homeserver (or downloaded from it) before the reply.
 */
export function blobConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<SafehouseRelayConfig> = {},
): SafehouseRelayConfig | null {
  return safehouseConfigFromEnv(env, { timeoutMs: BLOB_TIMEOUT_MS, ...overrides });
}

/** The media type `data`'s leading bytes identify, or null when they match no supported image. */
export function sniffImageType(data: Uint8Array): BlobMediaType | null {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("latin1")))
    return "image/gif";
  if (
    bytes.length > 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  return null;
}

/** The SHA-256 hex digest of `data`: the content address of an image. */
export function blobSha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * The name sent to the daemon for `name`: its last path segment, free of
 * control characters and within safehoused's 1-255 byte rule. Anything else
 * -- an empty name, `.` or `..` -- becomes the daemon's own default,
 * `image.<subtype>`.
 */
export function safeBlobFilename(name: string | null | undefined, contentType: BlobMediaType): string {
  const last = (name ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const safe = last.trim().replace(/[\u0000-\u001f\u007f]/g, "_").trim();
  if (!safe || safe === "." || safe === "..") return `image.${SUBTYPE[contentType]}`;
  let kept = "";
  let bytes = 0;
  for (const char of safe) {
    bytes += Buffer.byteLength(char, "utf8");
    if (bytes > FILENAME_MAX_BYTES) break;
    kept += char;
  }
  return kept || `image.${SUBTYPE[contentType]}`;
}

export interface ImageFile {
  data: Buffer;
  contentType: BlobMediaType;
}

/**
 * The bytes of one regular file, never more than `cap`. An oversized file is
 * refused on its stat before anything is allocated, and the read itself is
 * bounded to the cap as well: a file can grow between the two.
 */
export function readImageBytes(path: string, cap = MAX_BLOB_BYTES): Buffer {
  let descriptor: number;
  try {
    // A FIFO must reach the descriptor check below even when it has no writer.
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw new Error(`blob put: cannot read ${path}: ${withoutPath(err, path)}`);
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`blob put: ${path} is not a regular file`);
    if (stat.size > cap) throw tooLarge(path, stat.size, cap);
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, cap + 1));
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const read = readSync(descriptor, scratch, 0, Math.min(scratch.length, cap - total + 1), null);
      if (read === 0) break;
      total += read;
      if (total > cap) throw tooLarge(path, total, cap);
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(descriptor);
  }
}

/** Read one image for upload: bounded to the cap, and recognized by its bytes rather than its name. */
export function readImageFile(path: string): ImageFile {
  const data = readImageBytes(path);
  if (!data.length) throw new Error(`blob put: ${path} is empty; it must hold a PNG, JPEG, WebP or GIF image`);
  const contentType = sniffImageType(data);
  if (!contentType) {
    throw new Error(
      `blob put: ${path} is not a PNG, JPEG, WebP or GIF image: its first bytes match none of those formats ` +
        "(the file extension is not trusted). Convert it to one of them first",
    );
  }
  return { data, contentType };
}

function tooLarge(path: string, size: number, cap: number): Error {
  return new Error(`blob put: ${path} is ${size} bytes, over the limit of ${cap} bytes; resize or recompress it first`);
}

/** Node's own message for a failed file open, which already names `path` a second time. */
function withoutPath(err: unknown, path: string): string {
  const message = err instanceof Error ? err.message : String(err);
  const suffix = `, open '${path}'`;
  return message.endsWith(suffix) ? message.slice(0, -suffix.length) : message;
}

/**
 * Upload the image at `path` to the room's configured encrypted Safehouse
 * room and return its reference. A hash the destination already holds is not
 * uploaded again (`deduplicated: true`).
 *
 * Throws, recording nothing, when the room has no Safehouse target, the
 * daemon cannot be reached or refuses the persona, the resolved room is not
 * confirmed encrypted, the upload is refused or times out, or the reply does
 * not acknowledge the resolved room with a Matrix event id. A reply lost after
 * the daemon uploaded, or a failure before the local commit, can leave the
 * image in the room without a reference; the next put uploads it again.
 */
export async function putBlob(
  db: DatabaseSync,
  config: SafehouseRelayConfig | null,
  path: string,
  options: BlobOptions = {},
): Promise<BlobPutResult> {
  const target = requireBlobTarget(config, "put");
  const image = readImageFile(path);
  const sha256 = blobSha256(image.data);
  const filename = safeBlobFilename(basename(path), image.contentType);
  const session = await openDestination(target, "put", options.signal);
  try {
    const existing = findBlobRef(db, session.roomId, sha256);
    if (existing) return { ...existing, deduplicated: true };
    const reply = await transfer(
      "put",
      () =>
        session.connection.request({
          id: 3,
          op: "send_image",
          room: session.roomId,
          image_base64: image.data.toString("base64"),
          content_type: image.contentType,
          filename,
        }),
      LOST_PUT_ACK,
    );
    const eventId = acknowledgedEvent(reply, session.roomId);
    const committed = commitBlobRef(db, {
      sha256,
      size: image.data.length,
      content_type: image.contentType,
      filename,
      room_id: session.roomId,
      event_id: eventId,
      created_ts: new Date().toISOString(),
    });
    // Another put of the same image may have committed while this one uploaded: the first reference stands.
    return { ...committed, deduplicated: committed.event_id !== eventId };
  } finally {
    session.connection.close();
  }
}

const LOST_PUT_ACK =
  "whether the image reached the room is unknown and no reference was recorded; " +
  "a retry uploads it again and may leave the first copy behind";

/**
 * Fetch the referenced image from the room's configured encrypted Safehouse
 * room into a private temporary directory and return the reference with the
 * staged file's `path`.
 *
 * The reference is looked up only in the configured destination, by resolved
 * room id, and the fetch is bound to that room. The staged file appears only
 * after the reply matched the stored event id, media type, byte length and
 * SHA-256; anything else throws and leaves no file behind.
 */
export async function getBlob(
  db: DatabaseSync,
  config: SafehouseRelayConfig | null,
  sha256: string,
  options: BlobOptions = {},
): Promise<BlobGetResult> {
  const target = requireBlobTarget(config, "get");
  const hash = normalizeSha256(sha256);
  const session = await openDestination(target, "get", options.signal);
  try {
    const ref = findBlobRef(db, session.roomId, hash);
    if (!ref) throw unreferenced(db, hash, session.roomId);
    if (
      !SHA256_RE.test(ref.sha256) ||
      !EVENT_ID_RE.test(ref.event_id) ||
      !Number.isSafeInteger(ref.size) ||
      ref.size <= 0 ||
      ref.size > MAX_BLOB_BYTES ||
      !BLOB_MEDIA_TYPES.includes(ref.content_type)
    )
      throw new Error(`blob get: the stored reference for ${hash} in ${session.roomId} is not a usable image reference`);
    const reply = await transfer(
      "get",
      () => session.connection.request({ id: 3, op: "fetch_media", room: session.roomId, event_id: ref.event_id }),
      "nothing was staged",
    );
    return { ...ref, path: stageBlob(decodeFetchedImage(reply, ref), ref) };
  } finally {
    session.connection.close();
  }
}

/** The configured destination of a blob `action`, or an error saying that the room has none. */
export function requireBlobTarget(config: SafehouseRelayConfig | null, action: BlobAction): SafehouseRelayConfig {
  if (config) return config;
  throw new Error(
    `blob ${action}: no safehouse target is configured for this room. Set SQUAD_RELAY_SAFEHOUSE_SOCKET and ` +
      'SQUAD_RELAY_SAFEHOUSE_ROOM (or "socket" and "room" in .squad/safehouse.json) to send images to or ' +
      "fetch them from its encrypted Matrix room",
  );
}

function normalizeSha256(sha256: string): string {
  const hash = sha256.trim().toLowerCase();
  if (SHA256_RE.test(hash)) return hash;
  throw new Error(`blob get: ${JSON.stringify(sha256)} is not a SHA-256 digest (64 hexadecimal characters)`);
}

async function openDestination(config: SafehouseRelayConfig, action: BlobAction, signal?: AbortSignal) {
  try {
    return await SafehouseConnection.open(config, signal);
  } catch (err) {
    throw failure(action, err, "nothing was sent");
  }
}

/** Run one request and report why it failed in the transfer's own terms. */
async function transfer<T>(action: BlobAction, request: () => Promise<T>, unknownOutcome: string): Promise<T> {
  try {
    return await request();
  } catch (err) {
    throw failure(action, err, unknownOutcome);
  }
}

function failure(action: BlobAction, err: unknown, unknownOutcome: string): Error {
  // The connection names itself `relay:`; a transfer is not a relay pass.
  const detail = (err instanceof Error ? err.message : String(err)).replace(/^relay: /, "");
  const unanswered = err instanceof SafehouseRequestError && (err.kind === "timeout" || err.kind === "closed");
  return new Error(`blob ${action}: ${detail}${unanswered ? `; ${unknownOutcome}` : ""}`);
}

function findBlobRef(db: DatabaseSync, roomId: string, sha256: string): BlobRef | null {
  const row = db
    .prepare("SELECT sha256, size, content_type, filename, room_id, event_id, created_ts FROM blob_refs WHERE room_id = ? AND sha256 = ?")
    .get(roomId, sha256);
  if (row === undefined) return null;
  return {
    sha256: String(row.sha256),
    size: Number(row.size),
    content_type: row.content_type as BlobMediaType,
    filename: String(row.filename),
    room_id: String(row.room_id),
    event_id: String(row.event_id),
    created_ts: String(row.created_ts),
  };
}

function unreferenced(db: DatabaseSync, hash: string, roomId: string): Error {
  const elsewhere = db
    .prepare("SELECT room_id FROM blob_refs WHERE sha256 = ? ORDER BY room_id")
    .all(hash)
    .map((row) => String(row.room_id));
  const where = elsewhere.length ? ` It is referenced in ${elsewhere.join(", ")}, not in the configured room.` : "";
  return new Error(
    `blob get: no image with SHA-256 ${hash} is referenced in ${roomId}.${where} ` +
      "Put it first with squad blob put, or import the room that put it",
  );
}

/** The Matrix event id of an accepted upload, or an error: nothing is recorded on a reply that names another room or no event. */
function acknowledgedEvent(reply: SafehouseReply, roomId: string): string {
  if (reply.ok !== true)
    throw new Error(`blob put: safehoused refused the image: ${reply.error ?? "no reason given"}`);
  const ackRoom = typeof reply.room_id === "string" ? reply.room_id.trim() : "";
  if (ackRoom !== roomId)
    throw new Error(
      `blob put: safehoused acknowledged room ${ackRoom || "no room"} instead of ${roomId}; no reference was recorded`,
    );
  const eventId = typeof reply.event_id === "string" ? reply.event_id.trim() : "";
  if (!EVENT_ID_RE.test(eventId))
    throw new Error(`blob put: safehoused acknowledged the image without a Matrix event id; no reference was recorded`);
  return eventId;
}

function commitBlobRef(db: DatabaseSync, ref: BlobRef): BlobRef {
  // The primary key arbitrates concurrent and retried puts: whichever
  // reference committed first is the one every put of this hash returns.
  const inserted = db
    .prepare(
      "INSERT INTO blob_refs (sha256, room_id, event_id, size, content_type, filename, created_ts) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (room_id, sha256) DO NOTHING RETURNING event_id",
    )
    .get(ref.sha256, ref.room_id, ref.event_id, ref.size, ref.content_type, ref.filename, ref.created_ts);
  if (inserted !== undefined) return ref;
  const committed = findBlobRef(db, ref.room_id, ref.sha256);
  if (!committed)
    throw new Error("blob put: the reference for this image was removed while it was being recorded; put it again");
  return committed;
}

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

const show = (value: unknown): string => JSON.stringify(value) ?? String(value);

/** The bytes of an accepted fetch, or an error. Every check comes before any decoding or staging. */
function decodeFetchedImage(reply: SafehouseReply, ref: BlobRef): Buffer {
  function reject(why: string): never {
    throw new Error(`blob get: ${why}; nothing was staged`);
  }
  if (reply.ok !== true)
    reject(`safehoused could not fetch ${ref.event_id}: ${reply.error ?? "no reason given"}`);
  // fetch_media echoes no room: the request bound the fetch to the stored
  // room, so the event id is what ties the reply to the reference.
  if (reply.event_id !== ref.event_id)
    reject(`safehoused answered for event ${show(reply.event_id)}, not the referenced ${ref.event_id}`);
  if (reply.content_type !== ref.content_type)
    reject(`the image came back as ${show(reply.content_type)}, but the reference records ${ref.content_type}`);
  if (reply.size !== ref.size)
    reject(`safehoused reported ${show(reply.size)} bytes, but the reference records ${ref.size}`);
  const base64 = reply.data_base64;
  if (typeof base64 !== "string") reject("the fetch reply carries no data_base64");
  // The text is bounded before it is decoded: a reference of this length has exactly one base64 length.
  const expected = base64Length(ref.size);
  if (base64.length > expected) reject(`the fetch reply is larger than the referenced ${ref.size} bytes`);
  if (base64.length < expected) reject(`the fetch reply is shorter than the referenced ${ref.size} bytes`);
  const padding = (3 - (ref.size % 3)) % 3;
  if (
    /[^A-Za-z0-9+/]/.test(base64.slice(0, base64.length - padding)) ||
    base64.slice(base64.length - padding) !== "=".repeat(padding)
  )
    reject("the fetch reply is not valid base64");
  const data = Buffer.from(base64, "base64");
  if (data.length !== ref.size)
    reject(`the image decoded to ${data.length} bytes, but the reference records ${ref.size}`);
  const digest = blobSha256(data);
  if (digest !== ref.sha256)
    reject(`the image's SHA-256 is ${digest}, not the referenced ${ref.sha256}; the stored image is not what was put`);
  return data;
}

function stageBlob(data: Buffer, ref: BlobRef): string {
  const dir = mkdtempSync(join(tmpdir(), "squad-blob-"));
  // The remote name is never a path: the file is named by its hash.
  const path = join(dir, `${ref.sha256}.${SUBTYPE[ref.content_type]}`);
  try {
    writeFileSync(`${path}.part`, data, { mode: 0o600, flag: "wx" });
    renameSync(`${path}.part`, path);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`blob get: could not stage the image in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return path;
}
