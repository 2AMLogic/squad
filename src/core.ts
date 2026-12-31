import {
  renderOutline,
  publishOutline,
  outlinePublications,
  validateOutlinePath,
  type OutlinePublishOptions,
} from "./outline.js";
import {
  buildRoomDoctorReport,
  commitExistsLocally,
  inspectRoomStorage,
  type RoomReviewRow,
} from "./room-doctor.js";
import * as nodes from "./nodes.js";
import { recordNodeRevision, bindNodes, type NodeMetadata } from "./nodes.js";
import { executeIntegration, type BankOptions } from "./integration-executor.js";
import { IntegrationLedger, type IntegrationSubmission, type IntegrationFilter } from "./integration-ledger.js";
import { resolveIntegration, validateIntegration, type IntegrationInput, type IntegrationState } from "./integration.js";
import type { AgentIdentity } from "./identity.js";
import * as sessions from "./sessions.js";
import type { IdentityCollision, LeaveResult, Member, PersonaRequestResult, Session } from "./sessions.js";
import { assertInline, fitHandoff, offloadPolicy, storeArtifact, type Artifact } from "./offload.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync, backup } from "node:sqlite";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  BLOB_REF_COLUMNS,
  canonicalRoomDir,
  DEFAULT_SCHEMA_VERSION,
  immediate,
  READABLE_SCHEMA_VERSIONS,
  ROOM_TABLES,
  ROOM_TABLES_BEFORE_BLOB_REFS,
  SCHEMA_VERSION,
  syncBlobSchema,
} from "./db.js";
import * as board from "./board.js";
import * as deliveries from "./deliveries.js";
import type {
  CrossRoomRequestView,
  DeliveryFaults,
  DeliveryResult,
  MessageRoute,
  PendingDeliveryView,
  ReplyResult,
} from "./deliveries.js";
import {
  backlog,
  claimReleaseLine,
  expiredClaims,
  pruneRoom,
  retentionCutoff,
  retentionMs,
  type Backlog,
  type ExpiredClaim,
  type PruneOptions,
  type PruneReport,
} from "./retention.js";
import type { Claim, ClaimView, Goal } from "./board.js";
import * as cards from "./cards.js";
import type {
  Card,
  CardCreateFields,
  CardDetail,
  CardEvidence,
  CardPhase,
  CardUpdateFields,
  EvidenceType,
} from "./cards.js";
import * as diverge from "./diverge.js";
import type { DivergenceRound, DivergenceStatus, DivergenceSubmission } from "./diverge.js";
import * as reviews from "./reviews.js";
import * as steward from "./steward.js";
import type { ReviewPriority, ReviewRequestView, ReviewStatus } from "./reviews.js";
import {
  DEFAULT_JOIN_HANDOFFS,
  MAX_JOIN_HANDOFFS,
  formatHandoff,
  MAX_HANDOFF_ARTIFACTS,
  hasHandoffFields,
  parseHandoff,
  type HandoffFields,
  type HandoffView,
} from "./handoff.js";

export { receiveCrossRoomRequest } from "./deliveries.js";
export type {
  CrossRoomRequestView,
  DeliveryFaults,
  DeliveryResult,
  MessageRoute,
  PendingDeliveryView,
  ReplyResult,
  RouteDirection,
} from "./deliveries.js";

export {
  PERSONA_REFINEMENT_SEPARATOR,
  SHORT_SESSION_ID_LENGTH,
  isPersonaRefinement,
  shortSessionId,
  type IdentityCollision,
  type LeaveResult,
  type Member,
  type MemberSession,
  type PersonaRequestResult,
  type Session,
} from "./sessions.js";

export type MessageKind = "chat" | "system" | "handoff";

export interface Message {
  id: number;
  sender: string;
  kind: MessageKind;
  body: string;
  /**
   * When `occurrences > 1`, `ts` is the *last* occurrence's timestamp, not the
   * first — see `occurrences` below.
   */
  ts: string;
  /**
   * How many consecutive identical `"system"` messages from `sender` this row
   * represents (#59). Always 1 for `"chat"` messages, and for a `"system"`
   * message whose immediately preceding message from the same sender differs
   * in body. `Squad.send()` collapses an exact repeat into this counter
   * in place — bumping it and refreshing `ts` — instead of inserting a new
   * row, so a persistently failing startup (or any other repeating system
   * notice) occupies one row/slot no matter how many times it recurs.
   */
  occurrences: number;
  /**
   * The posting connection's session id (#135, Option B of #120) -- what
   * distinguishes two sessions sharing one persona, since `sender` alone
   * cannot. For a pinned persona (`SQUAD_PERSONA`), a session resumed via
   * `SQUAD_SESSION_ID` keeps the same stored value. For an automatic
   * identity, `SQUAD_SESSION_ID` is the resume token and must never be
   * readable in the room, so each process stores its own per-process presence
   * id instead; the persona, which is unique per automatic identity, already
   * tells them apart. Each non-resuming session gets a fresh id. NULL for
   * rows written before the column existed. A collapsed `"system"` repeat keeps the session id
   * of the row it collapsed into.
   */
  session_id: string | null;
  /**
   * Cross-room routing metadata (#144) -- present only on a message that
   * arrived through `squad send --room`, a reply to one, a delivered copy of
   * such a reply, or an explicit local reply. Absent for every ordinary
   * message, so their payloads are unchanged.
   */
  route?: MessageRoute;
}

/** What `join()` returns: the caller's lease plus a full room snapshot. */
export interface JoinResult {
  session_id: string;
  joined_at: string;
  lease_expires_at: string;
  /** Everyone present, including the caller, with derived presence. */
  members: Member[];
  goals: Goal[];
  nodes: ReturnType<Squad["nodeList"]>;
  claims: ClaimView[];
  /**
   * Directed review requests still gating the caller (see `pendingReviews`):
   * most urgent first, so a re-entering peer can work by priority instead of
   * reading chat chronologically.
   */
  pending_reviews: ReviewRequestView[];
  /**
   * Cross-room requests (#144) that arrived here and have no delivered reply
   * yet, oldest first, read from durable routing state rather than `recent`,
   * so an old unanswered request stays visible however busy the room is.
   */
  cross_room_requests: CrossRoomRequestView[];
  /** Replies stored here whose delivery to the asking room is still pending. */
  pending_deliveries: PendingDeliveryView[];
  /** Only the retention window (#404): older messages are left out. */
  recent: Message[];
  /** Latest handoff summaries (#426), oldest first, regardless of retention window. */
  handoffs: HandoffView[];
  /**
   * Set only when rows older than the retention window are waiting for
   * `squad prune` (#404): counts and a one-line hint.
   */
  backlog?: Backlog;
  /**
   * Set only when the identity you joined under is already held by another
   * live session — the silent-mute condition from #50.
   */
  identity_collision?: IdentityCollision;
}

/** Stored messages on each side of the target when `context` is not given (#418). */
export const DEFAULT_READ_CONTEXT = 2;

/**
 * Hard cap on `context` (#418). A neighbor-context read is how an agent pulls
 * old history back into its context, so an unbounded `k` would be the flood
 * the retention window exists to prevent: one call could return the whole room.
 */
export const MAX_READ_CONTEXT = 100;

/** What `readContext()` returns: one message with its neighborhood (#418). */
export interface ReadContextResult {
  /** The requested message id. */
  id: number;
  /** Stored messages asked for on each side. */
  context: number;
  /**
   * Where the target sits in `messages`. Fewer than `context` messages before
   * it means stored history starts there; fewer after it means stored history
   * ends there.
   */
  target_index: number;
  /** The target plus up to `context` stored messages before it and as many after, in id order. */
  messages: Message[];
}

/**
 * The room-state summary `squad_check` returns alongside your unread
 * messages. Extracted from the MCP handler so its contents — in particular
 * the pending-directed review counts — are directly testable.
 */
export interface CheckSummary {
  integration: ReturnType<Squad["integrationSummary"]>;
  peers: Member[];
  session_id: string | null;
  lease_expires_at: string | null;
  open_goals: number;
  active_claims: number;
  /** How many directed review requests are still gating you. */
  pending_review_count: number;
  /** Those same requests, most urgent first. */
  pending_reviews: ReviewRequestView[];
  /** How many inbound cross-room requests have no delivered reply yet (#144). */
  cross_room_request_count: number;
  /** Those requests, oldest first. */
  cross_room_requests: CrossRoomRequestView[];
}

export {
  REVIEW_OPEN_STATUSES,
  REVIEW_PRIORITIES,
  REVIEW_STATUSES,
  type ReviewPriority,
  type ReviewRequest,
  type ReviewRequestView,
  type ReviewStatus,
} from "./reviews.js";
export type { DivergenceRound, DivergenceStatus, DivergenceSubmission } from "./diverge.js";

export {
  CARD_PHASES,
  CARD_TERMINAL_PHASES,
  CARD_UPDATE_FIELDS,
  EVIDENCE_TYPES,
} from "./cards.js";
export type {
  Card,
  CardCreateFields,
  CardDetail,
  CardEvidence,
  CardPhase,
  CardTransition,
  CardUpdateFields,
  ClaimKind,
  EvidenceType,
} from "./cards.js";
export type { Claim, ClaimView, Goal } from "./board.js";
export {
  DEFAULT_IDLE_MINUTES,
  DEFAULT_STALE_MINUTES,
  idleMinutes,
  presenceState,
  staleMinutes,
  type PresenceState,
} from "./presence.js";

const now = () => new Date().toISOString();

export class Squad {
  private sessionState: sessions.SessionState;

  constructor(
    private db: DatabaseSync,
    persona?: string,
    identity: AgentIdentity = {},
  ) {
    this.sessionState = sessions.createSessionState(db, persona, identity);
  }

  /** Continue the same MCP session in a replacement room. Calls in flight
   * keep the original Squad and its database until they finish. */
  withDb(db: DatabaseSync): Squad {
    const next = Object.assign(Object.create(Squad.prototype) as Squad, this);
    next.sessionState = sessions.copySessionState(db, this.sessionState);
    next.db = db;
    next._roomDir = undefined;
    return next;
  }

  /**
   * Called after a message row is inserted (#113) -- src/mcp.ts sets this to
   * `opportunisticRelay(db)` so a live server ships room chat as it happens.
   * Must be fire-and-forget: it runs inside the tool call's request path, so
   * it is invoked through `messageInserted()`, which swallows anything it
   * throws, and it must not return work the caller would wait on. Unset (the
   * default, and always for the CLI) means no relay side effect at all.
   */
  onMessageInserted: (() => void) | null = null;

  /** Test-only crash-injection hooks for cross-room delivery (#144). */
  deliveryFaults: DeliveryFaults | null = null;

  private _roomDir: string | null | undefined;

  /**
   * Canonical directory of this room (the dir holding squad.db), derived from
   * the open database file itself so every caller agrees on the room's
   * identity without plumbing a path through. Null for an in-memory db, which
   * therefore cannot take part in cross-room routing.
   */
  get roomDir(): string | null {
    if (this._roomDir === undefined) {
      const rows = this.db.prepare("PRAGMA database_list").all() as unknown as Array<{ name: string; file: string }>;
      const file = rows.find((r) => r.name === "main")?.file;
      this._roomDir = file ? canonicalRoomDir(dirname(file)) : null;
    }
    return this._roomDir;
  }

  private messageInserted(): void {
    try {
      this.onMessageInserted?.();
    } catch {
      // A relay hook can never fail the room operation that triggered it.
    }
  }

  /** Automatic resume token; explicit personas must resume through SQUAD_PERSONA. */
  get identityId(): string | null {
    return this.sessionState.automaticIdentity?.sessionId ?? null;
  }

  get persona(): string {
    return this.sessionState.persona;
  }

  /** This connection's session id, or null before its first operation. */
  get sessionId(): string | null {
    return this.sessionState.sessionId;
  }

  /** SAVEPOINTs preserve a read snapshot without writes and nest inside callers. */
  private nodeTransaction<T>(fn: () => T): T {
    const savepoint = `node_${randomUUID().replaceAll("-", "")}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    }
  }

  nodeCreate(fields: CardCreateFields & Partial<NodeMetadata>) {
    return nodes.nodeCreate(this.nodeContext(), fields);
  }

  nodeUpdate(
    id: number,
    expectedRevision: number,
    fields: Partial<NodeMetadata>,
  ) {
    return nodes.nodeUpdate(this.nodeContext(), id, expectedRevision, fields);
  }

  /** Pure read: presence, leases, cursor and node history are never changed. */
  nodeGet(id: number) {
    return nodes.nodeGet(this.nodeContext(), id);
  }

  /** One revision's original content, including the evidence and transitions the card had reached; a pure read like `nodeGet`. */
  nodeRevision(id: number, revision: number, archived?: Buffer) {
    return nodes.nodeRevision(this.nodeContext(), id, revision, archived);
  }

  /** Rewrites the full snapshots older builds stored into the compact form and returns the freed space to the filesystem (#378). */
  nodeCompactRevisions() {
    return nodes.compactNodeRevisions(this.db);
  }

  nodeList() {
    return nodes.nodeList(this.nodeContext());
  }

  /** Every full node snapshot in ascending id order, one read inside the caller's transaction. */
  private nodeSnapshots() {
    return nodes.nodeSnapshots(this.nodeContext());
  }

  nodeClaim(id: number, expectedRevision: number, target?: string) {
    return nodes.nodeClaim(this.nodeContext(), id, expectedRevision, target);
  }

  async nodeReview(
    requestId: number,
    input: {
      request_key: string;
      attempt_id: string;
      verdict: "approve" | "reject";
      rationale: string;
    },
    options: BankOptions = {},
  ) {
    return nodes.nodeReview(this.nodeContext(), requestId, input, options);
  }

  nodeSubmit(
    id: number,
    expectedRevision: number,
    requestKey: string,
    configRevision: number,
  ) {
    return nodes.nodeSubmit(
      this.nodeContext(),
      id,
      expectedRevision,
      requestKey,
      configRevision,
    );
  }

  private nodeContext(): nodes.NodeContext {
    return {
      db: this.db,
      persona: () => this.persona,
      sessionId: () => this.sessionId,
      identityId: this.identityId,
      provider: this.sessionState.automaticIdentity?.provider ?? null,
      model: this.sessionState.automaticIdentity?.model ?? null,
      nodeTransaction: (fn) => this.nodeTransaction(fn),
      touch: () => this.touch(),
      send: (body, kind) => this.send(body, kind),
      claim: (path) => this.claim(path),
      cardContext: () => this.cardContext(),
      reviewContext: () => this.reviewContext(),
      reviewOpen: (target, body, opts) => this.reviewOpen(target, body, opts),
      reviewResolve: (id, resolution) => this.reviewResolve(id, resolution),
      integrationGet: () => this.integrationGet(),
      integrationAttempt: (id) => this.integrationAttempt(id),
      integrationSubmit: (input) => this.integrationSubmit(input),
    };
  }

  /** Durable authoritative state, available to every identity without touching presence. */
  stewardStatus() {
    return steward.stewardStatus(this.stewardContext());
  }

  /** One explicitly invoked pass. No scheduler, automatic banking or science approval. */
  stewardTick() {
    return steward.stewardTick(this.stewardContext());
  }

  private stewardContext(): steward.StewardContext {
    return {
      db: this.db,
      persona: this.persona,
      nodeTransaction: (fn) => this.nodeTransaction(fn),
      integrationGet: () => this.integrationGet(),
      nodeSnapshots: () => this.nodeSnapshots(),
      integrationAttempt: (id) => this.integrationAttempt(id),
      outlineStatusFrom: (snapshot, configuration) =>
        this.outlineStatusFrom(snapshot, configuration),
      ensureSession: () => {
        if (!this.sessionId) this.touch();
        return this.sessionId!;
      },
      messageInserted: () => this.messageInserted(),
    };
  }

  /**
   * `squad doctor --room`: a read-only, evidence-first drift report over
   * exactly the same durable state `stewardStatus()` reads, plus a bounded
   * scan of chat for informal "banked" claims cross-checked against the
   * verified integration ledger. Unlike `stewardTick`, this never writes --
   * no reminders sent, no presence touched -- and unlike `send`/`read`, it
   * never renews a session. One SAVEPOINT gives every section of the report
   * a single consistent observed revision/state.
   *
   * The storage footprint (#420) is read in the same savepoint, through
   * strictly read-only SELECT/PRAGMA statements plus a `stat` of the db and
   * WAL files: no cursor, session or schema is touched.
   */
  roomDoctor(options: { message_limit?: number } = {}) {
    return this.nodeTransaction(() => {
      const nowMs = Date.now();
      const status = this.stewardStatus();
      const reviewRequests = this.db
        .prepare(
          `SELECT n.card_id, n.revision, r.* FROM node_review_requests n
           JOIN review_requests r ON r.id = n.request_id ORDER BY r.id`,
        )
        .all() as unknown as RoomReviewRow[];
      const messages = (
        this.db
          .prepare("SELECT * FROM messages WHERE kind='chat' ORDER BY id DESC LIMIT ?")
          .all(options.message_limit ?? 2000) as unknown as Message[]
      ).reverse();
      return buildRoomDoctorReport({
        status,
        reviewRequests,
        messages,
        now: nowMs,
        storage: inspectRoomStorage(this.db, { now: nowMs }),
        checkCommitExists: status.configuration.config
          ? (repository, commit) => commitExistsLocally(repository, commit)
          : undefined,
        crossRoomRequests: this.crossRoomRequests(nowMs, { includeExpired: true }),
        pendingDeliveries: this.pendingDeliveries(nowMs),
      });
    });
  }

  outlineRender() {
    return this.nodeTransaction(() =>
      renderOutline(this.integrationGet(), this.nodeSnapshots()),
    );
  }
  outlineStatus(path = "SQUAD_OUTLINE.md") {
    validateOutlinePath(path);
    return this.nodeTransaction(() =>
      this.outlineStatusFrom(this.outlineRender(), this.integrationGet(), path),
    );
  }
  /** Freshness of an already-rendered outline against a configuration already read in the same transaction. */
  private outlineStatusFrom(
    snapshot: ReturnType<typeof renderOutline>,
    configuration: IntegrationState,
    path = "SQUAD_OUTLINE.md",
  ) {
    const publications = outlinePublications(this.db, this.persona, path);
    const latest = [...publications]
      .reverse()
      .find(
        (p) =>
          p.attempt.status === "verified" &&
          p.config_revision === configuration.revision,
      );
    return {
      path,
      version: snapshot.version,
      fresh: latest?.version === snapshot.version,
      remote_visibility: "unobserved" as const,
      publications,
    };
  }
  async outlinePublish(options: OutlinePublishOptions) {
    return publishOutline(
      this.db,
      this.persona,
      () => this.outlineRender(),
      () => this.integrationGet(),
      () => this.touch(),
      options,
    );
  }

  integrationSubmit(input: IntegrationSubmission) {
    const result = new IntegrationLedger(this.db, this.persona).submit(input, attempt => bindNodes(this.db, attempt, input.node_revisions));
    this.touch();
    return result;
  }
  async bank(id: string, options: BankOptions = {}) {
    return executeIntegration(new IntegrationLedger(this.db, this.persona), id, () => this.integrationGet(), () => this.touch(), options);
  }
  integrationSummary() {
    const counts = { pending: 0, failed: 0, verified: 0 };
    for (const row of this.db.prepare("SELECT status, COUNT(*) AS count FROM integration_attempts GROUP BY status").all() as {status: keyof typeof counts; count: number}[]) counts[row.status] = row.count;
    return { configuration: this.integrationGet(), known_submissions: counts, counts_scope: "all_configuration_revisions" as const, local_work_visibility: "unobserved" as const };
  }
  integrationAttempt(id: string) { return new IntegrationLedger(this.db, this.persona).get(id); }
  integrationAttempts(filter: IntegrationFilter = {}) { return new IntegrationLedger(this.db, this.persona).list(filter); }

  integrationGet(): IntegrationState {
    const row = this.db.prepare("SELECT * FROM integration_configs ORDER BY revision DESC LIMIT 1").get() as
      { revision: number; config_json: string | null; updated_by: string; updated_ts: string } | undefined;
    return row ? { revision: row.revision, config: row.config_json === null ? null : JSON.parse(row.config_json),
      updated_by: row.updated_by, updated_ts: row.updated_ts }
      : { revision: 0, config: null, updated_by: null, updated_ts: null };
  }

  integrationSet(input: IntegrationInput, expectedRevision: number): IntegrationState {
    return this.writeIntegration(resolveIntegration(input), expectedRevision);
  }

  integrationUnset(expectedRevision: number): IntegrationState {
    return this.writeIntegration(null, expectedRevision);
  }

  integrationValidate(): IntegrationState {
    const state = this.integrationGet();
    if (!state.config) throw new Error("integration: room is not configured");
    validateIntegration(state.config);
    return state;
  }

  private writeIntegration(config: IntegrationState["config"], expectedRevision: number): IntegrationState {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new Error("integration: expected_revision must be a non-negative integer");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.integrationGet();
      if (current.revision !== expectedRevision) throw new Error(`integration: revision changed (expected ${expectedRevision}, current ${current.revision}); read configuration again`);
      this.db.prepare("INSERT INTO integration_configs (config_json, updated_by, updated_ts) VALUES (?, ?, ?)")
        .run(config === null ? null : JSON.stringify(config), this.persona, new Date().toISOString());
      const state = this.integrationGet();
      this.send(`${this.persona} changed integration configuration to revision ${state.revision}: ${config
        ? `repository=${config.repository}, remote=${config.remote}, branch=${config.branch}, steward=${config.steward}; full configuration available via integration show`
        : "disabled"}`, "system");
      this.db.exec("COMMIT");
      return state;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private sessionContext(): sessions.SessionContext {
    return {
      db: this.db,
      state: this.sessionState,
      send: (body, kind) => this.send(body, kind),
    };
  }

  /** Apply a self-reported model label to a newly minted automatic identity. */
  requestModelLabel(model: string): PersonaRequestResult {
    return sessions.requestModelLabel(this.sessionContext(), model);
  }

  setPersona(persona: string): void {
    sessions.setPersona(this.sessionContext(), persona);
  }

  /** Rename this connection, allowing refinements within a pinned namespace. */
  requestPersona(requested: string, pinned?: string | null): PersonaRequestResult {
    return sessions.requestPersona(this.sessionContext(), requested, pinned);
  }

  /** Publish this connection's presence and renew its lease. */
  touch(): void {
    sessions.touch(this.sessionContext());
  }

  registerHolder(pid: number = process.pid): void {
    sessions.registerHolder(this.sessionContext(), pid);
  }

  unregisterHolder(pid: number = process.pid): void {
    sessions.unregisterHolder(this.sessionContext(), pid);
  }

  listHolders(): Array<{ host: string; pid: number; started_at: string | null }> {
    return sessions.listHolders(this.sessionContext());
  }

  session(): Session | null {
    return sessions.session(this.sessionContext());
  }

  /** Other sessions holding this persona with an unexpired lease. */
  collidingSessions(): string[] {
    return sessions.collidingSessions(this.sessionContext());
  }

  /** End this session, or all sessions of the persona when a fresh CLI leaves. */
  leave(options: { ownSessionOnly?: boolean } = {}): LeaveResult {
    return sessions.leave(this.sessionContext(), options);
  }

  /**
   * Post a message. `"system"` messages are deduped against this sender's own
   * immediately preceding message (#59): if that message is also `"system"`
   * with an identical body, this call collapses into it in place — bumping
   * `occurrences` and refreshing `ts` to now — instead of inserting a new
   * row, so a persistently repeating system notice (e.g. an MCP startup
   * failure retried on every session start) occupies one row no matter how
   * many times it recurs. `"chat"` messages are never collapsed, even if
   * byte-identical to a prior one — only `"system"` is scoped in, per #59's
   * acceptance criteria. Scoped to *this sender's* last message, not the
   * table's last message overall, so two different personas posting the same
   * body never collapse into each other's row.
   */
  send(
    body: string,
    kind: MessageKind = "chat",
    handoff?: Omit<HandoffFields, "attachments"> & { files?: readonly Artifact[]; attachments?: never },
  ): Message {
    const { files, attachments, ...fields } = handoff ?? {};
    if (attachments != null)
      throw new Error("squad send: supply attachment files through 'files' so their contents can be checked for this room");
    if (kind !== "handoff" && (hasHandoffFields(fields) || files !== undefined)) {
      throw new Error("squad send: title, artifacts and attachments are only allowed when kind is 'handoff'");
    }
    let storedBody = kind === "handoff" ? formatHandoff(body, fields) : body;
    if (kind === "handoff") {
      // Offload limits apply before anything is written (#455): a file that
      // still has to be uploaded stops the send here.
      const policy = offloadPolicy(this.db);
      assertInline(policy, "handoff body", body);
      if (files?.length) {
        if (files.length > MAX_HANDOFF_ARTIFACTS)
          throw new Error(`handoff accepts at most ${MAX_HANDOFF_ARTIFACTS} attachments`);
        const records = files.map((file) => storeArtifact(this.db, file, policy));
        storedBody = fitHandoff(this.db, files, records, policy, (attachments) =>
          formatHandoff(body, { ...fields, attachments }),
        );
      }
    }
    this.touch();
    const ts = now();
    if (kind === "system") {
      const last = this.db
        .prepare("SELECT * FROM messages WHERE sender = ? ORDER BY id DESC LIMIT 1")
        .get(this.persona) as unknown as Message | undefined;
      if (last && last.kind === "system" && last.body === storedBody) {
        const occurrences = (last.occurrences ?? 1) + 1;
        this.db
          .prepare("UPDATE messages SET ts = ?, occurrences = ? WHERE id = ?")
          .run(ts, occurrences, last.id);
        return {
          id: last.id,
          sender: this.persona,
          kind,
          body: storedBody,
          ts,
          occurrences,
          session_id: last.session_id ?? null,
        };
      }
    }
    const { lastInsertRowid } = this.db
      .prepare(
        "INSERT INTO messages (sender, kind, body, ts, occurrences, session_id) VALUES (?, ?, ?, ?, 1, ?)",
      )
      .run(this.persona, kind, storedBody, ts, this.sessionId);
    this.messageInserted();
    return {
      id: Number(lastInsertRowid),
      sender: this.persona,
      kind,
      body: storedBody,
      ts,
      occurrences: 1,
      session_id: this.sessionId,
    };
  }

  recentHandoffs(limit: number = DEFAULT_JOIN_HANDOFFS, throughId: number | null = null): HandoffView[] {
    if (!Number.isInteger(limit) || limit < 0 || limit > MAX_JOIN_HANDOFFS) {
      throw new Error(`handoff limit must be an integer from 0 to ${MAX_JOIN_HANDOFFS}, got '${limit}'`);
    }
    if (limit === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT id, sender, body, ts FROM messages
          WHERE kind = 'handoff' AND id <= COALESCE(?, (SELECT MAX(id) FROM messages))
          ORDER BY id DESC LIMIT ?`,
      )
      .all(throughId, limit) as unknown as Array<{ id: number; sender: string; body: string; ts: string }>;
    return rows.reverse().map((row) => ({
      id: row.id,
      ts: row.ts,
      sender: row.sender,
      ...parseHandoff(row.body),
    }));
  }

  /**
   * Stateless recent-history replay. Never touches any cursor. `since` (an ISO
   * timestamp) leaves out older messages: join() passes the retention cutoff
   * (#404); `squad read` asks for plain history and passes nothing.
   */
  read(limit = 30, opts: { since?: string | null; throughId?: number } = {}): Message[] {
    this.touch();
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
          WHERE id <= COALESCE(?, (SELECT MAX(id) FROM messages)) AND ts >= ?
          ORDER BY id DESC LIMIT ?`,
      )
      .all(opts.throughId ?? null, opts.since ?? "", limit) as unknown as Message[];
    return this.withRoutes(rows.reverse());
  }

  /**
   * Stateless ±K neighbor-context read (#418): message `id` plus up to
   * `context` stored messages on each side, in id order. Reads whatever is
   * still stored -- including messages older than the retention window, which
   * `join()` and `check()` leave out -- and skips ids `squad prune` removed,
   * so the neighbors are the nearest stored messages, not the nearest ids.
   *
   * Unlike `read()`, this writes nothing at all: no `touch()`, so no presence
   * lease is opened or renewed and no read cursor is seeded or moved. A
   * persona that only ever calls this never appears in the room, and unread
   * messages stay unread.
   */
  readContext(id: number, context: number = DEFAULT_READ_CONTEXT): ReadContextResult {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error(`read around: expected a positive message id, got '${id}'`);
    if (!Number.isInteger(context) || context < 0 || context > MAX_READ_CONTEXT)
      throw new Error(
        `read around: context must be an integer from 0 to ${MAX_READ_CONTEXT}, got '${context}'`,
      );
    // One read snapshot, so a concurrent send or prune cannot split the slice.
    return this.nodeTransaction(() => {
      const target = this.db
        .prepare("SELECT * FROM messages WHERE id = ?")
        .get(id) as unknown as Message | undefined;
      if (!target)
        throw new Error(
          `no message #${id} in this room to read around (it may have been pruned; message ids are never reused)`,
        );
      const before = this.db
        .prepare("SELECT * FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?")
        .all(id, context) as unknown as Message[];
      const after = this.db
        .prepare("SELECT * FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?")
        .all(id, context) as unknown as Message[];
      return {
        id,
        context,
        target_index: before.length,
        messages: this.withRoutes([...before.reverse(), target, ...after]),
      };
    });
  }

  /**
   * This connection's session-scoped read cursor (#41). Keyed by session_id,
   * not persona, so two live sessions of one persona (an MCP connection and a
   * CLI invocation, or two concurrent MCP clients) never consume each other's
   * unread state. A session with no cursor row yet is seeded once — from the
   * persona's most-advanced other session (live or recently-ended) or its
   * durable high-water mark in `cursors`, whichever is further along — falling
   * back to 0 only for the persona's very first session ever, so it matches
   * today's single-session steady-state UX instead of replaying the whole
   * backlog as unread every time a second session opens.
   *
   * The `cursors` half is what keeps that true across *time* as well as across
   * sessions: session rows (and their cursor rows) are swept after
   * SESSION_RETENTION_HOURS, so a persona quiet for longer than that would
   * otherwise have nothing left to seed from and would replay the entire room
   * history on its next join. It also carries a pre-#41 room forward: a DB
   * written by the old persona-keyed code already has these rows, so upgrading
   * seeds from the persona's real last read rather than 0.
   */
  private cursor(): number {
    // touch() always assigns the session id before cursor()/setCursor() run.
    const sessionId = this.sessionId;
    if (!sessionId) return 0;
    const row = this.db
      .prepare("SELECT last_seen_id FROM session_cursors WHERE session_id = ?")
      .get(sessionId) as { last_seen_id: number } | undefined;
    if (row) return row.last_seen_id;
    const seed = this.db
      .prepare(
        `SELECT MAX(
                  COALESCE((SELECT MAX(sc.last_seen_id)
                              FROM session_cursors sc
                              JOIN sessions s ON s.session_id = sc.session_id
                             WHERE s.persona = ? AND s.session_id != ?), 0),
                  COALESCE((SELECT last_seen_id FROM cursors WHERE persona = ?), 0)
                ) AS m`,
      )
      .get(this.persona, sessionId, this.persona) as { m: number };
    this.setCursor(seed.m);
    return seed.m;
  }

  /**
   * Advance this session's cursor, and with it the persona's durable
   * high-water mark. The per-session row is the one `check()` reads; the
   * persona row in `cursors` exists purely so cursor state outlives session
   * retention (see cursor()). It only ever moves forward — a lagging session
   * consuming its own older backlog must never drag the persona's mark
   * backwards and re-mark read messages as unread for a future session.
   */
  private setCursor(id: number): void {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.db
      .prepare(
        `INSERT INTO session_cursors (session_id, last_seen_id) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET last_seen_id = excluded.last_seen_id`,
      )
      .run(sessionId, id);
    this.db
      .prepare(
        `INSERT INTO cursors (persona, last_seen_id) VALUES (?, ?)
         ON CONFLICT(persona) DO UPDATE SET last_seen_id = MAX(last_seen_id, excluded.last_seen_id)`,
      )
      .run(this.persona, id);
  }

  private maxMessageId(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM messages").get() as {
      m: number;
    };
    return row.m;
  }

  /**
   * Unread messages via this persona's durable cursor. Excludes the persona's
   * own messages. Consumes (advances the cursor) unless peek is set. Messages
   * older than the retention window (#404) are never returned as unread, but
   * consuming still advances the cursor past them.
   */
  check(opts: { peek?: boolean } = {}): Message[] {
    this.touch();
    const throughId = opts.peek ? null : this.maxMessageId();
    const rows = this.unreadSince(this.cursor(), throughId);
    if (throughId !== null) this.setCursor(throughId);
    return this.withRoutes(rows);
  }

  /** Peers' messages after `cursor`, inside the retention window. */
  private unreadSince(cursor: number, throughId: number | null = null): Message[] {
    return this.db
      .prepare(
        `SELECT * FROM messages
          WHERE id > ? AND id <= COALESCE(?, (SELECT MAX(id) FROM messages)) AND sender != ? AND ts >= ?
          ORDER BY id ASC`,
      )
      .all(cursor, throughId, this.persona, retentionCutoff() ?? "") as unknown as Message[];
  }

  /**
   * `check({ peek: true })` without the presence write: a cheap read for
   * callers that poll often and renew the lease on their own schedule
   * (`squad wait`, src/wait.ts). Before this connection's first touch there
   * is no session, and so no cursor, to read against: it returns [] then.
   */
  peekUnread(): Message[] {
    if (!this.sessionId) return [];
    return this.withRoutes(this.unreadSince(this.cursor()));
  }

  /**
   * Long-poll variant of check: waits up to waitSeconds for something new
   * before returning. Still pull-only — the caller always initiates. An
   * optional `beforeCheck` hook runs before each local read (used by the MCP
   * server to pull pending safehouse envelopes).
   */
  async checkWait(
    waitSeconds: number,
    opts: {
      peek?: boolean;
      onPoll?: () => Squad | void;
      beforeCheck?: (remainingMs: number) => Promise<void>;
    } = {},
  ): Promise<Message[]> {
    const deadline = Date.now() + waitSeconds * 1000;
    let room: Squad = this;
    for (;;) {
      await opts.beforeCheck?.(Math.max(0, deadline - Date.now()));
      const messages = room.check(opts);
      if (messages.length > 0 || Date.now() >= deadline) return messages;
      await new Promise((r) => setTimeout(r, Math.min(700, deadline - Date.now())));
      room = opts.onPoll?.() ?? room;
    }
  }

  goals(includeDone = false): Goal[] {
    this.touch();
    return board.goals(this.boardContext(), includeDone);
  }

  /** Adds a goal and announces it in chat as a system message; see `board.goalAdd`. */
  goalAdd(body: string): Goal {
    this.touch();
    return board.goalAdd(this.boardContext(), body);
  }

  /** Marks a goal done and announces it in chat as a system message; see `board.goalDone`. */
  goalDone(id: number): Goal {
    this.touch();
    return board.goalDone(this.boardContext(), id);
  }

  /** Reopens a done goal and announces it in chat as a system message; see `board.goalReopen`. */
  goalReopen(id: number): Goal {
    this.touch();
    return board.goalReopen(this.boardContext(), id);
  }

  /** Current advisory claims, each annotated with its holder's presence; see `board.claims`. */
  claims(): ClaimView[] {
    this.touch();
    return board.claims(this.boardContext());
  }

  /** Stakes an advisory claim on a path and announces it in chat; see `board.claim`. */
  claim(path: string): Claim {
    this.touch();
    return board.claim(this.boardContext(), path);
  }

  /** Drops claims on a path and announces it in chat as a system message; see `board.release`. */
  release(path: string): Claim[] {
    this.touch();
    return board.release(this.boardContext(), path);
  }

  /** Roll up non-departed sessions by persona, including expired leases. */
  members(): Member[] {
    return sessions.members(this.sessionContext());
  }

  peers(): Member[] {
    return sessions.peers(this.sessionContext());
  }

  private pruneSessions(): void {
    sessions.pruneSessions(this.sessionContext());
  }

  /**
   * Release claims whose holder has been gone longer than the retention window
   * (#404), announced in one system line. Runs on join, like pruneSessions();
   * a no-op when the window is off or nothing has aged out.
   */
  releaseExpiredClaims(nowMs: number = Date.now()): ExpiredClaim[] {
    const windowMs = retentionMs();
    if (windowMs === null) return [];
    const expired = expiredClaims(this.db, new Date(nowMs - windowMs).toISOString(), nowMs);
    if (!expired.length) return [];
    const del = this.db.prepare("DELETE FROM claims WHERE id = ?");
    for (const c of expired) del.run(c.id);
    this.send(claimReleaseLine(expired, windowMs), "system");
    return expired;
  }

  /**
   * `squad prune` (#404): delete messages, expired cross-room requests and
   * stale claims older than `olderThanMs`; see pruneRoom() (src/retention.ts)
   * for exactly which rows. Never touches presence: pruning is maintenance,
   * not a persona acting in the room.
   */
  prune(opts: PruneOptions): PruneReport {
    return pruneRoom(this.db, opts);
  }

  /** What `squad prune` would remove at the default window, or null; see backlog() (src/retention.ts). */
  backlog(nowMs: number = Date.now()): Backlog | null {
    return backlog(this.db, nowMs);
  }

  /**
   * Register presence and catch up: opens (or renews) this connection's lease
   * and returns your session id and lease expiry, who's here with their
   * presence state, the open goals, the current advisory claims, and recent
   * history and handoffs. Both message reads share the cursor's upper bound,
   * so messages posted during catch-up stay unread.
   */
  join(recentLimit = 30, handoffLimit = DEFAULT_JOIN_HANDOFFS): JoinResult {
    if (!Number.isInteger(handoffLimit) || handoffLimit < 0 || handoffLimit > MAX_JOIN_HANDOFFS) {
      throw new Error(`handoff limit must be an integer from 0 to ${MAX_JOIN_HANDOFFS}, got '${handoffLimit}'`);
    }
    // Resolved *before* touch(), which creates or renews this connection's own
    // session row under the same identity: after it, "is someone else already
    // here under this name?" would always find at least this session. (It is
    // excluded by session id as well, so a re-join is safe either way.)
    const colliding = this.collidingSessions();
    this.touch();
    this.pruneSessions();
    this.releaseExpiredClaims();
    const throughId = this.maxMessageId();
    const recent = this.read(recentLimit, { since: retentionCutoff(), throughId });
    const handoffs = this.recentHandoffs(handoffLimit, throughId);
    this.setCursor(throughId);
    // touch() above always leaves this connection a live session row.
    const session = this.session();
    if (!session) throw new Error("squad: presence session missing after join");
    const old = backlog(this.db);
    return {
      session_id: session.session_id,
      joined_at: session.joined_at,
      lease_expires_at: session.lease_expires_at,
      members: this.members(),
      goals: this.goals(),
      nodes: this.nodeList(),
      claims: this.claims(),
      pending_reviews: this.pendingReviews(),
      cross_room_requests: this.crossRoomRequests(),
      pending_deliveries: this.pendingDeliveries(),
      recent,
      handoffs,
      ...(old ? { backlog: old } : {}),
      ...(colliding.length
        ? {
            identity_collision: {
              persona: this.persona,
              session_ids: colliding,
              note:
                `identity collision: '${this.persona}' already has ` +
                `${colliding.length} other live session${colliding.length === 1 ? "" : "s"}. ` +
                `Same-named sessions are filtered out of each other's messages as ` +
                `self-authored, so you would be mutually invisible — re-join with a refined ` +
                `persona like '${this.persona}${sessions.PERSONA_REFINEMENT_SEPARATOR}2' to be heard.`,
            },
          }
        : {}),
    };
  }

  /**
   * The room-state summary that accompanies `check()`'s unread messages:
   * peers with their presence, this connection's renewed lease, and the
   * open-goal / active-claim / pending-directed-review counts a re-entering
   * peer needs to prioritize. Lives here rather than inline in the MCP
   * handler so it is testable.
   */
  checkSummary(): CheckSummary {
    const session = this.session();
    const pending = this.pendingReviews();
    const crossRoom = this.crossRoomRequests();
    return {
      peers: this.peers(),
      session_id: session?.session_id ?? null,
      lease_expires_at: session?.lease_expires_at ?? null,
      integration: this.integrationSummary(),
      open_goals: this.goals().length,
      active_claims: this.claims().length,
      pending_review_count: pending.length,
      pending_reviews: pending,
      cross_room_request_count: crossRoom.length,
      cross_room_requests: crossRoom,
    };
  }

  /**
   * Attach cross-room routing metadata (#144) to the routed messages in
   * `rows`; see `deliveries.withRoutes`.
   */
  withRoutes(rows: Message[]): Message[] {
    return deliveries.withRoutes(this.db, rows);
  }

  /** Open inbound cross-room requests (#144); see `deliveries.crossRoomRequests`. */
  crossRoomRequests(
    nowMs: number = Date.now(),
    opts: { includeExpired?: boolean } = {},
  ): CrossRoomRequestView[] {
    return deliveries.crossRoomRequests(this.db, nowMs, opts);
  }

  /** Cross-room replies still awaiting delivery (#144); see `deliveries.pendingDeliveries`. */
  pendingDeliveries(nowMs: number = Date.now()): PendingDeliveryView[] {
    return deliveries.pendingDeliveries(this.db, nowMs);
  }

  /** Reply to a local message, routing it back to the asking room if it came from one (#144); see `deliveries.reply`. */
  reply(replyTo: number, body: string): ReplyResult {
    return deliveries.reply(this.deliveryContext(), replyTo, body);
  }

  /** Deliver or re-deliver a stored cross-room reply (#144); see `deliveries.retryDelivery`. */
  retryDelivery(deliveryId: string): DeliveryResult {
    return deliveries.retryDelivery(this.deliveryContext(), deliveryId);
  }

  private deliveryContext(): deliveries.DeliveryContext {
    return {
      db: this.db,
      roomDir: () => this.roomDir,
      touch: () => this.touch(),
      insertMessage: (body, ts) => this.insertMessage(body, ts),
      messageWithRoute: (id) => this.messageWithRoute(id),
      messageInserted: () => this.messageInserted(),
      faults: () => this.deliveryFaults,
    };
  }

  private insertMessage(body: string, ts: string): number {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO messages (sender, kind, body, ts, occurrences, session_id) VALUES (?, 'chat', ?, ?, 1, ?)")
      .run(this.persona, body, ts, this.sessionId);
    return Number(lastInsertRowid);
  }

  private messageWithRoute(id: number): Message {
    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as unknown as Message;
    return this.withRoutes([row])[0]!;
  }

  /**
   * Create a Science Card in the QUESTION phase and announce it in chat as a
   * system message; see `cards.cardCreate`.
   */
  cardCreate(fields: CardCreateFields): Card {
    return this.nodeTransaction(() => {
      this.touch();
      const result = cards.cardCreate(this.cardContext(), fields);
      recordNodeRevision(this.db, result.id, this.persona, this.sessionId, "created");
      return result;
    });
  }

  /**
   * Edit a card's fields set at creation time; see `cards.cardUpdate`. Never
   * touches `phase` or history.
   */
  cardUpdate(id: number, fields: CardUpdateFields): Card {
    return this.nodeTransaction(() => {
      this.touch();
      const result = cards.cardUpdate(this.cardContext(), id, fields);
      recordNodeRevision(this.db, id, this.persona, this.sessionId, "edited");
      return result;
    });
  }

  /**
   * Lists Science Cards in every phase unless narrowed by `phase`/`phases`;
   * see `cards.cardList`.
   */
  cardList(opts: { phase?: CardPhase; phases?: CardPhase[] } = {}): Card[] {
    this.touch();
    return cards.cardList(this.cardContext(), opts);
  }

  /** Full card detail: the card plus its complete evidence and transition history. */
  cardGet(id: number): CardDetail {
    this.touch();
    return cards.cardGet(this.cardContext(), id);
  }

  /**
   * Moves a card to `toPhase`, validating the transition graph and the
   * SUPPORTED evidence gate; see `cards.cardTransition`.
   */
  cardTransition(id: number, toPhase: CardPhase, note?: string): Card {
    return this.nodeTransaction(() => {
      this.touch();
      const result = cards.cardTransition(this.cardContext(), id, toPhase, note);
      recordNodeRevision(this.db, id, this.persona, this.sessionId, "edited");
      return result;
    });
  }

  /** Adds an evidence item to a card; see `cards.cardEvidenceAdd`. */
  cardEvidenceAdd(
    cardId: number,
    type: EvidenceType,
    provenance: string,
    body?: string | null,
    file?: Artifact,
  ): CardEvidence {
    return this.nodeTransaction(() => {
      this.touch();
      const result = cards.cardEvidenceAdd(this.cardContext(), cardId, type, provenance, body, file);
      recordNodeRevision(this.db, cardId, this.persona, this.sessionId, "edited");
      return result;
    });
  }

  private cardContext(): cards.CardContext {
    return { db: this.db, persona: this.persona, send: (body, kind) => this.send(body, kind) };
  }

  private boardContext(): board.BoardContext {
    return { db: this.db, persona: this.persona, send: (body, kind) => this.send(body, kind) };
  }

  /**
   * Wipe the room: all messages, goals, claims, cursors, members, presence
   * sessions, divergence rounds/submissions, directed review requests, and
   * science cards (with their evidence and transition history). Resets the
   * derived FTS5 search indexes first so clearing a large room skips per-row
   * FTS deletes and drops any orphaned entries too. A live connection keeps
   * its session id and re-registers presence on its next operation.
   */
  clear(): void {
    immediate(this.db, () => {
      this.db.exec(
        "INSERT INTO messages_fts (messages_fts) VALUES ('delete-all'); DELETE FROM science_cards_fts; " +
          ROOM_TABLES.map((t) => `DELETE FROM ${t};`).join(" "),
      );
      this.db.exec("UPDATE room_content_generation SET generation = generation + 1");
    });
  }

  /**
   * Export every room table (ROOM_TABLES, src/db.ts -- the same set clear()
   * empties) to a single portable SQLite file at destPath, via node:sqlite's
   * built-in backup() (SQLite's Online Backup API). WAL-safe: backup() reads
   * committed pages straight through any pending WAL frames, so a
   * concurrently-open MCP server or CLI process never produces a torn copy
   * the way a raw `cp` of squad.db can (which can race a WAL checkpoint), and
   * the destination is a self-contained file -- no `-wal`/`-shm` sidecars for
   * a caller (or a later `squad import`) to know about.
   *
   * Refuses to overwrite an existing file at destPath rather than silently
   * clobbering it.
   *
   * Returns the row count exported per table, for a human-readable summary.
   *
   * node:sqlite's module-level `backup()` (as opposed to `DatabaseSync`
   * instance methods, present since node:sqlite's v22.5.0 debut) landed
   * later, in Node v22.16.0/v23.8.0 -- package.json's `engines.node` floor
   * is pinned to v22.16.0 specifically because of this dependency.
   */
  async exportRoom(destPath: string): Promise<Record<string, number>> {
    if (existsSync(destPath)) {
      throw new Error(`squad export: refusing to overwrite existing file: ${destPath}`);
    }
    await backup(this.db, destPath);
    const copy = new DatabaseSync(destPath, { readOnly: true });
    try {
      const counts: Record<string, number> = {};
      for (const t of ROOM_TABLES) {
        counts[t] = (copy.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
      }
      return counts;
    } finally {
      copy.close();
    }
  }

  /**
   * Import a room previously produced by exportRoom() into this (already
   * open) room's database, via a temporary ATTACH DATABASE + table-by-table
   * INSERT ... SELECT (all within one transaction) rather than replacing the
   * destination file outright -- so the destination keeps its own on-disk
   * identity (WAL mode, pragmas) and the "must be empty" refusal below has
   * something to check.
   *
   * Refuses (throws) rather than partially writing or silently merging when:
   *  - srcPath does not exist (checked before ATTACH, which would otherwise
   *    silently create an empty file there)
   *  - srcPath is not a readable SQLite database
   *  - srcPath's `PRAGMA user_version` is incompatible with this build
   *  - srcPath is missing a required table for its export version
   *  - this room is not empty (any ROOM_TABLES row already present) --
   *    import is not a merge; run `squad clear` first
   *
   * On success, rows from the source version's room tables are copied with their ids.
   * Blob references (blob_refs) travel with the room like any other table;
   * a v11 or v12 export predates them and imports with no references, and a
   * v13 export's references are all images.
   * Safehouse provenance in the export is restored and known Matrix
   * redactions are reapplied. SQLite's AUTOINCREMENT bookkeeping picks up from the
   * imported max id per table, so a post-import `squad send` etc. can never
   * collide with an imported row's id.
   *
   * Returns the row count imported per table, for a human-readable summary.
   */
  importRoom(srcPath: string): Record<string, number> {
    if (!existsSync(srcPath)) {
      throw new Error(`squad import: no such file: ${srcPath}`);
    }
    try {
      this.db.prepare("ATTACH DATABASE ? AS import_src").run(srcPath);
    } catch (err) {
      throw new Error(
        `squad import: could not open ${srcPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      let srcVersion: number;
      try {
        srcVersion = (this.db.prepare("PRAGMA import_src.user_version").get() as { user_version: number })
          .user_version;
      } catch (err) {
        throw new Error(`squad import: ${srcPath} is not a valid SQLite database`);
      }
      if (!READABLE_SCHEMA_VERSIONS.includes(srcVersion)) {
        throw new Error(
          `squad import: schema version mismatch (export is v${srcVersion}, this squad build expects ` +
            `v${READABLE_SCHEMA_VERSIONS.join(" or v")}) -- install a matching squad version before importing`,
        );
      }
      const srcTables = new Set(
        (
          this.db.prepare("SELECT name FROM import_src.sqlite_master WHERE type = 'table'").all() as {
            name: string;
          }[]
        ).map((r) => r.name),
      );
      // SQLite backs up the whole database. An older build can leave newer
      // tables on disk even after clearing all the room state it recognizes.
      const sourceRoomTables = srcVersion < DEFAULT_SCHEMA_VERSION ? ROOM_TABLES_BEFORE_BLOB_REFS : ROOM_TABLES;
      const requiredTables = [
        ...sourceRoomTables,
        ...(srcVersion >= 12 ? ["safehouse_events"] : []),
      ];
      const missing = requiredTables.filter((t) => !srcTables.has(t));
      if (missing.length > 0) {
        throw new Error(`squad import: ${srcPath} is not a squad export (missing table(s): ${missing.join(", ")})`);
      }
      return immediate(this.db, () => {
        const existing = ROOM_TABLES.map((t) => ({
          table: t,
          n: (this.db.prepare(`SELECT COUNT(*) AS n FROM main.${t}`).get() as { n: number }).n,
        })).filter((c) => c.n > 0);
        if (existing.length > 0) {
          throw new Error(
            "squad import: refusing to import into a non-empty room " +
              `(${existing.map((c) => `${c.table}: ${c.n}`).join(", ")}) -- run 'squad clear' first`,
          );
        }
        const counts: Record<string, number> = Object.fromEntries(ROOM_TABLES.map((t) => [t, 0]));
        if (srcVersion === SCHEMA_VERSION) syncBlobSchema(this.db, true);
        // Start the derived FTS5 indexes clean so the AFTER INSERT triggers
        // populate them cleanly even if stale index entries survived an empty
        // room.
        this.db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('delete-all'); DELETE FROM science_cards_fts;");
        for (const t of sourceRoomTables) {
          // Use only trusted names. A v13 image gets the v14 transport default.
          if (t === "blob_refs") {
            // An older writable open can stamp a v14 table v13. Never silently
            // discard the transport from such a backup.
            const hasTransport = this.db.prepare("PRAGMA import_src.table_info(blob_refs)").all()
              .some((column) => column.name === "transport");
            if (hasTransport !== (srcVersion === SCHEMA_VERSION))
              throw new Error(`squad import: blob_refs does not match the backup's schema v${srcVersion}`);
            const columns = srcVersion === SCHEMA_VERSION ? `${BLOB_REF_COLUMNS}, transport` : BLOB_REF_COLUMNS;
            this.db.exec(`INSERT INTO main.blob_refs (${columns}) SELECT ${columns} FROM import_src.blob_refs`);
          } else {
            this.db.exec(`INSERT INTO main.${t} SELECT * FROM import_src.${t}`);
          }
          counts[t] = (this.db.prepare(`SELECT COUNT(*) AS n FROM main.${t}`).get() as { n: number }).n;
        }
        if (srcTables.has("safehouse_events")) {
          this.restoreSafehouseProvenance();
          counts.messages = Number(this.db.prepare("SELECT COUNT(*) AS n FROM main.messages").get()!.n);
        }
        this.db.exec("UPDATE main.room_content_generation SET generation = generation + 1");
        return counts;
      });
    } finally {
      this.db.exec("DETACH DATABASE import_src");
    }
  }

  private restoreSafehouseProvenance(): void {
    const columns = this.db.prepare("PRAGMA import_src.table_info(safehouse_events)").all();
    const redacted = columns.some(c => c.name === "redacted") ? "event.redacted" : "0";
    const retryKey = columns.some(c => c.name === "retry_key") ? "event.retry_key" : "NULL";
    // Keep replay IDs even after pruning. Only the backup can establish a
    // link to a restored message, since unrelated rooms can reuse an integer ID.
    this.db.exec(`
      INSERT INTO main.safehouse_events
        (room_id, remote_event_id, message_id, direction, target, recorded_at, redacted, retry_key)
      SELECT event.room_id, event.remote_event_id, message.id, event.direction, event.target, event.recorded_at,
        ${redacted}, ${retryKey}
      FROM import_src.safehouse_events AS event
      LEFT JOIN import_src.messages AS message ON message.id = event.message_id
      WHERE true -- disambiguates SQLite's INSERT ... SELECT from the following ON CONFLICT
      ON CONFLICT (room_id, remote_event_id) DO UPDATE SET
        message_id = excluded.message_id,
        direction = excluded.direction,
        target = excluded.target,
        retry_key = coalesce(excluded.retry_key, safehouse_events.retry_key),
        redacted = max(safehouse_events.redacted, excluded.redacted)
      WHERE safehouse_events.direction = excluded.direction OR excluded.message_id IS NOT NULL;
      -- The redacted event may be a retry that arrived after this backup.
      DELETE FROM main.messages WHERE id IN (
        SELECT message_id FROM main.safehouse_events
        WHERE direction = 'inbound' AND message_id IS NOT NULL AND (redacted = 1 OR (room_id, retry_key) IN (
          SELECT room_id, retry_key FROM main.safehouse_events
          WHERE direction = 'inbound' AND redacted = 1 AND retry_key IS NOT NULL
        ))
      );
    `);
  }

  /** Open a divergence round; see `diverge.divergeOpen`. */
  divergeOpen(
    topic: string,
    opts: { cardId?: number; expectedParticipants?: string[] } = {},
  ): DivergenceRound {
    this.touch();
    return diverge.divergeOpen(this.divergeContext(), topic, opts);
  }

  /** Record this persona's independent submission; see `diverge.divergeSubmit`. */
  divergeSubmit(roundId: number, body: string): DivergenceSubmission {
    this.touch();
    return diverge.divergeSubmit(this.divergeContext(), roundId, body);
  }

  /** The caller's view of a round; see `diverge.divergeStatus`. */
  divergeStatus(roundId: number): DivergenceStatus {
    this.touch();
    return diverge.divergeStatus(this.divergeContext(), roundId);
  }

  /** Explicitly close a round; see `diverge.divergeClose`. */
  divergeClose(roundId: number): DivergenceRound {
    this.touch();
    return diverge.divergeClose(this.divergeContext(), roundId);
  }

  private divergeContext(): diverge.DivergeContext {
    return { db: this.db, persona: this.persona, send: (body, kind) => this.send(body, kind) };
  }

  /** One review request with its derived expiry. */
  reviewGet(id: number): ReviewRequestView {
    this.touch();
    return reviews.reviewGet(this.reviewContext(), id);
  }

  /** Open a directed review request; see `reviews.reviewOpen`. */
  reviewOpen(
    target: string,
    body: string,
    opts: {
      refs?: string[];
      priority?: ReviewPriority;
      expiresTs?: string | null;
      expiresInMinutes?: number;
    } = {},
  ): ReviewRequestView {
    this.touch();
    return reviews.reviewOpen(this.reviewContext(), target, body, opts);
  }

  /** Claim (ack) a request directed at you; see `reviews.reviewClaim`. */
  reviewClaim(id: number): ReviewRequestView {
    this.touch();
    return reviews.reviewClaim(this.reviewContext(), id);
  }

  /** Resolve a request you claimed; see `reviews.reviewResolve`. */
  reviewResolve(id: number, resolution?: string | null): ReviewRequestView {
    this.touch();
    return reviews.reviewResolve(this.reviewContext(), id, resolution);
  }

  /** Cancel a request (requester or target only); see `reviews.reviewCancel`. */
  reviewCancel(id: number, reason?: string | null): ReviewRequestView {
    this.touch();
    return reviews.reviewCancel(this.reviewContext(), id, reason);
  }

  /** Directed review requests still gating a persona; see `reviews.pendingReviews`. */
  pendingReviews(persona: string = this.persona): ReviewRequestView[] {
    this.touch();
    return reviews.pendingReviews(this.reviewContext(), persona);
  }

  /** List review requests across the room; see `reviews.reviewList`. */
  reviewList(
    opts: {
      target?: string;
      requestedBy?: string;
      status?: ReviewStatus;
      includeExpired?: boolean;
      includeTerminal?: boolean;
    } = {},
  ): ReviewRequestView[] {
    this.touch();
    return reviews.reviewList(this.reviewContext(), opts);
  }

  private reviewContext(): reviews.ReviewContext {
    return { db: this.db, persona: this.persona, send: (body, kind) => this.send(body, kind) };
  }
}
