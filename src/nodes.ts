import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MAX_BLOB_BYTES } from "./blobs.js";
import {
  cardCreate,
  rowToCard,
  type CardContext,
  type CardCreateFields,
  type CardRow,
} from "./cards.js";
import type { Claim } from "./core.js";
import type { BankOptions } from "./integration-executor.js";
import type { IntegrationState } from "./integration.js";
import type {
  IntegrationAttempt,
  IntegrationSubmission,
} from "./integration-ledger.js";
import { rebuildNode } from "./node-review-executor.js";
import { offloadPolicy, requireOffloaded } from "./offload.js";
import {
  reviewRow,
  rowToReview,
  type ReviewContext,
  type ReviewPriority,
  type ReviewRequestView,
  type ReviewRow,
} from "./reviews.js";

/**
 * Research-node domain: node metadata, revision history, adoption, validation,
 * integration binding, and the room-level lifecycle operations (`Squad.node*`
 * delegate here). Shared room state is passed in as an explicit
 * {@link NodeContext} rather than reached through `Squad` internals.
 */

const now = () => new Date().toISOString();

/**
 * What the research-node lifecycle operations need from the room: the db
 * handle, live identity/session readers (`persona()` and `sessionId()` are
 * read on demand rather than snapshotted because `touch()` initializes
 * the session id mid-operation and `setPersona()` can change the persona while
 * `nodeReview` awaits `rebuildNode`), and the card, review, claim, and
 * integration helpers `core.ts` owns.
 */
export interface NodeContext {
  db: DatabaseSync;
  persona(): string;
  sessionId(): string | null;
  identityId: string | null;
  provider: string | null;
  model: string | null;
  /** SAVEPOINTs preserve a read snapshot without writes and nest inside callers. */
  nodeTransaction<T>(fn: () => T): T;
  touch(): void;
  send(body: string, kind: "system"): unknown;
  claim(path: string): Claim;
  cardContext(): CardContext;
  reviewContext(): ReviewContext;
  reviewOpen(
    target: string,
    body: string,
    opts?: {
      refs?: string[];
      priority?: ReviewPriority;
      expiresTs?: string | null;
      expiresInMinutes?: number;
    },
  ): ReviewRequestView;
  reviewResolve(id: number, resolution?: string | null): ReviewRequestView;
  integrationGet(): IntegrationState;
  integrationAttempt(id: string): IntegrationAttempt;
  integrationSubmit(input: IntegrationSubmission): IntegrationAttempt;
}

export interface NodeArtifact {
  path: string;
  commit: string;
  theorem?: string;
}
export interface NodeMetadata {
  dependencies: number[];
  artifacts: NodeArtifact[];
}
/**
 * A stored revision's provenance. Its content is read on demand with
 * {@link nodeRevision}, never together with the node.
 */
export interface NodeRevision {
  card_id: number;
  revision: number;
  actor: string | null;
  session_id: string | null;
  ts: string;
  origin: "adopted" | "created" | "edited";
}
export function nodeMetadata(db: DatabaseSync, id: number): NodeMetadata {
  const row = db
    .prepare("SELECT * FROM node_metadata WHERE card_id = ?")
    .get(id) as
    | { dependencies_json: string; artifacts_json: string }
    | undefined;
  return row
    ? {
        dependencies: JSON.parse(row.dependencies_json),
        artifacts: JSON.parse(row.artifacts_json),
      }
    : { dependencies: [], artifacts: [] };
}
/**
 * A revision's content: the card fields as of the revision, plus the evidence
 * and transitions the card had reached.
 */
export interface NodeContent {
  card: Record<string, unknown>;
  dependencies: number[];
  artifacts: NodeArtifact[];
  evidence: Record<string, unknown>[];
  transitions: Record<string, unknown>[];
}
export interface NodeRevisionDetail extends NodeRevision {
  content: NodeContent;
}
/**
 * What a revision stores (#378): the card fields and node metadata next to
 * the highest evidence and transition ids the card had reached. Both lists are
 * append-only, so those two cutoffs rebuild them as of the revision, and a
 * revision stays the same size however much evidence precedes it. Rows written
 * through schema 11 embed the complete lists instead ({@link LegacySnapshot}).
 */
interface Snapshot {
  card: Record<string, unknown>;
  dependencies: number[];
  artifacts: NodeArtifact[];
  evidence_cutoff: number;
  transition_cutoff: number;
}
interface LegacySnapshot {
  card: Record<string, unknown>;
  dependencies: number[];
  artifacts: NodeArtifact[];
  evidence: Record<string, unknown>[];
  transitions: Record<string, unknown>[];
}
const EVIDENCE_REACHED =
  "SELECT MAX(id) AS id FROM science_card_evidence WHERE card_id = ?";
const TRANSITION_REACHED =
  "SELECT MAX(id) AS id FROM science_card_transitions WHERE card_id = ?";
const EVIDENCE_THROUGH =
  "SELECT * FROM science_card_evidence WHERE card_id = ? AND id <= ? ORDER BY id";
const TRANSITIONS_THROUGH =
  "SELECT * FROM science_card_transitions WHERE card_id = ? AND id <= ? ORDER BY id";
function isLegacySnapshot(stored: unknown): stored is LegacySnapshot {
  if (!stored || typeof stored !== "object") return false;
  const { evidence, transitions } = stored as Partial<LegacySnapshot>;
  return Array.isArray(evidence) && Array.isArray(transitions);
}
/**
 * A revision whose card fields and node metadata live in the encrypted room
 * (#455). The cutoffs stay here, as do the two card values that differ between
 * a write and its retry, so equal content has one digest and one upload.
 */
interface ArchivedSnapshot {
  archived: { sha256: string; size: number };
  id: unknown;
  created_ts: unknown;
  evidence_cutoff: number;
  transition_cutoff: number;
}
function isArchived(stored: unknown): stored is ArchivedSnapshot {
  return !!stored && typeof stored === "object" && !!(stored as Partial<ArchivedSnapshot>).archived;
}
/** The bytes a snapshot uploads and the row that stands in for them. */
function archiveForm(snapshot: Snapshot): { payload: Buffer; content_json: string } {
  const { card, dependencies, artifacts, evidence_cutoff, transition_cutoff } = snapshot;
  const payload = Buffer.from(
    JSON.stringify({ card: { ...card, id: null, created_ts: null }, dependencies, artifacts }),
  );
  const stub: ArchivedSnapshot = {
    archived: { sha256: createHash("sha256").update(payload).digest("hex"), size: payload.length },
    id: card.id,
    created_ts: card.created_ts,
    evidence_cutoff,
    transition_cutoff,
  };
  return { payload, content_json: JSON.stringify(stub) };
}
const snapshotName = (id: number) => `node-${id}-snapshot.json`;
/** A revision read needs the archived bytes of `sha256` fetched first. */
export class SnapshotArchived extends Error {
  constructor(
    readonly sha256: string,
    id: number,
    revision: number,
  ) {
    super(
      `node: revision ${revision} of science card ${id} is archived in the encrypted room (SHA-256 ${sha256}); ` +
        "read it with 'squad node revision' or squad_node_revision",
    );
  }
}
function restore(stub: ArchivedSnapshot, payload: Buffer): Snapshot {
  if (createHash("sha256").update(payload).digest("hex") !== stub.archived.sha256)
    throw new Error("node: the archived snapshot does not match its recorded SHA-256");
  const { card, dependencies, artifacts } = JSON.parse(payload.toString("utf8")) as Snapshot;
  return {
    card: { ...card, id: stub.id, created_ts: stub.created_ts },
    dependencies,
    artifacts,
    evidence_cutoff: stub.evidence_cutoff,
    transition_cutoff: stub.transition_cutoff,
  };
}
export interface ArchiveCandidate {
  card_id: number;
  revision: number;
  filename: string;
  payload: Buffer;
  original: string;
  replacement: string;
}
// Adopted baselines are local history, even when they already use the compact format.
const ARCHIVABLE_ORIGIN = "origin IN ('created', 'edited')";
const OVER_CEILING = "LENGTH(CAST(content_json AS BLOB)) > ?";
/** Candidates larger than `ceiling` bytes, oldest first. */
export function revisionsOver(db: DatabaseSync, ceiling: number): { card_id: number; revision: number }[] {
  return db
    .prepare(
      `SELECT card_id, revision FROM node_revisions WHERE ${ARCHIVABLE_ORIGIN} AND ${OVER_CEILING} ORDER BY card_id, revision`,
    )
    .all(ceiling)
    .map((row) => ({ card_id: Number(row.card_id), revision: Number(row.revision) }));
}
/**
 * A stored row and the upload that would archive it, or null when the archive
 * pass cannot move it: not a full compact snapshot, or an upload over the file
 * transfer cap.
 */
function archivableForm(content_json: string): ReturnType<typeof archiveForm> | null {
  let stored: unknown;
  try {
    stored = JSON.parse(content_json);
  } catch {
    return null;
  }
  if (!stored || typeof stored !== "object" || isArchived(stored) || isLegacySnapshot(stored)) return null;
  const snapshot = stored as Snapshot;
  // The upload spreads the card, which would turn a string or array into another value.
  const { card } = snapshot;
  if (!card || typeof card !== "object" || Array.isArray(card)) return null;
  const form = archiveForm(snapshot);
  return form.payload.length > MAX_BLOB_BYTES ? null : form;
}
export interface ArchivableRevisions {
  count: number;
  /** Stored `content_json` bytes of those revisions. */
  payload_bytes: number;
  oldest_ts: string | null;
}
/** What {@link archiveCandidate} would accept over `ceiling` bytes, without changing anything. */
export function archivableRevisions(db: DatabaseSync, ceiling: number): ArchivableRevisions {
  const report: ArchivableRevisions = { count: 0, payload_bytes: 0, oldest_ts: null };
  const rows = db
    .prepare(`SELECT content_json, LENGTH(CAST(content_json AS BLOB)) AS bytes, ts FROM node_revisions WHERE ${ARCHIVABLE_ORIGIN} AND ${OVER_CEILING}`)
    .iterate(ceiling) as Iterable<{ content_json: string; bytes: number; ts: string }>;
  for (const { content_json, bytes, ts } of rows) {
    if (!archivableForm(content_json)) continue;
    report.count++;
    report.payload_bytes += Number(bytes);
    if (report.oldest_ts === null || ts < report.oldest_ts) report.oldest_ts = ts;
  }
  return report;
}
export function archiveCandidate(db: DatabaseSync, card_id: number, revision: number, ceiling: number): ArchiveCandidate | null {
  const row = db
    .prepare(`SELECT content_json FROM node_revisions WHERE card_id = ? AND revision = ? AND ${ARCHIVABLE_ORIGIN} AND ${OVER_CEILING}`)
    .get(card_id, revision, ceiling) as { content_json: string } | undefined;
  if (!row) return null;
  const form = archivableForm(row.content_json);
  if (!form) return null;
  return {
    card_id,
    revision,
    filename: snapshotName(card_id),
    payload: form.payload,
    original: row.content_json,
    replacement: form.content_json,
  };
}
/** Swap an uploaded revision for its stub, unless it changed meanwhile. */
export function archiveRevision(db: DatabaseSync, candidate: ArchiveCandidate): boolean {
  const { changes } = db
    .prepare(`UPDATE node_revisions SET content_json = ? WHERE card_id = ? AND revision = ? AND content_json = ? AND ${ARCHIVABLE_ORIGIN}`)
    .run(candidate.replacement, candidate.card_id, candidate.revision, candidate.original);
  return Number(changes) === 1;
}
/** The highest id the card's rows have reached; 0 before the first one. */
function reached(db: DatabaseSync, sql: string, id: number): number {
  return (db.prepare(sql).get(id) as { id: number | null }).id ?? 0;
}
function content(db: DatabaseSync, id: number): Snapshot {
  const row = db.prepare("SELECT * FROM science_cards WHERE id = ?").get(id);
  if (!row) throw new Error(`node: no science card with id ${id}`);
  const { updated_ts, ...card } = row;
  return {
    card,
    ...nodeMetadata(db, id),
    evidence_cutoff: reached(db, EVIDENCE_REACHED, id),
    transition_cutoff: reached(db, TRANSITION_REACHED, id),
  };
}
/**
 * The content a stored revision stands for: a legacy row is its own content,
 * a compact row's lists are rebuilt from its cutoffs. Rows come back as plain
 * JSON-shaped objects either way, so the storage format never shows.
 */
function expandRevision(
  db: DatabaseSync,
  id: number,
  stored: Snapshot | LegacySnapshot,
): NodeContent {
  if (isLegacySnapshot(stored)) return stored;
  const plain = (sql: string, cutoff: number) =>
    (db.prepare(sql).all(id, cutoff) as Record<string, unknown>[]).map(
      (row) => ({ ...row }),
    );
  return {
    card: stored.card,
    dependencies: stored.dependencies,
    artifacts: stored.artifacts,
    evidence: plain(EVIDENCE_THROUGH, stored.evidence_cutoff),
    transitions: plain(TRANSITIONS_THROUGH, stored.transition_cutoff),
  };
}
export function recordNodeRevision(
  db: DatabaseSync,
  id: number,
  actor: string | null,
  session: string | null,
  origin: NodeRevision["origin"],
): void {
  const snapshot = content(db, id),
    serialized = JSON.stringify(snapshot);
  const prior = db
    .prepare(
      "SELECT revision, content_json FROM node_revisions WHERE card_id = ? ORDER BY revision DESC LIMIT 1",
    )
    .get(id) as { revision: number; content_json: string } | undefined;
  if (prior) {
    if (prior.content_json === serialized) return;
    const stored: unknown = JSON.parse(prior.content_json);
    // Nor is content already archived, whether or not the room still offloads.
    if (isArchived(stored) && archiveForm(snapshot).content_json === prior.content_json) return;
    // A legacy revision embeds its lists: the same content in that format is still no change.
    if (
      isLegacySnapshot(stored) &&
      JSON.stringify(expandRevision(db, id, snapshot)) === prior.content_json
    )
      return;
  }
  let kept = serialized;
  // Adoption runs inside every open of the room, so it never needs the network.
  if (origin !== "adopted") {
    const policy = offloadPolicy(db);
    if (policy.active && Buffer.byteLength(serialized) > policy.inlineBytes) {
      const form = archiveForm(snapshot);
      requireOffloaded(db, form.payload, snapshotName(id), "application/json");
      kept = form.content_json;
    }
  }
  db.prepare("INSERT INTO node_revisions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    id,
    (prior?.revision ?? 0) + 1,
    kept,
    actor,
    session,
    new Date().toISOString(),
    origin,
  );
}
/** Old mutable cards gain one honest baseline, never invented historical edits. */
export function adoptNodes(db: DatabaseSync): void {
  db.exec("SAVEPOINT adopt_nodes");
  try {
    for (const { id } of db
      .prepare(
        "SELECT id FROM science_cards WHERE id NOT IN (SELECT card_id FROM node_revisions)",
      )
      .all())
      recordNodeRevision(db, Number(id), null, null, "adopted");
    db.exec("RELEASE adopt_nodes");
  } catch (error) {
    db.exec("ROLLBACK TO adopt_nodes; RELEASE adopt_nodes");
    throw error;
  }
}
/** Ordered revision metadata. The stored snapshots are never loaded with it (#378). */
export function nodeRevisions(db: DatabaseSync, id: number): NodeRevision[] {
  return db
    .prepare(
      "SELECT card_id, revision, actor, session_id, ts, origin FROM node_revisions WHERE card_id = ? ORDER BY revision",
    )
    .all(id)
    .map((row) => ({ ...row })) as unknown as NodeRevision[];
}
/** The card's latest revision number, or null before its first one. Reads the key alone, never a stored snapshot. */
function currentRevision(db: DatabaseSync, id: number): number | null {
  return (
    (
      db
        .prepare(
          "SELECT revision FROM node_revisions WHERE card_id = ? ORDER BY revision DESC LIMIT 1",
        )
        .get(id) as { revision: number } | undefined
    )?.revision ?? null
  );
}
export interface NodeRevisionCompaction {
  /** Full-snapshot revisions found, whether or not they could be rewritten. */
  legacy_revisions: number;
  /** Legacy revisions rewritten into the compact form. */
  compacted: number;
  /**
   * Legacy revisions left as written because their embedded lists could not be
   * reproduced from the tables.
   */
  retained: number;
  payload_bytes_before: number;
  payload_bytes_after: number;
  database_bytes_before: number;
  database_bytes_after: number;
}
/**
 * Legacy revisions rewritten per transaction: an interrupted run loses at most
 * one batch, and a rerun skips what earlier batches already did.
 */
const COMPACTION_BATCH = 50;
/** The stored revision payloads and the database file, as a compaction report names them. */
export function revisionStorage(db: DatabaseSync) {
  const { bytes } = db
    .prepare("SELECT COALESCE(SUM(LENGTH(CAST(content_json AS BLOB))), 0) AS bytes FROM node_revisions")
    .get() as { bytes: number };
  return {
    payload_bytes_after: bytes,
    database_bytes_after:
      (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size *
      (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count,
  };
}
/** Text that SQLite's JSON functions read in full, the same way JavaScript does. */
const SQLITE_READABLE_JSON = `typeof(content_json) = 'text'
                  AND instr(content_json, char(0)) = 0
                  AND json_valid(content_json)`;
export interface RevisionKey {
  card_id: number;
  revision: number;
}
/**
 * Revisions {@link compactNodeRevisions} cannot parse. It stops at the first
 * one, so `squad node compact` neither compacts past it nor archives anything.
 */
export function unreadableRevisions(db: DatabaseSync): RevisionKey[] {
  const rows = db
    .prepare(
      `SELECT card_id, revision, content_json FROM node_revisions
        WHERE CASE WHEN ${SQLITE_READABLE_JSON} THEN 0 ELSE 1 END
        ORDER BY card_id, revision`,
    )
    .iterate() as Iterable<{ card_id: number; revision: number; content_json: string }>;
  const unreadable: RevisionKey[] = [];
  for (const { card_id, revision, content_json } of rows) {
    try {
      JSON.parse(content_json);
    } catch {
      unreadable.push({ card_id: Number(card_id), revision: Number(revision) });
    }
  }
  return unreadable;
}
/**
 * Recovery for rooms written by schema 11 and earlier (#378): rewrites each
 * revision that embeds its evidence and transition lists into the compact
 * form, then returns the freed pages to the filesystem. One revision is in
 * memory at a time. A revision is rewritten only when its cutoffs reproduce
 * its embedded lists exactly, so history is never lost. SQLite narrows each
 * page to revisions with a top-level `evidence` array and payloads that
 * need the JavaScript reader to determine whether they parse.
 * Rows are claimed in key order and every batch commits on its own, so an
 * interrupted run is resumed by running it again. Must not be called inside a
 * transaction.
 */
export function compactNodeRevisions(db: DatabaseSync): NodeRevisionCompaction {
  const databaseBytes = () => revisionStorage(db).database_bytes_after;
  const payloadBytes = () => revisionStorage(db).payload_bytes_after;
  const report: NodeRevisionCompaction = {
    legacy_revisions: 0,
    compacted: 0,
    retained: 0,
    payload_bytes_before: payloadBytes(),
    payload_bytes_after: 0,
    database_bytes_before: databaseBytes(),
    database_bytes_after: 0,
  };
  // SQLite's JSON functions can accept BLOBs and stop reading text at a NUL.
  // Pass those values to the same in-transaction reader as invalid JSON.
  const candidates = db.prepare(
    `SELECT card_id, revision FROM node_revisions
      WHERE (card_id, revision) > (?, ?)
        AND CASE WHEN ${SQLITE_READABLE_JSON}
              THEN EXISTS (SELECT 1 FROM json_each(content_json)
                           WHERE json_each.key = 'evidence' AND json_each.type = 'array')
              ELSE 1 END
      ORDER BY card_id, revision LIMIT ?`,
  );
  let afterCard = 0,
    afterRevision = 0;
  for (;;) {
    const keys = candidates.all(
      afterCard,
      afterRevision,
      COMPACTION_BATCH,
    ) as { card_id: number; revision: number }[];
    if (!keys.length) break;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const key of keys) compactRevision(db, key, report);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const last = keys.at(-1)!;
    afterCard = last.card_id;
    afterRevision = last.revision;
  }
  report.payload_bytes_after = payloadBytes();
  try {
    db.exec("VACUUM");
  } catch (error) {
    throw new Error(
      `node: ${report.compacted} revision(s) compacted, but the freed space was not returned to the filesystem ` +
        `(${error instanceof Error ? error.message : String(error)}); run 'squad node compact' again on a quiet room`,
    );
  }
  // A concurrent reader can keep the log in place; its next checkpoint returns the space.
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {}
  report.database_bytes_after = databaseBytes();
  return report;
}
function compactRevision(
  db: DatabaseSync,
  key: { card_id: number; revision: number },
  report: NodeRevisionCompaction,
): void {
  const row = db
    .prepare(
      "SELECT content_json FROM node_revisions WHERE card_id = ? AND revision = ?",
    )
    .get(key.card_id, key.revision) as
    | { content_json: string }
    | undefined;
  if (!row) return;
  const stored: unknown = JSON.parse(row.content_json);
  if (!isLegacySnapshot(stored)) return;
  report.legacy_revisions++;
  const lastId = (rows: Record<string, unknown>[]) =>
    (rows.at(-1) as { id?: number } | undefined)?.id ?? 0;
  const snapshot: Snapshot = {
    card: stored.card,
    dependencies: stored.dependencies,
    artifacts: stored.artifacts,
    evidence_cutoff: lastId(stored.evidence),
    transition_cutoff: lastId(stored.transitions),
  };
  if (
    JSON.stringify(expandRevision(db, key.card_id, snapshot)) !==
    row.content_json
  ) {
    report.retained++;
    return;
  }
  db.prepare(
    "UPDATE node_revisions SET content_json = ? WHERE card_id = ? AND revision = ?",
  ).run(JSON.stringify(snapshot), key.card_id, key.revision);
  report.compacted++;
}
export function validateNodeMetadata(
  db: DatabaseSync,
  id: number | null,
  input: NodeMetadata,
): NodeMetadata {
  if (!Array.isArray(input.dependencies) || !Array.isArray(input.artifacts))
    throw new Error("node: dependencies and artifacts must be arrays");
  const dependencies = [...input.dependencies].sort((a, b) => a - b);
  if (new Set(dependencies).size !== dependencies.length)
    throw new Error("node: duplicate dependency");
  for (const dependency of dependencies) {
    if (
      !Number.isSafeInteger(dependency) ||
      dependency < 1 ||
      !db.prepare("SELECT id FROM science_cards WHERE id = ?").get(dependency)
    )
      throw new Error(`node: missing dependency ${dependency}`);
    const visited = new Set<number>();
    const visit = (next: number): void => {
      if (next === id) throw new Error("node: dependency cycle");
      if (visited.has(next)) return;
      visited.add(next);
      nodeMetadata(db, next).dependencies.forEach(visit);
    };
    visit(dependency);
  }
  const artifacts = input.artifacts
    .map((artifact) => {
      if (
        !artifact ||
        typeof artifact.path !== "string" ||
        !artifact.path ||
        /[\\\0\r\n]/.test(artifact.path) ||
        artifact.path.startsWith("/") ||
        artifact.path.split("/").some((p) => !p || p === "." || p === "..")
      )
        throw new Error(
          "node: artifact path must be an exact repository-relative file without traversal",
        );
      if (
        typeof artifact.commit !== "string" ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(artifact.commit)
      )
        throw new Error(
          "node: artifact commit must be a full lowercase Git object ID",
        );
      if (
        artifact.theorem !== undefined &&
        (typeof artifact.theorem !== "string" ||
          !artifact.theorem.trim() ||
          artifact.theorem.includes("\0"))
      )
        throw new Error("node: invalid theorem declaration");
      return {
        path: artifact.path,
        commit: artifact.commit,
        ...(artifact.theorem === undefined
          ? {}
          : { theorem: artifact.theorem }),
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (new Set(artifacts.map((a) => a.path)).size !== artifacts.length)
    throw new Error("node: duplicate artifact path");
  return { dependencies, artifacts };
}
export function writeNodeMetadata(
  db: DatabaseSync,
  id: number,
  metadata: NodeMetadata,
): void {
  db.prepare(
    "INSERT INTO node_metadata VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET dependencies_json=excluded.dependencies_json, artifacts_json=excluded.artifacts_json",
  ).run(
    id,
    JSON.stringify(metadata.dependencies),
    JSON.stringify(metadata.artifacts),
  );
}
/** Called inside the ledger's submission transaction: failures roll back the attempt. */
export function bindNodes(
  db: DatabaseSync,
  attempt: IntegrationAttempt,
  expected?: Record<string, number>,
): void {
  for (const ref of attempt.node_refs) {
    if (!/^[1-9][0-9]*$/.test(ref) || !Number.isSafeInteger(Number(ref)))
      throw new Error(
        `node: invalid node reference ${ref}; use a Science Card ID`,
      );
    const id = Number(ref),
      current = currentRevision(db, id);
    if (current === null) throw new Error(`node: no science card with id ${id}`);
    if (expected?.[ref] !== current)
      throw new Error(
        "node: content revision changed or missing node_revisions binding",
      );
    const { artifacts } = nodeMetadata(db, id);
    if (
      !artifacts.length ||
      !attempt.selection ||
      attempt.commits.length !== 1 ||
      artifacts.some((a) => a.commit !== attempt.commits[0]) ||
      JSON.stringify(artifacts.map((a) => a.path).sort()) !==
        JSON.stringify([...attempt.selection.paths].sort()) ||
      (attempt.selection.theorem !== undefined &&
        artifacts.some((a) => a.theorem !== attempt.selection!.theorem))
    )
      throw new Error(
        `node: submission must match node ${id}'s declared artifact paths, source commit and theorem`,
      );
    db.prepare("INSERT INTO node_integrations VALUES (?, ?, ?)").run(
      id,
      current,
      attempt.id,
    );
  }
}

export function nodeCreate(
  ctx: NodeContext,
  fields: CardCreateFields & Partial<NodeMetadata>,
) {
  return ctx.nodeTransaction(() => {
    const metadata = validateNodeMetadata(ctx.db, null, {
      dependencies: fields.dependencies ?? [],
      artifacts: fields.artifacts ?? [],
    });
    ctx.touch();
    const card = cardCreate(ctx.cardContext(), fields);
    writeNodeMetadata(ctx.db, card.id, metadata);
    recordNodeRevision(
      ctx.db,
      card.id,
      ctx.persona(),
      ctx.sessionId(),
      "created",
    );
    return nodeGet(ctx, card.id);
  });
}

export function nodeUpdate(
  ctx: NodeContext,
  id: number,
  expectedRevision: number,
  fields: Partial<NodeMetadata>,
) {
  return ctx.nodeTransaction(() => {
    const node = nodeGet(ctx, id);
    if (node.revision !== expectedRevision)
      throw new Error("node: content revision changed; read node again");
    if (
      Object.keys(fields).some(
        (key) => key !== "dependencies" && key !== "artifacts",
      ) ||
      !Object.keys(fields).length
    )
      throw new Error(
        "node: update requires dependencies or artifacts; use card edit for research fields",
      );
    const metadata = validateNodeMetadata(ctx.db, id, {
      ...nodeMetadata(ctx.db, id),
      ...fields,
    });
    ctx.touch();
    writeNodeMetadata(ctx.db, id, metadata);
    recordNodeRevision(ctx.db, id, ctx.persona(), ctx.sessionId(), "edited");
    const updated = nodeGet(ctx, id);
    if (updated.revision !== node.revision)
      ctx.send(
        `${ctx.persona()} updated research node #${id}: ${Object.keys(fields).join(", ")}`,
        "system",
      );
    return updated;
  });
}

/** Pure read: presence, leases, cursor and node history are never changed. */
export function nodeGet(ctx: NodeContext, id: number) {
  return ctx.nodeTransaction(() => nodeGetSnapshot(ctx, id));
}

/**
 * One revision's original content on demand (#378); a pure read like
 * {@link nodeGet}. An archived revision (#455) needs its `archived` bytes and
 * throws {@link SnapshotArchived} without them.
 */
export function nodeRevision(
  ctx: NodeContext,
  id: number,
  revision: number,
  archived?: Buffer,
): NodeRevisionDetail {
  return ctx.nodeTransaction(() => {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error("node: invalid node ID");
    if (!Number.isSafeInteger(revision) || revision < 1)
      throw new Error("node: expected a positive integer revision");
    const row = ctx.db
      .prepare("SELECT * FROM node_revisions WHERE card_id = ? AND revision = ?")
      .get(id, revision) as (NodeRevision & { content_json: string }) | undefined;
    if (!row)
      throw new Error(`node: no revision ${revision} for science card ${id}`);
    const { content_json, ...metadata } = row;
    let stored = JSON.parse(String(content_json));
    if (isArchived(stored)) {
      if (!archived) throw new SnapshotArchived(stored.archived.sha256, id, revision);
      stored = restore(stored, archived);
    }
    return {
      ...metadata,
      content: expandRevision(ctx.db, id, stored),
    };
  });
}

function nodeGetSnapshot(ctx: NodeContext, id: number) {
  if (!Number.isSafeInteger(id) || id < 1)
    throw new Error("node: invalid node ID");
  const row = ctx.db
    .prepare("SELECT * FROM science_cards WHERE id = ?")
    .get(id) as CardRow | undefined;
  if (!row) throw new Error(`node: no science card with id ${id}`);
  const revisions = nodeRevisions(ctx.db, id),
    revision = revisions.at(-1)?.revision ?? null;
  const configuration = ctx.integrationGet();
  const links = (
    ctx.db
      .prepare(
        "SELECT revision, attempt_id FROM node_integrations WHERE card_id = ? ORDER BY attempt_id",
      )
      .all(id) as { revision: number; attempt_id: string }[]
  ).map((link) => {
    const attempt = ctx.integrationAttempt(link.attempt_id);
    return {
      ...link,
      current: link.revision === revision,
      status: attempt.status,
      config_revision: attempt.config_revision,
      current_configuration:
        configuration.config !== null &&
        configuration.revision === attempt.config_revision,
      source_commits: attempt.commits,
      selection: attempt.selection,
      integrated:
        attempt.evidence.filter((e) => e.event.kind === "verified").at(-1)
          ?.event ?? null,
    };
  });
  const reviews = (
    ctx.db
      .prepare(
        "SELECT request_key, receipt_json FROM node_reviews WHERE card_id=? ORDER BY rowid",
      )
      .all(id) as { request_key: string; receipt_json: string }[]
  ).map((row) => {
    const receipt = JSON.parse(row.receipt_json);
    return {
      ...receipt,
      request_key: row.request_key,
      current:
        receipt.revision === revision &&
        receipt.config_revision === configuration.revision &&
        configuration.config !== null,
    };
  });
  return {
    ...rowToCard(row),
    ...nodeMetadata(ctx.db, id),
    revision,
    revisions,
    evidence: ctx.db
      .prepare(
        "SELECT * FROM science_card_evidence WHERE card_id = ? ORDER BY id",
      )
      .all(id),
    transitions: ctx.db
      .prepare(
        "SELECT * FROM science_card_transitions WHERE card_id = ? ORDER BY id",
      )
      .all(id),
    integrations: links,
    banked: links.some(
      (link) =>
        link.current &&
        link.current_configuration &&
        link.status === "verified",
    ),
    reviews,
    review_builds: ctx.db
      .prepare(
        "SELECT b.review_id, b.build_json FROM node_review_builds b JOIN node_reviews r ON r.id=b.review_id WHERE r.card_id=? ORDER BY b.rowid",
      )
      .all(id)
      .map((row) => ({
        review_id: row.review_id,
        build: JSON.parse(row.build_json as string),
      })),
    review_requests: ctx.db
      .prepare(
        "SELECT n.*, r.status, r.target, r.expires_ts FROM node_review_requests n JOIN review_requests r ON r.id=n.request_id WHERE n.card_id=? ORDER BY n.request_id",
      )
      .all(id),
    review_status:
      [...reviews]
        .sort((a, b) => String(b.completed_ts ?? b.created_ts).localeCompare(String(a.completed_ts ?? a.created_ts)))
        .find((r) => r.current && ["approved", "rejected"].includes(r.status))
        ?.status ?? "unreviewed",
  };
}

export function nodeList(ctx: NodeContext) {
  return ctx.nodeTransaction(() =>
    nodeSnapshots(ctx).map((node) => ({
      id: node.id,
      title: node.title,
      question: node.question,
      phase: node.phase,
      revision: node.revision,
      dependencies: node.dependencies,
      artifacts: node.artifacts,
      banked: node.banked,
      review_status: node.review_status,
    })),
  );
}

/** Every full node snapshot in ascending id order, one read inside the caller's transaction. */
export function nodeSnapshots(ctx: NodeContext) {
  return (
    ctx.db.prepare("SELECT id FROM science_cards ORDER BY id").all() as {
      id: number;
    }[]
  ).map(({ id }) => nodeGetSnapshot(ctx, id));
}

export function nodeClaim(
  ctx: NodeContext,
  id: number,
  expectedRevision: number,
  target?: string,
) {
  return ctx.nodeTransaction(() => {
    const node = nodeGet(ctx, id);
    if (node.revision !== expectedRevision)
      throw new Error(
        "node: content revision changed; open a fresh revision request",
      );
    const reviewer = target ?? ctx.integrationGet().config?.steward;
    if (typeof reviewer !== "string" || !reviewer.trim())
      throw new Error("node: named reviewer or configured steward required");
    const existing = ctx.db
      .prepare(
        `SELECT r.* FROM review_requests r JOIN node_review_requests n ON n.request_id=r.id WHERE n.card_id=? AND n.revision=? AND r.status IN ('pending','claimed') AND (r.expires_ts IS NULL OR r.expires_ts > ?) ORDER BY r.id LIMIT 1`,
      )
      .get(id, expectedRevision, now()) as ReviewRow | undefined;
    if (existing && existing.target !== reviewer)
      throw new Error(
        "node: active review targets another reviewer; its requester or target must cancel it explicitly",
      );
    const review = existing
      ? rowToReview(existing)
      : ctx.reviewOpen(
          reviewer,
          `Independently review node #${id} revision ${expectedRevision}`,
          { refs: [`node:${id}@${expectedRevision}`] },
        );
    if (!existing)
      ctx.db
        .prepare("INSERT INTO node_review_requests VALUES (?, ?, ?)")
        .run(review.id, id, expectedRevision);
    return {
      claim: ctx.claim(`node:${id}`),
      review,
      node_id: id,
      revision: expectedRevision,
    };
  });
}

export async function nodeReview(
  ctx: NodeContext,
  requestId: number,
  input: {
    request_key: string;
    attempt_id: string;
    verdict: "approve" | "reject";
    rationale: string;
  },
  options: BankOptions = {},
) {
  if (
    !Number.isSafeInteger(requestId) ||
    requestId < 1 ||
    !input ||
    Object.keys(input).some(
      (k) =>
        !["request_key", "attempt_id", "verdict", "rationale"].includes(k),
    ) ||
    !["approve", "reject"].includes(input.verdict) ||
    [input.request_key, input.attempt_id, input.rationale].some(
      (v) => typeof v !== "string" || !v.trim() || v.includes("\0"),
    )
  )
    throw new Error("node review: invalid input");
  const timeout = options.build_timeout_ms ?? 1_800_000;
  if (
    !Number.isSafeInteger(timeout) ||
    timeout < 1000 ||
    timeout > 86_400_000
  )
    throw new Error("node review: build_timeout_ms must be 1000..86400000");
  const reviewer = ctx.persona();
  const payload = JSON.stringify({
    requestId,
    reviewer,
    request_key: input.request_key,
    attempt_id: input.attempt_id,
    verdict: input.verdict,
    rationale: input.rationale,
  });
  const setup = ctx.nodeTransaction(() => {
    const prior = ctx.db
      .prepare("SELECT * FROM node_reviews WHERE request_key=?")
      .get(input.request_key) as
      | { payload_json: string; receipt_json: string; lease_expires: number }
      | undefined;
    if (prior) {
      if (prior.payload_json !== payload)
        throw new Error(
          "node review: request_key already used with different actor or payload",
        );
      const receipt = JSON.parse(prior.receipt_json);
      if (receipt.status !== "running") return { receipt };
      if (prior.lease_expires > Date.now())
        throw new Error("node review: verification already running");
      // An interrupted process has no completed build proof. Retain that fact.
      receipt.status = "failed";
      receipt.error =
        "verification interrupted before durable completion; use a fresh request key";
      ctx.db
        .prepare("UPDATE node_reviews SET receipt_json=? WHERE request_key=?")
        .run(JSON.stringify(receipt), input.request_key);
      return { receipt };
    }
    const request = reviewRow(ctx.reviewContext(), requestId);
    if (
      request.status !== "claimed" ||
      request.claimed_by !== reviewer ||
      request.target !== reviewer
    )
      throw new Error(
        "node review: only the claimed request's reviewer may verify",
      );
    const binding = ctx.db
      .prepare(
        "SELECT card_id, revision FROM node_review_requests WHERE request_id=?",
      )
      .get(requestId) as { card_id: number; revision: number } | undefined;
    if (!binding)
      throw new Error("node review: request is not bound to a node");
    const node = nodeGet(ctx, binding.card_id);
    if (node.revision !== binding.revision)
      throw new Error(
        "node review: stale content revision; open a fresh request",
      );
    const attempt = ctx.integrationAttempt(input.attempt_id);
    const linked = node.integrations.find(
      (link) =>
        link.attempt_id === attempt.id && link.revision === binding.revision,
    );
    const verified = attempt.evidence
      .map((e) => e.event)
      .reverse()
      .find((e) => e.kind === "verified");
    if (
      !linked ||
      !linked.current_configuration ||
      attempt.status !== "verified" ||
      verified?.kind !== "verified"
    )
      throw new Error(
        "node review: exact node revision requires a verified bank under current configuration",
      );
    if (
      request.requested_by === reviewer ||
      attempt.submitted_by === reviewer ||
      node.created_by === reviewer ||
      node.revisions.some(
        (r) =>
          r.actor === reviewer ||
          (r.session_id !== null && r.session_id === ctx.sessionId()),
      )
    )
      throw new Error(
        "node review: contributing author cannot independently review their own node",
      );
    ctx.touch();
    const receipt = {
      id: randomUUID(),
      request_id: requestId,
      request_created_ts: request.created_ts,
      node_id: binding.card_id,
      revision: binding.revision,
      attempt_id: attempt.id,
      config_revision: attempt.config_revision,
      reviewer,
      session_id: ctx.sessionId(),
      identity_id: ctx.identityId,
      provider: ctx.provider,
      model: ctx.model,
      commit: verified.commit,
      tree: verified.tree,
      verdict: input.verdict,
      rationale: input.rationale,
      status: "running",
      created_ts: now(),
      completed_ts: null as string | null,
      build: null as Awaited<ReturnType<typeof rebuildNode>> | null,
    };
    ctx.db
      .prepare("INSERT INTO node_reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        receipt.id,
        input.request_key,
        requestId,
        binding.card_id,
        binding.revision,
        payload,
        JSON.stringify(receipt),
        Date.now() + 120_000,
      );
    return { receipt, attempt };
  });
  if (!setup.attempt) return setup.receipt;
  const { receipt, attempt } = setup;
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setInterval(() => {
    try {
      const changed = ctx.db
        .prepare(
          "UPDATE node_reviews SET lease_expires=? WHERE id=? AND lease_expires>? AND json_extract(receipt_json, '$.status')='running'",
        )
        .run(Date.now() + 120_000, receipt.id, Date.now());
      if (!changed.changes) throw new Error("node review: runner lease lost");
      ctx.touch();
    } catch {
      controller.abort();
    }
  }, 10_000);
  try {
    receipt.build = await rebuildNode(attempt, receipt.commit, receipt.tree, {
      ...options,
      signal: controller.signal,
    });
    return ctx.nodeTransaction(() => {
      const stored = ctx.db
        .prepare(
          "SELECT receipt_json, lease_expires FROM node_reviews WHERE id=?",
        )
        .get(receipt.id) as
        | { receipt_json: string; lease_expires: number }
        | undefined;
      if (!stored) return { ...receipt, status: "cancelled" };
      ctx.db
        .prepare("INSERT OR IGNORE INTO node_review_builds VALUES (?, ?)")
        .run(receipt.id, JSON.stringify(receipt.build));
      const prior = JSON.parse(stored.receipt_json);
      if (prior.status !== "running") return prior;
      const request = reviewRow(ctx.reviewContext(), requestId),
        node = nodeGet(ctx, receipt.node_id);
      receipt.status =
        stored.lease_expires <= Date.now() || controller.signal.aborted
          ? "failed"
          : request.status === "cancelled"
            ? "cancelled"
            : ctx.persona() !== reviewer ||
                request.status !== "claimed" ||
                request.claimed_by !== reviewer ||
                request.target !== reviewer ||
                request.created_ts !== receipt.request_created_ts ||
                !node.integrations.some(
                  (link) =>
                    link.attempt_id === receipt.attempt_id &&
                    link.revision === receipt.revision &&
                    link.status === "verified" &&
                    link.current_configuration,
                ) ||
                node.revision !== receipt.revision ||
                ctx.integrationGet().revision !== receipt.config_revision
              ? "stale"
              : receipt.build!.exit_code !== 0 || !receipt.build!.clean
                ? "failed"
                : input.verdict === "approve"
                  ? "approved"
                  : "rejected";
      receipt.completed_ts = now();
      ctx.db
        .prepare(
          "UPDATE node_reviews SET receipt_json=?, lease_expires=0 WHERE id=?",
        )
        .run(JSON.stringify(receipt), receipt.id);
      if (receipt.status === "approved" || receipt.status === "rejected")
        ctx.reviewResolve(requestId, input.rationale);
      return receipt;
    });
  } finally {
    clearInterval(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export function nodeSubmit(
  ctx: NodeContext,
  id: number,
  expectedRevision: number,
  requestKey: string,
  configRevision: number,
) {
  const node = nodeGet(ctx, id);
  if (node.revision !== expectedRevision)
    throw new Error("node: content revision changed; read node again");
  const commits = [...new Set(node.artifacts.map((a) => a.commit))];
  if (commits.length !== 1)
    throw new Error(
      "node: submission requires artifacts from one source commit",
    );
  const theorems = [...new Set(node.artifacts.map((a) => a.theorem))];
  return ctx.integrationSubmit({
    request_key: requestKey,
    config_revision: configRevision,
    commits,
    node_refs: [String(id)],
    node_revisions: { [id]: expectedRevision },
    selection: {
      paths: node.artifacts.map((a) => a.path),
      ...(theorems.length === 1 && theorems[0] !== undefined
        ? { theorem: theorems[0] }
        : {}),
    },
  });
}
