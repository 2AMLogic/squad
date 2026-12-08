import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = resolve(".");
const installSh = resolve("install.sh");
const uninstallSh = resolve("uninstall.sh");
const version = readFileSync("VERSION", "utf8").trim();
const SESSION = "22222222-3333-4444-5555-666666666666";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "squad-link-install-")));
const linkRoot = join(scratch, "link-root");
const toolRoot = join(linkRoot, "squad");
const stableChannel = join(toolRoot, "stable");
const versionsRoot = join(toolRoot, "versions");
const versionTree = join(versionsRoot, version);
const fakeHome = join(scratch, "home");
const hookBody = '[ -f "$h" ] && exec bash "$h"; exit 0';
const hookRunner = join(scratch, "run-linked-hook.sh");
writeFileSync(hookRunner, 'h="$1"; ' + hookBody + "\n");
mkdirSync(linkRoot, { recursive: true });
mkdirSync(fakeHome, { recursive: true });

const baseEnv = {
  ...process.env,
  HOME: fakeHome,
  CODEX_HOME: join(scratch, "codex-home"),
  SQUAD_HEAL_ROOT: scratch,
  SQUAD_DEV: "1",
};
for (const key of Object.keys(baseEnv)) {
  if (key.startsWith("SQUAD_") && !["SQUAD_HEAL_ROOT", "SQUAD_DEV"].includes(key))
    delete baseEnv[key];
}
delete baseEnv.CLAUDE_PROJECT_DIR;

function run(cmd, args, opts = {}) {
  const { cwd = scratch, env = baseEnv, code = 0, input } = opts;
  const result = spawnSync(cmd, args, {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (code !== null) {
    assert.equal(
      result.status,
      code,
      `expected exit ${code}, got ${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  return result;
}

function quotedPath(path) {
  return "'" + path.replaceAll("'", "'\"'\"'") + "'";
}

function expectedHookCommand(path) {
  return `h=${quotedPath(path)}; ${hookBody}`;
}

// Verify the installed hook command and run its shell body with the fixture
// path as an argument. No path from TMPDIR is evaluated as shell source.
function runLinkedHook(command, channelRoot, name, opts) {
  const path = join(channelRoot, "hooks", name);
  assert.equal(command, expectedHookCommand(path));
  return run("sh", [hookRunner, path], opts);
}

function initGitRepo(name) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  run("git", ["init", "-q"], { cwd: dir });
  run("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  run("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = join(d, entry.name);
      const st = lstatSync(p);
      out.push(
        `${p} ${st.isSymbolicLink() ? `L:${readlinkSync(p)}` : st.isDirectory() ? "D" : `F:${st.size}`} ${st.mode} ${st.mtimeMs}`,
      );
      if (entry.isDirectory()) walk(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.join("\n");
}

async function joinViaMcpJson(consumerDir, env = baseEnv) {
  const server = JSON.parse(
    readFileSync(join(consumerDir, ".mcp.json"), "utf8"),
  ).mcpServers.squad;
  const client = new Client({ name: "link-install-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: server.args,
        cwd: consumerDir,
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

test.before(() => {
  run("bash", [
    installSh,
    "--host",
    "--root",
    linkRoot,
    "--channel",
    "stable",
  ]);
});

test.after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test("L3/L5/L8 contract spot-check: only directory symlinks for payload, exact count, L5 metadata, no version or sidecar", () => {
  const consumer = initGitRepo("spot-check");
  const res = run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
  assert.match(res.stdout, /5 directory links/);

  // Stage and inspect git ls-files -s
  run("git", ["add", "-A"], { cwd: consumer });
  const ls = run("git", ["ls-files", "-s"], { cwd: consumer }).stdout
    .trim()
    .split("\n")
    .map((line) => {
      const [meta, path] = line.split("\t");
      const [mode] = meta.split(" ");
      return { mode, path };
    });

  const symlinks = ls.filter((e) => e.mode === "120000");
  assert.deepEqual(
    symlinks.map((e) => e.path).sort(),
    [
      ".agents/skills/squad",
      ".claude/commands/squad",
      ".claude/hooks/squad",
      ".claude/skills/squad",
      ".opencode/commands/squad",
    ],
  );
  assert.equal(symlinks.length, 5, "layout_version 1 commits 5 directory links");

  const expectedTargets = {
    ".claude/skills/squad": join(stableChannel, "skills/squad"),
    ".agents/skills/squad": join(stableChannel, "skills/squad"),
    ".claude/commands/squad": join(stableChannel, "commands/squad"),
    ".claude/hooks/squad": join(stableChannel, "hooks"),
    ".opencode/commands/squad": join(stableChannel, "opencode/commands"),
  };
  for (const [rel, target] of Object.entries(expectedTargets)) {
    const abs = join(consumer, rel);
    assert.ok(lstatSync(abs).isSymbolicLink(), `${rel} must be a symlink`);
    assert.equal(readlinkSync(abs), target);
    assert.ok(readlinkSync(abs).startsWith("/"), `${rel} target must be absolute`);
    assert.equal(readlinkSync(abs).includes(version), false, "link target must go through channel, not version");
  }

  // OpenCode adapters preserve /squad-* command names through the single subdirectory link
  for (const wf of ["join", "wait", "goals", "card", "clear", "prune", "fanout", "steward"]) {
    const text = readFileSync(
      join(consumer, `.opencode/commands/squad/squad-${wf}.md`),
      "utf8",
    );
    assert.match(text, new RegExp(`^name: squad-${wf}$`, "m"));
  }

  // No copied payload files or C6 sidecar
  const regularPaths = ls.filter((e) => e.mode !== "120000").map((e) => e.path).sort();
  assert.deepEqual(regularPaths, [
    ".agents/mcp_config.json",
    ".claude/squad-install-metadata.json",
    ".gitignore",
    ".mcp.json",
    "AGENTS.md",
    "CLAUDE.md",
    "opencode.json",
  ]);
  assert.equal(existsSync(join(consumer, ".claude/skills/squad/.install-local.json")), false);
  assert.equal(existsSync(join(consumer, ".claude/hooks/squad-mcp.mjs")), false);

  // L5 tracked metadata: exact 5 fields, no version/commit
  const meta = JSON.parse(
    readFileSync(join(consumer, ".claude/squad-install-metadata.json"), "utf8"),
  );
  assert.deepEqual(meta, {
    mode: "linked",
    link_root: linkRoot,
    channel: "stable",
    layout_version: 1,
    min_version: version,
  });
  assert.equal("version" in meta, false);
  assert.equal("commit" in meta, false);

  // Merged files name channel path and state no version and no SQUAD_RUNTIME
  for (const file of [".mcp.json", ".agents/mcp_config.json", "opencode.json", "CLAUDE.md", "AGENTS.md"]) {
    const text = readFileSync(join(consumer, file), "utf8");
    assert.equal(text.includes(version), false, `${file} must not state version`);
  }
  const mcp = JSON.parse(readFileSync(join(consumer, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.squad.env.SQUAD_RUNTIME, undefined);
  assert.ok(mcp.mcpServers.squad.args.includes(stableChannel));
  const ag = JSON.parse(readFileSync(join(consumer, ".agents/mcp_config.json"), "utf8"));
  assert.equal(ag.mcpServers.squad.command, "node");
  assert.deepEqual(ag.mcpServers.squad.args, [".claude/hooks/squad/squad-mcp.mjs"]);
  assert.equal(ag.mcpServers.squad.env.SQUAD_RUNTIME, undefined);
  assert.equal(ag.mcpServers.squad.env.SQUAD_DIR, ".squad");
  assert.equal(ag.mcpServers.squad.timeoutSeconds, 300);
  assert.equal(Object.keys(ag.mcpServers.squad.tools).length, 8);
  const oc = JSON.parse(readFileSync(join(consumer, "opencode.json"), "utf8"));
  assert.equal(oc.mcp.squad.environment.SQUAD_RUNTIME, undefined);
  assert.ok(oc.mcp.squad.command.includes(stableChannel));

  // .gitignore records .squad/ only (no C6 sidecar line)
  const gi = readFileSync(join(consumer, ".gitignore"), "utf8").trim().split("\n");
  assert.deepEqual(gi, [".squad/"]);

  // No global Codex mutations or npm link
  assert.equal(existsSync(baseEnv.CODEX_HOME), false);

  // Re-running --link is idempotent and --check passes
  const before = snapshot(consumer);
  run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
  assert.equal(snapshot(consumer), before);
  run("bash", [installSh, "--check", consumer]);
  run("bash", [installSh, "--link", "--root", linkRoot, "--check", consumer]);

  // --no-opencode commits 4 directory links and omits opencode.json
  const noOc = initGitRepo("spot-no-opencode");
  run("bash", [installSh, "--link", "--root", linkRoot, "--no-opencode", noOc]);
  run("git", ["add", "-A"], { cwd: noOc });
  const noOcLinks = run("git", ["ls-files", "-s"], { cwd: noOc }).stdout
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("120000 "));
  assert.equal(noOcLinks.length, 4);
  assert.equal(existsSync(join(noOc, "opencode.json")), false);
  assert.equal(existsSync(join(noOc, ".opencode")), false);
});

test("L3 preflight refuses unowned files, pins, modified files, unowned symlinks, and missing channel with zero writes", () => {
  // Unowned file in target directory
  const unowned = initGitRepo("refuse-unowned");
  mkdirSync(join(unowned, ".claude/skills/squad"), { recursive: true });
  writeFileSync(join(unowned, ".claude/skills/squad/custom.md"), "my custom skill\n");
  const beforeUnowned = snapshot(unowned);
  const r1 = run("bash", [installSh, "--link", "--root", linkRoot, unowned], { code: 1 });
  assert.match(r1.stderr, /custom\.md/);
  assert.equal(snapshot(unowned), beforeUnowned);

  const emptyDir = initGitRepo("refuse-empty-directory");
  mkdirSync(join(emptyDir, ".claude/commands/squad/personal-commands"), { recursive: true });
  const beforeEmpty = snapshot(emptyDir);
  const empty = run("bash", [installSh, "--link", "--root", linkRoot, emptyDir], { code: 1 });
  assert.match(empty.stderr, /personal-commands/);
  assert.equal(snapshot(emptyDir), beforeEmpty);

  // Pins in resync-ignore
  const pinned = initGitRepo("refuse-pins");
  mkdirSync(join(pinned, ".claude/skills/squad"), { recursive: true });
  writeFileSync(
    join(pinned, ".claude/skills/squad/resync-ignore"),
    "# local pin\nSKILL.md\nreferences/join.md\n",
  );
  const beforePinned = snapshot(pinned);
  const r2 = run("bash", [installSh, "--link", "--root", linkRoot, pinned], { code: 1 });
  assert.match(r2.stderr, /resync-ignore/);
  assert.match(r2.stderr, /SKILL\.md/);
  assert.equal(snapshot(pinned), beforePinned);

  // Unowned symlink at target path
  const badLink = initGitRepo("refuse-symlink");
  mkdirSync(join(badLink, ".claude/hooks"), { recursive: true });
  symlinkSync("/tmp/elsewhere", join(badLink, ".claude/hooks/squad"));
  const beforeLink = snapshot(badLink);
  const r3 = run("bash", [installSh, "--link", "--root", linkRoot, badLink], { code: 1 });
  assert.match(r3.stderr, /unowned symlink.*\.claude\/hooks\/squad/);
  assert.equal(snapshot(badLink), beforeLink);

  // Missing channel names root and --host command
  const missingChan = initGitRepo("refuse-missing-chan");
  const r4 = run(
    "bash",
    [installSh, "--link=canary", "--root", linkRoot, missingChan],
    { code: 1 },
  );
  assert.match(r4.stderr, new RegExp(linkRoot.replaceAll("/", "\\/")));
  assert.match(r4.stderr, /install\.sh --host --root .* --channel canary/);
  assert.equal(existsSync(join(missingChan, ".claude")), false);

  // --dry-run writes nothing on clean repo
  const dry = initGitRepo("dry-run-clean");
  const beforeDry = snapshot(dry);
  const r5 = run("bash", [installSh, "--link", "--root", linkRoot, "--dry-run", dry]);
  assert.match(r5.stdout, /dry-run: no files changed/);
  assert.equal(snapshot(dry), beforeDry);

  // Invalid CLI combinations
  for (const [cmd, args, re] of [
    [installSh, ["--link=", "--root", linkRoot, dry], /requires a channel name/],
    [installSh, ["--link=versions", "--root", linkRoot, dry], /invalid channel name/],
    [installSh, ["--link", "--root", "relative/path", dry], /--root must be an absolute path/],
    [uninstallSh, ["--link", dry], /--link is an install option/],
  ]) {
    const res = run("bash", [cmd, ...args], { code: 1 });
    assert.match(res.stderr, re);
  }
});

test("L4/L8 end-to-end: two linked consumers isolate rooms and personas, host tree stays untouched, activating a new version changes nothing in consumers", async () => {
  const alpha = initGitRepo("consumer-alpha");
  const beta = initGitRepo("consumer-beta");
  run("bash", [installSh, "--link", "--root", linkRoot, "--reentry", "--inbox", alpha], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "alpha" },
  });
  run("bash", [installSh, "--link", "--root", linkRoot, "--reentry", "--inbox", beta], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "beta" },
  });
  for (const dir of [alpha, beta]) {
    run("git", ["add", "-A"], { cwd: dir });
    run("git", ["commit", "-q", "-m", "link squad"], { cwd: dir });
  }

  // settings.json names the channel path and states no version
  const alphaSettings = readFileSync(join(alpha, ".claude/settings.json"), "utf8");
  assert.ok(alphaSettings.includes(stableChannel));
  assert.equal(alphaSettings.includes(version), false);

  const hostBefore = snapshot(linkRoot);

  // Open rooms from both linked consumers via their generated .mcp.json
  const joinedAlpha = await joinViaMcpJson(alpha);
  const joinedBeta = await joinViaMcpJson(beta);
  assert.equal(joinedAlpha.db, join(alpha, ".squad/squad.db"));
  assert.equal(joinedBeta.db, join(beta, ".squad/squad.db"));
  assert.ok(existsSync(join(alpha, ".squad/squad.db")));
  assert.ok(existsSync(join(beta, ".squad/squad.db")));

  // Verify each configured hook and run it in its consumer.
  for (const [dir, persona, msg] of [
    [alpha, "alpha", "hello alpha only"],
    [beta, "beta", "hello beta only"],
  ]) {
    run(
      process.execPath,
      [join(stableChannel, "dist/index.js"), "send", `@${persona} ${msg}`],
      {
        cwd: dir,
        env: { ...baseEnv, SQUAD_DIR: join(dir, ".squad"), SQUAD_PERSONA: "codex" },
      },
    );
    const settings = JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8"));
    const inboxCmd = settings.hooks.PostToolUse[0].hooks[0].command;
    const inboxRes = runLinkedHook(inboxCmd, stableChannel, "squad-inbox.sh", {
      cwd: dir,
      env: { ...baseEnv, CLAUDE_PROJECT_DIR: dir },
      input: JSON.stringify({
        session_id: SESSION,
        cwd: dir,
        hook_event_name: "PostToolUse",
      }),
    });
    assert.match(inboxRes.stdout, new RegExp(msg));

    const stopCmd = settings.hooks.Stop[0].hooks[0].command;
    const stopRes = runLinkedHook(stopCmd, stableChannel, "squad-reentry.sh", {
      cwd: dir,
      env: { ...baseEnv, CLAUDE_PROJECT_DIR: dir },
      input: JSON.stringify({
        session_id: SESSION,
        cwd: dir,
        transcript_path: join(dir, "transcript.jsonl"),
        stop_hook_active: false,
      }),
    });
    assert.match(stopRes.stdout, /"decision":"block"/);

    // squad doctor validates the linked channel runtime cleanly
    const doc = run(process.execPath, [join(stableChannel, "dist/index.js"), "doctor"], {
      cwd: dir,
      env: { ...baseEnv, SQUAD_DIR: join(dir, ".squad") },
    });
    assert.match(doc.stdout, /\[ok\] mcp-install: 2 configured entries resolve/);
  }

  assert.deepEqual(readdirSync(join(alpha, ".squad/inbox")), ["alpha.json"]);
  assert.deepEqual(readdirSync(join(beta, ".squad/inbox")), ["beta.json"]);
  // Nothing under the link root was written
  assert.equal(snapshot(linkRoot), hostBefore);

  // Activate a second version tree on stable: consumer indexes and working trees stay unchanged
  const v2 = "9.9.9";
  const v2Tree = join(versionsRoot, v2);
  cpSync(versionTree, v2Tree, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(v2Tree, "VERSION"), `${v2}\n`);
  const alphaLsBefore = run("git", ["ls-files", "-s"], { cwd: alpha }).stdout;
  const betaLsBefore = run("git", ["ls-files", "-s"], { cwd: beta }).stdout;
  try {
    run("bash", [
      installSh,
      "--host",
      "--root",
      linkRoot,
      "--activate",
      v2,
      "--channel",
      "stable",
    ]);
    assert.equal(readlinkSync(stableChannel), `versions/${v2}`);
    for (const [dir, lsBefore] of [
      [alpha, alphaLsBefore],
      [beta, betaLsBefore],
    ]) {
      assert.equal(run("git", ["status", "--porcelain"], { cwd: dir }).stdout, "");
      assert.equal(run("git", ["ls-files", "-s"], { cwd: dir }).stdout, lsBefore);
    }
  } finally {
    run("bash", [
      installSh,
      "--host",
      "--root",
      linkRoot,
      "--activate",
      version,
      "--channel",
      "stable",
    ]);
    rmSync(v2Tree, { recursive: true, force: true });
  }
});

test("L6/L7 edge cases: missing channel fails closed on launcher and exits 0 on hooks, older channel VERSION stops at session start, resync 0 vs 2 writes nothing", () => {
  const edgeRoot = join(scratch, "team's edge root");
  mkdirSync(join(edgeRoot, "squad", "versions"), { recursive: true });
  const edgeTree = join(edgeRoot, "squad", "versions", version);
  cpSync(versionTree, edgeTree, { recursive: true, verbatimSymlinks: true });
  symlinkSync(`versions/${version}`, join(edgeRoot, "squad", "stable"));

  const consumer = initGitRepo("team's edge consumer");
  const hostCommand = `install.sh --host --root ${quotedPath(edgeRoot)} --channel stable`;
  // The Bash resync script prints paths with printf %q.
  const bashQuote = path => run("bash", ["-c", 'printf %q "$1"', "_", path]).stdout;
  const resyncPath = join(repoRoot, "skills/squad/scripts/resync-installed.sh");
  run("bash", [installSh, "--link", "--root", edgeRoot, "--reentry", "--inbox", consumer], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "edgie" },
  });

  // L7 resync through the link: matching layout_version -> exit 0, zero writes
  const consumerBeforeResync = snapshot(consumer);
  const rootBeforeResync = snapshot(edgeRoot);
  const resyncOk = run(join(consumer, ".claude/skills/squad/scripts/resync-installed.sh"), [], {
    cwd: consumer,
    env: baseEnv,
  });
  assert.match(resyncOk.stdout, /^linked: nothing to refresh\n$/);
  assert.equal(snapshot(consumer), consumerBeforeResync);
  assert.equal(snapshot(edgeRoot), rootBeforeResync);

  // L7 resync through the link: mismatched layout_version -> exit 2 naming difference, zero writes
  writeFileSync(join(edgeTree, "layout_version"), "2\n");
  const rootBeforeMismatch = snapshot(edgeRoot);
  const resyncDiff = run(
    join(consumer, ".claude/skills/squad/scripts/resync-installed.sh"),
    [],
    { cwd: consumer, env: baseEnv, code: 2 },
  );
  assert.match(resyncDiff.stderr, /layout_version differs/);
  assert.match(resyncDiff.stderr, /consumer has 1/);
  assert.match(resyncDiff.stderr, /has 2/);
  assert.ok(resyncDiff.stderr.includes(`install.sh --link=stable --root ${bashQuote(edgeRoot)} ${bashQuote(consumer)}`));
  assert.equal(snapshot(consumer), consumerBeforeResync);
  assert.equal(snapshot(edgeRoot), rootBeforeMismatch);
  writeFileSync(join(edgeTree, "layout_version"), "1\n");

  // L6 session start: channel VERSION older than consumer's min_version -> exits 1 with clear message
  const metaPath = join(consumer, ".claude/squad-install-metadata.json");
  const savedMeta = readFileSync(metaPath, "utf8");
  const bumpedMeta = { ...JSON.parse(savedMeta), min_version: "99.0.0" };
  writeFileSync(metaPath, JSON.stringify(bumpedMeta, null, 2) + "\n");
  const mcp = JSON.parse(readFileSync(join(consumer, ".mcp.json"), "utf8")).mcpServers.squad;
  // An older host launcher has no minimum-version check of its own.
  const legacyLauncher = join(edgeTree, "hooks/squad-mcp.mjs");
  const direct = run("node", [legacyLauncher], { cwd: consumer, code: 1 });
  assert.ok(direct.stderr.includes(hostCommand), direct.stderr);
  writeFileSync(legacyLauncher, 'console.log("ran old launcher");');
  const oc = JSON.parse(readFileSync(join(consumer, "opencode.json"), "utf8")).mcp.squad;
  for (const argv of [[mcp.command, ...mcp.args], oc.command]) {
    const olderRes = run(argv[0], argv.slice(1), { cwd: consumer, code: 1 });
    assert.equal(olderRes.stdout, "");
    assert.ok(olderRes.stderr.includes(version));
    assert.match(olderRes.stderr, /99\.0\.0/);
    assert.ok(olderRes.stderr.includes(edgeRoot));
    assert.ok(olderRes.stderr.includes(hostCommand), olderRes.stderr);
  }
  run("bash", [installSh, "--link", "--root", edgeRoot, consumer], { code: 1 });
  assert.deepEqual(JSON.parse(readFileSync(metaPath, "utf8")), bumpedMeta);
  writeFileSync(metaPath, savedMeta);

  // Make the channel unavailable after wiring the consumer (dangling links)
  rmSync(join(edgeRoot, "squad", "stable"));

  // Launcher (.mcp.json) fails closed naming link root and --host recovery command
  const missingMcp = run(mcp.command, mcp.args, {
    cwd: consumer,
    env: { ...baseEnv, ...mcp.env },
    code: 1,
  });
  assert.equal(missingMcp.stdout, "");
  assert.match(missingMcp.stderr, new RegExp(edgeRoot.replaceAll("/", "\\/")));
  assert.ok(missingMcp.stderr.includes(hostCommand), missingMcp.stderr);

  // Launcher (opencode.json) fails closed with the same recovery message
  const missingOc = run(oc.command[0], oc.command.slice(1), {
    cwd: consumer,
    env: { ...baseEnv, ...oc.environment },
    code: 1,
  });
  assert.equal(missingOc.stdout, "");
  assert.match(missingOc.stderr, new RegExp(edgeRoot.replaceAll("/", "\\/")));
  assert.ok(missingOc.stderr.includes(hostCommand), missingOc.stderr);

  for (const args of [[installSh, "--link", "--root", edgeRoot, consumer], [installSh, "--check", consumer]]) {
    const missing = run("bash", args, { code: 1 });
    assert.ok(missing.stderr.includes(hostCommand), missing.stderr);
  }
  const missingLayout = run("bash", [resyncPath, consumer], { code: 1 });
  assert.ok(missingLayout.stderr.includes(`install.sh --host --root ${bashQuote(edgeRoot)} --channel stable`));

  // Opt-in hooks exit 0 cleanly when channel is absent (no blocking)
  const settings = JSON.parse(readFileSync(join(consumer, ".claude/settings.json"), "utf8"));
  for (const event of ["Stop", "PostToolUse", "UserPromptSubmit"]) {
    const cmd = settings.hooks[event][0].hooks[0].command;
    const name = event === "Stop" ? "squad-reentry.sh" : "squad-inbox.sh";
    const hookRes = runLinkedHook(cmd, join(edgeRoot, "squad", "stable"), name, {
      cwd: consumer,
      env: { ...baseEnv, CLAUDE_PROJECT_DIR: consumer },
      input: JSON.stringify({ session_id: SESSION, cwd: consumer, hook_event_name: event }),
      code: 0,
    });
    assert.equal(hookRes.stdout, "");
  }

  // Uninstall works even with dangling links and never touches edgeRoot
  const rootBeforeUninstall = snapshot(edgeRoot);
  run("bash", [uninstallSh, consumer]);
  assert.equal(snapshot(edgeRoot), rootBeforeUninstall);
  assert.equal(existsSync(join(consumer, ".claude")), false);
  assert.equal(existsSync(join(consumer, ".agents")), false);
  assert.equal(existsSync(join(consumer, ".opencode")), false);
  assert.equal(existsSync(join(consumer, ".mcp.json")), false);
  assert.equal(existsSync(join(consumer, "opencode.json")), false);
  assert.equal(existsSync(join(consumer, "CLAUDE.md")), false);
  assert.equal(existsSync(join(consumer, "AGENTS.md")), false);
  assert.ok(existsSync(join(consumer, ".gitignore")));
});

test("L7 uninstall preserves sibling files and user config and never touches link root", () => {
  const consumer = initGitRepo("uninstall-preserve");
  writeFileSync(
    join(consumer, ".mcp.json"),
    JSON.stringify({ mcpServers: { other: { command: "other-bin", args: [] } } }, null, 2) + "\n",
  );
  writeFileSync(
    join(consumer, "opencode.json"),
    JSON.stringify({ model: "custom/model", mcp: { other: { type: "local", command: ["other"] } } }, null, 2) + "\n",
  );
  mkdirSync(join(consumer, ".claude/hooks"), { recursive: true });
  writeFileSync(join(consumer, ".claude/hooks/sibling.sh"), "#!/bin/sh\necho hi\n");
  mkdirSync(join(consumer, ".opencode/commands"), { recursive: true });
  writeFileSync(join(consumer, ".opencode/commands/sibling.md"), "# sibling\n");
  writeFileSync(
    join(consumer, ".claude/settings.json"),
    JSON.stringify({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo keep" }] }] } }, null, 2) + "\n",
  );
  writeFileSync(join(consumer, "CLAUDE.md"), "# My Repo\n");

  run("bash", [installSh, "--link", "--root", linkRoot, "--reentry", consumer], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "keepme" },
  });
  const rootBefore = snapshot(linkRoot);
  run("bash", [uninstallSh, consumer]);
  assert.equal(snapshot(linkRoot), rootBefore);

  assert.equal(readFileSync(join(consumer, ".claude/hooks/sibling.sh"), "utf8"), "#!/bin/sh\necho hi\n");
  assert.equal(readFileSync(join(consumer, ".opencode/commands/sibling.md"), "utf8"), "# sibling\n");
  assert.equal(readFileSync(join(consumer, "CLAUDE.md"), "utf8"), "# My Repo\n");
  assert.deepEqual(JSON.parse(readFileSync(join(consumer, ".mcp.json"), "utf8")), {
    mcpServers: { other: { command: "other-bin", args: [] } },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(consumer, "opencode.json"), "utf8")), {
    model: "custom/model",
    mcp: { other: { type: "local", command: ["other"] } },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(consumer, ".claude/settings.json"), "utf8")), {
    hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo keep" }] }] },
  });
  assert.equal(existsSync(join(consumer, ".claude/squad-install-metadata.json")), false);
  assert.equal(existsSync(join(consumer, ".claude/hooks/squad")), false);
  assert.equal(existsSync(join(consumer, ".opencode/commands/squad")), false);
});

test("linked global uninstall preflights invalid TOML before changing the consumer", () => {
  const target = initGitRepo("invalid-global-uninstall");
  const codexHome = join(scratch, "invalid-global");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "config.toml"), "[invalid");
  const env = { ...baseEnv, CODEX_HOME: codexHome };
  run("bash", [installSh, "--link", "--root", linkRoot, target], { env });
  const before = snapshot(target);
  for (const flags of [["--dry-run"], []]) {
    const result = run("bash", [uninstallSh, "--global", "-y", ...flags, target], { env, code: 1 });
    assert.match(result.stderr, /TOML/i);
    assert.equal(snapshot(target), before);
    assert.equal(readFileSync(join(codexHome, "config.toml"), "utf8"), "[invalid");
  }
});

test("linked global uninstall previews removals and preserves edited prompts with a conflict status", () => {
  const target = initGitRepo("global-uninstall-conflict");
  const codexHome = join(scratch, "global-conflict");
  const env = { ...baseEnv, CODEX_HOME: codexHome };
  run("bash", [installSh, "--no-link", "-y", target], { env });
  run("bash", [installSh, "--link", "--root", linkRoot, target], { env });
  const edited = join(codexHome, "prompts/squad-join.md");
  const owned = join(codexHome, "prompts/squad-wait.md");
  writeFileSync(edited, "my prompt");
  const before = [snapshot(target), snapshot(codexHome)];
  const args = [uninstallSh, "--global", "-y", target];
  const preview = run("bash", [...args, "--dry-run"], { env, code: 1 });
  assert.deepEqual([snapshot(target), snapshot(codexHome)], before);
  const applied = run("bash", args, { env, code: 1 });
  for (const { stdout } of [preview, applied]) {
    assert.ok(stdout.split("\n").some(line => line.startsWith("preserved:") && line.includes(edited)), stdout);
    assert.ok(stdout.includes("remove: " + owned), stdout);
  }
  assert.equal(readFileSync(edited, "utf8"), "my prompt");
  assert.equal(existsSync(owned), false);
  assert.equal(existsSync(join(target, ".claude/squad-install-metadata.json")), false);
});

test("a global removal write failure restores local links, metadata and global files", {
  skip: process.getuid?.() === 0,
}, () => {
  const target = initGitRepo("global-uninstall-rollback");
  const codexHome = join(scratch, "global-rollback");
  const env = { ...baseEnv, CODEX_HOME: codexHome };
  run("bash", [installSh, "--no-link", "-y", target], { env });
  run("bash", [installSh, "--link", "--root", linkRoot, target], { env });
  const before = [layout(target), layout(codexHome)];
  // Prompts can be removed, but the later config and receipt writes fail.
  chmodSync(codexHome, 0o555);
  try {
    const result = run("bash", [uninstallSh, "--global", "-y", target], { env, code: 1 });
    assert.match(result.stderr, /EACCES/);
  } finally {
    chmodSync(codexHome, 0o755);
  }
  assert.deepEqual([layout(target), layout(codexHome)], before);
});

test("linked uninstall from an unbuilt checkout only needs the waker helper for an installed unit", {
  skip: !["linux", "darwin"].includes(process.platform),
}, async () => {
  const { wakerUnitPath } = await import("../dist/waker-unit.js");
  const checkout = join(scratch, "unbuilt");
  mkdirSync(checkout);
  for (const path of ["scripts", "install.sh", "uninstall.sh", "VERSION"])
    cpSync(join(repoRoot, path), join(checkout, path), { recursive: true });
  const target = initGitRepo("unbuilt-uninstall");
  const env = { ...baseEnv, HOME: join(scratch, "unbuilt-home"), SQUAD_WAKER_NO_SERVICE: "1" };
  run("bash", [join(checkout, "install.sh"), "--link", "--root", linkRoot, target], { env });
  const unit = wakerUnitPath(process.platform, env.HOME);
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, "installed unit");
  const before = snapshot(target);
  const args = [join(checkout, "uninstall.sh"), target];
  for (const flags of [["--dry-run"], []]) {
    const result = run("bash", [...args, ...flags], { env, code: 1 });
    assert.match(result.stderr, /waker-unit/);
    assert.equal(snapshot(target), before);
    assert.equal(readFileSync(unit, "utf8"), "installed unit");
  }
  rmSync(unit);
  run("bash", args, { env });
  assert.deepEqual(readdirSync(target).sort(), [".git", ".gitignore"]);

  // A built installation can also preview and remove the actual service.
  run("bash", [installSh, "--link", "--waker", "--root", linkRoot, target], { env });
  const preview = run("bash", [uninstallSh, "--dry-run", target], { env });
  assert.ok(preview.stdout.includes(unit), preview.stdout);
  assert.ok(existsSync(unit));
  run("bash", [uninstallSh, target], { env });
  assert.equal(existsSync(unit), false);
});

test("copy-to-linked refuses edited tracked metadata and local receipts before writing", () => {
  const target = initGitRepo("edited-copy-metadata");
  run("bash", [installSh, "--no-codex", "--no-link", target]);
  const link = [installSh, "--link", "--root", linkRoot, target];
  const tracked = [".claude", ".agents"].map(dir => dir + "/skills/squad/install-metadata.json");
  const receipt = ".claude/skills/squad/.install-local.json";
  const originals = new Map([...tracked, receipt].map(rel => [rel, readFileSync(join(target, rel), "utf8")]));
  const edit = (rel, fields) =>
    writeFileSync(join(target, rel), JSON.stringify({ ...JSON.parse(originals.get(rel)), ...fields }, null, 2) + "\n");
  const refused = paths => {
    const before = snapshot(target);
    const result = run("bash", link, { code: 1 });
    for (const rel of paths) assert.ok(result.stderr.includes(rel), result.stderr);
    assert.equal(snapshot(target), before);
  };

  // Even a change to a recognized field must match the recorded digest.
  for (const rel of tracked) edit(rel, { commit: "project revision" });
  refused(tracked);
  for (const rel of tracked) writeFileSync(join(target, rel), originals.get(rel));
  edit(receipt, { project: "keep this" });
  refused([receipt]);

  rmSync(join(target, receipt));
  for (const rel of tracked) edit(rel, { project: "keep this too" });
  refused(tracked);
  for (const rel of tracked) edit(rel, { commit: "project revision" });
  refused(tracked);
  for (const rel of tracked) writeFileSync(join(target, rel), originals.get(rel));
  run("bash", link);
});

test("receipt-free clones protect edits to either copy of tracked metadata", () => {
  const seed = initGitRepo("copy-metadata-seed");
  run("bash", [installSh, "--no-codex", "--no-link", seed]);
  run("git", ["add", "-A"], { cwd: seed });
  run("git", ["commit", "-qm", "copy install"], { cwd: seed });
  const target = join(scratch, "copy-metadata-clone");
  run("git", ["clone", "-q", seed, target]);
  assert.equal(existsSync(join(target, ".claude/skills/squad/.install-local.json")), false);

  const link = ["--link", "--root", linkRoot, target];
  const tracked = [".claude", ".agents"].map(dir => dir + "/skills/squad/install-metadata.json");
  const refused = paths => {
    const before = snapshot(target);
    const result = run("bash", [installSh, ...link], { code: 1 });
    for (const rel of paths) assert.ok(result.stderr.includes(rel), result.stderr);
    assert.equal(snapshot(target), before);
  };
  for (const paths of [[tracked[0]], [tracked[1]], tracked]) {
    for (const rel of paths) {
      const file = join(target, rel);
      const meta = JSON.parse(readFileSync(file, "utf8"));
      meta.commit = "project revision";
      writeFileSync(file, JSON.stringify(meta, null, 2) + "\n");
    }
    if (paths.length === 2) {
      run("git", ["add", "--", ...paths], { cwd: target });
      refused(paths);
      run("git", ["restore", "--source=HEAD", "--worktree", "--", ...paths], { cwd: target });
    }
    refused(paths);
    run("git", ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...paths], { cwd: target });
  }

  const before = snapshot(target);
  const hosted = run("bash", [join(stableChannel, "install.sh"), ...link], { code: 1 });
  assert.match(hosted.stderr, /original Squad checkout/);
  assert.equal(snapshot(target), before);
  run("bash", [installSh, ...link]);
  run("bash", [installSh, ...link, "--check"]);
});

test("receipt-free clones migrate rendered 0.19.50 hooks and preserve edits", () => {
  const seed = initGitRepo("rendered-hooks-seed");
  const persona = "reviewer-$1";
  // A per-user release omits SQUAD_RUNTIME from MCP. Its old absolute path
  // need not exist on the machine migrating the clone.
  const env = { ...baseEnv, SQUAD_HOME: toolRoot, SQUAD_CLAUDE_PERSONA: persona };
  const current = join(toolRoot, "current");
  symlinkSync(stableChannel, current);
  try {
    run("bash", [join(current, "install.sh"), "--no-codex", "--reentry", "--inbox", seed], { env });
  } finally {
    rmSync(current);
  }
  const scripts = ["reentry", "inbox"].map(label => {
    const name = `squad-${label}.sh`;
    const rel = `.claude/hooks/${name}`;
    const token = label.toUpperCase();
    const template = readFileSync(join(repoRoot, "tests/fixtures/v0.19.50", name), "utf8");
    writeFileSync(join(seed, rel), template
      .replaceAll(`__SQUAD_${token}_JS__`, `/original host/current/dist/${label}-hook.js`)
      .replaceAll(`__SQUAD_${token}_PERSONA__`, 'reviewer-\\$1'));
    return rel;
  });
  for (const dir of [".claude", ".agents"]) {
    const path = join(seed, dir, "skills/squad/install-metadata.json");
    const meta = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...meta, version: "0.19.50", commit: "7ef1b58f" }, null, 2) + "\n");
  }
  const settingsRel = ".claude/settings.json";
  const settings = JSON.parse(readFileSync(join(seed, settingsRel), "utf8"));
  settings.hooks.Stop[0].hooks[0].timeout = 40;
  writeFileSync(join(seed, settingsRel), JSON.stringify({ hooks: { Stop: settings.hooks.Stop } }));
  run("git", ["add", "-A"], { cwd: seed });
  // The inbox hook can also be opted into after the manifest was recorded.
  run("git", ["rm", "-q", "--cached", "--", scripts[1]], { cwd: seed });
  run("git", ["commit", "-qm", "legacy copy install"], { cwd: seed });
  delete settings.hooks.UserPromptSubmit;
  writeFileSync(join(seed, settingsRel), JSON.stringify(settings, null, 2) + "\n");
  run("git", ["add", "--", scripts[1], settingsRel], { cwd: seed });
  run("git", ["commit", "-qm", "opt into inbox"], { cwd: seed });

  const link = [join(stableChannel, "install.sh"), "--link", "--root", linkRoot];
  const clean = join(scratch, "rendered-hooks-clean");
  run("git", ["clone", "-q", seed, clean]);
  assert.equal(existsSync(join(clean, ".claude/skills/squad/.install-local.json")), false);
  run("bash", [...link, clean]);
  assert.equal(JSON.parse(readFileSync(join(clean, ".mcp.json"))).mcpServers.squad.env.SQUAD_PERSONA, persona);
  for (const [event, [group]] of Object.entries(settings.hooks)) {
    const name = event === "Stop" ? "squad-reentry.sh" : "squad-inbox.sh";
    group.hooks[0].command = expectedHookCommand(join(stableChannel, "hooks", name));
  }
  assert.deepEqual(JSON.parse(readFileSync(join(clean, settingsRel))), settings);
  for (const rel of scripts) assert.equal(existsSync(join(clean, rel)), false);
  run("bash", [...link, clean]);
  assert.deepEqual(JSON.parse(readFileSync(join(clean, settingsRel))), settings);

  // Refreshing the same release with a new pin rewrites just MCP and the two
  // rendered hooks. The original manifest and runtime paths stay the same.
  const updatedPersona = 'updated-"reviewer"';
  const mcpPath = join(seed, ".mcp.json");
  const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  mcp.mcpServers.squad.env.SQUAD_PERSONA = updatedPersona;
  writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + "\n");
  for (const rel of scripts) {
    const path = join(seed, rel);
    writeFileSync(path, readFileSync(path, "utf8").replace('reviewer-\\$1', 'updated-\\"reviewer\\"'));
  }
  run("git", ["commit", "-qam", "refresh the installed persona"], { cwd: seed });
  const refreshed = join(scratch, "rendered-hooks-refreshed");
  run("git", ["clone", "-q", seed, refreshed]);
  run("bash", [...link, refreshed]);
  run("bash", [...link, refreshed, "--check"]);
  assert.equal(JSON.parse(readFileSync(join(refreshed, ".mcp.json"))).mcpServers.squad.env.SQUAD_PERSONA, updatedPersona);
  assert.deepEqual(JSON.parse(readFileSync(join(refreshed, settingsRel))), settings);

  const edited = join(scratch, "rendered-hooks-edited");
  run("git", ["clone", "-q", seed, edited]);
  const edit = (rel, before, after) => {
    const path = join(edited, rel);
    writeFileSync(path, readFileSync(path, "utf8").replace(before, after));
  };
  edit(scripts[0], "/original host/", "/another host/");
  edit(scripts[1], "exit 0", "exit 1");
  const refused = (target = edited) => {
    const before = snapshot(target);
    const result = run("bash", [...link, target], { code: 1 });
    for (const rel of scripts) assert.ok(result.stderr.includes(rel), result.stderr);
    assert.equal(snapshot(target), before);
  };
  refused();
  run("git", ["add", "--", ...scripts], { cwd: edited });
  run("git", ["restore", "--source=HEAD", "--worktree", "--", ...scripts], { cwd: edited });
  refused();
  run("git", ["restore", "--worktree", "--", ...scripts], { cwd: edited });
  run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "custom hooks"], { cwd: edited });
  refused();
  edit(scripts[0], "/another host/", "/original host/");
  edit(scripts[0], "updated-", "different-");
  run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "custom hook persona"], { cwd: edited });
  refused();
  // With only the latest commit available, Git cleanliness alone proves
  // neither the recorded persona nor the body came from the release.
  const shallow = join(scratch, "rendered-hooks-shallow");
  run("git", ["clone", "-q", "--depth=1", "--no-local", edited, shallow]);
  refused(shallow);
});

test("copy-to-linked preserves executable-bit edits to hooks and payload files", () => {
  const target = initGitRepo("copy-executable-bits");
  const env = { ...baseEnv, SQUAD_CLAUDE_PERSONA: "mode-check" };
  run("bash", [installSh, "--no-codex", "--no-link", "--reentry", "--inbox", target], { env });
  run("git", ["add", "-A"], { cwd: target });
  run("git", ["commit", "-qm", "copy install"], { cwd: target });
  const paths = [
    ".claude/hooks/squad-reentry.sh", ".claude/hooks/squad-inbox.sh",
    ".claude/hooks/squad-mcp.mjs", ".opencode/commands/squad-join.md",
    ".claude/commands/squad/join.md", ".claude/skills/squad/SKILL.md", ".agents/skills/squad/SKILL.md",
  ];
  const link = [installSh, "--link", "--root", linkRoot, target];
  const refuse = () => {
    const before = snapshot(target);
    for (const args of [[...link, "--dry-run"], link]) {
      const result = run("bash", args, { code: 1 });
      for (const rel of paths) assert.ok(result.stderr.includes(rel), result.stderr);
      assert.equal(snapshot(target), before);
    }
  };
  for (const rel of paths) chmodSync(join(target, rel), rel.endsWith(".sh") ? 0o644 : 0o755);
  refuse();

  // Leave the mode changes staged, with the installed modes back on disk.
  run("git", ["add", "--", ...paths], { cwd: target });
  run("git", ["restore", "--source=HEAD", "--worktree", "--", ...paths], { cwd: target });
  refuse();
  run("git", ["restore", "--staged", "--", ...paths], { cwd: target });
  chmodSync(join(target, paths[0]), 0o700);
  run("bash", link);
});

test("copy-to-linked accepts clean CRLF payloads and preserves edits in fresh clones", () => {
  for (const useAttributes of [true, false]) {
    const seed = initGitRepo("copy-eol-seed-" + useAttributes);
    if (useAttributes) writeFileSync(join(seed, ".gitattributes"), "*.md text eol=crlf\n");
    run("bash", [installSh, "--no-codex", "--no-link", seed]);
    run("git", ["add", "-A"], { cwd: seed });
    run("git", ["commit", "-qm", "copy install"], { cwd: seed });
    const target = join(scratch, "copy-eol-clone-" + useAttributes);
    run("git", ["clone", "-q", "-c", "core.autocrlf=" + !useAttributes, seed, target]);
    assert.equal(run("git", ["status", "--porcelain"], { cwd: target }).stdout, "");
    const link = [installSh, "--link", "--root", linkRoot, target];
    const paths = [".agents/skills/squad/SKILL.md", ".opencode/commands/squad-join.md"];
    if (!useAttributes) paths.push(".claude/hooks/squad-mcp.mjs");
    for (const rel of paths) {
      const file = join(target, rel);
      const content = readFileSync(file, "utf8");
      assert.match(content, /\r\n/);
      writeFileSync(file, content + "local edit\r\n");
    }
    const edited = snapshot(target);
    const refusal = run("bash", link, { code: 1 });
    for (const rel of paths) assert.ok(refusal.stderr.includes(rel), refusal.stderr);
    assert.equal(snapshot(target), edited);

    run("git", ["restore", "--", ...paths], { cwd: target });
    run("bash", link);
    run("bash", [...link, "--check"]);
    assert.ok(lstatSync(join(target, ".agents/skills/squad")).isSymbolicLink());
    assert.equal(existsSync(join(target, ".opencode/commands/squad-join.md")), false);
  }
});

test("copy-to-linked refuses read-only payload directories before writing and retries cleanly", {
  skip: process.getuid?.() === 0,
}, () => {
  const consumer = initGitRepo("read-only-copy-directories");
  const link = [installSh, "--link", "--root", linkRoot, consumer];
  run("bash", [installSh, "--no-codex", consumer]);
  for (const rel of [".claude/commands/squad", ".claude/skills/squad/references", ".agents/skills/squad/references"]) {
    const dir = join(consumer, rel);
    const mode = lstatSync(dir).mode & 0o777;
    chmodSync(dir, 0o555);
    try {
      const before = snapshot(consumer);
      for (const args of [[...link, "--dry-run"], link]) {
        const result = run("bash", args, { code: 1 });
        assert.ok(result.stderr.includes(rel), result.stderr);
        assert.equal(snapshot(consumer), before);
      }
      run("bash", [installSh, "--no-codex", "--check", consumer]);
    } finally {
      chmodSync(dir, mode);
    }
  }
  run("bash", link);
  run("bash", [...link, "--check"]);
  assert.doesNotMatch(snapshot(consumer), /\.squad-old-/);
});

test("L7 copy -> linked -> copy switching leaves no mix and preserves persona, opt-in hooks, and siblings", () => {
  const consumer = initGitRepo("mode-switch");
  mkdirSync(join(consumer, ".claude/hooks"), { recursive: true });
  writeFileSync(join(consumer, ".claude/hooks/other.sh"), "#!/bin/sh\n");
  mkdirSync(join(consumer, ".opencode/commands"), { recursive: true });
  writeFileSync(join(consumer, ".opencode/commands/other.md"), "# other\n");

  // 1. Copy install with reentry + inbox
  run("bash", [installSh, "-y", "--no-codex", "--no-link", "--reentry", "--inbox", consumer], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "switcher" },
  });
  assert.ok(existsSync(join(consumer, ".claude/hooks/squad-mcp.mjs")));
  assert.ok(existsSync(join(consumer, ".claude/hooks/squad-reentry.sh")));
  assert.ok(existsSync(join(consumer, ".claude/hooks/squad-inbox.sh")));
  assert.ok(existsSync(join(consumer, ".opencode/commands/squad-join.md")));
  assert.ok(existsSync(join(consumer, ".claude/skills/squad/.install-local.json")));

  // 2. Switch copy -> linked
  run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
  // Zero copy payload left behind
  assert.equal(existsSync(join(consumer, ".claude/hooks/squad-mcp.mjs")), false);
  assert.equal(existsSync(join(consumer, ".claude/hooks/squad-reentry.sh")), false);
  assert.equal(existsSync(join(consumer, ".claude/hooks/squad-inbox.sh")), false);
  assert.equal(existsSync(join(consumer, ".opencode/commands/squad-join.md")), false);
  assert.equal(existsSync(join(consumer, ".claude/skills/squad/.install-local.json")), false);
  assert.equal(existsSync(join(consumer, ".claude/skills/squad/install-metadata.json")), false);
  // All 5 directory symlinks present
  for (const rel of [
    ".claude/skills/squad",
    ".agents/skills/squad",
    ".claude/commands/squad",
    ".claude/hooks/squad",
    ".opencode/commands/squad",
  ]) {
    assert.ok(lstatSync(join(consumer, rel)).isSymbolicLink(), `${rel} should be a symlink`);
  }
  // Siblings, persona, and opt-in hooks survived
  assert.ok(existsSync(join(consumer, ".claude/hooks/other.sh")));
  assert.ok(existsSync(join(consumer, ".opencode/commands/other.md")));
  const linkedMcp = JSON.parse(readFileSync(join(consumer, ".mcp.json"), "utf8"));
  assert.equal(linkedMcp.mcpServers.squad.env.SQUAD_PERSONA, "switcher");
  assert.equal(linkedMcp.mcpServers.squad.env.SQUAD_RUNTIME, undefined);
  const linkedSettings = JSON.parse(readFileSync(join(consumer, ".claude/settings.json"), "utf8"));
  assert.ok(linkedSettings.hooks.Stop[0].hooks[0].command.includes(stableChannel));
  assert.ok(linkedSettings.hooks.PostToolUse[0].hooks[0].command.includes(stableChannel));
  assert.ok(linkedSettings.hooks.UserPromptSubmit[0].hooks[0].command.includes(stableChannel));

  // 3. Switch linked -> copy (dry-run first changes nothing)
  const beforeDrySwitch = snapshot(consumer);
  const drySwitch = run("bash", [installSh, "--no-codex", "--no-link", "--dry-run", consumer]);
  assert.match(drySwitch.stdout, /dry-run: no files changed/);
  assert.equal(snapshot(consumer), beforeDrySwitch);

  const rootBeforeSwitch = snapshot(linkRoot);
  run("bash", [installSh, "-y", "--no-codex", "--no-link", consumer]);
  assert.equal(snapshot(linkRoot), rootBeforeSwitch);

  // Zero linked symlinks or linked metadata left behind
  assert.equal(existsSync(join(consumer, ".claude/squad-install-metadata.json")), false);
  assert.equal(existsSync(join(consumer, ".claude/hooks/squad")), false);
  assert.equal(existsSync(join(consumer, ".opencode/commands/squad")), false);
  for (const rel of [
    ".claude/skills/squad",
    ".agents/skills/squad",
    ".claude/commands/squad",
  ]) {
    assert.ok(!lstatSync(join(consumer, rel)).isSymbolicLink(), `${rel} must be a real dir in copy mode`);
    assert.ok(lstatSync(join(consumer, rel)).isDirectory());
  }
  // Copy payload, persona, hooks, and siblings intact, and copy --check passes
  assert.ok(existsSync(join(consumer, ".claude/hooks/squad-mcp.mjs")));
  assert.ok(existsSync(join(consumer, ".claude/hooks/squad-reentry.sh")));
  assert.ok(existsSync(join(consumer, ".claude/hooks/squad-inbox.sh")));
  assert.ok(existsSync(join(consumer, ".opencode/commands/squad-join.md")));
  assert.ok(existsSync(join(consumer, ".claude/hooks/other.sh")));
  assert.ok(existsSync(join(consumer, ".opencode/commands/other.md")));
  const copyMcp = JSON.parse(readFileSync(join(consumer, ".mcp.json"), "utf8"));
  assert.equal(copyMcp.mcpServers.squad.command, "node");
  assert.deepEqual(copyMcp.mcpServers.squad.args, [".claude/hooks/squad-mcp.mjs"]);
  assert.equal(copyMcp.mcpServers.squad.env.SQUAD_PERSONA, "switcher");
  const copySettings = JSON.parse(readFileSync(join(consumer, ".claude/settings.json"), "utf8"));
  assert.equal(
    copySettings.hooks.Stop[0].hooks[0].command,
    "${CLAUDE_PROJECT_DIR}/.claude/hooks/squad-reentry.sh",
  );
  assert.equal(
    copySettings.hooks.PostToolUse[0].hooks[0].command,
    "${CLAUDE_PROJECT_DIR}/.claude/hooks/squad-inbox.sh",
  );
  run("bash", [installSh, "--check", "--no-codex", consumer]);
});

test("linked refresh and switches preserve custom MCP server fields; uninstall refuses before writing", () => {
  const consumer = initGitRepo("custom-server");
  const linkArgs = [installSh, "--link", "--root", linkRoot, consumer];
  const copyArgs = [installSh, "-y", "--no-codex", "--no-link", consumer];
  const schema = "https://opencode.ai/config.json";
  writeFileSync(join(consumer, "opencode.json"), JSON.stringify({ $schema: schema }));
  run("bash", copyArgs);
  const configs = [
    [".mcp.json", "mcpServers", "env"],
    ["opencode.json", "mcp", "environment"],
  ];
  for (const [file, table, env] of configs) {
    const path = join(consumer, file);
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    cfg[table].squad.timeout = 321;
    cfg[table].squad[env].MY_SETTING = "keep";
    writeFileSync(path, JSON.stringify(cfg));
  }
  for (const args of [linkArgs, linkArgs, copyArgs, linkArgs]) {
    run("bash", args);
    for (const [file, table, env] of configs) {
      const cfg = JSON.parse(readFileSync(join(consumer, file), "utf8"));
      if (file === "opencode.json") assert.equal(cfg.$schema, schema);
      const server = cfg[table].squad;
      assert.equal(server.timeout, 321);
      assert.equal(server[env].MY_SETTING, "keep");
      assert.ok(server.command);
    }
  }

  for (const [file, table, env] of configs) {
    const before = snapshot(consumer);
    const refusal = run("bash", [uninstallSh, consumer], { code: 1 });
    assert.ok(refusal.stderr.includes(file), refusal.stderr);
    assert.equal(snapshot(consumer), before);
    run("bash", [installSh, "--check", consumer]);

    const path = join(consumer, file);
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    delete cfg[table].squad.timeout;
    delete cfg[table].squad[env].MY_SETTING;
    writeFileSync(path, JSON.stringify(cfg));
  }
  run("bash", [uninstallSh, consumer]);
  assert.deepEqual(JSON.parse(readFileSync(join(consumer, "opencode.json"), "utf8")), { $schema: schema });
  assert.equal(existsSync(join(consumer, ".mcp.json")), false);
});

test("linked removal and switching tolerate absent instruction files and blocks", () => {
  for (const switching of [false, true]) {
    const consumer = initGitRepo("removed-instructions-" + switching);
    run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
    writeFileSync(join(consumer, "CLAUDE.md"), "Project instructions.\n");
    rmSync(join(consumer, "AGENTS.md"));

    run("bash", switching ? [installSh, "--no-codex", consumer] : [uninstallSh, consumer]);
    assert.equal(existsSync(join(consumer, ".claude/squad-install-metadata.json")), false);
    assert.equal(existsSync(join(consumer, ".claude/hooks/squad")), false);
    assert.equal(existsSync(join(consumer, ".claude/hooks/squad-mcp.mjs")), switching);
    const instructions = readFileSync(join(consumer, "CLAUDE.md"), "utf8");
    if (switching) {
      assert.ok(instructions.startsWith("Project instructions.\n"));
      run("bash", [installSh, "--check", "--no-codex", consumer]);
    } else {
      assert.equal(instructions, "Project instructions.\n");
      assert.equal(existsSync(join(consumer, "AGENTS.md")), false);
    }
  }
});

test("OpenCode configs that need manual migration keep their working launcher", () => {
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    for (const from of ["copy", "linked"]) {
      const consumer = initGitRepo(`commented-${name}-${from}`);
      const copy = [installSh, "--no-codex", consumer];
      const link = [installSh, "--link", "--root", linkRoot, consumer];
      run("bash", from === "copy" ? copy : link);
      const generated = join(consumer, "opencode.json");
      const config = readFileSync(generated, "utf8");
      if (name.endsWith(".jsonc")) renameSync(generated, join(consumer, name));
      writeFileSync(join(consumer, name), "// project settings\n" + config);
      for (const args of from === "copy" ? [link] : [copy, [uninstallSh, consumer]]) {
        const before = snapshot(consumer);
        const result = run("bash", args, { code: 1 });
        assert.ok(result.stderr.includes(name), result.stderr);
        assert.equal(snapshot(consumer), before);
      }

      // Unrelated JSONC stays byte-for-byte intact through the same switch.
      const external = '{ /* other */ "mcp": {"demo": {"type": "remote", "url": "https://example.org/",},},}';
      writeFileSync(join(consumer, name), external);
      run("bash", from === "copy" ? link : copy);
      assert.equal(readFileSync(join(consumer, name), "utf8"), external);
    }
  }
});

test("same-channel refresh preserves timeouts on standalone managed hooks", () => {
  const consumer = initGitRepo("standalone-hooks");
  const args = [installSh, "--link", "--root", linkRoot, consumer];
  run("bash", [...args, "--reentry", "--inbox"], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "standalone-hooks" },
  });
  const path = join(consumer, ".claude/settings.json");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  for (const [group] of Object.values(settings.hooks)) group.hooks[0].timeout = 30;
  const customized = JSON.stringify(settings);
  writeFileSync(path, customized);
  run("bash", args);
  assert.equal(readFileSync(path, "utf8"), customized);
});

test("linked check verifies each explicitly requested hook in its own event", () => {
  const target = initGitRepo("check-requested-hooks");
  const args = [installSh, "--link", "--root", linkRoot, target];
  const env = { ...baseEnv, SQUAD_CLAUDE_PERSONA: "check-hooks" };
  run("bash", [...args, "--reentry", "--inbox"], { env });
  const path = join(target, ".claude/settings.json");
  const installed = JSON.parse(readFileSync(path, "utf8"));
  rmSync(path);
  const missing = run("bash", [...args, "--reentry", "--inbox", "--check"], { env, code: 1 });
  for (const event of ["Stop", "PostToolUse", "UserPromptSubmit"])
    assert.ok(missing.stderr.includes(event), missing.stderr);
  assert.equal(existsSync(path), false);
  run("bash", [installSh, "--check", target]);

  for (const [event, flag] of [["Stop", "--reentry"], ["PostToolUse", "--inbox"], ["UserPromptSubmit", "--inbox"]]) {
    const settings = structuredClone(installed);
    settings.hooks[event][0].hooks[0].command = "echo customized";
    writeFileSync(path, JSON.stringify(settings));
    const before = snapshot(target);
    const bad = run("bash", [installSh, "--check", flag, target], { env, code: 1 });
    assert.ok(bad.stderr.includes(event), bad.stderr);
    run("bash", [...args, "--check", flag === "--inbox" ? "--reentry" : "--inbox"], { env });
    assert.equal(snapshot(target), before);
    run("bash", [...args, flag], { env });
    run("bash", [...args, "--reentry", "--inbox", "--check"], { env });
    assert.equal(JSON.parse(readFileSync(path, "utf8")).hooks[event][0].hooks[0].command, "echo customized");
  }
});

test("linked check compares requested personas to the pins in each runtime", () => {
  const target = initGitRepo("check-personas");
  const link = [installSh, "--link", "--root", linkRoot, target];
  const hooks = ["--reentry", "--inbox"];
  const env = { ...baseEnv, SQUAD_CLAUDE_PERSONA: "judge", SQUAD_OPENCODE_PERSONA: "builder" };
  run("bash", [...link, ...hooks], { env });
  run("bash", [installSh, "--check", ...hooks, target]);

  for (const value of [undefined, "someone-else"]) {
    for (const [file, table, envKey] of [
      [".mcp.json", "mcpServers", "env"], ["opencode.json", "mcp", "environment"],
    ]) {
      const path = join(target, file);
      const cfg = JSON.parse(readFileSync(path, "utf8"));
      cfg[table].squad[envKey].SQUAD_PERSONA = value;
      writeFileSync(path, JSON.stringify(cfg));
    }
    const before = snapshot(target);
    for (const flags of [[], hooks]) {
      const result = run("bash", [...link, "--check", ...flags], { env, code: 1 });
      assert.match(result.stderr, /\.mcp\.json.*SQUAD_PERSONA/);
      assert.match(result.stderr, /opencode\.json.*SQUAD_PERSONA/);
    }
    if (value === undefined) {
      for (const flag of hooks) {
        const missing = run("bash", [installSh, "--check", flag, target], { code: 1 });
        assert.match(missing.stderr, /\.mcp\.json.*SQUAD_PERSONA/);
      }
      run("bash", [installSh, "--check", target]);
    }
    assert.equal(snapshot(target), before);
    run("bash", [...link, ...hooks], { env });
    run("bash", [...link, "--check", ...hooks], { env });
  }
});

test("linked and copy installs preserve each inbox event until an explicit opt-in", () => {
  for (const disabled of ["PostToolUse", "UserPromptSubmit"]) {
    const target = initGitRepo("partial-inbox-" + disabled);
    const copy = [installSh, "--no-codex", "--no-link", target];
    const link = [installSh, "--link", "--root", linkRoot, target];
    const env = { ...baseEnv, SQUAD_CLAUDE_PERSONA: "inbox-reviewer" };
    run("bash", [...link, "--inbox"], { env });
    const path = join(target, ".claude/settings.json");
    const linked = JSON.parse(readFileSync(path, "utf8"));
    delete linked.hooks[disabled];
    writeFileSync(path, JSON.stringify(linked));
    const copied = structuredClone(linked);
    const [group] = Object.values(copied.hooks)[0];
    group.hooks[0].command = "${CLAUDE_PROJECT_DIR}/.claude/hooks/squad-inbox.sh";
    for (const args of [copy, copy, link]) {
      run("bash", args);
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), args === link ? linked : copied);
      run("bash", [...args, "--check"]);
    }
    run("bash", [...copy, "--inbox"], { env });
    copied.hooks[disabled] = [group];
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), copied);
  }
});

test("hook refresh, both switches and linked uninstall preserve customized hook groups", () => {
  const consumer = initGitRepo("custom-hooks");
  const copy = [installSh, "--no-codex", consumer];
  const link = [installSh, "--link", "--root", linkRoot, consumer];
  run("bash", [...copy, "--reentry", "--inbox"], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "custom-hooks" },
  });
  const path = join(consumer, ".claude/settings.json");
  const original = JSON.parse(readFileSync(path, "utf8"));
  const sibling = { type: "command", command: "echo keep" };
  for (const [event, [group]] of Object.entries(original.hooks)) {
    group.hooks[0].timeout = 1500;
    group.matcher = event === "PostToolUse" ? "Write" : "";
    group.hooks.unshift(sibling);
  }
  writeFileSync(path, JSON.stringify(original));
  for (const args of [link, link, copy, link]) {
    run("bash", args);
    const expected = structuredClone(original);
    if (args === link) {
      for (const [event, [group]] of Object.entries(expected.hooks)) {
        const name = event === "Stop" ? "squad-reentry.sh" : "squad-inbox.sh";
        group.hooks[1].command = expectedHookCommand(join(stableChannel, "hooks", name));
      }
    }
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), expected);
    run("bash", args === link ? [installSh, "--check", consumer] : [...copy, "--check"]);
  }
  run("bash", [uninstallSh, consumer]);
  for (const [group] of Object.values(original.hooks)) group.hooks.pop();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original);
});

test("external launchers survive linked install even with a stale copy receipt", () => {
  for (const copied of [false, true]) {
    const consumer = initGitRepo("external-" + copied);
    if (copied) run("bash", [installSh, "-y", "--no-codex", consumer]);
    const args = ["/opt/consumer-wrapper/dist/index.js"];
    const configs = {
      ".mcp.json": { mcpServers: { squad: { command: "node", args } } },
      "opencode.json": { mcp: { squad: { type: "local", command: ["node", ...args] } } },
    };
    for (const [file, cfg] of Object.entries(configs))
      writeFileSync(join(consumer, file), JSON.stringify(cfg));
    run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
    for (const [file, cfg] of Object.entries(configs))
      assert.deepEqual(JSON.parse(readFileSync(join(consumer, file), "utf8")), cfg);
  }
});

test("independent squad launchers survive linked uninstall and switching to copy", () => {
  for (const operation of ["uninstall", "switch", "switch-from-four-links"]) {
    const switching = operation !== "uninstall";
    const target = initGitRepo("team-launcher-" + operation);
    const args = ["team-launcher.cjs"];
    writeFileSync(join(target, args[0]), 'console.log("team launcher");');
    const configs = {
      ".mcp.json": { mcpServers: { squad: { command: "node", args, env: { SQUAD_PERSONA: "judge" } } } },
      "opencode.json": { mcp: { squad: { type: "local", command: ["node", ...args] } } },
    };
    for (const [file, cfg] of Object.entries(configs))
      writeFileSync(join(target, file), JSON.stringify(cfg));
    const link = [installSh, "--link", "--root", linkRoot, "--inbox", target];
    if (operation === "switch-from-four-links") link.push("--no-opencode");
    run("bash", link, { env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "judge" } });
    const argsForRemoval = switching ? [installSh, "--no-codex", "--no-link", target] : [uninstallSh, target];
    const before = snapshot(target);
    run("bash", [...argsForRemoval, "--dry-run"]);
    assert.equal(snapshot(target), before);
    run("bash", argsForRemoval);
    assert.equal(existsSync(join(target, ".claude/squad-install-metadata.json")), false);
    assert.equal(existsSync(join(target, ".claude/hooks/squad-mcp.mjs")), switching);
    for (const [file, cfg] of Object.entries(configs))
      assert.equal(readFileSync(join(target, file), "utf8"), JSON.stringify(cfg));
    assert.equal(run("node", args, { cwd: target }).stdout.trim(), "team launcher");
  }
});

test("a failed waker installation restores the previous consumer mode", {
  skip: !["linux", "darwin"].includes(process.platform),
}, () => {
  const home = join(scratch, "broken-waker-home");
  mkdirSync(home);
  writeFileSync(join(home, process.platform === "darwin" ? "Library" : ".config"), "blocked");
  const env = { ...baseEnv, HOME: home, SQUAD_WAKER_NO_SERVICE: "1" };
  for (const from of ["fresh", "linked", "copy"]) {
    const consumer = initGitRepo("rollback-" + from);
    const linked = [installSh, "--link", "--root", linkRoot, consumer];
    const copied = [installSh, "-y", "--no-codex", consumer];
    if (from !== "fresh") run("bash", from === "linked" ? linked : copied);
    // Include ignored copy receipts in the baseline as well.
    run("git", ["add", "-f", "."], { cwd: consumer });
    const result = run("bash", [...(from === "linked" ? copied : linked), "--waker"], { env, code: 1 });
    assert.match(result.stderr, /ENOTDIR|EEXIST/);
    run("git", ["diff", "--exit-code"], { cwd: consumer });
    assert.equal(run("git", ["ls-files", "--others"], { cwd: consumer }).stdout, "");
    if (from === "fresh") assert.deepEqual(readdirSync(consumer), [".git"]);
  }
});

test("switching a copy with owned OpenCode wiring refuses --no-opencode before writing", () => {
  const consumer = initGitRepo("copy-no-oc");
  run("bash", [installSh, "-y", "--no-codex", consumer]);
  const before = snapshot(consumer);
  const result = run("bash", [installSh, "--link", "--no-opencode", "--root", linkRoot, consumer], { code: 1 });
  assert.match(result.stderr, /--no-opencode/);
  assert.equal(snapshot(consumer), before);
});

test("linked OpenCode server ownership survives a missing command link", () => {
  for (const operation of ["uninstall", "switch"]) {
    const target = initGitRepo("missing-opencode-link-" + operation);
    const link = [installSh, "--link", "--root", linkRoot, target];
    run("bash", link);
    rmSync(join(target, ".opencode/commands/squad"));
    const path = join(target, "opencode.json");
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    const sibling = { type: "remote", url: "https://example.org/mcp" };
    cfg.mcp.sibling = sibling;
    writeFileSync(path, JSON.stringify(cfg));
    const before = snapshot(target);
    for (const flags of [[], ["--dry-run"], ["--check"]]) {
      const result = run("bash", [...link, "--no-opencode", ...flags], { code: 1 });
      assert.match(result.stderr, /OpenCode.*--no-opencode/);
      assert.equal(snapshot(target), before);
    }
    const args = operation === "switch" ? [installSh, "--no-codex", target] : [uninstallSh, target];
    run("bash", args);
    const servers = JSON.parse(readFileSync(path, "utf8")).mcp;
    assert.deepEqual(servers.sibling, sibling);
    if (operation === "switch") assert.deepEqual(servers.squad.command, ["node", ".claude/hooks/squad-mcp.mjs"]);
    else assert.equal(servers.squad, undefined);
    assert.equal(existsSync(join(target, ".claude/squad-install-metadata.json")), false);
  }
});

test("install and check require runnable host entry points and enabled OpenCode wiring", () => {
  const consumer = initGitRepo("incomplete");
  const args = [installSh, "--link", "--root", linkRoot, consumer];
  run("bash", args);
  const ocPath = join(consumer, "opencode.json");
  const saved = readFileSync(ocPath);
  writeFileSync(ocPath, '{"mcp":{}}');
  const broken = run("bash", [installSh, "--check", consumer], { code: 1 });
  assert.match(broken.stderr, /opencode\.json/);
  writeFileSync(ocPath, saved);
  const resync = "skills/squad/scripts/resync-installed.sh";
  const entry = join(versionTree, resync);
  const mode = lstatSync(entry).mode;
  try {
    chmodSync(entry, 0o644);
    assert.ok(run("bash", [...args, "--check"], { code: 1 }).stderr.includes(resync));
    const fresh = initGitRepo("incomplete-fresh");
    const before = snapshot(fresh);
    assert.ok(run("bash", [installSh, "--link", "--root", linkRoot, fresh], { code: 1 }).stderr.includes(resync));
    assert.equal(snapshot(fresh), before);
  } finally {
    chmodSync(entry, mode);
  }
});

// Paths only: modification times change when a rollback rewrites a file.
function layout(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const p = join(d, entry.name);
      const st = lstatSync(p);
      out.push(
        st.isSymbolicLink()
          ? `${p} -> ${readlinkSync(p)}`
          : st.isDirectory()
            ? `${p}/`
            : `${p} ${readFileSync(p, "utf8")}`,
      );
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.join("\n");
}

test("a failing merged-file write restores the previous install for link, uninstall and switch", { skip: process.getuid?.() === 0 }, () => {
  const copyArgs = [installSh, "-y", "--no-codex", "--no-link"];
  const linkArgs = [installSh, "--link", "--root", linkRoot];
  for (const operation of ["link", "uninstall", "switch"]) {
    const consumer = initGitRepo(`failing-write-${operation}`);
    if (operation === "link") run("bash", [...copyArgs, consumer]);
    else run("bash", [...linkArgs, consumer]);
    const before = layout(consumer);
    // New files in the root fail; existing subdirectories stay writable.
    chmodSync(consumer, 0o555);
    try {
      const args =
        operation === "link"
          ? [...linkArgs, consumer]
          : operation === "uninstall"
            ? [uninstallSh, consumer]
            : [installSh, "--no-codex", consumer];
      const result = run("bash", args, { code: 1 });
      assert.match(result.stderr, /EACCES/);
    } finally {
      chmodSync(consumer, 0o755);
    }
    assert.equal(layout(consumer), before, operation);
    assert.equal(
      existsSync(join(consumer, ".claude/squad-install-metadata.json")),
      operation !== "link",
    );
  }
});

test("Claude servers and hooks that use removed files or launcher metadata stop the change before writing", () => {
  const env = { ...baseEnv, SQUAD_CLAUDE_PERSONA: "wrapped" };
  const copyArgs = [installSh, "-y", "--no-codex", "--no-link", "--reentry", "--inbox"];
  const linkArgs = [installSh, "--link", "--root", linkRoot, "--reentry", "--inbox"];
  const edit = (consumer, file, change) => {
    const path = join(consumer, file);
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    change(cfg);
    writeFileSync(path, JSON.stringify(cfg));
  };

  // Copy to linked: a flag before the launcher, a second server and wrapped hooks.
  for (const [label, change, file, pattern] of [
    ["flag", cfg => cfg.mcpServers.squad.args.unshift("--no-warnings"), ".mcp.json", /mcpServers\/squad still uses/],
    ["second server", cfg => { cfg.mcpServers.other = { ...cfg.mcpServers.squad, env: {} }; }, ".mcp.json", /mcpServers\/other still uses/],
    ["hooks", cfg => {
      for (const groups of Object.values(cfg.hooks))
        for (const group of groups)
          for (const hook of group.hooks) hook.command = `bash "${hook.command}"`;
    }, ".claude/settings.json", /hooks\/\w+ still uses/],
  ]) {
    const consumer = initGitRepo(`copy-references-${label.replace(" ", "-")}`);
    run("bash", [...copyArgs, consumer], { env });
    edit(consumer, file, change);
    const before = layout(consumer);
    const result = run("bash", [...linkArgs, consumer], { env, code: 1 });
    assert.match(result.stderr, pattern, label);
    assert.equal(layout(consumer), before, label);
  }

  // Linked to uninstall, copy mode or another channel: a second launcher user.
  const otherChannel = join(linkRoot, "squad", "other");
  for (const operation of ["uninstall", "switch", "relink"]) {
    const consumer = initGitRepo(`linked-references-${operation}`);
    run("bash", [...linkArgs, consumer], { env });
    edit(consumer, ".mcp.json", cfg => {
      cfg.mcpServers.other = { ...cfg.mcpServers.squad, env: {} };
    });
    if (operation === "relink") {
      rmSync(otherChannel, { force: true });
      symlinkSync(versionTree, otherChannel);
    }
    const before = layout(consumer);
    const args =
      operation === "uninstall"
        ? [uninstallSh, consumer]
        : operation === "switch"
          ? [installSh, "--no-codex", consumer]
          : [installSh, "--link=other", "--root", linkRoot, consumer];
    const result = run("bash", args, { env, code: 1 });
    assert.match(result.stderr, /mcpServers\/other still uses/, operation);
    assert.equal(layout(consumer), before, operation);
  }
});

test("retargeting a channel or root preserves the repository minimum version", () => {
  const destinationTree = join(scratch, "retarget-version-tree");
  cpSync(versionTree, destinationTree, { recursive: true, verbatimSymlinks: true });
  symlinkSync(destinationTree, join(toolRoot, "retarget-version"));
  const otherRoot = join(scratch, "retarget-root");
  mkdirSync(join(otherRoot, "squad"), { recursive: true });
  symlinkSync(destinationTree, join(otherRoot, "squad/stable"));

  for (const [root, channel] of [
    [linkRoot, "retarget-version"],
    [otherRoot, "stable"],
  ]) {
    const target = initGitRepo("version-floor-" + channel);
    run("bash", [installSh, "--link", "--root", linkRoot, target]);
    const metaPath = join(target, ".claude/squad-install-metadata.json");
    const original = JSON.parse(readFileSync(metaPath, "utf8"));
    assert.equal(original.min_version, version);
    const retarget = [installSh, "--link=" + channel, "--root", root, target];
    const before = snapshot(target);

    writeFileSync(join(destinationTree, "VERSION"), "0.0.1\n");
    const refused = run("bash", retarget, { code: 1 });
    assert.ok(refused.stderr.includes("min_version " + version), refused.stderr);
    assert.deepEqual(JSON.parse(readFileSync(metaPath, "utf8")), original);
    assert.equal(snapshot(target), before);
    run("bash", [installSh, "--check", target]);

    writeFileSync(join(destinationTree, "VERSION"), "99.0.0\n");
    run("bash", retarget);
    assert.deepEqual(JSON.parse(readFileSync(metaPath, "utf8")), {
      ...original,
      link_root: root,
      channel,
    });
    run("bash", [installSh, "--check", target]);
  }
});

test("a copy worktree can switch to linked mode with a runtime beside the primary checkout", async () => {
  const primary = initGitRepo("sibling-runtime/primary");
  const source = join(dirname(primary), "squad");
  symlinkSync(repoRoot, source);
  const installer = join(source, "install.sh");
  run("bash", [installer, "--no-codex", "--no-link", primary]);
  run("git", ["add", "-A"], { cwd: primary });
  run("git", ["commit", "-qm", "copy install"], { cwd: primary });
  const worktree = join(scratch, "separate-worktrees/consumer");
  run("git", ["worktree", "add", "--detach", worktree], { cwd: primary });
  assert.equal(existsSync(join(worktree, ".claude/skills/squad/.install-local.json")), false);
  const claude = JSON.parse(readFileSync(join(worktree, ".mcp.json"), "utf8")).mcpServers.squad;
  const opencode = JSON.parse(readFileSync(join(worktree, "opencode.json"), "utf8")).mcp.squad;
  assert.equal(claude.env.SQUAD_RUNTIME, "../squad/dist/index.js");
  assert.equal(opencode.environment.SQUAD_RUNTIME, claude.env.SQUAD_RUNTIME);
  const link = ["--link", "--root", linkRoot, worktree];
  run("bash", [installer, ...link, "--dry-run"]);

  // A second Squad source beside the worktree only provides the runtime if
  // the primary checkout's candidate is missing.
  const otherSource = join(dirname(worktree), "squad");
  symlinkSync(versionTree, otherSource);
  const otherInstaller = join(otherSource, "install.sh");
  const refused = run("bash", [otherInstaller, ...link], { code: 1 });
  assert.match(refused.stderr, /custom SQUAD_RUNTIME/);
  assert.equal(run("git", ["status", "--porcelain"], { cwd: worktree }).stdout, "");
  rmSync(source);
  run("bash", [otherInstaller, ...link, "--dry-run"]);
  symlinkSync(repoRoot, source);

  run("bash", [installer, ...link]);
  run("bash", [installer, "--check", worktree]);
  const room = join(primary, ".squad/squad.db");
  assert.equal((await joinViaMcpJson(worktree)).db, room);
  const linkedOc = JSON.parse(readFileSync(join(worktree, "opencode.json"), "utf8")).mcp.squad;
  const [command, ...args] = linkedOc.command;
  const started = run(command, args, { cwd: worktree, env: { ...baseEnv, ...linkedOc.environment } });
  assert.match(started.stderr, /squad MCP server running on stdio/);
  assert.equal(existsSync(join(primary, ".claude/squad-install-metadata.json")), false);
  assert.equal(run("git", ["status", "--porcelain"], { cwd: primary }).stdout, "");
  assert.equal((await joinViaMcpJson(primary)).db, room);
});

test("a copy worktree starts its configured MCP server after the primary linked channel rolls back", async () => {
  const primary = initGitRepo("mixed-mode-primary");
  run("bash", [installSh, "--no-codex", "--no-link", primary]);
  run("git", ["add", "-A"], { cwd: primary });
  run("git", ["commit", "-qm", "copy install"], { cwd: primary });
  const copy = join(scratch, "mixed-mode-copy");
  run("git", ["worktree", "add", "--detach", copy], { cwd: primary });

  const newerTree = join(scratch, "mixed-mode-newer");
  cpSync(versionTree, newerTree, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(newerTree, "VERSION"), "99.0.0\n");
  const channel = join(toolRoot, "mixed-mode");
  symlinkSync(newerTree, channel);
  run("bash", [installSh, "--link=mixed-mode", "--root", linkRoot, primary]);
  rmSync(channel);
  symlinkSync(versionTree, channel);

  const linked = JSON.parse(readFileSync(join(primary, ".mcp.json"), "utf8")).mcpServers.squad;
  const refused = run(linked.command, linked.args, {
    cwd: primary,
    env: { ...baseEnv, ...linked.env },
    code: 1,
  });
  assert.match(refused.stderr, /older than min_version 99\.0\.0/);
  assert.equal(existsSync(join(copy, ".claude/squad-install-metadata.json")), false);
  const joined = await joinViaMcpJson(copy);
  assert.equal(joined.db, join(primary, ".squad/squad.db"));
});

test("linked consumers can retarget their managed launchers and hooks to another channel", () => {
  const canary = join(toolRoot, "retarget-canary");
  symlinkSync(versionTree, canary);
  for (const opencode of [true, false]) {
    const target = initGitRepo("retarget-" + opencode);
    const flags = ["--root", linkRoot, "--reentry", "--inbox", target];
    if (!opencode) flags.push("--no-opencode");
    const env = { ...baseEnv, SQUAD_CLAUDE_PERSONA: "retarget" };
    run("bash", [installSh, "--link", ...flags], { env });
    const path = join(target, ".mcp.json");
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    const reader = { command: "cat", args: [".claude/squad-install-metadata.json"] };
    cfg.mcpServers.reader = reader;
    cfg.mcpServers.squad.env.TOOL_HOME = stableChannel;
    writeFileSync(path, JSON.stringify(cfg));
    const retarget = [installSh, "--link=retarget-canary", ...flags];
    if (opencode) {
      const ocPath = join(target, "opencode.json");
      const original = readFileSync(ocPath, "utf8");
      const oc = JSON.parse(original);
      oc.mcp.other = oc.mcp.squad;
      writeFileSync(ocPath, JSON.stringify(oc));
      const pinned = snapshot(target);
      const refused = run("bash", retarget, { env, code: 1 });
      assert.match(refused.stderr, /opencode\.json:mcp\/other still uses/);
      assert.equal(snapshot(target), pinned);
      writeFileSync(ocPath, original);
    }
    const before = snapshot(target);
    run("bash", [...retarget, "--dry-run"], { env });
    assert.equal(snapshot(target), before);
    run("bash", retarget, { env });
    run("bash", [...retarget, "--check"], { env });
    const servers = JSON.parse(readFileSync(path, "utf8")).mcpServers;
    assert.deepEqual(servers.reader, reader);
    assert.equal(servers.squad.env.TOOL_HOME, stableChannel);
    assert.equal(JSON.parse(run("cat", reader.args, { cwd: target }).stdout).channel, "retarget-canary");
    assert.equal(servers.squad.args.at(-3), canary);
    if (opencode) {
      const oc = JSON.parse(readFileSync(join(target, "opencode.json"), "utf8"));
      assert.deepEqual(oc.mcp.squad.command, ["node", ...servers.squad.args]);
    } else assert.equal(existsSync(join(target, "opencode.json")), false);
    const settings = JSON.parse(readFileSync(join(target, ".claude/settings.json"), "utf8"));
    for (const [event, [group]] of Object.entries(settings.hooks)) {
      const script = event === "Stop" ? "squad-reentry.sh" : "squad-inbox.sh";
      assert.equal(group.hooks[0].command, expectedHookCommand(join(canary, "hooks", script)));
    }
  }
});

test("copy-to-linked checks surviving hooks in their actual file and event", () => {
  const consumer = initGitRepo("surviving-copy-hooks");
  run("bash", [installSh, "--no-codex", "--reentry", "--inbox", consumer], {
    env: { ...baseEnv, SQUAD_CLAUDE_PERSONA: "surviving-hooks" },
  });
  const shared = join(consumer, ".claude/settings.json");
  const settings = JSON.parse(readFileSync(shared, "utf8"));
  writeFileSync(join(consumer, ".claude/settings.local.json"), JSON.stringify(settings));
  settings.hooks.SessionStart = settings.hooks.Stop;
  writeFileSync(shared, JSON.stringify(settings));
  const before = snapshot(consumer);
  const res = run("bash", [installSh, "--link", "--root", linkRoot, consumer], { code: 1 });
  for (const event of ["Stop", "PostToolUse", "UserPromptSubmit"])
    assert.ok(res.stderr.includes(`settings.local.json:hooks/${event} still uses`), res.stderr);
  assert.ok(res.stderr.includes("settings.json:hooks/SessionStart still uses"), res.stderr);
  assert.equal(snapshot(consumer), before);
});

test("symlinked personal Claude settings survive both mode switches and linked uninstall", () => {
  const consumer = initGitRepo("personal-settings-link");
  const settings = join(consumer, ".claude/settings.local.json");
  const personal = join(scratch, "personal-claude.json");
  const config = command => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
  mkdirSync(dirname(settings));
  writeFileSync(personal, config("pwd"));
  symlinkSync(personal, settings);
  const link = [installSh, "--link", "--root", linkRoot, consumer];
  const copy = [installSh, "--no-codex", "--no-link", consumer];
  run("bash", link);

  for (const [args, dependency] of [
    [copy, ".claude/skills/squad/instructions.md"],
    [link, ".claude/hooks/squad-mcp.mjs"],
    [[uninstallSh, consumer], ".claude/skills/squad/SKILL.md"],
  ]) {
    const dependent = config("cat " + dependency);
    writeFileSync(personal, dependent);
    const before = snapshot(consumer);
    for (const attempt of [[...args, "--dry-run"], args]) {
      const refused = run("bash", attempt, { code: 1 });
      assert.ok(refused.stderr.includes("settings.local.json:hooks/Stop still uses " + dependency), refused.stderr);
      assert.equal(snapshot(consumer), before);
      assert.equal(readFileSync(personal, "utf8"), dependent);
    }
    writeFileSync(personal, config("pwd"));
    run("bash", [...args, "--dry-run"]);
    assert.equal(snapshot(consumer), before);
    run("bash", args);
    assert.equal(readlinkSync(settings), personal);
    assert.equal(readFileSync(personal, "utf8"), config("pwd"));
  }
});

test("a dangling personal settings symlink survives mode switches and linked uninstall", () => {
  const consumer = initGitRepo("dangling-personal-settings");
  const settings = join(consumer, ".claude/settings.local.json");
  const absent = join(scratch, "absent-personal.json");
  const link = [installSh, "--link", "--root", linkRoot, consumer];
  mkdirSync(dirname(settings));
  symlinkSync(absent, settings);
  run("bash", link);
  for (const args of [[installSh, "--no-codex", consumer], link, [uninstallSh, consumer]]) {
    const before = snapshot(consumer);
    run("bash", [...args, "--dry-run"]);
    assert.equal(snapshot(consumer), before);
    run("bash", args);
    assert.equal(readlinkSync(settings), absent);
    assert.equal(existsSync(absent), false);
  }
});

test("linked removal preserves the file a personal settings symlink points to", () => {
  const consumer = initGitRepo("personal-settings-target");
  run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
  const settings = join(consumer, ".claude/settings.local.json");
  symlinkSync("squad-install-metadata.json", settings);
  const original = readFileSync(settings, "utf8");
  const before = snapshot(consumer);
  for (const args of [[uninstallSh, consumer], [installSh, "--no-codex", consumer]]) {
    const refused = run("bash", args, { code: 1 });
    assert.match(refused.stderr, /settings\.local\.json.*squad-install-metadata\.json/);
    assert.equal(snapshot(consumer), before);
    assert.equal(readFileSync(settings, "utf8"), original);
  }
});

test("linked and copy installs preserve a consumer hook that reads shared payload paths", () => {
  const consumer = initGitRepo("shared-hook-paths");
  const link = [installSh, "--link", "--root", linkRoot, consumer];
  const copy = [installSh, "--no-codex", "--no-link", consumer];
  run("bash", link);
  const settings = join(consumer, ".claude/settings.local.json");
  const command = "test -d .agents/skills/squad/references && " +
    "cat .claude/skills/squad/SKILL.md .agents/skills/squad/references/conventions.md .claude/commands/squad/join.md";
  const config = cmd => JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: cmd }] }] },
  });
  writeFileSync(settings, config(command));
  const output = run("sh", ["-c", command], { cwd: consumer }).stdout;
  assert.ok(output.length > 0);

  // This file lives under the same skill link, but only exists in linked mode.
  writeFileSync(settings, config(command + " .claude/skills/squad/instructions.md"));
  const before = snapshot(consumer);
  const refused = run("bash", copy, { code: 1 });
  assert.ok(refused.stderr.includes("settings.local.json:hooks/SessionStart still uses .claude/skills/squad/instructions.md"), refused.stderr);
  assert.equal(snapshot(consumer), before);

  writeFileSync(settings, config(command));
  const linked = snapshot(consumer);
  const uninstall = run("bash", [uninstallSh, consumer], { code: 1 });
  assert.match(uninstall.stderr, /settings\.local\.json:hooks\/SessionStart still uses/);
  assert.equal(snapshot(consumer), linked);
  run("bash", [...copy, "--dry-run"]);
  assert.equal(snapshot(consumer), linked);
  for (const args of [copy, link]) {
    run("bash", args);
    assert.equal(lstatSync(join(consumer, ".claude/skills/squad")).isSymbolicLink(), args === link);
    assert.equal(readFileSync(settings, "utf8"), config(command));
    assert.equal(run("sh", ["-c", command], { cwd: consumer }).stdout, output);
  }
});

for (const [name, shared, lost, missing] of [
  [
    "paths relative to cd",
    "(cd .claude/skills/squad && cat SKILL.md) && cd .agents/skills/squad && cat references/conventions.md",
    "cd .agents/skills/squad && cat instructions.md",
    ".agents/skills/squad/instructions.md",
  ],
  [
    "wildcard matches",
    'cat .claude/commands/squad/*.md "$PWD/.claude/skills/squad/references/"*.md && cd .agents/skills/squad && cat references/*.md',
    'cat "$PWD/.claude/skills/squad/"*.md',
    ".claude/skills/squad/instructions.md",
  ],
]) {
  test(`linked-to-copy preflight checks hook ${name}`, () => {
    const consumer = initGitRepo("[consumer] " + name);
    const link = [installSh, "--link", "--root", linkRoot, consumer];
    const copy = [installSh, "--no-codex", "--no-link", consumer];
    run("bash", link);
    const settings = join(consumer, ".claude/settings.local.json");
    const enable = command => writeFileSync(settings, JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] },
    }));
    const invoke = command => run("sh", ["-c", command], { cwd: consumer }).stdout;

    enable(shared);
    const expected = invoke(shared);
    assert.ok(expected.length > 0);
    for (const args of [copy, link]) {
      run("bash", args);
      const installed = JSON.parse(readFileSync(settings)).hooks.SessionStart[0].hooks[0].command;
      assert.equal(installed, shared);
      assert.equal(invoke(installed), expected);
    }

    enable(lost);
    assert.ok(invoke(lost).length > 0);
    const before = snapshot(consumer);
    for (const args of [[...copy, "--dry-run"], copy]) {
      const refusal = run("bash", args, { code: 1 });
      assert.ok(refusal.stderr.includes("settings.local.json:hooks/SessionStart still uses " + missing), refusal.stderr);
      assert.equal(snapshot(consumer), before);
    }
  });
}

test("linked removal refuses before deleting surviving server and hook dependencies", () => {
  const consumer = initGitRepo("team's linked commands");
  run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
  const launcher = ".claude/hooks/squad/squad-mcp.mjs";
  const mcpPath = join(consumer, ".mcp.json");
  const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  mcp.mcpServers.squad.args.unshift("--no-warnings");
  mcp.mcpServers.other = { command: "node", args: [launcher] };
  writeFileSync(mcpPath, JSON.stringify(mcp));
  const ocPath = join(consumer, "opencode.json");
  const oc = JSON.parse(readFileSync(ocPath, "utf8"));
  oc.mcp.squad.command = ["node", launcher];
  oc.mcp.other = { type: "local", command: ["node", join(consumer, launcher)] };
  writeFileSync(ocPath, JSON.stringify(oc));
  writeFileSync(join(consumer, "opencode.jsonc"), "// local settings\n" + JSON.stringify({ mcp: { extra: oc.mcp.other } }));
  const script = ".claude/hooks/squad/squad-reentry.sh";
  writeFileSync(join(consumer, ".claude/settings.local.json"), JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: `bash ${script}` }] }],
      SessionStart: [{ hooks: [{ type: "command", command: `bash ${quotedPath(join(consumer, script))}` }] }],
    },
  }));
  for (const args of [[uninstallSh, consumer], [installSh, "--no-codex", consumer]]) {
    const before = snapshot(consumer);
    const res = run("bash", args, { code: 1 });
    for (const location of [
      ".mcp.json:mcpServers/squad", ".mcp.json:mcpServers/other",
      "opencode.json:mcp/squad", "opencode.json:mcp/other", "opencode.jsonc:mcp/extra",
      "settings.local.json:hooks/Stop", "settings.local.json:hooks/SessionStart",
    ]) assert.ok(res.stderr.includes(location + " still uses"), res.stderr);
    assert.equal(snapshot(consumer), before);
  }
});

test("a consumer destination inside the shared host tree is rejected before writing", () => {
  const before = layout(linkRoot);
  for (const target of [stableChannel, versionTree]) {
    const result = run("bash", [installSh, "--link", "--root", linkRoot, target], { code: 1 });
    assert.match(result.stderr, /shared Squad host tree/);
    assert.equal(layout(linkRoot), before);
  }
  const fromChannel = run("bash", [join(stableChannel, "install.sh"), "--link", "--root", linkRoot], {
    cwd: stableChannel,
    code: 1,
  });
  assert.match(fromChannel.stderr, /shared Squad host tree/);
  assert.equal(layout(linkRoot), before);
});

test("a fresh CRLF checkout preserves instruction blocks through the linked lifecycle", () => {
  const prefix = "Consumer instructions.\r\n\r\n";
  const suffix = "\r\nMore consumer instructions.\r\n";
  for (const useAttributes of [true, false]) {
    const seed = initGitRepo("eol-seed-" + useAttributes);
    if (useAttributes) writeFileSync(join(seed, ".gitattributes"), "*.md text eol=crlf\n");
    run("bash", [installSh, "--link", "--root", linkRoot, seed]);
    const claude = join(seed, "CLAUDE.md");
    writeFileSync(claude, prefix.replaceAll("\r", "") + readFileSync(claude, "utf8") + suffix.replaceAll("\r", ""));
    run("git", ["add", "-A"], { cwd: seed });
    run("git", ["commit", "-qm", "linked install"], { cwd: seed });

    const target = join(scratch, "eol-clone-" + useAttributes);
    run("git", ["clone", "-q", "-c", "core.autocrlf=" + !useAttributes, seed, target]);
    assert.equal(run("git", ["status", "--porcelain"], { cwd: target }).stdout, "");
    const link = [installSh, "--link", "--root", linkRoot, target];
    const paths = ["CLAUDE.md", "AGENTS.md"].map(rel => join(target, rel));
    const original = paths.map(path => readFileSync(path, "utf8"));
    for (const content of original) {
      assert.match(content, /\r\n/);
      assert.doesNotMatch(content, /(?<!\r)\n/);
    }
    run("bash", [...link, "--check"]);
    run("bash", link);
    assert.deepEqual(paths.map(path => readFileSync(path, "utf8")), original);

    writeFileSync(paths[0], original[0].replace("## Squad", "## Local instructions"));
    const edited = snapshot(target);
    const refusal = run("bash", link, { code: 1 });
    assert.match(refusal.stdout + refusal.stderr, /modified.*block/);
    assert.equal(snapshot(target), edited);

    // Refresh an unstamped block in place, including its original line endings.
    for (const [i, path] of paths.entries())
      writeFileSync(path, original[i].replace(/^<!-- squad:sha256=[a-f0-9]{64} -->\r\n/m, ""));
    run("bash", link);
    assert.deepEqual(paths.map(path => readFileSync(path, "utf8")), original);

    // Older hosts could sign a CRLF template before Git normalized the file.
    const template = readFileSync(join(stableChannel, "skills/squad/instructions.md"), "utf8");
    const oldStamp = createHash("sha256").update(template.trimEnd().replace(/\r?\n/g, "\r\n")).digest("hex");
    for (const [i, path] of paths.entries())
      writeFileSync(path, original[i].replace(/squad:sha256=[a-f0-9]{64}/, "squad:sha256=" + oldStamp));
    run("bash", [...link, "--check"]);

    if (useAttributes) {
      run("bash", [uninstallSh, target]);
      assert.equal(readFileSync(paths[0], "utf8"), prefix + suffix);
      assert.equal(existsSync(paths[1]), false);
    } else {
      run("bash", [installSh, "--no-codex", "--no-link", target]);
      for (const [i, path] of paths.entries())
        assert.equal(readFileSync(path, "utf8"), original[i].replace(/^<!-- squad:sha256=[a-f0-9]{64} -->\r\n/m, ""));
      run("bash", [installSh, "--check", "--no-codex", target]);
    }
  }
});

test("a channel template upgrade recognizes installed instruction blocks and preserves edits", () => {
  const next = "9.8.7";
  const tree = join(versionsRoot, next);
  cpSync(versionTree, tree, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(tree, "VERSION"), next + "\n");
  const instructions = join(tree, "skills/squad/instructions.md");
  const original = readFileSync(instructions, "utf8");
  writeFileSync(instructions, original + "\nUpdated channel instructions.\n");
  const operations = ["refresh", "switch", "uninstall", "legacy", "edited"];
  const consumers = new Map();
  for (const operation of operations) {
    const target = initGitRepo("upgraded-template-" + operation);
    for (const file of ["AGENTS.md", "CLAUDE.md"]) writeFileSync(join(target, file), "Project rules.\n");
    run("bash", [installSh, "--link", "--root", linkRoot, target]);
    consumers.set(operation, target);
  }
  // Reproduce a consumer written by the installer before block digests.
  for (const file of ["AGENTS.md", "CLAUDE.md"]) {
    writeFileSync(join(consumers.get("legacy"), file), "Project rules.\n<!-- BEGIN SQUAD -->\n" + original.trimEnd() + "\n<!-- END SQUAD -->\n");
    const path = join(consumers.get("edited"), file);
    writeFileSync(path, readFileSync(path, "utf8").replace("## Squad", "## Local Squad"));
  }
  try {
    run("bash", [installSh, "--host", "--root", linkRoot, "--channel", "stable", "--activate", next]);
    const install = join(stableChannel, "install.sh");
    const uninstall = join(stableChannel, "uninstall.sh");
    for (const [operation, target] of consumers) {
      const link = [install, "--link", "--root", linkRoot, target];
      const copy = [install, "--no-codex", target];
      const remove = [uninstall, target];
      if (operation === "edited") {
        const before = snapshot(target);
        for (const args of [link, copy, remove]) {
          const result = run("bash", args, { code: 1 });
          assert.match(result.stdout + result.stderr, /modified.*block/);
          assert.equal(snapshot(target), before);
        }
        continue;
      }
      if (operation === "refresh") {
        const stale = run("bash", [...link, "--check"], { code: 1 });
        assert.match(stale.stderr, /AGENTS\.md/);
      }
      run("bash", operation === "switch" ? copy : operation === "uninstall" ? remove : link);
      for (const file of ["AGENTS.md", "CLAUDE.md"]) {
        const text = readFileSync(join(target, file), "utf8");
        if (operation === "uninstall") assert.equal(text, "Project rules.\n");
        else {
          assert.ok(text.startsWith("Project rules.\n"));
          assert.match(text, /Updated channel instructions/);
        }
      }
      if (operation === "refresh") run("bash", [...link, "--check"]);
    }
  } finally {
    run("bash", [installSh, "--host", "--root", linkRoot, "--channel", "stable", "--activate", version]);
    rmSync(tree, { recursive: true });
  }
});

test("a four-link lifecycle leaves consumer-owned OpenCode files in place and checks their dependencies", () => {
  for (const [operation, fixture] of [
    ["switch", "ancestor"], ["uninstall", "directory"], ["uninstall", "matching-link"],
  ]) {
    const target = initGitRepo(`optional-opencode-${operation}-${fixture}`);
    const external = join(scratch, "opencode-files-" + fixture);
    mkdirSync(join(external, "commands/squad"), { recursive: true });
    const leaf = join(target, ".opencode/commands/squad");
    if (fixture === "ancestor") symlinkSync(external, join(target, ".opencode"), "dir");
    else if (fixture === "directory") {
      mkdirSync(leaf, { recursive: true });
      writeFileSync(join(leaf, "mine.md"), "My command.\n");
    } else {
      mkdirSync(join(target, ".opencode/commands"), { recursive: true });
      symlinkSync(join(stableChannel, "opencode/commands"), leaf);
    }
    const configs = ["opencode.json", "opencode.jsonc"];
    for (const file of configs) {
      writeFileSync(join(external, file), "{}\n");
      symlinkSync(join(external, file), join(target, file));
    }
    const link = [installSh, "--link", "--no-opencode", "--root", linkRoot, target];
    run("bash", link);
    const receipt = join(target, ".claude/squad-install-metadata.json");
    // Older four-link installs recorded only the five common metadata fields.
    if (fixture !== "matching-link") {
      const legacy = JSON.parse(readFileSync(receipt, "utf8"));
      delete legacy.opencode;
      writeFileSync(receipt, JSON.stringify(legacy));
      run("bash", link);
    }
    assert.equal(JSON.parse(readFileSync(receipt, "utf8")).opencode, false);
    const before = snapshot(target);
    run("bash", link);
    run("bash", [installSh, "--check", target]);
    assert.equal(snapshot(target), before);
    const args = operation === "switch" ? [installSh, "--no-codex", "--no-opencode", target] : [uninstallSh, target];
    for (const file of configs) {
      writeFileSync(join(external, file), JSON.stringify({
        mcp: { demo: { type: "local", command: ["node", ".claude/hooks/squad/squad-mcp.mjs"] } },
      }));
      const result = run("bash", args, { code: 1 });
      assert.ok(result.stderr.includes(file + ":mcp/demo still uses"), result.stderr);
      assert.equal(snapshot(target), before);
      writeFileSync(join(external, file), "");
    }
    const kept = snapshot(external);
    run("bash", args);
    assert.equal(snapshot(external), kept);
    for (const file of configs) assert.equal(readlinkSync(join(target, file)), join(external, file));
    if (fixture === "ancestor") assert.equal(readlinkSync(join(target, ".opencode")), external);
    if (fixture === "directory") assert.equal(readFileSync(join(leaf, "mine.md"), "utf8"), "My command.\n");
    if (fixture === "matching-link") assert.equal(readlinkSync(leaf), join(stableChannel, "opencode/commands"));
    assert.equal(existsSync(join(target, ".claude/squad-install-metadata.json")), false);
  }
});

test("independent channel readers survive linked removal and switching to copy", () => {
  for (const operation of ["switch", "uninstall"]) {
    const target = initGitRepo("shared-channel-reader-" + operation);
    run("bash", [installSh, "--link", "--root", linkRoot, target]);
    const command = ["sh", "-c", 'cat "$TOOL_HOME/VERSION"'];
    const env = { TOOL_HOME: stableChannel };
    for (const [file, table, server] of [
      [".mcp.json", "mcpServers", { command: command[0], args: command.slice(1), env }],
      ["opencode.json", "mcp", { type: "local", command, environment: env }],
    ]) {
      const path = join(target, file);
      const cfg = JSON.parse(readFileSync(path, "utf8"));
      cfg[table].reader = server;
      writeFileSync(path, JSON.stringify(cfg));
    }
    const settingsPath = join(target, ".claude/settings.local.json");
    const settings = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command",
      command: "cd " + quotedPath(stableChannel) + " && cat VERSION",
    }] }] } });
    writeFileSync(settingsPath, settings);
    run("bash", operation === "switch" ? [installSh, "--no-codex", target] : [uninstallSh, target]);
    for (const [file, table] of [[".mcp.json", "mcpServers"], ["opencode.json", "mcp"]]) {
      const reader = JSON.parse(readFileSync(join(target, file), "utf8"))[table].reader;
      const argv = Array.isArray(reader.command) ? reader.command : [reader.command, ...reader.args];
      assert.deepEqual(argv, command);
      const output = run(argv[0], argv.slice(1), { env: { ...baseEnv, ...(reader.env ?? reader.environment) } });
      assert.equal(output.stdout.trim(), version);
    }
    assert.equal(readFileSync(settingsPath, "utf8"), settings);
  }
});

test("linked-to-copy preview reports the same copy payload conflict without touching the consumer", () => {
  const target = initGitRepo("preview-copy-conflict");
  run("bash", [installSh, "--link", "--root", linkRoot, target]);
  const file = join(target, ".claude/hooks/squad-mcp.mjs");
  writeFileSync(file, "// consumer owned\n");
  const before = layout(target);
  for (const extra of [["--dry-run"], []]) {
    const result = run("bash", [installSh, "--no-codex", ...extra, target], { code: 1 });
    assert.ok(result.stdout.includes(file + " differs"), result.stdout);
    assert.equal(layout(target), before);
  }
});

test("linked Antigravity support: --no-antigravity keeps 5 links, persona and unrelated servers survive mode switches and uninstall (#397)", () => {
  // 1. --link --no-antigravity keeps 5 directory links and omits .agents/mcp_config.json
  const noAg = initGitRepo("link-no-antigravity");
  const rNoAg = run("bash", [installSh, "--link", "--root", linkRoot, "--no-antigravity", noAg]);
  assert.match(rNoAg.stdout, /5 directory links/);
  assert.equal(existsSync(join(noAg, ".agents/mcp_config.json")), false);
  assert.ok(lstatSync(join(noAg, ".agents/skills/squad")).isSymbolicLink());
  run("bash", [installSh, "--check", noAg]);
  run("bash", [installSh, "--link", "--root", linkRoot, "--no-antigravity", "--check", noAg]);
  run("bash", [uninstallSh, noAg]);
  assert.equal(existsSync(join(noAg, ".agents")), false);

  // 2. Persona pin, unrelated servers, and external custom squad launcher across copy <-> linked <-> uninstall
  const consumer = initGitRepo("link-antigravity-switch");
  mkdirSync(join(consumer, ".agents"), { recursive: true });
  writeFileSync(
    join(consumer, ".agents/mcp_config.json"),
    JSON.stringify({ mcpServers: { other: { command: "other-bin" } } }, null, 2) + "\n",
  );
  run("bash", [installSh, "-y", "--no-codex", "--no-link", consumer], {
    env: { ...baseEnv, SQUAD_ANTIGRAVITY_PERSONA: "ag-pin" },
  });
  // Switching with --no-antigravity when owned refuses cleanly
  const beforeRefuse = snapshot(consumer);
  const refused = run("bash", [installSh, "--link", "--root", linkRoot, "--no-antigravity", consumer], { code: 1 });
  assert.match(refused.stderr, /--no-antigravity/);
  assert.equal(snapshot(consumer), beforeRefuse);

  // Switch copy -> linked
  run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
  const linkedAg = JSON.parse(readFileSync(join(consumer, ".agents/mcp_config.json"), "utf8"));
  assert.deepEqual(linkedAg.mcpServers.other, { command: "other-bin" });
  assert.deepEqual(linkedAg.mcpServers.squad.args, [".claude/hooks/squad/squad-mcp.mjs"]);
  assert.equal(linkedAg.mcpServers.squad.env.SQUAD_PERSONA, "ag-pin");
  assert.equal(linkedAg.mcpServers.squad.env.SQUAD_RUNTIME, undefined);
  assert.equal(linkedAg.mcpServers.squad.timeoutSeconds, 300);

  // Switch linked -> copy preserves persona and unrelated server
  run("bash", [installSh, "-y", "--no-codex", "--no-link", consumer]);
  const copyAg = JSON.parse(readFileSync(join(consumer, ".agents/mcp_config.json"), "utf8"));
  assert.deepEqual(copyAg.mcpServers.other, { command: "other-bin" });
  assert.deepEqual(copyAg.mcpServers.squad.args, [".claude/hooks/squad-mcp.mjs"]);
  assert.equal(copyAg.mcpServers.squad.env.SQUAD_PERSONA, "ag-pin");
  assert.ok(copyAg.mcpServers.squad.env.SQUAD_RUNTIME);

  // Switch back to linked and uninstall leaves only unrelated server
  run("bash", [installSh, "--link", "--root", linkRoot, consumer]);
  run("bash", [uninstallSh, consumer]);
  assert.deepEqual(JSON.parse(readFileSync(join(consumer, ".agents/mcp_config.json"), "utf8")), {
    mcpServers: { other: { command: "other-bin" } },
  });

  // 3. External custom squad launcher in .agents/mcp_config.json survives --link and uninstall untouched
  const custom = initGitRepo("link-antigravity-custom");
  mkdirSync(join(custom, ".agents"), { recursive: true });
  const attended = JSON.stringify(
    { mcpServers: { squad: { command: "node", args: ["scripts/squad-mcp-attended.mjs"] } } },
    null,
    2,
  ) + "\n";
  writeFileSync(join(custom, ".agents/mcp_config.json"), attended);
  run("bash", [installSh, "--link", "--root", linkRoot, custom]);
  assert.equal(readFileSync(join(custom, ".agents/mcp_config.json"), "utf8"), attended);
  run("bash", [uninstallSh, custom]);
  assert.equal(readFileSync(join(custom, ".agents/mcp_config.json"), "utf8"), attended);
});
