import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "dist", "index.js");
const agy = await import("../dist/antigravity-agent.js");
const { getAdapter } = await import("../dist/agent.js");
const { openDb } = await import("../dist/db.js");
const { getWakeHandle } = await import("../dist/wake-handles.js");
const { isCleanPark } = await import("../dist/codex-reentry.js");

const CID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ok = JSON.stringify({
  conversation_id: CID,
  status: "SUCCESS",
  response: "parked",
  error: null,
});
const errStatus = JSON.stringify({
  conversation_id: CID,
  status: "ERROR",
  error: "quota exceeded",
});

test("squad agent antigravity --help prints usage", () => {
  const r = spawnSync(process.execPath, [entry, "agent", "antigravity", "--help"], {
    encoding: "utf8",
    cwd: root,
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /usage: squad agent antigravity/);
});

test("parseAntigravityArgs defaults persona to antigravity and bin to agy; env and flags override", () => {
  const keys = ["SQUAD_PERSONA", "SQUAD_ANTIGRAVITY_BIN"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    const defaults = agy.parseAntigravityArgs([]);
    assert.equal(defaults.persona, "antigravity");
    assert.equal(defaults.bin, "agy");
    assert.equal(defaults.allowResume, true);
    assert.deepEqual(defaults.extraArgs, []);

    process.env.SQUAD_PERSONA = "env-persona";
    process.env.SQUAD_ANTIGRAVITY_BIN = "/env/agy";
    const fromEnv = agy.parseAntigravityArgs([]);
    assert.equal(fromEnv.persona, "env-persona");
    assert.equal(fromEnv.bin, "/env/agy");

    const fromFlags = agy.parseAntigravityArgs([
      "--persona",
      "flag-persona",
      "--agy",
      "/flag/agy",
      "--prompt",
      "custom",
      "--ttl-minutes",
      "15",
      "--max-attempts",
      "4",
      "--no-resume",
      "--",
      "--model",
      "gemini",
    ]);
    assert.equal(fromFlags.persona, "flag-persona");
    assert.equal(fromFlags.bin, "/flag/agy");
    assert.equal(fromFlags.prompt, "custom");
    assert.equal(fromFlags.ttlMinutes, 15);
    assert.equal(fromFlags.maxAttempts, 4);
    assert.equal(fromFlags.allowResume, false);
    assert.deepEqual(fromFlags.extraArgs, ["--model", "gemini"]);

    assert.throws(() => agy.parseAntigravityArgs(["--bogus"]), /unrecognized flag '--bogus'/);
    assert.throws(() => agy.parseAntigravityArgs(["--agy"]), /--agy needs a value/);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("antigravityJoinPrompt names the persona and skill join instructions", () => {
  const prompt = agy.antigravityJoinPrompt("agy-worker");
  assert.match(prompt, /agy-worker/);
  assert.match(prompt, /\.agents\/skills\/squad\/SKILL\.md/);
  assert.match(prompt, /references\/join\.md/);
});

test("fresh and resume argv", () => {
  assert.deepEqual(agy.buildAntigravityArgs({ mode: "fresh", prompt: "hi", extraArgs: ["--x"] }), [
    "-p",
    "hi",
    "--output-format",
    "json",
    "--x",
  ]);
  assert.deepEqual(
    agy.buildAntigravityArgs({ mode: "resume", prompt: "hi", conversationId: CID, extraArgs: ["--x"] }),
    ["--conversation", CID, "-p", "hi", "--output-format", "json", "--x"],
  );
  // No recorded id: never resume a guessed conversation; fall back to a fresh launch.
  assert.deepEqual(agy.buildAntigravityArgs({ mode: "resume", prompt: "hi", conversationId: null }), [
    "-p",
    "hi",
    "--output-format",
    "json",
  ]);
  assert.deepEqual(agy.buildAntigravityArgs({ mode: "resume", prompt: "hi", conversationId: "   " }), [
    "-p",
    "hi",
    "--output-format",
    "json",
  ]);
});

test("parseAntigravityResult maps envelopes onto outcomes and reads conversation_id", () => {
  assert.deepEqual(agy.parseAntigravityResult(ok), {
    outcome: "task_complete",
    conversationId: CID,
  });
  assert.deepEqual(agy.parseAntigravityResult(`banner noise\n{"event":"step"}\n${ok}\n`), {
    outcome: "task_complete",
    conversationId: CID,
  });
  assert.deepEqual(agy.parseAntigravityResult(errStatus), {
    outcome: "error",
    conversationId: CID,
  });
  assert.equal(
    agy.parseAntigravityResult(JSON.stringify({ conversation_id: CID, is_error: true })).outcome,
    "error",
  );
  assert.equal(
    agy.parseAntigravityResult(JSON.stringify({ conversation_id: CID, error: "boom" })).outcome,
    "error",
  );
  assert.deepEqual(
    agy.parseAntigravityResult(JSON.stringify({ conversation_id: CID, status: "CANCELLED" })),
    { outcome: "unknown", conversationId: CID },
  );
  assert.deepEqual(agy.parseAntigravityResult('{"type":"other"}'), {
    outcome: "unknown",
    conversationId: null,
  });
  assert.deepEqual(agy.parseAntigravityResult("not json"), {
    outcome: "missing",
    conversationId: null,
  });
  assert.deepEqual(agy.parseAntigravityResult("[1, 2]"), {
    outcome: "missing",
    conversationId: null,
  });
  assert.deepEqual(agy.parseAntigravityResult(""), {
    outcome: "missing",
    conversationId: null,
  });
  assert.equal(isCleanPark("error", 0), false);
  assert.equal(isCleanPark("task_complete", 0), true);
});

test("adapter: run captures conversation_id, records wake handle, and resumes with --conversation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-antigravity-"));
  const prevDir = process.env.SQUAD_DIR;
  process.env.SQUAD_DIR = dir;
  const shim = join(dir, "agy");
  const noResumeShim = join(dir, "agy-old");
  const stdoutHelpShim = join(dir, "agy-stdout-help");
  const out = join(dir, "out.json");
  // Like agy 1.5.18, the shim writes its --help text to stderr (#504).
  writeFileSync(
    shim,
    `#!/bin/sh\nif [ "$1" = "--help" ]; then echo "  --conversation <id>  Resume conversation" >&2; exit 0; fi\ncat "${out}"\n`,
  );
  chmodSync(shim, 0o755);
  writeFileSync(noResumeShim, '#!/bin/sh\necho "usage: agy -p <prompt>"\nexit 0\n');
  chmodSync(noResumeShim, 0o755);
  writeFileSync(stdoutHelpShim, '#!/bin/sh\necho "  --conversation <id>  Resume conversation"\n');
  chmodSync(stdoutHelpShim, 0o755);

  const adapter = getAdapter("antigravity");
  const silence = process.stdout.write.bind(process.stdout);
  const runAndClassify = async (output) => {
    writeFileSync(out, output);
    process.stdout.write = () => true;
    const code = await adapter.run(shim, adapter.launch("p", []));
    process.stdout.write = silence;
    assert.equal(code, 0);
    return adapter.classifyRun("persona-g", Date.now());
  };
  const db = openDb();
  try {
    assert.equal(await adapter.supportsResume(shim), true);
    assert.equal(await adapter.supportsResume(stdoutHelpShim), true);
    assert.equal(await adapter.supportsResume(noResumeShim), false);
    assert.equal(await adapter.supportsResume(join(dir, "missing")), false);

    // Unreadable output: nothing recorded, resume degrades to fresh.
    agy.resetAntigravityAdapterState();
    assert.equal(await runAndClassify("garbage"), "missing");
    assert.equal(adapter.resume("again", [])[0], "-p");
    assert.equal(getWakeHandle(db, "persona-g"), null);

    assert.equal(await runAndClassify(ok), "task_complete");
    const h = getWakeHandle(db, "persona-g");
    assert.equal(h?.runtime, "antigravity");
    assert.equal(h?.session_ref, CID);
    assert.deepEqual(adapter.resume("again", []).slice(0, 4), ["--conversation", CID, "-p", "again"]);

    const nextId = "99999999-2222-3333-4444-555555555555";
    const failure = { ...JSON.parse(errStatus), conversation_id: nextId };
    assert.equal(await runAndClassify(JSON.stringify(failure)), "error");
    assert.equal(getWakeHandle(db, "persona-g")?.session_ref, nextId);

    // A subsequent run without an ID leaves the last usable resume target in place.
    assert.equal(await runAndClassify("garbage"), "missing");
    assert.equal(getWakeHandle(db, "persona-g")?.session_ref, nextId);
    assert.deepEqual(adapter.resume("again", []).slice(0, 2), ["--conversation", nextId]);
  } finally {
    db.close();
    process.stdout.write = silence;
    if (prevDir === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
