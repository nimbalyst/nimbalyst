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
import { getTerminalSessionManager } from '../TerminalSessionManager';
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
 * without typing anything, e.g. because a Stop covered its prompt, and the CLI
 * is then already idle: no later idle transition would come to deliver a
 * prompt queued meanwhile. So the flush in flight runs the latest request when
 * it ends without typing. When it did type, the CLI is running and its next
 * idle transition flushes as usual.
 */
const flushRequested = new Map<string, { workspacePath: string; heldReportSignal?: AbortSignal }>();

/**
 * Flush again for a session, for the two follow-ups above (a request the
 * guard deferred, and the retry after a Stop). Types only into an idle CLI,
 * as `dispatchQueuedPromptToClaudeCli` does before it kicks a flush.
 */
async function flushAgainIfIdle(sessionId: string, workspacePath: string, heldReportSignal?: AbortSignal): Promise<void> {
  try {
    const live = await getTerminalSessionManager().getClaudeCliLiveTurnState(sessionId);
    if (live !== 'idle') return;
    await flushNextClaudeCliQueuedPromptForSession(sessionId, workspacePath, heldReportSignal);
  } catch (error) {
    console.warn('[ClaudeCliQueueFlush] follow-up flush failed:', error);
  }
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
        retryAfterStop: () => flushAgainIfIdle(sessionId, workspacePath, heldReportSignal),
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
    if (requested && !flushed) {
      void flushAgainIfIdle(sessionId, requested.workspacePath, requested.heldReportSignal);
    }
  }
}
