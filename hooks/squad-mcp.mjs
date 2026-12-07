#!/usr/bin/env node
// squad-mcp.mjs — project MCP launcher for the Claude runtime.
//
// Installed verbatim by install.sh into the target repo's `.claude/hooks/`, or
// reached there through a directory link into a shared version tree (#357),
// and named by `.mcp.json`'s `mcpServers.squad.args`. It exists because of a
// three-way constraint:
//
//   * The MCP runtime lives in the squad source checkout or release install,
//     not in the consumer repo (install.sh never copies `dist/`).
//   * `.mcp.json` is a tracked file, so it must not carry a machine-specific
//     absolute path into a public repository.
//   * A path relative to the project working directory resolves beside a linked
//     git worktree, where no sibling squad checkout exists — so pointing
//     `.mcp.json` straight at the runtime meant the server could not be spawned
//     from a worktree at all, and a fleet running one agent per worktree got no
//     squad in any of them (#95).
//
// `.mcp.json` therefore names this launcher by a repository-relative path,
// which every worktree checkout of the repo also has, and passes the runtime's
// location in `SQUAD_RUNTIME` (relative to the repository root when the squad
// checkout is a sibling, absolute for any other layout — the same value the
// launcher used to hold in `args`). A release install
// (`${SQUAD_HOME:-~/.local/share/squad}/current`) records no SQUAD_RUNTIME at
// all: the launcher defaults to that location for the running user. This file is byte-identical in every
// consumer repo on every machine, so it is safe to commit: everything
// machine-local stays in `.mcp.json`, where the installer's ownership receipts
// already manage it.
//
// The consumer is never found from this file's own location (#357): Node
// resolves the main module's symlinks, so under a directory link that is the
// shared version tree — read-only, and one tree serving every consumer. It is
// found from `CLAUDE_PROJECT_DIR`, else the working directory, instead. The
// file's own location answers one question only, where its sibling payload
// (`../dist/index.js`) is: that is the runtime whenever this launcher itself
// is reached through a link into a version tree.
//
// A relative `SQUAD_RUNTIME` or `SQUAD_DIR` is anchored to the primary clone
// via `git rev-parse --git-common-dir` — the same walk src/db.ts uses to keep
// every worktree of a repo in one room.
//
// stdout belongs to the MCP stdio transport: diagnostics go to stderr only.
import { existsSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The payload shipped beside this file: <tree>/hooks/../dist/index.js. */
const siblingRuntime = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../dist/index.js",
);
/** The top-level VERSION file beside this file in a host version tree. */
const siblingVersion = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../VERSION",
);

/**
 * The primary clone's working tree for the linked worktree at `dir`, or null
 * when `dir` is not a linked worktree (or git cannot answer). Mirrors db.ts's
 * mainWorktreeRoot: a linked worktree's `.git` is a pointer file, and
 * `--git-common-dir` is shared by every worktree of a repo, so its parent is
 * the primary clone's root. A submodule's common dir
 * (`<super>/.git/modules/<name>`) and a bare repo's have no working tree at
 * that parent, so require the conventional `<root>/.git` shape first.
 */
function mainWorktreeRoot(dir) {
  try {
    if (!statSync(join(dir, ".git")).isFile()) return null;
  } catch {
    return null; // no .git at all (an unversioned target repo)
  }
  let commonDir;
  try {
    commonDir = execFileSync(
      "git",
      ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return null; // no git on PATH, or not a repo — fall back to this checkout
  }
  if (!commonDir || basename(commonDir) !== ".git") return null;
  const root = dirname(commonDir);
  return existsSync(root) ? root : null;
}

/**
 * The consumer repository this launcher serves — never this file's own
 * location (#357). The search starts at the harness's project directory
 * (`CLAUDE_PROJECT_DIR`), else the working directory, which may be a
 * subdirectory, and stops at the nearest `.mcp.json`, `.agents/mcp_config.json`,
 * or `.git`. A directory with none anywhere above it is its own consumer.
 */
function consumerRoot() {
  const start = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  let dir = start;
  for (;;) {
    if (
      existsSync(join(dir, ".mcp.json")) ||
      existsSync(join(dir, ".agents", "mcp_config.json")) ||
      existsSync(join(dir, ".git"))
    )
      return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

const consumer = consumerRoot();
const primaryRoot = mainWorktreeRoot(consumer) ?? consumer;
// Primary clone first: a relative runtime path was recorded against the primary
// clone at install time, so that is where a worktree has to look. The
// worktree's own root stays a fallback, for a checkout that really does have a
// sibling squad source of its own.
const roots =
  primaryRoot === consumer ? [consumer] : [primaryRoot, consumer];

/**
 * `mcpServers.squad.env` from the first readable `.mcp.json` or
 * `.agents/mcp_config.json` among the roots, or {}. Some harnesses start the
 * launcher bare, without the env block Claude Code would pass; the value lives
 * in the workspace MCP config, so read it from there.
 */
function mcpJsonEnv() {
  for (const root of [consumer, primaryRoot]) {
    for (const rel of [".mcp.json", join(".agents", "mcp_config.json")]) {
      try {
        const env = JSON.parse(readFileSync(join(root, rel), "utf8"))
          ?.mcpServers?.squad?.env;
        if (env && typeof env === "object" && !Array.isArray(env)) return env;
      } catch {
        // missing or malformed — try the next config / root
      }
    }
  }
  return {};
}

function compareSemver(a, b) {
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(
      String(value).trim(),
    );
    if (!match) return null;
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ? match[4].split(".") : [],
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key];
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const an = /^\d+$/.test(ai);
    const bn = /^\d+$/.test(bi);
    if (an && bn) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (an !== bn) {
      return an ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

/**
 * In linked mode (L6), compare the running channel's top-level VERSION against
 * the consumer's tracked `min_version` at session start and stop clearly when
 * the host channel is older than the repository requires.
 */
function checkLinkedMinVersion() {
  // Each Git worktree can have its own install mode and minimum version.
  let meta;
  try {
    meta = JSON.parse(
      readFileSync(join(consumer, ".claude/squad-install-metadata.json"), "utf8"),
    );
  } catch {
    return;
  }
  if (meta?.mode !== "linked" || typeof meta.min_version !== "string" || !meta.min_version.trim())
    return;
  const linkRoot =
    typeof meta.link_root === "string" && meta.link_root
      ? meta.link_root
      : "/opt/2amlogic";
  const channel =
    typeof meta.channel === "string" && meta.channel ? meta.channel : "stable";
  const channelRoot = join(linkRoot, "squad", channel);
  const versionFile = existsSync(siblingVersion)
    ? siblingVersion
    : join(channelRoot, "VERSION");
  if (!existsSync(versionFile)) return;
  let channelVersion;
  try {
    channelVersion = readFileSync(versionFile, "utf8").trim();
  } catch {
    return;
  }
  const cmp = compareSemver(channelVersion, meta.min_version);
  if (cmp !== null && cmp < 0) {
    const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const channelArg = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(channel) ? channel : quote(channel);
    console.error(
      `squad: linked channel "${channel}" at ${channelRoot} is version ${channelVersion}, older than this repository's min_version ${meta.min_version}; update it with: install.sh --host --root ${quote(linkRoot)} --channel ${channelArg}`,
    );
    process.exit(1);
  }
}

checkLinkedMinVersion();

// A real environment value always wins; .mcp.json only fills what is unset.
if (!process.env.SQUAD_RUNTIME || !process.env.SQUAD_DIR) {
  const fallback = mcpJsonEnv();
  for (const key of ["SQUAD_RUNTIME", "SQUAD_DIR"]) {
    if (!process.env[key] && typeof fallback[key] === "string" && fallback[key])
      process.env[key] = fallback[key];
  }
}

// Resolution order, each step only when the one before found nothing: the
// recorded runtime (a real environment value, else .mcp.json); the payload
// shipped beside this file, which is what a launcher reached through a
// directory link into a version tree runs; the release install's stable path
// (scripts/release-install.sh), resolved from the running user's home so the
// same committed config works for every user and machine with a release
// install.
const recorded = process.env.SQUAD_RUNTIME;
const candidates = [];
if (recorded)
  candidates.push(
    ...(isAbsolute(recorded)
      ? [recorded]
      : roots.map((root) => resolve(root, recorded))),
  );
candidates.push(
  siblingRuntime,
  join(
    process.env.SQUAD_HOME || join(homedir(), ".local/share/squad"),
    "current/dist/index.js",
  ),
);
const runtime = candidates.find((path) => existsSync(path));
if (!runtime) {
  console.error(
    `squad: MCP runtime not found; looked for ${candidates.join(" and ")}`,
  );
  console.error(
    "squad: build the squad source checkout (CI=true pnpm install --frozen-lockfile && pnpm build), then rerun install.sh in this repository",
  );
  process.exit(1);
}

// SQUAD_DIR is installed as the repository-relative ".squad", which would
// otherwise resolve against the working directory — from a worktree that is a
// private, empty room instead of the shared one. Anchor it to the checkout that
// actually holds the room: the worktree's own .squad when it has one (the
// documented opt-in for a separate room), the primary clone's otherwise.
const room = process.env.SQUAD_DIR;
if (room && !isAbsolute(room))
  process.env.SQUAD_DIR =
    [consumer, primaryRoot]
      .map((root) => resolve(root, room))
      .find((path) => existsSync(path)) ?? resolve(primaryRoot, room);

// One startup line on stderr so a connect failure names its step: the harness
// only reports "failed to connect". stdout stays untouched (MCP transport).
console.error(
  `squad: starting MCP runtime ${runtime} (node ${process.version}, SQUAD_DIR=${process.env.SQUAD_DIR ?? "(unset)"})`,
);
try {
  await import(pathToFileURL(runtime).href);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`squad: failed to load MCP runtime ${runtime}: ${message}`);
  process.exit(1);
}
