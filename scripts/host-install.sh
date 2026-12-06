#!/usr/bin/env bash
# Linked install mode, host side (INSTALLER-CONTRACT.md L1, L2; #357): one
# immutable version tree per release under a link root that sits at the same
# absolute path on every machine, so consumer repos can commit symlinks into it.
#   <root>/squad/versions/<version>/   the packed release with production dependencies
#   <root>/squad/<channel>             symlink to versions/<version>, swapped atomically
# install.sh --host delegates here; nothing is installed into a consumer.
#   scripts/host-install.sh [--root <dir>] [--channel <name>] [--dry-run]
#       install this checkout's VERSION; --channel also points that channel at it
#   scripts/host-install.sh --activate <version> --channel <name> [--dry-run]
#       repoint a channel; activating the previous version is the rollback
#   scripts/host-install.sh --list
#       print each installed version and the channels pointing at it
#   scripts/host-install.sh --prune [<version>...] [--dry-run]
#       remove version trees no channel points at
# The link root is never created with sudo: that is a one-time step for whoever
# administers the machine, and the exact command is printed when the root is
# missing or unwritable.
set -euo pipefail

# The set of links a consumer commits (L3); bumped only when that set changes.
LAYOUT_VERSION=1
# The contract's default; --root overrides it.
DEFAULT_ROOT=/opt/2amlogic
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-install.sh"

TOOL_NAME=squad
ROOT="$DEFAULT_ROOT"
CHANNEL=""
ACTIVATE=""
LIST=false
PRUNE=false
DRY=false
named=""

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
fail() { echo "host-install: $*" >&2; exit 1; }
usage_error() { echo "host-install: $*" >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --root|--channel|--activate)
      [ $# -ge 2 ] && [ -n "$2" ] || usage_error "$1 requires a value"
      case "$1" in
        --root) ROOT="$2" ;;
        --channel) CHANNEL="$2" ;;
        --activate) ACTIVATE="$2" ;;
      esac
      shift 2 ;;
    --list) LIST=true; shift ;;
    --prune) PRUNE=true; shift ;;
    --dry-run) DRY=true; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "host-install: unknown option: $1" >&2; exit 2 ;;
    *) named="${named}$1"$'\n'; shift ;;
  esac
done

[[ "$ROOT" == /* ]] || usage_error "--root must be an absolute path: $ROOT"
[ -z "$named" ] || $PRUNE || usage_error "version arguments go with --prune"
if $LIST && $PRUNE; then usage_error "--list and --prune are separate actions"; fi
if $LIST || $PRUNE; then
  [ -z "$CHANNEL" ] && [ -z "$ACTIVATE" ] || usage_error "--channel and --activate are not --list or --prune options"
else
  [ -n "$CHANNEL" ] || [ -z "$ACTIVATE" ] || usage_error "--activate requires --channel"
fi

TOOL="$ROOT/$TOOL_NAME"
VERSIONS="$TOOL/versions"
TREE="$VERSIONS/$VERSION"
work=""
placed=""
link=""
# Only the install builds; list, activate, prune and every dry run write nothing.
cleanup() {
  [ -z "$work" ] || rm -rf -- "$work"
  [ -z "$placed" ] || rm -rf -- "$placed"
  return 0
}
trap 'cleanup; [ -z "$link" ] || rm -f -- "$link"' EXIT

# A channel or a version names one entry under <root>/squad, never a path.
valid_name() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] && [ "$1" != versions ] || usage_error "invalid channel or version name: $1"
}

# The channels whose symlink resolves to versions/$1, comma-separated.
channels_for() {
  local entry out=""
  for entry in "$TOOL"/*; do
    [ -L "$entry" ] || continue
    [ "$(readlink "$entry")" = "versions/$1" ] && out="${out:+$out, }$(basename "$entry")"
  done
  printf '%s\n' "$out"
}

# Every version tree under the root, oldest version first.
installed_versions() {
  find "$VERSIONS" -mindepth 1 -maxdepth 1 -type d | sed 's|.*/||' | sort -V
}

# The install writes under <root>/squad; whichever of it and the root exists
# is where, so an administrator must have made that one writable.
ensure_writable() {
  local dir="$TOOL" state
  [ -d "$dir" ] || dir="$ROOT"
  [ -d "$dir" ] && [ -w "$dir" ] && [ -x "$dir" ] && return 0
  if [ -d "$dir" ]; then state="is not writable by $(id -un)"; else state="is missing"; fi
  printf 'host-install: link root %s %s; an administrator can prepare it with:\n' "$dir" "$state" >&2
  printf '  sudo mkdir -p %q && sudo chown %q %q && sudo chmod u+rwx %q\n' "$dir" "$(id -un)" "$dir" "$dir" >&2
  return 1
}

# Lock the existing directory without changing its contents or timestamps. Perl's
# flock works on Linux and macOS. The shell keeps the descriptor (and lock) until exit.
lock_versions() {
  exec 9<"$VERSIONS"
  perl -MFcntl=:flock -e '
    flock(STDIN, $ARGV[0] eq "exclusive" ? LOCK_EX : LOCK_SH) or die "lock $ARGV[1]: $!\n";
  ' "$1" "$VERSIONS" <&9
}

# Repoint the channel through a new symlink renamed over the old one: a reader
# never sees a moment without one, and the old tree stays in place to roll back to.
point_channel() {
  if [ -e "$TOOL/$CHANNEL" ] && [ ! -L "$TOOL/$CHANNEL" ]; then
    fail "$TOOL/$CHANNEL exists and is not a symlink"
  fi
  link="$TOOL/.$CHANNEL.$$"
  ln -s "versions/$1" "$link"
  swap_link "$link" "$TOOL/$CHANNEL"
}

if $LIST; then
  if [ ! -d "$VERSIONS" ]; then echo "no versions installed under $VERSIONS"; exit 0; fi
  while IFS= read -r v; do
    channels="$(channels_for "$v")"
    if [ -n "$channels" ]; then printf '%s  %s\n' "$v" "$channels"; else printf '%s\n' "$v"; fi
  done < <(installed_versions)
  for entry in "$TOOL"/*; do
    [ -L "$entry" ] || continue
    [ -e "$entry" ] || printf '%s -> %s (dangling)\n' "$(basename "$entry")" "$(readlink "$entry")"
  done
  exit 0
fi

[ -n "$CHANNEL" ] && valid_name "$CHANNEL"
[ -n "$ACTIVATE" ] && valid_name "$ACTIVATE"
if $PRUNE || [ -n "$ACTIVATE" ]; then
  # Only the installer creates the versions directory. Its absence is an empty store.
  if [ ! -d "$VERSIONS" ]; then
    while IFS= read -r requested; do
      [ -n "$requested" ] || continue
      valid_name "$requested"
      fail "versions/$requested is not installed under $VERSIONS"
    done <<<"${ACTIVATE:-$named}"
    echo "no versions installed under $VERSIONS"
    exit 0
  fi
  if ! $DRY; then
    if $PRUNE; then lock_versions exclusive; else lock_versions shared; fi
  fi
fi

if $PRUNE; then
  if [ -n "$named" ]; then
    # Named trees are all or nothing: every one must exist and be unreferenced.
    while IFS= read -r v; do
      [ -n "$v" ] || continue
      valid_name "$v"
      [ -d "$VERSIONS/$v" ] || fail "versions/$v is not installed under $VERSIONS"
      channels="$(channels_for "$v")"
      [ -z "$channels" ] || fail "refusing to remove versions/$v: pointed at by $channels"
    done <<<"$named"
  fi
  $DRY || ensure_writable
  candidates="$named"
  [ -n "$named" ] || candidates="$(installed_versions)"
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    if [ -z "$named" ] && [ -n "$(channels_for "$v")" ]; then
      printf 'kept versions/%s (%s)\n' "$v" "$(channels_for "$v")"
    elif $DRY; then printf 'dry-run: would remove versions/%s\n' "$v"
    else rm -rf -- "$VERSIONS/$v"; printf 'removed versions/%s\n' "$v"
    fi
  done <<<"$candidates"
  exit 0
fi

if [ -n "$ACTIVATE" ]; then
  [ -d "$VERSIONS/$ACTIVATE" ] || fail "versions/$ACTIVATE is not installed under $VERSIONS"
  if $DRY; then
    echo "dry-run: would point $CHANNEL -> versions/$ACTIVATE"
    echo "dry-run: no files changed"
    exit 0
  fi
  ensure_writable
  point_channel "$ACTIVATE"
  echo "$CHANNEL -> versions/$ACTIVATE"
  exit 0
fi

if $DRY; then
  echo "dry-run: would install $TREE from $CLONE"
  if [ -e "$TREE" ]; then echo "dry-run: $TREE exists; would verify it byte-identical"; fi
  [ -z "$CHANNEL" ] || echo "dry-run: would point $CHANNEL -> versions/$VERSION"
  echo "dry-run: no files changed"
  exit 0
fi
ensure_writable
mkdir -p "$VERSIONS"
work="$(mktemp -d)"
stage="$work/stage"
build_stage "$stage" "$work"
# pnpm's own record of this install carries a timestamp and this machine's store
# path; a frozen tree is never installed into again, and without the record two
# builds of one version are byte-identical.
rm -f "$stage/node_modules/.modules.yaml" "$stage"/node_modules/.pnpm-workspace-state-*.json
# pnpm's generated .bin shims are install-time artifacts, not part of the release
# (the runtime starts from dist/index.js); two builds of one version need not
# produce identical shims, and an immutable tree is compared byte for byte.
find "$stage/node_modules" -type d -name .bin -prune -exec rm -rf -- {} +
# The pack drops the exec bits the per-user install restores the same way.
chmod +x "$stage/dist/index.js" "$stage/install.sh" "$stage/uninstall.sh"
[ -f "$stage/skills/squad/scripts/resync-installed.sh" ] && chmod +x "$stage/skills/squad/scripts/resync-installed.sh"
printf '%s\n' "$LAYOUT_VERSION" >"$stage/layout_version"

# A prune must wait from the first destination check through channel publication.
lock_versions shared
if [ ! -e "$TREE" ]; then
  # Bring the complete stage onto the destination filesystem before publishing.
  placed="$(mktemp -d "$TOOL/.stage-$VERSION-XXXXXXXX")"
  mv "$stage" "$placed/"
  stage="$placed/stage"
  # rename(2) never descends into its destination. If another installer has
  # already published its nonempty tree, our stage survives for verification.
  node -e '
    const { renameSync } = require("node:fs");
    try {
      renameSync(process.argv[1], process.argv[2]);
    } catch (error) {
      if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    }
  ' "$stage" "$TREE"
fi

if [ -d "$stage" ]; then
  # A version tree is immutable: a session may be executing from it.
  if ! differences="$(diff -rq "$stage" "$TREE")"; then
    fail "$TREE already exists with different content; a version tree is immutable, so bump VERSION to install a changed build
$differences"
  fi
  echo "squad $VERSION unchanged at $TREE"
else
  echo "squad $VERSION installed at $TREE"
fi
if [ -n "$CHANNEL" ]; then
  point_channel "$VERSION"
  echo "$CHANNEL -> versions/$VERSION"
fi
