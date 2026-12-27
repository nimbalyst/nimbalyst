// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const provider = {
    resolveAskUserQuestion: vi.fn(() => true),
    rejectAskUserQuestion: vi.fn(),
    resolveExitPlanModeConfirmation: vi.fn(),
    resolveToolPermission: vi.fn(),
  };

  return {
    provider,
    deliverCodex: vi.fn(async () => ({ success: true, delivery: 'queued' })),
    getProvider: vi.fn(),
    getSession: vi.fn(),
    createMessage: vi.fn(),
    ipcListenerCount: vi.fn((_channel: string) => 0),
    ipcEmit: vi.fn(),
    onPromptResolved: vi.fn(),
    getDatabase: vi.fn(() => null),
    createWorktreeStore: vi.fn(),
    updateMetadata: vi.fn(async () => {}),
    windowSend: vi.fn(),
  };
});

vi.mock('../PromptAnswerReservation', () => ({ reservePromptAnswer: () => true }));

vi.mock('../codexQuestionDelivery', () => ({ deliverCodexQuestionAnswer: mocks.deliverCodex }));

vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  ipcMain: {
    listenerCount: mocks.ipcListenerCount,
    emit: mocks.ipcEmit,
  },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mocks.windowSend } }],
  },
}));

vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ProviderFactory: {
    getProvider: mocks.getProvider,
  },
  isAskUserQuestionProvider: (candidate: unknown) =>
    !!candidate &&
    typeof (candidate as { resolveAskUserQuestion?: unknown }).resolveAskUserQuestion === 'function',
  isExitPlanModeProvider: (candidate: unknown) =>
    !!candidate &&
    typeof (candidate as { resolveExitPlanModeConfirmation?: unknown }).resolveExitPlanModeConfirmation === 'function',
  isToolPermissionProvider: (candidate: unknown) =>
    !!candidate &&
    typeof (candidate as { resolveToolPermission?: unknown }).resolveToolPermission === 'function',
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    get: mocks.getSession,
    updateMetadata: mocks.updateMetadata,
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: {
    create: mocks.createMessage,
  },
}));

vi.mock('../../../utils/logger', () => ({
  logger: {
    ai: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  },
}));

vi.mock('../../../tray/TrayManager', () => ({
  TrayManager: {
    getInstance: () => ({
      onPromptResolved: mocks.onPromptResolved,
    }),
  },
}));

vi.mock('../../../mcp/tools/interactiveToolHandlers', () => ({
  getRequestUserInputResponseChannel: (sessionId: string, promptId: string) =>
    `request-user-input-response:${sessionId || 'unknown'}:${promptId}`,
  getRequestUserInputFallbackResponseChannel: (sessionId: string) =>
    `request-user-input-response:${sessionId || 'unknown'}:__fallback__`,
  getToolPermissionResponseChannel: (sessionId: string, requestId: string) =>
    `tool-permission-response:${sessionId || 'unknown'}:${requestId}`,
}));

vi.mock('../../gitEnv', () => ({
  getGitSubprocessEnv: vi.fn(() => ({})),
}));

vi.mock('../../../window/WindowManager', () => ({
  findWindowByWorkspace: vi.fn(),
}));

vi.mock('../../../database/initialize', () => ({
  getDatabase: mocks.getDatabase,
}));

vi.mock('../../WorktreeStore', () => ({
  createWorktreeStore: mocks.createWorktreeStore,
}));

import { initMobileSessionControlHandler, resolveExactVoicePromptResponse, resolveGitCommitWorkspacePath, resolveVoicePromptResponse } from '../MobileSessionControlHandler';

describe('MobileSessionControlHandler', () => {
  it('does not claim acceptance when neither persistence nor a provider or waiter accepts it', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(null);
    mocks.createMessage.mockRejectedValue(new Error('disk unavailable'));
    const result = await resolveExactVoicePromptResponse('session-1', { promptType: 'ask_user_question', promptId: 'missing', response: { answers: { Scope: 'A' } } });
    expect(result.success).toBe(false);
    expect(mocks.onPromptResolved).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.provider.resolveAskUserQuestion.mockReturnValue(true);
    mocks.ipcListenerCount.mockReturnValue(0);
    mocks.getSession.mockResolvedValue({ provider: 'openai-codex' });
    mocks.createMessage.mockResolvedValue(undefined);
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'openai-codex' && sessionId === 'session-1' ? mocks.provider : null,
    );
  });

  it('routes Codex answers through turn-owned delivery instead of provider or IPC listener guesses', async () => {
    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question', promptId: 'nimtc|exec-q|100|1',
      response: { answers: { Scope: 'Everything' }, cancelled: false },
    });
    await vi.waitFor(() => expect(mocks.deliverCodex).toHaveBeenCalledWith('session-1', 'nimtc|exec-q|100|1', {
      answers: { Scope: 'Everything' }, cancelled: false, respondedBy: 'mobile',
    }));
    expect(mocks.provider.resolveAskUserQuestion).not.toHaveBeenCalled();
    expect(mocks.ipcEmit).not.toHaveBeenCalled();
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('uses a native worktree path for mobile commit execution', () => {
    expect(resolveGitCommitWorkspacePath({
      workspacePath: 'D:/project',
      worktreeId: 'wt-1',
      worktreePath: 'D:/project_worktrees/task',
    })).toBe('D:/project_worktrees/task');
  });

  it('fails closed when a native worktree session has no worktree path', () => {
    expect(resolveGitCommitWorkspacePath({
      workspacePath: 'D:/project',
      worktreeId: 'wt-1',
    })).toBeNull();
  });

  it('fails closed when a worktree path lacks a native worktree identity', () => {
    expect(resolveGitCommitWorkspacePath({
      workspacePath: 'D:/project',
      worktreePath: 'D:/project_worktrees/task',
    })).toBeNull();
  });

  it('uses the session provider and always persists the mobile response', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveAskUserQuestion).toHaveBeenCalledWith(
      'call_question_123',
      { Scope: 'Everything' },
      'session-1',
      'mobile',
    );
    expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      source: 'claude-code',
      direction: 'output',
      content: expect.any(String),
    }));
    expect(JSON.parse(mocks.createMessage.mock.calls[0][0].content)).toMatchObject({
      type: 'ask_user_question_response',
      questionId: 'call_question_123',
      answers: { Scope: 'Everything' },
      cancelled: false,
      respondedBy: 'mobile',
    });
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('wakes the MCP waiter even when the provider consumes the response', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.ipcListenerCount.mockImplementation((channel: string) =>
      channel === 'ask-user-question-response:session-1:call_question_123' ? 1 : 0,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.ipcEmit).toHaveBeenCalledWith(
        'ask-user-question-response:session-1:call_question_123',
        {},
        expect.objectContaining({
          answers: { Scope: 'Everything' },
          respondedBy: 'mobile',
          sessionId: 'session-1',
        }),
      );
    });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
  });

  it('persists the response when no in-process provider is available', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.getProvider.mockReturnValue(null);

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    expect(mocks.provider.resolveAskUserQuestion).not.toHaveBeenCalled();
    expect(JSON.parse(mocks.createMessage.mock.calls[0][0].content)).toMatchObject({
      questionId: 'call_question_123',
      answers: { Scope: 'Everything' },
      respondedBy: 'mobile',
    });
  });

  it('routes exit_plan_mode through the real provider capability', async () => {
    // ClaudeCodeProvider is currently the only production provider that
    // advertises ExitPlanMode confirmation support.
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'claude-code' && sessionId === 'session-1' ? mocks.provider : null,
    );
    resolveVoicePromptResponse('session-1', {
      promptType: 'exit_plan_mode',
      promptId: 'call_plan_123',
      response: {
        approved: true,
        feedback: 'lgtm',
        startNewSession: true,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.provider.resolveExitPlanModeConfirmation).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveExitPlanModeConfirmation).toHaveBeenCalledWith(
      'call_plan_123',
      { approved: true, clearContext: true, feedback: 'lgtm' },
      'session-1',
      'mobile',
    );
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('persists before waking provider and IPC consumers', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.ipcListenerCount.mockImplementation((channel: string) =>
      channel === 'ask-user-question-response:session-1:call_ordered' ? 1 : 0,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_ordered',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.ipcEmit).toHaveBeenCalledTimes(1);
    });

    expect(mocks.createMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.provider.resolveAskUserQuestion.mock.invocationCallOrder[0]);
    expect(mocks.createMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.ipcEmit.mock.invocationCallOrder[0]);
  });

  it('continues notification cleanup when an IPC listener throws', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    mocks.ipcListenerCount.mockReturnValue(1);
    mocks.ipcEmit.mockImplementationOnce(() => {
      throw new Error('stale listener');
    });

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_throwing_listener',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
    });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.provider.resolveAskUserQuestion).toHaveBeenCalledTimes(1);
  });

  it('resolves tool_permission against the session provider (not hardcoded claude-code)', async () => {
    resolveVoicePromptResponse('session-1', {
      promptType: 'tool_permission',
      promptId: 'call_perm_123',
      response: {
        decision: 'allow',
        scope: 'once',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.provider.resolveToolPermission).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('openai-codex', 'session-1');
    expect(mocks.getProvider).not.toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveToolPermission).toHaveBeenCalledWith(
      'call_perm_123',
      { decision: 'allow', scope: 'once' },
      'session-1',
      'mobile',
    );
    expect(mocks.onPromptResolved).toHaveBeenCalledWith('session-1');
  });

  it('resolves tool_permission against an opencode provider (provider-agnostic guard)', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'opencode' });
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'opencode' && sessionId === 'session-1' ? mocks.provider : null,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'tool_permission',
      promptId: 'call_perm_oc',
      response: {
        decision: 'allow',
        scope: 'session',
      },
    });

    await vi.waitFor(() => {
      expect(mocks.provider.resolveToolPermission).toHaveBeenCalledTimes(1);
    });

    expect(mocks.getProvider).toHaveBeenCalledWith('opencode', 'session-1');
    expect(mocks.getProvider).not.toHaveBeenCalledWith('claude-code', 'session-1');
    expect(mocks.provider.resolveToolPermission).toHaveBeenCalledWith(
      'call_perm_oc',
      { decision: 'allow', scope: 'session' },
      'session-1',
      'mobile',
    );
  });

  it('recovers ask_user_question on an opencode session via MCP + DB fallback (no in-process resolver)', async () => {
    // OpenCodeProvider extends BaseAgentProvider but does NOT implement
    // resolveAskUserQuestion — so this prompt must still be delivered by the
    // provider-agnostic MCP waiter + durable DB row, keyed to the real provider.
    const opencodeProvider = { resolveToolPermission: vi.fn() };
    mocks.getSession.mockResolvedValue({ provider: 'opencode' });
    mocks.getProvider.mockImplementation((providerType: string, sessionId: string) =>
      providerType === 'opencode' && sessionId === 'session-1' ? opencodeProvider : null,
    );
    mocks.ipcListenerCount.mockImplementation((channel: string) =>
      channel === 'ask-user-question-response:session-1:call_question_oc' ? 1 : 0,
    );

    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_oc',
      response: {
        answers: { Scope: 'Everything' },
        cancelled: false,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    // No in-process AskUserQuestion resolver on opencode, so the shared mock's
    // resolver is never touched.
    expect(mocks.provider.resolveAskUserQuestion).not.toHaveBeenCalled();
    // MCP waiter woken independently...
    expect(mocks.ipcEmit).toHaveBeenCalledWith(
      'ask-user-question-response:session-1:call_question_oc',
      {},
      expect.objectContaining({ answers: { Scope: 'Everything' }, respondedBy: 'mobile' }),
    );
    // ...and the durable row is persisted under the real provider.
    expect(mocks.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      source: 'opencode',
    }));
  });

  it('preserves mobile attribution when cancelling a provider question', async () => {
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue(mocks.provider);
    resolveVoicePromptResponse('session-1', {
      promptType: 'ask_user_question',
      promptId: 'call_question_123',
      response: {
        answers: { ignored: 'value' },
        cancelled: true,
      },
    });

    await vi.waitFor(() => {
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    });

    expect(mocks.provider.rejectAskUserQuestion).toHaveBeenCalledWith(
      'call_question_123',
      expect.any(Error),
      'mobile',
    );
    expect(JSON.parse(mocks.createMessage.mock.calls[0][0].content)).toMatchObject({
      type: 'ask_user_question_response',
      answers: {},
      cancelled: true,
      respondedBy: 'mobile',
    });
  });
});

// #1744: Stop from the phone is the same user Stop as the desktop button. It
// used to abort the provider itself and roll the in-flight prompt back to
// pending, so the queue ran on as soon as the aborted turn went idle.
describe('mobile Stop', () => {
  it('goes through the shared Stop path instead of aborting and re-queueing on its own', async () => {
    const abort = vi.fn();
    mocks.getSession.mockResolvedValue({ provider: 'claude-code' });
    mocks.getProvider.mockReturnValue({ abort });
    let receive: ((message: unknown) => void) | undefined;
    const callbacks = {
      cancelSessionTurn: vi.fn(async () => ({ success: true })),
      triggerQueuedPromptProcessing: vi.fn(async () => true),
    };
    initMobileSessionControlHandler(
      { onSessionControlMessage: (fn: (message: unknown) => void) => { receive = fn; return () => {}; } } as never,
      () => null,
      callbacks as never,
    );

    receive!({ type: 'cancel', sessionId: 'session-1' });
    await vi.waitFor(() => expect(callbacks.cancelSessionTurn).toHaveBeenCalledWith('session-1'));
    expect(abort).not.toHaveBeenCalled();
  });
});

describe('mobile pin and archive', () => {
  let receive: (message: unknown) => void;
  let sessionCount = 2;
  const updatePinned = vi.fn(async () => {});

  beforeEach(() => {
    mocks.updateMetadata.mockClear();
    mocks.windowSend.mockClear();
    updatePinned.mockClear();
    mocks.getSession.mockResolvedValue({});
    sessionCount = 2;
    mocks.getDatabase.mockReturnValue({} as never);
    mocks.createWorktreeStore.mockReturnValue({ updatePinned, getGroupHeader: async () => ({ sessionId: 'header', sessionCount }) });
    initMobileSessionControlHandler(
      { onSessionControlMessage: (fn: (message: unknown) => void) => { receive = fn; return () => {}; } } as never,
      () => null,
      {} as never,
    );
  });

  // `sessions:session-updated` is the channel the session list listens on.
  it.each([
    ['pin', { isPinned: true }],
    ['pin', { isPinned: false }],
    ['archive', { isArchived: true }],
  ])('stores a phone %s %o and tells the session list', async (type, payload) => {
    receive({ type, sessionId: 'session-1', payload });
    await vi.waitFor(() => expect(mocks.windowSend).toHaveBeenCalledWith('sessions:session-updated', 'session-1', payload));
    expect(mocks.updateMetadata).toHaveBeenCalledWith('session-1', payload);
    expect(updatePinned).not.toHaveBeenCalled();
  });

  it('pins the worktree record too when the session heads a worktree group', async () => {
    mocks.getSession.mockResolvedValue({ worktreeId: 'wt-1' });
    receive({ type: 'pin', sessionId: 'header', payload: { isPinned: true } });
    await vi.waitFor(() => expect(mocks.updateMetadata).toHaveBeenCalledWith('header', { isPinned: true }));
    expect(updatePinned).toHaveBeenCalledWith('wt-1', true);
    expect(mocks.windowSend).toHaveBeenCalledWith('worktree:pinned-updated', { worktreeId: 'wt-1', isPinned: true });
  });

  it.each([['a later session of the group', 'later', 2], ['the only session', 'header', 1]])(
    'leaves the worktree record alone for %s', async (_name, sessionId, count) => {
      sessionCount = count;
      mocks.getSession.mockResolvedValue({ worktreeId: 'wt-1' });
      receive({ type: 'pin', sessionId, payload: { isPinned: true } });
      await vi.waitFor(() => expect(mocks.updateMetadata).toHaveBeenCalledWith(sessionId, { isPinned: true }));
      expect(updatePinned).not.toHaveBeenCalled();
    });

  it('ignores a pin without a value', async () => {
    receive({ type: 'pin', sessionId: 'session-1', payload: {} });
    receive({ type: 'pin', sessionId: 'session-2', payload: { isPinned: true } });
    await vi.waitFor(() => expect(mocks.updateMetadata).toHaveBeenCalledWith('session-2', { isPinned: true }));
    expect(mocks.updateMetadata).toHaveBeenCalledTimes(1);
  });
});
