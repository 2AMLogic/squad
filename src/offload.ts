import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { roomConfigDir } from "./db.js";
import type { HandoffAttachment } from "./handoff.js";
import { safehouseConfigFromEnv } from "./relay.js";

/**
 * The synchronous half of artifact offload (#455): whether this room keeps
 * large payloads out of squad.db, and the signal a write raises when it needs
 * bytes uploaded first.
 *
 * Room writes are synchronous transactions and an upload is not, so a write
 * never uploads. It calls {@link requireOffloaded}, which throws
 * {@link OffloadRequired}; the transaction rolls back, `withOffload()`
 * (src/blobs.ts) uploads with no lock held, and the write runs again. A failed
 * upload therefore leaves no partial evidence, handoff or revision.
 */

/** The file a room opts in to offload with, next to squad.db. */
export const OFFLOAD_CONFIG_FILE = "offload.json";
export const DEFAULT_INLINE_BYTES = 64 * 1024;
export const MAX_INLINE_BYTES = 10 * 1024 * 1024;

export interface OffloadPolicy {
  /** The room opted in and has a safehouse target. */
  active: boolean;
  /** The largest payload, in bytes, that a write keeps in squad.db while active. */
  inlineBytes: number;
}

/**
 * Environment over `<room>/offload.json`, like the safehouse target. The
 * target itself is only read once the room has opted in, so a room that has not
 * is unaffected by it. A present but unusable setting throws.
 */
export function offloadPolicy(db: DatabaseSync, env: NodeJS.ProcessEnv = process.env): OffloadPolicy {
  const dir = roomConfigDir(db);
  const file = join(dir, OFFLOAD_CONFIG_FILE);
  let config: { enabled?: unknown; inline_bytes?: unknown } = {};
  const invalid = (why: string): never => {
    throw new Error(
      `offload: invalid setting: ${why}. Expected {"enabled": true, "inline_bytes": <1..${MAX_INLINE_BYTES}>} ` +
        `in ${file}, or SQUAD_OFFLOAD=1|0 and SQUAD_OFFLOAD_INLINE_BYTES`,
    );
  };
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      invalid(`${file} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid(`${file} must hold a JSON object`);
    const unknown = Object.keys(parsed as object).find((key) => key !== "enabled" && key !== "inline_bytes");
    if (unknown !== undefined) invalid(`unknown key "${unknown}"`);
    config = parsed as typeof config;
    if (config.enabled !== undefined && typeof config.enabled !== "boolean") invalid('"enabled" must be true or false');
  }
  const override = env.SQUAD_OFFLOAD?.trim();
  if (override && override !== "0" && override !== "1") invalid(`SQUAD_OFFLOAD is ${JSON.stringify(override)}`);
  const enabled = override ? override === "1" : config.enabled === true;
  const raw = env.SQUAD_OFFLOAD_INLINE_BYTES?.trim();
  const inlineBytes = raw ? Number(raw) : (config.inline_bytes ?? DEFAULT_INLINE_BYTES);
  if (typeof inlineBytes !== "number" || !Number.isSafeInteger(inlineBytes) || inlineBytes < 1 || inlineBytes > MAX_INLINE_BYTES)
    invalid(`the inline ceiling is ${JSON.stringify(raw || config.inline_bytes)}`);
  return { active: enabled && safehouseConfigFromEnv(env, {}, dir) !== null, inlineBytes: inlineBytes as number };
}

/** A write stopped before committing: `payload` has to reach the encrypted room first. */
export class OffloadRequired extends Error {
  constructor(
    readonly payload: Buffer,
    readonly sha256: string,
    readonly filename: string,
    readonly mediaType: string,
  ) {
    super(
      `offload: ${filename} is ${payload.length} bytes that this room keeps out of squad.db, and it has not been ` +
        "uploaded; nothing was written. Run the write through the squad CLI or MCP tools (or withOffload)",
    );
  }
}

/** Digests whose destination-scoped references were checked for the current synchronous write. */
type UploadedDigests = Pick<ReadonlySet<string>, "has">;
let uploaded: { db: DatabaseSync; digests: UploadedDigests } | null = null;

export function withUploaded<T>(db: DatabaseSync, digests: UploadedDigests, write: () => T): T {
  const previous = uploaded;
  uploaded = { db, digests };
  try {
    return write();
  } finally {
    uploaded = previous;
  }
}

/** The content address of `payload`, once it is uploaded; otherwise throws {@link OffloadRequired}. */
export function requireOffloaded(
  db: DatabaseSync,
  payload: Buffer,
  filename: string,
  mediaType: string,
): { sha256: string; size: number } {
  if (uploaded && uploaded.db !== db)
    throw new Error("offload: withOffload and the consuming write must use the same database connection");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  if (!uploaded?.digests.has(sha256)) throw new OffloadRequired(payload, sha256, filename, mediaType);
  return { sha256, size: payload.length };
}

/** A file a write was explicitly given, already read. */
export interface Artifact {
  name: string;
  media_type: string;
  data: Buffer;
}

/** `data` as text when it is faithful UTF-8 without NUL, else null. */
function asText(data: Buffer): string | null {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null;
  }
}

/**
 * How one supplied file is recorded: text at or below the ceiling inline,
 * anything else by digest once uploaded. A file with no inline form is refused
 * where offload is off.
 */
export function storeArtifact(
  db: DatabaseSync,
  { name, media_type, data }: Artifact,
  policy = offloadPolicy(db),
): HandoffAttachment {
  const text = asText(data);
  if (text !== null && data.length <= policy.inlineBytes) {
    const sha256 = createHash("sha256").update(data).digest("hex");
    return { name, media_type, size: data.length, sha256, text };
  }
  if (!policy.active)
    throw new Error(
      `offload: ${name} is ${text === null ? "not UTF-8 text" : `${data.length} bytes, over the ${policy.inlineBytes}-byte inline ceiling`}, ` +
        `so it can only be attached by offload, which is off here: set "enabled" in .squad/${OFFLOAD_CONFIG_FILE} ` +
        "(or SQUAD_OFFLOAD=1) and configure the room's safehouse target",
    );
  return { name, media_type, ...requireOffloaded(db, data, name, media_type) };
}

/**
 * The largest handoff, as JSON, that still carries attachment text inline in a
 * room with a safehouse target. A Matrix event is at most 65,536 bytes after
 * the daemon adds formatting and encryption, and a message it refuses holds
 * back every later one in the relay outbox.
 */
export const RELAYED_HANDOFF_BYTES = 16 * 1024;

function hasSafehouseTarget(db: DatabaseSync): boolean {
  try {
    return safehouseConfigFromEnv(process.env, {}, roomConfigDir(db)) !== null;
  } catch {
    return false; // an unusable target relays nothing
  }
}

/**
 * Format a handoff so the relay can carry it: while it is too large, the
 * largest inline attachment is uploaded and recorded by digest instead.
 */
export function fitHandoff(
  db: DatabaseSync,
  files: readonly Artifact[],
  records: readonly HandoffAttachment[],
  policy: OffloadPolicy,
  format: (attachments: HandoffAttachment[]) => string,
): string {
  const attachments = [...records];
  let body = format(attachments);
  if (!policy.active && !hasSafehouseTarget(db)) return body;
  while (Buffer.byteLength(JSON.stringify(body), "utf8") > RELAYED_HANDOFF_BYTES) {
    let largest = -1;
    for (const [i, { text, size }] of attachments.entries())
      if (text !== undefined && (largest < 0 || size > attachments[largest]!.size)) largest = i;
    if (largest < 0) break;
    if (!policy.active)
      throw new Error(
        `offload: with its attachments inline this handoff is over the ${RELAYED_HANDOFF_BYTES} bytes the safehouse ` +
          `relay carries: set "enabled" in .squad/${OFFLOAD_CONFIG_FILE} (or SQUAD_OFFLOAD=1) to upload them`,
      );
    const { name, media_type, data } = files[largest]!;
    attachments[largest] = { name, media_type, ...requireOffloaded(db, data, name, media_type) };
    body = format(attachments);
  }
  return body;
}

/** Refuse inline prose over the ceiling in a room that offloads: it is not a file anyone asked to upload. */
export function assertInline(policy: OffloadPolicy, label: string, text: string): void {
  const size = Buffer.byteLength(text, "utf8");
  if (policy.active && size > policy.inlineBytes)
    throw new Error(
      `offload: the ${label} is ${size} bytes, over this room's ${policy.inlineBytes}-byte inline ceiling; ` +
        "put it in a file and attach the file instead",
    );
}
