/**
 * The turn executor both host routes share: the sandbox `serve` route
 * (`serveRuntime.ts`) and the local host (`hostRuntime.ts`).
 *
 * It owns everything about running prompts that does not depend on how a
 * prompt or a session arrived: per-session serialization, draining the durable
 * queue in acceptance order, running one turn, the active turn per session,
 * stopping a turn, startup recovery, intake stop, cancel-all and idle.
 *
 * What it deliberately does not own: creating sessions, deciding whether a
 * create claim still holds, or resolving where a session's agent runs. Those
 * differ per route and live in the adapters. In particular the sandbox runs its
 * create's initial prompt directly (it is never a pending row), while the local
 * host queues its initial prompt durably; both reach `runOne` here.
 *
 * One owner per turn outcome: a turn's stopped state lives on its record, and
 * its queue row reaches its terminal state through `settleRow`, whichever of
 * the turn's own result or a recorded stop decides it first. The row counts as
 * settled only once that write has succeeded: a write that throws leaves it
 * open, so the turn's failure path writes a failure instead, as the sandbox
 * always did, and a stop whose write throws is refused rather than reported.
 */

import { warnIfUnpublished } from '@nimbalyst/runtime/sync/pushOutcome';
import type {
  EncryptedAttachment,
  SessionChange,
  PushChangeOutcome,
  SyncedQueuedPrompt,
  RemoteTurnOptions,
} from '@nimbalyst/runtime/sync/types';
import type { DecisionSink } from '@nimbalyst/runtime/ai/server/decisionSink';
import type { Logger } from './log.js';
import { STOPPED_BY_USER, type QueuedPromptStore } from './queuedPrompts.js';

/** A handle on the turn currently streaming, so a `cancel` can reach it. */
export interface TurnControl {
  cancel(): Promise<void>;
}

export interface RunTurnInput {
  sessionId: string;
  /** The agent's cwd: this node's checkout, NOT the requester's project path. */
  workspacePath: string;
  prompt: string;
  attachments?: EncryptedAttachment[];
  options?: RemoteTurnOptions;
  onTurnStarted(control: TurnControl): void;
  /**
   * Aborted when the turn is stopped or cancelled, at any point: before the
   * runner has a cancel handle, during preparation, or while streaming. It
   * stays aborted. A runner may check it at each preparation boundary and not
   * start the provider's stream once it is set. The sandbox runner ignores it.
   */
  signal?: AbortSignal;
  /**
   * Where the provider raises decisions that wait for a person, for this turn
   * only. Absent on routes without a decision broker (the sync `serve` path),
   * where the provider keeps its own waiters.
   */
  decisionSink?: DecisionSink;
  /**
   * The queued prompt this turn runs. Read only by the local host, which
   * stamps it on the turn's input row (`withPromptIds`); `serve` and the
   * one-turn command line pass their runner the fields they always did.
   */
  promptId?: string;
  /**
   * The provider the route runs this session on. Set only by the local host,
   * from the session's stored provider. Absent on the sandbox route, whose
   * runner runs Claude for every row as it always has.
   */
  provider?: string;
}

/** The publication slice of `SyncProvider` the executor uses. */
export interface ExecutorSync {
  pushChange(sessionId: string, change: SessionChange): void | Promise<void | PushChangeOutcome>;
}

export interface TurnExecutorDeps {
  sync: ExecutorSync;
  queue: QueuedPromptStore;
  log: Logger;
  now?: () => number;
  runTurn(input: RunTurnInput): Promise<{ error?: string }>;
  /**
   * The agent's cwd for a session this node hosts, or null to skip its drain
   * (the adapter logs why). Resolved once per drain, never trusted from an
   * earlier one.
   */
  resolveWorkspacePath(sessionId: string): Promise<string | null>;
  /** Wait for transcript rows to reach the session room; returns the number still unpublished. */
  flushTranscripts?(timeoutMs?: number): Promise<number>;
  /** Preparation failures must be visible even when no provider was started. */
  noteFailed?(sessionId: string, prompt: string, error: string): Promise<void>;
  /** Record that an interrupted turn was abandoned, in the session's own transcript. */
  noteInterrupted?(sessionId: string, prompt: string): Promise<void>;
  /** The sink for one turn's decisions. Local host only. */
  decisionSinkForTurn?(sessionId: string, promptId: string): DecisionSink;
  /**
   * Wait for the turn's decisions to close before the next turn starts and
   * before state reports the turn ended. Local host only.
   */
  finishTurnDecisions?(sessionId: string, promptId: string): Promise<void>;
  /**
   * Deliver every unrecorded cancel to the active turn's cancel handle while
   * it holds one, repeated or not and whether or not its row is settled, as
   * the sandbox always has. Without it a repeat of a stop that already
   * reached the turn, or a cancel once its outcome is decided, does nothing.
   */
  repeatCancelToHandle?: boolean;
}

export interface TurnRow {
  id: string;
  prompt: string;
  attachments?: EncryptedAttachment[];
  options?: RemoteTurnOptions;
}

export interface StopTurnOptions {
  /** Stop only while this prompt is the one running. */
  promptId?: string;
  /**
   * Write the row's stopped outcome now, before the runner is reached, so it
   * is durable even if the turn never returns (the local host's `stop`).
   * Without it the turn's own result decides the row, as a sync cancel always
   * has; a turn stopped before it reached the runner is recorded as stopped.
   */
  record?: boolean;
  /** Called synchronously once the stop is accepted, before the runner is reached. */
  onAccepted?: () => void;
}

export interface TurnExecutor {
  /** Serialize work per session: two turns in one session would share one checkout. */
  schedule(sessionId: string, task: () => Promise<void>): Promise<void>;
  /** Drain the session's pending rows, in acceptance order. */
  drive(sessionId: string): Promise<void>;
  /**
   * Run one prompt now. Call inside `schedule`. `queued: false` is a prompt
   * with no queue row to transition (the sandbox's initial prompt, recorded as
   * completed when its session was created).
   */
  runOne(sessionId: string, row: TurnRow, workspacePath: string, queued?: boolean): Promise<void>;
  /** The turn running in a session, from the moment `runOne` starts until it has fully ended. */
  activeTurn(sessionId: string): { promptId: string; startedAt: number } | null;
  /**
   * Latch a stop on the session's running turn and reach its runner if it has
   * a handle yet. Returns false, and changes nothing, when there is no such
   * turn, its outcome is already decided (its stream ended and only cleanup
   * remains), or it was already stopped and there is nothing new to reach
   * (see `repeatCancelToHandle`). A recorded stop whose write throws rejects
   * with that error and stops nothing.
   */
  stopTurn(sessionId: string, options?: StopTurnOptions): Promise<boolean>;
  /**
   * Count work admitted before intake stopped (a create or submit still
   * awaiting a lookup) as in flight, so `idle` waits for it.
   */
  track<T>(work: Promise<T>): Promise<T>;
  publishQueue(sessionId: string): Promise<void>;
  isIntakeStopped(): boolean;
  stateChanged(sessionId: string): void;
  /** Status, turn or queue changed for a session. */
  onSessionStateChange(cb: (sessionId: string) => void): () => void;
  /**
   * Resolve work the previous process left behind: pending rows are driven,
   * rows interrupted mid-execution are failed rather than replayed.
   */
  recoverPersistedQueue(): Promise<void>;
  /** Refuse new work. Already-running turns keep going. */
  stopIntake(): void;
  /** Stop every running turn, including one still starting with no handle. */
  cancelAll(): Promise<void>;
  /** Resolves once every in-flight drain and admitted operation has settled and transcripts are flushed. */
  idle(): Promise<void>;
}

interface ActiveTurnRecord {
  promptId: string;
  startedAt: number;
  queued: boolean;
  control: TurnControl | null;
  /** The turn's stopped state. Latched: once aborted it stays aborted. */
  abort: AbortController;
  /** The row's terminal write succeeded (or, for an unqueued prompt, its outcome was decided). */
  settled: boolean;
}

export function createTurnExecutor(deps: TurnExecutorDeps): TurnExecutor {
  const now = deps.now ?? Date.now;
  const activeTurns = new Map<string, ActiveTurnRecord>();
  const drains = new Map<string, Promise<void>>();
  const admitted = new Set<Promise<unknown>>();
  const stateListeners = new Set<(sessionId: string) => void>();
  let intakeStopped = false;

  function stateChanged(sessionId: string): void {
    for (const listener of [...stateListeners]) {
      try { listener(sessionId); } catch (error) {
        deps.log('state-listener-failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async function publishQueue(sessionId: string): Promise<void> {
    const pending: SyncedQueuedPrompt[] = deps.queue.listPending(sessionId).map((row) => ({
      id: row.id,
      prompt: row.prompt,
      timestamp: row.createdAt,
      ...(row.attachments?.length ? { attachments: row.attachments } : {}),
      ...(row.options ? {options: row.options} : {}),
    }));

    // No `updatedAt`: draining a queue is not new content and must not resort
    // the session list on every other device.
    try {
      const outcome = await deps.sync.pushChange(sessionId, {
        type: 'metadata_updated',
        metadata: { queuedPrompts: pending },
      });
      warnIfUnpublished(() => deps.log('queue-publish-failed', { sessionId, reason: outcome?.reason ?? 'not published' }), sessionId, 'Queue publish', outcome);
    } catch (error) {
      deps.log('queue-publish-failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function publishExecution(sessionId: string, isExecuting: boolean): Promise<void> {
    try {
      const outcome = await deps.sync.pushChange(sessionId, { type: 'metadata_updated', metadata: { isExecuting } });
      warnIfUnpublished(() => deps.log('execution-state-not-published', { sessionId, isExecuting, reason: outcome?.reason ?? 'not published' }), sessionId, 'Execution publish', outcome);
    } catch (error) {
      deps.log('execution-state-not-published', { sessionId, isExecuting, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * The one place a turn's row reaches its terminal state. Returns false when
   * it already had. The write comes first and the latch second: a write that
   * throws leaves the row unsettled for the next path to write.
   */
  function settleRow(turn: ActiveTurnRecord, outcome: { error?: string }): boolean {
    if (turn.settled) return false;
    if (turn.queued) {
      if (outcome.error) deps.queue.fail(turn.promptId, outcome.error);
      else deps.queue.complete(turn.promptId);
    }
    turn.settled = true;
    return true;
  }

  async function reachRunner(sessionId: string, turn: ActiveTurnRecord): Promise<void> {
    try {
      await turn.control?.cancel();
    } catch (error) {
      deps.log('cancel-failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  async function runOne(sessionId: string, row: TurnRow, workspacePath: string, queued = true): Promise<void> {
    deps.log('turn-started', { sessionId, promptId: row.id });
    const turn: ActiveTurnRecord = { promptId: row.id, startedAt: now(), queued, control: null, abort: new AbortController(), settled: false };
    activeTurns.set(sessionId, turn);
    stateChanged(sessionId);
    await publishExecution(sessionId, true);
    try {
      // Stopped while the turn was being published as running: it never starts.
      if (turn.abort.signal.aborted) {
        settleRow(turn, { error: STOPPED_BY_USER });
        deps.log('turn-not-started', { sessionId, promptId: row.id, reason: 'stopped before start' });
        return;
      }
      const result = await deps.runTurn({
        sessionId,
        promptId: row.id,
        workspacePath,
        prompt: row.prompt,
        attachments: row.attachments,
        options: row.options,
        signal: turn.abort.signal,
        onTurnStarted: (control) => {
          turn.control = control;
          // A stop that landed before the handle existed still reaches it.
          if (turn.abort.signal.aborted) void reachRunner(sessionId, turn);
        },
        ...(deps.decisionSinkForTurn ? { decisionSink: deps.decisionSinkForTurn(sessionId, row.id) } : {}),
      });
      settleRow(turn, result);
      if (result.error) {
        deps.log('turn-finished', { sessionId, promptId: row.id, error: result.error });
      } else {
        deps.log('turn-finished', { sessionId, promptId: row.id });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      settleRow(turn, { error: message });
      deps.log('turn-failed', { sessionId, promptId: row.id, error: message });
      await deps.noteFailed?.(sessionId, row.prompt, message);
    } finally {
      // Turn end: the turn's decisions close before the next turn starts and
      // before state reports the turn ended. The drain awaits this runOne, so
      // the next queued prompt cannot start first.
      if (deps.finishTurnDecisions) {
        try {
          await deps.finishTurnDecisions(sessionId, row.id);
        } catch (error) {
          // The broker logs its own write failures and startup recovery closes
          // whatever it could not; this only keeps the queue moving.
          deps.log('turn-decisions-not-closed', { sessionId, promptId: row.id, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (activeTurns.get(sessionId) === turn) activeTurns.delete(sessionId);
      stateChanged(sessionId);
      await publishExecution(sessionId, false);
    }
  }

  async function drainSession(sessionId: string): Promise<void> {
    const workspacePath = await deps.resolveWorkspacePath(sessionId);
    if (!workspacePath) return;

    for (;;) {
      if (intakeStopped) {
        deps.log('drain-stopped', { sessionId, reason: 'shutting down' });
        return;
      }
      const pending = deps.queue.listPending(sessionId);
      if (pending.length === 0) break;

      const row = pending[0];
      // A lost claim means someone else owns the row. Continuing would spin on
      // the same head of the queue forever.
      if (!deps.queue.claim(row.id)) break;

      await runOne(sessionId, row, workspacePath);
      await publishQueue(sessionId);
    }
  }

  function schedule(sessionId: string, task: () => Promise<void>): Promise<void> {
    const previous = drains.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(task)
      .catch((error: unknown) => {
        deps.log('drain-failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (drains.get(sessionId) === next) drains.delete(sessionId);
      });
    drains.set(sessionId, next);
    return next;
  }

  function drive(sessionId: string): Promise<void> {
    return schedule(sessionId, () => drainSession(sessionId));
  }

  async function stopTurn(sessionId: string, options: StopTurnOptions = {}): Promise<boolean> {
    const turn = activeTurns.get(sessionId);
    if (!turn) return false;
    if (options.promptId !== undefined && turn.promptId !== options.promptId) return false;
    if (deps.repeatCancelToHandle && !options.record && turn.control) {
      // The sandbox's rule, unchanged from before the executor: every cancel
      // reaches the handle of the active turn for as long as it is active,
      // repeated or not, its row settled or not (a failed turn noting its
      // failure is still active). Nothing is recorded or rewritten here; the
      // turn's own result decides the row.
      turn.abort.abort();
      options.onAccepted?.();
      await reachRunner(sessionId, turn);
      return true;
    }
    // Already stopped: a turn still without a handle is reached when it hands
    // one out, and a recorded stop is not repeated.
    if (turn.abort.signal.aborted) return false;
    if (options.record) {
      // Recorded before the runner is reached. False when the turn's own
      // result already decided the row: its stream is over, there is nothing
      // left to stop, and a stop must not rewrite what happened. A write that
      // throws propagates before anything is latched: no stop was recorded,
      // so none is reported and the turn runs on to its own outcome.
      if (!settleRow(turn, { error: STOPPED_BY_USER })) return false;
    } else if (turn.settled) {
      return false;
    }
    turn.abort.abort();
    options.onAccepted?.();
    await reachRunner(sessionId, turn);
    return true;
  }

  return {
    schedule,
    drive,
    runOne,
    activeTurn(sessionId) {
      const turn = activeTurns.get(sessionId);
      return turn ? { promptId: turn.promptId, startedAt: turn.startedAt } : null;
    },
    stopTurn,
    track<T>(work: Promise<T>): Promise<T> {
      admitted.add(work);
      const forget = () => { admitted.delete(work); };
      work.then(forget, forget);
      return work;
    },
    publishQueue,
    isIntakeStopped: () => intakeStopped,
    stateChanged,
    onSessionStateChange(cb) {
      stateListeners.add(cb);
      return () => { stateListeners.delete(cb); };
    },

    async recoverPersistedQueue(): Promise<void> {
      // Rows left `executing` belong to a turn that no longer exists. They are
      // NOT replayed: a turn's side effects (files written, commands run,
      // commits made) are not once-only, so re-running one is not a retry, it
      // is a second, uncoordinated attempt. Fail them and say so in the
      // transcript, where the person waiting on the session will see it.
      const interrupted = deps.queue.failInterrupted();
      for (const row of interrupted) stateChanged(row.sessionId);
      for (const row of interrupted) {
        deps.log('prompt-interrupted', {
          sessionId: row.sessionId,
          promptId: row.id,
          note: 'was executing when the previous process stopped; not replayed',
        });
        try {
          await deps.noteInterrupted?.(row.sessionId, row.prompt);
        } catch (error) {
          deps.log('interrupt-note-failed', {
            sessionId: row.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // Pending rows never started, so they are safe to run. Without this a
      // restart strands them: nothing re-broadcasts a prompt the server already
      // considers delivered, and a later replay is deduplicated by its own id.
      const sessions = new Set([
        ...deps.queue.listPendingSessions(),
        ...interrupted.map((row) => row.sessionId),
      ]);

      for (const sessionId of sessions) {
        if (interrupted.some((row) => row.sessionId === sessionId)) {
          await publishQueue(sessionId);
        }
        if (deps.queue.listPending(sessionId).length > 0) {
          deps.log('queue-recovered', {
            sessionId,
            pending: deps.queue.listPending(sessionId).length,
          });
          void drive(sessionId);
        }
      }
    },

    stopIntake(): void {
      intakeStopped = true;
    },

    async cancelAll(): Promise<void> {
      // Every active turn, including one still preparing with no cancel
      // handle: its latched signal stops it from starting.
      const active = [...activeTurns.keys()];
      if (active.length === 0) return;
      deps.log('cancelling-turns', { count: active.length });
      await Promise.allSettled(active.map((sessionId) => stopTurn(sessionId)));
    },

    async idle(): Promise<void> {
      // Admitted operations can start drains, and drains can finish what an
      // operation started, so wait until both are empty together.
      while (drains.size > 0 || admitted.size > 0) {
        await Promise.allSettled([...drains.values(), ...admitted]);
      }
      // A transcript row that is written locally but never published is a turn
      // the user cannot see from any device they own.
      const unflushed = await deps.flushTranscripts?.();
      if (unflushed) deps.log('transcript-unflushed', { rows: unflushed });
    },
  };
}
