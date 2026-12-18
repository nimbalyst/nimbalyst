import { act, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { TranscriptToolCard, type TranscriptToolCardProps } from '@nimbalyst/runtime/ui/AgentTranscript/components/TranscriptToolCard';
import { McpAppToolCardContext } from '@nimbalyst/runtime/ui/AgentTranscript/contributions/McpAppToolCardContext';
import { McpAppCard, McpAppCardContent } from '../McpAppCard';
import { onMcpAppChange } from '../../../services/mcpAppDisplays';

vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  AppBridge: class {
    oninitialized?: () => void;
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

it('keeps the ordinary text rendered above the app and preserves the history fallback', () => {
  const { rerender } = render(<McpAppCardContent display={display} height={160} resultText="Tool text" fallback={<>History text</>} />);
  const result = screen.getByText('Tool text');
  const app = screen.getByTestId('mcp-app-anchor');
  expect(result.compareDocumentPosition(app) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
  const invoke = vi.fn(async (channel: string, params: ReturnType<typeof call>) => {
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
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp-app:open', call('ordinary')));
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
  expect(invoke).toHaveBeenCalledWith('mcp-app:open', call('ordinary'));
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
