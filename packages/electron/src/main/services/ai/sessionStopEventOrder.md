# What a user Stop covers, by event order (#1744)

A user Stop (desktop button, paired phone, or the Claude Code CLI terminal Stop) ends the running turn and the session's queued prompts and scheduled wakeups. A Stop is an interval: it begins with `beginSessionStop` before its first await and ends in a `finally` after its sweep, wakeup cancellation and abort or interrupt. See `sessionStopGeneration.ts`.

The three dispatch paths are the SDK queue dispatcher (`queuedPromptDispatcher.ts`, then `MessageStreamingHandler.handle()`), the CLI queue flush (`claudeCliQueueFlushSingleton.ts`, `claudeCliQueueFlush.ts`, then `claudeCliSubmit.ts`), and the wakeup scheduler and executor (`SessionWakeupScheduler.fire()`, `sessionWakeupExecutor.ts`).

"The sweep" is the Stop's pending-prompt sweep: `sweepExecutingForSession` then `stopAllPendingForSession` on the desktop Stop, `stopAllPendingForSession` alone on the CLI Stop. Wakeup cancellation runs after it.

## The rules

- **Claim or fire.** Each path checks `isSessionStopping` and reads `sessionStopGeneration` at one synchronous point, just before it claims or marks a wakeup `firing`. During a Stop it declines: the dispatch and the CLI flush register a re-run for when the Stop ends (`runWhenSessionStopEnds`); a due wakeup is cancelled.
- **SDK send.** The guarantee is one synchronous check immediately before `provider.sendMessage`, with no await between the check and the call. Whatever awaits come before it, now or later, a Stop that began since the claim (or, for a direct send, since `handle()` started) throws `TurnSetupCancelledError` there and the provider is never called. The earlier checks in `handle()` only save work. A queued prompt not sent because of a Stop ends `stopped` and is listed under the queue: `handle()` returns `stopped: true` (before recording the message, or when provider initialization failed during a Stop) or throws `TurnSetupCancelledError` (setup cancelled, or the check before the provider call), and the dispatcher marks the rows stopped instead of completed. A prompt that reached the provider ends `completed`, or keeps the state Stop's sweep gave its aborted turn.
- **CLI typing is one unit.** The flush decides once, synchronously and immediately before the first byte of a prompt, with no await between that decision and the byte: a Stop covers the prompt (write nothing, row `stopped`), or the CLI is not idle (write nothing, row back to `pending`), or go. Once the first byte is written, the rest and Enter are written as before and the row is recorded as sent. In plain words: a Stop that lands while a prompt is being typed lets that prompt be submitted, and then interrupts it.
- **The interrupt after a typed prompt.** Both CLI Stops wait for a prompt being typed to reach its Enter (`claudeCliTypingSettled`). The desktop Stop's escalating interrupt is told whether we wrote Enter during the Stop or up to 3 s before it. If so, it writes nothing unless that turn is observed running: it polls the PID file for up to 3 s, treating idle, waiting and unknown (`null`, an unreadable or unparsable PID file) alike as "not yet known", and on the first `running` reading writes its one Ctrl-C and continues the normal escalation. If running is never seen it writes nothing (`not-started`); a prompt that starts no turn (a local command) gets no Ctrl-C. Without a just-submitted prompt the escalation is unchanged: an initial idle or waiting reading writes nothing, an initial unknown reading escalates. The phone Stop writes its existing single Ctrl-C after our Enter and does not run the escalation, so one Stop writes one Ctrl-C.
- **A turn that starts after the wait, and the user's own Enter.** When the desktop Stop's wait ends `not-started`, Stop returns and nothing stays pending: a turn that shows running after that is not interrupted by that Stop, and pressing Stop again interrupts it in the ordinary way (it is running by then). An earlier version kept the interrupt pending for 30 s; it was removed because the PID file says a turn is running, not which prompt started it, so a deferred interrupt could land on a turn the user started next, and every way of cancelling it was another race. Interrupting the user's own work is the worse outcome. For the same reason the 3 s wait itself gives up, writing nothing, once the user has pressed Enter in the session's CLI terminal since that Stop began (`noteClaudeCliUserTerminalInput` from the `terminal:write` handler, read through `claudeCliUserEnteredSince`): the check is made with no await before the first Ctrl-C is written. An Enter before the Stop began does not count: a turn the user started and then stopped is the one being stopped. How long a real CLI can take between Enter and marking itself busy (UserPromptSubmit hooks run in that gap) has not been measured; 3 s is a judgment.
- **Idle, synchronously.** `isClaudeCliIdleNow` (`claudeCliTurnTracker.ts`): the PID watcher last reported idle, nothing is being typed, and no Enter of ours is still waiting for the watcher to report (at most 5 s). Unknown is not idle; the watcher's first report flushes.
- **Recorded flushes.** A flush that meets the singleton's in-flight guard is recorded; when the flush in flight ends, it runs the recorded flush whatever it did itself. That attempt decides by the idle rule above. A flush declined as busy retries once after 5 s, for a prompt that started no turn and so brings no idle transition. Rows are claimed atomically, so nothing is typed twice.
- **Claimed rows a Stop covered.** A path that claimed and then finds a Stop covered it marks its own rows stopped (`QUEUED_PROMPT_STOPPED_MESSAGE`) and announces them, because its claim can land after the Stop's sweep.
- **Clean exit.** Every Stop entry point ends its interval in `finally`, so a Stop that throws part-way leaves the session able to dispatch.

## Schedules

| Path | Work begun | Prompt or wakeup row | Sent |
| --- | --- | --- | --- |
| SDK queue | before Stop (claimed, awaiting session start) | `stopped` | nothing |
| SDK queue | during Stop, before the sweep | `stopped` by the sweep; the dispatch declines to claim | nothing |
| SDK queue | during Stop, after the sweep (prompt queued then) | pending until the Stop ends, then `completed` by the re-run | after Stop ends |
| SDK queue | after Stop ended | `completed` | yes |
| SDK queue | Stop inside `handle()` before the message is recorded (attachment decryption, session load, external-session claim, file watcher start) | `stopped` | nothing |
| SDK queue | Stop during provider initialization, which then fails | `stopped` (`handle()` returns `stopped: true`) | nothing; the message and the error are in the transcript |
| SDK queue | Stop after `setup.finish()`, during the usage-limit resume cancel | `stopped` (the check before the provider call throws) | nothing; the message is in the transcript |
| CLI queue | before Stop (claimed, awaiting submission preparation, no byte typed) | `stopped` by the flush | nothing |
| CLI queue | during Stop, before the sweep | `stopped` by the sweep; the flush declines to claim | nothing |
| CLI queue | during Stop, after the sweep (prompt queued then) | pending until the Stop ends, then `completed` | after Stop ends |
| CLI queue | flush in flight before its first byte when Stop began; prompt queued after Stop meets the guard | old `stopped`; new `completed`, typed once by the recorded flush | the new prompt, after Stop ends |
| CLI queue | Stop between the first byte and Enter (plain, slash, `#`; desktop or phone) | `completed` | the whole prompt and Enter, then exactly one Ctrl-C from the Stop |
| CLI queue | our Enter, then Stop; the PID file reads idle or unknown for the whole wait and the turn never starts | `completed` | the prompt; no Ctrl-C and no SIGINT |
| CLI queue | our Enter, then Stop; idle for the whole wait, then the turn shows running | `completed` | the prompt; no Ctrl-C from that Stop (press Stop again) |
| CLI queue | our Enter, then Stop; the user presses Enter in the CLI terminal during the wait, then a turn shows running | `completed` | the prompt; no Ctrl-C |
| CLI queue | our Enter; the user starts a turn in the CLI terminal themselves; then Stop | `completed` | the prompt, then exactly one Ctrl-C to the running turn |
| CLI queue | Stop interrupts a submitted turn while the flush is still logging; prompt queued after Stop meets the guard | old `completed`; new `completed`, typed once when the first flush ends | the new prompt, after the CLI is idle again |
| CLI queue | the CLI became busy before the first byte | back to `pending` | nothing |
| CLI queue | after Stop ended | `completed` | yes |
| Wakeup | before Stop (row `firing`, executor awaiting) | `cancelled` via `cancelFiring`; a prompt it queued across the Stop is marked stopped | nothing queued to run, no drive |
| Wakeup | during Stop, before the sweep (comes due) | `cancelled` by `fire()` | nothing |
| Wakeup | during Stop, after the sweep, before wakeup cancellation (comes due) | `cancelled` by `fire()` | nothing |
| Wakeup | comes due with its workspace window closed, and Stop cancels it before it is recorded waiting | `cancelled` (`markWaitingForWorkspace` only moves a row that can still fire) | nothing, also when the workspace opens |
| Wakeup | after Stop ended (new wakeup) | `fired` | yes |

Where each row is tested, against the real SQLite queue and wakeup stores unless noted:

- The four-phase rows for each path: `ipc/__tests__/registerTurnControlHandlers.stop.test.ts`, "%s, work begun %s".
- The CLI schedules: the same file, "cli queue, %s" and "cli queue, Stop between first byte and Enter of %s", through the production flush singleton, the real submit composer with the production write delay under fake timers, and the real escalating interrupt or the real phone Stop.
- The typing unit at the composer: `__tests__/claudeCliSubmit.test.ts`. The interrupt after our Enter, including unknown readings and the unchanged path without one: `__tests__/claudeCliInterrupt.test.ts`.
- Stop just after our Enter (running within the wait, running after it, the user's own Enter first): the stop test file, "cli: Stop just after our Enter (%s)", through `stopClaudeCliTurn`, the tracker and the real escalation under fake timers; and `claudeCliInterrupt.test.ts`, "just-submitted wait and the user typing in the CLI terminal".
- Stop inside `handle()`: `__tests__/MessageStreamingHandler.externalOwnership.test.ts`, "Stop at %s", the real `handle()` behind the real dispatcher with an in-memory queue store.
- The closed-workspace wakeup: the stop test file, "wakeup with its workspace closed".

## Boundaries walked (claim to last byte)

SDK queue (`tryClaimAndDispatchNextQueuedPrompt`, `dispatchClaimedQueuedPrompt`, `handle()`). The rule that holds is the check immediately before `provider.sendMessage`; the steps say what happens earlier.

1. `listPending`: during a Stop the dispatch declines and registers a re-run. After a Stop ended, the rows it listed were stopped and `claim` returns null.
2. `claim` of each row, `resolveSessionTitle`: a Stop that began here changes the count; the dispatch marks what it claimed stopped.
3. `startSession`, the `setImmediate`: checked before `handle()` is called; rows marked stopped.
4. In `handle()` before `addMessage`: attachment decryption, `loadSession`, external-session claim, file watcher start. Checked before `addMessage`; returns `stopped: true`.
5. `addMessage` up to `beginTurnSetup`, and every setup stage: Stop cancels setup (checked after `beginTurnSetup`, and `cancelTurnSetup` from the Stop); `TurnSetupCancelledError`; rows marked stopped.
6. Provider initialization (the create path): if it fails during a Stop, `stopped: true`.
7. After `setup.finish()`: `cancelUsageLimitResume`. Cancellation tracking has ended here, so only the check before the provider call covers it.
8. The check, then `provider.sendMessage` with no await between. After that the turn was sent; a Stop aborts it as a running turn.
9. `complete`, then the `finally`: `continueQueuedPromptChain` goes back through step 1.

CLI queue (`flushNextClaudeCliQueuedPromptForSession`, `flushNextClaudeCliQueuedPrompt`, `submitClaudeCliPromptProduction`, `submitClaudeCliPrompt`):

1. The in-flight guard: a flush that meets it is recorded and run when the flush in flight ends, whatever that one did.
2. `listPending`, `isEligible` (held reports), then synchronously the Stop check and the idle check, before the claim.
3. `claim`: if a Stop began, the row is marked stopped.
4. The second `isEligible`, `notifyClaimed`, `claimExternalSessionForLocalExecution`, `snapshotQuestionsToSupersede`: no decision here; all are before the first byte.
5. Immediately before the first byte, synchronously: a Stop since the claim (row `stopped`), or the CLI not idle by `isClaudeCliIdleNow` (row back to `pending`, a retry after 5 s), or go.
6. The write delays between the paste or trigger character, the remainder, the trailing space and Enter: no checks; the prompt is one unit. A Stop that began here waits for Enter, then interrupts the turn once it is observed running, within the 3 s wait. After the wait nothing is pending.
7. After Enter: prompt log, analytics, question supersede, `complete`; the prompt was sent.
8. The singleton awaits the queue's sync publication, then its `finally` runs any recorded flush and the guard is free. The retry after a Stop and the busy retry also go through the guard and decide at step 5.

Wakeups (`onTimerFired`, `fire()`, `sessionWakeupExecutor`):

1. `store.get` in `onTimerFired`: a Stop that cancelled the row here is respected by `markFiring` (active rows only) and `markWaitingForWorkspace` (rows that can still fire only).
2. `fire()`: the Stop check comes before the window check; during a Stop the row is cancelled.
3. `markWaitingForWorkspace` (window closed): guarded as above.
4. `markFiring`: a Stop from here changes the count; Stop's own cancellation skips `firing` rows, so the executor and `fire()` check it.
5. Executor: before `queueWakeupPrompt`, after it (the queued row is marked stopped), then `drive`, which enters the SDK or CLI path above.
6. After the executor: `result.stopped` or the count changed: `cancelFiring`; otherwise `markFired`, `markWaitingForWorkspace` or `markFailed`.
