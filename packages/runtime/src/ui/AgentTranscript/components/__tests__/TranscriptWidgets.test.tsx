/**
 * Transcript UI Widget Tests
 *
 * Tests the rendering contract of transcript widgets:
 * - MessageSegment (user, assistant, system, error, tool calls)
 * - BashWidget (command display, output, status indicators)
 * - EditToolResultCard (file path, edit count, status)
 * - ToolPermissionWidget (pending, granted, denied states)
 * - AskUserQuestionWidget (questions, options, completed states)
 * - GitCommitConfirmationWidget (pending, committed, cancelled states)
 * - ExitPlanModeWidget (pending, approved, denied states)
 * - ContextLimitWidget (error display, compact button)
 * - FileChangeWidget (collapsed/expanded, file list)
 * - InteractivePromptWidget (permission and question prompt types)
 * - UpdateSessionMetaWidget (name/phase/tags transitions, fallback states)
 * - TrackerToolWidget (structured tracker results, legacy tag normalization)
 */

import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import * as rtl from '@testing-library/react';
import { atom, createStore, Provider as JotaiProvider } from 'jotai';
import type { TranscriptViewMessage } from '../../../../ai/server/transcript/TranscriptProjector';
import type { CustomToolWidgetProps } from '../CustomToolWidgets/index';
import type { InteractiveWidgetHost } from '../CustomToolWidgets/InteractiveWidgetHost';
import type { ExtensionToolWidgetProps } from '@nimbalyst/extension-sdk';
import { adaptExtensionToolWidget } from '../../contributions/ExtensionToolWidgetAdapter';
import { ExtensionToolFallbackFooter, ExtensionToolWidgetContext, ExtensionToolWidgetProvider } from '../../contributions/ExtensionToolWidgetContext';
import { clearTranscriptToolWidgets, setTranscriptToolWidgets } from '../../contributions/TranscriptToolWidgetContributions';
import { exitPlanModeDenialReason } from '../../../../ai/exitPlanModeDeferral';
import { store as globalStore } from '../../../../store/store';
import { extensionToolWaitsRevisionAtom } from '../../../../store/atoms/extensionToolWaits';
import { setInteractiveWidgetHost } from '../../../../store/atoms/interactiveWidgetHost';
import type { WidgetDecisionStatus } from '../CustomToolWidgets/InteractiveWidgetHost';

const { render, screen, fireEvent, waitFor } = rtl;

function interactiveFixture() {
  const extensionId = 'example.forms';
  const toolName = 'mcp__nimbalyst-forms__forms_choose';
  const sessionId = 'fixture-interactive';
  const identity = { version: 1 as const, extensionId, toolName, callId: 'call-form', waitId: 'wait-form' };
  const message = makeToolMessage(toolName);
  message.toolCall!.providerToolCallId = identity.callId;
  message.toolCall!.extensionInteraction = { identity, presented: { label: 'Approval' } };
  return { extensionId, toolName, sessionId, identity, message };
}

it('keeps confirmed answer actions during repeated ownership checks and equivalent transcript reparses', async () => {
  const { extensionId, toolName, sessionId, identity, message } = interactiveFixture();
  const firstCheck = Promise.withResolvers<boolean>();
  const delayedCheck = Promise.withResolvers<boolean>();
  const invoke = vi.fn().mockReturnValueOnce(firstCheck.promise).mockReturnValue(delayedCheck.promise);
  vi.stubGlobal('electronAPI', { invoke });
  const Widget = adaptExtensionToolWidget(({ host }) => <button disabled={!host.submit || !host.cancel}>Respond</button>, extensionId);
  const source = `extension:${extensionId}`;
  setTranscriptToolWidgets(source, { [toolName]: Widget });
  const card = (toolMessage: TranscriptViewMessage) => <Wrapper>
    <ExtensionToolWidgetProvider sessionId={sessionId}>
      <Widget message={toolMessage} sessionId={sessionId} isExpanded onToggle={() => {}} />
    </ExtensionToolWidgetProvider>
  </Wrapper>;
  const button = () => screen.getByRole('button', { name: 'Respond' }) as HTMLButtonElement;
  try {
    const { rerender } = render(card(message));
    await rtl.act(async () => { firstCheck.resolve(true); });
    expect(button().disabled).toBe(false);
    rtl.act(() => window.dispatchEvent(new Event('focus')));
    expect(button().disabled).toBe(false);
    const copied = { ...message, toolCall: { ...message.toolCall!, extensionInteraction: { ...message.toolCall!.extensionInteraction!, identity: { ...identity } } } };
    rerender(card(copied));
    rtl.act(() => window.dispatchEvent(new Event('focus')));
    expect(button().disabled).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(4);
    await rtl.act(async () => { delayedCheck.resolve(false); });
    expect(button().disabled).toBe(true);
  } finally {
    rtl.act(() => clearTranscriptToolWidgets(source));
    vi.unstubAllGlobals();
  }
});

it('offers an independent Cancel when the extension widget crashes or the row is absent', async () => {
  const { extensionId, toolName, sessionId, identity, message } = interactiveFixture();
  const testStore = createStore();
  let waits: Array<typeof identity> = [];
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'mcp:extension-tool-awaiting') return true;
    if (channel === 'mcp:extension-tool-waits') return waits;
    return { accepted: true };
  });
  vi.stubGlobal('electronAPI', { invoke });
  const { TranscriptToolCard } = await import('../TranscriptToolCard');
  const source = `extension:${extensionId}`;
  setTranscriptToolWidgets(source, { [toolName]: adaptExtensionToolWidget(() => { throw new Error('interactive widget crashed'); }, extensionId) });
  const transcript = (mounted: boolean) => <JotaiProvider store={testStore}>
    <ExtensionToolWidgetProvider sessionId={sessionId}>
      {mounted && <TranscriptToolCard toolMsg={message} toolIndex={0} depth={0} isExpanded superseded={false}
        shared={{ sessionId, onToggleTool: () => {} }} />}
      <ExtensionToolFallbackFooter />
    </ExtensionToolWidgetProvider>
  </JotaiProvider>;
  try {
    const { rerender } = render(transcript(true));
    const card = await screen.findByText('Waiting for input');
    const cancel = rtl.within(card.closest('.rich-transcript-tool-card')! as HTMLElement).getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect((cancel as HTMLButtonElement).disabled).toBe(false));
    rerender(transcript(false));
    waits = [identity];
    rtl.act(() => testStore.set(extensionToolWaitsRevisionAtom('other-session'), 1));
    expect(invoke.mock.calls.filter(([channel]) => channel === 'mcp:extension-tool-waits')).toHaveLength(1);
    rtl.act(() => testStore.set(extensionToolWaitsRevisionAtom(sessionId), 1));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('mcp:extension-tool-cancel', sessionId, identity, undefined));
  } finally {
    rtl.act(() => clearTranscriptToolWidgets(source));
    vi.unstubAllGlobals();
  }
});

it('rejects both SDK answers when main refuses the action', async () => {
  const { extensionId, sessionId, message } = interactiveFixture();
  vi.stubGlobal('electronAPI', { invoke: vi.fn(async (channel: string) =>
    channel === 'mcp:extension-tool-awaiting' ? true : { accepted: false }) });
  const observed = vi.fn<(props: ExtensionToolWidgetProps) => null>(() => null);
  const Widget = adaptExtensionToolWidget(observed, extensionId);
  try {
    render(<Wrapper><ExtensionToolWidgetContext.Provider value={{ sessionId, ownsWindow: true }}>
      <Widget message={message} sessionId={sessionId} isExpanded onToggle={() => {}} />
    </ExtensionToolWidgetContext.Provider></Wrapper>);
    await waitFor(() => expect(observed.mock.lastCall?.[0].host.submit).toBeTypeOf('function'));
    const { host } = observed.mock.lastCall![0];
    await expect(host.submit!('stale')).rejects.toThrow('no longer accepting input');
    await expect(host.cancel!()).rejects.toThrow('no longer accepting input');
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['nimtc|call-form|0|1', 'extension-wait:wait-form'])('revalidates and routes a remounted interactive widget with transcript key %s', async providerToolCallId => {
  const extensionId = 'example.forms';
  const toolName = 'mcp__nimbalyst-forms__forms_choose';
  const sessionId = 'fixture-interactive';
  const identity = { version: 1 as const, extensionId, toolName, callId: 'call-form', waitId: 'wait-form' };
  const invoke = vi.fn(async (channel: string, ..._args: unknown[]) => channel === 'mcp:extension-tool-awaiting' ? true : { accepted: true });
  vi.stubGlobal('electronAPI', { invoke });
  const Widget = adaptExtensionToolWidget(({ host, toolCall }) => (
    <button onClick={() => { void host.submit?.({ approved: true }); }} disabled={!host.submit}>
      {toolCall.status} {toolCall.id}
    </button>
  ), extensionId);
  const message = makeToolMessage(toolName);
  message.toolCall!.providerToolCallId = providerToolCallId;
  message.toolCall!.extensionInteraction = { identity, presented: { label: 'Approval' } };
  const card = () => <Wrapper>
    <ExtensionToolWidgetContext.Provider value={{ sessionId, ownsWindow: false }}>
      <Widget message={message} sessionId={sessionId} isExpanded fallback={null} onToggle={() => {}} />
    </ExtensionToolWidgetContext.Provider>
  </Wrapper>;
  try {
    const initial = render(card());
    const approve = () => screen.getByRole('button', { name: 'awaiting-input call-form' }) as HTMLButtonElement;
    expect(approve().disabled).toBe(true);
    await waitFor(() => expect(approve().disabled).toBe(false));
    initial.unmount();
    render(card());
    await waitFor(() => expect(approve().disabled).toBe(false));
    fireEvent.click(approve());
    expect(invoke.mock.calls.filter(([channel]) => channel === 'mcp:extension-tool-awaiting')).toEqual([
      ['mcp:extension-tool-awaiting', sessionId, identity], ['mcp:extension-tool-awaiting', sessionId, identity],
    ]);
    expect(invoke).toHaveBeenLastCalledWith('mcp:extension-tool-submit', sessionId, identity, { approved: true });
  } finally {
    vi.unstubAllGlobals();
  }
});

// Mock clipboard
vi.mock('../../../../utils/clipboard', () => ({
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));

// Mock unwrapShellCommand (pass-through)
vi.mock('../../utils/unwrapShellCommand', () => ({
  unwrapShellCommand: (cmd: string) => cmd,
}));

// Mock the host-injected analytics adapter
vi.mock('../../../../analytics/analyticsHost', () => ({ track: vi.fn() }));

// ============================================================================
// Type Helpers (mirrors internal types from widgets for test clarity)
// ============================================================================

interface StructuredSessionMetaResult {
  summary: string;
  before: { name: string | null; tags: string[]; phase: string | null };
  after: { name: string | null; tags: string[]; phase: string | null };
}

// ============================================================================
// Test Helpers
// ============================================================================

function createStore_() {
  return createStore();
}

function Wrapper({ children }: { children: React.ReactNode }) {
  const store = createStore_();
  return <JotaiProvider store={store}>{children}</JotaiProvider>;
}

let nextTestId = 1;

function makeMessage(overrides: Partial<TranscriptViewMessage> = {}): TranscriptViewMessage {
  return {
    id: nextTestId++,
    sequence: nextTestId,
    createdAt: new Date(),
    type: 'assistant_message',
    subagentId: null,
    ...overrides,
  };
}

function makeToolMessage(
  toolName: string,
  args: Record<string, unknown> = {},
  result?: unknown,
  overrides: Partial<TranscriptViewMessage> = {}
): TranscriptViewMessage {
  return makeMessage({
    type: 'tool_call',
    toolCall: {
      toolName,
      toolDisplayName: toolName,
      status: result !== undefined ? 'completed' : 'running',
      description: null,
      arguments: args,
      targetFilePath: null,
      mcpServer: null,
      mcpTool: null,
      providerToolCallId: `tool-${Date.now()}`,
      progress: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      result: result != null ? (typeof result === 'string' ? result : JSON.stringify(result)) : undefined,
    },
    ...overrides,
  });
}

// ============================================================================
// MessageSegment Tests
// ============================================================================

describe('MessageSegment', () => {
  it('shows a nested reply even without expansion state and respects the thinking setting', async () => {
    const { TranscriptToolCard } = await import('../TranscriptToolCard');
    const message = makeToolMessage('Agent', {}, undefined, {
      type: 'subagent', subagentId: 'owner',
      subagent: {
        agentType: 'Agent', status: 'running', isBackground: true, prompt: 'Check',
        teammateName: null, teamName: null, teammateMode: null, model: null, reasoningEffort: null, color: null,
        childEvents: [makeMessage({ subagentId: 'owner', text: 'API Error: 529 req_12345678', thinking: 'Working notes' })],
      },
    });
    const card = (showThinking?: boolean) => (
      <Wrapper><TranscriptToolCard toolMsg={message} toolIndex={0} depth={0} isExpanded superseded={false}
        shared={{ sessionId: 'test', provider: 'claude-code', onToggleTool: () => {} }}
        subagentContext={showThinking === undefined ? undefined : {
          expandedTools: new Set(), skippedQuestionIds: new Set(), showThinking,
        }} /></Wrapper>
    );
    const { rerender } = render(card());
    expect(screen.queryByText('Show raw error payload')).toBeNull();
    screen.getByText('API Error: 529 req_12345678');
    expect(screen.queryByText('Working notes')).toBeNull();
    rerender(card(true));
    screen.getByText('Working notes');
    rerender(card(false));
    expect(screen.queryByText('Working notes')).toBeNull();
  });

  let MessageSegment: React.FC<any>;

  beforeEach(async () => {
    const mod = await import('../MessageSegment');
    MessageSegment = mod.MessageSegment;
  });

  it('renders user message text', () => {
    const message = makeMessage({ type: 'user_message', text: 'Hello world' });
    render(
      <MessageSegment
        message={message}
        isUser={true}
        showToolCalls={false}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
      />
    );
    expect(screen.getByText('Hello world')).toBeDefined();
  });

  it('strips NIMBALYST_SYSTEM_MESSAGE from user messages', () => {
    const message = makeMessage({
      type: 'user_message',
      text: 'User text\n<NIMBALYST_SYSTEM_MESSAGE>hidden</NIMBALYST_SYSTEM_MESSAGE>',
    });
    render(
      <MessageSegment
        message={message}
        isUser={true}
        showToolCalls={false}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
      />
    );
    expect(screen.getByText('User text')).toBeDefined();
    expect(screen.queryByText('hidden')).toBeNull();
  });

  it('renders error messages with error styling', () => {
    const message = makeMessage({
      type: 'assistant_message',
      text: 'Something went wrong',
      isError: true,
    });
    const { container } = render(
      <MessageSegment
        message={message}
        isUser={false}
        showToolCalls={false}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
      />
    );
    expect(screen.getByText('Something went wrong')).toBeDefined();
    // Should have error styling (red background)
    const errorDiv = container.querySelector('.text-nim-error');
    expect(errorDiv).not.toBeNull();
  });

  it('renders the Codex auth required CTA when isCodexAuthRequired is set', () => {
    const message = makeMessage({
      type: 'system_message',
      text: 'Error: Sign in to OpenAI Codex to continue.',
      isError: true,
      isCodexAuthRequired: true,
    });
    const { container } = render(
      <MessageSegment
        message={message}
        isUser={false}
        showToolCalls={false}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
        shouldShowLoginWidget={true}
      />
    );
    const widget = container.querySelector('[data-testid="codex-auth-required-widget"]');
    expect(widget).not.toBeNull();
    expect(widget?.textContent ?? '').toMatch(/Sign in to OpenAI Codex to continue/i);
    const signInBtn = container.querySelector('[data-testid="codex-auth-required-sign-in"]') as HTMLButtonElement | null;
    expect(signInBtn).not.toBeNull();

    // Generic error styling MUST NOT appear when the CTA takes over.
    expect(container.querySelector('.text-nim-error')).toBeNull();

    const events: Array<{ anchor?: string }> = [];
    const listener = (e: Event) => {
      events.push((e as CustomEvent<{ anchor?: string }>).detail);
    };
    window.addEventListener('nimbalyst:open-codex-auth-settings', listener);
    try {
      fireEvent.click(signInBtn!);
    } finally {
      window.removeEventListener('nimbalyst:open-codex-auth-settings', listener);
    }
    expect(events).toEqual([{ anchor: 'codex-auth-section' }]);
  });

  it('suppresses the Codex auth CTA when shouldShowLoginWidget is false', () => {
    const message = makeMessage({
      type: 'system_message',
      text: 'Error: Sign in to OpenAI Codex to continue.',
      isError: true,
      isCodexAuthRequired: true,
    });
    const { container } = render(
      <MessageSegment
        message={message}
        isUser={false}
        showToolCalls={false}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
        shouldShowLoginWidget={false}
      />
    );
    expect(container.querySelector('[data-testid="codex-auth-required-widget"]')).toBeNull();
  });

  it('renders context limit widget for context limit errors', () => {
    const message = makeMessage({
      type: 'assistant_message',
      text: 'Prompt is too long for this model',
      isError: true,
    });
    const { container } = render(
      <MessageSegment
        message={message}
        isUser={false}
        showToolCalls={false}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
      />
    );
    expect(container.querySelector('.context-limit-widget')).not.toBeNull();
  });

  it('offers auto-resume only on the latest blocked usage-limit card and passes its reset', async () => {
    const { interactiveWidgetHostAtom } = await import('../../../../store/atoms/interactiveWidgetHost');
    const testStore = createStore();
    const setUsageLimitAutoResume = vi.fn().mockResolvedValue(undefined);
    testStore.set(interactiveWidgetHostAtom('limited'), { usageLimitAutoResumeEnabled: false, setUsageLimitAutoResume } as never);
    const blocked = makeMessage({
      type: 'system_message',
      isError: true,
      text: "<!-- [RATE_LIMIT] limitType=5-hour session resetsAtUnix=1772233200 -->\n\nYou've hit your session limit",
    });
    const segment = (isLastMessage: boolean) => (
      <JotaiProvider store={testStore}>
        <MessageSegment message={blocked} isUser={false} showToolCalls={false} showThinking={false}
          expandedTools={new Set()} onToggleToolExpand={() => {}} sessionId="limited" isLastMessage={isLastMessage} />
      </JotaiProvider>
    );

    const older = render(segment(false));
    expect(older.container.querySelector('.rate-limit-widget-blocked')).not.toBeNull();
    expect(older.container.querySelector('.rate-limit-auto-resume-on')).toBeNull();
    older.unmount();

    render(segment(true));
    fireEvent.click(screen.getByText('Resume automatically when the limit resets'));
    await waitFor(() => screen.getByText('Turn off'));
    expect(setUsageLimitAutoResume).toHaveBeenCalledWith(true, 1772233200000);
  });

  it('renders tool call card with expand/collapse', () => {
    const toolId = 'test-tool-1';
    const message = makeToolMessage(
      'Read',
      { file_path: '/test.ts' },
      'file contents here',
      { toolCall: { toolName: 'Read', toolDisplayName: 'Read', status: 'completed', description: null, arguments: { file_path: '/test.ts' }, targetFilePath: null, mcpServer: null, mcpTool: null, providerToolCallId: toolId, progress: [], result: 'file contents here' } }
    );

    // Initially collapsed
    const { rerender } = render(
      <MessageSegment
        message={message}
        isUser={false}
        showToolCalls={true}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
      />
    );
    // Tool name should be visible
    expect(screen.getByText('Read')).toBeDefined();
    // Status should show "Succeeded"
    expect(screen.getByText('Succeeded')).toBeDefined();
    // Result should not be visible when collapsed
    expect(screen.queryByText('file contents here')).toBeNull();

    // Expand it
    rerender(
      <MessageSegment
        message={message}
        isUser={false}
        showToolCalls={true}
        showThinking={false}
        expandedTools={new Set([toolId])}
        onToggleToolExpand={() => {}}
      />
    );
    // Result should now be visible
    expect(screen.getByText('file contents here')).toBeDefined();
  });

  it('shows failed status for error tool calls', () => {
    const message = makeToolMessage(
      'Write',
      {},
      JSON.stringify({ success: false, error: 'Permission denied' }),
      { isError: true }
    );
    render(
      <MessageSegment
        message={message}
        isUser={false}
        showToolCalls={true}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
      />
    );
    expect(screen.getByText('Failed')).toBeDefined();
  });

  it('renders attachments for user messages', () => {
    const message = makeMessage({
      type: 'user_message',
      text: 'Check this image',
      attachments: [
        {
          id: 'att-1',
          filename: 'screenshot.png',
          filepath: '/tmp/screenshot.png',
          mimeType: 'image/png',
          size: 1024,
          type: 'image',
        },
      ],
    });
    render(
      <MessageSegment
        message={message}
        isUser={true}
        showToolCalls={false}
        showThinking={false}
        expandedTools={new Set()}
        onToggleToolExpand={() => {}}
      />
    );
    expect(screen.getByText('screenshot.png')).toBeDefined();
    expect(screen.getByText('1.0 KB')).toBeDefined();
  });
});

// ============================================================================
// BashWidget Tests
// ============================================================================

describe('BashWidget', () => {
  let BashWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/BashWidget');
    BashWidget = mod.BashWidget;
  });

  it('renders collapsed view with command and success indicator', () => {
    const message = makeToolMessage('Bash', { command: 'git status', description: 'Check git status' }, 'On branch main');
    const { container } = render(
      <Wrapper>
        <BashWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="s1"
        />
      </Wrapper>
    );
    expect(screen.getByText('Check git status')).toBeDefined();
    // Should show the command
    expect(screen.getByText('git status')).toBeDefined();
    // Should be a button (clickable to expand)
    expect(container.querySelector('button.bash-widget')).not.toBeNull();
  });

  it('renders running state with spinner', () => {
    const message = makeToolMessage('Bash', { command: 'npm install' }, undefined);
    const { container } = render(
      <Wrapper>
        <BashWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="s1"
        />
      </Wrapper>
    );
    // Should show spinner (animate-spin class)
    expect(container.querySelector('.animate-spin')).not.toBeNull();
  });

  it('renders expanded view with command, output, and copy button', () => {
    const message = makeToolMessage(
      'Bash',
      { command: 'echo hello', description: 'Say hello' },
      'hello'
    );
    const { container } = render(
      <Wrapper>
        <BashWidget
          message={message}
          isExpanded={true}
          onToggle={() => {}}
          sessionId="s1"
        />
      </Wrapper>
    );
    // Shows "Terminal" label in expanded header
    expect(screen.getByText('Terminal')).toBeDefined();
    // Shows the $ prompt with command
    expect(screen.getByText('echo hello')).toBeDefined();
    // Shows output
    expect(screen.getByText('hello')).toBeDefined();
    // Copy button present
    expect(container.querySelector('[aria-label="Copy command"]')).not.toBeNull();
  });

  it('renders error state with error styling', () => {
    const message = makeToolMessage(
      'Bash',
      { command: 'false' },
      { exit_code: 1, output: 'command failed' },
      { isError: true }
    );
    const { container } = render(
      <Wrapper>
        <BashWidget
          message={message}
          isExpanded={true}
          onToggle={() => {}}
          sessionId="s1"
        />
      </Wrapper>
    );
    // Error output should have error text styling
    const errorPre = container.querySelector('.text-nim-error');
    expect(errorPre).not.toBeNull();
  });

  it('shows "show more" button for long output', () => {
    const longOutput = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const message = makeToolMessage('Bash', { command: 'cat file.txt' }, longOutput);
    render(
      <Wrapper>
        <BashWidget
          message={message}
          isExpanded={true}
          onToggle={() => {}}
          sessionId="s1"
        />
      </Wrapper>
    );
    // Should show "Show N more lines" button
    expect(screen.getByText(/Show \d+ more lines/)).toBeDefined();
  });
});

// ============================================================================
// EditToolResultCard Tests
// ============================================================================

describe('EditToolResultCard', () => {
  let EditToolResultCard: React.FC<any>;

  beforeEach(async () => {
    const mod = await import('../EditToolResultCard');
    EditToolResultCard = mod.EditToolResultCard;
  });

  it('renders file path and edit count for single edit', () => {
    const message = makeToolMessage('Edit', {
      file_path: '/workspace/src/app.ts',
    }, { success: true }); // tool_result observed -> "Applied" (NIM-806 gating)
    const edits = [{ old_string: 'foo', new_string: 'bar' }];
    render(
      <EditToolResultCard
        toolMessage={message}
        edits={edits}
        workspacePath="/workspace"
      />
    );
    expect(screen.getByText('1 edit')).toBeDefined();
    // File path should be shown (project-relative) - use getAllByText since path may appear in multiple places
    const appTsElements = screen.getAllByText(/app\.ts/);
    expect(appTsElements.length).toBeGreaterThan(0);
    expect(screen.getByText('Applied')).toBeDefined();
  });

  it('renders "Created" status for new file edits', () => {
    const message = makeToolMessage('Write', {
      file_path: '/workspace/new-file.ts',
    }, { success: true }); // tool_result observed -> "Created" (NIM-806 gating)
    const edits = [{ content: 'export const x = 1;\n' }];
    render(
      <EditToolResultCard
        toolMessage={message}
        edits={edits}
        workspacePath="/workspace"
      />
    );
    expect(screen.getByText('Created')).toBeDefined();
  });

  it('renders "Pending" status while no tool_result is observed yet (awaiting approval/execution)', () => {
    // NIM-806: for the genuine claude-code-cli, the proxy emits the Write
    // tool_use at message_stop — BEFORE the user approves the native/widget
    // permission prompt and before the file is actually written. The real
    // tool_result only rides the NEXT request body. So a card with no result
    // must NOT claim "Created"/"Applied"; it shows a pending state until the
    // tool_result arrives (or "Failed" if it errors).
    const message = makeToolMessage('Write', {
      file_path: '/workspace/new-file.ts',
    }); // no result -> status 'running', toolCall.result undefined
    const edits = [{ content: 'export const x = 1;\n' }];
    render(
      <EditToolResultCard
        toolMessage={message}
        edits={edits}
        workspacePath="/workspace"
      />
    );
    expect(screen.getByText('Pending')).toBeDefined();
    expect(screen.queryByText('Created')).toBeNull();
    expect(screen.queryByText('Applied')).toBeNull();
  });

  it('renders "Failed" status for error', () => {
    const message = makeToolMessage('Edit', {
      file_path: '/workspace/src/app.ts',
    }, undefined, { isError: true });
    const edits = [{ old_string: 'foo', new_string: 'bar' }];
    render(
      <EditToolResultCard
        toolMessage={message}
        edits={edits}
        workspacePath="/workspace"
      />
    );
    expect(screen.getByText('Failed')).toBeDefined();
  });

  it('returns null when no edits', () => {
    const message = makeToolMessage('Edit', {});
    const { container } = render(
      <EditToolResultCard
        toolMessage={message}
        edits={[]}
        workspacePath="/workspace"
      />
    );
    expect(container.innerHTML).toBe('');
  });

  it('does not append embedded secondary files when the primary edited file is markdown', () => {
    const message = makeToolMessage('Edit', {
      file_path: '/workspace/nimbalyst-local/plans/formula-sheet-editor.md',
    });
    const edits = [
      {
        filePath: '/workspace/nimbalyst-local/plans/formula-sheet-editor.md',
        old_string: 'old',
        new_string: 'new',
      },
      {
        filePath: '/workspace/nimbalyst-local/plans/formula-sheet-editor.excalidraw',
        content: '{"type":"excalidraw"}',
      },
    ];
    const renderEmbeddedFile = vi.fn(({ filePath }: { filePath: string }) => (
      <div data-testid="embedded-preview">{filePath}</div>
    ));

    render(
      <EditToolResultCard
        toolMessage={message}
        edits={edits}
        workspacePath="/workspace"
        renderEmbeddedFile={renderEmbeddedFile}
        canEmbedFile={(filePath: string) => filePath.endsWith('.excalidraw')}
      />
    );

    expect(renderEmbeddedFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId('embedded-preview')).toBeNull();
    expect(screen.getAllByText(/formula-sheet-editor\.md/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/formula-sheet-editor\.excalidraw/)).toBeNull();
  });
});

// ============================================================================
// ToolPermissionWidget Tests
// ============================================================================

describe('ToolPermissionWidget', () => {
  let ToolPermissionWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/ToolPermissionWidget');
    ToolPermissionWidget = mod.ToolPermissionWidget;
  });

  it('renders pending state with action buttons and reconnecting note when host is null', () => {
    // Before #276: the widget rendered a button-less "Waiting..." shell when
    // the interactiveWidgetHost atom captured a null host, leaving the user
    // stuck with no way to approve or deny. After: the full interactive
    // action row renders, plus a visible "Reconnecting" note so the user
    // knows what's happening. Click handlers fall back to an imperative
    // host lookup at click time, so the buttons stay actionable.
    const message = makeToolMessage('ToolPermission', {
      requestId: 'req-1',
      toolName: 'Bash',
      rawCommand: 'git push',
      pattern: 'Bash(git push:*)',
    });
    render(
      <Wrapper>
        <ToolPermissionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="no-host-session"
        />
      </Wrapper>
    );
    expect(screen.getByTestId('tool-permission-widget')).toBeDefined();
    expect(screen.getByTestId('tool-permission-widget').dataset.state).toBe('pending');
    expect(screen.getByTestId('tool-permission-host-reconnecting')).toBeDefined();
    expect(screen.getByTestId('tool-permission-deny')).toBeDefined();
    expect(screen.getByTestId('tool-permission-allow-once')).toBeDefined();
  });

  it('shows permission help outside the clipped card and dismisses it on mouse leave', async () => {
    const message = makeToolMessage('ToolPermission', {
      requestId: 'req-help', toolName: 'Bash', rawCommand: 'git status', pattern: 'Bash(git status:*)',
    });
    render(
      <Wrapper>
        <ToolPermissionWidget message={message} isExpanded={false} onToggle={() => {}} sessionId="no-host-session" />
      </Wrapper>
    );
    const card = screen.getByTestId('tool-permission-widget');
    const icon = screen.getByLabelText('Permission Options');
    fireEvent.mouseEnter(icon);
    const help = await screen.findByRole('tooltip');
    expect(card.contains(help)).toBe(false);
    expect(icon.getAttribute('aria-describedby')).toBe(help.id);
    fireEvent.mouseLeave(icon, { relatedTarget: help });
    fireEvent.mouseEnter(help);
    expect(screen.getByRole('tooltip')).toBe(help);
    fireEvent.mouseLeave(help, { relatedTarget: document.body });
    fireEvent.mouseMove(document.body, { clientX: 500, clientY: 500 });
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(icon.hasAttribute('aria-describedby')).toBe(false);
  });

  it('renders granted state from tool result', () => {
    const message = makeToolMessage(
      'ToolPermission',
      {
        requestId: 'req-2',
        toolName: 'Bash',
        rawCommand: 'git status',
        pattern: 'Bash(git status:*)',
      },
      JSON.stringify({ decision: 'allow', scope: 'session' })
    );
    render(
      <Wrapper>
        <ToolPermissionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="completed-session"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('tool-permission-widget');
    expect(widget.dataset.state).toBe('granted');
    expect(screen.getByText('Permission Granted')).toBeDefined();
    expect(screen.getByText('This Session')).toBeDefined();
  });

  it('shows the command description above the command, pending and resolved', () => {
    const args = {
      requestId: 'req-desc',
      toolName: 'Bash',
      rawCommand: 'mkdir -p out && cp -R dist out/',
      description: 'Copy build output into out/',
      pattern: 'Bash:compound:abc',
    };
    const expectDescriptionAboveCommand = () => {
      const description = screen.getByTestId('tool-permission-description');
      expect(description.textContent).toBe('Copy build output into out/');
      const command = screen.getByText('mkdir -p out && cp -R dist out/');
      expect(description.compareDocumentPosition(command) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    };
    const pendingView = render(
      <Wrapper>
        <ToolPermissionWidget
          message={makeToolMessage('ToolPermission', args)}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="desc-session"
        />
      </Wrapper>
    );
    expectDescriptionAboveCommand();
    pendingView.unmount();

    render(
      <Wrapper>
        <ToolPermissionWidget
          message={makeToolMessage('ToolPermission', args, JSON.stringify({ decision: 'allow', scope: 'once' }))}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="desc-session"
        />
      </Wrapper>
    );
    expectDescriptionAboveCommand();
  });

  it('renders denied state from tool result', () => {
    const message = makeToolMessage(
      'ToolPermission',
      {
        requestId: 'req-3',
        toolName: 'Bash',
        rawCommand: 'rm -rf /',
        pattern: 'Bash',
        isDestructive: true,
      },
      JSON.stringify({ decision: 'deny', scope: 'once' })
    );
    render(
      <Wrapper>
        <ToolPermissionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="denied-session"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('tool-permission-widget');
    expect(widget.dataset.state).toBe('denied');
    expect(screen.getByText('Permission Denied')).toBeDefined();
  });

  it('shows command in the code block', () => {
    const message = makeToolMessage(
      'ToolPermission',
      {
        requestId: 'req-4',
        toolName: 'Bash',
        rawCommand: 'npm test',
        pattern: 'Bash(npm:*)',
      },
      JSON.stringify({ decision: 'allow', scope: 'once' })
    );
    render(
      <Wrapper>
        <ToolPermissionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="cmd-session"
        />
      </Wrapper>
    );
    expect(screen.getByText('npm test')).toBeDefined();
  });
});

// ============================================================================
// AskUserQuestionWidget Tests
// ============================================================================

describe('AskUserQuestionWidget', () => {
  let AskUserQuestionWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/AskUserQuestionWidget');
    AskUserQuestionWidget = mod.AskUserQuestionWidget;
  });

  it('renders pending state without host', () => {
    const message = makeToolMessage('AskUserQuestion', {
      questions: [
        {
          question: 'Which framework?',
          header: 'Framework',
          options: [
            { label: 'React', description: 'Component library' },
            { label: 'Vue', description: 'Progressive framework' },
          ],
          multiSelect: false,
        },
      ],
    });
    render(
      <Wrapper>
        <AskUserQuestionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="no-host"
        />
      </Wrapper>
    );
    expect(screen.getByTestId('ask-user-question-widget')).toBeDefined();
    expect(screen.getByTestId('ask-user-question-widget').dataset.state).toBe('pending');
    expect(screen.getByText('Waiting...')).toBeDefined();
    // Regression: even without a host, the question options must render so the
    // user can read them. Previously the no-host branch returned a bare
    // "Waiting..." header with no body, which left the widget looking broken
    // after switching to Files mode and back.
    const options = screen.getAllByTestId('ask-user-question-option');
    expect(options.length).toBe(2);
    expect(screen.getByText('React')).toBeDefined();
    expect(screen.getByText('Vue')).toBeDefined();
    // Submit must stay disabled until the host arrives.
    expect((screen.getByTestId('ask-user-question-submit') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('ask-user-question-cancel') as HTMLButtonElement).disabled).toBe(true);
  });

  it('under host authority, a saved answer is held without Submit, and reads answered only from the transcript’s result', async () => {
    const id = 'toolu_remote_q';
    const args = { questions: [{ question: 'Which framework?', header: 'Framework', options: [{ label: 'React', description: '' }, { label: 'Vue', description: '' }], multiSelect: false }] };
    const base = makeToolMessage('AskUserQuestion', args).toolCall!;
    const pending = makeToolMessage('AskUserQuestion', args, undefined, { toolCall: { ...base, providerToolCallId: id } });
    const answered = makeToolMessage('AskUserQuestion', args, undefined, { toolCall: { ...base, providerToolCallId: id, status: 'completed', isError: false, result: JSON.stringify({ answers: { 'Which framework?': 'Vue' } }) } });
    // The host's status for this card (a remote host session supplies a read-only one).
    const status = atom<WidgetDecisionStatus>({ phase: 'open' });
    const host = {
      decisionStatusAtom: (toolCallId: string) => { expect(toolCallId).toBe(id); return status; },
      askUserQuestionSubmit: vi.fn(async () => {
        globalStore.set(status, { phase: 'held', title: 'Saved, waiting for the host', text: 'Your answer is saved on this computer and is sent when lab is reached.' });
      }),
    };
    setInteractiveWidgetHost('remote-q', host as unknown as InteractiveWidgetHost);
    const view = render(
      <JotaiProvider store={globalStore}>
        <AskUserQuestionWidget message={pending} isExpanded={false} onToggle={() => {}} sessionId="remote-q" />
      </JotaiProvider>
    );
    fireEvent.click(screen.getAllByTestId('ask-user-question-option')[0]);
    await rtl.act(async () => { fireEvent.click(screen.getByTestId('ask-user-question-submit')); });
    expect(host.askUserQuestionSubmit).toHaveBeenCalledWith(id, { 'Which framework?': 'React' });
    expect(screen.getByTestId('ask-user-question-widget').dataset.state).toBe('held');
    expect(screen.getByTestId('ask-user-question-held').textContent).toMatch(/saved on this computer/);
    expect(screen.queryByTestId('ask-user-question-submit')).toBeNull();
    // The host closes it with another window's answer: that is what the card shows.
    rtl.act(() => globalStore.set(status, { phase: 'answered' }));
    view.rerender(
      <JotaiProvider store={globalStore}>
        <AskUserQuestionWidget message={answered} isExpanded={false} onToggle={() => {}} sessionId="remote-q" />
      </JotaiProvider>
    );
    expect(screen.getByTestId('ask-user-question-widget').dataset.state).toBe('completed');
    expect(screen.getByTestId('ask-user-question-widget').textContent).toContain('Selected: Vue');
    expect(screen.getByTestId('ask-user-question-widget').textContent).not.toContain('Selected: React');
    setInteractiveWidgetHost('remote-q', null);
  });

  it('renders completed state with answers', () => {
    const message = makeToolMessage(
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Which framework?',
            header: 'Framework',
            options: [
              { label: 'React', description: '' },
              { label: 'Vue', description: '' },
            ],
            multiSelect: false,
          },
        ],
      },
      JSON.stringify({ answers: { 'Which framework?': 'React' } })
    );
    render(
      <Wrapper>
        <AskUserQuestionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="answered"
        />
      </Wrapper>
    );
    expect(screen.getByText('Questions Answered')).toBeDefined();
    expect(screen.getByText('Submitted')).toBeDefined();
  });

  it('renders cancelled state', () => {
    const message = makeToolMessage(
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Which framework?',
            header: 'Framework',
            options: [{ label: 'React', description: '' }],
            multiSelect: false,
          },
        ],
      },
      JSON.stringify({ cancelled: true })
    );
    render(
      <Wrapper>
        <AskUserQuestionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="cancelled"
        />
      </Wrapper>
    );
    expect(screen.getByText('Question Cancelled')).toBeDefined();
    expect(screen.getByText('Cancelled')).toBeDefined();
  });

  it('returns null when no questions', () => {
    const message = makeToolMessage('AskUserQuestion', { questions: [] });
    const { container } = render(
      <Wrapper>
        <AskUserQuestionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="empty"
        />
      </Wrapper>
    );
    expect(container.innerHTML).toBe('');
  });

  it('persists draft selections across unmount/remount via jotai atom', async () => {
    // Bug: switching sessions or virtual-scroll churn unmounts the widget and
    // user selections were lost. Draft state now lives in a per-toolCallId
    // jotai atom so it survives remount when the same jotai store is reused.
    const { interactiveWidgetHostAtom } = await import('../../../../store/atoms/interactiveWidgetHost');
    const { askUserQuestionDraftAtom, clearAskUserQuestionDraft } = await import(
      '../../../../store/atoms/askUserQuestionDraft'
    );

    const toolCallId = 'persist-test-tool-id';
    const message = makeToolMessage(
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Which framework?',
            header: 'Framework',
            options: [
              { label: 'React', description: 'Component library' },
              { label: 'Vue', description: 'Progressive framework' },
            ],
            multiSelect: false,
          },
        ],
      },
      undefined,
      {
        toolCall: {
          toolName: 'AskUserQuestion',
          toolDisplayName: 'AskUserQuestion',
          status: 'running',
          description: null,
          arguments: {
            questions: [
              {
                question: 'Which framework?',
                header: 'Framework',
                options: [
                  { label: 'React', description: 'Component library' },
                  { label: 'Vue', description: 'Progressive framework' },
                ],
                multiSelect: false,
              },
            ],
          },
          targetFilePath: null,
          mcpServer: null,
          mcpTool: null,
          providerToolCallId: toolCallId,
          progress: [],
          result: undefined,
        },
      }
    );

    const testStore = createStore();
    // Install a stub host so the widget renders the interactive UI (not the
    // "Waiting..." fallback shown when no host is present).
    const stubHost = {
      sessionId: 'persist-session',
      workspacePath: '/',
      worktreeId: null,
      askUserQuestionSubmit: vi.fn().mockResolvedValue(undefined),
      askUserQuestionCancel: vi.fn().mockResolvedValue(undefined),
      requestUserInputSubmit: vi.fn().mockResolvedValue(undefined),
      requestUserInputCancel: vi.fn().mockResolvedValue(undefined),
      exitPlanModeApprove: vi.fn().mockResolvedValue(undefined),
      exitPlanModeStartNewSession: vi.fn().mockResolvedValue(undefined),
      exitPlanModeDeny: vi.fn().mockResolvedValue(undefined),
      exitPlanModeCancel: vi.fn().mockResolvedValue(undefined),
      toolPermissionSubmit: vi.fn().mockResolvedValue(undefined),
      toolPermissionCancel: vi.fn().mockResolvedValue(undefined),
      autoCommitEnabled: false,
      setAutoCommitEnabled: vi.fn(),
      gitCommit: vi.fn().mockResolvedValue({ success: true }),
      gitCommitCancel: vi.fn().mockResolvedValue(undefined),
      superLoopBlockedFeedback: vi.fn().mockResolvedValue({ success: true }),
      openFile: vi.fn().mockResolvedValue(undefined),
      trackEvent: vi.fn(),
    };
    testStore.set(interactiveWidgetHostAtom('persist-session'), stubHost);

    // Ensure atom starts empty in case a previous test left state behind.
    clearAskUserQuestionDraft(toolCallId);

    const renderWidget = () =>
      render(
        <JotaiProvider store={testStore}>
          <AskUserQuestionWidget
            message={message}
            isExpanded={false}
            onToggle={() => {}}
            sessionId="persist-session"
          />
        </JotaiProvider>
      );

    // Mount 1: pick "React".
    const first = renderWidget();
    const reactOption = first.getByText('React').closest('button');
    expect(reactOption).not.toBeNull();
    fireEvent.click(reactOption!);
    expect(reactOption!.dataset.selected).toBe('true');

    // Atom should now hold the selection.
    const afterClick = testStore.get(askUserQuestionDraftAtom(toolCallId));
    expect(afterClick.selections['Which framework?']).toEqual(['React']);

    // Simulate session switch / virtual-scroll unmount.
    first.unmount();

    // Mount 2: selection should still be "React" without any user action.
    const second = renderWidget();
    const reactOptionAgain = second.getByText('React').closest('button');
    expect(reactOptionAgain).not.toBeNull();
    expect(reactOptionAgain!.dataset.selected).toBe('true');

    second.unmount();
    clearAskUserQuestionDraft(toolCallId);
  });

  it('returns null and warns when providerToolCallId is missing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const message = makeToolMessage('AskUserQuestion', {
      questions: [
        {
          question: 'Q?',
          header: 'Q',
          options: [{ label: 'A', description: '' }],
          multiSelect: false,
        },
      ],
    });
    // Force providerToolCallId to empty.
    if (message.toolCall) {
      message.toolCall.providerToolCallId = '';
    }
    const { container } = render(
      <Wrapper>
        <AskUserQuestionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="no-id"
        />
      </Wrapper>
    );
    expect(container.innerHTML).toBe('');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('does not crash when a question is missing its options array (issue #618)', () => {
    // Regression: the model called AskUserQuestion with a non-select field shape
    // (e.g. editText/confirm) that has no `options`. Before the parseQuestions
    // hardening this threw "Cannot read properties of undefined (reading 'map')"
    // in both the pending and completed render branches. A malformed question
    // must be dropped, and any valid sibling question must still render.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const message = makeToolMessage('AskUserQuestion', {
      questions: [
        // Malformed: no options array at all.
        { question: 'Free text?', header: 'Text', type: 'editText' },
        // Valid sibling that must survive.
        {
          question: 'Which framework?',
          header: 'Framework',
          options: [
            { label: 'React', description: 'Component library' },
            { label: 'Vue', description: 'Progressive framework' },
          ],
          multiSelect: false,
        },
      ],
    });
    expect(() =>
      render(
        <Wrapper>
          <AskUserQuestionWidget
            message={message}
            isExpanded={false}
            onToggle={() => {}}
            sessionId="issue-618"
          />
        </Wrapper>
      )
    ).not.toThrow();
    // The valid question renders; the malformed one is dropped.
    expect(screen.getByText('Which framework?')).toBeDefined();
    expect(screen.queryByText('Free text?')).toBeNull();
    expect(screen.getAllByTestId('ask-user-question-option').length).toBe(2);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('returns null when every question is malformed (issue #618)', () => {
    // All questions lack options -> nothing renderable -> widget renders nothing
    // rather than a "Widget failed to render" error card.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const message = makeToolMessage('AskUserQuestion', {
      questions: [
        { question: 'Confirm?', header: 'Confirm', type: 'confirm' },
        { question: 'Free text?', header: 'Text', type: 'editText' },
      ],
    });
    const { container } = render(
      <Wrapper>
        <AskUserQuestionWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="issue-618-all-bad"
        />
      </Wrapper>
    );
    expect(container.innerHTML).toBe('');
    warnSpy.mockRestore();
  });
});

// ============================================================================
// GitCommitConfirmationWidget Tests
// ============================================================================

describe('GitCommitConfirmationWidget', () => {
  let GitCommitConfirmationWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/GitCommitConfirmationWidget');
    GitCommitConfirmationWidget = mod.GitCommitConfirmationWidget;
  });

  it('renders pending state with commit message and files', () => {
    const message = makeToolMessage('git_commit_proposal', {
      commitMessage: 'fix: resolve null check\n\nAdded guard clause',
      filesToStage: [
        { path: 'src/app.ts', status: 'modified' },
        { path: 'src/utils.ts', status: 'added' },
      ],
    });
    render(
      <Wrapper>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="pending-commit"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('git-commit-widget');
    expect(widget.dataset.state).toBe('pending');
    expect(screen.getByText('Commit Proposal')).toBeDefined();
    // Commit message should be in textarea
    const textarea = screen.getByTestId('git-commit-message-input') as HTMLTextAreaElement;
    expect(textarea.value).toBe('fix: resolve null check\n\nAdded guard clause');
    // Files should be listed
    expect(screen.getByText('app.ts')).toBeDefined();
    expect(screen.getByText('utils.ts')).toBeDefined();
    // Confirm and Cancel buttons
    expect(screen.getByTestId('git-commit-confirm')).toBeDefined();
    expect(screen.getByTestId('git-commit-cancel')).toBeDefined();
  });

  it('groups Windows-style proposal paths by directory', () => {
    const message = makeToolMessage('git_commit_proposal', {
      commitMessage: 'fix: group Windows paths',
      filesToStage: [
        { path: 'packages\\runtime\\SKILL.md', status: 'modified' },
        { path: 'packages\\electron\\SKILL.md', status: 'modified' },
      ],
    });

    render(
      <Wrapper>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="windows-paths"
        />
      </Wrapper>
    );

    expect(screen.getByText('packages')).toBeDefined();
    expect(screen.getByText('runtime')).toBeDefined();
    expect(screen.getByText('electron')).toBeDefined();
    expect(screen.getAllByText('SKILL.md')).toHaveLength(2);
  });

  it('renders names for directory staging entries', () => {
    const message = makeToolMessage('git_commit_proposal', {
      commitMessage: 'feat: stage generated directories',
      filesToStage: [
        { path: '.github/', status: 'added' },
        { path: 'docs/', status: 'added' },
        { path: 'src\\generated\\', status: 'added' },
      ],
    });

    render(
      <Wrapper>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="directory-paths"
        />
      </Wrapper>
    );

    expect(screen.getByText('.github')).toBeDefined();
    expect(screen.getByText('docs')).toBeDefined();
    expect(screen.getByText('generated')).toBeDefined();
  });

  it('renders committed state from tool result', () => {
    const message = makeToolMessage(
      'git_commit_proposal',
      {
        commitMessage: 'feat: add feature',
        filesToStage: ['src/feature.ts'],
      },
      'committed - commit hash: abc1234567890, commit date: 2025-03-26T12:00:00Z'
    );
    render(
      <Wrapper>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="committed"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('git-commit-widget');
    expect(widget.dataset.state).toBe('committed');
    expect(screen.getByText('Changes Committed')).toBeDefined();
    // Should show short hash
    expect(screen.getByText('abc1234')).toBeDefined();
  });

  it('renders cancelled state from tool result', () => {
    const message = makeToolMessage(
      'git_commit_proposal',
      {
        commitMessage: 'feat: cancelled',
        filesToStage: ['src/file.ts'],
      },
      { action: 'cancelled' }
    );
    render(
      <Wrapper>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="cancelled-commit"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('git-commit-widget');
    expect(widget.dataset.state).toBe('cancelled');
    expect(screen.getByTestId('git-commit-cancelled')).toBeDefined();
  });

  it('renders error state from tool result', () => {
    const message = makeToolMessage(
      'git_commit_proposal',
      {
        commitMessage: 'feat: failing commit',
        filesToStage: ['src/file.ts'],
      },
      { action: 'error', error: 'HOOK_DETAIL: lint failed' }
    );
    render(
      <Wrapper>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="error-commit"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('git-commit-widget');
    expect(widget.dataset.state).toBe('error');
    expect(screen.getByText('Commit Failed')).toBeDefined();
    expect(screen.getByTestId('git-commit-error').textContent).toContain('HOOK_DETAIL: lint failed');
  });

  it.each([
    ['committed', 'Commit hash: abc1234', 'Changes Committed'],
    ['error', 'Error: hook failed', 'Commit Failed'],
  ])('waits for the server result before showing auto-commit %s', async (state, result, title) => {
    const { interactiveWidgetHostAtom } = await import('../../../../store/atoms/interactiveWidgetHost');
    const testStore = createStore();
    const gitCommit = vi.fn();
    testStore.set(interactiveWidgetHostAtom('auto-result'), {
      autoCommitEnabled: true, gitCommit, trackEvent: vi.fn(),
    } as unknown as import('../CustomToolWidgets/InteractiveWidgetHost').InteractiveWidgetHost);
    const message = makeToolMessage('git_commit_proposal', {
      commitMessage: 'fix: wait for result', filesToStage: ['file.ts'],
    });
    const tree = (msg: typeof message) => <JotaiProvider store={testStore}>
      <GitCommitConfirmationWidget message={msg} isExpanded={false} onToggle={() => {}} sessionId="auto-result" />
    </JotaiProvider>;
    const { rerender } = render(tree(message));
    expect(screen.queryByText('Changes Committed')).toBeNull();
    expect(screen.getByTestId('git-commit-widget').dataset.state).toBe('committing');
    expect(gitCommit).not.toHaveBeenCalled();
    rerender(tree({ ...message, toolCall: { ...message.toolCall!, result,
      ...(state === 'error' ? { isError: true } : {}) } }));
    expect(screen.getByTestId('git-commit-widget').dataset.state).toBe(state);
    expect(screen.getByText(title).textContent).toBe(title);
    expect(gitCommit).not.toHaveBeenCalled();
  });

  // #1890: the host's recorded decision wins over the live preference.
  it.each([
    [true, false, 'pending'],
    [false, true, 'committing'],
  ])('renders from the host decision (preference=%s, autoApproved=%s)', async (pref, autoApproved, state) => {
    const { interactiveWidgetHostAtom } = await import('../../../../store/atoms/interactiveWidgetHost');
    const testStore = createStore();
    testStore.set(interactiveWidgetHostAtom('host-decision'), {
      autoCommitEnabled: pref, gitCommit: vi.fn(), trackEvent: vi.fn(),
    } as unknown as import('../CustomToolWidgets/InteractiveWidgetHost').InteractiveWidgetHost);
    const message = makeToolMessage('git_commit_proposal', {
      commitMessage: 'fix: x', filesToStage: ['file.ts'], autoApproved,
    });
    render(<JotaiProvider store={testStore}>
      <GitCommitConfirmationWidget message={message} isExpanded={false} onToggle={() => {}} sessionId="host-decision" />
    </JotaiProvider>);
    expect(screen.getByTestId('git-commit-widget').dataset.state).toBe(state);
  });

  it('sends cancel through the interactive host', async () => {
    const { interactiveWidgetHostAtom } = await import('../../../../store/atoms/interactiveWidgetHost');

    const message = makeToolMessage('git_commit_proposal', {
      commitMessage: 'fix: cancel from mobile',
      filesToStage: ['src/file.ts'],
    });

    const testStore = createStore();
    const gitCommitCancel = vi.fn().mockResolvedValue(undefined);
    testStore.set(interactiveWidgetHostAtom('cancel-session'), {
      sessionId: 'cancel-session',
      workspacePath: '/',
      worktreeId: null,
      askUserQuestionSubmit: vi.fn().mockResolvedValue(undefined),
      askUserQuestionCancel: vi.fn().mockResolvedValue(undefined),
      requestUserInputSubmit: vi.fn().mockResolvedValue(undefined),
      requestUserInputCancel: vi.fn().mockResolvedValue(undefined),
      exitPlanModeApprove: vi.fn().mockResolvedValue(undefined),
      exitPlanModeStartNewSession: vi.fn().mockResolvedValue(undefined),
      exitPlanModeDeny: vi.fn().mockResolvedValue(undefined),
      exitPlanModeCancel: vi.fn().mockResolvedValue(undefined),
      toolPermissionSubmit: vi.fn().mockResolvedValue(undefined),
      toolPermissionCancel: vi.fn().mockResolvedValue(undefined),
      autoCommitEnabled: false,
      setAutoCommitEnabled: vi.fn(),
      gitCommit: vi.fn().mockResolvedValue({ success: true }),
      gitCommitCancel,
      superLoopBlockedFeedback: vi.fn().mockResolvedValue({ success: true }),
      openFile: vi.fn().mockResolvedValue(undefined),
      trackEvent: vi.fn(),
    });

    render(
      <JotaiProvider store={testStore}>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="cancel-session"
        />
      </JotaiProvider>
    );

    fireEvent.click(screen.getByTestId('git-commit-cancel'));

    expect(gitCommitCancel).toHaveBeenCalledTimes(1);
  });

  it('returns null when no tool call', () => {
    const message = makeMessage({ type: 'tool_call' });
    const { container } = render(
      <Wrapper>
        <GitCommitConfirmationWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="no-tool"
        />
      </Wrapper>
    );
    expect(container.innerHTML).toBe('');
  });

  // The scenario the feature exists for: two sessions edited one file, and the
  // user commits only their own hunk. Covers the full widget contract --
  // pre-selection, banner, tri-state, and the payload handed to the host.
  describe('hunk-level staging', () => {
    const TWO_SESSION_DIFF = [
      'diff --git a/shared.txt b/shared.txt',
      'index 1111111..2222222 100644',
      '--- a/shared.txt',
      '+++ b/shared.txt',
      '@@ -2,5 +2,5 @@',
      ' line2',
      ' line3',
      ' line4',
      '-line5',
      '+SESSION-A-EDIT',
      ' line6',
      '@@ -22,5 +22,5 @@',
      ' line22',
      ' line23',
      ' line24',
      '-line25',
      '+SESSION-B-EDIT',
      ' line26',
    ].join('\n') + '\n';

    /** What this session alone changed: only the first hunk. */
    const SESSION_OWN_DIFF = [
      'Index: shared.txt',
      '--- shared.txt',
      '+++ shared.txt',
      '@@ -2,5 +2,5 @@',
      ' line2',
      ' line3',
      ' line4',
      '-line5',
      '+SESSION-A-EDIT',
      ' line6',
    ].join('\n') + '\n';

    async function renderWithDiffs(overrides: Record<string, unknown> = {}, args?: Record<string, unknown>) {
      const { interactiveWidgetHostAtom } = await import('../../../../store/atoms/interactiveWidgetHost');
      const message = makeToolMessage('git_commit_proposal', args ?? {
        commitMessage: 'perf: only my hunk',
        filesToStage: [{ path: 'shared.txt', status: 'modified' }],
      });
      const gitCommit = vi.fn().mockResolvedValue({ success: true, commitHash: 'abc1234' });
      const testStore = createStore();
      testStore.set(interactiveWidgetHostAtom('hunk-session'), {
        sessionId: 'hunk-session',
        workspacePath: '/',
        worktreeId: null,
        askUserQuestionSubmit: vi.fn(),
        askUserQuestionCancel: vi.fn(),
        requestUserInputSubmit: vi.fn(),
        requestUserInputCancel: vi.fn(),
        exitPlanModeApprove: vi.fn(),
        exitPlanModeStartNewSession: vi.fn(),
        exitPlanModeDeny: vi.fn(),
        exitPlanModeCancel: vi.fn(),
        toolPermissionSubmit: vi.fn(),
        toolPermissionCancel: vi.fn(),
        autoCommitEnabled: false,
        setAutoCommitEnabled: vi.fn(),
        gitCommit,
        gitCommitCancel: vi.fn(),
        gitFileDiff: vi.fn().mockResolvedValue({ unifiedDiff: TWO_SESSION_DIFF, isBinary: false }),
        sessionFileDiff: vi.fn().mockResolvedValue({ unifiedDiff: SESSION_OWN_DIFF }),
        superLoopBlockedFeedback: vi.fn(),
        openFile: vi.fn(),
        trackEvent: vi.fn(),
        ...overrides,
      });

      const view = (msg: typeof message) => (
        <JotaiProvider store={testStore}>
          <GitCommitConfirmationWidget
            message={msg}
            isExpanded={false}
            onToggle={() => {}}
            sessionId="hunk-session"
          />
        </JotaiProvider>
      );
      const { rerender } = render(view(message));
      /** Same tool call, new authoritative arguments (e.g. the host's expanded list replacing the raw model args). */
      const rerenderArgs = (next: Record<string, unknown>) =>
        rerender(view({ ...message, toolCall: { ...message.toolCall!, arguments: next } }));
      return { gitCommit, rerenderArgs };
    }

    it('pre-selects the session\'s own hunk and says how many it excluded', async () => {
      await renderWithDiffs();

      const banner = await screen.findByTestId('git-commit-hunk-exclusion-banner');
      expect(banner.textContent).toContain('1 hunk excluded');

      // The file reads as partially staged, not fully.
      expect(screen.getByTestId('git-commit-file-checkbox').dataset.checkState).toBe('partial');
    });

    it('sends only the selected hunk\'s ref to the host', async () => {
      const { gitCommit } = await renderWithDiffs();
      await screen.findByTestId('git-commit-hunk-exclusion-banner');

      fireEvent.click(screen.getByTestId('git-commit-confirm'));

      await waitFor(() => expect(gitCommit).toHaveBeenCalled());
      const [, files, , hunkSelections] = gitCommit.mock.calls[0];
      expect(files).toEqual(['shared.txt']);
      expect(hunkSelections).toEqual([
        { path: 'shared.txt', hunks: [{ oldStart: 2, oldLines: 5, newStart: 2, newLines: 5 }] },
      ]);
    });

    it('restores the whole file via Select all hunks, dropping the refs', async () => {
      const { gitCommit } = await renderWithDiffs();
      await screen.findByTestId('git-commit-hunk-exclusion-banner');

      fireEvent.click(screen.getByTestId('git-commit-select-all-hunks'));
      await waitFor(() =>
        expect(screen.getByTestId('git-commit-file-checkbox').dataset.checkState).toBe('all')
      );

      fireEvent.click(screen.getByTestId('git-commit-confirm'));
      await waitFor(() => expect(gitCommit).toHaveBeenCalled());
      // Whole file again, so no hunk refs are sent at all.
      expect(gitCommit.mock.calls[0][3]).toBeUndefined();
    });

    // #1955 (D-A2): a file under an expanded directory that another session edited starts unchecked.
    it('leaves another session\'s file out of the commit until the user checks it', async () => {
      const { gitCommit } = await renderWithDiffs({ gitFileDiff: vi.fn().mockResolvedValue(null), sessionFileDiff: vi.fn().mockResolvedValue(null) }, {
        commitMessage: 'feat: snapshot',
        expandedFrom: { 'snap/': 2 },
        filesToStage: [
          { path: 'snap/mine.txt', status: 'added', fromDirectory: 'snap/' },
          { path: 'snap/theirs.txt', status: 'added', fromDirectory: 'snap/', otherSession: { ownership: 'other-session', sessionId: 'o', sessionTitle: 'Other' } },
        ],
      });
      expect(screen.getByTestId('git-commit-selected-count').textContent).toBe('(1 selected of 2)');

      fireEvent.click(screen.getByTestId('git-commit-confirm'));
      await waitFor(() => expect(gitCommit).toHaveBeenCalledTimes(1));
      expect(gitCommit.mock.calls[0][1]).toEqual(['snap/mine.txt']);
    });

    it('commits another session\'s file once the user checks it', async () => {
      const { gitCommit } = await renderWithDiffs({ gitFileDiff: vi.fn().mockResolvedValue(null), sessionFileDiff: vi.fn().mockResolvedValue(null) }, {
        commitMessage: 'feat: snapshot',
        filesToStage: [
          { path: 'snap/mine.txt', status: 'added', fromDirectory: 'snap/' },
          { path: 'snap/theirs.txt', status: 'added', fromDirectory: 'snap/', otherSession: { ownership: 'other-session', sessionId: 'o' } },
        ],
      });
      const theirs = screen.getByTestId('git-commit-file-other-session').closest('button')!;
      fireEvent.click(theirs);
      await waitFor(() => expect(screen.getByTestId('git-commit-selected-count').textContent).toBe('(2 selected of 2)'));
      fireEvent.click(screen.getByTestId('git-commit-confirm'));
      await waitFor(() => expect(gitCommit).toHaveBeenCalledTimes(1));
      expect([...gitCommit.mock.calls[0][1]].sort()).toEqual(['snap/mine.txt', 'snap/theirs.txt']);
    });

    // #1955 review: selection used to be computed once on mount, so raw directory args
    // replaced by the expanded list left the stale directory path selected.
    it('reconciles the selection when raw directory args are replaced by the expanded list', async () => {
      const noDiffs = { gitFileDiff: vi.fn().mockResolvedValue(null), sessionFileDiff: vi.fn().mockResolvedValue(null) };
      const { gitCommit, rerenderArgs } = await renderWithDiffs(noDiffs, { commitMessage: 'feat: snapshot', filesToStage: ['snap/', 'notes.md'] });
      rerenderArgs({
        commitMessage: 'feat: snapshot',
        expandedFrom: { 'snap/': 2 },
        filesToStage: [
          'notes.md',
          { path: 'snap/mine.txt', status: 'added', fromDirectory: 'snap/' },
          { path: 'snap/theirs.txt', status: 'added', fromDirectory: 'snap/', otherSession: { ownership: 'other-session', sessionId: 'o' } },
        ],
      });
      await waitFor(() => expect(screen.getByTestId('git-commit-selected-count').textContent).toBe('(2 selected of 3)'));
      fireEvent.click(screen.getByTestId('git-commit-confirm'));
      await waitFor(() => expect(gitCommit).toHaveBeenCalledTimes(1));
      expect([...gitCommit.mock.calls[0][1]].sort()).toEqual(['notes.md', 'snap/mine.txt']);
    });

    it('unchecks a newly flagged file unless the user checked it', async () => {
      const noDiffs = { gitFileDiff: vi.fn().mockResolvedValue(null), sessionFileDiff: vi.fn().mockResolvedValue(null) };
      const files = (flagged: string[]) => ['snap/a.txt', 'snap/b.txt'].map(path => ({
        path, status: 'added', fromDirectory: 'snap/',
        ...(flagged.includes(path) ? { otherSession: { ownership: 'other-session', sessionId: 'o' } } : {}),
      }));
      const { gitCommit, rerenderArgs } = await renderWithDiffs(noDiffs, { commitMessage: 'm', filesToStage: files(['snap/b.txt']) });
      // The user deliberately checks b, then the host flags a as well.
      fireEvent.click(screen.getAllByTestId('git-commit-file-other-session')[0].closest('button')!);
      rerenderArgs({ commitMessage: 'm', filesToStage: files(['snap/a.txt', 'snap/b.txt']) });
      await waitFor(() => expect(screen.getByTestId('git-commit-selected-count').textContent).toBe('(1 selected of 2)'));
      fireEvent.click(screen.getByTestId('git-commit-confirm'));
      await waitFor(() => expect(gitCommit).toHaveBeenCalledTimes(1));
      expect(gitCommit.mock.calls[0][1]).toEqual(['snap/b.txt']);
    });

    it('stages the whole file when the session cannot be attributed', async () => {
      const { gitCommit } = await renderWithDiffs({
        sessionFileDiff: vi.fn().mockResolvedValue(null),
      });

      fireEvent.click(screen.getByTestId('git-commit-confirm'));
      await waitFor(() => expect(gitCommit).toHaveBeenCalled());
      expect(gitCommit.mock.calls[0][3]).toBeUndefined();
      expect(screen.queryByTestId('git-commit-hunk-exclusion-banner')).toBeNull();
    });
  });
});

// ============================================================================
// ExitPlanModeWidget Tests
// ============================================================================

describe('ExitPlanModeWidget', () => {
  let ExitPlanModeWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/ExitPlanModeWidget');
    ExitPlanModeWidget = mod.ExitPlanModeWidget;
  });

  it('renders pending state without host', () => {
    const message = makeToolMessage('ExitPlanMode', {
      planFilePath: 'plan.md',
    });
    render(
      <Wrapper>
        <ExitPlanModeWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="no-host-plan"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('exit-plan-mode-widget');
    expect(widget.dataset.state).toBe('pending');
    expect(screen.getByText('Ready to exit planning mode?')).toBeDefined();
    expect(screen.getByText('Waiting...')).toBeDefined();
  });

  it('renders approved state from tool result', () => {
    const message = makeToolMessage(
      'ExitPlanMode',
      { planFilePath: 'plan.md' },
      'Approved - exited planning mode'
    );
    render(
      <Wrapper>
        <ExitPlanModeWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="approved-plan"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('exit-plan-mode-widget');
    expect(widget.dataset.state).toBe('approved');
    expect(screen.getByText('Exited Planning Mode')).toBeDefined();
    expect(screen.getByTestId('exit-plan-mode-approved')).toBeDefined();
  });

  it('renders denied state from tool result', () => {
    const message = makeToolMessage(
      'ExitPlanMode',
      { planFilePath: 'plan.md' },
      'Denied - continue planning'
    );
    render(
      <Wrapper>
        <ExitPlanModeWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="denied-plan"
        />
      </Wrapper>
    );
    const widget = screen.getByTestId('exit-plan-mode-widget');
    expect(widget.dataset.state).toBe('denied');
    expect(screen.getByText('Continued Planning')).toBeDefined();
  });

  // A remote host session cannot start a session from the plan, and is the
  // authority on the decision: it supplies the card's status. Local hosts do not.
  it('under host authority, a saved approval is shown as saved, never approved; the host’s result decides, over this card’s own click', async () => {
    const id = 'toolu_remote_plan';
    const call = makeToolMessage('ExitPlanMode').toolCall!;
    const pending = makeToolMessage('ExitPlanMode', { planFilePath: 'plan.md' }, undefined, { toolCall: { ...call, providerToolCallId: id, arguments: { planFilePath: 'plan.md' } } });
    const denied = makeToolMessage('ExitPlanMode', { planFilePath: 'plan.md' }, 'Plan denied: Keep planning', { toolCall: { ...call, providerToolCallId: id, arguments: { planFilePath: 'plan.md' }, result: 'Plan denied: Keep planning', status: 'completed' } });
    const status = atom<WidgetDecisionStatus>({ phase: 'open' });
    const host = {
      decisionStatusAtom: () => status,
      exitPlanModeApprove: vi.fn(async () => {
        globalStore.set(status, { phase: 'held', title: 'Saved, waiting for the host', text: 'Your answer is saved on this computer and is sent when lab is reached.' });
      }),
    };
    setInteractiveWidgetHost('remote-plan', host as unknown as InteractiveWidgetHost);
    const view = render(
      <JotaiProvider store={globalStore}>
        <ExitPlanModeWidget message={pending} isExpanded={false} onToggle={() => {}} sessionId="remote-plan" />
      </JotaiProvider>
    );
    expect(screen.queryByTestId('exit-plan-mode-new-session')).toBeNull();
    await rtl.act(async () => { fireEvent.click(screen.getByTestId('exit-plan-mode-approve')); });
    expect(host.exitPlanModeApprove).toHaveBeenCalledWith(id);
    expect(screen.getByTestId('exit-plan-mode-widget').dataset.state).toBe('held');
    expect(screen.getByTestId('exit-plan-mode-held').textContent).toMatch(/saved on this computer/);
    expect(screen.queryByTestId('exit-plan-mode-approve')).toBeNull();
    // Another window denied it first: the host's result is what the card shows, not this click's approval.
    rtl.act(() => globalStore.set(status, { phase: 'answered' }));
    view.rerender(
      <JotaiProvider store={globalStore}>
        <ExitPlanModeWidget message={denied} isExpanded={false} onToggle={() => {}} sessionId="remote-plan" />
      </JotaiProvider>
    );
    expect(screen.getByTestId('exit-plan-mode-widget').dataset.state).toBe('denied');
    // Listed open again with a note (a refusal): answerable, the note shown.
    rtl.act(() => globalStore.set(status, { phase: 'open', note: 'lab is not reachable. Answering again resends the same answer.' }));
    view.rerender(
      <JotaiProvider store={globalStore}>
        <ExitPlanModeWidget message={pending} isExpanded={false} onToggle={() => {}} sessionId="remote-plan" />
      </JotaiProvider>
    );
    expect(screen.getByTestId('exit-plan-mode-widget').dataset.state).toBe('pending');
    expect(screen.getByTestId('exit-plan-mode-notice').textContent).toBe('lab is not reachable. Answering again resends the same answer.');
    expect(screen.getByTestId('exit-plan-mode-approve')).not.toBeNull();
    setInteractiveWidgetHost('remote-plan', null);
  });

  // Starting a new session stops this one with a non-approval, which used to
  // read as "Denied". The recorded reason is the only record after a reload.
  it('shows a plan handed to a new session as deferred, live and after a reload', async () => {
    const host = { exitPlanModeStartNewSession: vi.fn().mockResolvedValue(undefined) };
    setInteractiveWidgetHost('deferred-plan-live', host as unknown as InteractiveWidgetHost);
    const live = render(
      <JotaiProvider store={globalStore}>
        <ExitPlanModeWidget
          message={makeToolMessage('ExitPlanMode', { planFilePath: 'plan.md' })}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="deferred-plan-live"
        />
      </JotaiProvider>
    );
    await rtl.act(async () => { fireEvent.click(screen.getByTestId('exit-plan-mode-new-session')); });
    expect(host.exitPlanModeStartNewSession).toHaveBeenCalledOnce();
    expect(screen.getByTestId('exit-plan-mode-widget').dataset.state).toBe('deferred');
    live.unmount();

    const reason = exitPlanModeDenialReason({ approved: false, deferredTo: { kind: 'session' } });
    render(
      <Wrapper>
        <ExitPlanModeWidget
          message={makeToolMessage('ExitPlanMode', { planFilePath: 'plan.md' }, reason)}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="deferred-plan-reloaded"
        />
      </Wrapper>
    );
    expect(screen.getByTestId('exit-plan-mode-widget').dataset.state).toBe('deferred');
  });

  it('shows plan file path as clickable link', () => {
    const message = makeToolMessage(
      'ExitPlanMode',
      { planFilePath: 'docs/plan.md' },
      'Approved - exited planning mode'
    );
    render(
      <Wrapper>
        <ExitPlanModeWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="plan-link"
          workspacePath="/workspace"
        />
      </Wrapper>
    );
    expect(screen.getByText('docs/plan.md')).toBeDefined();
  });
});

// ============================================================================
// ContextLimitWidget Tests
// ============================================================================

describe('ContextLimitWidget', () => {
  let ContextLimitWidget: React.FC<any>;

  beforeEach(async () => {
    const mod = await import('../ContextLimitWidget');
    ContextLimitWidget = mod.ContextLimitWidget;
  });

  it('renders error indicator and message', () => {
    const { container } = render(<ContextLimitWidget />);
    expect(container.querySelector('.context-limit-widget')).not.toBeNull();
    expect(screen.getByText('Context limit exceeded')).toBeDefined();
  });

  it('shows compact button only on last message', () => {
    const onCompact = vi.fn(() => new Promise<void>(() => {}));
    render(<ContextLimitWidget isLastMessage={true} onCompact={onCompact} />);
    const compactButton = screen.getByText('Compact');
    expect(compactButton).toBeDefined();
    fireEvent.click(compactButton);
    expect(onCompact).toHaveBeenCalledOnce();
  });

  it('does not show compact button when not last message', () => {
    render(<ContextLimitWidget isLastMessage={false} />);
    expect(screen.queryByText('Compact')).toBeNull();
  });

  it('shows "Compacting..." after clicking compact', () => {
    const onCompact = vi.fn(() => new Promise<void>(() => {}));
    render(<ContextLimitWidget isLastMessage={true} onCompact={onCompact} />);
    fireEvent.click(screen.getByText('Compact'));
    expect(screen.getByText('Compacting...')).toBeDefined();
  });

  // #1414: the button used to latch on "Compacting..." forever, so the one
  // recovery affordance disappeared in exactly the case that needs it -- a
  // compaction the model refused. SessionTranscript's handler swallows its own
  // errors and resolves, so the failure looks like a completed call here.
  it('hands the button back once a failed compaction settles', async () => {
    let settle!: () => void;
    const onCompact = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    render(
      <ContextLimitWidget isLastMessage={true} variant="compaction-failed" onCompact={onCompact} />
    );

    fireEvent.click(screen.getByText('Try again'));
    expect(screen.getByText('Retrying...')).toBeDefined();

    settle();
    await waitFor(() => expect(screen.getByText('Try again')).toBeDefined());
    expect((screen.getByText('Try again') as HTMLButtonElement).disabled).toBe(false);
  });

  // The widget renders INSTEAD of the message it matched, so for a failed
  // compaction it has to carry the detail forward -- that string is the only
  // thing naming who refused (a router, in #1414). A plain context-limit error
  // says nothing the widget's own copy doesn't, so it stays suppressed.
  it('surfaces the failure detail only for a failed compaction', () => {
    const detail = 'Error during compaction: API Error: 400 All target providers failed.';
    const { rerender } = render(
      <ContextLimitWidget isLastMessage={true} variant="compaction-failed" detail={detail} />
    );
    expect(screen.getByText(detail)).toBeDefined();

    rerender(<ContextLimitWidget isLastMessage={true} variant="context-limit" detail={detail} />);
    expect(screen.queryByText(detail)).toBeNull();
  });
});

// ============================================================================
// Context failure classification
// ============================================================================

describe('classifyContextFailure', () => {
  let classifyContextFailure: (text: string) => string | null;
  let isCompactionFailureText: (text: string) => boolean;

  beforeEach(async () => {
    const mod = await import('../contextFailureDetection');
    classifyContextFailure = mod.classifyContextFailure;
    isCompactionFailureText = mod.isCompactionFailureText;
  });

  // The CLI prefixes its automatic-compaction failure with "Prompt is too
  // long", so a context-limit-first check routes it to the "just compact"
  // copy -- advice the user has already taken and watched fail.
  it('prefers the compaction verdict over the context-limit phrase it embeds', () => {
    expect(classifyContextFailure('Prompt is too long · automatic compaction failed: API Error: 400'))
      .toBe('compaction-failed');
    expect(classifyContextFailure('Error during compaction: API Error: 400 All target providers failed.'))
      .toBe('compaction-failed');
    expect(classifyContextFailure('Prompt is too long')).toBe('context-limit');
    expect(classifyContextFailure('the build succeeded')).toBeNull();
  });

  // The unflagged-text path renders this widget INSTEAD of the message, so a
  // loose match would hide an agent's own prose behind an error card.
  it('only matches the CLI framing on unflagged text', () => {
    expect(isCompactionFailureText('Error during compaction: API Error: 400')).toBe(true);
    expect(isCompactionFailureText('I checked the logs and compaction failed twice')).toBe(false);
  });
});

// ============================================================================
// FileChangeWidget Tests (Codex)
// ============================================================================

describe('FileChangeWidget', () => {
  let FileChangeWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/FileChangeWidget');
    FileChangeWidget = mod.FileChangeWidget;
  });

  it('renders collapsed view with file summary', () => {
    const message = makeToolMessage('file_change', {
      changes: [
        { path: '/workspace/src/app.ts', kind: 'update' },
        { path: '/workspace/src/utils.ts', kind: 'create' },
      ],
    }, { status: 'completed' });
    const { container } = render(
      <Wrapper>
        <FileChangeWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="fc-collapsed"
          workspacePath="/workspace"
        />
      </Wrapper>
    );
    // Should show summary
    expect(screen.getByText('Changed 2 files')).toBeDefined();
    // Should show file names
    expect(screen.getByText('app.ts, utils.ts')).toBeDefined();
    // Should be a button
    expect(container.querySelector('button.file-change-widget')).not.toBeNull();
  });

  it('renders expanded view with file list and kind badges', () => {
    const message = makeToolMessage('file_change', {
      changes: [
        { path: '/workspace/src/new-file.ts', kind: 'create' },
        { path: '/workspace/src/deleted.ts', kind: 'delete' },
      ],
    }, { status: 'completed' });
    render(
      <Wrapper>
        <FileChangeWidget
          message={message}
          isExpanded={true}
          onToggle={() => {}}
          sessionId="fc-expanded"
          workspacePath="/workspace"
        />
      </Wrapper>
    );
    expect(screen.getByText('File Changes')).toBeDefined();
    expect(screen.getByText('Created')).toBeDefined();
    expect(screen.getByText('Deleted')).toBeDefined();
  });

  it('shows running indicator when no result', () => {
    const message = makeToolMessage('file_change', {
      changes: [],
    }, undefined);
    const { container } = render(
      <Wrapper>
        <FileChangeWidget
          message={message}
          isExpanded={true}
          onToggle={() => {}}
          sessionId="fc-running"
        />
      </Wrapper>
    );
    // Should show dot pulse animation
    expect(container.querySelector('.animate-bash-dot-pulse')).not.toBeNull();
  });
});

// ============================================================================
// InteractivePromptWidget Tests
// ============================================================================

describe('InteractivePromptWidget', () => {
  let InteractivePromptWidget: React.FC<any>;

  beforeEach(async () => {
    const mod = await import('../InteractivePromptWidget');
    InteractivePromptWidget = mod.InteractivePromptWidget;
  });

  it('renders permission request in pending state with action buttons', () => {
    const onSubmit = vi.fn();
    render(
      <InteractivePromptWidget
        promptType="permission_request"
        content={{
          type: 'permission_request',
          requestId: 'perm-1',
          toolName: 'Bash',
          rawCommand: 'git push',
          pattern: 'Bash(git push:*)',
          patternDisplayName: 'git push commands',
          isDestructive: false,
          warnings: [],
          status: 'pending',
        }}
        onSubmitResponse={onSubmit}
      />
    );
    expect(screen.getByText('Allow this tool?')).toBeDefined();
    expect(screen.getByText('git push')).toBeDefined();
    expect(screen.getByText('Deny')).toBeDefined();
    expect(screen.getByText('Allow Once')).toBeDefined();
    expect(screen.getByText('Session')).toBeDefined();
    expect(screen.getByText('Always')).toBeDefined();
  });

  it('renders resolved permission state', () => {
    render(
      <InteractivePromptWidget
        promptType="permission_request"
        content={{
          type: 'permission_request',
          requestId: 'perm-2',
          toolName: 'Read',
          rawCommand: 'Read file',
          pattern: 'Read',
          patternDisplayName: 'Read files',
          isDestructive: false,
          warnings: [],
          status: 'resolved',
        }}
        onSubmitResponse={() => {}}
      />
    );
    expect(screen.getByText('Permission Resolved')).toBeDefined();
  });

  it('renders destructive permission with warning icon', () => {
    const { container } = render(
      <InteractivePromptWidget
        promptType="permission_request"
        content={{
          type: 'permission_request',
          requestId: 'perm-3',
          toolName: 'Bash',
          rawCommand: 'rm -rf /tmp/test',
          pattern: 'Bash',
          patternDisplayName: 'Run shell commands',
          isDestructive: true,
          warnings: ['This command could delete files'],
          status: 'pending',
        }}
        onSubmitResponse={() => {}}
      />
    );
    // Should have destructive styling
    expect(container.querySelector('.interactive-prompt--destructive')).not.toBeNull();
    // Warning should be visible
    expect(screen.getByText('This command could delete files')).toBeDefined();
  });

  it('renders ask_user_question prompt with options', () => {
    render(
      <InteractivePromptWidget
        promptType="ask_user_question_request"
        content={{
          type: 'ask_user_question_request',
          questionId: 'q-1',
          questions: [
            {
              question: 'Pick a color',
              header: 'Color',
              options: [
                { label: 'Red', description: 'Warm' },
                { label: 'Blue', description: 'Cool' },
              ],
              multiSelect: false,
            },
          ],
          status: 'pending',
        }}
        onSubmitResponse={() => {}}
      />
    );
    expect(screen.getByText('Claude has questions for you')).toBeDefined();
    expect(screen.getByText('Pick a color')).toBeDefined();
    expect(screen.getByText('Red')).toBeDefined();
    expect(screen.getByText('Blue')).toBeDefined();
    expect(screen.getByText('Warm')).toBeDefined();
    expect(screen.getByText('Cool')).toBeDefined();
  });

  // Regression test for GitHub issue #1418. The transcript is virtualized, so
  // scrolling a pending question out of view unmounts this widget. Its answers,
  // "Other" toggle and "Other" text used to live in component state and were
  // discarded with it, unrecoverably. They now live in a draft atom keyed by
  // questionId, so all three survive the remount.
  it('keeps selections, the Other toggle and the Other text across unmount/remount', () => {
    const questionContent = {
      type: 'ask_user_question_request' as const,
      questionId: 'q-draft-1418',
      questions: [
        {
          question: 'Which areas?',
          header: 'Areas',
          options: [
            { label: 'Editor', description: 'Editing surface' },
            { label: 'Sync', description: 'Collaboration' },
          ],
          multiSelect: true,
        },
      ],
      status: 'pending' as const,
    };
    const typed = 'Ten minutes of carefully written user input.';

    const first = render(
      <InteractivePromptWidget
        promptType="ask_user_question_request"
        content={questionContent}
        onSubmitResponse={() => {}}
      />
    );

    fireEvent.click(screen.getByText('Editor'));
    fireEvent.click(screen.getByText('Other'));
    fireEvent.change(first.container.querySelector('textarea')!, {
      target: { value: typed },
    });
    expect(first.container.querySelector('textarea')!.value).toBe(typed);

    // Scrolled out of view, then back.
    first.unmount();
    const second = render(
      <InteractivePromptWidget
        promptType="ask_user_question_request"
        content={questionContent}
        onSubmitResponse={() => {}}
      />
    );

    expect(second.container.querySelector('textarea')!.value).toBe(typed);
    expect(
      screen.getByText('Editor').closest('.interactive-prompt__option')!.className
    ).toContain('interactive-prompt__option--selected');
    expect(
      screen.getByText('Other').closest('.interactive-prompt__option')!.className
    ).toContain('interactive-prompt__option--selected');
  });

  it('calls onSubmitResponse with correct permission response', () => {
    const onSubmit = vi.fn();
    render(
      <InteractivePromptWidget
        promptType="permission_request"
        content={{
          type: 'permission_request',
          requestId: 'perm-click',
          toolName: 'Bash',
          rawCommand: 'ls',
          pattern: 'Bash(ls:*)',
          patternDisplayName: 'ls commands',
          isDestructive: false,
          warnings: [],
          status: 'pending',
        }}
        onSubmitResponse={onSubmit}
      />
    );
    fireEvent.click(screen.getByText('Allow Once'));
    expect(onSubmit).toHaveBeenCalledOnce();
    const response = onSubmit.mock.calls[0][0];
    expect(response.type).toBe('permission_response');
    expect(response.decision).toBe('allow');
    expect(response.scope).toBe('once');
    expect(response.requestId).toBe('perm-click');
  });
});

// ============================================================================
// ToolCallChanges Tests (unit - getOperationBadge logic)
// ============================================================================

describe('ToolCallChanges', () => {
  let ToolCallChanges: React.FC<any>;

  beforeEach(async () => {
    const mod = await import('../ToolCallChanges');
    ToolCallChanges = mod.ToolCallChanges;
  });

  it('returns null when not expanded', () => {
    const { container } = render(
      <ToolCallChanges
        diffs={null}
        isExpanded={false}
      />
    );
    expect(container.innerHTML).toBe('');
  });

  it('does not render embedded secondary files when the first changed file is markdown', async () => {
    const renderEmbeddedFile = vi.fn(({ filePath }: { filePath: string }) => (
      <div data-testid="embedded-preview">{filePath}</div>
    ));

    render(
      <ToolCallChanges
        diffs={[
          {
            filePath: '/workspace/nimbalyst-local/plans/formula-sheet-editor.md',
            operation: 'edit',
            diffs: [{ oldString: 'old', newString: 'new' }],
            linesAdded: 1,
            linesRemoved: 1,
          },
          {
            filePath: '/workspace/nimbalyst-local/plans/formula-sheet-editor.excalidraw',
            operation: 'create',
            diffs: [],
            content: '{"type":"excalidraw"}',
            linesAdded: 1,
            linesRemoved: 0,
          },
        ]}
        isExpanded={true}
        workspacePath="/workspace"
        renderEmbeddedFile={renderEmbeddedFile}
        canEmbedFile={(filePath: string) => filePath.endsWith('.excalidraw')}
      />
    );

    fireEvent.click(screen.getByText('File Changes'));

    expect(renderEmbeddedFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId('embedded-preview')).toBeNull();
    expect(screen.getAllByText(/formula-sheet-editor\.md/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/formula-sheet-editor\.excalidraw/)).toBeNull();
  });
});

// ============================================================================
// UpdateSessionMetaWidget Tests
// ============================================================================

describe('extension transcript tool widgets', () => {
  const source = 'extension:com.example.fixture';
  const name = 'mcp__nimbalyst-fixture__fixture_inspect';

  it('renders the ordinary tool arguments and result after an extension widget crashes', async () => {
    const { TranscriptToolCard } = await import('../TranscriptToolCard');
    const crash = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const widget = adaptExtensionToolWidget(() => { throw new Error('fixture widget crashed'); });
    setTranscriptToolWidgets(source, { [name]: widget });
    try {
      render(<Wrapper><TranscriptToolCard
        toolMsg={makeToolMessage(name, { item: 'fixture input' }, 'fixture tool result')}
        toolIndex={0}
        depth={0}
        isExpanded
        superseded={false}
        shared={{ sessionId: 'fixture', onToggleTool: () => {} }}
      /></Wrapper>);

      expect((await screen.findByText('fixture tool result')).textContent).toBe('fixture tool result');
      expect(screen.getByText('fixture input').textContent).toBe('fixture input');
      expect(crash).toHaveBeenCalledWith(
        expect.stringContaining(`Widget "${name}" crashed`),
        expect.objectContaining({ error: 'fixture widget crashed' }),
      );
    } finally {
      rtl.act(() => clearTranscriptToolWidgets(source));
      crash.mockRestore();
    }
  });

  it('passes stable call data and opens files from historical cards', async () => {
    const { TranscriptToolCard } = await import('../TranscriptToolCard');
    const seen = vi.fn<(props: ExtensionToolWidgetProps) => null>(() => null);
    const extensionId = 'com.example.fixture';
    const widget = adaptExtensionToolWidget(seen, extensionId);
    const tool = makeToolMessage(name, { item: 'fixture input' }, undefined, { sequence: 10 });
    tool.toolCall!.rawReference = { messageId: 123, ordinal: 1 };
    const store = createStore();
    const openFile = vi.fn(async () => undefined);
    const sessionId = 'fixture-local';
    const onToggleTool = vi.fn();
    const card = (message: TranscriptViewMessage) => (
      <JotaiProvider store={store}>
        <TranscriptToolCard toolMsg={message} toolIndex={0} depth={0} isExpanded={false} superseded={false}
          shared={{ sessionId, workspacePath: '/fixture', onToggleTool }} />
      </JotaiProvider>
    );
    const { interactiveWidgetHostAtom } = await import('../../../../store/atoms/interactiveWidgetHost');
    const invoke = vi.fn().mockResolvedValue({ queuedPromptId: 'local-widget-prompt' });
    vi.stubGlobal('electronAPI', { invoke });
    setTranscriptToolWidgets(source, { [name]: widget });
    try {
      const { rerender } = render(card(tool));
      expect(seen.mock.lastCall?.[0].isLive).toBe(false);
      const local = { openFile };
      await rtl.act(async () => store.set(interactiveWidgetHostAtom(sessionId), local as unknown as InteractiveWidgetHost));
      const live = seen.mock.lastCall![0];
      expect(live).toMatchObject({
        sessionId,
        workspacePath: '/fixture',
        isLive: false,
        isExpanded: false,
        toolCall: { id: tool.toolCall?.providerToolCallId, arguments: { item: 'fixture input' }, status: 'running' },
      });
      live.onToggle();
      expect(onToggleTool).toHaveBeenCalledWith(tool.toolCall?.providerToolCallId);
      live.host.openFile('/fixture/file.md');
      expect(openFile).toHaveBeenCalledWith('/fixture/file.md');
      expect(live.host.submit).toBeUndefined();
      expect(live.host.cancel).toBeUndefined();

      rerender(card({ ...tool, toolCall: { ...tool.toolCall!, status: 'error', result: 'fixture failed', isError: true } }));
      expect(seen.mock.lastCall?.[0]).toMatchObject({
        isLive: false,
        toolCall: { status: 'error', result: 'fixture failed', isError: true },
      });
      await expect(seen.mock.lastCall![0].host.sendMessage('next')).resolves.toEqual({ queuedPromptId: 'local-widget-prompt' });
      expect(invoke).toHaveBeenCalledWith('ai:queueExtensionWidgetMessage', sessionId, {
        rawReference: { messageId: 123, ordinal: 1 }, extensionId, workspacePath: '/fixture',
      }, 'next');
    } finally {
      rtl.act(() => clearTranscriptToolWidgets(source));
      vi.unstubAllGlobals();
    }
  });

  it('uses the ordinary card when the extension adapter itself throws', async () => {
    const { TranscriptToolCard } = await import('../TranscriptToolCard');
    const crash = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setTranscriptToolWidgets(source, { [name]: () => { throw new Error('adapter failed'); } });
    try {
      render(<Wrapper><TranscriptToolCard
        toolMsg={makeToolMessage(name, {}, 'adapter fallback result')}
        toolIndex={0}
        depth={0}
        isExpanded
        superseded={false}
        shared={{ sessionId: 'fixture', onToggleTool: () => {} }}
      /></Wrapper>);
      expect((await screen.findByText('adapter fallback result')).textContent).toBe('adapter fallback result');
    } finally {
      rtl.act(() => clearTranscriptToolWidgets(source));
      crash.mockRestore();
    }
  });
});

describe('saved Gemini tool widgets', () => {
  async function renderCard(name: string, text: string, args: Record<string, unknown> = {}) {
    const { TranscriptToolCard } = await import('../TranscriptToolCard');
    const message = makeToolMessage(name, args, { success: true, status: 'completed', output: text, result: [text] });
    return render(<Wrapper><TranscriptToolCard toolMsg={message} toolIndex={0} depth={0}
      isExpanded={false} superseded={false} shared={{ sessionId: 'gemini', provider: 'antigravity-gemini-agent', onToggleTool: () => {} }} /></Wrapper>);
  }

  it('renders the tag and phase from an already-projected Gemini ACP card', async () => {
    const text = JSON.stringify({ summary: 'Updated', before: { name: null, tags: [], phase: null },
      after: { name: 'Test question', tags: ['interactive-ui'], phase: 'planning' } });
    await renderCard('Run mcp_nimbalyst_call_tool', text, { name: 'update_session_meta', arguments_json: '{}' });
    expect(screen.getByText('#interactive-ui')).toBeDefined();
    expect(screen.getByText(/^planning$/i)).toBeDefined();
    expect(screen.queryByText(/"success":true/)).toBeNull();
  });

  it('links the session returned by a host list call', async () => {
    const id = 'fedcba98-7654-4321-9876-fedcba987654';
    const { container } = await renderCard('mcp__nimbalyst-host__list_spawned_sessions', JSON.stringify({ sessions: [{ id }] }));
    expect(container.querySelector(`[data-session-id="${id}"]`)).toBeTruthy();
  });

  it('renders a tracker item from the list result', async () => {
    await renderCard('Run mcp_nimbalyst-trackers_tracker_list', JSON.stringify({ summary: 'Listed items',
      structured: { action: 'listed', filters: {}, count: 1, items: [{ id: 'issue-1', type: 'bug', title: 'Metadata card' }] },
    }));
    expect(screen.getByText('Metadata card')).toBeDefined();
  });
});

describe('UpdateSessionMetaWidget', () => {
  let UpdateSessionMetaWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/UpdateSessionMetaWidget');
    UpdateSessionMetaWidget = mod.UpdateSessionMetaWidget;
  });

  it('renders structured result with name, phase, and tags', () => {
    const result: StructuredSessionMetaResult = {
      summary: 'Set name, added tags, set phase',
      before: { name: null, tags: [], phase: null },
      after: { name: 'Dark mode implementation', tags: ['feature', 'ui'], phase: 'implementing' },
    };
    const message = makeToolMessage(
      'update_session_meta',
      { name: 'Dark mode implementation', add: ['feature', 'ui'], phase: 'implementing' },
      JSON.stringify(result)
    );
    const { container } = render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-full"
        />
      </Wrapper>
    );
    // Header
    expect(screen.getByText('Session Meta')).toBeDefined();
    // Name with "set" badge
    expect(screen.getByText('Dark mode implementation')).toBeDefined();
    expect(screen.getByText('set')).toBeDefined();
    // Phase badge
    expect(screen.getByText('implementing')).toBeDefined();
    // Tags with added prefix
    expect(screen.getByText(/feature/)).toBeDefined();
    expect(screen.getByText(/ui/)).toBeDefined();
    // Should NOT render raw JSON
    expect(container.textContent).not.toContain('"before"');
    expect(container.textContent).not.toContain('"after"');
  });

  it('renders phase transition with arrow', () => {
    const result: StructuredSessionMetaResult = {
      summary: 'Updated phase',
      before: { name: 'My session', tags: ['feature'], phase: 'planning' },
      after: { name: 'My session', tags: ['feature'], phase: 'implementing' },
    };
    const message = makeToolMessage(
      'update_session_meta',
      { phase: 'implementing' },
      JSON.stringify(result)
    );
    const { container } = render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-phase"
        />
      </Wrapper>
    );
    // Both phases should appear
    expect(screen.getByText('planning')).toBeDefined();
    expect(screen.getByText('implementing')).toBeDefined();
    // Arrow between them
    expect(container.textContent).toContain('\u2192');
  });

  it('renders tag additions and removals', () => {
    const result: StructuredSessionMetaResult = {
      summary: 'Updated tags',
      before: { name: 'My session', tags: ['uncommitted', 'feature'], phase: 'implementing' },
      after: { name: 'My session', tags: ['committed', 'feature'], phase: 'implementing' },
    };
    const message = makeToolMessage(
      'mcp__nimbalyst-session-naming__update_session_meta',
      { add: ['committed'], remove: ['uncommitted'] },
      JSON.stringify(result)
    );
    render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-tags"
        />
      </Wrapper>
    );
    // Kept tag
    expect(screen.getByText('#feature')).toBeDefined();
    // Added tag (with + prefix)
    expect(screen.getByText('#committed')).toBeDefined();
    // Removed tag (with - prefix and strikethrough)
    expect(screen.getByText('#uncommitted')).toBeDefined();
  });

  it('renders "already set" note when name was already set', () => {
    const result: StructuredSessionMetaResult = {
      summary: 'Name already set',
      before: { name: 'Existing name', tags: [], phase: null },
      after: { name: 'Existing name', tags: [], phase: null },
    };
    const message = makeToolMessage(
      'update_session_meta',
      { name: 'New name attempt' },
      JSON.stringify(result)
    );
    render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-name-skip"
        />
      </Wrapper>
    );
    expect(screen.getByText('Existing name')).toBeDefined();
    expect(screen.getByText('(already set)')).toBeDefined();
  });

  it('renders compact card when result is still pending (no result)', () => {
    const message = makeToolMessage(
      'update_session_meta',
      { name: 'New session', add: ['feature'], phase: 'planning' },
      undefined
    );
    render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-pending"
        />
      </Wrapper>
    );
    expect(screen.getByText('Session Meta')).toBeDefined();
    expect(screen.getByText('New session')).toBeDefined();
  });

  it('renders fallback text for old-format (non-JSON) results', () => {
    const message = makeToolMessage(
      'update_session_meta',
      { name: 'Old format' },
      'Session named: Old format'
    );
    render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-fallback"
        />
      </Wrapper>
    );
    expect(screen.getByText('Session Meta')).toBeDefined();
    expect(screen.getByText('Session named: Old format')).toBeDefined();
  });

  it('returns null when no tool call', () => {
    const message = makeMessage({ type: 'tool_call' });
    const { container } = render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-no-tool"
        />
      </Wrapper>
    );
    expect(container.innerHTML).toBe('');
  });

  it('renders "No metadata set" for empty result', () => {
    const result: StructuredSessionMetaResult = {
      summary: 'No changes',
      before: { name: null, tags: [], phase: null },
      after: { name: null, tags: [], phase: null },
    };
    const message = makeToolMessage(
      'update_session_meta',
      {},
      JSON.stringify(result)
    );
    render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-empty"
        />
      </Wrapper>
    );
    expect(screen.getByText('No metadata set')).toBeDefined();
  });

  it('renders structured result when tool.result is already a parsed object (canonical transcript path)', () => {
    // When loading Claude Code sessions from the canonical transcript,
    // parseToolResult() parses the stored JSON string back into an object.
    // The widget must handle this shape directly (not just JSON strings or MCP arrays).
    const result = {
      summary: 'Set name: "Bug fix"\nAdded tags: #bug-fix\nSet phase: implementing',
      before: { name: null, tags: [] as string[], phase: null },
      after: { name: 'Bug fix', tags: ['bug-fix'], phase: 'implementing' },
    };
    const message = makeToolMessage(
      'mcp__nimbalyst-session-naming__update_session_meta',
      { name: 'Bug fix', add: ['bug-fix'], phase: 'implementing' },
      result // Pass the object directly, not JSON.stringify
    );
    const { container } = render(
      <Wrapper>
        <UpdateSessionMetaWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="meta-parsed-object"
        />
      </Wrapper>
    );
    expect(screen.getByText('Bug fix')).toBeDefined();
    expect(screen.getByText('#bug-fix')).toBeDefined();
    expect(screen.getByText('implementing')).toBeDefined();
    // Should show the "set" badge since name changed from null
    expect(container.textContent).toContain('set');
  });
});

describe('TrackerToolWidget', () => {
  let TrackerToolWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/TrackerToolWidget');
    TrackerToolWidget = mod.TrackerToolWidget;
  });

  it('normalizes legacy string tag values before rendering tracker_update diffs', () => {
    const result = {
      structured: {
        action: 'updated',
        id: 'bug_123',
        type: 'bug',
        typeTags: ['bug'],
        title: 'Fix transcript widget crash',
        changes: {
          tags: {
            from: 'alpha, beta',
            to: ['beta', 'gamma'],
          },
        },
      },
      summary: 'Updated tracker item',
    };

    render(
      <Wrapper>
        <TrackerToolWidget
          message={makeToolMessage('tracker_update', { id: 'bug_123' }, JSON.stringify(result))}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="tracker-tag-normalization"
        />
      </Wrapper>
    );

    expect(screen.getByText('Tracker Updated')).toBeDefined();
    expect(screen.getByText('#alpha')).toBeDefined();
    expect(screen.getByText('#beta')).toBeDefined();
    expect(screen.getByText('#gamma')).toBeDefined();
  });
});

describe('EditorScreenshotWidget', () => {
  let EditorScreenshotWidget: React.FC<CustomToolWidgetProps>;

  beforeEach(async () => {
    const mod = await import('../CustomToolWidgets/EditorScreenshotWidget');
    EditorScreenshotWidget = mod.EditorScreenshotWidget;
  });

  it('renders inline image when result is the canonical JSON-stringified MCP image array', () => {
    // Canonical transcript stores MCP content arrays as JSON strings on tool_call.result.
    // The widget must parse the string back into an array to extract image data.
    const mcpContent = [
      {
        type: 'image',
        source: {
          type: 'base64',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
          media_type: 'image/png',
        },
      },
    ];
    const message = makeToolMessage(
      'mcp__nimbalyst-mcp__capture_editor_screenshot',
      { file_path: '/tmp/feedback-intake-dialog.mockup.html' },
      mcpContent,
    );
    const { container } = render(
      <Wrapper>
        <EditorScreenshotWidget
          message={message}
          isExpanded={false}
          onToggle={() => {}}
          sessionId="screenshot-inline"
        />
      </Wrapper>
    );
    expect(screen.getByText('feedback-intake-dialog.mockup.html')).toBeDefined();
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toContain('data:image/png;base64,');

    // The lightbox must portal out of the transcript, otherwise a transformed
    // transcript ancestor confines the fixed overlay to the transcript pane.
    fireEvent.click(screen.getByTitle('Click to enlarge'));
    const dialog = screen.getByRole('dialog', { name: 'Image preview' });
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.parentElement).toBe(document.body);
  });
});

describe('VisualDisplayWidget', () => {
  it('enlarges an image from outside the workspace using the bytes the thumbnail loaded', async () => {
    const { VisualDisplayWidget } = await import('../CustomToolWidgets/VisualDisplayWidget');
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    // nim-asset:// only serves workspace roots, so a /tmp path must not be
    // handed to the lightbox as a URL; readFile can reach it.
    const readFile = vi.fn(async () => ({ success: true, content: pixel }));
    const message = makeToolMessage(
      'mcp__nimbalyst__display_to_user',
      { items: [
        { description: 'Mockup A', image: { path: '/tmp/arch-mock/a.png' } },
        { description: 'Mockup B', image: { path: '/tmp/arch-mock/b.png' } },
      ] },
      'ok',
    );
    render(
      <Wrapper>
        <VisualDisplayWidget message={message} isExpanded={false} onToggle={() => {}} sessionId="visual-lightbox" readFile={readFile} />
      </Wrapper>
    );

    fireEvent.click(await screen.findByAltText('Mockup B'));
    const enlarged = await screen.findByTestId('zoomable-image');
    await waitFor(() => expect(enlarged.getAttribute('src')).toBe(`data:image/png;base64,${pixel}`));
    expect(readFile).toHaveBeenCalledWith('/tmp/arch-mock/b.png');
  });

  it('holds a remounted image row at its loaded height until the image is back', async () => {
    // The virtual list unmounts rows that leave its buffer. A remount that
    // shrank to the "Loading..." box made the list move the reader back to
    // the image, so they could not reach the bottom.
    const { VisualDisplayWidget } = await import('../CustomToolWidgets/VisualDisplayWidget');
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    let readCount = 0;
    const readFile = vi.fn(() => (++readCount === 1
      ? Promise.resolve({ success: true, content: pixel })
      : new Promise<{ success: boolean; content?: string }>(() => {})));
    const message = makeToolMessage(
      'mcp__nimbalyst__display_to_user',
      { items: [{ description: 'Remount shot', image: { path: '/tmp/remount-height/shot.png' } }] },
      'ok',
    );
    const widget = (
      <Wrapper>
        <VisualDisplayWidget message={message} isExpanded={false} onToggle={() => {}} sessionId="visual-remount" readFile={readFile} />
      </Wrapper>
    );
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 352 } as DOMRect);
    try {
      const first = render(widget);
      fireEvent.load(await screen.findByAltText('Remount shot'));
      first.unmount();

      const second = render(widget);
      screen.getByText('Loading...');
      const row = second.container.querySelector('.visual-display-image') as HTMLElement;
      expect(row.style.minHeight).toBe('352px');
    } finally {
      rect.mockRestore();
    }
  });
});
