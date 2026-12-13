import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalRoomDir, roomDirForPath } from "./db.js";

/**
 * Optional per-room cross-room routing policy (#144), read from
 * `<room>/routing.json` (the room's `.squad` directory, next to squad.db):
 *
 *   {
 *     "accept_from": ["../repo-a", "/abs/path/to/repo-b"],
 *     "reply_to":    ["../repo-a"]
 *   }
 *
 * - `accept_from`: rooms allowed to `squad send --room` *into* this room.
 * - `reply_to`: rooms this room may deliver explicit replies *to*.
 *
 * An absent file or an absent key leaves that direction unrestricted, which
 * is exactly the behavior before policies existed. An explicitly empty list
 * denies that direction entirely. Each entry is a path naming a room the way
 * `squad send --room` does (a repo checkout, any directory inside it, a linked
 * worktree, or the `.squad` dir itself); relative entries resolve against the
 * repo root that holds this room. Entries and the rooms being checked are both
 * canonicalized (symlinks resolved, worktrees mapped to their primary clone),
 * so an alias cannot slip past a list.
 *
 * One key is opt-in instead (#437):
 *
 *   {
 *     "allow_context_reads_from": ["../repo-b"]
 *   }
 *
 * - `allow_context_reads_from`: rooms whose agents may *read* this room's
 *   history (`search`, `read --around`, `node show`, `query`) without sending
 *   anything into it. An absent file or key denies every reader: no room is
 *   readable from outside until its owner lists the rooms that may look.
 *
 * These are cooperative application policies enforced by squad itself, not an
 * operating-system access-control boundary: any process that can write the
 * other room's files can bypass them.
 */
export const ROUTING_POLICY_FILE = "routing.json";

export interface RoutingPolicy {
  /** Canonical rooms allowed to send in; null = unrestricted. */
  accept_from: string[] | null;
  /** Canonical rooms replies may be delivered to; null = unrestricted. */
  reply_to: string[] | null;
  /** Canonical rooms allowed to read this room's context; null = not opted in, so nobody. */
  allow_context_reads_from: string[] | null;
  /** Where the policy was read from, or null when the room has none. */
  file: string | null;
}

const POLICY_KEYS = ["accept_from", "reply_to", "allow_context_reads_from"] as const;
const POLICY_SHAPE =
  '{"accept_from": ["<repo-path>", ...], "reply_to": ["<repo-path>", ...], ' +
  '"allow_context_reads_from": ["<repo-path>", ...]} (any key may be omitted)';

/** The canonical room an allowlist entry names. */
function canonicalEntry(entry: string, policyRoot: string): string {
  const abs = resolve(policyRoot, entry.trim());
  return roomDirForPath(abs) ?? canonicalRoomDir(abs);
}

/**
 * Load and validate a room's routing policy. Throws an actionable error for a
 * malformed file rather than guessing: a policy someone wrote to restrict a
 * room must never be silently treated as "no policy". If the room directory
 * is stored outside its repo, pass the repo root to resolve relative entries.
 */
export function loadRoutingPolicy(
  roomDir: string,
  policyRoot = basename(roomDir) === ".squad" ? dirname(roomDir) : roomDir,
): RoutingPolicy {
  const file = join(roomDir, ROUTING_POLICY_FILE);
  if (!existsSync(file))
    return { accept_from: null, reply_to: null, allow_context_reads_from: null, file: null };
  const fail = (why: string): never => {
    throw new Error(`invalid routing policy at ${file}: ${why}. Expected ${POLICY_SHAPE}.`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    fail(`not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("the top level must be a JSON object");
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!(POLICY_KEYS as readonly string[]).includes(key)) fail(`unknown key "${key}"`);
  const list = (key: (typeof POLICY_KEYS)[number]): string[] | null => {
    const value = record[key];
    if (value === undefined) return null;
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim()))
      fail(`"${key}" must be an array of non-empty path strings`);
    return (value as string[]).map((entry) => canonicalEntry(entry, policyRoot));
  };
  return {
    accept_from: list("accept_from"),
    reply_to: list("reply_to"),
    allow_context_reads_from: list("allow_context_reads_from"),
    file,
  };
}

/** Refuse a cross-room send from `sourceRoom` that `destRoom`'s policy does not accept. */
export function assertInboundAllowed(destRoom: string, sourceRoom: string): void {
  const policy = loadRoutingPolicy(destRoom);
  if (policy.accept_from === null) return;
  const source = canonicalRoomDir(sourceRoom);
  if (!policy.accept_from.includes(source))
    throw new Error(
      `the room at ${destRoom} does not accept cross-room messages from ${source} ` +
        `(routing policy ${policy.file}: "accept_from"${policy.accept_from.length ? "" : " is empty"}); nothing was sent`,
    );
}

/** Refuse delivering a reply from `replyingRoom` to `destRoom` that the replying room's policy does not allow. */
export function assertReplyAllowed(replyingRoom: string, destRoom: string): void {
  const policy = loadRoutingPolicy(replyingRoom);
  if (policy.reply_to === null) return;
  const dest = canonicalRoomDir(destRoom);
  if (!policy.reply_to.includes(dest))
    throw new Error(
      `this room's routing policy (${policy.file}: "reply_to"${policy.reply_to.length ? "" : " is empty"}) ` +
        `does not allow delivering replies to ${dest}`,
    );
}

/**
 * Refuse a read of `targetRoom` by an agent in `callerRoom` unless the target's
 * policy opted that caller in (#437). Unlike the two send directions, an
 * absent key denies: a room stays unreadable from outside until its owner
 * lists who may look.
 */
export function assertContextReadAllowed(targetRoom: string, callerRoom: string, repoRoot?: string): void {
  const policy = loadRoutingPolicy(targetRoom, repoRoot);
  const caller = canonicalRoomDir(callerRoom);
  const list = policy.allow_context_reads_from;
  if (list?.includes(caller)) return;

  // A room stored inside another checkout can resolve to that checkout's
  // room when the storage path is used as an allowlist entry.
  let entry: string | undefined;
  try {
    if (canonicalEntry(caller, targetRoom) === caller) entry = JSON.stringify(caller);
  } catch {
    // An unresolvable path cannot be suggested as an entry.
  }
  const readerPath = entry ?? "the requesting room's checkout path";
  const file = join(targetRoom, ROUTING_POLICY_FILE);
  const newPolicy = entry
    ? `{"allow_context_reads_from": [${entry}]}`
    : `an "allow_context_reads_from" list containing ${readerPath}`;
  const why =
    policy.file === null
      ? `: it has no ${ROUTING_POLICY_FILE}. To opt in, create ${file} with ${newPolicy}`
      : list === null
        ? ` (routing policy ${policy.file}: "allow_context_reads_from" is not set). To opt in, add ${readerPath} to that list`
        : ` (routing policy ${policy.file}: "allow_context_reads_from"${list.length ? "" : " is empty"}); add ${readerPath} to it to opt in`;
  throw new Error(`the room at ${targetRoom} does not allow context reads from ${caller}${why}; nothing was read`);
}

/**
 * A short display label for a room -- the name of the repo directory holding
 * its `.squad` (or the directory itself for a custom SQUAD_DIR). Used to
 * qualify routed senders as `<persona>@<label>`, which also keeps a routed
 * sender from ever matching a local persona (whose names cannot contain '@'),
 * so self-suppression in check() never hides a routed message.
 */
export function roomLabel(roomDir: string): string {
  const base = basename(roomDir);
  const label = base === ".squad" ? basename(dirname(roomDir)) : base;
  return (label || "room").replace(/\s+/g, "-");
}
