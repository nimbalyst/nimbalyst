import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { TranscriptToolCard, type TranscriptToolCardProps } from '@nimbalyst/runtime/ui/AgentTranscript/components/TranscriptToolCard';
import { McpAppToolCardContext } from '@nimbalyst/runtime/ui/AgentTranscript/contributions/McpAppToolCardContext';
import { McpAppCard, McpAppCardContent } from '../McpAppCard';
import { McpAppTab } from '../McpAppTab';
import { onMcpAppChange, moveMcpAppToTab, closeMcpAppTab, getMcpAppTab } from '../../../services/mcpAppDisplays';
import { MCP_APP_SESSIONS_ENDED, MCP_APP_TAB_NAVIGATE, MCP_APP_THEME_UPDATE, MCP_APP_WHEEL } from '../../../../shared/mcpAppDisplay';
import { store } from '@nimbalyst/runtime/store';
import { initSessionListListeners } from '../../../store/listeners/sessionListListeners';
import { initWorkstreamState, mcpAppResource, workstreamStateAtom } from '../../../store/atoms/workstreamState';

const bridgeTheme = vi.hoisted(() => ({ initial: vi.fn(), update: vi.fn() }));
const bridges = vi.hoisted(() => [] as { onsizechange?: (size: { height?: number }) => void }[]);
vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  AppBridge: class {
    oninitialized?: () => void;
    onsizechange?: (size: { height?: number }) => void;
    constructor(_client: unknown, _info: unknown, _capabilities: unknown, options: { hostContext: unknown }) {
      bridgeTheme.initial(options.hostContext);
      bridges.push(this);
    }
    setHostContext = bridgeTheme.update;
    async connect() { await Promise.resolve(); this.oninitialized?.(); }
    async sendToolInput() {}
    async sendToolResult() {}
    async teardownResource() {}
    async close() {}
  },
}));

const display = {
  handle: 'handle', url: 'nim-preview://mcp-app/shell?handle=handle',
  serverName: 'fixture', serverSource: 'project',
  connectDomains: ['https://api.example.test'], resourceDomains: ['https://cdn.example.test'],
  blockedConnectDomains: ['http://localhost:5173'], blockedResourceDomains: ['https://printer.local'],
};

it('collapses the text result below a live app and preserves the history fallback', () => {
  const { rerender } = render(<McpAppCardContent display={display} height={160} resultText="Tool text" fallback={<>History text</>} />);
  const result = screen.getByText('Tool text');
  const app = screen.getByTestId('mcp-app-anchor');
  // Below the anchor, so opening it cannot shift the fixed-position frame.
  expect(app.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(result).not.toBeVisible();
  fireEvent.click(screen.getByText('Text result'));
  expect(result).toBeVisible();
  expect(screen.getByText('fixture (project)')).toBeVisible();
  expect(screen.getByText('Blocked connections to http://localhost:5173')).toBeVisible();
  expect(screen.getByText('Blocked resources from https://printer.local')).toBeVisible();
  rerender(<McpAppCardContent display={null} height={160} resultText="Tool text" fallback={<>History text</>} />);
  expect(screen.getByText('History text')).toBeVisible();
  expect(screen.queryByTestId('mcp-app-anchor')).toBeNull();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function call(callId: string) {
  return { workspacePath: '/fixture', sessionId: 'window', callId, toolName: 'mcp__fixture__show' };
}

function renderCard(callId: string) {
  return render(<McpAppCard {...call(callId)} resultText="Visible result" fallback={<>ordinary text</>} />);
}

function fixtureIpc() {
  let generation = 0;
  const invoke = vi.fn(async (channel: string, params: ReturnType<typeof call>, _handle?: string) => {
    if (channel === 'mcp-app:open') {
      if (params.callId === 'ordinary') return null;
      const handle = `${params.callId}-${++generation}`;
      return { ...display, handle, url: `nim-preview://mcp-app/shell?handle=${handle}` };
    }
    if (channel === 'mcp-app:connect') return { input: {}, result: { content: [] } };
    return undefined;
  });
  vi.stubGlobal('electronAPI', { invoke });
  return invoke;
}

it('opens in the applied theme and updates the same frame and standard style variables', async () => {
  fixtureIpc();
  const root = document.documentElement;
  const oldClass = root.className;
  const oldStyle = root.style.cssText;
  const callId = 'theme';
  try {
    root.className = 'dark-theme';
    root.style.setProperty('--nim-text', '#eeeeee');
    renderCard(callId);
    await screen.findByTestId('mcp-app-anchor');
    const frame = document.querySelector('iframe')!;
    const source = frame.src;
    expect(frame.style.colorScheme).toBe('dark');
    expect(bridgeTheme.initial).toHaveBeenLastCalledWith(expect.objectContaining({
      theme: 'dark', styles: { variables: { '--color-text-primary': '#eeeeee' } },
    }));

    await act(async () => {
      root.className = 'light-theme';
      root.style.setProperty('--nim-text', '#222222');
    });
    expect(document.querySelector('iframe')).toBe(frame);
    expect(frame.src).toBe(source);
    expect(frame.style.colorScheme).toBe('light');
    expect(bridgeTheme.update).toHaveBeenLastCalledWith(expect.objectContaining({
      theme: 'light', styles: { variables: { '--color-text-primary': '#222222' } },
      displayMode: 'inline', availableDisplayModes: ['inline'],
    }));
  } finally {
    await act(async () => onMcpAppChange({ ...call(callId), handle: 'theme-1' }));
    root.className = oldClass;
    root.style.cssText = oldStyle;
  }
});

it('skips theme messages on focus changes and sends updates for changed palette values', async () => {
  fixtureIpc();
  const root = document.documentElement;
  const oldClass = root.className;
  const oldStyle = root.style.cssText;
  const callId = 'theme-dedup';
  // Use a stable WindowProxy across the assignment to iframe.src, as Electron does.
  const post = vi.fn();
  vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue({ postMessage: post } as unknown as Window);
  try {
    root.className = 'dark-theme';
    root.style.setProperty('--nim-text', '#eeeeee');
    renderCard(callId);
    await screen.findByTestId('mcp-app-anchor');
    const frame = document.querySelector('iframe')!;
    fireEvent.load(frame);
    expect(post).toHaveBeenCalledWith({ type: MCP_APP_THEME_UPDATE, theme: 'dark' }, '*');
    post.mockClear();
    bridgeTheme.update.mockClear();

    await act(async () => root.classList.add('nim-window-inactive'));
    await act(async () => root.classList.remove('nim-window-inactive'));
    expect(post).not.toHaveBeenCalled();
    expect(bridgeTheme.update).not.toHaveBeenCalled();

    await act(async () => root.style.setProperty('--nim-text', '#dedede'));
    expect(post).not.toHaveBeenCalled();
    expect(bridgeTheme.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      theme: 'dark', styles: { variables: { '--color-text-primary': '#dedede' } },
    }));

    await act(async () => { root.className = 'light-theme'; });
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: MCP_APP_THEME_UPDATE, theme: 'light' }, '*');
    expect(bridgeTheme.update).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'light' }));
  } finally {
    await act(async () => onMcpAppChange({ ...call(callId), handle: 'theme-dedup-1' }));
    root.className = oldClass;
    root.style.cssText = oldStyle;
  }
});

it('revokes the card bridge before the tab acquires a fresh frame', async () => {
  const invoke = fixtureIpc();
  const data = call('handoff');
  // A tab restored before the card appears stays inert until the explicit move.
  const tab = render(<McpAppTab call={data} workspacePath={data.workspacePath} onBackToConversation={vi.fn()} />);
  renderCard(data.callId);
  await screen.findByTestId('mcp-app-anchor');
  const cardFrame = document.querySelector('iframe');
  expect(cardFrame?.isConnected).toBe(true);
  const close = invoke.getMockImplementation()!;
  let finishClose!: () => void;
  const closing = new Promise<void>(resolve => { finishClose = resolve; });
  invoke.mockImplementation(async (channel, params) => {
    if (channel === 'mcp-app:close') await closing;
    return close(channel, params);
  });
  act(() => { moveMcpAppToTab(data); });
  expect(screen.queryByTestId('mcp-app-anchor')).toBeNull();
  expect(cardFrame?.style.display).toBe('none');
  expect(invoke.mock.calls.filter(([channel]) => channel === 'mcp-app:open')).toHaveLength(1);
  await act(async () => finishClose());
  await waitFor(() => expect(document.querySelector('iframe')?.id).toBe('mcp-app-handoff-2'));
  expect(cardFrame?.isConnected).toBe(false);
  expect(screen.getByRole('button', { name: 'Return to tab' })).toBeVisible();
  expect(screen.getByTestId('mcp-app-tab-anchor')).toHaveAttribute('aria-owns', 'mcp-app-handoff-2');
  const tabFrame = document.querySelector('iframe');
  tab.unmount();
  expect(screen.getByRole('button', { name: 'Return to tab' })).toBeVisible();
  expect(tabFrame?.isConnected).toBe(true);
  await act(async () => closeMcpAppTab(data));
  await waitFor(() => expect(document.querySelector('iframe')?.id).toBe('mcp-app-handoff-3'));
  expect(tabFrame?.isConnected).toBe(false);
  const channels = invoke.mock.calls.map(([channel]) => channel);
  expect(channels.filter(channel => channel === 'mcp-app:open' || channel === 'mcp-app:close')).toEqual([
    'mcp-app:open', 'mcp-app:close', 'mcp-app:open', 'mcp-app:close', 'mcp-app:open',
  ]);
  await act(async () => onMcpAppChange({ ...data, handle: 'handoff-3' }));
});

it('retires a pending card grant when Open in tab claims the call', async () => {
  vi.useFakeTimers();
  const invoke = fixtureIpc();
  const data = call('pending-card');
  renderCard(data.callId);
  await act(async () => {});
  const anchor = screen.getByTestId('mcp-app-anchor');
  await act(async () => vi.advanceTimersByTimeAsync(30_001));
  expect(document.querySelector('iframe')).toBeNull();

  let staleReply!: (value: typeof display) => void;
  let acknowledgeClose!: () => void;
  const pending = new Promise<typeof display>(resolve => { staleReply = resolve; });
  const retirement = new Promise<void>(resolve => { acknowledgeClose = resolve; });
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (channel, params, handle) => {
    if (channel === 'mcp-app:close' && handle === 'stale-card') {
      await retirement;
      return undefined;
    }
    return fallback(channel, params, handle);
  });
  invoke.mockImplementationOnce(() => pending);
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 100, 100));
  await act(async () => {
    anchor.parentElement?.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
  });
  expect(invoke.mock.calls.at(-1)).toEqual(['mcp-app:open', data, expect.stringMatching(/^(dark|light)$/)]);
  const navigate = () => moveMcpAppToTab(data);
  window.addEventListener(MCP_APP_TAB_NAVIGATE, navigate, { once: true });
  fireEvent.click(screen.getByRole('button', { name: 'Open in tab' }));
  const tab = render(<McpAppTab call={data} workspacePath={data.workspacePath} onBackToConversation={vi.fn()} />);
  await act(async () => staleReply({ ...display, handle: 'stale-card' }));
  expect(document.querySelector('iframe')).toBeNull();
  expect(invoke.mock.calls.at(-1)).toEqual(['mcp-app:close', data, 'stale-card']);
  await act(async () => acknowledgeClose());
  expect(screen.getByTestId('mcp-app-tab-anchor')).toHaveAttribute('aria-owns', 'mcp-app-pending-card-2');
  expect(invoke.mock.calls.filter(([channel]) => channel === 'mcp-app:open' || channel === 'mcp-app:close').slice(-3)).toEqual([
    ['mcp-app:open', data, expect.any(String)], ['mcp-app:close', data, 'stale-card'], ['mcp-app:open', data, expect.any(String)],
  ]);
  tab.unmount();
  await act(async () => closeMcpAppTab(data));
  await act(async () => onMcpAppChange({ ...data, handle: 'pending-card-3' }));
});

it('drops an archived child app from an unmounted workstream and persists the remaining tabs', async () => {
  vi.useFakeTimers();
  const invoke = fixtureIpc();
  const handlers = new Map<string, (ids: string[]) => void>();
  vi.stubGlobal('electronAPI', {
    invoke,
    on: (channel: string, handler: (ids: string[]) => void) => {
      handlers.set(channel, handler);
      return () => handlers.delete(channel);
    },
  });
  const origin = { ...call('archived-call'), sessionId: 'archived-child' };
  const childTab = mcpAppResource(origin);
  const other = mcpAppResource({ sessionId: 'unaffected-child', callId: 'other-call' });
  const id = 'unmounted-workstream';
  initWorkstreamState(origin.workspacePath);
  store.set(workstreamStateAtom(id), { openResources: [{ resource: childTab }, { resource: other }], activeResourceId: childTab.resourceId });
  const dispose = initSessionListListeners();
  try {
    const card = render(<McpAppCard {...origin} resultText="Child result" fallback={<>Ordinary result</>} />);
    await act(async () => {});
    act(() => { expect(moveMcpAppToTab(origin)).toBe('fixture'); });
    const tab = render(<McpAppTab call={origin} workspacePath={origin.workspacePath} onBackToConversation={vi.fn()} />);
    await act(async () => {});
    const frame = document.querySelector('iframe');
    expect(screen.getByTestId('mcp-app-tab-anchor')).toHaveAttribute('aria-owns', frame?.id);
    card.unmount();
    tab.unmount();
    expect(getMcpAppTab(origin)?.serverName).toBe('fixture');

    await act(async () => handlers.get(MCP_APP_SESSIONS_ENDED)!(['archived-parent', origin.sessionId]));
    expect(getMcpAppTab(origin)).toBeNull();
    expect(frame?.isConnected).toBe(false);
    const state = store.get(workstreamStateAtom(id));
    expect(state.openResources).toEqual([{ resource: other }]);
    expect(state.activeResourceId).toBe(other.resourceId);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(invoke).toHaveBeenCalledWith('workspace:set-workstream-state', {
      workspacePath: origin.workspacePath, workstreamId: id, state,
    });
  } finally {
    dispose();
  }
});

it('restores the result and conversation link without acquiring a frame', async () => {
  const data = call('restored');
  const invoke = vi.fn(async () => ({ serverName: 'Saved server', resultText: 'Saved transcript text' }));
  vi.stubGlobal('electronAPI', { invoke });
  const back = vi.fn();
  const title = vi.fn();
  const reference = { sessionId: data.sessionId, callId: data.callId };
  render(<McpAppTab call={reference} workspacePath={data.workspacePath} onBackToConversation={back} onResolveServerName={title} />);
  expect(await screen.findByText('Saved transcript text')).toBeVisible();
  expect(screen.getByText('Saved server')).toBeVisible();
  expect(title).toHaveBeenCalledExactlyOnceWith('Saved server');
  fireEvent.click(screen.getByRole('button', { name: 'Back to conversation' }));
  expect(back).toHaveBeenCalledOnce();
  expect(invoke.mock.calls).toEqual([['mcp-app:tab-result', data.workspacePath, reference]]);
  expect(document.querySelector('iframe')).toBeNull();
});

it('preserves the same ordinary tool body from running through completed and superseded', async () => {
  const invoke = fixtureIpc();
  const make = (status: 'running' | 'completed', superseded = false, enabled = true) => {
    const data = call('ordinary');
    const props: TranscriptToolCardProps = {
      toolMsg: {
        id: 1,
        sequence: 1,
        createdAt: new Date(0),
        type: 'tool_call',
        subagentId: null,
        toolCall: {
          providerToolCallId: data.callId,
          toolName: data.toolName,
          toolDisplayName: 'Show',
          status,
          description: null,
          arguments: {},
          targetFilePath: null,
          mcpServer: 'fixture',
          mcpTool: 'show',
          progress: [],
        },
      },
      toolIndex: 0, depth: 0, isExpanded: false, superseded,
      shared: { sessionId: data.sessionId, workspacePath: data.workspacePath, provider: 'claude-code', onToggleTool: vi.fn() },
    };
    return <McpAppToolCardContext.Provider value={{ Card: McpAppCard, enabled }}><TranscriptToolCard {...props} /></McpAppToolCardContext.Provider>;
  };
  const view = render(make('running'));
  const body = screen.getByRole('button');
  view.rerender(make('completed'));
  expect(screen.getByRole('button')).toBe(body);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp-app:open', call('ordinary'), expect.any(String)));
  view.rerender(make('completed', true));
  expect(screen.getByRole('button')).toBe(body);
  view.rerender(make('completed', false, false));
  expect(screen.getByRole('button')).toBe(body);
});

it('reuses an app browsing context through three real card remounts', async () => {
  const invoke = fixtureIpc();
  let view = renderCard('remount');
  await screen.findByTestId('mcp-app-anchor');
  const iframe = document.querySelector('iframe');
  expect(iframe?.contentWindow).not.toBeNull();
  for (let i = 0; i < 3; i++) {
    view.unmount();
    view = renderCard('remount');
    await screen.findByTestId('mcp-app-anchor');
    expect(document.querySelector('iframe')).toBe(iframe);
  }
  expect(invoke.mock.calls.filter(([channel]) => channel === 'mcp-app:open')).toHaveLength(1);
  act(() => onMcpAppChange({ ...call('remount'), handle: 'remount-1' }));
  await waitFor(() => expect(iframe?.isConnected).toBe(false));
});

it('caches an ordinary call miss across remounts until main publishes a record change', async () => {
  const invoke = fixtureIpc();
  const mount = async () => {
    const view = renderCard('ordinary');
    await act(async () => {});
    return view;
  };
  let view = await mount();
  invoke.mockClear();
  view.unmount();
  view = await mount();
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => onMcpAppChange(call('ordinary')));
  expect(invoke).toHaveBeenCalledWith('mcp-app:open', call('ordinary'), expect.any(String));
  view.unmount();
});

it('retires hidden frames at the count cap and deadline, then requests a fresh handle', async () => {
  vi.useFakeTimers();
  const invoke = fixtureIpc();
  for (let i = 0; i < 5; i++) {
    const view = renderCard(`hidden-${i}`);
    await act(async () => {});
    view.unmount();
  }
  await act(async () => {});
  expect(document.querySelectorAll('iframe')).toHaveLength(4);
  expect(invoke).toHaveBeenCalledWith('mcp-app:close', call('hidden-0'), 'hidden-0-1');
  await act(async () => { await vi.advanceTimersByTimeAsync(30_001); });
  expect(document.querySelectorAll('iframe')).toHaveLength(0);
  const view = renderCard('hidden-4');
  await act(async () => {});
  expect(document.querySelector('iframe')?.id).toBe('mcp-app-hidden-4-6');
  act(() => onMcpAppChange({ ...call('hidden-4'), handle: 'hidden-4-6' }));
  await act(async () => {});
  view.unmount();
});

it('reopens an overscan card when it scrolls into view after its hidden deadline', async () => {
  vi.useFakeTimers();
  const invoke = fixtureIpc();
  const view = renderCard('overscan');
  await act(async () => {});
  const anchor = screen.getByTestId('mcp-app-anchor');
  expect(document.querySelector('iframe')?.id).toBe('mcp-app-overscan-1');
  await act(async () => { await vi.advanceTimersByTimeAsync(30_001); });
  expect(document.querySelector('iframe')).toBeNull();
  expect(screen.getByTestId('mcp-app-anchor')).toBe(anchor);
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 100, 100));
  await act(async () => {
    anchor.parentElement?.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
  });
  expect(document.querySelector('iframe')?.id).toBe('mcp-app-overscan-2');
  expect(invoke.mock.calls.filter(([channel]) => channel === 'mcp-app:open')).toHaveLength(2);
  await act(async () => onMcpAppChange({ ...call('overscan'), handle: 'overscan-2' }));
  view.unmount();
});

it('sizes the card to the app content past one screen and keeps that height when the frame reopens', async () => {
  vi.useFakeTimers();
  fixtureIpc();
  const view = renderCard('tall');
  await act(async () => {});
  const anchor = screen.getByTestId('mcp-app-anchor');
  // Apps cap themselves unless the host declares how tall it lets them grow.
  expect(bridgeTheme.initial).toHaveBeenLastCalledWith(expect.objectContaining({ containerDimensions: { maxHeight: 10_000 } }));
  // A dashboard taller than the old 720px cap must not scroll inside the transcript.
  await act(async () => bridges.at(-1)!.onsizechange!({ height: 3200 }));
  expect(anchor.style.height).toBe('3200px');
  await act(async () => { await vi.advanceTimersByTimeAsync(30_001); });
  expect(document.querySelector('iframe')).toBeNull();
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 100, 100));
  await act(async () => {
    anchor.parentElement?.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
  });
  expect(document.querySelector('iframe')?.id).toBe('mcp-app-tall-2');
  // The reopened app has not reported yet; the card must not collapse to the default.
  expect(screen.getByTestId('mcp-app-anchor').style.height).toBe('3200px');
  await act(async () => onMcpAppChange({ ...call('tall'), handle: 'tall-2' }));
  view.unmount();
});

it('scrolls the transcript with a wheel the app forwards, and only from its own frame', async () => {
  fixtureIpc();
  const guest = { postMessage: vi.fn() } as unknown as Window;
  vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue(guest);
  const view = render(
    <div data-testid="transcript" style={{ overflowY: 'auto' }}>
      <McpAppCard {...call('wheel')} resultText="Visible result" fallback={<>ordinary text</>} />
    </div>,
  );
  await screen.findByTestId('mcp-app-anchor');
  const transcript = screen.getByTestId('transcript');
  const send = (data: object, source: object, origin = 'null') =>
    window.dispatchEvent(Object.assign(new Event('message'), { data, source, origin }));
  send({ type: MCP_APP_WHEEL, deltaY: 120, deltaMode: 0 }, guest);
  expect(transcript.scrollTop).toBe(120);
  send({ type: MCP_APP_WHEEL, deltaY: 3, deltaMode: 1 }, guest);
  expect(transcript.scrollTop).toBe(168);
  // Another window, a real origin or a malformed delta changes nothing.
  send({ type: MCP_APP_WHEEL, deltaY: 500, deltaMode: 0 }, window);
  send({ type: MCP_APP_WHEEL, deltaY: 500, deltaMode: 0 }, guest, 'https://evil.test');
  send({ type: MCP_APP_WHEEL, deltaY: 'far', deltaMode: 0 }, guest);
  expect(transcript.scrollTop).toBe(168);
  await act(async () => onMcpAppChange({ ...call('wheel'), handle: 'wheel-1' }));
  send({ type: MCP_APP_WHEEL, deltaY: 120, deltaMode: 0 }, guest);
  expect(transcript.scrollTop).toBe(168);
  view.unmount();
});
