import type { DatabaseSync } from "node:sqlite";
import { envMinutes } from "./db.js";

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
  return envMinutes("SQUAD_RETENTION_DAYS", DEFAULT_RETENTION_DAYS);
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
  nowMs?: number;
}

export interface PruneReport {
  dry_run: boolean;
  older_than: string;
  cutoff: string;
  /** Messages deleted (or that would be). */
  messages: number;
  /** Of those, unanswered inbound cross-room requests: expired, never answered. */
  cross_room_requests: number;
  /** Cross-room routing rows dropped with their messages. */
  routes: number;
  /** Delivered cross-room reply bookkeeping rows older than the cutoff. */
  deliveries: number;
  /** Claims whose holder has been gone longer than the cutoff. */
  claims: Array<{ path: string; persona: string }>;
  kept: {
    messages: number;
    /** Old messages kept because a cross-room reply is still awaiting delivery. */
    pending_deliveries: number;
    /** Old messages kept because a relay target has not shipped them yet. */
    unshipped: number;
    open_goals: number;
    claims: number;
    open_reviews: number;
    cross_room_requests: number;
  };
}

const count = (db: DatabaseSync, sql: string, ...args: Array<string | number>): number =>
  Number((db.prepare(sql).get(...args) as { n: number }).n);

/**
 * `squad prune` (#404): delete what has aged out of live collaboration.
 *
 * Deletes, older than the cutoff:
 *  - `messages` rows (by `ts`), except a reply whose cross-room delivery is
 *    still pending (`route_deliveries.status = 'pending'`) and anything a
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
 */
export function pruneRoom(db: DatabaseSync, opts: PruneOptions): PruneReport {
  const nowMs = opts.nowMs ?? Date.now();
  const cutoff = new Date(nowMs - opts.olderThanMs).toISOString();
  const dryRun = opts.dryRun === true;
  db.exec("SAVEPOINT squad_prune");
  try {
    // A relay target's high-water mark: messages above the lowest one have
    // not reached every configured endpoint yet.
    const relayFloor = (
      db.prepare("SELECT MIN(last_message_id) AS m FROM relay_cursors").get() as { m: number | null }
    ).m;
    const floor = relayFloor ?? Number.MAX_SAFE_INTEGER;
    const old = "m.ts < ?";
    const pending = "m.id IN (SELECT message_id FROM route_deliveries WHERE status = 'pending')";
    const prunable = `${old} AND NOT (${pending}) AND m.id <= ?`;

    const messages = count(db, `SELECT COUNT(*) AS n FROM messages m WHERE ${prunable}`, cutoff, floor);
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
    const keptPending = count(db, `SELECT COUNT(*) AS n FROM messages m WHERE ${old} AND ${pending}`, cutoff);
    const unshipped = count(
      db,
      `SELECT COUNT(*) AS n FROM messages m WHERE ${old} AND NOT (${pending}) AND m.id > ?`,
      cutoff,
      floor,
    );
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
    const report: PruneReport = {
      dry_run: dryRun,
      older_than: formatDuration(opts.olderThanMs),
      cutoff,
      messages,
      cross_room_requests: crossRoom,
      routes,
      deliveries,
      claims: claims.map((c) => ({ path: c.path, persona: c.persona })),
      kept: {
        messages: dryRun ? totalMessages - messages : totalMessages,
        pending_deliveries: keptPending,
        unshipped,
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
    };
    db.exec("RELEASE squad_prune");
    return report;
  } catch (err) {
    db.exec("ROLLBACK TO squad_prune; RELEASE squad_prune");
    throw err;
  }
}

/** The human-readable `squad prune` report. */
export function formatPruneReport(r: PruneReport): string {
  const verb = r.dry_run ? "would prune" : "pruned";
  const lines = [
    `${r.dry_run ? "dry run: " : ""}${verb} rows older than ${r.older_than} (before ${r.cutoff}):`,
    `  messages:             ${r.messages}`,
    `  cross-room requests:  ${r.cross_room_requests} (expired unanswered; no reply is sent)`,
    `  routing rows:         ${r.routes}`,
    `  delivered replies:    ${r.deliveries}`,
    `  stale claims:         ${r.claims.length}${r.claims.length ? ` (${r.claims.map((c) => `${c.path} by ${c.persona}`).slice(0, 10).join(", ")}${r.claims.length > 10 ? ", ..." : ""})` : ""}`,
    "kept:",
    `  messages:             ${r.kept.messages}` +
      (r.kept.pending_deliveries ? ` (incl. ${r.kept.pending_deliveries} old, reply delivery pending)` : "") +
      (r.kept.unshipped ? ` (incl. ${r.kept.unshipped} old, not yet relayed)` : ""),
    `  open goals:           ${r.kept.open_goals}`,
    `  claims:               ${r.kept.claims}`,
    `  open reviews:         ${r.kept.open_reviews}`,
    `  cross-room requests:  ${r.kept.cross_room_requests}`,
    "  Science Cards, nodes, integration state, members and read cursors are never pruned.",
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
