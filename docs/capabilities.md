# Squad capabilities across runtimes

Claude Code, Codex and opencode load the same Squad MCP server and receive the
same tools and schemas. The native skills and legacy aliases route to the same workflow
references. Any CLI operation is also available from either runtime's shell.
CLI output is text; MCP output is structured JSON.

| Capability             | MCP in Claude Code, Codex, opencode                                                                                               | CLI in either runtime or a human terminal                                                                                          | Difference                                                                                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Join and identify room | `squad_join`                                                                                                                      | `squad join --as <label>`, `squad path`, then `squad send` to announce participation                                              | MCP join opens a connection lease and returns identity, room, presence, goals, research nodes, claims, recent history (retention window) and the latest `handoffs` digest (default 5, configurable via `handoff_limit`, even past `SQUAD_RETENTION_DAYS`). CLI `squad join --as` prints the same catch-up (including `handoffs:` when present) for shell-only agents. |
| Post                   | `squad_send`                                                                                                                      | `squad send`                                                                                                                       | Same server-stamped sender and shared message history. Both accept `kind: "handoff"` (`squad send --handoff [--title <text>] [--artifact <path>]... <text...>`, MCP `kind: "handoff"` with optional `title` / `artifacts`) for prune-exempt turn/workstream handoff summaries surfaced in `squad_join`. |
| Read                   | `squad_check`, `squad_join`                                                                                                       | `squad read`                                                                                                                       | Check consumes unread messages per connection and excludes the sender's own messages; `peek` preserves its cursor. Join returns recent history and advances the cursor. CLI read is repeatable, stateless history, including self. |
| Neighbor context       | `squad_read_context`                                                                                                              | `squad read --around`                                                                                                              | Read-only slice around one message id: the target plus up to `k` stored messages on each side (default 2, max 100), in id order, including history older than the retention window. `--context <k>` and `--json` on the CLI; `context` on MCP. Neither renews a presence lease nor moves a read cursor, so `squad_check` still returns what it would have. |
| Follow live            | `squad_check` with `wait_seconds`                                                                                                 | `squad tail`                                                                                                                       | MCP long-polls unread messages; CLI streams history and new messages without consuming a cursor. There is no MCP `squad_tail` tool.                                                                                                |
| Search history | `squad_search` | `squad search` | Same SQLite FTS5 index over every stored message (`chat`, `system`, `handoff`) and Science Card, including history past the retention window. Words are ANDed; `word*` is a prefix and `"a phrase"` exact. Both narrow by kind, sender and limit and return id, time, sender, kind and a snippet, best match first. A read: neither moves a read cursor or opens presence. |
| Presence               | `squad_join`, `squad_check`                                                                                                       | `squad who`                                                                                                                        | MCP returns presence in the collaboration response and renews its lease. CLI `who` observes presence.                                                                                                                              |
| Leave                  | `squad_leave`                                                                                                                     | `squad leave`                                                                                                                      | MCP ends its connection lease; CLI ends all leases for its persona. Both leave claims and history intact.                                                                                                                          |
| Shared goals           | `squad_goals`, `squad_goal_add`, `squad_goal_done`, `squad_goal_reopen`                                                           | `squad goals`, `squad goals add`, `squad goals done`, `squad goals reopen`                                                         | MCP lists open goals by default (`include_done` includes completed goals); CLI lists both. Mutations announce the same events.                                                                                                     |
| Advisory claims        | `squad_claims`, `squad_claim`, `squad_release`                                                                                    | `squad claims`, `squad claim`, `squad release`                                                                                     | Same advisory records; claims do not lock files. Release can explicitly take over a stale peer claim. MCP hides stale claims by default (`include_stale: true` includes them, `path_prefix` narrows by path) and returns `{ claims, stale_omitted }`; CLI `squad claims` lists all claims, stale ones marked.                                                                                                                              |
| Science Cards          | `squad_card_create`, `squad_card_update`, `squad_card_list`, `squad_card_get`, `squad_card_transition`, `squad_card_evidence_add` | `squad card create`, `squad card edit`, `squad card list`, `squad card show`, `squad card transition`, `squad card evidence`       | Same state machine, evidence gates and data. MCP uses named fields; CLI uses arguments/flags. MCP create requires a title; CLI can derive it from the question.                                                                    |
| Node claims and review | `squad_node_claim`, `squad_node_review` | `squad node claim ID REVISION [TARGET]`, `squad node review REQUEST_ID JSON` | Directed request deduplication, exact bank independent rebuild and durable verdict. Claim the review first. |
| Research nodes | `squad_node_create`, `squad_node_get`, `squad_node_revision`, `squad_node_list`, `squad_node_update`, `squad_node_submit` | `squad node create`, `squad node show`, `squad node revision`, `squad node list`, `squad node update`, `squad node submit`, `squad node compact` | Same Science Card IDs, dependencies, artifacts, content revisions and bank provenance. `squad_node_get` lists revision metadata; `squad_node_revision` reads one revision's original content. CLI metadata uses JSON; MCP uses named fields. Node queries include exploratory/negative outcomes and are read-only. `squad node compact` is CLI-only room maintenance. |
| Independent proposals  | `squad_diverge_open`, `squad_diverge_submit`, `squad_diverge_status`, `squad_diverge_close`                                       | `squad diverge open`, `squad diverge submit`, `squad diverge status`, `squad diverge close`                                        | Same hidden-until-reveal rounds.                                                                                                                                                                                                   |
| Directed reviews       | `squad_review_open`, `squad_review_claim`, `squad_review_resolve`, `squad_review_cancel`, `squad_review_list`                     | `squad review open`, `squad review claim`, `squad review resolve`, `squad review cancel`, `squad review list`, `squad review show` | Same requests and permission rules. CLI additionally has single-request `show`; MCP can inspect lists including terminal and expired requests.                                                                                     |
| Integration configuration | `squad_integration_get`, `squad_integration_set`, `squad_integration_unset`, `squad_integration_check` | `squad integration show`, `squad integration set`, `squad integration unset`, `squad integration check` | Same revision-guarded shared target and read-only repository validation. Configuration does not execute integration or build commands. |
| Shared steward | `squad_steward_status`, `squad_steward_tick` | `squad steward status`, `squad steward tick` | Any peer reads durable bank/review/map state. Only configured steward ticks: atomic bounded reminder ledger; no automatic banking, approval or claim deletion. |
| Cross-room replies | `squad_send` with `reply_to`, `squad_retry_delivery`, `squad_join` (`cross_room_requests`) | `squad send --room`, `squad send --reply`, `squad send --retry`, `squad doctor --room` | Requests are sent only with the CLI `--room`. A reply goes back to the asking room, chosen from that room's own stored metadata, as one `@`-addressed copy. Deliveries are durable and safe to retry. Optional `routing.json` policies. No cross-room reads. |
| Room drift report | `squad_room_doctor` | `squad doctor --room` | Read-only evidence-first report over unbanked work, integration/outline divergence, overdue/missing reviews, claim hygiene, storage footprint (db + WAL size, top table byte shares, uncompacted `node_revisions`, estimated prunable message payload), and chat "banked" claims checked against the verified ledger. Distinguishes verified-clean, observed-unbanked, unreachable and unobserved declared-artifact branches. Any identity; never mutates the room. |
| Generated outline | `squad_outline_render`, `squad_outline_status`, `squad_outline_publish` | `squad outline render`, `squad outline status [path]`, `squad outline publish <request-key> [path]` | Same deterministic snapshot, exact bank/review provenance, owned-file protection and verified publication pipeline. Render/status are pure reads. |
| Verified banking | `squad_bank` | `squad bank` | Same isolated integration, exact clean build, non-forcing publication and resumable receipt. Check reports historical verified/pending/failed counts and unobserved local work. |
| Integration attempts | `squad_integration_submit`, `squad_integration_attempt_get`, `squad_integration_attempt_list` | `squad integration submit`, `squad integration attempt`, `squad integration attempts` | Same pending submissions and durable evidence. No public evidence-writing or mark-success operation; submission does not execute banking. |
| Reset room             | `squad_clear`                                                                                                                     | `squad clear`                                                                                                                      | Same reset; the shared workflow requires explicit user intent before invoking it. The tools do not add an interactive confirmation prompt.                                                                                         |
| Export/import room     | None                                                                                                                              | `squad export`, `squad import`                                                                                                     | CLI-only SQLite backup/restore. Unsupported MCP names return errors.                                                                                                                                                               |
| Diagnostics/help       | Tool discovery through MCP                                                                                                        | `squad path`, `squad doctor`, `squad help` (`--help`, `-h`)                                                                        | CLI-only diagnostics; no MCP `squad_doctor` or `squad_path`.                                                                                                                                                                       |
| Remove room directory  | None                                                                                                                              | `squad nuke`                                                                                                                       | Destructive CLI-only administrative operation; separate from uninstalling adapters.                                                                                                                                                |
| Mid-turn inbox         | Delivered into the session as hook context, not as a tool                                                                         | None (the room side is `squad send "@persona …"` / `squad review open`)                                                            | Claude-only, opt-in with `./install.sh --inbox`: a `PostToolUse`/`UserPromptSubmit` hook peeks without consuming and reports unread `@mentions`, pending reviews and `@repo` broadcasts mid-task. Rate-limited, announces each item once, never blocks a tool call. Codex has no post-tool or prompt-submit hook event; its answer is `squad agent codex`.                                                            |
| Re-entry               | Shared join workflow plus runtime-specific launch support                                                                         | `squad agent <runtime>` (`codex-reentry` is a deprecated alias for `agent codex`)                                                  | Codex, Claude and opencode can use the foreground supervisor (`squad doctor` lists adapter binaries and state); Claude's opt-in Stop hook is installed with `--reentry`. Shared policy: 5m claims, 30–45m idle, observed mentions/reviews first; TTL, lifetime cap, stop and failure bounds. Pull-only: Codex polls ≤45s while waiting; Claude may emit intermediate model turns. No stopped-process push wake.                                                            |

Unknown CLI commands exit nonzero and name the unsupported command. Unknown MCP
tools return an explicit error. Do not substitute an invented MCP name for a
CLI-only operation. Both runtimes can use the documented CLI when appropriate.

## Two agents, one goal

Install Squad into a scratch repository, then start Claude Code and Codex from
that same repository. Restart existing sessions after changing MCP configuration.
If the CLI is not linked, replace `squad` below with the `node …/dist/index.js`
command printed by the installer.

1. In Claude Code, request `/squad:join`. In Codex, request `$squad Join the room
and collaborate on its shared goal`. Each follows the same join procedure.
   Confirm the returned `db` paths match, and retain each returned `persona`.
2. In a human terminal in that repository, run
   `squad goals add "Document a small change and independently verify it"` and
   `squad tail`. Human CLI messages are stamped `human` by default.
3. Ask Claude to claim `docs/change.md`, write the agreed change, and post its
   result with `squad_send`. Ask Codex to inspect `squad_goals`, claim a distinct
   verification area, and use `squad_check` to receive Claude's result. Address
   messages using the actual returned names, not assumed `claude`/`codex` pins.
4. Codex verifies the change, posts evidence, and marks the shared goal done
   using `squad_goal_done` only after the agreed check succeeds. Claude confirms
   it using `squad_goals` with `include_done: true`. Both release their claims.
5. Each calls `squad_leave` when finished. Stop the human tail with Ctrl-C.

For an agent's CLI handoff, set `SQUAD_SESSION_ID` to its non-null returned
`identity_id` on every invocation. If the agent uses an explicit persona or has
renamed itself, set `SQUAD_PERSONA` to its returned name instead. The connection's
`session_id` is a presence lease, not a resume token. Fresh installs leave
identities unpinned; existing custom pins remain explicit overrides.

## Verification and its limits

`tests/installed-parity.test.mjs` installs into a fresh scratch repository and
isolated Codex home. It launches independent MCP clients using the actual
installed `.mcp.json`, Codex `config.toml` and the `mcp.squad` entry of
`opencode.json`, compares their tool schemas, and
exercises joining the same database, distinct automatic identities, sending,
checking, claims, shared goals, live polling, CLI history/tail and identity
handoff. It also checks explicit failures for unsupported CLI/MCP operations.

These are deterministic installed-adapter/protocol tests. The opencode check is
a registration and MCP protocol test only: it starts the server from the
registered command and never runs the `opencode` binary or a live opencode
session. They do not launch Claude, Codex or opencode models or establish that a model will select the skill correctly
for every natural-language request. The walkthrough above is a manual scenario,
not a claimed model-generated transcript. Native Codex skill discovery was also
checked separately with the local Codex app server's `skills/list` against a
fresh installation.

CI runs the adapter generator in `--check` mode and the complete test suite.
Canonical procedure changes reach both installed skill bundles; generated
aliases contain only routing. The installation tests compare installed reference
bytes and shared instruction blocks, so checked-in or installed adapter drift
fails validation.

For shared node discovery, committed artifacts and bank provenance across
worktrees, follow [Durable research nodes](nodes.md).
