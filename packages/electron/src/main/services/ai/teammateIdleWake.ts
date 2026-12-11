/**
 * Wakes an idle lead session when a teammate message or a finished background
 * task arrives after its turn ended. Extracted from MessageStreamingHandler so
 * the wake can be tested without standing up a provider and a window.
 *
 * When the lead is mid-turn, messages are delivered via interrupt + streamInput
 * inside the provider's sendMessage. This covers the idle case by triggering a
 * new send with the message.
 */

import { decideIdleWake, type IdleWakeKind } from './idleWakeGating';

export interface TeammateIdleWakeData {
  sessionId: string;
  message: string;
  /** Set by the provider for a live-task wake (#2079); held and released alone. */
  kind?: IdleWakeKind;
  /**
   * Set when a release hands over a held wake: the stop count it was held
   * under. Then only a Stop or a destroyed provider since cancels it; a session
   * that is merely inactive (its turn ended, Send now reset it) still gets it.
   */
  stopEpochAtHold?: number;
}

/** A started wake counts as a running turn until the turn it sends begins. */
export interface WakeTurnReservation {
  /** Another turn started on the session since this reservation was made. */
  superseded: () => boolean;
  /** Release the reservation (idempotent; a no-op once the wake's turn took it). */
  cancel: () => void;
}

/**
 * What the listener did with a wake. `started` means the session was marked
 * running and the send was scheduled; a send that fails after that ends the
 * session through the abandon path like any other failed wake.
 */
export type TeammateIdleWakeOutcome = 'ignored' | 'dropped' | 'held' | 'started' | 'abandoned';

export interface WakeTargetWindow {
  isDestroyed: () => boolean;
}

export interface TeammateIdleWakeDeps<W extends WakeTargetWindow = WakeTargetWindow> {
  isSessionActive: (sessionId: string) => boolean;
  startSession: (options: { sessionId: string; workspacePath: string }) => Promise<void>;
  endSession: (sessionId: string) => Promise<void>;
  /** The lead is parked on an interactive prompt, waiting on the user. */
  isBlockedOnUser: (sessionId: string) => boolean;
  /** Hold a wake until the lead is no longer blocked on the user or running a turn. */
  holdForUser: (sessionId: string, message: string, kind?: IdleWakeKind) => void;
  /**
   * Changes whenever the session is stopped or deleted. Compared across the
   * listener's awaits and its deferred send, so a wake never outlives a Stop.
   */
  stopEpoch?: (sessionId: string) => number;
  /** Mark the session as running a turn from the moment a wake starts until its send's turn begins. */
  reserveTurn?: (sessionId: string) => WakeTurnReservation;
  /** A turn on the session has started and not yet completed (#2079). */
  isTurnRunning?: (sessionId: string) => boolean;
  /** The wake was held; the provider must not give up on it while it waits. */
  onHeld?: (sessionId: string) => void;
  /** The wake will never start a turn; the provider stops waiting for it. */
  onDropped?: (sessionId: string) => void;
  /** Workspace path of the turn that installed this listener. */
  turnWorkspacePath: () => string;
  resolveOwnerWorkspacePath: (sessionId: string) => Promise<string | null>;
  findWindow: (workspacePath: string) => W | null | undefined;
  sendMessage: (
    window: W,
    message: string,
    sessionId: string,
    workspacePath: string,
  ) => Promise<unknown>;
  /** Defers the send off the provider's event emission. */
  defer: (fn: () => void) => void;
  logInfo: (message: string) => void;
  logWarn: (message: string) => void;
  logError: (message: string, error: unknown) => void;
}

export function createTeammateIdleWakeListener<W extends WakeTargetWindow>(deps: TeammateIdleWakeDeps<W>) {
  return async (data: TeammateIdleWakeData): Promise<TeammateIdleWakeOutcome> => {
    if (!data.sessionId) {
      deps.logWarn('[AIService] teammate:messageWhileIdle with no sessionId');
      return 'ignored';
    }
    // A held wake being released is cancelled only by a Stop (or a destroyed
    // provider) since it was held, not by the session being inactive (V1-18).
    const heldUnderStopEpoch = data.stopEpochAtHold;
    const decision = decideIdleWake({
      // Don't wake a session that already ended (e.g., all teammates completed
      // between the message being queued and this handler running).
      sessionActive: heldUnderStopEpoch !== undefined
        ? (deps.stopEpoch?.(data.sessionId) ?? 0) === heldUnderStopEpoch
        : deps.isSessionActive(data.sessionId),
      hasPendingPrompt: deps.isBlockedOnUser(data.sessionId),
      turnRunning: deps.isTurnRunning?.(data.sessionId) ?? false,
    });
    if (decision.action === 'drop') {
      deps.logInfo(`[AIService] Ignoring teammate message for ended session ${data.sessionId}`);
      deps.onDropped?.(data.sessionId);
      return 'dropped';
    }
    const kind = data.kind ?? 'message';
    const hold = (reason: string): 'held' => {
      deps.holdForUser(data.sessionId, data.message, kind);
      deps.onHeld?.(data.sessionId);
      deps.logInfo(`[AIService] Holding teammate message for session ${data.sessionId}: ${reason}`);
      return 'held';
    };
    if (decision.action === 'defer') {
      return hold(decision.reason === 'turn-running'
        ? 'a turn is running; it is delivered when that turn completes'
        : 'lead is waiting on an interactive prompt');
    }
    // Every check above is re-made after each await below and at the deferred
    // send, the last synchronous point before it: a Stop or delete in between
    // drops the wake, a turn started in between gets it held again (V1-02).
    const epochAtDecision = heldUnderStopEpoch ?? deps.stopEpoch?.(data.sessionId) ?? 0;
    const stoppedSince = (): boolean => (deps.stopEpoch?.(data.sessionId) ?? 0) !== epochAtDecision;
    const drop = (when: string): 'dropped' => {
      deps.logInfo(`[AIService] Dropping teammate message for session ${data.sessionId}: the session was stopped or deleted ${when}`);
      deps.onDropped?.(data.sessionId);
      return 'dropped';
    };
    deps.logInfo(`[AIService] Teammate message while lead idle, triggering sendMessage for session ${data.sessionId}`);
    // Load with the workspace that owns the session row. The turn's path can be
    // a worktree the agent cd'd into and was adopted only in memory; loading
    // with it is rejected as cross-workspace, and the wake was lost.
    const workspacePath = (await deps.resolveOwnerWorkspacePath(data.sessionId)) ?? deps.turnWorkspacePath();
    // Only a Stop or delete cancels it. A session reset to idle meanwhile (its
    // turn ended, or Send now cleared a stuck state) still gets it (V1-18).
    if (stoppedSince()) return drop('while its workspace was resolved');
    if (deps.isTurnRunning?.(data.sessionId)) return hold('a turn started while its workspace was resolved');
    const reservation = deps.reserveTurn?.(data.sessionId);
    // startSession below marks the session running; anything that stops the
    // send from starting must undo that or the session reads as running forever.
    const abandon = (message: string, error: unknown) => {
      // The wake's own turn, or one started since, owns the state once it began.
      const ownsState = !reservation?.superseded();
      reservation?.cancel();
      deps.logError(message, error);
      deps.onDropped?.(data.sessionId);
      if (!ownsState) return;
      deps.endSession(data.sessionId).catch((endError) => {
        deps.logError('[AIService] Failed to end session after abandoned idle wake', endError);
      });
    };
    const supersededByTurn = (): boolean => reservation ? reservation.superseded() : (deps.isTurnRunning?.(data.sessionId) ?? false);
    // A Stop after startSession: the session must end again, not stay running,
    // unless a turn started since owns its state now.
    const dropAfterStart = (when: string): 'dropped' => {
      const ownsState = !supersededByTurn();
      reservation?.cancel();
      if (ownsState) {
        deps.endSession(data.sessionId).catch((endError) => {
          deps.logError('[AIService] Failed to end session after a stopped idle wake', endError);
        });
      }
      return drop(when);
    };
    try {
      // Mark the session running so the UI shows the stop button before the
      // deferred send starts. startSession is idempotent.
      await deps.startSession({ sessionId: data.sessionId, workspacePath });
      if (stoppedSince()) return dropAfterStart('while it was being started');
      if (supersededByTurn()) {
        reservation?.cancel();
        return hold('a turn started while it was being started');
      }

      const targetWindow = deps.findWindow(workspacePath);
      if (!targetWindow || targetWindow.isDestroyed()) {
        abandon('[AIService] No window for idle wake', new Error(`No window for workspace ${workspacePath}`));
        return 'abandoned';
      }
      deps.defer(() => {
        if (stoppedSince()) {
          dropAfterStart('before its send');
          return;
        }
        if (supersededByTurn()) {
          reservation?.cancel();
          hold('a turn started before its send');
          return;
        }
        deps.sendMessage(targetWindow, data.message, data.sessionId, workspacePath)
          .catch((err) => {
            abandon('[AIService] Failed to process teammate message while idle', err);
          })
          // The send's turn takes the reservation when it begins; one that
          // never began (an early return) must not leave it behind.
          .finally(() => reservation?.cancel());
      });
      return 'started';
    } catch (error) {
      abandon('[AIService] Failed to handle teammate message while idle', error);
      return 'abandoned';
    }
  };
}

/**
 * What a release does with held items after handing them to the listener:
 * remove them when a turn started or a Stop cancelled them ('dropped' is only
 * returned for a Stop, a destroyed provider, or an ended session on an unheld
 * wake), let the listener's own re-hold replace them ('held'), and otherwise
 * keep them for the next release.
 */
export function heldWakeReleaseOutcome(outcome: TeammateIdleWakeOutcome): boolean | 'held' {
  return outcome === 'started' ? true : outcome === 'held' ? 'held' : outcome === 'dropped';
}
