import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

// The expression also recognizes notices queued by older builds with the full envelope.
const REDACTION_TARGET = "trim(json_extract(entry, '$.redaction.redacts'))";

/**
 * All Squad rooms using a daemon persona share its consuming cursor. The
 * separate SQLite lock stays held across both the durable inbox commit and
 * the consuming RPC. The OS releases it when a reader exits or crashes.
 */
export async function withSafehouseInbox<T>(
  socket: string, persona: string, timeoutMs: number, signal: AbortSignal | undefined,
  read: (inbox: DatabaseSync) => Promise<T>,
): Promise<T> {
  const state = process.env.XDG_STATE_HOME;
  const root = state && isAbsolute(state) ? state : join(homedir(), ".local", "state");
  const mailbox = createHash("sha256").update(JSON.stringify([realpathSync(socket), persona])).digest("hex");
  const dir = join(root, "squad", "safehouse", mailbox);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(dir, "consumer.lock"));
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch (err) {
        if ((err as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw err;
        await sleep(20, undefined, { signal });
      }
    }
    const inbox = new DatabaseSync(join(dir, "pending.db"));
    try {
      inbox.exec("PRAGMA secure_delete = ON");
      inbox.exec(`CREATE TABLE IF NOT EXISTS pending (
        room_id TEXT NOT NULL, event_id TEXT NOT NULL, entry TEXT NOT NULL, UNIQUE(room_id, event_id)
      )`);
      if (!inbox.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'pending_redaction_target'").get()) {
        // Upgrade queues that already acknowledged a deletion but still hold its body.
        inbox.exec(`
          BEGIN;
          CREATE INDEX pending_redaction_target ON pending(room_id, ${REDACTION_TARGET})
            WHERE ${REDACTION_TARGET} IS NOT NULL;
          DELETE FROM pending AS message WHERE ${REDACTION_TARGET} IS NULL AND EXISTS (
            SELECT 1 FROM pending AS notice
            WHERE notice.room_id = message.room_id AND ${REDACTION_TARGET} = message.event_id
          );
          COMMIT;
        `);
      }
      return await read(inbox);
    } finally {
      inbox.close();
    }
  } finally {
    lock.close();
  }
}

export interface DeferredEnvelope {
  roomId: string;
  eventId: string;
  redacts?: string;
  raw: unknown;
  index: number;
}

const MAX_PENDING_ENTRIES = 1024;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;

/** Save other rooms' mail in cursor order. The first envelope that won't fit stays on the daemon. */
export function queueDeferred(inbox: DatabaseSync, entries: DeferredEnvelope[]): DeferredEnvelope | undefined {
  if (!entries.length) return;
  // withSafehouseInbox holds the exclusive consumer lock across this transaction and the cursor advance.
  const usage = inbox.prepare("SELECT count(*) AS n, coalesce(sum(octet_length(entry)), 0) AS bytes FROM pending").get()!;
  let count = Number(usage.n);
  let bytes = Number(usage.bytes);
  const seen = inbox.prepare("SELECT 1 FROM pending WHERE room_id = ? AND event_id = ?");
  const redacted = inbox.prepare(`SELECT 1 FROM pending WHERE room_id = ? AND ${REDACTION_TARGET} = ?`);
  const body = inbox.prepare(
    `SELECT octet_length(entry) AS bytes FROM pending WHERE room_id = ? AND event_id = ? AND ${REDACTION_TARGET} IS NULL`,
  );
  const removeBody = inbox.prepare(
    `DELETE FROM pending WHERE room_id = ? AND event_id = ? AND ${REDACTION_TARGET} IS NULL`,
  );
  const save = inbox.prepare("INSERT INTO pending(room_id, event_id, entry) VALUES (?, ?, ?)");
  let blocked: DeferredEnvelope | undefined;
  inbox.exec("BEGIN");
  try {
    for (const entry of entries) {
      // A retry can acknowledge a previously saved envelope even when the inbox is full.
      if (seen.get(entry.roomId, entry.eventId)) continue;
      if (!entry.redacts && redacted.get(entry.roomId, entry.eventId)) continue;
      // Keep the notice for the receiving room, which may already have imported the target.
      const replaced = entry.redacts ? body.get(entry.roomId, entry.redacts) : undefined;
      const json = JSON.stringify(entry.redacts
        ? { room_id: entry.roomId, event_id: entry.eventId, redaction: { redacts: entry.redacts } }
        : entry.raw);
      const size = Buffer.byteLength(json);
      const nextCount = count + (replaced ? 0 : 1);
      const nextBytes = bytes - Number(replaced?.bytes ?? 0) + size;
      if (nextCount > MAX_PENDING_ENTRIES || nextBytes > MAX_PENDING_BYTES) {
        blocked = entry;
        break;
      }
      if (entry.redacts && replaced) removeBody.run(entry.roomId, entry.redacts);
      save.run(entry.roomId, entry.eventId, json);
      count = nextCount;
      bytes = nextBytes;
    }
    inbox.exec("COMMIT");
  } catch (err) {
    if (inbox.isTransaction) inbox.exec("ROLLBACK");
    throw err;
  }
  return blocked;
}
