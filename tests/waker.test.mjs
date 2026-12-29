import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const { openDb } = await import("../dist/db.js");
const { Squad } = await import("../dist/core.js");
const wh = await import("../dist/wake-handles.js");
const { loadState, saveState, withPersonaLock, LOCK_STALE_MS } = await import("../dist/reentry-state.js");
const { resetOnQuietGap, initialState } = await import("../dist/reentry.js");
const { wakeOnce, parseWakerArgs, probeProcess, WAKER_SENDER } = await import("../dist/waker.js");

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
    probeProcess: () => null,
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
    if (db.isOpen) db.close();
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
    deps.probeProcess = (pid) => pid === 4242 ? { start: null } : null;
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
const watermarks = (db) => db.prepare(
  "SELECT message_id, review_id FROM waker_watermarks WHERE persona = 'bob'",
).get();

for (const [label, open] of [
  ["pending", () => {}],
  ["claimed", (bob, id) => bob.reviewClaim(id)],
]) {
  test(`handled work stays handled across quiet-gap TTL resets (${label} review)`, () =>
    setup(async ({ db, dir, deps, clock, alice, spawns }) => {
      alice.send("@bob one");
      // Claiming checks expiry on the real clock; polls use the simulated one, from T0.
      const expiresTs = new Date(Math.max(Date.now(), T0 + 40 * HOUR) + 7 * 24 * HOUR).toISOString();
      const { id } = alice.reviewOpen("bob", "look at x", { expiresTs });
      assert.equal(db.prepare("SELECT expires_ts FROM review_requests WHERE id = ?").get(id).expires_ts, expiresTs);
      const reviewer = new Squad(db, "bob", { sessionId: "bob-r" });
      open(reviewer, id);
      reviewer.leave();
      assert.equal(db.prepare("SELECT status FROM review_requests WHERE id = ?").get(id).status, label);
      await wakeOnce(db, deps);
      assert.equal(spawns.length, 1);
      const first = watermarks(db);
      if (label === "pending") {
        // Recreate a pre-upgrade room whose only watermarks are in the JSON file.
        db.exec("DELETE FROM waker_watermarks");
        saveState(dir, "bob", {
          ...wakerState(dir), roomGeneration: undefined, lastLaunchAt: undefined,
          wokenThrough: first.message_id, wokenReview: first.review_id,
        }, "waker");
      }

      // At the TTL boundary and well beyond, nothing new means no wake.
      for (const t of [T0 + 4 * HOUR, T0 + 4 * HOUR + 1, T0 + 40 * HOUR]) {
        clock.t = t;
        await wakeOnce(db, deps);
        assert.equal(spawns.length, 1);
      }
      assert.deepEqual(watermarks(db), first);
      assert.equal(wakerState(dir).wokenThrough, undefined);
      assert.equal(wakerState(dir).wokenReview, undefined);

      // A newer message alone wakes once, on a fresh cycle.
      const oneShot = { ...deps, maxAttempts: 1 };
      alice.send("@bob two");
      await wakeOnce(db, oneShot);
      await wakeOnce(db, oneShot);
      assert.equal(spawns.length, 2);
      let state = wakerState(dir);
      assert.equal(state.totalFired, 1);
      assert.equal(state.firstArmedAt, new Date(clock.t).toISOString());
      const second = watermarks(db);
      assert.ok(second.message_id > first.message_id);
      assert.equal(second.review_id, id);

      // So does a newer review alone, after another quiet gap.
      clock.t += 5 * HOUR;
      const next = alice.reviewOpen("bob", "look at y");
      await wakeOnce(db, oneShot);
      await wakeOnce(db, oneShot);
      assert.equal(spawns.length, 3);
      state = wakerState(dir);
      assert.equal(state.totalFired, 1);
      assert.equal(state.firstArmedAt, new Date(clock.t).toISOString());
      assert.equal(watermarks(db).message_id, second.message_id);
      assert.equal(watermarks(db).review_id, next.id);
    }));
}

test("an imported room wakes once for overlapping message and review IDs", () =>
  setup(async ({ db, dir, deps, clock, alice, spawns }) => {
    process.env.SQUAD_DIR = join(dir, "source");
    const sourceDb = openDb();
    process.env.SQUAD_DIR = dir;
    const backup = join(dir, "source.sqlite");
    let importedMention, importedReview;
    try {
      const sender = new Squad(sourceDb, "alice", { sessionId: "alice-source" });
      importedMention = sender.send("@bob new room");
      importedReview = sender.reviewOpen("bob", "review the new room");
      await sender.exportRoom(backup);
    } finally {
      sourceDb.close();
    }

    alice.send("background chatter");
    const oldMention = alice.send("@bob old room");
    const oldReview = alice.reviewOpen("bob", "review the old room");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1);
    assert.ok(importedMention.id < oldMention.id);
    assert.equal(importedReview.id, oldReview.id);

    // A refused import keeps the current room's watermarks.
    assert.throws(() => alice.importRoom(backup), /non-empty room/);
    clock.t += 4 * HOUR;
    assert.deepEqual((await wakeOnce(db, deps)).outcomes, []);

    alice.clear();
    alice.importRoom(backup);
    const result = await wakeOnce(db, deps);
    assert.equal(result.outcomes[0].result, "woke");
    assert.match(spawns[1].argv[4], /you have 2 directed messages/);
    assert.equal(watermarks(db).message_id, importedMention.id);
    assert.equal(watermarks(db).review_id, importedReview.id);
    clock.t += 40 * HOUR;
    assert.deepEqual((await wakeOnce(db, deps)).outcomes, []);
    assert.equal(spawns.length, 2);
  }));

for (const legacy of [false, true]) {
  test(`restoring a same-origin checkpoint wakes reused IDs once (${legacy ? "file-only" : "database"} watermarks)`, () =>
    setup(async ({ db, dir, deps, clock, alice, spawns }) => {
      const checkpoint = join(dir, "checkpoint.sqlite");
      if (!legacy) {
        // This work was handled before the checkpoint and remains unread after restore.
        alice.send("@bob already handled");
        alice.reviewOpen("bob", "already handled");
        await wakeOnce(db, deps);
        clock.t += HOUR;
      }
      await alice.exportRoom(checkpoint);
      const oldMention = alice.send("@bob before restore");
      const oldReview = alice.reviewOpen("bob", "before restore");
      assert.equal((await wakeOnce(db, deps)).outcomes[0].result, "woke");
      if (legacy) {
        saveState(dir, "bob", {
          ...wakerState(dir), roomGeneration: undefined, lastLaunchAt: undefined,
          wokenThrough: oldMention.id, wokenReview: oldReview.id,
        }, "waker");
      }
      const beforeRestore = spawns.length;
      db.close();

      // All writers have closed. Restore the checkpoint over the existing inode,
      // leaving the waker's per-persona file in place.
      copyFileSync(checkpoint, join(dir, "squad.db"));
      const restored = openDb();
      try {
        const sender = new Squad(restored, "alice", { sessionId: "alice-s" });
        assert.equal(sender.send("@bob after restore").id, oldMention.id);
        assert.equal(sender.reviewOpen("bob", "after restore").id, oldReview.id);
        // The local launch cooldown still applies after the room rolls back.
        clock.t += 60_000;
        assert.equal((await wakeOnce(restored, deps)).outcomes[0]?.reason, "cooldown");
        clock.t += 4 * HOUR;
        assert.equal((await wakeOnce(restored, deps)).outcomes[0]?.result, "woke");
        assert.match(spawns.at(-1).argv[4], /you have 2 directed messages/);
        clock.t += 40 * HOUR;
        assert.deepEqual((await wakeOnce(restored, deps)).outcomes, []);
        assert.equal(spawns.length, beforeRestore + 1);
      } finally {
        restored.close();
      }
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

for (const [code, spawned] of [["EPERM", 2], ["ESRCH", 2], ["ERR_ACCESS_DENIED", 1], [null, 1]]) {
  test(`default PID probe: signal zero ${code ?? "succeeding"} leaves ${spawned} spawn(s)`, () =>
    setup(async ({ db, deps, clock, alice, spawns }) => {
      delete deps.probeProcess;
      deps.spawn = async (argv) => { spawns.push(argv); return { pid: process.pid }; };
      alice.send("@bob one");
      await wakeOnce(db, deps);
      clock.t += 11 * 60_000; // past cooldown, inside the TTL
      alice.send("@bob two");
      await withSignalZero(code, () => wakeOnce(db, deps));
      assert.equal(spawns.length, spawned);
    }));
}

/** Make bob's session live at `t`, as a client joining would. */
const goLive = (db, t) =>
  db.prepare("UPDATE sessions SET left_ts = NULL, last_seen = ?, lease_expires_at = ? WHERE session_id = 'bob-s'")
    .run(new Date(t).toISOString(), new Date(t + 30 * 60_000).toISOString());

/** A spawn reporting `pid`, and a controllable probe for its current holder. */
function fakeProcess(deps, spawns, pid) {
  const proc = { running: true, start: "launch" };
  deps.spawn = async (argv) => { spawns.push(argv); return { pid }; };
  deps.probeProcess = () => proc.running ? { start: proc.start } : null;
  return proc;
}

for (const when of ["at launch", "during cooldown"]) {
  test(`a confirmed exit ${when} stays retired after PID reuse`, () =>
    setup(async ({ db, dir, deps, clock, alice, spawns }) => {
      const proc = fakeProcess(deps, spawns, 4242);
      proc.running = when === "during cooldown";
      proc.start = null; // Even a running process can have an unreadable start time.
      alice.send("@bob one");
      await wakeOnce(db, deps);
      alice.send("@bob two");
      if (when === "during cooldown") {
        assert.equal(wakerState(dir).wakePid, 4242);
        clock.t += 60_000;
        proc.running = false;
        assert.equal((await wakeOnce(db, deps)).outcomes[0].reason, "cooldown");
      }
      assert.equal(wakerState(dir).wakePid, null);
      proc.running = true;
      proc.start = "unrelated process";
      clock.t = T0 + 11 * 60_000;
      assert.equal((await wakeOnce(db, deps)).outcomes[0].result, "woke");
      assert.equal(spawns.length, 2);
    }));
}

test("a completed wake's reused PID does not block new work", () =>
  setup(async ({ db, deps, clock, alice, spawns }) => {
    const proc = fakeProcess(deps, spawns, 4242);
    alice.send("@bob one");
    await wakeOnce(db, deps);
    clock.t += 60_000;
    goLive(db, clock.t); // the woken session joins
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1); // live-session exclusion
    clock.t += 31 * 60_000; // the session goes stale
    proc.start = "someone else";
    alice.send("@bob two");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 2);
  }));

test("another session joining and leaving does not discard a running wake", () =>
  setup(async ({ db, deps, clock, alice, spawns }) => {
    fakeProcess(deps, spawns, 4242);
    alice.send("@bob one");
    await wakeOnce(db, deps);
    const other = new Squad(db, "bob", { sessionId: "bob-other" });
    other.check();
    await wakeOnce(db, deps);
    other.leave();
    clock.t += 11 * 60_000;
    alice.send("@bob two");
    const r = await wakeOnce(db, deps);
    assert.equal(r.outcomes[0].reason, "a wake is already in flight");
    assert.equal(spawns.length, 1);
  }));

test("a stale live-session observation leaves a newer launch alone", () =>
  setup(async ({ db, dir, deps, clock, alice, spawns }) => {
    fakeProcess(deps, spawns, 4102);
    goLive(db, clock.t);
    alice.send("@bob one");
    let replaced = false;
    // Right after this poll reads presence, the session leaves and another poll launches.
    const racing = {
      prepare(sql) {
        const statement = db.prepare(sql);
        if (!sql.includes("FROM sessions WHERE persona")) return statement;
        return {
          all(...args) {
            const rows = statement.all(...args);
            if (replaced || args[0] !== "bob") return rows;
            replaced = true;
            db.prepare("UPDATE sessions SET left_ts = ? WHERE session_id = 'bob-s'").run(new Date(clock.t).toISOString());
            saveState(dir, "bob", { ...wakerState(dir), wakePid: 4102, wakeStart: "launch" }, "waker");
            return rows;
          },
        };
      },
    };
    await wakeOnce(racing, deps);
    assert.ok(replaced);
    assert.equal(wakerState(dir).wakePid, 4102);
    const r = await wakeOnce(db, deps);
    assert.equal(r.outcomes[0].reason, "a wake is already in flight");
    assert.equal(spawns.length, 0);
  }));

for (const [label, saved, current] of [
  ["a state saved without a start time", undefined, "anything"],
  ["an unreadable start time", "launch", null],
]) {
  test(`${label} keeps a running PID in flight`, () =>
    setup(async ({ db, dir, deps, clock, alice, spawns }) => {
      const proc = fakeProcess(deps, spawns, 4242);
      alice.send("@bob one");
      await wakeOnce(db, deps);
      saveState(dir, "bob", { ...wakerState(dir), wakeStart: saved }, "waker");
      proc.start = current;
      clock.t += 11 * 60_000;
      alice.send("@bob two");
      await wakeOnce(db, deps);
      assert.equal(spawns.length, 1);
      if (current) {
        // The first readable start time still distinguishes a later PID holder.
        proc.start = "a later process";
        assert.equal((await wakeOnce(db, deps)).outcomes[0].result, "woke");
        assert.equal(spawns.length, 2);
      }
    }));
}

test("a legacy state does not adopt a process that started after its launch", () =>
  setup(async ({ db, dir, deps, clock, alice, spawns }) => {
    delete deps.probeProcess;
    const { startedAt } = probeProcess(process.pid);
    const save = (launched) => saveState(dir, "bob", {
      ...wakerState(dir), wakePid: process.pid, wakeStart: undefined, lastLaunchAt: undefined,
      firstArmedAt: new Date(launched).toISOString(), lastFiredAt: new Date(launched).toISOString(),
    }, "waker");
    clock.t = Date.now();
    alice.send("@bob one");

    // Started just after the launch: this can be the wake, so it stays in flight.
    save(startedAt - 1000);
    assert.equal((await wakeOnce(db, deps)).outcomes[0].reason, "a wake is already in flight");
    assert.equal(spawns.length, 0);

    // Launched long before this process existed, as before a reboot.
    save(startedAt - 2 * HOUR);
    const after = (await wakeOnce(db, deps)).outcomes[0];
    assert.equal(after.result, "woke", after.reason);
    assert.equal(spawns.length, 1);
  }));

test("a busy room defers the launch, then wakes once", () =>
  setup(async ({ db, deps, clock, alice, spawns }) => {
    alice.send("@bob one");
    const other = openDb();
    try {
      db.exec("PRAGMA busy_timeout = 20");
      other.exec("BEGIN IMMEDIATE");
      assert.equal((await wakeOnce(db, deps)).outcomes[0].reason, "room database is busy");
      assert.equal(spawns.length, 0);
      other.exec("ROLLBACK");
      assert.equal((await wakeOnce(db, deps)).outcomes[0].result, "woke");
      clock.t += 11 * 60_000;
      assert.deepEqual((await wakeOnce(db, deps)).outcomes, []);
      assert.equal(spawns.length, 1);
    } finally {
      other.close();
    }
  }));

test("work handled while waiting for the writer lock is not launched again", () =>
  setup(async ({ db, deps, alice, spawns }) => {
    const { id } = alice.send("@bob one");
    // Another waker records this message just before this one gets the lock.
    const racing = {
      prepare: (sql) => db.prepare(sql),
      get isTransaction() { return db.isTransaction; },
      exec(sql) {
        if (sql === "BEGIN IMMEDIATE") {
          db.prepare(`INSERT INTO waker_watermarks (persona, generation, message_id, review_id)
            SELECT 'bob', generation, ?, 0 FROM room_content_generation`).run(id);
        }
        db.exec(sql);
      },
    };
    assert.deepEqual((await wakeOnce(racing, deps)).outcomes, []);
    assert.equal(spawns.length, 0);
    assert.equal(db.isTransaction, false);
  }));

test("default start-time probe tells a launched process from a later holder of its PID", () =>
  setup(async ({ db, dir, deps, clock, alice, spawns }) => {
    delete deps.probeProcess;
    deps.spawn = async (argv) => { spawns.push(argv); return { pid: process.pid }; };
    alice.send("@bob one");
    await wakeOnce(db, deps);
    assert.equal(wakerState(dir).wakeStart, probeProcess(process.pid).start);
    assert.ok(wakerState(dir).wakeStart);
    clock.t += 11 * 60_000;
    alice.send("@bob two");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 1); // same process: in flight
    saveState(dir, "bob", { ...wakerState(dir), wakeStart: "an earlier process" }, "waker");
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 2);
  }));

test("a running wake stays in flight across the quiet-gap reset, until it exits", () =>
  setup(async ({ db, deps, clock, alice, spawns }) => {
    const proc = fakeProcess(deps, spawns, 4242);
    alice.send("@bob one");
    await wakeOnce(db, deps);
    alice.send("@bob two");
    for (const t of [T0 + 4 * HOUR - 60_000, T0 + 4 * HOUR, T0 + 40 * HOUR]) {
      clock.t = t;
      const r = await wakeOnce(db, deps);
      assert.equal(r.outcomes[0].reason, "a wake is already in flight");
    }
    assert.equal(spawns.length, 1);
    proc.start = "someone else"; // the wake exited and its number was reused
    await wakeOnce(db, deps);
    assert.equal(spawns.length, 2);
  }));

test("a running wake without a start time remains in flight across the quiet gap until exit", () =>
  setup(async ({ db, dir, deps, clock, alice, spawns }) => {
    const proc = fakeProcess(deps, spawns, 4242);
    proc.start = null;
    alice.send("@bob one");
    await wakeOnce(db, deps);
    assert.equal(wakerState(dir).wakeStart, null);
    proc.start = "launch"; // A later poll has access to the start time.
    alice.send("@bob two");
    for (const t of [T0 + 4 * HOUR - 60_000, T0 + 4 * HOUR, T0 + 40 * HOUR]) {
      clock.t = t;
      const r = await wakeOnce(db, deps);
      assert.equal(r.outcomes[0].reason, "a wake is already in flight");
      assert.equal(wakerState(dir).wakePid, 4242);
    }
    assert.equal(spawns.length, 1);
    proc.running = false;
    assert.equal((await wakeOnce(db, deps)).outcomes[0].result, "woke");
    assert.equal(spawns.length, 2);
  }));

test("an exited but unreaped Linux wake does not block pending work", { skip: process.platform !== "linux" }, () =>
  setup(async ({ db, dir, deps, clock, alice, spawns }) => {
    delete deps.probeProcess;
    const release = join(dir, "reap-child");
    // Hold the parent in synchronous code so libuv cannot reap the child.
    const parent = spawn(process.execPath, ["--input-type=commonjs", "-e", `
      const { spawn } = require("node:child_process");
      const { existsSync, writeSync } = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeSync(1, String(child.pid));
      const wait = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 15_000;
      while (!existsSync(process.argv[1]) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);
      child.kill();
    `, release], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(parent, "exit");
    try {
      const [output] = await once(parent.stdout, "data", { signal: AbortSignal.timeout(5000) });
      const pid = Number(output.toString());
      assert.ok(Number.isInteger(pid) && pid > 0);
      deps.spawn = async (argv) => { spawns.push(argv); return { pid: spawns.length === 1 ? pid : null }; };
      alice.send("@bob one");
      await wakeOnce(db, deps);
      assert.ok(wakerState(dir).wakeStart);

      process.kill(pid, "SIGKILL");
      const kernelState = () => {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat[stat.lastIndexOf(")") + 2];
      };
      const deadline = Date.now() + 5000;
      while (kernelState() !== "Z" && Date.now() < deadline) await sleep(10);
      assert.equal(kernelState(), "Z");
      assert.equal(process.kill(pid, 0), true);

      alice.send("@bob two");
      clock.t += 11 * 60_000;
      assert.equal((await wakeOnce(db, deps)).outcomes[0].result, "woke");
      assert.equal(spawns.length, 2);
    } finally {
      writeFileSync(release, "");
      await exited;
    }
  }));

for (const [label, saved] of [["", {}], [" (state saved without a launch time)", { lastLaunchAt: undefined }]]) {
  test(`a TTL shorter than the cooldown does not cut the cooldown short${label}`, () =>
    setup(async ({ db, dir, deps, clock, alice, spawns }) => {
      const d = { ...deps, ttlMinutes: 5 };
      alice.send("@bob one");
      await wakeOnce(db, d);
      saveState(dir, "bob", { ...wakerState(dir), ...saved }, "waker");
      alice.send("@bob two");
      for (const minute of [4, 5, 9]) {
        clock.t = T0 + minute * 60_000;
        const r = await wakeOnce(db, d);
        assert.equal(r.outcomes[0].reason, "cooldown");
      }
      assert.equal(spawns.length, 1);
      clock.t = T0 + 10 * 60_000;
      await wakeOnce(db, d);
      assert.equal(spawns.length, 2);
    }));
}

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
