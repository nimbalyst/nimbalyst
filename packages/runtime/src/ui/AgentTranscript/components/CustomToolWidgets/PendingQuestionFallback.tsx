/**
 * PendingQuestionFallback
 *
 * The question widgets draw from the transcript row for their tool call. When
 * main is waiting on a question (AskUserQuestion / PromptForUserInput) and that
 * row has not loaded, nothing was drawn and the session waited until it was
 * interrupted (#2126, #2085, #1915, #1442). The host already receives every
 * pending prompt with its full content (the renderer's pending-prompts state
 * that drives the waiting indicator and voice mode); this draws the same
 * widget from that data until the row arrives, then steps aside so the row's
 * widget takes over with the same draft.
 *
 * It also logs one line per prompt when no row widget has mounted for a
 * pending prompt after a short interval, so the next field report carries the
 * session and tool call id of the form that did not appear.
 */

import React, { useEffect, useMemo, useRef } from 'react';
import { getCodexToolLookupAliases } from '../../../../ai/server/toolLookupIds';
import type { TranscriptViewMessage } from '../../../../ai/server/transcript/TranscriptProjector';
import { AskUserQuestionWidget } from './AskUserQuestionWidget';
import { RequestUserInputWidget } from './RequestUserInputWidget';
import {
  QuestionWidgetSourceContext,
  rowQuestionWidgetCount,
  useQuestionWidgetMountsVersion,
} from './questionWidgetMounts';

/** The subset of the host's pending-prompt record this component reads. */
export interface PendingQuestionPrompt {
  promptId: string;
  promptType: string;
  data: any;
  createdAt?: number;
}

const ASK_PROMPT_TYPE = 'ask_user_question_request';
const FORM_PROMPT_TYPE = 'request_user_input_request';

/** How long a pending prompt may go without a row widget before it is logged. */
export const MISSING_QUESTION_WIDGET_LOG_DELAY_MS = 3000;

// Module-level so a remount of the transcript does not log the same prompt again.
const loggedMissingPromptIds = new Set<string>();

// ------------------------------------------------------------
// Orphan detection
// ------------------------------------------------------------

function isQuestionPrompt(prompt: PendingQuestionPrompt): boolean {
  return prompt.promptType === ASK_PROMPT_TYPE || prompt.promptType === FORM_PROMPT_TYPE;
}

function collectToolCallIds(messages: TranscriptViewMessage[], into: Set<string>): Set<string> {
  for (const message of messages) {
    const id = message.toolCall?.providerToolCallId;
    if (id) {
      for (const alias of getCodexToolLookupAliases(id)) into.add(alias);
    }
    if (message.subagent?.childEvents?.length) collectToolCallIds(message.subagent.childEvents, into);
  }
  return into;
}

function syntheticToolMessage(prompt: PendingQuestionPrompt): TranscriptViewMessage {
  const isAsk = prompt.promptType === ASK_PROMPT_TYPE;
  const args = isAsk
    ? { questions: Array.isArray(prompt.data?.questions) ? prompt.data.questions : [] }
    : (prompt.data?.args ?? {});
  const toolName = isAsk ? 'AskUserQuestion' : 'PromptForUserInput';
  return {
    id: -1,
    sequence: -1,
    createdAt: new Date(prompt.createdAt ?? Date.now()),
    type: 'tool_call',
    subagentId: null,
    toolCall: {
      toolName,
      toolDisplayName: toolName,
      status: 'running',
      description: null,
      arguments: args,
      targetFilePath: null,
      mcpServer: null,
      mcpTool: null,
      providerToolCallId: prompt.promptId,
      progress: [],
    },
  };
}

/**
 * Question prompts pending in main that no transcript row widget is showing,
 * as tool-call messages a widget can draw. Whether a row for the id exists is
 * not the test: a collapsed or virtualized row has no widget mounted (#2126).
 */
export function orphanedQuestionPrompts(
  prompts: readonly PendingQuestionPrompt[],
  isRowWidgetMounted: (id: string) => boolean,
): TranscriptViewMessage[] {
  const seen = new Set<string>();
  const orphans: TranscriptViewMessage[] = [];
  for (const prompt of prompts) {
    if (!isQuestionPrompt(prompt) || !prompt.promptId) continue;
    if (isRowWidgetMounted(prompt.promptId) || seen.has(prompt.promptId)) continue;
    seen.add(prompt.promptId);
    orphans.push(syntheticToolMessage(prompt));
  }
  return orphans;
}

// ------------------------------------------------------------
// Component
// ------------------------------------------------------------

interface PendingQuestionFallbackProps {
  sessionId: string;
  prompts: readonly PendingQuestionPrompt[] | undefined;
  messages: TranscriptViewMessage[];
}

const NOOP = () => {};

export const PendingQuestionFallback: React.FC<PendingQuestionFallbackProps> = ({ sessionId, prompts, messages }) => {
  const mountsVersion = useQuestionWidgetMountsVersion();
  const orphans = useMemo(
    () => orphanedQuestionPrompts(prompts ?? [], id => rowQuestionWidgetCount(sessionId, id) > 0),
    [sessionId, prompts, mountsVersion],
  );
  const rowIds = useMemo(() => collectToolCallIds(messages, new Set()), [messages]);

  const orphanIdsRef = useRef<Set<string>>(new Set());
  orphanIdsRef.current = new Set(orphans.map(m => m.toolCall!.providerToolCallId!));
  const rowIdsRef = useRef(rowIds);
  rowIdsRef.current = rowIds;
  const messageCountRef = useRef(messages.length);
  messageCountRef.current = messages.length;

  // Diagnostic for #2126: one line per prompt that has no row widget after the
  // grace interval. Only transcript rows count as mounts.
  const questionPromptIdsKey = (prompts ?? [])
    .filter(isQuestionPrompt)
    .map(p => p.promptId)
    .filter(Boolean)
    .join('\u0000');
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => {
    const ids = new Set(questionPromptIdsKey ? questionPromptIdsKey.split('\u0000') : []);
    const timers = timersRef.current;
    for (const [id, timer] of timers) {
      if (!ids.has(id)) {
        clearTimeout(timer);
        timers.delete(id);
      }
    }
    for (const id of ids) {
      if (timers.has(id) || loggedMissingPromptIds.has(id)) continue;
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        const fallbackShown = orphanIdsRef.current.has(id);
        if (rowQuestionWidgetCount(sessionId, id) > 0 || loggedMissingPromptIds.has(id)) return;
        loggedMissingPromptIds.add(id);
        console.warn(
          `[PendingQuestionFallback] no question widget mounted from the transcript for a pending prompt: session=${sessionId} toolCallId=${id} rowLoaded=${rowIdsRef.current.has(id)} fallbackShown=${fallbackShown} messages=${messageCountRef.current}`,
        );
      }, MISSING_QUESTION_WIDGET_LOG_DELAY_MS));
    }
  }, [questionPromptIdsKey, sessionId]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  if (orphans.length === 0) return null;

  return (
    <QuestionWidgetSourceContext.Provider value="fallback">
    <div className="pending-question-fallback flex flex-col gap-2 px-4 py-2" data-testid="pending-question-fallback">
      {orphans.map(message => {
        const id = message.toolCall!.providerToolCallId!;
        const Widget = message.toolCall!.toolName === 'AskUserQuestion' ? AskUserQuestionWidget : RequestUserInputWidget;
        return (
          <div key={id} data-transcript-tool-id={id}>
            <Widget message={message} sessionId={sessionId} isExpanded onToggle={NOOP} />
          </div>
        );
      })}
    </div>
    </QuestionWidgetSourceContext.Provider>
  );
};
