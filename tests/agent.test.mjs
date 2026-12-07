import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "dist", "index.js");
const { classifyAdapterRun, getAdapter, registeredRuntimes, agentUsage } = await import("../dist/agent.js");
const { openDb } = await import("../dist/db.js");
const { Squad } = await import("../dist/core.js");

const run = (args) =>
  spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", cwd: root });

test("registry lists codex, claude, opencode and antigravity and resolves case-insensitively", () => {
  assert.deepEqual(registeredRuntimes(), ["codex", "claude", "opencode", "antigravity"]);
  assert.equal(getAdapter("CODEX")?.runtime, "codex");
  assert.equal(getAdapter("Claude")?.runtime, "claude");
  assert.equal(getAdapter("OpenCode")?.runtime, "opencode");
  assert.equal(getAdapter("Antigravity")?.runtime, "antigravity");
  assert.match(agentUsage(), /registered runtimes: codex, claude, opencode, antigravity/);
});

test("codex adapter builds the same argv as buildCodexArgs", () => {
  const a = getAdapter("codex");
  assert.deepEqual(a.launch("hi", ["--x"]), ["exec", "--x", "hi"]);
  assert.deepEqual(a.resume("hi", ["--x"]), ["exec", "resume", "--last", "--x", "hi"]);
});

test("opencode adapter builds run argv; resume is unsupported without a session id", async () => {
  const a = getAdapter("OpenCode");
  assert.equal(a.runtime, "opencode");
  assert.deepEqual(a.launch("hi", ["--x"]), ["run", "--x", "hi"]);
  const { buildOpencodeArgs, parseOpencodeAgentArgs } = await import("../dist/opencode-agent.js");
  assert.deepEqual(
    buildOpencodeArgs({ mode: "resume", sessionId: "ses_1", prompt: "hi", extraArgs: ["--x"] }),
    ["run", "--session", "ses_1", "--x", "hi"],
  );
  assert.equal(await a.supportsResume("opencode"), false);
  assert.equal(await a.detectTurnEnd(0), "unknown");
  assert.equal(a.recordWakeHandle, undefined);
  const o = parseOpencodeAgentArgs(["--persona", "p", "--opencode", "/x/oc", "--", "-m", "foo"]);
  assert.equal(o.persona, "p");
  assert.equal(o.bin, "/x/oc");
  assert.deepEqual(o.extraArgs, ["-m", "foo"]);
  assert.throws(() => parseOpencodeAgentArgs(["--bogus"]), /unrecognized flag/);
});

test("every adapter's run resolves the exit code under SQUAD_REENTRY_SUPERVISOR=1, and null for a missing binary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-agent-run-"));
  const shim = join(dir, "agent");
  writeFileSync(shim, '#!/bin/sh\nprintf %s "$SQUAD_REENTRY_SUPERVISOR" > "$0.env"\nexit 3\n');
  chmodSync(shim, 0o755);
  const missing = join(dir, "no-such-agent");
  const lines = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = () => true;
  process.stderr.write = (chunk) => {
    const text = String(chunk);
    // Node 22 emits an ExperimentalWarning (and a --trace-warnings hint) the first time
    // node:sqlite loads; that is runtime noise, not adapter output.
    if (!/ExperimentalWarning|--trace-warnings/.test(text)) lines.push(text);
    return true;
  };
  try {
    for (const runtime of registeredRuntimes()) {
      const label = runtime === "codex" ? "squad codex-reentry" : `squad agent ${runtime}`;
      const adapter = getAdapter(runtime);
      assert.equal(await adapter.run(shim, []), 3, runtime);
      assert.equal(readFileSync(`${shim}.env`, "utf8"), "1", runtime);
      const seen = [];
      assert.equal(await adapter.run(missing, [], (err) => seen.push(err.code)), null, runtime);
      assert.deepEqual(seen, ["ENOENT"], runtime);
      assert.deepEqual(lines.splice(0), [`${label}: failed to launch ${missing}: spawn ${missing} ENOENT\n`], runtime);
    }
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("squad agent with no runtime exits 1 and lists runtimes", () => {
  const r = run(["agent"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /registered runtimes: codex, claude, opencode, antigravity/);
});

test("squad agent with an unregistered runtime exits 1 without launching", () => {
  const r = run(["agent", "gemini"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no adapter for runtime 'gemini'/);
});

test("squad agent --help and agent codex --help print usage; alias help matches", () => {
  assert.equal(run(["agent", "--help"]).status, 0);
  const a = run(["agent", "codex", "--help"]);
  const b = run(["codex-reentry", "--help"]);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout);
  assert.match(a.stdout, /usage: squad codex-reentry/);
});

// runAgent's supervisor waits out the minimum run interval and then a failure
// backoff window in real time (it builds its own clock), so this drives the real
// `squad agent codex` path in a child and kills it once the failure window is
// persisted -- everything the assertions need is on disk by then.
test("missing binary: 'not woken' lands in the room and the run counts as a backoff failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-agent-enoent-"));
  const bin = join(dir, "no-such-codex");
  const persona = "enoent-agent";
  const stateFile = join(dir, "reentry", `${persona}.json`);
  const readState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null);
  const child = spawn(
    process.execPath,
    [entry, "agent", "codex", "--persona", persona, "--codex", bin, "--no-resume", "--ttl-minutes", "60"],
    { cwd: root, env: { ...process.env, SQUAD_DIR: dir, SQUAD_PERSONA: persona }, stdio: "ignore" },
  );
  try {
    const deadline = Date.now() + 60_000;
    let state = null;
    while (Date.now() < deadline) {
      state = readState();
      if (state?.windowKind === "failure") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(state?.windowKind, "failure", `no failure backoff window persisted: ${JSON.stringify(state)}`);
    // Backoff window, not the minimum run interval: the null exit code is a crash.
    assert.ok(Date.parse(state.nextFireAt) > Date.now(), JSON.stringify(state));

    const prev = process.env.SQUAD_DIR;
    process.env.SQUAD_DIR = dir;
    const db = openDb();
    try {
      const bodies = new Squad(db, "observer").read(50).filter((m) => m.kind === "system").map((m) => m.body);
      assert.ok(
        bodies.includes(`not woken: ${persona} -- ${bin} not found`),
        `missing 'not woken' line in: ${JSON.stringify(bodies)}`,
      );
      assert.ok(bodies.some((b) => /not a clean park/.test(b)), JSON.stringify(bodies));
    } finally {
      db.close();
      if (prev === undefined) delete process.env.SQUAD_DIR;
      else process.env.SQUAD_DIR = prev;
    }
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode missing binary: 'not woken' lands in the room and the run counts as a backoff failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-agent-oc-enoent-"));
  const bin = join(dir, "no-such-opencode");
  const persona = "enoent-opencode";
  const stateFile = join(dir, "reentry", `${persona}.json`);
  const readState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null);
  const child = spawn(
    process.execPath,
    [entry, "agent", "opencode", "--persona", persona, "--opencode", bin, "--no-resume", "--ttl-minutes", "60"],
    { cwd: root, env: { ...process.env, SQUAD_DIR: dir, SQUAD_PERSONA: persona }, stdio: "ignore" },
  );
  try {
    const deadline = Date.now() + 60_000;
    let state = null;
    while (Date.now() < deadline) {
      state = readState();
      if (state?.windowKind === "failure") break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(state?.windowKind, "failure", `no failure backoff window persisted: ${JSON.stringify(state)}`);
    // Backoff window, not the minimum run interval: the null exit code is a crash.
    assert.ok(Date.parse(state.nextFireAt) > Date.now(), JSON.stringify(state));

    const prev = process.env.SQUAD_DIR;
    process.env.SQUAD_DIR = dir;
    const db = openDb();
    try {
      const bodies = new Squad(db, "observer").read(50).filter((m) => m.kind === "system").map((m) => m.body);
      assert.ok(
        bodies.includes(`not woken: ${persona} -- ${bin} not found`),
        `missing 'not woken' line in: ${JSON.stringify(bodies)}`,
      );
      assert.ok(bodies.some((b) => /not a clean park/.test(b)), JSON.stringify(bodies));
    } finally {
      db.close();
      if (prev === undefined) delete process.env.SQUAD_DIR;
      else process.env.SQUAD_DIR = prev;
    }
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("codex-reentry prints a deprecation note on stderr only; agent codex does not", () => {
  const legacy = run(["codex-reentry", "--help"]);
  const modern = run(["agent", "codex", "--help"]);
  assert.equal(legacy.status, 0);
  assert.match(legacy.stderr, /deprecated.*squad agent codex/);
  assert.equal(legacy.stdout, modern.stdout);
  assert.doesNotMatch(modern.stderr, /deprecated/);
});

test("inspectAgentAdapters reports binary and re-entry state per registered runtime", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { inspectAgentAdapters, formatAgentAdapterLines, binResolves } = await import("../dist/agent-doctor.js");
  const dir = mkdtempSync(join(tmpdir(), "squad-agent-doctor-"));
  try {
    const none = inspectAgentAdapters(dir, "/nonexistent-path");
    assert.deepEqual(none.map((a) => a.runtime), registeredRuntimes());
    assert.equal(none.find((a) => a.runtime === "antigravity")?.bin, "agy");
    assert.ok(none.every((a) => !a.binFound && !a.stateExists));
    mkdirSync(join(dir, "reentry"), { recursive: true });
    writeFileSync(join(dir, "reentry", "codex.json"), "{}");
    const some = inspectAgentAdapters(dir, "/nonexistent-path");
    assert.equal(some.find((a) => a.runtime === "codex").stateExists, true);
    assert.match(formatAgentAdapterLines(some).join("\n"), /codex: binary 'codex' not found; re-entry state .* present/);
    assert.equal(binResolves("node", dirname(process.execPath)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("squad doctor lists agent adapters without failing", () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-doctor-agents-"));
  try {
    const res = spawnSync(process.execPath, [entry, "doctor"], {
      encoding: "utf8", cwd: root, env: { ...process.env, SQUAD_DIR: dir },
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /agent adapters/);
    for (const r of ["codex", "claude", "opencode", "antigravity"]) {
      assert.match(res.stdout, new RegExp(`  ${r}: binary`));
    }
    assert.match(res.stdout, /  antigravity: binary 'agy'/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyAdapterRun prefers single-pass classifyRun on codex and falls back otherwise", async () => {
  const codex = getAdapter("codex");
  assert.equal(typeof codex?.classifyRun, "function");

  const calls = [];
  const outcome = await classifyAdapterRun(
    {
      classifyRun: async (persona, startedAtMs) => {
        calls.push(["classifyRun", persona, startedAtMs]);
        return "task_complete";
      },
      recordWakeHandle: () => {
        calls.push(["recordWakeHandle"]);
      },
      detectTurnEnd: async () => {
        calls.push(["detectTurnEnd"]);
        return "error";
      },
    },
    "p1",
    1234,
  );
  assert.equal(outcome, "task_complete");
  assert.deepEqual(calls, [["classifyRun", "p1", 1234]]);

  const fallbackCalls = [];
  const fallbackOutcome = await classifyAdapterRun(
    {
      recordWakeHandle: (persona, startedAtMs) => {
        fallbackCalls.push(["recordWakeHandle", persona, startedAtMs]);
      },
      detectTurnEnd: async (startedAtMs) => {
        fallbackCalls.push(["detectTurnEnd", startedAtMs]);
        return "unknown";
      },
    },
    "p2",
    5678,
  );
  assert.equal(fallbackOutcome, "unknown");
  assert.deepEqual(fallbackCalls, [
    ["recordWakeHandle", "p2", 5678],
    ["detectTurnEnd", 5678],
  ]);
});
