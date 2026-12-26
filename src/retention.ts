import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { envNumber } from "./db.js";

/**
 * Retention window (#404). Squad is for live collaboration: a message, an
 * unanswered cross-room request or a claim whose holder left days ago is not
 * live context, it only costs tokens and steers a new agent toward dead work.
 *
 * The window is read lazily, like presence staleness: `squad_join` history,
 * `squad_check` / `squad wait` unread messages and `cross_room_requests` leave
 * out anything older, without deleting it. Two things do write:
 *
 *  - `join()` releases claims whose holder has been gone longer than the
 *    window, with one summary system line ({@link expiredClaims}).
 *  - `squad prune` deletes old rows outright ({@link pruneRoom}).
 *
 * `SQUAD_RETENTION_DAYS=0` turns the window off: nothing is filtered or
 * auto-released, and `squad prune` then needs an explicit `--older-than`.
 */
export const DEFAULT_RETENTION_DAYS = 3;

const DAY_MS = 86_400_000;

/** `SQUAD_RETENTION_DAYS`, a non-negative number of days (fractions allowed); 0 = off. */
export function retentionDays(): number {
  return envNumber("SQUAD_RETENTION_DAYS", DEFAULT_RETENTION_DAYS);
}

/** The window in milliseconds, or null when it is turned off. */
export function retentionMs(): number | null {
  const days = retentionDays();
  return days > 0 ? days * DAY_MS : null;
}

/** ISO timestamp before which a row is outside the window, or null when the window is off. */
export function retentionCutoff(nowMs: number = Date.now()): string | null {
  const ms = retentionMs();
  return ms === null ? null : new Date(nowMs - ms).toISOString();
}

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: DAY_MS,
  w: 7 * DAY_MS,
};

/**
 * Parse a `--older-than` duration: a positive number with an optional unit
 * `s`, `m`, `h`, `d` (the default) or `w`, e.g. `3d`, `36h`, `2w`, `1.5`.
 */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([smhdw]?)$/i.exec(text.trim());
  const ms = m ? Number(m[1]) * UNIT_MS[(m[2] || "d").toLowerCase()] : NaN;
  if (!Number.isFinite(ms) || ms <= 0)
    throw new Error(`invalid duration '${text}': use a positive number with s, m, h, d or w (e.g. 3d)`);
  return ms;
}

/** Compact human form of a duration, for summaries ("3d", "36h", "90m"). */
export function formatDuration(ms: number): string {
  for (const [unit, size] of [["d", DAY_MS], ["h", 3_600_000], ["m", 60_000]] as const)
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  if (ms >= DAY_MS) return `${+(ms / DAY_MS).toFixed(2)}d`;
  if (ms >= 3_600_000) return `${+(ms / 3_600_000).toFixed(2)}h`;
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

export interface ExpiredClaim {
  id: number;
  path: string;
  persona: string;
  created_ts: string;
  /** The holder's last sign of life: newest session or member touch, else the claim itself. */
  last_active: string;
}

/**
 * Claims whose holder has been gone longer than the window: no session with a
 * live lease, and nothing from that persona (any session, or the durable
 * members row) since `cutoff`. A holder that is merely stale for a few minutes
 * keeps its claim; that case stays the explicit `squad release` takeover.
 */
export function expiredClaims(db: DatabaseSync, cutoff: string, nowMs: number = Date.now()): ExpiredClaim[] {
  const nowIso = new Date(nowMs).toISOString();
  return db
    .prepare(
      `SELECT * FROM (
         SELECT c.id, c.path, c.persona, c.created_ts,
                MAX(c.created_ts,
                    COALESCE((SELECT MAX(s.last_seen) FROM sessions s WHERE s.persona = c.persona), ''),
                    COALESCE((SELECT m.last_seen FROM members m WHERE m.persona = c.persona), '')
                ) AS last_active
           FROM claims c
          WHERE NOT EXISTS (SELECT 1 FROM sessions s
                             WHERE s.persona = c.persona AND s.left_ts IS NULL
                               AND s.lease_expires_at > ?))
        WHERE last_active < ?
        ORDER BY id ASC`,
    )
    .all(nowIso, cutoff) as unknown as ExpiredClaim[];
}

/** The one system line announcing auto-released (or pruned) claims. */
export function claimReleaseLine(released: ExpiredClaim[], windowMs: number): string {
  const shown = released.slice(0, 10).map((c) => `${c.path} (${c.persona})`);
  const more = released.length > shown.length ? `, +${released.length - shown.length} more` : "";
  return (
    `released ${released.length} stale claim${released.length === 1 ? "" : "s"} whose ` +
    `holder${released.length === 1 ? " has" : "s have"} been gone over ${formatDuration(windowMs)}: ` +
    `${shown.join(", ")}${more}`
  );
}

export interface PruneOptions {
  /** Rows older than this many milliseconds are pruned. */
  olderThanMs: number;
  /** Count only: write nothing. */
  dryRun?: boolean;
  /** Also prune aged `kind = 'handoff'` messages (kept by default). */
  includeHandoffs?: boolean;
  nowMs?: number;
}

export interface PruneReport {
  dry_run: boolean;
  older_than: string;
  cutoff: string;
  /** Messages deleted (or that would be). */
  messages: number;
  /** Of those, `kind = 'handoff'` rows deleted (0 unless `includeHandoffs` is set). */
  handoffs: number;
  /** Of those, unanswered inbound cross-room requests: expired, never answered. */
  cross_room_requests: number;
  /** Cross-room routing rows dropped with their messages. */
  routes: number;
  /** Delivered cross-room reply bookkeeping rows older than the cutoff. */
  deliveries: number;
  /** Claims whose holder has been gone longer than the cutoff. */
  claims: Array<{ path: string; persona: string }>;
  kept: KeptMessages & {
    messages: number;
    open_goals: number;
    claims: number;
    open_reviews: number;
    cross_room_requests: number;
  };
  /**
   * What the room takes on disk, `squad.db` + `-wal`, before the prune and
   * once it returned (#419). SQLite keeps the pages of deleted rows for
   * reuse, so a prune that deleted something follows them with a VACUUM; a
   * dry run, or a prune with nothing to delete, leaves the files alone.
   */
  bytes_before: number;
  bytes_after: number;
  /** `bytes_before - bytes_after`. */
  bytes_freed: number;
  /**
   * null once the freed pages are back on the filesystem, else why they are
   * still in the file -- another connection kept the room busy -- and what
   * returns them. The room is usable either way: new rows reuse the pages.
   */
  vacuum_deferred: string | null;
}

const count = (db: DatabaseSync, sql: string, ...args: Array<string | number>): number =>
  Number((db.prepare(sql).get(...args) as { n: number }).n);

/** Rows the prune deleted: the ones whose pages a VACUUM can return. */
const deletedRows = (r: Pick<PruneReport, "messages" | "routes" | "deliveries" | "claims">): number =>
  r.messages + r.routes + r.deliveries + r.claims.length;

/**
 * Bytes on disk of a connection's database file and its write-ahead log, or 0
 * for a database without a file (in memory).
 */
function roomBytes(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA database_list").get() as { file: string } | undefined;
  if (!row?.file) return 0;
  let bytes = 0;
  // The log is absent until the first write and after the last connection closes.
  for (const path of [row.file, `${row.file}-wal`]) {
    try {
      bytes += statSync(path).size;
    } catch {}
  }
  return bytes;
}

/**
 * Hand the pages a prune freed back to the filesystem (#419). SQLite keeps
 * them on its free list, so `squad.db` stays as large as before until VACUUM
 * rewrites it; in WAL mode the rewrite waits in `-wal` for a checkpoint that
 * also truncates the file, as after `squad node compact` (src/nodes.ts). Runs
 * after the deletions committed, outside any transaction. Returns null, or
 * why the space is still allocated: another connection held the room. That is
 * a note for the report, never a failed prune.
 */
function vacuumRoom(db: DatabaseSync): string | null {
  const remedy = "; 'squad node compact' on a quiet room returns the space";
  try {
    db.exec("VACUUM");
  } catch (err) {
    return (
      `VACUUM failed (${err instanceof Error ? err.message : String(err)}): the freed pages ` +
      `stay in squad.db and are reused by new rows${remedy}`
    );
  }
  let held: string;
  try {
    // busy: the log could not be reset. The next checkpoint returns the space.
    if (!(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }).busy) return null;
    held = "another connection kept";
  } catch (err) {
    held = `an error (${err instanceof Error ? err.message : String(err)}) kept`;
  }
  return `${held} the write-ahead log in place: squad.db keeps its old size until the next checkpoint${remedy}`;
}

const OLD_MESSAGE_SQL = "m.ts < ?";
const PENDING_DELIVERY_SQL = "m.id IN (SELECT message_id FROM route_deliveries WHERE status = 'pending')";

export function prunableMessageSql(includeHandoffs = false): string {
  return `${OLD_MESSAGE_SQL} AND NOT (${PENDING_DELIVERY_SQL}) AND m.id <= ?${includeHandoffs ? "" : " AND m.kind != 'handoff'"}`;
}

/**
 * Prune protects every message above the lowest stored cursor, including
 * cursors left by retired targets. With no rows there is no upper bound.
 */
export function relayFloor(db: DatabaseSync): number {
  const lowest = (
    db.prepare("SELECT MIN(last_message_id) AS m FROM relay_cursors").get() as { m: number | null }
  ).m;
  return lowest ?? Number.MAX_SAFE_INTEGER;
}

/** Every stored target tied at the prune floor. */
export function relayFloorTargets(db: DatabaseSync, floor = relayFloor(db)): string[] {
  return db
    .prepare("SELECT target FROM relay_cursors WHERE last_message_id=? ORDER BY target")
    .all(floor)
    .map((row) => String(row.target));
}

/**
 * Old messages the prune exemptions keep, each counted once under the rule
 * that holds it. The rules overlap, so they are applied in order: a pending
 * delivery outranks the relay cursor ({@link relayFloor}), which outranks the
 * handoff exemption.
 */
export interface KeptMessages {
  /** Old `kind = 'handoff'` messages kept by the default handoff exemption. */
  handoffs: number;
  /** Old messages kept because a cross-room reply is still awaiting delivery. */
  pending_deliveries: number;
  /** Old messages kept because a relay target has not shipped them yet. */
  unshipped: number;
}

/**
 * The old messages (`ts` before `cutoff`) each prune exemption keeps; see
 * {@link KeptMessages}. Read-only, and the one place the prune report and
 * the room doctor both count what a prune keeps, so the doctor's explanation
 * cannot drift from what `squad prune` does.
 */
export function keptMessageCounts(
  db: DatabaseSync,
  cutoff: string,
  floor: number,
  includeHandoffs = false,
): KeptMessages {
  const pending_deliveries = count(
    db,
    `SELECT COUNT(*) AS n FROM messages m WHERE ${OLD_MESSAGE_SQL} AND ${PENDING_DELIVERY_SQL}`,
    cutoff,
  );
  const unshipped = count(
    db,
    `SELECT COUNT(*) AS n FROM messages m WHERE ${OLD_MESSAGE_SQL} AND NOT (${PENDING_DELIVERY_SQL}) AND m.id > ?`,
    cutoff,
    floor,
  );
  const handoffs = includeHandoffs
    ? 0
    : count(
        db,
        `SELECT COUNT(*) AS n FROM messages m WHERE ${OLD_MESSAGE_SQL} AND NOT (${PENDING_DELIVERY_SQL}) AND m.id <= ? AND m.kind = 'handoff'`,
        cutoff,
        floor,
      );
  return { handoffs, pending_deliveries, unshipped };
}

/**
 * `squad prune` (#404): delete what has aged out of live collaboration.
 *
 * Deletes, older than the cutoff:
 *  - `messages` rows (by `ts`), except `kind = 'handoff'` rows unless
 *    `includeHandoffs` is set (#426), replies whose cross-room delivery is
 *    still pending (`route_deliveries.status = 'pending'`), and anything a
 *    relay target (`relay_cursors`) has not shipped yet;
 *  - the `message_routes` rows of deleted messages -- this is how an
 *    unanswered inbound cross-room request expires; no reply is sent -- except
 *    `delivered` rows, which stay as the dedupe record for a retried delivery;
 *  - delivered `route_deliveries` rows;
 *  - `claims` whose holder has been gone longer than the cutoff
 *    ({@link expiredClaims}).
 *
 * Never touches goals, review requests, Science Cards / nodes / integration
 * state, divergence rounds, members, sessions or any read cursor. Message ids
 * are AUTOINCREMENT, so a deleted id is never reused and every cursor stays
 * valid as is. The derived FTS5 search index (`messages_fts`, src/db.ts) stays
 * in step with deleted messages through its delete trigger inside the same
 * savepoint (including on an unbackfilled room, where unindexed rows are
 * skipped cleanly). One transaction; a dry run computes the same counts and
 * rolls back nothing because it writes nothing.
 *
 * Deleted rows only move their pages to SQLite's free list, so once that
 * transaction has committed, a prune that deleted something returns the
 * space with a VACUUM ({@link vacuumRoom}) and reports the room's size on
 * disk before and after (#419). A dry run, or a prune with nothing to
 * delete, leaves the file alone.
 */
export function pruneRoom(db: DatabaseSync, opts: PruneOptions): PruneReport {
  const nowMs = opts.nowMs ?? Date.now();
  const cutoff = new Date(nowMs - opts.olderThanMs).toISOString();
  const dryRun = opts.dryRun === true;
  const includeHandoffs = opts.includeHandoffs === true;
  const bytesBefore = roomBytes(db);
  let report: PruneReport;
  db.exec("SAVEPOINT squad_prune");
  try {
    const floor = relayFloor(db);
    const prunable = prunableMessageSql(includeHandoffs);

    const messages = count(db, `SELECT COUNT(*) AS n FROM messages m WHERE ${prunable}`, cutoff, floor);
    const handoffs = includeHandoffs
      ? count(db, `SELECT COUNT(*) AS n FROM messages m WHERE ${prunable} AND m.kind = 'handoff'`, cutoff, floor)
      : 0;
    const crossRoom = count(
      db,
      `SELECT COUNT(*) AS n FROM message_routes r JOIN messages m ON m.id = r.message_id
        WHERE r.direction = 'inbound' AND r.answered_ts IS NULL AND ${prunable}`,
      cutoff,
      floor,
    );
    const routes = count(
      db,
      `SELECT COUNT(*) AS n FROM message_routes r JOIN messages m ON m.id = r.message_id
        WHERE r.direction != 'delivered' AND ${prunable}`,
      cutoff,
      floor,
    );
    const deliveries = count(
      db,
      `SELECT COUNT(*) AS n FROM route_deliveries
        WHERE status = 'delivered' AND COALESCE(delivered_ts, created_ts) < ?`,
      cutoff,
    );
    const kept = keptMessageCounts(db, cutoff, floor, includeHandoffs);
    const claims = expiredClaims(db, cutoff, nowMs);

    if (!dryRun) {
      db.prepare(
        `DELETE FROM message_routes WHERE direction != 'delivered' AND message_id IN
           (SELECT m.id FROM messages m WHERE ${prunable})`,
      ).run(cutoff, floor);
      db.prepare(`DELETE FROM messages AS m WHERE ${prunable}`).run(cutoff, floor);
      db.prepare(
        "DELETE FROM route_deliveries WHERE status = 'delivered' AND COALESCE(delivered_ts, created_ts) < ?",
      ).run(cutoff);
      const del = db.prepare("DELETE FROM claims WHERE id = ?");
      for (const c of claims) del.run(c.id);
    }

    const totalMessages = count(db, "SELECT COUNT(*) AS n FROM messages");
    report = {
      dry_run: dryRun,
      older_than: formatDuration(opts.olderThanMs),
      cutoff,
      messages,
      handoffs,
      cross_room_requests: crossRoom,
      routes,
      deliveries,
      claims: claims.map((c) => ({ path: c.path, persona: c.persona })),
      kept: {
        messages: dryRun ? totalMessages - messages : totalMessages,
        ...kept,
        open_goals: count(db, "SELECT COUNT(*) AS n FROM goals WHERE status = 'open'"),
        claims: count(db, "SELECT COUNT(*) AS n FROM claims") - (dryRun ? claims.length : 0),
        open_reviews: count(
          db,
          `SELECT COUNT(*) AS n FROM review_requests WHERE status IN ('pending', 'claimed')
             AND (expires_ts IS NULL OR expires_ts > ?)`,
          new Date(nowMs).toISOString(),
        ),
        cross_room_requests:
          count(
            db,
            "SELECT COUNT(*) AS n FROM message_routes WHERE direction = 'inbound' AND answered_ts IS NULL",
          ) - (dryRun ? crossRoom : 0),
      },
      bytes_before: bytesBefore,
      bytes_after: bytesBefore,
      bytes_freed: 0,
      vacuum_deferred: null,
    };
    db.exec("RELEASE squad_prune");
  } catch (err) {
    db.exec("ROLLBACK TO squad_prune; RELEASE squad_prune");
    throw err;
  }
  // The deletions are committed. Reclaiming their pages cannot fail the prune.
  if (!dryRun && deletedRows(report) > 0) report.vacuum_deferred = vacuumRoom(db);
  report.bytes_after = roomBytes(db);
  report.bytes_freed = report.bytes_before - report.bytes_after;
  return report;
}

/** A byte count for people: "96 B", "450 KB", "6.2 MB". */
function formatBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.round(bytes)} B`;
}

/** The room's measured size change, including any concurrent writes (#419). */
function diskLine(r: PruneReport): string {
  const files = "(squad.db + -wal)";
  const before = formatBytes(r.bytes_before);
  const context = r.dry_run ? " (dry run)" : deletedRows(r) === 0 ? " (nothing deleted)" : "";
  const deferred = r.vacuum_deferred === null ? "" : `; vacuum deferred: ${r.vacuum_deferred}`;
  if (r.bytes_before === r.bytes_after)
    return `disk: ${before} ${files}, unchanged${context}${deferred}`;

  const delta = formatBytes(Math.abs(r.bytes_freed));
  let change = `${delta} freed`;
  if (r.bytes_freed < 0) change = `grew by ${delta}`;
  else if (context || deferred) change = `shrank by ${delta}`;
  return `disk: ${before} before, ${formatBytes(r.bytes_after)} after ${files}: ${change}${context}${deferred}`;
}

/** The human-readable `squad prune` report. */
export function formatPruneReport(r: PruneReport): string {
  const verb = r.dry_run ? "would prune" : "pruned";
  const lines = [
    `${r.dry_run ? "dry run: " : ""}${verb} rows older than ${r.older_than} (before ${r.cutoff}):`,
    `  messages:             ${r.messages}` +
      (r.handoffs ? ` (incl. ${r.handoffs} handoff${r.handoffs === 1 ? "" : "s"})` : ""),
    `  cross-room requests:  ${r.cross_room_requests} (expired unanswered; no reply is sent)`,
    `  routing rows:         ${r.routes}`,
    `  delivered replies:    ${r.deliveries}`,
    `  stale claims:         ${r.claims.length}${r.claims.length ? ` (${r.claims.map((c) => `${c.path} by ${c.persona}`).slice(0, 10).join(", ")}${r.claims.length > 10 ? ", ..." : ""})` : ""}`,
    "kept:",
    `  messages:             ${r.kept.messages}` +
      (r.kept.handoffs ? ` (incl. ${r.kept.handoffs} old handoff${r.kept.handoffs === 1 ? "" : "s"})` : "") +
      (r.kept.pending_deliveries ? ` (incl. ${r.kept.pending_deliveries} old, reply delivery pending)` : "") +
      (r.kept.unshipped ? ` (incl. ${r.kept.unshipped} old, not yet relayed)` : ""),
    `  open goals:           ${r.kept.open_goals}`,
    `  claims:               ${r.kept.claims}`,
    `  open reviews:         ${r.kept.open_reviews}`,
    `  cross-room requests:  ${r.kept.cross_room_requests}`,
    "  Science Cards, nodes, integration state, members and read cursors are never pruned.",
    diskLine(r),
  ];
  return lines.join("\n") + "\n";
}

/** What `squad prune` would remove at the default window: the join/wait backlog hint (#404). */
export interface Backlog {
  older_than: string;
  messages: number;
  cross_room_requests: number;
  claims: number;
  hint: string;
}

/**
 * The prunable backlog behind the retention window, or null when there is
 * none (or the window is off). Counts only -- a `pruneRoom` dry run -- so
 * join and `squad wait` can point at `/squad:prune` without writing.
 */
export function backlog(db: DatabaseSync, nowMs: number = Date.now()): Backlog | null {
  const windowMs = retentionMs();
  if (windowMs === null) return null;
  const r = pruneRoom(db, { olderThanMs: windowMs, dryRun: true, nowMs });
  if (r.messages === 0 && r.cross_room_requests === 0 && r.claims.length === 0) return null;
  const parts = [
    r.messages ? `${r.messages} message(s)` : "",
    r.cross_room_requests ? `${r.cross_room_requests} expired cross-room request(s)` : "",
    r.claims.length ? `${r.claims.length} stale claim(s)` : "",
  ].filter(Boolean);
  return {
    older_than: r.older_than,
    messages: r.messages,
    cross_room_requests: r.cross_room_requests,
    claims: r.claims.length,
    hint: `${parts.join(", ")} older than ${r.older_than}: run /squad:prune (squad prune --dry-run first)`,
  };
}
