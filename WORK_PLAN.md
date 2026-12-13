# Work Plan

This snapshot follows GitHub lifecycle labels. Operator-only issues require their recorded action before autonomous dispatch. Dependency PRs outside the Loom review lane are omitted.

<!-- guide:plan-body:start -->
_Generated: 2026-12-13T12:29:44Z (snapshot; compare against live labels)_
## Operator Attention: Merge-Risk-Hold Pileup

Judge-approved PRs under a hold (`loom:blocked` or `loom:operator`) — a human merge decision, or the prerequisite shown, is missing.

- **PR #414** (fixes #413): held `loom:blocked`; conflicting (DIRTY) against main. The shared SQLite open path can unlink WAL sidecars. Tracked in #308.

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

- **#426**: [Epic #415] Phase 2: kind "handoff" messages, prune exemption, and squad_join handoff digest (PR #427)
- **#425**: test flake: installed-parity misses the first live squad tail message on Node 22
- **#413**: src/mcp.ts: stdio MCP server holds stale squad.db inode when .squad/squad.db is recreated on disk (PR #414, held)

## PRs Awaiting Review

PRs waiting on Judge (`loom:review-requested`).

- **PR #427**: feat: add prune-exempt handoff messages and join digest (under review)

## Approved (Awaiting Merge)

PRs that passed review (`loom:pr`); unmarked PRs are queued for Champion auto-merge, PRs marked `*(held …)*` are not (the hold decides).

- **PR #414**: fix: reopen squad.db in stdio MCP server when replaced on disk *(held: `loom:blocked`)*

## Proposed

Issues carrying `loom:curated`.

- **#78**: Research integration: Validate a second research room for one week *(curated)* *(held)*
- **#406**: tests/runtime-setup.test.mjs:116 fails on CI (not locally): doctor exits 1 because the antigravity stanza's empty args resolve to an absent release runtime *(curated)* *(held)*

## Proposed (Architect / Hermit)

_None._

## Epics

- **#415**: Epic: Context Recall, Prune-Exempt Handoffs, Read-Only Room Queries, and Universal Onboarding — Phase 1 issues (#417–#420 across #415/#416) closed; Phase 2 (#426) in review via PR #427
- **#416**: Epic: Bounded Local Disk, safehouse Encrypted Remote Archive Bridge, and Content-Addressed Artifact Offload — first two local-disk issues (#419, #420) closed

## Backlog Balance

| Bucket | Count |
|------|-------|
| Operator merge-risk holds | 1 |
| Very important | 0 |
| Important | 1 |
| Ready (`loom:issue`, net of holds/building/open-linked-PRs) | 0 |
| In Progress (`loom:building`) | 3 |
| Held, no other bucket | 3 |
| PRs awaiting review | 1 |
| Approved PRs awaiting merge | 1 |
| Curated | 4 |
| Architect / Hermit proposals | 0 |
| Active epics | 2 |
<!-- guide:plan-body:end -->
