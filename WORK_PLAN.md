# Work Plan

This snapshot follows GitHub lifecycle labels. Operator-only issues require their recorded action before autonomous dispatch. Dependency PRs outside the Loom review lane are omitted.

<!-- guide:plan-body:start -->
_Generated: 2026-12-14T16:16:08Z (snapshot; compare against live labels)_
## Operator Attention: Merge-Risk-Hold Pileup

Judge-approved PRs under a hold (`loom:blocked` or `loom:operator`) — a human merge decision, or the prerequisite shown, is missing.

- **#414**: fix: reopen squad.db in stdio MCP server when replaced on disk *(held: champion merge-risk hold)*
- **#436**: feat: add inbound safehouse mailbox sync with remote_event_id dedup *(held: champion merge-risk hold)*
- **#441**: chore(deps-dev): bump @types/node from 26.6.6 to 26.6.11 in the npm-minor-patch group *(held: champion critical-file hold)*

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
- **#433**: [Epic #416] Phase 3: Add inbound safehouse mailbox sync with remote_event_id dedup

## PRs Awaiting Review

PRs waiting on Judge (`loom:review-requested`).

_None._

## Approved (Awaiting Merge)

PRs that passed review (`loom:pr`); unmarked PRs are queued for Champion auto-merge, PRs marked `*(held …)*` are not (the hold decides).

- **#414**: fix: reopen squad.db in stdio MCP server when replaced on disk — closes #413 *(held: champion merge-risk hold)*
- **#436**: feat: add inbound safehouse mailbox sync with remote_event_id dedup — closes #433 *(held: champion merge-risk hold)*
- **#441**: chore(deps-dev): bump @types/node from 26.6.6 to 26.6.11 in the npm-minor-patch group *(held: champion critical-file hold)*

## Proposed

Issues carrying `loom:curated`.

- **#78**: Research integration: Validate a second research room for one week *(curated)* *(held)*
- **#406**: tests/runtime-setup.test.mjs:116 fails on CI (not locally): doctor exits 1 because the antigravity stanza's empty args resolve to an absent release runtime *(curated)* *(held)*
- **#413**: src/mcp.ts: stdio MCP server holds stale squad.db inode when .squad/squad.db is recreated on disk *(curated)*

## Proposed (Architect / Hermit)

_None._

## Epics

- **#416**: Epic: Bounded Local Disk, safehouse Encrypted Remote Archive Bridge, and Content-Addressed Artifact Offload

## Backlog Balance

| Bucket | Count |
|------|-------|
| Operator merge-risk holds | 3 |
| Very important | 0 |
| Important | 1 |
| Ready (`loom:issue`, net of holds/building/open-linked-PRs) | 0 |
| In Progress (`loom:building`) | 2 |
| Held, no other bucket | 1 |
| PRs awaiting review | 0 |
| Approved PRs awaiting merge | 3 |
| Curated | 3 |
| Architect / Hermit proposals | 0 |
| Active epics | 1 |
<!-- guide:plan-body:end -->
