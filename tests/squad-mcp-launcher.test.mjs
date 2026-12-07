import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const launcher = new URL("../hooks/squad-mcp.mjs", import.meta.url).pathname;

function setup(mcpEnv) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "squad-launcher-")));
  mkdirSync(join(repo, ".claude/hooks"), { recursive: true });
  cpSync(launcher, join(repo, ".claude/hooks/squad-mcp.mjs"));
  for (const name of ["fallback", "real"])
    writeFileSync(join(repo, `${name}.mjs`), `console.log("ran-${name}");\n`);
  if (mcpEnv)
    writeFileSync(
      join(repo, ".mcp.json"),
      JSON.stringify({ mcpServers: { squad: { env: mcpEnv } } }),
    );
  return repo;
}

function run(repo, env, cwd = repo) {
  const clean = { ...process.env };
  delete clean.SQUAD_RUNTIME;
  delete clean.SQUAD_DIR;
  delete clean.SQUAD_HOME;
  // The launcher takes the consumer from CLAUDE_PROJECT_DIR when a harness
  // sets it; these cases model one that does not, wherever the suite runs.
  delete clean.CLAUDE_PROJECT_DIR;
  // Never let the default release location reach the real home directory.
  return spawnSync(process.execPath, [join(repo, ".claude/hooks/squad-mcp.mjs")], {
    encoding: "utf8",
    cwd,
    env: { ...clean, HOME: join(repo, "no-home"), ...env },
  });
}

test("env set: real env value wins over .mcp.json", () => {
  const repo = setup({ SQUAD_RUNTIME: "fallback.mjs" });
  const r = run(repo, { SQUAD_RUNTIME: "real.mjs" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-real/);
});

test("env unset: falls back to .mcp.json, relative to repo root", () => {
  const repo = setup({ SQUAD_RUNTIME: "fallback.mjs" });
  const r = run(repo, {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-fallback/);
});

test("neither source and no release install: names the default path it looked for", () => {
  for (const repo of [setup(null), setup({ OTHER: "x" })]) {
    const r = run(repo, {});
    assert.equal(r.status, 1);
    assert.match(r.stderr, /MCP runtime not found/);
    assert.ok(
      r.stderr.includes(join(repo, "no-home/.local/share/squad/current/dist/index.js")),
      r.stderr,
    );
  }
});

function releaseAt(root) {
  mkdirSync(join(root, "current/dist"), { recursive: true });
  writeFileSync(join(root, "current/dist/index.js"), 'console.log("ran-release");\n');
}

test("neither source: defaults to ~/.local/share/squad/current of the running user (#347)", () => {
  const repo = setup({ SQUAD_DIR: ".squad" });
  releaseAt(join(repo, "no-home/.local/share/squad"));
  const r = run(repo, {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-release/);
});

test("neither source: SQUAD_HOME relocates the default release install (#347)", () => {
  const repo = setup(null);
  releaseAt(join(repo, "custom-home"));
  const r = run(repo, { SQUAD_HOME: join(repo, "custom-home") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-release/);
});

test("explicit env and .mcp.json values still beat the release default (#347)", () => {
  const repo = setup({ SQUAD_RUNTIME: "fallback.mjs" });
  releaseAt(join(repo, "no-home/.local/share/squad"));
  assert.match(run(repo, {}).stdout, /ran-fallback/);
  assert.match(run(repo, { SQUAD_RUNTIME: "real.mjs" }).stdout, /ran-real/);
});

test("partial: SQUAD_RUNTIME from env, SQUAD_DIR from .mcp.json", () => {
  const repo = setup({ SQUAD_RUNTIME: "fallback.mjs", SQUAD_DIR: ".squad-room" });
  writeFileSync(
    join(repo, "real.mjs"),
    `console.log("ran-real"); console.log("dir=" + process.env.SQUAD_DIR);\n`,
  );
  const r = run(repo, { SQUAD_RUNTIME: "real.mjs" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-real/);
  // The fallback relative SQUAD_DIR is anchored to the repo root, not the cwd.
  assert.match(r.stdout, /^dir=\/.*[\\/]\.squad-room$/m);
});

test("startup diagnostic goes to stderr, stdout stays the runtime's", () => {
  const repo = setup({ SQUAD_RUNTIME: "real.mjs" });
  const r = run(repo, {});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "ran-real\n");
  assert.match(r.stderr, /squad: starting MCP runtime .*real\.mjs \(node v[\d.]+, SQUAD_DIR=\(unset\)\)/);
});

test("runtime that throws on import: names the step and exits 1", () => {
  const repo = setup({ SQUAD_RUNTIME: "real.mjs" });
  writeFileSync(join(repo, "real.mjs"), `throw new Error("boom");\n`);
  const r = run(repo, {});
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /squad: failed to load MCP runtime .*real\.mjs: boom/);
});

test("missing runtime: existing message unchanged", () => {
  const repo = setup({ SQUAD_RUNTIME: "nope.mjs" });
  const r = run(repo, {});
  assert.equal(r.status, 1);
  assert.match(r.stderr, /MCP runtime not found; looked for/);
});

// --- consumer-independent resolution (#357: linked install) -----------------
//
// A linked consumer reaches the launcher through a directory symlink into a
// shared, read-only version tree. Node hands the launcher its real location
// in that tree, so the consumer has to come from the working directory (or
// CLAUDE_PROJECT_DIR), and the tree may only ever answer for its own payload.

/** A version tree (hooks/ + dist/) whose hooks/ is linked into `repo`'s .claude/hooks. */
function linked(runtimeBody) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "squad-launcher-")));
  const tree = realpathSync(mkdtempSync(join(tmpdir(), "squad-launcher-tree-")));
  mkdirSync(join(tree, "hooks"), { recursive: true });
  mkdirSync(join(tree, "dist"), { recursive: true });
  cpSync(launcher, join(tree, "hooks/squad-mcp.mjs"));
  writeFileSync(join(tree, "dist/index.js"), runtimeBody);
  mkdirSync(join(repo, ".claude"), { recursive: true });
  symlinkSync(join(tree, "hooks"), join(repo, ".claude/hooks"), "dir");
  return { repo, tree };
}

const report = (tag) =>
  `console.log("ran-${tag}"); console.log("dir=" + (process.env.SQUAD_DIR ?? "(unset)"));\n`;

test("linked: the consumer is the working directory, the runtime the launcher's own tree", () => {
  const { repo, tree } = linked(report("tree"));
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({ mcpServers: { squad: { env: { SQUAD_DIR: ".squad" } } } }),
  );
  const r = run(repo, {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-tree/);
  // The relative room is anchored to the consumer, never to the link root.
  assert.equal(r.stdout.match(/^dir=(.*)$/m)[1], join(repo, ".squad"));
  assert.equal(existsSync(join(tree, ".squad")), false);
});

test("linked: CLAUDE_PROJECT_DIR names the consumer when the working directory is elsewhere", () => {
  const { repo } = linked(report("tree"));
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({ mcpServers: { squad: { env: { SQUAD_DIR: ".squad" } } } }),
  );
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "squad-launcher-elsewhere-")));
  const r = run(repo, { CLAUDE_PROJECT_DIR: repo }, elsewhere);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-tree/);
  assert.equal(r.stdout.match(/^dir=(.*)$/m)[1], join(repo, ".squad"));
});

test("cwd in a subdirectory, CLAUDE_PROJECT_DIR unset: walks up to the consumer's .mcp.json", () => {
  const repo = setup({ SQUAD_RUNTIME: "fallback.mjs", SQUAD_DIR: ".squad" });
  writeFileSync(join(repo, "fallback.mjs"), report("fallback"));
  const sub = join(repo, "packages/app");
  mkdirSync(sub, { recursive: true });
  const r = run(repo, {}, sub);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-fallback/);
  // Anchored to the consumer the walk found, not to the subdirectory.
  assert.equal(r.stdout.match(/^dir=(.*)$/m)[1], join(repo, ".squad"));
  assert.equal(existsSync(join(sub, ".squad")), false);
});

test("no .mcp.json anywhere and cwd in a subdirectory: starts from the tree and leaves the room to the runtime", () => {
  const { repo, tree } = linked(
    `console.log("ran-tree"); console.log("dir=" + (process.env.SQUAD_DIR ?? "(unset)")); console.log("cwd=" + process.cwd());\n`,
  );
  const sub = join(repo, "a/b");
  mkdirSync(sub, { recursive: true });
  const r = run(repo, {}, sub);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.split("\n");
  assert.equal(out[0], "ran-tree");
  assert.equal(out[1], "dir=(unset)");
  assert.equal(out[2], `cwd=${sub}`);
  assert.match(r.stderr, /starting MCP runtime .*tree.*\/dist\/index\.js/);
  assert.equal(existsSync(join(tree, ".squad")), false);
});

test("precedence: env beats .mcp.json, which beats the launcher's own tree, which beats the release default", () => {
  const { repo } = linked(report("tree"));
  for (const name of ["real"])
    writeFileSync(join(repo, `${name}.mjs`), report(name));
  releaseAt(join(repo, "no-home/.local/share/squad"));
  // Nothing recorded: the tree's own payload, not the release install.
  assert.match(run(repo, {}).stdout, /ran-tree/);
  // A value recorded in .mcp.json names a different runtime: that wins.
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({ mcpServers: { squad: { env: { SQUAD_RUNTIME: "real.mjs" } } } }),
  );
  assert.match(run(repo, {}).stdout, /ran-real/);
  assert.match(run(repo, { SQUAD_RUNTIME: "real.mjs" }).stdout, /ran-real/);
});

test("linked: a tree without its build names the sibling it looked for", () => {
  const { repo, tree } = linked("");
  rmSync(join(tree, "dist"), { recursive: true });
  const r = run(repo, {});
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes(join(tree, "dist/index.js")), r.stderr);
  assert.ok(
    r.stderr.includes(join(repo, "no-home/.local/share/squad/current/dist/index.js")),
    r.stderr,
  );
});

test(".agents/mcp_config.json resolves consumer root and fallback env when .mcp.json is absent (#397)", () => {
  const repo = setup(null);
  writeFileSync(join(repo, "fallback.mjs"), report("fallback"));
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(
    join(repo, ".agents/mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        squad: {
          env: { SQUAD_RUNTIME: "fallback.mjs", SQUAD_DIR: ".squad" },
        },
      },
    }),
  );
  const sub = join(repo, "packages/app");
  mkdirSync(sub, { recursive: true });
  const r = run(repo, {}, sub);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran-fallback/);
  assert.equal(r.stdout.match(/^dir=(.*)$/m)[1], join(repo, ".squad"));
  assert.equal(existsSync(join(sub, ".squad")), false);
});
