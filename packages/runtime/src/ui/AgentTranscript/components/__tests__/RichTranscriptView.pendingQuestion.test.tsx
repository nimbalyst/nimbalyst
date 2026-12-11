/**
 * #2126 review V3-01: a form for a tool call id is on screen if and only if
 * main is still waiting on that id and the session is on screen. The fallback
 * form used to be unreachable with an empty transcript, and was suppressed by
 * any row for the id even when no widget for it was mounted.
 */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Provider as JotaiProvider } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptViewMessage } from '../../../../ai/server/transcript/TranscriptProjector';
import { RichTranscriptView } from '../RichTranscriptView';
import { store } from '../../../../store/store';
import { setInteractiveWidgetHost } from '../../../../store/atoms/interactiveWidgetHost';
import { clearAskUserQuestionDraft } from '../../../../store/atoms/askUserQuestionDraft';
import type { InteractiveWidgetHost } from '../CustomToolWidgets/InteractiveWidgetHost';
import type { PendingQuestionPrompt } from '../CustomToolWidgets/PendingQuestionFallback';

vi.mock('virtua', async () => {
  const ReactModule = await import('react');
  return {
    VList: ReactModule.forwardRef(({ children }: { children: React.ReactNode }, ref) => {
      ReactModule.useImperativeHandle(ref, () => ({
        cache: undefined,
        scrollOffset: 0,
        scrollSize: 300,
        viewportSize: 100,
        findItemIndex: () => 0,
        scrollToIndex: vi.fn(),
        scrollBy: vi.fn(),
      }));
      return <div data-testid="mock-vlist">{ReactModule.Children.toArray(children)}</div>;
    }),
  };
});

const SESSION_ID = 'pending-question-view';
const QUESTIONS = [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }];

const prompt = (id: string): PendingQuestionPrompt => ({
  promptId: id,
  promptType: 'ask_user_question_request',
  data: { questionId: id, questions: QUESTIONS },
  createdAt: 1,
});

function message(index: number, overrides: Partial<TranscriptViewMessage>): TranscriptViewMessage {
  return { id: index + 1, sequence: index + 1, createdAt: new Date(1_784_648_445_000 + index), type: 'assistant_message', subagentId: null, ...overrides };
}

const questionRow = (index: number, id: string) => message(index, {
  type: 'tool_call',
  toolCall: {
    toolName: 'AskUserQuestion', toolDisplayName: 'AskUserQuestion', status: 'running', description: null,
    arguments: { questions: QUESTIONS }, targetFilePath: null, mcpServer: null, mcpTool: null,
    providerToolCallId: id, progress: [],
  },
});

let host: { askUserQuestionSubmit: ReturnType<typeof vi.fn>; askUserQuestionCancel: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.stubGlobal('CSS', { highlights: { delete: vi.fn(), set: vi.fn() } });
  host = { askUserQuestionSubmit: vi.fn().mockResolvedValue(undefined), askUserQuestionCancel: vi.fn().mockResolvedValue(undefined) };
  setInteractiveWidgetHost(SESSION_ID, host as unknown as InteractiveWidgetHost);
});

function view(messages: TranscriptViewMessage[], prompts: PendingQuestionPrompt[], showToolCalls = true) {
  return (
    <JotaiProvider store={store}>
      <RichTranscriptView
        sessionId={SESSION_ID}
        sessionStatus="waiting"
        hasPendingInteractivePrompt={prompts.length > 0}
        pendingQuestionPrompts={prompts}
        messages={messages}
        provider="claude-code"
        persistScrollState={false}
        settings={{ showToolCalls, showThinking: true, compactMode: false, collapseTools: false, showSessionInit: false }}
      />
    </JotaiProvider>
  );
}

describe('a question main is waiting on', () => {
  it('is an answerable form when the transcript has no messages yet', async () => {
    clearAskUserQuestionDraft('q-empty');
    render(view([], [prompt('q-empty')]));
    await act(async () => {});
    expect(screen.getAllByTestId('ask-user-question-widget')).toHaveLength(1);
    const blue = screen.getAllByTestId('ask-user-question-option').find(el => el.getAttribute('data-option-label') === 'Blue')!;
    fireEvent.click(blue.querySelector('button') ?? blue);
    await act(async () => {
      fireEvent.click(screen.getByTestId('ask-user-question-submit'));
    });
    expect(host.askUserQuestionSubmit).toHaveBeenCalledWith('q-empty', { 'Which color?': 'Blue' });
  });

  it('is drawn by the fallback when its row exists but no widget for it is mounted', async () => {
    clearAskUserQuestionDraft('q-hidden');
    // A subagent's child row: the subagent block is collapsed, so its
    // question widget is not mounted.
    const subagent = message(1, {
      type: 'subagent',
      subagent: { agentType: 'general-purpose', status: 'running', childEvents: [questionRow(2, 'q-hidden')] } as any,
    });
    render(view([message(0, { type: 'user_message', text: 'go' }), subagent], [prompt('q-hidden')]));
    await act(async () => {});
    expect(screen.getAllByTestId('ask-user-question-widget')).toHaveLength(1);
    expect(screen.getByTestId('pending-question-fallback')).not.toBeNull();
  });

  it('leaves exactly one form once the row widget mounts', async () => {
    clearAskUserQuestionDraft('q-row');
    const v = render(view([], [prompt('q-row')]));
    await act(async () => {});
    expect(screen.getAllByTestId('ask-user-question-widget')).toHaveLength(1);
    v.rerender(view([message(0, { type: 'user_message', text: 'go' }), questionRow(1, 'q-row')], [prompt('q-row')]));
    await act(async () => {});
    expect(screen.getAllByTestId('ask-user-question-widget')).toHaveLength(1);
    expect(screen.queryByTestId('pending-question-fallback')).toBeNull();
  });
});
