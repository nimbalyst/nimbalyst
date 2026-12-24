/**
 * AskUserQuestionWidget
 *
 * Interactive widget for the AskUserQuestion tool.
 * Renders questions from Claude and allows user to select answers.
 *
 * Uses InteractiveWidgetHost for operations that require access to atoms, callbacks, and analytics.
 * The host is read from interactiveWidgetHostAtom(sessionId) - no prop drilling needed.
 */

import React, { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { questionSubmissionAtom, retireQuestionSubmission, runQuestionSubmission, settledQuestionSubmissionAtom } from './questionSubmission';
import type { CustomToolWidgetProps } from './index';
import { interactiveWidgetHostAtom } from '../../../../store/atoms/interactiveWidgetHost';
import type { InteractiveWidgetHost, WidgetDecisionStatus } from './InteractiveWidgetHost';
import {
  askUserQuestionDraftAtom,
  clearAskUserQuestionDraft,
  EMPTY_ASK_USER_QUESTION_DRAFT,
} from '../../../../store/atoms/askUserQuestionDraft';
import {
  InteractiveWidgetBody,
  InteractiveWidgetCard,
  InteractiveWidgetHeader,
  WidgetActionButton,
  WidgetBlock,
  WidgetFooter,
  WidgetNoteRow,
  WidgetOptionList,
  WidgetOptionRow,
  WidgetStatusPill,
} from './shared/InteractiveWidgetChrome';
import { erroredQuestionOutcome, parseAnswers, parseCancelledResult } from './askUserQuestionResult';
import { questionStateKey, useRegisterQuestionWidget } from './questionWidgetMounts';

// Shared with the feedback surfaces via InteractiveWidgetChrome; the glyph
// itself stays local because it is this widget's identity.
const QuestionMarkIcon: React.FC = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" className="w-full h-full">
    <path d="M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M6.06 6a2 2 0 0 1 3.88.67c0 1.33-2 2-2 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M8 11h.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
);

// ============================================================
// Types
// ============================================================

interface QuestionOption {
  label: string;
  description: string;
}

interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

// ============================================================
// Helper Functions
// ============================================================

// Defense-in-depth shape check. The MCP handler normalizes question shape before
// forwarding (interactiveToolHandlers.ts handleAskUserQuestion), but a tool call
// persisted in the transcript can still carry a malformed shape -- e.g. the model
// called AskUserQuestion with PromptForUserInput-style fields (editText, confirm)
// that have no `options` array. Drop questions that can't render as a multiple-
// choice question so the unguarded `question.options.map(...)` in the render
// branches below never throws "Cannot read properties of undefined (reading 'map')".
// Mirrors the isValidField/parseArgs hardening in RequestUserInputWidget.
function parseQuestions(args: any): Question[] {
  if (!args?.questions || !Array.isArray(args.questions)) {
    return [];
  }
  const valid: Question[] = [];
  for (const q of args.questions) {
    if (!q || typeof q !== 'object') continue;
    if (typeof q.question !== 'string' || typeof q.header !== 'string') continue;
    if (!Array.isArray(q.options) || q.options.length === 0) continue;
    // Each rendered option reads `.label`/`.description`; drop entries that aren't
    // objects with a string label so the option map can't throw either.
    const options: QuestionOption[] = q.options
      .filter((o: any) => o && typeof o === 'object' && typeof o.label === 'string')
      .map((o: any) => ({ label: o.label, description: typeof o.description === 'string' ? o.description : '' }));
    if (options.length === 0) continue;
    valid.push({
      question: q.question,
      header: q.header,
      options,
      multiSelect: q.multiSelect === true,
    });
  }
  if (valid.length !== args.questions.length) {
    console.warn(
      `[AskUserQuestionWidget] Dropped ${args.questions.length - valid.length} malformed question(s)`,
    );
  }
  return valid;
}

// ============================================================
// Widget Component
// ============================================================

const LocalAskUserQuestionWidget: React.FC<CustomToolWidgetProps> = ({
  message,
  sessionId,
  superseded,
}) => {
  const toolCall = message.toolCall;
  // Every hook below runs on every render, with or without an id (#2126). The
  // early return used to sit above the hooks, so a row whose id dropped out for
  // a render lost the widget's local state: a submitted answer went back to an
  // answerable form. Keep the last id this widget saw for the gap.
  const lastQuestionIdRef = useRef('');
  if (toolCall?.providerToolCallId) lastQuestionIdRef.current = toolCall.providerToolCallId;
  const questionId = toolCall?.providerToolCallId || lastQuestionIdRef.current;
  const stateKey = questionStateKey(sessionId, questionId);

  // Get host from atom (set by SessionTranscript)
  const host = useAtomValue(interactiveWidgetHostAtom(sessionId));

  const questions = useMemo(() => parseQuestions(toolCall?.arguments), [toolCall?.arguments]);

  // Parse result to determine completion state
  const rawResult = toolCall?.result;
  // An errored result is never read for answers (#1577); see erroredQuestionOutcome.
  const errored = useMemo(
    () => (toolCall ? erroredQuestionOutcome(toolCall) : null),
    [toolCall?.isError, toolCall?.status, rawResult],
  );
  const parsedAnswers = useMemo(
    () => (errored || !toolCall ? {} : parseAnswers(toolCall.arguments, rawResult)),
    [errored, toolCall?.arguments, rawResult],
  );
  const hasResult = rawResult !== undefined && rawResult !== null && rawResult !== '';

  // Check if cancelled
  const cancelledState = useMemo(
    () => (errored
      ? { cancelled: errored.kind === 'cancelled', reason: errored.kind === 'cancelled' ? errored.reason : undefined }
      : parseCancelledResult(rawResult)),
    [errored, rawResult],
  );
  const isCancelled = cancelledState.cancelled;
  // The user sent a new message instead of answering. Older transcripts have
  // no durable result for this, so the transcript also passes `superseded`.
  const isSkipped = cancelledState.reason === 'superseded' || (!hasResult && superseded === true);

  // The call failed before reaching the user (e.g. a PreToolUse hook denied
  // it, #1577). Its error text is not an answer, and no prompt is pending.
  const isBlocked = errored?.kind === 'blocked';

  const isCompleted = hasResult || isSkipped || isBlocked;
  const isPending = !isCompleted;
  useRegisterQuestionWidget(sessionId, questionId, isPending);

  // Draft state lives in a jotai atomFamily keyed by questionId so it survives
  // component unmount -- session switches and virtual-scroll churn no longer lose it.
  const [draft, setDraft] = useAtom(askUserQuestionDraftAtom(stateKey));
  const { selections, otherSelected, otherText } = draft;

  // Prime the draft from parsed answers the first time we see this tool call.
  // Once primed we leave it alone so user edits aren't overwritten on re-render.
  const primedRef = useRef(false);
  useEffect(() => {
    if (primedRef.current) return;
    if (questions.length === 0) return;
    // Only prime if the stored draft is still empty (i.e. first mount for this toolCallId).
    const draftIsEmpty =
      Object.keys(draft.selections).length === 0 &&
      Object.keys(draft.otherSelected).length === 0 &&
      Object.keys(draft.otherText).length === 0;
    if (!draftIsEmpty) {
      primedRef.current = true;
      return;
    }
    const initialSelections: Record<string, string[]> = {};
    for (const q of questions) {
      const answer = parsedAnswers[q.question];
      if (answer) {
        initialSelections[q.question] = q.multiSelect
          ? answer.split(', ').filter(a => a.trim())
          : [answer];
      } else {
        initialSelections[q.question] = [];
      }
    }
    setDraft(prev => ({ ...prev, selections: initialSelections }));
    primedRef.current = true;
  }, [questions, parsedAnswers, draft, setDraft]);

  // Shared per tool call id, so every instance of this form agrees (#2126).
  const jotaiStore = useStore();
  const submission = useAtomValue(hasResult ? settledQuestionSubmissionAtom : questionSubmissionAtom(stateKey));
  useEffect(() => {
    if (hasResult && stateKey) retireQuestionSubmission(stateKey);
  }, [hasResult, stateKey]);
  const isSubmitting = submission.isSubmitting;
  const localResult = submission.localResult as { answers: Record<string, string>; cancelled?: boolean } | null;
  const hasResponded = localResult !== null;
  const otherInputRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});

  // Handle option toggle
  const handleOptionToggle = useCallback((question: Question, optionLabel: string) => {
    if (!isPending || hasResponded) return;

    setDraft(prev => {
      const current = prev.selections[question.question] || [];
      let nextSelection: string[];
      if (question.multiSelect) {
        nextSelection = current.includes(optionLabel)
          ? current.filter(o => o !== optionLabel)
          : [...current, optionLabel];
      } else {
        nextSelection = [optionLabel];
      }
      const nextOtherSelected = question.multiSelect
        ? prev.otherSelected
        : { ...prev.otherSelected, [question.question]: false };
      return {
        ...prev,
        selections: { ...prev.selections, [question.question]: nextSelection },
        otherSelected: nextOtherSelected,
      };
    });
  }, [isPending, hasResponded, setDraft]);

  // Handle "Other" toggle
  const handleOtherToggle = useCallback((question: Question) => {
    if (!isPending || hasResponded) return;

    const questionKey = question.question;
    const isCurrentlyOther = otherSelected[questionKey];

    setDraft(prev => ({
      ...prev,
      // Single-select: clear regular selections when picking Other
      selections: question.multiSelect
        ? prev.selections
        : { ...prev.selections, [questionKey]: [] },
      otherSelected: { ...prev.otherSelected, [questionKey]: !isCurrentlyOther },
    }));

    // Focus the input after toggling on
    if (!isCurrentlyOther) {
      setTimeout(() => {
        otherInputRefs.current[questionKey]?.focus();
      }, 0);
    }
  }, [isPending, hasResponded, otherSelected, setDraft]);

  const handleOtherTextChange = useCallback((questionKey: string, value: string) => {
    setDraft(prev => ({
      ...prev,
      otherText: { ...prev.otherText, [questionKey]: value },
    }));
  }, [setDraft]);

  // Handle submit
  const handleSubmit = useCallback(async () => {
    if (!host || hasResponded || !isPending) return;

    // Build answers object
    const answers: Record<string, string> = {};
    for (const q of questions) {
      const questionKey = q.question;
      if (otherSelected[questionKey] && otherText[questionKey]?.trim()) {
        // "Other" is selected with text — use the custom text
        const customAnswer = otherText[questionKey].trim();
        const selected = selections[questionKey] || [];
        if (q.multiSelect && selected.length > 0) {
          answers[questionKey] = [...selected, customAnswer].join(', ');
        } else {
          answers[questionKey] = customAnswer;
        }
      } else {
        const selected = selections[questionKey] || [];
        if (selected.length > 0) {
          answers[questionKey] = q.multiSelect ? selected.join(', ') : selected[0];
        }
      }
    }

    // Validate all questions have answers
    const unanswered = questions.filter(q => !answers[q.question]);
    if (unanswered.length > 0) {
      // Don't submit if not all questions answered
      return;
    }

    // Recorded as submitted only after main accepted it (#2126).
    await runQuestionSubmission(jotaiStore, stateKey, { answers }, () => host.askUserQuestionSubmit(questionId, answers), () => clearAskUserQuestionDraft(stateKey));
  }, [host, questionId, stateKey, questions, selections, otherSelected, otherText, hasResponded, isPending, jotaiStore]);

  // Handle cancel
  const handleCancel = useCallback(async () => {
    if (!host || hasResponded || !isPending) return;

    await runQuestionSubmission(jotaiStore, stateKey, { answers: {}, cancelled: true }, () => host.askUserQuestionCancel(questionId), () => clearAskUserQuestionDraft(stateKey));
  }, [host, questionId, stateKey, hasResponded, isPending, jotaiStore]);

  // A question without a stable ID can't be submitted (host.askUserQuestionSubmit
  // keys off it) and draft state would collide with other no-ID widgets.
  if (!toolCall || !questionId) {
    if (toolCall) {
      console.warn('[AskUserQuestionWidget] missing providerToolCallId on tool call; skipping render');
    }
    return null;
  }

  // If no questions, show nothing
  if (questions.length === 0) {
    return null;
  }

  if (isBlocked) {
    const reason = errored?.kind === 'blocked' ? errored.reason : '';
    return (
      <InteractiveWidgetCard
        rootClassName="ask-user-question-widget"
        testId="ask-user-question-widget"
        state="blocked"
        tone="resolved"
      >
        <InteractiveWidgetHeader
          icon={<QuestionMarkIcon />}
          title="Question Blocked"
          trailing={
            <WidgetStatusPill tone="muted" testId="ask-user-question-blocked">
              Blocked
            </WidgetStatusPill>
          }
        />
        <InteractiveWidgetBody>
          {reason && (
            <WidgetNoteRow rootClassName="ask-user-question-blocked-reason" testId="ask-user-question-blocked-reason">
              {reason}
            </WidgetNoteRow>
          )}
          {questions.map((question, qIndex) => (
            <WidgetBlock
              key={qIndex}
              tag={question.header}
              question={question.question}
            />
          ))}
        </InteractiveWidgetBody>
      </InteractiveWidgetCard>
    );
  }

  // Determine display result (local takes precedence while waiting)
  const displayResult = localResult || (isCompleted ? { answers: isSkipped ? {} : parsedAnswers, cancelled: isCancelled || isSkipped } : null);
  const displayAnswers = displayResult?.answers || {};
  const displayCancelled = displayResult?.cancelled || false;
  const displaySkipped = !localResult && isSkipped;

  // Check if all questions have selections (for enabling submit button)
  const allAnswered = questions.every(q => {
    const hasSelection = (selections[q.question] || []).length > 0;
    const hasOther = otherSelected[q.question] && otherText[q.question]?.trim();
    return hasSelection || hasOther;
  });

  // Show completed state
  if (displayResult || hasResponded) {
    const statusText = displaySkipped
      ? 'Question Skipped'
      : displayCancelled ? 'Question Cancelled' : 'Questions Answered';

    return (
      <InteractiveWidgetCard
        rootClassName="ask-user-question-widget"
        testId="ask-user-question-widget"
        state={displaySkipped ? 'skipped' : displayCancelled ? 'cancelled' : 'completed'}
        tone="resolved"
      >
        <InteractiveWidgetHeader
          icon={<QuestionMarkIcon />}
          title={statusText}
          trailing={
            displaySkipped ? (
              <WidgetStatusPill tone="muted" testId="ask-user-question-skipped">
                Skipped
              </WidgetStatusPill>
            ) : displayCancelled ? (
              <WidgetStatusPill tone="muted" testId="ask-user-question-cancelled">
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M9 3L3 9M3 3l6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Cancelled
              </WidgetStatusPill>
            ) : (
              <WidgetStatusPill tone="success" testId="ask-user-question-completed">
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M10 3L4.5 8.5L2 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Submitted
              </WidgetStatusPill>
            )
          }
        />

        <InteractiveWidgetBody>
          {displaySkipped && (
            <WidgetNoteRow rootClassName="ask-user-question-skipped-note" testId="ask-user-question-skipped-note">
              You sent a new message instead of answering.
            </WidgetNoteRow>
          )}
          {questions.map((question, qIndex) => {
            const answer = displayAnswers[question.question];

            return (
              <WidgetBlock
                key={qIndex}
                tag={question.header}
                hint={question.multiSelect ? 'Multiple selection' : undefined}
                question={question.question}
              >
                <WidgetOptionList>
                  {question.options.map((option, oIndex) => {
                    const isSelected = question.multiSelect
                      ? (answer?.split(', ') || []).includes(option.label)
                      : answer === option.label;

                    return (
                      <WidgetOptionRow
                        key={oIndex}
                        label={option.label}
                        description={option.description || undefined}
                        selected={isSelected}
                      />
                    );
                  })}
                </WidgetOptionList>
                {answer && (
                  <div className="mt-2 pt-2 border-t border-nim text-xs text-nim-muted italic">
                    Selected: {answer}
                  </div>
                )}
              </WidgetBlock>
            );
          })}
        </InteractiveWidgetBody>
      </InteractiveWidgetCard>
    );
  }

  // Show interactive UI for pending request.
  // If the host is momentarily unavailable (e.g. SessionTranscript's host effect
  // re-ran and hasn't yet re-populated the atom after a mode switch), still
  // render the questions so the user can read them and pre-stage answers --
  // only disable Submit/Cancel until the host arrives. Previously this branch
  // returned a bare "Waiting..." header with no question body, which made the
  // widget look broken after switching to Files mode and back.
  return (
    <InteractiveWidgetCard
      rootClassName="ask-user-question-widget"
      testId="ask-user-question-widget"
      state="pending"
      tone="active"
    >
      <InteractiveWidgetHeader
        icon={<QuestionMarkIcon />}
        title="Questions"
        trailing={
          !host ? (
            <span data-testid="ask-user-question-pending" className="text-xs text-nim-muted">Waiting...</span>
          ) : undefined
        }
      />

      <InteractiveWidgetBody>
        {questions.map((question, qIndex) => {
          const selectedOptions = selections[question.question] || [];

          return (
            <WidgetBlock
              key={qIndex}
              tag={question.header}
              hint={question.multiSelect ? 'Select multiple' : undefined}
              question={question.question}
            >
              <WidgetOptionList>
                {question.options.map((option, oIndex) => {
                  const isSelected = selectedOptions.includes(option.label);

                  return (
                    <WidgetOptionRow
                      key={oIndex}
                      testId="ask-user-question-option"
                      dataAttributes={{
                        'data-option-label': option.label,
                        'data-selected': isSelected,
                      }}
                      label={option.label}
                      description={option.description || undefined}
                      selected={isSelected}
                      onSelect={() => handleOptionToggle(question, option.label)}
                      disabled={isSubmitting}
                    />
                  );
                })}
                {/* "Other" option with inline text input */}
                <div
                  data-testid="ask-user-question-other"
                  data-selected={otherSelected[question.question] || false}
                  className={`rounded border transition-all duration-150 ${
                    otherSelected[question.question]
                      ? 'border-nim-primary bg-[color-mix(in_srgb,var(--nim-primary)_8%,var(--nim-bg-secondary))]'
                      : 'border-nim bg-nim-secondary hover:bg-nim-hover'
                  } ${isSubmitting ? 'opacity-50' : ''}`}
                >
                  <button
                    type="button"
                    onClick={() => handleOtherToggle(question)}
                    disabled={isSubmitting}
                    className="flex items-start gap-2 py-2 px-2.5 w-full cursor-pointer text-left bg-transparent disabled:cursor-not-allowed"
                  >
                    <div className={`w-4 h-4 mt-0.5 shrink-0 border rounded-sm flex items-center justify-center transition-colors ${
                      otherSelected[question.question]
                        ? 'bg-nim-primary border-nim-primary text-nim-on-primary'
                        : 'bg-nim border-nim text-nim-primary'
                    }`}>
                      {otherSelected[question.question] && (
                        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" xmlns="http://www.w3.org/2000/svg">
                          <path d="M8.5 2.5L3.75 7.25L1.5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                      )}
                    </div>
                    <span className="text-[0.8125rem] font-medium text-nim leading-snug">Other</span>
                  </button>
                  {otherSelected[question.question] && (
                    <div className="px-2.5 pb-2">
                      <textarea
                        ref={(el) => { otherInputRefs.current[question.question] = el; }}
                        data-testid="ask-user-question-other-input"
                        value={otherText[question.question] || ''}
                        onChange={(e) => handleOtherTextChange(question.question, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && allAnswered) {
                            e.preventDefault();
                            handleSubmit();
                          }
                        }}
                        placeholder="Type your answer..."
                        disabled={isSubmitting}
                        rows={2}
                        className="w-full px-2.5 py-2 rounded border border-nim bg-nim text-sm text-nim placeholder-nim-faint resize-y focus:outline-none focus:border-nim-primary disabled:opacity-50"
                      />
                    </div>
                  )}
                </div>
              </WidgetOptionList>
            </WidgetBlock>
          );
        })}

        {submission.error && (
          <WidgetNoteRow rootClassName="ask-user-question-error text-[var(--nim-error)]" testId="ask-user-question-error">
            {submission.error}
          </WidgetNoteRow>
        )}

        {/* Action buttons */}
        <WidgetFooter>
          <WidgetActionButton
            variant="secondary"
            testId="ask-user-question-cancel"
            onClick={handleCancel}
            disabled={isSubmitting || !host}
          >
            Cancel
          </WidgetActionButton>
          <WidgetActionButton
            variant="primary"
            testId="ask-user-question-submit"
            onClick={handleSubmit}
            disabled={!allAnswered || isSubmitting || !host}
          >
            {isSubmitting ? 'Submitting...' : 'Submit'}
          </WidgetActionButton>
        </WidgetFooter>
      </InteractiveWidgetBody>
    </InteractiveWidgetCard>
  );
};

// ============================================================
// Under a host that is the authority on the decision
// ============================================================

type DecisionAuthorityHost = InteractiveWidgetHost & { decisionStatusAtom: NonNullable<InteractiveWidgetHost['decisionStatusAtom']> };

/**
 * A card whose host decides its state (a session on a remote host). It holds
 * no answer state of its own: what it shows is the host's status for this
 * card, and a click goes straight to the host, which holds the card at once
 * if it sends anything. The draft is kept until the host says answered, so a
 * card that opens again after a failed answer still has what was chosen.
 */
const HostAskUserQuestionWidget: React.FC<CustomToolWidgetProps & { host: DecisionAuthorityHost }> = (props) => {
  const { message, sessionId, host } = props;
  const toolCall = message.toolCall;
  const lastQuestionIdRef = useRef('');
  if (toolCall?.providerToolCallId) lastQuestionIdRef.current = toolCall.providerToolCallId;
  const questionId = toolCall?.providerToolCallId || lastQuestionIdRef.current;
  const stateKey = questionStateKey(sessionId, questionId);
  const statusAtom = useMemo(() => host.decisionStatusAtom(questionId), [host, questionId]);
  const status: WidgetDecisionStatus = useAtomValue(statusAtom);
  const questions = useMemo(() => parseQuestions(toolCall?.arguments), [toolCall?.arguments]);
  const rawResult = toolCall?.result;
  const answered = status.phase === 'answered';
  const answeredAnswers = useMemo(
    () => (answered && toolCall ? parseAnswers(toolCall.arguments, rawResult) : {}),
    [answered, toolCall?.arguments, rawResult],
  );
  useRegisterQuestionWidget(sessionId, questionId, status.phase === 'open');

  const [draft, setDraft] = useAtom(askUserQuestionDraftAtom(stateKey));
  const { selections, otherSelected, otherText } = draft;
  useEffect(() => {
    if (answered && stateKey) clearAskUserQuestionDraft(stateKey);
  }, [answered, stateKey]);
  const otherInputRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const open = status.phase === 'open';

  const toggleOption = (question: Question, optionLabel: string) => {
    if (!open) return;
    setDraft(prev => {
      const current = prev.selections[question.question] || [];
      const next = question.multiSelect
        ? (current.includes(optionLabel) ? current.filter(o => o !== optionLabel) : [...current, optionLabel])
        : [optionLabel];
      return {
        ...prev,
        selections: { ...prev.selections, [question.question]: next },
        otherSelected: question.multiSelect ? prev.otherSelected : { ...prev.otherSelected, [question.question]: false },
      };
    });
  };
  const toggleOther = (question: Question) => {
    if (!open) return;
    const key = question.question;
    const wasOther = otherSelected[key];
    setDraft(prev => ({
      ...prev,
      selections: question.multiSelect ? prev.selections : { ...prev.selections, [key]: [] },
      otherSelected: { ...prev.otherSelected, [key]: !wasOther },
    }));
    if (!wasOther) setTimeout(() => { otherInputRefs.current[key]?.focus(); }, 0);
  };
  const answersFromDraft = (): Record<string, string> | null => {
    const answers: Record<string, string> = {};
    for (const q of questions) {
      const key = q.question;
      const selected = selections[key] || [];
      if (otherSelected[key] && otherText[key]?.trim()) {
        const custom = otherText[key].trim();
        answers[key] = q.multiSelect && selected.length > 0 ? [...selected, custom].join(', ') : custom;
      } else if (selected.length > 0) {
        answers[key] = q.multiSelect ? selected.join(', ') : selected[0];
      }
    }
    return questions.every(q => answers[q.question]) ? answers : null;
  };
  const submit = () => {
    if (!open) return;
    const answers = answersFromDraft();
    if (answers) void host.askUserQuestionSubmit(questionId, answers);
  };
  const cancel = () => {
    if (open) void host.askUserQuestionCancel(questionId);
  };

  if (!toolCall || !questionId || questions.length === 0) return null;

  switch (status.phase) {
    case 'transcript':
      // Never a question on the host, and the transcript has its result: the
      // card a local session shows for a completed call, which offers nothing.
      return <LocalAskUserQuestionWidget {...props} />;
    case 'held':
      return (
        <InteractiveWidgetCard rootClassName="ask-user-question-widget" testId="ask-user-question-widget" state="held" tone="resolved">
          <InteractiveWidgetHeader icon={<QuestionMarkIcon />} title={status.title} />
          <InteractiveWidgetBody>
            <WidgetNoteRow rootClassName="ask-user-question-held" testId="ask-user-question-held">{status.text}</WidgetNoteRow>
            {questions.map((question, qIndex) => (
              <WidgetBlock key={qIndex} tag={question.header} question={question.question} />
            ))}
          </InteractiveWidgetBody>
        </InteractiveWidgetCard>
      );
    case 'answered':
      return (
        <InteractiveWidgetCard rootClassName="ask-user-question-widget" testId="ask-user-question-widget" state="completed" tone="resolved">
          <InteractiveWidgetHeader
            icon={<QuestionMarkIcon />}
            title="Questions Answered"
            trailing={<WidgetStatusPill tone="success" testId="ask-user-question-completed">Submitted</WidgetStatusPill>}
          />
          <InteractiveWidgetBody>
            {questions.map((question, qIndex) => {
              const answer = answeredAnswers[question.question];
              return (
                <WidgetBlock key={qIndex} tag={question.header} hint={question.multiSelect ? 'Multiple selection' : undefined} question={question.question}>
                  <WidgetOptionList>
                    {question.options.map((option, oIndex) => (
                      <WidgetOptionRow
                        key={oIndex}
                        label={option.label}
                        description={option.description || undefined}
                        selected={question.multiSelect ? (answer?.split(', ') || []).includes(option.label) : answer === option.label}
                      />
                    ))}
                  </WidgetOptionList>
                  {answer && <div className="mt-2 pt-2 border-t border-nim text-xs text-nim-muted italic">Selected: {answer}</div>}
                </WidgetBlock>
              );
            })}
          </InteractiveWidgetBody>
        </InteractiveWidgetCard>
      );
    case 'open': {
      const allAnswered = answersFromDraft() !== null;
      return (
        <InteractiveWidgetCard rootClassName="ask-user-question-widget" testId="ask-user-question-widget" state="pending" tone="active">
          <InteractiveWidgetHeader icon={<QuestionMarkIcon />} title="Questions" />
          <InteractiveWidgetBody>
            {questions.map((question, qIndex) => {
              const selectedOptions = selections[question.question] || [];
              const isOther = otherSelected[question.question] || false;
              return (
                <WidgetBlock key={qIndex} tag={question.header} hint={question.multiSelect ? 'Select multiple' : undefined} question={question.question}>
                  <WidgetOptionList>
                    {question.options.map((option, oIndex) => {
                      const isSelected = selectedOptions.includes(option.label);
                      return (
                        <WidgetOptionRow
                          key={oIndex}
                          testId="ask-user-question-option"
                          dataAttributes={{ 'data-option-label': option.label, 'data-selected': isSelected }}
                          label={option.label}
                          description={option.description || undefined}
                          selected={isSelected}
                          onSelect={() => toggleOption(question, option.label)}
                        />
                      );
                    })}
                    <div
                      data-testid="ask-user-question-other"
                      data-selected={isOther}
                      className={`rounded border transition-all duration-150 ${isOther ? 'border-nim-primary bg-[color-mix(in_srgb,var(--nim-primary)_8%,var(--nim-bg-secondary))]' : 'border-nim bg-nim-secondary hover:bg-nim-hover'}`}
                    >
                      <button type="button" onClick={() => toggleOther(question)} className="flex items-start gap-2 py-2 px-2.5 w-full cursor-pointer text-left bg-transparent">
                        <div className={`w-4 h-4 mt-0.5 shrink-0 border rounded-sm flex items-center justify-center transition-colors ${isOther ? 'bg-nim-primary border-nim-primary text-nim-on-primary' : 'bg-nim border-nim text-nim-primary'}`}>
                          {isOther && (
                            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" xmlns="http://www.w3.org/2000/svg">
                              <path d="M8.5 2.5L3.75 7.25L1.5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                            </svg>
                          )}
                        </div>
                        <span className="text-[0.8125rem] font-medium text-nim leading-snug">Other</span>
                      </button>
                      {isOther && (
                        <div className="px-2.5 pb-2">
                          <textarea
                            ref={(el) => { otherInputRefs.current[question.question] = el; }}
                            data-testid="ask-user-question-other-input"
                            value={otherText[question.question] || ''}
                            onChange={(e) => { const value = e.target.value; setDraft(prev => ({ ...prev, otherText: { ...prev.otherText, [question.question]: value } })); }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.shiftKey && allAnswered) {
                                e.preventDefault();
                                submit();
                              }
                            }}
                            placeholder="Type your answer..."
                            rows={2}
                            className="w-full px-2.5 py-2 rounded border border-nim bg-nim text-sm text-nim placeholder-nim-faint resize-y focus:outline-none focus:border-nim-primary"
                          />
                        </div>
                      )}
                    </div>
                  </WidgetOptionList>
                </WidgetBlock>
              );
            })}
            {status.note && (
              <WidgetNoteRow rootClassName="ask-user-question-note" testId="ask-user-question-note">{status.note}</WidgetNoteRow>
            )}
            <WidgetFooter>
              <WidgetActionButton variant="secondary" testId="ask-user-question-cancel" onClick={cancel}>Cancel</WidgetActionButton>
              <WidgetActionButton variant="primary" testId="ask-user-question-submit" onClick={submit} disabled={!allAnswered}>Submit</WidgetActionButton>
            </WidgetFooter>
          </InteractiveWidgetBody>
        </InteractiveWidgetCard>
      );
    }
  }
};

/**
 * The question card. A host that is the authority on its decisions (it has
 * `decisionStatusAtom`) gets the card above; every other host (desktop local,
 * mobile, none yet) gets the card as it always was.
 */
export const AskUserQuestionWidget: React.FC<CustomToolWidgetProps> = (props) => {
  const host = useAtomValue(interactiveWidgetHostAtom(props.sessionId));
  if (host?.decisionStatusAtom) return <HostAskUserQuestionWidget {...props} host={host as DecisionAuthorityHost} />;
  return <LocalAskUserQuestionWidget {...props} />;
};
