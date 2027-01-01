# Work Log

Merged PRs and closed issues from the last 30 days when this log was initialized. Guide appends subsequent unrecorded events.

## Archives

- [2026-10](work_log/WORK_LOG_2026-10.md)
- [2026-09](work_log/WORK_LOG_2026-09.md)

## Entries

### 2026-12-31

- **PR #527**: feat(doctor): report oversized revisions squad node compact can archive
- **PR #521**: Use one stop gate for re-entry decisions
- **PR #523**: refactor(board): share the goal lookup in goalDone and goalReopen
- **PR #520**: refactor(install): share launcher receipt checks for Claude and Antigravity
- **PR #518**: Share one private Squad context factory for cards, board, diverge and reviews
- **PR #519**: Share runtime executable lookup between the supervisor and waker
- **PR #510**: feat: offload generic evidence, handoff attachments and node snapshots
- **Issue #526** (closed): Report archivable oversized compact node revisions in squad doctor --room when offload is active
- **Issue #513** (closed): Use one stop-rule implementation for re-entry
- **Issue #512** (closed): Share the goal lookup and missing-id guard in goalDone and goalReopen
- **Issue #511** (closed): Share copy-install launcher receipt checks for Claude and Antigravity
- **Issue #515** (closed): Share one private Squad context factory for cards, board, diverge and reviews
- **Issue #517** (closed): Share runtime executable lookup between the supervisor and waker
- **Issue #455** (closed): Extend artifact offload to generic evidence, handoffs and archived snapshots

### 2026-12-30

- **PR #516**: Require one completed-run hook for supervisor adapters
- **Issue #495** (closed): Use one completed-turn hook for all supervisor adapters
- **PR #509**: fix(waker): keep watermarks across quiet-gap resets and retire finished wake pids
- **Issue #508** (closed): Preserve wokenThrough and wokenReview watermarks across quiet-gap TTL resets and fix EPERM in-flight check in squad waker

### 2026-12-29

- **PR #506**: fix(agent): see agy's stderr help in the antigravity resume probe
- **PR #505**: fix(waker): honor SQUAD_<RUNTIME>_BIN and complete four-runtime Antigravity parity
- **PR #503**: Extract session identity and presence from Squad
- **Issue #504** (closed): squad agent antigravity never resumes: agy writes --help to stderr, probeHelpFlag reads only stdout
- **Issue #502** (closed): Honor SQUAD_<RUNTIME>_BIN overrides in resolveWakeCommand and complete four-runtime Antigravity parity
- **Issue #501** (closed): Extract identity, session lease and holder management from src/core.ts into src/sessions.ts

### 2026-12-28

- **PR #500**: Reuse the prune filter when counting exempt handoffs
- **PR #498**: Bump @types/node from 26.6.11 to 26.6.12 in the npm-minor-patch group
- **Issue #499** (closed): Reuse the prune filter when counting exempt handoffs
- **PR #496**: docs: record the Claude live run in supervisor.md and ROADMAP
- **Issue #494** (closed): Replace the "not yet recorded" note in supervisor.md with the recorded Claude run

### 2026-12-27

- **PR #492**: chore(deps): bump transitive hono, @hono/node-server, cross-spawn
- **Issue #491** (closed): Refresh hono, node-server and cross-spawn in the lockfile

### 2026-12-26

- **PR #489**: feat: retire unused relay cursors and skip failed Safehouse sends
- **Issue #474** (closed): Add relay commands to retire an old target or skip a refused message, so prune is not held back forever

### 2026-12-25

- **PR #488**: fix: deduplicate tagged inbound Safehouse retries
- **PR #487**: fix: stop waker --follow after the current pass on SIGINT/SIGTERM
- **PR #485**: refactor: remove test-only queryRoom and test queryRoomAt directly
- **PR #483**: refactor: extract cross-room delivery from core.ts into src/deliveries.ts
- **Issue #475** (closed): Drop repeated inbound safehouse messages by their squad.message_id, not only by Matrix event id
- **Issue #486** (closed): Use timers/promises for the waker and relay follow-loop sleep (fixes delayed waker shutdown)
- **Issue #482** (closed): Remove test-only queryRoom() and point its tests at queryRoomAt
- **Issue #476** (closed): Extract cross-room delivery from src/core.ts into its own module
- **PR #480**: refactor: merge duplicate env-var parsers into one envNumber
- **PR #478**: docs: refresh ROADMAP.md to 0.19.75 and the open tracker
- **Issue #479** (closed): Merge duplicate env-var parsers envCount and envMinutes into one envNumber
- **Issue #477** (closed): Refresh docs/ROADMAP.md: it describes 0.19.52 and lists merged work as open

### 2026-12-23

- **PR #472**: fix: reject mistyped room directories before opening the database
- **Issue #470** (closed): SQUAD_DIR is used verbatim, so a mangled value silently creates a new empty room

### 2026-12-21

- **Issue #406** (closed): tests/runtime-setup.test.mjs:116 fails on CI (not locally): doctor exits 1 because the antigravity stanza's empty args resolve to an absent release runtime

### 2026-12-20

- **PR #468**: perf: narrow node compact batches to revisions SQLite calls legacy
- **Issue #467** (closed): Skip already-compacted snapshots in node compact write batches

### 2026-12-19

- **PR #465**: refactor: classify legacy revisions in room doctor with SQLite alone
- **PR #463**: refactor: share stdout capture and JSON decoding in agent adapters
- **Issue #464** (closed): Use SQLite alone to count legacy revisions in room doctor
- **Issue #461** (closed): Share stdout capture and JSON decoding across Claude and Antigravity adapters
- **PR #460**: refactor: share kept-message counts between room doctor and prune
- **PR #458**: fix: surface inbound sync failures and keep bare tag bodies intact
- **PR #457**: feat: add content-addressed image blob put and get over Safehouse
- **Issue #459** (closed): Share retained-message count queries between room doctor and prune
- **Issue #444** (closed): Make tests/relay-cli.test.mjs hermetic against agent-harness env markers, plus two inbound-sync nits
- **Issue #454** (closed): Add content-addressed encrypted image artifact put/get over Safehouse

### 2026-12-18

- **PR #436**: feat: add inbound safehouse mailbox sync with remote_event_id dedup
- **Issue #433** (closed): [Epic #416] Phase 3: Add inbound safehouse mailbox sync with remote_event_id dedup

### 2026-12-17

- **PR #450**: test: make concurrent search backfill sharing deterministic
- **PR #447**: Bump Repo Skills 0.26.1 -> 0.29.20
- **Issue #448** (closed): test flake: concurrent search backfill can finish on one worker in Node 24 CI

### 2026-12-15

- **PR #414**: fix: reopen squad.db in stdio MCP server when replaced on disk
- **PR #445**: refactor: share the help-flag probe and wake-handle recorder across agent adapters
- **PR #441**: chore(deps-dev): bump @types/node from 26.6.6 to 26.6.11 in the npm-minor-patch group
- **Issue #413** (closed): src/mcp.ts: stdio MCP server holds stale squad.db inode when .squad/squad.db is recreated on disk
- **Issue #443** (closed): Dedupe resume-support probe and wake-handle recorder across claude/antigravity adapters

### 2026-12-14

- **PR #440**: feat: add squad prompt CLI and update shared skills and parity tests
- **PR #438**: feat: add opt-in read-only cross-room context reads
- **Issue #415** (closed): Epic: Context Recall, Prune-Exempt Handoffs, Read-Only Room Queries, and Universal Onboarding
- **Issue #439** (closed): [Epic #415] Phase 5: Add squad prompt CLI, shared skill and parity updates
- **Issue #437** (closed): [Epic #415] Phase 4: Add opt-in --context-only read-only sibling room mounts

### 2026-12-13

- **PR #434**: feat: add bounded read-only room SQL queries via squad query
- **Issue #431** (closed): [Epic #415] Phase 3: Add bounded read-only room SQL queries
- **PR #430**: fix(cli): anchor squad tail live cursor to printed history snapshot
- **PR #432**: feat: add a safehouse Unix-socket target to the room relay
- **PR #427**: feat: add prune-exempt handoff messages and join digest
- **Issue #425** (closed): test flake: installed-parity misses the first live squad tail message on Node 22
- **Issue #428** (closed): [Epic #416] Phase 2: Add an outbound safehouse Unix-socket relay
- **Issue #426** (closed): [Epic #415] Phase 2: kind "handoff" messages, prune exemption, and squad_join handoff digest
- **PR #424**: feat: add SQLite FTS5 room search CLI and MCP tool
- **PR #423**: feat(room-doctor): add storage footprint diagnostics
- **PR #422**: feat: vacuum after squad prune and report the bytes it freed
- **PR #421**: feat: add stateless neighbor-context read (squad read --around)
- **Issue #420** (closed): [Epic #416] Storage footprint & uncompacted-snapshot diagnostics in squad doctor --room
- **Issue #419** (closed): [Epic #416] Reclaim filesystem space after squad prune (VACUUM / incremental_vacuum)
- **Issue #418** (closed): [Epic #415] Stateless ±K neighbor-context read (squad read --around / squad_read_context)
- **Issue #417** (closed): [Epic #415] SQLite FTS5 index + squad search / squad_search

### 2026-12-09

- **PR #410**: ci: tag v<VERSION> on green main so linked installs can fetch it
- **Issue #409** (closed): Tag a release (v<VERSION>) for each version bump, so linked installs can fetch it

### 2026-12-08

- **PR #411**: docs(readme): add 2AM Logic Rig sibling table and update 2AMLogic links
- **PR #405**: Retention window, squad prune and /squad:prune (#404)
- **PR #407**: test: record SQUAD_RUNTIME in the Antigravity doctor fixture
- **Issue #404** (closed): Retention window + /squad:prune: expire messages, cross-room requests and stale claims older than a few days

### 2026-12-07

- **PR #403**: feat(cli): add Antigravity guard, session resume, and wait flags
- **PR #402**: feat(install): wire .agents/mcp_config.json and Antigravity doctor
- **PR #401**: docs(skill): add Antigravity CLI and Gemini collaboration guidance
- **PR #400**: feat(agent): add Antigravity wake handles and supervisor adapter
- **Issue #396** (closed): feat(cli): add Antigravity harness guard, conversation identity resume, and squad wait --until-wake/--peek
- **Issue #397** (closed): feat(install): wire workspace .agents/mcp_config.json and doctor checks for Antigravity CLI
- **Issue #399** (closed): docs(skill): add Antigravity CLI and Gemini collaboration guidance to squad skill and README
- **Issue #398** (closed): feat(agent): add Antigravity CLI wake-handle support and squad agent antigravity adapter

### 2026-12-06

- **PR #300**: feat: accept 'squad review request' as alias of 'review open'
- **Issue #295** (closed): squad review request is not a verb; point users at review open

### 2026-12-05

- **PR #392**: refactor: share one supervised launcher across codex, opencode and claude adapters
- **PR #390**: docs: refresh roadmap to main 7098e67, VERSION 0.19.52
- **PR #389**: refactor: extract goals and claims from core.ts into src/board.ts
- **PR #386**: feat: add install.sh --link consumer links, metadata and resync
- **Issue #391** (closed): Deduplicate agent adapter child-process launchers
- **Issue #388** (closed): Refresh docs/ROADMAP.md: Now items #310/#311 shipped, VERSION 0.19.52, linked install mode, opencode parity
- **Issue #387** (closed): Extract the goals and advisory-claims domain from src/core.ts into src/board.ts
- **Issue #357** (closed): Linked install mode: channels at a fixed root and consumer links
- **Issue #360** (closed): Linked install: consumer links, metadata, fail-closed wiring, resync/uninstall (L3, L5-L8)

### 2026-12-04

- **PR #362**: feat: resolve the launcher's consumer and the hooks' persona and payload at run time
- **PR #385**: docs(nodes): extend snapshot cutoff to 0.19.49, clarify join reads
- **PR #379**: fix: store node revisions by cutoff instead of embedding evidence
- **PR #381**: fix: keep Squad build artifacts during Loom deep cleans
- **PR #383**: fix(inbox): point every mid-turn notice at squad_check only
- **PR #361**: feat: add install.sh --host for immutable version trees and channel pointers
- **PR #367**: fix: skip the repo skill bundle when .agents/skills is a symlink
- **Issue #358** (closed): Linked install: consumer-independent hooks and launcher (L4)
- **Issue #384** (closed): Correct the affected versions and join behavior in the node recovery guide
- **Issue #378** (closed): node_revisions grows O(n²) and is loaded whole: 7.5 GB room DB OOMs join and the MCP server
- **Issue #380** (closed): .loom/config.json: set clean.keepBuildArtifacts so the fleet deep clean keeps squad's node_modules
- **Issue #382** (closed): Drop the invalid review command from mid-turn inbox notices
- **Issue #359** (closed): Linked install: host install, version trees and channels (L1, L2)
- **Issue #366** (closed): install.sh aborts entirely when .agents/skills is a symlink (Loom source repo); no way to skip that artifact

### 2026-12-03

- **PR #374**: fix: account for expired requests in room review diagnostics
- **PR #377**: refactor: extract research-node lifecycle into src/nodes.ts
- **PR #375**: refactor: recognize standard CLI commands from the usage table
- **Issue #372** (closed): Share the live node-review check between the steward and room doctor
- **Issue #376** (closed): Extract the research-node lifecycle domain from src/core.ts into src/nodes.ts
- **Issue #373** (closed): Reuse CLI usage keys in knownCommand

### 2026-12-02

- **PR #370**: fix: share the Codex Squad table lookup across doctor checks
- **PR #371**: fix: select Codex rollout once for wake handle and turn outcome
- **PR #365**: refactor: extract steward domain from core.ts into src/steward.ts
- **Issue #368** (closed): Use one Codex table matcher for both doctor checks
- **Issue #369** (closed): Select the Codex rollout once for the wake handle and turn outcome
- **Issue #363** (closed): Extract the steward domain from src/core.ts into its own module
- **Issue #364** (closed): install.sh --host --dry-run reports success for a link root the real run refuses

### 2026-11-29

- **PR #356**: chore: resync installed Loom surfaces

### 2026-11-25

- **PR #348**: fix: default the MCP launcher to the release install and stop recording its path
- **Issue #347** (closed): Release installs write a machine-specific absolute SQUAD_RUNTIME into tracked .mcp.json / opencode.json

### 2026-11-24

- **PR #350**: perf: load node snapshots once per read operation
- **Issue #349** (closed): Reuse node snapshots in outline rendering and steward status

### 2026-11-19

- **PR #342**: fix: adopt released instruction blocks without a receipt; make the attendance rule unconditional
- **PR #339**: docs: scope shared-state room instructions to room sessions
- **Issue #341** (closed): The #335 fix does not reach installed repos: install.sh skips the block on a fresh clone, and conventions.md / join.md still stop unattended roles
- **Issue #337** (closed): Installed references/conventions.md still states the room join as an unconditional precondition
- **PR #335**: docs: scope Squad room join to attended sessions in block and skill
- **Issue #334** (closed): Installed AGENTS.md block makes unattended Codex roles stop when no Squad runtime exists

### 2026-11-18

- **PR #332**: docs: point no-surface-change marker guidance at commit messages for the merge queue
- **PR #330**: ci: qualify test and version-check workflows for merge groups
- **Issue #331** (closed): ci: merge-group version check rejects PRs whose no-surface-change marker is only in the PR body
- **Issue #328** (closed): ci: qualify PR checks for GitHub merge queues

### 2026-11-17

- **PR #325**: docs: note squad_claims stale-hiding divergence in capabilities table
- **PR #322**: feat: hide stale claims from squad_claims by default
- **Issue #324** (closed): docs/capabilities.md: Advisory claims row no longer states the MCP/CLI divergence for squad_claims
- **Issue #321** (closed): squad_claims returns every stale claim; add a default filter

### 2026-11-16

- **PR #318**: fix: ship $schema in the repo-scoped opencode.json the installer creates
- **Issue #317** (closed): Installer: ship $schema in the repo-scoped opencode.json it creates
- **PR #316**: chore(deps-dev): Bump @types/node from 26.6.5 to 26.6.6 in the npm-minor-patch group

### 2026-11-14

- **PR #314**: refactor: extract Science Card domain from core.ts into cards.ts
- **PR #313**: test: cover opencode registration in installed-parity test
- **PR #309**: docs: roadmap as of 2026-11-13
- **Issue #311** (closed): Cover the opencode registration in the installed-parity test and capability doc
- **Issue #310** (closed): Extract the Science Card domain from src/core.ts into its own module

### 2026-11-12

- **PR #306**: Bump Repo Skills 0.25.10 -> 0.26.1

### 2026-11-10

- **PR #303**: refactor: extract divergence-round domain into src/diverge.ts
- **PR #299**: feat: add MCP launcher startup diagnostic and load-failure message
- **Issue #301** (closed): Extract the diverge domain from src/core.ts into its own module
- **Issue #296** (closed): Squad MCP server fails to connect in Claude Code while the CLI works
- **PR #298**: feat: add SQUAD_QUIET to silence send/read advisory stderr
- **PR #297**: fix: reject flags and extra args in squad claim/release
- **Issue #294** (closed): squad claim <path> -m "note" stores the note inside the claim path
- **Issue #293** (closed): squad send prints two advisory lines on every call; add a quiet mode

### 2026-11-07

- **PR #291**: test: unit-cover mcp-install parsing; skip invalid Codex arg escapes
- **Issue #290** (closed): Unit-test src/mcp-install.ts: Codex config.toml parsing, relative SQUAD_RUNTIME, missing runtime
- **PR #288**: Bump Repo Skills 0.25.7 -> 0.25.10

### 2026-11-06

- **PR #285**: docs: mark supervisor design note as implemented and update to shipped state
- **Issue #283** (closed): Bring docs/supervisor.md up to date with the shipped `squad agent` supervisor

### 2026-11-05

- **PR #278**: test: cover per-adapter SQUAD_PERSONA precedence and env restoration
- **Issue #276** (closed): agent-args tests: assert persona env precedence per adapter and env restore
- **PR #275**: test: cover shared agent arg parser and adapter wrappers
- **Issue #274** (closed): Unit-test the shared squad agent arg parser (parseAgentArgs, envCount)

### 2026-11-04

- **PR #271**: docs: point operator-facing strings at 'squad agent codex'
- **Issue #270** (closed): Point remaining codex-reentry references at squad agent codex
- **PR #269**: refactor: remove unused runCodexReentry wrapper
- **PR #267**: feat: deprecate codex-reentry on stderr and report agent adapters in doctor
- **Issue #268** (closed): Remove dead runCodexReentry wrapper in codex-reentry-driver.ts
- **Issue #239** (closed): docs: migration, deprecation note and doctor reporting for squad agent
- **PR #264**: refactor: extract review-request domain from core.ts into reviews.ts
- **PR #263**: refactor: share one agent arg parser across codex, opencode and claude adapters
- **Issue #261** (closed): Dedupe agent adapter arg parsers: opencode copies the Codex parser
- **Issue #238** (closed): feat: squad agent opencode adapter
- **Issue #236** (closed): feat: squad agent claude adapter for headless claude -p / --resume
- **Issue #193** (closed): Extract the reviews domain from src/core.ts into its own module
- **PR #259**: feat: add Claude adapter for squad agent claude
- **PR #258**: feat: add opencode adapter behind squad agent
- **Issue #55** (closed): Epic: research rooms need a merge point — 'banked' as integration, a steward role, node-level review, cards as state (lessons from the Erdős-85 room)
- **Issue #128** (closed): Remove dead find_repo_root/REPO_ROOT from loom-attach.sh and loom-send.sh
- **PR #256**: test: cover missing-binary 'not woken' line and backoff failure in runAgent
- **PR #244**: feat: add AgentAdapter seam and squad agent <runtime> with Codex adapter
- **Issue #245** (closed): Add automated test for 'not woken: <persona> -- <bin> not found' room line
- **Issue #234** (closed): feat: squad agent <runtime> supervisor entry point with Codex adapter
- **PR #254**: fix: record release commit via COMMIT file instead of unknown
- **PR #252**: fix: adopt receipt-less v0.1.0 installs by historical artifact hash
- **Issue #249** (closed): Release installs record commit "unknown" in install-metadata.json
- **Issue #248** (closed): Installer cannot adopt a receipt-less v0.1.0 install even when files are byte-identical to that release
- **PR #250**: fix: chmod install.sh and uninstall.sh in release-install
- **Issue #247** (closed): release-install.sh: packed release's install.sh loses its exec bit, so the printed install command fails

### 2026-11-03

- **PR #243**: feat: accept opencode as a wake-handle runtime
- **PR #242**: refactor: share preLaunchStop, quiet-gap reset and persona state/lock helpers
- **PR #241**: feat: install opencode as a third runtime
- **PR #240**: docs: add cross-runtime supervisor design note
- **PR #237**: feat: add squad join --as to mint a shell agent identity
- **PR #231**: fix: point resume prompts at squad wait across Codex, Claude hook and waker
- **PR #221**: chore(deps): bump transitive fast-uri to 3.1.9
- **PR #220**: chore: resync Repo Skills to v0.25.4 and Loom to v0.19.1260
- **Issue #235** (closed): refactor: consolidate shared re-entry policy and state in reentry.ts
- **Issue #233** (closed): feat: add opencode to wake handles
- **Issue #232** (closed): refactor: consolidate shared re-entry policy and state in reentry.ts
- **Issue #230** (closed): One cross-runtime agent supervisor (Claude Code, Codex, opencode) replacing the separate re-entry hook, codex-reentry and waker
- **Issue #229** (closed): CLI squad join --as <runtime>-<model>: unique identity and catch-up for shell-only agents
- **Issue #228** (closed): Resume agents into /squad:wait: Codex re-entry, the Claude Stop hook and the waker still resume the old squad_check loop
- **Issue #227** (closed): Support opencode as an installed runtime (squad MCP server, squad-* commands, AGENTS.md)
- **PR #225**: chore(deps): bump the github-actions group with 2 updates
- **PR #224**: feat: squad wait + /squad:wait move the room loop into code (#222)
- **PR #223**: chore(deps): align dependabot.yml with org policy (add GitHub Actions, 14-day cooldown)
- **PR #219**: docs: list outline, steward, and room-doctor tools in README MCP table
- **Issue #222** (closed): Move the room loop into code: squad wait (exponential backoff + next-action) and a /squad:wait workflow
- **Issue #218** (closed): Verify release-install.sh swap_link (mv -fh) on real macOS/BSD

### 2026-11-02

- **PR #217**: fix: use BSD-compatible mv flag for release symlink swap
- **Issue #195** (closed): release-install.sh uses GNU-only 'mv -T', likely fails on macOS
- **Issue #92** (closed): Champion: Merge-Risk Hold Digest
- **Issue #58** (closed): Champion: Merge-Risk Hold Digest
- **PR #170**: feat: run squad MCP from an installed release and check it in doctor
- **Issue #168** (closed): Run agents' squad MCP from an installed release, not the dev clone (cleanups/edits break every agent)

### 2026-11-01

- **PR #213**: Bump Repo Skills 0.24.7 -> 0.25.1

