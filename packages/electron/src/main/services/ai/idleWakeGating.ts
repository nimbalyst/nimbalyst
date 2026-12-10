/**
 * Should a background-task drain be allowed to wake an idle lead right now?
 *
 * `finalizeBackgroundDrain` emits `teammate:messageWhileIdle` when background
 * tasks settle after the lead's turn ended, so their results reach the agent.
 * The decision of whether that wake may start a turn lives here, out of the
 * Electron handler, so it can be tested without a provider or a window.
 */

export type IdleWakeDecision =
  | { action: 'deliver' }
  | { action: 'defer'; reason: 'pending-prompt' | 'turn-running' }
  | { action: 'drop'; reason: 'session-ended' };

export function decideIdleWake(params: {
  sessionActive: boolean;
  hasPendingPrompt: boolean;
  /** A turn on the session has started and not yet completed. */
  turnRunning?: boolean;
}): IdleWakeDecision {
  if (!params.sessionActive) return { action: 'drop', reason: 'session-ended' };
  // A lead parked on an interactive prompt is blocked on the user, not idle.
  // Starting a turn here tears down the MCP transport holding the open call, and
  // the agent receives a transport error in place of the answer, so the question
  // is destroyed and never re-asked (#1557).
  if (params.hasPendingPrompt) return { action: 'defer', reason: 'pending-prompt' };
  // A send replaces the running request: its in-flight tool calls are aborted
  // and reach the model as the user declining them (#2079). The results wait
  // for the turn and go out with any others held meanwhile.
  if (params.turnRunning) return { action: 'defer', reason: 'turn-running' };
  return { action: 'deliver' };
}

/**
 * What a held wake is. A 'live-task-wake' goes into a Claude Code process that
 * already holds the settled task's notification and answers it in a turn of
 * its own (ClaudeCodeProvider.startLiveWake); it is only ever delivered alone,
 * so its text is never pushed into that process as part of another prompt
 * (#2079). Everything else is a plain 'message'.
 */
export type IdleWakeKind = 'live-task-wake' | 'message';

interface HeldIdleWake {
  message: string;
  kind: IdleWakeKind;
  /** The session's stop count when it was held; a Stop since cancels it. */
  stopEpoch?: number;
}

const deferred = new Map<string, HeldIdleWake[]>();

export function deferIdleWakeMessage(sessionId: string, message: string, kind: IdleWakeKind = 'message', stopEpoch?: number): void {
  const queue = deferred.get(sessionId);
  const item = { message, kind, stopEpoch };
  if (queue) queue.push(item);
  else deferred.set(sessionId, [item]);
}

/** The messages held for a session, oldest first, without removing them. */
export function peekDeferredIdleWakeMessages(sessionId: string): string[] {
  return (deferred.get(sessionId) ?? []).map((item) => item.message);
}

/** Remove exactly these held items; ones held since stay queued. */
function removeDeferredIdleWakes(sessionId: string, items: readonly HeldIdleWake[]): void {
  const queue = deferred.get(sessionId);
  if (!queue) return;
  const remaining = queue.filter((item) => !items.includes(item));
  if (remaining.length === 0) deferred.delete(sessionId);
  else deferred.set(sessionId, remaining);
}

/**
 * The next group to hand over: a live-task wake on its own (it is tied to a
 * process waiting for exactly that turn), otherwise every plain message held,
 * joined into one turn.
 */
function nextDeliveryGroup(held: readonly HeldIdleWake[]): { items: HeldIdleWake[]; message: string; kind: IdleWakeKind } {
  const live = held.find((item) => item.kind === 'live-task-wake');
  if (live) return { items: [live], message: live.message, kind: 'live-task-wake' };
  return { items: [...held], message: held.map((item) => item.message).join('\n\n'), kind: 'message' };
}

export function resetDeferredIdleWakes(): void {
  deferred.clear();
}

export interface HeldIdleWakeReleaseDeps {
  isBlockedOnUser: (sessionId: string) => boolean;
  /** A turn is running; its completion releases again (#2079). */
  isTurnRunning?: (sessionId: string) => boolean;
  /** The held results were dropped, so the provider stops waiting for their turn. */
  onDropped?: (sessionId: string) => void;
  /**
   * The session's stop count (Stop, or its provider destroyed). With it, only
   * results held before a Stop are dropped: a session that is merely idle
   * again (its turn ended, or Send now reset it) gets them delivered (V1-18).
   * Without it, an inactive session drops them all.
   */
  stopEpoch?: (sessionId: string) => number;
  isSessionActive: (sessionId: string) => boolean;
  /**
   * Hand the held results to the session. Resolves true once they are handed
   * off (a wake started), false to keep holding them, 'held' when the
   * deliverer held them again itself (a turn started meanwhile). A rejection
   * also keeps them.
   */
  deliver: (sessionId: string, message: string, kind: IdleWakeKind) => Promise<boolean | 'held'>;
  logInfo: (message: string) => void;
  logWarn: (message: string, error?: unknown) => void;
}

/**
 * Release what the idle-wake guard held once the prompt that blocked the
 * session is cleared.
 *
 * Calls for one session run one after another, and a held message is removed
 * only after `deliver` handed it off: two clears in quick succession cannot
 * deliver the same result twice, and a failed hand-off keeps the result for the
 * next clear. Each pass re-checks the prompt state, so a release that races a
 * newly opened prompt keeps holding.
 */
export function createHeldIdleWakeRelease(deps: HeldIdleWakeReleaseDeps) {
  const chains = new Map<string, Promise<void>>();

  const releaseHeld = async (sessionId: string): Promise<void> => {
    for (;;) {
      const held = [...(deferred.get(sessionId) ?? [])];
      if (held.length === 0) return;
      if (deps.isBlockedOnUser(sessionId)) {
        deps.logInfo(`[AIService] Still holding ${held.length} teammate message(s) for session ${sessionId}: another prompt is open`);
        return;
      }
      if (deps.isTurnRunning?.(sessionId)) {
        deps.logInfo(`[AIService] Still holding ${held.length} teammate message(s) for session ${sessionId}: a turn is running`);
        return;
      }
      const cancelled = deps.stopEpoch
        ? held.filter((item) => item.stopEpoch !== undefined && item.stopEpoch !== deps.stopEpoch!(sessionId))
        : deps.isSessionActive(sessionId) ? [] : held;
      if (cancelled.length > 0) {
        // A session stopped since they were held is not woken by them.
        removeDeferredIdleWakes(sessionId, cancelled);
        deps.logInfo(`[AIService] Dropping ${cancelled.length} held teammate message(s) for session ${sessionId}: it was stopped while they were held`);
        deps.onDropped?.(sessionId);
        continue;
      }
      const group = nextDeliveryGroup(held);
      let delivered: boolean | 'held' = false;
      try {
        delivered = await deps.deliver(sessionId, group.message, group.kind);
      } catch (error) {
        deps.logWarn(`[AIService] Failed to deliver ${group.items.length} held teammate message(s) for session ${sessionId}; keeping them for the next release`, error);
        return;
      }
      if (delivered === false) {
        deps.logWarn(`[AIService] Could not deliver ${group.items.length} held teammate message(s) for session ${sessionId}; keeping them for the next release`);
        return;
      }
      // Handed off, or held again by the deliverer as a new item.
      removeDeferredIdleWakes(sessionId, group.items);
      if (delivered === 'held') return;
      deps.logInfo(`[AIService] Released ${group.items.length} held teammate message(s) (${group.kind}) for session ${sessionId}`);
    }
  };

  return (sessionId: string): Promise<void> => {
    const previous = chains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(() => releaseHeld(sessionId)).catch((error) => {
      deps.logWarn(`[AIService] Held teammate message release failed for session ${sessionId}`, error);
    });
    chains.set(sessionId, next);
    void next.then(() => {
      if (chains.get(sessionId) === next) chains.delete(sessionId);
    });
    return next;
  };
}
