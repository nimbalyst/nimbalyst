// Reducer for the SDK's system task chunks (task_started / task_progress /
// task_notification / task_updated) over the provider's `activeTasks` map.
//
// Extracted from ClaudeCodeProvider so the task lifecycle — which decides
// whether a turn ends quietly or wakes the session with a paid continuation —
// can be driven directly in tests. The decision helpers it calls live in
// subagentDrain.ts; this module owns only the bookkeeping between them.

import {
  mapTaskUpdatedPatchStatus,
  shouldApplyTaskUpdatedStatus,
  shouldRecordTerminalNotification,
  type TaskTerminalNotification,
} from './subagentDrain';

/** A task as `activeTasks` tracks it. Mutated in place. */
export interface TrackedSystemTask {
  taskId: string;
  runId?: string;
  /** Opened by an event that beat the run's start; only its notification ends it. */
  awaitingStart?: boolean;
  description: string;
  taskType?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  toolUseId?: string;
  toolCount: number;
  tokenCount: number;
  durationMs: number;
  lastToolName?: string;
  summary?: string;
  isBackgrounded?: boolean;
  terminalNotified?: boolean;
  /**
   * A terminal notification that arrived with no background evidence yet.
   *
   * A fast background shell on a CLI that sends no `is_backgrounded` can settle
   * BEFORE its launch acknowledgement reaches us. Deciding at notification time
   * would drop it (no evidence), and the acknowledgement then arrives for an
   * already-terminal task — so the turn ends with nothing running and nothing
   * buffered, and the user never learns the command finished. Hold it here
   * instead and let the acknowledgement classify it. A task that never gets
   * that evidence ran in the foreground, and the held record is simply
   * discarded with the task.
   */
  pendingTerminalNotification?: TaskTerminalNotification;
}

/**
 * Record that a task really was backgrounded, on evidence observed outside the
 * system-task stream — in practice the launch acknowledgement that came back as
 * its tool_result.
 *
 * This is the only route by which a task that already reported terminally can
 * be classified, so it also releases any notification held at that moment.
 * Release is guarded by `terminalNotified`, which makes it exactly once no
 * matter how many acknowledgements or repeat notifications arrive, and across
 * turns — the per-turn `notifications` buffer cannot carry that guarantee.
 *
 * Returns true when something changed and the caller should refresh the UI.
 */
export function recordBackgroundEvidence(
  task: TrackedSystemTask,
  notifications: TaskTerminalNotification[],
): boolean {
  let changed = false;
  if (task.isBackgrounded !== true) {
    task.isBackgrounded = true;
    changed = true;
  }
  const held = task.pendingTerminalNotification;
  if (held && !task.terminalNotified) {
    task.terminalNotified = true;
    task.pendingTerminalNotification = undefined;
    notifications.push(held);
    changed = true;
  }
  return changed;
}

/**
 * Finished tasks kept in `activeTasks` and in `metadata.currentTasks`.
 *
 * The CLI reports every Bash call as a task, so an unbounded map grew one
 * session's metadata row to 993KB, and the session list re-read and parsed that
 * column for every session on each refresh until main ran out of heap.
 */
export const FINISHED_TASK_RETENTION = 20;

/**
 * Drop the oldest finished tasks beyond `keep`, in place. Running tasks are
 * never dropped: the drain and wake logic only reads running ones, and a
 * finished task's held notification is only released by an acknowledgement
 * that arrives right after its launch, well inside the retention window.
 * Returns true when anything was removed.
 */
export function pruneFinishedTasks(tasks: Map<string, TrackedSystemTask>, keep = FINISHED_TASK_RETENTION): boolean {
  const finished = [...tasks.values()].filter(task => task.status !== 'running');
  if (finished.length <= keep) return false;
  // Persisted entries from older builds may lack startedAt; treat them as oldest.
  finished.sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0));
  for (const task of finished.slice(0, finished.length - keep)) tasks.delete(task.taskId);
  return true;
}

/**
 * The persisted form of the task list. The held notification is in-memory
 * bookkeeping for the wake path and duplicated half of each entry on disk.
 */
export function persistedTasks(tasks: Iterable<TrackedSystemTask>): Array<Omit<TrackedSystemTask, 'pendingTerminalNotification'>> {
  return Array.from(tasks, ({ pendingTerminalNotification: _held, ...task }) => task);
}

/**
 * Move a shell the CLI acknowledged as launched into `tasks` on the first task
 * event that names it, before that event is applied. The acknowledgement already
 * proved it backgrounded; until then it lives only in `acknowledged`. Returns the
 * chunk to apply (a task_started is marked backgrounded) and whether `tasks`
 * changed. A shell that may still be running is never left in neither (V1-20).
 *
 * State after the event, for each task event the CLI sends (the adapter passes
 * only these four subtypes) and each prior state. "running" and "terminal" are
 * the tracked entry's status; draining means the lead's turn already ended.
 *
 * | Event                                   | Acknowledged only                 | Tracked running                  | Unknown                     |
 * |-----------------------------------------|-----------------------------------|----------------------------------|-----------------------------|
 * | task_started                            | tracked running (backgrounded)    | tracked running (entry replaced) | tracked running             |
 * | task_progress                           | tracked running                   | tracked running                  | unknown (ignored)           |
 * | task_updated pending/running/paused     | tracked running                   | tracked running                  | unknown (ignored)           |
 * | task_updated completed/failed/killed    | tracked terminal; while draining  | same as acknowledged only        | unknown (ignored)           |
 * |                                         | tracked running (only a           |                                  |                             |
 * |                                         | notification ends it then)        |                                  |                             |
 * | task_updated, no status or no patch     | tracked running                   | tracked running                  | unknown (ignored)           |
 * | task_notification (any status)          | tracked terminal, result recorded | tracked terminal, result recorded| unknown (ignored)           |
 *
 * Unknown means the CLI never told us it launched the task, so there is nothing
 * to keep open for it. Corrected and extended by V1-21: the Unknown column's
 * notification row, and a fourth prior state, tracked terminal (completed,
 * failed, stopped, killed, or reaped when its CLI ended). Terminal is absorbing
 * within a run:
 *
 * | Event                                   | Tracked terminal                                    | Unknown                                    |
 * |-----------------------------------------|-----------------------------------------------------|--------------------------------------------|
 * | task_started                            | unchanged (ignored); with is_backgrounded: true,    | tracked running                            |
 * |                                         | a held result is released once                      |                                            |
 * | task_progress                           | still terminal (usage counters only)                | unknown (ignored)                          |
 * | task_updated pending/running/paused     | unchanged                                           | unknown (ignored)                          |
 * | task_updated completed/failed/killed    | unchanged                                           | unknown (ignored)                          |
 * | task_updated, no status or no patch     | still terminal (description, background flag only)  | unknown (ignored)                          |
 * | task_updated is_backgrounded: true      | still terminal; a held result is released once      | unknown (ignored)                          |
 * | (any status)                            |                                                     |                                            |
 * | launch acknowledgement (tool_result)    | still terminal; a held result is released once      | acknowledged (adoptAcknowledgedLaunch)     |
 * | task_notification, result not recorded  | terminal with the notification's status, recorded   | tracked terminal, result held until a      |
 * |                                         | (or held without background evidence)               | launch acknowledgement for the id          |
 * | task_notification, result recorded      | unchanged, not recorded again                       | n/a                                        |
 *
 * In every row the shell leaves `acknowledged` only into a tracked entry, which
 * stays running until a terminal event. A resumed agent reuses its task_id with
 * a new run_id, and run ids sort in the order the runs opened. An older run's
 * event is ignored; a newer run's start or notification uses the Unknown column,
 * and any other event of it opens a running entry. Without a run_id nothing can
 * revive an ended task, and a resumed process closing an orphan (`reason`) only
 * records that it ended.
 *
 * Every carrier of background evidence goes through recordBackgroundEvidence,
 * which releases a held result exactly once (`terminalNotified`). A result held
 * with no evidence ever arriving is kept with its ended entry until the entry is
 * pruned (FINISHED_TASK_RETENTION) or the provider goes away; it is never
 * released on a timer, because without evidence the task may have run in the
 * foreground and its result is already part of the turn.
 */
export function adoptAcknowledgedLaunch(params: {
  subtype: string;
  chunk: any;
  tasks: Map<string, TrackedSystemTask>;
  acknowledged: Set<string>;
}): { chunk: any; changed: boolean } {
  const { subtype, chunk, tasks, acknowledged } = params;
  const taskId = chunk?.task_id;
  if (typeof taskId !== 'string' || !acknowledged.has(taskId)) return { chunk, changed: false };
  acknowledged.delete(taskId);
  if (subtype === 'task_started') {
    return { chunk: chunk.is_backgrounded === true ? chunk : { ...chunk, is_backgrounded: true }, changed: false };
  }
  if (tasks.has(taskId)) return { chunk, changed: false };
  const description = typeof chunk.description === 'string' ? chunk.description
    : typeof chunk.patch?.description === 'string' ? chunk.patch.description : '';
  tasks.set(taskId, {
    taskId,
    description,
    taskType: 'local_bash',
    status: 'running',
    startedAt: Date.now(),
    isBackgrounded: true,
    toolCount: 0,
    tokenCount: 0,
    durationMs: 0,
  });
  return { chunk, changed: true };
}

export interface ApplySystemTaskChunkParams {
  subtype: string;
  chunk: any;
  tasks: Map<string, TrackedSystemTask>;
  /** The lead turn ended and we are draining background tasks. */
  draining: boolean;
  /** The drain grace window expired, so a 'stopped' is our own kill (#1355). */
  graceExpired: boolean;
  /** Appended to when a terminal notification is worth a continuation turn. */
  notifications: TaskTerminalNotification[];
  log?: (message: string) => void;
}

/**
 * Apply one system task chunk. Returns true when the task list changed and the
 * caller should emit a task update to the UI.
 */
export function applySystemTaskChunk(params: ApplySystemTaskChunkParams): boolean {
  const { subtype, chunk, tasks, draining, graceExpired, notifications } = params;
  const log = params.log ?? (() => {});
  let prior = tasks.get(chunk.task_id);
  const runId = typeof chunk.run_id === 'string' && chunk.run_id ? chunk.run_id : undefined;
  // A resumed process closing a task it never registered. It describes an
  // earlier process, so it cannot end a registered run or be worth a wake.
  const isOrphanClose = subtype === 'task_notification' && !runId
    && (chunk.reason === 'worker_restart' || chunk.reason === 'unfinished_at_resume');
  if (isOrphanClose && prior && (prior.runId || prior.status !== 'running')) return false;
  if (prior && runId && runId !== prior.runId) {
    if (prior.runId && runId < prior.runId) return false;
    if (!prior.runId && prior.status === 'running') {
      // Tracked from its launch acknowledgement, before any event named the run.
      prior.runId = runId;
    } else if (subtype === 'task_started' || subtype === 'task_notification') {
      // Use the unseen-task path below without inheriting any terminal flags.
      prior = undefined;
    } else {
      // Any event proves the run opened. Track it now, so its evidence is kept
      // and late events of the previous run are recognized as such.
      prior = {
        taskId: chunk.task_id,
        runId,
        awaitingStart: true,
        description: prior.description,
        taskType: prior.taskType,
        status: 'running',
        startedAt: Date.now(),
        toolCount: 0,
        tokenCount: 0,
        durationMs: 0,
      };
      tasks.set(chunk.task_id, prior);
    }
  }

  if (subtype === 'task_started') {
    // Terminal is absorbing: a start that arrives after the task ended (its
    // notification overtook it, or it was reaped) must not make it running
    // again, or the drain waits for a task that already finished (V1-21).
    if (prior && prior.status !== 'running') {
      log(`[CLAUDE-CODE] SUBAGENT_TASK start after end ignored: id=${chunk.task_id} status=${prior.status}`);
      // Its background evidence still counts: it releases a result held for
      // lack of it, once (V1-22).
      return chunk.is_backgrounded === true && recordBackgroundEvidence(prior, notifications);
    }
    // Evidence already recorded for this id (its launch acknowledgement) is kept.
    const wasBackgrounded = prior?.isBackgrounded === true;
    tasks.set(chunk.task_id, {
      taskId: chunk.task_id,
      runId: runId ?? prior?.runId,
      description: chunk.description || '',
      taskType: chunk.task_type,
      status: 'running',
      startedAt: Date.now(),
      // The CLI reports foregroundness here for every task it tracks, ordinary
      // foreground Bash calls included. Preserve the absent case as undefined —
      // "no signal" is not "backgrounded". See #1493.
      isBackgrounded: wasBackgrounded || (typeof chunk.is_backgrounded === 'boolean' ? chunk.is_backgrounded : undefined),
      toolUseId: chunk.tool_use_id,
      toolCount: 0,
      tokenCount: 0,
      durationMs: 0,
    });
    log(`[CLAUDE-CODE] SUBAGENT_TASK started: id=${chunk.task_id} type=${chunk.task_type ?? 'n/a'} desc="${(chunk.description || '').substring(0, 80)}"`);
    return true;
  }

  const existing = prior;
  if (!existing) {
    // A notification for a task we never saw start or acknowledged. Keep it as
    // ended, so a start that arrives later cannot open a running entry for it,
    // and hold its result: only a launch acknowledgement for the id can show it
    // ran in the background and release it (recordBackgroundEvidence).
    if (subtype !== 'task_notification' || typeof chunk.task_id !== 'string') return false;
    const status = chunk.status === 'failed' || chunk.status === 'stopped' ? chunk.status : 'completed';
    tasks.set(chunk.task_id, {
      taskId: chunk.task_id,
      runId,
      description: typeof chunk.description === 'string' ? chunk.description : '',
      status,
      startedAt: Date.now(),
      toolUseId: chunk.tool_use_id,
      toolCount: 0,
      tokenCount: 0,
      durationMs: 0,
      summary: chunk.summary,
      ...(!isOrphanClose && { pendingTerminalNotification: {
        taskId: chunk.task_id,
        description: typeof chunk.description === 'string' ? chunk.description : '',
        status,
        summary: chunk.summary,
        outputFile: chunk.output_file,
        killedByTeardown: false,
        elapsedMs: 0,
      } }),
    });
    log(`[CLAUDE-CODE] SUBAGENT_TASK notification for an unseen task: id=${chunk.task_id} status=${status}${isOrphanClose ? '' : '; result held'}`);
    return true;
  }

  if (subtype === 'task_progress') {
    existing.toolCount = chunk.usage?.tool_uses ?? existing.toolCount;
    existing.tokenCount = chunk.usage?.total_tokens ?? existing.tokenCount;
    existing.durationMs = chunk.usage?.duration_ms ?? existing.durationMs;
    existing.lastToolName = chunk.last_tool_name ?? existing.lastToolName;
    return true;
  }

  if (subtype === 'task_notification') {
    // Its result was already recorded: a repeat changes nothing (V1-21).
    if (existing.terminalNotified) return false;
    existing.status = chunk.status || 'completed';
    existing.summary = chunk.summary;
    if (chunk.usage) {
      existing.toolCount = chunk.usage.tool_uses ?? existing.toolCount;
      existing.tokenCount = chunk.usage.total_tokens ?? existing.tokenCount;
      existing.durationMs = chunk.usage.duration_ms ?? existing.durationMs;
    }
    log(`[CLAUDE-CODE] SUBAGENT_TASK notification: id=${chunk.task_id} status=${existing.status} draining=${draining}`);
    // Capture terminal notifications for background tasks so
    // finalizeBackgroundDrain can wake the session with the results (the CLI's
    // own continuation turn cannot be surfaced — the consumer already received
    // complete). While draining, that is every task still running at the lead's
    // result (NIM-1470); off the drain path it needs real background evidence,
    // so a foreground Task or Bash does not bill a spurious extra continuation
    // turn (#1410 / #1493). `terminalNotified` lives on the task rather than
    // the buffer because the buffer is per-turn and the CLI can repeat a
    // notification on a later one.
    if (!existing.terminalNotified) {
      const status = existing.status === 'running' ? 'completed' : existing.status;
      const record: TaskTerminalNotification = {
        taskId: chunk.task_id,
        description: existing.description,
        status,
        summary: chunk.summary,
        outputFile: chunk.output_file,
        // A 'stopped' that arrives after our grace timer closed the stream is
        // our own kill, not a user stop — report it as one. #1355.
        killedByTeardown: status === 'stopped' && graceExpired,
        ...(status === 'stopped' && existing.taskType === 'local_bash'
          && typeof chunk.summary === 'string' && chunk.summary.endsWith(' was stopped after reaching its background time limit')
          && { backgroundDeadlineReached: true }),
        elapsedMs: Date.now() - existing.startedAt,
      };
      // A command an agent ran in its own foreground can start after the lead's
      // result, so draining proves nothing about it: the agent already read its
      // output, and the lead never launched it.
      const impliedBackground = draining && chunk.owned_by_subagent !== true;
      if (shouldRecordTerminalNotification(existing, impliedBackground)) {
        existing.terminalNotified = true;
        existing.pendingTerminalNotification = undefined;
        notifications.push(record);
      } else {
        // No background evidence yet. Hold rather than drop — see
        // `pendingTerminalNotification`. A repeat notification just refreshes
        // the held record, so the eventual release is still exactly one.
        existing.pendingTerminalNotification = record;
      }
    }
    return true;
  }

  if (subtype === 'task_updated') {
    // Wire-safe TaskState patch (status / is_backgrounded / description).
    const patch = chunk.patch;
    if (!patch || typeof patch !== 'object') return false;
    // Promotion only. A patch never demotes a task the launch acknowledgement
    // already proved backgrounded.
    // The evidence also releases a result held for lack of it, once (V1-22).
    if (patch.is_backgrounded === true) recordBackgroundEvidence(existing, notifications);
    if (typeof patch.description === 'string' && patch.description) existing.description = patch.description;
    // While draining, terminal status comes ONLY from task_notification —
    // settling on the (earlier) terminal patch exits the drain loop before the
    // notification is read, and the wake continuation never fires.
    // Terminal is absorbing: a late patch neither revives an ended task nor
    // rewrites how it ended (V1-21).
    const ended = existing.status !== 'running';
    const mapped = mapTaskUpdatedPatchStatus(patch.status);
    // The same holds before the start: ending the run here would turn its start
    // into a late duplicate, and nothing would wait for the notification.
    if (!ended && !existing.awaitingStart && shouldApplyTaskUpdatedStatus(mapped, draining)) {
      existing.status = mapped!;
    }
    if (!ended && typeof patch.error === 'string' && patch.error) existing.summary = patch.error;
    return true;
  }

  return false;
}
