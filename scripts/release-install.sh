#!/usr/bin/env bash
# Install a built release of this checkout to a fixed location agents run from,
# so cleanups, edits and branch checkouts of the dev clone cannot break squad's
# MCP (#168). Layout under ${SQUAD_HOME:-~/.local/share/squad}:
#   <version>/   the packed release with production dependencies
#   current      symlink to the active <version>, swapped atomically
# and ${SQUAD_BIN_DIR:-~/.local/bin}/squad -> current/dist/index.js.
# Install into repos from the stable path: <SQUAD_HOME>/current/install.sh <repo>
# scripts/host-install.sh sources this file for build_stage and swap_link alone:
# the per-user install below runs only when this file is executed.
set -euo pipefail
CLONE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(tr -d '[:space:]' <"$CLONE/VERSION")"
[ -n "$VERSION" ] || { echo "VERSION is empty" >&2; exit 1; }

# Atomically repoint a symlink: rename $1 over $2 without descending into $2 when
# it is a symlink to a directory. GNU mv spells that -T; BSD/macOS mv has no -T
# and uses -h (#195). Without this, set -e aborts mid-swap on macOS.
swap_link() {
  if mv --version 2>/dev/null | grep -q GNU; then mv -Tf "$1" "$2"; else mv -fh "$1" "$2"; fi
}
# Pack the built checkout and install its production dependencies into $1, so
# both install layouts (the per-user one below and the linked mode's link root)
# start from the same tree. $2 holds the pack scratch directory.
build_stage() {
  local stage="$1" pack_dir="$2"
  cd "$CLONE"
  [ -d node_modules ] || { echo "run CI=true pnpm install --frozen-lockfile in $CLONE first" >&2; exit 1; }
  pnpm build
  pnpm pack --pack-destination "$pack_dir" >/dev/null
  local tarball
  tarball="$(ls "$pack_dir"/*.tgz)"
  mkdir -p "$stage"
  tar -xzf "$tarball" -C "$stage" --strip-components=1
  # A release dir has no .git; record the source commit so the installer can
  # write it to install-metadata.json. Omit the file if HEAD can't be resolved.
  if commit="$(git -C "$CLONE" rev-parse --short HEAD 2>/dev/null)" && [ -n "$commit" ]; then
    printf '%s\n' "$commit" >"$stage/COMMIT"
  fi
  cp "$CLONE/pnpm-lock.yaml" "$stage/"
  (cd "$stage" && CI=true pnpm install --prod --frozen-lockfile)
}

[[ "${BASH_SOURCE[0]}" != "$0" ]] && return 0

ROOT="${SQUAD_HOME:-$HOME/.local/share/squad}"
BIN_DIR="${SQUAD_BIN_DIR:-$HOME/.local/bin}"
work="$(mktemp -d)"
stage="$ROOT/.stage-$VERSION-$$"
cleanup() { rm -rf -- "$work" "$stage"; }
trap cleanup EXIT

build_stage "$stage" "$work"
mkdir -p "$ROOT" "$BIN_DIR"

# Move the version dir into place, then repoint the symlinks via rename (atomic).
# A previous install of the same version is replaced; other versions are kept.
if [ -d "$ROOT/$VERSION" ]; then mv "$ROOT/$VERSION" "$ROOT/.old-$VERSION-$$"; fi
mv "$stage" "$ROOT/$VERSION"
rm -rf -- "$ROOT/.old-$VERSION-$$"
chmod +x "$ROOT/$VERSION/dist/index.js" "$ROOT/$VERSION/install.sh" "$ROOT/$VERSION/uninstall.sh"
ln -sfn "$VERSION" "$ROOT/.current.$$"
swap_link "$ROOT/.current.$$" "$ROOT/current"
ln -sfn "$ROOT/current/dist/index.js" "$BIN_DIR/.squad.$$"
swap_link "$BIN_DIR/.squad.$$" "$BIN_DIR/squad"

echo "squad $VERSION installed at $ROOT/$VERSION (current -> $VERSION)"
echo "install into a repo with: $ROOT/current/install.sh <repo>"
