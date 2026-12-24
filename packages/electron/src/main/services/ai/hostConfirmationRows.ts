/**
 * The transcript side of a host confirmation card (see
 * `mcp/tools/hostConfirmation.ts`). Separate from the part that asks, because
 * the answer handlers need it without the notification and window code.
 */

import { ipcMain } from 'electron';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { isHostConfirmationId } from '@nimbalyst/runtime/ai/server/interactivePromptTools';
import { getRequestUserInputResponseChannel } from '../../mcp/tools/interactivePromptFallback';
import { hasLiveInteractivePrompt } from '../../mcp/tools/interactivePromptLiveness';
import { persistInteractivePromptTerminalResult } from './askUserQuestionFallbackResolution';
import { broadcastMessageLogged } from './claudeCliUserPromptLog';
import { setSessionPendingPrompt } from './pendingPromptPersistence';

/** Get a host confirmation's rows on screen. */
export async function publishHostConfirmationRows(sessionId: string, provider: string, workspacePath: string): Promise<void> {
  // The agent is blocked on this call, so no provider chunk will run the
  // transcript step for these rows.
  if (TranscriptMigrationRepository.hasService()) {
    try {
      await TranscriptMigrationRepository.getService().processNewMessages(sessionId, provider);
    } catch (error) {
      console.warn('[HostConfirmation] processNewMessages failed:', error);
    }
  }
  broadcastMessageLogged(sessionId, workspacePath);
}

/**
 * Handle an answer to a confirmation whose call is gone (the app restarted
 * while the card was open). Returns null when the card is still live, or is not
 * a host confirmation at all, and the normal delivery applies.
 */
export async function closeOrphanedHostConfirmation(
  sessionId: string,
  promptId: string,
): Promise<{ message: string } | null> {
  if (!isHostConfirmationId(promptId)) return null;
  if (ipcMain.listenerCount(getRequestUserInputResponseChannel(sessionId, promptId)) > 0) return null;

  await persistInteractivePromptTerminalResult({ sessionId, questionId: promptId, answers: {}, cancelled: true });
  const session = await AISessionsRepository.get(sessionId);
  await publishHostConfirmationRows(sessionId, session?.provider ?? 'claude-code', session?.workspacePath ?? '');
  if (!hasLiveInteractivePrompt(sessionId)) void setSessionPendingPrompt(sessionId, false);
  return { message: 'The agent is no longer waiting for this answer, so nothing was changed.' };
}
