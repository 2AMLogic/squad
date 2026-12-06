/**
 * The opencode adapter for `squad agent opencode` (#238, `docs/supervisor.md`).
 *
 * Plugs `opencode run` into the shared `supervise()` loop through the
 * `AgentAdapter` seam. Turn end is process exit of `opencode run`: there is no
 * session log to classify, so `detectTurnEnd` reports `unknown` and the exit
 * code alone decides clean park vs. failure (`isCleanPark`).
 *
 * No `recordWakeHandle`: opencode's session id source is not verified (see
 * `docs/supervisor.md`), and a handle must never be a guess. Until a stable
 * source is confirmed on a live host, this adapter records none.
 */
import { parseAgentArgs, spawnSupervised } from "./agent-args.js";
import type { AgentAdapter, AgentOptions } from "./agent.js";
import { resumePrompt, type RolloutOutcome } from "./codex-reentry.js";

export const OPENCODE_AGENT_USAGE =
  "usage: squad agent opencode [--persona <name>] [--opencode <bin>] [--prompt <text>]\n" +
  "                            [--ttl-minutes <n>] [--max-attempts <n>] [--no-resume]\n" +
  "                            [-- <extra args passed to `opencode run`>]";

/** Fresh-session prompt: `opencode run` takes a message and does not expand slash commands. */
export function opencodeJoinPrompt(persona: string): string {
  return (
    `You are ${persona}. Join the squad room by following the squad-join command ` +
    `(opencode/commands/squad-join.md, or the squad block in AGENTS.md) and hold the live conversation loop.`
  );
}

/** Argv (program excluded) for a fresh run: `run [extra…] <prompt>`. */
export function buildOpencodeArgs(opts: {
  mode: "fresh" | "resume";
  prompt: string;
  extraArgs: readonly string[];
  sessionId?: string;
}): string[] {
  if (opts.mode === "resume") {
    return ["run", "--session", opts.sessionId ?? "", ...opts.extraArgs, opts.prompt];
  }
  return ["run", ...opts.extraArgs, opts.prompt];
}

export function parseOpencodeAgentArgs(rest: string[]): AgentOptions {
  return parseAgentArgs(rest, {
    runtime: "opencode",
    binEnv: "SQUAD_OPENCODE_BIN",
    binFlag: "--opencode",
    usage: OPENCODE_AGENT_USAGE,
  });
}

export const opencodeAdapter: AgentAdapter = {
  runtime: "opencode",
  usage: OPENCODE_AGENT_USAGE,
  parseArgs: parseOpencodeAgentArgs,
  joinPrompt: (opts) => opts.prompt ?? opencodeJoinPrompt(opts.persona),
  resumePrompt: (opts) => opts.prompt ?? resumePrompt(opts.persona),
  launch: (prompt, extraArgs) => buildOpencodeArgs({ mode: "fresh", prompt, extraArgs }),
  // The session id is not readable from a verified source (docs/supervisor.md),
  // so resume is not offered: supportsResume is false and supervise() relaunches fresh.
  // `buildOpencodeArgs({mode:"resume", sessionId})` is the argv once a source is verified.
  resume: () => {
    throw new Error("opencode resume needs a session id; none is recorded (supportsResume is false)");
  },
  supportsResume: async () => false,
  run: (bin, args, onSpawnError) => spawnSupervised("squad agent opencode", bin, args, onSpawnError),
  detectTurnEnd: async (): Promise<RolloutOutcome> => "unknown",
};
