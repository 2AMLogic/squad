import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";

const { openDb } = await import("../dist/db.js");
const { Squad } = await import("../dist/core.js");
const wh = await import("../dist/wake-handles.js");
const { loadState, withPersonaLock, LOCK_STALE_MS } = await import("../dist/reentry-state.js");
const { resetOnQuietGap, initialState } = await import("../dist/reentry.js");
const { wakeOnce, parseWakerArgs, WAKER_SENDER } = await import("../dist/waker.js");

const T0 = Date.parse("2026-01-01T00:00:00Z");

function setup(fn, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "squad-waker-"));
  process.env.SQUAD_DIR = dir;
  const db = openDb();
  const clock = { t: T0 };
  const spawns = [];
  const deps = {
    squadDir: dir,
    now: () => clock.t,
    spawn: async (argv, opts) => { spawns.push({ argv, opts }); return { pid: null }; },
    alive: () => false,
    cooldownMs: 10 * 60_000,
    ttlMinutes: 240,
    maxAttempts: 48,
    rand: () => 0.5,
    roomLabel: "room",
    env: {}, // no SQUAD_*_BIN overrides inherited from the host
    ...over,
  };
  // "bob" has a handle and has left; "alice" is the sender.
  const alice = new Squad(db, "alice", { sessionId: "alice-s" });
  const bob = new Squad(db, "bob", { sessionId: "bob-s" });
  bob.join?.();
  bob.leave();
  wh.upsertWakeHandle(db, { persona: "bob", runtime: "claude", sessionRef: "sess-bob", cwd: "/w" });
  const lines = () => db.prepare("SELECT body FROM messages WHERE sender = ? ORDER BY id").all(WAKER_SENDER).map((r) => r.body);
  return Promise.resolve(fn({ db, dir, deps, clock, spawns, alice, bob, lines })).finally(() => {
    db.close();
    delete process.env.SQUAD_DIR;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("parseWakerArgs", () => {
  assert.deepEqual(parseWakerArgs([]), { mode: "once" });
  assert.deepEqual(parseWakerArgs(["--follow", "--interval", "2"]), { mode: "follow", intervalMs: 2000 });
  assert.equal(parseWakerArgs(["status"]).mode, "status");
  assert.throws(() => parseWakerArgs(["--bogus"]), /usage: squad waker/);
});

test("directed @mention wakes a departed persona once, with argv and a room line", () =>
  setup(async ({ db, deps, alice, spawns, lines }) => {
    alice.send("hey @bob please look");
    const r = await wakeOnce(db, deps);
    assert.equal(r.outcomes[0].result, "woke");
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].argv.slice(0, 4), ["claude", "--resume", "sess-bob", "-p"]);
    assert.match(spawns[0].argv[4], /1 directed message in room; run `squad wait` to read them.*\/squad:wait/);
    assert.match(lines()[0], /^woke bob for @mention #\d+$/);
    // Same messages are not woken for again.
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
  }));

test("undirected chatter never wakes anyone", () =>
  setup(async ({ db, deps, alice, spawns, lines }) => {
    alice.send("just chatting, no mentions");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 0);
    assert.deepEqual(lines(), []);
  }));

test("a persona with a live session is never woken (no second instance)", () =>
  setup(async ({ db, deps, alice, spawns, bob }) => {
    alice.send("@bob ping");
    bob.check({ peek: true }); // touches: bob is live again
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 0);
  }));

test("an in-flight wake blocks a second one", () =>
  setup(async ({ db, deps, alice, spawns, clock }) => {
    deps.spawn = async (argv, opts) => { spawns.push({ argv, opts }); return { pid: 4242 }; };
    deps.alive = (pid) => pid === 4242;
    alice.send("@bob one");
    await wakeOnce(db, deps);
    clock.t += 3_600_000;
    alice.send("@bob two");
    const r = await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
    assert.equal(r.outcomes[0].reason, "a wake is already in flight");
  }));

const HOUR = 3_600_000;
const wakerState = (dir) => loadState(dir, "bob", new Date(T0).toISOString(), "waker");

for (const [label, open] of [
  ["pending", () => {}],
  ["claimed", (bob, id) => bob.reviewClaim(id)],
]) {
  test(`handled work stays handled across quiet-gap TTL resets (${label} review)`, () =>
    setup(async ({ db, dir, deps, clock, alice, spawns }) => {
      alice.send("@bob one");
      const { id } = alice.reviewOpen("bob", "look at x", { ttlSeconds: 7 * 24 * 3600 });
      const reviewer = new Squad(db, "bob", { sessionId: "bob-r" });
      open(reviewer, id);
      reviewer.leave();
      assert.equal(db.prepare("SELECT status FROM review_requests WHERE id = ?").get(id).status, label);
      await wakeOnce(db, deps);
      assert.equal(spawns.length, 1);
      const first = wakerState(dir);

      // At the TTL boundary and well beyond, nothing new means no wake.
      for (const t of [T0 + 4 * HOUR, T0 + 4 * HOUR + 1, T0 + 40 * HOUR]) {
        clock.t = t;
        await wakeOnce(db, deps);
        assert.equal(spawns.length, 1);
      }

      // A newer message alone wakes once, on a fresh cycle.
      const oneShot = { ...deps, maxAttempts: 1 };
      alice.send("@bob two");
      await wakeOnce(db, oneShot);
      await wakeOnce(db, oneShot);
      assert.equal(spawns.length, 2);
      let state = wakerState(dir);
      assert.equal(state.totalFired, 1);
      assert.equal(state.firstArmedAt, new Date(clock.t).toISOString());
      assert.ok(state.wokenThrough > first.wokenThrough);
      assert.equal(state.wokenReview, id);

      // So does a newer review alone, after another quiet gap.
      clock.t += 5 * HOUR;
      const next = alice.reviewOpen("bob", "look at y");
      const through = state.wokenThrough;
      await wakeOnce(db, oneShot);
      await wakeOnce(db, oneShot);
      assert.equal(spawns.length, 3);
      state = wakerState(dir);
      assert.equal(state.totalFired, 1);
      assert.equal(state.firstArmedAt, new Date(clock.t).toISOString());
      assert.equal(state.wokenThrough, through);
      assert.equal(state.wokenReview, next.id);
    }));
}

/** Run `fn` with the default PID probe seeing `code` (or success) from signal zero. */
async function withSignalZero(code, fn) {
  const real = process.kill;
  process.kill = (pid, signal) => {
    if (signal !== 0) return real.call(process, pid, signal);
    if (code) throw Object.assign(new Error(code), { code });
    return true;
  };
  try {
    await fn();
  } finally {
    process.kill = real;
  }
}

for (const [code, spawned] of [["EPERM", 2], ["ESRCH", 2], [null, 1]]) {
  test(`default PID probe: signal zero ${code ?? "succeeding"} leaves ${spawned} spawn(s)`, () =>
    setup(async ({ db, deps, clock, alice, spawns }) => {
      delete deps.alive;
      deps.spawn = async (argv) => { spawns.push(argv); return { pid: 4242 }; };
      alice.send("@bob one");
      await wakeOnce(db, deps);
      clock.t += 11 * 60_000; // past cooldown, inside the TTL
      alice.send("@bob two");
      await withSignalZero(code, () => wakeOnce(db, deps));
      assert.equal(spawns.length, spawned);
    }));
}

test("a wake seen live is complete: its reused PID does not block new work", () =>
  setup(async ({ db, dir, deps, clock, alice, bob, spawns }) => {
    deps.spawn = async (argv) => { spawns.push(argv); return { pid: 4242 }; };
    deps.alive = () => true; // the number belongs to some running process throughout
    alice.send("@bob one");
    await wakeOnce(db, deps);
    clock.t += 60_000;
    bob.check(); // the woken session joins and reads
    db.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ? WHERE session_id = 'bob-s'")
      .run(new Date(clock.t).toISOString(), new Date(clock.t + 30 * 60_000).toISOString());
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1); // live-session exclusion
    assert.equal(wakerState(dir).wakePid, null);
    clock.t += 31 * 60_000; // the session goes stale
    alice.send("@bob two");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 2);
  }));

test("a session that turns live while the waker holds the lock also completes the wake", () =>
  setup(async ({ db, dir, deps, clock, alice, spawns }) => {
    deps.spawn = async (argv) => { spawns.push(argv); return { pid: 4242 }; };
    alice.send("@bob one");
    await wakeOnce(db, deps);
    clock.t += 11 * 60_000;
    alice.send("@bob two");
    let flipped = false;
    const now = () => {
      // bob.lock exists only inside the waker's critical section for bob.
      if (!flipped && existsSync(join(dir, "waker", "bob.lock"))) {
        flipped = true;
        db.prepare("UPDATE sessions SET left_ts = NULL, last_seen = ?, lease_expires_at = ? WHERE session_id = 'bob-s'")
          .run(new Date(clock.t).toISOString(), new Date(clock.t + 30 * 60_000).toISOString());
      }
      return clock.t;
    };
    await wakeOnce(db, { ...deps, now });
    assert.ok(flipped, "the session went live under the lock, not before it");
    assert.equal(spawns.length, 1);
    assert.equal(wakerState(dir).wakePid, null);
  }));

test("a pid is retired only under the persona lock, never past a held one", () =>
  setup(async ({ db, dir, deps, clock, alice, bob, spawns }) => {
    deps.spawn = async (argv) => { spawns.push(argv); return { pid: 4242 }; };
    alice.send("@bob one");
    await wakeOnce(db, deps);
    bob.check(); // live from here on
    db.prepare("UPDATE sessions SET last_seen = ?, lease_expires_at = ? WHERE session_id = 'bob-s'")
      .run(new Date(clock.t).toISOString(), new Date(clock.t + 30 * 60_000).toISOString());
    const lock = join(dir, "waker", "bob.lock");
    writeFileSync(lock, String(Date.now())); // another waker holds it
    await wakeOnce(db, deps);
    assert.equal(wakerState(dir).wakePid, 4242);
    rmSync(lock);
    await wakeOnce(db, deps);
    assert.equal(wakerState(dir).wakePid, null);
    assert.equal(spawns.length, 1);
  }));

test("cooldown holds a second wake; elapses afterwards", () =>
  setup(async ({ db, deps, alice, spawns, clock, lines }) => {
    alice.send("@bob one");
    await wakeOnce(db, deps);
    clock.t += 60_000;
    alice.send("@bob two");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
    assert.match(lines().at(-1), /not woken: bob -- cooldown/);
    clock.t += 11 * 60_000;
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 2);
  }));

test("repeated identical skips are posted once", () =>
  setup(async ({ db, deps, alice, spawns, clock, lines }) => {
    wh.setNoWake(db, "bob", true);
    alice.send("@bob one");
    await wakeOnce(db, deps);
    clock.t += 1000;
    await wakeOnce(db, deps);
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 0);
    assert.deepEqual(lines(), ["not woken: bob -- persona opted out"]);
  }));

test("no handle is skipped with a reason", () =>
  setup(async ({ db, deps, alice, spawns, lines }) => {
    wh.clearWakeHandle(db, "bob");
    alice.send("@bob one");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 0);
    assert.deepEqual(lines(), ["not woken: bob -- no wake handle recorded"]);
  }));

test("a handle from another host is skipped", () =>
  setup(async ({ db, deps, alice, spawns, lines }) => {
    wh.upsertWakeHandle(db, { persona: "bob", runtime: "claude", sessionRef: "s", host: "elsewhere" });
    alice.send("@bob one");
    await wakeOnce(db, { ...deps, host: hostname() });
    assert.equal(spawns.length, 0);
    assert.match(lines()[0], /another host/);
  }));

test("operator stop files (room-wide and per-persona) block wakes", () =>
  setup(async ({ db, deps, dir, alice, spawns, clock, lines }) => {
    alice.send("@bob one");
    writeFileSync(join(dir, "reentry-stop"), "");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 0);
    assert.match(lines()[0], /operator stop/);
    rmSync(join(dir, "reentry-stop"));
    mkdirSync(join(dir, "reentry"), { recursive: true });
    writeFileSync(join(dir, "reentry", "bob.stop"), "");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 0);
    rmSync(join(dir, "reentry", "bob.stop"));
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
  }));

test("stop file appearing mid-poll is honoured for later personas", () =>
  setup(async ({ db, deps, dir, alice, spawns }) => {
    new Squad(db, "zed", { sessionId: "zed-s" }).leave();
    wh.upsertWakeHandle(db, { persona: "zed", runtime: "codex", sessionRef: "zs", cwd: "/z" });
    alice.send("@bob @zed go");
    deps.spawn = async (argv) => {
      spawns.push(argv);
      writeFileSync(join(dir, "reentry-stop"), "");
      return { pid: null };
    };
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1); // bob woke, zed was stopped
  }));

test("TTL and attempt cap stop wakes", () =>
  setup(async ({ db, deps, alice, spawns, clock, lines }) => {
    alice.send("@bob one");
    await wakeOnce(db, { ...deps, maxAttempts: 1 });
    clock.t += 11 * 60_000;
    alice.send("@bob two");
    await wakeOnce(db, { ...deps, maxAttempts: 1 });
    assert.equal(spawns.length, 1);
    assert.match(lines().at(-1), /attempt cap of 1 reached/);
  }));

test("TTL exceeded across a continuous wake chain stops wakes", () =>
  setup(async ({ db, deps, alice, spawns, clock, lines }) => {
    const d = { ...deps, ttlMinutes: 30, cooldownMs: 60_000 };
    for (let i = 0; i < 3; i++) {
      alice.send(`@bob n${i}`);
      await wakeOnce(db, d);
      clock.t += 16 * 60_000;
    }
    assert.equal(spawns.length, 2);
    assert.match(lines().at(-1), /TTL of 30m exceeded/);
  }));

test("spawn failure backs off, posts once, and does not start a cooldown", () =>
  setup(async ({ db, deps, alice, spawns, clock, lines }) => {
    let fail = true;
    deps.spawn = async (argv) => {
      spawns.push(argv);
      if (fail) throw new Error("ENOENT claude");
      return { pid: null };
    };
    alice.send("@bob one");
    const r1 = await wakeOnce(db, deps);
    assert.equal(r1.outcomes[0].result, "failed");
    const r2 = await wakeOnce(db, deps); // still inside backoff
    assert.equal(r2.outcomes[0].reason, "backing off after a failed wake");
    assert.equal(spawns.length, 1);
    fail = false;
    clock.t += 60_000;
    const r3 = await wakeOnce(db, deps);
    assert.equal(r3.outcomes[0].result, "woke");
    assert.equal(lines().filter((l) => /wake failed/.test(l)).length, 1);
  }));

/** Give bob an antigravity handle in place of the claude one `setup` records. */
const useAntigravity = (db) =>
  wh.upsertWakeHandle(db, { persona: "bob", runtime: "antigravity", sessionRef: "conv-bob", cwd: "/w" });

test("antigravity handle: a directed @mention resumes the conversation with agy", () =>
  setup(async ({ db, deps, alice, spawns, lines }) => {
    useAntigravity(db);
    alice.send("hey @bob please look");
    const r = await wakeOnce(db, deps);
    assert.equal(r.outcomes[0].result, "woke");
    assert.equal(spawns.length, 1);
    const { argv, opts } = spawns[0];
    assert.deepEqual(argv.slice(0, 4), ["agy", "--conversation", "conv-bob", "-p"]);
    assert.equal(argv.length, 5);
    assert.match(argv[4], /1 directed message in room/);
    assert.equal(opts.cwd, "/w");
    assert.equal(opts.env.SQUAD_PERSONA, "bob");
    assert.match(lines()[0], /^woke bob for @mention #\d+$/);
  }));

test("antigravity handle: a pending review request resumes the conversation with agy", () =>
  setup(async ({ db, deps, alice, spawns, lines }) => {
    useAntigravity(db);
    alice.reviewOpen("bob", "look at x");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].argv.slice(0, 4), ["agy", "--conversation", "conv-bob", "-p"]);
    assert.equal(spawns[0].argv.length, 5);
    assert.match(lines()[0], /woke bob for review request #1/);
  }));

test("antigravity handle: a rejected spawn records a failure and backs off", () =>
  setup(async ({ db, dir, deps, alice, spawns, lines }) => {
    useAntigravity(db);
    deps.spawn = async (argv) => {
      spawns.push(argv);
      throw new Error("spawn agy ENOENT");
    };
    alice.send("@bob one");
    const r1 = await wakeOnce(db, deps);
    assert.equal(r1.outcomes[0].result, "failed");
    const state = loadState(dir, "bob", new Date(T0).toISOString(), "waker");
    assert.equal(state.failing, true);
    assert.equal(state.lastError, "spawn agy ENOENT");
    const r2 = await wakeOnce(db, deps);
    assert.equal(r2.outcomes[0].reason, "backing off after a failed wake");
    assert.equal(spawns.length, 1);
    assert.equal(lines()[0], "not woken: bob -- wake failed: spawn agy ENOENT");
  }));

for (const [runtime, binEnv, defaultBin] of [
  ["codex", "SQUAD_CODEX_BIN", "codex"],
  ["claude", "SQUAD_CLAUDE_BIN", "claude"],
  ["opencode", "SQUAD_OPENCODE_BIN", "opencode"],
  ["antigravity", "SQUAD_ANTIGRAVITY_BIN", "agy"],
]) {
  for (const [label, env, expected] of [
    ["set", { [binEnv]: `/opt/${runtime}/bin` }, `/opt/${runtime}/bin`],
    ["empty", { [binEnv]: "" }, defaultBin],
    ["unset", {}, defaultBin],
  ]) {
    test(`wakeOnce launches the ${runtime} binary with ${binEnv} ${label}`, () =>
      setup(async ({ db, deps, alice, spawns }) => {
        wh.upsertWakeHandle(db, { persona: "bob", runtime, sessionRef: "ref-bob", cwd: "/w" });
        alice.send("@bob one");
        await wakeOnce(db, { ...deps, env });
        assert.equal(spawns.length, 1);
        assert.equal(spawns[0].argv[0], expected);
      }));
  }
}

test("wakeOnce reads SQUAD_<RUNTIME>_BIN from process.env when no env is injected", () =>
  setup(async ({ db, deps, alice, spawns }) => {
    const prior = process.env.SQUAD_CLAUDE_BIN;
    process.env.SQUAD_CLAUDE_BIN = "/from/process/claude";
    try {
      alice.send("@bob one");
      await wakeOnce(db, { ...deps, env: undefined });
      assert.equal(spawns[0].argv[0], "/from/process/claude");
    } finally {
      if (prior === undefined) delete process.env.SQUAD_CLAUDE_BIN;
      else process.env.SQUAD_CLAUDE_BIN = prior;
    }
  }));

test("a pending review request is directed work; replies to a departed requester's review count", () =>
  setup(async ({ db, deps, alice, bob, spawns, lines }) => {
    alice.reviewOpen?.("bob", "look at x");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
    assert.match(lines()[0], /woke bob for review request #1/);
  }));

test("reply to a review the departed persona filed wakes it", () =>
  setup(async ({ db, deps, alice, bob, spawns, lines }) => {
    new Squad(db, "bob", { sessionId: "bob-s2" }).reviewOpen("alice", "check y");
    new Squad(db, "bob", { sessionId: "bob-s2" }).leave();
    alice.reviewClaim(1);
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
    assert.match(lines()[0], /woke bob for @mention #\d+/);
  }));

test("the waker's own lines never count as directed work", () =>
  setup(async ({ db, deps, alice, spawns }) => {
    alice.send("@bob one");
    await wakeOnce(db, deps); // posts "woke bob for @mention" which contains no @bob, but sender is excluded anyway
    deps.cooldownMs = 0;
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
  }));

test("two wakers polling at once spawn a single instance", () =>
  setup(async ({ db, deps, alice, spawns }) => {
    deps.spawn = async (argv) => {
      spawns.push(argv);
      await new Promise((r) => setTimeout(r, 50));
      return { pid: null };
    };
    alice.send("@bob one");
    await Promise.all([wakeOnce(db, deps), wakeOnce(db, deps)]);
    assert.equal(spawns.length, 1);
  }));

test("loadState (waker subdir) reads a pre-refactor state with no totalFired", () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-legacy-"));
  try {
    mkdirSync(join(dir, "waker"), { recursive: true });
    writeFileSync(
      join(dir, "waker", "p.json"),
      JSON.stringify({ attempt: 3, firstArmedAt: "2026-01-01T00:00:00.000Z", nextFireAt: null, lastFiredAt: null, wokenThrough: 7 }),
    );
    const s = loadState(dir, "p", "2026-02-02T00:00:00.000Z", "waker");
    assert.equal(s.attempt, 3);
    assert.equal(s.totalFired, 3);
    assert.equal(s.wokenThrough, 7);
    assert.equal(loadState(dir, "missing", "2026-02-02T00:00:00.000Z", "waker").firstArmedAt, "2026-02-02T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resetOnQuietGap resets only when the gap is at least the TTL", () => {
  const armed = "2026-01-01T00:00:00.000Z";
  const state = { ...initialState(armed), lastFiredAt: armed };
  const t0 = Date.parse(armed);
  assert.equal(resetOnQuietGap(state, t0 + 59 * 60_000, 60), state);
  const reset = resetOnQuietGap(state, t0 + 60 * 60_000, 60);
  assert.notEqual(reset, state);
  assert.equal(reset.firstArmedAt, new Date(t0 + 60 * 60_000).toISOString());
  assert.equal(resetOnQuietGap(state, t0 + 1e9, 0), state);
  assert.equal(resetOnQuietGap(state, t0 + 1e9, -5), state);
});

test("withPersonaLock is exclusive, releases, and takes over a stale lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-lock-"));
  try {
    const lock = join(dir, "waker", "p.lock");
    let inner = "unset";
    const out = await withPersonaLock(dir, "p", 1, async () => {
      inner = await withPersonaLock(dir, "p", 2, async () => "nested");
      return "outer";
    });
    assert.equal(out, "outer");
    assert.equal(inner, null);
    assert.equal(existsSync(lock), false);
    writeFileSync(lock, "1");
    const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
    (await import("node:fs")).utimesSync(lock, old, old);
    assert.equal(await withPersonaLock(dir, "p", 3, async () => "took"), "took");
    assert.equal(existsSync(lock), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waker --follow stops after the current pass when SIGTERM arrives during it (#486)", () =>
  setup(async ({ dir, alice }) => {
    alice.send("@bob one");
    // A child process, so the real signal cannot reach the test runner. The
    // injected spawner holds the pass open until the signal has been delivered.
    const script = `
      const { runWakerCommand } = await import(${JSON.stringify(new URL("../dist/waker.js", import.meta.url).href)});
      await runWakerCommand({ mode: "follow", intervalMs: 60_000 }, {
        spawn: async () => {
          process.kill(process.pid, "SIGTERM");
          await new Promise((r) => setTimeout(r, 200));
          return { pid: null };
        },
      });
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, SQUAD_DIR: dir },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(res.status, 0, `${res.signal} ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, /waker: woke bob[\s\S]*waker: stopped/);
  }));
