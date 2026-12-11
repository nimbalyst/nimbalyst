/**
 * Submitted state of a question form, shared by every widget instance for one
 * tool call id (#2126). The fallback form, the row form that replaces it, and
 * a second panel on the same session must agree: once one of them submits,
 * none of them is answerable again. Main refuses a second answer regardless;
 * this keeps the screen from offering one.
 *
 * Kept in the module-level jotai store, like the drafts, so it survives the
 * unmount of the instance that submitted.
 */

import { atom } from 'jotai';
import { atomFamily } from 'jotai-family';

export interface QuestionSubmission<Result> {
  isSubmitting: boolean;
  /** The answer shown while main has not written the tool result yet. */
  localResult: Result | null;
}

const EMPTY: QuestionSubmission<never> = { isSubmitting: false, localResult: null };

export const questionSubmissionAtom = atomFamily((_toolCallId: string) =>
  atom<QuestionSubmission<any>>(EMPTY)
);

export const IDLE_QUESTION_SUBMISSION = EMPTY;
