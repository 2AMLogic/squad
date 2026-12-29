import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const { openDb, ROOM_TABLES, SCHEMA_VERSION } = await import("../dist/db.js");
const wh = await import("../dist/wake-handles.js");
const { getAdapter } = await import("../dist/agent.js");

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), "squad-wake-"));
  process.env.SQUAD_DIR = dir;
  const db = openDb();
  try {
    return fn(db, dir);
  } finally {
    db.close();
    delete process.env.SQUAD_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("upsert stores a handle and replaces it; never a row without runtime+ref", () =>
  withDb((db) => {
    assert.equal(wh.upsertWakeHandle(db, { persona: "a", runtime: "codex", sessionRef: "" }), null);
    assert.equal(wh.upsertWakeHandle(db, { persona: "a", runtime: "gemini", sessionRef: "x" }), null);
    assert.equal(wh.getWakeHandle(db, "a"), null);
    const h = wh.upsertWakeHandle(db, { persona: "a", runtime: "codex", sessionRef: "s1", cwd: "/w" });
    assert.equal(h.session_ref, "s1");
    assert.equal(h.no_wake, false);
    wh.upsertWakeHandle(db, { persona: "a", runtime: "claude", sessionRef: "s2" });
    assert.equal(wh.getWakeHandle(db, "a").runtime, "claude");
    assert.equal(wh.listWakeHandles(db).length, 1);
  }));

test("opt-out survives re-upsert; opt-in reverses; clear removes", () =>
  withDb((db) => {
    wh.upsertWakeHandle(db, { persona: "a", runtime: "codex", sessionRef: "s1" });
    assert.equal(wh.setNoWake(db, "a", true), true);
    wh.upsertWakeHandle(db, { persona: "a", runtime: "codex", sessionRef: "s2" });
    assert.equal(wh.getWakeHandle(db, "a").no_wake, true);
    wh.setNoWake(db, "a", false);
    assert.equal(wh.getWakeHandle(db, "a").no_wake, false);
    assert.equal(wh.setNoWake(db, "ghost", true), false);
    assert.equal(wh.clearWakeHandle(db, "a"), true);
    assert.equal(wh.clearWakeHandle(db, "a"), false);
  }));

test("resolveWakeCommand returns argv arrays for all four runtimes, null otherwise", () => {
  assert.deepEqual(wh.resolveWakeCommand({ runtime: "codex", session_ref: "S" }, "go", {}), [
    "codex", "exec", "resume", "S", "go",
  ]);
  assert.deepEqual(wh.resolveWakeCommand({ runtime: "claude", session_ref: "S" }, "go", {}), [
    "claude", "--resume", "S", "-p", "go",
  ]);
  assert.deepEqual(wh.resolveWakeCommand({ runtime: "opencode", session_ref: "ses_1" }, "go", {}), [
    "opencode", "run", "--session", "ses_1", "go",
  ]);
  assert.deepEqual(wh.resolveWakeCommand({ runtime: "antigravity", session_ref: "conv_1" }, "go", {}), [
    "agy", "--conversation", "conv_1", "-p", "go",
  ]);
  assert.equal(wh.resolveWakeCommand({ runtime: "antigravity", session_ref: "  " }, "go", {}), null);
  assert.equal(wh.resolveWakeCommand({ runtime: "opencode", session_ref: "  " }, "go", {}), null);
  assert.equal(wh.resolveWakeCommand({ runtime: "claude", session_ref: "" }, "", {}), null);
  assert.equal(wh.resolveWakeCommand({ runtime: "bash", session_ref: "S" }, "", {}), null);
});

test("hostile prompt and session ref stay single argv elements", () => {
  const nasty = `it's "x"; touch pwned $(id) \`id\` a b`;
  const argv = wh.resolveWakeCommand({ runtime: "claude", session_ref: "a b;c" }, nasty, {});
  assert.equal(argv[2], "a b;c");
  assert.equal(argv[4], nasty);
  assert.equal(argv.length, 5);
  const agyArgv = wh.resolveWakeCommand({ runtime: "antigravity", session_ref: "a b;c" }, nasty, {});
  assert.deepEqual(agyArgv, ["agy", "--conversation", "a b;c", "-p", nasty]);
});

test("SQUAD_<RUNTIME>_BIN replaces only argv[0], with the same fallback as `squad agent <runtime>`", () => {
  const cases = [
    ["codex", "SQUAD_CODEX_BIN", "codex"],
    ["claude", "SQUAD_CLAUDE_BIN", "claude"],
    ["opencode", "SQUAD_OPENCODE_BIN", "opencode"],
    ["antigravity", "SQUAD_ANTIGRAVITY_BIN", "agy"],
  ];
  const prior = cases.map(([, name]) => [name, process.env[name]]);
  try {
    for (const [runtime, name, defaultBin] of cases) {
      const handle = { runtime, session_ref: "S" };
      const base = wh.resolveWakeCommand(handle, "go", {});
      for (const [value, expected] of [
        ["/opt/x/bin", "/opt/x/bin"],
        ["  ", "  "], // untrimmed, as parseAgentArgs uses it
        ["", defaultBin],
        [undefined, defaultBin],
      ]) {
        const env = value === undefined ? {} : { [name]: value };
        assert.deepEqual(wh.resolveWakeCommand(handle, "go", env), [expected, ...base.slice(1)]);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
        assert.equal(getAdapter(runtime).parseArgs([]).bin, expected);
        assert.equal(wh.resolveWakeCommand(handle, "go")[0], expected);
      }
    }
  } finally {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("handle on another host is listed but not usable here", () =>
  withDb((db) => {
    wh.upsertWakeHandle(db, { persona: "far", runtime: "codex", sessionRef: "s", host: "other-host" });
    wh.upsertWakeHandle(db, { persona: "near", runtime: "codex", sessionRef: "s" });
    const byName = Object.fromEntries(wh.listWakeHandles(db).map((h) => [h.persona, h]));
    assert.equal(byName.far.usable_here, false);
    assert.equal(byName.near.usable_here, true);
  }));

test("persona names with spaces/quotes/; are stored verbatim", () =>
  withDb((db) => {
    const p = `we ird"na'me;x`;
    wh.upsertWakeHandle(db, { persona: p, runtime: "codex", sessionRef: "s" });
    assert.equal(wh.getWakeHandle(db, p).persona, p);
  }));

test("migration is idempotent on an existing db and the table is outside ROOM_TABLES", () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-wake-mig-"));
  try {
    process.env.SQUAD_DIR = dir;
    openDb().close();
    const db = openDb();
    wh.upsertWakeHandle(db, { persona: "a", runtime: "codex", sessionRef: "s" });
    db.close();
    const again = openDb();
    assert.equal(wh.getWakeHandle(again, "a").session_ref, "s");
    again.close();
    assert.ok(!ROOM_TABLES.includes("wake_handles"));
    assert.equal(SCHEMA_VERSION, 14);
  } finally {
    delete process.env.SQUAD_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("codexSessionFromRollout extracts the uuid", () => {
  assert.equal(
    wh.codexSessionFromRollout(
      "/h/.codex/sessions/2026/10/17/rollout-2026-10-17T10-00-00-0199aaaa-bbbb-cccc-dddd-eeeeffff0000.jsonl",
    ),
    "0199aaaa-bbbb-cccc-dddd-eeeeffff0000",
  );
  assert.equal(wh.codexSessionFromRollout("rollout-nothing.jsonl"), null);
});

test("CLI: set/show/list/opt-out/clear round trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "squad-wake-cli-"));
  try {
    const run = (...a) =>
      spawnSync(process.execPath, [entry, "wake-handle", ...a], {
        env: { ...process.env, SQUAD_DIR: dir },
        encoding: "utf8",
      });
    assert.equal(run("set", "bob", "codex", "sess-1").status, 0);
    assert.match(run("show", "bob").stdout, /"session_ref": "sess-1"/);
    assert.match(run("list").stdout, /bob\tcodex/);
    assert.match(run("opt-out", "bob").stdout, /opted out/);
    assert.match(run("list").stdout, /no-wake/);
    assert.equal(run("set", "bob", "nope", "x").status, 1);
    assert.match(run("clear", "bob").stdout, /cleared/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode and antigravity handles: set accepts them, empty ref is refused, bad runtime lists all four", () =>
  withDb((db) => {
    assert.equal(wh.isWakeRuntime("opencode"), true);
    assert.equal(wh.isWakeRuntime("antigravity"), true);
    assert.equal(wh.upsertWakeHandle(db, { persona: "o", runtime: "opencode", sessionRef: " " }), null);
    assert.equal(wh.upsertWakeHandle(db, { persona: "g", runtime: "antigravity", sessionRef: " " }), null);
    assert.equal(wh.getWakeHandle(db, "o"), null);
    assert.equal(wh.getWakeHandle(db, "g"), null);
    assert.equal(wh.runWakeHandle(db, ["set", "o", "opencode", "ses_1"]).length, 1);
    assert.equal(wh.getWakeHandle(db, "o").runtime, "opencode");
    assert.equal(wh.runWakeHandle(db, ["set", "g", "antigravity", "conv-123"]).length, 1);
    assert.equal(wh.getWakeHandle(db, "g").runtime, "antigravity");
    assert.equal(wh.getWakeHandle(db, "g").session_ref, "conv-123");
    assert.throws(
      () => wh.runWakeHandle(db, ["set", "p", "bash", "x"]),
      /'codex', 'claude', 'opencode' or 'antigravity'/,
    );
    assert.match(wh.WAKE_HANDLE_USAGE, /codex\|claude\|opencode\|antigravity/);
  }));

test("a db with the old two-value or three-value CHECK is rebuilt on open, keeping rows; reopen is a no-op", () => {
  for (const [checkValues, seedRuntime] of [
    ["'codex', 'claude'", "codex"],
    ["'codex', 'claude', 'opencode'", "opencode"],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "squad-wake-mig-"));
    process.env.SQUAD_DIR = dir;
    try {
      const db = openDb();
      db.exec("DROP TABLE wake_handles");
      db.exec(`CREATE TABLE wake_handles (
        persona TEXT PRIMARY KEY,
        runtime TEXT NOT NULL CHECK (runtime IN (${checkValues})),
        session_ref TEXT NOT NULL, cwd TEXT, host TEXT NOT NULL,
        no_wake INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
      db.prepare(`INSERT INTO wake_handles VALUES ('old','${seedRuntime}','s1','/x','h',1,'t')`).run();
      db.close();
      const db2 = openDb();
      assert.ok(wh.upsertWakeHandle(db2, { persona: "new", runtime: "antigravity", sessionRef: "conv_2" }));
      const old = wh.getWakeHandle(db2, "old");
      assert.equal(old.session_ref, "s1");
      assert.equal(old.no_wake, true);
      db2.close();
      const db3 = openDb();
      assert.equal(wh.getWakeHandle(db3, "new").runtime, "antigravity");
      assert.equal(wh.listWakeHandles(db3).length, 2);
      db3.close();
    } finally {
      delete process.env.SQUAD_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
