import { codexSandboxSetupCompleted } from '../../protocols/codexAppServer/windowsSandbox';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICodexProvider } from '../OpenAICodexProvider';
import { OpenAICodexACPProvider } from '../OpenAICodexACPProvider';
import { parseCodexModelListPage } from '../../protocols/codexAppServer/modelCatalog';
import { configureMcpServers } from '../../services/mcpServerConfig';
import * as codexBinaryPath from '../codex/codexBinaryPath';
import * as codexSdkLoader from '../codex/codexSdkLoader';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';

// getModels() cross-checks the OpenAI model catalogue whenever it is given an
// API key. Unmocked, that is a real api.openai.com request from the unit suite:
// it passes only because the 401 is fast, and times the test out whenever the
// network is slow or the SDK retries.
vi.mock('openai', () => ({
  default: class {
    models = { list: async () => ({ data: [] as Array<{ id: string }> }) };
  },
}));

function createAsyncEventStream(events: any[]): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

describe('OpenAICodexProvider', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Reset all static configuration to null for clean test isolation
    OpenAICodexProvider.setTrustChecker(null);
    OpenAICodexProvider.setPermissionPatternChecker(null);
    OpenAICodexProvider.setPermissionPatternSaver(null);
    OpenAICodexProvider.setSecurityLogger(null);
    configureMcpServers({ mcpServerPort: null, extensionDevServerPort: null });
    OpenAICodexProvider.setMCPConfigLoader(null);
    OpenAICodexProvider.setClaudeSettingsEnvLoader(null);
    OpenAICodexProvider.setShellEnvironmentLoader(null);
    OpenAICodexProvider.setEnhancedPathLoader(null);
    OpenAICodexProvider.setPreEditHookScriptPathResolver(null);
    OpenAICodexProvider.setPreEditSidecarDirResolver(null);
    OpenAICodexProvider.setCodexTransportResolver(null);
    // Default: treat the Codex provider as public OpenAI (not Bedrock) so
    // model-id assertions are deterministic regardless of the developer's real
    // ~/.codex/config.toml. Bedrock-specific tests opt in explicitly.
    OpenAICodexProvider.bedrockDetectionOverride = () => false;

    // Provide default injected dependencies required by the provider.
    OpenAICodexProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' as any }));
    OpenAICodexProvider.setPermissionPatternChecker(async () => false);
    OpenAICodexProvider.setPermissionPatternSaver(async () => {});
    OpenAICodexProvider.setSecurityLogger(() => {});
  });

  describe('host decision sink, stop signal and child environment', () => {
    function recordingProtocol() {
      const sent: any[] = [];
      const created: any[] = [];
      const protocol = {
        platform: 'codex-app-server',
        createSession: vi.fn(async (options: any) => { created.push(options); return { id: 'thread-host', platform: 'codex-app-server', raw: {} }; }),
        resumeSession: vi.fn(),
        forkSession: vi.fn(),
        async *sendMessage(_session: unknown, message: unknown) { sent.push(message); },
        abortSession: vi.fn(),
        cleanupSession: vi.fn(),
      } as any;
      return { protocol, sent, created };
    }
    async function drain(provider: OpenAICodexProvider, sessionId: string) {
      for await (const _chunk of provider.sendMessage('hello', undefined, sessionId, [], process.cwd())) { /* drain */ }
    }

    it('without a sink, the question bindings behave as an absent binding did', async () => {
      const provider = new OpenAICodexProvider({}, { transport: 'app-server' });
      const host = (provider as any).protocol.host;
      const steer = vi.fn();
      await expect(host.handleToolUserInput({ questions: [{ id: 'q', question: 'Q?' }] }, { nimbalystSessionId: 's', rpcId: 1, onNotification: () => () => {}, onExit: () => () => {} })).resolves.toBeNull();
      host.onAsyncUserQuestions({ threadId: 't', turnId: 'u', itemId: 'i', text: 'Q?', questions: [{ title: 'Q?', options: null }] }, { nimbalystSessionId: 's', steer, onNotification: () => () => {}, onExit: () => () => {} });
      expect(steer).not.toHaveBeenCalled();
      provider.destroy();
    });

    it('with a sink, a question becomes a decision raised for the session', async () => {
      const provider = new OpenAICodexProvider({}, { transport: 'app-server' });
      const raise = vi.fn(async () => {});
      provider.setDecisionSink({ raise });
      const host = (provider as any).protocol.host;
      host.onAsyncUserQuestions({ threadId: 't', turnId: 'u', itemId: 'item-1', text: 'Q?', questions: [{ title: 'Q?', options: ['A'] }] }, { nimbalystSessionId: 's', steer: vi.fn(), onNotification: () => () => {}, onExit: () => () => {} });
      await vi.waitFor(() => expect(raise).toHaveBeenCalledTimes(1));
      expect((raise.mock.calls[0] as any)[0]).toMatchObject({ provider: 'openai-codex', sessionId: 's', providerRequestId: 'item-1', kind: 'askUserQuestion' });
      // Abort closes what is still open.
      const handle = (raise.mock.calls[0] as any)[0];
      provider.abort();
      expect(handle.closed).toEqual({ reason: 'aborted' });
      provider.destroy();
    });

    it('passes a host environment as the whole child environment, and nothing changes without one', async () => {
      const desktop = recordingProtocol();
      const plain = new OpenAICodexProvider({ apiKey: 'test-key' }, { protocol: desktop.protocol });
      await plain.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });
      await drain(plain, 'session-desktop');
      expect(desktop.created[0].raw.codexEnvExclusive).toBeUndefined();

      const hosted = recordingProtocol();
      const host = new OpenAICodexProvider({ apiKey: 'test-key' }, { protocol: hosted.protocol });
      host.setHostChildEnvironment({ HOME: '/home/me', PATH: '/usr/bin' });
      await host.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });
      await drain(host, 'session-host');
      expect(hosted.created[0].raw.codexEnv).toEqual({ HOME: '/home/me', PATH: '/usr/bin' });
      expect(hosted.created[0].raw.codexEnvExclusive).toBe(true);
    });

    it('starts no turn once the host stop is latched, and interrupts one already sent', async () => {
      const stopped = recordingProtocol();
      const provider = new OpenAICodexProvider({ apiKey: 'test-key' }, { protocol: stopped.protocol });
      const controller = new AbortController();
      controller.abort();
      provider.setHostTurnSignal(controller.signal);
      await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });
      await drain(provider, 'session-stopped');
      expect(stopped.sent).toHaveLength(0);

      let signalSeen: AbortSignal | undefined;
      const release: Array<() => void> = [];
      const running = {
        ...recordingProtocol().protocol,
        async *sendMessage(_session: unknown, message: any) {
          signalSeen = message.abortSignal;
          await new Promise<void>((resolve) => release.push(resolve));
        },
      };
      const live = new OpenAICodexProvider({ apiKey: 'test-key' }, { protocol: running as any });
      const stop = new AbortController();
      live.setHostTurnSignal(stop.signal);
      await live.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });
      const turn = drain(live, 'session-running');
      await vi.waitFor(() => expect(signalSeen).toBeDefined());
      expect(signalSeen!.aborted).toBe(false);
      stop.abort();
      expect(signalSeen!.aborted).toBe(true);
      release.forEach((r) => r());
      await turn;
    });
  });

  describe('transport-specific pre-edit hook configuration', () => {
    const protocol = {
      platform: 'test',
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      sendMessage: vi.fn(),
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;

    it('does not inject the legacy apply_patch hook for app-server', () => {
      OpenAICodexProvider.setPreEditHookScriptPathResolver(() => '/app/codex-pre-edit-hook.mjs');
      const provider = new OpenAICodexProvider({}, { transport: 'app-server', protocol });

      expect(provider.getTransport()).toBe('app-server');
      expect((provider as any).buildCodexConfigOverrides({}).hooks).toBeUndefined();
    });

    it('keeps the legacy apply_patch hook for the SDK escape hatch', () => {
      OpenAICodexProvider.setPreEditHookScriptPathResolver(() => '/app/codex-pre-edit-hook.mjs');
      const provider = new OpenAICodexProvider({}, { transport: 'sdk', protocol });

      expect(provider.getTransport()).toBe('sdk');
      expect((provider as any).buildCodexConfigOverrides({}).hooks).toMatchObject({
        PreToolUse: [{ matcher: '^apply_patch$' }],
      });
    });
  });

  describe('shadowing ChatGPT.app browser plugin', () => {
    const protocol = {
      platform: 'test',
      createSession: vi.fn(),
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      sendMessage: vi.fn(),
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;

    it('disables browser@openai-bundled on app-server with the id verbatim', () => {
      const provider = new OpenAICodexProvider({}, { transport: 'app-server', protocol });

      expect((provider as any).buildCodexConfigOverrides({}).plugins).toEqual({
        'browser@openai-bundled': { enabled: false },
      });
    });

    it('quotes the plugin id for the SDK transport so the flattened TOML path is legal', () => {
      const provider = new OpenAICodexProvider({}, { transport: 'sdk', protocol });

      expect((provider as any).buildCodexConfigOverrides({}).plugins).toEqual({
        '"browser@openai-bundled"': { enabled: false },
      });
    });
  });

  describe('AskUserQuestion completion persistence', () => {
    function providerWithPendingQuestion(questionId: string, sessionId: string) {
      const provider = new OpenAICodexProvider({ apiKey: 'test-key' });
      (provider as any).pendingAskUserQuestions.set(questionId, {
        sessionId,
        questions: [{ header: 'Scope', question: 'Commit everything?', options: [] }],
      });
      return provider;
    }

    it('persists answered questions with their response source', async () => {
      const provider = providerWithPendingQuestion('call_answer', 'session-answer');
      const logSpy = vi.spyOn(provider as any, 'logAgentMessageBestEffort').mockResolvedValue(undefined);

      expect(provider.resolveAskUserQuestion(
        'call_answer',
        { Scope: 'Everything' },
        'session-answer',
        'mobile',
      )).toBe(true);

      await vi.waitFor(() => expect(logSpy).toHaveBeenCalledTimes(1));
      expect(logSpy).toHaveBeenCalledWith(
        'session-answer',
        'output',
        expect.any(String),
      );
      const content = JSON.parse(logSpy.mock.calls[0][2] as string);
      expect(content).toMatchObject({
        type: 'nimbalyst_tool_result',
        tool_use_id: 'call_answer',
        is_error: false,
      });
      expect(JSON.parse(content.result)).toMatchObject({
        answers: { Scope: 'Everything' },
        cancelled: false,
        respondedBy: 'mobile',
      });
    });

    it('persists cancelled questions with their response source', async () => {
      const provider = providerWithPendingQuestion('call_cancel', 'session-cancel');
      const logSpy = vi.spyOn(provider as any, 'logAgentMessageBestEffort').mockResolvedValue(undefined);

      provider.rejectAskUserQuestion(
        'call_cancel',
        new Error('cancelled'),
        'mobile',
      );

      await vi.waitFor(() => expect(logSpy).toHaveBeenCalledTimes(1));
      const content = JSON.parse(logSpy.mock.calls[0][2] as string);
      expect(content).toMatchObject({
        type: 'nimbalyst_tool_result',
        tool_use_id: 'call_cancel',
        is_error: true,
      });
      expect(JSON.parse(content.result)).toMatchObject({
        answers: {},
        cancelled: true,
        respondedBy: 'mobile',
      });
    });
  });

  it('updates currentTodos for app-server todoList raw events', async () => {
    const updateMetadata = vi.fn(async () => {});
    AISessionsRepository.setStore({
      ensureReady: async () => {},
      create: async () => {},
      updateMetadata,
      get: async () => ({ metadata: { existing: true } } as any),
      list: async () => [],
      search: async () => [],
      delete: async () => {},
    });

    try {
      const provider = new OpenAICodexProvider({ apiKey: 'test-key' });
      (provider as any).handleTodoListEvent({
        method: 'item/completed',
        params: {
          item: {
            id: 'todo-1',
            type: 'todoList',
            items: [
              { text: 'Inspect transcript parser', completed: true },
              { text: 'Add parity coverage', completed: false },
            ],
          },
        },
      }, 'session-appserver-todos');

      await vi.waitFor(() => {
        expect(updateMetadata).toHaveBeenCalledWith('session-appserver-todos', {
          metadata: {
            existing: true,
            currentTodos: [
              {
                id: 'codex-todo-0',
                content: 'Inspect transcript parser',
                activeForm: 'Inspect transcript parser',
                status: 'completed',
              },
              {
                id: 'codex-todo-1',
                content: 'Add parity coverage',
                activeForm: 'Add parity coverage',
                status: 'in_progress',
              },
            ],
          },
        });
      });
    } finally {
      AISessionsRepository.clearStore();
    }
  });

  it('returns fallback models when SDK model discovery is unavailable', async () => {
    expect(OpenAICodexProvider.DEFAULT_MODEL).toBe('openai-codex:gpt-6.2-sol');

    const models = await OpenAICodexProvider.getModels(undefined, {
      loadSdkModule: async () => {
        throw new Error('sdk unavailable');
      },
    });

    expect(models.length).toBeGreaterThan(1);
    expect(models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'openai-codex:gpt-5.4',
        provider: 'openai-codex',
      }),
      expect.objectContaining({
        id: 'openai-codex:gpt-5.4-mini',
        provider: 'openai-codex',
      }),
    ]));
  });

  it('leads the Codex roster with the GPT-6 models and keeps them out of the ACP roster', async () => {
    const expectedCodexModelIds = [
      'gpt-6.2-sol',
      'gpt-6.3-astra',
      'gpt-6.2-astra',
      'gpt-6.1-sol',
      'gpt-6.1-terra',
      'gpt-6-sol',
      'gpt-6-astra',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
      'gpt-5.4',
      'gpt-5.4-mini',
    ];
    // The ACP transport is deprecated for OpenAI and runs a separate, much
    // older codex build with no GPT-6 catalog entries, so offering them there
    // would hand users a model that build cannot start.
    const expectedAcpModelIds = expectedCodexModelIds.filter((id) => !/^gpt-6[.-]/.test(id));
    const codexModels = await OpenAICodexProvider.getModels(undefined, {
      loadSdkModule: async () => {
        throw new Error('sdk unavailable');
      },
    });
    const acpModels = await OpenAICodexACPProvider.getModels();

    expect(codexModels.map((model) => model.id)).toEqual(
      expectedCodexModelIds.map((modelId) => `openai-codex:${modelId}`)
    );
    expect(acpModels.map((model) => model.id)).toEqual(
      expectedAcpModelIds.map((modelId) => `openai-codex-acp:${modelId}`)
    );
  });

  // #1891: a model the bundled codex supports must be selectable before the
  // built-in list is updated.
  it('adds models from the codex model/list catalog that the built-in list does not know', async () => {
    const listCatalogModels = vi.fn(async () => [
      { id: 'gpt-6.2-nova', displayName: 'GPT-6.2 Nova', hidden: false, isDefault: false },
      { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', hidden: false, isDefault: true },
      { id: 'gpt-6-internal', displayName: 'Internal', hidden: true, isDefault: false },
    ]);

    const models = await OpenAICodexProvider.getModels(undefined, { listCatalogModels });
    const ids = models.map((model) => model.id);

    expect(listCatalogModels).toHaveBeenCalledTimes(1);
    expect(models[0]).toEqual({
      id: 'openai-codex:gpt-6.2-nova',
      name: 'GPT-6.2 Nova',
      provider: 'openai-codex',
    });
    expect(ids).not.toContain('openai-codex:gpt-6-internal');
    expect(ids.filter((id) => id === 'openai-codex:gpt-6.1-sol')).toHaveLength(1);
  });

  // #1895: the menu is what the installed codex reports. The built-in list is
  // only the fallback when discovery fails, so a built-in model the CLI does
  // not list is not offered, and a listed model keeps the built-in metadata.
  it('shows only the models codex model/list reports when discovery succeeds', async () => {
    const models = await OpenAICodexProvider.getModels(undefined, {
      listCatalogModels: async () => [
        { id: 'gpt-6.2-nova', displayName: 'GPT-6.2 Nova', hidden: false, isDefault: false },
        { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', hidden: false, isDefault: true },
        { id: 'gpt-6-internal', displayName: 'Internal', hidden: true, isDefault: false },
      ],
    });

    expect(models.map((model) => model.id)).toEqual([
      'openai-codex:gpt-6.2-nova',
      'openai-codex:gpt-6.1-sol',
    ]);
    expect(models[1]).toEqual(expect.objectContaining({ contextWindow: 272000, maxTokens: 128000 }));
  });

  it('keeps an SDK-reported model the built-in list does not know', async () => {
    const models = await OpenAICodexProvider.getModels(undefined, {
      loadSdkModule: async () =>
        ({
          Codex: class {
            listModels = async () => ({ data: [{ id: 'gpt-7-preview', name: 'GPT-7 Preview' }] });
            startThread = vi.fn();
            resumeThread = vi.fn();
          },
        }) as any,
    });

    expect(models.map((model) => model.id)).toContain('openai-codex:gpt-7-preview');
  });

  it('falls back to the built-in Codex model list when model/list fails', async () => {
    const models = await OpenAICodexProvider.getModels(undefined, {
      listCatalogModels: async () => {
        throw new Error('codex app-server failed to start');
      },
    });

    expect(models[0].id).toBe('openai-codex:gpt-6.2-sol');
    expect(models.map((model) => model.id)).toContain('openai-codex:gpt-5.4-mini');
  });

  it('only offers Fast for app-server models that advertise priority or legacy fast', () => {
    const page = parseCodexModelListPage({ data: [
      { model: 'available', serviceTiers: [null, { id: 'priority' }] },
      { model: 'legacy', additionalSpeedTiers: ['fast'] },
      { model: 'other', serviceTiers: [{ id: 'flex' }], additionalSpeedTiers: ['fast'] },
      { model: 'unknown' },
    ] });
    const discover = () => OpenAICodexProvider.modelsFromCatalog(page.models);
    expect(discover().filter(m => m.supportsCodexFast).map(m => m.id))
      .toEqual(['openai-codex:available', 'openai-codex:legacy']);

    OpenAICodexProvider.setCodexTransportResolver(() => 'sdk');
    try {
      expect(discover().some(m => m.supportsCodexFast)).toBe(false);
    } finally {
      OpenAICodexProvider.setCodexTransportResolver(null);
    }
  });

  it('carries supported reasoning efforts from the wire to the picker', async () => {
    const page = parseCodexModelListPage({ data: [{
      model: 'gpt-6.3-astra',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' }, null, { reasoningEffort: 'ultra' }, { reasoningEffort: 'persistent' },
      ],
    }] });
    const models = await OpenAICodexProvider.getModels(undefined, { listCatalogModels: async () => page.models });
    expect(models[0]).toMatchObject({
      id: 'openai-codex:gpt-6.3-astra', effortLevels: ['low', 'ultra'], contextWindow: 272000, maxTokens: 128000,
    });
  });

  it('parses model/list pages, preferring the runnable model id and skipping malformed entries', () => {
    expect(parseCodexModelListPage({
      data: [
        { id: 'catalog-key', model: 'gpt-6.2-nova', displayName: 'Nova', hidden: false, isDefault: true },
        { id: 'gpt-6-luna', hidden: true },
        { displayName: 'no id' },
        null,
      ],
      nextCursor: 'page-2',
    })).toEqual({
      models: [
        { id: 'gpt-6.2-nova', displayName: 'Nova', hidden: false, isDefault: true },
        { id: 'gpt-6-luna', displayName: undefined, hidden: true, isDefault: false },
      ],
      nextCursor: 'page-2',
    });
    expect(parseCodexModelListPage(undefined)).toEqual({ models: [], nextCursor: null });
  });

  it('normalizes legacy codex default aliases to the GPT-6.1 Sol default', () => {
    expect(OpenAICodexProvider.normalizeModelSelection('openai-codex:openai-codex-cli')).toBe('openai-codex:gpt-6.2-sol');
    expect(OpenAICodexProvider.normalizeModelSelection('openai-codex:default')).toBe('openai-codex:gpt-6.2-sol');
    expect(OpenAICodexProvider.normalizeModelSelection('cli')).toBe('openai-codex:gpt-6.2-sol');
  });

  it.each([
    ['gpt-5', 'gpt-5.6-terra'],
    ['gpt-5-codex-mini', 'gpt-5.4-mini'],
    ['gpt-5.2-codex-mini', 'gpt-5.4-mini'],
    ['gpt-5.2-codex-max', 'gpt-5.6-sol'],
    ['gpt-5-codex-max', 'gpt-5.6-sol'],
    ['gpt-5.1-codex', 'gpt-5.4'],
    ['gpt-5.3-codex-mini', 'gpt-5.4-mini'],
    ['gpt-5.3-codex-max', 'gpt-5.6-sol'],
    ['codex-mini-latest', 'gpt-5.4-mini'],
  ])('repoints retired alias %s to %s', (legacyModelId, canonicalModelId) => {
    expect(OpenAICodexProvider.normalizeModelSelection(legacyModelId)).toBe(
      `openai-codex:${canonicalModelId}`
    );
  });

  it('uses SDK-provided model discovery when available', async () => {
    let codexConstructorOptions: Record<string, unknown> | undefined;
    const listModels = vi.fn(async () => ({
      data: [
        {
          id: 'gpt-5.4-mini',
          name: 'GPT-5.4 Mini',
          contextWindow: 400000,
          maxTokens: 128000,
        },
      ],
    }));

    const models = await OpenAICodexProvider.getModels('test-key', {
      loadSdkModule: async () =>
        ({
          Codex: class {
            constructor(options?: Record<string, unknown>) {
              codexConstructorOptions = options;
            }

            listModels = listModels;

            startThread = vi.fn();

            resumeThread = vi.fn();
          },
        }) as any,
    });

    expect(codexConstructorOptions).toEqual({ apiKey: 'test-key' });
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'openai-codex:gpt-5.6-sol',
        provider: 'openai-codex',
      }),
      expect.objectContaining({
        id: 'openai-codex:gpt-5.5',
        provider: 'openai-codex',
      }),
      expect.objectContaining({
        id: 'openai-codex:gpt-5.4',
        provider: 'openai-codex',
      }),
      expect.objectContaining({
        id: 'openai-codex:gpt-5.4-mini',
        name: 'GPT-5.4 Mini',
        provider: 'openai-codex',
      }),
    ]));
    expect(models).toHaveLength(14);
  });

  it('preserves CLI auth when initialized without an API key', async () => {
    const originalApiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    let codexConstructorOptions: Record<string, unknown> | undefined;
    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'cli auth response',
          },
        },
      ]),
    }));

    try {
      const provider = new OpenAICodexProvider(
        undefined,
        {
          loadSdkModule: async () =>
            ({
              Codex: class {
                constructor(options?: Record<string, unknown>) {
                  codexConstructorOptions = options;
                }

                startThread = vi.fn(() => ({
                  id: 'thread-cli-auth',
                  runStreamed,
                }));

                resumeThread = vi.fn();
              },
            }) as any,
        }
      );

      await provider.initialize({
        model: 'openai-codex:gpt-5.4',
      });

      for await (const _chunk of provider.sendMessage('use cli auth', undefined, 'session-cli-auth', [], process.cwd())) {
        // drain
      }
    } finally {
      if (originalApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalApiKey;
      }
    }

    expect(codexConstructorOptions?.apiKey).toBeUndefined();
  });

  it('applies an API key provided during initialize', async () => {
    const originalApiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    let codexConstructorOptions: Record<string, unknown> | undefined;
    const runStreamed = vi.fn(async () => ({
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'api key response',
          },
        },
      ]),
    }));

    try {
      const provider = new OpenAICodexProvider(
        undefined,
        {
          loadSdkModule: async () =>
            ({
              Codex: class {
                constructor(options?: Record<string, unknown>) {
                  codexConstructorOptions = options;
                }

                startThread = vi.fn(() => ({
                  id: 'thread-api-key',
                  runStreamed,
                }));

                resumeThread = vi.fn();
              },
            }) as any,
        }
      );

      await provider.initialize({
        apiKey: 'test-key',
        model: 'openai-codex:gpt-5.4',
      });

      for await (const _chunk of provider.sendMessage('use api key', undefined, 'session-api-key', [], process.cwd())) {
        // drain
      }
    } finally {
      if (originalApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalApiKey;
      }
    }

    expect(codexConstructorOptions).toMatchObject({ apiKey: 'test-key' });
  });

  it('streams text and completion usage from Codex SDK events', async () => {
    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-123',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'hello from codex',
          },
        },
        {
          type: 'token_count',
          info: {
            input_tokens: 3,
            output_tokens: 7,
            total_tokens: 10,
          },
        },
      ]),
    }));

    const startThread = vi.fn(() => ({
      id: 'thread-123',
      runStreamed,
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = vi.fn();
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    const chunks: any[] = [];
    for await (const chunk of provider.sendMessage('say hello', undefined, 'session-1', [], process.cwd())) {
      chunks.push(chunk);
    }

    expect(startThread).toHaveBeenCalledTimes(1);
    expect(runStreamed).toHaveBeenCalledTimes(1);
    // Text chunks are also yielded alongside canonical events so AIService
    // can populate fullResponse for OS notification bodies.
    expect(chunks.some((chunk) => chunk.type === 'text')).toBe(true);

    const completeChunk = chunks.find((chunk) => chunk.type === 'complete');
    expect(completeChunk).toBeDefined();
    expect(completeChunk.usage).toEqual({
      input_tokens: 3,
      output_tokens: 7,
      total_tokens: 10,
    });

    expect(provider.getProviderSessionData('session-1')).toEqual({
      providerSessionId: 'thread-123',
      codexThreadId: 'thread-123',
    });
  });

  it('forwards image attachments to the protocol without reducing them to prompt hints', async () => {
    const createSession = vi.fn(async () => ({
      id: 'thread-image-forward',
      platform: 'codex-sdk',
      raw: { thread: { runStreamed: vi.fn() } },
    }));
    const sendMessage = vi.fn((_session, _message) => createAsyncEventStream([
      {
        type: 'complete',
        content: 'done',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    ]));
    const protocol = {
      platform: 'codex-sdk',
      createSession,
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      sendMessage,
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        protocol,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    const attachments = [
      {
        id: 'img-1',
        filename: 'mockup.png',
        filepath: '/tmp/mockup.png',
        mimeType: 'image/png',
        size: 2048,
        type: 'image' as const,
        addedAt: Date.now(),
      },
    ];

    for await (const _chunk of provider.sendMessage(
      'Review this screenshot',
      undefined,
      'session-image-forward',
      [],
      process.cwd(),
      attachments
    )) {
      // drain
    }

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        content: expect.not.stringContaining('Attached files:'),
        attachments,
        sessionId: 'session-image-forward',
        mode: 'agent',
      })
    );
  });

  it('persists Codex input attachments in logged message metadata for transcript restoration', async () => {
    const createSession = vi.fn(async () => ({
      id: 'thread-image-metadata',
      platform: 'codex-sdk',
      raw: { thread: { runStreamed: vi.fn() } },
    }));
    const sendMessage = vi.fn((_session, _message) => createAsyncEventStream([
      {
        type: 'complete',
        content: 'done',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    ]));
    const protocol = {
      platform: 'codex-sdk',
      createSession,
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      sendMessage,
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        protocol,
      }
    );
    const logSpy = vi.spyOn(provider as any, 'logAgentMessageBestEffort').mockResolvedValue(undefined);

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    const attachments = [
      {
        id: 'img-1',
        filename: 'mockup.png',
        filepath: '/tmp/mockup.png',
        mimeType: 'image/png',
        size: 2048,
        type: 'image' as const,
        addedAt: Date.now(),
      },
    ];

    for await (const _chunk of provider.sendMessage(
      'Review this screenshot',
      { mode: 'agent' },
      'session-image-metadata',
      [],
      process.cwd(),
      attachments
    )) {
      // drain
    }

    expect(logSpy).toHaveBeenCalledWith(
      'session-image-metadata',
      'input',
      expect.any(String),
      {
        metadata: {
          attachments,
          mode: 'agent',
        },
      }
    );
  });

  it('does not append unsupported-attachment hints for text documents', async () => {
    const tmpFile = path.join(os.tmpdir(), `nimbalyst-codex-provider-doc-${Date.now()}.txt`);
    await fs.writeFile(tmpFile, 'provider attachment body', 'utf-8');

    const createSession = vi.fn(async () => ({
      id: 'thread-document-forward',
      platform: 'codex-sdk',
      raw: { thread: { runStreamed: vi.fn() } },
    }));
    const sendMessage = vi.fn((_session, _message) => createAsyncEventStream([
      {
        type: 'complete',
        content: 'done',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    ]));
    const protocol = {
      platform: 'codex-sdk',
      createSession,
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      sendMessage,
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        protocol,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    const attachments = [
      {
        id: 'doc-1',
        filename: 'notes.txt',
        filepath: tmpFile,
        mimeType: 'text/plain',
        size: 24,
        type: 'document' as const,
        addedAt: Date.now(),
      },
    ];

    try {
      for await (const _chunk of provider.sendMessage(
        'Review @notes.txt',
        undefined,
        'session-document-forward',
        [],
        process.cwd(),
        attachments
      )) {
        // drain
      }

      expect(sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          content: expect.not.stringContaining('Attached files:'),
          attachments,
          sessionId: 'session-document-forward',
          mode: 'agent',
        })
      );
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  });

  it('passes packaged codexPathOverride into SDK construction when available', async () => {
    let codexConstructorOptions: Record<string, unknown> | undefined;

    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-override',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'override path works',
          },
        },
      ]),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        resolveCodexPathOverride: () => '/tmp/codex-unpacked-bin',
        loadSdkModule: async () =>
          ({
            Codex: class {
              constructor(options?: Record<string, unknown>) {
                codexConstructorOptions = options;
              }

              startThread() {
                return {
                  id: 'thread-override',
                  runStreamed,
                };
              }

              resumeThread() {
                return {
                  id: 'thread-override',
                  runStreamed,
                };
              }
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    for await (const _chunk of provider.sendMessage('test override', undefined, 'session-override', [], process.cwd())) {
      // drain
    }

    expect(codexConstructorOptions).toMatchObject({
      apiKey: 'test-key',
      codexPathOverride: '/tmp/codex-unpacked-bin',
    });
  });

  it('wires packaged codex resolver in default provider construction path', async () => {
    OpenAICodexProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' as any }));
    OpenAICodexProvider.setPermissionPatternChecker(async () => false);
    OpenAICodexProvider.setPermissionPatternSaver(async () => {});
    OpenAICodexProvider.setSecurityLogger(() => {});

    const resolvedBinaryPath = '/tmp/codex-resolved-by-default';
    const resolveSpy = vi
      .spyOn(codexBinaryPath, 'resolvePackagedCodexBinaryPath')
      .mockReturnValue(resolvedBinaryPath);

    let codexConstructorOptions: Record<string, unknown> | undefined;
    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-default-resolver',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'default resolver wired',
          },
        },
      ]),
    }));

    vi.spyOn(codexSdkLoader, 'loadCodexSdkModule').mockResolvedValue({
      Codex: class {
        constructor(options?: Record<string, unknown>) {
          codexConstructorOptions = options;
        }

        startThread() {
          return {
            id: 'thread-default-resolver',
            runStreamed,
          };
        }

        resumeThread() {
          return {
            id: 'thread-default-resolver',
            runStreamed,
          };
        }
      },
    } as any);

    const provider = new OpenAICodexProvider({ apiKey: 'test-key' }, { transport: 'sdk' });
    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    for await (const _chunk of provider.sendMessage('test default resolver', undefined, 'session-default-resolver', [], process.cwd())) {
      // drain
    }

    expect(resolveSpy).toHaveBeenCalled();
    expect(codexConstructorOptions).toMatchObject({
      apiKey: 'test-key',
      codexPathOverride: resolvedBinaryPath,
    });
  });

  it('omits codexPathOverride from SDK options when resolver returns undefined', async () => {
    let codexConstructorOptions: Record<string, unknown> | undefined;

    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-no-override',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'no override',
          },
        },
      ]),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        resolveCodexPathOverride: () => undefined,
        loadSdkModule: async () =>
          ({
            Codex: class {
              constructor(options?: Record<string, unknown>) {
                codexConstructorOptions = options;
              }

              startThread() {
                return {
                  id: 'thread-no-override',
                  runStreamed,
                };
              }

              resumeThread() {
                return {
                  id: 'thread-no-override',
                  runStreamed,
                };
              }
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    for await (const _chunk of provider.sendMessage('test no override', undefined, 'session-no-override', [], process.cwd())) {
      // drain
    }

    expect(codexConstructorOptions).toEqual(
      expect.objectContaining({
        apiKey: 'test-key',
      }),
    );
    expect(codexConstructorOptions).not.toHaveProperty('codexPathOverride');
  });

  it('passes runtime MCP servers into Codex config overrides', async () => {
    let codexConstructorOptions: Record<string, any> | undefined;
    const workspacePath = process.cwd();

    OpenAICodexProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' as any }));
    OpenAICodexProvider.setPermissionPatternChecker(async () => false);
    OpenAICodexProvider.setPermissionPatternSaver(async () => {});
    OpenAICodexProvider.setSecurityLogger(() => {});
    configureMcpServers({ mcpServerPort: 41001, extensionDevServerPort: 41003 });
    OpenAICodexProvider.setMCPConfigLoader(async () => ({
      custom_stdio: {
        command: 'npx',
        args: ['-y', '@acme/mcp'],
        env: { API_TOKEN: 'token-value' },
      },
      'customer.io': {
        command: 'npx',
        args: ['-y', '@customerio/mcp'],
      },
      custom_http: {
        type: 'http',
        url: 'https://mcp.example.com',
        headers: {
          Authorization: 'Bearer abc123',
          'X-Tenant': 'nimbalyst',
        },
      },
      'Customer.io': {
        type: 'http',
        url: 'https://mcp.customer.io/mcp',
      },
      'Customer io': {
        type: 'http',
        url: 'https://mcp.customer.io/alternate',
      },
      slack_oauth: {
        type: 'http',
        url: 'https://mcp.slack.com/mcp',
        headers: {
          'X-Tenant': 'workspace-1',
        },
        oauth: {
          callbackPort: 3118,
          clientId: 'slack-client-id',
          clientSecret: 'slack-client-secret',
          resource: 'https://slack.com',
          transportStrategy: 'http-only',
          authTimeoutSeconds: 60,
          staticClientMetadata: {
            scope: 'channels:history chat:write',
          },
        },
      },
    }));

    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-mcp-config',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'mcp configured',
          },
        },
      ]),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              constructor(options?: Record<string, unknown>) {
                codexConstructorOptions = options as Record<string, any>;
              }
              startThread() {
                return {
                  id: 'thread-mcp-config',
                  runStreamed,
                };
              }
              resumeThread() {
                return {
                  id: 'thread-mcp-config',
                  runStreamed,
                };
              }
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    for await (const _chunk of provider.sendMessage('mcp setup', undefined, 'session-mcp', [], workspacePath)) {
      // drain
    }

    expect(codexConstructorOptions?.config?.show_raw_agent_reasoning).toBe(true);
    const mcpServers = codexConstructorOptions?.config?.mcp_servers as Record<string, any>;
    expect(mcpServers).toBeDefined();
    expect(Object.keys(mcpServers)).toEqual(
      expect.arrayContaining([
        // The legacy monolith `nimbalyst-mcp` is retired; every tool now lives on
        // a split endpoint of the unified server: core (update_session_meta +
        // glue) / host (settings + session-context + meta-agent) / trackers /
        // situational, plus the standalone extension-dev server.
        'nimbalyst',
        'nimbalyst-host',
        'nimbalyst-trackers',
        'nimbalyst-situational',
        'nimbalyst-extension-dev',
        'custom_stdio',
        'customer_io',
        'custom_http',
        'Customer_io',
        'Customer_io_2',
        'slack_oauth',
      ])
    );

    expect(mcpServers['nimbalyst-mcp']).toBeUndefined();
    // update_session_meta rides on the eager core `nimbalyst` (/mcp/core) on the
    // unified port (41001).
    expect(mcpServers['nimbalyst'].url).toContain('http://127.0.0.1:41001/mcp/core');
    expect(mcpServers['nimbalyst'].url).toContain('sessionId=session-mcp');
    expect(mcpServers['nimbalyst'].url).toContain(`workspacePath=${encodeURIComponent(workspacePath)}`);
    expect(mcpServers['nimbalyst-host'].url).toContain('http://127.0.0.1:41001/mcp/host');
    expect(mcpServers['nimbalyst-situational'].url).toContain('http://127.0.0.1:41001/mcp/situational');
    expect(mcpServers['nimbalyst-extension-dev'].url).toContain('http://127.0.0.1:41003/mcp');
    expect(mcpServers['nimbalyst-extension-dev'].url).toContain(`workspacePath=${encodeURIComponent(workspacePath)}`);

    expect(mcpServers.custom_stdio).toEqual({
      command: 'npx',
      args: ['-y', '@acme/mcp'],
      env: { API_TOKEN: 'token-value' },
    });
    // Dots in server names are replaced with underscores to prevent TOML parsing errors
    expect(mcpServers['customer_io']).toEqual({
      command: 'npx',
      args: ['-y', '@customerio/mcp'],
    });
    expect(mcpServers.custom_http).toEqual({
      url: 'https://mcp.example.com',
      http_headers: {
        Authorization: 'Bearer abc123',
        'X-Tenant': 'nimbalyst',
      },
    });
    expect(mcpServers.Customer_io).toEqual({
      url: 'https://mcp.customer.io/mcp',
    });
    expect(mcpServers.Customer_io_2).toEqual({
      url: 'https://mcp.customer.io/alternate',
    });
    // In the app, Nimbalyst points OAuth servers at its own gateway before
    // they get here. A config arriving unconverted is handed to Codex as plain
    // Streamable HTTP; no OAuth helper is launched and no client secret is
    // emitted into the Codex config or a command line.
    expect(mcpServers.slack_oauth).toEqual({
      url: 'https://mcp.slack.com/mcp',
      http_headers: { 'X-Tenant': 'workspace-1' },
    });
    expect(JSON.stringify(mcpServers)).not.toContain('slack-client-secret');
    expect(JSON.stringify(mcpServers)).not.toContain('mcp-remote');
  });

  it('emits tool_call chunks from streamed MCP tool events', async () => {
    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-tool',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            id: 'tool-1',
            type: 'mcp_tool_call',
            server: 'nimbalyst',
            tool: 'readFile',
            arguments: { path: 'README.md' },
            status: 'completed',
            result: { content: [{ type: 'text', text: 'file contents' }] },
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'tool complete',
          },
        },
      ]),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread() {
                return {
                  id: 'thread-tool',
                  runStreamed,
                };
              }
              resumeThread() {
                return {
                  id: 'thread-tool',
                  runStreamed,
                };
              }
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    const chunks: any[] = [];
    for await (const chunk of provider.sendMessage('use tools', undefined, 'session-tool', [], process.cwd())) {
      chunks.push(chunk);
    }

    expect(chunks.some((chunk) => chunk.type === 'tool_call' && chunk.toolCall?.name === 'mcp__nimbalyst__readFile')).toBe(true);
    expect(chunks.some((chunk) => chunk.type === 'complete')).toBe(true);
  });

  it('keeps explicit stdio servers as stdio when stale url fields are present', async () => {
    let codexConstructorOptions: Record<string, any> | undefined;

    OpenAICodexProvider.setMCPConfigLoader(async () => ({
      supabase: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@supabase/mcp'],
        url: 'https://stale.example.com/mcp',
      },
    }));

    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-stdio-normalized',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'normalized',
          },
        },
      ]),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              constructor(options?: Record<string, unknown>) {
                codexConstructorOptions = options as Record<string, any>;
              }
              startThread() {
                return {
                  id: 'thread-stdio-normalized',
                  runStreamed,
                };
              }
              resumeThread() {
                return {
                  id: 'thread-stdio-normalized',
                  runStreamed,
                };
              }
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    for await (const _chunk of provider.sendMessage('normalize mcp', undefined, 'session-stdio-normalized', [], process.cwd())) {
      // drain
    }

    expect(codexConstructorOptions?.config?.show_raw_agent_reasoning).toBe(true);
    expect(codexConstructorOptions?.config?.mcp_servers?.supabase).toEqual({
      command: 'npx',
      args: ['-y', '@supabase/mcp'],
    });
  });

  it('allows internal MCP tools for meta-agent Codex sessions', async () => {
    const runStreamed = vi.fn(async () => ({
      threadId: 'thread-meta-agent',
      events: createAsyncEventStream([
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'meta-agent ready',
          },
        },
      ]),
    }));
    const startThread = vi.fn((options?: Record<string, unknown>) => ({
      id: 'thread-meta-agent',
      options,
      runStreamed,
    }));

    vi.spyOn(AISessionsRepository, 'get').mockResolvedValue({
      agentRole: 'meta-agent',
    } as any);

    configureMcpServers({ mcpServerPort: 41001 });

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = startThread;
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5.5',
    });

    for await (const _chunk of provider.sendMessage('delegate work', undefined, 'session-meta-agent', [], process.cwd())) {
      // drain
    }

    expect(startThread).toHaveBeenCalledWith(expect.objectContaining({
      allowedTools: expect.arrayContaining([
        // Meta-agent orchestration + session-context fold onto `nimbalyst-host`;
        // update_session_meta onto the eager core `nimbalyst`.
        'mcp__nimbalyst-host__create_session',
        'mcp__nimbalyst-host__get_session_result',
        'mcp__nimbalyst-host__notify_user',
        'mcp__nimbalyst__update_session_meta',
        'mcp__nimbalyst-host__get_workstream_overview',
        'TaskCreate',
        'TodoWrite',
      ]),
      disallowedTools: expect.arrayContaining([
        'Read',
        'Write',
        'Edit',
        'Bash',
      ]),
    }));
  });

  it('resumes an existing provider thread when provider session data is restored', async () => {
    const resumeThread = vi.fn(() => ({
      id: 'thread-resume',
      runStreamed: async () => ({
        events: createAsyncEventStream([
          {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: 'resumed',
            },
          },
        ]),
      }),
    }));
    const startThread = vi.fn();

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = resumeThread;
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    provider.setProviderSessionData('session-resume', {
      providerSessionId: 'thread-resume',
    });

    const chunks: any[] = [];
    for await (const chunk of provider.sendMessage('continue', undefined, 'session-resume', [], process.cwd())) {
      chunks.push(chunk);
    }

    expect(resumeThread).toHaveBeenCalledWith('thread-resume', expect.objectContaining({
      approvalPolicy: 'never',
      sandboxMode: 'workspace-write',
    }));
    expect(startThread).not.toHaveBeenCalled();
    // Text chunks are also yielded alongside canonical events so AIService
    // can populate fullResponse for OS notification bodies.
    expect(chunks.some((chunk) => chunk.type === 'text')).toBe(true);
  });

  it('captures a new Codex thread ID before a blocked turn completes', async () => {
    const createSession = vi.fn(async () => ({
      id: 'thread-blocked',
      platform: 'codex-app-server',
      raw: { fake: true },
    }));
    const protocol = {
      platform: 'codex-app-server',
      createSession,
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      async *sendMessage() {
        yield {
          type: 'tool_call',
          toolCall: {
            id: 'call_blocked',
            name: 'mcp__nimbalyst-mcp__PromptForUserInput',
            arguments: {
              title: 'Blocked prompt',
              fields: [],
            },
          },
        };
      },
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      { protocol },
    );
    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });

    const providerSessionReceived = vi.fn();
    provider.on('session:providerSessionReceived', providerSessionReceived);

    const iterator = provider.sendMessage(
      'ask for approval',
      undefined,
      'session-blocked',
      [],
      process.cwd(),
    )[Symbol.asyncIterator]();

    const firstChunk = await iterator.next();
    expect(firstChunk.done).toBe(false);
    expect(firstChunk.value).toMatchObject({
      type: 'tool_call',
      toolCall: expect.objectContaining({ id: 'call_blocked' }),
    });

    expect(provider.getProviderSessionData('session-blocked')).toEqual({
      providerSessionId: 'thread-blocked',
      codexThreadId: 'thread-blocked',
    });
    expect(providerSessionReceived).toHaveBeenCalledWith({
      sessionId: 'session-blocked',
      providerSessionId: 'thread-blocked',
    });
  });

  it('reuses the same live ProtocolSession across consecutive turns on one Nimbalyst session', async () => {
    // Mock protocol -- the cache lives at the provider layer, so we want to
    // pin down its create/resume/reuse behavior without depending on the SDK
    // loader path. The bug we're protecting against: every turn calling
    // protocol.resumeSession, which spawns a new child each time and orphans
    // the previous one (high-severity finding from the codex app-server
    // smoke-test review on 2026-05-14).
    const createSession = vi.fn(async () => ({
      id: 'thread-reuse',
      platform: 'codex-app-server',
      raw: { fake: true },
    }));
    const resumeSession = vi.fn();
    const cleanupSession = vi.fn();
    const sendMessage = vi.fn((_session, _message) => createAsyncEventStream([
      {
        type: 'complete',
        content: 'ok',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    ]));
    const protocol = {
      platform: 'codex-app-server',
      createSession,
      resumeSession,
      forkSession: vi.fn(),
      sendMessage,
      abortSession: vi.fn(),
      cleanupSession,
    } as any;

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      { protocol },
    );
    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });

    // Turn 1.
    for await (const _ of provider.sendMessage('first', { codexServiceTier: 'priority' }, 'session-reuse', [], process.cwd())) {
      // drain
    }
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(resumeSession).not.toHaveBeenCalled();

    // Turn 2 -- must reuse the cached ProtocolSession, NOT call resumeSession
    // (which on the app-server transport would spawn another child).
    for await (const _ of provider.sendMessage('second', undefined, 'session-reuse', [], process.cwd())) {
      // drain
    }
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(resumeSession).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(2);

    // Both turns should have used the SAME ProtocolSession object the protocol
    // handed us on turn 1.
    const turn1Session = sendMessage.mock.calls[0][0];
    const turn2Session = sendMessage.mock.calls[1][0];
    expect(turn2Session).toBe(turn1Session);
    expect(sendMessage.mock.calls[0][1]).toHaveProperty('serviceTierForTurn', 'priority');
    expect(sendMessage.mock.calls[1][1]).not.toHaveProperty('serviceTierForTurn');

    // cleanupSession on the provider must release the cached protocol session
    // so the codex child process actually dies.
    provider.cleanupSession('session-reuse');
    expect(cleanupSession).toHaveBeenCalledTimes(1);
    expect(cleanupSession).toHaveBeenCalledWith(turn1Session);
  });

  it.each(['reviewer', 'roots', 'sandbox'])('reattaches a live Codex thread when %s changes', async change => {
    let classifierEnabled = false;
    let roots = ['/parent'];
    OpenAICodexProvider.setAdditionalDirectoriesLoader(() => roots);
    OpenAICodexProvider.setTrustChecker(() => ({
      trusted: true,
      mode: 'bypass-all',
      allowAllUsesClassifier: classifierEnabled,
    }));

    const firstSession = {
      id: 'thread-permission-change',
      platform: 'codex-app-server',
      raw: { generation: 1 },
    };
    const secondSession = {
      id: 'thread-permission-change',
      platform: 'codex-app-server',
      raw: { generation: 2 },
    };
    const createSession = vi.fn(async () => firstSession);
    const resumeSession = vi.fn(async () => secondSession);
    const cleanupSession = vi.fn();
    const sendMessage = vi.fn((_session: unknown, _message: unknown) => createAsyncEventStream([
      {
        type: 'complete',
        content: 'ok',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    ]));
    const protocol = {
      platform: 'codex-app-server',
      createSession,
      resumeSession,
      forkSession: vi.fn(),
      sendMessage,
      abortSession: vi.fn(),
      cleanupSession,
    } as any;
    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      { protocol },
    );
    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });

    for await (const _chunk of provider.sendMessage(
      'raw access turn',
      undefined,
      'session-permission-change',
      [],
      process.cwd(),
    )) {
      // drain
    }
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      raw: expect.objectContaining({ agentVerified: false }),
    }));

    if (change === 'reviewer') classifierEnabled = true;
    else if (change === 'roots') roots = ['/parent', '/new-worktree'];
    else codexSandboxSetupCompleted();
    for await (const _chunk of provider.sendMessage(
      'verified turn',
      undefined,
      'session-permission-change',
      [],
      process.cwd(),
    )) {
      // drain
    }

    expect(cleanupSession).toHaveBeenCalledWith(firstSession);
    expect(resumeSession).toHaveBeenCalledWith(
      'thread-permission-change',
      expect.objectContaining({
        raw: expect.objectContaining({ agentVerified: classifierEnabled, additionalDirectories: roots }),
      }),
    );
    expect(sendMessage.mock.calls[1]![0]).toBe(secondSession);
    OpenAICodexProvider.setAdditionalDirectoriesLoader(() => []);
    provider.cleanupSession('session-permission-change');
  });

  it('denies Codex turns when workspace is not trusted', async () => {
    const startThread = vi.fn();
    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = vi.fn();
            },
          }) as any,
      }
    );

    OpenAICodexProvider.setTrustChecker(() => ({
      trusted: false,
      mode: null,
    }));

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    const chunks: any[] = [];
    for await (const chunk of provider.sendMessage('should be blocked', undefined, 'session-trust', [], process.cwd())) {
      chunks.push(chunk);
    }

    expect(startThread).not.toHaveBeenCalled();
    const errorChunk = chunks.find((chunk) => chunk.type === 'error');
    expect(errorChunk?.error).toContain('not trusted');
  });

  it('propagates Agent-verified trust into Codex session options', async () => {
    const createSession = vi.fn(async () => ({
      id: 'thread-agent-verified',
      platform: 'codex-app-server',
      raw: {},
    }));
    const protocol = {
      platform: 'codex-app-server',
      createSession,
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      sendMessage: vi.fn(() => createAsyncEventStream([
        {
          type: 'complete',
          content: 'ok',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      ])),
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;
    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      { protocol, transport: 'sdk' },
    );
    OpenAICodexProvider.setTrustChecker(() => ({
      trusted: true,
      mode: 'bypass-all',
      allowAllUsesClassifier: true,
    }));
    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });

    for await (const _chunk of provider.sendMessage(
      'verify this turn',
      undefined,
      'session-agent-verified',
      [],
      process.cwd(),
    )) {
      // drain
    }

    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      permissionMode: 'bypass-all',
      raw: expect.objectContaining({ agentVerified: true }),
    }));
    provider.cleanupSession('session-agent-verified');
  });

  // #1884: approval requests reach the user on the app-server transport, so Ask mode can run.
  it('runs Codex in ask mode on the app-server transport', async () => {
    const createSession = vi.fn(async () => ({ id: 'thread-ask', platform: 'codex-app-server', raw: {} }));
    const protocol = {
      platform: 'codex-app-server',
      createSession,
      resumeSession: vi.fn(),
      forkSession: vi.fn(),
      sendMessage: vi.fn(() => createAsyncEventStream([
        { type: 'complete', content: 'ok', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
      ])),
      abortSession: vi.fn(),
      cleanupSession: vi.fn(),
    } as any;
    const provider = new OpenAICodexProvider({ apiKey: 'test-key' }, { protocol, transport: 'app-server' });
    OpenAICodexProvider.setTrustChecker(() => ({ trusted: true, mode: 'ask' }));
    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5' });

    const chunks: any[] = [];
    for await (const chunk of provider.sendMessage('test message', undefined, 'session-ask-app-server', [], process.cwd())) {
      chunks.push(chunk);
    }

    expect(chunks.find((chunk) => chunk.type === 'error')).toBeUndefined();
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'ask' }));
    provider.cleanupSession('session-ask-app-server');
  });

  it('denies Codex in ask mode on the legacy SDK transport (no approval callback)', async () => {
    const startThread = vi.fn();

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = vi.fn();
            },
          }) as any,
      }
    );

    OpenAICodexProvider.setTrustChecker(() => ({
      trusted: true,
      mode: 'ask',
    }));
    OpenAICodexProvider.setPermissionPatternChecker(async () => false);

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5',
    });

    const chunks: any[] = [];
    for await (const chunk of provider.sendMessage('test message', undefined, 'session-ask', [], process.cwd())) {
      chunks.push(chunk);
    }

    // Should be denied because Codex doesn't support tool-level permissions
    expect(startThread).not.toHaveBeenCalled();
    const errorChunk = chunks.find((chunk) => chunk.type === 'error');
    expect(errorChunk?.error).toContain('Allow Edits');
    expect(errorChunk?.error).toContain('permission mode');
  });

  it('maps default codex cli aliases to gpt-6.2-sol when starting a thread', async () => {
    const startThread = vi.fn((config: { model: string }) => ({
      id: 'thread-legacy',
      runStreamed: async () => ({
        events: createAsyncEventStream([
          {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: 'legacy model mapped',
            },
          },
        ]),
      }),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = vi.fn();
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:openai-codex-cli',
    });

    for await (const _chunk of provider.sendMessage('legacy', undefined, 'session-legacy', [], process.cwd())) {
      // drain
    }

    expect(startThread).toHaveBeenCalledTimes(1);
    const startArgs = (startThread.mock.calls as unknown as [Record<string, unknown>][])[0][0];
    expect(startArgs.model).toBe('gpt-6.2-sol');
  });

  it('maps removed codex aliases to supported model ids', async () => {
    const startThread = vi.fn((config: { model: string }) => ({
      id: 'thread-alias',
      runStreamed: async () => ({
        events: createAsyncEventStream([
          {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: 'alias model mapped',
            },
          },
        ]),
      }),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = vi.fn();
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:codex-mini-latest',
    });

    for await (const _chunk of provider.sendMessage('alias', undefined, 'session-alias', [], process.cwd())) {
      // drain
    }

    expect(startThread).toHaveBeenCalledTimes(1);
    const startArgs = (startThread.mock.calls as unknown as [Record<string, unknown>][])[0][0];
    expect(startArgs.model).toBe('gpt-5.4-mini');
  });

  it('maps removed codex max aliases to supported model ids', async () => {
    const startThread = vi.fn((config: { model: string }) => ({
      id: 'thread-alias-max',
      runStreamed: async () => ({
        events: createAsyncEventStream([
          {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: 'alias max model mapped',
            },
          },
        ]),
      }),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = vi.fn();
            },
          }) as any,
      }
    );

    await provider.initialize({
      apiKey: 'test-key',
      model: 'openai-codex:gpt-5.2-codex-max',
    });

    for await (const _chunk of provider.sendMessage('alias max', undefined, 'session-alias-max', [], process.cwd())) {
      // drain
    }

    expect(startThread).toHaveBeenCalledTimes(1);
    const startArgs = (startThread.mock.calls as unknown as [Record<string, unknown>][])[0][0];
    expect(startArgs.model).toBe('gpt-5.6-sol');
  });

  it('namespaces bare OpenAI model ids for the Bedrock provider', async () => {
    // Simulate model_provider = "amazon-bedrock" in ~/.codex/config.toml.
    OpenAICodexProvider.bedrockDetectionOverride = () => true;

    const startThread = vi.fn((config: { model: string }) => ({
      id: 'thread-bedrock',
      runStreamed: async () => ({
        events: createAsyncEventStream([
          {
            type: 'item.completed',
            item: { type: 'agent_message', text: 'bedrock model mapped' },
          },
        ]),
      }),
    }));

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({
            Codex: class {
              startThread = startThread;
              resumeThread = vi.fn();
            },
          }) as any,
      }
    );

    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5.6-luna' });

    for await (const _chunk of provider.sendMessage('bedrock', undefined, 'session-bedrock', [], process.cwd())) {
      // drain
    }

    expect(startThread).toHaveBeenCalledTimes(1);
    const bedrockArgs = (startThread.mock.calls as unknown as [Record<string, unknown>][])[0][0];
    // Bedrock's OpenAI-compatible endpoint requires the `openai.` namespace.
    expect(bedrockArgs.model).toBe('openai.gpt-5.6-luna');
  });

  it('only treats a top-level model_provider as selecting Bedrock', () => {
    const select = OpenAICodexProvider.codexConfigSelectsBedrock;
    expect(select('model = "gpt-5.6-luna"\nmodel_provider = "amazon-bedrock" # aws\n')).toBe(true);
    // A Bedrock profile that is defined but not active must not namespace ids.
    expect(select('model = "gpt-5.6-luna"\n\n[profiles.aws]\nmodel_provider = "amazon-bedrock"\n')).toBe(false);
    expect(select('model_provider = "openai"\n')).toBe(false);
  });

  it('supports direct handleToolCall execution through the shared tool handler', async () => {
    const provider = new OpenAICodexProvider({ apiKey: 'test-key' });
    provider.registerToolHandler({
      executeTool: async () => ({ ok: true }),
    });

    const result = await provider.handleToolCall({
      name: 'readFile',
      arguments: { path: 'README.md' },
    });

    expect(result.success).toBe(true);
    expect(result.result).toEqual({ ok: true });
  });

  describe('buildCodexEnvironment (env-key hardening)', () => {
    it('strips ANTHROPIC_API_KEY and OPENAI_API_KEY from the composed child env', () => {
      const originalAnthropic = process.env.ANTHROPIC_API_KEY;
      const originalOpenAI = process.env.OPENAI_API_KEY;

      process.env.ANTHROPIC_API_KEY = 'sk-ant-leaked-from-shell';
      process.env.OPENAI_API_KEY = 'sk-leaked-from-shell';

      OpenAICodexProvider.setShellEnvironmentLoader(() => ({
        ANTHROPIC_API_KEY: 'sk-ant-leaked-from-shellenv',
        OPENAI_API_KEY: 'sk-leaked-from-shellenv',
        AWS_PROFILE: 'dev',
      }));
      OpenAICodexProvider.setEnhancedPathLoader(() => '/opt/homebrew/bin:/usr/bin');

      try {
        const env = (OpenAICodexProvider as any).buildCodexEnvironment() as Record<string, string> | null;

        expect(env).not.toBeNull();
        expect(env!.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env!.OPENAI_API_KEY).toBeUndefined();
        // Non-sensitive shell state still flows through
        expect(env!.AWS_PROFILE).toBe('dev');
        expect(env!.PATH).toBe('/opt/homebrew/bin:/usr/bin');
      } finally {
        if (originalAnthropic === undefined) {
          delete process.env.ANTHROPIC_API_KEY;
        } else {
          process.env.ANTHROPIC_API_KEY = originalAnthropic;
        }
        if (originalOpenAI === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = originalOpenAI;
        }
      }
    });
  });

  describe('Live Codex SDK integration', () => {
    const hasApiKey = !!process.env.OPENAI_API_KEY;
    const runProviderTests = process.env.RUN_AI_PROVIDER_TESTS === 'true';

    it.runIf(hasApiKey && runProviderTests)(
      'makes a real Codex SDK call and returns a valid response',
      async () => {
        const provider = new OpenAICodexProvider({
          apiKey: process.env.OPENAI_API_KEY!,
        });

        await provider.initialize({
          apiKey: process.env.OPENAI_API_KEY!,
          model: OpenAICodexProvider.getDefaultModel(),
          maxTokens: 256,
        });

        const responseChunks: any[] = [];
        for await (const chunk of provider.sendMessage(
          'What is 2 + 2? Reply with just the number.',
          undefined,
          'codex-live-test',
          [],
          process.cwd()
        )) {
          responseChunks.push(chunk);
          if (chunk.type === 'complete') {
            break;
          }
          if (chunk.type === 'error') {
            throw new Error(chunk.error || 'Codex live test failed');
          }
        }

        const textResponse = responseChunks
          .filter((chunk) => chunk.type === 'text')
          .map((chunk) => chunk.content || '')
          .join(' ');

        expect(responseChunks.some((chunk) => chunk.type === 'complete')).toBe(true);
        expect(textResponse).toContain('4');
      },
      120000
    );
  });

  describe('codex app-server auth gate', () => {
    function buildAppServerProvider() {
      const createSession = vi.fn(async () => ({
        id: 'thread-app-server-auth',
        platform: 'codex-app-server',
        raw: {},
      }));
      const sendMessage = vi.fn((_session, _message) => createAsyncEventStream([]));
      const protocol = {
        platform: 'codex-app-server',
        createSession,
        resumeSession: vi.fn(),
        forkSession: vi.fn(),
        sendMessage,
        abortSession: vi.fn(),
        cleanupSession: vi.fn(),
      } as any;

      const provider = new OpenAICodexProvider(
        {},
        {
          transport: 'app-server',
          protocol,
        },
      );
      return { provider, createSession, sendMessage };
    }

    beforeEach(() => {
      OpenAICodexProvider.setCodexAuthGate(null);
    });

    it('short-circuits with an isCodexAuthRequired error chunk when the gate reports requiresOpenaiAuth', async () => {
      const gate = vi.fn(async () => ({ requiresOpenaiAuth: true }));
      OpenAICodexProvider.setCodexAuthGate(gate);

      const { provider, createSession, sendMessage } = buildAppServerProvider();
      await provider.initialize({ model: 'openai-codex:gpt-5' });

      const chunks: any[] = [];
      for await (const chunk of provider.sendMessage('hi', undefined, 'session-auth-required', [], process.cwd())) {
        chunks.push(chunk);
      }

      expect(gate).toHaveBeenCalledTimes(1);
      const errorChunk = chunks.find((c) => c.type === 'error');
      expect(errorChunk).toBeDefined();
      expect(errorChunk.isCodexAuthRequired).toBe(true);
      expect(errorChunk.isAuthError).toBe(true);
      expect(errorChunk.error).toMatch(/sign in/i);
      expect(createSession).not.toHaveBeenCalled();
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('proceeds to createSession when the gate reports no auth required', async () => {
      const gate = vi.fn(async () => ({ requiresOpenaiAuth: false }));
      OpenAICodexProvider.setCodexAuthGate(gate);

      const { provider, createSession } = buildAppServerProvider();
      await provider.initialize({ model: 'openai-codex:gpt-5' });

      const chunks: any[] = [];
      for await (const chunk of provider.sendMessage('hi', undefined, 'session-auth-ok', [], process.cwd())) {
        chunks.push(chunk);
      }

      expect(gate).toHaveBeenCalledTimes(1);
      expect(chunks.some((c) => c.type === 'error' && c.isCodexAuthRequired)).toBe(false);
      expect(createSession).toHaveBeenCalledTimes(1);
    });

    it('falls through on gate failure instead of blocking the turn', async () => {
      const gate = vi.fn(async () => { throw new Error('gate exploded'); });
      OpenAICodexProvider.setCodexAuthGate(gate);

      const { provider, createSession } = buildAppServerProvider();
      await provider.initialize({ model: 'openai-codex:gpt-5' });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const chunks: any[] = [];
        for await (const chunk of provider.sendMessage('hi', undefined, 'session-gate-broken', [], process.cwd())) {
          chunks.push(chunk);
        }

        expect(gate).toHaveBeenCalledTimes(1);
        expect(chunks.some((c) => c.type === 'error' && c.isCodexAuthRequired)).toBe(false);
        expect(createSession).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});

// #1895: the ACP Codex menu is what the codex-acp adapter reports in its
// session/new answer (`models.availableModels`, ACP `SessionModelState`). The
// adapter embeds its own codex core, older than the bundled codex binary, so
// the bundled binary's model/list cannot stand in for it.
describe('OpenAICodexACPProvider model menu (#1895)', () => {
  beforeEach(() => {
    OpenAICodexACPProvider.resetReportedModels();
  });

  it('lists the models the adapter reported, keeping built-in limits as metadata', async () => {
    OpenAICodexACPProvider.recordReportedModels({
      currentModelId: 'gpt-5.4',
      availableModels: [
        { modelId: 'gpt-5.4', name: 'gpt-5.4', description: 'Latest frontier model' },
        { modelId: 'gpt-5.3-codex', name: 'gpt-5.3-codex' },
      ],
    });

    const models = await OpenAICodexACPProvider.getModels();

    expect(models).toEqual([
      { id: 'openai-codex-acp:gpt-5.4', name: 'gpt-5.4', provider: 'openai-codex-acp', contextWindow: 400000, maxTokens: 128000 },
      // Unknown to the built-in list: listed with the adapter's name and no
      // invented limits.
      { id: 'openai-codex-acp:gpt-5.3-codex', name: 'gpt-5.3-codex', provider: 'openai-codex-acp' },
    ]);
  });

  it('keeps the last reported list when a later session reports nothing usable', async () => {
    OpenAICodexACPProvider.recordReportedModels({ currentModelId: 'gpt-5.4', availableModels: [{ modelId: 'gpt-5.4', name: 'GPT-5.4' }] });
    OpenAICodexACPProvider.recordReportedModels(null);
    OpenAICodexACPProvider.recordReportedModels({ currentModelId: 'x', availableModels: [] });
    OpenAICodexACPProvider.recordReportedModels({ availableModels: [{ name: 'no id' }] });

    expect((await OpenAICodexACPProvider.getModels()).map((model) => model.id)).toEqual(['openai-codex-acp:gpt-5.4']);
  });

  it('falls back to the built-in list before any session has reported', async () => {
    const ids = (await OpenAICodexACPProvider.getModels()).map((model) => model.id);
    expect(ids).toContain('openai-codex-acp:gpt-5.6-sol');
    expect(ids.length).toBeGreaterThan(1);
  });

  it('reports whether the list changed so the cached menu can be dropped', () => {
    const report = { currentModelId: 'gpt-5.4', availableModels: [{ modelId: 'gpt-5.4', name: 'GPT-5.4' }] };
    expect(OpenAICodexACPProvider.recordReportedModels(report)).toBe(true);
    expect(OpenAICodexACPProvider.recordReportedModels(report)).toBe(false);
  });
});
