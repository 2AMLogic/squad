import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { closeDbHandle, dbHandleIsCurrent, openDbHandle, openExistingRoom } from "../dist/db.js";
import { Squad } from "../dist/core.js";

const entry = resolve("dist/index.js");
const exec = promisify(execFile);

async function connectMcp(room, extra = {}) {
  const env = { ...process.env, SQUAD_DIR: room, ...extra };
  if (!("SQUAD_PERSONA" in extra)) delete env.SQUAD_PERSONA;
  if (!("SQUAD_SESSION_ID" in extra)) delete env.SQUAD_SESSION_ID;
  if (!("SQUAD_PROVIDER" in extra)) delete env.SQUAD_PROVIDER;
  if (!("SQUAD_MODEL" in extra)) delete env.SQUAD_MODEL;
  if (!("SQUAD_RELAY_ENDPOINT" in extra)) delete env.SQUAD_RELAY_ENDPOINT;
  for (const [k, v] of Object.entries(extra)) if (v === null) delete env[k];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "reopen-test", version: "1" });
  await client.connect(transport);
  return { client, transport };
}

async function callTool(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

function cliEnv(room, extra) {
  const env = { ...process.env, SQUAD_DIR: room, ...extra };
  if (!("SQUAD_PERSONA" in extra)) delete env.SQUAD_PERSONA;
  if (!("SQUAD_SESSION_ID" in extra)) delete env.SQUAD_SESSION_ID;
  return env;
}

function runCli(room, args, extra = {}) {
  const result = spawnSync(process.execPath, [entry, ...args], { env: cliEnv(room, extra), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function readChatMessages(dbFile, readOnly = false) {
  const db = new DatabaseSync(dbFile, { readOnly });
  try {
    return db
      .prepare("SELECT sender, body FROM messages WHERE kind = 'chat' ORDER BY id ASC")
      .all()
      .map((r) => ({ sender: r.sender, body: r.body }));
  } finally {
    db.close();
  }
}

function assertCleanShutdown(room, persona, sessionId = null) {
  const dbFile = join(room, "squad.db");
  const db = new DatabaseSync(dbFile);
  try {
    if (sessionId) {
      const row = db.prepare("SELECT left_ts FROM sessions WHERE session_id = ?").get(sessionId);
      assert.ok(row, `expected session row ${sessionId}`);
      assert.ok(row.left_ts, "MCP session should be marked left on shutdown");
    } else {
      const sessions = db.prepare("SELECT left_ts FROM sessions WHERE persona = ?").all(persona);
      assert.ok(sessions.length >= 1, `expected session rows for ${persona}`);
      for (const s of sessions) assert.ok(s.left_ts, "session should be marked left on shutdown");
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM mcp_holders").get().n, 0);
  } finally {
    db.close();
  }
  const wal = join(room, "squad.db-wal");
  assert.ok(!existsSync(wal) || statSync(wal).size === 0, "WAL should be checkpointed on shutdown");
}

function dbInode(dbFile) {
  const st = statSync(dbFile, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

async function restartWal(dbFile, client) {
  const wal = `${dbFile}-wal`;
  const inode = dbInode(wal);
  const header = fs.readFileSync(wal).subarray(0, 32);
  assert.equal(header.length, 32);
  const db = new DatabaseSync(dbFile);
  try {
    assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);
  } finally {
    db.close();
  }
  await callTool(client, "squad_send", { body: "after-checkpoint" });
  const restartedHeader = fs.readFileSync(wal).subarray(0, 32);
  assert.equal(restartedHeader.length, 32);
  assert.equal(dbInode(wal), inode);
  assert.notDeepEqual(restartedHeader, header);
}

async function startMockCollector() {
  const bodies = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(raw);
        for (const rl of parsed.resourceLogs ?? []) {
          for (const sl of rl.scopeLogs ?? []) {
            for (const rec of sl.logRecords ?? []) {
              if (rec.body?.stringValue !== undefined) bodies.push(rec.body.stringValue);
            }
          }
        }
      } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}/v1/logs`,
    bodies,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(predicate(), "condition timed out");
}

test("MCP server reopens replaced .squad/squad.db after directory move and CLI recreation", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-reopen-"));
  const room = join(base, ".squad");
  const movedAside = join(base, ".squad-old");
  let session = null;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
    const pid = session.transport.pid;
    assert.ok(pid);

    const before = await callTool(session.client, "squad_send", { body: "mcp-before" });
    assert.equal(before.body, "mcp-before");
    const oldInode = dbInode(join(room, "squad.db"));

    renameSync(room, movedAside);
    runCli(room, ["send", "cli-after"], { SQUAD_PERSONA: "cli-b" });
    const newInode = dbInode(join(room, "squad.db"));
    assert.notEqual(newInode, oldInode);

    const after = await callTool(session.client, "squad_send", { body: "mcp-after" });
    assert.equal(after.body, "mcp-after");

    const checked = await callTool(session.client, "squad_check");
    assert.deepEqual(
      checked.messages.filter((m) => m.kind === "chat").map((m) => ({ sender: m.sender, body: m.body })),
      [{ sender: "cli-b", body: "cli-after" }],
    );

    assert.deepEqual(readChatMessages(join(room, "squad.db")), [
      { sender: "cli-b", body: "cli-after" },
      { sender: "mcp-a", body: "mcp-after" },
    ]);
    const oldDb = new DatabaseSync(join(movedAside, "squad.db"));
    try {
      assert.equal(oldDb.prepare("SELECT body FROM messages WHERE kind = 'chat'").get().body, "mcp-before");
      assert.equal(oldDb.prepare("SELECT pid FROM mcp_holders WHERE pid = ?").get(pid), undefined);
      assert.ok(oldDb.prepare("SELECT left_ts FROM sessions WHERE session_id = ?").get(before.session_id).left_ts);
    } finally {
      oldDb.close();
    }

    const who = runCli(room, ["who"]);
    assert.match(who, new RegExp(`pid ${pid}\\b`));
    assert.doesNotMatch(runCli(movedAside, ["who"]), new RegExp(`pid ${pid}\\b`));

    await session.client.close();
    session = null;
    assertCleanShutdown(room, "mcp-a", after.session_id);
    assertCleanShutdown(movedAside, "mcp-a", before.session_id);
  } finally {
    if (session) await session.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP shutdown in a moved room ends only its own session", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-moved-shutdown-"));
  const room = join(base, ".squad");
  const moved = join(base, ".squad-old");
  let session;
  let peer;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp" });
    peer = await connectMcp(room, { SQUAD_PERSONA: "mcp" });
    const mine = await callTool(session.client, "squad_send", { body: "first connection" });
    const theirs = await callTool(peer.client, "squad_send", { body: "second connection" });
    assert.notEqual(mine.session_id, theirs.session_id);

    renameSync(room, moved);
    await session.client.close();
    session = undefined;

    const db = new DatabaseSync(join(moved, "squad.db"), { readOnly: true });
    try {
      const presence = db.prepare("SELECT left_ts FROM sessions WHERE session_id = ?");
      assert.ok(presence.get(mine.session_id).left_ts, "closed connection's session should end");
      assert.equal(presence.get(theirs.session_id).left_ts, null, "peer session should stay active");
      assert.deepEqual(db.prepare("SELECT pid FROM mcp_holders").all().map((row) => row.pid), [peer.transport.pid]);
    } finally {
      db.close();
    }
    assert.ok(!existsSync(room), "shutdown should not recreate the previous room path");
  } finally {
    await session?.client.close().catch(() => {});
    await peer?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("opening a handle retries when the room moves between the descriptor and SQLite opens", (t) => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-open-race-"));
  const room = join(base, ".squad");
  const replacement = mkdtempSync(join(base, ".squad-prepared-"));
  const dbFile = join(room, "squad.db");
  const previousDir = process.env.SQUAD_DIR;
  let handle;
  try {
    runCli(room, ["send", "original"], { SQUAD_PERSONA: "cli" });
    runCli(replacement, ["send", "replacement"], { SQUAD_PERSONA: "cli" });
    process.env.SQUAD_DIR = room;

    const { openSync } = fs;
    let descriptorOpens = 0;
    t.mock.method(fs, "openSync", (...args) => {
      const fd = openSync(...args);
      if (args[0] === dbFile && descriptorOpens++ === 0) {
        renameSync(room, join(base, ".squad-old"));
        renameSync(replacement, room);
      }
      return fd;
    });
    syncBuiltinESMExports();

    handle = openDbHandle();
    assert.ok(dbHandleIsCurrent(handle));
    assert.equal(handle.db.prepare("SELECT body FROM messages WHERE kind = 'chat'").get().body, "replacement");
    assert.equal(descriptorOpens, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (handle) closeDbHandle(handle);
    if (previousDir === undefined) delete process.env.SQUAD_DIR;
    else process.env.SQUAD_DIR = previousDir;
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP server recreates missing .squad directory before CLI runs and shares the new database", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-missing-"));
  const room = join(base, ".squad");
  let session = null;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
    const pid = session.transport.pid;
    assert.ok(pid);

    await callTool(session.client, "squad_send", { body: "mcp-before" });
    const oldInode = dbInode(join(room, "squad.db"));

    rmSync(room, { recursive: true, force: true });
    assert.equal(existsSync(room), false);

    const recreated = await callTool(session.client, "squad_send", { body: "mcp-after" });
    assert.equal(recreated.id, 1);
    assert.equal(existsSync(join(room, "squad.db")), true);
    const newInode = dbInode(join(room, "squad.db"));
    assert.notEqual(newInode, oldInode);

    runCli(room, ["send", "cli-after"], { SQUAD_PERSONA: "cli-b" });

    const checked = await callTool(session.client, "squad_check");
    assert.deepEqual(
      checked.messages.filter((m) => m.kind === "chat").map((m) => ({ sender: m.sender, body: m.body })),
      [{ sender: "cli-b", body: "cli-after" }],
    );
    assert.deepEqual(readChatMessages(join(room, "squad.db")), [
      { sender: "mcp-a", body: "mcp-after" },
      { sender: "cli-b", body: "cli-after" },
    ]);

    const who = runCli(room, ["who"]);
    assert.match(who, new RegExp(`pid ${pid}\\b`));

    await session.client.close();
    session = null;
    assertCleanShutdown(room, "mcp-a");
  } finally {
    if (session) await session.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP server reopens squad.db after in-place unlink and recreation", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-unlink-"));
  const room = join(base, ".squad");
  let session = null;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
    await callTool(session.client, "squad_send", { body: "mcp-before" });
    const dbFile = join(room, "squad.db");
    const oldInode = dbInode(dbFile);

    for (const suffix of ["", "-wal", "-shm"]) {
      const target = `${dbFile}${suffix}`;
      if (existsSync(target)) unlinkSync(target);
    }

    runCli(room, ["send", "cli-after"], { SQUAD_PERSONA: "cli-b" });
    assert.notEqual(dbInode(dbFile), oldInode);

    await callTool(session.client, "squad_send", { body: "mcp-after" });
    const checked = await callTool(session.client, "squad_check");
    assert.deepEqual(
      checked.messages.filter((m) => m.kind === "chat").map((m) => m.body),
      ["cli-after"],
    );
    assert.deepEqual(readChatMessages(dbFile), [
      { sender: "cli-b", body: "cli-after" },
      { sender: "mcp-a", body: "mcp-after" },
    ]);

    await session.client.close();
    session = null;
    assertCleanShutdown(room, "mcp-a");
  } finally {
    if (session) await session.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP reopen preserves automatic identity and rebinds opportunisticRelay to the new database", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-relay-reopen-"));
  const room = join(base, ".squad");
  const movedAside = join(base, ".squad-old");
  const collector = await startMockCollector();
  let session = null;
  try {
    session = await connectMcp(room, {
      SQUAD_PROVIDER: "openai",
      SQUAD_MODEL: "gpt-6",
      SQUAD_RELAY_ENDPOINT: collector.endpoint,
    });

    const joined = await callTool(session.client, "squad_join");
    assert.match(joined.persona, /^openai-gpt-6-[a-f0-9]{4}$/);
    assert.ok(joined.identity_id);

    await callTool(session.client, "squad_send", { body: "relay-before" });
    await waitFor(() => collector.bodies.includes("relay-before"));

    renameSync(room, movedAside);
    runCli(room, ["send", "cli-relay-after"], { SQUAD_PERSONA: "cli-b" });

    const sentAfter = await callTool(session.client, "squad_send", { body: "relay-after" });
    assert.equal(sentAfter.sender, joined.persona);

    await waitFor(
      () => collector.bodies.includes("cli-relay-after") && collector.bodies.includes("relay-after"),
    );

    runCli(room, ["send", "cli-same-identity"], { SQUAD_SESSION_ID: joined.identity_id });
    assert.deepEqual(readChatMessages(join(room, "squad.db")), [
      { sender: "cli-b", body: "cli-relay-after" },
      { sender: joined.persona, body: "relay-after" },
      { sender: joined.persona, body: "cli-same-identity" },
    ]);

    await session.client.close();
    session = null;
    assertCleanShutdown(room, joined.persona, sentAfter.session_id);
  } finally {
    if (session) await session.client.close().catch(() => {});
    await collector.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP recreates an unlinked squad.db after its WAL restarts", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-unlink-only-"));
  const room = join(base, ".squad");
  let session = null;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
    await callTool(session.client, "squad_join", { persona: "mcp-a-2" });
    await callTool(session.client, "squad_send", { body: "mcp-before" });
    const dbFile = join(room, "squad.db");
    const oldInode = dbInode(dbFile);

    await restartWal(dbFile, session.client);
    unlinkSync(dbFile);

    const recreated = await callTool(session.client, "squad_send", { body: "mcp-after" });
    assert.equal(recreated.sender, "mcp-a-2");
    assert.equal(recreated.id, 1);
    assert.notEqual(dbInode(dbFile), oldInode);

    runCli(room, ["send", "cli-after"], { SQUAD_PERSONA: "cli-b" });
    const checked = await callTool(session.client, "squad_check");
    assert.deepEqual(
      checked.messages.filter((m) => m.kind === "chat").map((m) => ({ sender: m.sender, body: m.body })),
      [{ sender: "cli-b", body: "cli-after" }],
    );

    await session.client.close();
    session = null;
    assertCleanShutdown(room, "mcp-a-2");
  } finally {
    if (session) await session.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("concurrent CLI writers can recreate an unlinked squad.db after its WAL restarts", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-cli-recreate-"));
  const room = join(base, ".squad");
  const dbFile = join(room, "squad.db");
  let session;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
    await callTool(session.client, "squad_send", { body: "before-unlink" });
    await restartWal(dbFile, session.client);
    unlinkSync(dbFile);
    assert.ok(existsSync(`${dbFile}-wal`));

    const writes = ["cli-a", "cli-b"].map((persona) =>
      exec(process.execPath, [entry, "send", persona], { env: cliEnv(room, { SQUAD_PERSONA: persona }) }),
    );
    for (const outcome of await Promise.allSettled(writes)) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
    await callTool(session.client, "squad_send", { body: "mcp-reconnected" });
    const messages = readChatMessages(dbFile);
    assert.deepEqual(messages.pop(), { sender: "mcp-a", body: "mcp-reconnected" });
    assert.deepEqual(messages.sort((a, b) => a.sender.localeCompare(b.sender)), [
      { sender: "cli-a", body: "cli-a" },
      { sender: "cli-b", body: "cli-b" },
    ]);
  } finally {
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

for (const staleAction of ["reconnect", "shutdown"]) {
  test(`a second stale MCP server can ${staleAction} without losing replacement writes`, async () => {
    const base = mkdtempSync(join(tmpdir(), "squad-mcp-two-servers-"));
    const room = join(base, ".squad");
    const dbFile = join(room, "squad.db");
    let a;
    let b;
    try {
      a = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
      b = await connectMcp(room, { SQUAD_PERSONA: "mcp-b" });
      await callTool(a.client, "squad_send", { body: "before-a" });
      await callTool(b.client, "squad_send", { body: "before-b" });
      unlinkSync(dbFile);
      assert.ok(existsSync(`${dbFile}-wal`));
      assert.ok(existsSync(`${dbFile}-shm`));

      const first = await callTool(b.client, "squad_send", { body: "replacement-b" });
      assert.equal(first.id, 1);
      const expected = [{ sender: "mcp-b", body: "replacement-b" }];
      assert.deepEqual(readChatMessages(dbFile), expected);

      if (staleAction === "reconnect") {
        const second = await callTool(a.client, "squad_send", { body: "replacement-a" });
        assert.ok(second.id > first.id);
        expected.push({ sender: "mcp-a", body: "replacement-a" });
      } else {
        await a.client.close();
        a = undefined;
      }
      assert.deepEqual(readChatMessages(dbFile), expected);

      runCli(room, ["send", "replacement-cli"], { SQUAD_PERSONA: "cli" });
      await callTool(b.client, "squad_send", { body: "after-handoff" });
      expected.push({ sender: "cli", body: "replacement-cli" }, { sender: "mcp-b", body: "after-handoff" });
      await a?.client.close();
      a = undefined;
      await b.client.close();
      b = undefined;
      assert.deepEqual(readChatMessages(dbFile), expected);
    } finally {
      await a?.client.close().catch(() => {});
      await b?.client.close().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
}

for (const [firstOpener, symlinked] of [["MCP", false], ["CLI", false], ["MCP", true], ["CLI", true]]) {
  test(`${firstOpener} preserves a populated replacement when only ${symlinked ? "the symlink target" : "squad.db"} is renamed`, async () => {
    const base = mkdtempSync(join(tmpdir(), "squad-mcp-populated-replacement-"));
    const room = join(base, ".squad");
    const backup = mkdtempSync(join(base, "backup-"));
    const targetRoom = symlinked ? join(base, "target") : room;
    const dbFile = join(targetRoom, "squad.db");
    const backupFile = join(backup, "squad.db");
    let a;
    let b;
    try {
      if (symlinked) {
        mkdirSync(room);
        mkdirSync(targetRoom);
        symlinkSync(dbFile, join(room, "squad.db"));
      }
      a = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
      b = await connectMcp(room, { SQUAD_PERSONA: "mcp-b" });
      await callTool(a.client, "squad_send", { body: "old-a" });
      await callTool(b.client, "squad_send", { body: "old-b" });

      runCli(backup, ["send", "from-backup"], { SQUAD_PERSONA: "backup" });
      assert.deepEqual(readChatMessages(backupFile), [{ sender: "backup", body: "from-backup" }]);
      assert.ok(!existsSync(`${backupFile}-wal`));
      renameSync(backupFile, dbFile);
      assert.ok(existsSync(`${dbFile}-wal`));
      assert.ok(existsSync(`${dbFile}-shm`));

      const expected = [{ sender: "backup", body: "from-backup" }];
      if (firstOpener === "CLI") {
        runCli(targetRoom, ["send", "after-cli"], { SQUAD_PERSONA: "cli" });
        expected.push({ sender: "cli", body: "after-cli" });
      }
      await callTool(b.client, "squad_send", { body: "after-b" });
      expected.push({ sender: "mcp-b", body: "after-b" });
      assert.deepEqual(readChatMessages(dbFile), expected);

      await a.client.close();
      a = undefined;
      await b.client.close();
      b = undefined;
      assert.deepEqual(readChatMessages(dbFile), expected);
    } finally {
      await a?.client.close().catch(() => {});
      await b?.client.close().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
}

for (const firstOpener of ["CLI", "MCP"]) {
  test(`${firstOpener} opens a populated replacement after compaction truncates the old WAL`, async () => {
    const base = mkdtempSync(join(tmpdir(), "squad-compacted-replacement-"));
    const room = join(base, ".squad");
    const backup = mkdtempSync(join(base, "backup-"));
    const dbFile = join(room, "squad.db");
    let session;
    try {
      session = await connectMcp(room, { SQUAD_PERSONA: "mcp" });
      await callTool(session.client, "squad_send", { body: "old-message" });
      runCli(backup, ["send", "from-backup"], { SQUAD_PERSONA: "backup" });
      runCli(room, ["node", "compact"]);
      assert.equal(statSync(`${dbFile}-wal`).size, 0);
      renameSync(join(backup, "squad.db"), dbFile);

      const expected = [{ sender: "backup", body: "from-backup" }];
      for (const writer of [firstOpener, firstOpener === "CLI" ? "MCP" : "CLI"]) {
        const sender = writer.toLowerCase();
        const body = `after-${sender}`;
        if (writer === "CLI") {
          runCli(room, ["send", body], { SQUAD_PERSONA: sender });
        } else {
          await callTool(session.client, "squad_send", { body });
        }
        expected.push({ sender, body });
      }

      await session.client.close();
      session = undefined;
      assert.deepEqual(readChatMessages(dbFile), expected);
    } finally {
      await session?.client.close().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
}

for (const mask of [0o000, 0o002, 0o077]) {
  test(`CLI and MCP respect database creation permissions with umask ${mask.toString(8).padStart(4, "0")}`, {
    skip: process.platform === "win32",
  }, async () => {
    const base = mkdtempSync(join(tmpdir(), "squad-db-permissions-"));
    const cliRoom = join(base, "cli");
    const mcpRoom = join(base, "mcp");
    const previousMask = process.umask(mask);
    let session;
    try {
      mkdirSync(cliRoom, { mode: 0o755 });
      mkdirSync(mcpRoom, { mode: 0o755 });
      runCli(cliRoom, ["send", "created by CLI"], { SQUAD_PERSONA: "cli" });
      session = await connectMcp(mcpRoom, { SQUAD_PERSONA: "mcp" });

      const expectedMode = 0o644 & ~mask;
      assert.deepEqual({
        cli: statSync(join(cliRoom, "squad.db")).mode & 0o777,
        mcp: statSync(join(mcpRoom, "squad.db")).mode & 0o777,
      }, { cli: expectedMode, mcp: expectedMode });
    } finally {
      process.umask(previousMask);
      await session?.client.close().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
}

test("replacing only squad.db with an exact copy preserves its committed WAL", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-copied-main-"));
  const room = join(base, ".squad");
  const dbFile = join(room, "squad.db");
  const files = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`];
  let session;
  try {
    runCli(room, ["send", "checkpointed"], { SQUAD_PERSONA: "cli" });
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp" });
    await callTool(session.client, "squad_send", { body: "committed-in-wal" });
    process.kill(session.transport.pid, "SIGKILL");
    await session.client.close().catch(() => {});
    session = undefined;

    const copy = join(base, "copy.db");
    cpSync(dbFile, copy);
    const first = { sender: "cli", body: "checkpointed" };
    const second = { sender: "mcp", body: "committed-in-wal" };
    assert.deepEqual(readChatMessages(copy, true), [first]);
    renameSync(copy, dbFile);
    assert.deepEqual(readChatMessages(dbFile, true), [first, second]);

    const before = files.map((path) => fs.readFileSync(path));
    const result = spawnSync(process.execPath, [entry, "send", "after-restore"], {
      env: cliEnv(room, { SQUAD_PERSONA: "cli" }), encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stderr, /may belong to the restored database/);
    assert.match(result.stderr, /remove .*squad\.db-state to adopt it/);
    assert.deepEqual(files.map((path) => fs.readFileSync(path)), before);

    // Reinstall the known matching files under fresh inodes and vouch for
    // them by removing the state file, as directed.
    for (const path of files) {
      cpSync(path, copy);
      renameSync(copy, path);
    }
    unlinkSync(`${dbFile}-state`);
    runCli(room, ["send", "after-restore"], { SQUAD_PERSONA: "cli" });
    assert.deepEqual(readChatMessages(dbFile), [first, second, { sender: "cli", body: "after-restore" }]);
  } finally {
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("restoring a database and its WAL into an existing room preserves committed frames", () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-restored-wal-"));
  const room = join(base, ".squad");
  const backup = mkdtempSync(join(base, "backup-"));
  const dbFile = join(room, "squad.db");
  const backupFile = join(backup, "squad.db");
  const stagedFile = join(base, "snapshot.db");
  const files = ["", "-wal", "-shm"];
  try {
    runCli(room, ["send", "original"], { SQUAD_PERSONA: "old" });
    runCli(backup, ["send", "checkpointed"], { SQUAD_PERSONA: "backup" });
    const writer = new DatabaseSync(backupFile);
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      writer.prepare("UPDATE messages SET body = ? WHERE kind = 'chat'").run("committed-in-wal");
      for (const suffix of files) cpSync(`${backupFile}${suffix}`, `${stagedFile}${suffix}`);
    } finally {
      writer.close();
    }
    for (const suffix of files) renameSync(`${stagedFile}${suffix}`, `${dbFile}${suffix}`);

    assert.ok(statSync(`${dbFile}-wal`).size > 0);
    assert.deepEqual(readChatMessages(dbFile, true), [{ sender: "backup", body: "committed-in-wal" }]);
    // A different WAL at a replaced database is not proof it belongs to it.
    const before = files.map((suffix) => fs.readFileSync(`${dbFile}${suffix}`));
    const refused = spawnSync(process.execPath, [entry, "send", "after-restore"], {
      env: cliEnv(room, { SQUAD_PERSONA: "cli" }), encoding: "utf8",
    });
    assert.equal(refused.status, 1, refused.stderr || refused.stdout);
    assert.match(refused.stderr, /squad\.db-wal may belong to the restored database/);
    assert.deepEqual(files.map((suffix) => fs.readFileSync(`${dbFile}${suffix}`)), before);
    // Removing the state file vouches for the restored sidecars.
    unlinkSync(`${dbFile}-state`);
    runCli(room, ["send", "after-restore"], { SQUAD_PERSONA: "cli" });
    assert.deepEqual(readChatMessages(dbFile), [
      { sender: "backup", body: "committed-in-wal" },
      { sender: "cli", body: "after-restore" },
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("opening older and copied rooms preserves committed messages in their own WAL", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-existing-wal-"));
  const room = join(base, ".squad");
  let session;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp" });
    await callTool(session.client, "squad_send", { body: "in-wal" });
    assert.ok(statSync(join(room, "squad.db-wal")).size > 0);

    for (const copy of ["copied", "legacy"]) {
      const dest = join(base, copy);
      cpSync(room, dest, { recursive: true });
      if (copy === "legacy") unlinkSync(join(dest, "squad.db-state"));
      runCli(dest, ["send", "after-open"], { SQUAD_PERSONA: "cli" });
      assert.deepEqual(readChatMessages(join(dest, "squad.db")), [
        { sender: "mcp", body: "in-wal" },
        { sender: "cli", body: "after-open" },
      ]);
    }

    const state = new DatabaseSync(join(room, "squad.db-state"));
    try {
      state.exec("ALTER TABLE room_file DROP COLUMN db_birthtime");
    } finally {
      state.close();
    }
    runCli(room, ["send", "after-state-upgrade"], { SQUAD_PERSONA: "cli" });
    assert.deepEqual(readChatMessages(join(room, "squad.db")), [
      { sender: "mcp", body: "in-wal" },
      { sender: "cli", body: "after-state-upgrade" },
    ]);
  } finally {
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("long-polling squad_check reopens replaced database mid-wait and delivers CLI messages", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-wait-reopen-"));
  const room = join(base, ".squad");
  const movedAside = join(base, ".squad-old");
  let session = null;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "mcp-a" });
    await callTool(session.client, "squad_join");

    const waitPromise = callTool(session.client, "squad_check", { wait_seconds: 6 });
    await new Promise((r) => setTimeout(r, 250));
    renameSync(room, movedAside);
    runCli(room, ["send", "cli-during-wait"], { SQUAD_PERSONA: "cli-b" });

    const checked = await waitPromise;
    assert.deepEqual(
      checked.messages.filter((m) => m.kind === "chat").map((m) => ({ sender: m.sender, body: m.body })),
      [{ sender: "cli-b", body: "cli-during-wait" }],
    );

    await session.client.close();
    session = null;
    assertCleanShutdown(room, "mcp-a");
  } finally {
    if (session) await session.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("opening a populated replacement with an overwritten WAL is refused before altering the files", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-restore-existing-sidecars-"));
  const room = join(base, ".squad");
  const backup = mkdtempSync(join(base, "backup-"));
  const backupFile = join(backup, "squad.db");
  const stagedFile = join(base, "snapshot.db");
  const dbFile = join(room, "squad.db");
  const files = ["", "-wal", "-shm"];
  let session;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "old" });
    await callTool(session.client, "squad_send", { body: "original" });
    // Abrupt stop: the destination keeps its WAL and SHM on disk.
    process.kill(session.transport.pid, "SIGKILL");
    await session.client.close().catch(() => {});
    session = undefined;
    assert.ok(existsSync(`${dbFile}-wal`) && existsSync(`${dbFile}-shm`));

    runCli(backup, ["send", "checkpointed-backup"], { SQUAD_PERSONA: "backup" });
    const writer = new DatabaseSync(backupFile);
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      writer.prepare("UPDATE messages SET body = ? WHERE kind = 'chat'").run("committed-in-wal");
      for (const suffix of files) cpSync(`${backupFile}${suffix}`, `${stagedFile}${suffix}`);
    } finally {
      writer.close();
    }
    renameSync(stagedFile, dbFile);
    // Copy into the existing sidecars so their inode and birth time survive.
    for (const suffix of files.slice(1)) {
      fs.writeFileSync(`${dbFile}${suffix}`, fs.readFileSync(`${stagedFile}${suffix}`));
    }
    assert.deepEqual(readChatMessages(dbFile, true), [{ sender: "backup", body: "committed-in-wal" }]);

    const before = files.map((suffix) => fs.readFileSync(`${dbFile}${suffix}`));
    const result = spawnSync(process.execPath, [entry, "send", "after"], {
      env: cliEnv(room, { SQUAD_PERSONA: "cli" }),
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /squad\.db-wal may belong to the restored database/);
    assert.deepEqual(files.map((suffix) => fs.readFileSync(`${dbFile}${suffix}`)), before);
    assert.deepEqual(readChatMessages(dbFile, true), [{ sender: "backup", body: "committed-in-wal" }]);
  } finally {
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

for (const firstOpener of ["CLI", "MCP"]) {
  test(`${firstOpener} refuses a populated replacement beside a WAL recreated by an older writer`, async () => {
    const base = mkdtempSync(join(tmpdir(), "squad-stale-writer-wal-"));
    const room = join(base, ".squad");
    const backup = mkdtempSync(join(base, "backup-"));
    const dbFile = join(room, "squad.db");
    const files = ["", "-wal", "-shm"].map((suffix) => `${dbFile}${suffix}`);
    try {
      runCli(room, ["send", "original"], { SQUAD_PERSONA: "old" });
      runCli(backup, ["send", "from-backup"], { SQUAD_PERSONA: "backup" });
      // An older build writes after the last recorded open, then stops abruptly.
      const writer = spawnSync(process.execPath, ["-e", `
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
        db.prepare("UPDATE messages SET body = 'old-wal' WHERE kind = 'chat'").run();
        process.kill(process.pid, "SIGKILL");
      `, dbFile]);
      assert.equal(writer.signal, "SIGKILL");
      assert.ok(statSync(`${dbFile}-wal`).size > 0);
      renameSync(join(backup, "squad.db"), dbFile);

      const before = files.map((path) => fs.readFileSync(path));
      if (firstOpener === "CLI") {
        const result = spawnSync(process.execPath, [entry, "send", "after"], {
          env: cliEnv(room, { SQUAD_PERSONA: "cli" }), encoding: "utf8",
        });
        assert.equal(result.status, 1, result.stderr || result.stdout);
        assert.match(result.stderr, /squad\.db-wal may belong to the restored database/);
      } else {
        await assert.rejects(connectMcp(room, { SQUAD_PERSONA: "mcp" }));
      }
      assert.deepEqual(files.map((path) => fs.readFileSync(path)), before);
      const main = new DatabaseSync(pathToFileURL(dbFile).href + "?immutable=1");
      try {
        assert.deepEqual(main.prepare("SELECT body FROM messages WHERE kind = 'chat'").all().map((r) => r.body), ["from-backup"]);
      } finally {
        main.close();
      }

      // Removing the stale sidecars lets the restored room open untouched.
      unlinkSync(`${dbFile}-wal`);
      unlinkSync(`${dbFile}-shm`);
      runCli(room, ["send", "after"], { SQUAD_PERSONA: "cli" });
      assert.deepEqual(readChatMessages(dbFile).map((m) => m.body), ["from-backup", "after"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

for (const firstOpener of ["CLI", "MCP"]) {
  test(`${firstOpener} preserves a restored database when its inode number is reused`, async () => {
    const base = mkdtempSync(join(tmpdir(), "squad-reused-db-inode-"));
    const room = join(base, ".squad");
    const backup = mkdtempSync(join(base, "backup-"));
    const dbFile = join(room, "squad.db");
    let session;
    try {
      runCli(room, ["send", "original"], { SQUAD_PERSONA: "old" });
      runCli(backup, ["send", "from-backup"], { SQUAD_PERSONA: "backup" });
      const writer = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { openDb } from ${JSON.stringify(new URL("../dist/db.js", import.meta.url).href)};
        const db = openDb();
        db.exec("PRAGMA wal_autocheckpoint = 0");
        db.prepare("UPDATE messages SET body = 'wal-only' WHERE kind = 'chat'").run();
        openDb();
        process.kill(process.pid, "SIGKILL");
      `], { env: cliEnv(room, {}) });
      assert.equal(writer.signal, "SIGKILL", writer.stderr.toString());
      assert.ok(statSync(`${dbFile}-wal`).size > 0);

      const oldInode = dbInode(dbFile);
      const oldBirthtime = statSync(dbFile, { bigint: true }).birthtimeNs;
      renameSync(join(backup, "squad.db"), dbFile);
      const newInode = dbInode(dbFile);
      assert.notEqual(oldInode, newInode);
      assert.notEqual(statSync(dbFile, { bigint: true }).birthtimeNs, oldBirthtime);
      // Model inode reuse deterministically, including on filesystems that
      // never reuse the inode during a test. Keep the recorded birth time.
      const state = new DatabaseSync(`${dbFile}-state`);
      try {
        const { db_inode: recorded } = state.prepare("SELECT db_inode FROM room_file").get();
        assert.equal(recorded, oldInode);
        state.prepare("UPDATE room_file SET db_inode = ?").run(newInode);
      } finally {
        state.close();
      }
      assert.deepEqual(readChatMessages(pathToFileURL(dbFile).href + "?immutable=1", true).map((m) => m.body), ["from-backup"]);

      if (firstOpener === "CLI") {
        runCli(room, ["send", "after"], { SQUAD_PERSONA: "cli" });
      } else {
        session = await connectMcp(room, { SQUAD_PERSONA: "mcp" });
        await callTool(session.client, "squad_send", { body: "after" });
        await session.client.close();
        session = undefined;
      }
      assert.deepEqual(readChatMessages(dbFile, true).map((m) => m.body), ["from-backup", "after"]);
    } finally {
      await session?.client.close().catch(() => {});
      rmSync(base, { recursive: true, force: true });
    }
  });
}

function integrationFixture(base) {
  const repo = join(base, "repo");
  const bare = join(base, "integration.git");
  const git = (...args) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
  assert.equal(spawnSync("git", ["init", "--bare", "-q", bare]).status, 0);
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.org");
  git("remote", "add", "origin", bare);
  fs.writeFileSync(join(repo, "bank-base"), "baseline");
  git("add", "bank-base");
  git("commit", "-qm", "baseline");
  git("push", "origin", "HEAD:research/integration");
  fs.writeFileSync(join(repo, "bank-artifact"), "committed artifact");
  git("add", "bank-artifact");
  git("commit", "-qm", "artifact");
  return { repo, commit: git("rev-parse", "HEAD") };
}

test("a second tool call during a moved room handoff lets an in-flight squad_bank finish in its own room", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-inflight-bank-"));
  const room = join(base, ".squad");
  const moved = join(base, "moved");
  const started = join(base, "build-started");
  const release = join(base, "build-release");
  let session;
  try {
    const { repo, commit } = integrationFixture(base);

    session = await connectMcp(room, { SQUAD_PERSONA: "mcp" });
    const before = await callTool(session.client, "squad_send", { body: "old-room" });
    const bankingPid = session.transport.pid;
    await callTool(session.client, "squad_integration_set", {
      repository: repo,
      remote: "origin",
      branch: "research/integration",
      build_command: `touch '${started}'; while [ ! -e '${release}' ]; do sleep 0.1; done; test -f bank-artifact`,
      steward: "mcp",
      expected_revision: 0,
    });
    const attempt = await callTool(session.client, "squad_integration_submit", {
      request_key: "inflight-bank", config_revision: 1, commits: [commit],
    });
    const banking = session.client.callTool({ name: "squad_bank", arguments: { id: attempt.id } });
    await waitFor(() => existsSync(started), 15000);

    // Move the whole room and recreate it while the build is paused.
    renameSync(room, moved);
    runCli(room, ["send", "new-room"], { SQUAD_PERSONA: "cli" });
    await callTool(session.client, "squad_send", { body: "via-mcp" });
    assert.deepEqual(readChatMessages(join(room, "squad.db")).map((m) => m.body), ["new-room", "via-mcp"]);
    const whileBanking = new DatabaseSync(join(moved, "squad.db"), { readOnly: true });
    try {
      assert.equal(whileBanking.prepare("SELECT left_ts FROM sessions WHERE session_id = ?").get(before.session_id).left_ts, null);
      assert.equal(whileBanking.prepare("SELECT pid FROM mcp_holders WHERE pid = ?").get(bankingPid), undefined);
    } finally {
      whileBanking.close();
    }

    fs.writeFileSync(release, "");
    const banked = await banking;
    assert.ok(!banked.isError, JSON.stringify(banked));
    assert.equal(JSON.parse(banked.content[0].text).status, "verified");
    const old = new DatabaseSync(join(moved, "squad.db"), { readOnly: true });
    try {
      assert.deepEqual(old.prepare("SELECT status FROM integration_attempts").all().map((r) => r.status), ["verified"]);
      assert.ok(old.prepare("SELECT left_ts FROM sessions WHERE session_id = ?").get(before.session_id).left_ts);
    } finally {
      old.close();
    }
    // The room it moved away from is not mentioned in the new room.
    assert.deepEqual(readChatMessages(join(room, "squad.db")).map((m) => m.body), ["new-room", "via-mcp"]);
    await session.client.close();
    session = undefined;
  } finally {
    fs.writeFileSync(release, "");
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("a second tool call during a moved room handoff lets squad_node_review resolve in its own room", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-inflight-review-"));
  const room = join(base, ".squad");
  const moved = join(base, "moved");
  const pause = join(base, "pause-review");
  const started = join(base, "review-started");
  const release = join(base, "review-release");
  let session;
  try {
    const { repo, commit } = integrationFixture(base);
    runCli(room, ["send", "old-room"], { SQUAD_PERSONA: "author" });
    const db = openExistingRoom(room);
    let attempt;
    let request;
    try {
      const author = new Squad(db, "author");
      author.integrationSet({
        repository: repo,
        remote: "origin",
        branch: "research/integration",
        build_command: `if [ -e '${pause}' ]; then touch '${started}'; while [ ! -e '${release}' ]; do sleep 0.1; done; fi; test -f bank-artifact`,
        steward: "reviewer",
      }, 0);
      const node = author.nodeCreate({
        title: "Research claim",
        question: "What does the artifact establish?",
        artifacts: [{ path: "bank-artifact", commit }],
      });
      const submission = author.nodeSubmit(node.id, node.revision, "bank-for-review", 1);
      attempt = await author.bank(submission.id);
      assert.equal(attempt.status, "verified");
      request = author.nodeClaim(node.id, node.revision).review;
    } finally {
      db.close();
    }

    fs.writeFileSync(pause, "");
    session = await connectMcp(room, { SQUAD_PERSONA: "reviewer" });
    await callTool(session.client, "squad_review_claim", { id: request.id });
    const review = session.client.callTool({
      name: "squad_node_review",
      arguments: {
        request_id: request.id,
        request_key: "inflight-review",
        attempt_id: attempt.id,
        verdict: "approve",
        rationale: "Independently reproduced the configured build.",
      },
    });
    review.catch(() => {});
    await waitFor(() => existsSync(started), 15000);

    renameSync(room, moved);
    await callTool(session.client, "squad_send", { body: "via-mcp" });
    fs.writeFileSync(release, "");
    const result = await review;
    assert.ok(!result.isError, JSON.stringify(result));
    const receipt = JSON.parse(result.content[0].text);
    assert.equal(receipt.status, "approved");

    const old = new DatabaseSync(join(moved, "squad.db"), { readOnly: true });
    const replacement = new DatabaseSync(join(room, "squad.db"), { readOnly: true });
    try {
      const stored = old.prepare("SELECT receipt_json, lease_expires FROM node_reviews WHERE id = ?").get(receipt.id);
      assert.equal(JSON.parse(stored.receipt_json).status, "approved");
      assert.equal(stored.lease_expires, 0);
      assert.equal(old.prepare("SELECT status FROM review_requests WHERE id = ?").get(request.id).status, "resolved");
      assert.equal(replacement.prepare("SELECT count(*) AS n FROM node_reviews").get().n, 0);
      assert.equal(replacement.prepare("SELECT count(*) AS n FROM review_requests").get().n, 0);
    } finally {
      replacement.close();
      old.close();
    }
    assert.deepEqual(readChatMessages(join(room, "squad.db")).map((m) => m.body), ["via-mcp"]);
  } finally {
    fs.writeFileSync(release, "");
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("opening a room below a regular file reports the invalid path", () => {
  const base = mkdtempSync(join(tmpdir(), "squad-invalid-room-path-"));
  const file = join(base, "file");
  try {
    fs.writeFileSync(file, "");
    const room = join(file, ".squad");
    const result = spawnSync(process.execPath, [entry, "send", "after"], {
      env: cliEnv(room, { SQUAD_PERSONA: "cli" }),
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /ENOTDIR/);
    assert.ok(result.stderr.includes(room), result.stderr);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("switching a room symlink moves the MCP holder, join guard, and search to the new room", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-mcp-symlink-switch-"));
  const roomA = mkdtempSync(join(base, "room-a-"));
  const roomB = mkdtempSync(join(base, "room-b-"));
  const link = join(base, "room");
  let session;
  try {
    runCli(roomA, ["send", "seed-a"], { SQUAD_PERSONA: "seed" });
    runCli(roomB, ["send", "seed-b"], { SQUAD_PERSONA: "seed" });
    symlinkSync(roomA, link);
    session = await connectMcp(link, { SQUAD_PERSONA: "mcp-a" });
    const pid = session.transport.pid;
    await callTool(session.client, "squad_send", { body: "in-a" });
    assert.match(runCli(roomA, ["who"]), new RegExp(`pid ${pid}\\b`));

    symlinkSync(roomB, `${link}.next`);
    renameSync(`${link}.next`, link);
    await callTool(session.client, "squad_send", { body: "in-b" });

    const wrongRoom = await session.client.callTool({
      name: "squad_join",
      arguments: { expected_room: roomA },
    });
    assert.equal(wrongRoom.isError, true);
    const canonicalRoomB = fs.realpathSync(roomB);
    assert.ok(wrongRoom.content[0].text.includes(`this connection serves ${JSON.stringify(canonicalRoomB)}`));
    await callTool(session.client, "squad_join", { expected_room: roomB });
    const search = await callTool(session.client, "squad_search", { query: '"seed-b"' });
    assert.equal(search.message_matches, 1);

    assert.deepEqual(readChatMessages(join(roomB, "squad.db")).map((m) => m.body), ["seed-b", "in-b"]);
    assert.doesNotMatch(runCli(roomA, ["who"]), new RegExp(`pid ${pid}\\b`));
    assert.match(runCli(roomB, ["who"]), new RegExp(`pid ${pid}\\b`));
  } finally {
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP connection returning to a room it left starts a live session", async () => {
  const base = mkdtempSync(join(tmpdir(), "squad-moved-return-"));
  const room = join(base, ".squad");
  const aside = join(base, ".squad-a");
  const second = join(base, ".squad-b");
  let session;
  try {
    session = await connectMcp(room, { SQUAD_PERSONA: "judge-persona" });
    const first = await callTool(session.client, "squad_send", { body: "one" });
    renameSync(room, aside);
    await callTool(session.client, "squad_send", { body: "two" });
    renameSync(room, second);
    renameSync(aside, room);
    const third = await callTool(session.client, "squad_send", { body: "three" });
    assert.notEqual(third.session_id, first.session_id, "returning sender needs a new live session");

    const db = new DatabaseSync(join(room, "squad.db"), { readOnly: true });
    try {
      const row = (id) => db.prepare("SELECT left_ts FROM sessions WHERE session_id = ?").get(id);
      assert.ok(row(first.session_id).left_ts, "original departure is preserved");
      assert.equal(row(third.session_id).left_ts, null, "returning sender is active");
    } finally {
      db.close();
    }

    await session.client.close();
    session = undefined;
    const after = new DatabaseSync(join(room, "squad.db"), { readOnly: true });
    try {
      assert.ok(after.prepare("SELECT left_ts FROM sessions WHERE session_id = ?").get(third.session_id).left_ts);
      assert.equal(after.prepare("SELECT COUNT(*) AS n FROM mcp_holders").get().n, 0);
    } finally {
      after.close();
    }
  } finally {
    await session?.client.close().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});
