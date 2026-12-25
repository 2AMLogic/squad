---
description: Prune the squad room — drop messages older than the retention window (keeping handoffs by default), expired cross-room requests and stale claims, keeping live state
---

Trim what has aged out of the squad room while the conversation carries on. Unlike [clear.md](clear.md), pruning is safe during a live session: it keeps `kind: "handoff"` messages by default (pass `--include-handoffs` only when the user explicitly wants aged handoffs dropped too) and never touches open goals, live claims, open reviews, Science Cards, research nodes, integration state or anyone's read cursor. The dry run is the only confirmation it needs.

The window is `SQUAD_RETENTION_DAYS` (default 3 days). If the user named an age ("older than a week"), pass it as `--older-than` (`7d`, `36h`, `2w`).

If old messages are held for relay, `squad doctor --room` names the targets and `squad relay status` marks every cursor at the prune floor. Report these to the user. Never change relay state as part of pruning. An operator can use `squad relay forget <target>` to retire an unconfigured cursor after stopping other shippers, or `squad relay skip <target> --message <id>` to advance past one failed Safehouse send that is still next. A skip can leave an archive gap and posts a system notice. Both commands refuse live leases.

1. Run `squad prune --dry-run` (add `--older-than <duration>` or `--include-handoffs` if the user asked for them). Show the user its counts: messages, expired cross-room requests (unanswered requests from other rooms; they expire silently and the asking room is sent no reply), delivered-reply records and stale claims, and under `kept:` the live state that stays — kept handoffs, open goals, claims, open reviews, cross-room requests still inside the window. Old messages kept because a cross-room reply is still being delivered, or because a relay has not shipped them yet, are listed there too.
2. If every count is zero, say there is nothing to prune and stop.
3. Run `squad prune` with the same flags.
4. Post one summary line to the room with `squad_send` (or `squad send`), e.g. `pruned 1234 messages, 99 expired cross-room requests and 12 stale claims older than 3d; handoffs, goals, live claims and reviews unchanged`. One line only; do not list what was dropped.
