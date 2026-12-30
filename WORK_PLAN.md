# Work Plan

This snapshot follows GitHub lifecycle labels. Operator-only issues require their recorded action before autonomous dispatch. Dependency PRs outside the Loom review lane are omitted.

<!-- guide:plan-body:start -->
_Generated: 2026-12-30T08:56:52Z (snapshot; compare against live labels)_
## Operator Attention: Merge-Risk-Hold Pileup

Judge-approved PRs under a hold (`loom:blocked` or `loom:operator`) — a human merge decision, or the prerequisite shown, is missing.

- **#510**: feat: offload generic evidence, handoff attachments and node snapshots *(held: champion merge-risk hold)*

## Very Important

`loom:very-important` (one counts per workspace); every stage takes these first.

_None._

## Important

`loom:important`; taken before unlabelled work.

- **#265**: Live-verify claude and opencode adapters for squad agent *(held)*
- **#455**: Extend artifact offload to generic evidence, handoffs and archived snapshots

## Ready

Human-approved issues (`loom:issue`) ready for implementation — excluding held (`loom:blocked`/`loom:operator`/`loom:frozen`), `loom:building`, and issues with an open linked PR (native admission `OPEN_PR`; listed under Issues with Open PRs).

_None._

## Issues with Open PRs (Not Dispatchable)

`loom:issue` issues an open linked PR already holds — native admission would refuse them (`OPEN_PR`); listed with the PR and its stage, not counted above.

_None._

## In Progress

Issues currently being built (`loom:building`).

- **#455**: Extend artifact offload to generic evidence, handoffs and archived snapshots

## PRs Awaiting Review

PRs waiting on Judge (`loom:review-requested`).

_None._

## Approved (Awaiting Merge)

PRs that passed review (`loom:pr`); unmarked PRs are queued for Champion auto-merge, PRs marked `*(held …)*` are not (the hold decides), and PRs marked `*(draft: not queued)*` are drafts the Champion queue skips.

- **#510**: feat: offload generic evidence, handoff attachments and node snapshots *(held: champion merge-risk hold)*

## Proposed

Issues carrying `loom:curated`.

- **#78**: Research integration: Validate a second research room for one week *(curated)* *(held)*
- **#455**: Extend artifact offload to generic evidence, handoffs and archived snapshots *(curated)*

## Proposed (Architect / Hermit)

- **#453**: [Epic #416] Phase 4: Content-addressed encrypted blob offload for large artifacts and snapshots *(architect)* *(held)*
- **#495**: Use one completed-turn hook for all supervisor adapters *(hermit)* *(held)*
- **#511**: Share copy-install launcher receipt checks for Claude and Antigravity *(hermit)*
- **#512**: Share the goal lookup and missing-id guard in goalDone and goalReopen *(hermit)*
- **#513**: Use one stop-rule implementation for re-entry *(hermit)*

## Epics

- **#416**: Epic: Bounded Local Disk, safehouse Encrypted Remote Archive Bridge, and Content-Addressed Artifact Offload

## Backlog Balance

| Bucket | Count |
|------|-------|
| Operator merge-risk holds | 1 |
| Very important | 0 |
| Important | 2 |
| Ready (`loom:issue`, net of holds/building/open-linked-PRs) | 0 |
| In Progress (`loom:building`) | 1 |
| Held, no other bucket | 1 |
| PRs awaiting review | 0 |
| Approved PRs awaiting merge | 1 |
| Curated | 2 |
| Architect / Hermit proposals | 5 |
| Active epics | 1 |
<!-- guide:plan-body:end -->
