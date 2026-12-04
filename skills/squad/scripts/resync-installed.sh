#!/usr/bin/env bash
# resync-installed.sh — read-only resync check for linked Squad consumers
# (INSTALLER-CONTRACT.md L7; #360).
#
# Reached through the linked skill directory (`.claude/skills/squad/scripts/`
# or `.agents/skills/squad/scripts/`). Never resolves the consumer from its
# own location (under a link, BASH_SOURCE resolves into the shared version
# tree). Reads the consumer's tracked `.claude/squad-install-metadata.json`
# and compares its `layout_version` with the channel's top-level
# `layout_version`.
#
# Exit codes:
#   0  linked: nothing to refresh (layout_version matches)
#   2  layout_version differs (names both values and the install.sh --link command)
#   1  not a linked consumer, malformed metadata, or missing channel
# Never writes to the consumer or the link root.
set -euo pipefail

usage() {
  cat <<'EOF'
usage: resync-installed.sh [consumer-repo]
Read-only layout check for a linked Squad consumer (L7).
Exits 0 when layout_version matches the channel, 2 when it differs.
EOF
}

target=""
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    -*) echo "resync-installed: unknown option: $arg" >&2; exit 1 ;;
    *)
      if [[ -n "$target" ]]; then
        echo "resync-installed: only one consumer path is accepted" >&2
        exit 1
      fi
      target="$arg"
      ;;
  esac
done

# Find the consumer from the argument, CLAUDE_PROJECT_DIR, or PWD — never from
# BASH_SOURCE[0], which under a symlink resolves into the shared link root.
find_consumer() {
  local start="${1:-${CLAUDE_PROJECT_DIR:-$PWD}}" dir parent
  if [[ ! -d "$start" ]]; then
    echo "resync-installed: consumer directory not found: $start" >&2
    return 1
  fi
  dir="$(cd "$start" && pwd -P)"
  local cur="$dir"
  until [[ -f "$cur/.claude/squad-install-metadata.json" || -e "$cur/.git" || "$cur" == "/" ]]; do
    parent="${cur%/*}"
    cur="${parent:-/}"
  done
  if [[ -f "$cur/.claude/squad-install-metadata.json" || -e "$cur/.git" ]]; then
    printf '%s' "$cur"
  else
    printf '%s' "$dir"
  fi
}

consumer="$(find_consumer "$target")"
meta_file="$consumer/.claude/squad-install-metadata.json"
if [[ ! -f "$meta_file" ]]; then
  echo "resync-installed: no linked Squad metadata at $meta_file" >&2
  exit 1
fi

read_meta() {
  node -e '
    const fs = require("node:fs");
    const meta = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (!meta || typeof meta !== "object" || meta.mode !== "linked") {
      console.error("resync-installed: metadata is not a linked install:", process.argv[1]);
      process.exit(1);
    }
    if (
      typeof meta.link_root !== "string" || !meta.link_root ||
      typeof meta.channel !== "string" || !meta.channel ||
      !Number.isInteger(meta.layout_version)
    ) {
      console.error("resync-installed: malformed linked metadata:", process.argv[1]);
      process.exit(1);
    }
    process.stdout.write([meta.link_root, meta.channel, String(meta.layout_version)].join("\0") + "\0");
  ' "$meta_file"
}

meta_fields=()
while IFS= read -r -d '' field; do
  meta_fields+=("$field")
done < <(read_meta)

link_root="${meta_fields[0]:-}"
channel="${meta_fields[1]:-}"
consumer_layout="${meta_fields[2]:-}"
channel_root="$link_root/squad/$channel"
channel_layout_file="$channel_root/layout_version"

if [[ ! -f "$channel_layout_file" ]]; then
  printf 'resync-installed: linked channel missing at %s (link root %s); restore it with: install.sh --host --root %q --channel %q\n' \
    "$channel_root" "$link_root" "$link_root" "$channel" >&2
  exit 1
fi

channel_layout="$(tr -d '[:space:]' < "$channel_layout_file")"
if [[ ! "$channel_layout" =~ ^[0-9]+$ ]]; then
  echo "resync-installed: invalid channel layout_version at $channel_layout_file: $channel_layout" >&2
  exit 1
fi

if [[ "$consumer_layout" == "$channel_layout" ]]; then
  echo "linked: nothing to refresh"
  exit 0
fi

printf 'linked: layout_version differs (consumer has %s, channel %s at %s has %s); re-link with: install.sh --link=%q --root %q %q\n' \
  "$consumer_layout" "$channel" "$channel_root" "$channel_layout" "$channel" "$link_root" "$consumer" >&2
exit 2
