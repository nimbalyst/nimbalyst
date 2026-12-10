# What a user Stop covers, by event order (#1744)

A user Stop (desktop button, paired phone, or the Claude Code CLI terminal Stop) ends the running turn and the session's queued prompts and scheduled wakeups. A Stop is an interval: it begins with `beginSessionStop` before its first await and ends in a `finally` after its sweep, wakeup cancellation and abort or interrupt. See `sessionStopGeneration.ts`.

The three dispatch paths are the SDK queue dispatcher (`queuedPromptDispatcher.ts`, then `MessageStreamingHandler.handle()`), the CLI queue flush (`claudeCliQueueFlush.ts`, then `claudeCliSubmit.ts`), and the wakeup scheduler and executor (`SessionWakeupScheduler.fire()`, `sessionWakeupExecutor.ts`).

"The sweep" is the Stop's pending-prompt sweep: `sweepExecutingForSession` then `stopAllPendingForSession` on the desktop Stop, `stopAllPendingForSession` alone on the CLI Stop. Wakeup cancellation runs after it.

| Path | Work begun | Prompt or wakeup row | Sent |
| --- | --- | --- | --- |
| SDK queue | before Stop (claimed, awaiting session start) | `stopped`: the sweep rolls the undelivered claim back and stops it; the dispatch also marks its own claim stopped | nothing |
| SDK queue | during Stop, before the sweep | `stopped` by the sweep; the dispatch declines to claim while a Stop runs | nothing |
| SDK queue | during Stop, after the sweep (prompt queued then) | pending until the Stop ends, then claimed and `completed` by the re-run the declined dispatch registered | after Stop ends |
| SDK queue | after Stop ended | `completed` | yes |
| CLI queue | before Stop (claimed, awaiting submission preparation) | `stopped` by the flush itself (the CLI Stop does not sweep claimed rows) | nothing written to the PTY |
| CLI queue | during Stop, before the sweep | `stopped` by the sweep; the flush declines to claim while a Stop runs | nothing |
| CLI queue | during Stop, after the sweep (prompt queued then) | pending until the Stop ends, then flushed and `completed` | after Stop ends |
| CLI queue | after Stop ended | `completed` | yes |
| Wakeup | before Stop (row `firing`, executor awaiting) | `cancelled` via `cancelFiring`; a prompt it queued across the Stop is marked stopped | nothing queued to run, no drive |
| Wakeup | during Stop, before the sweep (comes due) | `cancelled` by `fire()` itself | nothing |
| Wakeup | during Stop, after the sweep, before wakeup cancellation (comes due) | `cancelled` by `fire()` itself | nothing |
| Wakeup | after Stop ended (new wakeup) | `fired` | yes |

Each row is a case in `ipc/__tests__/registerTurnControlHandlers.stop.test.ts` ("%s, work begun %s"), run against the real SQLite queue and wakeup stores.

Rules that keep the table true:

- Each path checks `isSessionStopping` and reads `sessionStopGeneration` at one synchronous point, just before it claims or marks a wakeup `firing`. After that, `stoppedSince(capture)` before every send, PTY write or enqueue is the whole check.
- A path that claimed and then finds a Stop covered it marks its own rows stopped (`QUEUED_PROMPT_STOPPED_MESSAGE`) and announces them, because its claim can land after the Stop's sweep.
- A path that declined because a Stop was running registers a re-run with `runWhenSessionStopEnds`; it runs once the last overlapping Stop ends. Wakeups are not re-run: one that came due during a Stop is cancelled.
- Every Stop entry point ends its interval in `finally`, so a Stop that throws part-way leaves the session able to dispatch.
