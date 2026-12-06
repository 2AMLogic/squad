import type { DatabaseSync } from "node:sqlite";
import { presenceState, type PresenceState } from "./presence.js";

/**
 * Goal board and advisory claims: the shared goal list with its done / reopen
 * transitions, and the advisory file claims annotated with their holder's
 * presence. Extracted from `core.ts`; `Squad.goals`, `Squad.goalAdd`,
 * `Squad.goalDone`, `Squad.goalReopen`, `Squad.claims`, `Squad.claim` and
 * `Squad.release` delegate here (`core.ts` re-exports the types). Shared room
 * state is passed in as an explicit {@link BoardContext} rather than reached
 * through `Squad` internals.
 */

const now = () => new Date().toISOString();

/**
 * What the board operations need from the room: the db handle, the acting
 * persona, and a way to announce a system message in chat. `Squad` calls
 * `touch()` itself before delegating, so presence renewal is not part of the
 * context.
 */
export interface BoardContext {
  db: DatabaseSync;
  persona: string;
  send(body: string, kind: "system"): unknown;
}

export interface Goal {
  id: number;
  body: string;
  status: "open" | "done";
  created_by: string;
  created_ts: string;
  done_by: string | null;
  done_ts: string | null;
}

/** An advisory claim on a file path (or freeform label). Never a lock. */
export interface Claim {
  id: number;
  path: string;
  persona: string;
  created_ts: string;
}

/** A claim as listed: annotated with its holder's presence so peers can judge it. */
export interface ClaimView extends Claim {
  /** Holder's last_seen, or null when the holder has no live session. */
  last_seen: string | null;
  /** The holder's presence, from the same lease signal `members()` reports. */
  holder_state: PresenceState;
  /** True when the holder's lease has expired — i.e. holder_state is stale. */
  stale: boolean;
}

export function goals(ctx: BoardContext, includeDone = false): Goal[] {
  const sql = includeDone
    ? "SELECT * FROM goals ORDER BY id ASC"
    : "SELECT * FROM goals WHERE status = 'open' ORDER BY id ASC";
  return ctx.db.prepare(sql).all() as unknown as Goal[];
}

/** Adds a goal and announces it in chat as a system message. */
export function goalAdd(ctx: BoardContext, body: string): Goal {
  const ts = now();
  const { lastInsertRowid } = ctx.db
    .prepare("INSERT INTO goals (body, created_by, created_ts) VALUES (?, ?, ?)")
    .run(body, ctx.persona, ts);
  const id = Number(lastInsertRowid);
  ctx.send(`${ctx.persona} added goal #${id}: ${body}`, "system");
  return {
    id,
    body,
    status: "open",
    created_by: ctx.persona,
    created_ts: ts,
    done_by: null,
    done_ts: null,
  };
}

/** Marks a goal done and announces it in chat as a system message. */
export function goalDone(ctx: BoardContext, id: number): Goal {
  const goal = ctx.db.prepare("SELECT * FROM goals WHERE id = ?").get(id) as
    | unknown
    | undefined;
  if (!goal) throw new Error(`no goal with id ${id}`);
  if ((goal as Goal).status === "done") return goal as Goal;
  const ts = now();
  ctx.db
    .prepare("UPDATE goals SET status = 'done', done_by = ?, done_ts = ? WHERE id = ?")
    .run(ctx.persona, ts, id);
  ctx.send(`${ctx.persona} marked goal #${id} done: ${(goal as Goal).body}`, "system");
  return { ...(goal as Goal), status: "done", done_by: ctx.persona, done_ts: ts };
}

/** Reopens a done goal (undoes goalDone) and announces it in chat as a system message. */
export function goalReopen(ctx: BoardContext, id: number): Goal {
  const goal = ctx.db.prepare("SELECT * FROM goals WHERE id = ?").get(id) as
    | unknown
    | undefined;
  if (!goal) throw new Error(`no goal with id ${id}`);
  if ((goal as Goal).status === "open") return goal as Goal;
  ctx.db
    .prepare("UPDATE goals SET status = 'open', done_by = NULL, done_ts = NULL WHERE id = ?")
    .run(id);
  ctx.send(`${ctx.persona} reopened goal #${id}: ${(goal as Goal).body}`, "system");
  return { ...(goal as Goal), status: "open", done_by: null, done_ts: null };
}

/**
 * Current advisory claims, oldest first, each annotated with its holder's
 * presence. Staleness comes from the holder's *lease* — the same signal
 * members() reports — so a claim and its holder can never disagree about
 * whether they are stale.
 */
export function claims(ctx: BoardContext): ClaimView[] {
  const rows = ctx.db
    .prepare(
      `SELECT c.id, c.path, c.persona, c.created_ts,
                (SELECT MAX(s.last_seen) FROM sessions s
                  WHERE s.persona = c.persona AND s.left_ts IS NULL) AS last_seen,
                (SELECT MAX(s.lease_expires_at) FROM sessions s
                  WHERE s.persona = c.persona AND s.left_ts IS NULL) AS lease_expires_at
           FROM claims c
          ORDER BY c.id ASC`,
    )
    .all() as unknown as Array<
      Claim & { last_seen: string | null; lease_expires_at: string | null }
    >;
  const nowMs = Date.now();
  return rows.map(({ lease_expires_at, ...r }) => {
    // No live session means the holder left or never came back — stale.
    const holder_state = presenceState(r.last_seen, lease_expires_at, nowMs);
    return { ...r, holder_state, stale: holder_state === "stale" };
  });
}

/**
 * Stake an advisory claim on a path and announce it in chat as a system
 * message. Idempotent for your own claim. Claiming a path a teammate already
 * holds is allowed — this is visibility, not a lock — but the announcement
 * names the existing holders so the conflict is impossible to miss.
 */
export function claim(ctx: BoardContext, path: string): Claim {
  const existing = ctx.db
    .prepare("SELECT * FROM claims WHERE path = ? ORDER BY id ASC")
    .all(path) as unknown as Claim[];
  const mine = existing.find((c) => c.persona === ctx.persona);
  if (mine) return mine;
  const ts = now();
  const { lastInsertRowid } = ctx.db
    .prepare("INSERT INTO claims (path, persona, created_ts) VALUES (?, ?, ?)")
    .run(path, ctx.persona, ts);
  const others = existing.map((c) => c.persona);
  const note = others.length
    ? ` — already claimed by ${others.join(", ")}; claims are advisory, coordinate in chat`
    : "";
  ctx.send(`${ctx.persona} claimed ${path}${note}`, "system");
  return { id: Number(lastInsertRowid), path, persona: ctx.persona, created_ts: ts };
}

/**
 * Drop claims on a path and announce it. Releases your own claim; if you hold
 * none, releases the peers' claims on that path (the explicit takeover path
 * for a stale claim left by a departed teammate). A no-op returning [] when
 * nothing is claimed on that path.
 */
export function release(ctx: BoardContext, path: string): Claim[] {
  const rows = ctx.db
    .prepare("SELECT * FROM claims WHERE path = ? ORDER BY id ASC")
    .all(path) as unknown as Claim[];
  if (rows.length === 0) return [];
  const mine = rows.filter((c) => c.persona === ctx.persona);
  const released = mine.length > 0 ? mine : rows;
  const del = ctx.db.prepare("DELETE FROM claims WHERE id = ?");
  for (const c of released) del.run(c.id);
  const owners = [...new Set(released.map((c) => c.persona))].filter((p) => p !== ctx.persona);
  const note = owners.length ? ` (held by ${owners.join(", ")})` : "";
  ctx.send(`${ctx.persona} released ${path}${note}`, "system");
  return released;
}
