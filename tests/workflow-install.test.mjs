import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("both installed skill bundles resolve all eight workflow adapters across reinstalls", () => {
  const scratch = mkdtempSync(join(tmpdir(), "squad-workflows-"));
  const repo = join(scratch, "repo");
  mkdirSync(repo);
  try {
    // SQUAD_HEAL_ROOT keeps install's room heal (#132) inside the fixture.
    const env = { ...process.env, HOME: scratch, SQUAD_HEAL_ROOT: scratch };
    for (let i = 0; i < 2; i++) {
      const result = spawnSync("bash", ["install.sh", "-y", "--no-link", repo], { env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      for (const runtime of [".claude", ".agents"]) {
        const bundle = join(repo, runtime, "skills/squad");
        const skillText = readFileSync(join(bundle, "SKILL.md"), "utf8");
        assert.equal(skillText, readFileSync("skills/squad/SKILL.md", "utf8"));
        assert.match(skillText, /Antigravity CLI/);
        const conventions = readFileSync(join(bundle, "references/conventions.md"), "utf8");
        assert.match(conventions, /call_mcp_tool/);
        assert.match(conventions, /ANTIGRAVITY_CONVERSATION_ID/);
        assert.match(conventions, /## Antigravity/);
        const joinRef = readFileSync(join(bundle, "references/join.md"), "utf8");
        assert.match(joinRef, /call_mcp_tool/);
        assert.match(joinRef, /squad wait --until-wake --peek/);
        const waitRef = readFileSync(join(bundle, "references/wait.md"), "utf8");
        assert.match(waitRef, /squad wait --until-wake --peek/);
        for (const workflow of ["join", "wait", "goals", "card", "clear", "prune", "fanout", "steward"]) {
          const reference = `references/${workflow}.md`;
          assert.equal(readFileSync(join(bundle, reference), "utf8"), readFileSync(`skills/squad/${reference}`, "utf8"));
          const adapter = runtime === ".claude" ? join(repo, ".claude/commands/squad", `${workflow}.md`) : join(scratch, ".codex/prompts", `squad-${workflow}.md`);
          assert.ok(readFileSync(adapter, "utf8").includes(`${runtime}/skills/squad/${reference}`));
        }
      }
      for (const doc of ["AGENTS.md", "CLAUDE.md"]) {
        const text = readFileSync(join(repo, doc), "utf8");
        assert.match(text, /Antigravity \(Gemini\): `\.agents\/skills\/squad\/SKILL\.md`/);
      }
    }
    const result = spawnSync("bash", ["uninstall.sh", repo], { env, input: "y\n", encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(repo, ".agents/skills/squad/SKILL.md")), false);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
