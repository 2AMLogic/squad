import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredEntries, checkMcpInstall, RUNTIME_PACKAGES } from "../dist/mcp-install.js";

// Direct unit coverage for src/mcp-install.ts (#290). Every case passes an
// explicit env with a non-empty temp CODEX_HOME so nothing reads the real
// home directory (an empty CODEX_HOME would fall back to it).

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "squad-mcp-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const codexHome = join(root, "codex");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  return {
    root,
    cwd,
    codexHome,
    env: { CODEX_HOME: codexHome },
    toml: (body) => writeFileSync(join(codexHome, "config.toml"), body),
    tomlPath: join(codexHome, "config.toml"),
  };
}

test("codex config.toml [mcp_servers.squad] args yields one entry from that file", (t) => {
  const f = fixture(t);
  f.toml('[mcp_servers.squad]\nargs = ["/abs/dist/index.js"]\n');
  assert.deepEqual(configuredEntries(f.cwd, f.env), [
    { source: f.tomlPath, runtime: "/abs/dist/index.js" },
  ]);
});

test("codex section followed by another section, with command before args, still parses", (t) => {
  const f = fixture(t);
  f.toml(
    '[mcp_servers.squad]\ncommand = "node"\nargs = ["/abs/dist/index.js", "--x"]\n\n[mcp_servers.other]\nargs = ["/other/index.js"]\n',
  );
  const entries = configuredEntries(f.cwd, f.env);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].runtime, "/abs/dist/index.js");
});

test("an args line belonging to a later section is not picked up", (t) => {
  const f = fixture(t);
  f.toml('[mcp_servers.squad]\ncommand = "node"\n\n[mcp_servers.other]\nargs = ["/other/index.js"]\n');
  assert.deepEqual(configuredEntries(f.cwd, f.env), []);
});

test("lines inside multiline Codex strings do not end the Squad table or supply its args", (t) => {
  const f = fixture(t);
  for (const delimiter of ['"""', "'''"]) {
    f.toml([
      "[mcp_servers.squad]",
      'command = "node"',
      `env.OPTIONS = ${delimiter}`,
      '  ["one", "two"]',
      "[mcp_servers.other]",
      'args = ["/inside-string.js"]',
      delimiter,
      'args = ["/abs/dist/index.js"]',
    ].join("\n"));
    assert.deepEqual(configuredEntries(f.cwd, f.env), [
      { source: f.tomlPath, runtime: "/abs/dist/index.js" },
    ]);
  }
});

test("a Squad header inside a multiline string does not configure a server", (t) => {
  const f = fixture(t);
  f.toml('description = """\n[mcp_servers.squad]\nargs = ["/inside-string.js"]\n"""\n');
  assert.deepEqual(configuredEntries(f.cwd, f.env), []);
});

test("escaped backslashes and quotes in the codex arg are unescaped", (t) => {
  const f = fixture(t);
  // TOML text: "/tmp/a\\b/index.js" -> /tmp/a\b/index.js (absolute on POSIX)
  f.toml('[mcp_servers.squad]\nargs = ["/tmp/a\\\\b/index.js"]\n');
  assert.equal(configuredEntries(f.cwd, f.env)[0].runtime, "/tmp/a\\b/index.js");
  f.toml('[mcp_servers.squad]\nargs = ["/tmp/a\\"q/index.js"]\n');
  assert.equal(configuredEntries(f.cwd, f.env)[0].runtime, '/tmp/a"q/index.js');
});

test("a relative first codex arg is ignored", (t) => {
  const f = fixture(t);
  f.toml('[mcp_servers.squad]\nargs = ["dist/index.js"]\n');
  assert.deepEqual(configuredEntries(f.cwd, f.env), []);
});

test(".mcp.json relative SQUAD_RUNTIME resolves against the .mcp.json directory", (t) => {
  const f = fixture(t);
  const mcp = join(f.cwd, ".mcp.json");
  writeFileSync(mcp, JSON.stringify({ mcpServers: { squad: { env: { SQUAD_RUNTIME: "rt/dist/index.js" } } } }));
  assert.deepEqual(configuredEntries(f.cwd, f.env), [
    { source: mcp, runtime: join(f.cwd, "rt/dist/index.js") },
  ]);
});

test(".mcp.json squad server without SQUAD_RUNTIME yields the release default entry (#347)", (t) => {
  const f = fixture(t);
  const mcp = join(f.cwd, ".mcp.json");
  writeFileSync(
    mcp,
    JSON.stringify({ mcpServers: { squad: { command: "node", args: [".claude/hooks/squad-mcp.mjs"], env: { SQUAD_DIR: ".squad" } } } }),
  );
  const home = join(f.root, "squad-home");
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), [
    { source: mcp, runtime: join(home, "current/dist/index.js") },
  ]);
  // An env-level runtime means the launcher will not use the default.
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home, SQUAD_RUNTIME: "/x/index.js" }), []);
  // A server that is not the managed launcher is not given a default.
  writeFileSync(mcp, JSON.stringify({ mcpServers: { squad: { command: "node", args: ["/other/server.js"] } } }));
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), []);
  // No squad server at all: nothing to validate.
  writeFileSync(mcp, JSON.stringify({ mcpServers: { other: {} } }));
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), []);
});

test(".mcp.json squad server without SQUAD_RUNTIME resolves the launcher's own tree before the release default (#357)", (t) => {
  const f = fixture(t);
  const mcp = join(f.cwd, ".mcp.json");
  const home = join(f.root, "squad-home");
  // A linked consumer: .claude/hooks is a directory link into a version tree.
  const tree = join(f.root, "tree");
  mkdirSync(join(tree, "hooks"), { recursive: true });
  mkdirSync(join(tree, "dist"), { recursive: true });
  writeFileSync(join(tree, "hooks/squad-mcp.mjs"), "");
  writeFileSync(join(tree, "dist/index.js"), "");
  mkdirSync(join(f.cwd, ".claude"));
  symlinkSync(join(tree, "hooks"), join(f.cwd, ".claude/hooks"), "dir");
  writeFileSync(
    mcp,
    JSON.stringify({ mcpServers: { squad: { command: "node", args: [".claude/hooks/squad-mcp.mjs"], env: { SQUAD_DIR: ".squad" } } } }),
  );
  const sibling = join(realpathSync(tree), "dist/index.js");
  // The payload beside the launcher, as the launcher itself resolves it.
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), [
    { source: mcp, runtime: sibling },
  ]);
  // A recorded runtime still comes first.
  writeFileSync(
    mcp,
    JSON.stringify({ mcpServers: { squad: { command: "node", args: [".claude/hooks/squad-mcp.mjs"], env: { SQUAD_RUNTIME: "/a/dist/index.js" } } } }),
  );
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), [
    { source: mcp, runtime: "/a/dist/index.js" },
  ]);
  // A tree without its build has nothing beside the launcher: the release default.
  rmSync(sibling);
  writeFileSync(
    mcp,
    JSON.stringify({ mcpServers: { squad: { command: "node", args: [".claude/hooks/squad-mcp.mjs"], env: { SQUAD_DIR: ".squad" } } } }),
  );
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), [
    { source: mcp, runtime: join(home, "current/dist/index.js") },
  ]);
});

test("a linked channel with a runtime still needs its configured MCP launcher", (t) => {
  const f = fixture(t);
  const channel = join(f.root, "channel");
  install(channel);
  writeFileSync(join(f.cwd, ".mcp.json"), JSON.stringify({
    mcpServers: { squad: { command: "node", args: ["-e", "", "squad-mcp", channel] } },
  }));
  const check = () => checkMcpInstall(configuredEntries(f.cwd, f.env));
  const missing = check();
  assert.equal(missing.ok, false);
  assert.ok(missing.detail.includes(join(channel, "hooks/squad-mcp.mjs")), missing.detail);
  mkdirSync(join(channel, "hooks"));
  writeFileSync(join(channel, "hooks/squad-mcp.mjs"), "");
  assert.equal(check().ok, true);
});

test("unparseable .mcp.json yields no entry and does not throw", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.cwd, ".mcp.json"), "{ not json");
  assert.deepEqual(configuredEntries(f.cwd, f.env), []);
});

test("both sources present give two entries", (t) => {
  const f = fixture(t);
  writeFileSync(
    join(f.cwd, ".mcp.json"),
    JSON.stringify({ mcpServers: { squad: { env: { SQUAD_RUNTIME: "/a/dist/index.js" } } } }),
  );
  f.toml('[mcp_servers.squad]\nargs = ["/b/dist/index.js"]\n');
  const entries = configuredEntries(f.cwd, f.env);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((e) => e.runtime).sort(), ["/a/dist/index.js", "/b/dist/index.js"]);
});

test(".agents/mcp_config.json relative SQUAD_RUNTIME and linked launcher resolve against the workspace root (#397)", (t) => {
  const f = fixture(t);
  const home = join(f.root, "squad-home");
  mkdirSync(join(f.cwd, ".agents"), { recursive: true });
  const agPath = join(f.cwd, ".agents/mcp_config.json");

  // Relative SQUAD_RUNTIME resolves against f.cwd, not f.cwd/.agents.
  writeFileSync(
    agPath,
    JSON.stringify({
      mcpServers: {
        squad: {
          command: "node",
          args: [".claude/hooks/squad-mcp.mjs"],
          env: { SQUAD_DIR: ".squad", SQUAD_RUNTIME: "../squad/dist/index.js" },
        },
      },
    }),
  );
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), [
    { source: agPath, runtime: join(f.root, "squad/dist/index.js") },
  ]);

  // Linked launcher (.claude/hooks/squad/squad-mcp.mjs) without SQUAD_RUNTIME resolves sibling tree.
  const tree = join(f.root, "ag-tree");
  mkdirSync(join(tree, "hooks"), { recursive: true });
  mkdirSync(join(tree, "dist"), { recursive: true });
  writeFileSync(join(tree, "hooks/squad-mcp.mjs"), "");
  writeFileSync(join(tree, "dist/index.js"), "");
  mkdirSync(join(f.cwd, ".claude/hooks"), { recursive: true });
  symlinkSync(join(tree, "hooks"), join(f.cwd, ".claude/hooks/squad"), "dir");
  writeFileSync(
    agPath,
    JSON.stringify({
      mcpServers: {
        squad: {
          command: "node",
          args: [".claude/hooks/squad/squad-mcp.mjs"],
          env: { SQUAD_DIR: ".squad" },
        },
      },
    }),
  );
  assert.deepEqual(configuredEntries(f.cwd, { ...f.env, SQUAD_HOME: home }), [
    { source: agPath, runtime: join(realpathSync(tree), "dist/index.js") },
  ]);

  // Unparseable .agents/mcp_config.json yields no entry and does not throw.
  writeFileSync(agPath, "{ broken");
  assert.deepEqual(configuredEntries(f.cwd, f.env), []);
});

test("all three sources (.mcp.json, .agents/mcp_config.json, Codex config.toml) yield three entries (#397)", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, ".agents"), { recursive: true });
  writeFileSync(
    join(f.cwd, ".mcp.json"),
    JSON.stringify({ mcpServers: { squad: { env: { SQUAD_RUNTIME: "/a/dist/index.js" } } } }),
  );
  writeFileSync(
    join(f.cwd, ".agents/mcp_config.json"),
    JSON.stringify({ mcpServers: { squad: { env: { SQUAD_RUNTIME: "/b/dist/index.js" } } } }),
  );
  f.toml('[mcp_servers.squad]\nargs = ["/c/dist/index.js"]\n');
  const entries = configuredEntries(f.cwd, f.env);
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((e) => e.runtime).sort(),
    ["/a/dist/index.js", "/b/dist/index.js", "/c/dist/index.js"],
  );
});

test("a codex arg with a non-JSON escape does not throw out of configuredEntries", (t) => {
  const f = fixture(t);
  f.toml('[mcp_servers.squad]\nargs = ["/tmp/\\x41/index.js"]\n');
  assert.doesNotThrow(() => configuredEntries(f.cwd, f.env));
});

// --- checkMcpInstall ---------------------------------------------------

function install(root, { packages = RUNTIME_PACKAGES, nodeModulesAt = root, git = false } = {}) {
  const dist = join(root, "dist");
  mkdirSync(dist, { recursive: true });
  const runtime = join(dist, "index.js");
  writeFileSync(runtime, "");
  for (const p of packages) {
    const dir = join(nodeModulesAt, "node_modules", p);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
  }
  if (git) mkdirSync(join(root, ".git"));
  return runtime;
}

test("checkMcpInstall: no entries is ok with the 'no configured' detail", () => {
  const r = checkMcpInstall([]);
  assert.equal(r.name, "mcp-install");
  assert.equal(r.ok, true);
  assert.match(r.detail, /no configured squad MCP entry/);
});

test("checkMcpInstall: a missing runtime path is not ok and names the path", (t) => {
  const f = fixture(t);
  const runtime = join(f.root, "gone", "dist", "index.js");
  const r = checkMcpInstall([{ source: "src-x", runtime }]);
  assert.equal(r.ok, false);
  assert.ok(r.detail.includes(runtime));
  assert.match(r.detail, /does not exist/);
});

test("checkMcpInstall: packages resolved from a parent node_modules are ok", (t) => {
  const f = fixture(t);
  const inst = join(f.root, "outer", "inner");
  const runtime = install(inst, { nodeModulesAt: join(f.root, "outer") });
  const r = checkMcpInstall([{ source: "s", runtime }]);
  assert.equal(r.ok, true);
  assert.match(r.detail, /1 configured entry resolve/);
});

test("checkMcpInstall: unresolvable packages are not ok", (t) => {
  const f = fixture(t);
  const runtime = install(join(f.root, "inst"), { packages: ["zod"] });
  const r = checkMcpInstall([{ source: "s", runtime }]);
  assert.equal(r.ok, false);
  assert.match(r.detail, /cannot resolve @modelcontextprotocol\/sdk/);
});

test("checkMcpInstall: .git beside dist/ is ok with a warning detail", (t) => {
  const f = fixture(t);
  const runtime = install(join(f.root, "clone"), { git: true });
  const r = checkMcpInstall([{ source: "s", runtime }]);
  assert.equal(r.ok, true);
  assert.match(r.detail, /^warning: /);
  assert.match(r.detail, /development clone/);
});
