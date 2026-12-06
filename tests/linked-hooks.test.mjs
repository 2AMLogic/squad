import test from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// A linked consumer (#357, runtime half): its hooks are reached through a
// directory link into a shared version tree, which is read-only and serves
// every consumer. The shipped hooks must therefore take the consumer from the
// harness and never from their own location, and must write nothing under
// the tree — the real launcher, inbox hook and re-entry hook, driven the way
// Claude Code drives them, against a real room.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SESSION = "11111111-2222-3333-4444-555555555555";

/** Paths under `dir` modified after `marker` was written, not following links. */
function writtenSince(dir, marker) {
  const since = statSync(marker).mtimeMs;
  const found = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (statSync(path).mtimeMs > since) found.push(path);
    }
  };
  walk(dir);
  return found;
}

/** A version tree, two consumers linked into it, and a bare harness environment. */
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "squad-linked-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "tree");
  const home = join(root, "home");
  cpSync(join(repoRoot, "hooks"), join(tree, "hooks"), { recursive: true });
  cpSync(join(repoRoot, "dist"), join(tree, "dist"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules"), join(tree, "node_modules"));
  mkdirSync(home);
  const env = { ...process.env, HOME: home, CODEX_HOME: join(root, "no-codex") };
  for (const key of Object.keys(env))
    if (key.startsWith("SQUAD_") || key === "CLAUDE_PROJECT_DIR") delete env[key];
  const marker = join(root, "marker");
  writeFileSync(marker, "");
  const consumer = (name, persona) => {
    const dir = join(root, name);
    mkdirSync(join(dir, ".claude"), { recursive: true });
    symlinkSync(join(tree, "hooks"), join(dir, ".claude/hooks"), "dir");
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            squad: {
              command: "node",
              args: [".claude/hooks/squad-mcp.mjs"],
              env: { SQUAD_DIR: ".squad", SQUAD_PERSONA: persona },
            },
          },
        },
        null,
        2,
      ) + "\n",
    );
    return dir;
  };
  const server = (dir) =>
    JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")).mcpServers.squad;
  /** The CLI of the one shared tree, run as `persona` in `dir`'s room. */
  const cli = (dir, persona, args) =>
    spawnSync(process.execPath, [join(tree, "dist/index.js"), ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, SQUAD_DIR: join(dir, ".squad"), SQUAD_PERSONA: persona },
    });
  /** One hook firing exactly as settings.json wires it, with only what Claude Code passes. */
  const fire = (dir, name, payload, extra = {}) =>
    spawnSync("bash", [join(dir, ".claude/hooks", name)], {
      cwd: dir,
      encoding: "utf8",
      input: JSON.stringify({ session_id: SESSION, cwd: dir, ...payload }),
      env: { ...env, CLAUDE_PROJECT_DIR: dir, ...extra },
      // Directed work answers at once; a persona the hook failed to resolve
      // in the consumer would see none and fall asleep instead.
      timeout: 20_000,
    });
  return { root, tree, env, marker, consumer, cli, fire };
}

async function joinRoom(env, dir) {
  const server = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")).mcpServers.squad;
  const client = new Client({ name: "linked-session", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        cwd: dir,
        env: { ...env, ...server.env },
        stderr: "pipe",
      }),
    );
    const joined = await client.callTool({ name: "squad_join", arguments: {} });
    assert.ok(!joined.isError, JSON.stringify(joined));
    return JSON.parse(joined.content[0].text);
  } finally {
    await client.close();
  }
}

test("a linked session's room opens under the consumer, and nothing under the tree changes", async (t) => {
  const f = fixture(t);
  const dir = f.consumer("alpha", "alpha");
  const joined = await joinRoom(f.env, dir);
  assert.equal(joined.db, join(dir, ".squad/squad.db"));
  assert.ok(existsSync(join(dir, ".squad/squad.db")));
  assert.deepEqual(writtenSince(f.tree, f.marker), []);
});

test("two consumers with different personas share one tree and keep separate rooms", async (t) => {
  const f = fixture(t);
  const alpha = f.consumer("alpha", "alpha");
  const beta = f.consumer("beta", "beta");
  assert.equal((await joinRoom(f.env, alpha)).db, join(alpha, ".squad/squad.db"));
  assert.equal((await joinRoom(f.env, beta)).db, join(beta, ".squad/squad.db"));
  for (const [dir, persona, text] of [
    [alpha, "alpha", "ping for alpha"],
    [beta, "beta", "pong for beta"],
  ]) {
    const sent = f.cli(dir, "codex", ["send", `@${persona} ${text}`]);
    assert.equal(sent.status, 0, sent.stderr + sent.stdout);
    // The inbox hook finds its persona and payload in the consumer it is
    // fired for, with SQUAD_DIR unset as Claude Code leaves it.
    const inbox = f.fire(dir, "squad-inbox.sh", { hook_event_name: "PostToolUse" });
    assert.equal(inbox.status, 0, inbox.stderr);
    assert.match(inbox.stdout, new RegExp(text));
    // ...and the re-entry hook blocks at once on the same directed work.
    const reentry = f.fire(dir, "squad-reentry.sh", {
      transcript_path: join(dir, "transcript.jsonl"),
      stop_hook_active: false,
    });
    assert.equal(reentry.status, 0, reentry.stderr);
    assert.match(reentry.stdout, /"decision":"block"/);
  }
  const state = (dir) => readdirSync(join(dir, ".squad/inbox")).sort();
  assert.deepEqual(state(alpha), ["alpha.json"]);
  assert.deepEqual(state(beta), ["beta.json"]);
  assert.deepEqual(writtenSince(f.tree, f.marker), []);
});

test("squad doctor in a linked consumer validates the payload beside the launcher", (t) => {
  const f = fixture(t);
  const dir = f.consumer("alpha", "alpha");
  const doctor = spawnSync(process.execPath, [join(f.tree, "dist/index.js"), "doctor"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...f.env, SQUAD_DIR: join(dir, ".squad") },
  });
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  assert.match(doctor.stdout, /\[ok\] mcp-install: 1 configured entry resolve/);
});
