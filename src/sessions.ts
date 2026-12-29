import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import {
  automaticLabel,
  automaticPersona,
  isReservedPersona,
  reserveAutomaticPersona,
  reservedPersonaReason,
  type AgentIdentity,
} from "./identity.js";
import { presenceState, staleMinutes, type PresenceState } from "./presence.js";

/**
 * One connection's presence lease. A row per *session* (an MCP server process,
 * a CLI invocation), not per persona: the same persona can legitimately be in
 * the room twice. Renewed by `touch()` on every operation; ended explicitly by
 * `leave()`, which stamps `left_ts`.
 */
export interface Session {
  session_id: string;
  persona: string;
  joined_at: string;
  last_seen: string;
  lease_expires_at: string;
  /** Set when the session left explicitly; null while the session is live. */
  left_ts: string | null;
}

/**
 * A persona present in the room: the live sessions of one persona rolled up,
 * annotated with derived presence so a peer can tell a pause from a death
 * without asking.
 */
export interface Member {
  persona: string;
  /** First time this persona was ever seen (survives leaving and rejoining). */
  first_seen: string;
  /** Freshest last_seen across this persona's live sessions. */
  last_seen: string;
  /** When the freshest lease runs out; past this the persona reads as stale. */
  lease_expires_at: string;
  state: PresenceState;
  /** How many live sessions this persona holds (usually 1). */
  sessions: number;
  /**
   * One entry per live session, freshest first — present only when
   * `sessions > 1`, i.e. when unrelated agents share this persona and the
   * rolled-up presence cannot say which of them is active (#120, #136).
   * Omitted for a single-session persona, whose payload is unchanged.
   */
  sessions_detail?: MemberSession[];
}

/**
 * One live session of a shared persona, as listed in
 * `Member.sessions_detail`. `session_id` is the full presence-session id —
 * the same value `Message.session_id` records — so a message can be matched
 * to the seat that posted it; `shortSessionId()` gives its display form.
 */
export interface MemberSession {
  session_id: string;
  joined_at: string;
  last_seen: string;
  lease_expires_at: string;
  state: PresenceState;
}

/** Characters of a session id shown wherever a session is displayed. */
export const SHORT_SESSION_ID_LENGTH = 8;

/**
 * The display form of a presence-session id (its first
 * SHORT_SESSION_ID_LENGTH characters), used by `squad who` to tell apart
 * the sessions of a shared persona. Full ids are stored and returned in
 * payloads; this is only how they are rendered for a human.
 */
export function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, SHORT_SESSION_ID_LENGTH);
}

/** What `leave()` did: the sessions it ended, or an empty result for a no-op. */
export interface LeaveResult {
  persona: string;
  /** Session ids ended by this call (empty when the caller held none). */
  sessions_ended: string[];
  /** When they ended, or null for a no-op. */
  left_ts: string | null;
  /** Live sessions this persona still holds after the call. */
  sessions_remaining: number;
}

/**
 * The outcome of a requested rename (see `Squad.requestPersona`): whether it
 * took effect, the identity in force afterwards, and — when it did not — why.
 */
export interface PersonaRequestResult {
  /** The connection's identity after the request (unchanged when refused). */
  persona: string;
  /** True when the rename took effect. */
  applied: boolean;
  /** Present only when the rename was refused: the reason, for the caller. */
  note?: string;
}

/**
 * Another connection is already in the room under the identity you just
 * joined as. Co-named sessions are filtered out of each other's messages by
 * self-suppression (`check()` excludes your own sender), so this is reported
 * rather than left to be discovered as unexplained silence (#50).
 */
export interface IdentityCollision {
  /** The contested identity. */
  persona: string;
  /** Other sessions currently holding it with an unexpired lease. */
  session_ids: string[];
  /** Human-readable warning, including the way out. */
  note: string;
}

const now = () => new Date().toISOString();

/**
 * Session rows older than this are swept on join: a session nobody has touched
 * for a day is long past stale, and without a sweep every process that ever
 * connected would accumulate a row forever.
 */
const SESSION_RETENTION_HOURS = 24;

/**
 * The one separator a refined persona may use. A pinned identity
 * (`SQUAD_PERSONA`) is a *namespace*, not an exact name: `codex` may join as
 * `codex-2`, never as `fable`.
 *
 * `-` only, deliberately. Issue #50 also floated `codex/sol3`, but `/` is
 * outside the charset the MCP `persona` argument validates against
 * (`^[a-z0-9][a-z0-9_-]{0,127}$`), so such a request is rejected by input
 * validation before any refinement logic sees it — and a persona string is
 * interpolated into chat announcements, claim listings, and CLI output, where
 * a path-like separator reads as a path. `_` is left out for the same reason
 * one separator is better than two: `<pinned>-<n>` is the single convention
 * documented in the fanout skill, so there is nothing to guess.
 */
export const PERSONA_REFINEMENT_SEPARATOR = "-";

/**
 * Does `requested` refine `pinned`? True for the pinned name itself and for
 * `<pinned>-<suffix>`; false for everything else. This is what keeps the pin's
 * anti-impersonation property while letting N sessions of one agent hold
 * distinct identities: `codex` -> `codex-2` is a refinement, `codex` -> `fable`
 * is not, and neither is `codex` -> `codex2` (a different name that merely
 * looks similar). Compared case-insensitively, matching the case-insensitive
 * regex the `persona` argument is validated with.
 */
export function isPersonaRefinement(pinned: string, requested: string): boolean {
  const base = pinned.toLowerCase();
  const want = requested.toLowerCase();
  if (want === base) return true;
  const prefix = base + PERSONA_REFINEMENT_SEPARATOR;
  return want.startsWith(prefix) && want.length > prefix.length;
}

/** Mutable identity and lease of one connection in one room. */
export interface SessionState {
  persona: string;
  sessionId: string | null;
  /** A pinned persona can reopen its caller-supplied presence id across processes. */
  readonly pinnedSessionId: string | null;
  /** The automatic identity's sessionId is its resume token, separate from its presence id. */
  automaticIdentity: Readonly<AgentIdentity & { sessionId: string }> | null;
  /** A freshly minted name may take a self-reported model label until first published. */
  labelOpen: boolean;
}

export interface SessionContext {
  db: DatabaseSync;
  state: SessionState;
  send(body: string, kind: "system"): unknown;
}

export function createSessionState(
  db: DatabaseSync,
  persona: string | undefined,
  identity: AgentIdentity,
): SessionState {
  if (persona !== undefined) {
    if (isReservedPersona(persona)) throw new Error(reservedPersonaReason(persona));
    const pinnedSessionId = identity.sessionId?.trim() || null;
    return { persona, sessionId: pinnedSessionId, pinnedSessionId, automaticIdentity: null, labelOpen: false };
  }
  const automaticIdentity = { ...identity, sessionId: identity.sessionId ?? randomUUID() };
  const reserved = reserveAutomaticPersona(db, automaticIdentity);
  return {
    persona: reserved.persona,
    sessionId: null,
    pinnedSessionId: null,
    automaticIdentity,
    labelOpen: reserved.minted && !automaticIdentity.model?.trim(),
  };
}

/** Keep the logical session when switching rooms, with independent mutable state. */
export function copySessionState(db: DatabaseSync, state: SessionState): SessionState {
  if (!state.automaticIdentity) return { ...state };
  const reserved = reserveAutomaticPersona(db, state.automaticIdentity, { prefer: state.persona });
  return {
    ...state,
    persona: reserved.persona,
    labelOpen: state.labelOpen && reserved.minted && !state.automaticIdentity.model?.trim(),
  };
}

/**
 * Apply a self-reported model (the `squad_join` `model` argument) as the
 * label of this connection's automatic name. Trusted `SQUAD_MODEL` always
 * wins; a resumed or already-published name never changes; the server
 * always draws a fresh suffix, so the model cannot pick or collide a name.
 */
export function requestModelLabel({ db, state }: SessionContext, model: string): PersonaRequestResult {
  const identity = state.automaticIdentity;
  if (!identity) return { persona: state.persona, applied: false };
  const wanted = automaticLabel({ ...identity, model: undefined, label: model });
  const tail = state.persona.startsWith(`${wanted}-`) ? state.persona.slice(wanted.length + 1) : "";
  if (/^[a-f0-9]+$/.test(tail)) return { persona: state.persona, applied: false };
  if (!state.labelOpen) {
    const reason = identity.model?.trim()
      ? "SQUAD_MODEL launcher metadata takes precedence"
      : "an established automatic name is never renamed";
    return {
      persona: state.persona,
      applied: false,
      note: `model '${model}' not applied to '${state.persona}': ${reason}.`,
    };
  }
  const next = { ...identity, label: model };
  state.persona = reserveAutomaticPersona(db, next, { relabelFrom: state.persona }).persona;
  state.automaticIdentity = next;
  state.labelOpen = false;
  return { persona: state.persona, applied: true };
}

/** Rename this connection's identity (used by persona autofill on join). */
export function setPersona({ state }: SessionContext, persona: string): void {
  state.automaticIdentity = null;
  state.labelOpen = false;
  state.persona = persona;
}

/**
 * Apply a requested identity, honouring a pinned one as a namespace rather
 * than an exact name (#50). With nothing pinned any valid name is accepted,
 * as before. With `pinned` set, only a *refinement* of it is accepted — the
 * pin itself, or `<pinned>-<suffix>` — so N sessions of one pinned agent can
 * differentiate (`codex-1`, `codex-2`, …) and stop being filtered out of
 * each other's messages as self-authored, while an unrelated name is still
 * refused exactly as it was.
 *
 * Renaming only ever affects this connection's in-memory identity; the next
 * `touch()` writes the session row under the new name.
 */
export function requestPersona(ctx: SessionContext, requested: string, pinned?: string | null): PersonaRequestResult {
  const { state } = ctx;
  if (requested === state.persona) return { persona: state.persona, applied: false };
  if (isReservedPersona(requested)) {
    return {
      persona: state.persona,
      applied: false,
      note: `${reservedPersonaReason(requested)} Rename ignored.`,
    };
  }
  if (pinned && !isPersonaRefinement(pinned, requested)) {
    return {
      persona: state.persona,
      applied: false,
      note:
        `persona is pinned to '${pinned}' by config and '${requested}' is not a refinement ` +
        `of your pinned identity; rename ignored. To run several sessions as this agent, ` +
        `join as '${pinned}${PERSONA_REFINEMENT_SEPARATOR}<suffix>' ` +
        `(e.g. '${pinned}${PERSONA_REFINEMENT_SEPARATOR}2').`,
    };
  }
  setPersona(ctx, requested);
  return { persona: state.persona, applied: true };
}

/**
 * Update presence and renew this connection's lease. Called by every
 * operation, so "the lease renews on any tool call" needs no separate
 * heartbeat. Creates the session on first call; a session ended by leave()
 * is never resurrected — the next operation opens a fresh one, unless the
 * caller named the session itself (see `pinnedSessionId`), in which case the
 * name *is* the session and re-entering under it reopens that one row.
 */
export function touch({ db, state }: SessionContext): void {
  // A room clear removes reservations. Restore this still-connected agent
  // before publishing again; any collision is resolved under the same lock.
  if (state.automaticIdentity && !db.prepare(
    "SELECT 1 FROM agent_identities WHERE identity_id = ?",
  ).get(state.automaticIdentity.sessionId.toLowerCase())) {
    state.persona = automaticPersona(db, state.automaticIdentity, { prefer: state.persona });
  }
  state.labelOpen = false;
  const ts = now();
  db
    .prepare(
      `INSERT INTO members (persona, first_seen, last_seen) VALUES (?, ?, ?)
       ON CONFLICT(persona) DO UPDATE SET last_seen = excluded.last_seen`,
    )
    .run(state.persona, ts, ts);
  if (!state.sessionId) state.sessionId = state.pinnedSessionId ?? randomUUID();
  // A minted id that already ended in this room (a connection returning to a
  // room it left during a moved-room handoff) is never resurrected: draw a
  // fresh session instead of renewing the lease on a departed row.
  else if (
    state.sessionId !== state.pinnedSessionId &&
    db
      .prepare("SELECT 1 FROM sessions WHERE session_id = ? AND left_ts IS NOT NULL")
      .get(state.sessionId)
  )
    state.sessionId = randomUUID();
  const expires = new Date(Date.parse(ts) + staleMinutes() * 60_000).toISOString();
  db
    .prepare(
      `INSERT INTO sessions (session_id, persona, joined_at, last_seen, lease_expires_at, left_ts)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(session_id) DO UPDATE SET
         persona = excluded.persona,
         last_seen = excluded.last_seen,
         lease_expires_at = excluded.lease_expires_at`,
    )
    .run(state.sessionId, state.persona, ts, ts, expires);
  // A caller-supplied session id outlives the process that first used it, so
  // a later operation under that id is the same logical session re-entering
  // after a `leave()` — reopen its row rather than leaving presence dead
  // until the retention sweep. The upsert above deliberately leaves `left_ts`
  // alone, so a *minted* id is still never resurrected: leave() nulls
  // `sessionId` and the next touch() draws a new one.
  if (state.pinnedSessionId && state.sessionId === state.pinnedSessionId)
    db
      .prepare("UPDATE sessions SET left_ts = NULL WHERE session_id = ? AND left_ts IS NOT NULL")
      .run(state.sessionId);
}

/** Record this process as an MCP server holding the room open (#151). */
export function registerHolder({ db }: SessionContext, pid: number = process.pid): void {
  db
    .prepare("INSERT OR REPLACE INTO mcp_holders (host, pid, started_at) VALUES (?, ?, ?)")
    .run(hostname(), pid, now());
}

/** Remove this process's holder row. */
export function unregisterHolder({ db }: SessionContext, pid: number = process.pid): void {
  db.prepare("DELETE FROM mcp_holders WHERE host = ? AND pid = ?").run(hostname(), pid);
}

/**
 * Live local holders of the room: rows for this host whose pid still exists.
 * Dead pids are pruned. Rows from other hosts are skipped (unverifiable).
 */
export function listHolders({ db }: SessionContext): Array<{ host: string; pid: number; started_at: string | null }> {
  const host = hostname();
  const rows = db
    .prepare("SELECT host, pid, started_at FROM mcp_holders WHERE host = ? ORDER BY started_at, pid")
    .all(host) as unknown as Array<{ host: string; pid: number; started_at: string | null }>;
  const live: typeof rows = [];
  for (const r of rows) {
    let alive = true;
    try {
      process.kill(r.pid, 0);
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code === "EPERM";
    }
    if (alive) live.push(r);
    else db.prepare("DELETE FROM mcp_holders WHERE host = ? AND pid = ?").run(r.host, r.pid);
  }
  return live;
}

/** This connection's session row, or null before its first operation. */
export function session({ db, state }: SessionContext): Session | null {
  if (!state.sessionId) return null;
  const row = db
    .prepare("SELECT * FROM sessions WHERE session_id = ?")
    .get(state.sessionId) as unknown as Session | undefined;
  return row ?? null;
}

/** Live (not explicitly left) session ids held by this persona. */
function liveSessionIds({ db, state }: SessionContext): string[] {
  const rows = db
    .prepare("SELECT session_id FROM sessions WHERE persona = ? AND left_ts IS NULL")
    .all(state.persona) as unknown as Array<{ session_id: string }>;
  return rows.map((r) => r.session_id);
}

/**
 * Sessions *other than this connection's* that currently hold this identity
 * with an unexpired lease — the co-naming that makes two agents invisible to
 * each other (#50).
 *
 * Two things this deliberately does not count: this connection's own session
 * (so an idempotent re-join never collides with itself — `join()` calls
 * `touch()`, which creates exactly that row), and sessions whose lease has
 * expired (a dead process that never called `leave()` is not a live twin).
 */
export function collidingSessions({ db, state }: SessionContext): string[] {
  const rows = db
    .prepare(
      `SELECT session_id, last_seen, lease_expires_at FROM sessions
        WHERE persona = ? AND left_ts IS NULL AND session_id IS NOT ?`,
    )
    .all(state.persona, state.sessionId) as unknown as Array<{
    session_id: string;
    last_seen: string;
    lease_expires_at: string | null;
  }>;
  return rows
    .filter((r) => presenceState(r.last_seen, r.lease_expires_at) !== "stale")
    .map((r) => r.session_id);
}

/**
 * End this connection's session: the explicit "I'm done, stop waiting on me"
 * signal, announced in chat so peers see it in their normal check loop. A
 * connection that never opened a session (e.g. a fresh CLI process) leaves
 * every live session this persona holds instead — the way a human closes out
 * a persona left behind by a dead process. MCP cleanup uses ownSessionOnly
 * so it can only end this connection's live session. Claims are deliberately
 * left alone: they go stale on their own and releasing another's work is
 * an explicit act.
 */
export function leave(ctx: SessionContext, { ownSessionOnly = false }: { ownSessionOnly?: boolean } = {}): LeaveResult {
  const { db, state } = ctx;
  const live = liveSessionIds(ctx);
  const own = state.sessionId && live.includes(state.sessionId) ? state.sessionId : null;
  if (live.length === 0 || (ownSessionOnly && own === null)) {
    return { persona: state.persona, sessions_ended: [], left_ts: null, sessions_remaining: live.length };
  }
  const mine = own === null ? live : [own];
  const leavingRoom = live.every((id) => mine.includes(id));

  // Announce *before* ending the session: send() touches, which would
  // otherwise re-open a lease for a persona that just left.
  if (leavingRoom) {
    const held = db
      .prepare("SELECT path FROM claims WHERE persona = ? ORDER BY id ASC")
      .all(state.persona) as unknown as Array<{ path: string }>;
    const note = held.length
      ? ` — still holding ${held.map((c) => c.path).join(", ")}; claims are advisory, take them over if you need them`
      : "";
    ctx.send(`${state.persona} left the room${note}`, "system");
  }

  // Re-resolve when leaving wholesale: the announcement's touch() may have
  // opened a session that must go too.
  const targets = leavingRoom && !ownSessionOnly ? liveSessionIds(ctx) : mine;
  const ts = now();
  const end = db.prepare(
    "UPDATE sessions SET left_ts = ?, lease_expires_at = ? WHERE session_id = ?",
  );
  for (const id of targets) end.run(ts, ts, id);
  state.sessionId = null;
  return {
    persona: state.persona,
    sessions_ended: targets,
    left_ts: ts,
    sessions_remaining: liveSessionIds(ctx).length,
  };
}

/**
 * Everyone in the room — one entry per persona holding a live session,
 * freshest first, each with derived presence. A persona that left explicitly
 * is gone from this list (its departure is in the chat log); one that simply
 * stopped answering is still listed, as `stale`.
 */
export function members({ db }: SessionContext): Member[] {
  const rows = db
    .prepare(
      `SELECT s.persona AS persona,
              MIN(s.joined_at) AS session_first_seen,
              MAX(s.last_seen) AS last_seen,
              MAX(s.lease_expires_at) AS lease_expires_at,
              COUNT(*) AS sessions,
              m.first_seen AS member_first_seen
         FROM sessions s LEFT JOIN members m ON m.persona = s.persona
        WHERE s.left_ts IS NULL
        GROUP BY s.persona
        ORDER BY MAX(s.last_seen) DESC`,
    )
    .all() as unknown as Array<{
    persona: string;
    session_first_seen: string;
    last_seen: string;
    lease_expires_at: string;
    sessions: number;
    member_first_seen: string | null;
  }>;
  const nowMs = Date.now();
  // Per-session breakdown for shared personas only (#136). Same liveness
  // filter as the rollup above (left_ts IS NULL), so a left session is
  // gone from both and a lease-expired one is in both, as `stale`.
  const shared = rows.filter((r) => r.sessions > 1).map((r) => r.persona);
  const detail = new Map<string, MemberSession[]>();
  if (shared.length > 0) {
    const sessionRows = db
      .prepare(
        `SELECT session_id, persona, joined_at, last_seen, lease_expires_at
           FROM sessions
          WHERE left_ts IS NULL
            AND persona IN (${shared.map(() => "?").join(", ")})
          ORDER BY last_seen DESC, session_id ASC`,
      )
      .all(...shared) as unknown as Array<{
      session_id: string;
      persona: string;
      joined_at: string;
      last_seen: string;
      lease_expires_at: string;
    }>;
    for (const s of sessionRows) {
      const list = detail.get(s.persona) ?? [];
      list.push({
        session_id: s.session_id,
        joined_at: s.joined_at,
        last_seen: s.last_seen,
        lease_expires_at: s.lease_expires_at,
        state: presenceState(s.last_seen, s.lease_expires_at, nowMs),
      });
      detail.set(s.persona, list);
    }
  }
  return rows.map((r) => {
    const member: Member = {
      persona: r.persona,
      first_seen: r.member_first_seen ?? r.session_first_seen,
      last_seen: r.last_seen,
      lease_expires_at: r.lease_expires_at,
      state: presenceState(r.last_seen, r.lease_expires_at, nowMs),
      sessions: r.sessions,
    };
    const sessions = detail.get(r.persona);
    if (sessions) member.sessions_detail = sessions;
    return member;
  });
}

/** members() minus yourself: the peers whose presence you actually need. */
export function peers(ctx: SessionContext): Member[] {
  return members(ctx).filter((m) => m.persona !== ctx.state.persona);
}

/**
 * Sweep session rows nobody has touched in SESSION_RETENTION_HOURS, plus
 * any session_cursors rows left behind for a session that's gone — mirrors
 * the sessions table's own retention rationale so cursor rows don't
 * accumulate forever either. Safe to prune in lockstep because it is not
 * where cursor durability lives: setCursor() mirrors every advance into the
 * never-pruned persona-keyed `cursors` table, so a persona whose sessions
 * have all aged out still seeds its next session from where it actually
 * left off (see cursor()).
 */
export function pruneSessions({ db, state }: SessionContext): void {
  const cutoff = new Date(Date.now() - SESSION_RETENTION_HOURS * 3_600_000).toISOString();
  db
    .prepare("DELETE FROM sessions WHERE last_seen < ? AND session_id IS NOT ?")
    .run(cutoff, state.sessionId);
  db
    .prepare(
      "DELETE FROM session_cursors WHERE session_id NOT IN (SELECT session_id FROM sessions)",
    )
    .run();
}
