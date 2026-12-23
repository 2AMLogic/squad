import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  readlinkSync,
  renameSync,
  readdirSync,
  lstatSync,
  cpSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "squad-lifecycle-")));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
function fixture(name) {
  const home = join(scratch, name),
    repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    CODEX_HOME: join(home, "custom-codex"),
    // Install heals dormant rooms under the source checkout's parent (#132);
    // keep every fixture's heal inside its own scratch home.
    SQUAD_HEAL_ROOT: home,
  };
  delete env.SQUAD_CLAUDE_PERSONA;
  delete env.SQUAD_CODEX_PERSONA;
  delete env.SQUAD_OPENCODE_PERSONA;
  delete env.SQUAD_ANTIGRAVITY_PERSONA;
  const run = (script = "install.sh", args = [], code = 0) => {
    const result = spawnSync(
      "bash",
      [script, "-y", "--no-link", ...args, repo],
      { env, encoding: "utf8" },
    );
    assert.equal(result.status, code, result.stderr + result.stdout);
    return result.stdout + result.stderr;
  };
  return { home, repo, env, run };
}
test("check detects modified files, update preserves them, uninstall removes only owned files", () => {
  const { repo, env, run } = fixture("ownership");
  run();
  run("install.sh", ["--check"]);
  const file = join(repo, ".agents/skills/squad/SKILL.md");
  writeFileSync(file, "user customization\n");
  writeFileSync(join(repo, ".agents/skills/squad/custom.md"), "mine");
  run("install.sh", ["--check"], 1);
  run("install.sh", [], 1);
  assert.equal(readFileSync(file, "utf8"), "user customization\n");
  run("uninstall.sh", [], 1);
  assert.equal(readFileSync(file, "utf8"), "user customization\n");
  assert.ok(existsSync(join(repo, ".agents/skills/squad/custom.md")));
  assert.ok(existsSync(join(env.CODEX_HOME, "prompts/squad-join.md")));
});
test("malformed config and destination symlinks fail before any target writes", () => {
  const a = fixture("invalid");
  writeFileSync(join(a.repo, ".mcp.json"), "{");
  a.run("install.sh", [], 1);
  assert.equal(existsSync(join(a.repo, ".agents")), false);
  const b = fixture("symlink");
  mkdirSync(join(b.home, "elsewhere"));
  symlinkSync(join(b.home, "elsewhere"), join(b.repo, ".agents"));
  b.run("install.sh", [], 1);
  assert.equal(existsSync(join(b.repo, ".claude")), false);
});
function linkAgentsSkills(repo) {
  const skills = join(repo, ".agents/skills");
  const target = join(repo, "defaults/.agents/skills");
  mkdirSync(join(repo, ".agents"), { recursive: true });
  mkdirSync(join(repo, "defaults/.agents"), { recursive: true });
  if (existsSync(skills)) renameSync(skills, target);
  else mkdirSync(join(target, "squad"), { recursive: true });
  writeFileSync(join(target, "squad/sentinel"), "shipped defaults");
  symlinkSync("../defaults/.agents/skills", skills);
  return target;
}

test("a symlinked skills directory skips only the repo-scoped Squad bundle", () => {
  const { home, repo, env, run } = fixture("linked-skills");
  env.SQUAD_CLAUDE_PERSONA = "inbox-worker";
  const target = linkAgentsSkills(repo);
  const original = snapshot(target);
  const skipped = /skipped: .*\.agents\/skills\/squad/g;
  const fresh = snapshot(home);
  const dry = run("install.sh", ["--dry-run"]);
  assert.equal(dry.match(skipped)?.length, 1);
  assert.match(dry, /install: .*\.claude\/skills\/squad\/SKILL.md/);
  assert.deepEqual(snapshot(home), fresh);

  run("install.sh", ["--inbox"]);
  for (const rel of [
    ".claude/skills/squad/SKILL.md",
    ".claude/commands/squad/join.md",
    ".claude/hooks/squad-inbox.sh",
  ])
    assert.ok(existsSync(join(repo, rel)), rel);
  for (const rel of [
    ...["join", "wait", "goals", "card", "clear", "prune", "fanout", "steward"].map(
      (name) => `.opencode/commands/squad-${name}.md`,
    ),
    "AGENTS.md",
    "CLAUDE.md",
  ]) {
    const text = readFileSync(join(repo, rel), "utf8");
    assert.doesNotMatch(text, /\.agents\/skills\/squad\//, rel);
    const paths = [...text.matchAll(/`([^`\s]+\.md)`/g)].map((m) => m[1]);
    assert.ok(paths.length > 0, rel);
    for (const ref of paths)
      assert.ok(existsSync(join(repo, ref)), `${rel} -> ${ref}`);
  }
  assert.match(
    readFileSync(join(repo, ".opencode/commands/squad-join.md"), "utf8"),
    /\.claude\/skills\/squad\/SKILL\.md.*\.claude\/skills\/squad\/references\/join\.md/,
  );
  assert.equal(
    readFileSync(join(repo, "AGENTS.md"), "utf8"),
    readFileSync(join(repo, "CLAUDE.md"), "utf8"),
  );
  const mcp = JSON.parse(readFileSync(join(repo, ".mcp.json")));
  assert.equal(mcp.mcpServers.squad.env.SQUAD_PERSONA, "inbox-worker");
  const { hooks } = JSON.parse(
    readFileSync(join(repo, ".claude/settings.json")),
  );
  for (const event of ["PostToolUse", "UserPromptSubmit"])
    assert.match(hooks[event][0].hooks[0].command, /squad-inbox\.sh$/);
  const installed = snapshot(home);
  const check = run("install.sh", ["--check"], 1);
  assert.equal(check.match(skipped)?.length, 1);
  assert.doesNotMatch(check, /^(install|update|remove):/m);
  assert.deepEqual(snapshot(home), installed);
  run();
  assert.deepEqual(snapshot(home), installed);
  rmSync(join(repo, ".claude/commands/squad/join.md"));
  assert.match(run("install.sh", ["--check"], 1), /install: .*join\.md/);
  run("uninstall.sh");
  assert.equal(existsSync(join(repo, ".claude")), false);
  assert.equal(existsSync(join(repo, ".opencode")), false);
  assert.equal(existsSync(join(repo, ".mcp.json")), false);
  assert.equal(existsSync(join(repo, "AGENTS.md")), false);
  assert.equal(existsSync(join(repo, "CLAUDE.md")), false);
  assert.equal(
    readlinkSync(join(repo, ".agents/skills")),
    "../defaults/.agents/skills",
  );
  assert.deepEqual(snapshot(target), original);
});

for (const action of ["refresh", "uninstall", "recover tracked metadata"]) {
  test(`full-install ownership with a symlinked skills directory: ${action}`, () => {
    const { repo, run } = fixture(`linked-skills-${action}`);
    run();
    const target = linkAgentsSkills(repo);
    const original = snapshot(target);
    const claude = join(repo, ".claude/skills/squad");
    const receipt = join(claude, ".install-local.json");
    if (action === "recover tracked metadata") rmSync(receipt);
    if (action !== "uninstall") {
      run();
      for (const files of [
        JSON.parse(readFileSync(receipt)).files,
        JSON.parse(readFileSync(join(claude, "install-metadata.json")))
          .artifacts,
      ])
        assert.ok(
          Object.keys(files).every((rel) => !rel.startsWith(".agents/")),
        );
      for (const rel of [
        ".opencode/commands/squad-join.md",
        "AGENTS.md",
        "CLAUDE.md",
      ]) {
        const text = readFileSync(join(repo, rel), "utf8");
        assert.doesNotMatch(text, /\.agents\/skills\/squad\//, rel);
        assert.match(text, /\.claude\/skills\/squad\/SKILL\.md/, rel);
      }
    }
    run("uninstall.sh");
    assert.equal(existsSync(claude), false);
    assert.equal(existsSync(join(repo, ".opencode")), false);
    assert.equal(
      readlinkSync(join(repo, ".agents/skills")),
      "../defaults/.agents/skills",
    );
    assert.deepEqual(snapshot(target), original);
  });
}

test("ownership records still validate skipped skill paths and hashes", () => {
  const { home, repo, run } = fixture("linked-skills-receipts");
  run();
  linkAgentsSkills(repo);
  const claude = join(repo, ".claude/skills/squad");
  const local = join(claude, ".install-local.json");
  for (const [filename, key, diagnostic] of [
    [local, "files", /invalid artifact in receipt/],
    [
      join(claude, "install-metadata.json"),
      "artifacts",
      /invalid tracked ownership artifact/,
    ],
  ]) {
    const record = JSON.parse(readFileSync(filename));
    const rel = ".agents/skills/squad/SKILL.md";
    for (const [path, digest] of [
      [rel, "bad hash"],
      [rel + ".unknown", record[key][rel]],
    ]) {
      writeFileSync(
        filename,
        JSON.stringify({
          ...record,
          [key]: { ...record[key], [path]: digest },
        }),
      );
      const before = snapshot(home);
      assert.match(run("install.sh", [], 1), diagnostic);
      assert.deepEqual(snapshot(home), before);
    }
    if (filename === local) rmSync(local);
  }
});

test("CODEX_HOME is respected and one repo uninstall leaves global wiring intact", () => {
  const { repo, home, env, run } = fixture("global");
  run();
  assert.ok(existsSync(join(env.CODEX_HOME, "prompts/squad-join.md")));
  assert.equal(existsSync(join(home, ".codex")), false);
  run("uninstall.sh");
  assert.ok(existsSync(join(env.CODEX_HOME, "config.toml")));
  run("uninstall.sh", ["--global"]);
  assert.equal(
    existsSync(join(env.CODEX_HOME, "prompts/squad-join.md")),
    false,
  );
});
test("custom launchers, pins, unrelated servers and quoted TOML remain intact", () => {
  const { repo, env, run } = fixture("custom-config");
  const custom = {
    mcpServers: {
      other: { command: "other" },
      squad: {
        command: "my-wrapper",
        timeout: 42,
        env: { SQUAD_PERSONA: "legacy", SQUAD_DIR: "/my/room" },
      },
    },
  };
  writeFileSync(join(repo, ".mcp.json"), JSON.stringify(custom));
  mkdirSync(env.CODEX_HOME);
  const toml =
    '# custom\n[mcp_servers."squad"]\ncommand = "wrapper"\n[mcp_servers."squad".env]\nSQUAD_PERSONA = "custom"\n';
  writeFileSync(join(env.CODEX_HOME, "config.toml"), toml);
  run();
  run();
  assert.deepEqual(JSON.parse(readFileSync(join(repo, ".mcp.json"))), custom);
  assert.equal(readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8"), toml);
  assert.match(run("install.sh", ["--check"], 1), /unmanaged Claude launcher/);
  run("uninstall.sh", ["--global"]);
  assert.deepEqual(JSON.parse(readFileSync(join(repo, ".mcp.json"))), custom);
  assert.equal(readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8"), toml);
});
test("user configuration added after installation survives uninstall", () => {
  const { repo, env, run } = fixture("config-edits");
  run();
  const path = join(repo, ".mcp.json");
  const cfg = JSON.parse(readFileSync(path));
  cfg.mcpServers.squad.env.SQUAD_MODEL = "custom";
  cfg.mcpServers.squad.timeout = 321;
  cfg.mcpServers.other = { command: "other" };
  writeFileSync(path, JSON.stringify(cfg));
  const doc = join(repo, "AGENTS.md");
  const before = readFileSync(doc, "utf8");
  writeFileSync(doc, "my instructions\n" + before + "my footer\n");
  run("uninstall.sh");
  assert.deepEqual(JSON.parse(readFileSync(path)), {
    mcpServers: {
      squad: { env: { SQUAD_MODEL: "custom" }, timeout: 321 },
      other: { command: "other" },
    },
  });
  assert.equal(readFileSync(doc, "utf8"), "my instructions\nmy footer\n");
  assert.ok(existsSync(join(env.CODEX_HOME, "config.toml")));
});
test("owned pins survive refresh and hooks preserve neighboring settings", () => {
  const f = fixture("hooks");
  f.env.SQUAD_CLAUDE_PERSONA = "claude-worker";
  f.env.SQUAD_CODEX_PERSONA = "codex-worker";
  mkdirSync(join(f.repo, ".claude"));
  const original = {
    custom: true,
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
  };
  writeFileSync(
    join(f.repo, ".claude/settings.json"),
    JSON.stringify(original),
  );
  f.run("install.sh", ["--reentry"]);
  delete f.env.SQUAD_CLAUDE_PERSONA;
  delete f.env.SQUAD_CODEX_PERSONA;
  f.run();
  f.run("install.sh", ["--check"]);
  // The hook reads its persona from .mcp.json at run time (#358), so the pin
  // that survives the refresh is the one recorded there.
  assert.equal(
    JSON.parse(readFileSync(join(f.repo, ".mcp.json"), "utf8")).mcpServers.squad.env.SQUAD_PERSONA,
    "claude-worker",
  );
  assert.match(
    readFileSync(join(f.env.CODEX_HOME, "config.toml"), "utf8"),
    /codex-worker/,
  );
  f.run("uninstall.sh", ["--global"]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(f.repo, ".claude/settings.json"))),
    original,
  );
});
test("preflight rejects malformed markers, TOML and receipt traversal with no payload writes", () => {
  for (const kind of ["markers", "toml", "receipt"]) {
    const f = fixture("bad-" + kind);
    if (kind === "markers")
      writeFileSync(
        join(f.repo, "AGENTS.md"),
        "before\n<!-- BEGIN SQUAD -->\nuser content",
      );
    if (kind === "toml") {
      mkdirSync(f.env.CODEX_HOME);
      writeFileSync(join(f.env.CODEX_HOME, "config.toml"), "broken = [");
    }
    if (kind === "receipt") {
      mkdirSync(join(f.repo, ".claude/skills/squad"), { recursive: true });
      writeFileSync(
        join(f.repo, ".claude/skills/squad/.install-local.json"),
        JSON.stringify({
          layout_version: 2,
          package: "@rjwalters/squad",
          files: { "../outside": "0".repeat(64) },
          fragments: {},
        }),
      );
    }
    f.run("install.sh", [], 1);
    assert.equal(existsSync(join(f.repo, ".agents")), false);
    assert.equal(existsSync(join(f.repo, ".mcp.json")), false);
  }
});
test("global prompt customization and unrelated prompt files survive explicit global removal", () => {
  const f = fixture("global-edits");
  f.run();
  const path = join(f.env.CODEX_HOME, "prompts/squad-join.md");
  writeFileSync(path, "my prompt");
  writeFileSync(join(f.env.CODEX_HOME, "prompts/squad-extra.md"), "extra");
  f.run("install.sh", ["--check"], 1);
  f.run("uninstall.sh", ["--global"], 1);
  assert.equal(readFileSync(path, "utf8"), "my prompt");
  assert.equal(
    readFileSync(join(f.env.CODEX_HOME, "prompts/squad-extra.md"), "utf8"),
    "extra",
  );
});
test("legacy matching artifacts migrate; unknown stale global prompts are not silently overwritten", () => {
  const f = fixture("legacy");
  mkdirSync(join(f.repo, ".claude/skills/squad"), { recursive: true });
  writeFileSync(
    join(f.repo, ".claude/skills/squad/install-metadata.json"),
    JSON.stringify({ version: "0.5.0", commit: "old", layout_version: 1 }),
  );
  writeFileSync(
    join(f.repo, ".claude/skills/squad/.install-local.json"),
    JSON.stringify({ source: "/old", installed_at: "then" }),
  );
  writeFileSync(
    join(f.repo, ".claude/skills/squad/SKILL.md"),
    readFileSync("skills/squad/SKILL.md"),
  );
  mkdirSync(join(f.env.CODEX_HOME, "prompts"), { recursive: true });
  const old = join(f.env.CODEX_HOME, "prompts/squad-join.md");
  writeFileSync(old, "historical unknown prompt");
  f.run("install.sh", ["--check"], 1);
  f.run("install.sh", [], 1);
  assert.equal(readFileSync(old, "utf8"), "historical unknown prompt");
  rmSync(old);
  f.run();
  assert.equal(
    JSON.parse(
      readFileSync(join(f.repo, ".agents/skills/squad/install-metadata.json")),
    ).layout_version,
    2,
  );
});
const v1 = (name) =>
  readFileSync(new URL(`./fixtures/v0.1.0/${name}`, import.meta.url), "utf8");
function seedV010(f, persona = "old-pin") {
  const put = (rel, text) => {
    mkdirSync(join(f.repo, rel, ".."), { recursive: true });
    writeFileSync(join(f.repo, rel), text);
  };
  put(".claude/skills/squad/SKILL.md", v1("SKILL.md"));
  for (const n of ["join", "goals", "clear"])
    put(`.claude/commands/squad/${n}.md`, v1(`${n}.md`));
  put("CLAUDE.md", `# mine\n\n${v1("block.txt")}\n`);
  put("AGENTS.md", `${v1("block.txt")}\n`);
  put(
    ".mcp.json",
    JSON.stringify({
      mcpServers: {
        other: { command: "x" },
        squad: {
          command: "node",
          args: [resolve("dist/index.js")],
          env: { SQUAD_PERSONA: persona, SQUAD_DIR: join(f.repo, ".squad") },
        },
      },
    }),
  );
}
test("a receipt-less v0.1.0 install is adopted without conflict, keeping the persona pin", () => {
  const f = fixture("v010");
  seedV010(f);
  f.run();
  const mcp = JSON.parse(readFileSync(join(f.repo, ".mcp.json")));
  assert.deepEqual(mcp.mcpServers.squad.args, [".claude/hooks/squad-mcp.mjs"]);
  assert.equal(mcp.mcpServers.squad.env.SQUAD_PERSONA, "old-pin");
  assert.equal(mcp.mcpServers.other.command, "x");
  assert.equal(
    readFileSync(join(f.repo, ".claude/skills/squad/SKILL.md"), "utf8"),
    readFileSync("skills/squad/SKILL.md", "utf8"),
  );
  assert.ok(!readFileSync(join(f.repo, "CLAUDE.md"), "utf8").includes("Join commands: `/squad:join` (Claude) or `/squad-join` (Codex) — then hold\nthe loop"));
  assert.ok(readFileSync(join(f.repo, "CLAUDE.md"), "utf8").startsWith("# mine"));
  const managed = (name) =>
    readFileSync(join(f.repo, name), "utf8").match(
      /<!-- BEGIN SQUAD -->[\s\S]*<!-- END SQUAD -->/,
    )[0];
  const unattended =
    "Join the Squad room for attended sessions. If you are running unattended — no person is part of the session — continue your assigned task without joining the room, claiming files or waiting on teammates, whatever is installed, and post your handoff on the issue or PR.";
  const attendance =
    "an unattended role — no person in the session — does its work without joining, claiming or waiting, whatever is installed, and posts its handoff on the issue or PR";
  const joinScopes =
    "Joining is for attended sessions — when a person in the session asks for the room. An unattended role does not join: it continues its assigned task without joining, claiming or waiting, whatever is installed, and posts its handoff on the issue or PR. In an attended session, if the `squad_*` MCP tools are not available";
  assert.equal(managed("CLAUDE.md"), managed("AGENTS.md"));
  for (const text of [
    managed("CLAUDE.md"),
    managed("AGENTS.md"),
    readFileSync(join(f.repo, ".agents/skills/squad/SKILL.md"), "utf8"),
  ])
    assert.ok(text.includes(unattended));
  for (const runtime of [".agents", ".claude"]) {
    const conventions = readFileSync(
      join(f.repo, runtime, "skills/squad/references/conventions.md"),
      "utf8",
    );
    const roomRule = conventions.split("\n").find((line) => line.startsWith("- **In a room session,"));
    assert.ok(roomRule, `${runtime} must include the attended-room rule`);
    assert.match(
      roomRule,
      /MCP workers.*canonical room directory as `expected_room` to `squad_join`.*before opening presence/,
      `${runtime} must require the MCP room check before opening presence`,
    );
    assert.match(
      roomRule,
      /CLI-only workers use the same `SQUAD_DIR` for joining and announcing themselves with `squad send`/,
      `${runtime} must bind CLI joins and announcements to the same room`,
    );
    assert.ok(
      conventions.includes(attendance),
      `${runtime} conventions intro must state the unconditional attendance rule`,
    );
    const joinRef = readFileSync(
      join(f.repo, runtime, "skills/squad/references/join.md"),
      "utf8",
    );
    assert.ok(
      joinRef.includes(joinScopes),
      `${runtime} join reference must scope the missing-tool stop to attended sessions`,
    );
  }
  f.run("install.sh", ["--check"]);
  f.run("uninstall.sh");
  assert.ok(!existsSync(join(f.repo, ".claude/commands/squad/join.md")));
  assert.ok(!existsSync(join(f.repo, ".claude/skills/squad/SKILL.md")));
  assert.ok(!readFileSync(join(f.repo, "CLAUDE.md"), "utf8").includes("BEGIN SQUAD"));
});
test("a one-byte edit to a v0.1.0 file or block is still a conflict and is left untouched", () => {
  for (const target of [".claude/commands/squad/goals.md", "CLAUDE.md"]) {
    const f = fixture(`v010-edit-${target.replace(/\W/g, "")}`);
    seedV010(f);
    const path = join(f.repo, target);
    const edited = readFileSync(path, "utf8").replace(/squad/i, "Squad!");
    writeFileSync(path, edited);
    const out = f.run("install.sh", [], 1);
    assert.ok(out.includes(path), out);
    assert.equal(readFileSync(path, "utf8"), edited);
  }
});
test("a v0.1.0-form .mcp.json entry pointing at another runtime is preserved and explained", () => {
  const f = fixture("v010-foreign");
  seedV010(f);
  const path = join(f.repo, ".mcp.json");
  const cfg = JSON.parse(readFileSync(path));
  cfg.mcpServers.squad.args = ["/elsewhere/dist/index.js"];
  writeFileSync(path, JSON.stringify(cfg));
  const out = f.run("install.sh", [], 0);
  assert.deepEqual(JSON.parse(readFileSync(path)).mcpServers.squad.args, [
    "/elsewhere/dist/index.js",
  ]);
  assert.match(out, /preserved external launcher/);
});
const v1940 = (name) =>
  readFileSync(new URL(`./fixtures/v0.19.40/${name}`, import.meta.url), "utf8");
// A fresh clone of a repo installed at 0.19.40: every tracked managed file is
// present, but the gitignored ownership receipt is not, and the instruction
// files still hold the released pre-#335 block, byte-identical to upstream.
function freshCloneReceiptLess(f) {
  // install-metadata.json stays: it is tracked, so a fresh clone has it, and
  // its artifact digests recover file ownership. The gitignored receipt does
  // not survive, so block (fragment) ownership is what the hash list restores.
  rmSync(join(f.repo, ".claude/skills/squad/.install-local.json"));
  const seeded = {};
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    seeded[name] = `# consumer ${name}\n\n${v1940("block.txt")}\n\nconsumer footer\n`;
    writeFileSync(join(f.repo, name), seeded[name]);
  }
  return seeded;
}
test("a receipt-less clone with a released 0.19.40 block adopts and updates it", () => {
  const f = fixture("v1940");
  f.run();
  const seeded = freshCloneReceiptLess(f);
  const dry = f.run("install.sh", ["--dry-run", "--no-link"]);
  assert.match(dry, /update: .*CLAUDE\.md/, dry);
  assert.match(dry, /update: .*AGENTS\.md/, dry);
  for (const name of ["CLAUDE.md", "AGENTS.md"])
    assert.equal(
      readFileSync(join(f.repo, name), "utf8"),
      seeded[name],
      "dry-run must not write",
    );
  f.run();
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    const text = readFileSync(join(f.repo, name), "utf8");
    assert.ok(
      text.startsWith(`# consumer ${name}\n\n<!-- BEGIN SQUAD -->`),
      `${name} must keep the consumer text above the block`,
    );
    assert.ok(
      text.endsWith("<!-- END SQUAD -->\n\nconsumer footer\n"),
      `${name} must keep the consumer text below the block`,
    );
    assert.ok(!text.includes("neither the Squad CLI on PATH"), `${name} must not keep the old block`);
    assert.ok(
      text.includes(
        "If you are running unattended — no person is part of the session — continue your assigned task without joining the room, claiming files or waiting on teammates, whatever is installed, and post your handoff on the issue or PR.",
      ),
      `${name} must carry the unconditional attendance rule`,
    );
  }
  // The instruction files and every skill artifact report current. The one
  // remaining check note is the pre-existing receipt-less-launcher stance:
  // a clone's .mcp.json names the machine it was installed on, so it stays
  // externally managed ("never infer config ownership") and hash adoption is
  // scoped to the two Markdown blocks.
  const check = f.run("install.sh", ["--check"], 1);
  assert.ok(check.includes("unmanaged Claude launcher"), check);
  assert.ok(!check.includes("differs from its installed copy"), check);
  assert.ok(
    !check.includes("modified or legacy unmanaged block"),
    check,
  );
});
test("a one-byte customization inside a released 0.19.40 block is still a conflict", () => {
  const f = fixture("v1940-edit");
  f.run();
  const seeded = freshCloneReceiptLess(f);
  const edited = {};
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    edited[name] = seeded[name].replace("Squad", "Squad!");
    writeFileSync(join(f.repo, name), edited[name]);
  }
  const out = f.run("install.sh", [], 1);
  assert.match(out, /modified or legacy unmanaged block/, out);
  for (const name of ["CLAUDE.md", "AGENTS.md"])
    assert.equal(readFileSync(join(f.repo, name), "utf8"), edited[name]);
});
test("customized hook entries retain the script they still invoke", () => {
  const f = fixture("custom-hook");
  f.env.SQUAD_CLAUDE_PERSONA = "hook-worker";
  f.run("install.sh", ["--reentry"]);
  const path = join(f.repo, ".claude/settings.json");
  const cfg = JSON.parse(readFileSync(path));
  cfg.hooks.Stop[0].hooks[0].timeout = 5;
  writeFileSync(path, JSON.stringify(cfg));
  f.run("uninstall.sh", [], 1);
  assert.ok(existsSync(join(f.repo, ".claude/hooks/squad-reentry.sh")));
  assert.deepEqual(JSON.parse(readFileSync(path)), cfg);
});
test("--inbox wires both of its events, survives refresh, and unwinds cleanly", () => {
  const f = fixture("inbox-hook");
  f.env.SQUAD_CLAUDE_PERSONA = "inbox-worker";
  mkdirSync(join(f.repo, ".claude"));
  const original = {
    hooks: {
      PostToolUse: [{ hooks: [{ type: "command", command: "echo mine" }] }],
    },
  };
  const path = join(f.repo, ".claude/settings.json");
  writeFileSync(path, JSON.stringify(original));
  f.run("install.sh", ["--inbox", "--reentry"]);
  const script = join(f.repo, ".claude/hooks/squad-inbox.sh");
  // Shipped verbatim (#358): nothing is rendered for this consumer, so the
  // copy is the shipped file and the pin lives in .mcp.json alone.
  assert.equal(readFileSync(script, "utf8"), readFileSync("hooks/squad-inbox.sh", "utf8"));
  assert.equal(
    JSON.parse(readFileSync(join(f.repo, ".mcp.json"), "utf8")).mcpServers.squad.env.SQUAD_PERSONA,
    "inbox-worker",
  );
  const wired = JSON.parse(readFileSync(path));
  const command = "${CLAUDE_PROJECT_DIR}/.claude/hooks/squad-inbox.sh";
  for (const event of ["PostToolUse", "UserPromptSubmit"])
    assert.ok(
      wired.hooks[event].some((entry) =>
        entry.hooks.some((h) => h.command === command),
      ),
      `${event} should invoke the inbox hook`,
    );
  // Both opt-in hooks coexist, and the user's own PostToolUse entry is intact.
  assert.equal(wired.hooks.Stop.length, 1);
  assert.deepEqual(wired.hooks.PostToolUse[0], original.hooks.PostToolUse[0]);

  // An ordinary refresh without the flags keeps what was opted into.
  delete f.env.SQUAD_CLAUDE_PERSONA;
  f.run();
  f.run("install.sh", ["--check"]);
  assert.deepEqual(JSON.parse(readFileSync(path)), wired);

  f.run("uninstall.sh");
  assert.equal(existsSync(script), false);
  assert.equal(existsSync(join(f.repo, ".claude/hooks/squad-reentry.sh")), false);
  assert.deepEqual(JSON.parse(readFileSync(path)), original);
});
test("--inbox requires an explicit persona", () => {
  const f = fixture("inbox-no-persona");
  assert.match(f.run("install.sh", ["--inbox"], 1), /--inbox requires SQUAD_CLAUDE_PERSONA/);
  assert.equal(existsSync(join(f.repo, ".claude/hooks/squad-inbox.sh")), false);
});
function assertInstalledHooksDeliver(f, runtime, overrides = {}) {
  const room = join(f.home, "room");
  mkdirSync(room, { recursive: true });
  const sent = spawnSync(process.execPath, [runtime, "send", "@inbox-worker through the installed hooks"], {
    cwd: f.repo,
    encoding: "utf8",
    env: { ...f.env, SQUAD_DIR: room, SQUAD_PERSONA: "codex" },
  });
  assert.equal(sent.status, 0, sent.stderr + sent.stdout);
  // Claude Code supplies the MCP env to the server only. Exercise each hook
  // with just its harness environment and the caller's explicit overrides.
  const hookEnv = { ...f.env, SQUAD_DIR: room, CLAUDE_PROJECT_DIR: f.repo, SQUAD_INBOX_INTERVAL_SECONDS: "3600" };
  for (const key of ["SQUAD_CLAUDE_PERSONA", "SQUAD_PERSONA", "SQUAD_RUNTIME", "SQUAD_HOME"])
    delete hookEnv[key];
  const fire = (name, payload) =>
    spawnSync("bash", [join(f.repo, ".claude/hooks", name)], {
      cwd: f.repo,
      encoding: "utf8",
      input: JSON.stringify({ session_id: "11111111-2222-3333-4444-555555555555", cwd: f.repo, ...payload }),
      env: { ...hookEnv, ...overrides },
      // Directed work answers at once; an unresolved persona would sleep.
      timeout: 20_000,
    });
  const inbox = fire("squad-inbox.sh", { hook_event_name: "PostToolUse" });
  assert.equal(inbox.status, 0, inbox.stderr);
  assert.match(inbox.stdout, /through the installed hooks/);
  const reentry = fire("squad-reentry.sh", { transcript_path: join(room, "transcript.jsonl"), stop_hook_active: false });
  assert.equal(reentry.status, 0, reentry.stderr);
  assert.match(reentry.stdout, /"decision":"block"/);
}

test("installed hooks read Squad settings when another MCP server comes first", () => {
  const f = fixture("hooks-runtime");
  const configPath = join(f.repo, ".mcp.json");
  const other = { env: { SQUAD_PERSONA: "other-worker", SQUAD_RUNTIME: "/unrelated/index.js" } };
  writeFileSync(configPath, JSON.stringify({ mcpServers: { other } }));
  f.env.SQUAD_CLAUDE_PERSONA = "inbox-worker";
  f.run("install.sh", ["--inbox", "--reentry"]);
  const recorded = JSON.parse(readFileSync(configPath)).mcpServers.squad.env;
  assertInstalledHooksDeliver(f, resolve(f.repo, recorded.SQUAD_RUNTIME));
});

test("copied hooks find the installed source while preserving a custom MCP launcher", () => {
  const f = fixture("hooks-custom-launcher");
  const runtime = resolve("dist/index.js");
  const custom = {
    command: "node",
    args: ["custom-launcher.mjs"],
    env: { SQUAD_PERSONA: "inbox-worker", SQUAD_DIR: ".squad" },
  };
  symlinkSync(runtime, join(f.repo, custom.args[0]));
  const configPath = join(f.repo, ".mcp.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: { squad: custom } }));
  f.env.SQUAD_CLAUDE_PERSONA = "inbox-worker";
  f.run("install.sh", ["--inbox", "--reentry"]);
  assert.deepEqual(JSON.parse(readFileSync(configPath)).mcpServers.squad, custom);
  assertInstalledHooksDeliver(f, join(f.repo, custom.args[0]));
});

test("copied hooks honor environment overrides for the configured persona and runtime", () => {
  const f = fixture("hooks-env");
  f.env.SQUAD_CLAUDE_PERSONA = "configured-worker";
  f.run("install.sh", ["--inbox", "--reentry"]);
  const configPath = join(f.repo, ".mcp.json");
  const config = JSON.parse(readFileSync(configPath));
  config.mcpServers.squad.env.SQUAD_RUNTIME = "/unavailable/index.js";
  writeFileSync(configPath, JSON.stringify(config));
  const runtime = resolve("dist/index.js");
  assertInstalledHooksDeliver(f, runtime, {
    SQUAD_PERSONA: "inbox-worker",
    SQUAD_RUNTIME: runtime,
  });
});
test("a customized inbox hook entry retains the script it still invokes", () => {
  const f = fixture("custom-inbox-hook");
  f.env.SQUAD_CLAUDE_PERSONA = "inbox-worker";
  f.run("install.sh", ["--inbox"]);
  const path = join(f.repo, ".claude/settings.json");
  const cfg = JSON.parse(readFileSync(path));
  cfg.hooks.UserPromptSubmit[0].hooks[0].timeout = 5;
  writeFileSync(path, JSON.stringify(cfg));
  f.run("uninstall.sh", [], 1);
  assert.ok(existsSync(join(f.repo, ".claude/hooks/squad-inbox.sh")));
  // The untouched PostToolUse entry is removed; the customized one survives.
  const after = JSON.parse(readFileSync(path));
  assert.equal(after.hooks.PostToolUse, undefined);
  assert.deepEqual(after.hooks.UserPromptSubmit, cfg.hooks.UserPromptSubmit);
});
test("customized MCP launcher retains its command and argument pair", () => {
  const f = fixture("custom-installed-launcher");
  f.run();
  const path = join(f.repo, ".mcp.json");
  const cfg = JSON.parse(readFileSync(path));
  cfg.mcpServers.squad.args = ["/custom/server.js"];
  writeFileSync(path, JSON.stringify(cfg));
  f.run("uninstall.sh", [], 1);
  const after = JSON.parse(readFileSync(path));
  assert.equal(after.mcpServers.squad.command, "node");
  assert.deepEqual(after.mcpServers.squad.args, ["/custom/server.js"]);
});
test("tracked ownership allows another machine to refresh copies without taking its launcher", () => {
  const f = fixture("clone");
  f.run();
  rmSync(join(f.repo, ".claude/skills/squad/.install-local.json"));
  f.run();
  const cfg = JSON.parse(readFileSync(join(f.repo, ".mcp.json")));
  f.run("uninstall.sh");
  assert.deepEqual(JSON.parse(readFileSync(join(f.repo, ".mcp.json"))), cfg);
});
function snapshot(root) {
  const result = {};
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name),
        stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else
        result[path.slice(root.length)] = {
          bytes: stat.isSymbolicLink()
            ? readlinkSync(path)
            : readFileSync(path).toString("base64"),
          mode: stat.mode,
          mtime: stat.mtimeMs,
        };
    }
  }
  walk(root);
  return result;
}
test("check and dry-run preserve file bytes, modes, and mtimes", () => {
  const f = fixture("read-only");
  f.run();
  const before = snapshot(f.home);
  f.run("install.sh", ["--check"]);
  f.run("install.sh", ["--dry-run"]);
  assert.deepEqual(snapshot(f.home), before);
  writeFileSync(
    join(f.repo, ".agents/skills/squad/references/join.md"),
    "edited",
  );
  const modified = snapshot(f.home);
  f.run("install.sh", ["--check"], 1);
  f.run("install.sh", ["--dry-run"], 1);
  assert.deepEqual(snapshot(f.home), modified);
});
test("checkout-backed development detects same-version edits and refreshes owned artifacts", () => {
  const f = fixture("development"),
    checkout = join(f.home, "source");
  mkdirSync(checkout);
  for (const path of [
    "scripts",
    "skills",
    "commands",
    "codex",
    "opencode",
    "hooks",
    "dist",
    "VERSION",
    "package.json",
    "install.sh",
    "uninstall.sh",
  ])
    cpSync(path, join(checkout, path), { recursive: true });
  symlinkSync(realpathSync("node_modules"), join(checkout, "node_modules"));
  const run = (args = [], code = 0) => {
    const result = spawnSync(
      "bash",
      [join(checkout, "install.sh"), "-y", "--no-link", ...args, f.repo],
      { env: f.env, encoding: "utf8" },
    );
    assert.equal(result.status, code, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  run();
  run(["--check"]);
  const canonical = join(checkout, "skills/squad/references/join.md");
  writeFileSync(
    canonical,
    readFileSync(canonical, "utf8") + "\nDevelopment change.\n",
  );
  run(["--check"], 1);
  run();
  run(["--check"]);
  assert.match(
    readFileSync(
      join(f.repo, ".agents/skills/squad/references/join.md"),
      "utf8",
    ),
    /Development change/,
  );
  writeFileSync(join(checkout, "VERSION"), "9.0.0\n");
  run(["--check"], 1);
  run();
  run(["--check"]);
  assert.equal(
    JSON.parse(readFileSync(join(f.env.CODEX_HOME, ".squad-install.json")))
      .version,
    "9.0.0",
  );
  rmSync(join(checkout, "dist/index.js"));
  assert.match(run(["--check"], 1), /broken (Claude|Codex) runtime path/);
});
test("Codex ancestor symlinks outside HOME are rejected without writes", () => {
  const f = fixture("outside-home");
  const elsewhere = join(scratch, "outside");
  mkdirSync(elsewhere);
  const link = join(scratch, "external-link");
  symlinkSync(elsewhere, link);
  f.env.CODEX_HOME = join(link, "codex");
  f.run("install.sh", [], 1);
  assert.equal(existsSync(join(f.repo, ".agents")), false);
  assert.deepEqual(readdirSync(elsewhere), []);
});
test("valid TOML that cannot accept a squad table fails before any writes", () => {
  for (const [name, config] of Object.entries({
    sealed: 'mcp_servers = { other = { command = "other" } }\n',
    scalar: "mcp_servers = 5\n",
  })) {
    const f = fixture("toml-" + name);
    mkdirSync(f.env.CODEX_HOME);
    writeFileSync(join(f.env.CODEX_HOME, "config.toml"), config);
    f.run("install.sh", [], 1);
    assert.equal(
      readFileSync(join(f.env.CODEX_HOME, "config.toml"), "utf8"),
      config,
    );
    assert.equal(existsSync(join(f.repo, ".agents")), false);
  }
});

test("sibling project launcher survives relocation and preserves equivalent path edits", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { resolve } = await import("node:path");
  const original = join(scratch, "portable original");
  const sourceCopy = join(original, "squad source");
  const repo = join(original, "consumer");
  mkdirSync(sourceCopy, { recursive: true });
  mkdirSync(repo);
  for (const path of ["scripts", "skills", "commands", "codex", "opencode", "hooks", "dist", "VERSION", "install.sh", "uninstall.sh"])
    cpSync(resolve(path), join(sourceCopy, path), { recursive: true });
  symlinkSync(realpathSync("node_modules"), join(sourceCopy, "node_modules"));
  const env = { ...process.env, HOME: original };
  // The launcher takes its consumer from CLAUDE_PROJECT_DIR when a harness
  // sets it; this session is a bare one, wherever the suite runs.
  for (const key of Object.keys(env))
    if (key.startsWith("SQUAD_") || key === "CLAUDE_PROJECT_DIR") delete env[key];
  function install(sourceRoot, target, args = []) {
    const result = spawnSync("bash", [join(sourceRoot, "install.sh"), "--no-codex", ...args, target], {
      cwd: scratch, env, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }
  install(sourceCopy, repo);
  const configPath = join(repo, ".mcp.json");
  const config = JSON.parse(readFileSync(configPath));
  // args names the in-repo launcher; the runtime path travels in SQUAD_RUNTIME.
  assert.deepEqual(config.mcpServers.squad.args, [".claude/hooks/squad-mcp.mjs"]);
  assert.equal(config.mcpServers.squad.env.SQUAD_RUNTIME, "../squad source/dist/index.js");
  assert.equal(config.mcpServers.squad.env.SQUAD_DIR, ".squad");
  assert.ok(!readFileSync(configPath, "utf8").includes(original));
  install(sourceCopy, repo, ["--check"]);

  // A pre-fix receipt plus the user's relative correction must remain healthy.
  const receiptPath = join(repo, ".claude/skills/squad/.install-local.json");
  const receipt = JSON.parse(readFileSync(receiptPath));
  receipt.fragments[".mcp.json"].values["mcpServers/squad/env/SQUAD_RUNTIME"].installed = join(sourceCopy, "dist/index.js");
  receipt.fragments[".mcp.json"].values["mcpServers/squad/env/SQUAD_DIR"].installed = join(repo, ".squad");
  const legacyConfig = structuredClone(config);
  legacyConfig.mcpServers.squad.env.SQUAD_RUNTIME = join(sourceCopy, "dist/index.js");
  legacyConfig.mcpServers.squad.env.SQUAD_DIR = join(repo, ".squad");
  writeFileSync(configPath, JSON.stringify(legacyConfig));
  writeFileSync(receiptPath, JSON.stringify(receipt));
  install(sourceCopy, repo);
  assert.deepEqual(JSON.parse(readFileSync(configPath)), config);

  // Keep the old receipt while leaving the user's relative spelling in place.
  writeFileSync(receiptPath, JSON.stringify(receipt));
  const corrected = readFileSync(configPath, "utf8");
  install(sourceCopy, repo);
  install(sourceCopy, repo, ["--check"]);
  assert.equal(readFileSync(configPath, "utf8"), corrected);

  const relocated = join(scratch, "portable relocated");
  cpSync(original, relocated, { recursive: true });
  rmSync(original, { recursive: true });
  const newRepo = join(relocated, "consumer");
  const client = new Client({ name: "relocated-project", version: "1" });
  const server = JSON.parse(readFileSync(join(newRepo, ".mcp.json"))).mcpServers.squad;
  try {
    await client.connect(new StdioClientTransport({
      command: server.command, args: server.args, cwd: newRepo,
      env: { ...env, ...server.env }, stderr: "pipe",
    }));
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "squad_join"));
    const joined = await client.callTool({ name: "squad_join", arguments: {} });
    assert.ok(!joined.isError, JSON.stringify(joined));
    assert.ok(existsSync(join(newRepo, ".squad/squad.db")));
  } finally {
    await client.close();
  }
  install(join(relocated, "squad source"), newRepo);
  install(join(relocated, "squad source"), newRepo, ["--check"]);
  assert.equal(readFileSync(join(newRepo, ".mcp.json"), "utf8"), corrected);
});

test("non-sibling launcher warns and unchanged legacy paths migrate safely", () => {
  const f = fixture("absolute-fallback");
  assert.match(f.run(), /not a sibling.*absolute path/);
  const configPath = join(f.repo, ".mcp.json");
  const cfg = JSON.parse(readFileSync(configPath));
  cfg.mcpServers.squad.env.SQUAD_DIR = join(f.repo, ".squad");
  writeFileSync(configPath, JSON.stringify(cfg));
  const receiptPath = join(f.repo, ".claude/skills/squad/.install-local.json");
  const receipt = JSON.parse(readFileSync(receiptPath));
  receipt.fragments[".mcp.json"].values["mcpServers/squad/env/SQUAD_DIR"].installed = join(f.repo, ".squad");
  writeFileSync(receiptPath, JSON.stringify(receipt));
  f.run();
  assert.equal(JSON.parse(readFileSync(configPath)).mcpServers.squad.env.SQUAD_DIR, ".squad");
  f.run("install.sh", ["--check"]);
});


test("pre-launcher installations migrate to the in-repo launcher", () => {
  const f = fixture("launcher-migration");
  f.run();
  const configPath = join(f.repo, ".mcp.json");
  const receiptPath = join(f.repo, ".claude/skills/squad/.install-local.json");
  const cfg = JSON.parse(readFileSync(configPath));
  const runtime = cfg.mcpServers.squad.env.SQUAD_RUNTIME;
  assert.ok(runtime, "a fresh install must record the runtime path");
  // Rewind config and receipt to the pre-#95 shape: args named the runtime
  // directly, and no SQUAD_RUNTIME existed at all.
  cfg.mcpServers.squad.args = [runtime];
  delete cfg.mcpServers.squad.env.SQUAD_RUNTIME;
  writeFileSync(configPath, JSON.stringify(cfg));
  const receipt = JSON.parse(readFileSync(receiptPath));
  const values = receipt.fragments[".mcp.json"].values;
  values["mcpServers/squad/args"].installed = [runtime];
  delete values["mcpServers/squad/env/SQUAD_RUNTIME"];
  writeFileSync(receiptPath, JSON.stringify(receipt));
  f.run();
  const after = JSON.parse(readFileSync(configPath)).mcpServers.squad;
  assert.deepEqual(after.args, [".claude/hooks/squad-mcp.mjs"]);
  assert.equal(after.env.SQUAD_RUNTIME, runtime);
  f.run("install.sh", ["--check"]);
});

test("install records COMMIT from a release dir without .git, else unknown", () => {
  const record = (name, commitFile) => {
    const home = join(scratch, name);
    const source = join(home, "squad");
    const repo = join(home, "consumer");
    mkdirSync(source, { recursive: true });
    mkdirSync(repo, { recursive: true });
    for (const path of ["scripts", "skills", "commands", "codex", "opencode", "hooks", "dist", "VERSION", "install.sh", "uninstall.sh"])
      cpSync(resolve(path), join(source, path), { recursive: true });
    symlinkSync(realpathSync("node_modules"), join(source, "node_modules"));
    if (commitFile !== undefined) writeFileSync(join(source, "COMMIT"), commitFile);
    const env = { ...process.env, HOME: home, SQUAD_HEAL_ROOT: home };
    const result = spawnSync("bash", [join(source, "install.sh"), "-y", "--no-link", "--no-codex", repo], {
      cwd: scratch, env, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return [".claude", ".agents"].map(
      (r) => JSON.parse(readFileSync(join(repo, r, "skills/squad/install-metadata.json"))).commit,
    );
  };
  assert.deepEqual(record("commit-file", "abc1234\n"), ["abc1234", "abc1234"]);
  // Empty/whitespace COMMIT falls through; scratch is not in a git repo.
  assert.deepEqual(record("commit-blank", "  \n"), ["unknown", "unknown"]);
  assert.deepEqual(record("commit-none"), ["unknown", "unknown"]);
});

test("a session in a linked worktree spawns the server and joins the primary clone's room", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { resolve } = await import("node:path");
  const home = join(scratch, "worktree fleet");
  const sourceCopy = join(home, "squad");
  const repo = join(home, "consumer");
  mkdirSync(sourceCopy, { recursive: true });
  mkdirSync(repo);
  for (const path of ["scripts", "skills", "commands", "codex", "opencode", "hooks", "dist", "VERSION", "install.sh", "uninstall.sh"])
    cpSync(resolve(path), join(sourceCopy, path), { recursive: true });
  symlinkSync(realpathSync("node_modules"), join(sourceCopy, "node_modules"));
  const env = { ...process.env, HOME: home };
  // The launcher takes its consumer from CLAUDE_PROJECT_DIR when a harness
  // sets it; this session is a bare one, wherever the suite runs.
  for (const key of Object.keys(env))
    if (key.startsWith("SQUAD_") || key === "CLAUDE_PROJECT_DIR") delete env[key];
  const git = (...args) => {
    const result = spawnSync("git", ["-C", repo, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const install = (args = []) => {
    const result = spawnSync("bash", [join(sourceCopy, "install.sh"), "--no-codex", ...args, repo], {
      cwd: scratch, env, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  install();
  const configPath = join(repo, ".mcp.json");
  const primaryServer = JSON.parse(readFileSync(configPath)).mcpServers.squad;
  assert.deepEqual(primaryServer.args, [".claude/hooks/squad-mcp.mjs"]);
  // Both tracked files must stay free of machine-specific absolute paths.
  assert.ok(!readFileSync(configPath, "utf8").includes(home));
  assert.ok(!readFileSync(join(repo, ".claude/hooks/squad-mcp.mjs"), "utf8").includes(home));

  git("init", "-b", "main");
  git("add", "-A");
  git("-c", "user.email=squad@example.com", "-c", "user.name=squad", "commit", "-m", "install squad");
  // Nested, as a fleet's worktrees are: a sibling worktree would accidentally
  // keep a ../squad/... runtime path resolvable and hide the bug.
  const worktree = join(repo, "worktrees/agent");
  git("worktree", "add", "-b", "agent", worktree);
  assert.ok(
    existsSync(join(worktree, ".claude/hooks/squad-mcp.mjs")),
    "the launcher must be tracked, so every worktree checkout has it",
  );
  const server = JSON.parse(readFileSync(join(worktree, ".mcp.json"))).mcpServers.squad;
  // The fixture only exercises the bug while this holds: the recorded runtime
  // path resolves against the primary clone and nowhere near the worktree.
  assert.equal(existsSync(resolve(worktree, server.env.SQUAD_RUNTIME)), false);
  assert.ok(existsSync(resolve(repo, server.env.SQUAD_RUNTIME)));

  const client = new Client({ name: "worktree-session", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: server.command, args: server.args, cwd: worktree,
      env: { ...env, ...server.env }, stderr: "pipe",
    }));
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "squad_join"));
    const joined = await client.callTool({ name: "squad_join", arguments: {} });
    assert.ok(!joined.isError, JSON.stringify(joined));
    assert.equal(
      realpathSync(JSON.parse(joined.content[0].text).db),
      realpathSync(join(repo, ".squad/squad.db")),
    );
  } finally {
    await client.close();
  }
  assert.ok(existsSync(join(repo, ".squad/squad.db")));
  assert.equal(
    existsSync(join(worktree, ".squad")),
    false,
    "a worktree session must join the shared room, not split off a private one",
  );
  install(["--check"]);
});

test("hooks fired from a linked worktree resolve the primary clone's runtime and the tracked pin at run time (#358)", () => {
  const home = join(scratch, "worktree hooks fleet");
  const sourceCopy = join(home, 'Squad "checkout"');
  const repo = join(home, "consumer");
  mkdirSync(sourceCopy, { recursive: true });
  mkdirSync(repo);
  for (const path of ["scripts", "skills", "commands", "codex", "opencode", "hooks", "dist", "VERSION", "install.sh", "uninstall.sh"])
    cpSync(resolve(path), join(sourceCopy, path), { recursive: true });
  symlinkSync(realpathSync("node_modules"), join(sourceCopy, "node_modules"));
  const env = { ...process.env, HOME: home, CODEX_HOME: join(home, "codex"), SQUAD_HEAL_ROOT: home };
  // The hooks take their consumer from CLAUDE_PROJECT_DIR, which is set per
  // firing below; nothing in the environment names the persona or the runtime.
  for (const key of Object.keys(env))
    if (key.startsWith("SQUAD_") || key === "CLAUDE_PROJECT_DIR") delete env[key];
  const run = (args, extra = {}) => {
    const result = spawnSync("bash", [join(sourceCopy, "install.sh"), "--no-codex", "--no-link", "-y", ...args], {
      cwd: scratch, env: { ...env, ...extra }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  run(["--reentry", "--inbox", repo], { SQUAD_CLAUDE_PERSONA: "hook-worker" });
  const recorded = JSON.parse(readFileSync(join(repo, ".mcp.json"))).mcpServers.squad.env;
  assert.equal(recorded.SQUAD_RUNTIME, '../Squad "checkout"/dist/index.js');
  const git = (...args) => {
    const result = spawnSync("git", ["-C", repo, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  git("init", "-b", "main");
  git("add", "-A");
  git("-c", "user.email=squad@example.com", "-c", "user.name=squad", "commit", "-m", "install squad");
  // Nested, so the recorded ../squad path resolves nowhere near the worktree.
  const worktree = join(repo, "worktrees/agent");
  git("worktree", "add", "-b", "agent", worktree);
  assert.equal(existsSync(resolve(worktree, recorded.SQUAD_RUNTIME)), false);

  const room = join(home, "room");
  mkdirSync(room, { recursive: true });
  const sent = spawnSync(process.execPath, [join(sourceCopy, "dist/index.js"), "send", "@hook-worker hello from the primary clone"], {
      cwd: sourceCopy, env: { ...env, SQUAD_DIR: room, SQUAD_PERSONA: "codex" }, encoding: "utf8",
    });
  assert.equal(sent.status, 0, sent.stderr + sent.stdout);
  // The room is the primary clone's, as for the MCP session above.
  const fire = (name, payload) =>
    spawnSync("bash", [join(worktree, ".claude/hooks", name)], {
      cwd: worktree,
      encoding: "utf8",
      input: JSON.stringify({ session_id: "11111111-2222-3333-4444-555555555555", cwd: worktree, ...payload }),
      env: { ...env, CLAUDE_PROJECT_DIR: worktree, SQUAD_DIR: room, SQUAD_INBOX_INTERVAL_SECONDS: "0" },
      // Directed work answers at once; an unresolved hook would sleep instead.
      timeout: 20_000,
    });
  const inbox = fire("squad-inbox.sh", { hook_event_name: "PostToolUse" });
  assert.equal(inbox.status, 0, inbox.stderr);
  assert.match(inbox.stdout, /hello from the primary clone/);
  const reentry = fire("squad-reentry.sh", { transcript_path: join(room, "transcript.jsonl"), stop_hook_active: false });
  assert.equal(reentry.status, 0, reentry.stderr);
  assert.match(reentry.stdout, /"decision":"block"/);
  assert.equal(existsSync(join(worktree, ".squad")), false);
});

test("relative global Codex launchers remain preserved and require cwd verification", () => {
  const f = fixture("relative-global");
  mkdirSync(f.env.CODEX_HOME);
  const configPath = join(f.env.CODEX_HOME, "config.toml");
  const config = '[mcp_servers.squad]\ncommand = "node"\nargs = ["../squad/dist/index.js"]\n';
  writeFileSync(configPath, config);
  f.run();
  const output = f.run("install.sh", ["--check"], 1);
  assert.match(output, /relative global Codex runtime path depends on each project's working directory/);
  assert.equal(readFileSync(configPath, "utf8"), config);
});
/** A git checkout beside the target holding a pre-#111 room nobody ignores. */
function dormantRoom(home, name) {
  const checkout = join(home, name);
  mkdirSync(join(checkout, ".squad"), { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q", checkout]).status, 0);
  writeFileSync(join(checkout, ".squad", "squad.db"), "room");
  const exclude = join(checkout, ".git", "info", "exclude");
  return {
    exclude,
    healed: () =>
      existsSync(exclude) &&
      readFileSync(exclude, "utf8").split("\n").includes(".squad/"),
    status: () =>
      spawnSync("git", ["-C", checkout, "status", "--porcelain"], {
        encoding: "utf8",
      }).stdout,
  };
}
test("install/update heals dormant rooms once; check, dry-run and uninstall never do (#132)", () => {
  const { home, run } = fixture("heal-modes");
  const room = dormantRoom(home, "old checkout");
  run("install.sh", ["--dry-run"]);
  assert.equal(room.healed(), false, "--dry-run must not heal");
  run("install.sh", ["--check"], 1);
  assert.equal(room.healed(), false, "--check must not heal");
  const installed = run();
  assert.ok(room.healed(), installed);
  assert.equal(room.status(), "");
  assert.equal(installed.match(/^heal: \d+ exclude/gm)?.length, 1, installed);
  assert.match(installed, new RegExp(`wrote: ${escapeForRe(room.exclude)}`));
  const once = readFileSync(room.exclude, "utf8");
  // An update run: still exactly one heal, and nothing left to write.
  const updated = run();
  assert.match(updated, /^heal: 0 exclude file\(s\) written/m);
  assert.equal(readFileSync(room.exclude, "utf8"), once);
  // A fresh dormant room appearing later is untouched by uninstall.
  const later = dormantRoom(home, "later");
  run("uninstall.sh");
  assert.equal(later.healed(), false, "uninstall must not heal");
});
test("a heal failure warns without undoing a successful install (#132)", () => {
  const { home, repo, run } = fixture("heal-failure");
  const broken = dormantRoom(home, "broken");
  rmSync(join(home, "broken", ".git", "info"), { recursive: true, force: true });
  writeFileSync(join(home, "broken", ".git", "info"), "not a directory");
  const fine = dormantRoom(home, "fine");
  const output = run();
  assert.match(output, /warning: room healing did not finish; installation itself succeeded/);
  assert.match(output, /FAILED: .*broken/);
  assert.match(output, /rerun after fixing: node .* heal --root /);
  assert.ok(fine.healed(), "the healable sibling is still healed");
  assert.equal(broken.healed(), false);
  assert.ok(existsSync(join(repo, ".agents/skills/squad/SKILL.md")));
  run("install.sh", ["--check"]);
});
function escapeForRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
test("installing through a symlinked release path records that path, not its target (#168)", () => {
  const { home, repo, env } = fixture("stable-source");
  const link = join(home, "current");
  symlinkSync(process.cwd(), link);
  const result = spawnSync("bash", [join(link, "install.sh"), "-y", "--no-link", repo], {
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const mcp = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8"));
  assert.equal(
    resolve(repo, mcp.mcpServers.squad.env.SQUAD_RUNTIME),
    join(link, "dist/index.js"),
  );
  assert.match(
    readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8"),
    new RegExp(`args = \\["${join(link, "dist/index.js").replaceAll("/", "\\\\?/")}"\\]`),
  );
});
// #347: a release install lives at a path every user shares, so the launcher
// defaults to it and tracked config records no runtime path at all.
function installVia(link, { repo, env }, args = []) {
  return spawnSync("bash", [join(link, "install.sh"), "-y", "--no-link", ...args, repo], {
    env,
    encoding: "utf8",
  });
}
test("a release install records no SQUAD_RUNTIME in .mcp.json or opencode.json (#347)", () => {
  const f = fixture("release-default");
  const link = join(f.home, ".local/share/squad/current");
  mkdirSync(join(f.home, ".local/share/squad"), { recursive: true });
  symlinkSync(process.cwd(), link);
  const r = installVia(link, f);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stderr + r.stdout, /not a sibling/);
  const mcp = JSON.parse(readFileSync(join(f.repo, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.squad.env, { SQUAD_DIR: ".squad" });
  const oc = JSON.parse(readFileSync(join(f.repo, "opencode.json"), "utf8"));
  assert.deepEqual(oc.mcp.squad.environment, { SQUAD_DIR: ".squad" });
  for (const file of [".mcp.json", "opencode.json"])
    assert.ok(!readFileSync(join(f.repo, file), "utf8").includes(f.home), `${file} has no home path`);
  const check = installVia(link, f, ["--check"]);
  assert.equal(check.status, 0, check.stderr + check.stdout);
  assert.doesNotMatch(check.stderr + check.stdout, /missing Claude runtime path/);
  // The same install is idempotent and uninstall leaves nothing behind.
  assert.equal(installVia(link, f).status, 0);
  const un = spawnSync("bash", [join(link, "uninstall.sh"), "-y", f.repo], { env: f.env, encoding: "utf8" });
  assert.equal(un.status, 0, un.stderr + un.stdout);
});
test("SQUAD_HOME relocates the release default; a real directory counts too (#347)", () => {
  const f = fixture("release-custom-home");
  const squadHome = join(f.home, "elsewhere");
  mkdirSync(squadHome, { recursive: true });
  symlinkSync(process.cwd(), join(squadHome, "current"));
  f.env.SQUAD_HOME = squadHome;
  const r = installVia(join(squadHome, "current"), f);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(JSON.parse(readFileSync(join(f.repo, ".mcp.json"), "utf8")).mcpServers.squad.env.SQUAD_RUNTIME, undefined);
});
test("reinstalling from the release default drops the absolute path it wrote, keeps a user's own (#347)", () => {
  const f = fixture("release-upgrade");
  const squadHome = join(f.home, "rel");
  mkdirSync(squadHome, { recursive: true });
  const link = join(squadHome, "current");
  symlinkSync(process.cwd(), link);
  // Not the default location yet (HOME-based default differs): absolute path recorded.
  assert.equal(installVia(link, f).status, 0);
  const cfgPath = join(f.repo, ".mcp.json");
  const ocPath = join(f.repo, "opencode.json");
  const abs = join(link, "dist/index.js");
  assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).mcpServers.squad.env.SQUAD_RUNTIME, abs);
  assert.equal(JSON.parse(readFileSync(ocPath, "utf8")).mcp.squad.environment.SQUAD_RUNTIME, abs);
  // Same install, now the default location.
  f.env.SQUAD_HOME = squadHome;
  const up = installVia(link, f);
  assert.equal(up.status, 0, up.stderr + up.stdout);
  assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).mcpServers.squad.env.SQUAD_RUNTIME, undefined);
  assert.equal(JSON.parse(readFileSync(ocPath, "utf8")).mcp.squad.environment.SQUAD_RUNTIME, undefined);
  assert.equal(installVia(link, f, ["--check"]).status, 0);
  // A user-set differing value survives a default-location reinstall.
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.mcpServers.squad.env.SQUAD_RUNTIME = "/opt/custom/dist/index.js";
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.equal(installVia(link, f).status, 0);
  assert.equal(JSON.parse(readFileSync(cfgPath, "utf8")).mcpServers.squad.env.SQUAD_RUNTIME, "/opt/custom/dist/index.js");
});
test("installing from a development clone notes it unless SQUAD_DEV=1 (#168)", () => {
  const dev = fixture("dev-note");
  const noted = dev.run("install.sh", ["--dry-run"]);
  assert.match(noted, /installing from a development clone/);
  const quiet = fixture("dev-quiet");
  quiet.env.SQUAD_DEV = "1";
  assert.doesNotMatch(quiet.run("install.sh", ["--dry-run"]), /installing from a development clone/);
});

test("waker unit is opt-in: plain install writes none, --waker installs, --no-waker and uninstall remove", () => {
  const { home, env, run } = fixture("waker");
  env.SQUAD_WAKER_NO_SERVICE = "1";
  const unit =
    process.platform === "darwin"
      ? join(home, "Library/LaunchAgents/com.rjwalters.squad-waker.plist")
      : join(home, ".config/systemd/user/squad-waker.service");
  run();
  assert.equal(existsSync(unit), false);
  assert.match(run("install.sh", ["--waker"]), /waker unit installed/);
  assert.match(readFileSync(unit, "utf8"), /waker/);
  assert.match(run("install.sh", ["--waker"]), /waker unit unchanged/);
  run("install.sh", ["--no-waker"]);
  assert.equal(existsSync(unit), false);
  run("install.sh", ["--waker"]);
  run("uninstall.sh");
  assert.equal(existsSync(unit), false);
});
const OPENCODE_CMDS = ["join", "wait", "goals", "card", "clear", "prune", "fanout", "steward"].map(
  (n) => `.opencode/commands/squad-${n}.md`,
);
test("opencode: install wires mcp + commands, is idempotent, and uninstall removes them", () => {
  const { repo, run } = fixture("opencode");
  run();
  const cfg = JSON.parse(readFileSync(join(repo, "opencode.json"), "utf8"));
  assert.equal(cfg.$schema, "https://opencode.ai/config.json");
  assert.equal(cfg.mcp.squad.type, "local");
  assert.deepEqual(cfg.mcp.squad.command, ["node", ".claude/hooks/squad-mcp.mjs"]);
  assert.equal(cfg.mcp.squad.environment.SQUAD_DIR, ".squad");
  assert.ok(!JSON.stringify(cfg).includes(repo), "no machine-specific absolute paths");
  for (const rel of OPENCODE_CMDS) assert.ok(existsSync(join(repo, rel)), rel);
  assert.match(readFileSync(join(repo, "AGENTS.md"), "utf8"), /opencode/);
  run("install.sh", ["--check"]);
  run("uninstall.sh");
  assert.ok(!existsSync(join(repo, "opencode.json")));
  for (const rel of OPENCODE_CMDS) assert.ok(!existsSync(join(repo, rel)), rel);
});
test("opencode: --no-opencode installs nothing for opencode", () => {
  const { repo, run } = fixture("opencode-skip");
  run("install.sh", ["--no-opencode"]);
  assert.ok(!existsSync(join(repo, "opencode.json")));
  assert.ok(!existsSync(join(repo, ".opencode")));
  assert.ok(existsSync(join(repo, ".agents/skills/squad/SKILL.md")));
  run("install.sh", ["--check", "--no-opencode"]);
});
test("opencode: a pre-existing user config survives install and uninstall", () => {
  const { repo, run } = fixture("opencode-user");
  const original = {
    $schema: "https://opencode.ai/config.json",
    model: "zai/glm",
    mcp: { other: { type: "local", command: ["x"] } },
  };
  writeFileSync(join(repo, "opencode.json"), JSON.stringify(original, null, 2) + "\n");
  run();
  const during = JSON.parse(readFileSync(join(repo, "opencode.json"), "utf8"));
  assert.deepEqual(during.mcp.other, original.mcp.other);
  assert.equal(during.model, "zai/glm");
  assert.ok(during.mcp.squad);
  run("uninstall.sh");
  assert.deepEqual(JSON.parse(readFileSync(join(repo, "opencode.json"), "utf8")), original);
});
test("opencode: merge adds $schema, keeps user keys, and uninstall restores the original", () => {
  const { repo, run } = fixture("opencode-merge");
  const original = {
    model: "zai/glm",
    mcp: { other: { type: "local", command: ["x"] } },
  };
  writeFileSync(join(repo, "opencode.json"), JSON.stringify(original, null, 2) + "\n");
  run();
  const during = JSON.parse(readFileSync(join(repo, "opencode.json"), "utf8"));
  assert.equal(during.$schema, "https://opencode.ai/config.json");
  assert.equal(during.model, "zai/glm");
  assert.deepEqual(during.mcp.other, original.mcp.other);
  run("install.sh", ["--check"]);
  run("uninstall.sh");
  assert.deepEqual(JSON.parse(readFileSync(join(repo, "opencode.json"), "utf8")), original);
  const c = fixture("opencode-custom-schema");
  const custom = { $schema: "https://example.com/custom.json", model: "x" };
  writeFileSync(join(c.repo, "opencode.json"), JSON.stringify(custom, null, 2) + "\n");
  c.run();
  assert.equal(
    JSON.parse(readFileSync(join(c.repo, "opencode.json"), "utf8")).$schema,
    "https://example.com/custom.json",
  );
});
test("opencode: jsonc and user-defined squad servers are preserved, not rewritten", () => {
  const a = fixture("opencode-jsonc");
  const jsonc = '{\n  // mine\n  "model": "x"\n}\n';
  writeFileSync(join(a.repo, "opencode.jsonc"), jsonc);
  const out = a.run();
  assert.match(out, /opencode\.jsonc untouched/);
  assert.equal(readFileSync(join(a.repo, "opencode.jsonc"), "utf8"), jsonc);
  assert.ok(!existsSync(join(a.repo, "opencode.json")));
  a.run("uninstall.sh");
  const b = fixture("opencode-own");
  const own = { mcp: { squad: { type: "local", command: ["mine"] } } };
  writeFileSync(join(b.repo, "opencode.json"), JSON.stringify(own));
  b.run();
  assert.deepEqual(JSON.parse(readFileSync(join(b.repo, "opencode.json"), "utf8")).mcp.squad.command, ["mine"]);
  b.run("uninstall.sh");
  assert.deepEqual(JSON.parse(readFileSync(join(b.repo, "opencode.json"), "utf8")).mcp.squad.command, ["mine"]);
});

const ANTIGRAVITY_EAGER_TOOLS = [
  "squad_join",
  "squad_send",
  "squad_check",
  "squad_leave",
  "squad_claim",
  "squad_release",
  "squad_claims",
  "squad_goals",
];

test("antigravity: install wires .agents/mcp_config.json with eager core tools, timeoutSeconds, and persona pin, and uninstall removes it (#397)", () => {
  const { repo, env, run } = fixture("antigravity");
  env.SQUAD_ANTIGRAVITY_PERSONA = "ag-worker";
  run();
  const cfgPath = join(repo, ".agents/mcp_config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  assert.equal(cfg.mcpServers.squad.command, "node");
  assert.deepEqual(cfg.mcpServers.squad.args, [".claude/hooks/squad-mcp.mjs"]);
  assert.equal(cfg.mcpServers.squad.env.SQUAD_DIR, ".squad");
  assert.ok(cfg.mcpServers.squad.env.SQUAD_RUNTIME);
  assert.equal(cfg.mcpServers.squad.env.SQUAD_PERSONA, "ag-worker");
  assert.equal(cfg.mcpServers.squad.timeoutSeconds, 300);
  assert.deepEqual(
    cfg.mcpServers.squad.tools,
    Object.fromEntries(ANTIGRAVITY_EAGER_TOOLS.map((t) => [t, { eager: true }])),
  );

  // Owned persona pin survives refresh when env var is omitted.
  delete env.SQUAD_ANTIGRAVITY_PERSONA;
  run();
  assert.equal(
    JSON.parse(readFileSync(cfgPath, "utf8")).mcpServers.squad.env.SQUAD_PERSONA,
    "ag-worker",
  );
  run("install.sh", ["--check"]);
  run("uninstall.sh");
  assert.equal(existsSync(cfgPath), false);
  assert.equal(existsSync(join(repo, ".agents")), false);
});

test("antigravity: --no-antigravity skips .agents/mcp_config.json while preserving previously owned entries until uninstall (#397)", () => {
  const { repo, run } = fixture("antigravity-skip");
  run("install.sh", ["--no-antigravity"]);
  assert.equal(existsSync(join(repo, ".agents/mcp_config.json")), false);
  assert.ok(existsSync(join(repo, ".agents/skills/squad/SKILL.md")));
  run("install.sh", ["--check", "--no-antigravity"]);

  // Full install writes .agents/mcp_config.json; later --no-antigravity refresh preserves ownership for uninstall.
  run();
  assert.ok(existsSync(join(repo, ".agents/mcp_config.json")));
  run("install.sh", ["--no-antigravity"]);
  assert.ok(existsSync(join(repo, ".agents/mcp_config.json")));
  run("uninstall.sh");
  assert.equal(existsSync(join(repo, ".agents/mcp_config.json")), false);
  assert.equal(existsSync(join(repo, ".agents")), false);
});

test("antigravity: unrelated servers, custom squad launchers, and unparseable .agents/mcp_config.json are preserved (#397)", () => {
  // 1. Pre-existing unrelated server survives install and uninstall.
  const a = fixture("antigravity-user");
  mkdirSync(join(a.repo, ".agents"), { recursive: true });
  const original = {
    mcpServers: {
      other: { command: "other-mcp", args: ["--serve"] },
    },
  };
  writeFileSync(join(a.repo, ".agents/mcp_config.json"), JSON.stringify(original, null, 2) + "\n");
  a.run();
  const during = JSON.parse(readFileSync(join(a.repo, ".agents/mcp_config.json"), "utf8"));
  assert.deepEqual(during.mcpServers.other, original.mcpServers.other);
  assert.equal(during.mcpServers.squad.timeoutSeconds, 300);
  a.run("uninstall.sh");
  assert.deepEqual(JSON.parse(readFileSync(join(a.repo, ".agents/mcp_config.json"), "utf8")), original);

  // 2. External custom squad launcher (e.g. scripts/squad-mcp-attended.mjs) is preserved untouched.
  const b = fixture("antigravity-custom-launcher");
  mkdirSync(join(b.repo, ".agents"), { recursive: true });
  const custom = {
    mcpServers: {
      squad: {
        command: "node",
        args: ["scripts/squad-mcp-attended.mjs"],
      },
    },
  };
  const customRaw = JSON.stringify(custom, null, 2) + "\n";
  writeFileSync(join(b.repo, ".agents/mcp_config.json"), customRaw);
  const outB = b.run();
  assert.match(outB, /preserved external launcher: .*\.agents\/mcp_config\.json/);
  assert.equal(readFileSync(join(b.repo, ".agents/mcp_config.json"), "utf8"), customRaw);
  b.run("uninstall.sh");
  assert.equal(readFileSync(join(b.repo, ".agents/mcp_config.json"), "utf8"), customRaw);

  // 3. Unparseable .agents/mcp_config.json is skipped untouched with a note.
  const c = fixture("antigravity-unparseable");
  mkdirSync(join(c.repo, ".agents"), { recursive: true });
  const unparseable = "{\n  // user comment\n  \"mcpServers\": {}\n}\n";
  writeFileSync(join(c.repo, ".agents/mcp_config.json"), unparseable);
  const outC = c.run();
  assert.match(outC, /preserved \.agents\/mcp_config\.json untouched/);
  assert.equal(readFileSync(join(c.repo, ".agents/mcp_config.json"), "utf8"), unparseable);
  c.run("uninstall.sh");
  assert.equal(readFileSync(join(c.repo, ".agents/mcp_config.json"), "utf8"), unparseable);
});

test("antigravity: release install omits SQUAD_RUNTIME in .agents/mcp_config.json (#397)", () => {
  const f = fixture("antigravity-release-default");
  const link = join(f.home, ".local/share/squad/current");
  mkdirSync(join(f.home, ".local/share/squad"), { recursive: true });
  symlinkSync(process.cwd(), link);
  const r = installVia(link, f);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const ag = JSON.parse(readFileSync(join(f.repo, ".agents/mcp_config.json"), "utf8"));
  assert.deepEqual(ag.mcpServers.squad.env, { SQUAD_DIR: ".squad" });
  assert.equal(ag.mcpServers.squad.timeoutSeconds, 300);
  assert.equal(installVia(link, f, ["--check"]).status, 0);
});
