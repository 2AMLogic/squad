# Work Plan

This snapshot follows GitHub lifecycle labels. Operator-only issues require their recorded action before autonomous dispatch. Dependency PRs outside the Loom review lane are omitted.

<!-- guide:plan-body:start -->
_Generated: 2026-12-25T05:30:32Z (snapshot; compare against live labels)_
## Operator Attention: Merge-Risk-Hold Pileup

Judge-approved PRs under a hold (`loom:blocked` or `loom:operator`) — a human merge decision, or the prerequisite shown, is missing.

_None._

## Very Important

`loom:very-important` (one counts per workspace); every stage takes these first.

_None._

## Important

`loom:important`; taken before unlabelled work.

- **#265**: Live-verify claude and opencode adapters for squad agent *(held)*
- **#474**: Add relay commands to retire an old target or skip a refused message, so prune is not held back forever

## Ready

Human-approved issues (`loom:issue`) ready for implementation — excluding held (`loom:blocked`/`loom:operator`/`loom:frozen`), `loom:building`, and issues with an open linked PR (native admission `OPEN_PR`; listed under Issues with Open PRs).

- **#474**: Add relay commands to retire an old target or skip a refused message, so prune is not held back forever
- **#476**: Extract cross-room delivery from src/core.ts into its own module

## Issues with Open PRs (Not Dispatchable)

`loom:issue` issues an open linked PR already holds — native admission would refuse them (`OPEN_PR`); listed with the PR and its stage, not counted above.

_None._

## In Progress

Issues currently being built (`loom:building`).

- **#475**: Drop repeated inbound safehouse messages by their squad.message_id, not only by Matrix event id

## PRs Awaiting Review

PRs waiting on Judge (`loom:review-requested`).

_None._

## Approved (Awaiting Merge)

PRs that passed review (`loom:pr`); unmarked PRs are queued for Champion auto-merge, PRs marked `*(held …)*` are not (the hold decides).

_None._

## Proposed

Issues carrying `loom:curated`.

- **#78**: Research integration: Validate a second research room for one week *(curated)* *(held)*
- **#474**: Add relay commands to retire an old target or skip a refused message, so prune is not held back forever *(curated)*
- **#475**: Drop repeated inbound safehouse messages by their squad.message_id, not only by Matrix event id *(curated)*
- **#476**: Extract cross-room delivery from src/core.ts into its own module *(curated)*

## Proposed (Architect / Hermit)

- **#453**: [Epic #416] Phase 4: Content-addressed encrypted blob offload for large artifacts and snapshots *(architect)* *(held)*

## Epics

- **#416**: Epic: Bounded Local Disk, safehouse Encrypted Remote Archive Bridge, and Content-Addressed Artifact Offload

## Backlog Balance

| Bucket | Count |
|------|-------|
| Operator merge-risk holds | 0 |
| Very important | 0 |
| Important | 2 |
| Ready (`loom:issue`, net of holds/building/open-linked-PRs) | 2 |
| In Progress (`loom:building`) | 1 |
| Held, no other bucket | 2 |
| PRs awaiting review | 0 |
| Approved PRs awaiting merge | 0 |
| Curated | 4 |
| Architect / Hermit proposals | 1 |
| Active epics | 1 |
<!-- guide:plan-body:end -->
