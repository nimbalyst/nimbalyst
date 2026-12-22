import { ProviderFactory } from '@nimbalyst/runtime/ai/server/ProviderFactory';
import {
  askSideQuestion,
  buildColdSideQuestionOptions,
  SIDE_QUESTION_TIMEOUT_MS,
} from '@nimbalyst/runtime/ai/server/providers/claudeCode/sideQuestion';
import { CLAUDE_CODE_SAFE_FALLBACK_MODEL } from '@nimbalyst/runtime/ai/modelConstants';
import { resolveThinkingMode } from '@nimbalyst/runtime/ai/server/effortLevels';
import { getDefaultThinkingMode } from '../../utils/store';
import { logger } from '../../utils/logger';

/**
 * `/btw` side questions (see runtime claudeCode/sideQuestion.ts). The answer
 * goes back to the renderer only: nothing is written to the session, and the
 * running turn, if any, keeps going untouched.
 */

export type SideQuestionResult =
  | { ok: true; answer: string; synthetic: boolean }
  | { ok: false; error: string; cancelled?: boolean };

export interface SideQuestionRequest {
  sessionId: string;
  question: string;
  /** Renderer-chosen id, used to cancel this request. */
  requestId: string;
}

export interface SideQuestionDeps {
  getApiKeyForProvider(provider: string, workspacePath?: string): string | undefined;
  timeoutMs?: number;
}

type SideQuestionProvider = {
  getSideQuestionLiveQuery?: () => unknown | null;
  getProviderSessionData?: (sessionId: string) => { claudeSessionId?: string } | null;
};

export const SIDE_QUESTION_UNSUPPORTED_MESSAGE = '/btw side questions are available in Claude Agent sessions.';

const inFlight = new Map<string, AbortController>();

/**
 * Nimbalyst never puts its own ids into the agent's context, so without this
 * a side question about "this session" can only guess. The note travels with
 * the question only; the main conversation never sees it.
 */
export function withSessionDetails(question: string, details: { sessionId: string; providerSessionId?: string | null; workspacePath: string }): string {
  const lines = [
    `Nimbalyst session id: ${details.sessionId}`,
    ...(details.providerSessionId ? [`Claude Code session id: ${details.providerSessionId}`] : []),
    `Working folder: ${details.workspacePath}`,
  ];
  return `${question}\n\n<session-details>\n${lines.join('\n')}\n</session-details>`;
}

export function cancelSideQuestion(requestId: string): boolean {
  const controller = inFlight.get(requestId);
  if (!controller) return false;
  controller.abort(new SideQuestionCancelled());
  return true;
}

class SideQuestionCancelled extends Error {
  constructor() { super('Side question cancelled'); }
}

class SideQuestionTimedOut extends Error {
  constructor() { super('The side question timed out'); }
}

export async function runSideQuestion(deps: SideQuestionDeps, request: SideQuestionRequest): Promise<SideQuestionResult> {
  const { sessionId, requestId } = request;
  const question = typeof request.question === 'string' ? request.question.trim() : '';
  if (!sessionId || !requestId) throw new Error('ai:askSideQuestion requires a sessionId and requestId');
  if (!question) return { ok: false, error: 'Type a question after /btw.' };
  if (inFlight.has(requestId)) throw new Error(`Side question ${requestId} is already running`);

  const { AISessionsRepository } = await import('@nimbalyst/runtime/storage/repositories/AISessionsRepository');
  const session = await AISessionsRepository.get(sessionId);
  if (!session) return { ok: false, error: 'This session no longer exists.' };
  if (session.provider !== 'claude-code') return { ok: false, error: SIDE_QUESTION_UNSUPPORTED_MESSAGE };
  const workspacePath = session.worktreePath || session.workspacePath;
  if (!workspacePath) return { ok: false, error: 'This session has no workspace folder.' };

  const provider = ProviderFactory.getProvider('claude-code', sessionId) as SideQuestionProvider | null;
  // The live provider learns Claude's session id on the first turn, before the
  // database row is updated, so it is the fresher of the two.
  const providerSessionId = provider?.getProviderSessionData?.(sessionId)?.claudeSessionId || session.providerSessionId;

  const controller = new AbortController();
  inFlight.set(requestId, controller);
  const timer = setTimeout(() => controller.abort(new SideQuestionTimedOut()), deps.timeoutMs ?? SIDE_QUESTION_TIMEOUT_MS);
  timer.unref?.();
  const startedAt = Date.now();
  try {
    const { answer, synthetic } = await askSideQuestion({
      liveQuery: () => provider?.getSideQuestionLiveQuery?.() ?? null,
      buildColdOptions: () => buildColdSideQuestionOptions({
        workspacePath,
        providerSessionId,
        config: {
          model: session.model || session.providerConfig?.model || CLAUDE_CODE_SAFE_FALLBACK_MODEL,
          apiKey: deps.getApiKeyForProvider('claude-code', session.workspacePath || workspacePath),
          thinkingMode: resolveThinkingMode((session.metadata as any)?.thinkingMode, getDefaultThinkingMode()),
        },
        abortController: controller,
      }),
    }, withSessionDetails(question, { sessionId, providerSessionId, workspacePath }), controller.signal);
    logger.main.info(`[SideQuestion] answered for session ${sessionId} in ${Date.now() - startedAt}ms`);
    return { ok: true, answer, synthetic };
  } catch (error) {
    const reason = controller.signal.aborted ? controller.signal.reason : error;
    if (reason instanceof SideQuestionCancelled) return { ok: false, cancelled: true, error: reason.message };
    const message = reason instanceof Error ? reason.message : String(reason);
    logger.main.warn(`[SideQuestion] failed for session ${sessionId} after ${Date.now() - startedAt}ms: ${message}`);
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
    inFlight.delete(requestId);
  }
}
