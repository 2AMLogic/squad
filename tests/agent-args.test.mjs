import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseAgentArgs,
  parseJsonRecord,
  probeHelpFlag,
  recordWakeHandleBestEffort,
  spawnSupervised,
  spawnSupervisedCapturing,
} from "../dist/agent-args.js";
import { envNumber, openDb } from "../dist/db.js";
import { getWakeHandle } from "../dist/wake-handles.js";
import { parseOpencodeAgentArgs } from "../dist/opencode-agent.js";
import { parseClaudeArgs } from "../dist/claude-reentry-driver.js";
import { parseCodexReentryArgs } from "../dist/codex-reentry-driver.js";
import { parseAntigravityArgs } from "../dist/antigravity-agent.js";
import { DEFAULT_REENTRY_MAX_ATTEMPTS, DEFAULT_REENTRY_TTL_MINUTES } from "../dist/reentry.js";

const driverUrl = pathToFileURL(
  join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "agent-args.js"),
).href;

const ENV_KEYS = [
  "SQUAD_PERSONA",
  "SQUAD_REENTRY_TTL_MINUTES",
  "SQUAD_REENTRY_MAX_ATTEMPTS",
  "SQUAD_ANTIGRAVITY_BIN",
  "SQUAD_TEST_COUNT",
  "SQUAD_OPENCODE_BIN",
  "SQUAD_CLAUDE_BIN",
  "SQUAD_CODEX_BIN",
];
const INITIAL = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let saved;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

after(() => {
  for (const k of ENV_KEYS) assert.equal(process.env[k], INITIAL[k], `${k} was not restored`);
});

// antigravity: the one runtime whose default binary differs from its name.
const SPEC = {
  runtime: "antigravity",
  binFlag: "--fake",
  usage: "usage: squad agent fake",
};

const ADAPTERS = [
  { name: "opencode", parse: parseOpencodeAgentArgs, runtime: "opencode", bin: "opencode", binEnv: "SQUAD_OPENCODE_BIN", binFlag: "--opencode" },
  { name: "claude", parse: parseClaudeArgs, runtime: "claude", bin: "claude", binEnv: "SQUAD_CLAUDE_BIN", binFlag: "--claude" },
  { name: "codex", parse: parseCodexReentryArgs, runtime: "codex", bin: "codex", binEnv: "SQUAD_CODEX_BIN", binFlag: "--codex" },
  { name: "antigravity", parse: parseAntigravityArgs, runtime: "antigravity", bin: "agy", binEnv: "SQUAD_ANTIGRAVITY_BIN", binFlag: "--agy" },
];

test("defaults come from the spec and reentry constants", () => {
  assert.deepEqual(parseAgentArgs([], SPEC), {
    persona: "antigravity",
    bin: "agy",
    ttlMinutes: DEFAULT_REENTRY_TTL_MINUTES,
    maxAttempts: DEFAULT_REENTRY_MAX_ATTEMPTS,
    allowResume: true,
    extraArgs: [],
  });
});

test("env supplies persona, bin, ttl and attempts", () => {
  process.env.SQUAD_PERSONA = "envp";
  process.env.SQUAD_ANTIGRAVITY_BIN = "/env/bin";
  process.env.SQUAD_REENTRY_TTL_MINUTES = "7";
  process.env.SQUAD_REENTRY_MAX_ATTEMPTS = "3";
  const o = parseAgentArgs([], SPEC);
  assert.equal(o.persona, "envp");
  assert.equal(o.bin, "/env/bin");
  assert.equal(o.ttlMinutes, 7);
  assert.equal(o.maxAttempts, 3);
});

test("empty-string env falls back to defaults", () => {
  process.env.SQUAD_PERSONA = "";
  process.env.SQUAD_ANTIGRAVITY_BIN = "";
  process.env.SQUAD_REENTRY_TTL_MINUTES = "";
  process.env.SQUAD_REENTRY_MAX_ATTEMPTS = "";
  const o = parseAgentArgs([], SPEC);
  assert.equal(o.persona, "antigravity");
  assert.equal(o.bin, "agy");
  assert.equal(o.ttlMinutes, DEFAULT_REENTRY_TTL_MINUTES);
  assert.equal(o.maxAttempts, DEFAULT_REENTRY_MAX_ATTEMPTS);
});

test("invalid env counts fall back to defaults", () => {
  for (const bad of ["-1", "NaN", "abc", "Infinity"]) {
    process.env.SQUAD_REENTRY_TTL_MINUTES = bad;
    process.env.SQUAD_REENTRY_MAX_ATTEMPTS = bad;
    const o = parseAgentArgs([], SPEC);
    assert.equal(o.ttlMinutes, DEFAULT_REENTRY_TTL_MINUTES, bad);
    assert.equal(o.maxAttempts, DEFAULT_REENTRY_MAX_ATTEMPTS, bad);
  }
});

test("envNumber: unset, valid, zero and invalid", () => {
  assert.equal(envNumber("SQUAD_TEST_COUNT", 9), 9);
  process.env.SQUAD_TEST_COUNT = "4";
  assert.equal(envNumber("SQUAD_TEST_COUNT", 9), 4);
  process.env.SQUAD_TEST_COUNT = "0";
  assert.equal(envNumber("SQUAD_TEST_COUNT", 9), 0);
  for (const bad of ["-2", "NaN", "abc", "Infinity"]) {
    process.env.SQUAD_TEST_COUNT = bad;
    assert.equal(envNumber("SQUAD_TEST_COUNT", 9), 9, bad);
  }
});

test("flags override env and set each option", () => {
  process.env.SQUAD_PERSONA = "envp";
  process.env.SQUAD_ANTIGRAVITY_BIN = "/env/bin";
  const o = parseAgentArgs(
    ["--persona", "p", "--fake", "/flag/bin", "--prompt", "hi", "--ttl-minutes", "5", "--max-attempts", "2", "--no-resume"],
    SPEC,
  );
  assert.equal(o.persona, "p");
  assert.equal(o.bin, "/flag/bin");
  assert.equal(o.prompt, "hi");
  assert.equal(o.ttlMinutes, 5);
  assert.equal(o.maxAttempts, 2);
  assert.equal(o.allowResume, false);
});

test("zero is honoured for --ttl-minutes and --max-attempts", () => {
  const o = parseAgentArgs(["--ttl-minutes", "0", "--max-attempts", "0"], SPEC);
  assert.equal(o.ttlMinutes, 0);
  assert.equal(o.maxAttempts, 0);
});

test("-- passes everything after it through, flag-like or not", () => {
  const o = parseAgentArgs(["--no-resume", "--", "--persona", "x", "--bogus", "--"], SPEC);
  assert.equal(o.allowResume, false);
  assert.equal(o.persona, "antigravity");
  assert.deepEqual(o.extraArgs, ["--persona", "x", "--bogus", "--"]);
});

test("a bare trailing -- yields empty extraArgs", () => {
  assert.deepEqual(parseAgentArgs(["--"], SPEC).extraArgs, []);
});

test("a value-taking flag consumes the next token even if it looks like a flag", () => {
  const o = parseAgentArgs(["--prompt", "--no-resume"], SPEC);
  assert.equal(o.prompt, "--no-resume");
  assert.equal(o.allowResume, true);
});

test("a trailing value-taking flag throws 'needs a value'", () => {
  for (const flag of ["--persona", "--fake", "--prompt", "--ttl-minutes", "--max-attempts"]) {
    assert.throws(() => parseAgentArgs([flag], SPEC), (e) => {
      assert.ok(e.message.includes(SPEC.usage));
      assert.ok(e.message.includes(`${flag} needs a value`));
      return true;
    });
  }
});

test("bad counts throw 'needs a non-negative number'", () => {
  for (const flag of ["--ttl-minutes", "--max-attempts"]) {
    for (const bad of ["-1", "NaN", "abc", "Infinity"]) {
      assert.throws(
        () => parseAgentArgs([flag, bad], SPEC),
        (e) => e.message.includes(SPEC.usage) && e.message.includes(`${flag} needs a non-negative number`),
        `${flag} ${bad}`,
      );
    }
  }
});

test("unrecognized flags throw and name the flag", () => {
  assert.throws(
    () => parseAgentArgs(["--nope"], SPEC),
    (e) => e.message.includes(SPEC.usage) && e.message.includes("unrecognized flag '--nope'"),
  );
});

test("another adapter's bin flag is unrecognized", () => {
  assert.throws(() => parseAgentArgs(["--claude", "x"], SPEC), /unrecognized flag '--claude'/);
});

for (const a of ADAPTERS) {
  test(`${a.name} wrapper: default persona is the runtime, default bin is ${a.bin}`, () => {
    const o = a.parse([]);
    assert.equal(o.persona, a.runtime);
    assert.equal(o.bin, a.bin);
    assert.equal(o.allowResume, true);
    assert.deepEqual(o.extraArgs, []);
  });

  test(`${a.name} wrapper: ${a.binEnv} and ${a.binFlag} set the bin, flag wins`, () => {
    process.env[a.binEnv] = "/env/bin";
    assert.equal(a.parse([]).bin, "/env/bin");
    assert.equal(a.parse([a.binFlag, "/flag/bin"]).bin, "/flag/bin");
    process.env[a.binEnv] = "";
    assert.equal(a.parse([]).bin, a.bin);
  });

  test(`${a.name} wrapper: SQUAD_PERSONA sets the persona, --persona wins`, () => {
    process.env.SQUAD_PERSONA = "envp";
    assert.equal(a.parse([]).persona, "envp");
    assert.equal(a.parse(["--persona", "p"]).persona, "p");
  });

  test(`${a.name} wrapper: shared flags and -- passthrough`, () => {
    const o = a.parse(["--persona", "p", "--max-attempts", "1", "--no-resume", "--", "--x"]);
    assert.equal(o.persona, "p");
    assert.equal(o.maxAttempts, 1);
    assert.equal(o.allowResume, false);
    assert.deepEqual(o.extraArgs, ["--x"]);
  });

  test(`${a.name} wrapper: errors are thrown`, () => {
    assert.throws(() => a.parse(["--nope"]), /unrecognized flag '--nope'/);
    assert.throws(() => a.parse([a.binFlag]), new RegExp(`${a.binFlag} needs a value`));
    assert.throws(() => a.parse(["--ttl-minutes", "-1"]), /needs a non-negative number/);
  });
}

function writeShim(dir, body) {
  const shim = join(dir, "agent");
  writeFileSync(shim, `#!/bin/sh\n${body}\n`);
  chmodSync(shim, 0o755);
  return shim;
}

// Run the capturing launcher in a plain node process, whose stdout is not
// shared with node:test's own reporter: `forwarded` is exactly what that
// process wrote, and `seen` is what the launcher resolved with.
function capturingRun(shim) {
  const script =
    `import { spawnSupervisedCapturing } from ${JSON.stringify(driverUrl)};\n` +
    `const { code, captured } = await spawnSupervisedCapturing("squad agent fake", ${JSON.stringify(shim)}, []);\n` +
    "process.stderr.write('\\nSQUAD_CAPTURE ' + JSON.stringify({ code, length: captured.length, tail: captured.slice(-64) }) + '\\n');\n";
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr.toString());
  const summary = r.stderr.toString().split("\n").findLast((line) => line.startsWith("SQUAD_CAPTURE "));
  assert.ok(summary, r.stderr.toString());
  return { forwarded: r.stdout, seen: JSON.parse(summary.slice("SQUAD_CAPTURE ".length)) };
}

test("spawnSupervised: resolves the exit code and the child always sees SQUAD_REENTRY_SUPERVISOR=1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-spawn-supervised-"));
  const prev = process.env.SQUAD_REENTRY_SUPERVISOR;
  process.env.SQUAD_REENTRY_SUPERVISOR = "0";
  try {
    const shim = writeShim(dir, 'printf %s "$SQUAD_REENTRY_SUPERVISOR" > "$0.env"\nexit 3');
    assert.equal(await spawnSupervised("squad agent fake", shim, []), 3);
    assert.equal(readFileSync(`${shim}.env`, "utf8"), "1");
  } finally {
    if (prev === undefined) delete process.env.SQUAD_REENTRY_SUPERVISOR;
    else process.env.SQUAD_REENTRY_SUPERVISOR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spawnSupervised: onStdout receives the child's stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-spawn-supervised-"));
  try {
    let out = "";
    const code = await spawnSupervised("squad agent fake", writeShim(dir, "printf hello\nexit 0"), [], undefined, {
      onStdout: (chunk) => {
        out += chunk.toString();
      },
    });
    assert.equal(code, 0);
    assert.equal(out, "hello");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spawnSupervised: a missing binary resolves null, reports the label on stderr and hands the error over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-spawn-supervised-"));
  const bin = join(dir, "no-such-agent");
  const lines = [];
  const seen = [];
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    assert.equal(await spawnSupervised("squad agent fake", bin, ["--x"], (err) => seen.push(err.code)), null);
  } finally {
    process.stderr.write = stderr;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(lines, [`squad agent fake: failed to launch ${bin}: spawn ${bin} ENOENT\n`]);
  assert.deepEqual(seen, ["ENOENT"]);
});

test("spawnSupervised: a throwing onSpawnError is swallowed and the run still resolves null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-spawn-supervised-"));
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;
  try {
    const bin = join(dir, "no-such-agent");
    assert.equal(
      await spawnSupervised("squad agent fake", bin, [], () => {
        throw new Error("room unreachable");
      }),
      null,
    );
  } finally {
    process.stderr.write = stderr;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spawnSupervisedCapturing: forwards the stdout and resolves the exit code with what was captured", () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-spawn-capturing-"));
  try {
    const { forwarded, seen } = capturingRun(writeShim(dir, "printf hello\nexit 4"));
    assert.equal(forwarded.toString(), "hello");
    assert.deepEqual(seen, { code: 4, length: 5, tail: "hello" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spawnSupervisedCapturing: output past the cap is all forwarded, and the captured tail still holds the final JSON record", () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-spawn-capturing-"));
  const record = JSON.stringify({ type: "result", session_id: "sess-tail" });
  const cap = 16 * 1024 * 1024;
  const noise = cap + 64 * 1024;
  const out = join(dir, "out.json");
  try {
    writeFileSync(out, `\n${record}\n`);
    const { forwarded, seen } = capturingRun(
      writeShim(dir, `head -c ${noise} /dev/zero | tr '\\000' x\ncat "${out}"\nexit 0`),
    );
    const emitted = Buffer.concat([Buffer.alloc(noise, "x"), Buffer.from(`\n${record}\n`)]);
    assert.ok(forwarded.equals(emitted), "the child's stdout was not forwarded byte for byte");
    assert.deepEqual(seen, { code: 0, length: cap, tail: emitted.subarray(-64).toString() });
    assert.ok(seen.tail.endsWith(`\n${record}\n`));
    assert.deepEqual(parseJsonRecord(seen.tail), { type: "result", session_id: "sess-tail" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("spawnSupervisedCapturing: a missing binary resolves code null with nothing captured and hands the error over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-spawn-capturing-"));
  const bin = join(dir, "no-such-agent");
  const lines = [];
  const seen = [];
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    assert.deepEqual(await spawnSupervisedCapturing("squad agent fake", bin, ["--x"], (err) => seen.push(err.code)), {
      code: null,
      captured: "",
    });
  } finally {
    process.stderr.write = stderr;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(lines, [`squad agent fake: failed to launch ${bin}: spawn ${bin} ENOENT\n`]);
  assert.deepEqual(seen, ["ENOENT"]);
});

test("parseJsonRecord: the whole trimmed output, else its last non-empty line, else undefined", () => {
  const record = { type: "result", session_id: "sess-1" };
  const line = JSON.stringify(record);
  assert.deepEqual(parseJsonRecord(line), record);
  assert.deepEqual(parseJsonRecord(`  \n${line}\n\n`), record);
  assert.deepEqual(parseJsonRecord(`banner noise\n{"type":"system"}\n${line}\n`), record);
  assert.deepEqual(parseJsonRecord(`{"type":"system"}\n${line}\n   \n`), record);
  assert.equal(parseJsonRecord(""), undefined);
  assert.equal(parseJsonRecord(" \n "), undefined);
  assert.equal(parseJsonRecord("not json"), undefined);
  assert.equal(parseJsonRecord('{"broken":\nnope'), undefined);
  assert.equal(parseJsonRecord("null"), null);
  assert.deepEqual(parseJsonRecord("[1, 2]"), [1, 2]);
  assert.equal(parseJsonRecord("5"), 5);
});

test("probeHelpFlag: true only when `<bin> --help` exits 0 and lists the flag as a whole word", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-probe-help-flag-"));
  try {
    const lists = writeShim(
      dir,
      'if [ "$#" -ne 1 ] || [ "$1" != "--help" ]; then exit 2; fi\necho "  -r, --resume [value]"',
    );
    assert.equal(await probeHelpFlag(lists, "--resume"), true);
    assert.equal(await probeHelpFlag(lists, "--conversation"), false);
    assert.equal(await probeHelpFlag(writeShim(dir, 'echo "  --resumefoo"'), "--resume"), false);
    assert.equal(await probeHelpFlag(writeShim(dir, 'echo "  --resume [value]"\nexit 1'), "--resume"), false);
    assert.equal(await probeHelpFlag(join(dir, "missing"), "--resume"), false);
    assert.equal(await probeHelpFlag(join(dir, "missing"), "--resume", { stderr: true }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probeHelpFlag: reads help written to stderr only when asked to", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-probe-help-stderr-"));
  const probe = (body, opts) => probeHelpFlag(writeShim(dir, body), "--conversation", opts);
  try {
    const onStderr = 'echo "  --conversation <id>" >&2';
    assert.equal(await probe(onStderr), false);
    assert.equal(await probe(onStderr, { stderr: true }), true);
    assert.equal(await probe('echo "  --conversation <id>"', { stderr: true }), true);
    assert.equal(await probe('echo "usage"\necho "usage" >&2', { stderr: true }), false);
    assert.equal(await probe('echo "  --conversationfoo" >&2', { stderr: true }), false);
    assert.equal(await probe(`${onStderr}\nexit 1`, { stderr: true }), false);
    // The streams are matched separately, never spliced into one text.
    assert.equal(await probe("printf -- --conver\nprintf sation >&2", { stderr: true }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordWakeHandleBestEffort: records the ref, skips an absent one, never throws on an unreachable room", () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-record-wake-handle-"));
  const prevDir = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  try {
    recordWakeHandleBestEffort("persona-w", "antigravity", null);
    let db = openDb();
    assert.equal(getWakeHandle(db, "persona-w"), null);
    db.close();

    recordWakeHandleBestEffort("persona-w", "antigravity", "conv-1");
    db = openDb();
    const h = getWakeHandle(db, "persona-w");
    db.close();
    assert.equal(h?.runtime, "antigravity");
    assert.equal(h?.session_ref, "conv-1");

    writeFileSync(join(dir, "file"), "not a directory");
    process.env.SQUAD_DIR = join(dir, "file", "nested");
    assert.doesNotThrow(() => recordWakeHandleBestEffort("persona-w", "codex", "sess-2"));
  } finally {
    if (prevDir === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
