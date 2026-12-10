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
| SDK queue | Stop inside `handle()` before the message is recorded (attachment decryption, session load, external-session claim, file watcher start) | `stopped`: `handle()` returns `stopped: true` and the dispatcher marks and lists it stopped instead of completing it | nothing |
| SDK queue | Stop inside `handle()` after the message is recorded, before the provider starts | the state Stop's delivery-aware sweep gave it; turn setup is cancelled (`TurnSetupCancelledError`) and the dispatcher leaves the row alone | the message is in the transcript; the provider never runs |
| CLI queue | before Stop (claimed, awaiting submission preparation) | `stopped` by the flush itself (the CLI Stop does not sweep claimed rows) | nothing written to the PTY |
| CLI queue | during Stop, before the sweep | `stopped` by the sweep; the flush declines to claim while a Stop runs | nothing |
| CLI queue | during Stop, after the sweep (prompt queued then) | pending until the Stop ends, then flushed and `completed` by the retry the declined flush registered (only into an idle CLI) | after Stop ends |
| CLI queue | a flush in flight (awaiting submission preparation) when Stop began, and a prompt queued after Stop | old: `stopped` by the in-flight flush; new: its flush meets the in-flight guard and is recorded, and the in-flight flush, ending without typing, runs it (only into an idle CLI): `completed`, typed once | the new prompt, after Stop ends |
| CLI queue | Stop between PTY writes (plain paste and Enter; slash or `#` trigger, remainder, trailing space, Enter) | `stopped` | no further bytes of the prompt; one Ctrl-C (`CLEAR_TYPED_INPUT`) clears what was typed so no later Enter submits it |
| CLI queue | after Stop ended | `completed` | yes |
| Wakeup | before Stop (row `firing`, executor awaiting) | `cancelled` via `cancelFiring`; a prompt it queued across the Stop is marked stopped | nothing queued to run, no drive |
| Wakeup | during Stop, before the sweep (comes due) | `cancelled` by `fire()` itself | nothing |
| Wakeup | during Stop, after the sweep, before wakeup cancellation (comes due) | `cancelled` by `fire()` itself | nothing |
| Wakeup | after Stop ended (new wakeup) | `fired` | yes |
| Wakeup | comes due with its workspace window closed, and Stop cancels it before it is recorded waiting | `cancelled`: `markWaitingForWorkspace` only moves a row that can still fire | nothing, also when the workspace opens later |

Where each row is tested, all against the real SQLite queue and wakeup stores unless noted:

- The four-phase rows for each path: `ipc/__tests__/registerTurnControlHandlers.stop.test.ts`, "%s, work begun %s".
- The overlapping CLI flush and Stop between PTY writes: the same file, "cli queue, %s", through the production flush singleton (in-flight guard, retry wiring) and the real submit composer with its real write delay.
- Stop between PTY writes for the plain, slash and `#` forms under fake timers: `__tests__/claudeCliSubmit.test.ts`.
- Stop inside `handle()`: `__tests__/MessageStreamingHandler.externalOwnership.test.ts`, "Stop at %s", the real `handle()` behind the real dispatcher with an in-memory queue store.
- The closed-workspace wakeup: the stop test file, "wakeup with its workspace closed".

Rules that keep the table true:

- Each path checks `isSessionStopping` and reads `sessionStopGeneration` at one synchronous point, just before it claims or marks a wakeup `firing`. After that, `stoppedSince(capture)` before every send, every PTY write and every enqueue is the whole check.
- A path that declines to send tells its caller: `handle()` returns `stopped: true`, the CLI submit returns `stopped: true`, the executor returns `stopped: true`. The caller marks the row stopped, never completed.
- A path that claimed and then finds a Stop covered it marks its own rows stopped (`QUEUED_PROMPT_STOPPED_MESSAGE`) and announces them, because its claim can land after the Stop's sweep.
- A path that declined because a Stop was running registers a re-run with `runWhenSessionStopEnds`; it runs once the last overlapping Stop ends. Wakeups are not re-run: one that came due during a Stop is cancelled.
- Every Stop entry point ends its interval in `finally`, so a Stop that throws part-way leaves the session able to dispatch.

## Boundaries walked (claim to last byte)

Each `await`, timer and guard between a claim and the last byte sent, and what a Stop beginning or ending there does.

SDK queue (`tryClaimAndDispatchNextQueuedPrompt`, `dispatchClaimedQueuedPrompt`, `handle()`):

1. `listPending`: resumes into the Stop check; during a Stop it declines and registers a re-run. After a Stop ended, the rows it listed were stopped and `claim` returns null.
2. `claim` of the head and of each coalesced row, then `resolveSessionTitle`: a Stop that began (or began and ended) here changes the count, and the dispatch marks what it claimed stopped.
3. `startSession`: Stop drops the guard lease and sweeps; the pre-send check in the `setImmediate` marks the rows stopped.
4. The `setImmediate` itself: checked on entry.
5. In `handle()`: attachment decryption (import and decrypt), `loadSession`, `claimExternalSessionForLocalExecution` (imported sessions), `hooklessWatcher.ensureForSession` (agent providers). The check before `addMessage` returns `stopped: true`.
6. `addMessage` and the awaits up to `beginTurnSetup` (title update): the check after `beginTurnSetup` cancels setup; each setup stage throws `TurnSetupCancelledError`; the dispatcher's catch leaves the row to the sweep.
7. Provider stream: an ordinary abort of a sent turn.
8. `complete`, then the `finally`: `continueQueuedPromptChain` goes back through step 1.

CLI queue (`flushNextClaudeCliQueuedPromptForSession`, `flushNextClaudeCliQueuedPrompt`, `submitClaudeCliPromptProduction`, `submitClaudeCliPrompt`):

1. The in-flight guard: a flush that meets it is recorded and run by the in-flight flush if that one ends without typing.
2. `listPending`, then `isEligible` (held reports): the Stop check follows both; during a Stop the flush declines and registers a retry.
3. `claim`: checked after; marks the row stopped.
4. The second `isEligible`, `notifyClaimed`: a Stop here is caught by the submit's first check; if the recipient also became ineligible, the claim is marked stopped instead of released to pending.
5. `claimExternalSessionForLocalExecution`, `snapshotQuestionsToSupersede`: caught by the submit's first check, before any byte.
6. Each write delay (`ptyWriteDelay`, 25 ms to 1 s) between the paste or trigger character, the remainder, the trailing space and Enter: checked before every write; if any byte was typed, one Ctrl-C clears it.
7. After Enter (`logUserPrompt`, analytics, question supersede): the prompt was sent.
8. `fail`/`complete`, then the `finally`: a recorded request runs; the retry after a Stop and that run type only into an idle CLI.

Wakeups (`onTimerFired`, `fire()`, `sessionWakeupExecutor`):

1. `store.get` in `onTimerFired`: a Stop that cancelled the row here is respected by `markFiring` (active rows only) and by `markWaitingForWorkspace` (rows that can still fire only).
2. `fire()`: the Stop check comes before the window check; during a Stop the row is cancelled.
3. `markWaitingForWorkspace` (window closed): guarded as above.
4. `markFiring`: a Stop from here changes the count; Stop's own cancellation skips `firing` rows, so the executor and `fire()` check it.
5. Executor: before `queueWakeupPrompt`, after it (the queued row is marked stopped), then `drive`, which goes through the SDK or CLI path above.
6. After the executor: `result.stopped` or the count changed: `cancelFiring`; otherwise `markFired`, `markWaitingForWorkspace` or `markFailed`.

