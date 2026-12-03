import type { DatabaseSync } from "node:sqlite";
import type { Squad } from "./core.js";
import type { IntegrationState } from "./integration.js";
import type { IntegrationAttempt } from "./integration-ledger.js";
import { renderOutline } from "./outline.js";

/**
 * Steward domain: the durable authoritative status snapshot every identity
 * may read, and the explicitly invoked reminder pass the configured steward
 * runs over it. Extracted from `core.ts`; `Squad.stewardStatus()` and
 * `Squad.stewardTick()` delegate here. Shared room state is passed in as an
 * explicit {@link StewardContext} rather than reached through `Squad`
 * internals.
 */

/**
 * What the steward operations need from the room: the db handle, the acting
 * persona, and the node / integration / outline readers `core.ts` owns. Every
 * member is a thin bound method, so the transaction boundaries stay exactly
 * where they were: the read-only SAVEPOINT inside `stewardStatus`, and the
 * `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` that `stewardTick` wraps it in.
 */
export interface StewardContext {
  db: DatabaseSync;
  persona: string;
  /** SAVEPOINTs preserve a read snapshot without writes and nest inside callers. */
  nodeTransaction<T>(fn: () => T): T;
  integrationGet(): IntegrationState;
  /** Every full node snapshot in ascending id order, one read inside the caller's transaction. */
  nodeSnapshots(): ReturnType<Squad["nodeGet"]>[];
  integrationAttempt(id: string): IntegrationAttempt;
  /** Freshness of an already-rendered outline against a configuration already read in the same transaction. */
  outlineStatusFrom(
    snapshot: ReturnType<typeof renderOutline>,
    configuration: IntegrationState,
  ): ReturnType<Squad["outlineStatus"]>;
  /**
   * This connection's session id, opening one (through `touch()`, and so
   * registering presence) only when a fresh process has none yet. A tick
   * calls this inside its transaction, only once a reminder is actually
   * going out.
   */
  ensureSession(): string;
  /** Post-insert notification for live listeners; never fails the room operation that triggered it. */
  messageInserted(): void;
}

/** Durable authoritative state, available to every identity without touching presence. */
export function stewardStatus(ctx: StewardContext) {
  return ctx.nodeTransaction(() => {
    const configuration = ctx.integrationGet();
    const observedMs = Date.now();
    const nodes = ctx.nodeSnapshots();
    const attempts = (
      ctx.db
        .prepare(
          "SELECT id FROM integration_attempts ORDER BY created_ts, id",
        )
        .all() as { id: string }[]
    ).map(({ id }) => ctx.integrationAttempt(id));
    const claims = (
      ctx.db
        .prepare("SELECT * FROM claims ORDER BY id")
        .all() as unknown as {
        id: number;
        path: string;
        persona: string;
        created_ts: string;
      }[]
    ).map((claim, _, all) => ({
      ...claim,
      stale_advisory: observedMs - Date.parse(claim.created_ts) >= 86400000,
      conflicting_claim_ids: all
        .filter(
          (other) =>
            other.id !== claim.id &&
            other.persona !== claim.persona &&
            (other.path === claim.path ||
              other.path.startsWith(claim.path.replace(/\/$/, "") + "/") ||
              claim.path.startsWith(other.path.replace(/\/$/, "") + "/")),
        )
        .map((other) => other.id),
    }));
    return {
      configuration,
      steward: configuration.config?.steward ?? null,
      nodes,
      attempts,
      pending_attempt_ids: attempts
        .filter((a) => a.status === "pending")
        .map((a) => a.id),
      failed_attempt_ids: attempts
        .filter((a) => a.status === "failed")
        .map((a) => a.id),
      unbanked_declared_node_ids: nodes
        .filter((n) => !n.banked && n.artifacts.length > 0)
        .map((n) => n.id),
      outline: ctx.outlineStatusFrom(
        renderOutline(configuration, nodes),
        configuration,
      ),
      claims,
      claim_policy:
        "advisory only; claims older than 24 hours may still be intentional" as const,
      local_work_visibility: "unobserved" as const,
      reminders: ctx.db
        .prepare("SELECT * FROM steward_reminders ORDER BY condition_key")
        .all(),
      reminder_policy: {
        cadence_ms: 86400000,
        max_per_condition_revision: 3,
        max_per_tick: 5,
      },
    };
  });
}

/** Requests that still gate independent review of the node's current revision. */
export function liveNodeReviewRequests(node: ReturnType<Squad["nodeGet"]>, now: number) {
  return node.review_requests.filter(
    (r) =>
      r.revision === node.revision &&
      (r.status === "pending" || r.status === "claimed") &&
      (r.expires_ts === null || Date.parse(String(r.expires_ts)) > now),
  );
}

/** One explicitly invoked pass. No scheduler, automatic banking or science approval. */
export function stewardTick(ctx: StewardContext) {
  ctx.db.exec("BEGIN IMMEDIATE");
  try {
    const status = stewardStatus(ctx);
    if (!status.steward || status.steward !== ctx.persona)
      throw new Error(
        "steward: tick requires the configured steward identity",
      );
    const now = Date.now();
    const conditions: {
      condition: string;
      object_id: string;
      revision: string;
      body: string;
    }[] = [];
    const add = (
      condition: string,
      object: string | number,
      revision: string | number,
      body: string,
    ) =>
      conditions.push({
        condition,
        object_id: String(object),
        revision: `${status.configuration.revision}:${revision}`,
        body,
      });
    for (const attempt of status.attempts) {
      if (attempt.status !== "verified")
        add(
          `integration_${attempt.status}`,
          attempt.id,
          attempt.revision,
          attempt.config_revision === status.configuration.revision
            ? `@${attempt.submitted_by} integration ${attempt.id} is ${attempt.status}; inspect its durable evidence and resume this attempt with squad bank ${attempt.id}. Chat acknowledgment does not change integration state.`
            : `@${attempt.submitted_by} integration ${attempt.id} belongs to retired configuration ${attempt.config_revision} and is ${attempt.status}. Preserve its evidence; inspect current configuration and explicitly submit still-needed work under the selected target. This old attempt cannot bank under the current configuration.`,
        );
    }
    for (const node of status.nodes) {
      if (
        !node.banked &&
        node.artifacts.length &&
        !node.integrations.some(
          (a) =>
            a.current && a.current_configuration && a.status !== "verified",
        )
      )
        add(
          "unbanked_declared_work",
          node.id,
          node.revision ?? 0,
          `Node ${node.id} revision ${node.revision} has declared unbanked artifacts. Use squad node submit ${node.id} ${node.revision} <request-key> ${status.configuration.revision}, then bank the returned attempt. Local work outside durable declarations is unobserved.`,
        );
      const open = liveNodeReviewRequests(node, now);
      for (const request of open)
        add(
          "pending_review",
          request.request_id as number,
          node.revision ?? 0,
          `@${request.target} review request ${request.request_id} for node ${node.id} revision ${node.revision} is ${request.status}. Inspect node history and inspect any recorded review request_key before resuming the existing request; an acknowledgment is not an independent review.`,
        );
      if (
        node.review_status === "unreviewed" &&
        !open.length &&
        (node.banked || node.artifacts.length)
      )
        add(
          "missing_review",
          node.id,
          node.revision ?? 0,
          `Node ${node.id} revision ${node.revision} needs independent review. Use squad node claim ${node.id} ${node.revision} <independent-reviewer>; banking does not approve science.`,
        );
    }
    if (!status.outline.fresh)
      add(
        "stale_outline",
        status.outline.path,
        status.outline.version,
        "Shared outline differs from the latest recorded verified publication. Inspect squad outline status, resume a pending publication with its existing request key, or explicitly publish a new snapshot. Remote visibility is unobserved.",
      );
    for (const claim of status.claims)
      if (claim.stale_advisory || claim.conflicting_claim_ids.length)
        add(
          "claim_hygiene",
          claim.id,
          claim.created_ts,
          `@${claim.persona} claim ${claim.id} (${claim.path}) needs an advisory check: ${claim.stale_advisory ? "older than 24 hours" : "overlapping peer claim"}. Confirm ownership; only explicitly release claims that should end. No claim was removed.`,
        );
    const sent: { condition_key: string; message_id: number }[] = [];
    for (const condition of conditions) {
      if (sent.length >= status.reminder_policy.max_per_tick) break;
      const key = JSON.stringify([
        condition.condition,
        condition.object_id,
        condition.revision,
      ]);
      const prior = ctx.db
        .prepare(
          "SELECT sends, last_sent_ms FROM steward_reminders WHERE condition_key=?",
        )
        .get(key) as { sends: number; last_sent_ms: number } | undefined;
      if (
        prior &&
        (prior.sends >= status.reminder_policy.max_per_condition_revision ||
          now - prior.last_sent_ms < status.reminder_policy.cadence_ms)
      )
        continue;
      // Every message row carries its posting session (#135). A tick from a
      // fresh process has not opened one yet; open it here, inside the
      // transaction, only once a reminder is actually going out.
      const sessionId = ctx.ensureSession();
      const message = ctx.db
        .prepare(
          "INSERT INTO messages(sender, kind, body, ts, session_id) VALUES (?, 'chat', ?, ?, ?)",
        )
        .run(ctx.persona, condition.body, new Date(now).toISOString(), sessionId);
      const message_id = Number(message.lastInsertRowid);
      ctx.db
        .prepare(
          `INSERT INTO steward_reminders(condition_key, condition, object_id, revision, sends, last_sent_ms, message_id, actor)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?) ON CONFLICT(condition_key) DO UPDATE SET sends=sends+1, last_sent_ms=excluded.last_sent_ms, message_id=excluded.message_id, actor=excluded.actor`,
        )
        .run(
          key,
          condition.condition,
          condition.object_id,
          condition.revision,
          now,
          message_id,
          ctx.persona,
        );
      sent.push({ condition_key: key, message_id });
    }
    const result = { sent, status: stewardStatus(ctx) };
    ctx.db.exec("COMMIT");
    if (sent.length) ctx.messageInserted();
    return result;
  } catch (error) {
    ctx.db.exec("ROLLBACK");
    throw error;
  }
}
