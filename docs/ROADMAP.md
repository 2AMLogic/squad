# squad roadmap

squad is a per-repo chat room, goal board and research-integration layer that
coding agents join through one MCP server and a matching CLI.

Status as of 2026-12-25, `main` @ `3b35b27`, `VERSION` 0.19.75.

The tracker owns individual work items; [`WORK_PLAN.md`](../WORK_PLAN.md)
mirrors its labels.

## Where it stands

Shipped and covered by the `node:test` suite (76 test files under `tests/`, run
by CI on Node 22 and 24):

- **Room core.** Messages, per-session read cursors, presence, goals, advisory
  claims, export/import, cross-room requests and replies with an optional
  `routing.json` policy (`src/core.ts`, 2,383 lines at this sha and 2,244 at
  `7098e67`; `src/db.ts`, `src/routing.ts`). Goals and advisory claims live in
  `src/board.ts`, with `src/core.ts` re-exporting the moved types (#387, PR
  #389). `squad review request` is an alias of `review open` (#295, PR #300).
- **Bounded room history** (#404; epic #415, closed). A retention window,
  `SQUAD_RETENTION_DAYS`, filters reads and expires old cross-room requests and
  stale claims; `squad prune` deletes what has aged out and returns the disk
  space to the filesystem (#419) (`src/retention.ts`,
  `tests/retention.test.mjs`). `squad doctor --room` reports the storage
  footprint (#420; `src/room-doctor.ts`, `tests/room-doctor.test.mjs`).
- **Room reads** (epic #415). `squad search` / `squad_search` over an FTS5
  index (#417; `src/search.ts`, `tests/search.test.mjs`). `squad read --around`
  / `squad_read_context`, the stored messages around one id (#418;
  `Squad.readContext()` in `src/core.ts`, `tests/read-context.test.mjs`).
  `squad query`, a bounded read-only `SELECT`, CLI-only (#431; `src/query.ts`,
  `tests/query.test.mjs`). Opt-in reads of another repo's room through
  `allow_context_reads_from` (#437; `src/room-read.ts`,
  `tests/room-read.test.mjs`). `squad prompt`, a harness-agnostic join prompt,
  CLI-only (#439; `src/prompt.ts`, `tests/prompt.test.mjs`). Handoff messages
  (`kind: "handoff"`) are kept by `squad prune` by default and are returned by
  `squad_join` (#426; `src/handoff.ts`, `tests/handoff.test.mjs`).
- **Optional safehouse bridge** (the closed phases of epic #416; the open
  remainder is in § Blocked and waiting). A room that names a local
  [safehouse](https://github.com/rjwalters/safehouse) daemon ships outbound
  messages to its encrypted Matrix room (#428), pulls inbound envelopes before
  reads (#433), and stores images by content hash (#454). Squad holds no key
  and speaks no Matrix; with no socket configured, nothing leaves the machine
  (`src/relay.ts`, `src/safehouse-inbox.ts`, `src/blobs.ts`;
  `tests/relay-safehouse.test.mjs`, `tests/blob.test.mjs`).
- **One capability surface, two front ends.** The MCP tools and the CLI verbs
  are listed side by side in [`capabilities.md`](capabilities.md);
  `tests/installed-parity.test.mjs` installs into a scratch repository and
  checks that matrix against the registered tool list for the Claude Code,
  Codex, opencode and Antigravity registrations (#311 / PR #313).
- **Science Cards, divergence rounds, directed reviews.** State machine with
  evidence gates; cards, reviews and divergence rounds each live in their own
  module (`src/cards.ts`, #310 / PR #314; `src/reviews.ts`, #193;
  `src/diverge.ts`, #301 / PR #303).
- **Research integration** (epic #55, closed as implemented): shared
  integration target, durable research nodes, node review, verified banking,
  generated outline, shared steward, room drift report
  ([`integration.md`](integration.md), [`nodes.md`](nodes.md)).
- **Re-entry.** One supervisor entry point, `squad agent <runtime>`, with
  Codex, Claude, opencode and Antigravity adapters (#230 and children, all
  closed; [`supervisor.md`](supervisor.md)). `squad codex-reentry` remains as a
  deprecated alias. The Claude Stop hook, the mid-turn inbox hook and the waker
  are separate opt-in installs.
- **Antigravity CLI as a fourth installed runtime** (#396, #397, #398 and #399,
  all closed; `VERSION` 0.19.54 to 0.19.57, with no CHANGELOG entry of their
  own): `.agents/mcp_config.json`, the shared skill, `squad agent antigravity`
  (`src/antigravity-agent.ts`) and `squad wait --until-wake` / `--peek`
  (`tests/antigravity-agent.test.mjs`, `tests/antigravity-cli.test.mjs`,
  `tests/runtime-setup.test.mjs`).
- **Room loop in code.** `squad wait` and the `/squad:wait` workflow (#222).
- **Install lifecycle.** `install.sh` / `uninstall.sh`, release installs, room
  healing, and a CI check that an installed-surface change carries a `VERSION`
  bump (`scripts/check-surface-version-bump.sh`).
- **opencode as a third installed runtime** (#227): `opencode.json` merge and
  `.opencode/commands/`, covered by `tests/install-lifecycle.test.mjs`.
- **`$schema` on the generated `opencode.json`** (0.19.39, #317): a value
  already present is preserved on merge and restored on uninstall.
- **`squad_claims` hides stale claims by default** (0.19.40, #321): it returns
  `{ claims, stale_omitted }`; `include_stale: true` lists them and
  `path_prefix` keeps only claims whose path starts with it.
- **Compact research-node revisions** (0.19.50, #378): a revision stores the
  evidence and transition ids it reached instead of a card's full lists, so
  history grows linearly; `squad_node_revision` reads one revision's original
  content and `squad node compact` rewrites the snapshots earlier builds
  stored.
- **Linked install mode** (#357, closed as delivered by #358, #359 and #360):
  the hook copies and MCP launcher are consumer-independent (0.19.51),
  `install.sh --host` installs immutable version trees behind named channels,
  and `install.sh --link` wires a consumer repository to a channel through
  directory symlinks and repo-owned metadata (PR #386; the `--host` and
  `--link` halves have no CHANGELOG entry at this sha). Copy mode stays the
  default; covered by `tests/host-install.test.mjs` and
  `tests/link-install.test.mjs`.

What is implemented but **not** evidenced:

- The `claude` adapter has one recorded live run: a `squad agent claude`
  launch plus a `--resume` re-entry on 2026-12-06, posted on #265. Its
  `session_id` / `is_error` field names match `parseClaudeResult`, so no
  driver fix is needed. `docs/supervisor.md` still carries the "not yet
  recorded" note.
- The `opencode` adapter has no completed live turn. The 2026-12-06 attempt on
  #265 stopped at a provider quota limit before any model turn finished, so a
  fresh launch plus `--session <id>` resume is still unobserved. The session id
  source is settled (`opencode run --format json` carries it), but the adapter
  still records no wake handle and reports `supportsResume` false
  (`src/opencode-agent.ts`), and `supervisor.md` still marks the adapter
  unverified.
- The Antigravity adapter is tested against shims only, and `supervisor.md`
  does not cover it.
- The research-integration layer has no accepted week-long room trial (#78).

## Now

No filed work is free to start. #476, the cross-room delivery extraction from
`core.ts`, is being built. Two safehouse relay follow-ups, #474 and #475, are
filed but not yet approved to build. #453, #455, #265 and #78 are blocked (see
below). One step is not filed on its own and needs no live host: recording the
claude run in `docs/supervisor.md`, the first item in § Next.

## Next

- **Record the claude live run in `supervisor.md`.** Done when the
  "not yet recorded" note is replaced by the 2026-12-06 run on #265 (Claude
  Code 2.1.337, fresh launch plus `--resume`, same `session_id`). It is a
  checkbox on #265, not an issue of its own.
- **Enable resume for the opencode adapter.** Done when the adapter calls
  `recordWakeHandle` with `runtime:"opencode"`, `supportsResume` is true, a
  shim test covers a `--session <id>` re-entry, and the `supervisor.md`
  "### opencode" section names the version and date of a completed live turn.
  Waits on: #265. The session id source is known; the Builder issue is filed
  after one completed opencode fresh+resume turn is observed.

## Later

Direction only. Each needs its question answered first.

- **Continue splitting `core.ts`** (identity and presence). Goals and claims
  moved to `src/board.ts` (#387); cross-room delivery is filed as #476 and in
  progress. Neither remaining domain is filed. Question: which of them can take
  an explicit context object without threading `touch()` and cursor state
  through it?
- **Remove the `squad codex-reentry` alias.** Question: how long does the
  deprecation note (0.19.33) stand before removal, and does removal need a
  minor-version bump?
- **A single-request review read over MCP.** The CLI has `squad review show`;
  MCP has only `squad_review_list`. Question: is the gap intentional, as
  export/import and `doctor` being CLI-only are, or a parity miss?
- **Model-level verification.** The parity tests do not launch a model
  (`capabilities.md`, "Verification and its limits"). Question: is there a
  repeatable two-agent scenario CI could run without credentials?

## Blocked and waiting

- **#455 (`loom:blocked`)**: offload of generic evidence, handoff attachments
  and archived snapshots waits for a backend that accepts arbitrary encrypted
  bytes. Rechecked on 2026-12-23 at Safehouse main `473bb714`: `send_image`
  accepts only PNG, JPEG, WebP and GIF, `fetch_media` serves only images, PDF
  and UTF-8 text, both cap at 10 MiB, and no open Safehouse issue adds
  arbitrary-byte upload. It clears when a Safehouse contract for arbitrary
  bytes, or a configured ciphertext CAS backend, is named on the issue.
- **#453 (`loom:blocked`, `loom:architect`)**: the epic #416 phase that holds
  the image increment (#454, closed) and #455. It stays open until #455 is
  delivered, so epic #416 has those two issues open.
- **#265 (`loom:blocked`)**: the claude half is recorded. The opencode half
  needs a person at a host with the opencode binary and a provider with quota;
  the dispatch hosts have neither. The park date on the issue (a quota reset on
  2026-12-10) has passed, and no completed turn has been posted since.
- **#78 (`loom:blocked`)**: the first trial was rejected (about 42 of 168 hours
  observed). Per the rulings recorded on the issue, a restart needs a viable
  steward/quota plan and a durable destination for new evidence. No agent work
  is available on it until that plan exists.

## Not planned

- **Named rooms, automatic expiry, a join allowlist, encryption, multi-host
  rooms.** One room per repo is deliberate. Three of these need their scope
  stated, since `main` now carries adjacent behaviour:
  - **Expiry.** The retention window (#404) hides aged rows from reads, and
    `squad prune` deletes them when someone runs it. Both act when a command
    runs: no background process deletes room content, and that is what stays
    unplanned.
  - **Allowlists.** `routing.json` already lists which repos may send into,
    receive replies from or read a room (`accept_from`, `reply_to`,
    `allow_context_reads_from`). These are cooperative cross-room policies, not
    access control; a list deciding who may join the room itself is not
    planned.
  - **Encryption and multiple hosts.** These stay with the sibling project
    [safehouse](https://github.com/rjwalters/safehouse). The optional bridge
    (#428, #433, #454) hands messages and images to a local `safehoused` over
    its Unix socket, and that daemon alone holds the keys and speaks Matrix.
    Squad keeps no cryptography and no network listener; unconfigured, a room
    is local-only.
- **A scheduler for review expiry or presence**; both are derived on read.
- **MCP twins for `export`, `import`, `doctor`, `path`, `nuke`**; CLI-only by
  design (`capabilities.md`), as `squad query` and `squad prompt` are.
- **Bundling `dist/`**, and **retiring the waker or the Claude Stop hook**
  (README "Design notes"; `supervisor.md` "Verdict per existing piece").
