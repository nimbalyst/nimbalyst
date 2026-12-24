/**
 * Answer-only mode: a run sheet opened from the session's Overview entry. The
 * editor is not editable and nothing in the sheet is saved, except that a
 * decision block can be answered. The answer is sent to native as its own
 * message, `decisionAnswered`, carrying the file exactly as native last
 * loaded it with only that one fence body sealed. Native accepts a save in
 * this mode only from that message and saves it as an ordinary edit is saved
 * (last write wins). What the editor shows is only ever what native loads
 * from its stored copy: an acknowledgement changes nothing here, and the
 * stored answer comes back through `loadMarkdown`.
 *
 * The file is patched as text by the shared seal patch
 * (`@nimbalyst/runtime/core/decisionSealPatch`), not re-exported from Lexical: a whole-file
 * push carrying the editor's reformatting of other blocks could collide with
 * the coordinator's own edits of the sheet.
 *
 * Installed as the decision host's `sealBlock` only while the mode is on, so
 * every other document seals exactly as before.
 */

import {
  sealDecisionInMarkdown,
  type RunSheetSealRefusal,
} from '../../../core/decisionSealPatch';
import type { DecisionSealHostResult, DecisionSealRequest } from './decisionHost';

export interface AnsweredMessage {
  type: 'decisionAnswered';
  revision: number;
  /** The whole file with the one block sealed. */
  content: string;
}

export interface AnswerOnlyDeps {
  post(message: AnsweredMessage): void;
  now(): Date;
}

const NOT_SAVED = 'Your answer was not saved on this device. Try again.';

/**
 * What the person reads when the shared seal patch
 * (`@nimbalyst/runtime/core/decisionSealPatch`) refuses an answer.
 */
export const REFUSAL_TEXT: Record<RunSheetSealRefusal, string> = {
  'question-not-found': 'This question is no longer in the sheet.',
  'question-changed': 'This question was changed. Read it again before answering.',
  'question-not-found-or-changed': 'This question was changed or removed. Read the sheet again before answering.',
  'ambiguous-question': 'The sheet asks this question more than once, so the answer cannot be placed.',
  'already-sealed': 'This question was already answered.',
  unparseable: 'This question cannot be read.',
  'invalid-answer': 'Choose an answer first.',
};

export class AnswerOnlySeal {
  private enabled = false;
  /** The whole file as native last loaded it (frontmatter included). */
  private base = '';
  private revision = 0;
  private inFlight: { revision: number; resolve: (result: DecisionSealHostResult) => void } | null = null;

  constructor(private readonly deps: AnswerOnlyDeps) {}

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** The file the next answer is built from. */
  get currentBase(): string {
    return this.base;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /** Native loaded `markdown` from its stored copy: the next answer is built from it. */
  loaded(markdown: string): void {
    this.base = markdown;
  }

  /** The decision host's `sealBlock`. Declines outside answer-only mode. */
  readonly sealBlock = (request: DecisionSealRequest): Promise<DecisionSealHostResult> => {
    if (!this.enabled) return Promise.resolve({ handled: false });
    if (this.inFlight) return Promise.resolve({ handled: true, ok: false, error: 'Another answer is still being saved.' });
    const patch = sealDecisionInMarkdown(
      this.base,
      { explicitId: request.explicitId, questionFingerprint: request.questionFingerprint },
      request.seal,
      this.deps.now(),
    );
    if (!patch.ok) return Promise.resolve({ handled: true, ok: false, error: REFUSAL_TEXT[patch.reason] });
    const revision = ++this.revision;
    return new Promise((resolve) => {
      this.inFlight = { revision, resolve };
      this.deps.post({ type: 'decisionAnswered', revision, content: patch.content });
    });
  };

  /**
   * Native's answer for a `decisionAnswered` message. On success the stored
   * file reaches the editor through `loadMarkdown`, never from here.
   */
  answerResult(revision: number, ok: boolean, error?: string | null): void {
    const pending = this.inFlight;
    if (!pending || pending.revision !== revision) return;
    this.inFlight = null;
    pending.resolve(ok ? { handled: true, ok: true } : { handled: true, ok: false, error: error || NOT_SAVED });
  }
}
