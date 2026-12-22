// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import * as extensionFs from 'fs/promises';
import { join } from 'node:path';
import { app } from 'electron';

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
const { registered, handlers, pushChange, getProvider, senderWindow } = vi.hoisted(() => ({
  registered: [] as string[], handlers: new Map<string, (...args: any[]) => any>(),
  pushChange: vi.fn(), getProvider: vi.fn(),
  senderWindow: { isDestroyed: () => false, webContents: { mainFrame: {} } },
}));
vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => senderWindow },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));
vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>();
  return { ...fs, readdir: vi.fn(fs.readdir) };
});

// Only `safeHandle` is recorded. `safeOn`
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
vi.mock('../../../utils/logger', () => ({ logger: { main: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, ai: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../../utils/privateSettingsStore', () => ({ default: class {
  store: Record<string, unknown>;
  constructor(options: { defaults?: Record<string, unknown> } = {}) { this.store = options.defaults ?? {}; }
  get(key: string, fallback?: unknown) { return this.store[key] ?? fallback; }
  set(key: string, value: unknown) { this.store[key] = value; }
  onDidChange() { return () => {}; }
  onDidAnyChange() { return () => {}; }
} }));
vi.mock('../../../window/WindowManager', () => ({ getWindowId: () => 1, findWindowByWorkspace: vi.fn() }));
vi.mock('../../TerminalSessionManager', () => ({ getTerminalSessionManager: vi.fn() }));
vi.mock('../../../mcp/tools/backendToolHandler', () => ({ handleBackendTool: () => undefined }));
vi.mock('../../SyncManager', () => ({ getSyncProvider: () => ({ pushChange }) }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => ({ provider: 'claude-code' })), updateMetadata: vi.fn() },
}));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));

import { registerInitHandlers } from '../ipc/registerInitHandlers';
import { registerSessionHandlers } from '../ipc/registerSessionHandlers';
import { registerQueuedPromptHandlers } from '../ipc/registerQueuedPromptHandlers';
import * as mcpAppShell from '../../../protocols/mcpAppShell';
import { McpAppApproval } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppActions';
import { registerInteractivePromptHandlers } from '../ipc/registerInteractivePromptHandlers';
import { registerTurnControlHandlers } from '../ipc/registerTurnControlHandlers';
import { registerSettingsHandlers } from '../ipc/registerSettingsHandlers';
import { registerModelHandlers } from '../ipc/registerModelHandlers';
import { registerProjectSettingsHandlers } from '../ipc/registerProjectSettingsHandlers';
import { registerExtensionChatHandlers } from '../ipc/registerExtensionChatHandlers';
import { ModelRegistry } from '@nimbalyst/runtime/ai/server/ModelRegistry';
import { windows, windowStates } from '../../../window/windowState';
import type { AIServiceContext } from '../ipc/AIServiceContext';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import * as stores from '../../RepositoryManager';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { steerDelivery, submitWhileBusy } from '../../../../renderer/components/UnifiedAI/busySendRouting';
import { SessionProcessingGuard, tryClaimAndDispatchNextQueuedPrompt, type ClaimedQueuedPrompt } from '../queuedPromptDispatcher';
import { QueueDriveService } from '../QueueDriveService';
import { getTerminalSessionManager } from '../../TerminalSessionManager';
import * as cliQueue from '../claudeCliQueueFlushSingleton';
import { flushNextClaudeCliQueuedPrompt } from '../claudeCliQueueFlush';
import { submitClaudeCliPrompt } from '../claudeCliSubmit';
import { runQueueDriveAttempt } from '../queueDriveAttempt';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { registerExtensionTools, unregisterExtensionTools } from '../../../mcp/mcpWorkspaceResolver';
import { setExtensionEnabled } from '../../../utils/store';
import { AnalyticsService } from '../../analytics/AnalyticsService';
import { AIService } from '../AIService';
import { logger } from '../../../utils/logger';
import { resetPushOutcomeWarnings } from '@nimbalyst/runtime/sync/pushOutcome';
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { mcpAppRecords } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';
import { sessionStopGeneration } from '../sessionStopGeneration';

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
    'ai:queueExtensionPanelMessage',
    'mcp-app:message',
    'ai:queueExtensionWidgetMessage',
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
    'ai:askSideQuestion',
    'ai:cancelSideQuestion',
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

  it('registers all 76 channels across the modules, with no duplicates', () => {
    for (const register of Object.values(REGISTRARS)) {
      register(stubContext);
    }
    expect(registered).toHaveLength(76);
    expect(new Set(registered).size).toBe(76);
  });
});

describe('extension widget queued messages', () => {
  const extensionId = 'com.test.colors';
  const workspacePath = '/widget-project';
  const target = 'widget-session';
  const other = 'other-session';
  const provider = 'claude-code';
  const callId = 'toolu_colors';
  const provenance = { actor: 'extension', origin: 'extension-widget', extensionId, toolCallId: callId };

  async function writePanelManifest(id: string, options: { defaultEnabled?: boolean; panelId?: string } = {}) {
    const extensionPath = join(app.getPath('userData'), 'extensions', id);
    await mkdir(extensionPath, { recursive: true });
    await writeFile(join(extensionPath, 'manifest.json'), JSON.stringify({
      id,
      name: 'Colors fixture',
      version: '1.0.0',
      main: 'index.js',
      defaultEnabled: options.defaultEnabled,
      contributions: {
        agentPanels: [{ id: options.panelId ?? 'palette', title: 'Palette', icon: 'palette', component: 'Palette' }],
      },
    }));
  }

  beforeAll(async () => {
    await writePanelManifest(extensionId);
  });

  it('reuses a successful manifest lookup for repeated panel messages', async () => {
    const fixture = await setup(true);
    const readdir = vi.mocked(extensionFs.readdir);
    readdir.mockClear();
    try {
      const scope = { extensionId, panelId: 'palette', workspacePath };
      await fixture.enqueuePanel(target, scope, 'First panel message');
      expect(readdir).toHaveBeenCalled();
      readdir.mockClear();
      await fixture.enqueuePanel(target, scope, 'Second panel message');
      expect(readdir).not.toHaveBeenCalled();
      expect(await fixture.list(target)).toHaveLength(2);
    } finally {
      readdir.mockClear();
      fixture.dispose();
    }
  });

  it('discovers a later manifest, honors its opt-in default, and refreshes it on enable or disable', async () => {
    const fixture = await setup(true);
    const extensionId = 'com.test.late-discovery';
    const scope = { extensionId, panelId: 'palette', workspacePath };
    try {
      await expect(fixture.enqueuePanel(target, scope, 'Missing')).rejects.toThrow('This extension panel is unavailable.');
      await writePanelManifest(extensionId, { defaultEnabled: false });
      await expect(fixture.enqueuePanel(target, scope, 'Opted out')).rejects.toThrow('This extension is disabled.');

      await writePanelManifest(extensionId, { defaultEnabled: false, panelId: 'renamed' });
      setExtensionEnabled(extensionId, true);
      await expect(fixture.enqueuePanel(target, scope, 'Stale declaration')).rejects.toThrow('This extension panel is unavailable.');
      const renamed = { ...scope, panelId: 'renamed' };
      await expect(fixture.enqueuePanel(target, renamed, 'Enabled')).resolves.toHaveProperty('queuedPromptId');
      setExtensionEnabled(extensionId, false);
      await expect(fixture.enqueuePanel(target, renamed, 'Disabled again')).rejects.toThrow('This extension is disabled.');
      setExtensionEnabled(extensionId, true);
      await expect(fixture.enqueuePanel(target, renamed, 'Re-enabled')).resolves.toHaveProperty('queuedPromptId');
    } finally {
      fixture.dispose();
    }
  });

  it('queues and delivers a panel message with its own session and extension attribution', async () => {
    const fixture = await setup(true);
    try {
      const panelId = 'palette';
      const text = 'Selected blue from the panel';
      const receipt = await fixture.enqueuePanel(target, { extensionId, panelId, workspacePath }, text);
      const promptProvenance = {
        actor: 'extension', origin: 'extension-panel', extensionId, panelId, queuedPromptId: receipt.queuedPromptId,
      };
      expect(await fixture.list(target)).toEqual([expect.objectContaining({
        id: receipt.queuedPromptId, prompt: text, panelSender: { extensionId },
      })]);
      expect(await fixture.list(other)).toEqual([]);
      await fixture.firstDrive();
      fixture.kick();
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), '[Nimbalyst: Message from extension "com.test.colors" panel "palette".]\nSelected blue from the panel',
        expect.objectContaining({ promptProvenance }), target, workspacePath,
      ));
    } finally {
      fixture.dispose();
    }
  });

  it('rejects panel queue requests from another project or a disabled extension', async () => {
    const fixture = await setup(true);
    const scope = { extensionId, panelId: 'palette', workspacePath };
    try {
      await expect(fixture.enqueuePanel(target, { ...scope, workspacePath: '/elsewhere' }, 'Wrong project'))
        .rejects.toThrow('The panel project does not match this session.');
      setExtensionEnabled(extensionId, false);
      await expect(fixture.enqueuePanel(target, scope, 'Disabled')).rejects.toThrow('This extension is disabled.');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  it.each([
    { extensionId: 'com.test.unknown', panelId: 'palette' },
    { extensionId, panelId: 'undeclared' },
  ])('rejects a panel identity not declared by an installed extension ($extensionId:$panelId)', async identity => {
    const fixture = await setup(true);
    try {
      await expect(fixture.enqueuePanel(target, { ...identity, workspacePath }, 'Selected blue'))
        .rejects.toThrow('This extension panel is unavailable.');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  it('admits a declared panel in an open project for a session in its worktree', async () => {
    const fixture = await setup(true);
    const worktreePath = join(workspacePath, 'worktree');
    vi.mocked(AISessionsRepository.get).mockResolvedValue({
      provider, workspacePath: worktreePath, worktreeProjectPath: workspacePath,
    } as never);
    try {
      const receipt = await fixture.enqueuePanel(target, { extensionId, panelId: 'palette', workspacePath }, 'Worktree prompt');
      expect(await fixture.list(target)).toEqual([
        expect.objectContaining({ id: receipt.queuedPromptId, prompt: 'Worktree prompt', panelSender: { extensionId } }),
      ]);
      expect(fixture.driveQueuedPrompts).toHaveBeenCalledWith(target, worktreePath, 'renderer-trigger');
    } finally {
      fixture.dispose();
    }
  });

  it.each(['idle', 'busy'])('delivers a message from a historical card to its own session (%s)', async state => {
    const fixture = await setup(state === 'busy');
    try {
      const { enqueue, list, send, scope, kick, onIdle, firstDrive } = fixture;
      const receipt = await enqueue(target, scope, 'Selected blue');
      expect(receipt.queuedPromptId).toMatch(/^local-/);
      expect(fixture.create).toHaveBeenCalledWith(expect.objectContaining({
        id: receipt.queuedPromptId, sessionId: target, prompt: 'Selected blue',
        documentContext: { promptProvenance: { ...provenance, queuedPromptId: receipt.queuedPromptId } },
      }));
      expect(await list(other)).toEqual([]);
      await firstDrive();
      if (state === 'busy') {
        expect(send).not.toHaveBeenCalled();
        expect(await list(target)).toEqual([expect.objectContaining({ id: receipt.queuedPromptId, prompt: 'Selected blue' })]);
        expect(onIdle).toHaveBeenCalledWith(target, expect.any(Function));
        kick();
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), '[Nimbalyst: Message from extension widget "com.test.colors".]\nSelected blue',
        expect.objectContaining({ promptProvenance: { ...provenance, queuedPromptId: receipt.queuedPromptId } }),
        target, workspacePath,
      ));
    } finally {
      fixture.dispose();
    }
  });

  it('refuses a different session even when the same extension tool and provider id appear there', async () => {
    const fixture = await setup(false);
    try {
      await expect(fixture.enqueue(other, fixture.scope, 'Selected blue')).rejects.toThrow('does not belong to this session');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  it('enqueues from the original historical card after actual cache eviction and a session reparse', async () => {
    const fixture = await setup(true);
    try {
      for (let index = 0; index < 16; index++) {
        await fixture.runtime.getViewMessages(`other-tab-${index}`, provider);
      }
      expect(await fixture.runtime.needsTransformation(target)).toBe(true);
      const recovered = await fixture.enqueue(target, fixture.scope, 'After eviction');
      const rebuilt = await fixture.runtime.getViewMessages(target, provider);
      expect(rebuilt[0].id).not.toBe(fixture.renderedTool.id);
      await fixture.runtime.forceReparseSession(target, provider);
      expect(await fixture.runtime.needsTransformation(target)).toBe(true);

      const receipt = await fixture.enqueue(target, fixture.scope, 'Still the same card');
      const reparsed = await fixture.runtime.getViewMessages(target, provider);
      expect(reparsed[0].id).not.toBe(rebuilt[0].id);
      expect(await fixture.list(target)).toEqual([
        expect.objectContaining({ id: recovered.queuedPromptId }), expect.objectContaining({ id: receipt.queuedPromptId }),
      ]);
      expect(fixture.create).toHaveBeenCalledTimes(2);
      expect(fixture.create).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: target, documentContext: { promptProvenance: { ...provenance, queuedPromptId: receipt.queuedPromptId } },
      }));
    } finally {
      fixture.dispose();
    }
  });

  it.each([true, false])('uses the composer terminal path when the CLI terminal is active: %s', async active => {
    const fixture = await setup(true, false, 'claude-code-cli');
    const readLiveState = vi.fn(async () => 'idle');
    const snapshot = vi.spyOn(getSessionStateManager(), 'getSessionState').mockReturnValue({ status: 'running' } as never);
    vi.mocked(getTerminalSessionManager).mockReturnValue({
      isTerminalActive: () => active, getClaudeCliLiveTurnState: readLiveState,
    } as never);
    const writes = vi.fn();
    const flush = vi.spyOn(cliQueue, 'flushNextClaudeCliQueuedPromptForSession').mockImplementation(
      (sessionId, workspacePath) => flushNextClaudeCliQueuedPrompt({ sessionId, workspacePath }, {
        ...fixture.queue,
        isIdleNow: () => true,
        submit: input => submitClaudeCliPrompt(input, {
          writeToTerminal: writes, logUserPrompt: async () => {}, sendAnalytics: vi.fn(), delay: async () => {},
        }),
      }),
    );
    try {
      await fixture.enqueue(target, fixture.scope, 'Selected blue');
      if (active) {
        await vi.waitFor(() => expect(writes).toHaveBeenCalledWith(target,
          expect.stringContaining('[Nimbalyst: Message from extension widget "com.test.colors".] Selected blue')));
        expect(readLiveState).toHaveBeenCalledExactlyOnceWith(target);
        expect(flush).toHaveBeenCalledExactlyOnceWith(target, workspacePath);
      } else {
        expect(await fixture.list(target)).toHaveLength(1);
        expect(readLiveState).not.toHaveBeenCalled();
        expect(flush).not.toHaveBeenCalled();
      }
      expect(fixture.driveQueuedPrompts).not.toHaveBeenCalled();
    } finally {
      flush.mockRestore();
      snapshot.mockRestore();
      vi.mocked(getTerminalSessionManager).mockReset();
      fixture.dispose();
    }
  });

  it('keeps widget then composer FIFO order while the current turn drains', async () => {
    const fixture = await setup(true, true);
    try {
      await fixture.enqueue(target, fixture.scope, 'Selected blue');
      await fixture.enqueueTyped('Typed text');
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
      expect(fixture.send.mock.calls.map(call => call[1])).toEqual([
        '[Nimbalyst: Message from extension widget "com.test.colors".]\nSelected blue',
        'Typed text',
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it('lists only widget attribution and leaves composer document context in main', async () => {
    const fixture = await setup(true);
    try {
      await fixture.enqueueTyped('Typed text', { filePath: '/fixture.md', content: 'Private document body' });
      await fixture.enqueue(target, fixture.scope, 'Selected blue');
      expect(await fixture.list(target)).toEqual([
        { id: expect.any(String), timestamp: expect.any(Number), attachments: undefined, prompt: 'Typed text' },
        {
          id: expect.any(String), timestamp: expect.any(Number), attachments: undefined, prompt: 'Selected blue',
          widgetSender: { extensionId },
        },
      ]);
      expect((await fixture.queue.listPending(target))[0].documentContext?.content).toBe('Private document body');
    } finally {
      fixture.dispose();
    }
  });

  it('queues a frame message under its app identity and dispatches it separately from typed text', async () => {
    const fixture = await setup(true);
    const serverName = 'fixture.app';
    const record = { sessionId: target, workspacePath, callId, serverName } as never;
    const authorize = vi.spyOn(mcpAppShell, 'runMcpAppFrameAction').mockImplementation(async (_event, _call, _handle, run) =>
      run(record, () => {}, new AbortController().signal));
    try {
      await fixture.enqueueAppMessage({ role: 'user', content: [{ type: 'text', text: 'App message' }] });
      await fixture.enqueueTyped('Typed text');
      expect(await fixture.list(target)).toEqual([
        expect.objectContaining({ prompt: 'App message', mcpAppSender: { serverName } }),
        expect.objectContaining({ prompt: 'Typed text' }),
      ]);
      expect((await fixture.queue.listPending(target))[0].documentContext?.promptProvenance).toMatchObject({
        actor: 'mcp-app', origin: 'mcp-app', serverName, toolCallId: callId,
      });
      expect(await fixture.list(other)).toEqual([]);
      await fixture.firstDrive();
      fixture.kick();
      await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
      expect(fixture.send.mock.calls.map(call => call[1])).toEqual([
        '[Nimbalyst: Message from MCP App "fixture.app".]\nApp message', 'Typed text',
      ]);
    } finally {
      authorize.mockRestore();
      fixture.dispose();
    }
  });

  it('limits consecutive app messages across frames and resets on a typed prompt', async () => {
    const fixture = await setup(true);
    const authorize = vi.spyOn(mcpAppShell, 'runMcpAppFrameAction').mockImplementation(async (_event, call, _handle, run) =>
      run({ sessionId: target, workspacePath, callId: call.callId, serverName: call.callId } as never, () => {}, new AbortController().signal));
    const message = { role: 'user', content: [{ type: 'text', text: 'App message' }] };
    try {
      fixture.publishQueueStateToSync.mockRejectedValueOnce(new Error('Queue sync unavailable'));
      await expect(fixture.enqueueAppMessage(message, 'frame-0')).rejects.toThrow('Queue sync unavailable');
      // The row was admitted before the failed sync, so it still uses a slot.
      for (let index = 1; index < 5; index++) await fixture.enqueueAppMessage(message, `frame-${index % 2}`);
      await fixture.enqueue(target, fixture.scope, 'Widget message');
      expect(await fixture.enqueueAppMessage(message, 'another-frame')).toMatchObject({ isError: true });
      expect(fixture.create).toHaveBeenCalledTimes(6);
      await fixture.enqueueTyped('Typed text');
      expect(await fixture.enqueueAppMessage(message)).toEqual({});
      expect(fixture.create).toHaveBeenCalledTimes(8);
    } finally {
      await fixture.enqueueTyped('Reset fixture');
      authorize.mockRestore();
      fixture.dispose();
    }
  });

  it('refuses a retained widget host after the extension is disabled', async () => {
    const fixture = await setup(false);
    try {
      setExtensionEnabled(extensionId, false);
      await expect(fixture.enqueue(target, fixture.scope, 'Selected blue')).rejects.toThrow('disabled');
      expect(fixture.create).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  });

  async function setup(startBusy: boolean, backgroundDrain = false, sessionProvider = provider) {
    // Both sessions have a completed tool call with the same provider id.
    // Raw row ids are globally allocated by the production message log.
    const runtime = new TranscriptRuntime({
      async getMessages(sessionId, afterId = 0) {
        const baseId = sessionId === target ? 100 : 200;
        return [
          { id: baseId + 1, direction: 'output' as const, content: JSON.stringify({
            type: 'assistant', message: { id: 'reply', content: [{
              type: 'tool_use', id: callId, name: 'mcp__nimbalyst-colors__colors_pick', input: {},
            }] },
          }) },
          { id: baseId + 2, direction: 'output' as const, content: JSON.stringify({
            type: 'user', message: { role: 'user', content: [{
              type: 'tool_result', tool_use_id: callId, content: 'Ready',
            }] },
          }) },
        ].filter(row => row.id > afterId).map(row => ({ ...row, sessionId, source: provider, createdAt: new Date(row.id) }));
      },
    });
    const tool = (await runtime.getViewMessages(target, provider)).find(message => message.type === 'tool_call');
    await runtime.getViewMessages(other, provider);
    expect(tool?.toolCall?.status).toBe('completed');
    TranscriptMigrationRepository.setService(runtime);
    windows.set(1, senderWindow as unknown as Electron.BrowserWindow);
    windowStates.set(1, { workspacePath } as never);
    registerExtensionTools(workspacePath, [{
      name: 'colors.pick', extensionId, description: 'Pick a color', inputSchema: { type: 'object', properties: {} },
      scope: 'global', hasTranscriptWidget: true,
    }], new Map());
    setExtensionEnabled(extensionId, true);
    const sessions = vi.spyOn(AISessionsRepository, 'get').mockResolvedValue({ provider: sessionProvider, workspacePath } as never);
    const analytics = vi.spyOn(AnalyticsService, 'getInstance').mockReturnValue({ sendEvent: vi.fn() } as never);
    const rows = new Map<string, ClaimedQueuedPrompt & { sessionId: string }>();
    const create = vi.fn(async (input: ClaimedQueuedPrompt & { sessionId: string }) => {
      const row = { ...input, createdAt: Date.now() };
      rows.set(row.id, row);
      return row;
    });
    const queue = {
      create,
      listPending: async (id: string) => [...rows.values()].filter(row => row.sessionId === id),
      claim: async (id: string) => {
        const row = rows.get(id);
        rows.delete(id);
        return row ?? null;
      },
      complete: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    const store = vi.spyOn(stores, 'getQueuedPromptsStore').mockReturnValue(queue as never);
    const send = vi.fn<NonNullable<Parameters<typeof tryClaimAndDispatchNextQueuedPrompt>[0]['sendMessageHandler']>>(
      async () => ({ content: 'ok' }),
    );
    const guard = new SessionProcessingGuard();
    let busy = startBusy;
    const canDispatchIntoDrain = () => busy && backgroundDrain;
    let idle: (() => void) | undefined;
    const onIdle = vi.fn((_id: string, listener: () => void) => {
      idle = listener;
      return () => { idle = undefined; };
    });
    const driver = new QueueDriveService({
      attempt: input => runQueueDriveAttempt({
        listPendingIds: async id => (await queue.listPending(id)).map(row => row.id),
        isChainActive: id => guard.has(id),
        isSessionBusy: () => busy,
        canDispatchIntoDrain,
        resolveWindow: async () => ({ kind: 'window', opened: false, window: senderWindow as unknown as Electron.BrowserWindow }),
        failAllPending: async () => 0,
        dispatch: ({ sessionId, workspacePath, window, reason }) => tryClaimAndDispatchNextQueuedPrompt({
          sessionId, workspacePath, targetWindow: window, source: reason,
          queueStore: queue, processingSet: guard, sendMessageHandler: send,
          canBypassChainGuard: canDispatchIntoDrain,
          startSession: async () => {}, onPromptClaimed: () => {},
          continueQueuedPromptChain: async (id, path) => { void driver.drive(id, path, 'fifo-continuation'); },
          logError: vi.fn(), logInfo: vi.fn(),
        }),
        logWarn: vi.fn(),
      }, input),
      onWindowAvailable: () => () => {},
      onSessionIdle: onIdle,
      logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn(),
    });
    let drive: Promise<unknown> | undefined;
    const driveQueuedPrompts = vi.fn<AIServiceContext['driveQueuedPrompts']>((id, path, reason) => {
      const attempt = driver.drive(id, path, reason);
      drive = attempt;
      return attempt;
    });
    const publishQueueStateToSync = vi.fn(async () => {});
    const queueContext: Pick<AIServiceContext, 'publishQueueStateToSync' | 'driveQueuedPrompts'> = {
      publishQueueStateToSync, driveQueuedPrompts,
    };
    registerQueuedPromptHandlers(queueContext as AIServiceContext);
    const sender = { sender: { isDestroyed: () => false, send: vi.fn() } };
    return {
      create, send, onIdle, queue, driveQueuedPrompts, publishQueueStateToSync, runtime, renderedTool: tool!,
      scope: { workspacePath, extensionId, rawReference: tool!.toolCall?.rawReference },
      enqueue: (sessionId: string, scope: unknown, prompt: string) =>
        handlers.get('ai:queueExtensionWidgetMessage')!(sender, sessionId, scope, prompt),
      enqueuePanel: (sessionId: string, scope: unknown, prompt: string) =>
        handlers.get('ai:queueExtensionPanelMessage')!(sender, sessionId, scope, prompt),
      enqueueTyped: (prompt: string, documentContext?: object) =>
        handlers.get('ai:createQueuedPrompt')!(sender, target, prompt, undefined, documentContext),
      enqueueAppMessage: (message: unknown, appCallId = callId) => handlers.get('mcp-app:message')!(sender,
        { workspacePath, sessionId: target, callId: appCallId }, `handle-${appCallId}`, message),
      list: (id: string) => handlers.get('ai:listPendingPrompts')!(sender, id),
      firstDrive: async () => { await drive; },
      kick: () => { busy = false; idle?.(); },
      dispose() {
        driver.dispose();
        store.mockRestore();
        sessions.mockRestore();
        analytics.mockRestore();
        setExtensionEnabled(extensionId, true);
        unregisterExtensionTools(workspacePath);
        TranscriptMigrationRepository.clearService();
        windows.delete(1);
        windowStates.delete(1);
      },
    };
  }
});

it('cancelling an idle app permission preserves earlier apps and both Stop counters', async () => {
  const sessionId = 'idle-app-cancel';
  const provider = new ClaudeCodeProvider();
  const abort = vi.spyOn(provider, 'abort');
  const log = vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
  const scope = { sessionId, workspacePath: '/app-fixture', callId: 'old-app', toolName: 'mcp__fixture__show' };
  const record = { ...scope, serverName: 'fixture', serverIdentity: 'fixture', serverTransport: 'stdio' as const,
    resourceUri: 'ui://fixture/view', html: 'Fixture', input: {}, result: { content: [] } };
  mcpAppRecords.publish(mcpAppRecords.begin(scope, Symbol())!, record);
  const pending = Promise.withResolvers<unknown>();
  void pending.promise.catch(() => {});
  const requestId = 'app-control-tool-idle-app-cancel-fixture';
  (provider as any).permissions.pendingToolPermissions.set(requestId, pending);
  getProvider.mockReturnValueOnce(provider);
  const stopGeneration = sessionStopGeneration(sessionId);
  registerInteractivePromptHandlers(stubContext);
  try {
    const cancel = handlers.get('claude-code:cancel-tool-permission')!;
    expect(await cancel({}, { requestId, sessionId })).toEqual({ success: true });
    await expect(pending.promise).rejects.toThrow('User cancelled');
    expect(abort).not.toHaveBeenCalled();
    expect(provider.getStopCount()).toBe(0);
    expect(log).toHaveBeenCalledWith(sessionId, 'claude-code', 'output', expect.stringContaining(requestId));
    expect(sessionStopGeneration(sessionId)).toBe(stopGeneration);
    expect(mcpAppRecords.get(sessionId, scope.callId)).toBe(record);
  } finally {
    mcpAppRecords.revokeSession(sessionId);
  }
});

it('cancels a checked app approval on the normal pipe without aborting the turn', async () => {
  const sessionId = 'normal-pipe-app-cancel';
  const provider = new ClaudeCodeProvider();
  const internals = provider as any;
  vi.spyOn(internals, 'logAgentMessage').mockResolvedValue(undefined);
  vi.spyOn(internals, 'resolveImmediateToolDecision').mockResolvedValue(null);
  vi.spyOn(internals, 'pollForPermissionResponse').mockResolvedValue(undefined);
  const controller = new AbortController();
  internals.abortController = controller;
  const abort = vi.spyOn(provider, 'abort');
  const approval = new McpAppApproval();
  const tool = 'mcp__fixture__show';
  const finishWait = vi.fn();
  approval.active = { tool, wait: () => finishWait };
  const pending = Promise.withResolvers<{ requestId: string }>();
  provider.once('toolPermission:pending', pending.resolve);
  getProvider.mockReturnValueOnce(provider);
  registerInteractivePromptHandlers(stubContext);
  const generation = sessionStopGeneration(sessionId);
  const canUseTool = internals.createCanUseToolHandler(sessionId, '/fixture', undefined, undefined, undefined, false, approval);
  const result = canUseTool(tool, {}, { signal: controller.signal, toolUseID: 'toolu_mcp_call_test' });
  const { requestId } = await pending.promise;
  const cancel = handlers.get('claude-code:cancel-tool-permission')!;
  await expect(cancel({}, { requestId, sessionId })).resolves.toEqual({ success: true });
  await expect(result).resolves.toMatchObject({ behavior: 'deny' });
  expect(finishWait).toHaveBeenCalledOnce();
  expect(abort).not.toHaveBeenCalled();
  expect(controller.signal.aborted).toBe(false);
  expect(provider.getStopCount()).toBe(0);
  expect(sessionStopGeneration(sessionId)).toBe(generation);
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
          return steerDelivery(result, true);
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
