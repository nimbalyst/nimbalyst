/**
 * Ask the user yes or no before the host applies something an agent asked for,
 * whatever the permission mode.
 *
 * The card is the PromptForUserInput widget, so it already reaches the desktop
 * transcript, the CLI prompt surface and the phone. What differs from a
 * PromptForUserInput call is that the answer is a permission, not information:
 *
 * - Only an answer to this card, delivered while this call is waiting, counts.
 *   There is no session fallback and no database polling, either of which can
 *   pair an answer with a call it was not given to.
 * - The card closes when the call ends (stopped, timed out, abandoned). A late
 *   click is refused instead of resuming the agent with a yes nothing applied.
 * - It is not offered to the voice agent, which would be a model relaying the
 *   permission.
 */

import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { HOST_CONFIRMATION_ID_PREFIX } from '@nimbalyst/runtime/ai/server/interactivePromptTools';
import { notificationService } from '../../services/NotificationService';
import { persistInteractivePromptTerminalResult } from '../../services/ai/askUserQuestionFallbackResolution';
import { publishHostConfirmationRows } from '../../services/ai/hostConfirmationRows';
import { setSessionPendingPrompt } from '../../services/ai/pendingPromptPersistence';
import { getRequestUserInputResponseChannel } from './interactivePromptFallback';
import { attachInteractivePromptCall, type InteractivePromptCallExtra } from './interactivePromptKeepalive';
import { clearLiveInteractivePrompt, hasLiveInteractivePrompt, noteLiveInteractivePrompt } from './interactivePromptLiveness';
import { applyInteractivePromptSettleTurnState } from './interactivePromptSettleState';
import { persistInteractivePromptToolUse } from './interactivePromptTranscript';

/** Shorter than any client's own limit for the call, so the card never outlives it. */
export const HOST_CONFIRMATION_TIMEOUT_MS = 10 * 60 * 1000;

const FIELD_ID = 'allow';

export type HostConfirmationOutcome = 'allowed' | 'declined' | 'expired' | 'abandoned';

export interface HostConfirmationPrompt {
  title: string;
  intro: string;
  /** Label of the yes/no field. */
  question: string;
  /** Exactly what a yes applies. */
  detail: string;
}

/** The MCP call the confirmation holds open. */
export interface HostConfirmationCall {
  request?: unknown;
  extra?: InteractivePromptCallExtra;
}

export async function requestHostConfirmation(params: {
  sessionId: string;
  prompt: HostConfirmationPrompt;
  call: HostConfirmationCall;
}): Promise<HostConfirmationOutcome> {
  const { sessionId, prompt, call } = params;
  const session = await AISessionsRepository.get(sessionId);
  if (!session) throw new Error('There is no session to ask the user in.');
  const provider = session.provider;
  const workspacePath = session.workspacePath ?? '';
  const promptId = `${HOST_CONFIRMATION_ID_PREFIX}${randomUUID()}`;
  const channel = getRequestUserInputResponseChannel(sessionId, promptId);

  noteLiveInteractivePrompt(sessionId);
  getSessionStateManager()
    .updateActivity({ sessionId, status: 'waiting_for_input' })
    .catch((error) => console.error('[HostConfirmation] Failed to set waiting_for_input:', error));
  void setSessionPendingPrompt(sessionId, true, 'approval');

  let respondedBy: 'desktop' | 'mobile' | undefined;
  const cleanups: Array<() => void> = [];
  const outcome = await new Promise<HostConfirmationOutcome>((resolve) => {
    const onResponse = (_event: unknown, response: {
      answers?: Record<string, { type?: string; value?: unknown } | undefined>;
      cancelled?: boolean;
      respondedBy?: 'desktop' | 'mobile';
    } | undefined) => {
      respondedBy = response?.respondedBy;
      const field = response?.answers?.[FIELD_ID];
      resolve(response?.cancelled !== true && field?.type === 'confirm' && field.value === true ? 'allowed' : 'declined');
    };
    ipcMain.on(channel, onResponse);
    cleanups.push(() => ipcMain.removeListener(channel, onResponse));

    const timer = setTimeout(() => resolve('expired'), HOST_CONFIRMATION_TIMEOUT_MS);
    cleanups.push(() => clearTimeout(timer));

    cleanups.push(attachInteractivePromptCall({
      request: call.request,
      extra: call.extra,
      toolName: prompt.title,
      onAbort: () => resolve('abandoned'),
    }));

    void persistInteractivePromptToolUse({
      sessionId,
      toolUseId: promptId,
      toolName: 'PromptForUserInput',
      input: {
        title: prompt.title,
        intro: prompt.intro,
        fields: [{ type: 'confirm', id: FIELD_ID, label: prompt.question, description: prompt.detail }],
        submitLabel: 'Submit',
      },
    }).then(() => publishHostConfirmationRows(sessionId, provider, workspacePath));
    void notificationService.showBlockedNotification(sessionId, session.title || 'AI Session', 'permission', workspacePath);
  });

  for (const cleanup of cleanups) cleanup();
  clearLiveInteractivePrompt(sessionId);
  const answered = outcome === 'allowed' || outcome === 'declined';
  await persistInteractivePromptTerminalResult({
    sessionId,
    questionId: promptId,
    answers: { [FIELD_ID]: { type: 'confirm', value: outcome === 'allowed' } },
    cancelled: !answered,
    respondedBy,
  });
  await publishHostConfirmationRows(sessionId, provider, workspacePath);
  if (!hasLiveInteractivePrompt(sessionId)) void setSessionPendingPrompt(sessionId, false);
  void applyInteractivePromptSettleTurnState({
    sessionId,
    isCliSession: provider === 'claude-code-cli',
    stateManager: getSessionStateManager(),
  }).catch(() => {});
  return outcome;
}
