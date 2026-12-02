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

# One string field out of the consumer's .mcp.json, without a subprocess: the
# installer writes `mcpServers.squad.env` with plain identifiers, and the
# sibling inbox hook runs this on every tool call. Anything else: not found.
squad_mcp_field() { # <consumer root> <field>
  local text
  [[ -f "$1/.mcp.json" ]] || return 0
  text="$(<"$1/.mcp.json")"
  [[ "$text" =~ \"$2\"[[:space:]]*:[[:space:]]*\"([^\"\\]+)\" ]] &&
    printf '%s' "${BASH_REMATCH[1]}"
  return 0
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
# (the environment, else .mcp.json; a relative path was recorded against the
# primary clone, so a linked worktree looks there first), then the release
# install's stable path. Prints nothing when none exists.
squad_hook_js() { # <consumer root> <payload file>
  local self="${BASH_SOURCE[0]}" root="$1" dir spec common
  [[ "$self" == */* ]] || self="./$self"
  # `pwd -P` through the link gives the tree's own hooks/ directory, so `..`
  # names its sibling dist/ rather than the consumer's .claude/ (node folds
  # `..` into the path textually, before it would ever follow the link).
  dir="$(cd "${self%/*}" && pwd -P)" || dir=""
  if [[ -n "$dir" && -f "$dir/../dist/$2" ]]; then
    printf '%s' "$dir/../dist/$2"
    return 0
  fi
  spec="${SQUAD_RUNTIME:-$(squad_mcp_field "$1" SQUAD_RUNTIME)}"
  if [[ -n "$spec" ]]; then
    [[ "$spec" == */* ]] || spec="./$spec"
    spec="${spec%/*}/$2"
    if [[ "$spec" == /* ]]; then
      [[ -f "$spec" ]] && { printf '%s' "$spec"; return 0; }
    else
      if [[ -f "$root/.git" ]]; then
        common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || common=""
        [[ -n "$common" && "${common##*/}" == ".git" && -d "${common%/*}" ]] &&
          root="${common%/*}"
      fi
      [[ "$root" != "$1" && -f "$root/$spec" ]] && { printf '%s' "$root/$spec"; return 0; }
      [[ -f "$1/$spec" ]] && { printf '%s' "$1/$spec"; return 0; }
    fi
  fi
  spec="${SQUAD_HOME:-${HOME:-}/.local/share/squad}/current/dist/$2"
  [[ -f "$spec" ]] && printf '%s' "$spec"
  return 0
}

SQUAD_CONSUMER="$(squad_consumer_root)"
: "${SQUAD_PERSONA:=$(squad_mcp_field "$SQUAD_CONSUMER" SQUAD_PERSONA)}"
export SQUAD_PERSONA
SQUAD_REENTRY_JS="$(squad_hook_js "$SQUAD_CONSUMER" reentry-hook.js)"

if [[ -z "$SQUAD_REENTRY_JS" ]]; then
  # squad's build is missing (e.g. node_modules wiped, dist/ never built) —
  # fail open rather than blocking every stop attempt on a broken hook.
  exit 0
fi

node "$SQUAD_REENTRY_JS"
exit 0
