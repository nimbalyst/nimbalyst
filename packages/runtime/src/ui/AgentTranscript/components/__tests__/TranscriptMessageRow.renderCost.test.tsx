// @vitest-environment jsdom
/**
 * Transcript rows and tool cards are memoized so a streamed text frame only
 * re-renders the row whose message changed. virtua wraps each item in a memo
 * keyed on the element, which never matches, so without this every visible
 * row and tool widget repaints once per frame. Nothing on screen shows the
 * waste, hence a test.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptViewMessage } from '../../../../ai/server/types';
import { setTranscriptToolWidgets, clearTranscriptToolWidgets } from '../../contributions/TranscriptToolWidgetContributions';
import type { CustomToolWidgetProps } from '../CustomToolWidgets';
import { TranscriptToolCard, type SubagentChildContext, type TranscriptToolShared } from '../TranscriptToolCard';
import { TranscriptMessageRow, computeTranscriptRowInfos, type TranscriptRowInfo } from '../TranscriptMessageRow';
import { getInteractiveWidgetHost, registerInteractiveWidgetHost, unregisterInteractiveWidgetHost } from '../../../../store/atoms/interactiveWidgetHost';
import type { InteractiveWidgetHost } from '../CustomToolWidgets/InteractiveWidgetHost';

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

  it('a widget on a row read from the parent cannot answer anything, in the fork or the parent', () => {
    render(row(question({ inheritedFrom: 'p' })));
    fireEvent.click(screen.getByTestId('probe-answer'));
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

  it('marks the fork point with a divider that opens the parent', () => {
    const onOpenSession = vi.fn();
    render(row(msg(0, { type: 'system_message', text: '', inheritedFrom: 'p', forkDivider: { sessionId: 'p', title: 'Parent work' } }),
      { toolShared: { ...shared, onOpenSession } }));
    fireEvent.click(screen.getByRole('button', { name: 'Parent work' }));
    expect(onOpenSession).toHaveBeenCalledWith('p');
  });
});
