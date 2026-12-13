import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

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
      inbox.exec(`CREATE TABLE IF NOT EXISTS pending (
        room_id TEXT NOT NULL, event_id TEXT NOT NULL, entry TEXT NOT NULL, UNIQUE(room_id, event_id)
      )`);
      return await read(inbox);
    } finally {
      inbox.close();
    }
  } finally {
    lock.close();
  }
}
