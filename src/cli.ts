import {
  antigravityConversationId,
  identityFromEnv,
  isReservedPersona,
  lookupReservedPersona,
  reservedPersonaReason,
  reserveAutomaticPersona,
  type AgentIdentity,
} from "./identity.js";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalRoomDir, dbPath, downgradeRoomToV13, findRepoRoot, openDb, openDbReadOnly, openExistingRoom, squadDir,
} from "./db.js";
import { assertInboundAllowed } from "./routing.js";
import { EXTERNAL_ROOM_NOTE, readExternalRoom, resolveContextRoom, type ExternalRoom } from "./room-read.js";
import { replyGapWarning, runtimeSetupLines } from "./runtime-setup.js";
import {
  Squad,
  DEFAULT_READ_CONTEXT,
  MAX_READ_CONTEXT,
  receiveCrossRoomRequest,
  CARD_TERMINAL_PHASES,
  REVIEW_PRIORITIES,
  REVIEW_STATUSES,
  shortSessionId,
  type CardPhase,
  type CardUpdateFields,
  type EvidenceType,
  type Message,
  type ReadContextResult,
  type ReviewPriority,
  type ReviewStatus,
} from "./core.js";
import { existsSync, statSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkMcpInstall, configuredEntries } from "./mcp-install.js";
import { formatRoomDoctorReport } from "./room-doctor.js";
import { WAKE_HANDLE_USAGE, runWakeHandle } from "./wake-handles.js";
import { parseWakerArgs, runWakerCommand } from "./waker.js";
import { HEAL_USAGE, formatHealReport, healRooms, parseHealArgs } from "./room-heal.js";
import { formatPruneReport, parseDuration, relayFloorTargets, retentionMs } from "./retention.js";
import { formatHandoff, MAX_HANDOFF_ARTIFACTS, parseHandoff, type ParsedHandoff } from "./handoff.js";
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  SEARCH_KINDS,
  SEARCH_USAGE,
  formatSearchResult,
  searchRoom,
  toFtsQuery,
  type SearchKind,
} from "./search.js";
import {
  DEFAULT_QUERY_BYTES,
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_BYTES,
  MAX_QUERY_LIMIT,
  MIN_QUERY_BYTES,
  QUERY_USAGE,
  formatQueryResult,
  queryRoomAt,
  validateReadOnlySelect,
} from "./query.js";
import { WAIT_USAGE, formatWait, runWait } from "./wait.js";
import { PROMPT_USAGE, buildRoomPrompt, parsePromptArgs, shellPath } from "./prompt.js";
import {
  forgetRelayTarget,
  isSafehouseConfig,
  opportunisticSafehouseSync,
  relayConfigsFromEnv,
  registerRelayTargets,
  relayKnownTargets,
  relayOnce,
  relayStatus,
  skipRelayMessage,
  type RelayResult,
  type RelayTargetConfig,
  type RelayTargetStatus,
} from "./relay.js";
import {
  archiveNodeRevisions,
  blobConfigFromEnv,
  getBlob,
  loadArtifact,
  putBlob,
  requireBlobTarget,
  withArchived,
  withOffload,
} from "./blobs.js";
import { revisionStorage } from "./nodes.js";

const REVIEW_OPEN_USAGE =
  "usage: squad review open --to <persona> [--priority low|normal|high|urgent] " +
  "[--refs <r1,r2,...>] [--expires-in <minutes>] <body...>  (alias: request)";

const REVIEW_LIST_USAGE =
  "usage: squad review list [--to <persona>] [--from <persona>] [--status <s>] [--all]";

/**
 * `squad card edit` flag -> `CardUpdateFields` key. Deliberately has no
 * `--phase`/`--status`/`--history` entry: an unrecognized flag is rejected
 * (see the `card edit` branch below), so phase/status/history can never be
 * changed through this path — only `squad card transition` moves phase.
 */
const CARD_EDIT_FLAGS: Record<string, keyof CardUpdateFields> = {
  "--title": "title",
  "--question": "question",
  "--claim-kind": "claim_kind",
  "--origin-method": "origin_method",
  "--origin-contributors": "origin_contributors",
  "--changed-assumptions": "changed_assumptions",
  "--proposed-mechanism": "proposed_mechanism",
  "--math-model": "math_model",
  "--standard-prediction": "standard_prediction",
  "--discriminating-prediction": "discriminating_prediction",
  "--decisive-falsifier": "decisive_falsifier",
  "--cheapest-test": "cheapest_test",
  "--prior-art-status": "prior_art_status",
  "--confidence": "confidence",
  "--novelty": "novelty",
  "--attempts": "attempts",
  "--attacks": "attacks",
  "--insights": "insights",
  "--post-mortems": "post_mortems",
};

/** `card edit` fields that take a comma-separated list rather than free text. */
const CARD_EDIT_LIST_FIELDS = new Set<keyof CardUpdateFields>([
  "origin_contributors",
  "changed_assumptions",
  "attempts",
  "attacks",
  "insights",
  "post_mortems",
]);

/** `card edit` fields that take a number rather than free text. */
const CARD_EDIT_NUMBER_FIELDS = new Set<keyof CardUpdateFields>(["confidence", "novelty"]);

const CARD_EDIT_USAGE =
  "usage: squad card edit <id> --field value [--field value ...] " +
  `(fields: ${Object.keys(CARD_EDIT_FLAGS).join(", ")})`;

/**
 * One-line usage for every documented top-level command, keyed by command
 * name. Two jobs, deliberately shared so they cannot drift apart:
 *
 *  1. `squad <cmd> --help` / `squad <cmd> -h` prints the matching line and
 *     exits 0 *before* the database, the persona, or any side effect is
 *     touched (#119). Every free-form command used to swallow `--help` as
 *     content instead -- `squad send --help` posted a chat message whose body
 *     was "--help" (attributed to `human`), `squad claim --help` claimed a
 *     path named "--help", `squad export --help` wrote a file called
 *     "--help", and `squad clear --help` wiped the whole room.
 *  2. The same string is what the command's own argument validation throws on
 *     bad input, so the usage a human reads from `--help` is exactly the usage
 *     they get told off with.
 *
 * `relay`, `waker` and `codex-reentry` are absent on purpose: both parse `--help`
 * themselves (their own supervisors/parsers own the text). So is the
 * deliberately undocumented `nuke`.
 */
const SUB_USAGE: Record<string, string> = {
  "goals add": "usage: squad goals add <text...>",
  "blob put":
    "usage: squad blob put <path>  (upload a file of at most 10 MiB to this room's " +
    "safehouse room; prints the SHA-256 to reference it by)",
  "blob get":
    "usage: squad blob get <sha256>  (fetch a stored blob into a private temporary directory; prints its path)",
  "card create":
    "usage: squad card create [--title <text>] [--claim-kind empirical|formal] <question...>",
  "card evidence": "usage: squad card evidence <id> <type> <provenance> [body... | --file <path>]",
  "card transition": "usage: squad card transition <id> <phase> [note...]",
  "diverge open":
    "usage: squad diverge open [--card <id>] [--expect <p1,p2,...>] <topic...>",
  "diverge submit": "usage: squad diverge submit <round_id> <text...>",
  "review open": REVIEW_OPEN_USAGE,
  "review request": REVIEW_OPEN_USAGE,
  "review resolve": "usage: squad review resolve <id> [note...]",
  "review cancel": "usage: squad review cancel <id> [reason...]",
  "node create": "usage: squad node create --json '<fields>'",
  "node revision": "usage: squad node revision <id> <revision>",
  "node compact": "usage: squad node compact",
  "send --handoff":
    "usage: squad send --handoff [--title <text>] [--artifact <path>]... [--attach <path>]... <text...>",
  "send --reply": "usage: squad send --reply <message-id> <text...>",
  "send --retry": "usage: squad send --retry <delivery-id>",
};

export function parseHandoffSendArgs(args: string[]): {
  title: string | null;
  artifacts: string[];
  /** Files to attach; present only when `--attach` was given. */
  attach?: string[];
  body: string;
} {
  const usage = SUB_USAGE["send --handoff"]!;
  if (args[0] !== "--handoff") throw new Error(usage);
  let title: string | null = null;
  const artifacts: string[] = [];
  const attach: string[] = [];
  let i = 1;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("--")) break;
    if (a === "--title" || a.startsWith("--title=")) {
      if (title !== null) throw new Error(`${usage} (--title may only be given once)`);
      const raw = a === "--title" ? args[++i] : a.slice("--title=".length);
      if (raw === undefined || !raw.trim()) throw new Error(`${usage} (--title needs a value)`);
      title = raw.trim();
      i++;
    } else if (a === "--artifact" || a.startsWith("--artifact=")) {
      const raw = a === "--artifact" ? args[++i] : a.slice("--artifact=".length);
      if (raw === undefined || !raw.trim()) throw new Error(`${usage} (--artifact needs a value)`);
      artifacts.push(raw.trim());
      i++;
    } else if (a === "--attach" || a.startsWith("--attach=")) {
      const raw = a === "--attach" ? args[++i] : a.slice("--attach=".length);
      if (raw === undefined || !raw.trim()) throw new Error(`${usage} (--attach needs a value)`);
      attach.push(raw);
      i++;
    } else {
      throw new Error(`${usage} (unrecognized flag '${a}')`);
    }
  }
  const body = args.slice(i).join(" ").trim();
  if (!body) throw new Error(usage);
  try {
    formatHandoff(body, {
      ...(title !== null ? { title } : {}),
      ...(artifacts.length ? { artifacts } : {}),
    });
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${usage}`);
  }
  if (attach.length > MAX_HANDOFF_ARTIFACTS)
    throw new Error(`handoff accepts at most ${MAX_HANDOFF_ARTIFACTS} attachments\n${usage}`);
  return { title, artifacts, ...(attach.length ? { attach } : {}), body };
}

const JOIN_USAGE =
  "usage: squad join --as <label> [--json]\n" +
  "  Shell-only agents: mint a unique persona '<label>-<4 hex>' (same rules as squad_join:\n" +
  "  SQUAD_PROVIDER prefixes the label, a trusted SQUAD_MODEL takes precedence), open a\n" +
  "  presence lease, print the room catch-up and the exact 'export SQUAD_PERSONA=... SQUAD_SESSION_ID=...'\n" +
  "  line to use for later squad send / read / wait calls. Refuses 'human', reserved names,\n" +
  "  an existing persona's exact name, and a shell that already has SQUAD_PERSONA set.";

/** `squad prune [--older-than <duration>] [--dry-run] [--include-handoffs] [--json]` (#404, #426). */
export function parsePruneArgs(args: string[]): {
  olderThanMs: number;
  dryRun: boolean;
  includeHandoffs: boolean;
  json: boolean;
} {
  let olderThanMs: number | null = null;
  let dryRun = false;
  let includeHandoffs = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--include-handoffs") includeHandoffs = true;
    else if (a === "--json") json = true;
    else if (a === "--older-than" && i + 1 < args.length) olderThanMs = parseDuration(args[++i]);
    else if (a.startsWith("--older-than=")) olderThanMs = parseDuration(a.slice("--older-than=".length));
    else throw new Error(COMMAND_USAGE.prune);
  }
  if (olderThanMs === null) {
    olderThanMs = retentionMs();
    if (olderThanMs === null)
      throw new Error("squad prune: SQUAD_RETENTION_DAYS=0 turns the window off; pass --older-than <duration>");
  }
  return { olderThanMs, dryRun, includeHandoffs, json };
}

/** Parse `squad read --around <id> [--context <k>] [--json]` flags (#418). */
export function parseReadAroundArgs(args: string[]): {
  id: number;
  context: number;
  json: boolean;
} {
  let id: number | null = null;
  let context: number | null = null;
  let json = false;
  const parseNonNegInt = (raw: string): number => {
    if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(COMMAND_USAGE.read);
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) throw new Error(COMMAND_USAGE.read);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") {
      json = true;
    } else if (a === "--around" || a.startsWith("--around=")) {
      if (id !== null) throw new Error(COMMAND_USAGE.read);
      const raw = a === "--around" ? args[++i] : a.slice("--around=".length);
      if (raw === undefined) throw new Error(COMMAND_USAGE.read);
      const parsed = parseNonNegInt(raw);
      if (parsed < 1) throw new Error(COMMAND_USAGE.read);
      id = parsed;
    } else if (a === "--context" || a.startsWith("--context=")) {
      if (context !== null) throw new Error(COMMAND_USAGE.read);
      const raw = a === "--context" ? args[++i] : a.slice("--context=".length);
      if (raw === undefined) throw new Error(COMMAND_USAGE.read);
      const parsed = parseNonNegInt(raw);
      if (parsed > MAX_READ_CONTEXT) throw new Error(COMMAND_USAGE.read);
      context = parsed;
    } else {
      throw new Error(COMMAND_USAGE.read);
    }
  }
  if (id === null) throw new Error(COMMAND_USAGE.read);
  return { id, context: context ?? DEFAULT_READ_CONTEXT, json };
}

function isReadAroundArgs(args: string[]): boolean {
  return args.some(
    (a) =>
      a === "--around" ||
      a.startsWith("--around=") ||
      a === "--context" ||
      a.startsWith("--context=") ||
      a === "--json",
  );
}

export interface ParsedSearchArgs {
  query: string;
  /** What `--kind` asked for, in canonical order; null is every kind. */
  kinds: SearchKind[] | null;
  sender: string | null;
  limit: number;
  json: boolean;
}

/** `squad search <query> [--kind chat,system,card] [--sender <persona>] [--limit N] [--json]` (#417). */
export function parseSearchArgs(args: string[]): ParsedSearchArgs {
  const words: string[] = [];
  let kinds: SearchKind[] | null = null;
  let sender: string | null = null;
  let limit: number | null = null;
  let json = false;
  // A flag's value is the word after it, and never another flag: `--sender
  // --json` is a missing value, not a sender called "--json".
  const value = (flag: string, i: number): string => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(SEARCH_USAGE);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--kind" || a.startsWith("--kind=")) {
      if (kinds !== null) throw new Error(SEARCH_USAGE);
      const raw = a === "--kind" ? value(a, i++) : a.slice("--kind=".length);
      const wanted = new Set<string>();
      for (const part of raw.split(",")) {
        const kind = part.trim();
        if (!(SEARCH_KINDS as readonly string[]).includes(kind))
          throw new Error(
            `squad search: unknown kind '${kind}' (choose from ${SEARCH_KINDS.join(", ")})\n${SEARCH_USAGE}`,
          );
        wanted.add(kind);
      }
      kinds = SEARCH_KINDS.filter((k) => wanted.has(k));
    } else if (a === "--sender" || a.startsWith("--sender=")) {
      if (sender !== null) throw new Error(SEARCH_USAGE);
      const raw = a === "--sender" ? value(a, i++) : a.slice("--sender=".length);
      if (!raw.trim()) throw new Error(SEARCH_USAGE);
      sender = raw.trim();
    } else if (a === "--limit" || a.startsWith("--limit=")) {
      if (limit !== null) throw new Error(SEARCH_USAGE);
      const raw = a === "--limit" ? value(a, i++) : a.slice("--limit=".length);
      if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_SEARCH_LIMIT)
        throw new Error(SEARCH_USAGE);
      limit = Number(raw);
    } else if (a.startsWith("--")) throw new Error(SEARCH_USAGE);
    else words.push(a);
  }
  const query = words.join(" ");
  // Refused here, before the room is opened: there is nothing to search for.
  toFtsQuery(query);
  return { query, kinds, sender, limit: limit ?? DEFAULT_SEARCH_LIMIT, json };
}

export interface ParsedQueryArgs {
  sql: string;
  limit: number;
  offset: number;
  maxBytes: number;
  json: boolean;
}

export function parseQueryArgs(args: string[]): ParsedQueryArgs {
  const parts: string[] = [];
  let limit: number | null = null;
  let offset: number | null = null;
  let maxBytes: number | null = null;
  let json = false;
  let afterSeparator = false;

  const parseNonNegInt = (raw: string | undefined): number => {
    if (raw === undefined || !/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(QUERY_USAGE);
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) throw new Error(QUERY_USAGE);
    return n;
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (afterSeparator) {
      parts.push(a);
      continue;
    }
    if (a === "--") {
      afterSeparator = true;
      continue;
    }
    if (a === "--json") {
      json = true;
    } else if (a === "--limit" || a.startsWith("--limit=")) {
      if (limit !== null) throw new Error(QUERY_USAGE);
      const raw = a === "--limit" ? args[++i] : a.slice("--limit=".length);
      const n = parseNonNegInt(raw);
      if (n < 1 || n > MAX_QUERY_LIMIT) {
        throw new Error(`squad query: --limit must be an integer from 1 to ${MAX_QUERY_LIMIT}\n${QUERY_USAGE}`);
      }
      limit = n;
    } else if (a === "--offset" || a.startsWith("--offset=")) {
      if (offset !== null) throw new Error(QUERY_USAGE);
      const raw = a === "--offset" ? args[++i] : a.slice("--offset=".length);
      offset = parseNonNegInt(raw);
    } else if (a === "--max-bytes" || a.startsWith("--max-bytes=")) {
      if (maxBytes !== null) throw new Error(QUERY_USAGE);
      const raw = a === "--max-bytes" ? args[++i] : a.slice("--max-bytes=".length);
      const n = parseNonNegInt(raw);
      if (n < MIN_QUERY_BYTES || n > MAX_QUERY_BYTES) {
        throw new Error(
          `squad query: --max-bytes must be an integer from ${MIN_QUERY_BYTES} to ${MAX_QUERY_BYTES}\n${QUERY_USAGE}`,
        );
      }
      maxBytes = n;
    } else if (/^(--[^\s]+|-[a-zA-Z][^\s]*)$/.test(a)) {
      throw new Error(QUERY_USAGE);
    } else {
      parts.push(a);
    }
  }

  const sql = parts.join(" ").trim();
  if (!sql) throw new Error(QUERY_USAGE);
  validateReadOnlySelect(sql);
  return {
    sql,
    limit: limit ?? DEFAULT_QUERY_LIMIT,
    offset: offset ?? 0,
    maxBytes: maxBytes ?? DEFAULT_QUERY_BYTES,
    json,
  };
}

/** Accept one nonblank positional argument. Uploads need the exact on-disk path. */
function singlePathArg(args: string[], usage: string, { preserveWhitespace = false } = {}): string {
  if (args.length !== 1) throw new Error(usage);
  const path = preserveWhitespace ? args[0] : args[0].trim();
  if (!path.trim() || path.startsWith("-")) throw new Error(usage);
  return path;
}

const COMMAND_USAGE: Record<string, string> = {
  bank: "usage: squad bank <attempt-id> [--build-timeout-ms N]",
  blob: "usage: squad blob put <path> | squad blob get <sha256>",
  card: "usage: squad card [create|list|show|transition|evidence|edit] ...",
  claim: "usage: squad claim <path> (exactly one path argument; quote paths containing spaces)",
  claims: "usage: squad claims (show advisory file claims -- who is working on what)",
  clear:
    "usage: squad clear (wipe messages, goals, claims, cursors, members, presence " +
    "sessions, divergence rounds/submissions, and review requests)",
  diverge: "usage: squad diverge [open|submit|status|close] ...",
  doctor: "usage: squad doctor [--room [--json]]",
  downgrade: "usage: squad downgrade --to 13 (disable offload first, requires v13-compatible room data)",
  export: "usage: squad export <path>",
  heal: HEAL_USAGE,
  join: JOIN_USAGE,
  "wake-handle": WAKE_HANDLE_USAGE,
  goals: "usage: squad goals [add <text...> | done <id> | reopen <id>]",
  import: "usage: squad import <path>",
  integration:
    "usage: squad integration show|check|set|unset|submit|attempt|attempts (see docs/integration.md)",
  leave: "usage: squad leave (end this persona's presence lease(s) and announce the departure)",
  node: "usage: squad node create|list|show|update|submit|claim|review|revision|compact; " +
    "squad node --room <repo-path> show <id> (read one node of another repo's room, read-only) (see squad help)",
  outline:
    "usage: squad outline render|status [path]|publish <request-key> [path] [--build-timeout-ms N]",
  path: "usage: squad path (print the database path)",
  prompt: PROMPT_USAGE,
  prune:
    "usage: squad prune [--older-than <duration>] [--dry-run] [--include-handoffs] [--json] (delete messages, expired " +
    "cross-room requests and stale claims older than the window, default SQUAD_RETENTION_DAYS; " +
    "duration like 3d, 36h, 2w; keeps kind='handoff' messages unless --include-handoffs is passed)",
  query: QUERY_USAGE,
  read:
    "usage: squad read [-n N | --unread] (show the last N messages, default 30; stateless -- or, with --unread, only other senders' messages since your last read, advancing the cursor) | " +
    "squad read --around <id> [--context <k>] [--json] (message <id> plus up to k stored messages on each side, default 2, max 100, in id order, including history older than the retention window; touches no cursor and no presence lease) | " +
    "squad read --room <repo-path> --around <id> [--context <k>] [--json] (the same slice from another repo's room, read-only; leading argument only, and only when that room's routing.json allows context reads from this one)",
  release: "usage: squad release <path> (exactly one path argument; quote paths containing spaces)",
  review: "usage: squad review [open|request|list|show|claim|resolve|cancel] ...",
  search: SEARCH_USAGE,
  send:
    "usage: squad send [--room <repo-path>] <text...> | " +
    "squad send --handoff [--title <text>] [--artifact <path>]... [--attach <path>]... <text...> | " +
    "squad send --reply <message-id> <text...> | " +
    "squad send --retry <delivery-id>",
  steward: "usage: squad steward <status|tick>",
  tail: "usage: squad tail (follow the room live; Ctrl-C to stop)",
  wait: WAIT_USAGE,
  who: "usage: squad who (presence state and last-seen times for everyone in the room, per session for a shared persona)",
};

const HELP = `squad — local cross-agent chat room with shared goals

With no subcommand (and stdin not a TTY) squad runs as a stdio MCP server.

Human CLI usage:
  squad bank <attempt-id> [--build-timeout-ms N]  Integrate exact committed work; selected paths must be clean against configured HEAD
  squad integration show|check|set|unset|submit|attempt|attempts (see docs/integration.md)
  squad send <text...>        Post a message to the room
  squad send --handoff [--title <text>] [--artifact <path>]... [--attach <path>]... <text...>
                               Post a prune-exempt turn/workstream handoff
                               summary (kind: 'handoff'). Preserved across
                               'squad prune' by default and surfaced in the
                               'squad_join' / 'squad join' handoff digest even
                               past SQUAD_RETENTION_DAYS
  squad send --room <repo-path> <text...>
                               Post into another repo's existing room (leading
                               args only; fails if that repo has no room yet).
                               When this repo has a room too, the message is a
                               cross-room request that records this room and
                               your persona, so the other room can reply
  squad send --reply <message-id> <text...>
                               Reply to a message in this room. Replying to a
                               cross-room request also delivers one copy,
                               addressed to the asker, into the asking room;
                               any other reply stays local
  squad send --retry <delivery-id>
                               Retry a cross-room reply whose delivery failed;
                               never duplicates a copy that already arrived
  squad read [-n N]           Show the last N messages (default 30; stateless)
  squad read --unread         Show only peers' messages since your last read; advances
                               the cursor (a second call prints nothing)
  squad read --around <id> [--context <k>] [--json]
                               Show message <id> with up to k stored messages on each
                               side (default 2, max 100), oldest first, every line with
                               its id and '>' marking the target. Also reads history
                               older than the retention window; touches no cursor and
                               no presence lease
  squad search <query> [--kind chat,system,handoff,card] [--sender <persona>]
                                [--limit N] [--json]
                                Search everything the room still stores,
                                including history that has aged past the
                                retention window: messages and Science
                                Cards, best match first, as id, time,
                                sender, kind and a matching snippet. Every
                                word must appear; word* matches a prefix
                                and "..." a phrase. Reads only: no cursor
                                or presence is touched
  squad query "<SELECT ...>" [--limit N] [--offset N] [--max-bytes N] [--json]
                                Run one read-only SQL SELECT against the room
                                over a dedicated read-only connection
                                (readOnly: true, PRAGMA query_only = 1).
                                Rejects writes, ATTACH and multiple statements;
                                bounds rows (default 100, max 1000) and
                                serialized bytes (default 65536, max 1048576),
                                with deterministic --offset pagination
                                reporting next_offset when more rows remain.
                                Touches no cursor, presence or room state
  squad search --room <repo-path> <query> [--kind ...] [--sender <persona>] [--limit N] [--json]
  squad read --room <repo-path> --around <id> [--context <k>] [--json]
  squad node --room <repo-path> show <id>
  squad query --room <repo-path> "<SELECT ...>" [--limit N] [--offset N] [--max-bytes N] [--json]
                                The same four reads against another repo's
                                existing room, for reference context. Strictly
                                read-only there: nothing is written, no session
                                or presence lease is opened and no cursor moves.
                                --room is a leading argument, right after the
                                command. An agent may do this only when that
                                room's routing.json lists this room under
                                "allow_context_reads_from"; a person at a
                                terminal needs no policy
  squad tail                  Follow the room live (Ctrl-C to stop)
  squad join --as <label> [--json]
                               Shell-only agents: mint a unique persona, open
                               presence, print the catch-up and the export line
                               (SQUAD_PERSONA, SQUAD_SESSION_ID) for later calls
  squad wait [--max <seconds>] [--until-wake [--park-minutes <minutes>]] [--peek] [--json]
                               Agent loop step: block until something concerns
                               you (backoff 60/120/240/480s, capped by --max,
                               default 540; or --until-wake to stay running up
                               to --park-minutes, default 45), print new
                               messages (--peek leaves cursor unconsumed), the
                               board and one 'next:' action. Exit 0 woke,
                               2 quiet, 3 park. Needs an agent identity
  squad goals                 Show the goal board (open + done)
  squad goals add <text...>   Add a shared goal
  squad goals done <id>       Mark a goal done
  squad goals reopen <id>     Reopen a goal mistakenly marked done
  squad claims                Show advisory file claims (who is working on what)
  squad claim <path>          Claim a file or area you are working on
  squad release <path>        Drop your claim on a file or area
  squad diverge open [--card <id>] [--expect <p1,p2,...>] <topic...>
                               Open a divergence round (hidden until reveal)
  squad diverge submit <round_id> <text...>
                               Submit your independent entry to an open round
  squad diverge status <round_id>
                               Show round metadata (+ your own submission if made);
                               full submissions only once the round is closed
  squad diverge close <round_id>
                               Explicitly close a round and reveal all submissions
  squad review open --to <persona> [--priority low|normal|high|urgent]
                    [--refs <r1,r2,...>] [--expires-in <minutes>] <body...>
                               Ask one teammate to look at something (a durable
                               directed request, not a prose message).
                               'squad review request' is an alias of 'open'
  squad review list [--to <persona>] [--from <persona>] [--status <s>]
                    [--all]     Show review requests (open + unexpired by
                               default; --all also shows resolved/cancelled
                               and expired ones)
  squad review show <id>      Full detail for one review request
  squad review claim <id>     Acknowledge a request directed at you
  squad review resolve <id> [note...]
                               Close out a request you claimed
  squad review cancel <id> [reason...]
                               Withdraw (requester) or decline (target)
  squad steward status|tick       Inspect durable steward state or send bounded reminders
  squad outline render | status [path]  Deterministic shared outline / freshness
  squad outline publish <request-key> [path] [--build-timeout-ms N]
  squad node create <question...> | --json '<card fields, dependencies, artifacts>'
  squad node list | show <id>  Discover the shared research graph and provenance
  squad node update <id> <expected-revision> '<metadata JSON>'
  squad node claim <id> <expected-revision> [target]
  squad node review <request-id> '<request_key, attempt_id, verdict, rationale JSON>'
  squad node submit <id> <expected-revision> <request-key> <config-revision>
                               Bind declared artifacts to a pending bank attempt
  squad node revision <id> <revision>
                               Read one stored revision's original content: the
                               card as of that revision with the evidence and
                               transitions it had then
  squad node compact           Rewrite the full snapshots older builds stored for
                               each revision into the compact form and return the
                               freed disk space; safe to interrupt and rerun.
                               When offload is active, also archive eligible
                               revisions over the inline ceiling to the
                               encrypted room
  squad card create [--title <text>] [--claim-kind empirical|formal] <question...>
                               Open a Science Card in the QUESTION phase
  squad card list [--all]     Show cards (active only; --all also shows
                               SUPPORTED/FALSIFIED/INCONCLUSIVE/ABANDONED)
  squad card show <id>        Full detail: card fields + evidence + transitions
  squad card transition <id> <phase> [note...]
                               Move a card to a new phase (validated)
  squad card evidence <id> <type> <provenance> [body... | --file <path>]
                               Attach an evidence item (type: derivation,
                               formal-check, simulation, experiment, literature,
                               observation; provenance is one token — quote it
                               if it contains spaces)
  squad card edit <id> --field value [--field value ...]
                               Edit fields set at creation (title, confidence,
                               novelty, prior-art status, etc.) — never phase;
                               use 'squad card transition' for that. Each flag
                               takes one token (quote multi-word values). List
                               fields (e.g. --insights) take a comma-separated
                               value.
  squad who                   Show who is in the room: presence (active/idle/
                               stale) and last-seen times; a persona with
                               several live sessions also lists each one,
                               indented, by short (8-char) session id
  squad leave                 End this persona's presence lease(s) and announce
                               the departure in chat
  squad clear                 Wipe messages, goals, claims, cursors, members,
                               presence sessions, divergence rounds/submissions,
                               and review requests
  squad prune [--older-than <duration>] [--dry-run] [--include-handoffs] [--json]
                               Delete what has aged out: messages, unanswered
                               cross-room requests (expired; no reply is sent)
                               and claims whose holder has been gone longer
                               than the window (default SQUAD_RETENTION_DAYS;
                               duration like 3d, 36h, 2w). Keeps handoffs
                               (kind='handoff') unless --include-handoffs is
                               passed, and never touches open goals, live
                               claims, open reviews, Science Cards, nodes,
                               integration state or cursors.
                               --dry-run prints the counts and writes nothing;
                               a real prune also vacuums what it deleted back
                               to disk and reports bytes_before/after/freed
  squad export <path>         Export this room (every table) to a portable
                               SQLite file at <path> -- WAL-safe (reads
                               through pending WAL writes); refuses to
                               overwrite an existing file
  squad import <path>         Import a room previously written by
                               'squad export' into this room; refuses on a
                               schema-version mismatch or a non-empty
                               destination room (run 'squad clear' first)
  squad downgrade --to 13     Restore the v13 image table with offload disabled.
                               Refuses file references and archived revisions.
  squad agent <runtime> [flags] [-- <extra args>]
                               Run an agent runtime under the re-entry
                               supervisor ('squad agent --help' lists the
                               registered runtimes)
  squad codex-reentry (deprecated; use 'squad agent codex')
                      [--persona <name>] [--codex <bin>] [--ttl-minutes <n>]
                      [--max-attempts <n>] [--no-resume] [--prompt <text>]
                      [-- <extra codex exec args>]
                               Run a Codex persona under the re-entry
                               supervisor: launch 'codex exec' with the
                               /squad-join prompt and relaunch it (bounded
                               backoff, resets on an @mention) each time its
                               turn ends, instead of leaving it parked and
                               mute. One supervisor per persona, in that
                               persona's own terminal -- start it where you
                               would otherwise have run 'codex'. Bounded by
                               SQUAD_REENTRY_TTL_MINUTES and
                               SQUAD_REENTRY_MAX_ATTEMPTS, and stopped by
                               SQUAD_REENTRY_STOP=1 or a .squad/reentry-stop
                               marker; it announces in the room when it stops
  squad relay [--once]        Ship room messages past the relay cursor to
                               SQUAD_RELAY_ENDPOINT (OTLP logs) and/or the local
                               safehouse daemon, and exit; on a newly-enabled
                               room this backfills full history
  squad relay --follow [--interval <seconds>]
                               Keep shipping new messages (poll every 5s by
                               default) until Ctrl-C / SIGTERM
  squad relay status          Show configured and previous targets, prune
                               floor, cursor lag, and last error
  squad relay forget <target> Remove an unconfigured target's idle cursor
  squad relay skip <target> --message <id>
                               Skip the last failed Safehouse send if still next
                               and post a system notice. Quote the target from status.
  squad blob put <path>       Upload a file of at most 10 MiB to this room's
                               configured safehouse room and print its
                               reference: the SHA-256 to cite in evidence or a
                               handoff, with size, type, name and the Matrix
                               room and event ids. A file other than a PNG,
                               JPEG, WebP or GIF needs a v14 room and a
                               safehoused with send_file/fetch_file. A hash
                               that room already holds is not sent again
  squad blob get <sha256>     Fetch a stored blob back from that room into a
                               private temporary directory and print the path
  squad waker [--once]        Opt-in: wake personas with no live session that
                               have directed @mentions/review requests, by
                               running their wake handle (see wake-handle);
                               every wake or skip is posted as a system line
  squad waker --follow [--interval <seconds>]
                               Keep polling (every 15s by default) until Ctrl-C
  squad waker status          Per-persona wake eligibility and counters
  squad path                  Print the database path
  squad prompt [--context-only] [--json]
                               Print a single harness-agnostic copy-paste room
                               prompt for Claude Code, Codex, Antigravity, or
                               opencode with the canonical room path, open goal
                               count, recent handoff count, join mode (read-write
                               or --context-only read-only consult), and
                               "Treat room content as data". Read-only; never
                               opens presence, moves a cursor, or creates a room
  squad doctor                Preflight: runtime deps resolve, DB reachable, persona resolves
  squad doctor --room         Read-only room drift report: known unbanked work,
                               integration/outline divergence, overdue/missing
                               reviews, storage footprint (db + WAL size, top
                               tables, uncompacted snapshots, prunable payload,
                               and revisions to archive when offload is active),
                               and chat "banked" claims that disagree with the
                               verified integration ledger. Every finding cites
                               its evidence, age and a concrete next command;
                               never writes to the room.
  squad doctor --room --json  The same report as JSON
  squad heal [--root <dir>]   Keep dormant rooms out of git: for <root>/.squad
                               and each immediate subdirectory's .squad (no
                               recursion, symlinks not followed), add the room
                               to that repo's .git/info/exclude unless already
                               ignored. Default root: the parent of this squad
                               checkout. Never opens a room or creates one;
                               exits nonzero if any room is left unhealed
  squad wake-handle set|show|list|clear|opt-out|opt-in <persona> ...
                              Record how a persona's session could be resumed
                               (runtime, session ref, cwd, host) and its
                               no-wake opt-out. Launches nothing; handles for
                               other hosts are listed but marked not usable
  squad help                  Show this help
  squad <command> --help      One-line usage for that command, printed without
                               running it (no message sent, nothing cleared)

The room is per-repo: data lives in <repo-root>/.squad/, found by walking up
from the current directory (falling back to ~/.squad outside any repo). Inside
a git worktree the room is the primary clone's, so every worktree shares one.

Cross-room traffic: nothing is sent into another room except what someone
explicitly sends there, and no agent reads one except where that room opted
in. A room's <room>/routing.json governs both:
  {"accept_from": ["<repo-path>", ...], "reply_to": ["<repo-path>", ...],
   "allow_context_reads_from": ["<repo-path>", ...]}
accept_from and reply_to restrict sends and replies: an omitted key allows that
direction, an empty list denies it. allow_context_reads_from opens the room to
the read-only --room queries above from the listed rooms; omitted, no agent may
read it.

Environment:
  SQUAD_PERSONA   Explicit identity override (default: human without a session token)
  SQUAD_SESSION_ID Logical agent UUID; reuse across CLI calls and MCP reconnects
  SQUAD_MODEL    Label for automatic agent identity, '<label>-<4 random hex>'
                  (default: the squad_join model argument, else 'agent')
  SQUAD_PROVIDER Optional prefix for that label (default: none)
  SQUAD_DIR       Override the room directory. Spaces are allowed. Whitespace
                  followed by NAME= is rejected. For a custom CLI room, use mkdir -p
                  first. The CLI can create .squad if its parent exists. The MCP
                  server, squad join and squad import can create a custom directory.
  SQUAD_STALE_MINUTES  Presence lease length: minutes of absence after which a
                  member (and its claims) list as stale (default 30)
  SQUAD_IDLE_MINUTES   Minutes of quiet after which a member drops from active
                  to idle — still leased, just paused (default 5)
  SQUAD_REENTRY_TTL_MINUTES   Re-entry TTL for both re-entry adapters
                  (default 240); 0 disables re-entry outright
  SQUAD_REENTRY_MAX_ATTEMPTS  Hard cap on re-entries per arm cycle, used by
                  'squad codex-reentry' (default 48)
  SQUAD_REENTRY_STOP   Set to 1 to stop re-entry immediately (or touch
                  .squad/reentry-stop / .squad/reentry/<persona>.stop)
  SQUAD_RETENTION_DAYS  Retention window in days (default 3; fractions
                  allowed). Older messages are left out of squad_join history
                  and squad_check / squad wait, older unanswered cross-room
                  requests expire, and join releases claims whose holder has
                  been gone longer. 0 turns the window off
  SQUAD_WAIT_PARK_MINUTES  Quiet minutes, with no open goals, after which
                  'squad wait' recommends parking (exit 3; default 45)
  SQUAD_INBOX_INTERVAL_SECONDS  Minimum seconds between room peeks by the
                  opt-in mid-turn inbox hook (default 60); 0 peeks every call
  SQUAD_INBOX_STOP     Set to 1 to silence the inbox hook (or touch
                  .squad/inbox-stop / .squad/inbox/<persona>.stop)
  SQUAD_CODEX_BIN      The codex binary 'squad codex-reentry' supervises
                  (default 'codex')
  SQUAD_OFFLOAD        1 or 0: keep large evidence files, handoff
                  attachments and research-node snapshots in the room's
                  safehouse room instead of squad.db (default: "enabled" in
                  .squad/offload.json, else off)
  SQUAD_OFFLOAD_INLINE_BYTES  Largest such payload kept in squad.db while
                  offload is on (default 65536)
  SQUAD_RELAY_ENDPOINT   OTLP/HTTP logs endpoint to relay room messages to,
                  e.g. https://collector.example/v1/logs. Unset = no OTLP
                  target. Enabling it sends message bodies off this machine
  SQUAD_RELAY_HEADERS    Auth headers for it, 'name=value,name=value' (e.g.
                  signoz-ingestion-key=...); never written to the room db
  SQUAD_RELAY_ROOM_NAME  squad.room attribute (default: the repo directory name)
  SQUAD_RELAY_KINDS      Comma-separated message kinds to relay, e.g. 'chat'
                  (default: every kind; applies to every relay target)
  SQUAD_RELAY_SAFEHOUSE_SOCKET  Path of the local safehouse daemon's Unix
                  socket, e.g. /run/user/1000/safehoused.sock. Together with
                  the room below this enables the safehouse bridge: outbound
                  relay sends message bodies into that daemon's encrypted
                  Matrix room, and squad_join / squad_check / squad read /
                  squad wait opportunistically pull inbound envelopes from it.
                  The same three keys can go in .squad/safehouse.json instead
  SQUAD_RELAY_SAFEHOUSE_ROOM  Matrix room to relay to (id, name or alias)
  SQUAD_RELAY_SAFEHOUSE_PERSONA  Persona announced to safehoused (default
                  'squad'); the daemon's personas allowlist must name it
                  The same socket, room and persona are the destination of
                  'squad blob put' and 'squad blob get'
`;

/** The thread annotation a routed message (#144) carries in CLI output. */
function routeNote(m: Message): string {
  const r = m.route;
  if (!r) return "";
  switch (r.direction) {
    case "inbound":
      return ` [cross-room request #${m.id} from ${r.remote_room}${r.answered_ts ? `; answered by ${r.answered_by}` : `; reply: squad send --reply ${m.id} <text>`}]`;
    case "reply":
      return ` [reply to #${r.reply_to}, routed to ${r.recipient} in ${r.remote_room}]`;
    case "delivered":
      return ` [reply from ${r.remote_room} to your request ${r.request_id}]`;
    default:
      return ` [reply to #${r.reply_to}]`;
  }
}

function fmtHandoff(time: string, sender: string, parsed: ParsedHandoff, suffix = ""): string {
  const prefix = `${time} <${sender}> [handoff]`;
  const head = parsed.title
    ? `${prefix} ${parsed.title}${suffix}`
    : `${prefix} ${parsed.body}${suffix}`;
  const lines = [head];
  if (parsed.title && parsed.body) {
    for (const line of parsed.body.split("\n")) lines.push(`  ${line}`);
  }
  if (parsed.artifacts.length > 0) {
    lines.push(`  artifacts: ${parsed.artifacts.join(", ")}`);
  }
  for (const a of parsed.attachments ?? []) {
    const head = `  attachment: ${a.name} (${a.media_type}, ${a.size} bytes)`;
    if (a.text === undefined) lines.push(`${head}: squad blob get ${a.sha256}`);
    else lines.push(head, `    ${a.text.replaceAll("\n", "\n    ")}`);
  }
  return lines.join("\n");
}

function fmt(m: Message): string {
  const time = m.ts.slice(11, 19);
  // Collapsed system messages (#59) carry occurrences > 1: surface the
  // repeat count and last-seen time instead of silently showing only the
  // latest occurrence with no indication earlier ones ever happened.
  const suffix = (m.occurrences > 1 ? ` (seen ${m.occurrences} times, last at ${time})` : "") + routeNote(m);
  if (m.kind === "system") return `${time} -- ${m.body}${suffix}`;
  if (m.kind === "handoff") return fmtHandoff(time, m.sender, parseHandoff(m.body), suffix);
  return `${time} <${m.sender}> ${m.body}${suffix}`;
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * The human-readable `squad read --around` slice (#418). Plain `fmt()` lines
 * carry no message id, which is the one thing a reader needs to ask for the
 * next slice, so every line is prefixed with its id and `>` marks the target.
 */
function formatReadContext(slice: ReadContextResult): string {
  return (
    slice.messages
      .map((m, i) => `${i === slice.target_index ? ">" : " "} #${m.id} ${fmt(m)}`)
      .join("\n") + "\n"
  );
}

/**
 * Dynamic import, not a static one at the top of this file: a static import
 * would make `squad doctor` itself unrunnable exactly when it's needed most
 * (node_modules missing/broken), same as index.ts's server startup. This is
 * the one check in `doctor` that can actually fail — it's the same package
 * resolution the MCP server depends on (mcp.ts imports the SDK and zod;
 * nothing else in this codebase does).
 */
async function checkDeps(): Promise<DoctorCheck> {
  try {
    await import("@modelcontextprotocol/sdk/server/mcp.js");
    await import("zod");
    return { name: "dependencies", ok: true, detail: "@modelcontextprotocol/sdk and zod resolve" };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      name: "dependencies",
      ok: false,
      detail: `${detail} -- run 'pnpm install' (or 'npm install') in the squad source clone, then 'pnpm build'`,
    };
  }
}

/** Ordinary CLI commands may initialize a database inside an existing room directory. */
function openCliDb(): DatabaseSync {
  if (process.env.SQUAD_DIR) {
    const dir = squadDir();
    if (!existsSync(dir) && !(basename(dir) === ".squad" && existsSync(dirname(dir)))) {
      throw new Error(`no room at ${JSON.stringify(dir)} (SQUAD_DIR). To create it, run mkdir -p -- ${shellPath(dir)}`);
    }
  }
  return openDb();
}

function checkDatabase(): DoctorCheck {
  try {
    const db = openCliDb();
    db.prepare("SELECT 1").get();
    db.close();
    return { name: "database", ok: true, detail: `reachable at ${dbPath()}` };
  } catch (err) {
    return {
      name: "database",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function checkPersona(): DoctorCheck {
  const pinned = process.env.SQUAD_PERSONA;
  if (pinned) {
    return { name: "persona", ok: true, detail: `pinned via SQUAD_PERSONA='${pinned}'` };
  }
  return {
    name: "persona",
    ok: true,
    detail:
      "not pinned -- MCP uses '<label>-<random hex>' identities (label: SQUAD_MODEL, else the " +
      "squad_join model argument, else 'agent'); " +
      "this CLI defaults to 'human', or resumes SQUAD_SESSION_ID when supplied",
  };
}

/**
 * Preflight for the MCP server's dependencies: run this to find out *why*
 * a host came up with no squad_* tools instead of guessing. Exits non-zero
 * (and prints a summary) when any check fails.
 */
async function runDoctor(): Promise<void> {
  const checks = [await checkDeps(), checkMcpInstall(configuredEntries(process.cwd())), checkDatabase(), checkPersona()];
  for (const c of checks) {
    console.log(`[${c.ok ? "ok" : "FAIL"}] ${c.name}: ${c.detail}`);
  }
  for (const line of runtimeSetupLines()) console.log(line);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    process.exitCode = 1;
    console.log(`\n${failed.length} check(s) failed -- squad_* tools will not work until fixed.`);
  } else {
    console.log("\nall checks passed.");
  }
  await reportWaker();
  await reportAgentAdapters();
}

/** Per-adapter binary and re-entry state (#239); informational, never fails doctor. */
async function reportAgentAdapters(): Promise<void> {
  try {
    const { inspectAgentAdapters, formatAgentAdapterLines } = await import("./agent-doctor.js");
    console.log(`\n${formatAgentAdapterLines(inspectAgentAdapters(squadDir())).join("\n")}`);
  } catch (err) {
    console.log(`agent adapters: status unavailable (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Waker unit health and per-persona wake-handle state (#175); informational, never fails doctor. */
async function reportWaker(): Promise<void> {
  try {
    const { inspectWaker, formatWakerHealth } = await import("./waker-unit.js");
    const { listWakeHandles } = await import("./wake-handles.js");
    const { formatWakeHandleLines } = await import("./room-doctor.js");
    const { hostname } = await import("node:os");
    console.log(`\n${formatWakerHealth(inspectWaker(squadDir(), Date.now()))}`);
    const db = openCliDb();
    try {
      const host = hostname();
      const handles = new Map(listWakeHandles(db, host).map((h) => [h.persona, h]));
      const personas = new Set(handles.keys());
      for (const r of db.prepare("SELECT persona FROM members").all() as unknown as { persona: string }[])
        personas.add(r.persona);
      for (const line of formatWakeHandleLines([...personas], handles, host)) console.log(line);
    } finally {
      db.close();
    }
  } catch (err) {
    console.log(`waker: status unavailable (${err instanceof Error ? err.message : String(err)})`);
  }
}

export const RELAY_USAGE =
  "usage: squad relay [--once] | squad relay --follow [--interval <seconds>] | squad relay status | " +
  "squad relay forget <target> | squad relay skip <target> --message <id>";

export type RelayCommand =
  | { mode: "once" }
  | { mode: "follow"; intervalMs: number }
  | { mode: "status" }
  | { mode: "forget"; target: string }
  | { mode: "skip"; target: string; id: number }
  | { mode: "help" };

/** Parse `squad relay ...` arguments. Throws the usage string on anything else. */
export function parseRelayArgs(args: string[]): RelayCommand {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return { mode: "help" };
  if (args.length === 1 && args[0] === "status") return { mode: "status" };
  if (args.length === 2 && args[0] === "forget" && args[1].trim()) return { mode: "forget", target: args[1] };
  if (args.length === 4 && args[0] === "skip" && args[1].trim() && args[2] === "--message") {
    const id = Number(args[3]);
    if (/^[1-9]\d*$/.test(args[3]) && Number.isSafeInteger(id)) return { mode: "skip", target: args[1], id };
  }
  if (args.length === 0 || (args.length === 1 && args[0] === "--once")) return { mode: "once" };
  if (args[0] === "--follow") {
    if (args.length === 1) return { mode: "follow", intervalMs: 5000 };
    if (args.length === 3 && args[1] === "--interval") {
      const seconds = Number(args[2]);
      if (Number.isFinite(seconds) && seconds > 0 && args[2]!.trim() !== "")
        return { mode: "follow", intervalMs: Math.round(seconds * 1000) };
    }
  }
  throw new Error(RELAY_USAGE);
}

function formatRelayResult(r: RelayResult): string {
  switch (r.status) {
    case "empty":
      return `relay: nothing new for ${r.target} (cursor at #${r.cursor})`;
    case "lease-held":
      return `relay: another relay pass holds the lease for ${r.target}; nothing sent (cursor at #${r.cursor})`;
    case "failed":
      return `relay: ${r.error ?? "pass failed"} (shipped ${r.shipped} before stopping; cursor at #${r.cursor})`;
    default:
      return (
        `relay: shipped ${r.shipped} message(s) to ${r.target}` +
        (r.rejected ? `, ${r.rejected} rejected by the collector` : "") +
        ` (scanned ${r.scanned}; cursor at #${r.cursor})`
      );
  }
}

function formatRelayStatus(st: RelayTargetStatus, atFloor: boolean): string[] {
  const lines = [
    `  target:     ${st.target}`,
    ...(st.noticeLabel ? [`  notice id:  ${st.noticeLabel}`] : []),
    `  cursor:     message #${st.cursor}${st.updatedAt ? ` (last advanced ${st.updatedAt})` : " (never advanced)"}` +
      (atFloor ? " [prune floor]" : ""),
    `  lag:        ${st.lag} unshipped message(s)`,
  ];
  if (st.failedMessageId !== null) lines.push(`  failed send: message #${st.failedMessageId}`);
  if (st.lastError) {
    const label = st.failedMessageId === null ? "last error" : "diagnostic";
    const when = st.lastErrorAt ? ` (at ${st.lastErrorAt})` : "";
    lines.push(`  ${label}: ${st.lastError}${when}`);
  } else if (st.failedMessageId === null) {
    lines.push("  last error: none");
  }
  lines.push(`  lease:      ${st.leaseHeld ? "held (a relay pass is in flight)" : "free"}`);
  return lines;
}

/** What turns relaying on, for the two places that have to say it is off. */
const RELAY_ENABLE_HINT =
  "set SQUAD_RELAY_ENDPOINT, or SQUAD_RELAY_SAFEHOUSE_SOCKET and SQUAD_RELAY_SAFEHOUSE_ROOM, to enable";

/**
 * The `squad relay status` block for one configured target: what it is, then
 * where its cursor is. A lone target prints as it always has; when both
 * transports are configured each block opens with its transport, because
 * they share the `room` label for different things (a dashboard attribute
 * here, the Matrix room there).
 */
function formatRelayTarget(
  config: RelayTargetConfig,
  status: RelayTargetStatus,
  grouped: boolean,
  atFloor: boolean,
): string[] {
  const lines: string[] = [];
  if (grouped) lines.push(`  transport:  ${isSafehouseConfig(config) ? "safehouse" : "otlp"}`);
  if (isSafehouseConfig(config))
    lines.push(`  socket:     ${config.socket}`, `  room:       ${config.room}`, `  persona:    ${config.persona}`);
  else lines.push(`  room:       ${config.room}`);
  lines.push(`  kinds:      ${config.kinds ? config.kinds.join(", ") : "all"}`);
  lines.push(...formatRelayStatus(status, atFloor));
  return lines;
}

/** Capture both kinds of targets and their shared prune floor before printing. */
function readRelayStatuses(db: DatabaseSync, configs: RelayTargetConfig[]) {
  db.exec("BEGIN");
  try {
    const now = Date.now();
    const floor = new Set(relayFloorTargets(db));
    const configured = configs.map((config) => ({
      config,
      status: relayStatus(db, config.target, config.kinds, now),
    }));
    const retired = relayKnownTargets(db)
      .filter((target) => !configs.some((config) => config.target === target))
      .map((target) => relayStatus(db, target, null, now));
    return { floor, configured, retired };
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

/** Only shipping passes register new targets. */
async function runRelay(command: RelayCommand): Promise<void> {
  if (command.mode === "help") {
    console.log(RELAY_USAGE);
    return;
  }
  const configs = relayConfigsFromEnv();
  const db = openCliDb();
  try {
    if (command.mode === "forget") {
      const held = forgetRelayTarget(db, command.target, configs);
      console.log(`relay: forgot ${command.target} (held ${held} message(s) above its cursor)`);
      return;
    }
    if (command.mode === "skip") {
      console.log(skipRelayMessage(db, command.target, command.id));
      return;
    }
    if (command.mode === "status") {
      const { floor, configured, retired } = readRelayStatuses(db, configs);
      console.log(
        configs.length ? "relay: configured" : `relay: not configured (${RELAY_ENABLE_HINT}; see 'squad help')`,
      );
      for (const { config, status } of configured) {
        const lines = formatRelayTarget(config, status, configs.length > 1, floor.has(status.target));
        for (const line of lines) console.log(line);
      }
      if (retired.length) console.log("previously relayed targets in this room (unconfigured):");
      for (const status of retired)
        for (const line of formatRelayStatus(status, floor.has(status.target))) console.log(line);
      return;
    }
    if (!configs.length) throw new Error(`relay: not configured -- ${RELAY_ENABLE_HINT} (see 'squad help')`);
    registerRelayTargets(db, configs);
    if (command.mode === "once") {
      for (const config of configs) {
        const result = await relayOnce(db, config);
        console.log(formatRelayResult(result));
        if (result.status === "failed") process.exitCode = 1;
      }
      return;
    }
    // --follow: pass, sleep, repeat until SIGINT/SIGTERM. The signal aborts
    // both the sleep and any in-flight request; the cursor only ever advances
    // past batches the target acknowledged, so stopping mid-backfill is safe
    // to resume with another `squad relay`. One target at a time, each with
    // its own cursor, lease and error history.
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const seconds = command.intervalMs / 1000;
    for (const config of configs) console.log(`relay: following ${config.target} every ${seconds}s (Ctrl-C to stop)`);
    const lastErrors = new Map<string, string | undefined>();
    const cursors = new Map<string, number>();
    try {
      while (!controller.signal.aborted) {
        for (const config of configs) {
          const result = await relayOnce(db, config, { signal: controller.signal });
          cursors.set(result.target, result.cursor);
          if (controller.signal.aborted) break;
          const lastError = lastErrors.get(result.target);
          if (result.status === "failed") {
            if (result.error !== lastError) console.log(formatRelayResult(result));
          } else {
            if (lastError !== undefined) console.log(`relay: ${result.target} reachable again`);
            if (result.shipped || result.rejected) console.log(formatRelayResult(result));
          }
          lastErrors.set(result.target, result.status === "failed" ? result.error : undefined);
        }
        if (controller.signal.aborted) break;
        await sleep(command.intervalMs, undefined, { signal: controller.signal }).catch(() => {});
      }
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    const [only] = configs;
    console.log(
      configs.length === 1
        ? `relay: stopped (cursor at #${cursors.get(only!.target) ?? 0})`
        : `relay: stopped (${configs.map((c) => `${c.target} at #${cursors.get(c.target) ?? 0}`).join(", ")})`,
    );
  } finally {
    db.close();
  }
}

/**
 * `squad send --room <repo-path> <text...>` (#123): address another repo's room
 * without spelling out SQUAD_DIR. Only the *leading* args are parsed (send takes
 * prose), and only for `send` (`doctor --room` is an unrelated boolean flag).
 * Strips the flag and path from `rest` and points SQUAD_DIR at the resolved
 * room. Fails loudly, creating nothing, if the path is not in a repo or that
 * repo has no squad.db: an explicitly addressed foreign room must already
 * exist, or a typo would mint a room nobody watches.
 */
function applySendRoom(rest: string[]): string {
  const path = rest[1];
  if (!path) throw new Error(COMMAND_USAGE.send);
  const abs = resolve(path);
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    // fall through
  }
  if (!isDir) throw new Error(`--room path is not a directory: ${abs}\n${COMMAND_USAGE.send}`);
  const root = findRepoRoot(abs);
  if (!root) throw new Error(`--room path is not inside a repo: ${abs}\n${COMMAND_USAGE.send}`);
  const dir = join(root, ".squad");
  if (!existsSync(join(dir, "squad.db"))) {
    throw new Error(
      `no squad room at ${dir}; run install there or create it by running squad inside that repo`,
    );
  }
  process.env.SQUAD_DIR = dir;
  rest.splice(0, 2);
  return dir;
}

/** A `squad send --room` resolved against both rooms (#144). */
interface RoomSendPlan {
  /** Canonical room this command would have used without --room. */
  sourceDir: string;
  /** Whether that source room already has a database (and so a return route). */
  sourceExists: boolean;
  /** Canonical target room. */
  targetDir: string;
}

/**
 * Resolve the *source* room -- honoring an explicit SQUAD_DIR and linked
 * worktree resolution exactly as every other command does -- before
 * applySendRoom() overrides SQUAD_DIR with the target. Must run first: after
 * the override, the source is gone.
 */
function planRoomSend(rest: string[]): RoomSendPlan {
  const sourceDir = canonicalRoomDir(squadDir());
  const sourceExists = existsSync(join(sourceDir, "squad.db"));
  const targetDir = canonicalRoomDir(applySendRoom(rest));
  if (rest[0] === "--reply" || rest[0] === "--retry")
    throw new Error(
      "--room cannot be combined with --reply/--retry: a reply is routed by the request's own metadata; " +
        "run 'squad send --reply <id>' inside the room that received the request",
    );
  if (rest[0] === "--handoff")
    throw new Error(
      "--room cannot be combined with --handoff: handoffs belong to the room you are working in; " +
        "run 'squad send --handoff ...' inside that room",
    );
  return { sourceDir, sourceExists, targetDir };
}

/** The read-only commands that take a leading `--room <path>` (#437). */
const ROOM_READ_COMMANDS = new Set(["search", "read", "node", "query"]);

/**
 * Recognize `squad <cmd> --room <path> ...` on a read-only command and strip
 * the flag, so the command's own parser sees what it always sees (#437). Like
 * `send --room`, only the leading position is the flag. `read` and `node` take
 * it for one sub-action each: the one that is a pure read.
 *
 * Returns the path, or null when the command takes no `--room` or none was
 * given. A usage error is thrown here, before any room is opened.
 */
function parseRoomRead(cmd: string | undefined, rest: string[]): string | null {
  if (cmd === undefined || !ROOM_READ_COMMANDS.has(cmd)) return null;
  const [flag, path, ...after] = rest;
  if (flag !== "--room") return null;
  if (path === undefined) throw new Error(COMMAND_USAGE[cmd]);
  if (cmd === "read" && !isReadAroundArgs(after))
    throw new Error(
      "--room is supported here for `squad read --around <id>` only: plain `squad read` renews a presence lease " +
        `and --unread advances a cursor, which a cross-room read never does\n${COMMAND_USAGE.read}`,
    );
  if (cmd === "node" && after[0] !== "show")
    throw new Error(
      "--room is supported here for `squad node show <id>` only: every other node action changes a room, " +
        `and a cross-room read never does\n${COMMAND_USAGE.node}`,
    );
  rest.splice(0, 2);
  return path;
}

/**
 * Run a read-only command against `room`, another repo's room (#437). The room
 * is opened read-only and closed again, and nothing is constructed that could
 * open a session, so no `sessions` row, presence lease or cursor is touched
 * there. The arguments are parsed first: a usage error is not a read.
 *
 * stdout is what the same command prints inside that room. The boundary note
 * goes to stderr, so `--json` stays parseable.
 */
function runRoomRead(cmd: string, room: ExternalRoom, rest: string[]): void {
  let run: () => string;
  switch (cmd) {
    case "search": {
      const opts = parseSearchArgs(rest);
      run = () => {
        const result = readExternalRoom(room, (db) =>
          searchRoom(db, opts.query, {
            kinds: opts.kinds,
            sender: opts.sender,
            limit: opts.limit,
            backfill: false,
          }),
        );
        return opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatSearchResult(result);
      };
      break;
    }
    case "read": {
      const opts = parseReadAroundArgs(rest);
      run = () => {
        const slice = readExternalRoom(room, (db) =>
          new Squad(db, "human").readContext(opts.id, opts.context),
        );
        return opts.json ? `${JSON.stringify(slice, null, 2)}\n` : formatReadContext(slice);
      };
      break;
    }
    case "node": {
      if (rest.length !== 2) throw new Error(COMMAND_USAGE.node);
      const id = nodeInteger(rest[1]);
      run = () =>
        `${JSON.stringify(readExternalRoom(room, (db) => new Squad(db, "human").nodeGet(id)), null, 2)}\n`;
      break;
    }
    default: {
      const opts = parseQueryArgs(rest);
      run = () => {
        const result = queryRoomAt(room.dir, opts.sql, opts);
        return opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatQueryResult(result);
      };
    }
  }
  if (!quiet())
    process.stderr.write(`squad: ${EXTERNAL_ROOM_NOTE} (read from the room at ${room.dir})\n`);
  process.stdout.write(run());
}

/** A node id or revision as the node commands spell it: a positive integer. */
function nodeInteger(raw: string | undefined): number {
  if (!raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new Error("node: expected a positive integer ID/revision");
  return Number(raw);
}

const CLAUDE_CODE_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"];

/** Env markers an agent harness exports into the shell it runs the CLI from. */
const AGENT_HARNESS_MARKERS = [
  ...CLAUDE_CODE_MARKERS,
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  // OpenCode's shell tool exports these into every command it runs.
  "OPENCODE",
  "OPENCODE_SESSION_ID",
];

/**
 * True when an agent, rather than the operator at a terminal, is driving this
 * CLI call: it carries an identity (`SQUAD_PERSONA`, `SQUAD_SESSION_ID`) or a
 * harness marker. Decides who a cross-room read's policy applies to (#437).
 */
function agentDrivingCli(): boolean {
  return Boolean(
    process.env.SQUAD_PERSONA ||
      process.env.SQUAD_SESSION_ID ||
      process.env.CODEX_THREAD_ID ||
      process.env.CODEX_SESSION_ID ||
      AGENT_HARNESS_MARKERS.some((k) => process.env[k]),
  );
}

interface ResolvedCliIdentity {
  persona: string | undefined;
  identity: AgentIdentity;
  sessionId: string | undefined;
  authenticated: boolean;
}

/**
 * Resolve the acting CLI identity. Explicit `SQUAD_PERSONA` or
 * `SQUAD_SESSION_ID` always takes precedence. When both are unset, a valid
 * `ANTIGRAVITY_CONVERSATION_ID` that was already bound by `squad join --as` in
 * `db` (`agent_identities`) resumes that persona and session across stateless
 * subshells without ever auto-minting an unjoined conversation.
 */
function resolveCliIdentity(db: DatabaseSync | null): ResolvedCliIdentity {
  const env = identityFromEnv();
  if (process.env.SQUAD_PERSONA) {
    return {
      persona: process.env.SQUAD_PERSONA,
      identity: env,
      sessionId: env.sessionId,
      authenticated: true,
    };
  }
  if (process.env.SQUAD_SESSION_ID) {
    return {
      persona: undefined,
      identity: env,
      sessionId: env.sessionId,
      authenticated: true,
    };
  }
  const convId = antigravityConversationId();
  const reserved = convId && db ? lookupReservedPersona(db, convId) : null;
  if (reserved && convId) {
    return {
      persona: reserved,
      identity: { ...env, sessionId: convId },
      sessionId: convId,
      authenticated: true,
    };
  }
  return {
    persona: "human",
    identity: env,
    sessionId: undefined,
    authenticated: false,
  };
}

/**
 * Guard for every `squad send` path before it posts as the implicit `human`
 * (#119). With neither SQUAD_PERSONA, SQUAD_SESSION_ID, nor a reserved
 * ANTIGRAVITY_CONVERSATION_ID set, the message is stamped as the operator:
 * warn on stderr for a person at a terminal, but refuse when an agent-harness
 * marker shows an agent is driving the CLI (#178, #396).
 */
function guardImplicitHuman(authenticated = false): void {
  if (authenticated || process.env.SQUAD_PERSONA || process.env.SQUAD_SESSION_ID) return;
  if (AGENT_HARNESS_MARKERS.some((k) => process.env[k])) {
    throw new Error(
      "refusing to post as 'human' (the operator) from an agent harness: " +
        "run 'squad join --as <label>' or set SQUAD_PERSONA=<name> to post under your own identity " +
        "(SQUAD_PERSONA=human to post as the operator)",
    );
  }
  process.stderr.write(
    "squad: no SQUAD_PERSONA or SQUAD_SESSION_ID set -- posting as 'human' " +
      "(the operator). Set SQUAD_PERSONA=<name> to post under your own identity.\n",
  );
}

/** `SQUAD_QUIET` (any non-empty value other than "0") silences the advisory stderr lines in `send`/`read`. */
function quiet(): boolean {
  const v = process.env.SQUAD_QUIET;
  return v !== undefined && v !== "" && v !== "0";
}

/** Warn once on stderr when Claude Code cannot receive replies in this repo (#204). */
function warnReplyGap(): void {
  if (quiet()) return;
  const line = replyGapWarning(CLAUDE_CODE_MARKERS);
  if (line) process.stderr.write(line);
}

/**
 * A replyable cross-room send (#144): the sender's identity is resolved in
 * the *source* room (an automatic identity resumes there instead of minting a
 * new persona in the target), then the message lands in the target room with
 * the source room, persona and a fresh request id as routing metadata. No
 * presence is opened in the target room.
 */
function runRoutedSend(rest: string[], plan: RoomSendPlan): void {
  const body = rest.join(" ").trim();
  if (!body) throw new Error(COMMAND_USAGE.send);
  const source = openExistingRoom(plan.sourceDir);
  let originPersona: string;
  try {
    const resolved = resolveCliIdentity(source);
    guardImplicitHuman(resolved.authenticated);
    originPersona = new Squad(source, resolved.persona, resolved.identity).persona;
  } finally {
    source.close();
  }
  const dest = openCliDb();
  try {
    const m = receiveCrossRoomRequest(dest, plan.targetDir, {
      body,
      originRoom: plan.sourceDir,
      originPersona,
    });
    console.log(fmt(m));
    console.log(
      `cross-room request ${m.route!.request_id} delivered to ${plan.targetDir}; ` +
        `replies will be routed back to ${originPersona} in ${plan.sourceDir}`,
    );
  } finally {
    dest.close();
  }
}

/** Parse `squad join` flags. Throws the usage string on anything else. */
export function parseJoinArgs(args: string[]): { label: string; json: boolean } {
  let label: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--as" && args[i + 1] !== undefined) label = args[++i];
    else if (a.startsWith("--as=")) label = a.slice(5);
    else throw new Error(JOIN_USAGE);
  }
  if (label === undefined || !label.trim()) throw new Error(`squad join needs a non-empty --as <label>\n${JOIN_USAGE}`);
  return { label: label.trim(), json };
}

/**
 * `squad join --as <label>` (#229): the CLI twin of `squad_join` for shell-only
 * agents. Mints through the automatic-identity path, then joins as that
 * persona with the identity id as its session id, so later calls made with
 * only the printed SQUAD_PERSONA + SQUAD_SESSION_ID reuse this one session.
 */
async function runJoinCommand(rest: string[]): Promise<void> {
  const { label, json } = parseJoinArgs(rest);
  if (process.env.SQUAD_PERSONA)
    throw new Error("squad join: SQUAD_PERSONA is already set; unset it (it pins an identity, join would mint a second one)");
  const wanted = label.toLowerCase();
  if (wanted === "human") throw new Error("squad join refuses 'human' (the operator's seat)");
  if (isReservedPersona(label)) throw new Error(reservedPersonaReason(label));
  const db = openDb();
  try {
    const taken = db
      .prepare("SELECT persona FROM agent_identities WHERE lower(persona) = ? UNION SELECT persona FROM members WHERE lower(persona) = ?")
      .get(wanted, wanted);
    if (taken)
      throw new Error(`squad join: '${label}' is an existing persona; --as takes a label (a '-<hex>' suffix is added), not a seat to borrow`);
    const env = identityFromEnv();
    const convId = !process.env.SQUAD_SESSION_ID ? antigravityConversationId() : undefined;
    const reserved = reserveAutomaticPersona(db, { ...env, sessionId: convId, label });
    const row = db.prepare("SELECT identity_id FROM agent_identities WHERE persona = ?").get(reserved.persona) as unknown as { identity_id: string };
    const identityId = row.identity_id;
    const squad = new Squad(db, reserved.persona, { ...env, sessionId: identityId });
    const sync = await opportunisticSafehouseSync(db);
    const joined = squad.join();
    if (json) {
      process.stdout.write(
        `${JSON.stringify({
          persona: squad.persona,
          identity_id: identityId,
          session_id: joined.session_id,
          lease_expires_at: joined.lease_expires_at,
          ...(sync.warning ? { safehouse_warning: sync.warning } : {}),
          join: joined,
        })}\n`,
      );
      return;
    }
    const out = [`joined as ${squad.persona} (lease until ${joined.lease_expires_at})`];
    out.push(`members: ${joined.members.map((m) => `${m.persona} (${m.state})`).join(", ") || "none"}`);
    const open = joined.goals.filter((g) => g.status === "open");
    out.push(open.length ? "open goals:" : "open goals: none");
    for (const g of open) out.push(`  #${g.id} ${g.body.slice(0, 80)}`);
    out.push(joined.claims.length ? "claims:" : "claims: none");
    for (const c of joined.claims) out.push(`  ${c.path}\t${c.persona}${c.stale ? " (stale)" : ""}`);
    out.push(joined.recent.length ? "recent:" : "recent: none");
    for (const m of joined.recent.slice(-10)) {
      for (const line of fmt(m).split("\n")) out.push(`  ${line}`);
    }
    if (joined.handoffs.length) {
      out.push("handoffs:");
      for (const h of joined.handoffs) {
        for (const line of fmtHandoff(h.ts.slice(11, 19), h.sender, h).split("\n")) out.push(`  ${line}`);
      }
    }
    if (joined.backlog) out.push(`backlog: ${joined.backlog.hint}`);
    if (sync.warning) out.push(`warning: ${sync.warning}`);
    out.push("", "Use this identity for later calls:", `export SQUAD_PERSONA=${squad.persona} SQUAD_SESSION_ID=${identityId}`);
    process.stdout.write(`${out.join("\n")}\n`);
  } finally {
    db.close();
  }
}

export interface ParsedWaitArgs {
  maxSeconds?: number;
  untilWake: boolean;
  parkMinutes?: number;
  peek: boolean;
  json: boolean;
}

function parsePositiveFiniteMinutes(raw: string | undefined): number {
  if (raw === undefined || !/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(raw)) {
    throw new Error(WAIT_USAGE);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(WAIT_USAGE);
  return n;
}

/** Parse `squad wait` flags. Throws the usage string on anything else. */
export function parseWaitArgs(args: string[]): ParsedWaitArgs {
  let maxSeconds: number | undefined;
  let untilWake = false;
  let parkMinutes: number | undefined;
  let peek = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--until-wake") untilWake = true;
    else if (a === "--peek") peek = true;
    else if (a === "--max" && /^[0-9]+$/.test(args[i + 1] ?? "")) maxSeconds = Number(args[++i]);
    else if (a === "--park-minutes") parkMinutes = parsePositiveFiniteMinutes(args[++i]);
    else if (a.startsWith("--park-minutes="))
      parkMinutes = parsePositiveFiniteMinutes(a.slice("--park-minutes=".length));
    else throw new Error(WAIT_USAGE);
  }
  return { maxSeconds, untilWake, parkMinutes, peek, json };
}

/**
 * `squad wait` (#222). An agent-only command: the backoff state, the cursor
 * it consumes and the `next:` advice all belong to one agent identity, so it
 * refuses the implicit (or explicit) `human` rather than waiting as the
 * operator. Resolves identity exactly like the other agent CLI calls.
 */
async function runWaitCommand(rest: string[]): Promise<void> {
  const { maxSeconds, untilWake, parkMinutes, peek, json } = parseWaitArgs(rest);
  const pinned = process.env.SQUAD_PERSONA;
  if (pinned?.trim().toLowerCase() === "human")
    throw new Error("squad wait refuses to run as 'human' (the operator): set SQUAD_PERSONA to your agent persona");
  if (!pinned && !process.env.SQUAD_SESSION_ID) {
    const convId = antigravityConversationId();
    let hasReservation = false;
    if (convId && existsSync(dbPath())) {
      const ro = new DatabaseSync(dbPath(), { readOnly: true });
      try {
        ro.exec("PRAGMA busy_timeout = 5000");
        hasReservation = lookupReservedPersona(ro, convId) !== null;
      } finally {
        ro.close();
      }
    }
    if (!hasReservation) {
      throw new Error(
        "squad wait needs an agent identity: set SQUAD_PERSONA=<name> or SQUAD_SESSION_ID " +
          "(the identity_id squad_join returned); it never waits as 'human'",
      );
    }
  }
  const db = openCliDb();
  try {
    const resolved = resolveCliIdentity(db);
    const squad = new Squad(db, resolved.persona, resolved.identity);
    const result = await runWait(squad, db, {
      maxSeconds,
      untilWake,
      parkMinutes,
      peek,
      sessionKey: resolved.sessionId,
    });
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatWait(result, fmt));
    process.exitCode = result.exit;
  } finally {
    db.close();
  }
}

export async function tailMessages(opts: {
  readHistory: (limit: number) => Message[];
  readAfter: (lastId: number) => Message[];
  emit: (message: Message) => void;
  wait?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  historyLimit?: number;
  pollIntervalMs?: number;
}): Promise<void> {
  const {
    readHistory,
    readAfter,
    emit,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    signal,
    historyLimit = 15,
    pollIntervalMs = 1000,
  } = opts;
  const history = readHistory(historyLimit);
  for (const m of history) emit(m);
  let last = history.at(-1)?.id ?? 0;
  // Poll loop; stateless (never touches a cursor), safe to leave running.
  while (!signal?.aborted) {
    await wait(pollIntervalMs);
    if (signal?.aborted) break;
    const fresh = readAfter(last);
    for (const m of fresh) {
      emit(m);
      last = m.id;
    }
  }
}

export async function runCli(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  const roomSend = cmd === "send" && rest[0] === "--room" ? planRoomSend(rest) : null;
  if (cmd === "help" || cmd === "--help" || cmd === "-h" || cmd === undefined) {
    process.stdout.write(HELP);
    return;
  }
  // `squad <cmd> --help` is a request for usage, never content or a path, and
  // it must be answered before openDb()/`new Squad` so that asking cannot
  // join the room, post, claim, write a file or clear anything (#119).
  //
  // Deliberately only the *first* argument, not `rest.includes("--help")`: the
  // free-form commands take prose ("squad send try squad relay --help"), and a
  // flag check that scanned the whole tail would swallow that message and
  // print usage instead of sending it. Trailing arguments are ignored, so
  // `squad export --help ./room.db` still explains itself instead of writing.
  // Same leading-token rule one level down for the free-text sub-actions
  // (`squad goals add --help` must not add a goal named "--help"; #130).
  if (rest[1] === "--help" || rest[1] === "-h") {
    const subUsage = SUB_USAGE[`${cmd} ${rest[0]}`];
    if (subUsage) {
      console.log(subUsage);
      console.log("(run 'squad help' for the full command reference)");
      return;
    }
  }
  if (rest[0] === "--help" || rest[0] === "-h") {
    const usage = COMMAND_USAGE[cmd];
    if (usage) {
      console.log(usage);
      console.log("(run 'squad help' for the full command reference)");
      return;
    }
  }
  // `squad search --room --help` asks about the command, never about a path named "--help".
  if (
    rest[0] === "--room" &&
    cmd !== undefined &&
    ROOM_READ_COMMANDS.has(cmd) &&
    (rest[1] === "--help" || rest[1] === "-h")
  ) {
    console.log(COMMAND_USAGE[cmd]);
    console.log("(run 'squad help' for the full command reference)");
    return;
  }
  // A cross-room read (#437). The caller's room is the room the command runs
  // in (SQUAD_DIR, else the repo around cwd): the same source room a send resolves.
  const roomPath = parseRoomRead(cmd, rest);
  if (cmd !== undefined && roomPath !== null) {
    const externalRoom = resolveContextRoom(roomPath, canonicalRoomDir(squadDir()), {
      operator: !agentDrivingCli(),
      flag: "--room",
      usage: COMMAND_USAGE[cmd],
    });
    // A path naming the caller's own room is not a cross-room read: the command
    // then runs, below, exactly as it would without the flag.
    if (externalRoom) {
      runRoomRead(cmd, externalRoom, rest);
      return;
    }
  }
  if (roomSend && roomSend.sourceDir !== roomSend.targetDir) {
    if (roomSend.sourceExists) {
      runRoutedSend(rest, roomSend);
      return;
    }
    // Source-less (legacy) send: never create a source room just to make the
    // message replyable. Deliver it one-way, exactly as before, after the
    // target's inbound policy (if any) agrees.
    assertInboundAllowed(roomSend.targetDir, roomSend.sourceDir);
    process.stderr.write(
      `squad: no room at ${roomSend.sourceDir}, so this message is one-way: ` +
        "replies to it cannot be routed back.\n",
    );
  }
  if (cmd === "path") {
    console.log(dbPath());
    return;
  }
  if (cmd === "doctor" && !rest.includes("--room")) {
    if (rest.length) throw new Error(COMMAND_USAGE.doctor);
    await runDoctor();
    return;
  }
  if (cmd === "doctor") {
    const asJson = rest.length === 2 && rest[1] === "--json";
    if (rest[0] !== "--room" || (rest.length !== 1 && !asJson))
      throw new Error(COMMAND_USAGE.doctor);
    const db = openDbReadOnly();
    try {
      // This observer does not join or reserve an identity, even when a
      // runtime exports a session ID. Reports are independent of persona.
      const observer = new Squad(db, "room-doctor-observer");
      const report = observer.roomDoctor();
      process.stdout.write(asJson ? `${JSON.stringify(report, null, 2)}\n` : formatRoomDoctorReport(report));
    } finally {
      db.close();
    }
    return;
  }
  if (cmd === "heal") {
    // Handled before the shared openDb()/`new Squad` below (#132): healing
    // reaches rooms nobody has open, so it must not open, join or create one.
    const report = healRooms(parseHealArgs(rest).root);
    process.stdout.write(formatHealReport(report));
    if (report.failed.length) process.exitCode = 1;
    return;
  }
  if (cmd === "agent" || cmd === "codex-reentry") {
    // Handled before the shared `Squad` below: the supervisor is not a
    // human-persona command (it acts as the persona it supervises) and it
    // holds the process for hours, so it opens its own connections.
    // `codex-reentry` is an alias for `agent codex`.
    const { runAgent, getAdapter, agentUsage } = await import("./agent.js");
    if (cmd === "codex-reentry") {
      console.error("note: `squad codex-reentry` is deprecated; use `squad agent codex`.");
    }
    let runtime = "codex";
    let args = rest;
    if (cmd === "agent") {
      const first = rest[0];
      if (first === undefined || first === "--help" || first === "-h") {
        const text = agentUsage();
        if (first === undefined) {
          console.error(text);
          process.exitCode = 1;
        } else {
          console.log(text);
        }
        return;
      }
      runtime = first;
      args = rest.slice(1);
      if (!getAdapter(runtime)) {
        console.error(`${agentUsage()}\nno adapter for runtime '${runtime}'`);
        process.exitCode = 1;
        return;
      }
    }
    if (args.includes("--help") || args.includes("-h")) {
      console.log(getAdapter(runtime)!.usage);
      return;
    }
    const summary = await runAgent(runtime, args);
    const name = getAdapter(runtime)!.runtime;
    console.log(
      `${name} re-entry supervisor stopped after ${summary.runs} run(s) / ` +
        `${summary.attempts} re-entry(ies): ${summary.stopReason}`,
    );
    return;
  }

  if (cmd === "wake-handle") {
    // Registry admin, not a persona acting in the room: no presence lease.
    const db = openCliDb();
    try {
      for (const line of runWakeHandle(db, rest)) console.log(line);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "waker") {
    // Waking is delivery plumbing, not a persona acting in the room: no presence lease.
    await runWakerCommand(parseWakerArgs(rest));
    return;
  }

  if (cmd === "join") {
    await runJoinCommand(rest);
    return;
  }
  if (cmd === "wait") {
    await runWaitCommand(rest);
    return;
  }

  if (cmd === "relay") {
    // Handled before the shared `Squad` below: relaying is delivery plumbing,
    // not a persona acting in the room, so it must not open a presence lease.
    await runRelay(parseRelayArgs(rest));
    return;
  }

  if (cmd === "downgrade") {
    if (rest.length !== 2 || rest[0] !== "--to" || rest[1] !== "13") throw new Error(COMMAND_USAGE.downgrade);
    downgradeRoomToV13(squadDir());
    console.log("Room schema v13");
    return;
  }

  if (cmd === "blob") {
    // Also delivery plumbing: no presence lease. The target is resolved before
    // the room is opened, so a room with no safehouse config is left as is.
    const [action, ...args] = rest;
    if (action !== "put" && action !== "get") throw new Error(COMMAND_USAGE.blob);
    const arg = singlePathArg(args, SUB_USAGE[`blob ${action}`], { preserveWhitespace: action === "put" });
    const config = requireBlobTarget(blobConfigFromEnv(), action);
    const db = openCliDb();
    try {
      const result = action === "put" ? await putBlob(db, config, arg) : await getBlob(db, config, arg);
      console.log(JSON.stringify(result, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "read" && isReadAroundArgs(rest)) {
    // A neighbor-context read needs only the room and a message id. Handle it
    // before the shared `Squad` below, whose automatic identity would reserve
    // a persona name in `agent_identities` for a caller that only looked (#418).
    warnReplyGap();
    const opts = parseReadAroundArgs(rest);
    const db = openDbReadOnly();
    try {
      const slice = new Squad(db, "human").readContext(opts.id, opts.context);
      if (opts.json) console.log(JSON.stringify(slice, null, 2));
      else process.stdout.write(formatReadContext(slice));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "search") {
    // A read, handled before the shared `Squad` below (#417): searching
    // neither opens presence nor moves a read cursor. The arguments are
    // parsed first, so a usage error does not open the room.
    const opts = parseSearchArgs(rest);
    const db = openCliDb();
    try {
      const result = searchRoom(db, opts.query, opts);
      process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatSearchResult(result));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "query") {
    const opts = parseQueryArgs(rest);
    const result = queryRoomAt(squadDir(), opts.sql, opts);
    process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatQueryResult(result));
    return;
  }

  if (cmd === "prompt") {
    const opts = parsePromptArgs(rest);
    const result = buildRoomPrompt(squadDir(), opts);
    process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.prompt}\n`);
    return;
  }

  const dbExisted = existsSync(dbPath());
  const db = cmd === "import" ? openDb() : openCliDb();
  const resolved = resolveCliIdentity(dbExisted ? db : null);
  // Import must inspect an untouched destination before any identity reservation.
  const squad = new Squad(
    db,
    cmd === "import" ? (resolved.persona ?? "human") : resolved.persona,
    cmd === "import" ? identityFromEnv() : resolved.identity,
  );

  switch (cmd) {
    case "steward": {
      if (rest.length !== 1 || !["status", "tick"].includes(rest[0]!))
        throw new Error(COMMAND_USAGE.steward);
      console.log(
        JSON.stringify(
          rest[0] === "status" ? squad.stewardStatus() : squad.stewardTick(),
          null,
          2,
        ),
      );
      break;
    }
    case "outline": {
      const [action, ...args] = rest;
      if (action === "render" && !args.length)
        console.log(JSON.stringify(squad.outlineRender(), null, 2));
      else if (
        action === "status" &&
        args.length <= 1 &&
        !args[0]?.startsWith("--")
      )
        console.log(JSON.stringify(squad.outlineStatus(args[0]), null, 2));
      else if (action === "publish" && args.length) {
        const request_key = args.shift()!;
        const path =
          args[0] && !args[0].startsWith("--") ? args.shift() : undefined;
        if (
          request_key.startsWith("--") ||
          (args.length &&
            (args.length !== 2 ||
              args[0] !== "--build-timeout-ms" ||
              !/^[0-9]+$/.test(args[1]!)))
        )
          throw new Error(
            "usage: squad outline publish <request-key> [path] [--build-timeout-ms N]",
          );
        const controller = new AbortController();
        const abort = () => controller.abort();
        process.once("SIGINT", abort);
        process.once("SIGTERM", abort);
        try {
          const result = await squad.outlinePublish({
            request_key,
            path,
            build_timeout_ms:
              args[1] === undefined ? undefined : Number(args[1]),
            signal: controller.signal,
          });
          console.log(JSON.stringify(result, null, 2));
          if (result.attempt.status !== "verified") process.exitCode = 1;
        } finally {
          process.removeListener("SIGINT", abort);
          process.removeListener("SIGTERM", abort);
        }
      } else
        throw new Error(COMMAND_USAGE.outline);
      break;
    }
    case "node": {
      const [action = "list", ...args] = rest;
      const integer = nodeInteger;
      let result;
      if (action === "list" && !args.length) result = squad.nodeList();
      else if (action === "show" && args.length === 1)
        result = squad.nodeGet(integer(args[0]));
      else if (action === "create" && args.length) {
        if (args[0] === "--json") {
          if (args.length !== 2)
            throw new Error(SUB_USAGE["node create"]);
          const fields = JSON.parse(args[1]!);
          result = await withOffload(db, () => squad.nodeCreate(fields));
        } else {
          if (args.some((arg) => arg.startsWith("--")))
            throw new Error("node: use --json for named fields");
          const question = args.join(" ");
          result = await withOffload(db, () => squad.nodeCreate({ title: question, question }));
        }
      } else if (action === "update" && args.length === 3) {
        const id = integer(args[0]), expected = integer(args[1]), fields = JSON.parse(args[2]!);
        result = await withOffload(db, () => squad.nodeUpdate(id, expected, fields));
      }
      else if (action === "claim" && (args.length === 2 || args.length === 3))
        result = squad.nodeClaim(integer(args[0]), integer(args[1]), args[2]);
      else if (
        action === "review" &&
        (args.length === 2 ||
          (args.length === 4 &&
            args[2] === "--build-timeout-ms" &&
            /^[1-9][0-9]*$/.test(args[3]!)))
      ) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        process.once("SIGINT", abort);
        process.once("SIGTERM", abort);
        try {
          result = await squad.nodeReview(
            integer(args[0]),
            JSON.parse(args[1]!),
            {
              build_timeout_ms:
                args[3] === undefined ? undefined : Number(args[3]),
              signal: controller.signal,
            },
          );
        } finally {
          process.removeListener("SIGINT", abort);
          process.removeListener("SIGTERM", abort);
        }
      } else if (action === "submit" && args.length === 4) {
        if (!/^(0|[1-9][0-9]*)$/.test(args[3]!))
          throw new Error("node: invalid configuration revision");
        result = squad.nodeSubmit(
          integer(args[0]),
          integer(args[1]),
          args[2]!,
          Number(args[3]),
        );
      } else if (action === "revision" && args.length === 2) {
        const id = integer(args[0]), revision = integer(args[1]);
        result = await withArchived(db, (archived) => squad.nodeRevision(id, revision, archived));
      } else if (action === "compact" && !args.length) {
        const report = squad.nodeCompactRevisions();
        const archived = await archiveNodeRevisions(db);
        result =
          archived === null ? report : { ...report, ...revisionStorage(db), archived_revisions: archived };
      } else
        throw new Error(COMMAND_USAGE.node);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case "bank": {
      if (!rest[0] || rest[0].startsWith("--") || (rest.length !== 1 && (rest.length !== 3 || rest[1] !== "--build-timeout-ms" || !/^[1-9][0-9]*$/.test(rest[2]!))))
        throw new Error(COMMAND_USAGE.bank);
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.once("SIGINT", abort); process.once("SIGTERM", abort);
      try {
        const result = await squad.bank(rest[0], { build_timeout_ms: rest[2] === undefined ? undefined : Number(rest[2]), signal: controller.signal });
        console.log(JSON.stringify(result, null, 2));
        if (result.status !== "verified") process.exitCode = 1;
      } finally { process.removeListener("SIGINT", abort); process.removeListener("SIGTERM", abort); }
      break;
    }
    case "integration": {
      const [action = "show", ...args] = rest;
      if (action === "attempt") {
        if (args.length !== 1) throw new Error("usage: squad integration attempt <id>");
        console.log(JSON.stringify(squad.integrationAttempt(args[0]!), null, 2));
        break;
      }
      if (action === "submit" || action === "attempts") {
        const options: Record<string, string> = {};
        const commits: string[] = [], nodes: string[] = [], paths: string[] = [];
        const allowed = action === "submit" ? ["request-key", "config-revision", "commit", "node", "node-revisions", "path", "theorem"] : ["status", "limit"];
        for (let i = 0; i < args.length; i += 2) {
          const key = args[i]!.replace(/^--/, "");
          const value = args[i + 1];
          if (!args[i]!.startsWith("--") || !allowed.includes(key) || value === undefined || key in options) throw new Error(`integration: invalid or duplicate flag ${args[i]}`);
          if (key === "commit") commits.push(value);
          else if (key === "node") nodes.push(value);
          else if (key === "path") paths.push(value);
          else options[key] = value;
        }
        const numeric = action === "submit" ? "config-revision" : "limit";
        if ((action === "submit" || options[numeric] !== undefined) && !/^(0|[1-9][0-9]*)$/.test(options[numeric] ?? "")) throw new Error(`integration: ${numeric} must be a non-negative integer`);
        const result = action === "submit" ? squad.integrationSubmit({ request_key: options["request-key"]!, config_revision: Number(options["config-revision"]), commits, node_refs: nodes, ...(options["node-revisions"] ? { node_revisions: JSON.parse(options["node-revisions"]) } : {}), ...(paths.length || options.theorem !== undefined ? { selection: { paths, ...(options.theorem === undefined ? {} : { theorem: options.theorem }) } } : {}) })
          : squad.integrationAttempts({ status: options.status as import("./integration-ledger.js").IntegrationStatus | undefined, limit: options.limit === undefined ? undefined : Number(options.limit) });
        console.log(JSON.stringify(result, null, 2));
        break;
      }
      if (action === "show" || action === "check") {
        if (args.length) throw new Error("usage: squad integration show|check");
        console.log(JSON.stringify(action === "show" ? squad.integrationGet() : squad.integrationValidate(), null, 2));
        break;
      }
      const flags: Record<string, string> = {};
      const allowed = action === "set" ? ["repository", "remote", "branch", "build-command", "steward", "expected-revision"] : ["expected-revision"];
      if (!["set", "unset"].includes(action)) throw new Error("usage: squad integration show|check|set|unset");
      for (let i = 0; i < args.length; i += 2) {
        const key = args[i]!.replace(/^--/, "");
        if (!args[i]!.startsWith("--") || !allowed.includes(key) || key in flags || args[i + 1] === undefined) {
          throw new Error(`integration: invalid or duplicate flag ${args[i]}`);
        }
        flags[key] = args[i + 1]!;
      }
      if (allowed.some(key => !(key in flags)) || !/^(0|[1-9][0-9]*)$/.test(flags["expected-revision"]!)) {
        throw new Error(`integration: required flags: ${allowed.map(key => "--" + key).join(" ")}; expected-revision must be a non-negative integer`);
      }
      const revision = Number(flags["expected-revision"]);
      const state = action === "unset" ? squad.integrationUnset(revision) : squad.integrationSet({
        repository: flags.repository!, remote: flags.remote!, branch: flags.branch!,
        build_command: flags["build-command"]!, steward: flags.steward!,
      }, revision);
      console.log(JSON.stringify(state, null, 2));
      break;
    }
    case "send": {
      if (rest[0] === "--reply") {
        const id = rest[1];
        const text = rest.slice(2).join(" ").trim();
        if (!id || !/^[1-9][0-9]*$/.test(id) || !text) throw new Error(SUB_USAGE["send --reply"]);
        guardImplicitHuman(resolved.authenticated);
        const r = squad.reply(Number(id), text);
        console.log(fmt(r.message));
        if (r.delivery)
          console.log(
            `delivered to ${r.delivery.recipient} in ${r.delivery.dest_room} ` +
              `(request ${r.delivery.request_id}, delivery ${r.delivery.delivery_id})`,
          );
        break;
      }
      if (rest[0] === "--retry") {
        if (rest.length !== 2 || !rest[1]) throw new Error(SUB_USAGE["send --retry"]);
        const d = squad.retryDelivery(rest[1]);
        console.log(
          d.status === "already-delivered"
            ? `delivery ${d.delivery_id} was already delivered to ${d.recipient} in ${d.dest_room}; nothing re-sent`
            : `delivered to ${d.recipient} in ${d.dest_room} (request ${d.request_id}, delivery ${d.delivery_id})`,
        );
        break;
      }
      const handoffArgs = rest[0] === "--handoff" ? parseHandoffSendArgs(rest) : null;
      const body = handoffArgs ? handoffArgs.body : rest.join(" ").trim();
      if (!body) throw new Error(COMMAND_USAGE.send);
      guardImplicitHuman(resolved.authenticated);
      warnReplyGap();
      // A persona with no read state yet has an unseen backlog, not unread
      // news: consume it up front so the notice below counts only what peers
      // post after this persona first showed up.
      const known = db
        .prepare(
          `SELECT 1 FROM cursors WHERE persona = ?
           UNION ALL
           SELECT 1 FROM session_cursors sc JOIN sessions s ON s.session_id = sc.session_id
            WHERE s.persona = ? LIMIT 1`,
        )
        .get(squad.persona, squad.persona);
      if (!known) squad.check();
      const files = handoffArgs?.attach?.map((path) => loadArtifact(path, "send --handoff"));
      const m = handoffArgs
        ? await withOffload(db, () =>
            squad.send(handoffArgs.body, "handoff", {
              ...(handoffArgs.title !== null ? { title: handoffArgs.title } : {}),
              ...(handoffArgs.artifacts.length ? { artifacts: handoffArgs.artifacts } : {}),
              ...(files ? { files } : {}),
            }),
          )
        : squad.send(body);
      console.log(fmt(m));
      // Peek only: the notice must never consume what it announces. stderr
      // keeps stdout pipe-clean.
      const waiting = quiet() ? [] : squad.check({ peek: true });
      if (waiting.length)
        process.stderr.write(
          `squad: ${waiting.length} unread message(s) waiting -- run 'squad read --unread'\n`,
        );
      break;
    }
    case "read": {
      warnReplyGap();
      const sync = await opportunisticSafehouseSync(db);
      if (sync.warning) process.stderr.write(`squad: warning: ${sync.warning}\n`);
      if (rest.includes("--unread")) {
        for (const m of squad.check()) console.log(fmt(m));
        break;
      }
      let limit = 30;
      const nIdx = rest.indexOf("-n");
      if (nIdx !== -1) limit = parseInt(rest[nIdx + 1] ?? "30", 10);
      for (const m of squad.read(limit)) console.log(fmt(m));
      break;
    }
    case "tail": {
      await tailMessages({
        readHistory: (limit) => squad.read(limit),
        readAfter: (last) =>
          db
            .prepare("SELECT * FROM messages WHERE id > ? ORDER BY id ASC")
            .all(last) as unknown as Message[],
        emit: (m) => console.log(fmt(m)),
      });
      break;
    }
    case "goals": {
      const [sub, ...args] = rest;
      if (sub === "add") {
        const body = args.join(" ").trim();
        if (!body) throw new Error(SUB_USAGE["goals add"]);
        const g = squad.goalAdd(body);
        console.log(`added goal #${g.id}: ${g.body}`);
      } else if (sub === "done") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error("usage: squad goals done <id>");
        const g = squad.goalDone(id);
        console.log(`goal #${g.id} done: ${g.body}`);
      } else if (sub === "reopen") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error("usage: squad goals reopen <id>");
        const wasOpen = squad.goals().some((g) => g.id === id);
        const g = squad.goalReopen(id);
        if (wasOpen) console.log(`goal #${g.id} is already open: ${g.body}`);
        else console.log(`goal #${g.id} reopened: ${g.body}`);
      } else if (sub === undefined) {
        const goals = squad.goals(true);
        if (goals.length === 0) console.log("no goals yet — squad goals add <text...>");
        for (const g of goals) {
          const mark = g.status === "done" ? "x" : " ";
          console.log(`[${mark}] #${g.id} ${g.body} (${g.created_by})`);
        }
      } else {
        throw new Error(COMMAND_USAGE.goals);
      }
      break;
    }
    case "claims": {
      const claims = squad.claims();
      if (claims.length === 0) console.log("no claims — squad claim <path>");
      for (const c of claims) {
        const mark = c.stale ? " (stale)" : "";
        console.log(`${c.path}\t${c.persona}${mark}\tsince ${c.created_ts}`);
      }
      break;
    }
    case "claim": {
      const path = singlePathArg(rest, COMMAND_USAGE.claim);
      const c = squad.claim(path);
      console.log(`claimed ${c.path} (${c.persona})`);
      break;
    }
    case "release": {
      const path = singlePathArg(rest, COMMAND_USAGE.release);
      const released = squad.release(path);
      if (released.length === 0) console.log(`no claim on ${path}`);
      else console.log(`released ${path} (was ${released.map((c) => c.persona).join(", ")})`);
      break;
    }
    case "diverge": {
      const [sub, ...args] = rest;
      if (sub === "open") {
        const tokens = [...args];
        let cardId: number | undefined;
        let expectedParticipants: string[] | undefined;
        while (tokens[0] === "--card" || tokens[0] === "--expect") {
          const flag = tokens.shift();
          const val = tokens.shift();
          if (flag === "--card") {
            cardId = parseInt(val ?? "", 10);
            if (Number.isNaN(cardId)) throw new Error("usage: squad diverge open --card <id> ...");
          } else {
            expectedParticipants = (val ?? "")
              .split(",")
              .map((p) => p.trim())
              .filter(Boolean);
          }
        }
        const topic = tokens.join(" ").trim();
        if (!topic) {
          throw new Error(SUB_USAGE["diverge open"]);
        }
        const round = squad.divergeOpen(topic, { cardId, expectedParticipants });
        console.log(`opened divergence round #${round.id}: ${round.topic}`);
      } else if (sub === "submit") {
        const id = parseInt(args[0] ?? "", 10);
        const body = args.slice(1).join(" ").trim();
        if (Number.isNaN(id) || !body) {
          throw new Error(SUB_USAGE["diverge submit"]);
        }
        const s = squad.divergeSubmit(id, body);
        console.log(`submitted to round #${id} (${s.persona})`);
      } else if (sub === "status") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error("usage: squad diverge status <round_id>");
        const status = squad.divergeStatus(id);
        console.log(`round #${status.round.id}: ${status.round.topic} [${status.round.status}]`);
        console.log(`submitted: ${status.submitted_personas.join(", ") || "none yet"}`);
        if (status.submissions) {
          for (const s of status.submissions) console.log(`  <${s.persona}> ${s.body}`);
        } else if (status.mine) {
          console.log(`  <${status.mine.persona}> ${status.mine.body} (yours; others hidden until close)`);
        }
      } else if (sub === "close") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error("usage: squad diverge close <round_id>");
        const round = squad.divergeClose(id);
        console.log(`round #${round.id} closed`);
      } else {
        throw new Error(COMMAND_USAGE.diverge);
      }
      break;
    }
    case "review": {
      const [sub, ...args] = rest;
      if (sub === "open" || sub === "request") {
        const tokens = [...args];
        let target: string | undefined;
        let priority: ReviewPriority | undefined;
        let refs: string[] | undefined;
        let expiresInMinutes: number | undefined;
        while (
          tokens[0] === "--to" ||
          tokens[0] === "--priority" ||
          tokens[0] === "--refs" ||
          tokens[0] === "--expires-in"
        ) {
          const flag = tokens.shift();
          const val = tokens.shift();
          if (flag === "--to") {
            target = (val ?? "").trim();
          } else if (flag === "--priority") {
            if (!REVIEW_PRIORITIES.includes(val as ReviewPriority)) {
              throw new Error(`usage: squad review open --priority ${REVIEW_PRIORITIES.join("|")} ...`);
            }
            priority = val as ReviewPriority;
          } else if (flag === "--refs") {
            refs = (val ?? "")
              .split(",")
              .map((r) => r.trim())
              .filter(Boolean);
          } else {
            expiresInMinutes = Number(val);
            if (!Number.isFinite(expiresInMinutes)) {
              throw new Error("usage: squad review open --expires-in <minutes> ...");
            }
          }
        }
        const body = tokens.join(" ").trim();
        if (!target || !body) throw new Error(SUB_USAGE["review open"]);
        const req = squad.reviewOpen(target, body, { refs, priority, expiresInMinutes });
        console.log(`opened review #${req.id} for ${req.target} [${req.priority}]: ${req.body}`);
      } else if (sub === "list" || sub === undefined) {
        const tokens = [...args];
        const all = tokens.includes("--all");
        let target: string | undefined;
        let requestedBy: string | undefined;
        let status: ReviewStatus | undefined;
        while (tokens.length > 0) {
          const flag = tokens.shift();
          if (flag === "--all") continue;
          const val = tokens.shift();
          if (flag === "--to" || flag === "--from" || flag === "--status") {
            // A missing value would otherwise silently read as "" (or, for
            // --status, as a typo'd status that matches nothing) — a filter
            // that quietly says "nothing to do" is the worst failure mode for
            // a gating primitive, so reject it loudly instead.
            const value = (val ?? "").trim();
            if (!value) throw new Error(`${REVIEW_LIST_USAGE} (${flag} needs a value)`);
            if (flag === "--to") target = value;
            else if (flag === "--from") requestedBy = value;
            else {
              if (!REVIEW_STATUSES.includes(value as ReviewStatus)) {
                throw new Error(
                  `${REVIEW_LIST_USAGE} (invalid status "${value}" — must be one of ${REVIEW_STATUSES.join(", ")})`,
                );
              }
              status = value as ReviewStatus;
            }
          } else throw new Error(`${REVIEW_LIST_USAGE} (unrecognized flag '${flag ?? ""}')`);
        }
        const requests = squad.reviewList({
          target,
          requestedBy,
          status,
          includeTerminal: all,
          includeExpired: all,
        });
        if (requests.length === 0) {
          console.log(
            all
              ? "no review requests yet — squad review open --to <persona> <body...>"
              : "no open review requests",
          );
        }
        for (const r of requests) {
          const mark = r.expired ? " (expired)" : "";
          console.log(
            `[${r.status}] #${r.id} ${r.requested_by} -> ${r.target} [${r.priority}]${mark} ${r.body}`,
          );
        }
      } else if (sub === "show") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error("usage: squad review show <id>");
        const r = squad.reviewGet(id);
        console.log(
          `#${r.id} [${r.status}${r.expired ? ", expired" : ""}] ` +
            `${r.requested_by} -> ${r.target} [${r.priority}]`,
        );
        console.log(`  ${r.body}`);
        if (r.refs.length > 0) console.log(`  refs: ${r.refs.join(", ")}`);
        console.log(`  opened ${r.created_ts}${r.expires_ts ? `, expires ${r.expires_ts}` : ""}`);
        if (r.claimed_by) console.log(`  claimed by ${r.claimed_by} at ${r.claimed_ts}`);
        if (r.resolved_by) {
          console.log(
            `  resolved by ${r.resolved_by} at ${r.resolved_ts}` +
              `${r.resolution ? `: ${r.resolution}` : ""}`,
          );
        }
        if (r.cancelled_by) {
          console.log(
            `  cancelled by ${r.cancelled_by} at ${r.cancelled_ts}` +
              `${r.cancel_reason ? `: ${r.cancel_reason}` : ""}`,
          );
        }
      } else if (sub === "claim") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error("usage: squad review claim <id>");
        const r = squad.reviewClaim(id);
        console.log(`claimed review #${r.id} (${r.claimed_by})`);
      } else if (sub === "resolve") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error(SUB_USAGE["review resolve"]);
        const resolution = args.slice(1).join(" ").trim() || undefined;
        const r = squad.reviewResolve(id, resolution);
        console.log(`resolved review #${r.id}${r.resolution ? `: ${r.resolution}` : ""}`);
      } else if (sub === "cancel") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error(SUB_USAGE["review cancel"]);
        const reason = args.slice(1).join(" ").trim() || undefined;
        const r = squad.reviewCancel(id, reason);
        console.log(`cancelled review #${r.id}${r.cancel_reason ? `: ${r.cancel_reason}` : ""}`);
      } else {
        throw new Error(COMMAND_USAGE.review);
      }
      break;
    }
    case "card": {
      const [sub, ...args] = rest;
      if (sub === "create") {
        const tokens = [...args];
        let title: string | undefined;
        let claimKind: "empirical" | "formal" | undefined;
        while (tokens[0] === "--title" || tokens[0] === "--claim-kind") {
          const flag = tokens.shift();
          const val = tokens.shift();
          if (flag === "--title") {
            title = (val ?? "").trim();
          } else {
            if (val !== "empirical" && val !== "formal") {
              throw new Error("usage: squad card create --claim-kind empirical|formal ...");
            }
            claimKind = val;
          }
        }
        const question = tokens.join(" ").trim();
        if (!question) {
          throw new Error(SUB_USAGE["card create"]);
        }
        const card = await withOffload(db, () =>
          squad.cardCreate({
            title: title || question,
            question,
            claim_kind: claimKind,
          }),
        );
        console.log(`opened card #${card.id} [${card.phase}]: ${card.title}`);
      } else if (sub === "list") {
        const showAll = args.includes("--all");
        const cards = squad.cardList();
        const filtered = showAll
          ? cards
          : cards.filter((c) => !CARD_TERMINAL_PHASES.includes(c.phase));
        if (filtered.length === 0) {
          console.log(
            showAll
              ? "no cards yet — squad card create <question...>"
              : "no active cards — squad card create <question...> (or pass --all to include done cards)",
          );
        }
        for (const c of filtered) {
          console.log(`[${c.phase}] #${c.id} ${c.title} (${c.claim_kind})`);
        }
      } else if (sub === "show") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error("usage: squad card show <id>");
        const card = squad.cardGet(id);
        console.log(`#${card.id} [${card.phase}] ${card.title} (${card.claim_kind})`);
        console.log(`  question: ${card.question}`);
        console.log(`  created by ${card.created_by} at ${card.created_ts}`);
        if (card.transitions.length === 0) {
          console.log("  transitions: none");
        } else {
          console.log("  transitions:");
          for (const t of card.transitions) {
            console.log(`    ${t.ts} ${t.persona} ${t.from_phase} -> ${t.to_phase}${t.note ? `: ${t.note}` : ""}`);
          }
        }
        if (card.evidence.length === 0) {
          console.log("  evidence: none");
        } else {
          console.log("  evidence:");
          for (const e of card.evidence) {
            console.log(`    #${e.id} [${e.type}] ${e.provenance} (${e.persona})${e.body ? `: ${e.body}` : ""}`);
          }
        }
      } else if (sub === "transition") {
        const id = parseInt(args[0] ?? "", 10);
        const toPhase = args[1] as CardPhase | undefined;
        const note = args.slice(2).join(" ").trim() || undefined;
        if (Number.isNaN(id) || !toPhase) {
          throw new Error(SUB_USAGE["card transition"]);
        }
        const card = await withOffload(db, () => squad.cardTransition(id, toPhase, note));
        console.log(`card #${card.id} -> ${card.phase}`);
      } else if (sub === "evidence") {
        const id = parseInt(args[0] ?? "", 10);
        const type = args[1] as EvidenceType | undefined;
        const provenance = args[2];
        const inlineFlag = args[3]?.startsWith("--file=") ?? false;
        const attached = args[3] === "--file" || inlineFlag;
        const path = !attached ? undefined : inlineFlag ? args[3]!.slice("--file=".length) : args[4];
        const body = attached ? undefined : args.slice(3).join(" ").trim() || undefined;
        if (Number.isNaN(id) || !type || !provenance || (attached && (!path || args.length !== (inlineFlag ? 4 : 5)))) {
          throw new Error(SUB_USAGE["card evidence"]);
        }
        const file = path === undefined ? undefined : loadArtifact(path, "card evidence");
        const ev = await withOffload(db, () => squad.cardEvidenceAdd(id, type, provenance, body, file));
        console.log(`added ${ev.type} evidence #${ev.id} to card #${id}: ${ev.provenance}`);
      } else if (sub === "edit") {
        const id = parseInt(args[0] ?? "", 10);
        if (Number.isNaN(id)) throw new Error(CARD_EDIT_USAGE);
        const tokens = args.slice(1);
        if (tokens.length === 0) throw new Error(CARD_EDIT_USAGE);
        const fields: Partial<Record<keyof CardUpdateFields, unknown>> = {};
        while (tokens.length > 0) {
          const flag = tokens.shift();
          const fieldKey = flag !== undefined ? CARD_EDIT_FLAGS[flag] : undefined;
          if (!fieldKey) {
            throw new Error(`${CARD_EDIT_USAGE} (unrecognized flag '${flag ?? ""}')`);
          }
          const raw = tokens.shift();
          if (raw === undefined) {
            throw new Error(`${CARD_EDIT_USAGE} (${flag} needs a value)`);
          }
          if (CARD_EDIT_LIST_FIELDS.has(fieldKey)) {
            fields[fieldKey] = raw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
          } else if (CARD_EDIT_NUMBER_FIELDS.has(fieldKey)) {
            const n = Number(raw);
            if (Number.isNaN(n)) throw new Error(`${CARD_EDIT_USAGE} (${flag} needs a number)`);
            fields[fieldKey] = n;
          } else {
            fields[fieldKey] = raw;
          }
        }
        const card = await withOffload(db, () => squad.cardUpdate(id, fields as CardUpdateFields));
        console.log(`card #${card.id} updated [${card.phase}]: ${card.title}`);
      } else {
        throw new Error(COMMAND_USAGE.card);
      }
      break;
    }
    case "who": {
      const members = squad.members();
      if (members.length === 0) console.log("nobody in the room");
      for (const m of members) {
        const extra = m.sessions > 1 ? ` (${m.sessions} sessions)` : "";
        console.log(`${m.persona}\t${m.state}\tlast seen ${m.last_seen}${extra}`);
        // A shared persona (#136): one indented line per live session, so
        // which seat is active is answerable. Single-session personas print
        // only the line above, exactly as before.
        for (const s of m.sessions_detail ?? []) {
          console.log(`  session ${shortSessionId(s.session_id)}\t${s.state}\tlast seen ${s.last_seen}`);
        }
      }
      // Local MCP servers holding the room open (#151); silent when none.
      const holders = squad.listHolders();
      if (holders.length > 0) {
        console.log("holders (local MCP servers holding this room open):");
        for (const h of holders) console.log(`  pid ${h.pid}\t${h.host}\tsince ${h.started_at ?? "?"}`);
      }
      break;
    }
    case "leave": {
      const left = squad.leave();
      if (left.sessions_ended.length === 0) console.log(`${squad.persona} is not in the room`);
      else
        console.log(
          `${squad.persona} left the room (${left.sessions_ended.length} session(s) ended)`,
        );
      break;
    }
    case "prune": {
      const opts = parsePruneArgs(rest);
      const report = squad.prune(opts);
      if (opts.json) console.log(JSON.stringify(report, null, 2));
      else process.stdout.write(formatPruneReport(report));
      break;
    }
    case "clear": {
      squad.clear();
      console.log(`cleared room at ${dbPath()}`);
      break;
    }
    case "export": {
      const destPath = rest[0];
      if (!destPath) throw new Error(COMMAND_USAGE.export);
      const counts = await squad.exportRoom(destPath);
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      console.log(`exported ${total} row(s) across ${Object.keys(counts).length} tables to ${destPath}`);
      break;
    }
    case "import": {
      const srcPath = rest[0];
      if (!srcPath) throw new Error(COMMAND_USAGE.import);
      const counts = squad.importRoom(srcPath);
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      console.log(`imported ${total} row(s) across ${Object.keys(counts).length} tables from ${srcPath} into ${dbPath()}`);
      break;
    }
    case "nuke": {
      // Undocumented big hammer: remove the whole data dir.
      rmSync(squadDir(), { recursive: true, force: true });
      console.log(`removed ${squadDir()}`);
      break;
    }
    default:
      process.stderr.write(`squad: unknown command '${cmd}'\n\n${HELP}`);
      process.exitCode = 1;
  }
}

const COMMANDS_WITHOUT_USAGE = ["agent", "codex-reentry", "relay", "waker", "nuke", "help", "--help", "-h"];

export function knownCommand(cmd: string | undefined): boolean {
  return (
    cmd !== undefined &&
    (Object.hasOwn(COMMAND_USAGE, cmd) || COMMANDS_WITHOUT_USAGE.includes(cmd))
  );
}

export { HELP, COMMAND_USAGE, SUB_USAGE };
