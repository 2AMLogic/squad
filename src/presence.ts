import { envMinutes } from "./db.js";

/**
 * Presence domain: the lease windows and the single derived-presence rule
 * shared by peer state and advisory-claim staleness. Extracted from
 * `core.ts`, which re-exports every type and constant; `touch()`,
 * `collidingSessions()` and `members()` use it from here.
 */

/**
 * Derived presence, never stored: `active` = touched the room within the idle
 * window (taking a turn right now), `idle` = quiet but its lease is still
 * good (a deliberate pause), `stale` = the lease expired (treat as gone).
 */
export type PresenceState = "active" | "idle" | "stale";

/**
 * The presence lease: every operation renews it for this many minutes. Once a
 * persona's lease has expired it reads as `stale` — and so do its advisory
 * claims, so a peer can take them over explicitly. Advisory only — nothing
 * expires or is enforced, the state is just visible.
 */
export const DEFAULT_STALE_MINUTES = 30;

/**
 * How long after its last touch a persona still counts as `active` (mid-turn)
 * rather than `idle`. Shorter than the lease: idle is the honest answer for a
 * deliberate pause, stale is the honest answer for a dead session.
 */
export const DEFAULT_IDLE_MINUTES = 5;

export function staleMinutes(): number {
  return envMinutes("SQUAD_STALE_MINUTES", DEFAULT_STALE_MINUTES);
}

/** Never longer than the lease itself, so the three states stay ordered. */
export function idleMinutes(): number {
  return Math.min(envMinutes("SQUAD_IDLE_MINUTES", DEFAULT_IDLE_MINUTES), staleMinutes());
}

/**
 * The single presence rule, shared by peer state and claim staleness so the two
 * can never disagree: the stored lease decides stale, the idle window decides
 * active. No live session at all (never joined, or left explicitly) is stale.
 */
export function presenceState(
  lastSeen: string | null,
  leaseExpiresAt: string | null,
  nowMs: number = Date.now(),
): PresenceState {
  if (!lastSeen) return "stale";
  const seen = Date.parse(lastSeen);
  const expires = leaseExpiresAt ? Date.parse(leaseExpiresAt) : seen + staleMinutes() * 60_000;
  if (nowMs >= expires) return "stale";
  return nowMs < seen + idleMinutes() * 60_000 ? "active" : "idle";
}
