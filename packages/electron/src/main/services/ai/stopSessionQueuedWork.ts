import { BrowserWindow } from 'electron';
import { getExtensionPanelPromptSource, getExtensionWidgetPromptSource, getMcpAppPromptSource } from '@nimbalyst/runtime/ai/server/promptAttribution';
import { logger } from '../../utils/logger';
import { beginSessionStop } from './sessionStopGeneration';
import {
  claudeCliEnterWrittenSince,
  claudeCliTypingSettled,
  claudeCliUserEnteredSince,
} from './claudeCliTurnTracker';
import type { QueuedPrompt } from '../PGLiteQueuedPromptsStore';

/**
 * What a user Stop takes out of a session besides its running turn (#1744):
 * every pending queued prompt (marked stopped, not deleted) and every
 * scheduled wakeup that could still fire. Without this, the queue driver saw
 * the stopped turn's `session:interrupted` as idle and started the next
 * queued prompt right after Stop, and a scheduled wakeup fired later.
 *
 * Only the user's Stop calls this. Send now and `send_prompt` with
 * `interrupt: true` interrupt the turn to run a prompt and keep the queue.
 */
export interface StoppedQueuedWork {
  stoppedPrompts: QueuedPrompt[];
  cancelledWakeupIds: string[];
}

/** Renderer event carrying the prompts a Stop took out of a session's queue. */
export const QUEUED_PROMPTS_STOPPED_CHANNEL = 'ai:queuedPromptsStopped';

export async function stopSessionQueuedWork(sessionId: string): Promise<StoppedQueuedWork> {
  const result: StoppedQueuedWork = { stoppedPrompts: [], cancelledWakeupIds: [] };

  try {
    const { getQueuedPromptsStore } = await import('../RepositoryManager');
    result.stoppedPrompts = await getQueuedPromptsStore().stopAllPendingForSession(sessionId);
  } catch (error) {
    logger.main.error(`[AIService] Stop: failed to stop queued prompts for ${sessionId} (#1744):`, error);
  }

  try {
    const { SessionWakeupScheduler } = await import('../SessionWakeupScheduler');
    const cancelled = await SessionWakeupScheduler.getInstance().cancelActiveForSession(sessionId);
    result.cancelledWakeupIds = cancelled.map((row) => row.id);
  } catch (error) {
    logger.main.error(`[AIService] Stop: failed to cancel scheduled wakeups for ${sessionId} (#1744):`, error);
  }

  if (result.stoppedPrompts.length > 0 || result.cancelledWakeupIds.length > 0) {
    logger.main.info(
      `[AIService] Stop: session ${sessionId} -- ${result.stoppedPrompts.length} queued prompt(s) marked stopped, ${result.cancelledWakeupIds.length} scheduled wakeup(s) cancelled (#1744)`,
    );
  }

  broadcastStoppedPrompts(sessionId, result.stoppedPrompts);

  return result;
}

/**
 * Tell renderers these prompts were stopped: they leave the queue list and are
 * listed as stopped. Also used by a dispatch that claimed a prompt and then
 * declined to send it because a Stop covered it (#1744).
 */
export function broadcastStoppedPrompts(
  sessionId: string,
  rows: ReadonlyArray<{
    id: string;
    prompt?: string | null;
    createdAt?: number;
    attachments?: unknown[] | null;
    documentContext?: { promptProvenance?: unknown } | null;
  }>,
): void {
  if (rows.length === 0) return;
  const payload = {
    sessionId,
    prompts: rows.map((row) => {
      const widget = getExtensionWidgetPromptSource(row.documentContext?.promptProvenance);
      const panel = getExtensionPanelPromptSource(row.documentContext?.promptProvenance);
      const app = getMcpAppPromptSource(row.documentContext?.promptProvenance);
      return {
        id: row.id,
        prompt: row.prompt ?? '',
        timestamp: row.createdAt,
        attachments: row.attachments,
        ...(widget && { widgetSender: { extensionId: widget.extensionId } }),
        ...(panel && { panelSender: { extensionId: panel.extensionId } }),
        ...(app && { mcpAppSender: { serverName: app.serverName } }),
      };
    }),
  };
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(QUEUED_PROMPTS_STOPPED_CHANNEL, payload);
  }
}

/**
 * Desktop Stop on a Claude Code CLI (terminal) session. The Stop button sends
 * the escalating terminal interrupt (`claude-cli:interrupt`), not
 * `ai:cancelRequest`, so this is where that Stop ends the queue and wakeups
 * too (#1744). They are stopped before the interrupt: once the CLI goes idle,
 * the PID-idle flusher types the next pending prompt into it.
 */
/** What the CLI interrupt is told about this Stop (#1744). */
export interface ClaudeCliStopInterruptOptions {
  /**
   * Our own submit wrote Enter for this session during this Stop or within
   * CLI_JUST_SUBMITTED_WINDOW_MS before it. The PID file may still read idle;
   * the interrupt waits for that turn rather than skipping it.
   */
  justSubmitted: boolean;
  /**
   * True once the user has pressed Enter in the CLI terminal themselves since
   * this Stop began. A turn that shows running after that may be one they
   * started after asking for the Stop, so the wait for a just-submitted turn
   * gives up without writing anything.
   */
  abandoned: () => boolean;
}

/** How long before a Stop our own Enter still counts as "just submitted". */
export const CLI_JUST_SUBMITTED_WINDOW_MS = 3000;

export async function stopClaudeCliTurn<R>(
  sessionId: string,
  interrupt: (sessionId: string, options: ClaudeCliStopInterruptOptions) => Promise<R>,
): Promise<R> {
  const stopBeganAt = Date.now();
  // Held through the interrupt: the CLI going idle is what flushes the queue.
  const endStop = beginSessionStop(sessionId);
  try {
    return await runClaudeCliStop(sessionId, interrupt, stopBeganAt);
  } finally {
    endStop();
  }
}

async function runClaudeCliStop<R>(
  sessionId: string,
  interrupt: (sessionId: string, options: ClaudeCliStopInterruptOptions) => Promise<R>,
  stopBeganAt: number,
): Promise<R> {
  const { stoppedPrompts } = await stopSessionQueuedWork(sessionId);
  if (stoppedPrompts.length > 0) {
    try {
      const [{ publishQueuedPromptsToSync }, { getSyncProvider }, { getQueuedPromptsStore }] = await Promise.all([
        import('./queuedPromptSyncPublisher'),
        import('../SyncManager'),
        import('../RepositoryManager'),
      ]);
      await publishQueuedPromptsToSync(
        {
          listPending: (id) => getQueuedPromptsStore().listPending(id),
          getSyncProvider,
          logWarn: (message) => logger.main.warn(message),
        },
        sessionId,
      );
    } catch (error) {
      logger.main.error(`[AIService] Stop: queue sync publish failed for ${sessionId} (#1744):`, error);
    }
  }
  // A queued prompt being typed when this Stop began is typed whole (one
  // unit). Wait for its Enter so the interrupt lands on the turn it starts,
  // never between its bytes.
  await claudeCliTypingSettled(sessionId);
  const justSubmitted = claudeCliEnterWrittenSince(sessionId, stopBeganAt - CLI_JUST_SUBMITTED_WINDOW_MS);
  // The interrupt waits a bounded time for that turn to show running and
  // writes only then. If it never does within the wait, nothing is written
  // and nothing stays pending after this Stop returns: a deferred interrupt
  // could not tell that turn from one the user starts next, and interrupting
  // the user's own work is the worse outcome. A turn that starts later is
  // stopped by pressing Stop again.
  const result = await interrupt(sessionId, {
    justSubmitted,
    abandoned: () => claudeCliUserEnteredSince(sessionId, stopBeganAt),
  });
  return result;
}
