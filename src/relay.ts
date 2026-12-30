import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { basename, dirname, isAbsolute, join } from "node:path";
import { hostname } from "node:os";
import type { MessageKind } from "./core.js";
import { immediate, roomConfigDir, squadDir } from "./db.js";
import { formatHandoff } from "./handoff.js";
import { queueDeferred, withSafehouseInbox, type DeferredEnvelope } from "./safehouse-inbox.js";

/**
 * Relay engine (#112, phase 1 of #109): ship room chat to a remote
 * OpenTelemetry collector (SigNoz and anything else speaking OTLP/HTTP) so a
 * room is visible somewhere other than the machine it lives on.
 *
 * This module is the engine: `relayOnce()` is a plain function. Its callers
 * (#113) are `squad relay [--once|--follow|status]` in src/cli.ts and the
 * fire-and-forget `opportunisticRelay()` trigger below, which src/mcp.ts hangs
 * off every message a live MCP server inserts. It is off unless a target is
 * configured -- `SQUAD_RELAY_ENDPOINT` for this one -- and it never throws at
 * the caller: a relay is an observability side channel, so an unreachable
 * collector must degrade to "nothing shipped, cursor unmoved" rather than
 * failing the room operation that triggered it.
 *
 * Delivery is a cursor-based outbox over the `messages` table: read rows past
 * `relay_cursors.last_message_id`, POST them as OTLP log records, and advance
 * the cursor only once the collector has accepted them. That is at-least-once
 * -- a 2xx lost on the way back re-ships the batch -- so every record carries
 * `squad.message_id`, which is stable for the life of the row and is the
 * de-dupe key on the dashboard side.
 *
 * No OTel SDK is involved. OTLP/HTTP's JSON encoding is an ordinary JSON body
 * (`ExportLogsServiceRequest`), so `fetch` is the whole transport and squad
 * takes no new dependency for it.
 *
 * A second kind of target rides on the same outbox, cursor and lease (#428):
 * the sibling `safehouse` daemon's local AF_UNIX socket
 * (`safehouseConfigFromEnv`). Messages go to it one at a time as envelope-v1
 * `send` RPCs and it posts them into the end-to-end-encrypted Matrix room it
 * owns -- squad still holds no key and speaks no Matrix. That target answers
 * each message, so its cursor moves per acknowledged message: a daemon that
 * is missing, refuses a send, or never answers leaves exactly the
 * unacknowledged tail for the next pass, still held back from `squad prune`.
 *
 * The same socket carries the inbound half (#433): before `squad_join`,
 * `squad_check`, `squad read` and `squad wait` read local messages,
 * `opportunisticSafehouseSync()` pulls the persona's pending envelopes through
 * the daemon's `check` RPC and inserts the ones addressed to the configured
 * room, each under a qualified sender (`<from>@<host>`). Every Matrix event
 * id that crosses the target is recorded in `safehouse_events`, which is what
 * keeps the two directions from looping: an envelope pulled twice, or one
 * echoing a message this room relayed, is inserted at most once, and a
 * message that arrived from the room is never relayed back into it.
 *
 * Image artifacts (#454) ride the same socket without the outbox: src/blobs.ts
 * opens a `SafehouseConnection` itself, puts the same authentication, room
 * resolution and encryption check in front of every transfer, and then speaks
 * `send_image` / `fetch_media` to that resolved room id.
 *
 * Credential hygiene: `SQUAD_RELAY_HEADERS` is read from the environment on
 * every call and held only in the in-memory config. Nothing here writes it to
 * squad.db (and `target` below strips any query string, so a key smuggled
 * through the endpoint URL is not persisted either); the installer's .mcp.json
 * env block is an explicit allowlist that does not include it. The safehouse
 * target has nothing secret to keep: access to the daemon is the socket's own
 * file permissions, so only a socket path, a room and a persona are
 * configured, and of those only the cursor key reaches squad.db.
 */

/** OTLP/HTTP+JSON attribute value. int64 is a string in proto3 JSON. */
type OtlpValue = { stringValue: string } | { intValue: string };
interface OtlpAttribute {
  key: string;
  value: OtlpValue;
}

export interface OtlpLogRecord {
  timeUnixNano: string;
  observedTimeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: OtlpAttribute[];
}

export interface RelayConfig {
  /** Full OTLP logs endpoint, e.g. https://collector.example/v1/logs */
  endpoint: string;
  /** Extra request headers (auth). Never persisted. */
  headers: Record<string, string>;
  /** `squad.room` on every record. */
  room: string;
  /** `squad.repo_path` on every record. */
  repoPath: string;
  /** `host.name` (resource) and `squad.host` (record). */
  host: string;
  /** Message kinds to ship; null ships every kind. */
  kinds: string[] | null;
  /** Cursor key: the endpoint with query/userinfo stripped. */
  target: string;
  /** Max `messages` rows read (and records POSTed) per batch. */
  batchSize: number;
  /** Per-request timeout, ms. */
  timeoutMs: number;
  /** Shipping-lease duration, ms. */
  leaseMs: number;
}

/**
 * The safehouse relay target (#428): the sibling daemon's local socket and
 * the Matrix room it posts into. Shares `kinds`, the batch size, the timeout
 * and the lease with the OTLP target; `RelayConfig`'s OTLP-only fields
 * (endpoint, headers, repo path, host) have no counterpart, because the
 * daemon takes the sender from the socket identity and the room from `room`.
 */
export interface SafehouseRelayConfig {
  /** Path of the local safehoused's AF_UNIX socket. */
  socket: string;
  /** The Matrix room to relay into, as safehoused resolves it: an id, a name or an alias. */
  room: string;
  /** Persona announced in the `hello` handshake. safehoused must allowlist it. */
  persona: string;
  /** Human-readable prefix for the source identity when this room first relays. */
  squadRoom: string;
  /** Cursor key: the socket and the room. */
  target: string;
  /** Message kinds to ship; null ships every kind. */
  kinds: string[] | null;
  /** Max `messages` rows read per batch. */
  batchSize: number;
  /** Per-request timeout, ms: connecting, the handshake and each send. */
  timeoutMs: number;
  /** Shipping-lease duration, ms, renewed as the pass advances. */
  leaseMs: number;
}

/** Anything `relayOnce()` can ship to: one relay target. */
export type RelayTargetConfig = RelayConfig | SafehouseRelayConfig;

/** Per-target config overrides; see `opportunisticRelay()`. */
export interface RelayOverrides {
  /** Applied to the OTLP target. */
  otlp?: Partial<RelayConfig>;
  /** Applied to the safehouse target. */
  safehouse?: Partial<SafehouseRelayConfig>;
}

/** Which transport a target speaks: the safehouse one is the config that names a socket. */
export const isSafehouseConfig = (config: RelayTargetConfig): config is SafehouseRelayConfig => "socket" in config;

export type RelayStatus = "ok" | "empty" | "lease-held" | "failed";

export interface RelayResult {
  /** The cursor key this pass operated on. */
  target: string;
  status: RelayStatus;
  /** `messages` rows consumed (including ones filtered out by `kinds`). */
  scanned: number;
  /** Log records the collector accepted. */
  shipped: number;
  /** Records the collector reported as rejected via OTLP partial success. */
  rejected: number;
  /** HTTP requests issued. */
  batches: number;
  /** `relay_cursors.last_message_id` after this pass. */
  cursor: number;
  /** Set when `status` is "failed": why nothing further was shipped. */
  error?: string;
}

/** A `messages` row, in outbox order. */
interface MessageRow {
  id: number;
  sender: string;
  kind: string;
  body: string;
  ts: string;
  occurrences: number;
}

interface SafehouseMessageRow extends MessageRow {
  token: Uint8Array | null;
}

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LEASE_MS = 60_000;
/** Cap on a collector error body quoted back in `RelayResult.error`. */
const ERROR_BODY_LIMIT = 500;
/** RFC 7230 token, i.e. what may legally be a header field name. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The cursor key for an endpoint: scheme, host, port and path only. Any query
 * string, fragment, or userinfo is dropped -- some collectors accept an
 * ingestion key as a URL parameter, and `target` is the one piece of relay
 * config that reaches disk.
 */
export function relayTarget(endpoint: string): string {
  const url = new URL(endpoint);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/**
 * True when `value` contains a C0 control character or DEL. Written as a code
 * point scan rather than a regex character class so the source stays plain
 * ASCII -- a literal control character embedded in a source file is invisible
 * to review and easy for an editor or a patch to mangle.
 */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Parse `SQUAD_RELAY_HEADERS` -- comma-separated `name=value` pairs, matching
 * the `OTEL_EXPORTER_OTLP_HEADERS` convention (e.g.
 * `signoz-ingestion-key=abc123`). Values are used verbatim after trimming; no
 * percent-decoding, so a value containing `,` or `=` beyond the first is not
 * expressible and a literal one is not silently mangled. Rejects anything that
 * is not a legal header name, and any value containing a control character, so
 * a malformed env var cannot smuggle a second header into the request.
 */
export function parseRelayHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw) return headers;
  for (const pair of raw.split(",")) {
    if (!pair.trim()) continue;
    const eq = pair.indexOf("=");
    if (eq < 0) throw new Error("relay: SQUAD_RELAY_HEADERS entries must be name=value");
    const name = pair.slice(0, eq).trim(),
      value = pair.slice(eq + 1).trim();
    if (!HEADER_NAME_RE.test(name))
      throw new Error(`relay: invalid header name in SQUAD_RELAY_HEADERS: ${name}`);
    // Deliberately does not echo the value: it is a credential.
    if (hasControlCharacter(value))
      throw new Error(`relay: header ${name} has a control character in its value`);
    headers[name] = value;
  }
  return headers;
}

/**
 * The room's name when `SQUAD_RELAY_ROOM_NAME` is unset: the directory holding
 * the room, i.e. the repository directory for the usual `<repo>/.squad` layout
 * (and the home directory name for the machine-global `~/.squad` fallback).
 * Derived from the resolved room path rather than from cwd or `git remote`, so
 * two worktrees of one repository -- which share a room -- also share a name,
 * with no subprocess on the delivery path.
 */
export function defaultRelayRoomName(dir: string = squadDir()): string {
  return basename(dirname(dir)) || basename(dir) || "squad";
}

/**
 * `SQUAD_RELAY_KINDS`: comma-separated message kinds to ship, shared by every
 * relay target. Empty or unset means "every kind", not "no kinds".
 */
function relayKinds(env: NodeJS.ProcessEnv): string[] | null {
  const kinds = (env.SQUAD_RELAY_KINDS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  return kinds.length ? kinds : null;
}

/**
 * Build a config from the environment, or null when relaying is off (no
 * `SQUAD_RELAY_ENDPOINT`). Throws only on config that is present but invalid:
 * a caller that set it wrongly wants to hear so, whereas an unset endpoint is
 * the normal state of every room.
 *
 *  - `SQUAD_RELAY_ENDPOINT`   OTLP logs endpoint (http/https), e.g.
 *                             `https://collector.example/v1/logs`
 *  - `SQUAD_RELAY_HEADERS`    `name=value,name=value` auth headers
 *  - `SQUAD_RELAY_ROOM_NAME`  override for `squad.room`
 *  - `SQUAD_RELAY_KINDS`      comma-separated message kinds to ship
 */
export function relayConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<RelayConfig> = {},
): RelayConfig | null {
  const endpoint = env.SQUAD_RELAY_ENDPOINT?.trim();
  if (!endpoint) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`relay: SQUAD_RELAY_ENDPOINT is not a URL: ${endpoint}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`relay: SQUAD_RELAY_ENDPOINT must be http(s), got ${url.protocol}`);
  const dir = squadDir();
  return {
    endpoint,
    headers: parseRelayHeaders(env.SQUAD_RELAY_HEADERS),
    room: env.SQUAD_RELAY_ROOM_NAME?.trim() || defaultRelayRoomName(dir),
    repoPath: dirname(dir),
    host: hostname(),
    kinds: relayKinds(env),
    target: relayTarget(endpoint),
    batchSize: DEFAULT_BATCH_SIZE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    leaseMs: DEFAULT_LEASE_MS,
    ...overrides,
  };
}

/** The file a room's safehouse relay target can be configured in, next to squad.db. */
export const SAFEHOUSE_CONFIG_FILE = "safehouse.json";

const SAFEHOUSE_FILE_KEYS = ["socket", "room", "persona"] as const;
const SAFEHOUSE_FILE_SHAPE =
  '{"socket": "<absolute socket path>", "room": "<matrix room>", "persona": "<persona>"}';
/** `[a-z0-9_]`, 1..=64 characters: the only persona safehoused's `hello` accepts. */
const SAFEHOUSE_PERSONA_RE = /^[a-z0-9_]{1,64}$/;
const DEFAULT_SAFEHOUSE_PERSONA = "squad";

type SafehouseFileConfig = Partial<Record<(typeof SAFEHOUSE_FILE_KEYS)[number], string>>;

/**
 * Read `<room>/safehouse.json`. An absent file is no target at all; a present
 * one that cannot be used is an error that names the file, never a silent
 * no-op -- someone who wrote a safehouse target for this room meant it.
 */
function readSafehouseFile(dir: string): SafehouseFileConfig {
  const file = join(dir, SAFEHOUSE_CONFIG_FILE);
  if (!existsSync(file)) return {};
  const fail: (why: string) => never = (why) => {
    throw new Error(`relay: invalid safehouse config at ${file}: ${why}. Expected ${SAFEHOUSE_FILE_SHAPE}`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    fail(`not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("the top level must be a JSON object");
  const config: SafehouseFileConfig = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(SAFEHOUSE_FILE_KEYS as readonly string[]).includes(key)) fail(`unknown key "${key}"`);
    if (typeof value !== "string" || !value.trim()) fail(`"${key}" must be a non-empty string`);
    config[key as (typeof SAFEHOUSE_FILE_KEYS)[number]] = value.trim();
  }
  return config;
}

/** The cursor key of a safehouse target: the daemon's socket and the room. */
export function safehouseTarget(socket: string, room: string): string {
  return `${SAFEHOUSE_TARGET_PREFIX}${socket} room=${room}`;
}

/** Every safehouse cursor key starts with this; `relayStatus()` lags by transport. */
const SAFEHOUSE_TARGET_PREFIX = "safehouse:";

/**
 * Build the safehouse target's config, or null when the room has none. The
 * same contract as `relayConfigFromEnv()`: absent means off, present but
 * unusable throws. Each key resolves as environment > `.squad/safehouse.json`
 * (in the room directory, next to squad.db):
 *
 *  - `SQUAD_RELAY_SAFEHOUSE_SOCKET`   safehoused's AF_UNIX socket, an absolute path
 *  - `SQUAD_RELAY_SAFEHOUSE_ROOM`     the Matrix room: id, name or alias
 *  - `SQUAD_RELAY_SAFEHOUSE_PERSONA`  hello persona (default `squad`), which
 *                                     safehoused's `personas` allowlist must name
 *
 * `SQUAD_RELAY_KINDS` and `SQUAD_RELAY_ROOM_NAME` apply to it as to the OTLP
 * target. Nothing here is a credential: the daemon is gated by its socket's
 * file permissions, so there is nothing to keep out of squad.db beyond what
 * `target` names.
 */
export function safehouseConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<SafehouseRelayConfig> = {},
  dir: string = squadDir(),
): SafehouseRelayConfig | null {
  const file = readSafehouseFile(dir);
  const socket = env.SQUAD_RELAY_SAFEHOUSE_SOCKET?.trim() || file.socket;
  const room = env.SQUAD_RELAY_SAFEHOUSE_ROOM?.trim() || file.room;
  const persona = env.SQUAD_RELAY_SAFEHOUSE_PERSONA?.trim() || file.persona || DEFAULT_SAFEHOUSE_PERSONA;
  if (!socket && !room) return null;
  if (!socket || !room)
    throw new Error(
      "relay: the safehouse target needs both a socket and a room -- set SQUAD_RELAY_SAFEHOUSE_SOCKET and " +
        `SQUAD_RELAY_SAFEHOUSE_ROOM, or "socket" and "room" in ${join(dir, SAFEHOUSE_CONFIG_FILE)}`,
    );
  if (!isAbsolute(socket))
    throw new Error(`relay: the safehouse socket must be an absolute path, got ${socket}`);
  if (!SAFEHOUSE_PERSONA_RE.test(persona))
    throw new Error(
      `relay: the safehouse persona "${persona}" must match [a-z0-9_]{1,64}: ` +
        "safehoused refuses any other hello persona",
    );
  if (hasControlCharacter(room)) throw new Error("relay: the safehouse room has a control character in it");
  return {
    socket,
    room,
    persona,
    squadRoom: env.SQUAD_RELAY_ROOM_NAME?.trim() || defaultRelayRoomName(dir),
    target: safehouseTarget(socket, room),
    kinds: relayKinds(env),
    batchSize: DEFAULT_BATCH_SIZE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    leaseMs: DEFAULT_LEASE_MS,
    ...overrides,
  };
}

/**
 * Every relay target the environment configures, OTLP first. Throws on the
 * first config that is present but invalid, like the two readers it composes.
 */
export function relayConfigsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: RelayOverrides = {},
): RelayTargetConfig[] {
  const targets: RelayTargetConfig[] = [];
  const otlp = relayConfigFromEnv(env, overrides.otlp);
  if (otlp) targets.push(otlp);
  const safehouse = safehouseConfigFromEnv(env, overrides.safehouse);
  if (safehouse) targets.push(safehouse);
  return targets;
}

function attr(key: string, value: string): OtlpAttribute {
  return { key, value: { stringValue: value } };
}
function intAttr(key: string, value: number): OtlpAttribute {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

/**
 * Nanoseconds-since-epoch for an OTLP timestamp. `messages.ts` is an ISO
 * string with millisecond precision; an unparseable one falls back to `now`
 * rather than emitting a record stamped 1970 (a collector may drop records
 * outside its retention window, which would lose the message entirely).
 */
function unixNano(ts: string, now: number): string {
  const ms = Date.parse(ts);
  return `${BigInt(Number.isFinite(ms) ? ms : now) * 1_000_000n}`;
}

/**
 * One OTLP log record per message row. The body is the message body verbatim;
 * everything a dashboard needs to slice by (room, repo, host, sender, kind)
 * is an attribute, and `squad.message_id` is the de-dupe key that makes
 * at-least-once delivery safe to display.
 */
export function toLogRecord(row: MessageRow, config: RelayConfig, now = Date.now()): OtlpLogRecord {
  const time = unixNano(row.ts, now);
  return {
    timeUnixNano: time,
    observedTimeUnixNano: `${BigInt(now) * 1_000_000n}`,
    severityNumber: 9, // INFO
    severityText: "INFO",
    body: { stringValue: row.body },
    attributes: [
      attr("squad.room", config.room),
      attr("squad.repo_path", config.repoPath),
      attr("squad.host", config.host),
      intAttr("squad.message_id", row.id),
      attr("squad.sender", row.sender),
      attr("squad.kind", row.kind),
      intAttr("squad.occurrences", row.occurrences),
    ],
  };
}

/** The full OTLP/HTTP+JSON `ExportLogsServiceRequest` for one batch. */
export function toExportRequest(records: OtlpLogRecord[], config: RelayConfig): unknown {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [attr("service.name", "squad"), attr("host.name", config.host)],
        },
        scopeLogs: [{ scope: { name: "squad" }, logRecords: records }],
      },
    ],
  };
}

/** The envelope-v1 `type`s a squad message ships as. */
export type SafehouseEnvelopeType = "chat" | "handoff" | "digest";

/**
 * One `send` RPC to safehoused, exactly the fields its `send` reads. `from`
 * is not among them on purpose: the daemon stamps it from the connection's
 * hello persona, so a client can never impersonate anyone.
 */
export type SafehouseSendRequest = {
  /** Per-connection request id, echoed by the reply. */
  id: number;
  op: "send";
  /** A room broadcast: the relay mirrors the room, it addresses nobody. */
  to: "*";
  type: SafehouseEnvelopeType;
  body: string;
  room: string;
};

/**
 * The envelope-v1 `type` a squad message kind ships as. `chat` and `handoff`
 * speak for themselves. Every `system` notice -- goal and review transitions
 * included -- is a `digest`: narration a reader is not expected to answer,
 * which an external waker should not act on either. A kind this build does
 * not know still reaches the room, as plain chat.
 */
function envelopeType(kind: string): SafehouseEnvelopeType {
  return kind === "handoff" ? "handoff" : kind === "system" ? "digest" : "chat";
}

/**
 * The idempotency key of one relayed message, as the last line of its body:
 * `[squad.message_id=<squad room>/<message id>]`. Delivery is at-least-once,
 * so a reader of the room de-duplicates by it, exactly as the OTLP dashboard
 * does by its `squad.message_id` attribute.
 *
 * It travels in the body because that is the only agent-set field the send
 * RPC carries for a non-`completion` type: `meta` is completion-only there
 * (refused on any other type), and a `task_id` per message would add an entry
 * per relayed message to the daemon's thread index for the life of its
 * process. The source id is persisted once per database, so retries keep
 * their key across restarts, directory moves and configuration changes.
 */
export function messageIdTag(sourceId: string, id: number): string {
  return `[squad.message_id=${sourceId}/${id}]`;
}

function relaySourceId(db: DatabaseSync, label: string): string {
  const select = db.prepare("SELECT source_id FROM relay_source WHERE singleton=1");
  const existing = select.get();
  if (existing) return existing.source_id as string;
  // Concurrent first passes (e.g. different destinations) must use the same winner.
  db.prepare("INSERT INTO relay_source VALUES (1, ?) ON CONFLICT(singleton) DO NOTHING")
    .run(`${encodeURIComponent(label)}@${randomUUID()}`);
  return select.get()!.source_id as string;
}

/** This database's relay source identity, or null while it has never relayed. Writes nothing. */
function readRelaySourceId(db: DatabaseSync): string | null {
  const row = db.prepare("SELECT source_id FROM relay_source WHERE singleton=1").get() as
    | { source_id: string }
    | undefined;
  return row?.source_id ?? null;
}

/**
 * Record the Matrix event a relayed message became (#433). Every send reply
 * adds `(room_id, remote_event_id)` without overwriting an earlier attempt's
 * event id, so retries keep both ids suppressed if either echoes back. Never
 * throws: a record that cannot be written costs the echo check, not the send.
 */
function recordOutboundEvent(
  db: DatabaseSync,
  messageId: number,
  roomId: string,
  eventId: unknown,
  target: string,
  nowIso: string,
): void {
  if (typeof eventId !== "string" || !eventId.trim()) return;
  try {
    db.prepare(
      "INSERT OR IGNORE INTO safehouse_events (room_id, remote_event_id, message_id, direction, target, recorded_at) " +
        "VALUES (?, ?, ?, 'outbound', ?, ?)",
    ).run(roomId, eventId.trim(), messageId, target, nowIso);
  } catch {
    // e.g. a closed db: the pass's own failure reporting takes over.
  }
}

/** True when `messageId` arrived inbound from this safehouse destination. */
function isInboundSafehouseRow(
  db: DatabaseSync,
  messageId: number,
  target: string,
  roomSpec: string,
  resolvedRoomId?: string,
): boolean {
  const row = resolvedRoomId
    ? db
        .prepare(
          "SELECT 1 FROM safehouse_events WHERE message_id = ? AND direction = 'inbound' " +
            "AND (target = ? OR room_id = ? OR room_id = ?) LIMIT 1",
        )
        .get(messageId, target, roomSpec, resolvedRoomId)
    : db
        .prepare(
          "SELECT 1 FROM safehouse_events WHERE message_id = ? AND direction = 'inbound' " +
            "AND (target = ? OR room_id = ?) LIMIT 1",
        )
        .get(messageId, target, roomSpec);
  return row !== undefined;
}

const MESSAGE_ID_TAG_RE = /^\[squad\.message_id=(.*)\/(\d+)\]$/;

/**
 * Read back the idempotency key of a relayed body ({@link messageIdTag}), or
 * null when it carries none. Only the last line is read: a message whose own
 * text ends with a look-alike tag is followed by the real one, so the tag a
 * reader sees is always the one the relay wrote.
 */
export function safehouseMessageId(body: string): { room: string; id: number } | null {
  const match = MESSAGE_ID_TAG_RE.exec(body.slice(body.lastIndexOf("\n") + 1));
  return match ? { room: match[1], id: Number(match[2]) } : null;
}

/**
 * Map one message row to its `send` request. Deterministic: the same row
 * always maps to the same request, so the retry of an unacknowledged message
 * is byte-identical to its first send.
 *
 * The body leads with the squad sender (`claude: hello room`) because every
 * relayed message otherwise looks like it came from the one hello persona,
 * and ends with the idempotency tag ({@link messageIdTag}) after a blank
 * line, so safehoused's Markdown rendering keeps it a paragraph of its own.
 */
export function toSendRequest(
  row: MessageRow,
  destination: { roomId: string; sourceId: string },
  id: number,
): SafehouseSendRequest {
  return {
    id,
    op: "send",
    to: "*",
    type: envelopeType(row.kind),
    body: `${row.sender}: ${row.body}\n\n${messageIdTag(destination.sourceId, row.id)}`,
    room: destination.roomId,
  };
}

/**
 * Acquire (or steal an expired) shipping lease for `target`, returning the
 * fencing token -- the exact `lease_expires` written -- or null when another
 * process holds a live one. A single statement, so two racing processes cannot
 * both observe a free lease: the upsert's `WHERE` is evaluated by SQLite under
 * the same write lock that applies the update, exactly like the
 * `UPDATE node_reviews ... WHERE lease_expires>?` runner lease in core.ts.
 */
function acquireLease(db: DatabaseSync, target: string, leaseMs: number, now: number): number | null {
  const token = now + leaseMs;
  const changed = db
    .prepare(
      "INSERT INTO relay_cursors (target, last_message_id, updated_at, lease_expires) VALUES (?, 0, NULL, ?) " +
        "ON CONFLICT(target) DO UPDATE SET lease_expires=excluded.lease_expires " +
        "WHERE relay_cursors.lease_expires<=?",
    )
    .run(target, token, now);
  return Number(changed.changes) > 0 ? token : null;
}

function readCursor(db: DatabaseSync, target: string): number {
  return relayCursor(db, target)?.last_message_id ?? 0;
}

/** Establish the prune floor for every destination before the first pass can advance it. */
export function registerRelayTargets(db: DatabaseSync, configs: RelayTargetConfig[]): void {
  // A single-target pass already creates its cursor when it claims the lease.
  if (configs.length < 2) return;
  const values = configs.map(() => "(?)").join(", ");
  db.prepare(`INSERT INTO relay_cursors (target) VALUES ${values} ON CONFLICT(target) DO NOTHING`)
    .run(...configs.map((config) => config.target));
}

/**
 * Advance the cursor, fenced by the lease token. Returns false when the lease
 * was lost (expired and taken by another process) -- the caller stops rather
 * than writing a cursor it no longer owns.
 */
function advanceCursor(
  db: DatabaseSync,
  target: string,
  id: number,
  token: number,
  nowIso: string,
): boolean {
  const changed = db
    .prepare(
      "UPDATE relay_cursors SET last_message_id=?, updated_at=? WHERE target=? AND lease_expires=?",
    )
    .run(id, nowIso, target, token);
  return Number(changed.changes) > 0;
}

/**
 * `advanceCursor()` for a pass that is answered per message. The cursor and
 * the lease move in one fenced statement, and the lease's new expiry becomes
 * the holder's next fencing token (a lease is fenced by the exact expiry it
 * wrote). So a backfill that outlives the lease granted at its start keeps a
 * token it can still use for as long as it keeps making progress, instead of
 * being stolen mid-pass. Returns that token, or null when the lease is gone.
 */
function advanceCursorRenewing(
  db: DatabaseSync,
  target: string,
  id: number,
  token: number,
  nowIso: string,
  leaseUntil: number,
): number | null {
  const changed = db
    .prepare(
      "UPDATE relay_cursors SET last_message_id=?, updated_at=?, lease_expires=? WHERE target=? AND lease_expires=?",
    )
    .run(id, nowIso, leaseUntil, target, token);
  return Number(changed.changes) > 0 ? leaseUntil : null;
}

/** Quote a collector's error body without assuming it is JSON, or large. */
async function errorDetail(response: Response): Promise<string> {
  let body = "";
  try {
    body = (await response.text()).trim().replace(/\s+/g, " ");
  } catch {
    body = "";
  }
  if (body.length > ERROR_BODY_LIMIT) body = `${body.slice(0, ERROR_BODY_LIMIT)}...`;
  return body ? `${response.status} ${response.statusText}: ${body}` : `${response.status} ${response.statusText}`;
}

/**
 * OTLP partial success: a 2xx whose body reports some records rejected. The
 * accepted ones are still accepted, so the cursor advances -- a rejected
 * record is a record the collector will never take, and re-sending it forever
 * would wedge the outbox. Any non-JSON (or empty) 2xx body means full success.
 */
async function rejectedCount(response: Response): Promise<number> {
  try {
    const text = (await response.text()).trim();
    if (!text) return 0;
    const parsed = JSON.parse(text) as { partialSuccess?: { rejectedLogRecords?: string | number } };
    return Number(parsed?.partialSuccess?.rejectedLogRecords ?? 0) || 0;
  } catch {
    return 0;
  }
}

/**
 * Ship every message past the cursor for `config.target`, in batches, and
 * report what happened. Never throws. Whichever transport `config` names, the
 * outbox, the cursor and the lease are the same.
 *
 * Semantics worth knowing:
 *  - **Cursor advances only after the target acknowledges.** For the OTLP
 *    target that is the collector accepting a batch (2xx); for the safehouse
 *    target, the daemon's `ok` reply to each message. A network error, a
 *    timeout, or any refusal stops the pass with `status: "failed"` and
 *    leaves the cursor where it was, so the next call re-sends the same rows.
 *  - **Filtered rows still advance the cursor.** With `SQUAD_RELAY_KINDS` set,
 *    a batch whose rows all filter out ships nothing and advances past them:
 *    the cursor tracks *considered*, not *sent*. Otherwise a room whose recent
 *    traffic is entirely excluded would re-scan the same rows on every pass
 *    forever, and flipping the filter later would back-fill kinds the operator
 *    had deliberately excluded.
 *  - **One shipper per target.** A live lease means a concurrent pass is
 *    already draining this outbox; this one returns `status: "lease-held"`
 *    having sent nothing, rather than duplicating its batch.
 */
export async function relayOnce(
  db: DatabaseSync,
  config: RelayTargetConfig,
  options: RelayOptions = {},
): Promise<RelayResult> {
  return isSafehouseConfig(config) ? safehousePass(db, config, options.signal) : relayPass(db, config, options.signal);
}

/** Options for `relayOnce()`. */
export interface RelayOptions {
  /**
   * Stop early (between batches, or by aborting an in-flight POST -- or, for
   * the safehouse target, an in-flight send). Progress already accepted by the
   * target keeps its cursor advance, so a stopped pass is safely resumable; an
   * interrupted request leaves its message unacknowledged and it is re-sent
   * next pass, exactly like any other failed request.
   */
  signal?: AbortSignal;
}

/**
 * Publish the result and release the lease in one fenced write. A stale
 * shipper cannot authorize a skip after another pass took over. Interrupts
 * leave the last diagnostic intact but never authorize a skip.
 * Best-effort: the engine's never-throws contract outranks bookkeeping.
 */
function finishPass(
  db: DatabaseSync,
  result: RelayResult,
  token: number,
  signal?: AbortSignal,
  failedMessage?: SafehouseMessageRow,
): void {
  try {
    if (signal?.aborted) {
      db.prepare("UPDATE relay_cursors SET lease_expires=0 WHERE target=? AND lease_expires=?").run(
        result.target,
        token,
      );
      return;
    }
    const failed = result.status === "failed";
    // Publish the ID only if this is still the same row, even if a system
    // notice has repeated or an import reused the numeric ID.
    db.prepare(
      "UPDATE relay_cursors SET lease_expires=0, last_error=?, last_error_at=?, " +
        "failed_message_id=(SELECT m.id FROM messages m LEFT JOIN relay_message_identities i ON i.message_id=m.id " +
        "WHERE m.id=? AND i.token IS ?) " +
        "WHERE target=? AND lease_expires=?",
    ).run(
      failed ? (result.error ?? "relay: pass failed") : null,
      failed ? new Date().toISOString() : null,
      failedMessage?.id ?? null,
      failedMessage?.token ?? null,
      result.target,
      token,
    );
  } catch {
    // e.g. the db was closed under a fire-and-forget pass: nothing to record into.
  }
}

/** A pass's result before it has done anything. */
function newRelayResult(target: string): RelayResult {
  return { target, status: "ok", scanned: 0, shipped: 0, rejected: 0, batches: 0, cursor: 0 };
}

/**
 * Take the shipping lease for a pass on `target`, so that two processes
 * cannot drain one outbox at once. Fills `result` for the two outcomes that
 * end a pass before it starts -- a db that cannot be written (`failed`) and a
 * lease another process holds (`lease-held`) -- and returns the fencing
 * token, or null in those two cases.
 */
function claimOutbox(db: DatabaseSync, target: string, leaseMs: number, result: RelayResult): number | null {
  try {
    const token = acquireLease(db, target, leaseMs, Date.now());
    if (token !== null) return token;
    result.status = "lease-held";
    result.cursor = readCursor(db, target);
  } catch (err) {
    // A closed or locked db: report it rather than break the never-throws contract.
    result.status = "failed";
    result.error = `relay: could not open the outbox for ${target}: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

async function relayPass(
  db: DatabaseSync,
  config: RelayConfig,
  signal: AbortSignal | undefined,
): Promise<RelayResult> {
  const result = newRelayResult(config.target);
  const token = claimOutbox(db, config.target, config.leaseMs, result);
  if (token === null) return result;
  try {
    let cursor = readCursor(db, config.target);
    result.cursor = cursor;
    const select = db.prepare(
      "SELECT id, sender, kind, body, ts, occurrences FROM messages WHERE id>? ORDER BY id LIMIT ?",
    );
    for (;;) {
      if (signal?.aborted) break;
      const rows = select.all(cursor, config.batchSize) as unknown as MessageRow[];
      if (!rows.length) break;
      result.scanned += rows.length;
      const batchEnd = Number(rows[rows.length - 1]!.id);
      const shipping = config.kinds ? rows.filter((r) => config.kinds!.includes(r.kind)) : rows;
      if (shipping.length) {
        const now = Date.now();
        const records = shipping.map((row) => toLogRecord(row, config, now));
        let response: Response;
        try {
          response = await fetch(config.endpoint, {
            method: "POST",
            headers: { "content-type": "application/json", ...config.headers },
            body: JSON.stringify(toExportRequest(records, config)),
            signal: signal
              ? AbortSignal.any([AbortSignal.timeout(config.timeoutMs), signal])
              : AbortSignal.timeout(config.timeoutMs),
          });
        } catch (err) {
          result.status = "failed";
          result.error = `relay: POST ${config.target} failed: ${err instanceof Error ? err.message : String(err)}`;
          return result;
        }
        result.batches += 1;
        if (!response.ok) {
          result.status = "failed";
          result.error = `relay: ${config.target} rejected the batch: ${await errorDetail(response)}`;
          return result;
        }
        const rejected = await rejectedCount(response);
        result.rejected += rejected;
        result.shipped += Math.max(0, records.length - rejected);
      }
      if (!advanceCursor(db, config.target, batchEnd, token, new Date().toISOString())) {
        result.status = "failed";
        result.error = `relay: lost the shipping lease for ${config.target} mid-pass`;
        return result;
      }
      cursor = batchEnd;
      result.cursor = cursor;
      if (rows.length < config.batchSize) break;
    }
    if (result.batches === 0 && result.scanned === 0) result.status = "empty";
    return result;
  } catch (err) {
    result.status = "failed";
    result.error = `relay: ${config.target}: ${err instanceof Error ? err.message : String(err)}`;
    return result;
  } finally {
    finishPass(db, result, token, signal);
  }
}

/** One reply line from safehoused. A reply echoes the request `id`. */
export interface SafehouseReply {
  id?: number;
  ok?: boolean;
  error?: string;
  degraded_from?: string;
  [key: string]: unknown;
}

/** Anything written to the daemon as one request line, identified by `id`. */
export type SafehouseRequest = { id: number } & Record<string, unknown>;

/** Why a request on a safehouse connection failed. */
export type SendFailureKind = "timeout" | "closed" | "transport";

export class SafehouseRequestError extends Error {
  constructor(
    message: string,
    readonly kind: SendFailureKind,
  ) {
    super(message);
  }
}

/**
 * Largest reply line a connection buffers, in characters. `fetch_media`
 * answers with the whole image as base64: 4/3 the decoded size, so about
 * 14 MiB for the daemon's 10 MiB cap, plus the JSON envelope around it.
 */
export const SAFEHOUSE_MAX_REPLY_LINE_CHARS = 16 * 1024 * 1024;

const overlongReplyLine = (): SafehouseRequestError =>
  new SafehouseRequestError(
    `safehoused sent a reply line longer than ${SAFEHOUSE_MAX_REPLY_LINE_CHARS} characters`,
    "transport",
  );

/**
 * One connection to the local safehoused: newline-delimited JSON, one request
 * in flight at a time. The daemon interleaves async push lines (`event` key,
 * no `id`) with its replies, so a push is skipped and a reply is matched by
 * `id`. Any failure -- a timeout, a closed connection, a reply that does not
 * match, an aborted pass -- fails the request in flight and takes the
 * connection down with it: a stream the relay can no longer line up with its
 * requests is not reused.
 *
 * One reply line can be large: `fetch_media` returns an image as base64, 4/3
 * the decoded size of the daemon's 10 MiB cap (#454). A line is therefore
 * assembled without rescanning what is already buffered, and bounded by
 * `SAFEHOUSE_MAX_REPLY_LINE_CHARS` so a daemon that never ends a line cannot
 * grow this process without limit.
 */
export class SafehouseConnection {
  private readonly socket: Socket;
  private buffer = "";
  /** The accepted `hello` reply, which advertises what this daemon can do. */
  hello: SafehouseReply = {};
  /** The first thing that went wrong; every later request reports it. */
  private failure: Error | null = null;
  private pending: {
    id: number;
    resolve: (reply: SafehouseReply) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private readonly onAbort: () => void;

  private constructor(
    socket: Socket,
    private readonly timeoutMs: number,
    private readonly signal?: AbortSignal,
  ) {
    this.socket = socket;
    this.onAbort = () => this.fail(new SafehouseRequestError("aborted", "transport"));
    signal?.addEventListener("abort", this.onAbort, { once: true });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (err) => this.fail(err));
    socket.on("close", () =>
      this.fail(new SafehouseRequestError("safehoused closed the connection", "closed")),
    );
  }

  /**
   * Open one authenticated connection (`connect` + `hello`). Closes the socket
   * on any setup failure. Shared by both outbound `send` and inbound `check`.
   */
  static async connect(
    config: SafehouseRelayConfig,
    signal?: AbortSignal,
  ): Promise<SafehouseConnection> {
    let socket: Socket;
    try {
      socket = await connectUnixSocket(config.socket, config.timeoutMs, signal);
    } catch (err) {
      throw signal?.aborted
        ? new Error(`relay: safehouse ${config.socket}: pass interrupted while connecting`)
        : unreachableError(config.socket, err);
    }
    const connection = new SafehouseConnection(socket, config.timeoutMs, signal);
    const hello = await connection.request({ id: 0, op: "hello", persona: config.persona }).catch(
      (err: Error) => {
        connection.close();
        throw signal?.aborted
          ? new Error(`relay: safehouse ${config.socket}: pass interrupted during the hello handshake`)
          : new Error(
              `relay: safehouse ${config.socket}: hello handshake failed: ` +
                `${err instanceof Error ? err.message : String(err)}`,
            );
      },
    );
    if (hello.ok !== true) {
      connection.close();
      throw new Error(
        `relay: safehoused rejected persona "${config.persona}": ${hello.error ?? "no reason given"}`,
      );
    }
    connection.hello = hello;
    return connection;
  }

  /**
   * Resolve a configured room spec (id, name, or alias) to its immutable
   * Matrix room id via the daemon's `members` op.
   */
  async resolveRoom(room: string, id: number): Promise<string> {
    // list_rooms omits aliases. Let the daemon resolve the spec exactly as
    // send does, then check and address the resulting immutable Matrix id.
    const resolved = await this.request({ id, op: "members", room });
    const roomId = resolved.room_id;
    if (resolved.ok !== true || typeof roomId !== "string" || !/^!\S+$/.test(roomId))
      throw new Error(`could not resolve room ${room}: ${resolved.error ?? "missing Matrix room id"}`);
    return roomId;
  }

  /**
   * Confirm that `roomId` has encryption enabled in `list_rooms`. Preserved on
   * every outbound connection before any room body leaves this machine.
   */
  async confirmEncrypted(roomId: string, id: number): Promise<void> {
    const listing = await this.request({ id, op: "list_rooms" });
    if (listing.ok !== true || !Array.isArray(listing.rooms))
      throw new Error(`could not check encryption for ${roomId}: ${listing.error ?? "missing room list"}`);
    const matches = listing.rooms.filter((room) => room?.room_id === roomId);
    if (matches.length !== 1 || matches[0].encrypted !== true)
      throw new Error(`encryption is unconfirmed for ${roomId}`);
  }

  /**
   * Open one authenticated connection and verify its outbound destination
   * (room resolution + encryption confirmation) before returning it to the
   * sender. Close the socket on any setup failure.
   */
  static async open(config: SafehouseRelayConfig, signal?: AbortSignal) {
    const connection = await SafehouseConnection.connect(config, signal);
    try {
      const roomId = await connection.resolveRoom(config.room, 1);
      await connection.confirmEncrypted(roomId, 2);
      return { connection, roomId };
    } catch (err) {
      connection.close();
      throw err;
    }
  }

  /**
   * Open one authenticated connection and resolve the configured room id for
   * scoping inbound `check` envelopes. Close the socket on any setup failure.
   */
  static async openForInbound(config: SafehouseRelayConfig, signal?: AbortSignal) {
    const connection = await SafehouseConnection.connect(config, signal);
    try {
      const roomId = await connection.resolveRoom(config.room, 1);
      return { connection, roomId };
    } catch (err) {
      connection.close();
      throw err;
    }
  }

  /** Peek without advancing, or consume at most a previously saved page. */
  async check(id: number, mode: { peek: true } | { limit: number }) {
    const reply = await this.request({ id, op: "check", ...mode });
    if (reply.ok !== true) throw new Error(`refused check: ${reply.error ?? "no reason given"}`);
    if (!Array.isArray(reply.messages) || reply.advanced !== ("limit" in mode)) {
      throw new Error("invalid check reply: expected messages and the requested cursor mode");
    }
    return {
      entries: reply.messages as unknown[],
      remaining: reply.more_available === true ? Math.max(1, Number(reply.remaining) || 0) : 0,
    };
  }

  /** Write one request line and resolve with the reply that echoes its `id`. */
  request(request: SafehouseRequest, onWrite?: () => void): Promise<SafehouseReply> {
    // The pass may have been aborted between the connection opening and now.
    if (this.signal?.aborted && !this.failure) this.onAbort();
    if (!this.socket.writable && !this.failure) {
      this.fail(new SafehouseRequestError("safehoused closed the connection", "closed"));
    }
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new Error("relay: a safehouse request is already in flight"));
    return new Promise<SafehouseReply>((resolve, reject) => {
      const line = `${JSON.stringify(request)}\n`;
      const timer = setTimeout(
        () => this.fail(new SafehouseRequestError(`no reply within ${this.timeoutMs}ms`, "timeout")),
        this.timeoutMs,
      );
      this.pending = { id: request.id, resolve, reject, timer };
      this.socket.write(line, (err) => {
        if (err) this.fail(err);
      });
      // Even a queued write may reach the daemon before the connection fails.
      onWrite?.();
    });
  }

  close(): void {
    this.detach();
    this.socket.destroy();
  }

  private onData(chunk: string): void {
    for (;;) {
      const nl = chunk.indexOf("\n");
      if (nl < 0) {
        this.buffer += chunk;
        if (this.buffer.length > SAFEHOUSE_MAX_REPLY_LINE_CHARS) this.fail(overlongReplyLine());
        return;
      }
      const line = this.buffer + chunk.slice(0, nl);
      this.buffer = "";
      if (line.length > SAFEHOUSE_MAX_REPLY_LINE_CHARS) {
        this.fail(overlongReplyLine());
        return;
      }
      chunk = chunk.slice(nl + 1);
      this.onLine(line);
      if (this.failure) return;
    }
  }

  private onLine(line: string): void {
    if (this.failure) return;
    const text = line.trim();
    if (!text) return;
    const bad = (why: string): void =>
      this.fail(new SafehouseRequestError(`safehoused ${why}: ${text.slice(0, 100)}`, "transport"));
    let reply: SafehouseReply;
    try {
      reply = JSON.parse(text) as SafehouseReply;
    } catch {
      return bad("sent a line that is not JSON");
    }
    if (!reply || typeof reply !== "object") return bad("sent a line that is not a JSON object");
    // An async push of a room event: not a reply, and never ours to act on.
    if ("event" in reply) return;
    const pending = this.pending;
    if (!pending || reply.id !== pending.id) {
      return bad(`replied with id ${JSON.stringify(reply.id)} where request ${pending?.id ?? "none"} was expected`);
    }
    this.pending = null;
    clearTimeout(pending.timer);
    pending.resolve(reply);
  }

  private fail(err: Error): void {
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.failure ??= err;
    this.detach();
    this.socket.destroy();
  }

  private detach(): void {
    this.signal?.removeEventListener("abort", this.onAbort);
  }
}

/** Connect to an `AF_UNIX` socket, giving up after `timeoutMs` or on `signal`. */
function connectUnixSocket(socketPath: string, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SafehouseRequestError("aborted", "transport"));
      return;
    }
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) {
        socket.destroy();
        reject(err);
      } else resolve(socket);
    };
    const onAbort = (): void => finish(new SafehouseRequestError("aborted", "transport"));
    const timer = setTimeout(() => finish(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    // Stays attached for the connection's life: a socket with no error
    // listener throws on the first one.
    socket.on("error", (err) => finish(err));
    socket.once("connect", () => finish(null));
  });
}

/**
 * Why the daemon's socket could not be reached, in the operator's terms.
 * Node's own message (`connect ENOENT /path`) follows in parentheses.
 */
function unreachableError(socketPath: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const detail = err instanceof Error ? err.message : String(err);
  const cause =
    code === "ENOENT"
      ? "no safehouse daemon is listening there; the socket file does not exist"
      : code === "ECONNREFUSED"
        ? "nothing is listening there; a stopped daemon left its socket file behind"
        : code === "EACCES" || code === "EPERM"
          ? "this user is not permitted to connect"
          : null;
  return new Error(
    `relay: safehouse ${socketPath} unreachable: ${cause ? `${cause} (${detail})` : detail}`,
  );
}

/** The `error` of a pass whose send of message `id` could not complete. */
function sendFailure(
  config: SafehouseRelayConfig,
  id: number,
  err: unknown,
  signal: AbortSignal | undefined,
  sendStarted: boolean,
): string {
  if (signal?.aborted) return `relay: ${config.target}: pass interrupted at message #${id}`;
  const detail = err instanceof Error ? err.message : String(err);
  if (!sendStarted) return `relay: safehouse ${config.target} could not write message #${id}: ${detail}`;
  const unknown = "whether it reached the room is unknown, so it will be sent again";
  if (err instanceof SafehouseRequestError && err.kind === "timeout")
    return (
      `relay: safehouse ${config.target} did not acknowledge message #${id} within ${config.timeoutMs}ms; ` +
      unknown
    );
  if (err instanceof SafehouseRequestError && err.kind === "closed")
    return `relay: safehouse ${config.target} closed the connection before acknowledging message #${id}; ${unknown}`;
  return `relay: safehouse ${config.target}: ${detail} (message #${id})`;
}

/**
 * `relayPass()` for the safehouse target. A pass uses one connection:
 * `hello`, destination resolution and encryption verification, then one
 * `send` per eligible message, oldest first. The cursor moves to a
 * message only once the daemon has answered `ok` for it (or the row was
 * filtered out by `kinds`), so a failure of any kind leaves that message and
 * everything after it to the next pass. Nothing is retried inside the pass:
 * a daemon that is down would only make it wait longer.
 *
 * A message that arrived *from* the target (`safehouse_events.direction` is
 * `inbound`, #433) is never sent back into the room it came from; like a row
 * filtered out by `kinds`, it still advances the cursor, so it neither blocks
 * the outbox nor counts as lag.
 */
async function safehousePass(
  db: DatabaseSync,
  config: SafehouseRelayConfig,
  signal: AbortSignal | undefined,
): Promise<RelayResult> {
  const result = newRelayResult(config.target);
  // Before any connection is attempted, so that a daemon which is down still
  // leaves the cursor row behind to hold its unshipped messages.
  let token = claimOutbox(db, config.target, config.leaseMs, result);
  if (token === null) return result;
  let session: { connection: SafehouseConnection; roomId: string; sourceId: string } | undefined;
  let unacknowledged: SafehouseMessageRow | undefined;
  try {
    let cursor = readCursor(db, config.target);
    result.cursor = cursor;
    const select = db.prepare(
      "SELECT m.id, m.sender, m.kind, m.body, m.ts, m.occurrences, i.token " +
        "FROM messages m LEFT JOIN relay_message_identities i ON i.message_id=m.id WHERE m.id>? ORDER BY m.id LIMIT ?",
    );
    let nextId = 3; // hello, members and list_rooms take 0..2
    for (;;) {
      if (signal?.aborted) break;
      const rows = select.all(cursor, config.batchSize) as unknown as SafehouseMessageRow[];
      if (!rows.length) break;
      result.scanned += rows.length;
      result.batches += 1;
      for (const row of rows) {
        if (signal?.aborted) break;
        const eligibleKind = !config.kinds || config.kinds.includes(row.kind);
        let shouldSend =
          eligibleKind && !isInboundSafehouseRow(db, row.id, config.target, config.room, session?.roomId);
        if (shouldSend) {
          if (!session) {
            const sourceId = relaySourceId(db, config.squadRoom);
            session = { sourceId, ...(await SafehouseConnection.open(config, signal)) };
          }
          if (isInboundSafehouseRow(db, row.id, config.target, config.room, session.roomId)) {
            shouldSend = false;
          }
        }
        if (shouldSend && session) {
          let reply: SafehouseReply;
          try {
            reply = await session.connection.request(toSendRequest(row, session, nextId++), () => {
              unacknowledged = row;
            });
          } catch (err) {
            result.status = "failed";
            result.error = sendFailure(config, row.id, err, signal, unacknowledged !== undefined);
            return result;
          }
          if (reply.ok !== true) {
            result.status = "failed";
            result.rejected += 1;
            result.error =
              `relay: ${config.target} rejected message #${row.id}: ${reply.error ?? "no reason given"}`;
            return result;
          }
          unacknowledged = undefined;
          const nowIso = new Date().toISOString();
          const replyRoomId =
            typeof reply.room_id === "string" && /^!\S+$/.test(reply.room_id.trim())
              ? reply.room_id.trim()
              : session.roomId;
          recordOutboundEvent(db, row.id, replyRoomId, reply.event_id, config.target, nowIso);
          result.shipped += 1;
        }
        const renewed = advanceCursorRenewing(
          db,
          config.target,
          row.id,
          token,
          new Date().toISOString(),
          Date.now() + config.leaseMs,
        );
        if (renewed === null) {
          result.status = "failed";
          result.error = `relay: lost the shipping lease for ${config.target} mid-pass`;
          return result;
        }
        token = renewed;
        cursor = row.id;
        result.cursor = cursor;
      }
      if (rows.length < config.batchSize) break;
    }
    if (result.batches === 0 && result.scanned === 0) result.status = "empty";
    return result;
  } catch (err) {
    result.status = "failed";
    const detail = err instanceof Error ? err.message : String(err);
    result.error = detail.startsWith("relay: ") ? detail : `relay: ${config.target}: ${detail}`;
    return result;
  } finally {
    session?.connection.close();
    finishPass(db, result, token, signal, unacknowledged);
  }
}

function relayCursor(db: DatabaseSync, target: string) {
  return db.prepare("SELECT * FROM relay_cursors WHERE target=?").get(target) as
    | {
        last_message_id: number;
        updated_at: string | null;
        lease_expires: number;
        last_error: string | null;
        last_error_at: string | null;
        failed_message_id: number | null;
      }
    | undefined;
}

/** Count everything this cursor protects, including rows also held by other targets. */
export function forgetRelayTarget(db: DatabaseSync, target: string, configs: RelayTargetConfig[]): number {
  if (configs.some((config) => config.target === target)) throw new Error("relay: cannot forget a configured target");
  return immediate(db, () => {
    const row = relayCursor(db, target);
    if (!row) throw new Error("relay: unknown target");
    if (row.lease_expires > Date.now()) throw new Error("relay: target has a live shipping lease");
    const held = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id>?").get(row.last_message_id);
    db.prepare("DELETE FROM relay_cursors WHERE target=?").run(target);
    return Number(held!.n);
  });
}

function safehouseRoomSpec(target: string): string {
  const index = target.lastIndexOf(" room=");
  return index < 0 ? "" : target.slice(index + " room=".length);
}

/** Distinguish sockets serving the same room without sending a local path to the archive. */
function safehouseLabel(target: string): string {
  const key = createHash("sha256").update(target).digest("hex").slice(0, 12);
  return `safehouse:${key} room=${safehouseRoomSpec(target)}`;
}

/** Advance one failed send and post its system notice in the same transaction. */
export function skipRelayMessage(db: DatabaseSync, target: string, id: number): string {
  if (!target.startsWith(SAFEHOUSE_TARGET_PREFIX))
    throw new Error("relay: cannot skip a single message on OTLP because it acknowledges whole batches");
  return immediate(db, () => {
    // Snapshot the failure under the write lock before acquiring the lease clears it.
    const row = relayCursor(db, target);
    if (!row) throw new Error("relay: unknown target");
    const token = acquireLease(db, target, DEFAULT_LEASE_MS, Date.now());
    if (token === null) throw new Error("relay: target has a live shipping lease");
    // Older shippers can overwrite the diagnostic after releasing their lease.
    if (row.failed_message_id !== id)
      throw new Error(`relay: the last pass did not fail sending message #${id}`);
    // Safehouse advances even past filtered rows, so a failed send must be
    // the very next stored row. Recheck eligibility against today's filters.
    const next = db.prepare("SELECT id, kind FROM messages WHERE id>? ORDER BY id LIMIT 1").get(row.last_message_id);
    const kinds = relayKinds(process.env);
    if (
      next?.id !== id ||
      (kinds && !kinds.includes(String(next.kind))) ||
      isInboundSafehouseRow(db, id, target, safehouseRoomSpec(target))
    ) {
      throw new Error(`relay: message #${id} is not the next message this target would send`);
    }

    const now = new Date().toISOString();
    const updated = db
      .prepare(
        "UPDATE relay_cursors SET last_message_id=?, updated_at=?, lease_expires=0, last_error=NULL, last_error_at=NULL " +
          "WHERE target=? AND lease_expires=?",
      )
      .run(id, now, target, token);
    if (!updated.changes) throw new Error("relay: lost the shipping lease");
    const notice = `Skipped message #${id} for ${safehouseLabel(target)}. Delivery was not confirmed.`;
    db.prepare("INSERT INTO messages (sender, kind, body, ts) VALUES ('relay', 'system', ?, ?)").run(notice, now);
    return notice;
  });
}

/** What `squad relay status` reports for one target. */
export interface RelayTargetStatus {
  target: string;
  noticeLabel: string | null;
  failedMessageId: number | null;
  /** `relay_cursors.last_message_id`; 0 for a target that never shipped. */
  cursor: number;
  /** When the cursor last moved, or null. */
  updatedAt: string | null;
  /** Messages past the cursor that a pass would ship (after `kinds`). */
  lag: number;
  /** Stored diagnostic text, which older shippers can change after releasing the lease. */
  lastError: string | null;
  lastErrorAt: string | null;
  /** A shipping lease is live right now (a pass is in flight somewhere). */
  leaseHeld: boolean;
}

/**
 * Read-only status for `target`: where its cursor is, how far behind the
 * room it is, and why the last pass failed (if it did). Never writes, so a
 * target that has never shipped reports cursor 0 without creating a row.
 * `kinds` narrows the lag count to what a pass would actually send, and a
 * safehouse target's lag leaves out the messages it pulled from its own room,
 * which a pass skips.
 */
export function relayStatus(
  db: DatabaseSync,
  target: string,
  kinds: string[] | null = null,
  now = Date.now(),
): RelayTargetStatus {
  const row = relayCursor(db, target);
  const cursor = row ? Number(row.last_message_id) : 0;
  const isSafehouse = target.startsWith(SAFEHOUSE_TARGET_PREFIX);
  const roomSpec = isSafehouse ? safehouseRoomSpec(target) : "";
  const fromRoom = isSafehouse
    ? " AND NOT EXISTS (SELECT 1 FROM safehouse_events e WHERE e.message_id = messages.id AND e.direction = 'inbound' AND (e.target = ? OR e.room_id = ?))"
    : "";
  const lagArgs: Array<string | number> = isSafehouse ? [cursor, target, roomSpec] : [cursor];
  const lagRow = (
    kinds && kinds.length
      ? db
          .prepare(
            `SELECT COUNT(*) AS n FROM messages WHERE id>?${fromRoom} AND kind IN (${kinds.map(() => "?").join(",")})`,
          )
          .get(...lagArgs, ...kinds)
      : db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE id>?${fromRoom}`).get(...lagArgs)
  ) as { n: number };
  return {
    target,
    noticeLabel: isSafehouse ? safehouseLabel(target) : null,
    failedMessageId: row?.failed_message_id ?? null,
    cursor,
    updatedAt: row?.updated_at ?? null,
    lag: Number(lagRow.n),
    lastError: row?.last_error ?? null,
    lastErrorAt: row?.last_error_at ?? null,
    leaseHeld: row ? Number(row.lease_expires) > now : false,
  };
}

/** All stored targets, including those absent from this process's configuration. */
export function relayKnownTargets(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT target FROM relay_cursors ORDER BY target").all() as unknown as {
      target: string;
    }[]
  ).map((r) => r.target);
}

/** Overall budget for an opportunistic inbound pull, including setup and pagination. */
const SAFEHOUSE_SYNC_TIMEOUT_MS = 3_000;
/** Pulls per sync. The daemon caps one `check` reply and says whether more remain. */
const SAFEHOUSE_SYNC_MAX_PAGES = 100;
/** The envelope version this build inserts; any other is left alone. */
const SAFEHOUSE_ENVELOPE_VERSION = 1;
const SAFEHOUSE_SYNC_WARNING = "safehouse inbound sync skipped";
const MATRIX_USER_ID_RE = /^@([^:\s@]+):(\S+)$/;
const QUALIFIED_SENDER_RE = /^[^@\s]+@[^@\s]+$/;

/** What one inbound pull did. Never throws; a pull that cannot reach the daemon is `failed` with a `warning`. */
export interface SafehouseSyncOutcome {
  /** `disabled`: the room has no safehouse target, so there is nothing to pull. */
  status: "disabled" | "ok" | "failed";
  target: string | null;
  /** The Matrix room id the envelopes were scoped to, once the daemon resolved it. */
  roomId: string | null;
  /** Entries the daemon handed over, in scope or not. */
  pulled: number;
  inserted: number;
  /** A repeated Matrix event, a tagged retry, or an echo of this room's own send. */
  deduped: number;
  /** Another room's mail, an applied redaction notice, or not a usable envelope of the supported version. */
  ignored: number;
  /** Entries the daemon still holds because the pull stopped early. */
  remaining: number;
  error?: string;
  /** Non-fatal warning when the pull stops early, including when the shared inbox fills up. */
  warning?: string;
}

/** One envelope of a `check` reply, ready to insert or record as a suppressed outbound echo. */
type ParsedInboundEntry =
  | {
      kind: "message";
      eventId: string;
      retryKey: string | null;
      sender: string;
      messageKind: MessageKind;
      body: string;
    }
  | {
      kind: "echo";
      eventId: string;
      localMessageId: number;
    }
  | {
      /** A Matrix redaction: removes the inbound copy of `redacts` in this room. */
      kind: "redact";
      eventId: string;
      redacts: string;
    };

/** Why a `check` entry is skipped without touching `safehouse_events`. */
type IgnoredReason = "unsupported";
type DeferredEntry = { kind: "defer"; roomId: string; eventId: string; redacts?: string };

export interface SafehouseSyncOptions {
  signal?: AbortSignal;
  /** Receives the ids of the messages a pull inserted, after they are committed. */
  onInserted?: (messageIds: number[]) => void;
}

const emptySync = (): SafehouseSyncOutcome => ({
  status: "disabled",
  target: null,
  roomId: null,
  pulled: 0,
  inserted: 0,
  deduped: 0,
  ignored: 0,
  remaining: 0,
});

function syncFailure(outcome: SafehouseSyncOutcome, target: string | null, err: unknown): SafehouseSyncOutcome {
  outcome.status = "failed";
  outcome.target = target;
  const detail = err instanceof Error ? err.message : String(err);
  outcome.error = detail.startsWith("relay: ") ? detail : `relay: ${target ?? "safehouse"}: inbound check failed: ${detail}`;
  outcome.warning = `${SAFEHOUSE_SYNC_WARNING}: ${outcome.error.replace(/^relay: /, "")}`;
  return outcome;
}

const tighten = (value: string): string => value.trim().replace(/\s+/g, "-");

/**
 * Qualified sender attribution for an inbound safehouse envelope (#433):
 * `<from>@<host-or-matrix>`, matching `src/routing.ts`'s `<persona>@<label>`
 * convention so a remote sender can never collide with a local persona
 * (`PERSONA_PATTERN` forbids `@`) and `check()`'s self-suppression never hides
 * remote replies.
 */
export function qualifySafehouseSender(from: unknown, sender: unknown): string {
  const rawFrom = typeof from === "string" ? tighten(from) : "";
  const rawSender = typeof sender === "string" ? tighten(sender) : "";

  if (QUALIFIED_SENDER_RE.test(rawFrom)) return rawFrom;

  const fromMxid = MATRIX_USER_ID_RE.exec(rawFrom);
  if (fromMxid) {
    if (!rawSender || rawSender === rawFrom) return `${fromMxid[1]}@${fromMxid[2]}`;
    const host = rawSender.replace(/^@+|@+$/g, "");
    return `${fromMxid[1]}@${host || fromMxid[2]}`;
  }

  if (!rawFrom) {
    const senderMxid = MATRIX_USER_ID_RE.exec(rawSender);
    if (senderMxid) return `${senderMxid[1]}@${senderMxid[2]}`;
    const bare = rawSender.replace(/^@+|@+$/g, "");
    if (!bare) return "unknown@matrix";
    return QUALIFIED_SENDER_RE.test(bare) ? bare : `${bare}@matrix`;
  }

  const actor = rawFrom.replace(/^@+|@+$/g, "") || "unknown";
  const qualifier = rawSender.replace(/^@+|@+$/g, "");
  return `${actor}@${qualifier || "matrix"}`;
}

/** The squad `kind` an envelope `type` is stored as: the relay's mapping (`envelopeType`) read backwards. */
function inboundKind(type: string): MessageKind {
  return type === "handoff" ? "handoff" : type === "digest" ? "system" : "chat";
}

/**
 * Read one `check` entry. The daemon files every room's mail into the
 * persona's mailbox, so an entry of another room is deferred here; a
 * redaction notice removes the stored copy of the event it redacts (a
 * redaction of another room is deferred like any other mail). A body that ends in this
 * room's own idempotency tag is an echo of a send the relay made, kept out
 * whether or not its send reply was ever recorded (a reply can be lost while
 * the event still reached the room); another room's tag is stripped from the
 * body as transport metadata when it is the body's last line, and kept when
 * it is the body's only line.
 */
function readInboundEntry(
  raw: unknown,
  roomId: string,
  sourceId: string | null,
): ParsedInboundEntry | DeferredEntry | IgnoredReason {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unsupported";
  const entry = raw as Record<string, unknown>;
  const entryRoom = typeof entry.room_id === "string" ? entry.room_id.trim() : "";
  if (!/^!\S+$/.test(entryRoom)) return "unsupported";
  const eventId = typeof entry.event_id === "string" ? entry.event_id.trim() : "";
  if (!eventId || eventId.length > 255 || hasControlCharacter(eventId)) return "unsupported";
  if (entry.redaction != null) {
    const redaction = entry.redaction;
    const redacts =
      redaction && typeof redaction === "object" && !Array.isArray(redaction)
        ? (redaction as Record<string, unknown>).redacts
        : null;
    const target = typeof redacts === "string" ? redacts.trim() : "";
    if (!target || target.length > 255 || hasControlCharacter(target)) return "unsupported";
    if (entryRoom !== roomId) return { kind: "defer", roomId: entryRoom, eventId, redacts: target };
    return { kind: "redact", eventId, redacts: target };
  }
  const envelope =
    entry.envelope && typeof entry.envelope === "object" && !Array.isArray(entry.envelope)
      ? (entry.envelope as Record<string, unknown>)
      : null;
  if (!envelope) return "unsupported";
  if (envelope.v !== undefined && envelope.v !== SAFEHOUSE_ENVELOPE_VERSION) return "unsupported";
  const body = typeof envelope.body === "string" ? envelope.body : null;
  if (body === null || !body.trim()) return "unsupported";
  if (entryRoom !== roomId) return { kind: "defer", roomId: entryRoom, eventId };

  const tag = safehouseMessageId(body);
  if (sourceId !== null && tag !== null && tag.room === sourceId) {
    return { kind: "echo", eventId, localMessageId: tag.id };
  }

  const type = typeof envelope.type === "string" && envelope.type.trim() ? envelope.type.trim() : "chat";
  const sender = qualifySafehouseSender(envelope.from, entry.sender);
  const lastNewline = body.lastIndexOf("\n");
  const tagged = tag !== null && lastNewline !== -1;
  let text = tagged ? body.slice(0, lastNewline).replace(/\n+$/, "") : body;
  if (!text.trim()) return "unsupported";
  // The CLI text form of a system row omits `<sender>`, so a remote digest names its author in the body.
  if (type === "digest") text = `${sender}: ${text}`;
  if (type === "handoff") text = formatHandoff(text);
  const messageKind = inboundKind(type);
  // The tag is untrusted. Bind its exact source and number to the qualified
  // sender and stored content without retaining deleted message text.
  const retryKey = tagged
    ? createHash("sha256").update(JSON.stringify([sender, body.slice(lastNewline + 1), messageKind, text])).digest("hex")
    : null;
  return { kind: "message", eventId, retryKey, sender, messageKind, body: text };
}

function prepareInboundStatements(db: DatabaseSync) {
  return {
    seen: db.prepare("SELECT 1 FROM safehouse_events WHERE room_id = ? AND remote_event_id = ?"),
    // A restore can leave some copies detached. Prefer a live link, but a
    // row with a NULL message_id still suppresses replay after deletion.
    retry: db.prepare(`SELECT message_id FROM safehouse_events
      WHERE room_id = ? AND retry_key = ? AND direction = 'inbound' ORDER BY message_id DESC LIMIT 1`),
    insertMessage: db.prepare(
      "INSERT INTO messages (sender, kind, body, ts, occurrences, session_id) VALUES (?, ?, ?, ?, 1, NULL)",
    ),
    insertEvent: db.prepare(`INSERT INTO safehouse_events
      (room_id, remote_event_id, message_id, direction, target, recorded_at, retry_key) VALUES (?, ?, ?, ?, ?, ?, ?)`),
    markRedacted: db.prepare(`INSERT INTO safehouse_events (room_id, remote_event_id, direction, target, recorded_at, redacted)
      VALUES (?, ?, 'inbound', ?, ?, 1)
      ON CONFLICT (room_id, remote_event_id) DO UPDATE SET redacted = 1
      WHERE safehouse_events.direction = 'inbound'
      RETURNING message_id, retry_key`),
    linkRedacted: db.prepare(`UPDATE safehouse_events SET retry_key = ?
      WHERE room_id = ? AND remote_event_id = ? AND direction = 'inbound' AND redacted = 1 AND retry_key IS NULL
      RETURNING message_id, retry_key`),
    redactEvent: db.prepare(`DELETE FROM messages WHERE id = ? OR id IN (
      SELECT message_id FROM safehouse_events WHERE room_id = ? AND retry_key = ? AND direction = 'inbound'
    )`),
  };
}

/**
 * Store a page's envelopes, each with its `remote_event_id`, in one write
 * transaction. Both duplicate checks run under `BEGIN IMMEDIATE`, so two
 * processes pulling the same mailbox cannot both insert an envelope.
 */
function ingestInboundPage(
  db: DatabaseSync,
  sql: ReturnType<typeof prepareInboundStatements>,
  batch: ParsedInboundEntry[],
  roomId: string,
  target: string,
): { insertedIds: number[]; deduped: number } {
  const insertedIds: number[] = [];
  let deduped = 0;
  if (!batch.length) return { insertedIds, deduped };
  // A synchronous five-second SQLite lock wait would defeat the caller's
  // socket deadline. A busy room can retry this same durable page later.
  const busyMs = Number(db.prepare("PRAGMA busy_timeout").get()!.timeout);
  db.exec("PRAGMA busy_timeout = 0");
  try {
    db.exec("BEGIN IMMEDIATE");
  } finally {
    db.exec(`PRAGMA busy_timeout = ${busyMs}`);
  }
  try {
    const ts = new Date().toISOString();
    // Apply controls first so a page containing both a body and its redaction
    // never inserts that body. Unknown targets still need a replay marker.
    for (const item of batch) {
      if (item.kind === "redact") {
        const row = sql.markRedacted.get(roomId, item.redacts, target, ts);
        if (row) sql.redactEvent.run(row.message_id, roomId, row.retry_key);
      }
    }
    // A notice can precede its body, even on an earlier page. Learn the
    // target's key before inserting any other copy on this page.
    for (const item of batch) {
      if (item.kind === "message" && item.retryKey) {
        const row = sql.linkRedacted.get(item.retryKey, roomId, item.eventId);
        if (row) sql.redactEvent.run(row.message_id, roomId, row.retry_key);
      }
    }
    for (const item of batch) {
      if (item.kind === "redact") continue;
      if (sql.seen.get(roomId, item.eventId)) {
        deduped += 1;
        continue;
      }
      if (item.kind === "echo") {
        sql.insertEvent.run(roomId, item.eventId, item.localMessageId, "outbound", target, ts, null);
        deduped += 1;
        continue;
      }
      const copy = item.retryKey && sql.retry.get(roomId, item.retryKey);
      if (copy) {
        sql.insertEvent.run(roomId, item.eventId, copy.message_id, "inbound", target, ts, item.retryKey);
        deduped += 1;
        continue;
      }
      const id = Number(sql.insertMessage.run(item.sender, item.messageKind, item.body, ts).lastInsertRowid);
      sql.insertEvent.run(roomId, item.eventId, id, "inbound", target, ts, item.retryKey);
      insertedIds.push(id);
    }
    db.exec("COMMIT");
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
  return { insertedIds, deduped };
}

/**
 * Pull the persona's pending envelopes from safehoused and insert the ones
 * for the configured room (#433), oldest first. Reuses `SafehouseConnection`
 * (`hello` + room resolution via `members`, then `check` pagination). Each
 * page is committed before the next is requested, and `safehouse_events`
 * deduplicates by Matrix event id and tagged message within the room.
 * Never throws.
 */
export async function syncSafehouseInbound(
  db: DatabaseSync,
  config: SafehouseRelayConfig,
  options: SafehouseSyncOptions = {},
): Promise<SafehouseSyncOutcome> {
  const result: SafehouseSyncOutcome = { ...emptySync(), status: "ok", target: config.target };
  let session: { connection: SafehouseConnection; roomId: string };
  try {
    session = await SafehouseConnection.openForInbound(config, options.signal);
  } catch (err) {
    return syncFailure(result, config.target, err);
  }
  result.roomId = session.roomId;
  try {
    const sql = prepareInboundStatements(db);
    await withSafehouseInbox(config.socket, config.persona, config.timeoutMs, options.signal, async (inbox) => {
      const receive = (entries: unknown[]) => {
        // The first outbound send may have created the source while this page was in flight.
        const sourceId = readRelaySourceId(db);
        const batch: ParsedInboundEntry[] = [];
        const deferred: DeferredEnvelope[] = [];
        for (const [index, raw] of entries.entries()) {
          const parsed = readInboundEntry(raw, session.roomId, sourceId);
          if (typeof parsed === "string") {
            result.ignored++;
          } else if (parsed.kind === "defer") {
            deferred.push({ ...parsed, raw, index });
            result.ignored++;
          } else {
            if (parsed.kind === "redact") result.ignored++;
            batch.push(parsed);
          }
        }
        const blocked = queueDeferred(inbox, deferred);
        const { insertedIds, deduped } = ingestInboundPage(
          db, sql, batch, session.roomId, config.target,
        );
        result.inserted += insertedIds.length;
        result.deduped += deduped;
        if (insertedIds.length) {
          try {
            options.onInserted?.(insertedIds);
          } catch {
            // The observer runs after the room commit.
          }
        }
        return blocked;
      };

      // A different room may already have advanced the daemon over our mail.
      // Remove a queued row only after the room transaction has committed.
      const queued = inbox.prepare("SELECT rowid, entry FROM pending WHERE room_id = ? ORDER BY rowid LIMIT 100");
      const delivered = inbox.prepare("DELETE FROM pending WHERE room_id = ? AND rowid <= ?");
      let nextId = 2; // hello and members take 0..1
      for (let page = 0; page < SAFEHOUSE_SYNC_MAX_PAGES; page++) {
        options.signal?.throwIfAborted();
        const rows = queued.all(session.roomId);
        if (rows.length) {
          receive(rows.map(row => JSON.parse(String(row.entry))));
          delivered.run(session.roomId, rows[rows.length - 1]!.rowid!);
          // Allow the wait deadline to fire even for a wholly local backlog.
          await new Promise<void>(resolve => setImmediate(resolve));
          continue;
        }
        const peek = await session.connection.check(nextId++, { peek: true });
        result.pulled += peek.entries.length;
        result.remaining = peek.remaining + peek.entries.length;
        if (!peek.entries.length) break;
        const blocked = receive(peek.entries);
        // Every local entry on the page is durable, even beyond an overflowing foreign entry.
        // Stop the shared cursor immediately before the first entry we could not save.
        const saved = blocked ? peek.entries.slice(0, blocked.index) : peek.entries;
        if (saved.length) {
          const ack = await session.connection.check(nextId++, { limit: saved.length });
          if (JSON.stringify(ack.entries) !== JSON.stringify(saved)) {
            // An independent consumer moved the cursor. Recover the actual reply where possible.
            const unsaved = receive(ack.entries);
            const detail = unsaved ? `. The full shared inbox could not save mail for ${unsaved.roomId}` : "";
            throw new Error(`safehouse mailbox changed between peek and acknowledgement${detail}`);
          }
          result.remaining = ack.remaining;
        }
        if (blocked) {
          throw new Error(
            `shared inbox is full. Mail for ${blocked.roomId} remains on the daemon. Poll that room to advance the mailbox`,
          );
        }
        if (!result.remaining) break;
      }
    });
  } catch (err) {
    syncFailure(result, config.target, err);
  } finally {
    session.connection.close();
  }
  return result;
}

/**
 * The read-path hook (#433): opportunistically pull pending envelopes from the
 * room's configured safehouse target before reading local messages. A room
 * with no safehouse config returns `status: "disabled"` immediately with no
 * I/O. When the daemon is stopped, unreachable, or misconfigured, returns
 * `status: "failed"` with a non-fatal `warning` and never throws.
 */
export async function opportunisticSafehouseSync(
  db: DatabaseSync,
  options: SafehouseSyncOptions & {
    env?: NodeJS.ProcessEnv;
    overrides?: Partial<SafehouseRelayConfig>;
    /** Remaining time for the whole pull, including handshake and pagination. */
    budgetMs?: number;
  } = {},
): Promise<SafehouseSyncOutcome> {
  let config: SafehouseRelayConfig | null;
  try {
    config = safehouseConfigFromEnv(
      options.env ?? process.env,
      { timeoutMs: SAFEHOUSE_SYNC_TIMEOUT_MS, ...options.overrides },
      roomConfigDir(db),
    );
  } catch (err) {
    return syncFailure(emptySync(), null, err);
  }
  if (!config) return emptySync();
  const budgetMs = Math.min(config.timeoutMs, options.budgetMs ?? config.timeoutMs);
  const timeout = AbortSignal.timeout(Math.max(0, Math.floor(budgetMs)));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  return syncSafehouseInbound(db, config, { ...options, signal });
}

/**
 * The opportunistic hook (#113): returns a trigger a live MCP server calls
 * after every message insert. The trigger is synchronous, O(1), and cannot
 * throw -- it only schedules a pass on a later macrotask (`setImmediate`, so
 * the inserting transaction has committed and the tool call has returned
 * before any relay work starts) and never hands its promise back to the
 * caller. So a slow, unreachable or misconfigured collector can never block
 * or fail the tool call that triggered it.
 *
 * Passes are coalesced: while one is in flight, further triggers just mark
 * the outbox dirty and one follow-up round runs when it finishes, so a burst
 * of messages costs at most two rounds rather than one POST per message.
 * Config is re-read from the environment on every round (nothing to do when
 * neither `SQUAD_RELAY_ENDPOINT` nor a safehouse target is configured); an
 * invalid config is reported once on stderr -- stdout is the MCP transport --
 * and otherwise ignored, for that target only: the other one still drains.
 */
export function opportunisticRelay(
  db: DatabaseSync,
  options: {
    env?: NodeJS.ProcessEnv;
    overrides?: RelayOverrides;
    /** Observes each finished pass, one per target per round; for tests. Must not throw (it is caught if it does). */
    onPass?: (result: RelayResult) => void;
  } = {},
): () => void {
  const env = options.env ?? process.env;
  const targets = [
    {
      name: "otlp" as const,
      read: () => relayConfigFromEnv(env, options.overrides?.otlp),
      disabled: "relay disabled",
    },
    {
      name: "safehouse" as const,
      // The database's own room: the selector may have moved since it was opened.
      read: () => safehouseConfigFromEnv(env, options.overrides?.safehouse, roomConfigDir(db)),
      disabled: "safehouse relay disabled",
    },
  ];
  try {
    roomConfigDir(db); // pin it now, while the selector still names this database
  } catch {
    // reported by the first pass
  }
  const warned = { otlp: false, safehouse: false };
  let scheduled = false,
    running = false,
    dirty = false;
  const drain = async (): Promise<void> => {
    running = true;
    try {
      do {
        dirty = false;
        const configs: RelayTargetConfig[] = [];
        for (const target of targets) {
          let config: RelayTargetConfig | null;
          try {
            config = target.read();
          } catch (err) {
            if (!warned[target.name]) {
              warned[target.name] = true;
              console.error(
                `squad: ${err instanceof Error ? err.message : String(err)} (${target.disabled})`,
              );
            }
            continue;
          }
          if (config) configs.push(config);
        }
        registerRelayTargets(db, configs);
        for (const config of configs) {
          const result = await relayOnce(db, config);
          try {
            options.onPass?.(result);
          } catch {
            // observer errors are not the caller's problem either
          }
        }
      } while (dirty);
    } finally {
      running = false;
    }
  };
  return () => {
    try {
      if (running) {
        dirty = true;
        return;
      }
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        drain().catch(() => {});
      });
    } catch {
      // never propagate into the insert path
    }
  };
}
