#!/usr/bin/env node
/**
 * Protocol glue for the Claude Code `Stop` hook installed by
 * `install.sh --reentry` (see `hooks/squad-reentry.sh`, the bash wrapper
 * that invokes this file). All the actual decision logic lives in
 * `reentry.ts`, which is pure and independently unit-tested
 * (`tests/reentry-hook.test.mjs`) — this file only wires that logic to the
 * hook's stdin/stdout contract, the filesystem (persisted state, the
 * operator-stop marker — both in `reentry-state.ts`, shared with the Codex
 * supervisor so the two adapters can't drift on where state lives or how an
 * operator quiets them), and the room's database (directed-work detection).
 *
 * Contract (Claude Code Stop hook protocol — mirrors
 * `.loom/hooks/guard-background-subagents.sh`'s documented contract):
 *   stdin:  JSON `{ session_id, transcript_path, stop_hook_active, cwd, ... }`
 *   stdout: to block-and-continue (re-enter), print
 *           `{"decision":"block","reason":"..."}` and exit 0; to allow the
 *           session to stop, print nothing and exit 0.
 *
 * This script must never throw past `main()` — any unexpected error (bad
 * JSON, an unreadable database, a corrupt state file) fails OPEN (allows the
 * stop) rather than wedging the session. That is the same fail-open
 * philosophy `guard-background-subagents.sh` documents for the same reason.
 *
 * `session_id` from that stdin payload names the one logical Claude Code
 * session all these short-lived hook processes belong to, so it is passed to
 * every `Squad` opened below — keeping them on one `sessions` row instead of
 * minting a live row per wake (#126, completing #124 for the hooks). A
 * missing or non-string `session_id` falls back to the old behavior (a row
 * per process) rather than failing the stop, same fail-open rule as above.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { envNumber } from "./db.js";
import { DEFAULT_REENTRY_TTL_MINUTES, DEFAULT_REENTRY_MAX_ATTEMPTS, WAIT_RESUME_INSTRUCTION, ttlExceeded, decide } from "./reentry.js";
import { observeWakeWork } from "./reentry-room.js";
import { announceStopOnce, loadState, operatorStopped, saveState } from "./reentry-state.js";

/**
 * `stop_hook_active` is true when Claude Code's own loop guard reports this
 * hook already caused a block earlier in the *same* stop sequence (no real
 * assistant turn happened in between). Blocking again there risks wedging
 * the session in an unsatisfiable "you must continue" loop — the exact
 * hazard `guard-background-subagents.sh` names and fixes the same way: never
 * block twice in one stop sequence, always allow on the second pass. Longer
 * re-entry cycles are still achieved because each real re-entry gives the
 * persona a fresh stop sequence once it does real work (e.g. a
 * `/squad:join` check) and tries to stop again later.
 */
function sameSequenceReblock(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as Record<string, unknown>).stop_hook_active === true
  );
}

/**
 * Narrow a string field out of the stdin payload — `undefined` when the
 * payload is not an object, the key is absent, or the value is not a string.
 * Never coerces: a non-string `session_id` must degrade to "no id supplied",
 * not reach `Squad` as something that is not one.
 */
function stringField(input: unknown, name: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const raw = await readStdin();
  let input: unknown;
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return; // malformed input — fail open (allow the stop)
  }

  if (sameSequenceReblock(input)) return; // loop guard — see sameSequenceReblock doc

  const cwd = stringField(input, "cwd");
  if (cwd !== undefined) {
    try {
      process.chdir(cwd);
    } catch {
      // best-effort; squadDir() below still falls back to its own cwd walk
    }
  }

  const persona = process.env.SQUAD_PERSONA || "claude";
  // The logical session every Squad below belongs to — see module doc.
  const sessionId = stringField(input, "session_id");

  let dir: string;
  try {
    const { squadDir } = await import("./db.js");
    dir = squadDir();
  } catch {
    return; // can't even resolve db.js — fail open
  }

  const nowIso = new Date().toISOString();
  const state = loadState(dir, persona, nowIso);
  const nowMs = Date.now();

  let directed = false;
  let held = false;
  try {
    const { openDb } = await import("./db.js");
    const { Squad } = await import("./core.js");
    const db = openDb();
    try {
      // Record how this Claude session can be resumed (#173). Only with a
      // real session_id from the payload -- never a guessed one.
      if (sessionId) {
        try {
          const { upsertWakeHandle } = await import("./wake-handles.js");
          upsertWakeHandle(db, { persona, runtime: "claude", sessionRef: sessionId, cwd: process.cwd() });
        } catch { /* best-effort; never block the hook */ }
      }
      const work = observeWakeWork(new Squad(db, persona, { sessionId }), persona);
      directed = work.directed;
      held = work.held;
    } finally { db.close(); }
  } catch {
    directed = false; // room unreachable — treat as quiet rather than throwing
  }

  const ttlMinutes = envNumber("SQUAD_REENTRY_TTL_MINUTES", DEFAULT_REENTRY_TTL_MINUTES);

  let result = decide({
    state,
    nowMs,
    hasDirectedWork: directed,
    hasHeldClaims: held,
    maxAttempts: envNumber("SQUAD_REENTRY_MAX_ATTEMPTS", DEFAULT_REENTRY_MAX_ATTEMPTS),
    operatorStopped: operatorStopped(dir, persona),
    ttlMinutes,
  });

  try {
    saveState(dir, persona, result.nextState);
  } catch {
    // Persistence failure shouldn't block emitting the decision below —
    // worst case the next invocation re-derives from a fresh initial state.
  }

  if (result.sleepMs > 0) {
    await sleep(result.sleepMs);
    // A bound may have arrived while the hook slept. Never emit a stale block.
    if (operatorStopped(dir, persona) || ttlExceeded(state.firstArmedAt, ttlMinutes, Date.now())) {
      result = decide({ state: result.nextState, nowMs: Date.now(), hasDirectedWork: false,
        operatorStopped: operatorStopped(dir, persona), ttlMinutes });
    }
  }

  if (!result.block) {
    const body = `${persona}'s Claude re-entry hook is stopping permanently for this arm cycle: ${result.reason}. ` +
      `No automatic wake is scheduled. Stop the controller, remove .squad/reentry/${persona}.json ` +
      `and stop markers, then restart to re-arm. Do not wait on it.`;
    process.stderr.write(body + "\n");
    try {
      const { openDb } = await import("./db.js");
      const { Squad } = await import("./core.js");
      announceStopOnce(result.nextState, (s) => saveState(dir, persona, s),
        (message) => {
          // The permanent-stop latch must survive even when opening the room fails.
          const db = openDb();
          try { new Squad(db, persona, { sessionId }).send(message, "system"); }
          finally { db.close(); }
        }, body, result.reason);
    } catch { /* terminal stop reason above remains available */ }
  }

  if (result.block) {
    process.stdout.write(JSON.stringify({ decision: "block", reason: `${result.reason} ${WAIT_RESUME_INSTRUCTION}` }) + "\n");
  }
}

main().catch(() => {
  // Never let an unexpected error propagate as a non-zero exit — that would
  // read to Claude Code as a hook failure rather than "allow the stop".
});
