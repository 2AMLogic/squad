# Supervisor design: one re-entry policy, four runtimes

Status: implemented (umbrella #230, closed). This began as a design note with no
runtime code changes; the child issues listed at the end have all shipped
(CHANGELOG 0.19.26-0.19.34). The decisions and their reasoning are kept as
written. Where the shipped code differs from the original wording, the text
says so. A live Claude fresh launch and resume completed on 2026-12-06
([#265 comment](https://github.com/2AMLogic/squad/issues/265#issuecomment-7453635844),
recorded under "Recorded live run" below). Live verification of the opencode
adapter is still open on #265.

Antigravity CLI (`agy`) was added as a fourth runtime after those child issues
(#396-#399). It has its own entry under "Per-runtime contract"; its adapter is
shim-tested and not live-verified. The problem statement below is the original
three-runtime one.

Facts below were originally measured against `main` @ `bde6f58` on 2026-11-03
(kept as history; the "where it lives now" notes were checked against `main`
@ `ec131f7` on 2026-11-06).

## Problem

An agent that ends its turn goes quiet: the process stays up (or exits) and
nothing restarts it until a human re-invokes it (#222, #60). Three mechanisms
exist today, each with its own wiring, and a third runtime (opencode, #227) is
coming (since shipped, #227):

| Piece | Runtime | Mechanism | Code |
|---|---|---|---|
| Stop hook | Claude Code | Blocks the stop inside the live session | `src/reentry-hook.ts`, `hooks/squad-reentry.sh` (`install.sh --reentry`) |
| `squad codex-reentry` | Codex | Foreground wrapper loop around `codex exec` / `codex exec resume` | `src/codex-reentry.ts`, `src/codex-reentry-driver.ts` |
| `squad waker` | Codex, Claude | Resumes a persona with **no live session** when it has directed work | `src/waker.ts`, `src/waker-unit.ts`, `src/wake-handles.ts` (`install.sh --waker`) |

All three call `decide()` in `src/reentry.ts`, so the policy is mostly
shared. What is not shared is launch/resume/detect-turn-end, which differs per
runtime by necessity.

## Per-runtime contract

Every command below is either marked **verified** (what was run, and against
what) or **unverified**. "Verified (help)" means the flags were confirmed in the
installed CLI's `--help`; it does **not** mean a model turn was run. The first
live `claude -p` attempt (2026-11-03, on the dispatch host that wrote this note)
returned `terminal_reason: api_error` with zero usage (no usable credentials
there), and a `codex exec` was not attempted for the same reason, so no
end-to-end turn was claimed for either at the time. The Claude re-run on a host
with credentials has since completed; see "Recorded live run" under Claude Code.

> **#236 status:** `squad agent claude` is implemented (`src/claude-reentry-driver.ts`,
> CHANGELOG 0.19.32) and unit tested against a fake `claude` shim. The live
> `claude -p` / `--resume` run is **recorded**: a fresh launch and a resume both
> completed on 2026-12-06, posted on
> [#265](https://github.com/2AMLogic/squad/issues/265#issuecomment-7453635844)
> and summarised under "Recorded live run" below.

### Claude Code

- CLI: `claude 2.1.317 (Claude Code)` (`claude --version`).
- Non-interactive launch: `claude -p "<prompt>" [--output-format json]`.
  Verified (help): `-p, --print` "Print response and exit"; `--output-format`
  "only works with --print". `--session-id <uuid>` pins the id up front.
- Resume: `claude --resume <session-id> -p "<prompt>"`. Verified (help):
  `-r, --resume [value]` "Resume a conversation by session ID". This is exactly
  what `resolveWakeCommand` builds today (`src/wake-handles.ts`).
- Turn end signal: the `Stop` hook payload (`session_id`, `cwd`,
  `stop_hook_active`); under `-p`, the process exit.
- Wake-handle shape: `{persona, runtime:"claude", session_ref:<session_id>, cwd,
  host, no_wake, updated_at}`. Recorded by the Stop hook from the real payload
  `session_id` only, never a guess.
- Recorded live run (2026-12-06, squad 0.19.44, Claude Code 2.1.337; the full
  transcript is the
  [#265 comment](https://github.com/2AMLogic/squad/issues/265#issuecomment-7453635844)).
  Run through `squad agent claude` in an isolated scratch room:
  - Fresh launch: `squad agent claude --persona <persona> --prompt "<prompt>"
    -- --model haiku`, which runs `claude -p "<prompt>" --output-format json
    --model haiku`. Exited 0; session log `task_complete`.
  - Resume: an @-mention in the room triggered the re-entry, which runs
    `claude --resume <session-id> -p "<prompt>" --output-format json
    --model haiku`. Exited 0; session log `task_complete`.
  - Both JSON results had `is_error: false` and the same `session_id`, and the
    wake handle row recorded that id. The adapter adds `--output-format json`
    on both paths (`buildClaudeArgs`), and the field names match
    `parseClaudeResult`, so no driver fix was needed.

### Codex

- CLI: `codex-cli 0.166.0` (`codex --version`).
- Non-interactive launch: `codex exec [OPTIONS] [PROMPT]`. Verified (help).
  `exec` exits at end of turn, which is what makes a wrapper loop possible.
- Resume: `codex exec resume [SESSION_ID] [PROMPT]`, or `codex exec resume --last
  [PROMPT]`. Verified (help): "Resume a previous session by id or pick the most
  recent with --last"; `--json`, `--skip-git-repo-check` are accepted.
- Turn end signal: process exit; outcome classified from the rollout tail
  (`task_complete` / `error` / `unknown` / `missing`) in `~/.codex/sessions/`.
- Wake-handle shape: `{runtime:"codex", session_ref:<rollout uuid>}`, derived
  with `codexSessionFromRollout`.

### opencode

- Resume argv, verified against `opencode run --help` (opencode 1.18.31,
  2026-11-03): `opencode run --session <id> "<prompt>"` (`-s, --session  session
  id to continue`). `-c, --continue` resumes the *last* session, which is
  ambiguous with several personas, so the waker does not use it. Not exercised
  against a live session. Turn end signal: process exit of `opencode run`.
- Adapter (`src/opencode-agent.ts`, #238): `squad agent opencode` launches
  `opencode run [extra...] "<prompt>"`. **All of this is unverified (live):** no
  host with opencode installed (and credentials) was available when the adapter
  was written, so neither the fresh-launch argv nor the resume argv has been run
  against a real session. The 2026-12-06 attempt posted on
  [#265](https://github.com/2AMLogic/squad/issues/265#issuecomment-7453635844)
  (opencode 2.4.4) stopped at a provider quota limit before any model turn
  finished, so no completed model turn is recorded. Live verification is tracked
  on #265; replace this note with the version and date of a completed turn.
- Session id source: **still unknown, left unverified** (CLI output vs. its
  session store was not inspected, for the reason above). Consequently the
  adapter records no wake handle (never a guess) and reports `supportsResume`
  false, so each supervised re-entry is a fresh `opencode run`. Once a source is
  verified (#265), record the session id in `classifyRun` and enable resume
  (`buildOpencodeArgs({mode:"resume", sessionId})` already builds the argv).
- Wake-handle shape: same row, `runtime:"opencode"`, `session_ref` the opencode
  session id. `resolveWakeCommand` returns
  `["opencode","run","--session",ref,prompt]`. The `wake_handles.runtime` CHECK
  is rebuilt on open for rooms created before opencode was allowed.

### Antigravity CLI

**Status: shim-tested, not live-verified.** The adapter
(`src/antigravity-agent.ts`, #398) is tested against a fake `agy`
(`tests/antigravity-agent.test.mjs`). No model turn has been run through it.

- CLI: `agy` 1.5.18 (`agy --version`). Verified (help): `--conversation`
  "Resume a previous conversation by ID"; `-p` "Short alias for --print";
  `--output-format` "Output format for print mode (text, json, stream-json)".
- Non-interactive launch: `agy -p "<prompt>" --output-format json [extra...]`.
- Resume: `agy --conversation <id> -p "<prompt>" --output-format json
  [extra...]`, with the id read from an earlier run. With no id recorded it
  launches fresh rather than guessing a conversation.
- Resume probe: `squad agent antigravity` resumes only if `agy --help` exits 0
  and lists `--conversation` on stdout or stderr (`agy` 1.5.18 uses stderr).
  The waker does not probe.
- Turn end signal: process exit, then the JSON envelope on stdout (the whole
  output, else its last non-empty line). `status: "SUCCESS"` is a completed
  turn. `status: "ERROR"`, `is_error: true` or a non-empty `error` is a failed
  one. Any other object is `unknown`, and output that is not a JSON object is
  `missing`. This envelope is what the adapter expects
  (`parseAntigravityResult`); it has not been checked against real `agy` output.
- Wake-handle shape: `{runtime:"antigravity", session_ref:<conversation_id>}`,
  recorded only from the envelope's `conversation_id`. The waker runs
  `agy --conversation <id> -p "<prompt>"`.

### Runtime binary overrides

`squad agent <runtime>`, `squad doctor` and the waker take each runtime's binary
from `SQUAD_CODEX_BIN`, `SQUAD_CLAUDE_BIN`, `SQUAD_OPENCODE_BIN` or
`SQUAD_ANTIGRAVITY_BIN`, falling back to `codex`, `claude`, `opencode` or `agy`
when the variable is unset or empty. The waker reads them from its own
environment. The service unit written by `./install.sh --waker` sets only
`SQUAD_DIR`, so a variable exported in your shell does not necessarily reach
it. The waker launches in the wake handle's `cwd`, so give an absolute path or
a name on `PATH`.

### Edge cases

- **Runtime binary missing from PATH.** The adapter's launch step must fail
  closed with a room system line (`not woken: <persona> -- <bin> not found`)
  and count as a failure for backoff, as `waker.ts` already does for a failed
  spawn. It must not loop at the minimum interval. As shipped, the waker's line
  reads `not woken: <persona> -- wake failed: <error message>`.
- **Persona with no usable wake handle** (none recorded, `no_wake`, other
  host, empty ref). Already handled in `wakeOnce`: skip, post the reason once.
  Unchanged. A persona started *by* the supervisor does not need a handle to
  start; it only needs one to be woken after the supervisor is gone.

## Decisions

### 1. One entry point, runtime adapters behind it

`squad agent <runtime>` is the single supervisor entry point (#234, 0.19.30). Each
runtime adapter builds launch and resume argv. After the child exits, the supervisor
calls `classifyRun(persona, startedAtMs)` once. The adapter returns the run's outcome
and records a wake handle when that same run supplies a usable session id.
The loop (wait for turn end,
consult policy, relaunch, announce stop) is runtime-independent and is
`supervise()` in `src/codex-reentry.ts`, which takes all I/O through
`SuperviseDeps`. As shipped, the adapter interface is `AgentAdapter` in
`src/agent.ts`, with Codex, Claude, opencode and Antigravity registered in `ADAPTERS`. Rejected: a new policy engine; it would duplicate
`reentry.ts`.

### 2. Claude Stop hook: keep, as the in-place keep-alive adapter

Keep it. It is the only mechanism that continues the *same live session*
without a process spawn, and it needs no wrapper in front of the operator's
terminal. `squad agent claude` is for the case the hook cannot cover (headless
`claude -p` runs, where there is no interactive Stop to block). It is additive,
not a replacement. Reason it cannot be replaced by the waker: the waker only acts
when there is *no* live session.

### 3. The single shared policy is `src/reentry.ts`

TTL, attempt cap, backoff, operator stop and directed-work reset stay exactly
as `decide()` defines them (precedence: operator stop, stored stop reason, TTL,
attempt cap, failure delay, directed work, claim/idle windows). No new knobs.
Three things used to live outside it; they moved in with #232 (0.19.26):

| Was | Now lives in | Why |
|---|---|---|
| `preLaunchStop()` in `codex-reentry.ts` (re-implemented operator-stop → TTL → cap precedence before the first launch) | `preLaunchStop` in `src/reentry.ts`, the pure pre-launch gate | Two copies of the same precedence can drift. |
| Quiet-gap arm-cycle reset in `wakeOnce` ("a quiet gap as long as the TTL starts a new arm cycle") | `resetOnQuietGap` in `src/reentry.ts` (proposed under the name `rearmIfQuiet`) | The Stop hook and Codex loop had no equivalent, so TTL meant different things per adapter. |
| State load/save and the persona lock (`loadWakerState`, `saveWakerState`, `withPersonaLock` in `waker.ts`; separate state helpers in the hook and Codex driver) | `loadState`, `saveState`, `withPersonaLock` in `src/reentry-state.ts` | One on-disk shape per persona, one lock. |

Stays adapter-specific: `hasLiveSession` and directed-work observation
(`waker.ts`), rollout classification (`codex-reentry.ts`), `minRunIntervalMs`
(a spawn-only guard).

### 4. Identity

The supervisor does not invent personas. It passes the persona it was given to
the child through `SQUAD_PERSONA` (as `waker.ts` does) and relies on
`squad join --as <runtime>-<model>` (#229) for unique identity and catch-up of
shell-only agents. The original plan was for `squad agent <runtime>` to default
`--persona` to that same `<runtime>-<model>` form. **As shipped, it does not:**
the default is `SQUAD_PERSONA`, else the runtime name (`src/agent-args.ts`
`parseAgentArgs`), and `--persona` still overrides. CHANGELOG 0.19.30 records
why: the `<runtime>-<model>` default would rename the per-persona state files
the `codex-reentry` alias reads. The resume prompt moved from the old
`squad_check` loop wording to the `/squad:wait` wording (#228;
`WAIT_RESUME_INSTRUCTION` in `src/reentry.ts`).

### 5. Migration of existing installs

Nothing breaks and nothing needs re-running. Shipped status is noted per item:

- `install.sh --reentry`: hook file and `.claude/settings.json` entry unchanged.
- `install.sh --waker`: unit unchanged; it keeps running `squad waker --follow`.
- `squad codex-reentry` becomes an alias of `squad agent codex` (same flags),
  with a one-line deprecation note on stderr after one release. Alias: 0.19.30
  (#234). Deprecation note: 0.19.33 (#239). Operator-facing strings repointed at
  `squad agent codex`: 0.19.34 (#270).
- State: `.squad/reentry/<persona>.json` and `.squad/waker/<persona>.json` stay
  readable. The consolidation in decision 3 (0.19.26) reads both and writes the
  shared shape; `SQUAD_REENTRY_TTL_MINUTES` / `SQUAD_REENTRY_MAX_ATTEMPTS` and the
  stop files (`.squad/reentry-stop`, `.squad/reentry/<persona>.stop`) keep their
  names.
- `wake_handles` table: unchanged columns; only the allowed `runtime` values
  grew (`opencode`, 0.19.27, #233). It sits outside `ROOM_TABLES`, so `SCHEMA_VERSION` does not move.

### 6. Verdict per existing piece

| Piece | Verdict |
|---|---|
| Claude Stop hook (`reentry-hook.ts`) | **Keep as adapter.** In-place keep-alive; policy via `decide()`. Shared state helpers adopted (0.19.26). |
| `codex-reentry` | **Keep as adapter**, now `squad agent codex` (0.19.30); its loop is the generic supervisor loop. Old name stays as a deprecated alias (note: 0.19.33). |
| Waker (`waker.ts`) | **Keep as adapter** for the "no live session" case. Runtime-generic through `resolveWakeCommand` (opencode added in 0.19.27, Antigravity in #398). Not retired: nothing else wakes a persona with no process. |

## Child issues

Filed under #230; all closed and shipped.

1. #232 Consolidate shared re-entry policy and state (decision 3): merged, 0.19.26.
2. #233 Add `opencode` to wake handles (`WakeRuntime`, `resolveWakeCommand`,
   `wake-handle set`): merged, 0.19.27.
3. #234 Extract the runtime adapter interface and add `squad agent <runtime>` with
   Codex as the first adapter, `codex-reentry` as alias: merged, 0.19.30.
4. #236 Claude adapter for `squad agent claude` (headless `claude -p` / `--resume`):
   merged, 0.19.32. Live verification recorded 2026-12-06: a fresh launch and
   a resume both exited 0 (#265; "Recorded live run" under Claude Code).
5. #238 opencode adapter for `squad agent opencode`: merged, 0.19.31. The
   commands marked unverified above are still unverified (live); tracked on #265.
6. #239 Migration and `squad doctor`/README updates (alias deprecation note, doctor
   reports adapter state): merged, 0.19.33.

Related and closed: #227 (opencode runtime), #228 (`/squad:wait` resume
wording), #229 (`squad join --as`), #270 (operator strings, 0.19.34).
