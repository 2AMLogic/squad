import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  lstatSync,
  readlinkSync,
  rmSync,
  cpSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const script = resolve("scripts/host-install.sh");
const version = readFileSync("VERSION", "utf8").trim();
const scratch = mkdtempSync(join(tmpdir(), "squad-host-install-"));
const root = join(scratch, "link-root");
const tool = join(root, "squad");
const versions = join(tool, "versions");
const tree = join(versions, version);
const other = "9.9.9"; // a second "release" to switch channels to
const env = { ...process.env, HOME: join(scratch, "home") };
delete env.CODEX_HOME;
delete env.SQUAD_SOURCE;
mkdirSync(env.HOME, { recursive: true });
mkdirSync(root);
// The release build runs once per suite: every later case reuses its tree.
let firstInstall;

// stdout only: the release build's own chatter goes to stderr, and the host
// installer reports refusals there too, so each stream is asserted on its own.
function run(command, args, code = 0, stream = "stdout") {
  const result = spawnSync(command, args, { cwd: scratch, env, encoding: "utf8" });
  assert.equal(result.status, code, result.stderr + result.stdout);
  return result[stream];
}
const host = (args, code) => run("bash", [script, ...args], code);
const hostErr = (args, code) => run("bash", [script, ...args], code, "stderr");
// The operator's entry point: --host through install.sh, like any other mode.
const install = (args, code) => run("bash", [resolve("install.sh"), "-y", ...args], code);
const installErr = (args, code) => run("bash", [resolve("install.sh"), "-y", ...args], code, "stderr");

// mtimes of everything under dir, one "path mtime" per entry (symlinks are
// entries, not descended): what "nothing was touched" means for a tree a
// session may be executing from. `except` drops an entry the test changed itself.
function snapshot(dir, except = "") {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (path !== except) out.push(`${path} ${lstatSync(path).mtimeMs}`);
      if (entry.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return out.join("\n");
}

// A second version tree: activation, listing and pruning only need a tree to exist.
function anotherRelease(name) {
  rmSync(join(versions, name), { recursive: true, force: true });
  cpSync(tree, join(versions, name), { recursive: true, verbatimSymlinks: true });
}

test.before(() => {
  firstInstall = install(["--host", "--root", root]);
});

test.after(() => rmSync(scratch, { recursive: true, force: true }));

test("--host installs versions/<version> from the release build, rendered for no consumer", () => {
  const v = version.replaceAll(".", "\\.");
  assert.match(firstInstall, new RegExp(`squad ${v} installed at ${tree}\\n`));
  for (const name of [
    "VERSION",
    "layout_version",
    "COMMIT",
    "dist/index.js",
    "install.sh",
    "node_modules/zod/package.json",
  ])
    assert.ok(existsSync(join(tree, name)), `${name} missing from the version tree`);
  assert.equal(readFileSync(join(tree, "VERSION"), "utf8").trim(), version);
  assert.match(readFileSync(join(tree, "layout_version"), "utf8").trim(), /^\d+$/);
  for (const name of ["install.sh", "uninstall.sh", "dist/index.js"])
    assert.ok(lstatSync(join(tree, name)).mode & 0o111, `${name} is not executable`);
  // The same pack release-install.sh stages: no dev tree and no per-user install.
  for (const name of ["tests", "src", ".git", ".mcp.json", "install-metadata.json"])
    assert.equal(existsSync(join(tree, name)), false, `${name} in the version tree`);
  // pnpm's install record carries a timestamp and this machine's paths.
  for (const name of readdirSync(join(tree, "node_modules")))
    assert.doesNotMatch(name, /^\.modules\.yaml$|^\.pnpm-workspace-state/, name);
  // Every consumer shares this version tree, so the host must package the hooks verbatim.
  for (const hook of ["squad-reentry.sh", "squad-inbox.sh", "squad-mcp.mjs"]) {
    assert.deepEqual(readFileSync(join(tree, "hooks", hook)), readFileSync(resolve("hooks", hook)), hook);
  }
  const runtime = spawnSync(process.execPath, ["-e", "import('./dist/mcp.js')"], {
    cwd: tree,
    encoding: "utf8",
  });
  assert.equal(runtime.status, 0, runtime.stderr);
  // Nothing went into a consumer or a per-user release home.
  assert.deepEqual(readdirSync(root), ["squad"]);
  assert.deepEqual(readdirSync(tool), ["versions"]);
  // (pnpm's own store lives under ~/.local/share/pnpm, so only squad's homes are checked.)
  assert.equal(existsSync(join(env.HOME, ".local", "share", "squad")), false);
  assert.equal(existsSync(join(env.HOME, ".local", "bin")), false);
});

test("re-running the same version reports unchanged and touches nothing under the root", () => {
  const marker = join(scratch, "marker");
  const before = snapshot(root);
  writeFileSync(marker, "");
  utimesSync(marker, new Date(), new Date(Date.now() + 5000));
  const output = host(["--root", root]);
  assert.match(output, new RegExp(`squad ${version.replaceAll(".", "\\.")} unchanged at ${tree}\\n`));
  assert.equal(spawnSync("find", [root, "-newer", marker], { encoding: "utf8" }).stdout, "");
  assert.equal(snapshot(root), before);
});

for (const different of [false, true]) {
  test(`competing host installs verify the ${different ? "different" : "identical"} published tree`, () => {
    const raceRoot = mkdtempSync(join(scratch, "race-"));
    const raceTool = join(raceRoot, "squad");
    const bin = mkdtempSync(join(scratch, "bin-"));
    const winnerLog = join(bin, "winner.log");
    // Run the other installer after the first has seen an absent destination
    // and before it publishes. This forces the race without a timing window.
    writeFileSync(join(bin, "mv"), `#!/usr/bin/env bash
set -eu
export PATH="$ORIGINAL_PATH"
if [[ "$1" == */stage ]]; then
  bash "$INSTALL" -y --host --root "$RACE_ROOT" > "$WINNER_LOG"
  if [[ "$DIFFERENT" == true ]]; then echo other-build > "$1/COMMIT"; fi
fi
exec mv "$@"
`, { mode: 0o755 });
    const result = spawnSync("bash", [resolve("install.sh"), "-y", "--host", "--root", raceRoot], {
      cwd: scratch,
      encoding: "utf8",
      env: {
        ...env,
        PATH: `${bin}:${env.PATH}`,
        ORIGINAL_PATH: env.PATH,
        INSTALL: resolve("install.sh"),
        RACE_ROOT: raceRoot,
        WINNER_LOG: winnerLog,
        DIFFERENT: String(different),
      },
    });
    assert.equal(result.status, different ? 1 : 0, result.stderr + result.stdout);
    assert.match(readFileSync(winnerLog, "utf8"), / installed at /);
    if (different) assert.match(result.stderr, /different content[\s\S]*COMMIT/);
    else assert.match(result.stdout, / unchanged at /);
    assert.deepEqual(readdirSync(raceTool), ["versions"]);
    assert.deepEqual(readdirSync(join(raceTool, "versions")), [version]);
    assert.deepEqual(readdirSync(join(raceTool, "versions", version)).sort(), readdirSync(tree).sort());
    assert.match(install(["--host", "--root", raceRoot]), / unchanged at /);
  });
}

test("a tree that differs is refused and never rewritten in place", () => {
  const file = join(tree, "VERSION");
  const before = snapshot(tree, file);
  writeFileSync(file, "tampered\n");
  try {
    const output = hostErr(["--root", root], 1);
    assert.match(output, /immutable/);
    assert.match(output, /VERSION/);
    assert.equal(readFileSync(file, "utf8"), "tampered\n");
    assert.equal(snapshot(tree, file), before);
  } finally {
    writeFileSync(file, `${version}\n`);
  }
  assert.match(host(["--root", root]), /unchanged/);
});

test("--channel points at the installed version; without it nothing is activated", () => {
  assert.deepEqual(readdirSync(tool), ["versions"]);
  const v = version.replaceAll(".", "\\.");
  // The build's own output precedes the result lines; only they are asserted.
  assert.match(
    host(["--root", root, "--channel", "stable"]),
    new RegExp(`squad ${v} unchanged at ${tree}\\nstable -> versions/${v}\\n$`),
  );
  assert.equal(readlinkSync(join(tool, "stable")), `versions/${version}`);
  assert.deepEqual(readdirSync(tool), ["stable", "versions"]);
});

test("--dry-run prints the tree and pointer move and changes nothing", () => {
  assert.ok(install(["--host", "--dry-run"]).startsWith(
    `dry-run: would install /opt/2amlogic/squad/versions/${version} from `,
  ));
  const fresh = join(scratch, "dry-root");
  mkdirSync(fresh);
  const before = spawnSync("find", [fresh], { encoding: "utf8" }).stdout;
  assert.equal(
    host(["--root", fresh, "--channel", "canary", "--dry-run"]),
    `dry-run: would install ${fresh}/squad/versions/${version} from ${resolve(".")}
dry-run: would point canary -> versions/${version}
dry-run: no files changed
`,
  );
  assert.equal(
    hostErr(["--root", fresh, "--activate", version, "--channel", "canary", "--dry-run"], 1),
    `host-install: versions/${version} is not installed under ${fresh}/squad/versions\n`,
  );
  assert.equal(spawnSync("find", [fresh], { encoding: "utf8" }).stdout, before);
  const before2 = snapshot(root);
  assert.equal(
    host(["--root", root, "--dry-run"]),
    `dry-run: would install ${tree} from ${resolve(".")}
dry-run: ${tree} exists; would verify it byte-identical
dry-run: no files changed
`,
  );
  assert.equal(snapshot(root), before2);
  assert.deepEqual(readdirSync(tool), ["stable", "versions"]);
});

test("an unwritable or missing root prints the admin command instead of running sudo", () => {
  const locked = join(scratch, "owner's locked root");
  mkdirSync(locked);
  spawnSync("chmod", ["555", locked]);
  try {
    const output = hostErr(["--root", locked], 1);
    const user = spawnSync("id", ["-un"], { encoding: "utf8" }).stdout.trim();
    assert.ok(output.includes(`is not writable by ${user}`), output);
    const command = output.trim().split("\n").at(-1).trim();
    assert.match(command, /^sudo /);
    assert.deepEqual(readdirSync(locked), []);
    // The fixture already belongs to us. Run the printed command as its owner.
    run("bash", ["-ec", `sudo() { "$@"; }\n${command}`]);
    writeFileSync(join(locked, "writability-check"), "");
  } finally {
    spawnSync("chmod", ["755", locked]);
  }
  const missing = join(scratch, "missing-root");
  const output = hostErr(["--root", missing], 1);
  assert.match(output, new RegExp(`link root ${missing} is missing;`));
  assert.equal(existsSync(missing), false);
  run("bash", ["-ec", `sudo() { "$@"; }\n${output.trim().split("\n").at(-1)}`]);
  writeFileSync(join(missing, "writability-check"), "");
  assert.match(hostErr(["--root", "relative/root"], 2), /--root must be an absolute path/);
});

test("activate repoints a channel; the previous version is the rollback", () => {
  anotherRelease(other);
  const before = snapshot(versions);
  assert.equal(host(["--root", root, "--activate", other, "--channel", "stable"]), `stable -> versions/${other}\n`);
  assert.equal(readlinkSync(join(tool, "stable")), `versions/${other}`);
  assert.equal(host(["--root", root, "--activate", version, "--channel", "stable"]), `stable -> versions/${version}\n`);
  assert.equal(readlinkSync(join(tool, "stable")), `versions/${version}`);
  assert.equal(snapshot(versions), before);
});

test("--list prints each version and the channels pointing at it", () => {
  anotherRelease(other);
  host(["--root", root, "--activate", other, "--channel", "canary"]);
  const lines = host(["--root", root, "--list"]).split("\n").filter(Boolean);
  assert.deepEqual(lines.slice(0, 2).sort(), [`${other}  canary`, `${version}  stable`].sort());
  // A pointer at nothing is reported, not hidden.
  rmSync(join(versions, other), { recursive: true });
  assert.deepEqual(host(["--root", root, "--list"]).split("\n").filter(Boolean), [
    `${version}  stable`,
    `canary -> versions/${other} (dangling)`,
  ]);
  rmSync(join(tool, "canary"));
});

test("activating a version with no tree fails and changes nothing", () => {
  const pointer = join(tool, "stable");
  const before = snapshot(tool);
  const output = hostErr(["--root", root, "--activate", "0.0.1", "--channel", "stable"], 1);
  assert.match(output, /versions\/0\.0\.1 is not installed/);
  assert.equal(readlinkSync(pointer), `versions/${version}`);
  assert.equal(snapshot(tool), before);
  for (const [args, message] of [
    [["--activate", version], /--activate requires --channel/],
    [["--activate", "../escape", "--channel", "stable"], /invalid/],
    [["--activate", version, "--channel", "versions"], /invalid/],
    [["--list", "--channel", "stable"], /--list/],
    [["--list", "--prune"], /--list/],
    [["--prune", "--channel", "stable"], /--prune/],
    [["1.0.0"], /--prune/],
  ])
    assert.match(hostErr(["--root", root, ...args], 2), message);
  assert.equal(snapshot(tool), before);
});

test("--prune removes unreferenced trees and refuses one a channel points at", () => {
  const old = "0.0.0";
  anotherRelease(old);
  assert.equal(host(["--root", root, "--prune", old, "--dry-run"]), "dry-run: would remove versions/0.0.0\n");
  assert.ok(existsSync(join(versions, old)));
  assert.equal(host(["--root", root, "--prune", old]), "removed versions/0.0.0\n");
  assert.equal(existsSync(join(versions, old)), false);
  const before = snapshot(tool);
  const refused = hostErr(["--root", root, "--prune", version], 1);
  assert.match(refused, new RegExp(`refusing to remove versions/${version.replaceAll(".", "\\.")}: pointed at by stable`));
  assert.equal(snapshot(tool), before);
  // Named trees are all or nothing: the unpinned one stays too.
  anotherRelease(old);
  hostErr(["--root", root, "--prune", old, version], 1);
  assert.ok(existsSync(join(versions, old)));
  // Unnamed, prune drops what nothing points at and keeps what something does.
  assert.equal(
    host(["--root", root, "--prune"]),
    `removed versions/${old}\nkept versions/${version} (stable)\n`,
  );
  assert.equal(existsSync(join(versions, old)), false);
  assert.equal(host(["--root", root, "--prune"]), `kept versions/${version} (stable)\n`);
  assert.ok(existsSync(tree));
});

for (const explicit of [true, false]) {
  test(`prune preserves a channel being set by ${explicit ? "--activate" : "install --channel"}`, async () => {
    const raceRoot = mkdtempSync(join(scratch, "prune-"));
    const raceTool = join(raceRoot, "squad");
    const bin = mkdtempSync(join(scratch, "bin-"));
    const target = join(raceTool, "versions", version);
    if (explicit) mkdirSync(target, { recursive: true });

    // Pause the real pointer change after the installer has checked its tree.
    writeFileSync(join(bin, "ln"), `#!/usr/bin/env bash
if [[ "$1" == -s && "$2" == "versions/$VERSION_UNDER_TEST" ]]; then
  echo "ready to point channel"
  read -r -t 30 || exit 1
fi
PATH="$ORIGINAL_PATH" exec ln "$@"
`, { mode: 0o755 });
    const args = [resolve("install.sh"), "--host", "--root", raceRoot];
    const pointing = execFileAsync("bash", [...args, ...(explicit ? ["--activate", version] : []), "--channel", "stable"], {
      env: { ...env, PATH: `${bin}:${env.PATH}`, ORIGINAL_PATH: env.PATH, VERSION_UNDER_TEST: version },
      cwd: scratch,
    });
    let pruning;
    const lines = createInterface({ input: pointing.child.stdout });
    const overlap = async () => {
      for await (const line of lines) {
        if (line !== "ready to point channel") continue;
        pruning = execFileAsync("bash", [...args, "--prune", ...(explicit ? [version] : [])], { env, cwd: scratch })
          .catch((error) => error);
        // An uncoordinated prune finishes here. A coordinated one waits for the pointer.
        await Promise.race([pruning, delay(1000)]);
        pointing.child.stdin.end("\n");
      }
    };
    await Promise.all([pointing, overlap()]);
    assert.ok(pruning, "the channel update must overlap the prune");
    const result = await pruning;
    assert.equal(readlinkSync(join(raceTool, "stable")), `versions/${version}`);
    assert.ok(existsSync(join(raceTool, "stable")), "the channel must resolve to a live tree");
    if (explicit) {
      assert.equal(result.code, 1);
      assert.match(result.stderr, /pointed at by stable/);
    } else {
      assert.equal(result.stdout, `kept versions/${version} (stable)\n`);
    }
  });
}

test("--prune refuses a name that is not a bare version and removes nothing", () => {
  const before = snapshot(tool);
  // A trailing slash would dodge the channel-pin match; the others climb out of versions/.
  for (const name of [`${version}/`, "../versions", "../../escape", "versions", ".hidden"])
    assert.match(hostErr(["--root", root, "--prune", name], 2), /invalid/);
  assert.match(hostErr(["--root", root, "--prune", `${version}/`, "--dry-run"], 2), /invalid/);
  assert.ok(existsSync(tree));
  assert.equal(snapshot(tool), before);
});

test("-y alone never implies --host, and host options outside --host are refused", () => {
  const consumer = join(scratch, "consumer");
  mkdirSync(consumer);
  install(["--no-link", consumer]);
  assert.ok(existsSync(join(consumer, ".claude/skills/squad/SKILL.md")));
  assert.deepEqual(readdirSync(root), ["squad"]);
  for (const [args, message] of [
    [["--root", root, consumer], /--root requires --host or --link/],
    [["--channel", "stable", consumer], /--channel requires --host/],
    [["--host", consumer], /--host takes no consumer argument/],
    [["--host", "--root", root, "--link"], /--link/],
    [["--host", "--root", root, "--reentry"], /--reentry/],
    [["--host", "--root", root, "--no-link"], /--no-link/],
    [["--host", "--root"], /--root requires a value/],
  ])
    assert.match(installErr(args, 1), message);
  assert.match(install(["--host", "--root", root, "--list"]), new RegExp(`^${version}  stable\\n`));
  assert.match(install(["--help"]), /--host +linked install mode, host side/);
  assert.match(install(["--help"]), /--link\[=<ch>\] +linked install mode, consumer side/);
});

test("uninstall has no host mode", () => {
  const result = spawnSync("bash", [resolve("uninstall.sh"), "--host", "--root", root], {
    cwd: scratch,
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--host is an install option/);
});
