/** Shared pure wake policy. Runtime adapters supply observations, time and randomness.
 * Normal windows target five minutes with claims and 30–45 minutes idle.
 * Failure backoff, operator stop, TTL and lifetime re-entry limits take precedence.
 */
/** Exponential-backoff-with-jitter parameters. See module doc for the shape. */
export interface BackoffParams {
  baseMs: number;
  multiplier: number;
  capMs: number;
  /** Symmetric jitter as a fraction of the raw (pre-jitter) interval, e.g. 0.2 = +-20%. */
  jitterFraction: number;
}

export const DEFAULT_BACKOFF: BackoffParams = {
  baseMs: 30_000,
  multiplier: 2,
  capMs: 30 * 60_000,
  jitterFraction: 0.2,
};

/**
 * The one resume sentence every re-entry path appends, so the Claude Stop hook,
 * the Codex supervisor and the waker never drift apart (#228). `squad wait`
 * owns the loop (backoff, presence lease, `next:` action), so the agent is
 * pointed at it rather than at hand-rolled `squad_check` polling.
 */
export const WAIT_RESUME_INSTRUCTION =
  "Continue the room loop with /squad:wait (Codex: $squad wait): run `squad wait`, " +
  "follow its `next:` action, and repeat. Do not call squad_leave unless you are genuinely done.";

/** Per-invocation sleep cap: bounds how long one hook call blocks. See module doc. */
export const DEFAULT_SLEEP_CAP_MS = 45_000;

/** `SQUAD_REENTRY_TTL_MINUTES` default — see README.md "Re-entry (opt-in)". */
export const DEFAULT_REENTRY_TTL_MINUTES = 240;

/** Default lifetime policy-fire cap per arm cycle, shared by both adapters.
 * Claude's intermediate waiting blocks are not policy fires; TTL also bounds them.
 */
export const DEFAULT_REENTRY_MAX_ATTEMPTS = 48;

/**
 * The raw (pre-jitter) exponential interval for `attempt` (0-indexed: the
 * Nth time a backoff window has been *started* since the last reset),
 * capped at `params.capMs`.
 */
export function rawIntervalMs(attempt: number, params: BackoffParams = DEFAULT_BACKOFF): number {
  const n = Math.max(0, attempt);
  return Math.min(params.capMs, params.baseMs * Math.pow(params.multiplier, n));
}

/**
 * The jittered interval for `attempt`. `rand` must return a value in
 * `[0, 1)` (defaults to `Math.random`; tests inject a fixed value for
 * deterministic bounds checks). Never negative.
 */
export function backoffIntervalMs(
  attempt: number,
  params: BackoffParams = DEFAULT_BACKOFF,
  rand: () => number = Math.random,
): number {
  const raw = rawIntervalMs(attempt, params);
  const jitter = raw * params.jitterFraction * (rand() * 2 - 1);
  return Math.max(0, Math.round(raw + jitter));
}

/**
 * True once `ttlMinutes` have elapsed since `firstArmedAt` (ISO timestamp).
 * `ttlMinutes <= 0` is treated as "always exceeded" — an explicit way to
 * disable re-entry without removing the hook.
 */
export function ttlExceeded(firstArmedAt: string, ttlMinutes: number, nowMs: number): boolean {
  if (ttlMinutes <= 0) return true;
  const armed = Date.parse(firstArmedAt);
  if (Number.isNaN(armed)) return true; // corrupt state — fail toward allowing the stop
  return nowMs - armed >= ttlMinutes * 60_000;
}

export interface WakeParams {
  claimMs: number;
  idleMinMs: number;
  idleMaxMs: number;
}
export const DEFAULT_WAKE: WakeParams = {
  claimMs: 5 * 60_000, idleMinMs: 30 * 60_000, idleMaxMs: 45 * 60_000,
};
export function wakeIntervalMs(held: boolean, params = DEFAULT_WAKE, rand = Math.random): number {
  return held ? params.claimMs : Math.round(params.idleMinMs + rand() * (params.idleMaxMs - params.idleMinMs));
}

/** Persisted per-persona-per-room state. Survives across hook invocations (a fresh process each time). */
export interface ReentryState {
  /** Consecutive failure retry windows fired; reset by a successful wake. */
  attempt: number;
  /** Monotonic fired re-entries; legacy state migrates from attempt (a lower bound). */
  totalFired?: number;
  stopAnnounced?: boolean;
  stoppedReason?: string;
  windowKind?: "claim" | "idle" | "failure";
  /** ISO timestamp: when this arm cycle's TTL clock started. Never changes once set. */
  firstArmedAt: string;
  /** ISO timestamp the current backoff window ends, or null if no window is in progress. */
  nextFireAt: string | null;
  /** ISO timestamp of the last real re-entry (diagnostics only, not read by `decide`). */
  lastFiredAt: string | null;
}

export function initialState(nowIso: string): ReentryState {
  return { totalFired: 0, attempt: 0, firstArmedAt: nowIso, nextFireAt: null, lastFiredAt: null };
}

/**
 * Shared stop gate for the supervisor before launch and for every `decide()`.
 * Returns the first applicable reason (operator stop, stored reason, TTL, attempt
 * cap), or `null` to proceed.
 */
export function preLaunchStop(opts: {
  state: ReentryState;
  nowMs: number;
  ttlMinutes: number;
  maxAttempts: number;
  operatorStopped: boolean;
}): string | null {
  if (opts.operatorStopped) return "operator stop requested";
  if (opts.state.stoppedReason) return opts.state.stoppedReason;
  if (ttlExceeded(opts.state.firstArmedAt, opts.ttlMinutes, opts.nowMs)) {
    return `TTL of ${opts.ttlMinutes}m exceeded since ${opts.state.firstArmedAt}`;
  }
  const totalFired = opts.state.totalFired ?? opts.state.attempt;
  if (opts.maxAttempts > 0 && totalFired >= opts.maxAttempts) {
    return `attempt cap of ${opts.maxAttempts} reached (${totalFired} re-entries since ${opts.state.firstArmedAt})`;
  }
  return null;
}

/**
 * A quiet gap as long as the TTL starts a new arm cycle; a continuous wake
 * chain longer than the TTL is what the TTL is there to cut off. Returns
 * `state` itself when no reset applies (`ttlMinutes <= 0` never resets), else a
 * fresh `initialState`. Callers carry any adapter-specific fields across.
 */
export function resetOnQuietGap<T extends ReentryState>(
  state: T,
  nowMs: number,
  ttlMinutes: number,
): T | ReentryState {
  const lastActive = Date.parse(state.lastFiredAt ?? state.firstArmedAt);
  if (ttlMinutes > 0 && !Number.isNaN(lastActive) && nowMs - lastActive >= ttlMinutes * 60_000) {
    return initialState(new Date(nowMs).toISOString());
  }
  return state;
}

export interface DecideInput {
  state: ReentryState;
  nowMs: number;
  /** True when an unread message directed at this persona (e.g. an @mention) is pending. */
  hasDirectedWork: boolean;
  hasHeldClaims?: boolean;
  /** A failed prior run must finish its delay even if directed work is pending. */
  failureBackoff?: boolean;
  wake?: WakeParams;
  /** True when the operator's escape hatch (env var or marker file) is set. */
  operatorStopped: boolean;
  ttlMinutes: number;
  /** Hard cap on totalFired in this arm cycle; <= 0 disables it. */
  maxAttempts?: number;
  backoff?: BackoffParams;
  rand?: () => number;
  sleepCapMs?: number;
}

export interface DecideResult {
  /** Whether the hook should block-and-continue (re-enter) rather than allow the stop. */
  block: boolean;
  /** How long the hook driver should sleep before emitting this decision (already capped). */
  sleepMs: number;
  reason: string;
  nextState: ReentryState;
}

/**
 * The single decision point, called once per `Stop` hook invocation (after
 * the caller has already handled Claude Code's own `stop_hook_active`
 * same-turn loop guard — see `reentry-hook.ts`).
 *
 * Check the shared stop gate before failure delay, directed work and claim/idle wakes.
 */
export function decide(input: DecideInput): DecideResult {
  const { state, nowMs, hasDirectedWork, ttlMinutes } = input;
  // Read each field explicitly: a spread would drop inherited getters such as a class's operatorStopped.
  const reason = preLaunchStop({
    state,
    nowMs,
    ttlMinutes,
    maxAttempts: input.maxAttempts ?? 0,
    operatorStopped: input.operatorStopped,
  });
  if (reason !== null) {
    return { block: false, sleepMs: 0, reason, nextState: state };
  }

  const totalFired = state.totalFired ?? state.attempt;
  const backoff = input.backoff ?? DEFAULT_BACKOFF;
  const rand = input.rand ?? Math.random;
  const sleepCapMs = Math.max(0, Math.min(input.sleepCapMs ?? DEFAULT_SLEEP_CAP_MS,
    Date.parse(state.firstArmedAt) + ttlMinutes * 60_000 - nowMs));

  if (hasDirectedWork && !input.failureBackoff) {
    const nextState: ReentryState = {
      ...state,
      attempt: 0,
      totalFired: totalFired + 1,
      nextFireAt: null,
      lastFiredAt: new Date(nowMs).toISOString(),
    };
    return {
      block: true,
      sleepMs: 0,
      reason: "directed work pending — re-entering immediately, idle window reset",
      nextState,
    };
  }

  const kind = input.failureBackoff ? "failure" : input.hasHeldClaims ? "claim" : "idle";
  // Reclassify on claim acquisition/release. Never resample jitter on a polling slice.
  if (!state.nextFireAt || (state.windowKind && state.windowKind !== kind)) {
    const interval = input.failureBackoff
      ? backoffIntervalMs(state.attempt, backoff, rand)
      : wakeIntervalMs(Boolean(input.hasHeldClaims), input.wake, rand);
    // Claim acquisition may shorten idle waiting, but must not postpone a
    // heartbeat already due sooner. Failure transitions always get their delay.
    const deadline = kind === "claim" && state.windowKind === "idle" && state.nextFireAt
      ? Math.min(Date.parse(state.nextFireAt), nowMs + interval) : nowMs + interval;
    if (deadline <= nowMs) {
      return { block: true, sleepMs: 0, reason: `${kind} wake due — re-entering`,
        nextState: { ...state, totalFired: totalFired + 1,
          attempt: input.failureBackoff ? state.attempt + 1 : 0,
          nextFireAt: null, windowKind: kind, lastFiredAt: new Date(nowMs).toISOString() } };
    }
    const nextFireAt = new Date(deadline).toISOString();
    return {
      block: true,
      sleepMs: Math.max(0, Math.min(deadline - nowMs, sleepCapMs)),
      reason: `${kind} — starting wake window of ${interval}ms (attempt ${state.attempt + 1})`,
      nextState: { ...state, nextFireAt, windowKind: kind },
    };
  }

  // Quiet, window in progress: fire if it has elapsed, otherwise keep waiting
  // (capped) without disturbing the window or the attempt counter.
  const remaining = Date.parse(state.nextFireAt) - nowMs;
  if (remaining <= 0) {
    const nextState: ReentryState = {
      ...state,
      attempt: input.failureBackoff ? state.attempt + 1 : 0,
      totalFired: totalFired + 1,
      nextFireAt: null,
      lastFiredAt: new Date(nowMs).toISOString(),
    };
    return {
      block: true,
      sleepMs: 0,
      reason: `wake window elapsed — re-entering (attempt ${nextState.attempt})`,
      nextState,
    };
  }
  return {
    block: true,
    sleepMs: Math.min(remaining, sleepCapMs),
    reason: `${kind} — waiting out wake window, ${remaining}ms remaining (attempt ${state.attempt + 1})`,
    nextState: state,
  };
}

/**
 * `@name` mention detection for the v1 "directed work" heuristic — see reentry-hook.ts.
 *
 * `exact: true` anchors the match so it cannot be satisfied by a refinement
 * mention (`@repo-doctor` does not count as `@repo`) — use this for broadcast
 * targets like `REPO_BROADCAST`, where a hyphenated name sharing the prefix is
 * an unrelated persona, not a form of address to the broadcast target. Real
 * personas keep the default `\b` boundary, which intentionally still matches
 * refinements.
 */
export function mentionsPersona(
  body: string,
  persona: string,
  opts?: { exact?: boolean },
): boolean {
  const escaped = persona.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundary = opts?.exact ? "(?![\\w-])" : "\\b";
  return new RegExp(`(^|[^\\w@])@${escaped}${boundary}`, "i").test(body);
}
