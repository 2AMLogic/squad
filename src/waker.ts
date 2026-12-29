import type { DatabaseSync } from "node:sqlite";
import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { presenceState, type Message } from "./core.js";
import { envNumber, squadDir } from "./db.js";
import { messageProse } from "./handoff.js";
import {
  DEFAULT_REENTRY_MAX_ATTEMPTS,
  DEFAULT_REENTRY_TTL_MINUTES,
  decide,
  resetOnQuietGap,
  WAIT_RESUME_INSTRUCTION,
  mentionsPersona,
  type ReentryState,
} from "./reentry.js";
import { loadState, operatorStopped, saveState, withPersonaLock } from "./reentry-state.js";
import { writeWakerHeartbeat } from "./waker-unit.js";
import { getWakeHandle, resolveWakeCommand, usableHere, type WakeHandle } from "./wake-handles.js";

/**
 * The opt-in waker (#174, phase 2 of #172): wakes a persona that has no live
 * session when it is directed work -- an `@mention` or a pending review
 * request -- by running its wake handle's resume argv (#173).
 *
 * Nothing runs unless an operator starts `squad waker`; the MCP server never
 * wakes anyone (it dies with the session, which is the case to fix). The
 * policy is `reentry.ts`'s `decide()` plus `reentry-state.ts`'s stop files,
 * not a second copy: operator stop, TTL, attempt cap and failure backoff all
 * come from there.
 *
 * Observation here is read-only SQL on purpose. `Squad.check()` /
 * `pendingReviews()` touch the caller's presence lease, and opening a `Squad`
 * as the persona being woken would make it look live and cancel its own wake.
 */

/** Sender of the waker's own room lines; its messages never count as directed work. */
export const WAKER_SENDER = "waker";

export const DEFAULT_WAKER_COOLDOWN_MINUTES = 10;
export const DEFAULT_WAKER_INTERVAL_MS = 15_000;

export const WAKER_USAGE =
  "usage: squad waker [--once] | squad waker --follow [--interval <seconds>] | squad waker status";

export type WakerCommand =
  | { mode: "once" }
  | { mode: "follow"; intervalMs: number }
  | { mode: "status" }
  | { mode: "help" };

/** Parse `squad waker ...` arguments. Throws the usage string on anything else. */
export function parseWakerArgs(args: string[]): WakerCommand {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { mode: "help" };
  if (args.length === 1 && args[0] === "status") return { mode: "status" };
  if (args.length === 0 || (args.length === 1 && args[0] === "--once")) return { mode: "once" };
  if (args[0] === "--follow") {
    if (args.length === 1) return { mode: "follow", intervalMs: DEFAULT_WAKER_INTERVAL_MS };
    if (args.length === 3 && args[1] === "--interval") {
      const seconds = Number(args[2]);
      if (Number.isFinite(seconds) && seconds > 0 && args[2]!.trim() !== "")
        return { mode: "follow", intervalMs: Math.round(seconds * 1000) };
    }
  }
  throw new Error(WAKER_USAGE);
}

export interface WakeProcess {
  pid: number | null;
}

/** A running process, with its start identity when the OS makes it available. */
interface RunningProcess {
  start: string | null;
  /** Start time in epoch ms, comparable with a recorded launch time. */
  startedAt?: number | null;
}

/** How far after its recorded launch a wake may appear to have started (clock adjustments, coarse OS times). */
const LAUNCH_SLACK_MS = 60_000;

export interface WakerDeps {
  /** Room directory (holds squad.db); stop files and waker state live under it. */
  squadDir: string;
  /** Launches the argv; rejects/throws when the process could not be started. Injected so tests launch nothing real. */
  spawn: (argv: string[], opts: { cwd: string | null; env: Record<string, string> }) => Promise<WakeProcess> | WakeProcess;
  /** Clock in epoch ms. */
  now: () => number;
  /** The running holder of `pid`, or null if it has exited or is unsignalable. */
  probeProcess?: (pid: number) => RunningProcess | null;
  host?: string;
  /** Where the `SQUAD_<RUNTIME>_BIN` overrides are read from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Short room name used in the wake prompt. */
  roomLabel?: string;
  cooldownMs: number;
  ttlMinutes: number;
  maxAttempts: number;
  rand?: () => number;
}

export function wakerDepsFromEnv(overrides: Partial<WakerDeps> = {}): WakerDeps {
  const dir = overrides.squadDir ?? squadDir();
  return {
    squadDir: dir,
    spawn: spawnDetached,
    now: Date.now,
    cooldownMs: envNumber("SQUAD_WAKER_COOLDOWN_MINUTES", DEFAULT_WAKER_COOLDOWN_MINUTES) * 60_000,
    ttlMinutes: envNumber("SQUAD_REENTRY_TTL_MINUTES", DEFAULT_REENTRY_TTL_MINUTES),
    maxAttempts: envNumber("SQUAD_REENTRY_MAX_ATTEMPTS", DEFAULT_REENTRY_MAX_ATTEMPTS),
    ...overrides,
  };
}

/** The real spawner: detached, no stdio, survives the waker. Rejects on a launch error (e.g. ENOENT). */
export function spawnDetached(
  argv: string[],
  opts: { cwd: string | null; env: Record<string, string> },
): Promise<WakeProcess> {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(argv[0]!, argv.slice(1), {
      cwd: opts.cwd && existsSync(opts.cwd) ? opts.cwd : undefined,
      env: { ...process.env, ...opts.env },
      detached: true,
      stdio: "ignore",
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve({ pid: child.pid ?? null });
    });
  });
}

/** Probe liveness and start identity together. Signal zero also succeeds for zombies. */
export function probeProcess(pid: number): RunningProcess | null {
  try {
    // EPERM also rules out our child, which runs under the waker's uid.
    process.kill(pid, 0);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ESRCH" || code === "EPERM" ? null : { start: null };
  }

  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields 3 (state) through 22 (starttime) follow the parenthesized command name.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") return null;
      const ticks = fields[19];
      const bootId = ticks && readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (!bootId) return { start: null };
      const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
      // /proc reports start times in USER_HZ ticks: 100 per second.
      const startedAt = btime ? (Number(btime) + Number(ticks) / 100) * 1000 : null;
      return { start: `${bootId}:${ticks}`, startedAt };
    }
    const details = execFileSync("ps", ["-o", "state=", "-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const [state = ""] = details.split(/\s+/, 1);
    if (state.startsWith("Z")) return null;
    const start = details.slice(state.length).trim() || null;
    return { start, startedAt: start ? Date.parse(`${start} UTC`) || null : null };
  } catch {
    // Signal zero succeeded. An unreadable process record cannot rule out a running wake.
    return { start: null };
  }
}

/** Local launch state for a persona, independent of room checkpoint recovery. */
export interface WakerState extends ReentryState {
  /** A spawn failed; the next wake waits out `decide()`'s failure backoff. */
  failing?: boolean;
  /** Legacy file watermarks, moved into the room database on the next observation. */
  wokenThrough?: number;
  wokenReview?: number;
  /** Generation of the last room observation. Older states belong to generation zero. */
  roomGeneration?: number;
  /** Pid of the last launched wake process, for the in-flight check. */
  wakePid?: number | null;
  /** Start identity of that launch; absent in older states and where unreadable. */
  wakeStart?: string | null;
  /** When that launch happened, for the cooldown; absent in older states. */
  lastLaunchAt?: string | null;
  /** The last skip reason posted to the room; an identical one is not re-posted. */
  lastSkip?: string | null;
  lastError?: string | null;
}

interface DirectedWork {
  /** Directed message ids (an @mention, or a reply to a review the persona filed). */
  messageIds: number[];
  /** Pending review requests targeted at the persona. */
  reviewIds: number[];
}

/** Whether the persona has any session that is not left and not stale. */
export function hasLiveSession(db: DatabaseSync, persona: string, nowMs: number): boolean {
  const rows = db
    .prepare("SELECT last_seen, lease_expires_at FROM sessions WHERE persona = ? AND left_ts IS NULL")
    .all(persona) as unknown as Array<{ last_seen: string; lease_expires_at: string }>;
  return rows.some((r) => presenceState(r.last_seen, r.lease_expires_at, nowMs) !== "stale");
}

/** The persona's read high-water mark across its durable cursor and any session cursors. */
function readCursor(db: DatabaseSync, persona: string): number {
  const row = db
    .prepare(
      `SELECT MAX(
                COALESCE((SELECT last_seen_id FROM cursors WHERE persona = ?), 0),
                COALESCE((SELECT MAX(sc.last_seen_id) FROM session_cursors sc
                            JOIN sessions s ON s.session_id = sc.session_id
                           WHERE s.persona = ?), 0)
              ) AS m`,
    )
    .get(persona, persona) as { m: number };
  return row.m;
}

/**
 * Non-consuming, non-touching directed-work observation, matching
 * `observeWakeWork`'s definition (`@persona` mention in an unread message, or
 * a pending review request) plus the departure hint: a message about a review
 * request the persona itself filed -- the answer to its ask -- counts too.
 * The waker's own lines are never directed work, or its "woke X for @X"
 * notice would wake X again.
 */
export function observeDirectedWork(db: DatabaseSync, persona: string, nowMs: number): DirectedWork {
  const cursor = readCursor(db, persona);
  const unread = db
    .prepare("SELECT id, kind, body FROM messages WHERE id > ? AND sender != ? AND sender != ? ORDER BY id ASC")
    .all(cursor, persona, WAKER_SENDER) as unknown as Pick<Message, "id" | "kind" | "body">[];
  const filed = (
    db.prepare("SELECT id FROM review_requests WHERE requested_by = ?").all(persona) as unknown as Array<{ id: number }>
  ).map((r) => r.id);
  const replyTo = filed.length ? new RegExp(`\\breview #(?:${filed.join("|")})\\b`) : null;
  const messageIds = unread
    .filter((m) => {
      const prose = messageProse(m);
      return mentionsPersona(prose, persona) || (replyTo !== null && replyTo.test(prose));
    })
    .map((m) => m.id);
  const reviews = db
    .prepare(
      `SELECT id, expires_ts FROM review_requests
        WHERE target = ? AND status IN ('pending', 'claimed') ORDER BY id ASC`,
    )
    .all(persona) as unknown as Array<{ id: number; expires_ts: string | null }>;
  const reviewIds = reviews
    .filter((r) => !r.expires_ts || Date.parse(r.expires_ts) > nowMs)
    .map((r) => r.id);
  return { messageIds, reviewIds };
}

interface WakeCursor {
  generation: number;
  wokenThrough: number;
  wokenReview: number;
}

/** Migrate file-only progress under the persona lock. A restored checkpoint
 * may predate the file's last wake, so check its announcement before adopting
 * either ID. A cursor already in this database takes precedence. */
function loadWakeState(db: DatabaseSync, dir: string, persona: string, nowIso: string): WakerState {
  const state = loadState<WakerState>(dir, persona, nowIso, "waker");
  if (state.wokenThrough === undefined && state.wokenReview === undefined) return state;
  db.prepare(`
    INSERT OR REPLACE INTO waker_watermarks (persona, generation, message_id, review_id)
    SELECT $persona, g.generation, $message, $review FROM room_content_generation g
    WHERE g.generation = $generation
      AND NOT EXISTS (SELECT 1 FROM waker_watermarks WHERE persona = $persona AND generation = g.generation)
      AND EXISTS (
        SELECT 1 FROM messages
        WHERE sender = $sender AND kind = 'system' AND ts = $ts AND instr(body, $prefix) = 1
      )
  `).run({
    persona,
    message: state.wokenThrough ?? 0,
    review: state.wokenReview ?? 0,
    generation: state.roomGeneration ?? 0,
    sender: WAKER_SENDER,
    ts: state.lastLaunchAt ?? state.lastFiredAt,
    prefix: `woke ${persona} for `,
  });
  delete state.wokenThrough;
  delete state.wokenReview;
  saveState(dir, persona, state, "waker");
  return state;
}

/** Read presence, work and its watermarks from the same snapshot, even during an import. */
function observeWakeCandidate(db: DatabaseSync, persona: string, nowMs: number): (DirectedWork & WakeCursor) | null {
  db.exec("SAVEPOINT waker_observation");
  try {
    if (hasLiveSession(db, persona, nowMs)) return null;
    const cursor = db.prepare(`
      SELECT g.generation, coalesce(w.message_id, 0) AS wokenThrough, coalesce(w.review_id, 0) AS wokenReview
      FROM room_content_generation g
      LEFT JOIN waker_watermarks w ON w.generation = g.generation AND w.persona = ?
    `).get(persona) as unknown as WakeCursor;
    return { ...cursor, ...observeDirectedWork(db, persona, nowMs) };
  } finally {
    db.exec("RELEASE waker_observation");
  }
}

function saveWatermarks(db: DatabaseSync, persona: string, generation: number, messageId: number, reviewId: number): void {
  db.prepare(
    "INSERT OR REPLACE INTO waker_watermarks (persona, generation, message_id, review_id) VALUES (?, ?, ?, ?)",
  ).run(persona, generation, messageId, reviewId);
}

/** Take the room's writer lock, or return false if another connection keeps it past the busy timeout. */
function beginWrite(db: DatabaseSync): boolean {
  try {
    db.exec("BEGIN IMMEDIATE");
    return true;
  } catch (error) {
    // The low byte is the primary result code; 5 is SQLITE_BUSY.
    if ((((error as { errcode?: number }).errcode ?? 0) & 0xff) === 5) return false;
    throw error;
  }
}

function postSystemLine(db: DatabaseSync, body: string, nowMs: number): void {
  db.prepare(
    "INSERT INTO messages (sender, kind, body, ts, occurrences, session_id) VALUES (?, 'system', ?, ?, 1, NULL)",
  ).run(WAKER_SENDER, body, new Date(nowMs).toISOString());
}

export interface WakeOutcome {
  persona: string;
  /** "woke" or the reason it was not. */
  result: "woke" | "skipped" | "failed";
  reason: string;
}

export interface WakeResult {
  outcomes: WakeOutcome[];
}

/** Personas worth considering: anyone with a wake handle or a membership record. */
function candidatePersonas(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT persona FROM wake_handles UNION SELECT persona FROM members ORDER BY persona")
    .all() as unknown as Array<{ persona: string }>;
  return rows.map((r) => r.persona).filter((p) => p !== WAKER_SENDER);
}

/**
 * One waker pass. For every persona with no live session and directed work it
 * either launches the handle's resume command or posts why not, always as a
 * system line from `waker`. A plain function (like `relayOnce`): the spawner
 * and clock come in through `deps`.
 */
export async function wakeOnce(db: DatabaseSync, deps: WakerDeps): Promise<WakeResult> {
  const outcomes: WakeOutcome[] = [];
  const probe = deps.probeProcess ?? probeProcess;
  const host = deps.host ?? hostname();
  const roomLabel = deps.roomLabel ?? (basename(deps.squadDir) === ".squad" ? basename(dirname(deps.squadDir)) : basename(deps.squadDir));

  for (const persona of candidatePersonas(db)) {
    const startMs = deps.now();
    if (hasLiveSession(db, persona, startMs)) continue;
    const peek = observeDirectedWork(db, persona, startMs);
    if (!peek.messageIds.length && !peek.reviewIds.length) continue;

    const outcome = await withPersonaLock(deps.squadDir, persona, startMs, async (): Promise<WakeOutcome | null> => {
      const nowMs = deps.now();
      const nowIso = new Date(nowMs).toISOString();
      let state = loadWakeState(db, deps.squadDir, persona, nowIso);
      // Re-observe under the lock: another waker may have just handled it.
      const work = observeWakeCandidate(db, persona, nowMs);
      if (!work) return null;

      if ((state.roomGeneration ?? 0) !== work.generation) {
        state = { ...state, roomGeneration: work.generation, lastSkip: null };
      }
      // Renew only the arm cycle. The previous launch still governs liveness and cooldown.
      const cycle = resetOnQuietGap(state, nowMs, deps.ttlMinutes);
      if (cycle !== state) {
        const { lastSkip, roomGeneration, wakePid, wakeStart } = state;
        state = {
          ...cycle,
          lastSkip,
          roomGeneration,
          wakePid,
          wakeStart,
          // Not as lastFiredAt: that would reset the new cycle again on every pass.
          lastLaunchAt: state.lastLaunchAt ?? state.lastFiredAt,
        };
      }

      const messageIds = work.messageIds.filter((id) => id > work.wokenThrough);
      const reviewIds = work.reviewIds.filter((id) => id > work.wokenReview);
      if (!messageIds.length && !reviewIds.length) return null;

      const skip = (reason: string, next: WakerState = state): WakeOutcome => {
        if (next.lastSkip !== reason) {
          postSystemLine(db, `not woken: ${persona} -- ${reason}`, nowMs);
        }
        saveState(deps.squadDir, persona, { ...next, lastSkip: reason }, "waker");
        return { persona, result: "skipped", reason };
      };

      const handle: WakeHandle | null = getWakeHandle(db, persona);
      if (!handle) return skip("no wake handle recorded");
      if (handle.no_wake) return skip("persona opted out");
      if (!usableHere(handle, host)) return skip("wake handle belongs to another host");
      const count = messageIds.length + reviewIds.length;
      const prompt =
        `you have ${count} directed message${count === 1 ? "" : "s"} in ${roomLabel}; ` +
        "run `squad wait` to read them and act. " + WAIT_RESUME_INSTRUCTION;
      const argv = resolveWakeCommand(handle, prompt, deps.env);
      if (!argv) return skip("no usable wake handle");
      const launchedAt = state.lastLaunchAt ?? state.lastFiredAt;
      if (state.wakePid) {
        // A different start time means the OS gave the number to another
        // process. An unreadable one proves nothing, so the guard holds.
        const current = probe(state.wakePid);
        // With no saved identity, a holder that started after the launch
        // (after a reboot, say) cannot be the wake; do not adopt it.
        const laterHolder = !state.wakeStart && launchedAt !== null &&
          (current?.startedAt ?? 0) > Date.parse(launchedAt) + LAUNCH_SLACK_MS;
        if (current && !laterHolder && (!current.start || !state.wakeStart || current.start === state.wakeStart)) {
          // The first readable identity can still rule out a later holder.
          state.wakeStart ??= current.start;
          return skip("a wake is already in flight");
        }
        state.wakePid = null;
        state.wakeStart = null;
        saveState(deps.squadDir, persona, state, "waker");
      }
      if (launchedAt && nowMs - Date.parse(launchedAt) < deps.cooldownMs) return skip("cooldown");

      const decision = decide({
        state,
        nowMs,
        hasDirectedWork: true,
        failureBackoff: state.failing === true,
        operatorStopped: operatorStopped(deps.squadDir, persona),
        ttlMinutes: deps.ttlMinutes,
        maxAttempts: deps.maxAttempts,
        rand: deps.rand,
      });
      if (!decision.block) return skip(decision.reason);
      if (decision.sleepMs > 0) return skip("backing off after a failed wake", decision.nextState as WakerState);

      const launch = async (): Promise<WakeOutcome> => {
        const what = messageIds.length ? `@mention #${messageIds[0]}` : `review request #${reviewIds[0]}`;
        let proc: WakeProcess;
        try {
          proc = await deps.spawn(argv, {
            cwd: handle.cwd,
            env: { SQUAD_PERSONA: persona, SQUAD_DIR: deps.squadDir },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // A failed launch is not a wake: keep lastFiredAt so no cooldown applies,
          // but the attempt still counts toward the cap and arms the failure backoff.
          saveState(deps.squadDir, persona, {
            ...(decision.nextState as WakerState),
            lastFiredAt: state.lastFiredAt,
            failing: true,
            nextFireAt: null,
            lastError: message,
            lastSkip: `wake failed: ${message}`,
          }, "waker");
          if (state.lastSkip !== `wake failed: ${message}`) {
            postSystemLine(db, `not woken: ${persona} -- wake failed: ${message}`, nowMs);
          }
          return { persona, result: "failed", reason: message };
        }

        const running = proc.pid ? probe(proc.pid) : null;
        saveState(deps.squadDir, persona, {
          ...(decision.nextState as WakerState),
          attempt: 0,
          failing: false,
          roomGeneration: work.generation,
          wakePid: running ? proc.pid : null,
          wakeStart: running?.start ?? null,
          lastLaunchAt: nowIso,
          lastSkip: null,
          lastError: null,
        }, "waker");
        // Directed IDs are observed in ascending order.
        const messageId = messageIds.at(-1) ?? work.wokenThrough;
        const reviewId = reviewIds.at(-1) ?? work.wokenReview;
        saveWatermarks(db, persona, work.generation, messageId, reviewId);
        postSystemLine(db, `woke ${persona} for ${what}`, nowMs);
        return { persona, result: "woke", reason: what };
      };

      // Launch only while holding the room's writer lock, so that progress can be
      // recorded as soon as the child starts. A busy room defers the wake.
      if (!beginWrite(db)) return { persona, result: "skipped", reason: "room database is busy" };
      try {
        // Waiting for the lock may have outlasted the observation above.
        const current = observeWakeCandidate(db, persona, deps.now());
        const stillDue = current !== null && current.generation === work.generation &&
          (messageIds.some((id) => id > current.wokenThrough && current.messageIds.includes(id)) ||
            reviewIds.some((id) => id > current.wokenReview && current.reviewIds.includes(id)));
        const launched = stillDue ? await launch() : null;
        db.exec("COMMIT");
        return launched;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });
    if (outcome) outcomes.push(outcome);
  }
  return { outcomes };
}

/** Human-readable `squad waker status` lines. */
export function wakerStatus(db: DatabaseSync, deps: WakerDeps): string[] {
  const nowMs = deps.now();
  const host = deps.host ?? hostname();
  const personas = new Set(candidatePersonas(db));
  const stateDir = join(deps.squadDir, "waker");
  if (existsSync(stateDir)) {
    for (const f of readdirSync(stateDir)) if (f.endsWith(".json")) personas.add(f.slice(0, -".json".length));
  }
  const lines: string[] = [];
  for (const persona of [...personas].sort()) {
    const handle = getWakeHandle(db, persona);
    if (!handle) continue;
    const state = loadState<WakerState>(deps.squadDir, persona, new Date(nowMs).toISOString(), "waker");
    const live = hasLiveSession(db, persona, nowMs);
    const work = observeDirectedWork(db, persona, nowMs);
    lines.push(
      `${persona}\t${handle.runtime}\t` +
        `${handle.no_wake ? "opted out" : usableHere(handle, host) ? "wakeable" : "other host"}\t` +
        `${live ? "live" : "no live session"}\t` +
        `${work.messageIds.length + work.reviewIds.length} directed\t` +
        `${state.totalFired ?? 0} wake(s)` +
        `${state.lastFiredAt ? `, last ${state.lastFiredAt}` : ""}` +
        `${operatorStopped(deps.squadDir, persona) ? ", STOPPED" : ""}` +
        `${state.failing ? `, failing (${state.lastError ?? "unknown"})` : ""}`,
    );
  }
  return lines.length ? lines : ["waker: no wake handles recorded (see 'squad wake-handle')"];
}

/** `squad waker [--once|--follow|status]`. */
export async function runWakerCommand(command: WakerCommand, overrides: Partial<WakerDeps> = {}): Promise<void> {
  if (command.mode === "help") {
    console.log(WAKER_USAGE);
    return;
  }
  const { openDb } = await import("./db.js");
  const db = openDb();
  try {
    const deps = wakerDepsFromEnv(overrides);
    if (command.mode === "status") {
      for (const line of wakerStatus(db, deps)) console.log(line);
      return;
    }
    const report = (r: WakeResult): void => {
      for (const o of r.outcomes) console.log(`waker: ${o.result} ${o.persona}: ${o.reason}`);
    };
    if (command.mode === "once") {
      const r = await wakeOnce(db, deps);
      report(r);
      if (!r.outcomes.length) console.log("waker: nothing to wake");
      if (r.outcomes.some((o) => o.result === "failed")) process.exitCode = 1;
      return;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log(`waker: following every ${command.intervalMs / 1000}s (Ctrl-C to stop)`);
    try {
      while (!controller.signal.aborted) {
        report(await wakeOnce(db, deps));
        writeWakerHeartbeat(deps.squadDir, deps.now(), command.intervalMs);
        await sleep(command.intervalMs, undefined, { signal: controller.signal }).catch(() => {});
      }
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    console.log("waker: stopped");
  } finally {
    db.close();
  }
}
