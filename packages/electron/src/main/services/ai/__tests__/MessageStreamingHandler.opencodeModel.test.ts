// @vitest-environment node

import { EventEmitter } from "events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pushChange: vi.fn(),
  getModelsForProvider: vi.fn(async (): Promise<unknown[]> => []),
  providerFactory: {
    getProvider: vi.fn(),
    createProvider: vi.fn(),
  },
  stateManager: {
    startSession: vi.fn(),
    updateActivity: vi.fn(),
    endSession: vi.fn(),
    isSessionActive: vi.fn(() => false),
    // No follow-up adopted the turn's query: the not-executing publish proceeds.
    getSessionState: vi.fn(() => undefined),
    subscribe: vi.fn(() => () => {}),
  },
}));

// MessageStreamingHandler pulls in most of the main process. Everything below
// exists only to let it import; nothing here is under test.
vi.mock("electron", async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
}));

vi.mock("@nimbalyst/runtime/ai/server", () => ({
  ProviderFactory: mocks.providerFactory,
  ModelRegistry: {
    getModelsForProvider: mocks.getModelsForProvider,
    getDefaultModel: vi.fn(),
  },
  OpenAICodexProvider: {
    normalizeModelSelection: vi.fn((model: string) => model),
  },
  isAgentProvider: vi.fn((provider: string) => provider === "opencode" || provider === "openai-codex"),
  onAgentMessageBatch: vi.fn(() => vi.fn()),
  buildMetaAgentSystemPrompt: vi.fn(),
  buildDevAgentSystemPrompt: vi.fn(),
}));

vi.mock("@nimbalyst/runtime/ai/server/SessionStateManager", () => ({
  getSessionStateManager: vi.fn(() => mocks.stateManager),
}));

vi.mock("@nimbalyst/runtime/ai/server/utils/errorDetection", () => ({
  isBedrockToolSearchError: vi.fn(() => false),
}));

vi.mock("@nimbalyst/runtime/ai/server/effortLevels", () => ({
  resolveSessionEffortLevel: vi.fn(() => undefined),
  resolveThinkingMode: vi.fn(() => undefined),
}));

vi.mock("@nimbalyst/runtime/storage/repositories/AISessionsRepository", () => ({
  AISessionsRepository: { get: vi.fn() },
}));

vi.mock("@nimbalyst/runtime/ai/modelConstants", () => ({
  resolveClaudeCodeParentContextWindow: vi.fn(),
}));

vi.mock("@nimbalyst/runtime/types/MCPServerConfig", () => ({
  buildMcpSessionStatusSnapshot: vi.fn(() => ({})),
}));

vi.mock("../tools", () => ({
  toolRegistry: { getAll: vi.fn(() => []) },
}));

vi.mock("../providerResolution", () => ({
  resolveExtensionAgentRef: vi.fn(() => null),
  // OpenCode discovers its tools over MCP, so it is not a tool-loop provider.
  usesHostSuppliedToolLoop: vi.fn(() => false),
}));

vi.mock("../../../extensions/AgentProviderRegistry", () => ({
  getAgentProviderRegistry: vi.fn(),
}));

vi.mock("../../SoundNotificationService", () => ({
  SoundNotificationService: {
    getInstance: vi.fn(() => ({ playCompletionSound: vi.fn() })),
  },
}));

vi.mock("../../NotificationService", () => ({
  notificationService: { showNotification: vi.fn() },
}));

vi.mock("../../../../shared/notificationTitle", () => ({
  composeNotificationTitle: vi.fn(),
}));

vi.mock("../../../utils/logger", () => ({
  logger: {
    ai: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    main: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  },
}));

vi.mock("../../../window/WindowManager", () => ({
  windowStates: new Map(),
  findWindowByWorkspace: vi.fn(() => null),
}));

vi.mock("../../SessionFileTracker", () => ({
  sessionFileTracker: { trackUserMessage: vi.fn(), trackToolExecution: vi.fn() },
}));

vi.mock("../../CodexEditWindowRegistry", () => ({
  codexEditWindowRegistry: { clearSession: vi.fn() },
  shouldOpenCodexEditWindow: vi.fn(() => false),
}));

vi.mock("../../ToolCallMatcher", () => ({
  toolCallMatcher: { matchSession: vi.fn(async () => 0) },
  unwrapShellCommand: vi.fn(),
}));

vi.mock("../../FeatureUsageService.ts", () => ({
  FeatureUsageService: {
    getInstance: vi.fn(() => ({ recordUsage: vi.fn() })),
  },
  FEATURES: {
    AI_PROMPT_SUBMITTED: "ai_prompt_submitted",
  },
}));

vi.mock("../../ToolUsageService", () => ({
  ToolUsageService: { getInstance: vi.fn() },
}));

vi.mock("../../../HistoryManager", () => ({
  historyManager: {},
}));

vi.mock("../../../file/WorkspaceEventBus", () => ({
  addGitignoreBypass: vi.fn(),
}));

vi.mock("../../SyncManager", () => ({
  getSyncProvider: vi.fn(() => ({ pushChange: mocks.pushChange })),
  isDesktopTrulyAway: vi.fn(() => false),
}));

vi.mock("../mobilePushRequest", () => ({
  requestMobilePush: vi.fn(),
}));

vi.mock("../supersedeOpenQuestions", () => ({
  supersedeOpenQuestions: vi.fn(async () => ({ superseded: [], skipped: [] })),
}));
vi.mock("../pendingPromptPersistence", () => ({
  setSessionPendingPrompt: vi.fn(),
  hasSessionPendingPrompt: vi.fn(() => false),
  onPendingPromptCleared: vi.fn(() => () => {}),
}));
vi.mock('../sessionInboxService', () => ({
  sessionInbox: { current: vi.fn(), begin: vi.fn(), end: vi.fn(async () => {}) },
}));
vi.mock('../../../mcp/httpServer', () => ({ updateDocumentState: vi.fn(), registerWorkspaceWindow: vi.fn() }));

vi.mock("../../AgentWorkflowService", () => ({
  getAgentWorkflowService: vi.fn(() => ({ ensureCodexExports: vi.fn(async () => {}) })),
}));

vi.mock("../../../mcp/metaAgentServer", () => ({
  getMetaAgentOpenAITools: vi.fn(),
}));

vi.mock("../../../mcp/devAgentTools", () => ({
  getDevAgentOpenAITools: vi.fn(),
  resolveDevToolScope: vi.fn(),
}));

vi.mock("../../MetaAgentService", () => ({
  MetaAgentService: { getInstance: vi.fn() },
}));

vi.mock("../wikiSkillAvailability", () => ({ isWikiSkillAvailable: () => false }));

vi.mock("../../../utils/store", () => ({
  getDefaultEffortLevel: vi.fn(() => undefined),
  getDefaultEffortLevelForModel: vi.fn(() => undefined),
  getDefaultThinkingMode: vi.fn(() => undefined),
  getAppSetting: vi.fn(() => undefined),
  shouldShowCommunityPopup: vi.fn(() => false),
  markCommunityPopupShown: vi.fn(),
  wasCommunityPopupShownThisLaunch: vi.fn(() => false),
  incrementCompletedSessionsWithTools: vi.fn(),
}));

vi.mock("../childSessionTakeover", () => ({
  disableParentNotificationsAfterDirectTakeover: vi.fn(),
}));

vi.mock("../sessionSettlePolicy", () => ({
  shouldSettleUnterminatedTurn: vi.fn(() => false),
}));

vi.mock("../../tutorial/tutorialAnalytics", () => ({
  captureTutorialMilestone: vi.fn(),
}));

import { MessageStreamingHandler } from "../MessageStreamingHandler";
import { inferWorktreePathFromCommand, inferWorktreePathFromFilePath } from "../worktreeInference";
import { parseActionPromptsFile } from "../../ActionPromptParser";
import { ModelRegistry } from "@nimbalyst/runtime/ai/server/ModelRegistry";
import { logger } from '../../../utils/logger';
import { resolveClaudeCodeParentContextWindow } from '@nimbalyst/runtime/ai/modelConstants';
import { resetPushOutcomeWarnings } from '@nimbalyst/runtime/sync/pushOutcome';

/**
 * OpenCode replaces its whole config on every `initialize`, which is how the
 * session model was lost in #730. This records both the initialize calls and
 * the config in force at the request boundary, which is what the turn runs.
 */
class RecordingProvider extends EventEmitter {
  config: Record<string, unknown> = {};
  initializeConfigs: Array<Record<string, unknown>> = [];
  requestConfigs: Array<Record<string, unknown>> = [];
  requestContexts: Array<Record<string, unknown>> = [];

  constructor(private readonly chunks: Array<Record<string, unknown>> = []) {
    super();
  }

  async initialize(config: Record<string, unknown>) {
    this.initializeConfigs.push(config);
    this.config = config;
  }

  registerToolHandler() {}

  getCapabilities() {
    return { supportsFileTools: true };
  }

  async *sendMessage(_message = "", context: Record<string, unknown> = {}) {
    this.requestContexts.push(context);
    this.requestConfigs.push(this.config);
    for (const chunk of this.chunks) yield chunk;
  }
}

function openCodeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "opencode-session",
    provider: "opencode",
    model: "opencode:anthropic/claude-sonnet-4",
    providerConfig: {},
    messages: [{ role: "assistant", content: "Existing turn", timestamp: 1 }],
    workspacePath: "/workspace",
    ...overrides,
  };
}

async function runTurn(options: {
  session: Record<string, unknown>;
  provider: RecordingProvider;
  sessionManager?: Record<string, unknown>;
  adoptWorktreeForSession?: (session: any, worktreePath: string) => Promise<void>;
}) {
  mocks.providerFactory.createProvider.mockReturnValue(options.provider);

  const service = {
    sessionManager: {
      loadSession: vi.fn(async () => options.session),
      addMessage: vi.fn(),
      ...options.sessionManager,
    },
    analytics: { sendEvent: vi.fn() },
    sendMessageHandler: null,
    processingQueuedPromptIds: new Set(),
    matchDebounceTimers: new Map(),
    sessionsProcessingQueue: new Set(),
    documentContextService: {
      prepareContext: vi.fn(() => ({ documentContext: {}, userMessageAdditions: {} })),
    },
    hooklessWatcher: {
      ensureForSession: vi.fn(),
      stopForSession: vi.fn(),
      scheduleStop: vi.fn(),
    },
    getSettingsStore: vi.fn(),
    getNormalizedProviderSettings: () => ({ opencode: { hiddenModels: ['opencode:vendor/alpha-5'] } }),
    getApiKeyForProvider: vi.fn(() => undefined),
    buildClaudeCodeRuntimeConfig: vi.fn(),
    tryDispatchNextQueuedPrompt: vi.fn(async () => false),
    requestQueueDrive: vi.fn(),
    createToolHandler: vi.fn(() => vi.fn()),
    inferWorktreePathFromCommand,
    inferWorktreePathFromFilePath,
    adoptWorktreeForSession: options.adoptWorktreeForSession,
  };

  await new MessageStreamingHandler(service as never).handle(
    { sender: { id: 7, isDestroyed: vi.fn(() => false), send: vi.fn() } } as never,
    "Prompt",
    undefined,
    options.session.id as string,
    options.session.workspacePath as string
  );
}

describe("MessageStreamingHandler Codex speed", () => {
  it.each([
    ["gpt-6.3", "priority", "priority"],
    ["gpt-6.3", "default", "default"],
    ["gpt-6.3", null, undefined],
    ["gpt-6.3", "other", undefined],
    ["gpt-6.2", "priority", undefined],
    ["gpt-6.1", "default", undefined],
  ])("checks %s against the current catalog before applying %s", async (model, tier, expected) => {
    mocks.providerFactory.getProvider.mockReturnValue(null);
    mocks.getModelsForProvider.mockResolvedValueOnce([
      { id: "openai-codex:gpt-6.3", supportsCodexFast: true },
      { id: "openai-codex:gpt-6.2" },
    ]);
    const provider = new RecordingProvider();
    await runTurn({
      session: openCodeSession({
        id: "codex-speed", provider: "openai-codex", model: `openai-codex:${model}`,
        metadata: { codexServiceTier: tier },
      }),
      provider,
    });
    expect(provider.requestContexts).toHaveLength(1);
    expect(provider.requestContexts[0].codexServiceTier).toBe(expected);
    expect(provider.requestConfigs[0]).not.toHaveProperty("codexServiceTier");
  });
});

describe("MessageStreamingHandler OpenCode turn config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
  });

  it("keeps the selected model through the final per-turn provider initialization", async () => {
    // #730 regressed because #800's final shared refresh replaced OpenCode's
    // whole config without the model.
    const provider = new RecordingProvider();
    const session = openCodeSession({ providerConfig: { maxTokens: 4096, temperature: 0.2 } });

    await runTurn({ session, provider });

    const expectedConfig = {
      apiKey: undefined,
      model: "anthropic/claude-sonnet-4",
      maxTokens: 4096,
      temperature: 0.2,
    };
    expect(provider.initializeConfigs).toEqual([expectedConfig, expectedConfig]);
    expect(provider.config).toBe(provider.initializeConfigs[1]);
    expect(provider.requestConfigs).toEqual([expectedConfig]);
    expect(mocks.providerFactory.createProvider).toHaveBeenCalledWith("opencode", session.id);
  });

  it("resolves an action's versionless selection at send time and keeps the saved choice", async () => {
    const catalog = vi.spyOn(ModelRegistry, 'getModelsForProvider').mockResolvedValue(
      ['vendor/alpha-4.9', 'other/alpha-8', 'vendor/alpha-4.10', 'vendor/alpha-5'].map(name =>
        ({ provider: 'opencode', name, id: 'opencode:' + name })),
    );
    try {
      const { actions } = parseActionPromptsFile('## Review\nmodel: opencode:vendor/alpha\n\nReview this.');
      const session = openCodeSession({ model: actions[0].config?.model });
      const provider = new RecordingProvider();
      await runTurn({ session, provider });
      expect(provider.requestConfigs[0].model).toBe('vendor/alpha-4.10');
      expect(session.model).toBe('opencode:vendor/alpha');
    } finally {
      catalog.mockRestore();
    }
  });

  it("carries the session role into the config the turn actually runs with", async () => {
    const provider = new RecordingProvider();

    await runTurn({
      session: openCodeSession({
        id: "opencode-role-session",
        metadata: { opencodeAgent: "plan" },
      }),
      provider,
    });

    expect(provider.requestConfigs).toEqual([
      expect.objectContaining({ model: "anthropic/claude-sonnet-4", agentRole: "plan" }),
    ]);
  });
});

describe("MessageStreamingHandler provisional title", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
  });

  it("titles a fresh session from its first prompt but keeps a title its caller assigned", async () => {
    const updateSessionTitle = vi.fn();
    for (const [id, hasBeenNamed] of [["fresh-session", false], ["caller-named-session", true]] as const) {
      await runTurn({
        session: openCodeSession({ id, messages: [], hasBeenNamed }),
        provider: new RecordingProvider(),
        sessionManager: { updateSessionTitle },
      });
    }

    expect(updateSessionTitle.mock.calls).toEqual([
      ["fresh-session", "Prompt", { force: true, markAsNamed: false }],
    ]);
  });
});

describe("MessageStreamingHandler OpenCode context usage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
  });

  it("persists usage with the resolved model context denominator", async () => {
    const updateSessionTokenUsage = vi.fn();

    await runTurn({
      session: openCodeSession({ id: "opencode-usage-session" }),
      provider: new RecordingProvider([{
        type: "complete",
        isComplete: true,
        usage: { input_tokens: 1_000, output_tokens: 200, total_tokens: 1_200 },
        contextFillTokens: 12_500,
        contextWindow: 200_000,
      }]),
      sessionManager: { updateSessionTokenUsage },
    });

    expect(updateSessionTokenUsage).toHaveBeenCalledWith("opencode-usage-session", {
      inputTokens: 1_000,
      outputTokens: 200,
      totalTokens: 1_200,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      contextWindow: 200_000,
      currentContext: { tokens: 12_500, contextWindow: 200_000 },
    });
  });

  it("drops the context reading that a compaction just invalidated", async () => {
    // The fill this turn reports is measured on the pre-boundary conversation,
    // so it is as stale as the stored one. Showing nothing until a turn
    // measures the summary beats leaving the session reading 90% after the one
    // action whose purpose is reducing context.
    const updateSessionTokenUsage = vi.fn();

    await runTurn({
      session: openCodeSession({
        id: "opencode-compaction-session",
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          contextWindow: 200_000,
          currentContext: { tokens: 180_000, contextWindow: 200_000 },
        },
      }),
      provider: new RecordingProvider([{
        type: "complete",
        isComplete: true,
        usage: { input_tokens: 100, output_tokens: 20 },
        contextFillTokens: 180_000,
        contextWindow: 200_000,
        contextCompacted: true,
      }]),
      sessionManager: { updateSessionTokenUsage },
    });

    const persisted = updateSessionTokenUsage.mock.calls[0][1];
    expect(persisted.currentContext).toBeUndefined();
    // The denominator goes too, or the meter divides cumulative spend by the
    // window and reports a confident percentage that was never measured.
    expect(persisted.contextWindow).toBeUndefined();
    // Compaction reset the context, not what the session has spent.
    expect(persisted.totalTokens).toBe(132);
  });
});

describe("MessageStreamingHandler worktree adoption from Bash", () => {
  let root: string;
  let workspacePath: string;
  let worktree: string;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nim-worktree-adoption-"));
    workspacePath = path.join(root, "app");
    worktree = path.join(`${workspacePath}_worktrees`, "task");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /**
   * Runs one turn whose Bash calls start and finish as `steps` says, and records
   * each adoption. `adopt` runs before the session is moved and `attachWatcher`
   * after, in the order AIService does it.
   */
  async function adoptions(
    steps: (step: (type: string, toolCall: Record<string, unknown>) => Record<string, unknown>) => Generator<Record<string, unknown>>,
    adopt: (worktreePath: string) => void = () => {},
    attachWatcher: (worktreePath: string) => void = () => {},
    log: string[] = [],
  ) {
    class BashProvider extends RecordingProvider {
      async *sendMessage() {
        for (const chunk of steps((type, toolCall) => ({ type, toolCall }))) {
          yield chunk;
          log.push(`${chunk.type} handled`);
        }
      }
    }
    await runTurn({
      session: openCodeSession({ id: "worktree-session", workspacePath }),
      provider: new BashProvider(),
      adoptWorktreeForSession: async (session, worktreePath) => {
        if (session.worktreePath === worktreePath) return;
        adopt(worktreePath);
        session.worktreePath = worktreePath;
        log.push(`adopted ${path.basename(worktreePath)}`);
        attachWatcher(worktreePath);
      },
    });
    return log;
  }

  const bash = (command: string, id = "call-1"): Record<string, unknown> => ({ id, name: "Bash", arguments: { command } });

  it("adopts a worktree the command created when its result arrives, not before", async () => {
    const log = await adoptions(function* (step) {
      const call = bash(`mkdir -p ${worktree}`);
      yield step("tool_call", call);
      fs.mkdirSync(worktree, { recursive: true });
      call.result = "done";
      yield step("tool_result", call);
    });
    expect(log).toEqual(["tool_call handled", "adopted task", "tool_result handled"]);
  });

  it("does not adopt from a command that failed", async () => {
    const log = await adoptions(function* (step) {
      const call = bash(`mkdir -p ${worktree} && false`);
      yield step("tool_call", call);
      fs.mkdirSync(worktree, { recursive: true });
      Object.assign(call, { result: "exit 1", isError: true });
      yield step("tool_result", call);
    });
    expect(log).toEqual(["tool_call handled", "tool_result handled"]);
  });

  it("does not return to an earlier worktree when its command finishes last", async () => {
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(`${worktree}-2`);
    const log = await adoptions(function* (step) {
      const slow = bash(`cd ${worktree} && sleep 5`);
      yield step("tool_call", slow);
      yield step("tool_call", bash(`cd ${worktree}-2 && ls`, "call-2"));
      slow.result = "done";
      yield step("tool_result", slow);
    });
    expect(log).toEqual(["adopted task", "tool_call handled", "adopted task-2", "tool_call handled", "tool_result handled"]);
  });

  it.each([
    ["names an existing worktree", true],
    ["creates another worktree and finishes first", false],
  ])("does not move to a worktree created by an earlier command when a later one %s", async (_, exists) => {
    const later = `${worktree}-later`;
    if (exists) fs.mkdirSync(later, { recursive: true });
    const log = await adoptions(function* (step) {
      const slow = bash(`mkdir -p ${worktree}`);
      yield step("tool_call", slow);
      const second = bash(`mkdir -p ${later}`, "call-2");
      yield step("tool_call", second);
      fs.mkdirSync(later, { recursive: true });
      second.result = "done";
      yield step("tool_result", second);
      fs.mkdirSync(worktree, { recursive: true });
      slow.result = "done";
      yield step("tool_result", slow);
    });
    expect(log.filter((entry) => entry.startsWith("adopted"))).toEqual(["adopted task-later"]);
    expect(log.filter((entry) => entry === "tool_result handled")).toHaveLength(2);
  });

  /** A command creates `worktree` and finishes after `selectLater` moved the session to an existing one. */
  function* lateCreation(
    step: (type: string, toolCall: Record<string, unknown>) => Record<string, unknown>,
    selectLater: (target: string) => Record<string, unknown>,
  ) {
    const slow = bash(`mkdir -p ${worktree}`);
    yield step("tool_call", slow);
    fs.mkdirSync(`${worktree}-b`, { recursive: true });
    yield selectLater(`${worktree}-b`);
    fs.mkdirSync(worktree, { recursive: true });
    slow.result = "done";
    yield step("tool_result", slow);
  }
  const fileChange = (target: string) => ({
    type: "pre_edit_snapshot",
    preEditSnapshot: { toolUseId: "edit-1", authoritative: true, entries: [{ path: path.join(target, "a.ts"), content: "" }] },
  });
  const failFor = (name: string, message: string) => (worktreePath: string) => {
    if (path.basename(worktreePath) === name) throw new Error(message);
  };

  it("does not move away from a worktree a later command selected before its watcher failed", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = await adoptions(
      (step) => lateCreation(step, (target) => step("tool_call", bash(`cd ${target} && ls`, "call-2"))),
      undefined,
      failFor("task-b", "watcher failed"),
    );
    expect(log).toEqual(["tool_call handled", "adopted task-b", "tool_call handled", "tool_result handled"]);
    expect(consoleError.mock.calls.flat().map(String)).toContain("Error: watcher failed");
  });

  it("adopts a created worktree when a later command failed before it selected one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = await adoptions(
      (step) => lateCreation(step, (target) => step("tool_call", bash(`cd ${target} && ls`, "call-2"))),
      failFor("task-b", "database unavailable"),
    );
    expect(log).toEqual(["tool_call handled", "tool_call handled", "adopted task", "tool_result handled"]);
  });

  it("does not move away from a worktree a later file change selected", async () => {
    const log = await adoptions((step) => lateCreation(step, fileChange));
    expect(log).toEqual(["tool_call handled", "adopted task-b", "pre_edit_snapshot handled", "tool_result handled"]);
  });

  // This error is not caught per chunk, so no older result can follow it.
  it("ends the turn on the worktree a file change selected when its watcher failed", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const log: string[] = [];
    await expect(adoptions((step) => lateCreation(step, fileChange), undefined, failFor("task-b", "watcher failed"), log))
      .rejects.toThrow("watcher failed");
    expect(log).toEqual(["tool_call handled", "adopted task-b"]);
    expect(consoleError.mock.calls.flat().map(String)).toContain("Error: watcher failed");
  });

  it("finishes the turn when adoption on a result fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = await adoptions(function* (step) {
      const call = bash(`mkdir -p ${worktree}`);
      yield step("tool_call", call);
      fs.mkdirSync(worktree, { recursive: true });
      yield step("tool_result", call);
    }, () => { throw new Error("database unavailable"); });
    expect(log).toEqual(["tool_call handled", "tool_result handled"]);
  });
});

describe('stream publication warnings', () => {
  class MetadataProvider extends RecordingProvider {
    async *sendMessage() {
      this.emit('session:metadata-updated', { sessionId: 'sync-session', metadata: { phase: 'implementing' } });
      yield* super.sendMessage();
    }
  }
  class RejectingProvider extends MetadataProvider {
    async *sendMessage(): AsyncGenerator<Record<string, unknown>> {
      yield* super.sendMessage();
      throw new Error('stream rejected');
    }
  }
  const chunks = [
    { type: 'context_usage', contextFillTokens: 100, contextWindow: 200000 },
    { type: 'complete', isComplete: true, usage: { input_tokens: 100, output_tokens: 10 },
      modelUsage: { sonnet: { contextWindow: 200000 } }, contextFillTokens: 110, contextWindow: 200000 },
  ];
  function turn(provider: RecordingProvider, providerType = 'opencode') {
    return runTurn({
      session: openCodeSession({ id: 'sync-session', provider: providerType,
        tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextWindow: 200000 } }),
      provider, sessionManager: { updateSessionTokenUsage: vi.fn() },
    });
  }
  function expectWarnings(count: number) {
    expect(mocks.pushChange).toHaveBeenCalledTimes(count);
    expect(logger.main.warn).toHaveBeenCalledTimes(count);
    for (let i = 1; i <= count; i++) {
      expect(logger.main.warn).toHaveBeenCalledWith(expect.stringContaining(`session sync-session: disconnected-${i}`));
    }
  }
  beforeEach(() => {
    vi.clearAllMocks();
    resetPushOutcomeWarnings();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    vi.mocked(resolveClaudeCodeParentContextWindow).mockReturnValue(200000);
    let publication = 0;
    mocks.pushChange.mockImplementation(async () => ({ published: false, reason: `disconnected-${++publication}` }));
  });
  it('reports all five publications during an OpenCode turn', async () => {
    await turn(new MetadataProvider(chunks));
    expectWarnings(5);
  });
  it('reports all five publications during a Claude turn', async () => {
    await turn(new MetadataProvider(chunks), 'claude-code');
    expectWarnings(5);
  });
  it('reports three publications when the provider emits an error', async () => {
    await turn(new MetadataProvider([{ type: 'error', error: 'turn failed' }]));
    expectWarnings(3);
  });
  it('reports three publications and preserves the stream rejection', async () => {
    await expect(turn(new RejectingProvider())).rejects.toThrow('stream rejected');
    expectWarnings(3);
  });
  it('does not block provider execution or chunks behind execution-state and live-context publishes', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    mocks.pushChange.mockImplementation(async (_id, change) => {
      if (change.metadata.isExecuting === true || change.metadata.currentContext) await pending;
      return { published: true };
    });
    let finished = false;
    const running = turn(new RecordingProvider([chunks[0]])).then(() => { finished = true; });
    await vi.waitFor(() => expect(finished).toBe(true));
    expect(mocks.pushChange).toHaveBeenCalledTimes(3);
    release();
    await running;
  });
});
