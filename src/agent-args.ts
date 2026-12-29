/**
 * The code every `squad agent <runtime>` adapter shares (#261): the one
 * flag/env parser, the supervised child-process launcher (#391), its
 * stdout-capturing form and the result-record JSON decoder (#461), the
 * `--help` resume-flag probe and the best-effort wake-handle recorder (#443).
 *
 * An adapter supplies only what differs — default persona, the bin env var,
 * the bin flag name and its usage string — via `AgentArgSpec`. Lives apart
 * from `agent.ts` so adapters can import it without a circular import
 * (`agent.ts` imports every adapter).
 */
import { spawn } from "node:child_process";
import { envNumber, openDb } from "./db.js";
import type { AgentOptions } from "./agent.js";
import { DEFAULT_REENTRY_MAX_ATTEMPTS, DEFAULT_REENTRY_TTL_MINUTES } from "./reentry.js";
import { upsertWakeHandle, type WakeRuntime } from "./wake-handles.js";

export interface AgentArgSpec {
  /** Default persona (and bin name unless `defaultBin` is set) when nothing overrides it, e.g. `codex`. */
  runtime: string;
  /** Default binary name when it differs from `runtime`, e.g. `agy` for `antigravity`. */
  defaultBin?: string;
  /** Env var naming the runtime binary, e.g. `SQUAD_CODEX_BIN`. */
  binEnv: string;
  /** Flag that overrides the binary, e.g. `--codex`. */
  binFlag: string;
  usage: string;
}

export function parseAgentArgs(rest: string[], spec: AgentArgSpec): AgentOptions {
  const opts: AgentOptions = {
    persona: process.env.SQUAD_PERSONA || spec.runtime,
    bin: process.env[spec.binEnv] || spec.defaultBin || spec.runtime,
    ttlMinutes: envNumber("SQUAD_REENTRY_TTL_MINUTES", DEFAULT_REENTRY_TTL_MINUTES),
    maxAttempts: envNumber("SQUAD_REENTRY_MAX_ATTEMPTS", DEFAULT_REENTRY_MAX_ATTEMPTS),
    allowResume: true,
    extraArgs: [],
  };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--") {
      opts.extraArgs = rest.slice(i + 1);
      break;
    }
    const needsValue = (): string => {
      const value = rest[++i];
      if (value === undefined) throw new Error(`${spec.usage} (${flag} needs a value)`);
      return value;
    };
    const needsCount = (): number => {
      const n = Number(needsValue());
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`${spec.usage} (${flag} needs a non-negative number)`);
      }
      return n;
    };
    switch (flag) {
      case "--persona":
        opts.persona = needsValue();
        break;
      case spec.binFlag:
        opts.bin = needsValue();
        break;
      case "--prompt":
        opts.prompt = needsValue();
        break;
      case "--ttl-minutes":
        opts.ttlMinutes = needsCount();
        break;
      case "--max-attempts":
        opts.maxAttempts = needsCount();
        break;
      case "--no-resume":
        opts.allowResume = false;
        break;
      default:
        throw new Error(`${spec.usage} (unrecognized flag '${flag ?? ""}')`);
    }
  }
  return opts;
}

/**
 * Launch one supervised run: every adapter's `AgentAdapter.run` is this call
 * (#391). The child always sees `SQUAD_REENTRY_SUPERVISOR=1`; its stdout is
 * piped to `onStdout` when given, else inherited. Resolves with the child's
 * exit code, or `null` when it could not be spawned — after writing
 * `<label>: failed to launch <bin>: <message>` to stderr and handing the
 * error to `onSpawnError` (best-effort: a throwing callback is swallowed).
 */
export function spawnSupervised(
  label: string,
  bin: string,
  args: string[],
  onSpawnError?: (err: NodeJS.ErrnoException) => void,
  { onStdout }: { onStdout?: (chunk: Buffer) => void } = {},
): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: onStdout ? ["inherit", "pipe", "inherit"] : "inherit",
      env: { ...process.env, SQUAD_REENTRY_SUPERVISOR: "1" },
    });
    if (onStdout) child.stdout?.on("data", onStdout);
    child.on("error", (err) => {
      process.stderr.write(`${label}: failed to launch ${bin}: ${err.message}\n`);
      try {
        onSpawnError?.(err);
      } catch {
        // best-effort announcement
      }
      resolve(null);
    });
    child.on("close", (code) => resolve(code));
  });
}

/** Cap on captured stdout so a chatty run cannot grow the supervisor without bound. */
const MAX_CAPTURE_CHARS = 16 * 1024 * 1024;

/** What a capturing launch resolves with. */
export interface CapturedRun {
  /** The child's exit code; `null` when it could not be spawned. */
  code: number | null;
  /** At most the trailing `MAX_CAPTURE_CHARS` characters of the child's stdout. */
  captured: string;
}

/**
 * One supervised launch whose stdout is forwarded and captured — for the
 * adapters that read a result record from the child's output (`claude`,
 * `antigravity`). Every chunk is written through to stdout and appended to a
 * buffer that keeps only its trailing `MAX_CAPTURE_CHARS` characters, so the
 * buffer stays bounded and the final record survives. The exit code, the
 * spawn-error reporting and `onSpawnError` hand-off are `spawnSupervised`'s.
 */
export function spawnSupervisedCapturing(
  label: string,
  bin: string,
  args: string[],
  onSpawnError?: (err: NodeJS.ErrnoException) => void,
): Promise<CapturedRun> {
  let captured = "";
  return spawnSupervised(label, bin, args, onSpawnError, {
    onStdout: (chunk) => {
      process.stdout.write(chunk);
      captured += chunk.toString("utf8");
      if (captured.length > MAX_CAPTURE_CHARS) captured = captured.slice(-MAX_CAPTURE_CHARS);
    },
  }).then((code) => ({ code, captured }));
}

/**
 * Decode the result record from captured stdout: the whole trimmed output
 * when it is one JSON value, else its last non-empty line (NDJSON,
 * `stream-json` or banner noise). `undefined` when neither parses, so a
 * caller degrades to its own `missing` outcome rather than guessing. Any
 * other value, including `null`, is what the JSON said; what counts as a
 * usable record is the caller's rule.
 */
export function parseJsonRecord(stdout: string): unknown | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split("\n").filter((l) => l.trim().length > 0);
    try {
      return JSON.parse(lines[lines.length - 1]!);
    } catch {
      return undefined;
    }
  }
}

/**
 * Probe `<bin> --help` for a resume flag rather than assuming the installed
 * CLI has it: true only when the probe exits 0 and the help text lists
 * `flag` as a whole word. Only stdout is read unless `stderr` is set, for a
 * CLI that prints its help there (`agy`, #504). A spawn failure reads as
 * unsupported.
 */
export function probeHelpFlag(bin: string, flag: string, { stderr = false } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    // One buffer per stream, so interleaved chunks cannot split or join a word.
    let out = "";
    let err = "";
    const child = spawn(bin, ["--help"], { stdio: ["ignore", "pipe", stderr ? "pipe" : "ignore"] });
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => {
      const listed = new RegExp(`${flag}\\b`);
      resolve(code === 0 && (listed.test(out) || listed.test(err)));
    });
  });
}

/**
 * Record a run's real session reference as the persona's wake handle
 * (#173). Best-effort: an absent ref records nothing, and an unreachable
 * room is swallowed -- never a supervisor failure.
 */
export function recordWakeHandleBestEffort(
  persona: string,
  runtime: WakeRuntime,
  sessionRef: string | null,
): void {
  if (!sessionRef) return;
  try {
    const db = openDb();
    try {
      upsertWakeHandle(db, { persona, runtime, sessionRef, cwd: process.cwd() });
    } finally {
      db.close();
    }
  } catch {
    // best-effort
  }
}
