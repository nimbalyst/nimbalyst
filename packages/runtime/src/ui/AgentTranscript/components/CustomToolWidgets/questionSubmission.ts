/**
 * Submitted state of a question form, shared by every widget instance for one
 * tool call id (#2126). The fallback form, the row form that replaces it, and
 * a second panel on the same session must agree: while one of them is
 * submitting, and once one of them has submitted, none of them is answerable.
 * This is what stops one window from answering a prompt twice. It does not
 * cover a second window or the phone, which are separate processes.
 *
 * "Submitted" is recorded only after main accepted the answer (or reported it
 * already answered). A failure returns the form to answerable, with the
 * user's draft untouched and the error shown.
 *
 * Kept in the module-level jotai store, like the drafts, so it survives the
 * unmount of the instance that submitted. A widget drops its entry once the
 * transcript carries the prompt's result.
 */

import { atom } from 'jotai';
import { atomFamily } from 'jotai-family';

export interface QuestionSubmission<Result> {
  isSubmitting: boolean;
  /** The accepted answer, shown until main writes the tool result. */
  localResult: Result | null;
  /** Why the last submit or cancel failed. */
  error: string | null;
}

export const IDLE_QUESTION_SUBMISSION: QuestionSubmission<never> = { isSubmitting: false, localResult: null, error: null };

export const questionSubmissionAtom = atomFamily((_toolCallId: string) =>
  atom<QuestionSubmission<any>>(IDLE_QUESTION_SUBMISSION)
);

/**
 * What a widget reads once the transcript carries the prompt's own result.
 * Reading the family there would create the entry again on every render
 * after retireQuestionSubmission removed it.
 */
export const settledQuestionSubmissionAtom = atom<QuestionSubmission<any>>(IDLE_QUESTION_SUBMISSION);

interface StoreLike {
  get: <V>(a: import('jotai').Atom<V>) => V;
  set: (a: any, value: any) => void;
}

/**
 * Send an answer or a cancel for `id`. Ignored while one is in flight or
 * after one was accepted. `send` resolves only when main accepted it (see
 * throwUnlessAnswerAccepted); `onAccepted` runs after that, e.g. to clear the
 * draft.
 */
export async function runQuestionSubmission<Result>(
  store: StoreLike,
  id: string,
  result: Result,
  send: () => Promise<void>,
  onAccepted: () => void,
): Promise<void> {
  const target = questionSubmissionAtom(id);
  const current = store.get(target);
  if (current.isSubmitting || current.localResult !== null) return;
  store.set(target, { isSubmitting: true, localResult: null, error: null });
  try {
    await send();
    store.set(target, { isSubmitting: false, localResult: result, error: null });
    onAccepted();
  } catch (error) {
    console.error('[questionSubmission] Answer was not accepted:', error);
    store.set(target, { isSubmitting: false, localResult: null, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Drop the entry once the transcript carries the prompt's own result. */
export function retireQuestionSubmission(id: string): void {
  questionSubmissionAtom.remove(id);
}
