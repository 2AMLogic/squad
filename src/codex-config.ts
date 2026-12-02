import { homedir } from "node:os";
import { join } from "node:path";

export function codexConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
}

/** Return the Squad table body (possibly empty), or null if its header is absent. */
export function codexSquadTable(config: string): string | null {
  const header = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:squad|"squad")[ \t]*\][ \t]*(?:#[^\r\n]*)?$/m.exec(config);
  if (!header) return null;
  const body = config.slice(header.index + header[0].length);
  const nextTable = body.search(/^[ \t]*\[/m);
  return nextTable === -1 ? body : body.slice(0, nextTable);
}
