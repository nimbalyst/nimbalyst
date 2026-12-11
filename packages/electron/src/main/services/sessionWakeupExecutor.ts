import type { WakeupExecutor } from './SessionWakeupScheduler';

export interface SessionWakeupExecutorDeps {
  queueWakeupPrompt(sessionId: string, prompt: string): Promise<{ id: string }>;
  /** Mark one queued row stopped, the state a user Stop gives queued prompts. */
  stopQueuedPrompt(promptId: string): Promise<void>;
  drive(sessionId: string, workspacePath: string): Promise<{ kind: string }>;
}

/**
 * Fires a scheduled wakeup: queue its prompt, then drive the session's queue.
 *
 * #1744 (review V2-03): a Stop can land while this is awaiting. Stop sweeps the
 * queue and cancels wakeups that have not fired, so anything this does after
 * the Stop would outlive it. `isStopped` is checked after each await: before
 * queueing nothing is queued, and a row queued across the Stop is marked
 * stopped and never driven. The scheduler then records the wakeup cancelled.
 */
export function createSessionWakeupExecutor(deps: SessionWakeupExecutorDeps): WakeupExecutor {
  return async ({ sessionId, workspacePath, prompt, isStopped }) => {
    if (isStopped?.()) return { triggered: false, stopped: true };
    const queued = await deps.queueWakeupPrompt(sessionId, prompt);
    if (isStopped?.()) {
      await deps.stopQueuedPrompt(queued.id);
      return { triggered: false, stopped: true };
    }
    const outcome = await deps.drive(sessionId, workspacePath);
    // A deferred outcome still counts as triggered: the queue driver owns the
    // retry from here. Reporting false would send the row back to
    // waiting-for-workspace, and re-firing would queue a second copy (#962).
    return { triggered: outcome.kind !== 'failed' };
  };
}
