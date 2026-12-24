import type { DocumentContext } from '@nimbalyst/runtime/ai/server/types';
import { projectPromptPermission, PROJECT_TASK_REVOKED, reportRejectedProjectPrompt } from '../projectAsk/projectPromptPermission';
import { attributeQueuedPrompt } from '@nimbalyst/runtime/ai/server/promptAttribution';
import { releaseUndeliveredClaim } from './releaseUndeliveredClaim';
import { mergeClaimedRun, selectCoalescibleRun } from './coalesceQueuedPrompts';
import {
  isSessionStopping,
  runWhenSessionStopEnds,
  sessionStopGeneration,
  stoppedSince,
} from './sessionStopGeneration';
import { QUEUED_PROMPT_STOPPED_MESSAGE } from '../PGLiteQueuedPromptsStore';

/**
 * The per-session "a queued-prompt chain is running" guard, as an ownership lease.
 *
 * #1018: this used to be a bare `Set<string>`, and every dispatch released it in
 * its `finally` with an unconditional `delete(sessionId)`. When an interrupt
 * displaced an in-flight dispatch with a priority prompt, the displaced dispatch
 * eventually settled and deleted a guard the priority prompt now held — so an
 * ordinary FIFO prompt could be claimed and sent while the priority prompt was
 * still executing. Releasing now requires still being the owner.
 *
 * Extends `Set<string>` so every existing `.has(sessionId)` reader keeps working
 * unchanged, including the seven reads in MessageStreamingHandler.
 */
export class SessionProcessingGuard extends Set<string> {
  private owners = new Map<string, symbol>();
  private claims = new Set<string>();

  override has(sessionId: string): boolean {
    return this.claims.has(sessionId) || super.has(sessionId);
  }

  /** Reserve before storage awaits, including when a live drain bypasses the turn guard. */
  beginClaim(sessionId: string): boolean {
    if (this.claims.has(sessionId)) return false;
    this.claims.add(sessionId);
    return true;
  }

  endClaim(sessionId: string): void {
    this.claims.delete(sessionId);
  }

  /** Take the guard for `sessionId`; the returned token is required to release it. */
  acquire(sessionId: string): symbol {
    const token = Symbol(sessionId);
    this.owners.set(sessionId, token);
    this.add(sessionId);
    return token;
  }

  /** Release only if `token` is still the owner. Returns whether it released. */
  releaseIfOwner(sessionId: string, token: symbol): boolean {
    if (this.owners.get(sessionId) !== token) return false;
    return this.delete(sessionId);
  }

  /**
   * Unconditional release, used by the authoritative cancel/interrupt paths.
   * Clearing the owner is what makes the displaced dispatch's later
   * `releaseIfOwner` a no-op rather than a release of whoever came next.
   */
  override delete(sessionId: string): boolean {
    this.owners.delete(sessionId);
    return super.delete(sessionId);
  }
}

export interface ClaimedQueuedPrompt {
  id: string;
  prompt: string;
  createdAt?: number;
  attachments?: unknown[] | null;
  documentContext?: DocumentContext | null;
}

export interface QueuedPromptStoreLike {
  listPending(sessionId: string): Promise<ClaimedQueuedPrompt[]>;
  claim(promptId: string): Promise<ClaimedQueuedPrompt | null>;
  releaseClaim?(promptId: string): Promise<void>;
  complete(promptId: string): Promise<void>;
  fail(promptId: string, errorMessage: string): Promise<void>;
}

interface DispatchClaimedQueuedPromptOptions {
  signal?: AbortSignal;
  claimed: ClaimedQueuedPrompt;
  /**
   * Every row this turn delivers. Defaults to `[claimed.id]`; a coalesced run
   * passes all of its ids so complete/fail settle the whole batch rather than
   * leaving the merged-away rows stuck in `executing`.
   */
  claimedIds?: string[];
  continueQueuedPromptChain: (
    sessionId: string,
    workspacePath: string,
    targetWindow: Electron.BrowserWindow,
    source: string,
  ) => Promise<void>;
  logError: (message: string, error: unknown) => void;
  onAfterSettled?: () => Promise<void>;
  onChainSettled?: (payload: { sessionId: string; workspacePath: string; source: string }) => Promise<void>;
  onPromptClaimed: (payload: { sessionId: string; promptId: string }) => void;
  processingSet: SessionProcessingGuard;
  queueStore: QueuedPromptStoreLike;
  sendMessageHandler: (
    event: Electron.IpcMainInvokeEvent,
    message: string,
    documentContext?: DocumentContext,
    sessionId?: string,
    workspacePath?: string,
  ) => Promise<{ content: string; stopped?: boolean }>;
  sessionId: string;
  source: string;
  startSession: (options: { sessionId: string; workspacePath: string }) => Promise<void>;
  targetWindow: Electron.BrowserWindow;
  workspacePath: string;
  /** The provider started (or is about to start) a turn of its own, e.g. a background-task wake. */
  isLeadTurnPending?: () => boolean;
  logInfo?: (message: string) => void;
  /** `sessionStopGeneration` when the prompt was claimed; read at entry when omitted (#1744). */
  stopGeneration?: number;
  /** The claimed rows in full, so a Stop that covers them can list them as stopped. */
  claimedRows?: ClaimedQueuedPrompt[];
  /** Rows this dispatch claimed and then marked stopped because a Stop covered them (#1744). */
  onPromptsStopped?: (sessionId: string, rows: ClaimedQueuedPrompt[]) => void;
}

/**
 * Mark rows this dispatch claimed as stopped: a Stop covered them, and it may
 * have finished its sweep before the claim landed, which leaves them
 * `executing` with nobody to settle them (#1744).
 */
async function markClaimedRowsStopped(
  queueStore: QueuedPromptStoreLike,
  sessionId: string,
  rows: ClaimedQueuedPrompt[],
  logError: (message: string, error: unknown) => void,
  onPromptsStopped?: (sessionId: string, rows: ClaimedQueuedPrompt[]) => void,
): Promise<void> {
  for (const row of rows) {
    await queueStore.fail(row.id, QUEUED_PROMPT_STOPPED_MESSAGE).catch((error) =>
      logError(`[AIService] Failed to mark stopped prompt ${row.id}:`, error));
  }
  try {
    onPromptsStopped?.(sessionId, rows);
  } catch (error) {
    logError('[AIService] Failed to announce stopped prompts:', error);
  }
}

export async function dispatchClaimedQueuedPrompt(
  options: DispatchClaimedQueuedPromptOptions,
): Promise<void> {
  const {
    claimed,
    claimedIds,
    continueQueuedPromptChain,
    logError,
    onAfterSettled,
    onChainSettled,
    onPromptClaimed,
    processingSet,
    queueStore,
    sendMessageHandler,
    sessionId,
    source,
    startSession,
    targetWindow,
    workspacePath,
    isLeadTurnPending,
    logInfo,
  } = options;

  const settleIds = claimedIds && claimedIds.length > 0 ? claimedIds : [claimed.id];
  const isProjectAllowed = await projectPromptPermission(sessionId, claimed);
  const rejectProject = async () => {
    for (const id of settleIds) await queueStore.fail(id, PROJECT_TASK_REVOKED);
    await reportRejectedProjectPrompt(sessionId);
  };
  if (!isProjectAllowed()) { await rejectProject(); return; }
  // #1744: a user Stop after the claim marked these rows stopped. Every await
  // below can resume after one, so the send and the settle check it again.
  const stopGeneration = options.stopGeneration ?? sessionStopGeneration(sessionId);
  const stoppedSinceClaim = () => stoppedSince(sessionId, stopGeneration);

  // #1018: hold the guard as a lease. An interrupt can drop it and hand the
  // session to a priority prompt while this dispatch is still in flight, so the
  // release below must check it is still the owner.
  const guardToken = processingSet.acquire(sessionId);

  try {
    await startSession({ sessionId, workspacePath });
  } catch (error) {
    processingSet.releaseIfOwner(sessionId, guardToken);
    throw error;
  }

  // Announce every merged row, not just the head, so the renderer clears the
  // whole run from the queue list instead of leaving stale entries on screen.
  for (const promptId of settleIds) {
    onPromptClaimed({ sessionId, promptId });
  }

  const docContext = {
    ...(claimed.documentContext || {}),
    queuedPromptId: claimed.id,
    attachments: claimed.attachments,
    // handle() checks it again before the turn reaches the provider.
    queuedStopGeneration: stopGeneration,
  } as DocumentContext;

  setImmediate(async () => {
    try {
      const mockEvent = {
        sender: targetWindow.webContents,
        senderFrame: targetWindow.webContents.mainFrame,
      } as Electron.IpcMainInvokeEvent;

      if (options.signal?.aborted) {
        for (const id of settleIds) {
          await releaseUndeliveredClaim(queueStore, id).catch(error =>
            logError(`[AIService] Failed to release cancelled claim ${id}:`, error));
        }
        return;
      }
      if (stoppedSinceClaim()) {
        logInfo?.(`[AIService] ${source}: session ${sessionId} was stopped after prompt ${claimed.id} was claimed; not sending it (#1744)`);
        const rows = options.claimedRows ?? settleIds.map((id) => (id === claimed.id ? claimed : { id, prompt: '' }));
        await markClaimedRowsStopped(queueStore, sessionId, rows, logError, options.onPromptsStopped);
        return;
      }
      const prompt = attributeQueuedPrompt(claimed.prompt, docContext.promptProvenance);
      if (!isProjectAllowed()) { await rejectProject(); return; }
      const result = await sendMessageHandler(mockEvent, prompt, docContext, sessionId, workspacePath);
      if (result?.stopped) {
        // handle() noticed the Stop before recording the message: nothing was
        // sent, so the rows end stopped rather than completed.
        logInfo?.(`[AIService] ${source}: prompt ${claimed.id} was not sent; a Stop covered it (#1744)`);
        const rows = options.claimedRows ?? settleIds.map((id) => (id === claimed.id ? claimed : { id, prompt: '' }));
        await markClaimedRowsStopped(queueStore, sessionId, rows, logError, options.onPromptsStopped);
        return;
      }
      for (const promptId of settleIds) {
        await queueStore.complete(promptId);
      }
    } catch (queueError) {
      // A Stop during the turn's setup cancels it; the rows keep the state
      // Stop gave them rather than reading as failed.
      if (stoppedSinceClaim()) {
        logInfo?.(`[AIService] ${source}: prompt ${claimed.id} ended by a Stop (#1744)`);
        // Setup was cancelled before the provider was called: nothing was
        // sent, so the rows end stopped. Any other error after a Stop is the
        // aborted turn of a prompt that was sent; its rows keep Stop's state.
        if (queueError instanceof Error && queueError.name === 'TurnSetupCancelledError') {
          const rows = options.claimedRows ?? settleIds.map((id) => (id === claimed.id ? claimed : { id, prompt: '' }));
          await markClaimedRowsStopped(queueStore, sessionId, rows, logError, options.onPromptsStopped);
        }
        return;
      }
      logError(`[AIService] Failed to process queued prompt ${claimed.id}:`, queueError);
      for (const promptId of settleIds) {
        await queueStore.fail(
          promptId,
          queueError instanceof Error ? queueError.message : 'Unknown error',
        );
      }
    } finally {
      // Only release if this dispatch still owns the guard: if an interrupt
      // displaced it, the priority prompt that replaced it is still running and
      // releasing here would let the FIFO continuation start a second turn
      // underneath it (#1018).
      const released = processingSet.releaseIfOwner(sessionId, guardToken);
      // A replacement dispatch owns continuation and settlement as well as
      // the guard. A displaced turn must not report the child finished.
      if (!released && processingSet.has(sessionId)) return;
      // NIM-7428: the turn ended by waking the session with background-task
      // results. That wake turn's own completion continues the queue, ends the
      // session and reports to the parent; doing it here would end a running
      // session, or send a prompt that aborts the wake and drops its results.
      if (isLeadTurnPending?.()) {
        logInfo?.(`[AIService] ${source} finally: session ${sessionId} woke for background results; its wake turn owns the queue`);
        return;
      }
      try {
        if (!options.signal?.aborted) await continueQueuedPromptChain(
          sessionId,
          workspacePath,
          targetWindow,
          `${source} finally`,
        );
      } catch (chainErr) {
        logError(`[AIService] ${source} finally: error checking for pending prompts:`, chainErr);
      }
      // If no follow-on prompt was dispatched, the chain has fully settled.
      // The inner sendMessage's completion handler deferred endSession because
      // processingSet still contained this session (we hadn't reached this
      // delete yet), so nobody has marked the session idle. Do it now.
      if (!processingSet.has(sessionId) && onChainSettled) {
        try {
          await onChainSettled({ sessionId, workspacePath, source });
        } catch (settledErr) {
          logError(`[AIService] ${source} finally: chain-settled hook failed:`, settledErr);
        }
      }
      if (onAfterSettled && !options.signal?.aborted) {
        try {
          await onAfterSettled();
        } catch (afterErr) {
          logError(`[AIService] ${source} finally: post-settle hook failed:`, afterErr);
        }
      }
    }
  });
}

interface TryClaimAndDispatchNextQueuedPromptOptions {
  signal?: AbortSignal;
  continueQueuedPromptChain: DispatchClaimedQueuedPromptOptions['continueQueuedPromptChain'];
  logError: DispatchClaimedQueuedPromptOptions['logError'];
  logInfo: (message: string) => void;
  onAfterSettled?: DispatchClaimedQueuedPromptOptions['onAfterSettled'];
  onChainSettled?: DispatchClaimedQueuedPromptOptions['onChainSettled'];
  onPromptClaimed: DispatchClaimedQueuedPromptOptions['onPromptClaimed'];
  processingSet: SessionProcessingGuard;
  queueStore: QueuedPromptStoreLike;
  sendMessageHandler: DispatchClaimedQueuedPromptOptions['sendMessageHandler'] | null;
  sessionId: string;
  source: string;
  startSession: DispatchClaimedQueuedPromptOptions['startSession'];
  resolveLiveWindow?: (workspacePath: string) => Electron.BrowserWindow | null;
  targetWindow: Electron.BrowserWindow | null;
  workspacePath: string;
  /** Session title for an agent row's origin label; undefined falls back to a short id. */
  resolveSessionTitle?: (id: string) => Promise<string | undefined>;
  /** True when a draining turn holds the guard but its live query can take this prompt. */
  canBypassChainGuard?: () => boolean;
  isLeadTurnPending?: DispatchClaimedQueuedPromptOptions['isLeadTurnPending'];
  onPromptsStopped?: DispatchClaimedQueuedPromptOptions['onPromptsStopped'];
}

export async function tryClaimAndDispatchNextQueuedPrompt(
  options: TryClaimAndDispatchNextQueuedPromptOptions,
): Promise<boolean> {
  const {
    continueQueuedPromptChain,
    logError,
    logInfo,
    onAfterSettled,
    onChainSettled,
    onPromptClaimed,
    processingSet,
    queueStore,
    sendMessageHandler,
    sessionId,
    source,
    startSession,
    resolveLiveWindow,
    targetWindow,
    workspacePath,
    canBypassChainGuard,
    resolveSessionTitle,
    isLeadTurnPending,
  } = options;

  const liveWindow =
    targetWindow && !targetWindow.isDestroyed()
      ? targetWindow
      : resolveLiveWindow?.(workspacePath) ?? null;

  if (!liveWindow || liveWindow.isDestroyed()) {
    logInfo(`[AIService] ${source}: no live window available to continue queued prompts for session ${sessionId}`);
    return false;
  }

  if (processingSet.has(sessionId) && !canBypassChainGuard?.()) {
    logInfo(`[AIService] ${source}: session ${sessionId} already processing a queued prompt, skipping`);
    return false;
  }

  if (!processingSet.beginClaim(sessionId)) return false;
  try {
    const pendingPrompts = await queueStore.listPending(sessionId);
    if (pendingPrompts.length === 0) {
      // logInfo(`[AIService] ${source}: no pending prompts for session ${sessionId}`);
      return false;
    }

    // Consecutive rows that can share a turn deliver as one, user and agent
    // alike; slash commands and rows with differing context keep their own.
    // See coalesceQueuedPrompts.ts.
    const run = selectCoalescibleRun(pendingPrompts);
    const nextPrompt = run[0];
    logInfo(`[AIService] ${source}: processing prompt ${nextPrompt.id} for session ${sessionId}`);

    if (options.signal?.aborted) return false;
    // #1744: nothing is claimed while a Stop is running. Its sweep owns what is
    // pending now; anything queued after the sweep is dispatched once it ends.
    if (isSessionStopping(sessionId)) {
      logInfo(`[AIService] ${source}: a Stop is running for session ${sessionId}; dispatching once it ends (#1744)`);
      runWhenSessionStopEnds(sessionId, 'queued-prompt-dispatch', () =>
        tryClaimAndDispatchNextQueuedPrompt(options).catch((error) =>
          logError(`[AIService] ${source}: dispatch after Stop failed:`, error)));
      return false;
    }
    // Read at the same point as the check above: a Stop that begins from here
    // on changes it, and owns what this claims.
    const stopGeneration = sessionStopGeneration(sessionId);
    if (!(await projectPromptPermission(sessionId, nextPrompt))()) {
      await queueStore.fail(nextPrompt.id, PROJECT_TASK_REVOKED);
      await reportRejectedProjectPrompt(sessionId);
      return false;
    }
    const claimedHead = await queueStore.claim(nextPrompt.id);
    if (!claimedHead) {
      logInfo(`[AIService] ${source}: prompt ${nextPrompt.id} already claimed`);
      return false;
    }

    // Claim the tail one row at a time. A row that fails to claim was taken by
    // another drainer, so stop extending rather than skipping over it -- pulling
    // the row behind it forward would deliver the run out of order.
    const claimedRun = [claimedHead];
    for (const queued of run.slice(1)) {
      if (options.signal?.aborted) break;
      const claimedNext = await queueStore.claim(queued.id);
      if (!claimedNext) break;
      claimedRun.push(claimedNext);
    }

    const originIds = [...new Set(claimedRun.flatMap((row) => {
      const provenance = row.documentContext?.promptProvenance;
      return provenance?.actor === 'agent' && provenance.originSessionId ? [provenance.originSessionId] : [];
    }))];
    const titles = new Map(await Promise.all(originIds.map(async (id) => {
      try { return [id, await resolveSessionTitle?.(id)] as const; }
      catch (error) { logError(`[AIService] ${source}: session title lookup failed for ${id}`, error); return [id, undefined] as const; }
    })));
    const claimed = mergeClaimedRun(claimedRun, (id) => titles.get(id));
    const claimedIds = claimedRun.map((row) => row.id);

    if (claimedRun.length > 1) {
      logInfo(`[AIService] ${source}: coalesced ${claimedRun.length} queued prompts into one turn for session ${sessionId}`);
    }

    if (options.signal?.aborted) {
      for (const id of claimedIds) await releaseUndeliveredClaim(queueStore, id);
      return false;
    }
    if (stoppedSince(sessionId, stopGeneration)) {
      logInfo(`[AIService] ${source}: session ${sessionId} was stopped while claiming; not dispatching (#1744)`);
      await markClaimedRowsStopped(queueStore, sessionId, claimedRun, logError, options.onPromptsStopped);
      return false;
    }
    if (!sendMessageHandler) {
      for (const promptId of claimedIds) {
        await queueStore.fail(promptId, 'sendMessageHandler not initialized');
      }
      logError('[AIService] Failed to process queued prompt because sendMessageHandler is not initialized', new Error('sendMessageHandler not initialized'));
      return false;
    }

    await dispatchClaimedQueuedPrompt({
      signal: options.signal,
      stopGeneration,
      claimedRows: claimedRun,
      onPromptsStopped: options.onPromptsStopped,
      claimed,
      claimedIds,
      continueQueuedPromptChain,
      logError,
      onAfterSettled,
      onChainSettled,
      onPromptClaimed,
      processingSet,
      queueStore,
      sendMessageHandler,
      sessionId,
      source,
      startSession,
      targetWindow: liveWindow,
      workspacePath,
      isLeadTurnPending,
      logInfo,
    });

    return true;
  } finally {
    processingSet.endClaim(sessionId);
  }
}
