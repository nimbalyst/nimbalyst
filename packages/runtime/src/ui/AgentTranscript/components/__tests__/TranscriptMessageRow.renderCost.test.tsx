// @vitest-environment jsdom
/**
 * Transcript rows and tool cards are memoized so a streamed text frame only
 * re-renders the row whose message changed. virtua wraps each item in a memo
 * keyed on the element, which never matches, so without this every visible
 * row and tool widget repaints once per frame. Nothing on screen shows the
 * waste, hence a test.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptViewMessage } from '../../../../ai/server/types';
import { setTranscriptToolWidgets, clearTranscriptToolWidgets } from '../../contributions/TranscriptToolWidgetContributions';
import type { CustomToolWidgetProps } from '../CustomToolWidgets';
import { TranscriptToolCard, type SubagentChildContext, type TranscriptToolShared } from '../TranscriptToolCard';
import { TranscriptMessageRow, computeTranscriptRowInfos, type TranscriptRowInfo } from '../TranscriptMessageRow';
import { getInteractiveWidgetHost, registerInteractiveWidgetHost, unregisterInteractiveWidgetHost } from '../../../../store/atoms/interactiveWidgetHost';
import type { InteractiveWidgetHost } from '../CustomToolWidgets/InteractiveWidgetHost';
import { PendingQuestionFallback } from '../CustomToolWidgets/PendingQuestionFallback';
import { Provider as JotaiProvider } from 'jotai';
import { store } from '../../../../store/store';

const segmentRenders = vi.hoisted(() => ({ byText: new Map<string, number>() }));

// Counts row renders: a message row renders exactly one MessageSegment.
vi.mock('../MessageSegment', () => ({
  MessageSegment: ({ message }: { message: TranscriptViewMessage }) => {
    const key = message.text ?? '';
    segmentRenders.byText.set(key, (segmentRenders.byText.get(key) ?? 0) + 1);
    return <div>{key}</div>;
  },
}));

let widgetRenders = 0;
const CountingWidget: React.FC<CustomToolWidgetProps> = ({ isExpanded }) => {
  widgetRenders++;
  return <div data-expanded={String(isExpanded)} />;
};

const shared: TranscriptToolShared = { sessionId: 's1', onToggleTool: () => {} };
const subagentContext: SubagentChildContext = { expandedTools: new Set(), skippedQuestionIds: new Set() };
const noop = () => {};

function msg(index: number, overrides: Partial<TranscriptViewMessage>): TranscriptViewMessage {
  return {
    id: index + 1,
    sequence: index + 1,
    createdAt: new Date(1_784_648_445_000 + index * 1000),
    type: 'assistant_message',
    subagentId: null,
    ...overrides,
  } as TranscriptViewMessage;
}

const toolMsg = msg(1, {
  type: 'tool_call',
  toolCall: {
    toolName: 'CountTool',
    toolDisplayName: 'CountTool',
    status: 'completed',
    description: null,
    arguments: {},
    targetFilePath: null,
    mcpServer: null,
    mcpTool: null,
    providerToolCallId: 'call-1',
    progress: [],
  } as unknown as TranscriptViewMessage['toolCall'],
});

function infosFor(messages: TranscriptViewMessage[], previous: TranscriptRowInfo[] | null) {
  return computeTranscriptRowInfos(messages, {
    showToolCalls: true,
    expandedTools: new Set(),
    supersededToolIndices: new Set(),
    skippedQuestionIds: subagentContext.skippedQuestionIds,
    subagentContext,
    isWaitingForResponse: true,
    restartAfterIndex: -1,
  }, previous);
}

function Rows({ messages, infos }: { messages: TranscriptViewMessage[]; infos: TranscriptRowInfo[]; tick: number }) {
  return (
    <>
      {messages.map((message, index) => (
        <TranscriptMessageRow
          key={message.id}
          message={message}
          index={index}
          info={infos[index]}
          isCollapsed={false}
          isCopied={false}
          showThinking
          compactMode={false}
          toolShared={shared}
          onToggleCollapse={noop}
          onCopy={noop}
          registerMessageRef={noop}
        />
      ))}
    </>
  );
}

describe('transcript row memoization', () => {
  beforeEach(() => {
    widgetRenders = 0;
    segmentRenders.byText.clear();
    setTranscriptToolWidgets('render-cost-test', { CountTool: CountingWidget });
  });
  afterEach(() => { clearTranscriptToolWidgets('render-cost-test'); cleanup(); });

  it.each([false, true])('separates human and child-report authors across tool-only turns (reportFirst=%s)', reportFirst => {
    const human = msg(0, { type: 'user_message', text: 'Continue', promptActor: 'human' });
    const report = msg(2, { type: 'user_message', promptActor: 'agent',
      text: '[Child Session Update]\nSession: "Worker" (child)\nStatus: idle\nEvent: session:completed\nRecent messages:\n- Assistant: ' + 'Done. '.repeat(40) });
    const messages = reportFirst ? [report, toolMsg, human] : [human, toolMsg, report];
    const infos = infosFor(messages, null);
    expect(infos[0].isNewGroup).toBe(true);
    expect(infos[2].isNewGroup).toBe(true);
    render(<Rows messages={messages} infos={infos} tick={0} />);
    expect(screen.getAllByText('You')).toHaveLength(1);
    expect(screen.getAllByText('Child session update')).toHaveLength(1);
    // Both messages exceed 200 chars only on the report side; it keeps the whole-message collapse control.
    expect(screen.getAllByTitle('Collapse message')).toHaveLength(1);
  });

  it('a tool card re-renders its widget only when its own props change', () => {
    const card = (tick: number, isExpanded: boolean) => (
      <div data-tick={tick}>
        <TranscriptToolCard toolMsg={toolMsg} toolIndex={1} depth={0} isExpanded={isExpanded} superseded={false} shared={shared} />
      </div>
    );
    const { rerender } = render(card(0, false));
    rerender(card(1, false));
    expect(widgetRenders).toBe(1);
    rerender(card(2, true));
    expect(widgetRenders).toBe(2);
  });

  it('a streamed text patch re-renders only the changed row', () => {
    const messages = [
      msg(0, { type: 'user_message', text: 'first prompt' }),
      toolMsg,
      msg(2, { text: 'first answer' }),
      msg(3, { type: 'user_message', text: 'second prompt' }),
      msg(4, { text: 'streaming' }),
    ];
    const infos = infosFor(messages, null);
    expect(infos[1].kind).toBe('hidden'); // grouped under the assistant row
    expect(infos[2].toolEntries?.map(e => e.index)).toEqual([1]);

    const { rerender } = render(<Rows messages={messages} infos={infos} tick={0} />);
    // Parent re-render with nothing changed: no row renders.
    rerender(<Rows messages={messages} infos={infos} tick={1} />);
    expect(Object.fromEntries(segmentRenders.byText)).toEqual({
      'first prompt': 1, 'first answer': 1, 'second prompt': 1, streaming: 1,
    });

    // Accumulator publishes a new object for the streaming message and a new array.
    const patched = [...messages.slice(0, 4), { ...messages[4], text: 'streaming more' }];
    const patchedInfos = infosFor(patched, infos);
    expect(patchedInfos.slice(0, 4)).toEqual(infos.slice(0, 4));
    patchedInfos.slice(0, 4).forEach((info, i) => expect(info).toBe(infos[i]));

    rerender(<Rows messages={patched} infos={patchedInfos} tick={2} />);
    expect(Object.fromEntries(segmentRenders.byText)).toEqual({
      'first prompt': 1, 'first answer': 1, 'second prompt': 1, streaming: 1, 'streaming more': 1,
    });
    expect(widgetRenders).toBe(1);
  });
});

describe('fork from a message (#2117)', () => {
  const answered: string[] = [];
  // Stands in for every interactive widget: actions go to the host registered
  // under the session id the row hands its widgets.
  const ProbeWidget: React.FC<CustomToolWidgetProps> = ({ sessionId }) => (
    <button data-testid="probe-answer" onClick={() => {
      const host = getInteractiveWidgetHost(sessionId);
      if (host) void host.askUserQuestionSubmit('q-1', { Next: 'Yes' });
    }}>answer</button>
  );
  const hostFor = (sessionId: string) => ({ askUserQuestionSubmit: async () => { answered.push(sessionId); } }) as unknown as InteractiveWidgetHost;
  const hosts = [['s1', hostFor('s1')], ['p', hostFor('p')]] as const;

  const question = (overrides: Partial<TranscriptViewMessage> = {}) => msg(0, {
    type: 'tool_call',
    toolCall: {
      toolName: 'ProbeTool', toolDisplayName: 'ProbeTool', status: 'running', description: null, arguments: {},
      targetFilePath: null, mcpServer: null, mcpTool: null, providerToolCallId: 'q-1', progress: [],
    } as unknown as TranscriptViewMessage['toolCall'],
    ...overrides,
  });

  const row = (message: TranscriptViewMessage, props: Partial<React.ComponentProps<typeof TranscriptMessageRow>> = {}) => (
    <TranscriptMessageRow message={message} index={0} info={infosFor([message], null)[0]} isCollapsed={false} isCopied={false}
      showThinking compactMode={false} toolShared={shared} onToggleCollapse={noop} onCopy={noop} registerMessageRef={noop} {...props} />
  );

  beforeEach(() => {
    answered.length = 0;
    setTranscriptToolWidgets('fork-test', { ProbeTool: ProbeWidget });
    hosts.forEach(([id, host]) => registerInteractiveWidgetHost(id, host));
  });
  afterEach(() => {
    clearTranscriptToolWidgets('fork-test');
    hosts.forEach(([id, host]) => unregisterInteractiveWidgetHost(id, host));
    cleanup();
  });

  it('a row read from the parent mounts no live widget, so it cannot answer anything, in the fork or the parent', () => {
    render(row(question({ inheritedFrom: 'p' })));
    expect(screen.queryByTestId('probe-answer')).toBeNull();
    screen.getByTestId('inherited-tool-card').querySelectorAll('button').forEach(el => fireEvent.click(el));
    expect(answered).toEqual([]);
  });

  it('the same widget on the fork\'s own row answers in the fork', () => {
    render(row(question()));
    fireEvent.click(screen.getByTestId('probe-answer'));
    expect(answered).toEqual(['s1']);
  });

  it('offers Fork from here only on saved user messages, when the host supports it', () => {
    const onFork = vi.fn();
    const saved = msg(0, { type: 'user_message', text: 'retry this', rawMessageId: 41 });
    const { unmount } = render(row(saved, { onForkFromMessage: onFork }));
    fireEvent.click(screen.getByTestId('transcript-fork-from-message'));
    expect(onFork).toHaveBeenCalledWith(saved);
    unmount();

    render(<>
      {row(msg(0, { type: 'user_message', text: 'unsaved', id: -5 }), { onForkFromMessage: onFork })}
      {row(saved)}
      {row(msg(1, { text: 'reply' }), { onForkFromMessage: onFork })}
    </>);
    expect(screen.queryByTestId('transcript-fork-from-message')).toBeNull();
  });

  describe('an unanswered question read from the parent, with the real question widgets (#2117)', () => {
    const askArgs = { questions: [{ question: 'Proceed?', header: 'Go', multiSelect: false,
      options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] };
    const formArgs = { title: 'Pick', fields: [{ type: 'confirm', id: 'ok', label: 'Proceed?', defaultValue: true }] };
    const kinds = [
      { toolName: 'AskUserQuestion', args: askArgs, promptType: 'ask_user_question_request' },
      { toolName: 'PromptForUserInput', args: formArgs, promptType: 'request_user_input_request' },
    ] as const;
    let counter = 0;
    let qid = '';
    const parentHost = {
      askUserQuestionSubmit: vi.fn(async () => {}),
      askUserQuestionCancel: vi.fn(async () => {}),
      requestUserInputSubmit: vi.fn(async () => {}),
      requestUserInputCancel: vi.fn(async () => {}),
    };
    beforeEach(() => {
      qid = `fork-q-${++counter}`;
      Object.values(parentHost).forEach(fn => fn.mockClear());
      registerInteractiveWidgetHost('p-own', parentHost as unknown as InteractiveWidgetHost);
    });
    afterEach(() => unregisterInteractiveWidgetHost('p-own', parentHost as unknown as InteractiveWidgetHost));

    const call = (kind: typeof kinds[number]) => question({
      toolCall: { toolName: kind.toolName, toolDisplayName: kind.toolName, status: 'running', description: null, arguments: kind.args,
        targetFilePath: null, mcpServer: null, mcpTool: null, providerToolCallId: qid, progress: [] } as unknown as TranscriptViewMessage['toolCall'],
    });
    // The parent's own transcript and a fork showing the same row read from the parent.
    const parentRow = (m: TranscriptViewMessage) => <div data-testid="parent-row">{row(m, { toolShared: { sessionId: 'p-own', onToggleTool: noop } })}</div>;
    const forkRow = (m: TranscriptViewMessage) => <div data-testid="fork-row">{row({ ...m, inheritedFrom: 'p-own' })}</div>;
    const clickEverything = (container: HTMLElement) => {
      container.querySelectorAll('button, [role="button"], input, textarea').forEach(el => fireEvent.click(el));
      container.querySelectorAll('input, textarea').forEach(el => fireEvent.change(el, { target: { value: 'typed in the fork' } }));
    };

    it.each(kinds)('$toolName: nothing done in the fork\'s copy reaches what the parent reads', async (kind) => {
      render(<JotaiProvider store={store}>{parentRow(call(kind))}{forkRow(call(kind))}</JotaiProvider>);
      const parent = screen.getByTestId('parent-row');
      const before = parent.innerHTML;
      clickEverything(screen.getByTestId('fork-row'));
      await act(async () => {});
      expect(parent.innerHTML).toBe(before);
      Object.values(parentHost).forEach(fn => expect(fn).not.toHaveBeenCalled());
    });

    it.each(kinds)('$toolName: with only the fork\'s copy mounted, the parent still gets its pending-question form', (kind) => {
      render(<JotaiProvider store={store}>
        {forkRow(call(kind))}
        <PendingQuestionFallback sessionId="p-own" messages={[]}
          prompts={[{ promptId: qid, promptType: kind.promptType, data: kind.toolName === 'AskUserQuestion' ? kind.args : { args: kind.args } }]} />
      </JotaiProvider>);
      expect(screen.getByTestId('pending-question-fallback')).not.toBeNull();
    });

    it('a parent answer does not change the fork\'s copy until the fork reloads its history', async () => {
      const kind = kinds[0];
      render(<JotaiProvider store={store}>{parentRow(call(kind))}{forkRow(call(kind))}</JotaiProvider>);
      const fork = screen.getByTestId('fork-row');
      const before = fork.innerHTML;
      const parent = screen.getByTestId('parent-row');
      fireEvent.click(within(parent).getAllByTestId('ask-user-question-option')[0]);
      await act(async () => { fireEvent.click(within(parent).getByTestId('ask-user-question-submit')); });
      expect(parentHost.askUserQuestionSubmit).toHaveBeenCalledWith(qid, { 'Proceed?': 'Yes' });
      expect(fork.innerHTML).toBe(before);
      expect(within(fork).getByTestId('inherited-tool-card-status').textContent).toBe('Not answered in the original session');
    });

    it('the fork\'s copy shows the answer the parent recorded', () => {
      const answeredCall = call(kinds[0]);
      answeredCall.toolCall = { ...answeredCall.toolCall!, status: 'completed', result: JSON.stringify({ answers: { 'Proceed?': 'No' } }) };
      render(<JotaiProvider store={store}>{forkRow(answeredCall)}</JotaiProvider>);
      const fork = screen.getByTestId('fork-row');
      expect(within(fork).getByTestId('inherited-tool-card-status').textContent).toBe('Answered');
      expect(fork.textContent).toContain('Answer: No');
    });
  });

  it('marks the fork point with a divider that opens the parent', () => {
    const onOpenSession = vi.fn();
    render(row(msg(0, { type: 'system_message', text: '', inheritedFrom: 'p', forkDivider: { sessionId: 'p', title: 'Parent work' } }),
      { toolShared: { ...shared, onOpenSession } }));
    fireEvent.click(screen.getByRole('button', { name: 'Parent work' }));
    expect(onOpenSession).toHaveBeenCalledWith('p');
  });
});
