import { homedir } from "node:os";
import { join } from "node:path";

export function codexConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
}

/** Only a newline outside a string, array or inline table can start a new TOML statement. */
function* tomlStatements(config: string): Generator<string> {
  let start = config.startsWith("\uFEFF") ? 1 : 0;
  let quote = "";
  let depth = 0;
  for (let i = start; i < config.length; i++) {
    const ch = config[i];
    if (quote) {
      if (ch === "\\" && quote[0] === '"') {
        i++; // Escaped quotes cannot close a basic string.
      } else if (config.startsWith(quote, i)) {
        i += quote.length - 1;
        // A multiline string may end with one or two quotes before the delimiter.
        if (quote.length === 3) {
          while (config[i + 1] === ch) i++;
        }
        quote = "";
      }
    } else if (ch === '"' || ch === "'") {
      quote = config.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length - 1;
    } else if (ch === "#") {
      const newline = config.indexOf("\n", i);
      if (newline === -1) break;
      i = newline - 1;
    } else if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
    } else if (ch === "\n" && depth === 0) {
      yield config.slice(start, i);
      start = i + 1;
    }
  }
  yield config.slice(start);
}

/** A present table counts as configured even when it has no usable first argument. */
export function codexSquadTable(config: string): { firstArg?: string } | null {
  let inSquad = false;
  const header = /^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:squad|"squad")[ \t]*\][ \t]*(?:#[^\r\n]*)?\r?$/;
  for (const statement of tomlStatements(config)) {
    if (/^[ \t]*\[/.test(statement)) {
      if (inSquad) break;
      inSquad = header.test(statement);
    } else if (inSquad) {
      const arg = /^[ \t]*args\s*=\s*\[\s*("(?:[^"\\]|\\.)*")/.exec(statement);
      if (arg) {
        try {
          return { firstArg: JSON.parse(arg[1]) as string };
        } catch {
          // Ignore TOML escapes that are not valid in JSON.
          break;
        }
      }
    }
  }
  return inSquad ? {} : null;
}
