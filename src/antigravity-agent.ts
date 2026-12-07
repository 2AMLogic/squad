/**
 * The Antigravity CLI (`agy`) adapter for `squad agent antigravity` (#398).
 *
 * Covers headless `agy -p <prompt> --output-format json` runs under the shared
 * `supervise()` loop. Like `claude-reentry-driver.ts`, this file supplies only
 * the runtime-specific edge: argv construction, spawning via `spawnSupervised`
 * with stdout captured, reading the JSON envelope (`conversation_id` +
 * `status`) for deterministic `--conversation <id>` resumption and verified
 * wake-handle registration.
 */
import { spawn } from "node:child_process";
import { openDb } from "./db.js";
import type { AgentAdapter, AgentOptions } from "./agent.js";
import { resumePrompt, type RolloutOutcome } from "./codex-reentry.js";
import { parseAgentArgs, spawnSupervised } from "./agent-args.js";
import { upsertWakeHandle } from "./wake-handles.js";

export const ANTIGRAVITY_AGENT_USAGE =
  "usage: squad agent antigravity [--persona <name>] [--agy <bin>] [--prompt <text>]\n" +
  "                               [--ttl-minutes <n>] [--max-attempts <n>] [--no-resume]\n" +
  "                               [-- <extra args passed to `agy -p`>]";

/** Cap on captured stdout so a chatty run cannot grow the supervisor without bound. */
const MAX_CAPTURE_CHARS = 16 * 1024 * 1024;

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
 * Read an `agy -p --output-format json` envelope. Parses the full trimmed JSON
 * first, falling back to the last non-empty line (tolerating NDJSON /
 * `stream-json` or banner noise) and never guessing on invalid JSON.
 */
export function parseAntigravityResult(stdout: string): AntigravityResult {
  const none: AntigravityResult = { outcome: "missing", conversationId: null };
  const text = stdout.trim();
  if (!text) return none;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    try {
      parsed = JSON.parse(lines[lines.length - 1]!);
    } catch {
      return none;
    }
  }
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
  let captured = "";
  return spawnSupervised("squad agent antigravity", bin, args, onSpawnError, {
    onStdout: (chunk) => {
      process.stdout.write(chunk);
      captured += chunk.toString("utf8");
      if (captured.length > MAX_CAPTURE_CHARS) captured = captured.slice(-MAX_CAPTURE_CHARS);
    },
  }).then((code) => {
    lastResult = parseAntigravityResult(captured);
    if (lastResult.conversationId) resumeConversationId = lastResult.conversationId;
    return code;
  });
}

/** Probe `<bin> --help` for `--conversation` rather than assuming the installed CLI has it. */
export function probeAntigravityResumeSupport(bin: string): Promise<boolean> {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(bin, ["--help"], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0 && /--conversation\b/.test(out)));
  });
}

/** Record the run's verified `conversation_id` as the persona's wake handle (#398). Best-effort. */
export function recordAntigravityWakeHandle(persona: string): void {
  const sessionRef = lastResult.conversationId;
  if (!sessionRef) return;
  try {
    const db = openDb();
    try {
      upsertWakeHandle(db, { persona, runtime: "antigravity", sessionRef, cwd: process.cwd() });
    } finally {
      db.close();
    }
  } catch {
    // best-effort
  }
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
  supportsResume: probeAntigravityResumeSupport,
  run: runAntigravityProcess,
  detectTurnEnd: async () => lastResult.outcome,
  recordWakeHandle: (persona) => recordAntigravityWakeHandle(persona),
};
