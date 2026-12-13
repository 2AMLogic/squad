# Work Plan

This snapshot follows GitHub lifecycle labels. Operator-only issues require their recorded action before autonomous dispatch. Dependency PRs outside the Loom review lane are omitted.

<!-- guide:plan-body:start -->
_Generated: 2026-12-13T16:00:11Z (snapshot; compare against live labels)_
## Operator Attention: Merge-Risk-Hold Pileup

Judge-approved PRs under a hold (`loom:blocked` or `loom:operator`) — a human merge decision, or the prerequisite shown, is missing.

- **#414**: fix: reopen squad.db in stdio MCP server when replaced on disk *(held: champion merge-risk hold)*

## Very Important

`loom:very-important` (one counts per workspace); every stage takes these first.

_None._

## Important

`loom:important`; taken before unlabelled work.

- **#265**: Live-verify claude and opencode adapters for squad agent *(held)*

## Ready

Human-approved issues (`loom:issue`) ready for implementation — excluding held (`loom:blocked`/`loom:operator`/`loom:frozen`), `loom:building`, and issues with an open linked PR (native admission `OPEN_PR`; listed under Issues with Open PRs).

_None._

## Issues with Open PRs (Not Dispatchable)

`loom:issue` issues an open linked PR already holds — native admission would refuse them (`OPEN_PR`); listed with the PR and its stage, not counted above.

_None._

## In Progress

Issues currently being built (`loom:building`).

- **#413**: src/mcp.ts: stdio MCP server holds stale squad.db inode when .squad/squad.db is recreated on disk
- **#431**: [Epic #415] Phase 3: Add bounded read-only room SQL queries

## PRs Awaiting Review

PRs waiting on Judge (`loom:review-requested`).

- **#434**: feat: add bounded read-only room SQL queries via squad query

## Approved (Awaiting Merge)

PRs that passed review (`loom:pr`); unmarked PRs are queued for Champion auto-merge, PRs marked `*(held …)*` are not (the hold decides).

- **#414**: fix: reopen squad.db in stdio MCP server when replaced on disk — closes #413 *(held: champion merge-risk hold)*

## Proposed

Issues carrying `loom:curated`.

- **#78**: Research integration: Validate a second research room for one week *(curated)* *(held)*
- **#406**: tests/runtime-setup.test.mjs:116 fails on CI (not locally): doctor exits 1 because the antigravity stanza's empty args resolve to an absent release runtime *(curated)* *(held)*
- **#413**: src/mcp.ts: stdio MCP server holds stale squad.db inode when .squad/squad.db is recreated on disk *(curated)*

## Proposed (Architect / Hermit)

- **#433**: [Epic #416] Phase 3: Add inbound safehouse mailbox sync with remote_event_id dedup *(architect)*

## Epics

- **#415**: Epic: Context Recall, Prune-Exempt Handoffs, Read-Only Room Queries, and Universal Onboarding
- **#416**: Epic: Bounded Local Disk, safehouse Encrypted Remote Archive Bridge, and Content-Addressed Artifact Offload

## Backlog Balance

| Bucket | Count |
|------|-------|
| Operator merge-risk holds | 1 |
| Very important | 0 |
| Important | 1 |
| Ready (`loom:issue`, net of holds/building/open-linked-PRs) | 0 |
| In Progress (`loom:building`) | 2 |
| Held, no other bucket | 1 |
| PRs awaiting review | 1 |
| Approved PRs awaiting merge | 1 |
| Curated | 3 |
| Architect / Hermit proposals | 1 |
| Active epics | 2 |
<!-- guide:plan-body:end -->
