import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withInterruptSignal } from "../dist/signals.js";
import { runCli } from "../dist/cli.js";
import { Squad } from "../dist/core.js";

const SIGNALS = ["SIGINT", "SIGTERM"];
const counts = () => SIGNALS.map((name) => process.listenerCount(name));

/** Deliver a real signal to this process and wait for `signal` to abort. */
async function interrupt(name, signal) {
  const aborted = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not abort the operation`)), 5_000);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
  process.kill(process.pid, name);
  await aborted;
}

for (const [index, name] of SIGNALS.entries()) {
  test(`withInterruptSignal aborts once on ${name} and removes both listeners`, async () => {
    const before = counts();
    const result = await withInterruptSignal(async (signal) => {
      assert.equal(signal.aborted, false);
      assert.deepEqual(counts(), before.map((n) => n + 1));
      await interrupt(name, signal);
      // One-shot: the delivered signal's listener is gone, the other remains.
      assert.deepEqual(counts(), before.map((n, i) => (i === index ? n : n + 1)));
      return "done";
    });
    assert.equal(result, "done");
    assert.deepEqual(counts(), before);
  });
}

test("withInterruptSignal restores listeners after success, rejection and a synchronous throw", async () => {
  const before = counts();
  assert.equal(await withInterruptSignal(async () => 42), 42);
  assert.deepEqual(counts(), before);
  const failure = new Error("boom");
  await assert.rejects(withInterruptSignal(async () => Promise.reject(failure)), (e) => e === failure);
  assert.deepEqual(counts(), before);
  await assert.rejects(
    withInterruptSignal(() => {
      throw failure;
    }),
    (e) => e === failure,
  );
  assert.deepEqual(counts(), before);
});

test("each withInterruptSignal call gets its own signal", async () => {
  let first;
  await withInterruptSignal(async (signal) => {
    first = signal;
    await interrupt("SIGINT", signal);
  });
  await withInterruptSignal(async (signal) => {
    assert.notEqual(signal, first);
    assert.equal(signal.aborted, false);
  });
});

function useRoom(t, env = process.env) {
  const dir = mkdtempSync(join(tmpdir(), "squad-signals-test-"));
  const saved = process.env;
  process.env = { ...env, SQUAD_DIR: dir };
  t.after(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("relay --follow installs both interrupt handlers before announcing startup", async (t) => {
  useRoom(t, { SQUAD_RELAY_ENDPOINT: "http://127.0.0.1:4318/v1/logs" });
  const before = counts();
  const log = t.mock.method(console, "log", () => {});
  log.mock.mockImplementationOnce((line) => {
    assert.match(line, /^relay: following /);
    assert.deepEqual(counts(), before.map((n) => n + 1));
    process.kill(process.pid, "SIGTERM");
  });

  await runCli(["relay", "--follow"]);
  assert.equal(log.mock.calls.at(-1).arguments[0], "relay: stopped (cursor at #0)");
  assert.deepEqual(counts(), before);
});

const COMMANDS = [
  {
    method: "outlinePublish",
    argv: ["outline", "publish", "key", "paper.md", "--build-timeout-ms", "5000"],
    expected: [{ request_key: "key", path: "paper.md", build_timeout_ms: 5000 }],
    result: { attempt: { status: "verified" } },
  },
  {
    method: "nodeReview",
    argv: ["node", "review", "3", '{"verdict":"pass"}', "--build-timeout-ms", "5000"],
    expected: [3, { verdict: "pass" }, { build_timeout_ms: 5000 }],
    result: { id: 3 },
  },
  {
    method: "bank",
    argv: ["bank", "attempt-1", "--build-timeout-ms", "5000"],
    expected: ["attempt-1", { build_timeout_ms: 5000 }],
    result: { status: "verified" },
  },
];

for (const { method, argv, expected, result } of COMMANDS) {
  test(`squad ${argv[0]} passes its arguments and an interruptible signal to ${method}`, async (t) => {
    useRoom(t);
    const log = t.mock.method(console, "log", () => {});
    const before = counts();
    let outcome = "resolve";
    const stub = t.mock.method(Squad.prototype, method, async (...args) => {
      const { signal, ...options } = args.pop();
      assert.deepEqual([...args, options], expected);
      await interrupt("SIGTERM", signal);
      if (outcome === "reject") throw new Error("interrupted");
      return result;
    });

    await runCli(argv);
    assert.equal(log.mock.calls.at(-1).arguments[0], JSON.stringify(result, null, 2));
    assert.deepEqual(counts(), before);

    outcome = "reject";
    await assert.rejects(runCli(argv), /interrupted/);
    assert.equal(stub.mock.callCount(), 2);
    assert.deepEqual(counts(), before);
  });
}
