// @vitest-environment jsdom
/**
 * Transcript rows and tool cards are memoized so a streamed text frame only
 * re-renders the row whose message changed. virtua wraps each item in a memo
 * keyed on the element, which never matches, so without this every visible
 * row and tool widget repaints once per frame. Nothing on screen shows the
 * waste, hence a test.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { RichTranscriptView } from '../RichTranscriptView';
import { adaptExtensionToolWidget } from '../../contributions/ExtensionToolWidgetAdapter';
import * as extensionPlatform from '../../../../extensions/ExtensionPlatformService';
import { projectRawMessagesToViewMessages } from '../../../../ai/server/transcript/projectRawMessages';

beforeEach(() => vi.stubGlobal('CSS', { highlights: { delete: vi.fn(), set: vi.fn() } }));
afterEach(() => vi.unstubAllGlobals());

const virtualList = vi.hoisted(() => ({ renders: 0, setHideWaiting: undefined as undefined | ((hide: boolean) => void) }));
vi.mock('virtua', async () => {
  const ReactModule = await import('react');
  return {
    VList: ReactModule.forwardRef(({ children }: { children: React.ReactNode }, ref) => {
      virtualList.renders++;
      const [hideWaiting, setHideWaiting] = ReactModule.useState(false);
      ReactModule.useEffect(() => {
        virtualList.setHideWaiting = setHideWaiting;
        return () => { virtualList.setHideWaiting = undefined; };
      }, []);
      ReactModule.useImperativeHandle(ref, () => ({
        cache: undefined, scrollOffset: 0, scrollSize: 300, viewportSize: 100,
        findItemIndex: () => 0, scrollToIndex: vi.fn(), scrollBy: vi.fn(),
      }));
      const rows = ReactModule.Children.toArray(children);
      return <div>{hideWaiting ? rows.slice(0, 1) : rows}</div>;
    }),
  };
});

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
const CountingWidget: React.FC<CustomToolWidgetProps> = ({ message, isExpanded, onToggle }) => {
  widgetRenders++;
  return <button aria-expanded={isExpanded} onClick={onToggle}>Call {message.id}</button>;
};

const shared: TranscriptToolShared = { sessionId: 's1', onToggleTool: () => {} };
const subagentContext: SubagentChildContext = { expandedTools: new Set(), skippedQuestionIds: new Set() };
const noop = () => {};

it('attributes a widget prompt replayed from persisted history beside a typed prompt', async () => {
  const makeInput = (id: number, prompt: string, metadata?: Record<string, unknown>) => ({
    id, sessionId: 's1', source: 'claude-code', direction: 'input' as const,
    content: JSON.stringify({ prompt }), createdAt: new Date(id), metadata,
  });
  const messages = await projectRawMessagesToViewMessages([
    makeInput(1, 'My typed text'),
    makeInput(2, '[Nimbalyst: Message from extension widget "com.test.colors".]\nSelected blue', {
      promptProvenance: { actor: 'extension', origin: 'extension-widget', extensionId: 'com.test.colors', toolCallId: 'call-1' },
    }),
  ], 'claude-code');
  expect(messages[1]).toMatchObject({ text: 'Selected blue', promptActor: 'extension', promptOrigin: 'extension-widget',
    extensionWidget: { extensionId: 'com.test.colors', toolCallId: 'call-1' } });
  const { unmount } = render(<JotaiProvider store={store}><RichTranscriptView messages={messages} sessionId="s1" /></JotaiProvider>);
  expect(screen.getByText('My typed text').closest('.rich-transcript-message')?.querySelector('.rich-transcript-message-sender')?.textContent).toBe('You');
  expect(screen.getByText('Selected blue').closest('.rich-transcript-message')?.querySelector('.rich-transcript-message-sender')?.textContent).toBe('From com.test.colors widget');
  unmount();
});

it('starts a new header where the sender changes from the user to another session', async () => {
  const input = (id: number, prompt: string, promptProvenance: Record<string, unknown>) => ({
    id, sessionId: 's1', source: 'claude-code', direction: 'input' as const,
    content: JSON.stringify({ prompt }), createdAt: new Date(id), metadata: { promptProvenance },
  });
  const agent = { actor: 'agent', origin: 'session-orchestration', originSessionId: 'other', originSessionTitle: 'Reviewer' };
  const messages = await projectRawMessagesToViewMessages([
    input(1, 'My typed text', { actor: 'human', origin: 'composer' }),
    input(2, 'Agent request', agent),
    input(3, '[Child Session Update]\nSession: "Kid" (child-1)\nStatus: completed\nEvent: session:completed', { ...agent, origin: 'child-session-update' }),
  ], 'claude-code');
  const { container, unmount } = render(<JotaiProvider store={store}><RichTranscriptView messages={messages} sessionId="s1" /></JotaiProvider>);
  expect([...container.querySelectorAll('.rich-transcript-message-sender')].map(el => el.textContent))
    .toEqual(['You', 'From Reviewer', 'Child session update']);
  unmount();
});

it('keeps the virtual list render stable during focus and footer changes as a waiting card scrolls', async () => {
  const sessionId = 'extension-footer-render-cost';
  const extensionId = 'example.footer';
  const toolName = 'mcp__nimbalyst-footer__footer_choose';
  const identity = { version: 1 as const, extensionId, toolName, callId: 'call-footer', waitId: 'wait-footer' };
  const waiting = msg(1, { type: 'tool_call', toolCall: {
    ...toolMsg.toolCall!, toolName, toolDisplayName: 'Choose', status: 'running', providerToolCallId: identity.callId,
    extensionInteraction: { identity, presented: null },
  } });
  const invoke = vi.fn(async (channel: string) => channel === 'mcp:extension-tool-awaiting' ? true : [identity]);
  vi.stubGlobal('electronAPI', { invoke });
  const source = `extension:${extensionId}`;
  setTranscriptToolWidgets(source, { [toolName]: adaptExtensionToolWidget(({ host }) =>
    <button disabled={!host.submit}>Choose</button>, extensionId) });
  try {
    const { container } = render(transcript([msg(0, { type: 'user_message', text: 'Choose one' }), waiting], true, undefined, sessionId));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Choose' }) as HTMLButtonElement).disabled).toBe(false));
    await waitFor(() => expect(container.querySelector('.rich-transcript-messages.scroll-ready')).not.toBeNull());
    const before = virtualList.renders;
    fireEvent.focus(window);
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === 'mcp:extension-tool-awaiting').length).toBeGreaterThan(1));
    expect(virtualList.renders).toBe(before);
    act(() => virtualList.setHideWaiting!(true));
    expect(await screen.findByRole('button', { name: 'Cancel' })).toBeDefined();
    expect(virtualList.renders).toBe(before + 1);
    act(() => virtualList.setHideWaiting!(false));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull());
    expect(virtualList.renders).toBe(before + 2);
  } finally {
    cleanup();
    act(() => clearTranscriptToolWidgets(source));
  }
});

function transcript(messages: TranscriptViewMessage[], isProcessing: boolean, forkHistory?: TranscriptViewMessage[], sessionId = 'widget-turn', workspacePath = '/fixture') {
  return (
    <JotaiProvider store={store}>
      <RichTranscriptView sessionId={sessionId} messages={messages} isProcessing={isProcessing}
        ownsExtensionToolTurn forkHistory={forkHistory} workspacePath={workspacePath} persistScrollState={false} />
    </JotaiProvider>
  );
}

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

function agentMessage(index: number, id: string, childEvents: TranscriptViewMessage[] = []) {
  return msg(index, {
    type: 'subagent', subagentId: id,
    toolCall: {
      ...toolMsg.toolCall!, toolName: 'Task', providerToolCallId: id, status: 'running',
      arguments: { description: `Agent work ${index}` },
    },
    subagent: {
      agentType: 'Agent', status: 'running', isBackground: true, prompt: 'Check',
      teammateName: null, teamName: null, teammateMode: null, model: null, reasoningEffort: null, color: null,
      childEvents,
    },
  });
}

describe('Agent card auto-expansion', () => {
  afterEach(cleanup);
  const first = agentMessage(1, 'agent');
  const reply = msg(4, { text: 'Working' });
  const toggle = (index: number) => fireEvent.click(screen.getAllByTitle('Task')[index]);

  it('keeps a manually collapsed Agent card closed when another message arrives', () => {
    const { rerender } = render(transcript([first], true));
    expect(screen.getByText('Agent work 1')).toBeDefined();
    toggle(0);
    expect(screen.queryByText('Agent work 1')).toBeNull();
    rerender(transcript([first, reply], true));
    expect(screen.getByTitle('Task')).toBeDefined();
    expect(screen.queryByText('Agent work 1')).toBeNull();
  });

  it('auto-expands a newly arriving Agent card only once per mounted session', () => {
    const second = agentMessage(2, 'next');
    const { rerender, unmount } = render(transcript([first, reply], true));
    rerender(transcript([first, second, reply], true));
    expect(screen.getByText('Agent work 2')).toBeDefined();
    toggle(1);
    expect(screen.queryByText('Agent work 2')).toBeNull();
    rerender(transcript([first, second, { ...reply, text: 'Working on it' }], true));
    expect(screen.queryByText('Agent work 2')).toBeNull();
    expect(screen.getByText('Agent work 1')).toBeDefined();
    // Hosts can either reuse the view or mount a fresh one for a new session.
    rerender(transcript([second], true, undefined, 'reused-view'));
    expect(screen.getByText('Agent work 2')).toBeDefined();
    toggle(0);
    expect(screen.queryByText('Agent work 2')).toBeNull();
    unmount();
    render(transcript([second], true, undefined, 'other-session'));
    expect(screen.getByText('Agent work 2')).toBeDefined();
  });

  it('auto-expands a suffixed duplicate Agent card independently of its collapsed sibling', () => {
    const { rerender } = render(transcript([first, reply], true));
    toggle(0);
    const duplicate = agentMessage(2, 'agent');
    rerender(transcript([first, duplicate, reply], true));
    expect(screen.getAllByTitle('Task')).toHaveLength(2);
    expect(screen.getByText('Agent work 2')).toBeDefined();
    expect(screen.queryByText('Agent work 1')).toBeNull();
  });
});

describe('transcript row memoization', () => {
  beforeEach(() => {
    widgetRenders = 0;
    segmentRenders.byText.clear();
    setTranscriptToolWidgets('render-cost-test', { CountTool: CountingWidget });
  });
  afterEach(() => { cleanup(); clearTranscriptToolWidgets('render-cost-test'); });

  const call = (index: number, providerToolCallId: string | null) => msg(index, {
    type: 'tool_call', toolCall: { ...toolMsg.toolCall!, providerToolCallId },
  });
  const reply = msg(10, { text: 'Finished' });
  const earlier = call(0, 'earlier');
  const later = call(2, 'later');

  it('preserves grouped tool nodes when an earlier tool is inserted and removed', () => {
    const group = [toolMsg, later, reply];
    const { rerender } = render(transcript(group, false));
    const node = screen.getByText('Call 3');
    rerender(transcript([earlier, ...group], false));
    expect(screen.getByText('Call 3')).toBe(node);
    rerender(transcript(group, false));
    expect(screen.getByText('Call 3')).toBe(node);
  });

  it('preserves an Agent child node when an earlier child is inserted', () => {
    const agent = (childEvents: TranscriptViewMessage[]) => (
      <TranscriptToolCard toolIndex={0} depth={0} isExpanded superseded={false} shared={shared}
        subagentContext={{ ...subagentContext, expandedTools: new Set(['agent']) }} toolMsg={agentMessage(4, 'agent', childEvents)} />
    );
    // A child without a provider call id carries the parent agent's id.
    const child = { ...call(3, null), subagentId: 'agent' };
    const { rerender } = render(agent([later, child]));
    const node = screen.getByText('Call 3');
    const childNode = screen.getByText('Call 4');
    rerender(agent([earlier, later, child]));
    expect(screen.getByText('Call 3')).toBe(node);
    expect(screen.getByText('Call 4')).toBe(childNode);
    expect(childNode.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps distinct parent and echo nodes without duplicate-key warnings after an unrelated insert', () => {
    const errors = vi.spyOn(console, 'error');
    try {
      const group = [toolMsg, call(2, 'call-1'), call(3, 'call-1-i1'), reply];
      const { rerender } = render(transcript(group, false));
      const parent = screen.getByText('Call 2');
      const echo = screen.getByText('Call 3');
      fireEvent.click(echo);
      rerender(transcript([earlier, ...group], false));
      expect(errors.mock.calls.filter(args => /same key|unique .*key/i.test(args.join(' ')))).toEqual([]);
      expect(screen.getByText('Call 2')).toBe(parent);
      expect(screen.getByText('Call 3')).toBe(echo);
      expect(echo.getAttribute('aria-expanded')).toBe('true');
      expect(parent.getAttribute('aria-expanded')).toBe('false');
    } finally {
      errors.mockRestore();
    }
  });

  it('keeps only the selected same-name tool expanded after an insert without provider ids', () => {
    const selected = call(2, null);
    const { rerender } = render(transcript([selected, reply], false));
    fireEvent.click(screen.getByText('Call 3'));
    rerender(transcript([call(0, null), selected, reply], false));
    expect(screen.getByText('Call 3').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Call 1').getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps an unnamed tool expanded when another tool takes its previous index', () => {
    const unnamed = msg(2, { type: 'tool_call', toolCall: {
      ...toolMsg.toolCall!, providerToolCallId: null, toolName: '', result: 'Original result',
    } });
    const { rerender } = render(transcript([unnamed, reply], false));
    fireEvent.click(screen.getByText('Tool'));
    expect(screen.getByText('Original result')).toBeDefined();
    rerender(transcript([earlier, unnamed, reply], false));
    expect(screen.getByText('Original result')).toBeDefined();
  });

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

  it('does not re-render ordinary transcript rows on turn start or end', () => {
    const messages = [
      msg(0, { type: 'user_message', text: 'turn prompt' }),
      toolMsg,
      msg(2, { text: 'turn reply' }),
      msg(3, { type: 'user_message', text: 'next prompt' }),
    ];
    const { rerender } = render(transcript(messages, false));
    expect(widgetRenders).toBeGreaterThan(0);
    const previousRenders = new Map(segmentRenders.byText);
    const previousWidgetRenders = widgetRenders;

    rerender(transcript(messages, true));
    expect(segmentRenders.byText).toEqual(previousRenders);
    expect(widgetRenders).toBe(previousWidgetRenders);
    rerender(transcript(messages, false));
    expect(segmentRenders.byText).toEqual(previousRenders);
    expect(widgetRenders).toBe(previousWidgetRenders);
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

describe('extension widget turn liveness', () => {
  const source = 'extension:com.example.fixture';
  const name = 'mcp__nimbalyst-fixture__fixture_inspect';
  const prompt = msg(0, { type: 'user_message', text: 'start' });
  const call = msg(1, { type: 'tool_call', toolCall: { ...toolMsg.toolCall!, toolName: name, status: 'running' } });
  const next = msg(3, { type: 'user_message', text: 'next turn', optimistic: true });
  const inherited = msg(9, { type: 'tool_call', inheritedFrom: 'ancestor', toolCall: {
    ...call.toolCall!, providerToolCallId: 'inherited-call',
  } });
  const forkHistory = [inherited];

  function mockCatalog() {
    const getBackendTranscriptToolNames = vi.fn(async (_workspacePath: string) => [] as string[]);
    let listener: ((change: 'ownership' | 'catalog', path: string) => void) | undefined;
    const subscribeToTranscriptToolCatalog = vi.fn((callback: typeof listener) => {
      listener = callback;
      return () => { listener = undefined; };
    });
    vi.spyOn(extensionPlatform, 'hasExtensionPlatformService').mockReturnValue(true);
    vi.spyOn(extensionPlatform, 'getExtensionPlatformService').mockReturnValue({
      getBackendTranscriptToolCatalog: async (workspacePath: string) => ({
        workspacePath: '/fixture',
        names: await getBackendTranscriptToolNames(workspacePath),
      }),
      subscribeToTranscriptToolCatalog,
    } as unknown as extensionPlatform.ExtensionPlatformService);
    return {
      fetch: getBackendTranscriptToolNames,
      notify: (change: 'ownership' | 'catalog', path = '/fixture') => {
        act(() => listener?.(change, path));
      },
    };
  }

  function registerLiveCards() {
    const mounts = vi.fn();
    const unmounts = vi.fn();
    const seen = vi.fn();
    const ownsExtensionToolWindow = vi.fn(async () => true);
    const host = { ownsExtensionToolWindow } as unknown as InteractiveWidgetHost;
    const widget = adaptExtensionToolWidget(({ isLive, toolCall }) => {
      React.useEffect(() => {
        mounts(toolCall.id);
        return () => { unmounts(toolCall.id); };
      }, [toolCall.id]);
      seen(isLive);
      return null;
    });
    const register = () => act(() => setTranscriptToolWidgets(source, { [name]: widget }));
    const unregister = () => act(() => clearTranscriptToolWidgets(source));
    const messages = [prompt, call, msg(2, {
      type: 'tool_call', toolCall: { ...call.toolCall!, providerToolCallId: 'call-2' },
    }), msg(3, {
      type: 'tool_call', toolCall: { ...call.toolCall!, providerToolCallId: 'call-3' },
    })];
    register();
    registerInteractiveWidgetHost('widget-turn', host);
    return { mounts, unmounts, seen, ownsExtensionToolWindow, messages, register, unregister, dispose: () => {
      cleanup();
      unregisterInteractiveWidgetHost('widget-turn', host);
      unregister();
      vi.restoreAllMocks();
    } };
  }

  it('keeps all live widget instances through unchanged and unrelated catalog updates', async () => {
    const catalog = mockCatalog();
    const cards = registerLiveCards();
    try {
      render(transcript(cards.messages, true));
      await waitFor(() => expect(cards.seen).toHaveBeenLastCalledWith(true));
      // `seen` fires while rendering and `mounts` in an effect after the commit,
      // so the render being seen does not mean the cards have mounted yet.
      await waitFor(() => expect(cards.mounts).toHaveBeenCalledTimes(3));
      const initialOwnershipRequests = cards.ownsExtensionToolWindow.mock.calls.length;
      catalog.notify('catalog');
      await waitFor(() => expect(catalog.fetch).toHaveBeenCalledTimes(2));
      let finishOlderRequest: (names: string[]) => void = () => {};
      catalog.fetch.mockImplementationOnce(() => new Promise(resolve => { finishOlderRequest = resolve; }));
      catalog.notify('catalog');
      catalog.fetch.mockResolvedValue(['other.tool']);
      catalog.notify('catalog');
      await waitFor(() => expect(catalog.fetch).toHaveBeenCalledTimes(4));
      await act(async () => finishOlderRequest(['fixture.inspect']));
      expect(cards.mounts).toHaveBeenCalledTimes(3);
      expect(cards.unmounts).not.toHaveBeenCalled();
      expect(cards.ownsExtensionToolWindow).toHaveBeenCalledTimes(initialOwnershipRequests);
    } finally {
      cards.dispose();
    }
  });

  it.each(['delayed', 'rejected'] as const)('withholds widgets after resubscribe while the new catalog is %s', async response => {
    const catalog = mockCatalog();
    const cards = registerLiveCards();
    try {
      render(transcript(cards.messages, true));
      await waitFor(() => expect(cards.seen).toHaveBeenLastCalledWith(true));
      cards.unregister();
      cards.mounts.mockClear();
      let finishFetch: (names: string[]) => void = () => {};
      catalog.fetch
        .mockImplementation(async () => ['fixture.inspect'])
        .mockImplementationOnce(() => response === 'rejected'
          ? Promise.reject(new Error('first refresh failed'))
          : new Promise(resolve => { finishFetch = resolve; }));
      catalog.notify('catalog');
      cards.register();
      await waitFor(() => expect(catalog.fetch).toHaveBeenCalledTimes(2));
      expect(cards.mounts).not.toHaveBeenCalled();
      if (response === 'rejected') await waitFor(() => expect(catalog.fetch).toHaveBeenCalledTimes(3));
      else await act(async () => finishFetch(['fixture.inspect']));
      expect(cards.mounts).not.toHaveBeenCalled();
    } finally {
      cards.dispose();
    }
  });

  it('retries a failed initial catalog and shows widgets when all requests fail', async () => {
    const catalog = mockCatalog();
    catalog.fetch.mockRejectedValue(new Error('catalog unavailable'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cards = registerLiveCards();
    try {
      render(transcript(cards.messages, false));
      await waitFor(() => expect(cards.mounts).toHaveBeenCalledTimes(3));
      expect(catalog.fetch).toHaveBeenCalledTimes(3);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('tool catalog'), expect.any(Error));
    } finally {
      cards.dispose();
    }
  });

  it('keeps known backend collisions after all refresh attempts fail', async () => {
    const catalog = mockCatalog();
    catalog.fetch.mockResolvedValue(['fixture.inspect']);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cards = registerLiveCards();
    try {
      render(transcript(cards.messages, false));
      await act(async () => {});
      expect(catalog.fetch).toHaveBeenCalledOnce();
      expect(cards.mounts).not.toHaveBeenCalled();
      catalog.fetch.mockRejectedValue(new Error('catalog unavailable'));
      catalog.notify('catalog');
      await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('tool catalog'), expect.any(Error)));
      expect(catalog.fetch).toHaveBeenCalledTimes(4);
      expect(cards.mounts).not.toHaveBeenCalled();
    } finally {
      cards.dispose();
    }
  });

  it('rechecks worktree ownership during canonical resolution and for raw worktree events', async () => {
    const catalog = mockCatalog();
    let finishFetch: (names: string[]) => void = () => {};
    catalog.fetch.mockImplementationOnce(() => new Promise(resolve => { finishFetch = resolve; }));
    const cards = registerLiveCards();
    try {
      render(transcript(cards.messages, true, undefined, 'widget-turn', '/fixture/worktree'));
      await waitFor(() => expect(cards.ownsExtensionToolWindow).toHaveBeenCalledOnce());
      expect(cards.mounts).not.toHaveBeenCalled();

      cards.ownsExtensionToolWindow.mockResolvedValue(false);
      catalog.notify('ownership', '/fixture');
      await act(async () => finishFetch([]));

      await waitFor(() => expect(cards.ownsExtensionToolWindow).toHaveBeenCalledTimes(3));
      expect(cards.mounts).toHaveBeenCalledTimes(3);
      expect(cards.seen.mock.calls.slice(-3)).toEqual([[false], [false], [false]]);

      cards.ownsExtensionToolWindow.mockResolvedValue(true);
      catalog.notify('ownership', '/fixture/worktree');
      await waitFor(() => expect(cards.seen.mock.calls.slice(-3)).toEqual([[true], [true], [true]]));
      expect(cards.ownsExtensionToolWindow).toHaveBeenCalledTimes(4);
    } finally {
      cards.dispose();
    }
  });

  it('does not carry confirmed ownership from an earlier turn after an idle routing change', async () => {
    const catalog = mockCatalog();
    const cards = registerLiveCards();
    try {
      const { rerender } = render(transcript(cards.messages, true));
      await waitFor(() => expect(cards.seen).toHaveBeenLastCalledWith(true));
      rerender(transcript(cards.messages, false));
      cards.seen.mockClear();

      let confirmOwnership: (ownsWindow: boolean) => void = () => {};
      cards.ownsExtensionToolWindow.mockImplementationOnce(() =>
        new Promise(resolve => { confirmOwnership = resolve; }));
      catalog.notify('ownership');
      rerender(transcript(cards.messages, true));
      expect(cards.ownsExtensionToolWindow).toHaveBeenCalledTimes(2);
      expect(cards.seen.mock.calls.slice(-3)).toEqual([[false], [false], [false]]);
      await act(async () => confirmOwnership(false));
      expect(cards.seen.mock.calls).not.toContainEqual([true]);
    } finally {
      cards.dispose();
    }
  });

  it('shares confirmed ownership across live cards and keeps it during workspace rechecks', async () => {
    const catalog = mockCatalog();
    const cards = registerLiveCards();
    try {
      render(transcript(cards.messages, true));
      await waitFor(() => expect(cards.seen).toHaveBeenLastCalledWith(true));
      cards.seen.mockClear();
      let confirmOwnership: (owned: boolean) => void = () => {};
      cards.ownsExtensionToolWindow.mockImplementationOnce(() =>
        new Promise(resolve => { confirmOwnership = resolve; }));
      fireEvent.focus(window);
      expect(cards.seen.mock.calls).not.toContainEqual([false]);
      await act(async () => confirmOwnership(true));
      catalog.notify('ownership', '/elsewhere');
      await act(async () => {});
      expect(cards.ownsExtensionToolWindow).toHaveBeenCalledTimes(2);
      fireEvent.focus(window);
      await act(async () => {});
      expect(cards.ownsExtensionToolWindow).toHaveBeenCalledTimes(3);
      catalog.notify('ownership');
      await act(async () => {});
      expect(cards.ownsExtensionToolWindow).toHaveBeenCalledTimes(4);
      expect(cards.seen.mock.calls).not.toContainEqual([false]);
    } finally {
      cards.dispose();
    }
  });

  it('preserves an explicit prompt origin alongside the raw steer marker', async () => {
    const [projected] = await projectRawMessagesToViewMessages([{
      id: 1, sessionId: 'widget-turn', direction: 'input', source: 'claude-code',
      content: JSON.stringify({ prompt: 'resume' }), createdAt: new Date(),
      metadata: { deliveredMidTurn: true, promptOrigin: 'interactive-question' },
    }], 'claude-code');
    expect(projected?.promptOrigin).toBe('interactive-question');
  });

  it('withholds a renderer widget when a backend tool shares its advertised name in this workspace', async () => {
    const catalog = mockCatalog();
    catalog.fetch.mockResolvedValue(['fixture.inspect']);
    const cards = registerLiveCards();
    try {
      render(transcript(cards.messages, false, undefined, 'widget-turn', '/fixture/worktree'));
      await waitFor(() => expect(catalog.fetch).toHaveBeenCalledWith('/fixture/worktree'));
      await act(async () => {});
      expect(cards.mounts).not.toHaveBeenCalled();
      catalog.fetch.mockResolvedValue([]);
      catalog.notify('catalog', '/elsewhere');
      await act(async () => {});
      expect(catalog.fetch).toHaveBeenCalledOnce();
      catalog.notify('catalog', '/fixture');
      await waitFor(() => expect(cards.mounts).toHaveBeenCalledTimes(3));
    } finally {
      cards.dispose();
    }
  });

  it('keeps a running call live through steering and excludes optimistic, inherited, and idle calls', async () => {
    const [projected] = await projectRawMessagesToViewMessages([{
      id: 3, sessionId: 'widget-turn', direction: 'input', source: 'claude-code',
      content: JSON.stringify({ prompt: 'steer' }), createdAt: new Date(),
      metadata: { deliveredMidTurn: true },
    }], 'claude-code');
    expect(projected?.promptOrigin).toBe('steer');
    const steer = msg(2, { type: 'user_message', text: projected.text, promptOrigin: projected.promptOrigin });
    const host = { ownsExtensionToolWindow: vi.fn(async () => true) } as unknown as InteractiveWidgetHost;
    const seen = new Map<string, boolean>();
    setTranscriptToolWidgets(source, { [name]: adaptExtensionToolWidget(({ isLive, toolCall }) => {
      seen.set(toolCall.id, isLive);
      return null;
    }) });
    registerInteractiveWidgetHost('widget-turn', host);
    try {
      const { rerender } = render(transcript([prompt, call], true, forkHistory));
      await waitFor(() => expect(seen.get('call-1')).toBe(true));
      expect(seen.has('inherited-call')).toBe(false);
      rerender(transcript([prompt, call, steer], true, forkHistory));
      expect(seen.get('call-1')).toBe(true);
      rerender(transcript([prompt, call, steer], false, forkHistory));
      expect(seen.get('call-1')).toBe(false);
      rerender(transcript([prompt, call, steer, next], true, forkHistory));
      expect(seen.get('call-1')).toBe(false);
      rerender(transcript([prompt, call, steer, { ...next, optimistic: false }], true, forkHistory));
      expect(seen.get('call-1')).toBe(false);
    } finally {
      cleanup();
      unregisterInteractiveWidgetHost('widget-turn', host);
      clearTranscriptToolWidgets(source);
    }
  });

  it('rechecks a changed window without replacing the session host', async () => {
    const ownsExtensionToolWindow = vi.fn(async () => true);
    const host = { ownsExtensionToolWindow } as unknown as InteractiveWidgetHost;
    const seen = vi.fn();
    setTranscriptToolWidgets(source, { [name]: adaptExtensionToolWidget(({ isLive }) => {
      seen(isLive);
      return null;
    }) });
    registerInteractiveWidgetHost('widget-turn', host);
    try {
      const { rerender } = render(transcript([prompt, call], true));
      await waitFor(() => expect(seen).toHaveBeenLastCalledWith(true));
      ownsExtensionToolWindow.mockResolvedValue(false);
      fireEvent.focus(window);
      await waitFor(() => expect(seen).toHaveBeenLastCalledWith(false));
      const nextOwner = vi.fn(async () => true);
      const nextHost = { ownsExtensionToolWindow: nextOwner } as unknown as InteractiveWidgetHost;
      registerInteractiveWidgetHost('other-session', nextHost);
      try {
        rerender(transcript([prompt, call], true, undefined, 'other-session'));
        await waitFor(() => expect(seen).toHaveBeenLastCalledWith(true));
        expect(nextOwner).toHaveBeenCalled();
      } finally {
        unregisterInteractiveWidgetHost('other-session', nextHost);
      }
    } finally {
      cleanup();
      unregisterInteractiveWidgetHost('widget-turn', host);
      clearTranscriptToolWidgets(source);
    }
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
