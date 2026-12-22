/**
 * The interactive widget host for a session on a remote host. The question
 * and plan cards a local session uses call it; it answers through
 * `remote-hosts:answer-decision`. The host allows every tool, so questions
 * and plan approvals are the only decisions.
 *
 * Stateless. Every card's status lives in `hostCardsAtom(sessionKey)`
 * (`store/atoms/hostCardsStore.ts`, reducer in `hostCards.ts`), which the
 * session's watch feeds; this adapter only reads it (`decisionStatusAtom`)
 * and turns a click into an attempt there (`beginHostCardAnswer`), the IPC
 * call, and the call's settled reply, which carries the attempt's identity
 * and is dropped by the reducer if that watch, epoch or attempt is gone.
 *
 * Answer ids: the reducer picks them (same body after a retryable failure:
 * the same id; otherwise a new one).
 */

import type { InteractiveWidgetHost } from '@nimbalyst/runtime/ui/AgentTranscript/components/CustomToolWidgets/InteractiveWidgetHost';
import { beginHostCardAnswer, createHostCardStatusAtom, dispatchHostCards, hostCardsAtom } from '../../store/atoms/hostCardsStore';
import { store as defaultStore } from '@nimbalyst/runtime/store/store';
import type { HostAnswerResult } from './hostCards';

type StoreLike = Pick<typeof defaultStore, 'get' | 'set'>;

export interface HostWidgetHostOptions {
  sessionKey: string;
  workspacePath: string;
  /** The store `hostCardsAtom` lives in (the window's). */
  store?: StoreLike;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  /** Stops the running turn (the plan card's "Stop for now"). */
  stop(): Promise<void>;
  newId(): string;
}

const NOT_HERE = 'This is not available for a session on a remote host.';

type AnswerValue = { type: 'answer'; value: unknown } | { type: 'decline' };

export function createHostWidgetHost(options: HostWidgetHostOptions): InteractiveWidgetHost {
  const { sessionKey } = options;
  const store = options.store ?? defaultStore;

  /** Sends one answer for a card that shows open; null when it does not (nothing is sent). */
  async function answer(toolCallId: string, value: AnswerValue): Promise<{ watchId: string; epoch: string; result: HostAnswerResult | null } | null> {
    const command = beginHostCardAnswer(sessionKey, toolCallId, JSON.stringify(value), options.newId(), store);
    if (!command) return null;
    const { watchId, epoch, decisionId, answerId } = command;
    let result: HostAnswerResult | null = null;
    try {
      result = await options.invoke('remote-hosts:answer-decision', sessionKey, {
        decisionId, answerId, answer: value, card: { toolCallId, epoch },
      }) as HostAnswerResult;
      dispatchHostCards(sessionKey, { type: 'answerReply', watchId, epoch, decisionId, answerId, result }, store);
    } catch (error) {
      // console.warn('[RemoteHosts] answer-decision call failed', error);
      void error;
      dispatchHostCards(sessionKey, { type: 'answerReply', watchId, epoch, decisionId, answerId, result: { outcome: 'ipcError', message: 'The answer call failed.' } }, store);
    }
    return { watchId, epoch, result };
  }

  const unavailable = async (): Promise<never> => { throw new Error(NOT_HERE); };

  return {
    sessionId: sessionKey,
    workspacePath: options.workspacePath,
    worktreeId: null,
    decisionStatusAtom: (toolCallId) => createHostCardStatusAtom(sessionKey, toolCallId),
    askUserQuestionSubmit: async (questionId, answers) => { await answer(questionId, { type: 'answer', value: { answers } }); },
    askUserQuestionCancel: async (questionId) => { await answer(questionId, { type: 'decline' }); },
    requestUserInputSubmit: unavailable,
    requestUserInputCancel: unavailable,
    exitPlanModeApprove: async (requestId) => { await answer(requestId, { type: 'answer', value: { approved: true } }); },
    exitPlanModeStartNewSession: unavailable,
    exitPlanModeDeny: async (requestId, feedback) => { await answer(requestId, { type: 'answer', value: { approved: false, ...(feedback ? { feedback } : {}) } }); },
    exitPlanModeCancel: async (requestId) => {
      // "Stop for now": decline the plan, then stop the turn, only once the
      // host says this decline closed it and the watch it was sent from is
      // still the one shown.
      const sent = await answer(requestId, { type: 'decline' });
      const r = sent?.result;
      if (!sent || !r) return;
      const declined = (r.outcome === 'applied' || r.outcome === 'appliedUnconfirmed') && r.state === 'declined';
      const current = store.get(hostCardsAtom(sessionKey));
      const live = current.watchId === sent.watchId && current.epoch === sent.epoch;
      if (declined && live) await options.stop();
    },
    toolPermissionSubmit: unavailable,
    toolPermissionCancel: unavailable,
    autoCommitEnabled: false,
    setAutoCommitEnabled: () => {},
    gitCommit: async () => ({ success: false, error: NOT_HERE }),
    gitCommitCancel: unavailable,
    superLoopBlockedFeedback: async () => ({ success: false, error: NOT_HERE }),
    // The plan file is on the host; the card shows its path as text.
    openFile: async () => {},
    trackEvent: () => {},
  };
}
