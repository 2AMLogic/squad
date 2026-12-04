#!/usr/bin/env bash
# squad-reentry.sh — Claude Code Stop hook: opt-in bounded re-entry adapter.
#
# Installed verbatim by `install.sh --reentry` into the target repo's
# `.claude/hooks/`, and wired into `.claude/settings.json`'s `Stop` hooks
# array. See README.md "Re-entry (opt-in)" for the backoff/TTL/operator-stop
# behavior this drives, and src/reentry.ts / src/reentry-hook.ts for the actual
# decision logic — this script is only a thin protocol wrapper around
# `node dist/reentry-hook.js`.
#
# Contract (Claude Code Stop hook protocol):
#   stdin:  JSON { session_id, transcript_path, stop_hook_active, cwd, ... }
#   stdout: to block-and-continue (re-enter), prints
#           {"decision":"block","reason":"..."} and exits 0; to allow the
#           session to stop, prints nothing and exits 0.
#   This script must never exit non-zero — an unexpected error (missing
#   node, a broken squad build) fails OPEN (allows the stop) rather than
#   wedging the session.
set -uo pipefail

# Nothing here is rendered for one consumer at install time (#357): one copy
# serves every consumer, including consumers that reach it through a
# directory link into a shared version tree. The two per-consumer values are
# resolved at run time instead:
#   * the persona — SQUAD_PERSONA, else the pin the installer recorded in the
#     consumer's .mcp.json (the same value its SQUAD_PERSONA hands the MCP
#     server, so directed-work detection matches @mentions against one name);
#   * the payload — `dist/reentry-hook.js` beside this script (`../dist/`),
#     else beside the runtime the consumer records, else the release install's.
# The consumer is the harness's project directory (CLAUDE_PROJECT_DIR), else
# the working directory — never this script's own location, which under a
# link is the version tree, not the repo. Mirrors hooks/squad-inbox.sh.

# Read a JSON string at the given object path. jq keeps the inbox fast path
# cheap when the harness supplies the persona only in .mcp.json. Node is
# already required for the payload and covers installations without jq.
squad_json_string() { # <file> <key>...
  local file="$1"
  shift
  [[ -r "$file" ]] || return 0
  if command -v jq >/dev/null; then
    jq -j 'getpath($ARGS.positional) | strings' --args "$@" < "$file" 2>/dev/null
  else
    node -e '
      const [file, ...keys] = process.argv.slice(1);
      const json = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
      const value = keys.reduce((obj, key) => obj?.[key], json);
      if (typeof value === "string") process.stdout.write(value);
    ' "$file" "$@" 2>/dev/null
  fi
}

# The consumer root: CLAUDE_PROJECT_DIR, else the working directory, else the
# nearest ancestor with a .mcp.json — stopping at a .git, which marks a repo
# of the consumer's own rather than a parent's.
squad_consumer_root() {
  local dir="${CLAUDE_PROJECT_DIR:-$PWD}" parent
  until [[ -f "$dir/.mcp.json" || -e "$dir/.git" || "$dir" == "/" ]]; do
    parent="${dir%/*}"
    dir="${parent:-/}"
  done
  printf '%s' "$dir"
}

# The payload `dist/<name>`: beside this script first — through a directory
# link that is the version tree — then beside the runtime SQUAD_RUNTIME names
# (the environment, the Squad MCP entry or a custom launcher's install
# receipt), then the release install. A relative path is recorded against
# the primary clone, so a linked worktree looks there first.
squad_hook_js() { # <consumer root> <payload file>
  local self="${BASH_SOURCE[0]}" root="$1" dir spec common receipt
  [[ "$self" == */* ]] || self="./$self"
  # `pwd -P` through the link gives the tree's own hooks/ directory, so `..`
  # names its sibling dist/ rather than the consumer's .claude/ (node folds
  # `..` into the path textually, before it would ever follow the link).
  dir="$(cd "${self%/*}" && pwd -P)" || dir=""
  if [[ -n "$dir" && -f "$dir/../dist/$2" ]]; then
    printf '%s' "$dir/../dist/$2"
    return 0
  fi
  spec="${SQUAD_RUNTIME:-$(squad_json_string "$root/.mcp.json" mcpServers squad env SQUAD_RUNTIME)}"
  if [[ -f "$root/.git" && "$spec" != /* ]]; then
    common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || common=""
    [[ -n "$common" && "${common##*/}" == ".git" && -d "${common%/*}" ]] &&
      root="${common%/*}"
  fi
  # A custom MCP launcher owns its env. For that copy-mode install the
  # installer records the hook runtime separately in the local receipt.
  if [[ -z "$spec" ]]; then
    receipt=".claude/skills/squad/.install-local.json"
    spec="$(squad_json_string "$1/$receipt" hookRuntime)"
    if [[ -z "$spec" && "$root" != "$1" ]]; then
      spec="$(squad_json_string "$root/$receipt" hookRuntime)"
    fi
  fi
  if [[ -n "$spec" ]]; then
    [[ "$spec" == */* ]] || spec="./$spec"
    spec="${spec%/*}/$2"
    if [[ "$spec" == /* ]]; then
      [[ -f "$spec" ]] && { printf '%s' "$spec"; return 0; }
    else
      [[ "$root" != "$1" && -f "$root/$spec" ]] && { printf '%s' "$root/$spec"; return 0; }
      [[ -f "$1/$spec" ]] && { printf '%s' "$1/$spec"; return 0; }
    fi
  fi
  spec="${SQUAD_HOME:-${HOME:-}/.local/share/squad}/current/dist/$2"
  [[ -f "$spec" ]] && printf '%s' "$spec"
  return 0
}

SQUAD_CONSUMER="$(squad_consumer_root)"
: "${SQUAD_PERSONA:=$(squad_json_string "$SQUAD_CONSUMER/.mcp.json" mcpServers squad env SQUAD_PERSONA)}"
export SQUAD_PERSONA
SQUAD_REENTRY_JS="$(squad_hook_js "$SQUAD_CONSUMER" reentry-hook.js)"

if [[ -z "$SQUAD_REENTRY_JS" ]]; then
  # squad's build is missing (e.g. node_modules wiped, dist/ never built) —
  # fail open rather than blocking every stop attempt on a broken hook.
  exit 0
fi

node "$SQUAD_REENTRY_JS"
exit 0
