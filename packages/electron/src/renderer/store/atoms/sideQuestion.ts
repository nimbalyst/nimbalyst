/**
 * `/btw` side questions (see main/services/ai/sideQuestionService.ts).
 *
 * One card per session. Asking again replaces the card and cancels the
 * question it showed. The card lives only in renderer memory: the question and
 * its answer never become transcript messages.
 */

import { atom } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';

export type SideQuestionState =
  | { requestId: string; question: string; status: 'pending' }
  | { requestId: string; question: string; status: 'answered'; answer: string }
  | { requestId: string; question: string; status: 'failed'; error: string };

type SideQuestionIpcResult =
  | { ok: true; answer: string; synthetic: boolean }
  | { ok: false; error: string; cancelled?: boolean };

/** `/btw` followed by whitespace or the end of the draft. `/btwx` is not a side question. */
const SIDE_QUESTION_COMMAND = /^\s*\/btw(?=\s|$)([\s\S]*)$/i;

/** The question in a `/btw` draft, or null when the draft is not a side question. */
export function parseSideQuestionCommand(draft: string): { question: string } | null {
  const match = SIDE_QUESTION_COMMAND.exec(draft);
  return match ? { question: match[1].trim() } : null;
}

/**
 * Claude Agent and Codex sessions answer `/btw` in Nimbalyst. Every other
 * agent receives the draft unchanged, as before this feature: the Claude Code
 * CLI and agy (Gemini) service their own `/btw`.
 */
export function handlesSideQuestionsInHost(provider: unknown): boolean {
  return provider === 'claude-code' || provider === 'openai-codex';
}

export const sessionSideQuestionAtom = atomFamily((_sessionId: string) =>
  atom<SideQuestionState | null>(null)
);

let requestCounter = 0;
function nextRequestId(sessionId: string): string {
  requestCounter += 1;
  return `btw-${sessionId}-${Date.now()}-${requestCounter}`;
}

function cancelInMain(state: SideQuestionState | null): void {
  if (state?.status !== 'pending') return;
  void window.electronAPI.invoke('ai:cancelSideQuestion', state.requestId).catch(() => {});
}

/** Ask a side question for a session; resolves once the card shows its outcome. */
export const askSideQuestionAtom = atom(null, async (get, set, { sessionId, question }: { sessionId: string; question: string }) => {
  const cardAtom = sessionSideQuestionAtom(sessionId);
  cancelInMain(get(cardAtom));
  const requestId = nextRequestId(sessionId);
  if (!question) {
    set(cardAtom, { requestId, question, status: 'failed', error: 'Type a question after /btw, for example: /btw what file are you editing?' });
    return;
  }
  set(cardAtom, { requestId, question, status: 'pending' });
  let result: SideQuestionIpcResult;
  try {
    result = await window.electronAPI.invoke('ai:askSideQuestion', sessionId, question, requestId) as SideQuestionIpcResult;
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  // A newer question or a dismiss replaced this card while it waited.
  if (get(cardAtom)?.requestId !== requestId) return;
  if (result.ok) {
    set(cardAtom, { requestId, question, status: 'answered', answer: result.answer });
  } else if (result.cancelled) {
    set(cardAtom, null);
  } else {
    set(cardAtom, { requestId, question, status: 'failed', error: result.error || 'The side question failed.' });
  }
});

/** Close the card, cancelling its question if it is still waiting. */
export const dismissSideQuestionAtom = atom(null, (get, set, sessionId: string) => {
  const cardAtom = sessionSideQuestionAtom(sessionId);
  cancelInMain(get(cardAtom));
  set(cardAtom, null);
});
