/**
 * One queued-prompt drive attempt, expressed as pure decision logic.
 *
 * The ordering here is load-bearing:
 *  1. Look for work BEFORE resolving a window — a spurious drive must never
 *     auto-open a project just to find there was nothing to send.
 *  2. Busy checks before window resolution, for the same reason.
 *  3. A dispatcher that declines while rows are still pending defers rather
 *     than reporting "nothing to do" — that silent `false` is the failure mode
 *     the queue driver exists to remove (#962).
 */

import type { DriveOutcome, DriveReason } from './QueueDriveService';

export type WindowResolution<W> =
  | { kind: 'window'; window: W; opened: boolean }
  | { kind: 'deferred'; reason: 'no-window' }
  | { kind: 'terminal'; reason: 'workspace-missing' };

export interface QueueDriveAttemptDeps<W> {
  /** Ids of the session's pending rows, oldest first. */
  listPendingIds(sessionId: string): Promise<string[]>;
  /** Is a queued-prompt chain already running for this session? */
  isChainActive(sessionId: string): boolean;
  /** Is the session mid-turn (running or streaming)? */
  isSessionBusy(sessionId: string): boolean;
  /**
   * Has the session's turn answered and is it only draining background tasks
   * on a live query that can take the next prompt? Overrides both busy checks.
   */
  canDispatchIntoDrain?(sessionId: string): boolean;
  /**
   * Is the session's turn blocked on a question the user has not answered?
   * Holds the queue even when the turn would otherwise accept a follow-up:
   * a dispatched human turn supersedes the question (NIM-7512). Only an
   * explicit send-now goes past it.
   */
  isAwaitingUserInput?(sessionId: string): boolean;
  /**
   * #1682: a `developer_git_commit_proposal` call is in flight. Holds the queue
   * even for send-now; the deferred send-now replays once the call settles.
   */
  isCommitProposalInFlight?(sessionId: string): boolean;
  /** Is a question from another project, or the answer to one, still pending? */
  hasPendingProjectAsk?(sessionId: string): Promise<boolean>;
  resolveWindow(workspacePath: string, allowAutoOpen: boolean): Promise<WindowResolution<W>>;
  failAllPending(sessionId: string, errorMessage: string): Promise<number>;
  dispatch(input: { sessionId: string; workspacePath: string; window: W; reason: DriveReason }): Promise<boolean>;
  /** Informational log for a routine deferral (expected backpressure). */
  logInfo?(message: string): void;
  logWarn(message: string): void;
}

/**
 * Only a remote-originated delivery may open a window, or a question between
 * projects and its answer (ask_project), which the asked project's user allowed.
 * Retries of that drive run under other reasons; `projectAsk` carries its
 * permission to them, for as long as such a prompt is pending.
 * Boot recovery must not race window restore into a wall of duplicate windows,
 * and a scheduled wakeup keeps its existing "wait until the user opens the project" contract.
 */
export function allowsAutoOpen(reason: DriveReason): boolean {
  return reason === 'mobile-control' || reason === 'mobile-index' || reason === 'send-now' || reason === 'project-ask';
}

export function isProjectAskPrompt(row: { documentContext?: { promptProvenance?: { origin?: string } } | null }): boolean {
  const origin = row.documentContext?.promptProvenance?.origin;
  return origin === 'project-question' || origin === 'project-answer';
}

export async function runQueueDriveAttempt<W>(
  deps: QueueDriveAttemptDeps<W>,
  input: { sessionId: string; workspacePath: string; reason: DriveReason; projectAsk?: boolean },
): Promise<DriveOutcome> {
  const { sessionId, workspacePath, reason, projectAsk } = input;

  const pendingIds = await deps.listPendingIds(sessionId);
  if (pendingIds.length === 0) {
    return { kind: 'nothing-pending' };
  }

  const blockedCondition = ():
    | 'commit-in-flight'
    | 'awaiting-user-input'
    | 'session-busy'
    | null => {
    if (deps.isCommitProposalInFlight?.(sessionId)) return 'commit-in-flight';
    if (reason !== 'send-now' && deps.isAwaitingUserInput?.(sessionId)) return 'awaiting-user-input';
    if ((deps.isChainActive(sessionId) || deps.isSessionBusy(sessionId)) && !deps.canDispatchIntoDrain?.(sessionId)) {
      return 'session-busy';
    }
    return null;
  };
  const deferFor = (condition: string): DriveOutcome => {
    deps.logInfo?.(
      `[AIService] queue drive (${reason}): session ${sessionId} pending=${pendingIds.join(',')} blocked by ${condition}`,
    );
    return { kind: 'deferred', reason: 'session-busy' };
  };
  const blocked = blockedCondition();
  if (blocked) return deferFor(blocked);

  const mayOpen = (reason !== 'project-ask' && allowsAutoOpen(reason))
    || ((reason === 'project-ask' || !!projectAsk) && !!await deps.hasPendingProjectAsk?.(sessionId));
  const resolved = await deps.resolveWindow(workspacePath, mayOpen);
  if (resolved.kind === 'terminal') {
    const failed = await deps.failAllPending(
      sessionId,
      `Project folder is no longer available at ${workspacePath}`,
    );
    deps.logWarn(
      `[AIService] queue drive (${reason}): workspace missing for session ${sessionId}; failed ${failed} pending prompt(s)`,
    );
    return { kind: 'failed', reason: 'workspace-missing' };
  }
  if (resolved.kind === 'deferred') {
    return { kind: 'deferred', reason: 'no-window' };
  }

  // Window resolution can yield while a question, commit, or another turn starts.
  if (reason === 'held-report') {
    const heldBy = blockedCondition();
    if (heldBy) return deferFor(heldBy);
  }
  const dispatched = await deps.dispatch({
    sessionId,
    workspacePath,
    window: resolved.window,
    reason,
  });
  if (dispatched) {
    return { kind: 'dispatched', promptId: pendingIds[0] };
  }

  // The dispatcher declined (row claimed elsewhere, CLI mid-turn, ...).
  // Re-arm if rows remain rather than stranding them.
  const stillPending = await deps.listPendingIds(sessionId);
  return stillPending.length > 0
    ? { kind: 'deferred', reason: 'session-busy' }
    : { kind: 'nothing-pending' };
}
