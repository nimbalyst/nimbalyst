/**
 * Production wiring for the `claude-code-cli` queue flusher (NIM-806 — input
 * integration / queued prompts).
 *
 * Binds the real `getQueuedPromptsStore()` (the SAME store the renderer and
 * mobile write to via `ai:createQueuedPrompt`) and the shared submit composer,
 * and guards against concurrent flushes for a session. Invoked from the
 * launcher's PID `idle` transition (`claudeCliLauncherSingleton`). Kept separate
 * from the pure core so the core unit-tests without pulling in electron.
 */

import { BrowserWindow } from 'electron';
import { CLI_SUBMIT_SETTLE_MS, isClaudeCliIdleNow } from './claudeCliTurnTracker';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getQueuedPromptsStore } from '../RepositoryManager';
import { getSyncProvider } from '../SyncManager';
import { submitClaudeCliPromptProduction } from './claudeCliSubmitSingleton';
import { flushNextClaudeCliQueuedPrompt } from './claudeCliQueueFlush';
import { publishQueuedPromptClaim } from './queuedPromptClaimEvents';
import { publishQueuedPromptsToSync } from './queuedPromptSyncPublisher';
import { broadcastStoppedPrompts } from './stopSessionQueuedWork';

/** Per-session guard so two close `idle` events can't double-flush. */
const flushInFlight = new Set<string>();

/**
 * A flush that met the in-flight guard (#1744). The flush in flight may end
 * with the CLI idle and nothing left to bring another idle transition: it
 * typed nothing (a Stop covered its prompt), or it typed a prompt whose turn a
 * Stop interrupted while it was still logging and publishing. So whenever a
 * request was recorded, the flush in flight runs it when it ends, whatever it
 * did itself. That attempt decides by the synchronous idle check immediately
 * before its first byte, and a row is claimed once, so nothing is typed twice
 * or into a running turn.
 */
const flushRequested = new Map<string, { workspacePath: string; heldReportSignal?: AbortSignal }>();

/** One pending re-try per session after a flush declined because the CLI was not idle. */
const busyRetryTimers = new Map<string, NodeJS.Timeout>();

/** Flush again through the guard, for a recorded request or a retry. */
async function flushAgain(sessionId: string, workspacePath: string, heldReportSignal?: AbortSignal): Promise<void> {
  try {
    await flushNextClaudeCliQueuedPromptForSession(sessionId, workspacePath, heldReportSignal);
  } catch (error) {
    console.warn('[ClaudeCliQueueFlush] follow-up flush failed:', error);
  }
}

/**
 * The flush declined because the CLI was not idle. A running turn's idle
 * transition flushes the queue, but our own Enter keeps the session "not idle"
 * for up to CLI_SUBMIT_SETTLE_MS even when the prompt starts no turn (a local
 * slash command), and then no transition comes. Try once more after that.
 */
function retryWhenSettled(sessionId: string, workspacePath: string, heldReportSignal?: AbortSignal): void {
  if (busyRetryTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    busyRetryTimers.delete(sessionId);
    void flushAgain(sessionId, workspacePath, heldReportSignal);
  }, CLI_SUBMIT_SETTLE_MS);
  timer.unref?.();
  busyRetryTimers.set(sessionId, timer);
}

/**
 * Flush the next queued prompt for a session on PID `idle`. Best-effort and
 * self-guarded — never throws into the turn-state callback.
 */
export async function flushNextClaudeCliQueuedPromptForSession(
  sessionId: string,
  workspacePath: string,
  heldReportSignal?: AbortSignal,
): Promise<boolean> {
  if (flushInFlight.has(sessionId)) {
    flushRequested.set(sessionId, { workspacePath, heldReportSignal });
    return false;
  }
  flushInFlight.add(sessionId);
  let flushed = false;
  try {
    const store = getQueuedPromptsStore();
    // This path claims rows outside AIService, so it owns its own mirror of the
    // queue to mobile — see queuedPromptSyncPublisher.ts (NIM-2402).
    const publishQueueState = () =>
      publishQueuedPromptsToSync(
        {
          listPending: (s) => store.listPending(s),
          getSyncProvider,
          logWarn: (message) => console.warn(message),
        },
        sessionId,
      );

    flushed = await flushNextClaudeCliQueuedPrompt(
      { sessionId, workspacePath },
      {
        listPending: (s) => store.listPending(s),
        resolveSessionTitle: async (id) => (await AISessionsRepository.get(id))?.title ?? undefined,
        claim: (id) => store.claim(id),
        complete: (id) => store.complete(id),
        fail: (id, m) => store.fail(id, m),
        releaseClaim: store.releaseClaim?.bind(store),
        isEligible: heldReportSignal && (async (id) => {
          if (heldReportSignal.aborted) return false;
          const recipient = await AISessionsRepository.get(id);
          return !heldReportSignal.aborted && !!recipient && !recipient.isArchived;
        }),
        submit: (input) => submitClaudeCliPromptProduction(input),
        // A Stop covered the claimed prompt: list it as stopped (#1744).
        notifyStopped: (prompt) => broadcastStoppedPrompts(sessionId, [prompt]),
        // A Stop was running: flush again through this guard once it ends.
        retryAfterStop: () => flushAgain(sessionId, workspacePath, heldReportSignal),
        isIdleNow: (id) => isClaudeCliIdleNow(id),
        onBusy: () => retryWhenSettled(sessionId, workspacePath, heldReportSignal),
        // Claimed, then the CLI turned out busy: the row is pending again.
        notifyReleased: () => {
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) win.webContents.send('ai:queuedPromptsReceived', { sessionId });
          }
          void publishQueueState();
        },
        // The flush runs from the PID-idle transition with no originating IPC
        // event, so there is no single target window; broadcasting is safe
        // because the renderer filters by sessionId (NIM-830).
        notifyClaimed: (promptId) => {
          publishQueuedPromptClaim({ sessionId, promptId });
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
              win.webContents.send('ai:promptClaimed', { sessionId, promptId });
            }
          }
          void publishQueueState();
        },
      },
    );

    // Only when a row actually moved — this runs on every PID-idle transition,
    // and an unconditional publish would be one index update per idle tick.
    if (flushed) {
      await publishQueueState();
    }
    return flushed;
  } catch (error) {
    console.warn('[ClaudeCliQueueFlush] flush failed:', error);
    return false;
  } finally {
    flushInFlight.delete(sessionId);
    const requested = flushRequested.get(sessionId);
    flushRequested.delete(sessionId);
    if (requested) {
      void flushAgain(sessionId, requested.workspacePath, requested.heldReportSignal);
    }
  }
}
