// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Channel-set gate for the AIService IPC extraction.
 *
 * `setupIpcHandlers()` was a single 2,518-line method registering 52 channels;
 * it is now nine `ipc/register*Handlers.ts` modules. Moving 400-line blocks of
 * handlers between files is exactly the edit where a dropped, renamed, or
 * double-registered channel survives review — the diff is a move, so nothing
 * looks wrong. This runs each registrar against a stub context and asserts the
 * channels it registers, so all three mistakes fail here rather than at a
 * user's keystroke.
 *
 * The 52 below is the set AIService registered before the refactor started.
 */

// vi.mock factories are hoisted above module-level consts, so the collector
// array has to be hoisted with them.
const { registered, handlers, pushChange, getProvider } = vi.hoisted(() => ({
  registered: [] as string[], handlers: new Map<string, (...args: any[]) => any>(),
  pushChange: vi.fn(), getProvider: vi.fn(),
}));
vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({}) },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));

// Only `safeHandle` is recorded — all 52 AI channels are invoke-style. `safeOn`
// and friends are stubbed because unrelated services (NavigationHistoryService
// via WindowManager) construct singletons at module load and register through
// this module; recording those would pollute the list.
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => any) => {
    registered.push(channel);
    handlers.set(channel, handler);
  },
  safeOn: () => {},
  safeOnce: () => {},
  removeHandler: () => {},
  removeAllListeners: () => {},
  isHandlerRegistered: () => false,
}));

// Import-cost trims. Registration only stores closures, so none of these are
// reached; loading them for real costs seconds (the provider tree, node-pty,
// and WindowManager's own module-load singletons).
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  AIProvider: class {},
  OpenAICodexProvider: { normalizeModelSelection: (id: string) => id },
  ModelRegistry: {},
  ProviderFactory: { getProvider },
  SessionManager: class {},
  isAskUserQuestionProvider: () => false,
}));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  store: Record<string, unknown>;
  constructor(options: { defaults?: Record<string, unknown> } = {}) { this.store = options.defaults ?? {}; }
  get(key: string, fallback?: unknown) { return this.store[key] ?? fallback; }
  set(key: string, value: unknown) { this.store[key] = value; }
  onDidChange() { return () => {}; }
  onDidAnyChange() { return () => {}; }
} }));
vi.mock('../../../window/WindowManager', () => ({ getWindowId: () => 1, findWindowByWorkspace: vi.fn() }));
vi.mock('../../TerminalSessionManager', () => ({ getTerminalSessionManager: () => undefined }));
vi.mock('../../../mcp/tools/backendToolHandler', () => ({ handleBackendTool: () => undefined }));
vi.mock('../../SyncManager', () => ({ getSyncProvider: () => ({ pushChange }) }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => ({ provider: 'claude-code' })), updateMetadata: vi.fn() },
}));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));

import { registerInitHandlers } from '../ipc/registerInitHandlers';
import { registerSessionHandlers } from '../ipc/registerSessionHandlers';
import { registerQueuedPromptHandlers } from '../ipc/registerQueuedPromptHandlers';
import { registerInteractivePromptHandlers } from '../ipc/registerInteractivePromptHandlers';
import { registerTurnControlHandlers } from '../ipc/registerTurnControlHandlers';
import { registerSettingsHandlers } from '../ipc/registerSettingsHandlers';
import { registerModelHandlers } from '../ipc/registerModelHandlers';
import { registerProjectSettingsHandlers } from '../ipc/registerProjectSettingsHandlers';
import { registerExtensionChatHandlers } from '../ipc/registerExtensionChatHandlers';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { windowStates } from '../../../window/windowState';
import type { AIServiceContext } from '../ipc/AIServiceContext';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import * as stores from '../../RepositoryManager';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { steerDelivery, submitWhileBusy } from '../../../../renderer/components/UnifiedAI/busySendRouting';
import { SessionProcessingGuard } from '../queuedPromptDispatcher';
import { AIService } from '../AIService';
import { logger } from '../../../utils/logger';
import { resetPushOutcomeWarnings } from '@nimbalyst/runtime/sync/pushOutcome';

/**
 * A context whose every member throws when called. Registration must only
 * store handler closures, never invoke the service — if a registrar reaches
 * into `ctx` at registration time, that is a behavior change from the inlined
 * version and this fails loudly.
 */
const stubContext = new Proxy({} as AIServiceContext, {
  get: (_target, prop) => () => {
    throw new Error(`ctx.${String(prop)} must not be called during registration`);
  },
});

const EXPECTED_CHANNELS: Record<string, string[]> = {
  registerInitHandlers: [
    'ai:hasApiKey',
    'ai:initialize',
  ],
  registerSessionHandlers: [
    'ai:remoteWorkspaceContext',
    'ai:remoteHosts',
    'ai:localDeviceName',
    'ai:createRemoteSession',
    'ai:loadRemoteDraft',
    'ai:saveRemoteDraft',
    'ai:watchRemoteSession',
    'ai:unwatchRemoteSession',
    'ai:queueRemotePrompt',
    'ai:cancelRemoteSession',
    'ai:createSession',
    'ai:recordPendingSubmission',
    'ai:sendMessage',
    'ai:getSessions',
    'ai:getSessionList',
    'ai:loadSession',
    'ai:clearSession',
    'ai:updateSessionMessages',
    'ai:updateSessionMetadata',
    'ai:saveDraftInput',
    'ai:cleanupEmptyMessages',
    'ai:deleteSession',
    'ai:advance-diff-baseline',
  ],
  registerQueuedPromptHandlers: [
    'ai:claimQueuedPrompt',
    'ai:completeQueuedPrompt',
    'ai:failQueuedPrompt',
    'ai:listPendingPrompts',
    'ai:createQueuedPrompt',
    'ai:deleteQueuedPrompt',
    'ai:triggerQueueProcessing',
  ],
  registerInteractivePromptHandlers: [
    'ai:exitPlanModeConfirmResponse',
    'claude-code:answer-question',
    'claude-code:cancel-question',
    'claude-code:answer-tool-permission',
    'claude-code:cancel-tool-permission',
  ],
  registerTurnControlHandlers: [
    'ai:cancelRequest',
    'ai:interruptCurrentTurn',
    'ai:steerCurrentTurn',
    'ai:compactSession',
  ],
  registerSettingsHandlers: [
    'agent-readiness:get',
    'agent-readiness:refresh',
    'agent-readiness:claude-sign-in-start',
    'agent-readiness:claude-sign-in-submit-code',
    'agent-readiness:claude-sign-in-cancel',
    'agent-readiness:claude-sign-in-get',
    'agent-readiness:sign-in-event',
    'ai:getHeadlessAgentAvailability',
    'ai:getSettings',
    'ai:saveSettings',
    'ai:testConnection',
  ],
  registerModelHandlers: [
    'ai:getAllModels',
    'ai:clearModelCache',
    'ai:refreshSessionProvider',
    'ai:getAgentWorkflows',
    'ai:getSlashCommands',
    'ai:getModels',
    'mcp:applyDiff:result',
  ],
  registerProjectSettingsHandlers: [
    'ai:getProjectSettings',
    'ai:getProjectTrackerAutomation',
    'ai:saveProjectTrackerAutomation',
    'ai:saveProjectSettings',
    'ai:getEffectiveSettings',
    'ai:clearProjectSettings',
  ],
  registerExtensionChatHandlers: [
    'extensions:ai-send-prompt',
    'extensions:ai-call-backend-tool',
    'extensions:ai-list-models',
    'extensions:ai-chat-completion',
    'extensions:ai-chat-completion-stream-start',
    'extensions:ai-chat-completion-stream-abort',
  ],
};

const REGISTRARS: Record<string, (ctx: AIServiceContext) => void> = {
  registerInitHandlers,
  registerSessionHandlers,
  registerQueuedPromptHandlers,
  registerInteractivePromptHandlers,
  registerTurnControlHandlers,
  registerSettingsHandlers,
  registerModelHandlers,
  registerProjectSettingsHandlers,
  registerExtensionChatHandlers,
};

describe('AIService IPC registrars', () => {
  beforeEach(() => {
    registered.length = 0;
  });

  it('starts each extension prompt with the concrete model from that run, including when only the model is set', async () => {
    const createSession = vi.fn(async () => ({ id: 's1' }));
    const catalog = vi.spyOn(ModelRegistry, 'getModelsForProvider')
      .mockResolvedValueOnce([{ id: 'openai-codex:gpt-6-sol', provider: 'openai-codex', name: 'Sol' }])
      .mockResolvedValueOnce([{ id: 'openai-codex:gpt-6.2-sol', provider: 'openai-codex', name: 'Sol' }]);
    windowStates.set(1, { workspacePath: '/ws' } as never);
    try {
      registerExtensionChatHandlers({
        sessionManager: { createSession }, isProviderEnabledForWorkspace: () => true,
        getNormalizedProviderSettings: () => ({}), getApiKeyForProvider: vi.fn(),
        getProviderSetting: vi.fn(), sendMessageHandler: vi.fn(),
      } as unknown as AIServiceContext);
      const send = handlers.get('extensions:ai-send-prompt')!;
      const options = { prompt: 'Check.', workspacePath: '/ws', model: 'openai-codex:gpt-sol' };
      for (const version of ['6', '6.2']) {
        await send({ sender: { isDestroyed: () => false, send: vi.fn() } }, options);
        expect(createSession).toHaveBeenLastCalledWith('openai-codex', undefined, '/ws',
          expect.objectContaining({ model: `gpt-${version}-sol` }), `openai-codex:gpt-${version}-sol`, 'session');
      }
      expect(options.model).toBe('openai-codex:gpt-sol');
    } finally {
      windowStates.delete(1);
      catalog.mockRestore();
    }
  });

  for (const [name, register] of Object.entries(REGISTRARS)) {
    it(`${name} registers exactly its documented channels`, () => {
      register(stubContext);
      expect(registered).toEqual(EXPECTED_CHANNELS[name]);
    });
  }

  it('registers all 71 channels across the modules, with no duplicates', () => {
    for (const register of Object.values(REGISTRARS)) {
      register(stubContext);
    }
    expect(registered).toHaveLength(71);
    expect(new Set(registered).size).toBe(71);
  });
});

// #1978: steering hands a message to the running turn. `delivered: false`
// means nothing was sent and the renderer queues the message instead.
describe('ai:steerCurrentTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerTurnControlHandlers(stubContext);
  });

  const steer = (message = 'also check the tests') => handlers.get('ai:steerCurrentTurn')!({}, 's1', message);

  it('delivers through a provider that declares mid-turn input', async () => {
    const steerCurrentTurn = vi.fn(async () => ({ delivered: true }));
    getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: true }), steerCurrentTurn });

    await expect(steer()).resolves.toEqual({ delivered: true });
    expect(steerCurrentTurn).toHaveBeenCalledWith('s1', 'also check the tests');
  });

  it.each([
    ['same turn', true],
    ['replacement before IPC', false],
    ['replacement during lookup', false],
    ['missing identity', false],
    ['lost acknowledgement', null],
  ] as const)('binds Codex input to the turn observed at submit: %s', async (scenario, delivered) => {
    const manager = getSessionStateManager();
    const start = () => manager.startSession({ sessionId: 's1', workspacePath: '/ws' });
    let observed: string | undefined;
    const unsubscribe = manager.subscribe(event => {
      if (event.sessionId === 's1' && (event.type === 'session:started' || event.type === 'session:streaming')) {
        observed = event.hostTurnId;
      }
    });
    try {
      await start();
      const atSubmit = observed;
      expect(atSubmit).toBeTruthy();
      const draft = 'correction for A';
      const queued: string[] = [];
      const replace = async () => {
        await manager.endSession('s1');
        await start();
        expect(observed).toBeTruthy();
        expect(observed).not.toBe(atSubmit);
      };
      vi.mocked(AISessionsRepository.get).mockImplementationOnce(async () => {
        if (scenario === 'replacement during lookup') await replace();
        else await manager.updateActivity({ sessionId: 's1', status: 'running', isStreaming: true });
        return { provider: 'openai-codex' } as never;
      });
      const steerCurrentTurn = vi.fn(async () => {
        if (scenario === 'lost acknowledgement') throw new Error('transport closed');
        return { delivered: true };
      });
      getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: true }), steerCurrentTurn });
      const sendQueuedNow = vi.fn();
      const onUnconfirmed = vi.fn();
      const onSteered = vi.fn();
      await submitWhileBusy({
        action: 'steer',
        submitting: { current: false },
        steer: async () => {
          if (scenario === 'replacement before IPC') await replace();
          const result = await handlers.get('ai:steerCurrentTurn')!({}, 's1', draft,
            scenario === 'missing identity' ? undefined : atSubmit);
          expect(result).toEqual({ delivered });
          return steerDelivery(result, 'openai-codex');
        },
        queue: async () => { queued.push(draft); return true; },
        sendQueuedNow, onUnconfirmed, onSteered, blocked: vi.fn(),
      });
      expect(queued).toEqual(delivered === false ? [draft] : []);
      expect(sendQueuedNow).not.toHaveBeenCalled();
      expect(onSteered).toHaveBeenCalledTimes(delivered === true ? 1 : 0);
      expect(onUnconfirmed).toHaveBeenCalledTimes(delivered === null ? 1 : 0);
      expect(steerCurrentTurn).toHaveBeenCalledTimes(delivered === false ? 0 : 1);
      if (delivered !== false) {
        expect(observed).toBe(atSubmit);
        expect(steerCurrentTurn).toHaveBeenCalledWith('s1', draft);
      }
    } finally {
      unsubscribe();
      await manager.endSession('s1');
    }
  });

  it('never calls a provider without mid-turn input', async () => {
    const steerCurrentTurn = vi.fn(async () => ({ delivered: true }));
    getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: false }), steerCurrentTurn });

    await expect(steer()).resolves.toEqual({ delivered: false });
    expect(steerCurrentTurn).not.toHaveBeenCalled();
  });

  it('reports not delivered for an empty message, no live provider, or a failed write', async () => {
    const steerCurrentTurn = vi.fn(async () => ({ delivered: true }));
    getProvider.mockReturnValue({ getAgentCapabilities: () => ({ midTurnInput: true }), steerCurrentTurn });
    await expect(steer('   ')).resolves.toEqual({ delivered: false });
    expect(steerCurrentTurn).not.toHaveBeenCalled();

    getProvider.mockReturnValue(null);
    await expect(steer()).resolves.toEqual({ delivered: false });

    getProvider.mockReturnValue({
      getAgentCapabilities: () => ({ midTurnInput: true }),
      steerCurrentTurn: vi.fn(async () => { throw new Error('transport closed'); }),
    });
    await expect(steer()).resolves.toEqual({ delivered: false });
  });
});

describe('AIService metadata publication outcomes', () => {
  beforeEach(() => {
    resetPushOutcomeWarnings();
    vi.clearAllMocks();
    pushChange.mockResolvedValue({ published: false, reason: 'index disconnected' });
  });

  it.each(['read state', 'plan response'])('warns for unpublished %s without failing the local action', async (action) => {
    if (action === 'read state') {
      registerSessionHandlers(stubContext);
      await expect(handlers.get('ai:updateSessionMetadata')!({}, 's1', { metadata: { lastReadAt: 123 } })).resolves.toEqual({ success: true });
    } else {
      getProvider.mockReturnValue({ resolveExitPlanModeConfirmation: vi.fn() });
      registerInteractivePromptHandlers(stubContext);
      await expect(handlers.get('ai:exitPlanModeConfirmResponse')!({}, 'r1', 's1', { approved: false })).resolves.toEqual({ success: true });
    }
    expect(logger.main.warn).toHaveBeenCalledWith(expect.stringMatching(/s1.*index disconnected/));
  });

  it('warns when automatic context usage is not published', async () => {
    getProvider.mockReturnValue({
      async *sendMessage() { yield { type: 'complete', contextReport: { totalTokens: 100, contextWindow: 200000 } }; },
    });
    const service = Object.create(AIService.prototype);
    service.sessionManager = { loadSession: vi.fn(async () => ({ messages: [] })), updateSessionTokenUsage: vi.fn() };
    await service.runAutoContextCommand({ id: 's1', provider: 'claude-code' }, '/ws', { sender: { isDestroyed: () => false, send: vi.fn() } });
    expect(pushChange).toHaveBeenCalledTimes(1);
    expect(logger.main.warn).toHaveBeenCalledWith(expect.stringMatching(/s1.*index disconnected/));
  });
});

describe('AIService queued instructions', () => {
  it.each(['archived', 'lookup failure'])('dispatches an instruction after %s without a report timer', async scenario => {
    const service = Object.create(AIService.prototype);
    const row = { id: 'instruction', prompt: 'continue work', documentContext: {
      promptProvenance: { actor: 'agent', messageKind: 'instruction' },
    } };
    const queue = {
      listPending: vi.fn(async () => [row]), claim: vi.fn(async () => row),
      complete: vi.fn(async () => {}), fail: vi.fn(),
    };
    const recipient = vi.mocked(AISessionsRepository.get);
    if (scenario === 'archived') {
      recipient.mockResolvedValueOnce({ isArchived: true, provider: 'claude-code' } as NonNullable<Awaited<ReturnType<typeof recipient>>>);
    } else {
      recipient.mockRejectedValueOnce(new Error('session lookup unavailable'));
    }
    vi.spyOn(stores, 'getQueuedPromptsStore').mockReturnValue(queue as unknown as ReturnType<typeof stores.getQueuedPromptsStore>);
    vi.spyOn(getSessionStateManager(), 'startSession').mockResolvedValue(undefined);
    const window = { isDestroyed: () => false, webContents: { send: vi.fn(), mainFrame: {} } };
    service.sessionsProcessingQueue = new SessionProcessingGuard();
    service.queueWindowResolver = { resolve: async () => ({ kind: 'window', window, opened: false }) };
    service.sendMessageHandler = vi.fn(async () => ({ content: 'ok' }));
    service.continueQueuedPromptChain = vi.fn();
    service.publishQueueStateToSync = vi.fn();
    service.hooklessWatcher = { scheduleStop: vi.fn() };
    vi.spyOn(getSessionStateManager(), 'endSession').mockResolvedValue(undefined);
    try {
      const sent = await service.triggerQueuedPromptProcessingForSession('parent', '/ws', 'meta-agent');
      expect(sent).toBe(true);
      await vi.waitFor(() => expect(queue.complete).toHaveBeenCalledWith(row.id));
      expect(service.sendMessageHandler.mock.calls[0][1]).toContain(row.prompt);
      if (scenario === 'lookup failure') expect(logger.main.warn).toHaveBeenCalledWith(
        expect.stringContaining('provider lookup failed'), expect.any(Error),
      );
    } finally {
      service.queueDriveService?.dispose();
      vi.restoreAllMocks();
    }
  });
});
