import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { codexConfigPath, codexSquadTable } from "./codex-config.js";
import { mainWorktreeRoot } from "./db.js";

export interface McpInstallEntry {
  /** Where the configured runtime was found, for the report. */
  source: string;
  /** Absolute path of the configured `dist/index.js`. */
  runtime: string;
  /** The linked launcher the configured command must load before the runtime. */
  launcher?: string;
}

export interface McpInstallCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/** Packages mcp.ts imports at startup; a configured install must resolve all of them. */
export const RUNTIME_PACKAGES = ["@modelcontextprotocol/sdk", "zod"];

/** Release install's runtime, the launcher's default when no SQUAD_RUNTIME is recorded (#347). */
export function defaultRuntime(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.SQUAD_HOME || join(homedir(), ".local/share/squad"), "current/dist/index.js");
}

/**
 * The runtime shipped beside the launcher at `launcher` — `<dir>/../dist/index.js` —
 * when the launcher is reached through a directory link into a version tree and
 * that payload exists (#357); null otherwise. Found from the launcher's real
 * location, as hooks/squad-mcp.mjs finds it: `..` folded into the link's own
 * path textually names the consumer's `.claude/`, not the tree.
 */
function siblingRuntime(launcher: string): string | null {
  if (!existsSync(launcher)) return null;
  const runtime = resolve(dirname(realpathSync(launcher)), "../dist/index.js");
  return existsSync(runtime) ? runtime : null;
}

/** Inspect a workspace MCP JSON file (`.mcp.json` or `.agents/mcp_config.json`) rooted at `cwd`. */
function inspectWorkspaceMcpConfig(
  cwd: string,
  mcpPath: string,
  env: NodeJS.ProcessEnv,
): McpInstallEntry | null {
  if (!existsSync(mcpPath)) return null;
  try {
    const server = JSON.parse(readFileSync(mcpPath, "utf8"))?.mcpServers?.squad;
    const launcher = server?.args?.[0];
    const linkedChannel =
      (server?.command === "node" || server?.command === "sh") &&
      Array.isArray(server.args) &&
      server.args[2] === "squad-mcp" &&
      typeof server.args[3] === "string"
        ? server.args[3]
        : null;
    const linkedLauncher = linkedChannel ? join(linkedChannel, "hooks/squad-mcp.mjs") : undefined;
    const runtime = server?.env?.SQUAD_RUNTIME || (linkedLauncher && env.SQUAD_RUNTIME);
    if (linkedLauncher && !runtime) {
      return {
        source: mcpPath,
        launcher: linkedLauncher,
        runtime: siblingRuntime(linkedLauncher) || resolve(dirname(linkedLauncher), "../dist/index.js"),
      };
    }
    if (
      server &&
      typeof server === "object" &&
      !runtime &&
      !env.SQUAD_RUNTIME &&
      (typeof launcher !== "string" || launcher.endsWith("squad-mcp.mjs"))
    ) {
      // No path recorded: the managed launcher runs the payload shipped beside
      // it when there is one, and otherwise falls back to the release
      // install, so validate whichever it is rather than reporting nothing.
      return {
        source: mcpPath,
        runtime:
          (typeof launcher === "string" &&
            siblingRuntime(resolve(cwd, launcher))) ||
          defaultRuntime(env),
      };
    }
    if (typeof runtime === "string" && runtime) {
      // Same order as hooks/squad-mcp.mjs: a relative path was recorded against
      // the primary clone, so from a linked worktree look there first.
      const own = resolve(cwd, runtime);
      const primary = isAbsolute(runtime) ? null : mainWorktreeRoot(cwd);
      const primaryPath = primary ? resolve(primary, runtime) : null;
      return {
        source: mcpPath,
        ...(linkedLauncher && { launcher: linkedLauncher }),
        runtime: primaryPath && existsSync(primaryPath) ? primaryPath : own,
      };
    }
  } catch {
    /* unparseable config is not this check's finding */
  }
  return null;
}

/** Project `.mcp.json` / `.agents/mcp_config.json` and the Codex `[mcp_servers.squad]` entry. */
export function configuredEntries(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): McpInstallEntry[] {
  const entries: McpInstallEntry[] = [];
  for (const mcpPath of [join(cwd, ".mcp.json"), join(cwd, ".agents", "mcp_config.json")]) {
    const entry = inspectWorkspaceMcpConfig(cwd, mcpPath, env);
    if (entry) entries.push(entry);
  }
  const codexPath = codexConfigPath(env);
  if (existsSync(codexPath)) {
    const runtime = codexSquadTable(readFileSync(codexPath, "utf8"))?.firstArg;
    if (runtime && isAbsolute(runtime)) entries.push({ source: codexPath, runtime });
  }
  return entries;
}

/** Same walk-up Node does for a bare specifier from a module in `dir`. */
function resolvesPackage(dir: string, pkg: string): boolean {
  for (let d = dir; ; ) {
    if (existsSync(join(d, "node_modules", pkg, "package.json"))) return true;
    const parent = dirname(d);
    if (parent === d) return false;
    d = parent;
  }
}

/**
 * Check what the configured MCP entries point at (#168): the path must exist
 * and resolve its dependencies, and pointing at a git clone is a warning
 * because a cleanup or checkout there breaks every agent using it.
 */
export function checkMcpInstall(entries: McpInstallEntry[]): McpInstallCheck {
  const name = "mcp-install";
  if (entries.length === 0)
    return { name, ok: true, detail: "no configured squad MCP entry found (.mcp.json, .agents/mcp_config.json, Codex config.toml)" };
  const problems: string[] = [];
  const warnings: string[] = [];
  for (const { source, runtime, launcher } of entries) {
    if (launcher) {
      try {
        accessSync(launcher, constants.R_OK);
        if (!statSync(launcher).isFile()) throw new Error("not a file");
      } catch {
        problems.push(`${source}: linked MCP launcher ${launcher} is missing or unreadable`);
        continue;
      }
    }
    if (!existsSync(runtime)) {
      problems.push(`${source}: runtime ${runtime} does not exist`);
      continue;
    }
    const missing = RUNTIME_PACKAGES.filter((p) => !resolvesPackage(dirname(runtime), p));
    if (missing.length)
      problems.push(`${source}: runtime ${runtime} cannot resolve ${missing.join(", ")} -- reinstall that squad install`);
    if (existsSync(join(dirname(dirname(runtime)), ".git")))
      warnings.push(
        `${source}: runtime ${runtime} is a development clone; a cleanup or checkout there breaks every agent -- ` +
          `use scripts/release-install.sh and reinstall from its 'current' path`,
      );
  }
  if (problems.length) return { name, ok: false, detail: problems.join("; ") };
  const ok = `${entries.length} configured entr${entries.length === 1 ? "y" : "ies"} resolve`;
  return { name, ok: true, detail: warnings.length ? `warning: ${warnings.join("; ")}` : ok };
}
