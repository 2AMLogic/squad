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
import { BLOB_REF_COLUMNS, immediate, roomConfigDir, syncBlobSchema } from "./db.js";
import { archiveCandidate, archiveRevision, revisionsOver, SnapshotArchived } from "./nodes.js";
import { offloadPolicy, OffloadRequired, withUploaded, type Artifact } from "./offload.js";

/**
 * Artifacts in the room's encrypted Safehouse room (#454, #455). `putBlob()`
 * uploads a file and records a content-addressed reference; `getBlob()` fetches
 * the bytes back into a private temporary file. A PNG, JPEG, WebP or GIF goes
 * through the local safehoused's `send_image` / `fetch_media` RPCs, any other
 * bytes through `send_file` / `fetch_file`, which the daemon must advertise in
 * its `hello` reply. The callers are `squad blob` in src/cli.ts and the
 * `squad_blob_put` / `squad_blob_get` MCP tools in src/mcp.ts.
 *
 * Offload reuses both directions: `withOffload()` uploads what a room write
 * needs (src/offload.ts) and `withArchived()` fetches an archived node
 * revision. Nothing else runs on its own, and a room with no Safehouse target
 * configured reports that and does nothing else. No blob byte reaches
 * squad.db: the database keeps one row per content hash per destination
 * (`blob_refs`, src/db.ts) with the SHA-256, the byte length, the media type,
 * the name that was sent, and the Matrix room and event ids that locate the
 * bytes. The event id is the retrieval key.
 *
 * Both directions open the destination exactly as an outbound relay pass does
 * (`SafehouseConnection.open`, src/relay.ts): authenticate, resolve the
 * configured room to its immutable Matrix id, and confirm that room is
 * encrypted, before any byte or stored reference crosses the socket. A
 * reference is written only after the daemon acknowledged the upload for that
 * same room id, and fetched bytes are handed out only after they matched the
 * stored length and hash. A failure is reported, never turned into a local
 * fallback.
 */

/**
 * Decoded cap of one blob, either direction: safehoused's own `send_image`
 * limit, and what a request or reply line here is sized for. A daemon may
 * advertise a lower file limit.
 */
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

/** Media types recorded for other files by extension; images are only ever recognized by their bytes. */
const FILE_TYPES: Record<string, string> = {
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  html: "text/html",
  json: "application/json",
  jsonl: "application/x-ndjson",
  yaml: "application/yaml",
  xml: "application/xml",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
};

/** Which pair of daemon RPCs a reference is read with. */
export type BlobTransport = "image" | "file";

/** One stored reference: a row of `blob_refs`. */
export interface BlobRef {
  sha256: string;
  size: number;
  /** The original media type; a file crosses Matrix as `application/octet-stream`. */
  content_type: string;
  /** The safe basename that was sent to the daemon. */
  filename: string;
  /** The resolved Matrix room id the bytes were sent to. */
  room_id: string;
  /** The Matrix event id the bytes are retrieved by. */
  event_id: string;
  created_ts: string;
  transport: BlobTransport;
}

export type BlobPutResult = BlobRef & {
  /** The destination already held a reference for this hash, and that one was returned. */
  deduplicated: boolean;
};

export type BlobGetResult = BlobRef & {
  /** The verified file, named `<sha256>.<ext>`, in a private temporary directory. */
  path: string;
};

export interface BlobOptions {
  signal?: AbortSignal;
}

type BlobAction = "put" | "get";

/**
 * The safehouse destination for blob transfer, or null when the room has
 * none. The relay target's config with a transfer's longer timeout: a blob
 * is uploaded to the homeserver (or downloaded from it) before the reply.
 */
export function blobConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<SafehouseRelayConfig> = {},
  dir?: string,
): SafehouseRelayConfig | null {
  return safehouseConfigFromEnv(env, { timeoutMs: BLOB_TIMEOUT_MS, ...overrides }, dir);
}

function roomBlobConfig(db: DatabaseSync): SafehouseRelayConfig | null {
  return blobConfigFromEnv(process.env, {}, roomConfigDir(db));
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

/** The SHA-256 hex digest of `data`: the content address of a blob. */
export function blobSha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * The name sent to the daemon for `name`: its last path segment, free of
 * control characters and within safehoused's 1-255 byte rule. Anything else
 * -- an empty name, `.` or `..` -- becomes a default, `image.<subtype>` for an
 * image and `file.bin` otherwise.
 */
export function safeBlobFilename(name: string | null | undefined, contentType: string): string {
  const fallback = isImageType(contentType) ? `image.${SUBTYPE[contentType]}` : "file.bin";
  const last = (name ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const safe = last.trim().replace(/[\u0000-\u001f\u007f]/g, "_").trim();
  if (!safe || safe === "." || safe === "..") return fallback;
  let kept = "";
  let bytes = 0;
  for (const char of safe) {
    bytes += Buffer.byteLength(char, "utf8");
    if (bytes > FILENAME_MAX_BYTES) break;
    kept += char;
  }
  return kept || fallback;
}

function isImageType(contentType: string): contentType is BlobMediaType {
  return (BLOB_MEDIA_TYPES as readonly string[]).includes(contentType);
}

/** What `data` named `name` is recorded as: an image by its bytes, anything else by its extension. */
export function mediaTypeFor(name: string, data: Uint8Array): string {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return (
    sniffImageType(data) ??
    (name.includes(".") && Object.hasOwn(FILE_TYPES, extension) ? FILE_TYPES[extension]! : "application/octet-stream")
  );
}

/**
 * The bytes of one regular file, never more than `cap`. An oversized file is
 * refused on its stat before anything is allocated, and the read itself is
 * bounded to the cap as well: a file can grow between the two.
 */
export function readFileBytes(path: string, cap = MAX_BLOB_BYTES, label = "blob put"): Buffer {
  let descriptor: number;
  try {
    // A FIFO must reach the descriptor check below even when it has no writer.
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw new Error(`${label}: cannot read ${path}: ${withoutPath(err, path)}`);
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`${label}: ${path} is not a regular file`);
    if (stat.size > cap) throw tooLarge(label, path, stat.size, cap);
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, cap + 1));
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const read = readSync(descriptor, scratch, 0, Math.min(scratch.length, cap - total + 1), null);
      if (read === 0) break;
      total += read;
      if (total > cap) throw tooLarge(label, path, total, cap);
      chunks.push(Buffer.from(scratch.subarray(0, read)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(descriptor);
  }
}

/** Read one explicitly supplied file, bounded to the cap. */
export function loadArtifact(path: string, label = "blob put"): Artifact {
  const data = readFileBytes(path, MAX_BLOB_BYTES, label);
  const name = basename(path);
  const media_type = mediaTypeFor(name, data);
  return { name: safeBlobFilename(name, media_type), media_type, data };
}

function tooLarge(label: string, path: string, size: number, cap: number): Error {
  return new Error(`${label}: ${path} is ${size} bytes, over the limit of ${cap} bytes; resize or recompress it first`);
}

/** Node's own message for a failed file open, which already names `path` a second time. */
function withoutPath(err: unknown, path: string): string {
  const message = err instanceof Error ? err.message : String(err);
  const suffix = `, open '${path}'`;
  return message.endsWith(suffix) ? message.slice(0, -suffix.length) : message;
}

/**
 * Upload the file at `path` to the room's configured encrypted Safehouse room
 * and return its reference. A hash the destination already holds is not
 * uploaded again (`deduplicated: true`).
 *
 * Throws, recording nothing, when the room has no Safehouse target, the
 * daemon cannot be reached or refuses the persona, the resolved room is not
 * confirmed encrypted, a file other than an image meets a daemon without the
 * file RPCs or exceeds its limit, the upload is refused or times out, or the
 * reply does not acknowledge the upload to the resolved room with a Matrix
 * event id. A reply lost after the daemon uploaded, or a failure before the
 * local commit, can leave the bytes in the room without a reference; the next
 * put uploads them again.
 */
export async function putBlob(
  db: DatabaseSync,
  config: SafehouseRelayConfig | null,
  path: string,
  options: BlobOptions = {},
): Promise<BlobPutResult> {
  const target = requireBlobTarget(config, "put");
  return storeBlob(db, target, loadArtifact(path), options);
}

/** {@link putBlob} for bytes already in hand. */
async function storeBlob(
  db: DatabaseSync,
  target: SafehouseRelayConfig,
  { name, media_type, data }: Artifact,
  options: BlobOptions,
  operation?: OffloadOperation,
): Promise<BlobPutResult> {
  const sha256 = blobSha256(data);
  const transport: BlobTransport = sniffImageType(data) === media_type ? "image" : "file";
  // A long-lived connection can see a new opt-in without reopening. Check
  // before sending bytes, including for an image used by an offloaded write.
  if (operation || transport === "file") immediate(db, () => syncBlobSchema(db, true));
  const filename = safeBlobFilename(name, media_type);
  const session = await openDestination(target, "put", options.signal);
  try {
    operation?.checkDestination(session.roomId);
    const existing = findBlobRef(db, session.roomId, sha256);
    if (existing) {
      validateReference(existing, session.connection, "put", data.length);
      return { ...existing, deduplicated: true };
    }
    checkTransferSize(transport, filename, data.length, session.connection, "put");
    const request =
      transport === "image"
        ? { op: "send_image", image_base64: data.toString("base64"), content_type: media_type }
        : { op: "send_file", file_base64: data.toString("base64") };
    const reply = await transfer(
      "put",
      () => session.connection.request({ id: 3, room: session.roomId, filename, ...request }),
      `whether the ${transport} reached the room is unknown and no reference was recorded; ` +
        "a retry uploads it again and may leave the first copy behind",
    );
    const eventId = acknowledgedEvent(reply, session.roomId, transport);
    if (transport === "file" && (reply.sha256 !== sha256 || reply.size !== data.length))
      throw new Error(
        "blob put: safehoused acknowledged a different SHA-256 or length than the file sent; no reference was recorded",
      );
    const ref: BlobRef = {
      sha256,
      size: data.length,
      content_type: media_type,
      filename,
      room_id: session.roomId,
      event_id: eventId,
      created_ts: new Date().toISOString(),
      transport,
    };
    // Another put of the same bytes may have committed while this one uploaded: the first reference stands.
    const record = () => {
      const committed = commitBlobRef(db, ref);
      if (committed !== ref) validateReference(committed, session.connection, "put", data.length);
      return { ...committed, deduplicated: committed.event_id !== eventId };
    };
    return operation ? operation.write(record) : record();
  } finally {
    session.connection.close();
  }
}

/** The largest file this daemon transfers, from what its `hello` reply advertises. */
function fileLimit(connection: SafehouseConnection, action: BlobAction): number {
  const { ops, max_file_bytes: limit } = connection.hello;
  if (
    !Array.isArray(ops) ||
    !ops.includes("send_file") ||
    !ops.includes("fetch_file") ||
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  )
    throw new Error(
      `blob ${action}: this safehoused does not advertise send_file, fetch_file and a max_file_bytes limit, ` +
        "which files other than images need; upgrade safehoused (safehouse#388)",
    );
  return Math.min(limit, MAX_BLOB_BYTES);
}

/**
 * The referenced bytes from the room's configured encrypted Safehouse room.
 * The reference is looked up only in that destination, by resolved room id, and
 * the fetch is bound to it. The bytes are returned only after the reply matched
 * the stored event id, byte length and SHA-256 (and, for an image, media type).
 */
async function readBlob(
  db: DatabaseSync,
  target: SafehouseRelayConfig,
  sha256: string,
  options: BlobOptions,
): Promise<{ ref: BlobRef; data: Buffer }> {
  const hash = normalizeSha256(sha256);
  const session = await openDestination(target, "get", options.signal);
  try {
    const ref = findBlobRef(db, session.roomId, hash);
    if (!ref) throw unreferenced(db, hash, session.roomId);
    validateReference(ref, session.connection, "get");
    const request =
      ref.transport === "image" ? { op: "fetch_media" } : { op: "fetch_file", sha256: ref.sha256 };
    const reply = await transfer(
      "get",
      () => session.connection.request({ id: 3, room: session.roomId, event_id: ref.event_id, ...request }),
      "nothing was staged",
    );
    return { ref, data: decodeFetched(reply, ref) };
  } finally {
    session.connection.close();
  }
}

function checkTransferSize(
  transport: BlobTransport,
  label: string,
  size: number,
  connection: SafehouseConnection,
  action: BlobAction,
): void {
  if (transport !== "file") return;
  const limit = fileLimit(connection, action);
  if (size > limit)
    throw new Error(`blob ${action}: ${label} is ${size} bytes, over safehoused's limit of ${limit} bytes`);
}

function validateReference(
  ref: BlobRef,
  connection: SafehouseConnection,
  action: BlobAction,
  expectedSize = ref.size,
): void {
  if (!isUsable(ref) || ref.size !== expectedSize)
    throw new Error(`blob ${action}: the stored reference for ${ref.sha256} in ${ref.room_id} is not a usable ${ref.transport} reference`);
  checkTransferSize(ref.transport, ref.sha256, ref.size, connection, action);
}

function isUsable(ref: BlobRef): boolean {
  if (!SHA256_RE.test(ref.sha256) || !EVENT_ID_RE.test(ref.event_id)) return false;
  if (!Number.isSafeInteger(ref.size) || ref.size > MAX_BLOB_BYTES) return false;
  if (ref.transport === "image") return ref.size > 0 && isImageType(ref.content_type);
  return ref.transport === "file" && ref.size >= 0 && ref.content_type !== "";
}

/**
 * Fetch the referenced bytes into a private temporary directory and return the
 * reference with the staged file's `path`. The staged file appears only after
 * {@link readBlob}'s checks; anything else throws and leaves no file behind.
 */
export async function getBlob(
  db: DatabaseSync,
  config: SafehouseRelayConfig | null,
  sha256: string,
  options: BlobOptions = {},
): Promise<BlobGetResult> {
  const { ref, data } = await readBlob(db, requireBlobTarget(config, "get"), sha256, options);
  return { ...ref, path: stageBlob(data, ref) };
}

/** Bind retries to the local room contents and the first authenticated Matrix destination. */
class OffloadOperation {
  private readonly target: SafehouseRelayConfig;
  private roomId?: string;
  private readonly generation: number;

  constructor(private readonly db: DatabaseSync) {
    this.target = requireBlobTarget(roomBlobConfig(db), "put");
    this.generation = this.readGeneration();
  }

  private readGeneration(): number {
    return Number(this.db.prepare("SELECT generation FROM room_content_generation").get()!.generation);
  }

  checkDestination(roomId?: string): void {
    const current = roomBlobConfig(this.db);
    if (
      current?.socket !== this.target.socket ||
      current.room !== this.target.room ||
      current.persona !== this.target.persona ||
      (roomId !== undefined && this.roomId !== undefined && roomId !== this.roomId)
    )
      throw new Error("offload: the Safehouse destination changed during the upload; check the room target and retry");
    this.roomId ??= roomId;
  }

  upload(artifact: Artifact, options: BlobOptions): Promise<BlobPutResult> {
    return storeBlob(this.db, this.target, artifact, options, this);
  }

  /** The reference checks and the row consuming them share this write lock. */
  write<T>(fn: () => T, refs: Iterable<BlobRef> = []): T {
    this.checkDestination();
    return immediate(this.db, () => {
      if (this.readGeneration() !== this.generation)
        throw new Error("offload: the room was cleared or imported during the upload; check its contents and retry");
      for (const ref of refs) assertCurrentRef(this.db, ref);
      return fn();
    });
  }
}

/** A clear, import or reference replacement between uploads must not leave a dangling digest. */
function assertCurrentRef(db: DatabaseSync, ref: BlobRef): void {
  const present = db.prepare(
    `SELECT 1 FROM blob_refs WHERE room_id = ? AND sha256 = ? AND event_id = ?
       AND size = ? AND transport = ? AND content_type = ?`,
  ).get(ref.room_id, ref.sha256, ref.event_id, ref.size, ref.transport, ref.content_type);
  if (!present) throw new Error(`offload: the reference for ${ref.sha256} changed during the upload; retry the write`);
}

/** A write needs at most one upload per attachment plus one per snapshot. */
const MAX_UPLOADS_PER_WRITE = 32;

/**
 * Run a synchronous room write, uploading what it keeps out of squad.db and
 * running it again (#455). Each refused attempt has rolled back, so a failure
 * here leaves no partial evidence, handoff or revision. A reference recorded
 * for a write that then fails stays, and a retry reuses it.
 */
export async function withOffload<T>(db: DatabaseSync, write: () => T, options: BlobOptions = {}): Promise<T> {
  const uploaded = new Map<string, BlobRef>();
  let operation: OffloadOperation | undefined;
  const attempt = () => withUploaded(db, uploaded, write);
  for (;;) {
    try {
      return operation ? operation.write(attempt, uploaded.values()) : attempt();
    } catch (err) {
      if (!(err instanceof OffloadRequired) || uploaded.has(err.sha256) || uploaded.size >= MAX_UPLOADS_PER_WRITE)
        throw err;
      try {
        operation ??= new OffloadOperation(db);
        const ref = await operation.upload(
          { name: err.filename, media_type: err.mediaType, data: err.payload },
          options,
        );
        uploaded.set(ref.sha256, ref);
      } catch (cause) {
        throw new Error(
          `offload: ${err.filename} could not be uploaded, so nothing was written: ` +
            `${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
  }
}

/** Run a revision read, fetching its archived snapshot first when it has one. */
export async function withArchived<T>(
  db: DatabaseSync,
  read: (archived?: Buffer) => T,
  options: BlobOptions = {},
): Promise<T> {
  try {
    return read();
  } catch (err) {
    if (!(err instanceof SnapshotArchived)) throw err;
    const { data } = await readBlob(db, requireBlobTarget(roomBlobConfig(db), "get"), err.sha256, options);
    return read(data);
  }
}

/**
 * The offload half of `squad node compact`: in a room that offloads, move
 * stored revisions over the inline ceiling to the encrypted room, one at a
 * time, and return the count archived. Null when the room does not offload. A
 * failure keeps the revisions already moved, and a rerun does the rest.
 */
export async function archiveNodeRevisions(db: DatabaseSync, options: BlobOptions = {}): Promise<number | null> {
  const policy = offloadPolicy(db);
  if (!policy.active) return null;
  const operation = new OffloadOperation(db);
  let archived = 0;
  for (const { card_id, revision } of revisionsOver(db, policy.inlineBytes)) {
    const candidate = archiveCandidate(db, card_id, revision, policy.inlineBytes);
    if (!candidate) continue;
    const ref = await operation.upload(
      { name: candidate.filename, media_type: "application/json", data: candidate.payload },
      options,
    );
    if (operation.write(() => archiveRevision(db, candidate), [ref])) archived++;
  }
  if (archived) {
    // Both only return space; a busy room keeps it until a later run.
    try {
      db.exec("VACUUM");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {}
  }
  return archived;
}

/** The configured destination of a blob `action`, or an error saying that the room has none. */
export function requireBlobTarget(config: SafehouseRelayConfig | null, action: BlobAction): SafehouseRelayConfig {
  if (config) return config;
  throw new Error(
    `blob ${action}: no safehouse target is configured for this room. Set SQUAD_RELAY_SAFEHOUSE_SOCKET and ` +
      'SQUAD_RELAY_SAFEHOUSE_ROOM (or "socket" and "room" in .squad/safehouse.json) to send files to or ' +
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
    .prepare("SELECT * FROM blob_refs WHERE room_id = ? AND sha256 = ?")
    .get(roomId, sha256);
  if (row === undefined) return null;
  return {
    sha256: String(row.sha256),
    size: Number(row.size),
    content_type: String(row.content_type),
    filename: String(row.filename),
    room_id: String(row.room_id),
    event_id: String(row.event_id),
    created_ts: String(row.created_ts),
    transport: (row.transport ?? "image") as BlobTransport, // v13 holds only images
  };
}

function unreferenced(db: DatabaseSync, hash: string, roomId: string): Error {
  const elsewhere = db
    .prepare("SELECT room_id FROM blob_refs WHERE sha256 = ? ORDER BY room_id")
    .all(hash)
    .map((row) => String(row.room_id));
  const where = elsewhere.length ? ` It is referenced in ${elsewhere.join(", ")}, not in the configured room.` : "";
  return new Error(
    `blob get: no blob with SHA-256 ${hash} is referenced in ${roomId}.${where} ` +
      "Put it first with squad blob put, or import the room that put it",
  );
}

/** The Matrix event id of an accepted upload, or an error: nothing is recorded on a reply that names another room or no event. */
function acknowledgedEvent(reply: SafehouseReply, roomId: string, transport: BlobTransport): string {
  if (reply.ok !== true)
    throw new Error(`blob put: safehoused refused the ${transport}: ${reply.error ?? "no reason given"}`);
  const ackRoom = typeof reply.room_id === "string" ? reply.room_id.trim() : "";
  if (ackRoom !== roomId)
    throw new Error(
      `blob put: safehoused acknowledged room ${ackRoom || "no room"} instead of ${roomId}; no reference was recorded`,
    );
  const eventId = typeof reply.event_id === "string" ? reply.event_id.trim() : "";
  if (!EVENT_ID_RE.test(eventId))
    throw new Error(`blob put: safehoused acknowledged the ${transport} without a Matrix event id; no reference was recorded`);
  return eventId;
}

function commitBlobRef(db: DatabaseSync, ref: BlobRef): BlobRef {
  // The primary key arbitrates concurrent and retried puts: whichever
  // reference committed first is the one every put of this hash returns.
  // Images use the seven shared columns, with the image default on v14.
  const values = [ref.sha256, ref.room_id, ref.event_id, ref.size, ref.content_type, ref.filename, ref.created_ts];
  const file = ref.transport === "file";
  if (file) values.push(ref.transport);
  const inserted = db.prepare(
    `INSERT INTO blob_refs (${BLOB_REF_COLUMNS}${file ? ", transport" : ""})
     VALUES (?, ?, ?, ?, ?, ?, ?${file ? ", ?" : ""})
     ON CONFLICT (room_id, sha256) DO NOTHING RETURNING event_id`,
  ).get(...values);
  if (inserted !== undefined) return ref;
  const committed = findBlobRef(db, ref.room_id, ref.sha256);
  if (!committed)
    throw new Error("blob put: the reference for these bytes was removed while it was being recorded; put it again");
  return committed;
}

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

const show = (value: unknown): string => JSON.stringify(value) ?? String(value);

/** The bytes of an accepted fetch, or an error. Every check comes before any decoding or staging. */
function decodeFetched(reply: SafehouseReply, ref: BlobRef): Buffer {
  const image = ref.transport === "image";
  function reject(why: string): never {
    throw new Error(`blob get: ${why}; nothing was staged`);
  }
  if (reply.ok !== true)
    reject(`safehoused could not fetch ${ref.event_id}: ${reply.error ?? "no reason given"}`);
  // Neither fetch echoes a room: the request bound the fetch to the stored
  // room, so the event id is what ties the reply to the reference.
  if (reply.event_id !== ref.event_id)
    reject(`safehoused answered for event ${show(reply.event_id)}, not the referenced ${ref.event_id}`);
  // A file's mimetype is the transport's, or absent; its hash is echoed instead.
  if (!image && reply.sha256 !== ref.sha256)
    reject(`safehoused reported SHA-256 ${show(reply.sha256)}, not the referenced ${ref.sha256}`);
  if (image && reply.content_type !== ref.content_type)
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
    reject(`the ${ref.transport} decoded to ${data.length} bytes, but the reference records ${ref.size}`);
  const digest = blobSha256(data);
  if (digest !== ref.sha256)
    reject(
      `the ${ref.transport}'s SHA-256 is ${digest}, not the referenced ${ref.sha256}; ` +
        `the stored ${ref.transport} is not what was put`,
    );
  return data;
}

function stageBlob(data: Buffer, ref: BlobRef): string {
  const dir = mkdtempSync(join(tmpdir(), "squad-blob-"));
  // The remote name is never a path: the file is named by its hash.
  const extension = isImageType(ref.content_type)
    ? SUBTYPE[ref.content_type]
    : (Object.keys(FILE_TYPES).find((key) => FILE_TYPES[key] === ref.content_type) ?? "bin");
  const path = join(dir, `${ref.sha256}.${extension}`);
  try {
    writeFileSync(`${path}.part`, data, { mode: 0o600, flag: "wx" });
    renameSync(`${path}.part`, path);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`blob get: could not stage the file in ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return path;
}
