import { adoptNodes } from "./nodes.js";
import { offloadPolicy } from "./offload.js";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import {
  closeSync, constants, copyFileSync, existsSync, fstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync,
  unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Bumped whenever a table is added to (or removed from) ROOM_TABLES
 * below, *or* an existing ROOM_TABLES table's column shape changes (e.g. a
 * new column via an `ensure*Column()` migration in openDb()) -- either kind
 * of change can make `Squad.importRoom()`'s `INSERT INTO t SELECT * FROM t2`
 * fail (a positional insert requires matching column counts) or silently
 * misalign columns. The room's actual schema is stamped via `PRAGMA user_version`
 * and checked by `Squad.importRoom()` (src/core.ts) to refuse
 * importing an export produced by an incompatible squad build with a clear
 * error rather than a raw SQLite error or silently corrupting state. The
 * migration strategy for *this* build's own schema stays the existing
 * idempotent `CREATE TABLE IF NOT EXISTS` (new tables) plus targeted
 * `ALTER TABLE ADD COLUMN` migrations (new columns on an existing table)
 * below -- this version number exists purely as an export/import
 * compatibility check, not a migration-ordering mechanism.
 *
 * 13 -> 14 (#455): `blob_refs` gained `transport`, so a reference says whether
 * the image or the file RPCs read it, its media type is no longer limited to
 * images, and a node revision may name an archived snapshot in place of its
 * card fields. A v13 importer would misread both. A v13 backup or room holds
 * image references alone and is still read here. Only a room with active
 * offload upgrades to v14. Disabling offload leaves its existing data readable.
 *
 * 12 -> 13 (#454): backups carry `blob_refs`, the content-addressed
 * references to images put in the room's Safehouse room. A v12 importer would
 * lose them and `squad blob get` could no longer find those images. The
 * earlier tables keep their shape, so this build still reads v11 and v12
 * backups and rooms, as empty reference state.
 *
 * 11 -> 12 (#433): backups carry Safehouse event IDs for replay suppression
 * and redaction. A v11 importer would silently lose them. The room tables
 * have the same shape, so this build can still read v11 backups and rooms.
 *
 * 10 -> 11 (#144): the cross-room routing tables message_routes and
 * route_deliveries joined ROOM_TABLES. Room state, so they travel with an
 * export; a v10 export is refused by import like any other version mismatch.
 */
export const DEFAULT_SCHEMA_VERSION = 13;
export const SCHEMA_VERSION = 14;
export const READABLE_SCHEMA_VERSIONS: readonly number[] = [11, 12, DEFAULT_SCHEMA_VERSION, SCHEMA_VERSION];

/**
 * Parses an env var as a non-negative finite number, falling back to
 * `fallback` when the var is unset, empty, negative, or not a finite
 * number. Unit-neutral: used for minute, day, second and count vars alike,
 * so no domain reimplements the same parsing rule.
 */
export function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Every room table -- the complete unit of state `Squad.clear()`,
 * `Squad.exportRoom()`, and `Squad.importRoom()` (src/core.ts) all operate
 * over. Single source of truth so those three never drift out of sync with
 * each other or with SCHEMA below. Order is insignificant: no table here
 * declares a SQL `FOREIGN KEY`, so neither DELETE nor INSERT ordering
 * matters.
 *
 * Not every SCHEMA table belongs here: `relay_cursors` (#112) records what
 * *this host* has already shipped to a remote OTLP endpoint, which is a
 * property of the delivery channel rather than of the room, so it is
 * deliberately excluded -- a `squad clear` or a room import must not silently
 * rewind (or fast-forward) an outbox cursor.
 */
export const ROOM_TABLES = [
  "steward_reminders",
  "outline_publications",
  "node_review_requests",
  "node_reviews",
  "node_review_builds",
  "node_metadata",
  "node_revisions",
  "node_integrations",
  "integration_configs",
  "integration_attempts",
  "integration_events",
  "integration_runners",
  "agent_identities",
  "messages",
  "goals",
  "claims",
  "cursors",
  "session_cursors",
  "members",
  "sessions",
  "divergence_rounds",
  "divergence_submissions",
  "review_requests",
  "science_cards",
  "science_card_transitions",
  "science_card_evidence",
  "message_routes",
  "route_deliveries",
  "blob_refs",
] as const;

/** ROOM_TABLES as the v11 and v12 export versions had it: before `blob_refs` joined in v13 (#454). */
export const ROOM_TABLES_BEFORE_BLOB_REFS: readonly string[] = ROOM_TABLES.filter(
  (table) => table !== "blob_refs",
);

/** Trusted column lists for the rebuild and for copying untrusted backups. */
export const BLOB_REF_COLUMNS = "sha256, room_id, event_id, size, content_type, filename, created_ts";
function blobRefsSchema(version: number): string {
  const imageOnly = version === DEFAULT_SCHEMA_VERSION;
  return `(
  sha256 TEXT NOT NULL,
  room_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL${imageOnly ? " CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif'))" : ""},
  filename TEXT NOT NULL,
  created_ts TEXT NOT NULL,
  ${imageOnly ? "" : "transport TEXT NOT NULL DEFAULT 'image' CHECK (transport IN ('image', 'file')),"}
  PRIMARY KEY (room_id, sha256)
)`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS steward_reminders (
  condition_key TEXT PRIMARY KEY,
  condition TEXT NOT NULL,
  object_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  sends INTEGER NOT NULL,
  last_sent_ms INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  actor TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outline_publications (
  request_key TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  version TEXT NOT NULL,
  content TEXT NOT NULL,
  config_revision INTEGER NOT NULL,
  base_commit TEXT NOT NULL,
  expected_blob TEXT,
  source_commit TEXT NOT NULL,
  attempt_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node_review_requests (
  request_id INTEGER PRIMARY KEY,
  card_id INTEGER NOT NULL,
  revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS node_review_builds (
  review_id TEXT PRIMARY KEY,
  build_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_reviews (
  id TEXT PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  request_id INTEGER NOT NULL,
  card_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  lease_expires INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS node_metadata (
  card_id INTEGER PRIMARY KEY,
  dependencies_json TEXT NOT NULL,
  artifacts_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_revisions (
  card_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  actor TEXT,
  session_id TEXT,
  ts TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY(card_id, revision)
);
CREATE TABLE IF NOT EXISTS node_integrations (
  card_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  attempt_id TEXT NOT NULL,
  PRIMARY KEY(card_id, attempt_id)
);

CREATE TABLE IF NOT EXISTS integration_attempts (
  id TEXT PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  submission_json TEXT NOT NULL,
  config_revision INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  submitted_by TEXT NOT NULL,
  created_ts TEXT NOT NULL,
  updated_ts TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'failed', 'verified'))
);
CREATE TABLE IF NOT EXISTS integration_events (
  attempt_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  ts TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, sequence)
);
CREATE TABLE IF NOT EXISTS integration_runners (
  attempt_id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  run_id TEXT NOT NULL,
  expires_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS integration_configs (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  config_json TEXT,
  updated_by TEXT NOT NULL,
  updated_ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_identities (
  identity_id TEXT PRIMARY KEY,
  persona TEXT NOT NULL UNIQUE
);
-- messages.session_id is the posting connection's session id (#135, Option B
-- of #120): it tells apart two sessions sharing one persona. NULL for rows
-- written before the column existed. It must stay the last column so that a
-- migrated db has the same column order as this DDL. Keep comments out of the
-- column list: SQLite stores this text verbatim, and older SQLite versions
-- (Node 22's) mis-splice the stored DDL when altering a column that follows
-- an inline comment containing a comma.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  body TEXT NOT NULL,
  ts TEXT NOT NULL,
  occurrences INTEGER NOT NULL DEFAULT 1,
  session_id TEXT
);
-- The persona's durable read high-water mark. No longer the cursor check()
-- reads (session_cursors below is, since #41), but still written on every
-- cursor advance and never pruned: session rows and their cursors are swept
-- after SESSION_RETENTION_HOURS, so this is what a persona returning after a
-- long quiet period seeds its new session from instead of replaying the whole
-- room as unread. It also carries a pre-#41 room forward unchanged.
CREATE TABLE IF NOT EXISTS cursors (
  persona TEXT PRIMARY KEY,
  last_seen_id INTEGER NOT NULL DEFAULT 0
);
-- Session-scoped read cursors (#41). Keyed by session_id (matching the
-- sessions table's key shape) rather than persona, so two live sessions of
-- one persona — e.g. an MCP connection and a CLI invocation — each track
-- their own unread state instead of silently stealing each other's cursor.
-- A brand-new session's cursor is seeded (once, on first read) from the
-- persona's most-advanced other session, or from the persona high-water mark
-- in the cursors table above, rather than starting at 0 — so the common
-- single-session-at-a-time case keeps today's steady-state UX.
CREATE TABLE IF NOT EXISTS session_cursors (
  session_id TEXT PRIMARY KEY,
  last_seen_id INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL,
  created_ts TEXT NOT NULL,
  done_by TEXT,
  done_ts TEXT
);
CREATE TABLE IF NOT EXISTS members (
  persona TEXT PRIMARY KEY,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
-- Presence leases. One row per *connection* (an MCP server process, a CLI
-- invocation), not per persona: a persona may legitimately be in the room
-- twice (Claude Code + a terminal), and a session-keyed table keeps room for
-- future session-scoped state (read cursors, etc.) without another migration.
-- The members table above stays the persona-level identity ledger (stable
-- first_seen); presence/staleness is derived here.
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  persona TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  left_ts TEXT
);
CREATE INDEX IF NOT EXISTS sessions_persona_live ON sessions (persona, left_ts);
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  persona TEXT NOT NULL,
  created_ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS divergence_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER,
  topic TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  opened_ts TEXT NOT NULL,
  expected_participants TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  closed_by TEXT,
  closed_ts TEXT
);
CREATE TABLE IF NOT EXISTS divergence_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id INTEGER NOT NULL,
  persona TEXT NOT NULL,
  body TEXT NOT NULL,
  submitted_ts TEXT NOT NULL,
  UNIQUE(round_id, persona)
);
CREATE TABLE IF NOT EXISTS science_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  question TEXT NOT NULL,
  phase TEXT NOT NULL DEFAULT 'QUESTION',
  claim_kind TEXT NOT NULL DEFAULT 'empirical',
  origin_method TEXT,
  origin_contributors TEXT NOT NULL DEFAULT '[]',
  changed_assumptions TEXT NOT NULL DEFAULT '[]',
  proposed_mechanism TEXT,
  math_model TEXT,
  standard_prediction TEXT,
  discriminating_prediction TEXT,
  decisive_falsifier TEXT,
  cheapest_test TEXT,
  prior_art_status TEXT,
  confidence REAL,
  novelty REAL,
  attempts TEXT NOT NULL DEFAULT '[]',
  attacks TEXT NOT NULL DEFAULT '[]',
  insights TEXT NOT NULL DEFAULT '[]',
  post_mortems TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_ts TEXT NOT NULL,
  updated_ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS science_card_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL,
  from_phase TEXT NOT NULL,
  to_phase TEXT NOT NULL,
  persona TEXT NOT NULL,
  ts TEXT NOT NULL,
  note TEXT
);
CREATE TABLE IF NOT EXISTS science_card_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('derivation', 'formal-check', 'simulation', 'experiment', 'literature', 'observation')),
  provenance TEXT NOT NULL,
  body TEXT,
  persona TEXT NOT NULL,
  ts TEXT NOT NULL
);
-- Directed review requests: one persona asking a *specific* peer to look at
-- something, with an explicit state machine (pending -> claimed -> resolved,
-- and pending|claimed -> cancelled) instead of an undifferentiated prose
-- message. expires_ts is enforced lazily at read time (like presence
-- staleness) — nothing here is ever mutated by the clock.
CREATE TABLE IF NOT EXISTS review_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  body TEXT NOT NULL,
  refs TEXT NOT NULL DEFAULT '[]',
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'pending',
  created_ts TEXT NOT NULL,
  expires_ts TEXT,
  claimed_by TEXT,
  claimed_ts TEXT,
  resolved_by TEXT,
  resolved_ts TEXT,
  resolution TEXT,
  cancelled_by TEXT,
  cancelled_ts TEXT,
  cancel_reason TEXT
);
CREATE INDEX IF NOT EXISTS review_requests_target_status ON review_requests (target, status);
-- Relay delivery bookkeeping (#112): the outbox high-water mark per remote
-- OTLP target, plus that target's shipping lease. Deliberately NOT in
-- ROOM_TABLES above -- this is local delivery state about *this* host's
-- conversation with *this* endpoint, not room content, so clear()/export/
-- import leave it alone (and SCHEMA_VERSION, which exists solely as an
-- export/import compatibility check over ROOM_TABLES, does not move: neither
-- importRoom()'s positional INSERT ... SELECT nor its missing-table check
-- ever looks at a table outside that set).
--
-- target is the endpoint's scheme://host/path with any query string and
-- userinfo stripped (relayTarget(), src/relay.ts), so a credential passed as
-- a URL parameter can never be persisted here. lease_expires is epoch ms,
-- 0 when free, and is acquired/renewed by the same atomic
-- "UPDATE ... WHERE lease_expires <= ?" shape node_reviews uses (src/core.ts)
-- so two concurrent relays cannot ship the same batch.
--
-- last_error / last_error_at (#113) hold the most recent failed pass's reason
-- for 'squad relay status', cleared by the next pass that reaches the end of
-- the outbox. The reason quotes relayTarget(), never the raw endpoint or any
-- header, so this is no more sensitive than target itself.
-- Cross-room request/reply routing (#144). Kept out of the messages table so
-- that table's positional column order (which importRoom() depends on) and
-- every legacy row stay untouched: a message with no row here is an ordinary
-- local message. One row per *routed* message, keyed by the local message id:
--
--   inbound     a request that arrived through 'squad send --room'. remote_*
--               name the asking room/persona; answered_ts is set once the
--               first explicit reply is delivered back to that room.
--   reply       a reply stored in this room to an inbound request; recipient is
--               the original asker; delivery_id names its route_deliveries row.
--   delivered   the copy of a reply that arrived here from the answering room;
--               delivery_id is UNIQUE, so a retried delivery can never insert a
--               second copy. A delivered copy is never itself forwarded again.
--   local-reply an explicit reply to an ordinary local message; stays local.
--
-- request_id is a UUID minted with the inbound request -- room-local integer
-- message ids cannot identify one thread across two databases. No resume
-- token (SQUAD_SESSION_ID of an automatic identity) is ever stored here.
CREATE TABLE IF NOT EXISTS message_routes (
  message_id INTEGER PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'reply', 'delivered', 'local-reply')),
  request_id TEXT,
  remote_room TEXT,
  remote_persona TEXT,
  remote_message_id INTEGER,
  recipient TEXT,
  reply_to INTEGER,
  delivery_id TEXT UNIQUE,
  created_ts TEXT NOT NULL,
  answered_ts TEXT,
  answered_by TEXT
);
CREATE INDEX IF NOT EXISTS message_routes_request ON message_routes (request_id, direction);
-- Durable delivery state for a cross-room reply (#144). Two room databases
-- cannot share one SQLite transaction, so the answering room records the
-- delivery here as 'pending' in the same transaction as the local reply, then
-- writes the copy into the origin room (deduplicated there by delivery_id),
-- and only then marks this row 'delivered' and the request answered. A crash
-- or failure anywhere in between leaves it 'pending' and safely retryable.
CREATE TABLE IF NOT EXISTS route_deliveries (
  delivery_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  dest_room TEXT NOT NULL,
  recipient TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_ts TEXT NOT NULL,
  delivered_ts TEXT
);
CREATE TABLE IF NOT EXISTS relay_cursors (
  target TEXT PRIMARY KEY,
  last_message_id INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  lease_expires INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_at TEXT,
  -- Only a failed Safehouse send identifies one message that can be skipped.
  failed_message_id INTEGER
);
-- Local source identity shared by all Safehouse destinations. Like relay_cursors,
-- this belongs to this database and is independent of imported room content.
CREATE TABLE IF NOT EXISTS relay_source (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  source_id TEXT NOT NULL
);
-- Matrix event ids of the messages that crossed a Safehouse target (#433):
-- 'outbound' for a message this room relayed (the event id the daemon's send
-- reply named, or an echo recognized by this room's relay_source tag) and
-- 'inbound' for one pulled from the daemon's check RPC. (room_id,
-- remote_event_id) is the primary key and remote_event_id is indexed, which
-- is the dedup record: an envelope is inserted at most once and an outbound
-- echo is never re-inserted. Outside ROOM_TABLES: rows outlive clear and
-- prune so a redelivered event never resurrects deleted history. A backup
-- can also establish the Safehouse provenance of imported messages.
CREATE TABLE IF NOT EXISTS safehouse_events (
  room_id TEXT NOT NULL,
  remote_event_id TEXT NOT NULL,
  message_id INTEGER,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  target TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1)),
  -- Tagged inbound retries share this fingerprint even after message_id is detached.
  retry_key TEXT,
  PRIMARY KEY (room_id, remote_event_id)
);
CREATE INDEX IF NOT EXISTS safehouse_events_remote_event_id ON safehouse_events (remote_event_id);
CREATE INDEX IF NOT EXISTS safehouse_events_message_id ON safehouse_events (message_id);
-- Imports can reuse a deleted message's integer id. Keep the Matrix replay
-- record, but end its association with the local row at deletion.
CREATE TRIGGER IF NOT EXISTS safehouse_events_detach_message AFTER DELETE ON messages
BEGIN
  UPDATE safehouse_events SET message_id = NULL WHERE message_id = OLD.id;
END;
-- Also detach an orphan left by an older build when import reuses its id.
CREATE TRIGGER IF NOT EXISTS safehouse_events_reused_id AFTER INSERT ON messages
BEGIN
  UPDATE safehouse_events SET message_id = NULL WHERE message_id = NEW.id;
END;
-- Local row identity for Safehouse sends. Imports can reuse a numeric id
-- even for a byte-identical row. Keep the token out of the portable message
-- schema so import creates a fresh one. In-place updates leave it intact.
-- Existing messages need no backfill: inserting their replacement creates a token.
CREATE TABLE IF NOT EXISTS relay_message_identities (
  message_id INTEGER PRIMARY KEY,
  token BLOB NOT NULL
);
CREATE TRIGGER IF NOT EXISTS relay_message_identity_inserted AFTER INSERT ON messages
BEGIN
  INSERT INTO relay_message_identities (message_id, token) VALUES (NEW.id, randomblob(16));
END;
CREATE TRIGGER IF NOT EXISTS relay_message_identity_deleted AFTER DELETE ON messages
BEGIN
  DELETE FROM relay_message_identities WHERE message_id = OLD.id;
END;
-- References to bytes put in the room's Safehouse room (#454, #455), one per
-- content hash per destination: what squad blob get reads to fetch them.
-- Only the digest, the length, the media type, the name sent, the durable
-- Matrix locator and the RPC pair that reads it are stored; the bytes live in
-- the encrypted room and are never inlined here. (room_id, sha256) is the
-- primary key, so a repeated or racing put keeps the first committed
-- reference. Room state, so it travels with an export and is emptied by clear.
CREATE TABLE IF NOT EXISTS blob_refs ${blobRefsSchema(DEFAULT_SCHEMA_VERSION)};
-- Local to this database. Copies inherit the same origin even when their
-- inode changes. Keep it outside ROOM_TABLES so clear/import preserve it.
CREATE TABLE IF NOT EXISTS database_origin AS SELECT hex(randomblob(16)) AS id;
-- The local generation of message and review IDs. Clear/import advance the
-- destination's generation with the content in the same transaction.
CREATE TABLE IF NOT EXISTS room_content_generation AS SELECT 0 AS generation;
-- Checkpoint wake progress together with the rows it describes. A logical
-- room import keeps the destination's local table and advances its generation.
CREATE TABLE IF NOT EXISTS waker_watermarks (
  persona TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  review_id INTEGER NOT NULL
);
-- Local MCP server processes holding this room open (#151). Local process
-- state like relay_cursors: outside ROOM_TABLES, so clear/export/import
-- ignore it and SCHEMA_VERSION does not move.
CREATE TABLE IF NOT EXISTS mcp_holders (
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  started_at TEXT,
  PRIMARY KEY (host, pid)
);
-- How a persona's agent session could be resumed (#173). Host-local state like
-- relay_cursors: outside ROOM_TABLES, so SCHEMA_VERSION does not move.
CREATE TABLE IF NOT EXISTS wake_handles (
  persona TEXT PRIMARY KEY,
  runtime TEXT NOT NULL CHECK (runtime IN ('codex', 'claude', 'opencode', 'antigravity')),
  session_ref TEXT NOT NULL,
  cwd TEXT,
  host TEXT NOT NULL,
  no_wake INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
-- 'squad wait' loop state per logical session (#222): the backoff step that
-- carries across calls, plus what the previous call already saw (the goal
-- board fingerprint, the newest directed review id) so a change since then
-- wakes the next call. started_at is when this session first waited: the
-- floor for "quiet since", so a room with no history can still be parked. state_key is a hash of persona and SQUAD_SESSION_ID,
-- never the raw resume token. Loop bookkeeping, not room content: outside
-- ROOM_TABLES like relay_cursors, so SCHEMA_VERSION does not move.
CREATE TABLE IF NOT EXISTS wait_state (
  state_key TEXT PRIMARY KEY,
  step INTEGER NOT NULL DEFAULT 0,
  board TEXT,
  review_seen INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/**
 * Science Card columns that make up the text `science_cards_fts` indexes,
 * one per line: the title, the question and the card's narrative fields. The
 * structured lists (attempts, attacks, insights, ...) are left out: they are
 * records of work, not prose to search.
 */
const CARD_SEARCH_COLUMNS = [
  "title",
  "question",
  "proposed_mechanism",
  "math_model",
  "standard_prediction",
  "discriminating_prediction",
  "decisive_falsifier",
  "cheapest_test",
  "prior_art_status",
];

/**
 * SQL for the indexed text of a Science Card; `row` prefixes each column the
 * way its statement names it (`new.` in a trigger, `c.` in a backfill).
 */
export function cardSearchTextSql(row: string): string {
  return CARD_SEARCH_COLUMNS.map((c) => `COALESCE(${row}${c}, '')`).join(" || char(10) || ");
}

/**
 * Full-text search index (#417) over room history: two FTS5 tables, kept in
 * step with the tables they are derived from and never written by hand.
 *
 *  - `messages_fts` is an external-content table: it stores postings only and
 *    reads each body from `messages` by rowid, so the room's text is not
 *    stored twice (an index over a measured 85,000 messages / 116 MB added
 *    about a quarter of the room's size).
 *  - `science_cards_fts` indexes the composed text of {@link cardSearchTextSql}
 *    in one column, so a snippet can span title, question and narrative.
 *
 * Triggers maintain both, not application code: `Squad.send()`, `pruneRoom()`,
 * `Squad.clear()` and `Squad.importRoom()` each write `messages` through plain
 * SQL, and so does anything else that ever does (an older squad build sharing
 * the room, a `sqlite3` session); none of them has to know the index is
 * there. Rows written while the triggers did not exist yet are picked up by
 * the backfill in src/search.ts, which the first search runs.
 *
 * Both tables stay outside ROOM_TABLES and SCHEMA_VERSION: they are derived
 * from room content, so a clear empties them through the triggers and an
 * import fills them as its rows land. An export file carries a copy (the
 * backup copies every page), but importRoom() reads only ROOM_TABLES from it,
 * so an export written with or without the index imports exactly the same.
 *
 * No comments inside the statements: SQLite stores DDL text verbatim, and
 * the FTS5 module re-parses the CREATE VIRTUAL TABLE text on every open.
 */
const SEARCH_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body, content='messages', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages WHEN EXISTS (SELECT 1 FROM messages_fts_docsize WHERE id = old.id) BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF body ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, body)
    SELECT 'delete', old.id, old.body WHERE EXISTS (SELECT 1 FROM messages_fts_docsize WHERE id = old.id);
  INSERT INTO messages_fts (rowid, body) VALUES (new.id, new.body);
END;
CREATE VIRTUAL TABLE IF NOT EXISTS science_cards_fts USING fts5(body);
CREATE TRIGGER IF NOT EXISTS science_cards_fts_ai AFTER INSERT ON science_cards BEGIN
  INSERT INTO science_cards_fts (rowid, body) VALUES (new.id, ${cardSearchTextSql("new.")});
END;
CREATE TRIGGER IF NOT EXISTS science_cards_fts_ad AFTER DELETE ON science_cards BEGIN
  DELETE FROM science_cards_fts WHERE rowid = old.id;
END;
CREATE TRIGGER IF NOT EXISTS science_cards_fts_au AFTER UPDATE OF ${CARD_SEARCH_COLUMNS.join(", ")} ON science_cards BEGIN
  DELETE FROM science_cards_fts WHERE rowid = old.id;
  INSERT INTO science_cards_fts (rowid, body) VALUES (new.id, ${cardSearchTextSql("new.")});
END;
`;

/** True when `<dir>/.git` is a pointer file, i.e. dir is a linked worktree. */
function isWorktreePointer(dir: string): boolean {
  try {
    return statSync(join(dir, ".git")).isFile();
  } catch {
    return false;
  }
}

/**
 * The primary clone's working tree for a linked worktree at `dir`, or null when
 * it cannot be determined (git missing from PATH, git failure, a submodule, a
 * bare repo). `--git-common-dir` is shared by every worktree of a repo, so its
 * parent is the primary clone's root — that keeps all worktrees in one room.
 */
export function mainWorktreeRoot(dir: string): string | null {
  let commonDir: string;
  try {
    commonDir = execFileSync(
      "git",
      ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return null; // no git on PATH, or not a repo — caller falls back
  }
  // A submodule's common dir is <super>/.git/modules/<name> and a bare repo's
  // is the repo itself; neither has a working tree at dirname(), so require the
  // conventional <root>/.git shape before trusting it.
  if (!commonDir || basename(commonDir) !== ".git") return null;
  const root = dirname(commonDir);
  return existsSync(root) ? root : null;
}

/** Nearest ancestor (including start) that looks like a repo root. */
export function findRepoRoot(start: string): string | null {
  let dir = start;
  for (;;) {
    // An explicit .squad always marks the root — a worktree that wants its own
    // room can opt in by creating one.
    if (existsSync(join(dir, ".squad"))) return dir;
    if (existsSync(join(dir, ".git"))) {
      // In a linked worktree .git is a file pointing at the primary clone's
      // git dir. Resolve back to that clone so every worktree of a repo shares
      // one room instead of silently splitting into private, empty ones.
      if (isWorktreePointer(dir)) return mainWorktreeRoot(dir) ?? dir;
      return dir;
    }
    if (existsSync(join(dir, ".mcp.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The room is per-repo. Resolution order:
 *  1. SQUAD_DIR env (the installer bakes the repo's .squad path into .mcp.json,
 *     so Claude Code always lands in the right room regardless of cwd)
 *  2. <repo-root>/.squad, walking up from cwd (covers Codex, whose MCP config
 *     is global — start it inside the repo and it finds the room). A linked
 *     git worktree resolves to the primary clone's root, so every worktree of
 *     a repo shares one room.
 *  3. ~/.squad as a machine-global fallback when run outside any repo
 */
export function squadDir(): string {
  const dir = process.env.SQUAD_DIR;
  if (dir) {
    if (/\s[A-Za-z_][A-Za-z0-9_]*=/.test(dir))
      throw new Error(`SQUAD_DIR contains another environment assignment: ${JSON.stringify(dir)}. Set each variable separately.`);
    return dir;
  }
  const root = findRepoRoot(process.cwd());
  return root ? join(root, ".squad") : join(homedir(), ".squad");
}

export function dbPath(): string {
  return join(squadDir(), "squad.db");
}

interface RoomConfigLocation {
  dir: string;
  database?: { path: string; file: BigIntStats };
}
const roomConfigLocations = new WeakMap<DatabaseSync, RoomConfigLocation>();

/** Read room settings next to the database this connection will write, including after an await. */
export function roomConfigDir(db: DatabaseSync): string {
  let room = roomConfigLocations.get(db);
  if (!room) {
    // Pin library-supplied connections on first use. An in-memory database
    // takes its settings from the room selected then.
    const path = db.prepare("PRAGMA database_list").get()?.file;
    room = typeof path === "string" && path
      ? { dir: dirname(path), database: { path, file: statSync(path, { bigint: true }) } }
      : { dir: canonicalRoomDir(squadDir()) };
    roomConfigLocations.set(db, room);
  }
  if (room.database && !sameFile(room.database.file, databaseFileStat(room.database.path)))
    throw new Error("the room database moved or was replaced; reopen the room and retry");
  return room.dir;
}

// Match SQLite's default file mode when creating squad.db ahead of SQLite.
const DB_CREATE_MODE = 0o644;

export interface DbHandle {
  db: DatabaseSync;
  descriptor: number;
  dev: bigint;
  ino: bigint;
  resolvedPath: string;
  sidecars: Array<{ path: string; file: BigIntStats | null }>;
}

class RoomChangedDuringOpen extends Error {}

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function databaseFileStat(path: string): BigIntStats | null {
  try {
    const file = statSync(path, { bigint: true });
    return file.isFile() ? file : null;
  } catch (error) {
    if (missingPath(error)) return null;
    throw error;
  }
}

function sameFile(a: { dev: bigint; ino: bigint }, b: BigIntStats | null): boolean {
  return b !== null && a.dev === b.dev && a.ino === b.ino;
}

function walPaths(path: string): readonly [string, string] {
  return [`${path}-wal`, `${path}-shm`];
}

function sidecarIdentity(file: BigIntStats | null): string | null {
  // Include the creation time so a newly restored file can reuse an inode
  // that previously belonged to a removed sidecar.
  return file === null ? null : `${file.dev}:${file.ino}:${file.birthtimeNs}`;
}

function walHeader(path: string): string | null {
  // The 32-byte WAL header carries the salts that change whenever the log is
  // reset. Copying a different WAL over the same inode changes them.
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(32);
    const read = readSync(fd, buffer, 0, 32, 0);
    return read === 32 ? buffer.toString("hex") : null;
  } catch (error) {
    if (missingPath(error)) return null;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function openDbHandle(): DbHandle {
  return retryRoomOpen(() => {
    const path = prepareRoomPath();
    // Pin the inode before SQLite opens the path, then verify it before
    // migration and again before publishing the handle.
    const descriptor = openSync(path, "a+", DB_CREATE_MODE);
    try {
      const file = fstatSync(descriptor, { bigint: true });
      const { db, sidecars, resolvedPath } = openRoomDatabase(path, file);
      return { db, descriptor, dev: file.dev, ino: file.ino, resolvedPath, sidecars };
    } catch (error) {
      closeSync(descriptor);
      throw error;
    }
  });
}

function closeConnection(db: DatabaseSync): void {
  try {
    db.close();
  } catch {}
}

export function closeDbHandle(handle: DbHandle): void {
  // SQLite checkpoints when the last connection to an unmoved DB closes.
  // An explicit checkpoint can truncate a WAL shared with a replacement.
  closeConnection(handle.db);
  try {
    closeSync(handle.descriptor);
  } catch {}
}

export function reopenDbHandle(
  stale: DbHandle | null,
  onOpen?: (db: DatabaseSync) => void,
): DbHandle {
  if (stale !== null) closeConnection(stale.db);
  try {
    const reopened = openDbHandle();
    try {
      onOpen?.(reopened.db);
    } catch (err) {
      closeDbHandle(reopened);
      throw err;
    }
    return reopened;
  } finally {
    if (stale !== null) {
      try {
        closeSync(stale.descriptor);
      } catch {}
    }
  }
}

export function dbHandleIsCurrent(handle: DbHandle): boolean {
  return sameFile(handle, databaseFileStat(dbPath()));
}

export function dbHandleHasMovedWithWal(handle: DbHandle): boolean {
  // SQLite already has the old WAL and shared-memory files open. A room
  // moved as a unit can still be cleaned through those descriptors. An
  // unlinked DB or old sidecars still at the live names are unsafe to write.
  return fstatSync(handle.descriptor, { bigint: true }).nlink > 0n &&
    (dbHandleRoomIsIntact(handle) ||
      handle.sidecars.every(({ path, file }) => file !== null && !sameFile(file, databaseFileStat(path))));
}

// The original room is untouched at the path SQLite resolved when it opened:
// the database and both sidecars are still the files this handle recorded.
// This is the state after a directory symlink is switched to another room, where
// the old room's WAL is not shared with any replacement.
function dbHandleRoomIsIntact(handle: DbHandle): boolean {
  return sameFile(handle, databaseFileStat(handle.resolvedPath)) &&
    handle.sidecars.every(({ path, file }) => file !== null && sameFile(file, databaseFileStat(path)));
}

/**
 * Nearest ancestor (including `start`) holding a `.git` entry, i.e. the root of
 * the working tree that literally contains `start`. Deliberately *not*
 * findRepoRoot(): that one also stops at `.squad`/`.mcp.json` markers (right
 * for choosing a room) and resolves a linked worktree back to its primary clone
 * (right for sharing a room). Here we want the checkout whose `git status` a
 * stray room would dirty, which is a strictly git question.
 */
function findGitRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The *common* git directory for the working tree rooted at `root`:
 * `<root>/.git` for a normal clone, and for a linked worktree the primary
 * clone's `.git`, resolved through the pointer file's `commondir` (no git
 * subprocess, so this still works when git is missing from PATH). `info/` lives
 * in the common dir, so `info/exclude` is shared by every worktree of a repo.
 */
function gitCommonDir(root: string): string | null {
  const dotGit = join(root, ".git");
  let st;
  try {
    st = statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return dotGit;
  if (!st.isFile()) return null;
  let pointer: string;
  try {
    pointer = readFileSync(dotGit, "utf8");
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!match) return null;
  const gitDir = resolve(root, match[1]);
  try {
    const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (common) return resolve(gitDir, common);
  } catch {
    // No commondir file: gitDir is itself the common dir (a relocated .git).
  }
  return existsSync(gitDir) ? gitDir : null;
}

/** Every literal spelling of an ignore line that already covers `rel`. */
function ignoreVariants(rel: string): string[] {
  return [rel, `${rel}/`, `/${rel}`, `/${rel}/`];
}

/** True when `path` already contains one of `variants` as a whole line. */
function hasIgnoreLine(path: string, variants: string[]): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  return text.split(/\r?\n/).some((line) => variants.includes(line.trim()));
}

/** True when git already ignores `path` (broader pattern, global excludes, …). */
function gitIgnores(root: string, path: string): boolean {
  try {
    execFileSync("git", ["-C", root, "check-ignore", "-q", "--", path], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true; // exit 0: ignored
  } catch {
    return false; // exit 1 (not ignored) or git unavailable — assume not
  }
}

const IGNORE_NOTE =
  "# squad: local room state (SQLite db + WAL sidecars), never committed";

/**
 * Keep the room out of the enclosing repo's `git status`.
 *
 * The room is created lazily by openDb(), so any checkout that reached
 * squadDir() without a fresh `install.sh` run (an install predating the
 * installer's own `.gitignore` step, a partial install, a plain `npx squad`)
 * ended up with an untracked, non-ignored `.squad/` — #111. This closes that
 * gap at the one place the directory is actually created, which also means it
 * self-heals an already-affected checkout on the next run.
 *
 * `.git/info/exclude` rather than `.gitignore`: it is local-only, never needs a
 * commit, and cannot surprise a repo by mutating a tracked file — the right
 * trade for an unattended runtime write. The installer's `.gitignore` step is
 * unchanged and still preferred for a repo that wants the ignore shared with
 * the team; this only ever *adds* a line, and only when nothing already covers
 * the room.
 *
 * Returns the exclude file written, or null when nothing needed writing.
 * Never throws: a read-only or exotic checkout must not block opening a room.
 * (So null means "no-op" *or* "failed"; `squad heal` tells those apart with
 * roomIgnoreState() and the throwing ensureRoomIgnoredStrict().)
 */
export function ensureRoomIgnored(roomDir: string): string | null {
  try {
    return ensureRoomIgnoredStrict(roomDir);
  } catch {
    return null;
  }
}

/**
 * Whether git would currently see `roomDir` as dirt, without writing anything.
 *
 * - `outside-repo`: not inside a git working tree (or the room *is* the
 *   tree's root), so there is nothing to ignore it in.
 * - `ignored`: `.gitignore`, the exclude file, or any broader pattern covers it.
 * - `not-ignored`: it would show as untracked; `exclude` is where the fix goes
 *   (null when the git directory itself cannot be resolved).
 */
export type RoomIgnoreState =
  | { state: "outside-repo" }
  | { state: "ignored"; root: string }
  | { state: "not-ignored"; root: string; exclude: string | null };

interface RoomIgnoreProbe {
  room: string;
  root: string;
  rel: string;
  exclude: string | null;
  ignored: boolean;
}

function probeRoomIgnore(roomDir: string): RoomIgnoreProbe | null {
  const room = resolve(roomDir);
  const root = findGitRoot(dirname(room));
  if (!root) return null; // not inside a working tree (~/.squad, /tmp, …)
  const rel = relative(root, room).split(sep).join("/");
  if (!rel || rel === "." || rel.startsWith("../") || isAbsolute(rel)) return null;
  const common = gitCommonDir(root);
  const exclude = common ? join(common, "info", "exclude") : null;
  const variants = ignoreVariants(rel);
  // Cheap textual checks first, so the steady state costs two small reads.
  // Then the authoritative one, which also catches broader patterns, nested
  // .gitignore files and a global core.excludesFile.
  const ignored =
    hasIgnoreLine(join(root, ".gitignore"), variants) ||
    (exclude !== null && hasIgnoreLine(exclude, variants)) ||
    gitIgnores(root, room);
  return { room, root, rel, exclude, ignored };
}

export function roomIgnoreState(roomDir: string): RoomIgnoreState {
  const probe = probeRoomIgnore(roomDir);
  if (!probe) return { state: "outside-repo" };
  if (probe.ignored) return { state: "ignored", root: probe.root };
  return { state: "not-ignored", root: probe.root, exclude: probe.exclude };
}

/**
 * ensureRoomIgnored() without the safety net: same checks, same single
 * additive write, but a failure to write throws instead of returning null.
 */
export function ensureRoomIgnoredStrict(roomDir: string): string | null {
  const probe = probeRoomIgnore(roomDir);
  if (!probe || probe.ignored) return null;
  if (!probe.exclude) throw new Error(`cannot resolve the git directory for ${probe.root}`);
  const { exclude, rel } = probe;
  const entry = rel.includes("/") ? `/${rel}/` : `${rel}/`;
  mkdirSync(dirname(exclude), { recursive: true });
  let text = "";
  try {
    text = readFileSync(exclude, "utf8");
  } catch {
    // No exclude file yet (or unreadable): start one.
  }
  const separator = text && !text.endsWith("\n") ? "\n" : "";
  writeFileSync(exclude, `${text}${separator}${IGNORE_NOTE}\n${entry}\n`);
  return exclude;
}

/** Rooms this process has already checked, so openDb() stays cheap to re-call. */
const ignoreChecked = new Set<string>();

/**
 * Defense in depth for the split-brain the worktree resolution above prevents:
 * if we still land in an empty room while cwd is inside a linked worktree whose
 * primary clone has a populated room, say so instead of joining in silence.
 * Reachable when the worktree carries its own .squad, or when git is missing
 * from PATH and the walk fell back to the worktree root.
 *
 * Only meaningful for the *unintentional* split: a caller who explicitly set
 * `SQUAD_DIR` (checked here, not by the caller, so every callsite gets this
 * for free) has already stated which room they want, so the "Set SQUAD_DIR="
 * suggestion would be advising a choice they deliberately overrode -- skip it.
 */
export function roomSplitWarning(dir: string, cwd: string): string | null {
  if (process.env.SQUAD_DIR) return null; // caller stated intent explicitly
  if (existsSync(join(dir, "squad.db"))) return null; // room already in use
  let wt: string | null = null;
  for (let d = cwd; ; ) {
    if (isWorktreePointer(d)) {
      wt = d;
      break;
    }
    const parent = dirname(d);
    if (parent === d) break;
    d = parent;
  }
  if (!wt) return null;
  const main = mainWorktreeRoot(wt);
  if (!main) return null;
  const mainRoom = join(main, ".squad");
  if (mainRoom === dir) return null;
  if (!existsSync(join(mainRoom, "squad.db"))) return null;
  return (
    `squad: joining an empty room at ${dir} from the git worktree ${wt}, ` +
    `but the primary clone already has a room at ${mainRoom}. ` +
    `Set SQUAD_DIR=${mainRoom} to join it.`
  );
}

let warnedRoomSplit = false;

/**
 * `CREATE TABLE IF NOT EXISTS` (SCHEMA above) never adds a column to a table
 * that already exists, so a db written before `occurrences` was added to
 * `messages` (#59, system-message dedup) needs an explicit `ALTER TABLE` on
 * open. Idempotent: checked via `PRAGMA table_info`, so re-running against an
 * already-migrated db (or a freshly created one, which already has the
 * column from SCHEMA) is a no-op.
 */
function ensureMessagesOccurrencesColumn(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(messages)").all() as unknown as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === "occurrences")) {
    db.exec("ALTER TABLE messages ADD COLUMN occurrences INTEGER NOT NULL DEFAULT 1");
  }
}

/**
 * Same idea for `messages.session_id` (#135): the posting session's id, so two
 * unrelated sessions sharing one pinned persona stay distinguishable in the
 * transcript. Nullable with no default -- history written before the column
 * existed keeps NULL. Must run after ensureMessagesOccurrencesColumn() so the
 * migrated column order (`..., occurrences, session_id`) matches SCHEMA's
 * fresh-create DDL, which `Squad.importRoom()`'s positional
 * `INSERT INTO t SELECT * FROM t2` depends on. messages is in ROOM_TABLES, so
 * adding this column moved SCHEMA_VERSION 9 -> 10.
 */
function ensureMessagesSessionIdColumn(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(messages)").all() as unknown as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === "session_id"))
    db.exec("ALTER TABLE messages ADD COLUMN session_id TEXT");
}

/**
 * Same idea for `relay_cursors.last_error`/`last_error_at` (#113), added after
 * the table first shipped (#112). relay_cursors is outside ROOM_TABLES, so this
 * does not move SCHEMA_VERSION.
 */
function ensureRelayErrorColumns(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(relay_cursors)").all() as unknown as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === "last_error"))
    db.exec("ALTER TABLE relay_cursors ADD COLUMN last_error TEXT");
  if (!cols.some((c) => c.name === "last_error_at"))
    db.exec("ALTER TABLE relay_cursors ADD COLUMN last_error_at TEXT");
  if (!cols.some((c) => c.name === "failed_message_id"))
    db.exec("ALTER TABLE relay_cursors ADD COLUMN failed_message_id INTEGER");
  db.exec(`
    CREATE INDEX IF NOT EXISTS relay_cursors_failed_message ON relay_cursors (failed_message_id)
    WHERE failed_message_id IS NOT NULL;
    -- An import can assign this ID to a different message after a clear.
    CREATE TRIGGER IF NOT EXISTS relay_failed_message_deleted AFTER DELETE ON messages
    BEGIN
      UPDATE relay_cursors SET failed_message_id=NULL WHERE failed_message_id=OLD.id;
    END;
    -- Older shippers also acquire the lease, but know nothing about failed sends.
    CREATE TRIGGER IF NOT EXISTS relay_failed_message_leased AFTER UPDATE OF lease_expires ON relay_cursors
    WHEN NEW.lease_expires <> 0 AND NEW.failed_message_id IS NOT NULL
    BEGIN
      UPDATE relay_cursors SET failed_message_id=NULL WHERE target=NEW.target;
    END;
  `);
}

function ensureSafehouseEventColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(safehouse_events)");
  const names = () => new Set(columns.all().map(c => c.name));
  const existing = names();
  if (existing.has("redacted") && existing.has("retry_key")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = names();
    if (!current.has("redacted")) {
      db.exec("ALTER TABLE safehouse_events ADD COLUMN redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1))");
    }
    if (!current.has("retry_key")) db.exec("ALTER TABLE safehouse_events ADD COLUMN retry_key TEXT");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * `wake_handles.runtime` gained 'opencode' (#233) and 'antigravity' (#398).
 * SQLite cannot ALTER a CHECK and CREATE TABLE IF NOT EXISTS leaves an
 * existing table alone, so a room created with an older constraint is rebuilt
 * (create, copy, swap) in one transaction. Idempotent: a no-op once the stored
 * DDL names 'antigravity'. wake_handles is outside ROOM_TABLES, so
 * SCHEMA_VERSION does not move.
 */
function ensureWakeHandlesRuntimeCheck(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wake_handles'")
    .get() as { sql?: string } | undefined;
  if (!row?.sql || row.sql.includes("'antigravity'")) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE wake_handles_new (
  persona TEXT PRIMARY KEY,
  runtime TEXT NOT NULL CHECK (runtime IN ('codex', 'claude', 'opencode', 'antigravity')),
  session_ref TEXT NOT NULL,
  cwd TEXT,
  host TEXT NOT NULL,
  no_wake INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
)`);
    db.exec(
      "INSERT INTO wake_handles_new (persona, runtime, session_ref, cwd, host, no_wake, updated_at) " +
        "SELECT persona, runtime, session_ref, cwd, host, no_wake, updated_at FROM wake_handles",
    );
    db.exec("DROP TABLE wake_handles");
    db.exec("ALTER TABLE wake_handles_new RENAME TO wake_handles");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function blobRefsVersion(db: DatabaseSync): number {
  const columns = db.prepare("PRAGMA main.table_info(blob_refs)").all();
  if (!columns.length) throw new Error("missing blob_refs table");
  return columns.some((column) => column.name === "transport") ? SCHEMA_VERSION : DEFAULT_SCHEMA_VERSION;
}

/** SQLite cannot alter a CHECK. Swap the table and stamp it under the same write lock. */
function rebuildBlobRefs(db: DatabaseSync, version: number): void {
  db.exec(`
    CREATE TABLE main.blob_refs_new ${blobRefsSchema(version)};
    INSERT INTO main.blob_refs_new (${BLOB_REF_COLUMNS}) SELECT ${BLOB_REF_COLUMNS} FROM main.blob_refs;
    DROP TABLE main.blob_refs;
    ALTER TABLE main.blob_refs_new RENAME TO blob_refs;
    PRAGMA main.user_version = ${version};
  `);
}

/** Run under the write lock. A running MCP server can see a new opt-in after open. */
export function syncBlobSchema(db: DatabaseSync, requireV14 = false): void {
  const version = blobRefsVersion(db);
  if (version === DEFAULT_SCHEMA_VERSION && offloadPolicy(db).active) {
    rebuildBlobRefs(db, SCHEMA_VERSION);
    return;
  }
  if (requireV14 && version === DEFAULT_SCHEMA_VERSION)
    throw new Error(
      "This room uses schema v13. Enable offload with SQUAD_OFFLOAD=1 or offload.json and " +
        "configure a Safehouse target to use file references or import a v14 backup.",
    );
  if (db.prepare("PRAGMA user_version").get()!.user_version !== version)
    db.exec(`PRAGMA user_version = ${version}`);
}

/** Restore the exact v13 image table only when the older build can read every record. */
export function downgradeToV13(db: DatabaseSync): void {
  immediate(db, () => {
    if (offloadPolicy(db).active)
      throw new Error("squad downgrade: disable offload first (SQUAD_OFFLOAD=0 or offload.json)");
    const version = db.prepare("PRAGMA user_version").get()!.user_version;
    if (version !== blobRefsVersion(db))
      throw new Error("squad downgrade: expected a v13 or v14 room with a matching blob_refs table");
    if (version === DEFAULT_SCHEMA_VERSION) return;
    if (db.prepare("SELECT 1 FROM main.blob_refs WHERE transport <> 'image' LIMIT 1").get())
      throw new Error("squad downgrade: v13 cannot preserve file references. Keep this room on v14.");
    if (db.prepare("SELECT 1 FROM main.node_revisions WHERE json_extract(content_json, '$.archived') IS NOT NULL LIMIT 1").get())
      throw new Error("squad downgrade: v13 cannot read archived node revisions. Keep this room on v14.");
    rebuildBlobRefs(db, DEFAULT_SCHEMA_VERSION);
  });
}

function prepareRoomPath(): string {
  if (!warnedRoomSplit) {
    warnedRoomSplit = true;
    // stderr only: stdout is the MCP stdio transport.
    const warning = roomSplitWarning(squadDir(), process.cwd());
    if (warning) console.error(warning);
  }
  const dir = squadDir();
  mkdirSync(dir, { recursive: true });
  // Creating the room is also the moment to make sure the enclosing repo
  // ignores it (#111) — once per process per room, since the answer only
  // changes when we ourselves change it.
  if (!ignoreChecked.has(dir)) {
    ignoreChecked.add(dir);
    ensureRoomIgnored(dir);
  }
  return join(dir, "squad.db");
}

export function openDb(): DatabaseSync {
  return retryRoomOpen(() => {
    const path = prepareRoomPath();
    let file = databaseFileStat(path);
    if (file === null) {
      closeSync(openSync(path, "a", DB_CREATE_MODE));
      file = databaseFileStat(path);
    }
    if (file === null) throw new RoomChangedDuringOpen("squad.db disappeared before opening");
    return openRoomDatabase(path, file).db;
  });
}

function retryRoomOpen<T>(open: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return open();
    } catch (error) {
      const mayHaveMoved = error instanceof RoomChangedDuringOpen ||
        (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!mayHaveMoved || attempt === 5) throw error;
    }
  }
}

function assertRoomFile(path: string, file: BigIntStats): BigIntStats {
  const current = databaseFileStat(path);
  if (current === null || !sameFile(file, current) || file.birthtimeNs !== current.birthtimeNs) {
    throw new RoomChangedDuringOpen("squad.db changed while it was being opened");
  }
  return current;
}

function hasDifferentDatabaseOrigin(path: string, previous: unknown): boolean {
  if (typeof previous !== "string") return false;
  // Read just the replacement main file. Opening it with the live WAL here
  // could replay old pages, including the very origin we need to compare.
  const main = openQueryConnection(pathToFileURL(path).href + "?immutable=1");
  try {
    if (!main.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'database_origin'").get())
      return false;
    const origin = main.prepare("SELECT id FROM database_origin").get()?.id;
    return typeof origin === "string" && origin !== previous;
  } finally {
    main.close();
  }
}

function openRoomDatabase(
  path: string,
  file: BigIntStats,
  initialize = migrateDb,
): Pick<DbHandle, "db" | "sidecars" | "resolvedPath"> {
  // SQLite uses the resolved filename for its sidecars. Use the same paths
  // for the snapshot, cleanup and lock, including when CLI uses the target
  // directly and MCP reaches it through a symlink.
  // Pin the directory that supplied the room settings. If only squad.db is
  // a symlink, those settings are still beside the link.
  const dir = realpathSync(dirname(path));
  const roomPath = join(dir, basename(path));
  const resolvedPath = realpathSync(roomPath);
  const statePath = `${resolvedPath}-state`;
  const sidecarPaths = walPaths(resolvedPath);
  const assertCurrent = () => {
    if (resolvedPath !== path) assertRoomFile(resolvedPath, file);
    return assertRoomFile(path, file);
  };
  assertCurrent();

  let state: DatabaseSync | undefined;
  let db: DatabaseSync | undefined;
  try {
    // Serialize ownership changes outside the room DB: taking a lock on
    // squad.db itself can already make SQLite replay the wrong WAL.
    state = new DatabaseSync(statePath);
    state.exec(`
      PRAGMA busy_timeout = 5000;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS room_file (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state_inode TEXT NOT NULL,
        db_inode TEXT NOT NULL,
        db_birthtime TEXT,
        db_origin TEXT,
        wal_file TEXT,
        shm_file TEXT,
        wal_header TEXT
      );
    `);
    const stateFile = statSync(statePath, { bigint: true });
    const stateInode = `${stateFile.dev}:${stateFile.ino}`;
    const dbInode = `${file.dev}:${file.ino}`;
    const dbBirthtime = file.birthtimeNs === 0n ? null : file.birthtimeNs.toString();
    const columns = state.prepare("PRAGMA table_info(room_file)").all();
    for (const column of ["db_birthtime", "db_origin"]) {
      if (!columns.some(({ name }) => name === column)) {
        state.exec(`ALTER TABLE room_file ADD COLUMN ${column} TEXT`);
      }
    }
    const recorded = state.prepare("SELECT * FROM room_file WHERE id = 1").get();
    // A copied state file has no authority over this room's WAL. When
    // replacing a database, discard only sidecars recorded for the old file.
    const tracked = recorded?.state_inode === stateInode ? recorded : undefined;
    // For a record without birth time, a newer main file or a different
    // checkpointed origin can still establish that it was replaced.
    const replaced = tracked !== undefined && (tracked.db_inode !== dbInode ||
      (tracked.db_birthtime !== null && dbBirthtime !== null
        ? tracked.db_birthtime !== dbBirthtime
        : file.birthtimeNs > stateFile.mtimeNs ||
          (file.size > 0n && hasDifferentDatabaseOrigin(resolvedPath, tracked.db_origin))));
    const previousSidecars = [recorded?.wal_file, recorded?.shm_file];
    for (const [index, sidecar] of sidecarPaths.entries()) {
      const current = assertCurrent();
      const sidecarFile = databaseFileStat(sidecar);
      const existing = sidecarIdentity(sidecarFile);
      const sameSidecar = replaced && existing !== null && existing === previousSidecars[index];
      // A newly created zero-byte main file has no database header for WAL
      // mode. Its sidecars are stale even if SQLite restarted the old WAL
      // in place after we recorded its header.
      if (current.size > 0n) {
        // Only discard a nonempty WAL when it still matches the record and
        // the main file has a different origin. A new WAL may have been
        // restored with the replacement or recreated by an earlier writer.
        if (replaced && index === 0 && sidecarFile !== null && sidecarFile.size !== 0n &&
            (!sameSidecar || !tracked.wal_header || walHeader(sidecar) !== tracked.wal_header ||
             !hasDifferentDatabaseOrigin(resolvedPath, tracked.db_origin))) {
          throw new Error(
            `${sidecar} may belong to the restored database; ` +
              `if it belongs to the restored database, restore the verified matching set as new files and remove ${statePath} to adopt it; ` +
              "otherwise remove the stale WAL and shared-memory sidecars before reopening",
          );
        }
        if (!sameSidecar) continue;
      }
      assertCurrent();
      try {
        unlinkSync(sidecar);
      } catch (error) {
        if (!missingPath(error)) throw error;
      }
    }
    assertCurrent();
    db = new DatabaseSync(resolvedPath);
    assertCurrent();
    roomConfigLocations.set(db, { dir, database: { path: roomPath, file } });
    initialize(db);
    const sidecars = sidecarPaths.map((path) => ({ path, file: databaseFileStat(path) }));
    assertCurrent();
    const [wal, shm] = sidecars.map(({ file }) => sidecarIdentity(file));
    const header = sidecars[0].file === null ? null : walHeader(sidecars[0].path);
    const origin = db.prepare("SELECT id FROM database_origin").get()?.id ?? null;
    if (
      recorded?.state_inode !== stateInode || recorded.db_inode !== dbInode ||
      recorded.db_birthtime !== dbBirthtime ||
      recorded.wal_file !== wal || recorded.shm_file !== shm || recorded.wal_header !== header ||
      recorded.db_origin !== origin
    ) {
      state.prepare(
        "INSERT OR REPLACE INTO room_file (id, state_inode, db_inode, db_birthtime, db_origin, wal_file, shm_file, wal_header) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      ).run(stateInode, dbInode, dbBirthtime, origin, wal, shm, header);
    }
    state.exec("COMMIT");
    return { db, sidecars, resolvedPath };
  } catch (error) {
    if (db !== undefined) closeConnection(db);
    assertCurrent();
    throw error;
  } finally {
    state?.close();
  }
}

/**
 * Bring an open room up to the default schema, or v14 for active offload.
 * An existing v14 room keeps its file references even after offload is disabled.
 *
 * The search index (SEARCH_SCHEMA) is created last, against the finished
 * schema: opening a room only makes its objects exist. Filling it is left to
 * the first search (src/search.ts), so no open pays for a large room's
 * backfill -- the MCP server has five seconds to come up.
 */
function migrateDb(db: DatabaseSync): void {
  // busy_timeout first: even switching journal_mode takes the write lock, so
  // two processes opening a fresh room at once must wait for each other.
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  ensureMessagesOccurrencesColumn(db);
  ensureMessagesSessionIdColumn(db);
  ensureRelayErrorColumns(db);
  ensureSafehouseEventColumns(db);
  db.exec(`CREATE INDEX IF NOT EXISTS safehouse_events_retry_key
    ON safehouse_events (room_id, retry_key, message_id) WHERE retry_key IS NOT NULL`);
  ensureWakeHandlesRuntimeCheck(db);
  adoptNodes(db);
  db.exec(SEARCH_SCHEMA);
  immediate(db, () => syncBlobSchema(db));
}

/**
 * Canonical identity of a room directory (#144): the real path, so a symlink
 * or a differently-spelled path to the same room compares equal. A path that
 * does not exist yet canonicalizes through its nearest existing ancestor.
 */
export function canonicalRoomDir(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(canonicalRoomDir(parent), basename(abs));
  }
}

/** SQLite places journals beside the resolved database file, including through a file symlink. */
export function canonicalRoomDbPath(dir: string): string {
  return canonicalRoomDir(join(dir, "squad.db"));
}

/**
 * Locate the owning repo and canonical room for a repo, a directory inside
 * it, or its explicit `.squad` path. A checkout can share another checkout's
 * room, and the owner can store that room outside its repo. Relative policy
 * entries belong to the checkout whose `.squad` provides the room.
 */
export function roomLocationForPath(path: string): { repoRoot: string; dir: string } | null {
  const abs = resolve(path);
  const start = basename(abs) === ".squad" ? dirname(abs) : abs;
  const repoRoot = findRepoRoot(canonicalRoomDir(start));
  if (!repoRoot) return null;
  let roomPath = join(repoRoot, ".squad");
  const dir = canonicalRoomDir(roomPath);
  if (basename(dir) === ".squad") return { repoRoot: dirname(dir), dir };

  // For custom storage, retain the last checkout's .squad on the way there.
  let owner = repoRoot;
  const visited = new Set<string>();
  while (roomPath !== dir) {
    if (visited.has(roomPath)) throw new Error(`cyclic room symlink at ${roomPath}`);
    visited.add(roomPath);
    const target = readlinkSync(roomPath);
    const targetPath = isAbsolute(target) ? target : `${dirname(roomPath)}${sep}${target}`;
    // Resolve the parent first, so a final .squad symlink stays visible.
    roomPath = join(realpathSync(dirname(targetPath)), basename(targetPath));
    if (basename(roomPath) === ".squad") owner = dirname(roomPath);
  }
  return { repoRoot: owner, dir };
}

export function roomDirForPath(path: string): string | null {
  return roomLocationForPath(path)?.dir ?? null;
}

/**
 * Open another, *already existing* room by its directory (#144) -- the origin
 * room a cross-room reply is delivered into. Never creates a room: a missing
 * squad.db is an error, so a moved or deleted origin cannot be silently
 * replaced by a fresh empty room nobody watches. A database stamped by a
 * newer, incompatible squad build is refused rather than written to; an older
 * one is migrated additively exactly as openDb() would on its own next open.
 */
export function openExistingRoom(dir: string): DatabaseSync {
  return openExistingRoomWith(dir, migrateDb);
}

/** Open the existing room with the usual file and WAL checks, without first migrating it. */
export function downgradeRoomToV13(dir: string): void {
  openExistingRoomWith(dir, downgradeToV13).close();
}

function openExistingRoomWith(dir: string, initialize: (db: DatabaseSync) => void): DatabaseSync {
  const path = join(dir, "squad.db");
  const file = databaseFileStat(path);
  if (file === null)
    throw new Error(`no squad room at ${dir} (it may have moved or been removed); no room was created`);
  try {
    return openRoomDatabase(path, file, (db) => {
      db.exec("PRAGMA busy_timeout = 5000");
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version > SCHEMA_VERSION)
        throw new Error(
          `the squad room at ${dir} uses schema v${version}, newer than this build's v${SCHEMA_VERSION}; ` +
            "upgrade squad before routing into it",
        );
      initialize(db);
    }).db;
  } catch (err) {
    if (err instanceof Error && /schema v\d+, newer/.test(err.message)) throw err;
    throw new Error(
      `the squad room at ${dir} is not a compatible squad database: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Observe an existing room without creating, adopting, or migrating its state. */
export function openDbReadOnly(): DatabaseSync {
  const db = new DatabaseSync(dbPath(), { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (!READABLE_SCHEMA_VERSIONS.includes(version.user_version))
      throw new Error(`Room schema ${version.user_version} cannot be inspected by this build (expected ${READABLE_SCHEMA_VERSIONS.join(" or ")}). Use a compatible Squad build or upgrade the room explicitly before retrying.`);
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openRoomReadOnly(dir: string = squadDir()): DatabaseSync {
  const file = join(dir, "squad.db");
  if (!existsSync(file))
    throw new Error(`no squad room at ${dir}; no room was created`);
  return openQueryConnection(file);
}

function openQueryConnection(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = 1");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readStamp(file: string): BigIntStats | undefined {
  return statSync(file, { bigint: true, throwIfNoEntry: false });
}

function sameReadStamp(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  if (!before || !after) return before === after;
  return after.dev === before.dev && after.ino === before.ino &&
    after.ctimeNs === before.ctimeNs && after.mtimeNs === before.mtimeNs && after.size === before.size;
}

function readWalHeader(file: string): Buffer {
  const fd = openSync(file, "r");
  try {
    const header = Buffer.alloc(32);
    return header.subarray(0, readSync(fd, header, 0, header.length, 0));
  } finally {
    closeSync(fd);
  }
}

/** mkdtemp errors describe the destination. A copy error can also come from the source. */
function scratchUnavailable(error: unknown, creatingDirectory: boolean): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT" || code === "EFBIG" || code === "EROFS" ||
    (creatingDirectory && (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ENOTDIR"));
}

/**
 * Keep SQLite on a private snapshot even when the configured temp volume is
 * unavailable. Each candidate gets its own mode-0700 directory. Remove
 * partial copies before moving to another filesystem.
 */
function copyRoomFiles(room: string, file: string, wal: boolean, rollback: boolean): string {
  const roots = new Set([
    resolve(tmpdir()),
    process.env.XDG_RUNTIME_DIR,
    process.platform === "linux" ? "/dev/shm" : undefined,
    process.env.XDG_CACHE_HOME,
    homedir(),
  ]);
  const sourceDirs = [canonicalRoomDir(room), dirname(file)];
  let firstError: unknown;
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue;
    let scratch: string | undefined;
    try {
      const parent = realpathSync(root);
      if (sourceDirs.some((dir) => parent === dir || parent.startsWith(join(dir, sep)))) continue;
      scratch = mkdtempSync(join(parent, "squad-read-"));
      const copy = join(scratch, "squad.db");
      copyFileSync(file, copy, constants.COPYFILE_FICLONE);
      if (wal) copyFileSync(file + "-wal", copy + "-wal", constants.COPYFILE_FICLONE);
      if (rollback) copyFileSync(file + "-journal", copy + "-journal", constants.COPYFILE_FICLONE);
      return scratch;
    } catch (error) {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      if (!scratchUnavailable(error, scratch === undefined)) throw error;
      firstError ??= error;
    }
  }
  throw firstError ?? new Error("no scratch directory available outside the source room");
}

/** Run a synchronous, repeatable read without creating sidecars in the source room. */
export function readRoom<T>(dir: string, read: (db: DatabaseSync) => T): T {
  for (let attempt = 0; attempt < 3; attempt++) {
    const file = canonicalRoomDbPath(dir);
    const walPath = file + "-wal";
    const before = readStamp(file);
    if (!before) throw new Error(`no squad room at ${dir}; no room was created`);
    const wal = readStamp(walPath);
    const rollback = readStamp(file + "-journal");
    const databaseUnchanged = () =>
      canonicalRoomDbPath(dir) === file &&
      sameReadStamp(before, readStamp(file)) &&
      sameReadStamp(rollback, readStamp(file + "-journal"));
    const unchanged = () =>
      databaseUnchanged() && sameReadStamp(wal, readStamp(walPath));

    if (wal || rollback) {
      // SQLite can recreate sidecars when the last writer checkpoints and exits
      // just before a live reader's first SELECT. Copy the matching database and
      // journal so SQLite can handle them privately. WAL frames append within
      // a generation and SQLite's checksums delimit the last complete commit
      // in the copy. An append need not invalidate the snapshot, but a reset
      // changes the header salts and a checkpoint can change the main file.
      let scratch: string;
      let header: Buffer | undefined;
      try {
        header = wal && readWalHeader(walPath);
        scratch = copyRoomFiles(dir, file, !!wal, !!rollback);
      } catch (error) {
        if (unchanged()) throw error;
        continue;
      }
      try {
        const copy = join(scratch, "squad.db");
        try {
          if (wal && header) {
            const copiedHeader = readWalHeader(copy + "-wal");
            const sourceHeader = readWalHeader(walPath);
            const current = readStamp(walPath);
            if (!current || current.ino !== wal.ino || current.dev !== wal.dev ||
                !header.equals(copiedHeader) || !header.equals(sourceHeader)) continue;
          } else if (readStamp(walPath)) {
            continue;
          }
        } catch (error) {
          if (unchanged()) throw error;
          continue;
        }
        if (!databaseUnchanged()) continue;

        const db = openRoomReadOnly(scratch);
        try {
          return read(db);
        } finally {
          db.close();
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }

    // A journal-free read can skip the copy. Validate after reading because
    // SQLite's immutable mode skips locking and ignores live journals.
    const db = openQueryConnection(pathToFileURL(file).href + "?immutable=1");
    try {
      const result = read(db);
      if (unchanged()) return result;
    } catch (error) {
      if (unchanged()) throw error;
    } finally {
      db.close();
    }
  }
  throw new Error(`room at ${dir} changed repeatedly during a read-only operation; retry`);
}

/** Run `fn` in an IMMEDIATE transaction on `db`, rolling back on any throw. */
export function immediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // COMMIT itself failed and already ended the transaction.
    }
    throw err;
  }
}
