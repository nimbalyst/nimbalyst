// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { getInteractiveWidgetHost } from '@nimbalyst/runtime/store/atoms/interactiveWidgetHost';
import { sessionHasPendingInteractivePromptAtom, sessionProcessingAtom, sessionRegistryAtom, sessionStoreAtom } from '../../../store/atoms/sessions';
import { SessionTranscript } from '../SessionTranscript';

// Keep the real widget host and its Jotai subscriptions, without mounting the editor.
vi.mock('@nimbalyst/runtime/ui/AgentTranscript/components/AgentTranscriptPanel', () => ({ AgentTranscriptPanel: () => null }));
vi.mock('../SessionAIInput', () => ({ SessionAIInput: () => null }));
vi.mock('../RemoteSessionTranscript', () => ({ RemoteSessionTranscript: () => null }));
vi.mock('../ClaudeCliTerminalStrip', () => ({ ClaudeCliTerminalStrip: () => null }));
vi.mock('../TranscriptEmbeddedFileCard', () => ({ TranscriptEmbeddedFileCard: () => null }));
vi.mock('../../AIChat/FileGutter', () => ({ FileGutter: () => null }));
vi.mock('../../AIChat/PendingReviewBanner', () => ({ PendingReviewBanner: () => null }));
vi.mock('../../AIChat/WakeupBanner', () => ({ WakeupBanner: () => null }));
vi.mock('../../AIChat/McpLockdownBanner', () => ({ McpLockdownBanner: () => null }));
vi.mock('../SlashCommandSuggestions', () => ({ SlashCommandSuggestions: () => null }));
vi.mock('../../../tips/InlineTipDisplay', () => ({ InlineTipDisplay: () => null }));
vi.mock('../../CustomEditors/registry', () => ({ customEditorRegistry: { get: vi.fn() } }));
vi.mock('../../FeedbackRequest/createFeedbackComposeHost', () => ({ createFeedbackComposeHost: vi.fn() }));
vi.mock('../../FeedbackRequest/askFeedbackDestination', () => ({ askFeedbackDestination: vi.fn() }));
vi.mock('../../FeedbackRequest/lazyFeedbackOptionPreview', () => ({ renderComposeArtifactPreview: vi.fn() }));
vi.mock('../../FeedbackRequest/composeArtifactPopover', () => ({ renderComposeArtifactPopover: vi.fn() }));
vi.mock('../../../contexts/DialogContext', () => ({ useDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('../../../store/listeners/fileStateListeners', () => ({
  registerSessionWorkspace: vi.fn(), loadInitialSessionFileState: vi.fn().mockResolvedValue(undefined),
}));

let sessionId: string;
let sequence = 0;
let invoke: ReturnType<typeof vi.fn>;

async function mountTranscript() {
  await act(async () => {
    render(<Provider store={store}><SessionTranscript sessionId={sessionId} workspacePath="/form-test" mode="agent" /></Provider>);
  });
}

beforeEach(() => {
  sessionId = `form-${++sequence}`;
  store.set(sessionRegistryAtom, new Map());
  store.set(sessionProcessingAtom(sessionId), true);
  store.set(sessionStoreAtom(sessionId), {
    id: sessionId, workspacePath: '/form-test', provider: 'openai-codex', messages: [],
    metadata: { sessionStatus: 'running' }, createdBySessionId: 'manager',
  } as any);
  invoke = vi.fn(async (channel: string) => {
    if (channel === 'ai:getSession') return store.get(sessionStoreAtom(sessionId));
    return [];
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    ai: { setTranscriptHeld: vi.fn() },
    invoke, on: vi.fn(() => () => {}), extensionDevTools: { getProcessInfo: vi.fn().mockResolvedValue({ startTime: 1 }) },
  } });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('SessionTranscript form responses before the transcript catches up', () => {
  it.each(['submit', 'cancel', 'already closed', 'refused'])('keeps the right badge after %s and remount', async action => {
    const promptId = 'nimtc|item_0|1000|0';
    const badge = sessionHasPendingInteractivePromptAtom(sessionId);
    store.set(sessionStoreAtom(sessionId), {
      ...store.get(sessionStoreAtom(sessionId)),
      messages: [{ type: 'tool_call', toolCall: { toolName: 'mcp__nimbalyst__PromptForUserInput', providerToolCallId: promptId } }],
    } as any);
    await mountTranscript();
    const host = getInteractiveWidgetHost(sessionId)!;
    expect(store.get(badge)).toBe(true);
    const refused = action === 'refused';
    const cancel = action === 'cancel';
    invoke.mockImplementation(async (channel: string) => {
      if (channel !== 'messages:respond-to-prompt') return [];
      if (!refused) store.set(badge, false);
      return { success: !refused && action !== 'already closed', alreadyAnswered: action === 'already closed' };
    });
    await act(async () => {
      const response = cancel ? host.requestUserInputCancel(promptId) : host.requestUserInputSubmit(promptId, {});
      if (refused) await expect(response).rejects.toThrow();
      else await response;
    });
    expect(invoke).toHaveBeenCalledWith('messages:respond-to-prompt', expect.objectContaining({
      sessionId, promptId, response: { answers: {}, cancelled: cancel },
    }));
    expect(store.get(badge)).toBe(refused);
    cleanup();
    await mountTranscript();
    expect(store.get(sessionStoreAtom(sessionId))?.messages).toHaveLength(1);
    expect(store.get(badge)).toBe(refused);
  });
});
