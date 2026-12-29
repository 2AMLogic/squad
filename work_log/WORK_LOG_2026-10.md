# Work Log Archive — 2026-10

Sections moved byte-for-byte from [WORK_LOG.md](../WORK_LOG.md) by `loom-daemon work-docs archive`.

### 2026-10-29

- **PR #201**: feat: add opt-in waker service unit and doctor waker reporting
- **Issue #175** (closed): waker 3/3: squad install --waker service unit and squad doctor reporting
- **Issue #172** (closed): Wake stopped/departed agents when directed room messages arrive (opt-in squad waker, bounded by the reentry policy)

### 2026-10-28

- **PR #206**: feat: warn and report when a room's repo lacks Claude Code setup
- **Issue #204** (closed): A room can exist without Claude Code setup, and nothing says so
- **PR #203**: chore(deps): bump @modelcontextprotocol/sdk from 1.32.1 to 1.32.2 in the npm-minor-patch group

### 2026-10-24

- **Issue #197** (closed): Older installs leave SQUAD_RUNTIME as a relative ../squad path that breaks when the target isn't a sibling

### 2026-10-23

- **PR #191**: feat: add opt-in squad waker that resumes departed personas on directed work
- **Issue #174** (closed): waker 2/3: squad waker engine with bounded wake policy and room system lines
- **PR #179**: fix: refuse squad send as implicit human under an agent harness
- **Issue #178** (closed): CLI `squad send` from an agent with no persona posts as `human`, impersonating the operator

### 2026-10-22

- **PR #176**: feat: add wake-handle registry for resuming persona sessions
- **Issue #173** (closed): waker 1/3: persona wake-handle registry (table, join hook, opt-out, argv resolution)

### 2026-10-21

- **PR #185**: Bump Repo Skills 0.24.3 -> 0.24.7
### 2026-10-20

- **PR #155**: chore(deps): bump the npm-minor-patch group across 1 directory with 4 updates
- **PR #169**: feat(cli): add squad read --unread and send unread notice
- **Issue #166** (closed): `squad send` (CLI) hides peer replies; agents miss messages when the MCP server is down
- **PR #153**: chore(deps): bump @modelcontextprotocol/sdk from 1.30.0 to 1.31.0
### 2026-10-17

- **Issue #167** (closed): Remove stale package-lock.json (squad is pnpm); document pnpm install --frozen-lockfile

### 2026-10-16

- **PR #163**: feat(codex-reentry): select native $squad join workflow when no legacy prompt exists
- **Issue #162** (closed): codex-reentry: use the native Squad join workflow when legacy prompts are absent
- **PR #159**: Bump Repo Skills 0.24.1 -> 0.24.3

### 2026-10-15

- **PR #156**: Bump Repo Skills 0.19.5 -> 0.24.1
- **Issue #122** (closed): Inbox hook identity without a pin: record a session_id → persona mapping on squad_join

### 2026-10-13

- **PR #152**: MCP server: graceful shutdown + show room holders in squad who
- **PR #148**: fix(launcher): fall back to .mcp.json when SQUAD_RUNTIME is unset
- **Issue #151** (closed): MCP server never closes the room: no shutdown on stdin EOF/SIGTERM, and no way to see which process holds .squad/squad.db
- **Issue #147** (closed): squad-mcp launcher: fall back to .mcp.json when SQUAD_RUNTIME is unset

### 2026-10-08

- **Issue #120** (closed): Agents from different workstreams post under one persona, so room attribution breaks

### 2026-10-06

- **PR #145**: feat: route replies to cross-room requests back to the asking room (#144)
- **PR #142**: Squad room is the default channel; built-in cross-session messaging is pointer/fallback (#141)
- **Issue #144** (closed): Cross-room replies: route answers to a --room send back to the sender's room
- **Issue #141** (closed): Know about Claude's built-in cross-session messaging, but keep the squad room the default when installed — so history survives for later joiners (e.g. Codex)

### 2026-10-03

- **PR #140**: feat: add squad heal and run it from install/update (#132)
- **PR #139**: who/squad_join/squad_check: list live sessions of a shared persona separately (#136)
- **PR #138**: Record posting session_id on messages (schema v10)
- **PR #137**: docs: out-of-cast agents post under own persona/room or not at all
- **PR #133**: feat: squad send --room <repo-path> (#123)
- **Issue #136** (closed): who/squad_join/squad_check: list live sessions of a shared persona separately
- **Issue #135** (closed): Record posting session_id on messages (schema bump, send, export/import)
- **Issue #134** (closed): Docs: how an agent outside a room's cast should post (own persona, own room, or not at all)
- **Issue #132** (closed): Rooms created before #111's fix never heal: ensureRoomIgnored only runs when the room is reopened
- **Issue #123** (closed): squad send --room <repo-path>: cross-repo addressing, and refuse to create a room nobody watches

### 2026-10-02

- **PR #131**: fix: sub-action --help/-h prints usage (#130)
- **PR #129**: fix: answer `squad <cmd> --help` with usage instead of running the command
- **PR #127**: fix: thread the hooks' stdin session_id into Squad construction
- **PR #125**: fix: honour a caller-supplied session id for explicit personas (#124)
- **PR #121**: feat: mid-turn inbox delivery via opt-in PostToolUse/UserPromptSubmit hook
- **Issue #130** (closed): squad goals add --help adds a goal named "--help": sub-action flags are still content
- **Issue #126** (closed): Thread hook-supplied session_id into Squad construction in inbox-hook.ts / reentry-hook.ts
- **Issue #124** (closed): Explicit-persona Squad instances mint a new presence session row per process, ignoring SQUAD_SESSION_ID
- **Issue #119** (closed): squad send --help posts "--help" to the room as human
- **Issue #118** (closed): Mid-turn inbox delivery: opt-in PostToolUse/UserPromptSubmit hook that surfaces directed messages to a busy agent

