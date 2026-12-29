/**
 * The Antigravity CLI (`agy`) adapter for `squad agent antigravity` (#398).
 *
 * Covers headless `agy -p <prompt> --output-format json` runs under the shared
 * `supervise()` loop. Like `claude-reentry-driver.ts`, this file supplies only
 * the runtime-specific edge: argv construction, spawning via
 * `spawnSupervisedCapturing` with stdout forwarded and captured, reading the
 * JSON envelope (`conversation_id` + `status`) for deterministic
 * `--conversation <id>` resumption and verified wake-handle registration.
 */
import type { AgentAdapter, AgentOptions } from "./agent.js";
import { resumePrompt, type RolloutOutcome } from "./codex-reentry.js";
import {
  parseAgentArgs,
  parseJsonRecord,
  probeHelpFlag,
  recordWakeHandleBestEffort,
  spawnSupervisedCapturing,
} from "./agent-args.js";

export const ANTIGRAVITY_AGENT_USAGE =
  "usage: squad agent antigravity [--persona <name>] [--agy <bin>] [--prompt <text>]\n" +
  "                               [--ttl-minutes <n>] [--max-attempts <n>] [--no-resume]\n" +
  "                               [-- <extra args passed to `agy -p`>]";

export interface AntigravityResult {
  outcome: RolloutOutcome;
  /** `conversation_id` from the run output; null when it could not be read. */
  conversationId: string | null;
}

/**
 * Fresh-session prompt instructing `persona` to join the squad room via the
 * repo-local skill instructions and hold the live conversation loop.
 */
export function antigravityJoinPrompt(persona: string): string {
  return (
    `You are ${persona}. Join the squad room by following .agents/skills/squad/SKILL.md ` +
    `(.agents/skills/squad/references/join.md, or the squad block in AGENTS.md) and hold the live conversation loop.`
  );
}

/**
 * Read an `agy -p --output-format json` envelope from a run's captured stdout
 * (decoded by `parseJsonRecord`: the whole trimmed output, else its last
 * non-empty line). Only a plain object counts, and nothing is guessed on
 * invalid JSON.
 */
export function parseAntigravityResult(stdout: string): AntigravityResult {
  const none: AntigravityResult = { outcome: "missing", conversationId: null };
  const parsed = parseJsonRecord(stdout);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return none;
  const rec = parsed as Record<string, unknown>;
  const conversationId =
    typeof rec.conversation_id === "string" && rec.conversation_id.trim()
      ? rec.conversation_id.trim()
      : null;
  const failed =
    rec.status === "ERROR" ||
    rec.is_error === true ||
    (typeof rec.error === "string" && rec.error.trim() !== "");
  if (failed) return { outcome: "error", conversationId };
  if (rec.status === "SUCCESS") return { outcome: "task_complete", conversationId };
  return { outcome: "unknown", conversationId };
}

/**
 * Child argv. Resume requires an explicit `conversation_id` captured from a
 * prior run; with none recorded it degrades to a fresh launch rather than
 * guessing a conversation.
 */
export function buildAntigravityArgs(opts: {
  mode: "fresh" | "resume";
  prompt: string;
  conversationId?: string | null;
  extraArgs?: readonly string[];
}): string[] {
  const extra = opts.extraArgs ? [...opts.extraArgs] : [];
  const tail = ["-p", opts.prompt, "--output-format", "json", ...extra];
  const cid = typeof opts.conversationId === "string" ? opts.conversationId.trim() : "";
  return opts.mode === "resume" && cid ? ["--conversation", cid, ...tail] : tail;
}

export function parseAntigravityArgs(rest: string[]): AgentOptions {
  return parseAgentArgs(rest, {
    runtime: "antigravity",
    defaultBin: "agy",
    binEnv: "SQUAD_ANTIGRAVITY_BIN",
    binFlag: "--agy",
    usage: ANTIGRAVITY_AGENT_USAGE,
  });
}

let lastResult: AntigravityResult = { outcome: "missing", conversationId: null };
/** Conversation id of the most recent run that reported one; what `resume` targets. */
let resumeConversationId: string | null = null;

/** Test hook: forget any captured run. */
export function resetAntigravityAdapterState(): void {
  lastResult = { outcome: "missing", conversationId: null };
  resumeConversationId = null;
}

function runAntigravityProcess(
  bin: string,
  args: string[],
  onSpawnError?: (err: NodeJS.ErrnoException) => void,
): Promise<number | null> {
  lastResult = { outcome: "missing", conversationId: null };
  return spawnSupervisedCapturing("squad agent antigravity", bin, args, onSpawnError).then(({ code, captured }) => {
    lastResult = parseAntigravityResult(captured);
    if (lastResult.conversationId) resumeConversationId = lastResult.conversationId;
    return code;
  });
}

export const antigravityAdapter: AgentAdapter = {
  runtime: "antigravity",
  usage: ANTIGRAVITY_AGENT_USAGE,
  parseArgs: parseAntigravityArgs,
  joinPrompt: (opts) => opts.prompt ?? antigravityJoinPrompt(opts.persona),
  resumePrompt: (opts) => opts.prompt ?? resumePrompt(opts.persona),
  launch: (prompt, extraArgs) => buildAntigravityArgs({ mode: "fresh", prompt, extraArgs }),
  resume: (prompt, extraArgs) =>
    buildAntigravityArgs({ mode: "resume", prompt, conversationId: resumeConversationId, extraArgs }),
  supportsResume: (bin) => probeHelpFlag(bin, "--conversation", { stderr: true }),
  run: runAntigravityProcess,
  detectTurnEnd: async () => lastResult.outcome,
  recordWakeHandle: (persona) => recordWakeHandleBestEffort(persona, "antigravity", lastResult.conversationId),
};
