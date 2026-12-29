// @vitest-environment node

import { EventEmitter } from "events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  decrypt: vi.fn(async (attachments: unknown[]) => attachments),
  cancelResume: vi.fn(async () => {}),
  pushChange: vi.fn(),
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
  app: (await import("../../../../../test-stubs/privateUserData")).testApp,
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
}));

vi.mock("@nimbalyst/runtime/ai/server", () => ({
  ProviderFactory: mocks.providerFactory,
  ModelRegistry: {
    getModelsForProvider: vi.fn(async () => []),
    getDefaultModel: vi.fn(),
  },
  OpenAICodexProvider: {
    normalizeModelSelection: vi.fn((model: string) => model),
  },
  isAgentProvider: vi.fn((provider: string) => provider === "opencode"),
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
  sessionFileTracker: { trackUserMessage: vi.fn() },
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
  decryptMobileAttachments: mocks.decrypt,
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
vi.mock("../sessionInboxService", () => ({
  sessionInbox: {
    current: vi.fn(),
    begin: vi.fn(),
    end: vi.fn(async () => {}),
  },
}));
vi.mock("../../../mcp/httpServer", () => ({
  updateDocumentState: vi.fn(),
  registerWorkspaceWindow: vi.fn(),
}));

vi.mock("../../AgentWorkflowService", () => ({
  getAgentWorkflowService: vi.fn(),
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

vi.mock("../usageLimitAutoResume", () => ({
  cancelUsageLimitResume: mocks.cancelResume,
  maybeScheduleUsageLimitResume: vi.fn(),
}));

vi.mock("../../externalSessions/ExternalSessionService", () => ({
  claimExternalSessionForLocalExecution: mocks.claim,
}));

import { MessageStreamingHandler } from "../MessageStreamingHandler";
import {
  SessionProcessingGuard,
  tryClaimAndDispatchNextQueuedPrompt,
  type ClaimedQueuedPrompt,
} from "../queuedPromptDispatcher";
import { beginSessionStop } from "../sessionStopGeneration";
import { QUEUED_PROMPT_STOPPED_MESSAGE } from "../../PGLiteQueuedPromptsStore";
import { logger } from "../../../utils/logger";
import { resolveClaudeCodeParentContextWindow } from "@nimbalyst/runtime/ai/modelConstants";
import { resetPushOutcomeWarnings } from "@nimbalyst/runtime/sync/pushOutcome";

/**
 * OpenCode replaces its whole config on every `initialize`, which is how the
 * session model was lost in #730. This records both the initialize calls and
 * the config in force at the request boundary, which is what the turn runs.
 */
class RecordingProvider extends EventEmitter {
  config: Record<string, unknown> = {};
  initializeConfigs: Array<Record<string, unknown>> = [];
  requestConfigs: Array<Record<string, unknown>> = [];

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

  async *sendMessage() {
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
      prepareContext: vi.fn(() => ({
        documentContext: {},
        userMessageAdditions: {},
      })),
    },
    hooklessWatcher: {
      ensureForSession: vi.fn(),
      stopForSession: vi.fn(),
      scheduleStop: vi.fn(),
    },
    getSettingsStore: vi.fn(),
    getApiKeyForProvider: vi.fn(() => undefined),
    buildClaudeCodeRuntimeConfig: vi.fn(),
    tryDispatchNextQueuedPrompt: vi.fn(async () => false),
    requestQueueDrive: vi.fn(),
    createToolHandler: vi.fn(() => vi.fn()),
  };

  await new MessageStreamingHandler(service as never).handle(
    {
      sender: { id: 7, isDestroyed: vi.fn(() => false), send: vi.fn() },
    } as never,
    "Prompt",
    undefined,
    options.session.id as string,
    options.session.workspacePath as string
  );
}

describe("MessageStreamingHandler external ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    mocks.claim.mockResolvedValue(undefined);
  });
  it("refuses to run a turn on a workstream container before any provider or transcript side effect", async () => {
    const provider = new RecordingProvider();
    const addMessage = vi.fn();
    await expect(runTurn({
      session: openCodeSession({ id: "ws", provider: "claude-code", sessionType: "workstream" }),
      provider,
      sessionManager: { addMessage },
    })).rejects.toThrow(/workstream/);
    expect(addMessage).not.toHaveBeenCalled();
    expect(mocks.providerFactory.createProvider).not.toHaveBeenCalled();
    expect(provider.requestConfigs).toEqual([]);
  });
  it("aborts before user raw/provider side effects when the durable claim fails, then permits retry", async () => {
    const provider = new RecordingProvider();
    const addMessage = vi.fn();
    const session = openCodeSession({
      provider: "claude-code",
      providerConfig: { imported: true },
    });
    mocks.claim.mockRejectedValueOnce(new Error("takeover database failure"));
    await expect(
      runTurn({ session, provider, sessionManager: { addMessage } })
    ).rejects.toThrow("takeover database failure");
    expect(addMessage).not.toHaveBeenCalled();
    expect(mocks.providerFactory.createProvider).not.toHaveBeenCalled();
    expect(provider.requestConfigs).toHaveLength(0);
    await runTurn({ session, provider, sessionManager: { addMessage } });
    expect(mocks.claim).toHaveBeenCalledTimes(2);
    expect(addMessage).toHaveBeenCalledOnce();
    expect(provider.requestConfigs).toHaveLength(1);
  });
  it("awaits takeover before writing user raw messages", async () => {
    const provider = new RecordingProvider();
    const addMessage = vi.fn();
    let release!: () => void;
    mocks.claim.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const running = runTurn({
      session: openCodeSession({
        provider: "openai-codex-acp",
        providerConfig: { imported: true },
      }),
      provider,
      sessionManager: { addMessage },
    });
    await vi.waitFor(() => expect(mocks.claim).toHaveBeenCalledOnce());
    expect(addMessage).not.toHaveBeenCalled();
    release();
    await running;
    expect(addMessage).toHaveBeenCalledOnce();
  });
});

describe("MessageStreamingHandler execution state on the phone", () => {
  it.each([
    { name: "a wake turn already took over", leadBusy: true, published: false },
    { name: "no other turn is running", leadBusy: false, published: true },
  ])("at the end of a turn, when $name, publishes idle: $published", async ({ leadBusy, published }) => {
    vi.clearAllMocks();
    mocks.claim.mockResolvedValue(undefined);
    const provider = Object.assign(new RecordingProvider([{ type: "complete", isComplete: true }]), {
      willResumeAfterCompletion: () => true,
      isLeadBusy: () => leadBusy,
    });
    mocks.providerFactory.getProvider.mockReturnValue(provider);
    await runTurn({ session: openCodeSession({ provider: "claude-code" }), provider });
    expect(provider.requestConfigs).toHaveLength(1);
    const idle = mocks.pushChange.mock.calls.filter(([, change]) => change.metadata?.isExecuting === false);
    expect(idle.length > 0).toBe(published);
  });
});

// #1744 review round 2: a Stop that lands at an await in handle() before the
// queued prompt's message is recorded. handle() used to return normally
// without sending, and the dispatcher then marked the prompt completed,
// overwriting the stopped status Stop gave it. Rows here are the
// "SDK queue, Stop inside handle()" schedule in sessionStopEventOrder.md.
describe("MessageStreamingHandler queued prompt stopped inside handle() (#1744)", () => {
  type AwaitPoint =
    | "attachment decryption" | "session loading" | "external session claim" | "file watcher start"
    | "provider initialization, which then fails" | "usage-limit resume cancel, after setup finished";

  async function dispatchThroughHandle(stopAt: AwaitPoint | null) {
    vi.clearAllMocks();
    mocks.providerFactory.getProvider.mockReturnValue(null);
    mocks.claim.mockResolvedValue(undefined);
    const sessionId = `stop-in-handle-${stopAt ?? "none"}`;
    const provider = new RecordingProvider();
    mocks.providerFactory.createProvider.mockReturnValue(provider);
    const session = openCodeSession({ id: sessionId, providerConfig: { imported: true } });

    const status = new Map<string, string>([["p1", "pending"]]);
    const row: ClaimedQueuedPrompt = {
      id: "p1",
      prompt: "queued",
      // A phone attachment, so the decryption await runs.
      attachments: [{ encryptedData: "x", iv: "y" }],
    };
    const queueStore = {
      listPending: vi.fn(async () => (status.get("p1") === "pending" ? [row] : [])),
      claim: vi.fn(async () => {
        if (status.get("p1") !== "pending") return null;
        status.set("p1", "executing");
        return row;
      }),
      complete: vi.fn(async (id: string) => { status.set(id, "completed"); }),
      fail: vi.fn(async (id: string, message: string) => {
        status.set(id, message === QUEUED_PROMPT_STOPPED_MESSAGE ? "stopped" : "failed");
      }),
    };

    // What a Stop does at that point: the count and interval, and the sweep
    // rolling the undelivered claim back and marking it stopped.
    const addMessage = vi.fn();
    // The sweep is delivery-aware: once the message is recorded it marks the
    // row failed (delivered, unanswered), before that it stops it.
    const stopHere = async <T>(point: AwaitPoint, value: T): Promise<T> => {
      if (point === stopAt) {
        const end = beginSessionStop(sessionId);
        status.set("p1", addMessage.mock.calls.length > 0 ? "failed" : "stopped");
        end();
      }
      return value;
    };
    mocks.cancelResume.mockImplementation(() => stopHere("usage-limit resume cancel, after setup finished", undefined));
    let initCalls = 0;
    provider.initialize = async (config: Record<string, unknown>) => {
      provider.initializeConfigs.push(config);
      provider.config = config;
      if (stopAt === "provider initialization, which then fails" && initCalls++ === 0) {
        await stopHere("provider initialization, which then fails", undefined);
        throw new Error("connection reset");
      }
    };
    mocks.decrypt.mockImplementation((attachments: unknown[]) => stopHere("attachment decryption", attachments));
    mocks.claim.mockImplementation(() => stopHere("external session claim", undefined));
    const service = {
      sessionManager: {
        loadSession: vi.fn(() => stopHere("session loading", session)),
        addMessage,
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
        ensureForSession: vi.fn(() => stopHere("file watcher start", undefined)),
        stopForSession: vi.fn(),
        scheduleStop: vi.fn(),
      },
      getSettingsStore: vi.fn(),
      getApiKeyForProvider: vi.fn(() => undefined),
      buildClaudeCodeRuntimeConfig: vi.fn(),
      tryDispatchNextQueuedPrompt: vi.fn(async () => false),
      requestQueueDrive: vi.fn(),
      createToolHandler: vi.fn(() => vi.fn()),
    };
    const handler = new MessageStreamingHandler(service as never);
    const onPromptsStopped = vi.fn();
    const chainContinued = vi.fn(async () => {});
    await tryClaimAndDispatchNextQueuedPrompt({
      queueStore,
      processingSet: new SessionProcessingGuard(),
      sendMessageHandler: handler.handle,
      continueQueuedPromptChain: chainContinued,
      logError: vi.fn(),
      logInfo: vi.fn(),
      onPromptClaimed: vi.fn(),
      onPromptsStopped,
      startSession: async () => {},
      targetWindow: {
        isDestroyed: () => false,
        webContents: { id: 7, isDestroyed: () => false, send: vi.fn(), mainFrame: {} },
      } as unknown as Electron.BrowserWindow,
      sessionId,
      workspacePath: "/workspace",
      source: "stop-in-handle",
    });
    await vi.waitFor(() => expect(chainContinued).toHaveBeenCalled());
    return {
      status: status.get("p1"),
      recorded: addMessage.mock.calls.length > 0,
      sent: provider.requestConfigs.length > 0,
      listedStopped: onPromptsStopped.mock.calls.flatMap(([, rows]) => rows.map((r: { id: string }) => r.id)),
    };
  }

  it.each<[AwaitPoint | null, { status: string; recorded: boolean; sent: boolean; listedStopped: string[] }]>([
    ["attachment decryption", { status: "stopped", recorded: false, sent: false, listedStopped: ["p1"] }],
    ["session loading", { status: "stopped", recorded: false, sent: false, listedStopped: ["p1"] }],
    ["external session claim", { status: "stopped", recorded: false, sent: false, listedStopped: ["p1"] }],
    ["file watcher start", { status: "stopped", recorded: false, sent: false, listedStopped: ["p1"] }],
    ["provider initialization, which then fails", { status: "stopped", recorded: true, sent: false, listedStopped: ["p1"] }],
    ["usage-limit resume cancel, after setup finished", { status: "stopped", recorded: true, sent: false, listedStopped: ["p1"] }],
    [null, { status: "completed", recorded: true, sent: true, listedStopped: [] }],
  ])("Stop at %s", async (stopAt, expected) => {
    expect(await dispatchThroughHandle(stopAt)).toEqual(expected);
  });
});
