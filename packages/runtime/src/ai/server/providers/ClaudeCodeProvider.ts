/**
 * Claude Code provider using claude-agent-sdk with MCP support
 * Uses bundled SDK from package dependencies
 */

import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeMcpAppCapture, mcpAppRecords, type McpAppRecord, type McpAppServer } from './claudeCode/mcpAppCapture';
import { cancelMcpAppActions, McpAppApproval, mcpAppActionsForSession, supportsMcpAppTools, type McpAppActionPipe, type McpAppDispatchPolicy, type McpAppSessionActions, type McpAppToolCall } from './claudeCode/mcpAppActions';
import { CLAUDE_QUERY_EXIT_GRACE_MS, openMcpAppControlQuery } from './claudeCode/mcpAppControlQuery';
import { MCP_APP_CONTROL_PERMISSION_PREFIX } from '../permissions/permissionPromptPolicy';

// Query interface not properly exported by SDK, so we define it inline
interface Query extends AsyncGenerator<SDKMessage, void> {
  interrupt(): Promise<void>;
  setPermissionMode(mode: string): Promise<void>;
  setModel(model?: string): Promise<void>;
  streamInput(stream: AsyncIterable<any>): Promise<void>;
  mcpServerStatus(): Promise<McpServerStatusInfo[]>;
  readMcpResource: ReturnType<typeof query>['readMcpResource'];
  reconnectMcpServer(serverName: string): Promise<void>;
  /** Close the query and terminate the underlying CLI subprocess. */
  close(): void;
}

/** MCP server status as reported by the SDK */
export interface McpServerStatusInfo extends McpAppServer {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  error?: string;
  /** project | user | local | claudeai | managed */
  scope?: string;
  serverInfo?: { name: string; version: string };
  tools?: { name: string; description?: string; _meta?: Record<string, unknown> }[];
}
import { parse as parseShellCommand } from 'shell-quote';
import { randomUUID } from 'crypto';

import { BaseAgentProvider } from './BaseAgentProvider';
import {
  AIProviderType,
  DocumentContext,
  ProviderConfig,
  ProviderCapabilities,
  StreamChunk,
  AIModel,
  PermissionRequestContent,
  PermissionResponseContent,
  resolveClaudeCodeModelVariant,
} from '../types';
import {
  CLAUDE_CODE_SAFE_FALLBACK_MODEL,
} from '../../modelConstants';
import { buildClaudeAgentModelRows } from './claudeCode/claudeAgentModelRows';
import { withClaudeCustomModels } from '../../claudeCustomModels';
import type { InterruptTurnResult, SteerTurnResult } from '../AIProvider';
import { isBedrockToolSearchError } from '../utils/errorDetection';
import { AgentMessagesRepository } from '../../../storage/repositories/AgentMessagesRepository';
import { AISessionsRepository } from '../../../storage/repositories/AISessionsRepository';
import { TranscriptMigrationRepository } from '../../../storage/repositories/TranscriptMigrationRepository';
import { TeammateManager, type TeammateToLeadMessage } from './TeammateManager';
import path from 'path';
import type { ClaudeInstructionPreference } from '../../claudeInstructions';
import { buildClaudeCodeSystemPrompt, buildMetaAgentSystemPrompt, type MetaAgentWorkflowPreset } from '../../prompt';

import { SessionManager } from '../SessionManager';
import { parseBashForFileOps, hasShellChainingOperators, splitOnShellOperators } from '../permissions/BashCommandAnalyzer';

import { ToolPermissionService } from '../permissions/ToolPermissionService';
import { AgentToolHooks } from '../permissions/AgentToolHooks';
import { McpConfigService } from '../services/McpConfigService';
import { getMcpConfigService, isInternalMcpServerEnabled, areTrackerToolsEnabled, resolveTrackersWorkspacePath } from '../services/mcpServerConfig';
import {
  applyToolResultToToolCall,
  isSearchableAssistantChunk,
  isTransientClaudeCodeChunk,
  slimClaudeCodeChunkForStorage,
} from './claudeCode/toolChunkUtils';
import { capClaudeCodeChunkForStorage } from '../../../storage/toolOutputBudget';
import {
  INTERNAL_MCP_TOOLS,
  NIMBALYST_HANDLED_TOOLS,
  SDK_NATIVE_TOOLS,
  TEAM_TOOLS,
} from './claudeCode/toolPolicy';
import {
  buildBedrockToolErrorGuidance,
  detectResultChunkErrorFlags,
  extractResultChunkErrorMessage,
} from './claudeCode/resultChunkUtils';

import {
  ASK_USER_QUESTION_UNANSWERED_CAPABILITY,
  AskUserQuestionDismissedError,
  handleAskUserQuestionTool,
  pollForAskUserQuestionResponse,
  type PendingAskUserQuestionEntry,
} from './claudeCode/askUserQuestion';
import {
  handleAskUserQuestionViaSink,
  handleExitPlanModeViaSink,
  type ClaudeLiveDecision,
} from './claudeCode/decisionSinkAdapter';
import type { DecisionSink } from '../decisionSink';

import {
  resolveImmediateToolDecision as resolveImmediateToolDecisionHelper,
} from './claudeCode/immediateToolDecision';
import {
  authorizeCompoundBashCommand,
  createCompoundPartPreApprovalCheck,
  handleToolPermissionFallback as handleToolPermissionFallbackHelper,
  handleToolPermissionWithService as handleToolPermissionWithServiceHelper,
  type ToolPermissionOptions,
} from './claudeCode/toolAuthorization';
import { ClaudeCodeDeps, type HistoryManagerPort, type LateAnswerLoader } from './claudeCode/dependencyInjection';
import { buildSdkOptions, resolvePermissionMode, type PromptStreamController } from './claudeCode/sdkOptionsBuilder';
import { resolveEffectiveSessionMode } from './claudeCode/resolveEffectiveSessionMode';
import { resolveClaudeConfigDir } from './claudeCode/claudeConfigDir';
import {
  countRunningTasks,
  reapRunningTasks,
  resolvePromptEndDelay,
  resolveShellDrainMs,
  shouldDeferTeardownForSubagents,
  shouldExitDrain,
  classifyDrainOutcome,
  shouldSettleTaskFromToolResult,
  isBackgroundLaunchAcknowledgement,
  backgroundShellIdFromAcknowledgement,
  isLeadToolResultChunk,
  extractToolResultText,
  isNotificationFlushResult,
  shouldArmGraceTimerForResult,
  shouldContinueWithTaskResults,
  buildTaskResultContinuationMessage,
  summarizeBackgroundWait,
  type DrainExitCause,
  type TaskTerminalNotification,
} from './claudeCode/subagentDrain';
import {
  answersPushedMessage,
  awaitDrainHandoff,
  canAdoptDrainingQuery,
  DrainHandoff,
  LIVE_WAKE_TIMEOUT_MS,
  CLI_TURN_START_MS,
  CLI_STATE_EVIDENCE_MS,
  startsCliTurn,
  parkedUntilAborted,
  type AdoptedQuery,
} from './claudeCode/drainHandoff';
import {
  PROMPT_SUGGESTION_WAIT_MS,
  canAdoptAwaitingSuggestionQuery,
  extractPromptSuggestion,
  promptSuggestionWaitRemainingMs,
  shouldAwaitPromptSuggestion,
  wantsPromptSuggestion,
} from './claudeCode/promptSuggestionWait';
import { injectPendingTeammateMessages } from './claudeCode/teammateInjection';
import { hydrateTaskListItems, persistCurrentTaskList, persistCurrentTasks, persistCurrentTodos, stopStaleRunningTasks } from './claudeCode/sessionMetadataWrites';
import { adoptAcknowledgedLaunch, applySystemTaskChunk, recordBackgroundEvidence, type TrackedSystemTask } from './claudeCode/systemTaskChunks';
import {
  raceNextChunkWithStallWatchdog,
  resolveStreamStallMs,
  shouldArmStreamStallWatchdog,
} from './claudeCode/streamStallWatchdog';
import {
  buildStreamClosedContinuationMessage,
  classifyStreamClosedContinuation,
  extractStreamClosedToolName,
} from './claudeCode/streamClosedRecovery';
import { normalizeStructuredContextUsage } from '../utils/contextUsage';
import { createTurnState } from './claudeCode/turnState';
import { blockingUsageLimit, rateLimitMarker, usageLimitSystemMessage } from './claudeCode/usageLimit';
import { buildTurnQuery, loadClaudeQueryEnvironment, prepareTurnAttachments, resolveTurnPaths } from './claudeCode/turnPrologue';
import { buildTurnCompleteUsage, finishTurn, handleTurnError, type TurnEpilogueHost } from './claudeCode/turnEpilogue';
import { fromDbBoolean } from '../../../core/dbBoolean';
import { agentToolActivity } from '../agentToolActivity';
import { claudeShellEndTurn, claudeShellPost, takeClaudeShellAttributedFiles } from '../claudeShellTracking';
import { applyTaskListMutation, type TaskListItem } from './claudeCode/taskListReconstruct';
import { exitPlanModeDenialReason, type ExitPlanModeResponse } from '../../exitPlanModeDeferral';


/**
 * Track changes in the agent-sdk and claude-code itself here:
 * https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md
 * https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
 */
// The model list comes from the Agent SDK (`claudeAgentModelCatalog.ts`); the
// static fallback tables live in `modelConstants.ts`.

export interface ScheduleWakeupRequest {
  sessionId: string;
  workspacePath: string;
  delaySeconds: number;
  prompt: string;
  reason: string;
}


/** How long the SDK may take to pick up a steered message before it is withdrawn (#1978). */
const STEER_DELIVERY_TIMEOUT_MS = 2_000;

export class ClaudeCodeProvider extends BaseAgentProvider {
  private currentMode?: 'planning' | 'agent' | 'auto'; // Track session mode for prompt customization and tool filtering
  // The mode the UI asked for, before the bypass-all -> auto classifier upgrade.
  // Kept separate from `currentMode` so a mid-turn permission change can redo the
  // upgrade decision without clobbering an explicitly-picked 'auto'/'planning'.
  private requestedMode?: 'planning' | 'agent' | 'auto';
  // Path whose stored project permissions govern this turn (worktrees resolve to
  // the parent project). Recorded so a permission change can re-evaluate it.
  private pathForTrust?: string;
  private slashCommands: string[] = []; // Available slash commands from SDK
  private skills: string[] = []; // Available user-invocable skills from SDK

  // Providers with a live `leadQuery`. Registered when a turn starts and removed
  // in the turn's finally block, so this never accumulates idle instances.
  // Drives `applyPermissionChange`, which is how a project permission change
  // reaches a turn that is already in flight (NIM-2403).
  private static readonly streamingInstances = new Set<ClaudeCodeProvider>();

  // Static cache of SDK-reported skills/commands so they survive across provider instances.
  // Once any session receives the init chunk, new sessions can use the cached list as a
  // fallback before their own init chunk arrives.
  private static cachedSdkSkills: string[] = [];
  private static cachedSdkSlashCommands: string[] = [];

  // Per-process guard for the best-effort default phase fallback.
  private sessionPhaseFallbackAppliedFor: Set<string> = new Set();

  // Session-naming mode, decided ONCE per session and then frozen. Saved in the
  // session's metadata, because a session outlives this instance (#2343).
  // See buildSystemPrompt for the full rationale.
  // DO NOT recompute this per turn from the live hasBeenNamed flag — that flag
  // flips false->true when the agent names itself in-band on turn 1, which would
  // flip the appended system prompt on turn 2 and bust the whole prompt cache.
  private outOfBandNamingDecision: boolean | undefined = undefined;

  // Git snapshot stated in the system prompt, resolved ONCE per session and then
  // frozen — same invariant as outOfBandNamingDecision above, same reason
  // (#1177), saved with it. This covers the failure case too: if the first
  // resolve times out we freeze to "no git context" rather than acquiring one on
  // turn 2, because adding the section later is the same cache miss.
  private frozenGitContext: string | undefined = undefined;
  private promptContextReady: Promise<void> | undefined = undefined;
  // Read together from session metadata before the synchronous prompt build.
  private frozenSessionDirective: string | undefined = undefined;
  private frozenInstructions?: ClaudeInstructionPreference;

  private markMessagesAsHidden: boolean = false; // Flag to mark next messages as hidden
  private helperMethod: 'native' | 'custom' = 'native';

  // Lead query reference for interruptWithMessage support
  private leadQuery: Query | null = null;
  // Flag: set when a teammate:messageWhileIdle has been emitted but sendMessage hasn't
  // started yet. Prevents interruptWithMessage from emitting duplicate events.
  private teammateIdleMessagePending: boolean = false;
  // Set when a draining turn hands its live query to a follow-up, cleared when
  // the follow-up starts streaming it. leadQuery is null in between.
  private adoptionPending: boolean = false;
  // Flag: set when streamInput fails due to dead transport, used in finally block
  private transportDied: boolean = false;
  // Flag: set when interrupt() is called on the lead query. After interrupt(),
  // the transport is dead and streamInput will always fail, so skip the while loop.
  private wasInterrupted: boolean = false;
  // Guard: prevents infinite continuation loops when the lead's turn keeps ending
  // with active teammates. Incremented on each continuation, reset when a real
  // teammate message arrives or teammates complete. Abandon after MAX_CONTINUATIONS.
  private continuationCount: number = 0;
  private static readonly MAX_CONTINUATIONS = 3;
  private sawStreamClosedThisTurn = false;
  private streamClosedTranscriptLoggedThisTurn = false;
  private streamClosedToolName: string | undefined;
  private streamClosedRetryCount = 0;
  private streamClosedContinuationPrepared = false;
  private streamClosedContinuationMessagePending: string | null = null;
  private static readonly MAX_STREAM_CLOSED_RETRIES = 2;
  // #1361: native subprocess crashes (access violation / segfault) are retried
  // once, and only before anything has been streamed. Reset on a completed turn
  // and on abort -- deliberately NOT at turn start, or a crash-retry chain
  // would clear its own budget on every attempt and never terminate.
  private abnormalExitRetryCount = 0;
  private static readonly MAX_ABNORMAL_EXIT_RETRIES = 1;
  // Resolve function to break the for-await loop immediately when interrupt is called.
  // Racing this against .next() lets us unblock without waiting for the SDK transport.
  private interruptResolve: (() => void) | null = null;
  // Controller for the persistent prompt AsyncIterable. Ending it lets the
  // SDK's streamInput generator return and close the binary's stdin pipe.
  // Must be ended in the finally block of sendMessage and on abort.
  // See sdkOptionsBuilder.ts for why we always use a persistent AsyncIterable.
  private promptController: PromptStreamController | null = null;
  // Timer that fires controller.end() after a grace period following the first
  // `result` chunk. Reset on every subsequent chunk so multi-result turns
  // (compaction, etc.) keep stdin open until the binary truly stops emitting.
  private promptEndTimer: ReturnType<typeof setTimeout> | null = null;
  // True once the lead turn's `complete` has been emitted but the streaming loop
  // is still iterating to drain background sub-agents that outlived the turn.
  // See subagentDrain.ts and NIM-1344 / GitHub #732.
  private drainingBackgroundTasks: boolean = false;
  // True from the start of a fresh lead turn until its `result` is read: the
  // window in which a steered message joins the running turn (#1978).
  private leadReplyPending: boolean = false;
  // Steered messages the CLI has not yet stamped a reply to. A turn whose
  // `result` leaves one unanswered is not complete: the CLI answers it in a
  // turn of its own, which is read as part of this one (#1978).
  private readonly steeredUnanswered = new Set<string>();
  // The turn answered and only waits for the SDK's `prompt_suggestion` frame; a follow-up may adopt the live query (promptSuggestionWait.ts).
  private awaitingPromptSuggestion: boolean = false;
  // Absolute end of that wait, set before `complete` is yielded so the host can read it (willAwaitPromptSuggestion).
  private promptSuggestionDeadline: number | null = null;
  // Task ids last published as the session's background wait, so unchanged
  // task_progress chunks do not re-broadcast.
  private publishedBackgroundWaitKey = '';
  // Why the current streaming loop stopped iterating. Set at each loop-exit point
  // so finalizeBackgroundDrain() can tell a user stop / supersede (no continuation)
  // apart from an unexpected sub-agent death (auto-continue). Reset each turn.
  private drainExitCause: DrainExitCause = 'resolved';
  // A follow-up turn asking this draining turn for its live query. See drainHandoff.ts.
  private drainHandoff: DrainHandoff<Query, AgentToolHooks | null> | null = null;
  // Model the live query was spawned with; a follow-up on another model needs its own process.
  private liveQueryModelVariant: string | null = null;
  // The last background task settled during a drain and its result went out as a
  // wake that takes this live query (drainHandoff.ts). `cold` is the same report
  // for a fresh query, used when the wake cannot take this one. Any turn consumes it.
  private stopCount = 0;
  // Shells the CLI acknowledged as launched in the background whose
  // task_started has not arrived yet. They are running in the CLI all the same,
  // so closing it would kill them (V1-20).
  private launchedShellsAwaitingStart = new Set<string>();
  private abortIsTurnlessInterrupt = false;
  // The live CLI's own report of whether it is working (session_state_changed,
  // emitted because sdkOptionsBuilder sets CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).
  // `seen` stays false for a CLI that does not send it. `afterNotification` is
  // the last state reported since the last task notification.
  private cliSessionState: { seen: boolean; afterNotification: 'idle' | 'running' | 'requires_action' | null } = { seen: false, afterNotification: null };
  private liveWake: { live: string; cold: string; timer: ReturnType<typeof setTimeout> | null; expired: boolean; discarded?: boolean } | null = null;

  // Teammate management: spawning, messaging, lifecycle, config I/O
  private teammateManager: TeammateManager;

  // SDK-native sub-agent task tracking (task_started/task_progress/task_notification)
  // Shape and lifecycle rules live in claudeCode/systemTaskChunks.ts, which is
  // the only writer.
  private activeTasks = new Map<string, TrackedSystemTask>();

  // Terminal task_notification chunks for background tasks — recorded while
  // draining after the lead turn ended (NIM-1470), and also when a backgrounded
  // task settles DURING the turn (#1410). Consumed by finalizeBackgroundDrain to
  // wake the session with a visible continuation turn carrying the results.
  private drainTerminalNotifications: TaskTerminalNotification[] = [];

  // The drain grace timer expired while background tasks were still running, so
  // we closed the prompt stream and the CLI killed them along with its process.
  // Any 'stopped' that lands after this is OUR kill, not a user stop — without
  // the distinction both took the same silent path and the agent could not tell
  // "killed" from "stopped". See GitHub #1355.
  private drainGraceExpired = false;

  // SDK-native task-list tracking (TaskCreate/TaskUpdate tools — the shared,
  // dependency-aware work queue, distinct from the sub-agent telemetry above).
  // Reconstructed incrementally from tool args/results because TaskUpdate only
  // sends the changed fields, never the full board. Surfaced to the UI via
  // metadata.currentTaskList. Keyed by the SDK-assigned task id ("1", "2", ...).
  private taskListItems = new Map<string, TaskListItem>();

  // MCP server status tracking: last known statuses for change detection
  private mcpServerStatuses: Map<string, McpServerStatusInfo> = new Map();
  // Epoch ms of the last poll that actually returned. Null means never polled,
  // which the UI must distinguish from "polled and found nothing" — before the
  // first poll every configured server looks absent.
  private mcpStatusesLastCheckedAt: number | null = null;
  // Interval handle for periodic MCP health checks during active sessions
  private mcpHealthCheckInterval: ReturnType<typeof setInterval> | null = null;
  // Session ID for the current streaming session (needed for health check emissions)
  private currentSessionId: string | undefined;
  // Persistent query reference for MCP operations (survives between turns).
  // Unlike leadQuery which is nulled after each turn, this stays set as long as
  // the SDK subprocess is alive (i.e. the session has MCP servers).
  private mcpQuery: Query | null = null;

  // Permission service for tool permission handling
  private permissionService: ToolPermissionService | null = null;

  // Tool hooks service for pre/post tool execution and file tracking
  private toolHooksService: AgentToolHooks | null = null;

  // MCP configuration service for loading and processing MCP server configs
  private mcpConfigService: McpConfigService;

  // MCP configuration, decided ONCE per session (this provider instance is
  // per-session) at the first SDK options build and then frozen as serialized
  // bytes. The SDK re-sends its tool prefix on every resumed turn; re-reading
  // the live Electron map lets extension/server readiness change membership or
  // ordering mid-session and forces a tools_changed miss over the entire cached
  // conversation. DO NOT replace this with a per-turn config read. Parsing a
  // fresh object from the frozen bytes also prevents SDK mutation from changing
  // later turns. See NIM-1988 and ClaudeCodeProvider.mcpSnapshot.test.ts.
  private mcpServersSnapshotJsonPromise: Promise<string> | undefined;

  // Server NAMES from the snapshot above, recorded as a side effect when that
  // promise settles on its own. This is the comparison set that lets the UI say
  // "configured but never reached this session" — mcpServerStatus() reports
  // what the CLI has, never what the user expected.
  //
  // Names only, and never awaited from the accessor: reading this must not
  // force the snapshot to resolve early or trigger a live config read, or
  // NIM-1988 regresses. The snapshot itself holds credentials in server env and
  // headers and must not cross the IPC boundary at all.
  private mcpSnapshotServerNames: string[] | null = null;
  /** Configured servers withheld from this session for failing the OAuth check. */
  private mcpWithheldServerNames: string[] | null = null;

  // ---- Static dependency forwarding ----
  // All static fields and setters live in ClaudeCodeDeps.
  // These forwarding setters maintain backward compatibility for callers.

  public static setCustomClaudeCodePathLoader(loader: ((workspacePath: string) => string) | null): void { ClaudeCodeDeps.setCustomClaudeCodePathLoader(loader); }
  public static setPromptSuggestionsEnabledLoader(loader: (() => boolean) | null): void { ClaudeCodeDeps.setPromptSuggestionsEnabledLoader(loader); }
  public static setClaudeInChromeEnabledLoader(loader: (() => boolean) | null): void { ClaudeCodeDeps.setClaudeInChromeEnabledLoader(loader); }

  constructor() {
    super();
    this.teammateManager = new TeammateManager({
      logNonBlocking: (sessionId, source, direction, content, metadata) =>
        this.logAgentMessageNonBlocking(sessionId, source, direction, content, metadata),
      emit: (event, payload) => this.emit(event, payload),
      createPreToolUseHook: (cwd, sessionId, permissionsPath, context) => {
        // Create AgentToolHooks instance for teammate
        const teammateHooks = this.createTeammateToolHooksService(cwd, sessionId, permissionsPath, context?.isTeammateSession || false);
        return teammateHooks.createPreToolUseHook();
      },
      createPostToolUseHook: (cwd, sessionId) => {
        // Create AgentToolHooks instance for teammate
        const teammateHooks = this.createTeammateToolHooksService(cwd, sessionId, undefined, true);
        return teammateHooks.createPostToolUseHook();
      },
      getAbortSignal: () => this.abortController?.signal,
      interruptWithMessage: (message) => this.interruptWithMessage(message),
      createCanUseToolHandler: (sessionId, workspacePath, permissionsPath, teammateName, queryPermissionMode) =>
        this.createCanUseToolHandler(sessionId, workspacePath, permissionsPath, teammateName, queryPermissionMode),
    });

    // Initialize permission service if all dependencies are available
    // For Claude Code, these dependencies are optional since permission handling
    // can fall back to inline logic if not configured (e.g., in tests)
    if (
      BaseAgentProvider.trustChecker &&
      ClaudeCodeDeps.claudeSettingsPatternSaver &&
      ClaudeCodeDeps.claudeSettingsPatternChecker
    ) {
      this.permissionService = new ToolPermissionService({
        trustChecker: BaseAgentProvider.trustChecker,
        patternSaver: ClaudeCodeDeps.claudeSettingsPatternSaver,
        patternChecker: ClaudeCodeDeps.claudeSettingsPatternChecker,
        securityLogger: BaseAgentProvider.securityLogger ?? undefined,
        emit: this.emit.bind(this),
        // A prompt that another answer settled still needs its card closed in the transcript.
        // The service does not say who gave the answer, so this records it as the desktop.
        recordReleasedPermission: (sessionId, requestId, response) => {
          this.logAgentMessage(
            sessionId,
            'claude-code',
            'output',
            this.createPermissionResultMessage(requestId, response, 'desktop')
          ).catch(err => {
            console.error('[CLAUDE-CODE] Failed to persist permission response:', err);
          });
        },
      });
    }

    // Initialize MCP configuration service from the shared registry + the
    // provider-owned config/env loaders.
    this.mcpConfigService = getMcpConfigService({
      mcpConfigLoader: ClaudeCodeDeps.mcpConfigLoader,
      claudeSettingsEnvLoader: ClaudeCodeDeps.claudeSettingsEnvLoader,
      shellEnvironmentLoader: ClaudeCodeDeps.shellEnvironmentLoader,
    });
  }

  private async getMcpServersSnapshot(options: {
    sessionId?: string;
    workspacePath: string;
    profile?: 'standard' | 'meta-agent';
  }): Promise<Record<string, any>> {
    if (!this.mcpServersSnapshotJsonPromise) {
      this.mcpServersSnapshotJsonPromise = this.mcpConfigService
        .getMcpServersConfig(options)
        .then((mcpServers) => {
          // Record names for the absent-server diff. Piggybacking on the
          // existing resolution keeps the accessor free of any await.
          this.mcpSnapshotServerNames = Object.keys(mcpServers ?? {});
          // Read in the same continuation as the loader that produced them, so
          // the two always describe one pass (GH #1057).
          this.mcpWithheldServerNames =
            ClaudeCodeDeps.mcpWithheldNamesLoader?.(options.workspacePath) ?? null;
          return JSON.stringify(mcpServers);
        });
    }

    const snapshotJson = await this.mcpServersSnapshotJsonPromise;
    return JSON.parse(snapshotJson) as Record<string, any>;
  }

  getProviderName(): AIProviderType {
    return 'claude-code';
  }

  /**
   * Create AgentToolHooks service for teammate sessions
   * Teammates need separate hook instances with isTeammateSession: true
   */
  private createTeammateToolHooksService(
    workspacePath: string,
    sessionId: string | undefined,
    permissionsPath: string | undefined,
    isTeammateSession: boolean
  ): AgentToolHooks {
    return this.createToolHooksService(workspacePath, sessionId, permissionsPath, isTeammateSession);
  }

  private createToolHooksService(
    workspacePath: string,
    sessionId: string | undefined,
    permissionsPath: string | undefined,
    isTeammateSession: boolean,
    controlMode?: 'planning' | 'agent' | 'auto',
    approval?: McpAppApproval,
  ): AgentToolHooks {
    return new AgentToolHooks({
      workspacePath: workspacePath,
      sessionId,
      emit: (event, data) => this.emit(event, data),
      controlOnlyPermission: !!controlMode,
      isMcpAppApproval: (tool, id) => approval?.matches(tool, id) === true,
      waitForMcpAppApproval: (tool, id) => approval?.wait(tool, id),
      logAgentMessage: this.logAgentMessage.bind(this),
      logSecurity: this.logSecurity.bind(this),
      trustChecker: BaseAgentProvider.trustChecker || undefined,
      patternSaver: ClaudeCodeDeps.claudeSettingsPatternSaver || undefined,
      localAllowRuleChecker: ClaudeCodeDeps.claudeLocalAllowRuleChecker || undefined,
      // `priority: 'next'` lets the CLI fold the message into the running turn
      // beside the blocked call's result instead of waiting for the turn to end.
      sendApprovalToModel: controlMode ? undefined : (text) => this.promptController?.push({
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
        priority: 'next',
      }) ?? false,
      getCurrentMode: () => controlMode ?? this.currentMode,
      setCurrentMode: (mode) => { this.currentMode = mode; },
      getPendingExitPlanModeConfirmations: () => this.pendingExitPlanModeConfirmations,
      getSessionApprovedPatterns: () => this.permissions.sessionApprovedPatterns,
      getPendingToolPermissions: () => this.permissions.pendingToolPermissions,
      teammatePreToolHandler: async (toolName, toolInput, toolUseID, sessionId) =>
        this.teammateManager.handlePreToolUse(toolName, toolInput, toolUseID, sessionId),
      isTeammateSession: !!isTeammateSession,
      permissionsPath,
      // Undefined on a host with no document history; AgentToolHooks guards
      // every call site and skips snapshotting rather than failing.
      historyManager: ClaudeCodeDeps.historyManager ?? undefined,
    });
  }

  // ExitPlanMode confirmation response type
  private pendingExitPlanModeConfirmations: Map<string, {
    resolve: (response: ExitPlanModeResponse) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // AskUserQuestion tool - stores pending question resolvers
  // When Claude calls AskUserQuestion, we block until the UI provides answers via IPC
  private pendingAskUserQuestions: Map<string, PendingAskUserQuestionEntry> = new Map();

  // Host decision sink. Null on every desktop: AskUserQuestion and ExitPlanMode
  // then use the waiter maps above, unchanged. When a host installs a sink, those
  // two tools raise a handle through it instead and the host owns the record.
  private decisionSink: DecisionSink | null = null;
  // A headless host's per-turn stop latch, read once at the last step before a
  // turn's query is created or delivered. Null on every desktop.
  private hostTurnSignal: AbortSignal | null = null;
  private readonly liveDecisions = new Set<ClaudeLiveDecision>();
  private readonly decisionGeneration = `claude-code:${randomUUID()}`;

  // Protocol capabilities from the latest system/init frame. Empty on CLIs that
  // predate the field, so feature-gated behavior stays off for them.
  private cliCapabilities: ReadonlySet<string> = new Set();
  private readonly mcpAppCaptures = new WeakMap<Query, ClaudeMcpAppCapture>();
  private readonly mcpAppPipes = new WeakMap<Query, McpAppActionPipe>();
  private readonly queryExit = new WeakMap<Query, () => Promise<void>>();
  private mcpAppSessionId?: string;
  private mcpAppToolsAvailable = false;
  private mcpAppExecutable?: string;

  supportsMcpAppTools(): boolean {
    return this.mcpAppToolsAvailable;
  }

  async callAppTool(record: McpAppRecord, input: McpAppToolCall, assertCurrent: () => void, frameSignal: AbortSignal) {
    const check = () => {
      assertCurrent();
      if (record.sessionId !== this.mcpAppSessionId || !this.mcpAppToolsAvailable) {
        throw new Error('MCP App tool calls are unavailable for this session');
      }
    };
    const sessionId = record.sessionId;
    return mcpAppActionsForSession(sessionId).call(record, input, check, async () => {
      const session = await AISessionsRepository.get(sessionId);
      check();
      const project = session?.workspacePath;
      if (session?.provider !== 'claude-code' || session.isArchived || !project ||
          (session.worktreeProjectPath || project) !== record.workspacePath) {
        throw new Error('This Claude Code session is unavailable');
      }
      const workspacePath = session.worktreePath || project;
      const trust = BaseAgentProvider.trustChecker?.(record.workspacePath);
      const paths = resolveTurnPaths({
        workspacePath, trustChecker: trust ? () => trust : null,
        documentContext: { mode: session.mode, permissionsPath: record.workspacePath, mcpConfigWorkspacePath: record.workspacePath },
      });
      const isMetaAgent = session.agentRole === 'meta-agent';
      const permissionMode = resolvePermissionMode(paths.currentMode);
      const key = JSON.stringify([workspacePath, permissionMode, isMetaAgent, trust?.trusted, trust?.mode]);
      const start: McpAppDispatchPolicy['start'] = async (signal, attach) => {
        const environment = await loadClaudeQueryEnvironment();
        signal.throwIfAborted();
        check();
        const approval = new McpAppApproval();
        const built = await buildSdkOptions({
          resolveModelVariant: () => this.resolveModelVariant(),
          getMcpServersSnapshot: params => this.mcpConfigService.getMcpServersConfig(params),
          createCanUseToolHandler: (id, path, permissionsPath) =>
            this.createCanUseToolHandler(id, path, permissionsPath, undefined, permissionMode, true, approval),
          toolHooksService: this.createToolHooksService(workspacePath, sessionId, paths.permissionsPath, false, paths.currentMode, approval),
          // Keep the lead's saved launch context for its teammates.
          teammateManager: { resolveTeamContext: id => this.teammateManager.resolveTeamContext(id) },
          sessions: this.sessions,
          config: this.config,
          abortController: new AbortController(),
        }, {
          ...environment, workspacePath, sessionId, message: '', systemPrompt: '', currentMode: paths.currentMode,
          imageContentBlocks: [], documentContentBlocks: [], isMetaAgent, controlOnly: true,
          permissionsPath: paths.permissionsPath, mcpConfigWorkspacePath: paths.mcpConfigWorkspacePath,
        });
        signal.throwIfAborted();
        check();
        // The originating stream supplied the catalog capability. A different
        // executable has not established that contract with the host.
        if (built.options.pathToClaudeCodeExecutable !== this.mcpAppExecutable) {
          throw new Error('The Claude Code executable changed since this app opened');
        }
        const pipe = await openMcpAppControlQuery(built, signal, attach);
        return { ...pipe, approval };
      };
      return { key, start };
    }, frameSignal);
  }

  static readonly DEFAULT_MODEL = ClaudeCodeDeps.DEFAULT_MODEL;

  // Internal MCP-server ports / kill-switches / loaders / auth token are
  // configured once via `configureMcpServers` (shared registry), not per-provider.
  public static setMCPConfigLoader(loader: ((workspacePath?: string) => Promise<Record<string, any>>) | null): void { ClaudeCodeDeps.setMCPConfigLoader(loader); }
  public static setMcpWithheldNamesLoader(loader: ((workspacePath?: string) => string[]) | null): void { ClaudeCodeDeps.setMcpWithheldNamesLoader(loader); }
  public static setExtensionPluginsLoader(loader: ((workspacePath?: string) => Promise<Array<{ type: 'local'; path: string }>>) | null): void { ClaudeCodeDeps.setExtensionPluginsLoader(loader); }
  public static setClaudeCodeSettingsLoader(loader: (() => Promise<{ projectCommandsEnabled: boolean; userCommandsEnabled: boolean }>) | null): void { ClaudeCodeDeps.setClaudeCodeSettingsLoader(loader); }
  public static setClaudeSettingsEnvLoader(loader: (() => Promise<Record<string, string>>) | null): void { ClaudeCodeDeps.setClaudeSettingsEnvLoader(loader); }
  public static setShellEnvironmentLoader(loader: (() => Record<string, string> | null) | null): void { ClaudeCodeDeps.setShellEnvironmentLoader(loader); }
  public static setEnhancedPathLoader(loader: (() => string) | null): void { ClaudeCodeDeps.setEnhancedPathLoader(loader); }
  public static setAdditionalDirectoriesLoader(loader: ((workspacePath: string) => string[]) | null): void { ClaudeCodeDeps.setAdditionalDirectoriesLoader(loader); }
  public static setGitContextLoader(loader: ((workspacePath: string) => Promise<string | null>) | null): void { ClaudeCodeDeps.setGitContextLoader(loader); }
  public static setLateAnswerLoader(loader: LateAnswerLoader | null): void { ClaudeCodeDeps.setLateAnswerLoader(loader); }
  public static setAttachmentStagingLoader(loader: ((workspacePath: string) => { root: string; mode: 'temp' | 'workspace' | 'custom' }) | null): void { ClaudeCodeDeps.setAttachmentStagingLoader(loader); }
  public static setAttachmentDenyRulesLoader(loader: ((workspacePath: string) => Promise<string[]>) | null): void { ClaudeCodeDeps.setAttachmentDenyRulesLoader(loader); }
  public static setSecurityLogger(logger: ((message: string, data?: any) => void) | null): void { BaseAgentProvider.setSecurityLogger(logger); }
  public static setHistoryManager(historyManager: HistoryManagerPort | null): void { ClaudeCodeDeps.setHistoryManager(historyManager); }
  public static setImageCompressor(compressor: ((buffer: Buffer, mimeType: string, options?: { targetSizeBytes?: number }) => Promise<{ buffer: Buffer; mimeType: string; wasCompressed: boolean }>) | null): void { ClaudeCodeDeps.setImageCompressor(compressor); }
  public static setClaudeSettingsPatternSaver(saver: ((workspacePath: string, pattern: string) => Promise<void>) | null): void { ClaudeCodeDeps.setClaudeSettingsPatternSaver(saver); }
  public static setClaudeSettingsPatternChecker(checker: ((workspacePath: string, pattern: string) => Promise<boolean>) | null): void { ClaudeCodeDeps.setClaudeSettingsPatternChecker(checker); }
  public static setClaudeLocalAllowRuleChecker(checker: ((workspacePath: string, pattern: string) => Promise<boolean>) | null): void { ClaudeCodeDeps.setClaudeLocalAllowRuleChecker(checker); }
  public static setTrustChecker(checker: ((workspacePath: string) => { trusted: boolean; mode: 'ask' | 'allow-all' | 'bypass-all' | null; allowAllUsesClassifier?: boolean }) | null): void { BaseAgentProvider.setTrustChecker(checker); }
  public static setExtensionFileTypesLoader(loader: (() => Set<string>) | null): void { ClaudeCodeDeps.setExtensionFileTypesLoader(loader); }

  /**
   * Push a project permission change into every turn that is already in flight.
   *
   * A turn snapshots the effective session mode once (see sendMessage) and hands
   * the derived `permissionMode` to `query()` for the life of that turn, so
   * without this a user who switches to "Allow everything" mid-turn keeps being
   * asked until the agent stops. Re-running the bypass-all -> auto upgrade against
   * the fresh trust status and pushing the result through the SDK's
   * `Query.setPermissionMode` makes the change land on the very next tool call.
   *
   * `requestedMode` (not `currentMode`) is the input, so an explicitly-picked
   * 'auto' or 'planning' session is never silently downgraded.
   *
   * Every in-flight turn re-reads trust for its OWN path rather than the caller
   * filtering by the changed path: worktrees, the subfolder trust cascade, and
   * `permissionsPath` all mean the changed path and a session's trust path are
   * often related but not equal. A turn whose effective mode did not move is a
   * no-op, so the broad sweep is safe.
   */
  public static async applyPermissionChange(): Promise<void> {
    for (const provider of [...ClaudeCodeProvider.streamingInstances]) {
      await provider.applyPermissionChange();
    }
  }

  private async applyPermissionChange(): Promise<void> {
    const leadQuery = this.leadQuery;
    if (!leadQuery || typeof leadQuery.setPermissionMode !== 'function') return;
    if (this.requestedMode !== 'agent' || !this.pathForTrust || !BaseAgentProvider.trustChecker) return;

    const trustStatus = BaseAgentProvider.trustChecker(this.pathForTrust);
    // An untrusted workspace is handled by canUseTool's deny path, which already
    // reads the live trust status. Nothing to re-negotiate with the SDK here.
    if (!trustStatus.trusted) return;

    const nextMode = resolveEffectiveSessionMode('agent', trustStatus);
    if (nextMode === this.currentMode) return;

    const previousMode = this.currentMode;
    this.currentMode = nextMode;
    try {
      await leadQuery.setPermissionMode(resolvePermissionMode(nextMode));
    } catch (error) {
      // The transport can die between the permission change and this call. Roll
      // back so canUseTool keeps honouring the mode the turn actually runs under.
      this.currentMode = previousMode;
      console.warn('[CLAUDE-CODE] Failed to apply permission change to in-flight turn:', error);
    }
  }

  private static scheduleWakeupHandler: ((request: ScheduleWakeupRequest) => Promise<void>) | null = null;
  public static setScheduleWakeupHandler(handler: ((request: ScheduleWakeupRequest) => Promise<void>) | null): void {
    ClaudeCodeProvider.scheduleWakeupHandler = handler;
  }

  async initialize(config: ProviderConfig): Promise<void> {
    const safeConfig = { ...config, apiKey: config.apiKey ? '***' : undefined };
    //   model: config.model,
    //   configKeys: Object.keys(config),
    //   config: safeConfig
    // }, null, 2));

    this.config = config;

    // Claude Code manages its own authentication - do not require or use API key
  }

  /**
   * Mark the next sendMessage call's logged messages as hidden
   * Used for auto-triggered commands like /context that shouldn't appear in UI
   * Flag is automatically reset after sendMessage completes
   */
  public setHiddenMode(hidden: boolean): void {
    this.markMessagesAsHidden = hidden;
  }

  private resolveModelVariant(): string {
    // Fallback safety (#631 / NIM-848): when no explicit model is set, fall back
    // to plain `claude-code:opus`, never a `-1m` variant, so `[1m]` is only ever
    // emitted for an explicitly-selected `-1m` model. On the current CLI this no
    // longer changes cost for current-gen models (1M is flat-priced and `[1m]`
    // is a no-op — GitHub #825), but it stays defensive for any legacy variant.
    return resolveClaudeCodeModelVariant(this.config.model, CLAUDE_CODE_SAFE_FALLBACK_MODEL);
  }

  /**
   * The provider surface both epilogue paths share (see turnEpilogue.ts).
   * Built fresh per use so it always reads the current `toolHooksService`,
   * which is replaced at the start of every turn.
   */
  private epilogueHost(): TurnEpilogueHost {
    return {
      flushPendingWrites: () => this.flushPendingWrites(),
      processTranscriptMessages: (sid) => this.processTranscriptMessages(sid),
      logError: (sid, provider, error, source, errorType, hidden) =>
        this.logError(sid, provider, error, source, errorType, hidden),
      toolHooksService: this.toolHooksService,
      prepareStreamClosedContinuation: (sid, hidden) => this.prepareStreamClosedContinuation(sid, hidden),
    };
  }

  async *sendMessage(
    message: string,
    documentContext?: DocumentContext,
    sessionId?: string,
    messages?: any[],
    workspacePath?: string,
    attachments?: any[]
  ): AsyncIterableIterator<StreamChunk> {
    // The host's stop latch for this turn; undefined on every desktop.
    const hostSignal = this.hostTurnSignal ?? undefined;
    // Capture before waiting on the control process. The flag is shared with
    // any overlapping calls to sendMessage.
    const hideMessages = this.markMessagesAsHidden;
    this.markMessagesAsHidden = false;
    const stopCount = this.stopCount;
    const normal = sessionId ? mcpAppActionsForSession(sessionId).beginNormal() : undefined;
    try {
      if (normal?.ready) await normal.ready;
      if (this.stopCount !== stopCount) return;
      yield* this.sendMessageTurn(message, documentContext, sessionId, messages, workspacePath, attachments, hideMessages, normal, hostSignal);
    } finally {
      normal?.end();
    }
  }

  private async *sendMessageTurn(
    message: string, documentContext: DocumentContext | undefined, sessionId: string | undefined,
    messages: any[] | undefined, workspacePath: string | undefined, attachments: any[] | undefined,
    hideMessages: boolean,
    normal: ReturnType<McpAppSessionActions['beginNormal']> | undefined,
    hostSignal?: AbortSignal,
  ): AsyncIterableIterator<StreamChunk> {
    const startTime = Date.now();

    this.resetStreamClosedTurnState();

    // Everything this turn mutates and later reads lives in one object passed by
    // reference (see turnState.ts). `state.originalMessage` is the caller's
    // message before the rewrites below; the crash-retry path replays it (#1361).
    const state = createTurnState({ startTime, hideMessages, originalMessage: message });

    // Session mode (incl. the trust-level upgrade) and the worktree-aware paths.
    // Track session mode for MCP server configuration and tool filtering.
    const paths = resolveTurnPaths({
      documentContext,
      workspacePath,
      trustChecker: BaseAgentProvider.trustChecker,
    });
    const appApproval = new McpAppApproval();
    const launchTrust = paths.pathForTrust ? BaseAgentProvider.trustChecker?.(paths.pathForTrust) : undefined;
    this.currentMode = paths.currentMode;
    this.requestedMode = paths.currentMode;
    this.pathForTrust = paths.pathForTrust;

    // Deliberately outside the try, as before: a failure staging attachments
    // throws to the caller rather than becoming an error chunk.
    const prepared = await prepareTurnAttachments({ sessionId, workspacePath, attachments });

    // A follow-up while a background task keeps the previous turn draining
    // adopts that live query; aborting it would kill the task with the process.
    // So does the live wake carrying the last task's result.
    const pendingWake = this.liveWake;
    // The host releases a held live wake on its own, never joined with other
    // messages (idleWakeGating.ts), so only the exact text is the live wake.
    const liveWake = pendingWake?.live === message ? pendingWake : null;
    const canAdopt = liveWake ? this.canAdoptLiveQuery(!liveWake.expired) : this.canAcceptFollowUpDuringDrain();
    const adopted = canAdopt && this.liveQueryModelVariant === this.resolveModelVariant()
      ? await this.takeOverDrainingQuery()
      : null;
    if (pendingWake) {
      if (pendingWake.timer) clearTimeout(pendingWake.timer);
      if (this.liveWake === pendingWake) this.liveWake = null;
    }
    if (liveWake && !adopted) {
      // A fresh query resumes the conversation from a closed process: send the report that says so.
      console.log('[CLAUDE-CODE] SUBAGENT_DRAIN: the live wake could not take the live query; delivering it on a new query');
      state.message = liveWake.cold;
    }
    // The live CLI already has the results and answers them in a turn of its own;
    // the wake turn is that turn. Sending the wake too would get a second answer.
    const takesCliTurn = liveWake !== null && adopted !== null;
    // Delivered on a new query if this turn has to close the CLI (closeCliAndDeliverCold).
    const coldWakeText = takesCliTurn ? liveWake!.cold : null;

    if (adopted) {
      // The live process was spawned with this controller and these hooks.
      this.abortController = adopted.abortController ?? new AbortController();
      this.toolHooksService = adopted.toolHooksService
        ?? this.createToolHooksService(workspacePath!, sessionId, paths.permissionsPath, false, undefined, appApproval);
    } else {
      // Abort any existing request before starting a new one
      if (this.abortController) {
        if (this.drainingBackgroundTasks) {
          this.reportLostShells(this.currentSessionId);
          reapRunningTasks(this.activeTasks.values());
          this.emitTaskUpdate(this.currentSessionId).catch(() => {});
        }
        this.launchedShellsAwaitingStart.clear();
        this.abortController.abort();
      }

      // Create abort controller for this request
      this.abortController = new AbortController();

      // Create tool hooks service for this turn
      // This service manages pre/post hooks, file tagging, and snapshot creation
      this.toolHooksService = this.createToolHooksService(
        workspacePath!,
        sessionId,
        paths.permissionsPath,
        false,
        undefined,
        appApproval,
      );
    }

    // A newer sendMessage replaces this controller, which is how this turn knows
    // it no longer owns the provider's live fields.
    const turnController = this.abortController;
    let turnQuery: Query | null = null;
    let mcpAppCapture: ClaudeMcpAppCapture | undefined;
    // The grace timer belongs to this turn too: once superseded it must neither
    // outlive the turn nor end the newer turn's prompt stream.
    let turnPromptController: PromptStreamController | null = null;
    let turnPromptEndTimer: ReturnType<typeof setTimeout> | null = null;

    // Clear edited files tracker for new turn
    this.toolHooksService.clearEditedFiles();

    // Read before the query exists: the CLI suppresses a suggestion on a conversation's first turn.
    const promptSuggestionsEnabled = wantsPromptSuggestion(
      ClaudeCodeDeps.promptSuggestionsEnabledLoader?.() === true,
      documentContext,
    );
    const resumedConversation = !!sessionId && !!this.sessions.getSessionId(sessionId);

    try {
      // Prompt rewriting, system prompt, SDK options, input logging and the
      // transcript adapter. Inside the try, as before: `buildTurnQuery` throws
      // on an unusable workspace and the catch below turns that into the
      // error/complete pair the consumer expects.
      const {
        options,
        promptInput,
        promptController: builtPromptController,
        transcriptAdapter,
        queryStartTime,
        isMetaAgent,
      } = await buildTurnQuery(
        {
          getAgentRole: (sid) => this.getAgentRole(sid),
          getWorkflowPreset: (sid) => this.getWorkflowPreset(sid),
          ensureGitContext: (wp) => this.ensureGitContext(wp, sessionId, documentContext),
          ensureSessionPromptInputs: async (sid, meta) => {
            if (meta) {
              this.frozenSessionDirective = await this.getSessionDirective(sid);
              return;
            }
            const inputs = await this.sessionDirectives.getPromptInputs(sid);
            this.frozenSessionDirective = inputs.directive;
            this.frozenInstructions = inputs.claudeInstructions;
          },
          buildSystemPrompt: (dc, teams, meta, preset) => this.buildSystemPrompt(dc, teams, meta, preset),
          emit: (event, payload) => { this.emit(event, payload); },
          withPromptProvenanceMetadata: (dc) => this.withPromptProvenanceMetadata(dc),
          logAgentMessage: (...args) => this.logAgentMessage(...args),
          resolveModelVariant: () => this.resolveModelVariant(),
          getMcpServersSnapshot: (o) => this.getMcpServersSnapshot(o),
          createCanUseToolHandler: (sid, wp, pp) => this.createCanUseToolHandler(sid, wp, pp, undefined, undefined, false, appApproval),
          toolHooksService: this.toolHooksService!,
          teammateManager: this.teammateManager,
          sessions: this.sessions,
          config: this.config,
          abortController: this.abortController!,
          currentMode: this.currentMode,
          metaAgentAllowedTools: BaseAgentProvider.META_AGENT_ALLOWED_TOOLS,
          publishSdkResult: (result) => {
            // A turn superseded while its prompt was being built must not replace
            // the newer turn's prompt stream.
            if (this.abortController !== turnController) return;
            this.helperMethod = result.helperMethod;
            this.promptController = adopted ? adopted.promptController : result.promptController;
          },
        },
        state,
        { documentContext, sessionId, workspacePath, attachments, paths, prepared },
      );

      // Superseded or stopped while the prompt was being built. Starting now would
      // spawn a subprocess nothing can stop.
      if (this.abortController !== turnController) {
        builtPromptController.end('superseded');
        return;
      }
      // The host stopped this turn during preparation, when there was no query
      // to interrupt. Nothing is awaited between this check and a fresh query
      // below; an adopted query awaits the built prompt first, so
      // `deliverToAdoptedQuery` checks the same signal again before it pushes.
      if (hostSignal?.aborted) {
        builtPromptController.end('stopped');
        return;
      }
      turnPromptController = adopted ? adopted.promptController : builtPromptController;

      const queryCallStart = Date.now();

      // A task settled during the drain, so the CLI may be mid-way through its own
      // turn about it: this turn starts at the CLI's reply to its message.
      let bindUuid: string | null = adopted?.bindToOwnTurn && !takesCliTurn ? randomUUID() : null;
      let foreignChunkCount = 0;
      let foreignResultSeen = false;
      if (bindUuid) console.log(`[CLAUDE-CODE] DRAIN_HANDOFF: a background task settled during the drain; this turn starts at the CLI's reply to message ${bindUuid}`);
      if (takesCliTurn) console.log(`[CLAUDE-CODE] DRAIN_HANDOFF: the wake turn reads the CLI's own turn about the settled task(s); it sends the wake only if the CLI reports idle without starting one${this.cliSessionState.seen ? '' : ` (this CLI sends no state reports: falling back to ${CLI_TURN_START_MS}ms of silence)`}`);
      const delivered = adopted
        ? await this.deliverToAdoptedQuery(adopted, promptInput, builtPromptController, bindUuid, !takesCliTurn, hostSignal)
        : null;
      // Stopped while the follow-up was being read: nothing was pushed.
      if (delivered?.stopped) return;
      // Held back until the CLI shows it starts no turn of its own.
      let unsentWake: Parameters<PromptStreamController['push']>[0] | null = delivered?.unsent ?? null;
      // A fresh CLI process has reported nothing yet.
      if (!adopted) this.cliSessionState = { seen: false, afterNotification: null };
      // The pinned SDK forwards these observers to its default spawner.
      // Keep its stderr capture and shutdown behavior on normal turns.
      const exit = normal && !delivered ? Promise.withResolvers<void>() : undefined;
      let spawned = false;
      const queryOptions = exit ? {
        ...options,
        onProcessSpawned: () => { spawned = true; },
        onProcessExit: () => exit.resolve(),
      } : options;
      const leadQuery: AsyncIterable<any> = delivered
        ? delivered.query
        : query({
          prompt: promptInput as any,
          options: queryOptions,
        });
      if (!adopted) this.liveQueryModelVariant = this.resolveModelVariant();

      this.leadQuery = leadQuery as unknown as Query;
      turnQuery = this.leadQuery;
      if (exit) this.queryExit.set(turnQuery, async () => {
        // The SDK can drop undeclared observers. Missing spawn notification is
        // not proof of exit, so hold the lease for the existing exit grace.
        if (!spawned) {
          await new Promise<void>(resolve => { setTimeout(resolve, CLAUDE_QUERY_EXIT_GRACE_MS).unref(); });
        }
        if (spawned) await exit.promise;
      });
      const adoptedPipe = this.mcpAppPipes.get(turnQuery);
      if (adoptedPipe) normal?.use(adoptedPipe);
      if (sessionId && workspacePath && !hideMessages && typeof turnQuery.readMcpResource === 'function') {
        this.mcpAppSessionId = sessionId;
        mcpAppCapture = this.mcpAppCaptures.get(turnQuery);
        if (!mcpAppCapture) {
          mcpAppCapture = new ClaudeMcpAppCapture(mcpAppRecords, {
            sessionId, workspacePath: documentContext?.worktreeProjectPath || workspacePath,
          }, turnQuery, async () => (await AISessionsRepository.get(sessionId))?.isArchived !== true);
          this.mcpAppCaptures.set(turnQuery, mcpAppCapture);
        }
      }
      this.adoptionPending = false;
      ClaudeCodeProvider.streamingInstances.add(this);
      this.teammateIdleMessagePending = false;
      // An adopted turn takes steered messages once the CLI answers its message
      // or starts its own turn (see the bind block in the chunk loop); until
      // then it may be reading the CLI's own turn about a settled task
      // (#1978, #2341).
      this.leadReplyPending = !adopted;
      this.steeredUnanswered.clear();
      // Reset per-turn background-drain state (defensive; also reset in finally).
      this.drainingBackgroundTasks = false;
      this.awaitingPromptSuggestion = false;
      this.promptSuggestionDeadline = null;
      this.drainExitCause = 'resolved';
      this.drainTerminalNotifications = [];
      this.drainGraceExpired = false;
      const queryIterator = leadQuery as AsyncIterable<any>;
      const queryCallDuration = Date.now() - queryCallStart;
      if (queryCallDuration > 5000) {
        console.warn(`[CLAUDE-CODE] SDK query() took ${queryCallDuration}ms to return iterator (>5s threshold) - possible Windows Defender/antivirus delay`);
      }


      // The chunk loop's counters, usage accumulators and `state.completeEmitted` all
      // live on `state` (created at the top of the turn) so the epilogue and the
      // catch block read the same values the loop wrote. See turnState.ts.
      //
      // On `state.completeEmitted` specifically: we yield `complete` as soon as the
      // SDK sends the `result` chunk so the UI flips to ready immediately,
      // rather than waiting for the post-result grace period to expire (~30s of
      // perceived "still running" with no new output). The for-await loop and
      // grace timer continue running so late can_use_tool control requests on
      // stdin still complete; subsequent chunks (rare -- teammate drainage, late
      // text) are still yielded to the consumer.
      //
      // Grace window after `type: 'result'` before the controller ends the
      // prompt iterable and the SDK closes the binary's stdin pipe.
      //
      // Originally 5 seconds. Bumped to 30 seconds in the #320 follow-up
      // after reporters hit "Tool permission request failed: Error: Stream
      // closed" on sessions with 15-25+ accumulated tracker tasks. The
      // binary's task-list `<system-reminder>` hook serializes that many
      // tasks slowly enough that the result chunk lands well before the
      // hook finishes; the hook then tries to write the reminder over a
      // stdin that the previous 5s timer had already closed and throws,
      // ending the prompt controller and turning every subsequent
      // permission-requiring tool into "Stream closed".
      //
      // The reset-on-activity branch below still resets the timer on every
      // post-result chunk, so a turn that genuinely keeps streaming work
      // never hits the timer. Interrupted / idle turns linger for the
      // grace window; 30s is the trade-off for the task-list-heavy case.
      // If diagnostic logs still show STREAM_CLOSED_DIAGNOSTIC after
      // RESULT_MESSAGE_RECEIVED on a session with this fix, bump further.
      //
      // CAVEAT (#1410) — on the ordinary path this window is worth ~0.3s, not
      // 30s. The same loop iteration that arms the timer yields `complete` and
      // breaks, and the finally clears the timer and ends the prompt controller
      // immediately after. Only the drain path (`willDrainSubagents`, which
      // `continue`s instead of breaking) keeps the window alive for its full
      // length. Do not reason about post-result timing from this constant
      // without checking which path the turn took. Whether #320's original
      // task-list-hook case is still covered is an open question and deserves
      // its own investigation; it is NOT what #1410 fixed.
      const PROMPT_GRACE_MS = 30_000;
      // While a background sub-agent is still running after the lead's turn ended,
      // stdin must stay open far longer than the 30s task-list grace window. The
      // timer still resets on every chunk (incl. task_progress), so this is a
      // no-activity STALL detector, not a blind fixed cap: an actively-working
      // sub-agent never trips it, while a genuinely stuck one is eventually reaped
      // (avoiding the #320 "Stream closed" hang). See NIM-1344 / GitHub #732.
      const SUBAGENT_DRAIN_GRACE_MS = 5 * 60_000;
      // Stall watchdog window (NIM-1481). If the SDK yields no chunk of ANY kind
      // for this long while the model -- not a tool -- is expected to be producing
      // output, the stream is wedged (e.g. a thinking phase whose upstream died
      // silently) and the turn is aborted instead of hanging forever. The
      // `thinking_tokens` chunk keeps a live thinking phase alive, but it is a
      // variable-cadence estimated-token progress tick (avg ~5s, observed intra-turn
      // gaps up to ~589s), NOT a ~1Hz keepalive -- so the window is sized generously
      // above that jitter to avoid reaping legitimate long rewrites (#802).
      const streamStallMs = resolveStreamStallMs();
      // A backgrounded shell (local_bash) streams no chunks while it runs, so it
      // can never reset the timer below and the 5-minute sub-agent window killed
      // every one that outran it. Silence from a shell is not a stall. See #1355.
      const shellDrainMs = resolveShellDrainMs();
      const armPromptEndTimer = (reason: string) => {
        if (turnPromptEndTimer) {
          clearTimeout(turnPromptEndTimer);
        }
        const delay = resolvePromptEndDelay(this.workRunningInCli(), {
          idle: PROMPT_GRACE_MS,
          subagent: SUBAGENT_DRAIN_GRACE_MS,
          shell: shellDrainMs,
        });
        if (delay === null) {
          if (this.promptEndTimer === turnPromptEndTimer) this.promptEndTimer = null;
          turnPromptEndTimer = null;
          return;
        }
        const timer = setTimeout(() => {
          if (this.promptEndTimer === timer) this.promptEndTimer = null;
          turnPromptEndTimer = null;
          // Record that WE ended the stream on a still-running task. Ending it
          // closes the CLI's stdin, which kills every live background task with
          // the process — they then report 'stopped', indistinguishable from a
          // user stop unless we remember that we caused it. See #1355.
          if (this.hasWorkRunningInCli()) {
            this.drainGraceExpired = true;
            console.warn(`[CLAUDE-CODE] SUBAGENT_DRAIN: grace window (${delay}ms) expired with ${countRunningTasks(this.workRunningInCli())} task(s) still running; ending stream will kill them`);
          }
          turnPromptController?.end(reason);
        }, delay);
        turnPromptEndTimer = timer;
        this.promptEndTimer = timer;
      };

      // Stream the response
      try {
        // Use manual iteration with Promise.race so interruptWithMessage() can
        // break the loop immediately without waiting for the SDK subprocess.
        const iterator = adopted
          ? adopted.iterator as AsyncIterator<any>
          : (queryIterator as AsyncIterable<any>)[Symbol.asyncIterator]();
        let carriedNext = adopted?.pendingNext ?? null;
        const sendUnsentWake = (pending: Promise<IteratorResult<any>> | null): void => {
          const wake: Parameters<PromptStreamController['push']>[0] = unsentWake!;
          unsentWake = null;
          if (!turnPromptController?.push(wake)) {
            void pending?.catch(() => {});
            throw new Error('Claude Code closed its input before the background results could be delivered. Send a message to continue.');
          }
        };
        // No evidence either way within the window: close the CLI (its own turn
        // about the results can then never arrive) and hand the results to the
        // host as an ordinary wake, which runs on a new query once this turn ends.
        const closeCliAndDeliverCold = (pending: Promise<IteratorResult<any>>): void => {
          void pending.catch(() => {});
          unsentWake = null;
          try {
            (turnQuery as { close?: () => void } | null)?.close?.();
          } catch {
            // Best effort: the process may already have exited.
          }
          this.reapWorkThatDiedWithCli(sessionId);
          this.drainExitCause = 'resolved';
          if (sessionId && coldWakeText) {
            console.log(`[CLAUDE-CODE] TASK_RESULT_OWNER: cold-wake -- the live CLI was closed before it showed whether it answered the settled task(s)`);
            this.teammateIdleMessagePending = true;
            this.emit('teammate:messageWhileIdle', { sessionId, message: coldWakeText });
          }
        };
        // Already reported idle since the last notification: no turn is coming.
        if (unsentWake !== null && this.cliSessionState.afterNotification === 'idle') {
          console.log('[CLAUDE-CODE] DRAIN_HANDOFF: the CLI had already reported idle after the settled task(s); sending the wake');
          sendUnsentWake(null);
        }
        let interruptPromise = new Promise<'interrupted'>(resolve => {
          this.interruptResolve = () => resolve('interrupted');
        });
        while (true) {
          // Check for abort signal before each iteration
          if (this.abortController?.signal.aborted) {
            console.log('[CLAUDE-CODE] Abort signal detected in streaming loop, breaking out');
            this.drainExitCause = 'aborted';
            break;
          }
          if (this.handOffIfRequested(state.completeEmitted, iterator, null)) break;

          // Race the next chunk against the interrupt signal and, when armed, a
          // stall watchdog. The watchdog is only armed while the MODEL is
          // expected to be producing output: before any `result` chunk, with no
          // tool executing, no background sub-agent draining, and no pending user
          // prompt/permission request. In those states the SDK still emits
          // `thinking_tokens` progress ticks (bursty, not a fixed cadence), so total
          // silence for the full streamStallMs window means the stream is wedged.
          // During a long tool call, sub-agent drain, or user interaction, silence is
          // legitimate and the watchdog stays disarmed so real work is never reaped.
          // NIM-1481 / #802.
          // After `complete` the only thing left to read is the suggestion frame, so
          // the stall timer doubles as its wait, capped at the deadline set at `result`:
          // other late chunks must not keep the turn open (expiry is handled below).
          const awaitingSuggestion = this.awaitingPromptSuggestion && state.completeEmitted
            && this.promptSuggestionDeadline !== null;
          const suggestionWaitMs = awaitingSuggestion
            ? promptSuggestionWaitRemainingMs(this.promptSuggestionDeadline!, Date.now())
            : 0;
          // Before the reply to an adopted turn's message, the CLI's own turn may run
          // tools for any length of time; only silence right after that turn ended
          // means the message was lost.
          // Behind its live wake, this turn stops reading: the CLI's turn about the
          // results stays queued in the iterator for the wake turn that adopts it.
          // A turn that replaces it without adopting aborts it, which still ends it.
          const parked = this.liveWake !== null && carriedNext === null;
          const awaitingCliTurn = unsentWake !== null;
          // Silence alone is not evidence the CLI started no turn: an API delay or
          // retry is silent too. A CLI that reports its state is waited on until it
          // starts a turn or reports idle; only one that never reports falls back
          // to the silence window (with the duplicate-prompt risk that carries).
          const cliTurnTimerArmed = awaitingCliTurn && !this.cliSessionState.seen;
          // A reporting CLI still gets a bound: silence past CLI_STATE_EVIDENCE_MS
          // with neither idle nor a turn start closes it (V1-19).
          const cliEvidenceTimerArmed = awaitingCliTurn && this.cliSessionState.seen;
          const watchdogActive = !parked && (awaitingSuggestion || awaitingCliTurn || (bindUuid !== null ? foreignResultSeen : shouldArmStreamStallWatchdog({
            resultReceivedTime: state.resultReceivedTime,
            outstandingToolCalls: state.outstandingToolCalls,
            hasRunningTasks: this.hasWorkRunningInCli(),
            hasPendingUserInteraction: this.hasPendingUserInteraction(),
          })));
          const nextPromise: Promise<IteratorResult<any>> = parked
            ? parkedUntilAborted(turnController?.signal)
            : carriedNext ?? iterator.next();
          carriedNext = null;
          const raceResult = await raceNextChunkWithStallWatchdog<any>({
            nextPromise,
            interruptPromise,
            watchdogActive,
            stallMs: awaitingSuggestion ? suggestionWaitMs : cliTurnTimerArmed ? CLI_TURN_START_MS : cliEvidenceTimerArmed ? CLI_STATE_EVIDENCE_MS : streamStallMs,
          });

          if (raceResult.kind === 'interrupted') {
            if (this.handOffIfRequested(state.completeEmitted, iterator, parked ? null : nextPromise)) break;
            if (this.liveWake?.expired) {
              // No turn came for the live wake: end the drain the old way. The wake
              // still runs, on a fresh query (finalizeBackgroundDrain).
              void nextPromise.catch(() => {});
              this.drainExitCause = 'resolved';
              break;
            }
            console.log('[CLAUDE-CODE] Interrupt signal received, breaking streaming loop');
            this.drainExitCause = 'interrupted';
            break;
          }

          if (raceResult.kind === 'stalled' && awaitingSuggestion) {
            // No suggestion came (the CLI suppressed it): the wait is over, not a wedged stream.
            void nextPromise.catch(() => {});
            console.log(`[CLAUDE-CODE] PROMPT_SUGGESTION: none within ${PROMPT_SUGGESTION_WAIT_MS}ms of result; ending turn`);
            this.drainExitCause = 'resolved';
            break;
          }

          if (raceResult.kind === 'stalled' && awaitingCliTurn && this.hasWorkRunningInCli()) {
            // Closing the CLI now would kill background work still running in
            // it. Push the wake into it instead: the result is delivered and
            // nothing is killed, at the cost that a CLI which showed no evidence
            // either way may answer its own notification as well (V1-20).
            console.warn(`[CLAUDE-CODE] DRAIN_HANDOFF: no evidence whether the CLI answers the settled task(s), but background work is still running in it; sending the wake into it instead of closing it`);
            sendUnsentWake(nextPromise);
            carriedNext = nextPromise;
            continue;
          }

          if (raceResult.kind === 'stalled' && cliTurnTimerArmed) {
            // This CLI sends no state reports, so silence cannot show it started
            // no turn: an API delay is silent too, and a wake pushed into it now
            // could be answered alongside its own notification turn (V1-05).
            // Close it, so that turn can no longer come, and deliver the results
            // once on a new query.
            console.warn(`[CLAUDE-CODE] DRAIN_HANDOFF: the CLI started no turn about the settled task(s) within ${CLI_TURN_START_MS}ms and reports no state; closing it and delivering the results on a new query`);
            closeCliAndDeliverCold(nextPromise);
            break;
          }

          if (raceResult.kind === 'stalled' && cliEvidenceTimerArmed) {
            console.warn(`[CLAUDE-CODE] DRAIN_HANDOFF: the CLI reported neither idle nor a turn about the settled task(s) within ${CLI_STATE_EVIDENCE_MS}ms of silence; closing it and delivering the results on a new query`);
            closeCliAndDeliverCold(nextPromise);
            break;
          }

          if (raceResult.kind === 'stalled') {
            // Abandon the pending next() so its eventual (abort-induced) rejection
            // isn't an unhandled rejection, then tear down the wedged subprocess.
            void nextPromise.catch(() => {});
            const stalledAfterMs = Date.now() - queryStartTime;
            console.error(`[CLAUDE-CODE] STREAM_STALL_DETECTED: no chunk for ${streamStallMs}ms pre-result (chunkCount=${state.chunkCount}, turnElapsed=${stalledAfterMs}ms). Aborting wedged query.`);
            try { this.abortController?.abort(); } catch { /* best effort */ }
            // Throw so the existing catch path logs the error, yields it to the
            // UI, and emits the terminal `complete` -- unwinding the stuck spinner.
            throw new Error(
              `Claude Code stopped responding: no output for ${Math.round(streamStallMs / 1000)}s. `
              + `The model stream went silent (this can happen during a long thinking phase). `
              + `The turn was ended -- send your message again to retry.`,
            );
          }

          if (raceResult.kind === 'chunk-error') {
            // Preserve the pre-existing behavior: an iterator.next() rejection
            // propagates to the catch(iterError) handler below.
            throw raceResult.error;
          }

          const iterResult = raceResult.result;
          if (iterResult.done) {
            this.drainExitCause = 'iterator-done';
            if (unsentWake !== null && sessionId && coldWakeText) {
              // The CLI went away before showing whether it answered the
              // settled task(s); it can no longer, so the result goes out once
              // on a new query rather than being lost.
              unsentWake = null;
              console.warn('[CLAUDE-CODE] TASK_RESULT_OWNER: cold-wake -- the live CLI ended before it answered the settled task(s)');
              this.teammateIdleMessagePending = true;
              this.emit('teammate:messageWhileIdle', { sessionId, message: coldWakeText });
            }
            break;
          }
          const rawChunk = iterResult.value;

          const chunk = rawChunk as any;
          state.chunkCount++;
          if (chunk?.type === 'system' && chunk.subtype === 'task_notification') {
            this.cliSessionState.afterNotification = null;
          }
          // The CLI's state report: never part of the transcript, never persisted.
          if (chunk?.type === 'system' && chunk.subtype === 'session_state_changed') {
            this.cliSessionState.seen = true;
            this.cliSessionState.afterNotification = chunk.state ?? null;
            if (unsentWake !== null && chunk.state === 'idle') {
              // The CLI went idle without a turn about the results: it had taken
              // them in, so the wake goes in now and this turn reads the reply.
              console.log('[CLAUDE-CODE] DRAIN_HANDOFF: the CLI reported idle without a turn about the settled task(s); sending the wake');
              sendUnsentWake(null);
            }
            continue;
          }
          if (unsentWake !== null && startsCliTurn(chunk)) {
            // The CLI started its turn about the results: the wake turn is that turn.
            unsentWake = null;
          }

          // Never part of the transcript (see CLAUDE_CODE_TRANSIENT_CHUNK_TYPES). Only the turn that
          // answered and is waiting for it hands it on; a frame carried into an adopting turn is stale.
          if (chunk && typeof chunk === 'object' && chunk.type === 'prompt_suggestion') {
            const suggestion = extractPromptSuggestion(chunk);
            if (suggestion && this.awaitingPromptSuggestion && state.completeEmitted) {
              console.log(`[CLAUDE-CODE] PROMPT_SUGGESTION: received ${Date.now() - (state.resultReceivedTime ?? Date.now())}ms after result`);
              this.awaitingPromptSuggestion = false;
              this.promptSuggestionDeadline = null;
              this.drainExitCause = 'resolved';
              yield { type: 'prompt_suggestion', suggestion };
              break;
            }
            continue;
          }

          // Until the CLI answers an adopted turn's message, its frames belong to the
          // CLI's own turn about a settled task: only task lifecycle counts (drainHandoff.ts).
          if (bindUuid !== null) {
            if (answersPushedMessage(chunk, bindUuid)) {
              console.log(`[CLAUDE-CODE] DRAIN_HANDOFF: the CLI answered this turn's message (${chunk.type} frame) after ${foreignChunkCount} frame(s) of its own turn`);
              bindUuid = null;
            } else {
              foreignChunkCount++;
              if (chunk?.type === 'result') foreignResultSeen = true;
              else if (chunk?.type === 'assistant') foreignResultSeen = false;
            }
          }
          const beforeOwnReply = bindUuid !== null;
          // An adopted turn's own reply has started: steerable from here on.
          // A `result` frame is excluded: a steer between it and the
          // `leadReplyPending = false` below would be accepted but not tracked.
          if (adopted && bindUuid === null && unsentWake === null && !state.completeEmitted && chunk?.type !== 'result') {
            this.leadReplyPending = true;
          }

          // #1978: a steered message the turn's last model request missed is
          // answered by the CLI in a turn of its own right after this result.
          // Keep reading it as this turn, so the session neither goes idle in
          // between nor answers the message on a second query.
          if (this.steeredUnanswered.size > 0 && !beforeOwnReply && !state.completeEmitted) {
            for (const uuid of [...this.steeredUnanswered]) {
              if (answersPushedMessage(chunk, uuid)) this.steeredUnanswered.delete(uuid);
            }
            if (chunk?.type === 'result' && this.steeredUnanswered.size > 0) {
              console.log(`[CLAUDE-CODE] STEER: the turn ended before taking in ${this.steeredUnanswered.size} steered message(s); reading the CLI's own turn for them (#1978)`);
              continue;
            }
          }

          // Grace-period stdin-close logic. The SDK's `isSingleUserTurn` is
          // false because we always pass an AsyncIterable prompt -- so the
          // SDK does NOT close stdin on `type: 'result'` for us. Instead, we
          // arm a 5s timer on the first result chunk and reset it on every
          // subsequent chunk, ending the prompt controller only after the
          // binary has been silent for the grace period. This lets late
          // can_use_tool requests (the original "Stream closed" trigger)
          // complete on the still-open stdin while still letting the turn
          // finish in a bounded amount of time.
          // Neither the CLI's own turn nor a pending live wake ends stdin on a timer.
          if (typeof chunk === 'object' && chunk !== null && !beforeOwnReply && !this.liveWake) {
            // A notification-flush result (num_turns=0, no output, emitted on
            // resume before the real turn runs) is NOT end-of-turn. Arming the
            // grace timer on it starts a 5s-silence countdown while the CLI is
            // still working — during a long background sub-agent (minutes of
            // main-stream silence) the timer fires, ends the control channel,
            // and every later canUseTool/hook fails "Stream closed" while the
            // subprocess runs away. Only arm on the REAL result. See NIM-1470.
            const armsGraceTimer = shouldArmGraceTimerForResult(
              chunk,
              state.sawTaskNotificationThisTurn,
              state.sawAssistantOutputThisTurn,
            );
            if (armsGraceTimer && state.resultReceivedTime === null) {
              state.resultReceivedTime = Date.now();
              state.resultReceivedChunkCount = state.chunkCount;
              console.log(`[CLAUDE-CODE] RESULT_MESSAGE_RECEIVED: turnElapsed=${state.resultReceivedTime - queryStartTime}ms chunkCount=${state.chunkCount} subtype="${chunk.subtype}" isError=${chunk.is_error === true}`);
              armPromptEndTimer('grace-period-after-result');
            } else if (state.resultReceivedTime !== null) {
              // Activity continued after the real result -- reset the grace
              // timer so we don't kill stdin while the binary is still working.
              armPromptEndTimer('grace-period-reset-on-activity');
            }
          }

          // Diagnostic: detect a "Stream closed" tool_result at the raw chunk level.
          // Narrow match: only fires when the chunk is a user/tool_result with is_error=true
          // AND the content string contains "Stream closed". Avoids false positives from
          // successful Bash output that happens to contain the phrase (e.g., git log echoing
          // a commit message about the stream-close fix).
          if (typeof chunk === 'object' && chunk !== null && chunk.type === 'user' && Array.isArray(chunk.message?.content)) {
            const hasStreamClosedError = chunk.message.content.some((item: any) =>
              item?.type === 'tool_result'
              && item.is_error === true
              && typeof item.content === 'string'
              && item.content.includes('Stream closed')
            );
            if (hasStreamClosedError) {
              const streamClosedResult = chunk.message.content.find((item: any) =>
                item?.type === 'tool_result'
                && item.is_error === true
                && typeof item.content === 'string'
                && item.content.includes('Stream closed')
              );
              const rawToolUseId = typeof streamClosedResult?.tool_use_id === 'string'
                ? streamClosedResult.tool_use_id
                : undefined;
              const rawToolName = rawToolUseId ? state.toolCallsById.get(rawToolUseId)?.name : undefined;
              const chunkJson = JSON.stringify(chunk);
              const timeSinceResult = state.resultReceivedTime !== null
                ? `${Date.now() - state.resultReceivedTime}ms (result was chunk #${state.resultReceivedChunkCount})`
                : 'result not yet received';
              console.error(`[CLAUDE-CODE] STREAM_CLOSED_RAW_CHUNK: chunkType="${chunk.type}" chunkSubtype="${chunk.subtype}" chunkCount=${state.chunkCount} turnElapsed=${Date.now() - queryStartTime}ms stderrLines=${state.stderrLines.length} timeSinceResult=${timeSinceResult}`);
              console.error(`[CLAUDE-CODE] STREAM_CLOSED_RAW_CHUNK: ${chunkJson.substring(0, 500)}`);
              if (state.stderrLines.length > 0) {
                console.error(`[CLAUDE-CODE] STREAM_CLOSED_RAW_CHUNK stderr: ${state.stderrLines.join('').trim().substring(0, 500)}`);
              }
              this.recordStreamClosedToolFailure({
                sessionId,
                hideMessages,
                toolName: rawToolName,
                resultText: streamClosedResult?.content ?? 'Stream closed',
              });
            }
          }

          // Log raw SDK chunks to database (non-blocking for streaming performance)
          // Extract SDK-provided uuid for deduplication in sync.
          // Skip transient chunk types (hook lifecycle, task progress, tool_progress,
          // auth_status, rate_limit_event): the live dispatch loop above already
          // reacted to them, and the persistent reparse path (ClaudeCodeRawParser)
          // ignores them, so persisting just inflates ai_agent_messages + sync churn.
          if (!turnController?.signal.aborted && (!beforeOwnReply || (chunk?.type === 'system' && chunk.subtype === 'init'))) {
            if (chunk?.type === 'system' && chunk.subtype === 'init' && turnQuery) {
              const capabilities: string[] = Array.isArray(chunk.capabilities) ? chunk.capabilities : [];
              const pipe = this.mcpAppPipes.get(turnQuery) ?? {
                query: turnQuery, capabilities, approval: appApproval, signal: turnController?.signal,
                policyKey: () => resolvePermissionMode(this.currentMode) === options.permissionMode
                  ? JSON.stringify([options.cwd, options.permissionMode, isMetaAgent, launchTrust?.trusted, launchTrust?.mode]) : '',
              };
              this.mcpAppPipes.set(turnQuery, pipe);
              normal?.use(pipe);
              this.mcpAppToolsAvailable = capabilities.includes('mcp_tool_ui_meta_v1') && supportsMcpAppTools(pipe);
              this.mcpAppExecutable = options.pathToClaudeCodeExecutable;
            }
            mcpAppCapture?.observe(chunk);
          }
          if (sessionId && !isTransientClaudeCodeChunk(chunk)) {
            // Two storage passes, both on clones -- the live dispatch loop below
            // still uses the untouched `chunk`:
            //   1. slim: drop dead-weight fields (tool_use_result.originalFile/
            //      patch/etc and thinking signatures) that no consumer reads.
            //   2. cap:  bound oversized tool_result payloads head-and-tail.
            //      tool_use blocks and images pass through at any size.
            const rawChunkJson = typeof chunk === 'string'
              ? JSON.stringify({ type: 'text', content: chunk })
              : JSON.stringify(capClaudeCodeChunkForStorage(slimClaudeCodeChunkForStorage(chunk)));
            // Non-string chunks from SDK have a uuid field we can use for deduplication
            const providerMessageId = typeof chunk !== 'string' ? chunk.uuid : undefined;

            // Determine if this chunk should be searchable (assistant text without tool content)
            // Only assistant messages with text content (no tool_use/tool_result) are searchable
            const isSearchable = isSearchableAssistantChunk(chunk);

            this.logAgentMessageNonBlocking(sessionId, 'claude-code', 'output', rawChunkJson, undefined, hideMessages, providerMessageId, isSearchable);
            // Drive incremental transcript transformation. Without this, the
            // canonical store only advances on the next aiLoadSession from
            // the renderer, which never fires when the user's active session
            // isn't this one -- so widgets keyed on canonical events (e.g.
            // developer_git_commit_proposal's GitCommitConfirmationWidget)
            // never appear when a turn pauses mid-stream waiting on user
            // input. Fire-and-forget so the chunk loop stays responsive;
            // the per-session lock inside TranscriptTransformer serializes
            // concurrent calls and the next chunk picks up anything that
            // hadn't flushed in time.
            this.scheduleTranscriptProcessing(sessionId);
          }

          // if (state.chunkCount <= 5) {
          //     typeof chunk === 'string'
          //       ? { type: 'string', length: chunk.length, preview: chunk.substring(0, 100) }
          //       : JSON.stringify(chunk, null, 2)
          //   );
          // }

          if (!state.firstChunkTime) {
            state.firstChunkTime = Date.now();
            const timeToFirstChunk = state.firstChunkTime - queryStartTime;
            // console.log(`[CLAUDE-CODE] First chunk received in ${timeToFirstChunk}ms from query start`);
            if (timeToFirstChunk > 10000) {
              console.warn(`[CLAUDE-CODE] Time to first chunk was ${timeToFirstChunk}ms (>10s threshold) - possible Windows Defender/antivirus delay during subprocess spawn`);
            }
          }
          // All chunk types go through the adapter. Provider dispatches on parsed items
          // for side effects only -- the adapter owns all parsing and canonical event emission.
          const parsed = transcriptAdapter?.processChunk(chunk) ?? [];
          let breakOuter = false;
          for (const item of parsed) {
            // While draining background sub-agents AFTER the lead turn already
            // emitted `complete`, the only items we still act on are sub-agent
            // task lifecycle events (system_task → activeTasks). Everything else
            // here — sub-agent assistant text, tool calls, usage — must NOT be
            // yielded: the consumer already received isComplete:true and any further
            // text would mutate the finished parent response. See NIM-1344 / #732 (Medium).
            // A shell the CLI acknowledged as launched runs in it from now on,
            // even when the frame is not shown (a CLI turn read while draining
            // or before the wake's own turn starts). Tracked until its
            // task_started or task_notification (V1-20).
            if (item.kind === 'tool_result' && !item.isError && isLeadToolResultChunk(chunk)) {
              const launchedShell = backgroundShellIdFromAcknowledgement(item.content);
              const tracked = launchedShell ? this.activeTasks.get(launchedShell) : undefined;
              if (launchedShell && !tracked) this.launchedShellsAwaitingStart.add(launchedShell);
              // Already tracked (it may even have ended before its acknowledgement
              // arrived): the acknowledgement is its background evidence, which
              // releases a result held for lack of it (V1-21).
              if (tracked && recordBackgroundEvidence(tracked, this.drainTerminalNotifications)) {
                this.emitTaskUpdate(sessionId).catch(() => {});
              }
            }
            if ((beforeOwnReply || (state.completeEmitted && (this.drainingBackgroundTasks || this.awaitingPromptSuggestion))) && item.kind !== 'system_task') {
              continue;
            }
            switch (item.kind) {
              case 'text':
                state.fullContent += item.text;
                state.sawAssistantOutputThisTurn = true;
                yield { type: 'text', content: item.text };
                break;

              case 'session_id':
                // Fail loud if we asked the SDK to resume session X and it reports a
                // different session Y. That means resume silently failed (the CLI
                // couldn't find the transcript, the file was corrupt, the --resume
                // flag never made it, etc.) and we'd otherwise happily start a new
                // conversation on top of what the user thinks is an existing thread.
                // Forked sessions are exempt: `forkSession: true` tells the CLI to
                // intentionally emit a new session ID from the source conversation.
                if (options.resume && !options.forkSession && item.id !== options.resume) {
                  const mismatchError = new Error(
                    `[CLAUDE-CODE] Session resume mismatch: requested resume of ` +
                    `"${options.resume}" but SDK reported session "${item.id}". ` +
                    `The prior conversation is not loaded. Aborting so the user sees ` +
                    `the failure rather than silently starting a fresh session.`
                  );
                  console.error(mismatchError.message);
                  throw mismatchError;
                }
                if (sessionId) {
                  this.sessions.captureSessionId(sessionId, item.id);
                }
                break;

              case 'usage':
                state.usageData = item.usage;
                if (item.isPerStep) {
                  state.lastAssistantUsage = item.usage;
                  // Surface context fill live, per assistant step, so the UI's
                  // context indicator updates throughout a long agentic turn
                  // instead of only at the `result` chunk (turn end). This is a
                  // mid-turn snapshot: contextFillTokens ONLY -- cumulative
                  // input/output usage stays on the `complete` chunk to avoid
                  // double-counting. See NIM-868.
                  const stepContextTokens =
                    (item.usage?.input_tokens || 0)
                    + (item.usage?.cache_read_input_tokens || 0)
                    + (item.usage?.cache_creation_input_tokens || 0);
                  if (stepContextTokens > 0) {
                    yield { type: 'context_usage', contextFillTokens: stepContextTokens };
                  }
                }
                if (item.modelUsage) state.modelUsageData = item.modelUsage;
                break;

              case 'context_report':
                // Only ever set on a /context turn. Carried to the `complete`
                // chunk so AIService can use the exact figures instead of
                // re-deriving them from the rendered markdown.
                state.structuredContextUsage = normalizeStructuredContextUsage(item.usage);
                break;

              case 'tool_use': {
                state.toolCallCount++;
                // A tool is now executing; disarm the stall watchdog until its
                // result comes back (main-stream silence is legitimate). NIM-1481.
                state.outstandingToolCalls++;
                state.sawAssistantOutputThisTurn = true;
                const { toolId, toolName, args, isMcp, isSubagent } = item;

                if (toolName === 'TodoWrite' && args?.todos) {
                  this.emitTodoUpdate(sessionId, args.todos as any[]).catch(() => {});
                }

                // The CLI emits ScheduleWakeup tool calls but its tool_result is informational only --
                // nothing in the SDK actually fires the wakeup. Route through Nimbalyst's
                // SessionWakeupScheduler so the prompt is re-queued at fire time.
                if (toolName === 'ScheduleWakeup' && sessionId && workspacePath) {
                  this.handleScheduleWakeupTool(sessionId, workspacePath, args || {}).catch(err => {
                    console.error('[CLAUDE-CODE] handleScheduleWakeupTool failed:', err);
                  });
                }

                const isSdkNativeTool = SDK_NATIVE_TOOLS.includes(toolName);
                const isNimbalystHandled = NIMBALYST_HANDLED_TOOLS.includes(toolName);
                if (!toolName || isMcp || isSdkNativeTool || isNimbalystHandled || isSubagent) {
                  // Handled by SDK, a subagent spawn, or a Nimbalyst side-effect handler above
                } else if (this.toolHandler) {
                  // Unknown, non-MCP, non-whitelisted tool. Almost always means Anthropic
                  // added a new CLI-native tool we haven't added to SDK_NATIVE_TOOLS yet.
                  // Log a warning and treat it as SDK-native rather than routing to our
                  // toolHandler (which will throw "Unknown tool" and can leave the CLI's
                  // control stream in a broken state -- see hook_0 "Stream closed" cascade).
                  console.warn(`[CLAUDE-CODE] Unrecognized tool "${toolName}" not in SDK_NATIVE_TOOLS whitelist; assuming CLI-native and skipping local execution.`);
                }

                const toolCall = { id: toolId, name: toolName, arguments: args };
                state.toolCallsById.set(toolId, toolCall);
                // Yield so AIService can track tool calls (notification text reset,
                // worktree inference, file tracking side effects). Parity with
                // Codex/OpenCode providers -- the result is attached later in
                // `tool_result` and picked up via state.toolCallsById.
                yield { type: 'tool_call', toolCall };
                break;
              }

              case 'tool_result': {
                // A failed or denied call may never reach PostToolUse.
                if (sessionId) agentToolActivity.finished(sessionId, item.toolUseId);
                claudeShellPost(sessionId, item.toolUseId, { failed: item.isError === true });
                const toolCall = state.toolCallsById.get(item.toolUseId);
                if (toolCall) {
                  const { isDuplicate, isBackgroundAck } = applyToolResultToToolCall(toolCall, item.content, item.isError);
                  if (isDuplicate) break;
                  // #1341: the harness backgrounded an interactive prompt that
                  // is still waiting on the user. The call is still outstanding
                  // -- don't decrement the watchdog's counter or settle
                  // anything on a result that hasn't arrived yet.
                  if (isBackgroundAck) break;
                  // Tool finished -- re-arm the stall watchdog for the model's
                  // next thinking/generation phase. NIM-1481.
                  state.outstandingToolCalls = Math.max(0, state.outstandingToolCalls - 1);

                  // The result is attached by mutating the object yielded at
                  // tool_use, which a consumer that already handled that chunk
                  // can never observe. Announce the completion so liveness
                  // tracking -- the Git journal behind the menu-bar indicator --
                  // can settle the call instead of spinning until turn end.
                  yield { type: 'tool_result', toolCall };

                  // Diagnostic: detect "Stream closed" errors from the native binary
                  const resultText = typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
                  if (item.isError && resultText.includes('Stream closed')) {
                    this.recordStreamClosedToolFailure({
                      sessionId,
                      hideMessages,
                      toolName: extractStreamClosedToolName({
                        isError: item.isError,
                        resultText,
                        toolName: toolCall.name,
                      }) ?? toolCall.name,
                      resultText,
                    });
                    const timeSinceResult = state.resultReceivedTime !== null
                      ? `${Date.now() - state.resultReceivedTime}ms (result was chunk #${state.resultReceivedChunkCount})`
                      : 'result not yet received';
                    const controllerState = this.promptController
                      ? (this.promptController.isEnded() ? 'ended' : 'open')
                      : 'null';
                    console.error(`[CLAUDE-CODE] STREAM_CLOSED_DIAGNOSTIC: tool="${toolCall.name}" toolUseId="${item.toolUseId}" isError=${item.isError} stderrLines=${state.stderrLines.length} chunkCount=${state.chunkCount} turnElapsed=${Date.now() - queryStartTime}ms timeSinceResult=${timeSinceResult} promptController=${controllerState}`);
                    console.error(`[CLAUDE-CODE] STREAM_CLOSED_DIAGNOSTIC: resultText="${resultText.substring(0, 300)}"`);
                    if (state.stderrLines.length > 0) {
                      console.error(`[CLAUDE-CODE] STREAM_CLOSED_DIAGNOSTIC: stderr="${state.stderrLines.join('').trim().substring(0, 500)}"`);
                    }
                  }

                  this.processTeammateToolResult(sessionId, toolCall.name, toolCall.arguments, item.content, toolCall.isError === true, toolCall.id);

                  // Mirror SDK-native task-list mutations into session metadata so
                  // the UI can show the tasks for this session (TaskCreate id is
                  // only available in the result, so capture happens here).
                  if (!toolCall.isError) {
                    this.captureTaskListMutation(sessionId, toolCall.name, toolCall.arguments, item.content);
                  }

                  if (item.toolUseId) {
                    for (const task of this.activeTasks.values()) {
                      // Only settle FOREGROUND tasks here (the tool call blocked
                      // until completion). A backgrounded task's tool_result is a
                      // launch acknowledgement while it is still running; settling
                      // on it killed the task at turn-end teardown. NIM-1470.
                      if (task.toolUseId !== item.toolUseId) continue;
                      // A launch acknowledgement is positive evidence the task
                      // was backgrounded, whatever state it is in by now. The
                      // CLI does not always follow it with a task_updated patch,
                      // so this is how a command launched in the foreground and
                      // then auto-backgrounded gets promoted (#1493) — and, for
                      // a fast task that already reported terminally, it is the
                      // only thing that can release the notification held for
                      // it. Keyed off the content, not off a declined settle:
                      // a terminal task declines for that reason alone and says
                      // nothing about how it was launched. #1410 / #1470.
                      if (!toolCall.isError && isBackgroundLaunchAcknowledgement(item.content, task.taskType === 'local_bash' ? task.taskId : undefined)) {
                        if (recordBackgroundEvidence(task, this.drainTerminalNotifications)) {
                          this.emitTaskUpdate(sessionId).catch(() => {});
                        }
                      }
                      if (!shouldSettleTaskFromToolResult(task, item.content)) break;
                      task.status = toolCall.isError ? 'failed' : 'completed';
                      const summaryText = extractToolResultText(item.content);
                      if (summaryText) task.summary = summaryText.substring(0, 200);
                      this.emitTaskUpdate(sessionId).catch(() => {});
                      break;
                    }
                  }
                }
                break;
              }

              case 'error': {
                let errorMessage = item.message;
                const errorChunk = item.chunk;

                if (errorChunk?.type === 'assistant' && errorChunk?.error === 'authentication_failed') {
                  this.logError(sessionId, 'claude-code', new Error(errorMessage), 'assistant_chunk', 'authentication_error', hideMessages);
                  yield { type: 'error', error: errorMessage, isAuthError: true };
                  // No `complete` here -- finishTurn owns terminal completion.
                  breakOuter = true;
                  break;
                }

                if (errorChunk?.type === 'result') {
                  errorMessage = extractResultChunkErrorMessage(errorChunk);
                  const { isAuthError, isExpiredSessionError, isServerError } = detectResultChunkErrorFlags(errorMessage);

                  if (isExpiredSessionError && sessionId) {
                    this.sessions.expireSession(sessionId);
                    errorMessage = 'Your previous conversation session has expired and can no longer be resumed. Please send a new message to start a fresh conversation - your chat history is still visible but the AI will start with a clean context.';
                  }

                  const isBedrockToolError = isBedrockToolSearchError(errorMessage);
                  if (isServerError) errorMessage += '\n\nClaude may be experiencing issues. Check https://status.anthropic.com for service status.';
                  if (isBedrockToolError) errorMessage = buildBedrockToolErrorGuidance(errorMessage);

                  const isRateLimitError = /rate limit/i.test(errorMessage);
                  const is1mModel = this.config.model != null && this.config.model.includes('-1m');
                  if (isRateLimitError && is1mModel) errorMessage += '\n\nThis 1M context model may not be available on your plan.';

                  const errorType = isAuthError ? 'authentication_error' : isBedrockToolError ? 'bedrock_tool_error' : isExpiredSessionError ? 'expired_session_error' : 'api_error';
                  this.logError(sessionId, 'claude-code', new Error(errorMessage), 'result_chunk', errorType, hideMessages);
                  const usageLimit = state.blockingUsageLimit;
                  transcriptAdapter?.systemMessage(
                    usageLimit ? usageLimitSystemMessage(usageLimit, errorMessage, this.config.model) : errorMessage,
                    'error',
                  );

                  yield {
                    type: 'error',
                    error: errorMessage,
                    ...(isAuthError && { isAuthError: true }),
                    ...(isBedrockToolError && { isBedrockToolError: true }),
                    ...(isExpiredSessionError && { isExpiredSessionError: true }),
                    ...(isServerError && { isServerError: true }),
                    ...(usageLimit?.resetsAtMs != null && { usageLimitResetsAtMs: usageLimit.resetsAtMs }),
                    ...(usageLimit && { usageLimitType: usageLimit.limitType }),
                  };

                  // No `complete` here -- finishTurn owns terminal completion,
                  // and it flushes writes and processes the transcript first.
                  breakOuter = true;
                  break;
                }

                // A user chunk here is a slash command's stderr, not a failed turn.
                yield { type: 'error', error: errorMessage, ...(errorChunk?.type === 'user' && { isCommandStderr: true }) };
                break;
              }

              // -- Lifecycle items (side effects only, not transcript-relevant) --

              case 'system_init':
                yield* this.handleSystemInit(item.chunk, sessionId, hideMessages);
                break;

              case 'system_task': {
                if (item.subtype === 'task_notification') {
                  state.sawTaskNotificationThisTurn = true;
                }
                // An acknowledged launch becomes a tracked task on its first event,
                // whatever that event is (state table in systemTaskChunks.ts).
                const adoption = adoptAcknowledgedLaunch({
                  subtype: item.subtype,
                  chunk: item.chunk,
                  tasks: this.activeTasks,
                  acknowledged: this.launchedShellsAwaitingStart,
                });
                let taskChunk = adoption.chunk;
                if (item.subtype === 'task_started' && taskChunk.task_type === 'local_bash' && !taskChunk.is_backgrounded) {
                  const launch = state.toolCallsById.get(taskChunk.tool_use_id);
                  if (launch?.name === 'Bash' && !launch.isError && isBackgroundLaunchAcknowledgement(launch.result, taskChunk.task_id)) {
                    taskChunk = { ...taskChunk, is_backgrounded: true };
                  }
                }
                const taskChanged = this.handleSystemTask(item.subtype, taskChunk, sessionId);
                if (adoption.changed && !taskChanged) {
                  this.emitTaskUpdate(sessionId).catch(() => {});
                  this.publishBackgroundWait(sessionId);
                }
                if ((taskChanged || adoption.changed) && state.resultReceivedTime !== null) {
                  armPromptEndTimer('grace-period-task-state-changed');
                }
                break;
              }

              case 'system_compact':
                state.receivedCompactBoundary = true;
                state.lastAssistantUsage = undefined;
                yield { type: 'text', content: `Conversation compacted (was ${item.preTokens} tokens)` };
                break;

              case 'system_message':
                yield { type: 'text', content: item.text };
                break;

              case 'summary': {
                if (item.isAuthError) {
                  // console.error('[CLAUDE-CODE] Authentication error detected in summary:', item.text);
                  this.logError(sessionId, 'claude-code', new Error(item.text), 'summary_chunk', 'authentication_error', hideMessages);
                  yield { type: 'error', error: item.text, isAuthError: true };
                  // No `complete` here -- finishTurn owns terminal completion.
                  breakOuter = true;
                } else {
                  const displayMessage = item.text
                    ? `[Claude Agent]: ${item.text}`
                    : `[Claude Agent]: ${JSON.stringify(item.chunk)}`;
                  yield { type: 'text', content: displayMessage };
                }
                break;
              }

              case 'auth_status': {
                const authChunk = item.chunk;
                if (authChunk.error || authChunk.isAuthenticating === false) {
                  const errorMessage = authChunk.error || 'Authentication required';
                  // console.error('[CLAUDE-CODE] Auth status error:', errorMessage);
                  this.logError(sessionId, 'claude-code', new Error(errorMessage), 'auth_status_chunk', 'authentication_error', hideMessages);
                  yield { type: 'error', error: errorMessage, isAuthError: true };
                }
                if (authChunk.output?.length > 0) {
                  // console.log('[CLAUDE-CODE] Auth status output:', authChunk.output.join('\n'));
                }
                break;
              }

              case 'rate_limit': {
                const info = item.chunk.rate_limit_info;
                if (info && info.status !== 'allowed') {
                  state.blockingUsageLimit = blockingUsageLimit(info) ?? state.blockingUsageLimit;
                  yield { type: 'text', content: `\n\n${rateLimitMarker(info, this.config.model)}\n\n` };
                }
                break;
              }

              case 'api_retry':
                // Live waiting-indicator state only (#1911); main forwards it, never stores it.
                yield { type: 'api_retry', apiRetry: item.retry };
                break;

              case 'tool_progress':
              case 'tool_use_summary':
                // Informational only -- handled visually through transcript
                break;

              case 'unknown':
                if (item.extractedText) {
                  yield { type: 'text', content: item.extractedText };
                }
                break;
            }
          }
          if (breakOuter) break;

          // The CLI reads queued task notifications into its next model request, and
          // every request after the first follows a lead tool result. So whatever was
          // recorded by now reaches the model within this turn (#1410).
          if (!state.completeEmitted && isLeadToolResultChunk(chunk)) {
            state.notificationsTakenIn = this.drainTerminalNotifications.length;
          }

          // Yield `complete` as soon as the SDK reports the turn is done (`result`
          // chunk). state.usageData / state.lastAssistantUsage / state.modelUsageData were populated
          // by the parsed items above (via `usage` items from the result chunk).
          // The for-await keeps running so stdin stays open for late control
          // requests, but the consumer sees completion immediately.
          // Skip the CLI's "notification flush" result: on resume with pending
          // task notifications the CLI emits an empty success result (num_turns=0)
          // BEFORE processing the queued notification and the user's prompt.
          // Ending the turn here swallows the prompt — the real answer streams
          // afterward. Keep the loop (and the control channel) alive; the real
          // result completes the turn, and the post-loop fallback covers the
          // case where it never arrives. See NIM-1470.
          if (
            typeof chunk === 'object' && chunk !== null && !state.completeEmitted && !beforeOwnReply
            && isNotificationFlushResult(chunk, state.sawTaskNotificationThisTurn, state.sawAssistantOutputThisTurn)
          ) {
            console.log('[CLAUDE-CODE] Ignoring notification-flush result (num_turns=0, no output) — awaiting the real turn result');
            continue;
          }

          if (typeof chunk === 'object' && chunk !== null && chunk.type === 'result' && !state.completeEmitted && !beforeOwnReply) {
            this.leadReplyPending = false;
            await this.flushPendingWrites();
            if (sessionId) await this.processTranscriptMessages(sessionId);

            if (this.toolHooksService) {
              for (const file of await takeClaudeShellAttributedFiles(sessionId)) this.toolHooksService.getEditedFiles().add(file);
            }
            if (this.toolHooksService && this.toolHooksService.getEditedFiles().size > 0) {
              await this.toolHooksService.createTurnEndSnapshots();
            }

            const turnUsage = buildTurnCompleteUsage(state);

            const lastMessageContextTokens = state.lastAssistantUsage
              ? (state.lastAssistantUsage.input_tokens || 0)
                + (state.lastAssistantUsage.cache_read_input_tokens || 0)
                + (state.lastAssistantUsage.cache_creation_input_tokens || 0)
              : undefined;

            transcriptAdapter?.turnEnded(state.usageData, state.modelUsageData);

            // Decide BEFORE yielding `complete` whether background sub-agents will
            // keep this turn draining. The consumer runs willResumeAfterCompletion()
            // synchronously while handling `complete` to decide whether to end the
            // session; the flag must already be set or the deferral (and any later
            // continuation) is lost. See NIM-1344 / GitHub #732 (High).
            const willDrainSubagents = shouldDeferTeardownForSubagents(this.hasWorkRunningInCli());
            if (willDrainSubagents) {
              this.drainingBackgroundTasks = true;
              this.publishBackgroundWait(sessionId);
            }
            // Results the model took in during this turn are answered; only the rest
            // are still owed. A task that settled after the model's last tool result
            // gets a CLI turn of its own after this `result`: the turn drains, as if
            // the task were still running, and its live wake takes that CLI turn
            // over (#1410). Decided before `complete` for the same reason as above.
            if (state.notificationsTakenIn > 0) {
              this.logTaskResultOwner('cli-notification-in-turn', this.drainTerminalNotifications.slice(0, state.notificationsTakenIn));
            }
            this.drainTerminalNotifications = this.drainTerminalNotifications.slice(state.notificationsTakenIn);
            const settledUnseen = !willDrainSubagents && this.drainTerminalNotifications.length > 0;
            if (settledUnseen) this.drainingBackgroundTasks = true;
            this.prepareStreamClosedContinuation(sessionId, hideMessages);
            // Decided before `complete` too, so the consumer can tell mobile the turn is done while we
            // wait (willAwaitPromptSuggestion). The adopt flag itself is only raised after the yield.
            this.promptSuggestionDeadline = shouldAwaitPromptSuggestion({
              enabled: promptSuggestionsEnabled,
              hasSessionId: !!sessionId,
              willDrainSubagents: willDrainSubagents || settledUnseen,
              resultIsError: chunk.is_error === true,
              planMode: this.currentMode === 'planning',
              firstTurn: !resumedConversation,
              wasInterrupted: this.wasInterrupted,
            }) ? Date.now() + PROMPT_SUGGESTION_WAIT_MS : null;

            yield {
              type: 'complete',
              isComplete: true,
              ...(turnUsage ? { usage: turnUsage } : {}),
              ...(state.modelUsageData ? { modelUsage: state.modelUsageData } : {}),
              ...(lastMessageContextTokens !== undefined ? { contextFillTokens: lastMessageContextTokens } : {}),
              ...(state.structuredContextUsage ? { contextReport: state.structuredContextUsage } : {}),
              ...(state.receivedCompactBoundary ? { contextCompacted: true } : {})
            };
            state.completeEmitted = true;
            // The binary got a turn all the way through; give the next one a
            // fresh crash-retry budget (#1361).
            this.abnormalExitRetryCount = 0;

            // Break out of the chunk loop. The for-await would otherwise stay
            // alive indefinitely on sessions where the binary's task-list
            // `<system-reminder>` hook keeps trying can_use_tool requests over
            // closed stdin (each failure emits a tool_result(Stream closed)
            // chunk that resets the grace timer). Witnessed in the wild as
            // 13+ minute hangs after ScheduleWakeup-driven turns.
            //
            // Because this is a manual `while (true)` loop iterating via
            // iterator.next() (not for-await), `break` does NOT call
            // iterator.return(), so the SDK generator's internal state is
            // preserved for the next turn. The binary subprocess stays alive
            // for session resume (existing finally-block behavior).
            //
            // Teammate drainage at the next block reads from the same
            // leadQuery iterator if pending messages exist, so that flow
            // still works.
            //
            // EXCEPTION (NIM-1344 / #732): if a background sub-agent is still
            // running (activeTasks), do NOT break. The SDK streams that
            // sub-agent's task_progress/task_notification as later chunks on
            // this same iterator; breaking here would close stdin and kill it,
            // and its terminal notification would never reach handleSystemTask.
            // Keep draining until every task reports a terminal status (or the
            // loop exits for another reason, handled by finalizeBackgroundDrain).
            if (willDrainSubagents) {
              console.log(`[CLAUDE-CODE] SUBAGENT_DRAIN: lead turn complete but ${countRunningTasks(this.activeTasks.values())} sub-agent task(s) still running; deferring teardown to drain`);
              continue;
            }
            // The CLI is about to answer those results in a turn of its own; the live
            // wake hands it to the session instead of closing the CLI under it.
            if (settledUnseen) {
              console.log(`[CLAUDE-CODE] SUBAGENT_DRAIN: ${this.drainTerminalNotifications.length} background result(s) settled after the last tool result; the CLI answers them in its own turn`);
              if (this.startLiveWake(sessionId)) continue;
              this.drainExitCause = 'resolved';
              break;
            }
            // The SDK sends the suggestion after `result`; keep reading briefly for it. A follow-up
            // prompt adopts the live query meanwhile (promptSuggestionWait.ts).
            if (this.promptSuggestionDeadline !== null) {
              this.awaitingPromptSuggestion = true;
              continue;
            }
            break;
          }

          // While draining background sub-agents after `complete` was emitted,
          // exit as soon as every task has reported a terminal status.
          if (!this.liveWake && shouldExitDrain(state.completeEmitted, this.drainingBackgroundTasks, this.hasWorkRunningInCli())) {
            // Keep the CLI open for the wake carrying the results, so its own turn about them is not cut off.
            if (this.startLiveWake(sessionId)) continue;
            this.drainExitCause = 'resolved';
            console.log('[CLAUDE-CODE] SUBAGENT_DRAIN: all background sub-agent task(s) resolved; ending drain loop');
            break;
          }
        }
      } catch (iterError) {
        // Don't log abort errors - they're expected when user cancels
        const errMessage = (iterError as Error).message || '';
        const isAbort = (iterError as any).name === 'AbortError' || errMessage.includes('aborted');
        // Classify for finalizeBackgroundDrain: an abort/supersede while draining
        // is NOT an unexpected death (no continuation); any other throw is.
        this.drainExitCause = isAbort ? 'aborted' : 'iterator-error';
        if (!isAbort) {
          console.error('[CLAUDE-CODE] Error during iteration:', iterError);
          console.error('[CLAUDE-CODE] Error stack:', (iterError as Error).stack);
        }
        throw iterError;
      }

      // ── Process queued teammate messages via streamInput ──────────────
      // A turn that handed its query to a follow-up has nothing left to deliver.
      // Cast: handOffIfRequested() assigns 'handoff' out of the narrower's sight.
      if ((this.drainExitCause as DrainExitCause) !== 'handoff') {
        yield* injectPendingTeammateMessages({
          teammateManager: this.teammateManager,
          getLeadQuery: () => this.leadQuery as any,
          wasInterrupted: () => this.wasInterrupted,
          isAborted: () => !!this.abortController?.signal.aborted,
          markTransportDied: () => { this.transportDied = true; },
          logAgentMessageNonBlocking: (...args) => this.logAgentMessageNonBlocking(...args),
        }, state, sessionId);
      }

      // Slash-command-produced-nothing check and the terminal `complete`
      // (skipped when the `result` chunk already emitted one).
      yield* finishTurn(this.epilogueHost(), state, { sessionId, transcriptAdapter });

    } catch (error: any) {
      const outcome = yield* handleTurnError(
        {
          ...this.epilogueHost(),
          getResumeSessionId: (sid) => this.sessions.getSessionId(sid),
          checkSessionExists: (claudeSessionId) => this.checkSessionExists(claudeSessionId),
          getAbnormalExitRetryCount: () => this.abnormalExitRetryCount,
          maxAbnormalExitRetries: ClaudeCodeProvider.MAX_ABNORMAL_EXIT_RETRIES,
          consumeAbnormalExitRetry: () => { this.abnormalExitRetryCount++; },
        },
        state,
        error,
        sessionId,
      );
      if (outcome.retry) {
        // sendMessage consumes this flag at entry, so restore it for the retry.
        this.markMessagesAsHidden = state.hideMessages;
        yield* this.sendMessage(
          state.originalMessage,
          documentContext,
          sessionId,
          messages,
          workspacePath,
          attachments,
        );
        return;
      }
    } finally {
      const handingOff = this.drainExitCause === 'handoff' && this.drainHandoff && !this.drainHandoff.cancelled;
      if (!handingOff && mcpAppCapture) {
        if (turnController?.signal.aborted || this.drainExitCause === 'aborted' || this.drainExitCause === 'iterator-error' ||
            (this.abortController !== null && this.abortController !== turnController)) {
          mcpAppCapture.abort();
        } else {
          const savedPendingApps = mcpAppCapture.finishTurn();
          if (savedPendingApps) await savedPendingApps;
        }
      }
      if (this.drainExitCause === 'handoff' && this.drainHandoff && !this.drainHandoff.cancelled) {
        this.releaseToFollowUpTurn(this.drainHandoff, sessionId);
      } else if (this.abortController !== null && this.abortController !== turnController) {
        // A newer turn owns the live fields. Clearing them here would orphan its
        // subprocess, so only this turn's own subprocess is stopped.
        if (turnPromptEndTimer) {
          clearTimeout(turnPromptEndTimer);
          if (this.promptEndTimer === turnPromptEndTimer) this.promptEndTimer = null;
          turnPromptEndTimer = null;
        }
        try {
          turnQuery?.close();
        } catch (error) {
          console.warn('[CLAUDE-CODE] Closing superseded query failed:', error);
        }
      } else {
        // A handoff the follow-up gave up on is a supersede: the follow-up
        // starts its own query and aborts this one.
        if (this.drainExitCause === 'handoff') this.drainExitCause = 'aborted';
        this.endTurn(sessionId, hideMessages);
      }
      if (turnQuery) {
        // The SDK iterator can fail before it terminates its child. Retain
        // the normal lease until the OS acknowledges exit, even on errors.
        normal?.end(this.queryExit.get(turnQuery)?.());
      }
    }
  }

  private endTurn(sessionId: string | undefined, hideMessages: boolean): void {
    // Don't stop MCP health checks or clear mcpQuery between turns -
    // the SDK subprocess stays alive for session resume, so MCP operations
    // (health checks, reconnect) should keep working between turns.
    // They are cleaned up in abort() and when the provider is destroyed.
    // Kept for finalizeBackgroundDrain: after a drain, the subprocess must be
    // closed (not just stdin-ended) or it runs a doomed continuation turn
    // against the torn-down control channel and leaks. NIM-1470.
    const queryForDrainCleanup = this.leadQuery;
    this.leadQuery = null;
    this.adoptionPending = false;
    // Background commands drained with the turn; nothing it started is still running.
    if (sessionId) agentToolActivity.endTurn(sessionId);
    // Backgrounded commands close here, after the result's snapshot pass; their
    // links persist once the windows reconcile, so snapshot those files then.
    const hooksForShellSnapshots = this.toolHooksService;
    void claudeShellEndTurn(sessionId)
      .then(() => takeClaudeShellAttributedFiles(sessionId))
      .then((files) => files.length > 0 ? hooksForShellSnapshots?.createSnapshotsForFiles(files) : undefined)
      .catch((error) => console.warn('[CLAUDE-CODE] Turn-end shell snapshots failed:', error));
    ClaudeCodeProvider.streamingInstances.delete(this);
    this.leadReplyPending = false;
    this.steeredUnanswered.clear();
    this.abortController = null;
    this.wasInterrupted = false;
    this.interruptResolve = null;
    // End the persistent prompt stream so the SDK's streamInput generator
    // returns and closes the binary's stdin pipe cleanly. Safety net for
    // turns where the grace timer never armed (no result chunk received,
    // e.g. error path) or the controller is still open for some reason.
    // Idempotent inside the controller. Also clear the grace timer so it
    // can't fire after we're gone.
    if (this.promptEndTimer) {
      clearTimeout(this.promptEndTimer);
      this.promptEndTimer = null;
    }
    if (this.promptController) {
      this.promptController.end('sendMessage-finally');
      this.promptController = null;
    }

    // Finalize any deferred background sub-agent drain. Runs here — AFTER
    // leadQuery is nulled and the prompt controller is ended — so the
    // subagents:drainSettled handler's isLeadBusy() check reads false and can
    // actually release the deferred session. Reads drainExitCause /
    // drainingBackgroundTasks, so reset those only afterward. NIM-1344 / #732.
    this.finalizeBackgroundDrain(sessionId, queryForDrainCleanup);
    // The prompt stream just ended, so the CLI exits and takes its background
    // work with it, whether or not this turn was flagged as draining (an
    // adopted wake turn is not). Nothing later may wait on it (V1-20).
    this.reapWorkThatDiedWithCli(sessionId);
    this.drainingBackgroundTasks = false;
    this.awaitingPromptSuggestion = false;
    this.promptSuggestionDeadline = null;
    this.publishBackgroundWait(sessionId);
    this.drainExitCause = 'resolved';
    this.drainTerminalNotifications = [];
    this.drainGraceExpired = false;

    // Note: markMessagesAsHidden is reset at the START of sendMessage to prevent race conditions

    this.handlePostLeadTurnTeammateState(sessionId, hideMessages);
    this.emitPreparedStreamClosedContinuation(sessionId);
    this.finishStreamClosedTurnState();

    this.transportDied = false;
  }

  /**
   * Everything running in the CLI: tracked tasks still running, and shells the
   * CLI acknowledged as launched whose task_started has not arrived yet. An
   * acknowledged launch is a backgrounded shell already, so it gets a shell's
   * silence window and keeps the CLI open exactly as a started one does (V1-20).
   */
  private *workRunningInCli(): Iterable<{ status: string; taskType?: string; isBackgrounded?: boolean; description?: string; taskId?: string }> {
    for (const task of this.activeTasks.values()) {
      if (task.status === 'running') yield task;
    }
    for (const taskId of this.launchedShellsAwaitingStart) {
      yield { status: 'running', taskType: 'local_bash', isBackgrounded: true, taskId };
    }
  }

  /** The one answer to "is anything still running in this CLI"; every teardown and drain decision asks it. */
  private hasWorkRunningInCli(): boolean {
    return !this.workRunningInCli()[Symbol.iterator]().next().done;
  }

  /** The CLI is gone: what ran in it is stopped, and nothing waits on it any more. */
  private reapWorkThatDiedWithCli(sessionId: string | undefined): void {
    this.launchedShellsAwaitingStart.clear();
    const dead = reapRunningTasks(this.activeTasks.values());
    if (dead.length > 0) {
      console.warn(`[CLAUDE-CODE] SUBAGENT_TASK: the CLI closed with ${dead.length} task(s) still running; marking stopped. tasks=[${dead.join(', ')}]`);
      this.emitTaskUpdate(sessionId).catch(() => {});
    }
  }

  /**
   * How many times this session was stopped (abort()), not counting the abort
   * Send now falls back to on a session with no turn. The host cancels
   * in-flight background-result wakes when it changes (#2079).
   */
  public getStopCount(): number {
    return this.stopCount;
  }

  abort(): void {
    if (this.mcpAppSessionId) cancelMcpAppActions(this.mcpAppSessionId);
    if (this.leadQuery) this.mcpAppCaptures.get(this.leadQuery)?.abort();
    if (!this.abortIsTurnlessInterrupt) this.stopCount++;
    console.log('[CLAUDE-CODE] Abort called, abortController:', this.abortController ? 'exists' : 'NULL');
    this.streamClosedRetryCount = 0;
    this.abnormalExitRetryCount = 0;
    this.resetStreamClosedTurnState();

    // Resolve the interrupt promise so the Promise.race in the streaming loop
    // settles immediately, preventing the loop from hanging on a dead transport.
    if (this.interruptResolve) {
      this.interruptResolve();
      this.interruptResolve = null;
    }

    // End the persistent prompt stream so the SDK can close stdin. The finally
    // block in sendMessage will also handle this, but aborts can fire while
    // the for-await is mid-iteration -- if we don't end the controller here,
    // the SDK's streamInput stays blocked on its endPromise and the for-await
    // can hang waiting for chunks that never come from the dead transport.
    if (this.promptEndTimer) {
      clearTimeout(this.promptEndTimer);
      this.promptEndTimer = null;
    }
    if (this.promptController) {
      this.promptController.end('abort');
    }
    this.leadReplyPending = false;
    this.steeredUnanswered.clear();

    // Call base class abort (handles abortController and rejectAllPendingPermissions)
    super.abort();

    // Clean up Claude Code-specific pending user interactions
    this.rejectAllPendingConfirmations();
    this.rejectAllPendingQuestions();

    // Abort all managed teammates
    this.teammateManager.killAll();

    // Background sub-agent tasks run inside the subprocess we just killed, so
    // their terminal task_notification can never arrive. Left 'running', they
    // make the NEXT turn's `result` defer teardown and burn the whole drain
    // grace on work nobody is waiting for -- the session sits 'running' and
    // its queued prompts stall behind it. NIM-2458.
    if (this.drainingBackgroundTasks && !this.drainGraceExpired) {
      this.reportLostShells(this.currentSessionId);
    }
    this.launchedShellsAwaitingStart.clear();
    const orphanedTasks = reapRunningTasks(this.activeTasks.values());
    if (orphanedTasks.length > 0) {
      console.warn(`[CLAUDE-CODE] SUBAGENT_TASK: abort orphaned ${orphanedTasks.length} running task(s); marking stopped. tasks=[${orphanedTasks.join(', ')}]`);
      this.emitTaskUpdate(this.currentSessionId).catch(() => {});
    }

    // Clean up MCP health checks and persistent query reference
    this.stopMcpHealthChecks();
    this.mcpQuery = null;
    this.currentSessionId = undefined;
  }

  // Per-session "transcript processing already scheduled" flag. The streaming
  // chunk loop fires scheduleTranscriptProcessing per chunk, so without this
  // we'd queue one processNewMessages run per chunk; the per-session lock
  // inside TranscriptTransformer would serialize them, but we'd still pay N
  // DB roundtrips for what could have been one. Setting the flag at schedule
  // time and clearing it when the run starts coalesces bursts of chunks into
  // at most one in-flight run + one queued run per session.
  private transcriptProcessingScheduled: Set<string> = new Set();

  /**
   * Schedule a non-blocking pass over any unprocessed rows in
   * ai_agent_messages for this session. Mirrors what OpenCodeProvider,
   * CopilotCLIProvider, and OpenAICodexACPProvider do synchronously, but
   * fired-and-forgotten so the high-throughput Claude Code chunk loop stays
   * responsive. End-of-turn callers should still `await
   * processTranscriptMessages` directly to guarantee post-flush consistency.
   */
  private scheduleTranscriptProcessing(sessionId: string): void {
    if (!TranscriptMigrationRepository.hasService()) return;
    if (this.transcriptProcessingScheduled.has(sessionId)) return;
    this.transcriptProcessingScheduled.add(sessionId);
    queueMicrotask(() => {
      this.transcriptProcessingScheduled.delete(sessionId);
      void this.processTranscriptMessages(sessionId);
    });
  }

  /**
   * Drive the canonical transcript transformer forward for this session.
   * Best-effort: failures here must not abort the streaming turn, and the
   * next call (or end-of-turn aiLoadSession from the renderer) will catch
   * up. Without this, canonical events only get materialized when the
   * renderer's active session is read, so mid-turn widgets (the commit
   * proposal pending widget, AskUserQuestion, ExitPlanMode) never appear
   * when the user is viewing a different session.
   */
  private async processTranscriptMessages(sessionId: string): Promise<void> {
    try {
      if (TranscriptMigrationRepository.hasService()) {
        await TranscriptMigrationRepository.getService().processNewMessages(
          sessionId,
          'claude-code',
        );
      }
    } catch {
      // Best effort -- next chunk or post-flush call will catch up.
    }
  }

  private async maybeApplyDefaultSessionPhase(sessionId: string): Promise<void> {
    if (this.sessionPhaseFallbackAppliedFor.has(sessionId)) return;

    try {
      const { AISessionsRepository } = await import('../../../storage/repositories/AISessionsRepository');
      const session = await AISessionsRepository.get(sessionId);
      if (!session) return;
      // Raw store row: SQLite returns the flag as 0/1.
      if (fromDbBoolean(session.hasBeenNamed)) return;

      // Default phase fallback — only if the metadata tool or a prior turn has
      // not set a phase. Tags remain owned by the required metadata-tool call;
      // a second paid SDK side request duplicated that work and disturbed the
      // main conversation's prompt-cache policy.
      this.sessionPhaseFallbackAppliedFor.add(sessionId);
      const existingPhase = (session.metadata as any)?.phase;
      if (!existingPhase) {
        const fallbackMetadata = { phase: 'planning' };
        await AISessionsRepository.updateMetadata(sessionId, {
          metadata: fallbackMetadata,
        });
        // Mirror the broadcast/sync that SessionNamingService does for the
        // MCP-tool path so the kanban and iOS pick up the phase write.
        this.emit('session:metadata-updated', { sessionId, metadata: fallbackMetadata });
      }
    } catch (error) {
      // Best-effort -- never let fallback metadata disrupt the main session.
      console.warn('[CLAUDE-CODE] Session phase fallback failed:', (error as Error)?.message ?? error);
    }
  }

  /**
   * Interrupt the current turn so the session completes early.
   * The streaming loop breaks, the 'complete' chunk is still yielded,
   * and the AIService completion handler runs normally (including queue processing).
   * This is a graceful stop — unlike abort(), it doesn't kill the SDK subprocess.
   *
   * If there is no active lead query, defer to the BaseAIProvider default
   * (hard abort) so the caller still gets a sensible signal back, and report
   * `hadActiveTurn: false` — with no query and (usually) no abortController
   * that abort is a no-op, so the caller has to clear the session's live state
   * itself or a stuck-running session strands its queue forever (NIM-2434).
   */
  /** How long interruptCurrentTurn waits for the SDK to acknowledge before ending the turn locally. */
  protected interruptAckTimeoutMs = 5_000;

  async interruptCurrentTurn(): Promise<InterruptTurnResult> {
    const query = this.leadQuery;
    const controller = this.abortController;
    if (!query) {
      console.log('[CLAUDE-CODE] interruptCurrentTurn: no active lead query, falling back to abort');
      // A reset of a session with no turn, not a Stop (getStopCount).
      this.abortIsTurnlessInterrupt = true;
      try {
        const outcome = await super.interruptCurrentTurn();
        return { ...outcome, hadActiveTurn: false };
      } finally {
        this.abortIsTurnlessInterrupt = false;
      }
    }

    console.log('[CLAUDE-CODE] interruptCurrentTurn: interrupting active lead query');
    this.wasInterrupted = true;

    // The SDK's control request has no timeout of its own. If the CLI never
    // acknowledges, fall back to the pre-#2119 behaviour of ending the turn
    // locally so Send now does not wait for a hard Stop.
    const deadline = Date.now() + this.interruptAckTimeoutMs;
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const acknowledged = await Promise.race([
        query.interrupt().then(() => true),
        new Promise<false>(resolve => { ackTimer = setTimeout(() => resolve(false), this.interruptAckTimeoutMs); }),
      ]);
      if (!acknowledged) {
        console.warn(`[CLAUDE-CODE] interruptCurrentTurn: no interrupt acknowledgement after ${this.interruptAckTimeoutMs}ms; ending the turn locally`);
      }
    } catch (err) {
      console.warn('[CLAUDE-CODE] interruptCurrentTurn: interrupt() failed (transport may be closed):', err);
      // An attempted interrupt is not an acknowledgement: the original iterator
      // may still finish normally. If it has not by the same deadline an
      // unacknowledged interrupt gets, end the turn locally, so Send now never
      // waits without limit behind an iterator that stays pending.
      const fallback = setTimeout(() => {
        if (this.releaseInterruptedTurn(query, controller)) {
          console.warn('[CLAUDE-CODE] interruptCurrentTurn: the turn did not end after a rejected interrupt; ending it locally');
        }
      }, Math.max(0, deadline - Date.now()));
      fallback.unref?.();
      return { method: 'interrupt' };
    } finally {
      if (ackTimer) clearTimeout(ackTimer);
    }

    this.releaseInterruptedTurn(query, controller);
    return { method: 'interrupt' };
  }

  /**
   * Break the streaming loop of the turn `query` owns and reap its tasks.
   * False when terminal settlement or another turn replaced that owner
   * meanwhile: a successor's waiter and tasks are never released.
   */
  private releaseInterruptedTurn(query: Query, controller: AbortController | null): boolean {
    if (this.leadQuery !== query || this.abortController !== controller) return false;
    if (this.interruptResolve) {
      this.interruptResolve();
      this.interruptResolve = null;
    }

    // Background sub-agent tasks stream their task_notification on the query we
    // just interrupted, and the streaming loop breaks on that interrupt, so a
    // terminal status can no longer reach handleSystemTask -- the same reason
    // abort() reaps them. Left 'running', they make the NEXT turn's `result`
    // defer teardown to the drain loop: the session sits 'running' with its
    // queued prompts stalled behind it, and a silent drain then tells the
    // session a sub-agent was interrupted when none was. #1269.
    if (this.drainingBackgroundTasks) this.reportLostShells(this.currentSessionId);
    this.launchedShellsAwaitingStart.clear();
    const orphanedTasks = reapRunningTasks(this.activeTasks.values());
    if (orphanedTasks.length > 0) {
      console.warn(`[CLAUDE-CODE] SUBAGENT_TASK: interrupt orphaned ${orphanedTasks.length} running task(s); marking stopped. tasks=[${orphanedTasks.join(', ')}]`);
      this.emitTaskUpdate(this.currentSessionId).catch(() => {});
    }
    return true;
  }

  /**
   * Hand a user message to the running turn without interrupting it (#1978).
   * It goes onto the open prompt stream with priority 'next', which the CLI
   * reads at the turn's next model request, and with a uuid the CLI stamps
   * on its reply: a turn whose result arrives first keeps reading until the
   * CLI has answered it (see `steeredUnanswered`).
   *
   * `delivered: false` means nothing was sent and the caller still owns the
   * message: no turn is running, the turn already has its result or was
   * interrupted, it is draining background work, handing off its query, or
   * (an adopted turn) still reading the CLI's own turn before the CLI answered
   * its message, or waiting for the next-prompt suggestion. Not
   * `leadQuery.streamInput()`: that waits for the turn's result and then
   * closes stdin, the "Stream closed" failure the persistent prompt stream
   * exists to avoid.
   */
  /**
   * The query a `/btw` side question can ride on: the running turn's, or null
   * between turns (see claudeCode/sideQuestion.ts). The side question never
   * enters this query's transcript or changes its turn state.
   */
  getSideQuestionLiveQuery(): Query | null {
    return this.leadQuery;
  }

  async steerCurrentTurn(sessionId: string, message: string): Promise<SteerTurnResult> {
    const text = message.trim();
    const controller = this.promptController;
    const refusal = !text ? 'empty'
      : !this.leadQuery ? 'no-turn'
        : !this.leadReplyPending ? 'no-reply-pending'
          : !controller || controller.isEnded() ? 'prompt-stream-closed'
            : this.wasInterrupted ? 'interrupted'
              : this.drainingBackgroundTasks ? 'draining'
                : this.liveWake ? 'live-wake'
                  : this.awaitingPromptSuggestion ? 'awaiting-suggestion'
                    : this.drainHandoff ? 'handoff'
                      : this.promptEndTimer !== null ? 'result-received'
                        : null;
    // `!controller` is repeated for type narrowing; `refusal` already covers it.
    if (refusal || !controller) {
      console.log(`[CLAUDE-CODE] STEER: refused (${refusal}) for ${sessionId}`);
      return { delivered: false };
    }

    const uuid = randomUUID();
    // Registered before the write: the reply can arrive before deliver() resolves.
    this.steeredUnanswered.add(uuid);
    const delivered = await controller.deliver({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      priority: 'next',
      origin: { kind: 'human' },
      uuid,
    }, STEER_DELIVERY_TIMEOUT_MS);
    if (!delivered) {
      this.steeredUnanswered.delete(uuid);
      console.log(`[CLAUDE-CODE] STEER: refused (delivery-failed) for ${sessionId}`);
      return { delivered: false };
    }
    console.log(`[CLAUDE-CODE] STEER: handed a message to the running turn of ${sessionId} (#1978)`);

    if (sessionId) {
      await this.logAgentMessage(
        sessionId, 'claude-code', 'input',
        JSON.stringify({ prompt: text }),
        { deliveredMidTurn: true },
        false, undefined, true /* searchable */
      ).catch(err => console.warn('[CLAUDE-CODE] steerCurrentTurn: failed to log message:', err));
    }
    return { delivered: true };
  }

  /**
   * Interrupt the lead agent's current turn and queue a teammate message
   * to be delivered as a new user turn via streamInput.
   *
   * - If the lead is idle (no active query): stores the message for the next
   *   sendMessage() call and emits an event so AIService can trigger processing.
   * - If the lead has an active query: attempts interrupt() so the sendMessage()
   *   loop can inject the message via streamInput on the live transport. If the
   *   transport is already dead (turn finished but generator hasn't reached
   *   finally yet), interrupt() will fail gracefully and the message stays
   *   queued for the finally block to handle via resume.
   */
  async interruptWithMessage(message: string): Promise<void> {
    // A real teammate message arrived — reset the continuation guard so
    // the lead can get another continuation if its next turn also ends
    // with active teammates.
    this.continuationCount = 0;

    if (!this.leadQuery) {
      // Guard against duplicate idle triggers: if a teammate:messageWhileIdle event
      // was already emitted but sendMessage hasn't started yet, don't drain another.
      // The pending sendMessage will process the queue via its while loop.
      if (this.teammateIdleMessagePending) {
        console.log('[CLAUDE-CODE] interruptWithMessage: idle message already pending, skipping duplicate trigger');
        return;
      }

      const pendingMessageBatch = this.drainAndFormatPendingTeammateMessages();
      if (!pendingMessageBatch) return;

      console.log(`[CLAUDE-CODE] interruptWithMessage: lead is idle, triggering sendMessage for ${pendingMessageBatch.count} message(s): "${pendingMessageBatch.summaries}"`);
      this.emitTeammateMessageWhileIdle(pendingMessageBatch.formattedMessage);
      return;
    }

    // Interrupt the lead query. After interrupt(), the transport is dead and
    // streamInput will always fail. Set wasInterrupted so the while loop after
    // the for-await skips streamInput and lets the finally block re-trigger
    // delivery via a fresh sendMessage call.
    console.log('[CLAUDE-CODE] interruptWithMessage: interrupting active lead query');
    this.wasInterrupted = true;

    // Resolve the interrupt promise FIRST so the Promise.race in the streaming
    // loop settles immediately — this unblocks the JS side without waiting for
    // the SDK subprocess to acknowledge the interrupt.
    if (this.interruptResolve) {
      this.interruptResolve();
      this.interruptResolve = null;
    }

    try {
      await this.leadQuery.interrupt();
    } catch (err) {
      console.warn('[CLAUDE-CODE] interruptWithMessage: interrupt() failed (transport may be closed):', err);
    }
  }

  private handlePostLeadTurnTeammateState(sessionId: string | undefined, hideMessages: boolean): void {
    // If teammate messages are still queued (e.g. streamInput failed for a drained
    // message), re-trigger delivery now that leadQuery is null. This mirrors the
    // "lead is idle" path in interruptWithMessage.
    if (this.teammateManager.hasPendingTeammateMessages()) {
      const pendingMessageBatch = this.drainAndFormatPendingTeammateMessages();
      if (pendingMessageBatch) {
        console.log(`[CLAUDE-CODE] Re-triggering ${pendingMessageBatch.count} teammate message(s) after sendMessage exit: "${pendingMessageBatch.summaries}"`);
        this.emitTeammateMessageWhileIdle(pendingMessageBatch.formattedMessage);
      }
    } else if (this.transportDied) {
      // Transport died and no pending messages to re-trigger.
      // Abandon idle teammates since they can't be resumed.
      this.teammateManager.abandonIdleTeammates(sessionId);
    } else if (this.teammateManager.hasActiveTeammates() && !hideMessages) {
      // Skip for hidden commands (e.g., /context auto-fetch) — those are internal
      // bookkeeping calls that shouldn't drive teammate lifecycle.
      if (this.teammateManager.hasOnlyBackgroundAgents()) {
        // Only background agents (sub-agents) remain — no idle teammates to manage.
        // Don't trigger a continuation; the lead can't do anything useful for sub-agents.
        // The session stays deferred; teammates:allCompleted will fire when they finish
        // and deliverMessageToLead will restart the lead if there are results to deliver.
        console.log(`[CLAUDE-CODE] Lead turn ended with ${this.teammateManager.getActiveAgentCount()} background agent(s) still running, waiting for completion`);
        this.continuationCount = 0;
      } else if (this.teammateManager.hasPendingTeammateMessages()) {
        // Messages arrived while we were in the finally block (race between
        // streaming loop exit and interruptWithMessage). Drain and deliver them
        // instead of triggering a continuation or abandoning.
        const pendingMessageBatch = this.drainAndFormatPendingTeammateMessages();
        if (pendingMessageBatch) {
          console.log(`[CLAUDE-CODE] Finally block found ${pendingMessageBatch.count} pending teammate message(s), delivering: "${pendingMessageBatch.summaries}"`);
          this.continuationCount = 0;
          this.emitTeammateMessageWhileIdle(pendingMessageBatch.formattedMessage);
        }
      } else if (this.continuationCount < ClaudeCodeProvider.MAX_CONTINUATIONS) {
        // The lead's turn ended naturally but idle teammates exist that need managing.
        // Trigger a continuation so the lead gets another turn.
        // Guard: continuationCount prevents infinite loops if the lead's
        // continuation turns keep ending without resolving agents.
        console.log(`[CLAUDE-CODE] Lead turn ended with active agents, triggering continuation (${this.continuationCount + 1}/${ClaudeCodeProvider.MAX_CONTINUATIONS})`);
        this.continuationCount++;
        this.emitTeammateMessageWhileIdle('[System: Your previous turn ended but you still have active agents. Wait for their results, or take other actions as needed.]');
      } else {
        // Max continuations exhausted and the lead still didn't resolve teammates.
        // Abandon idle teammates to unstick the session.
        console.log(`[CLAUDE-CODE] Lead exhausted ${ClaudeCodeProvider.MAX_CONTINUATIONS} continuations without resolving teammates, abandoning idle teammates`);
        this.teammateManager.abandonIdleTeammates(sessionId);
        this.continuationCount = 0;
      }
    }
  }

  private resetStreamClosedTurnState(): void {
    this.sawStreamClosedThisTurn = false;
    this.streamClosedTranscriptLoggedThisTurn = false;
    this.streamClosedToolName = undefined;
    this.streamClosedContinuationPrepared = false;
    this.streamClosedContinuationMessagePending = null;
  }

  private finishStreamClosedTurnState(): void {
    if (!this.sawStreamClosedThisTurn) {
      this.streamClosedRetryCount = 0;
    }
    this.resetStreamClosedTurnState();
  }

  private recordStreamClosedToolFailure(params: {
    sessionId?: string;
    hideMessages: boolean;
    toolName?: string;
    resultText: string;
  }): void {
    const narrowedToolName = extractStreamClosedToolName({
      isError: true,
      resultText: params.resultText,
      toolName: params.toolName,
    });

    this.sawStreamClosedThisTurn = true;
    if (narrowedToolName) {
      this.streamClosedToolName = narrowedToolName;
    }

    if (
      params.sessionId
      && !params.hideMessages
      && !this.streamClosedTranscriptLoggedThisTurn
    ) {
      const message = buildStreamClosedContinuationMessage(this.streamClosedToolName);
      this.logError(
        params.sessionId,
        'claude-code',
        new Error(message),
        'stream_closed_tool_result',
        'stream_closed_transport',
        false,
      );
      this.streamClosedTranscriptLoggedThisTurn = true;
    }
  }

  private prepareStreamClosedContinuation(
    sessionId: string | undefined,
    hideMessages: boolean,
  ): void {
    if (this.streamClosedContinuationPrepared) return;
    this.streamClosedContinuationPrepared = true;

    const decision = classifyStreamClosedContinuation({
      sawStreamClosed: this.sawStreamClosedThisTurn,
      retryCount: this.streamClosedRetryCount,
      maxRetries: ClaudeCodeProvider.MAX_STREAM_CLOSED_RETRIES,
      drainExitCause: this.drainExitCause,
      hasPendingUserStop: hideMessages,
    });

    if (!decision.continue) {
      if (decision.reason === 'aborted' || decision.reason === 'not-applicable') {
        this.streamClosedRetryCount = 0;
      }
      if (decision.reason === 'exhausted') {
        console.warn(`[CLAUDE-CODE] Stream-closed recovery exhausted after ${this.streamClosedRetryCount}/${ClaudeCodeProvider.MAX_STREAM_CLOSED_RETRIES} retries`);
      }
      return;
    }

    if (
      !sessionId
      || this.teammateIdleMessagePending
      || this.teammateManager.hasPendingTeammateMessages()
      || this.teammateManager.hasActiveTeammates()
      || this.drainingBackgroundTasks
      || this.hasWorkRunningInCli()
    ) {
      return;
    }

    this.streamClosedRetryCount++;
    this.streamClosedContinuationMessagePending = buildStreamClosedContinuationMessage(this.streamClosedToolName);
    // Set before yielding `complete`; AIService checks willResumeAfterCompletion()
    // while handling that chunk, before this generator reaches finally.
    this.teammateIdleMessagePending = true;
    console.warn(`[CLAUDE-CODE] Stream-closed recovery scheduled (${this.streamClosedRetryCount}/${ClaudeCodeProvider.MAX_STREAM_CLOSED_RETRIES})`);
  }

  private emitPreparedStreamClosedContinuation(sessionId: string | undefined): void {
    if (!sessionId || !this.streamClosedContinuationMessagePending) return;
    this.emit('teammate:messageWhileIdle', {
      sessionId,
      message: this.streamClosedContinuationMessagePending,
    });
  }

  private drainAndFormatPendingTeammateMessages(): { formattedMessage: string; summaries: string; count: number } | null {
    const pendingMessages: TeammateToLeadMessage[] = [];
    while (this.teammateManager.hasPendingTeammateMessages()) {
      const message = this.teammateManager.drainNextTeammateMessage();
      if (message) {
        pendingMessages.push(message);
      } else {
        break;
      }
    }

    if (pendingMessages.length === 0) {
      return null;
    }

    return {
      formattedMessage: pendingMessages
        .map(message => `[Teammate message from "${message.teammateName}"]\n\n${message.content}`)
        .join('\n\n---\n\n'),
      summaries: pendingMessages.map(message => message.summary).join(', '),
      count: pendingMessages.length,
    };
  }

  private emitTeammateMessageWhileIdle(message: string): void {
    this.teammateIdleMessagePending = true;
    this.emit('teammate:messageWhileIdle', {
      sessionId: this.teammateManager.lastUsedSessionId,
      message,
    });
  }

  /**
   * Clean up provider resources including active subprocess
   * Called when provider is destroyed (e.g., app quit, session cleanup)
   */
  destroy(): void {
    console.log('[CLAUDE-CODE] Destroying provider');
    if (this.mcpAppSessionId) mcpAppRecords.revokeSession(this.mcpAppSessionId);

    // Clean up permission service
    if (this.permissionService) {
      this.permissionService.clearSessionCache();
      this.permissionService.rejectAllPending();
    }

    // Abort any active SDK subprocess and reject all pending user interactions
    // Base class destroy() calls abort(), sessions.clear(), permissions.clearSessionCache(), and removeAllListeners()
    super.destroy();
  }

  /**
   * Stop a specific managed teammate by name
   */
  public stopManagedTeammate(name: string): boolean {
    return this.teammateManager.stop(name);
  }

  /**
   * Check if any teammates are still active (running or idle).
   * Used by AIService to decide whether to defer endSession().
   */
  public hasActiveTeammates(): boolean {
    return this.teammateManager.hasActiveTeammates();
  }

  /**
   * Check if the lead is currently processing or about to process a message.
   * True when leadQuery is set (actively streaming), when a
   * teammate:messageWhileIdle event was emitted but sendMessage hasn't started yet,
   * or when a follow-up took over the live query and has not started streaming it.
   * Used by the teammates:allCompleted handler to avoid ending the session
   * while the lead is mid-turn.
   */
  public isLeadBusy(): boolean {
    return this.leadQuery !== null || this.teammateIdleMessagePending || this.adoptionPending;
  }

  /**
   * Check if the lead will resume after the current query completes.
   * Unlike isLeadBusy(), this does NOT check leadQuery (which is still set
   * when called from inside the generator's for-await loop). Checks both:
   * - teammateIdleMessagePending: a re-trigger event was already emitted
   * - hasPendingTeammateMessages: messages are queued but not yet triggered
   *   (e.g., interruptWithMessage queued a message and called interrupt(),
   *   but the finally block hasn't run yet to re-trigger delivery)
   * Used by AIService's 'complete' chunk handler.
   */
  public willResumeAfterCompletion(): boolean {
    return this.teammateIdleMessagePending
      || this.teammateManager.hasPendingTeammateMessages()
      // A background sub-agent is still running (or being drained) after the lead's
      // turn ended. endSession must be deferred so finalizeBackgroundDrain()'s later
      // continuation / settle isn't dropped for an inactive session. NIM-1344 / #732.
      || this.drainingBackgroundTasks
      || this.hasWorkRunningInCli();
  }

  /** The answered turn keeps its stream open only to read the next-prompt suggestion (promptSuggestionWait.ts). */
  public willAwaitPromptSuggestion(): boolean {
    return this.promptSuggestionDeadline !== null;
  }

  /** A follow-up can go onto this draining turn's live query (drainHandoff.ts); the host dispatches on it. */
  public canAcceptFollowUpDuringDrain(): boolean {
    // The live wake takes the query first; queued prompts follow its turn.
    if (this.liveWake) return false;
    return this.canAdoptLiveQuery(false);
  }

  private canAdoptLiveQuery(liveWakePending: boolean): boolean {
    const hasTeammateWork = this.teammateIdleMessagePending
      || this.teammateManager.hasPendingTeammateMessages()
      || this.teammateManager.hasActiveTeammates();
    return canAdoptAwaitingSuggestionQuery({
      awaiting: this.awaitingPromptSuggestion,
      hasLeadQuery: this.leadQuery !== null,
      promptStreamOpen: !!this.promptController && !this.promptController.isEnded(),
      wasInterrupted: this.wasInterrupted,
      hasPendingUserInteraction: this.hasPendingUserInteraction(),
      hasTeammateWork,
      hasPendingContinuation: this.streamClosedContinuationMessagePending !== null,
      handoffInProgress: this.drainHandoff !== null,
    }) || canAdoptDrainingQuery({
      hasLeadQuery: this.leadQuery !== null,
      draining: this.drainingBackgroundTasks,
      promptStreamOpen: !!this.promptController && !this.promptController.isEnded(),
      hasRunningTasks: this.hasWorkRunningInCli(),
      liveWakePending,
      graceExpired: this.drainGraceExpired,
      wasInterrupted: this.wasInterrupted,
      // The CLI's own turn about the settled task may be asking the user something;
      // the live wake takes that turn over, question included.
      hasPendingUserInteraction: !liveWakePending && this.hasPendingUserInteraction(),
      hasTeammateWork,
      // `streamClosedContinuationPrepared` only records that the check ran.
      hasPendingContinuation: this.streamClosedContinuationMessagePending !== null,
      handoffInProgress: this.drainHandoff !== null,
    });
  }

  /**
   * The last background task settled while the turn drained. The live CLI
   * answers it in a turn of its own; instead of closing the CLI mid-way through
   * that turn, this emits a wake whose turn takes over this live query
   * (drainHandoff.ts) and reads the CLI's turn. The draining turn stops reading
   * meanwhile. False leaves the old path: end the drain, close the CLI, and
   * wake on a fresh query.
   */
  private startLiveWake(sessionId: string | undefined): boolean {
    if (
      !sessionId
      || !shouldContinueWithTaskResults('resolved', this.drainTerminalNotifications)
      || !this.promptController || this.promptController.isEnded()
      || this.wasInterrupted || this.drainGraceExpired || this.drainHandoff
      || this.teammateIdleMessagePending
      || this.teammateManager.hasPendingTeammateMessages() || this.teammateManager.hasActiveTeammates()
      || this.streamClosedContinuationMessagePending !== null
    ) return false;
    if (this.promptEndTimer) {
      clearTimeout(this.promptEndTimer);
      this.promptEndTimer = null;
    }
    const liveWake = {
      live: buildTaskResultContinuationMessage(this.drainTerminalNotifications, { processClosed: false }),
      cold: buildTaskResultContinuationMessage(this.drainTerminalNotifications),
      timer: null as ReturnType<typeof setTimeout> | null,
      expired: false,
    };
    liveWake.timer = setTimeout(() => {
      liveWake.timer = null;
      liveWake.expired = true;
      console.warn(`[CLAUDE-CODE] SUBAGENT_DRAIN: no turn took the live wake within ${LIVE_WAKE_TIMEOUT_MS}ms; ending the drain`);
      const resolve = this.interruptResolve;
      this.interruptResolve = null;
      resolve?.();
    }, LIVE_WAKE_TIMEOUT_MS);
    this.liveWake = liveWake;
    console.log(`[CLAUDE-CODE] SUBAGENT_DRAIN: waking session ${sessionId} with ${this.drainTerminalNotifications.length} background task result(s) on the live query`);
    this.logTaskResultOwner('live-wake', this.drainTerminalNotifications);
    // The kind keeps the host from joining it with other held messages (#2079).
    this.emit('teammate:messageWhileIdle', { sessionId, message: liveWake.live, kind: 'live-task-wake' });
    return true;
  }

  /**
   * The host held this session's idle wake: an open prompt blocks the session
   * (possibly a question the CLI's own turn asked) or a turn is running. A
   * pending live wake keeps the CLI open while it waits: its fallback timer
   * would otherwise close the CLI under that open prompt.
   */
  public onIdleWakeHeld(): void {
    const wake = this.liveWake;
    if (!wake?.timer) return;
    clearTimeout(wake.timer);
    wake.timer = null;
    console.log('[CLAUDE-CODE] SUBAGENT_DRAIN: the host is holding the live wake; keeping the CLI open until it is released');
  }

  /**
   * A wake sent now would go into the live query instead of replacing the turn
   * that holds it: the live wake it is waiting for, or a follow-up a draining
   * turn can adopt. The host releases held wakes early only when this is true.
   */
  public canTakeIdleWakeNow(): boolean {
    return (this.liveWake !== null && !this.liveWake.expired) || this.canAcceptFollowUpDuringDrain();
  }

  /**
   * The host dropped this session's idle wake (the session ended), so no turn
   * will start for it. Stop reading as busy, and end a drain parked behind a
   * live wake without waking again.
   */
  public onIdleWakeDropped(): void {
    this.teammateIdleMessagePending = false;
    const wake = this.liveWake;
    if (!wake) return;
    if (wake.timer) clearTimeout(wake.timer);
    wake.timer = null;
    wake.expired = true;
    wake.discarded = true;
    console.log('[CLAUDE-CODE] TASK_RESULT_OWNER: dropped -- the host dropped the live wake for an ended session');
    const resolve = this.interruptResolve;
    this.interruptResolve = null;
    resolve?.();
  }

  /**
   * One line per settled background task naming the single path that answers
   * it, so main.log shows one owner per result (#2079): the CLI's notification
   * read into the running turn, the live wake that takes the CLI's own turn, or
   * a wake on a fresh query after the CLI was closed.
   */
  private logTaskResultOwner(path: 'cli-notification-in-turn' | 'live-wake' | 'cold-wake', notifications: TaskTerminalNotification[]): void {
    if (notifications.length === 0) return;
    console.log(`[CLAUDE-CODE] TASK_RESULT_OWNER: ${path} -- task(s) [${notifications.map(n => `${n.taskId}:${n.status}`).join(', ')}]`);
  }

  /** Asks the draining turn to stop iterating and waits for its live query. */
  private async takeOverDrainingQuery(): Promise<AdoptedQuery<Query, AgentToolHooks | null> | null> {
    const handoff = new DrainHandoff<Query, AgentToolHooks | null>();
    this.drainHandoff = handoff;
    // Wakes the draining loop, which is parked on a chunk that may not come
    // for minutes (a backgrounded shell streams nothing while it runs).
    this.interruptResolve?.();
    this.interruptResolve = null;
    const adopted = await awaitDrainHandoff(handoff);
    if (this.drainHandoff === handoff) this.drainHandoff = null;
    if (!adopted) {
      console.warn('[CLAUDE-CODE] DRAIN_HANDOFF: draining turn did not release its query in time; starting a new query (background tasks will stop)');
      return null;
    }
    console.log('[CLAUDE-CODE] DRAIN_HANDOFF: follow-up adopted the live query; background tasks keep running');
    return adopted;
  }

  /** At each loop boundary: records what an adopting turn needs and says whether to stop. */
  private handOffIfRequested(
    completeEmitted: boolean,
    iterator: AsyncIterator<unknown>,
    pendingNext: Promise<IteratorResult<unknown>> | null,
  ): boolean {
    const handoff = this.drainHandoff;
    if (!handoff || handoff.cancelled || !completeEmitted || !(this.drainingBackgroundTasks || this.awaitingPromptSuggestion)) return false;
    handoff.carry = { iterator, pendingNext };
    this.drainExitCause = 'handoff';
    return true;
  }

  /** Teardown for a turn whose query was adopted: nothing is ended, closed or reaped. */
  private releaseToFollowUpTurn(handoff: DrainHandoff<Query, AgentToolHooks | null>, sessionId: string | undefined): void {
    if (this.promptEndTimer) {
      clearTimeout(this.promptEndTimer);
      this.promptEndTimer = null;
    }
    const adopted: AdoptedQuery<Query, AgentToolHooks | null> = {
      query: this.leadQuery!,
      iterator: handoff.carry!.iterator,
      pendingNext: handoff.carry!.pendingNext,
      promptController: this.promptController!,
      abortController: this.abortController,
      toolHooksService: this.toolHooksService,
      // The live CLI holds the settled tasks' notifications and answers them in a turn of its own.
      bindToOwnTurn: this.drainTerminalNotifications.length > 0,
    };
    this.leadQuery = null;
    this.adoptionPending = true;
    ClaudeCodeProvider.streamingInstances.delete(this);
    this.wasInterrupted = false;
    this.interruptResolve = null;
    this.drainingBackgroundTasks = false;
    this.awaitingPromptSuggestion = false;
    this.promptSuggestionDeadline = null;
    this.publishBackgroundWait(sessionId);
    this.drainExitCause = 'resolved';
    this.drainGraceExpired = false;
    this.transportDied = false;
    handoff.release(adopted);
  }

  /**
   * Pushes onto the open prompt stream: a finite streamInput() closes stdin when it ends, killing the tasks.
   * `send` false (the live wake) pushes nothing and returns the message as `unsent`: the turn reads the CLI's own turn.
   */
  private async deliverToAdoptedQuery(
    adopted: AdoptedQuery<Query, AgentToolHooks | null>,
    promptInput: AsyncIterable<any>,
    builtPromptController: PromptStreamController,
    uuid: string | null,
    send: boolean,
    /** The host's stop latch; undefined on every desktop, where this check never fires. */
    hostSignal?: AbortSignal,
  ): Promise<{ query: AsyncIterable<any>; unsent: Parameters<PromptStreamController['push']>[0] | null; stopped?: true }> {
    const { value: followUp } = await promptInput[Symbol.asyncIterator]().next();
    // The host stopped the turn while the follow-up was being read. Nothing is
    // awaited between this check and the push below.
    if (hostSignal?.aborted) {
      builtPromptController.end('stopped');
      return { query: adopted.query as unknown as AsyncIterable<any>, unsent: null, stopped: true };
    }
    builtPromptController.end('adopted-live-query');
    if (send) {
      if (followUp && uuid) followUp.uuid = uuid;
      if (!followUp || !adopted.promptController.push(followUp)) {
        throw new Error('Claude Code closed its input before the follow-up could be delivered. Send it again.');
      }
    }
    if (typeof adopted.query.setPermissionMode === 'function') {
      try {
        await adopted.query.setPermissionMode(resolvePermissionMode(this.currentMode));
      } catch (error) {
        console.warn('[CLAUDE-CODE] DRAIN_HANDOFF: could not apply the follow-up turn\'s permission mode:', error);
      }
    }
    return { query: adopted.query as unknown as AsyncIterable<any>, unsent: send ? null : followUp ?? null };
  }

  /**
   * Process teammate-related side-effects after a tool_result is received.
   * Called from both chunk-processing paths to avoid duplication.
   */

  /** Handle system init chunk -- capture slash commands, skills, MCP health, etc. */
  private *handleSystemInit(
    chunk: any,
    sessionId: string | undefined,
    hideMessages: boolean,
  ): Generator<StreamChunk> {
    // Clean up stale "running" tasks from previous sessions/restarts
    if (sessionId && this.activeTasks.size === 0) {
      void stopStaleRunningTasks(sessionId, () => this.emit('message:logged', { sessionId, direction: 'output' }));
    }

    // Hydrate the in-memory task-list map from persisted metadata so TaskUpdate
    // deltas in a resumed session merge onto the existing board instead of
    // creating stubs (the map is per-provider-instance and starts empty).
    if (sessionId && this.taskListItems.size === 0) {
      void hydrateTaskListItems(sessionId, this.taskListItems);
    }

    // Every turn's init carries the current list; the newest frame wins.
    this.cliCapabilities = new Set(
      Array.isArray(chunk.capabilities) ? chunk.capabilities.filter((c: unknown) => typeof c === 'string') : [],
    );

    if (chunk.slash_commands && Array.isArray(chunk.slash_commands)) {
      this.slashCommands = chunk.slash_commands;
      ClaudeCodeProvider.cachedSdkSlashCommands = chunk.slash_commands;
    }
    if (chunk.skills && Array.isArray(chunk.skills)) {
      this.skills = chunk.skills;
      ClaudeCodeProvider.cachedSdkSkills = chunk.skills;
    }

    const mcpServerCount = Array.isArray(chunk.mcp_servers) ? chunk.mcp_servers.length : 0;
    (this as any)._initData = {
      mcpServerCount,
      slashCommandCount: Array.isArray(chunk.slash_commands) ? chunk.slash_commands.length : 0,
      agentCount: Array.isArray(chunk.agents) ? chunk.agents.length : 0,
      skillCount: Array.isArray(chunk.skills) ? chunk.skills.length : 0,
      pluginCount: Array.isArray(chunk.plugins) ? chunk.plugins.length : 0,
      toolCount: chunk.tools?.length || 0,
    };

    if (mcpServerCount > 0) {
      this.currentSessionId = sessionId;
      this.mcpQuery = this.leadQuery;
      this.checkMcpServerStatuses().catch(() => {});
      this.startMcpHealthChecks();
    }

    // The host has already persisted a provisional first-prompt title before
    // the provider starts. Do not also call Query.generateSessionTitle here:
    // NIM-1988 measured it as a byte-identical paid auxiliary request. Keep the
    // independent phase fallback without making another model call.
    if (sessionId) {
      this.maybeApplyDefaultSessionPhase(sessionId).catch(() => {});
    }
  }

  private hasPendingUserInteraction(): boolean {
    return this.pendingExitPlanModeConfirmations.size > 0
      || this.liveDecisions.size > 0
      || this.pendingAskUserQuestions.size > 0
      || this.permissions.pendingToolPermissions.size > 0
      || (this.permissionService?.hasPendingPermissions() ?? false);
  }

  /**
   * Called from the sendMessage finally block. When we deferred teardown to drain
   * background sub-agents (drainingBackgroundTasks) but the loop exited with tasks
   * still running, mark those tasks stopped and — only when the death was
   * unexpected (the SDK iterator ended/threw, not a user stop or supersede) —
   * nudge the orchestrator with a VISIBLE continuation turn so it doesn't idle
   * forever waiting for a result that will never arrive. See NIM-1344 / #732.
   */
  private finalizeBackgroundDrain(
    sessionId: string | undefined,
    query?: { close?: () => void } | null,
  ): void {
    // Only a turn that drained: background tasks were still running at `result`,
    // or one settled during the turn after the model's last tool result (#1410).
    // Other turns never enter this branch.
    if (!this.drainingBackgroundTasks) return;

    // Close the drained subprocess outright. Ending stdin is not enough: the
    // CLI queues its own task-notification continuation turn, which would run
    // against the torn-down control channel (every canUseTool/hook request
    // fails with "Stream closed") and the process leaks. The continuation is
    // delivered by Nimbalyst below instead. NIM-1470.
    if (query && typeof query.close === 'function') {
      try {
        query.close();
      } catch {
        // Best effort — the process may already have exited.
      }
      if (this.mcpQuery === (query as unknown as Query)) {
        this.stopMcpHealthChecks();
        this.mcpQuery = null;
      }
    }

    const outcome = classifyDrainOutcome({
      wasDraining: this.drainingBackgroundTasks,
      hasRunningTasks: this.hasWorkRunningInCli(),
      cause: this.drainExitCause,
    });

    const lostShells = outcome.autoContinue ? this.lostShellMessage() : undefined;
    if (outcome.markStopped) {
      const stranded = reapRunningTasks(this.activeTasks.values());
      console.warn(`[CLAUDE-CODE] SUBAGENT_DRAIN: loop exited (cause=${this.drainExitCause}) with ${stranded.length} unresolved sub-agent task(s); marking stopped. autoContinue=${outcome.autoContinue}. tasks=[${stranded.join(', ')}]`);
      this.emitTaskUpdate(sessionId).catch(() => {});
    }

    // The live wake already went out and now runs on a fresh query. Keep the
    // session for it, as after any wake, and send no second one.
    if (this.liveWake) {
      if (this.liveWake.timer) {
        clearTimeout(this.liveWake.timer);
        this.liveWake.timer = null;
      }
      // Dropped by the host: no turn will consume it.
      if (this.liveWake.discarded) {
        this.liveWake = null;
        return;
      }
      this.teammateIdleMessagePending = true;
      return;
    }

    if (outcome.autoContinue && sessionId) {
      // Visible continuation: delivered as a fresh user turn via the idle-message
      // path, so both the orchestrator and the user see why delegation was
      // abandoned. teammateIdleMessagePending keeps the (deferred) session alive
      // until that turn runs and ends it. Not a silent internal nudge.
      this.teammateIdleMessagePending = true;
      this.emit('teammate:messageWhileIdle', {
        sessionId,
        message: lostShells ??
          '[System: A sub-agent you launched did not finish — its process was interrupted before returning results. Do not keep waiting for it; continue without it, or retry the delegation if the work still matters.]',
      });
      return;
    }

    // Clean resolve with results: a background task finished AFTER the lead
    // turn ended. Wake the session with a visible continuation turn carrying
    // the task outcome — this is what makes "you will be notified when it
    // completes" actually true. (The drained CLI's own continuation turn was
    // discarded by the post-complete filter and its process closed above.)
    // See NIM-1470.
    if (
      sessionId
      && shouldContinueWithTaskResults(this.drainExitCause, this.drainTerminalNotifications)
    ) {
      const message = buildTaskResultContinuationMessage(this.drainTerminalNotifications);
      console.log(`[CLAUDE-CODE] SUBAGENT_DRAIN: waking session ${sessionId} with ${this.drainTerminalNotifications.length} background task result(s)`);
      this.logTaskResultOwner('cold-wake', this.drainTerminalNotifications);
      this.teammateIdleMessagePending = true;
      this.emit('teammate:messageWhileIdle', { sessionId, message });
      return;
    }

    // No continuation (clean resolve, or a user stop / supersede). endSession was
    // deferred while draining (willResumeAfterCompletion), so release it now that
    // the drain has settled — unless teammate work is still keeping the session
    // alive (that path ends it via teammates:allCompleted). Emitted from the
    // finally block AFTER leadQuery is nulled, so the handler's isLeadBusy() check
    // reads false. See NIM-1344 / GitHub #732 (High).
    if (
      sessionId
      && !this.teammateManager.hasActiveTeammates()
      && !this.teammateManager.hasPendingTeammateMessages()
    ) {
      console.log(`[CLAUDE-CODE] SUBAGENT_DRAIN: drain settled (cause=${this.drainExitCause}); releasing deferred session end for ${sessionId}`);
      this.emit('subagents:drainSettled', { sessionId });
    }
  }

  private lostShellMessage(): string | undefined {
    const shells = [...this.workRunningInCli()].filter(task =>
      task.status === 'running' && task.taskType === 'local_bash' && task.isBackgrounded);
    if (!shells.length) return undefined;
    const names = shells.map(task => task.description || task.taskId).join(', ');
    return `Stopped waiting for background commands: ${names}. Their outcome is unknown. Check the process or its result before retrying.`;
  }

  private reportLostShells(sessionId: string | undefined): void {
    const message = this.lostShellMessage();
    if (sessionId && message) this.logError(sessionId, 'claude-code', new Error(message), 'background_drain', 'background_shell_disconnected', false);
  }

  /** Apply the SDK event before choosing the remaining tasks' silence window. */
  private handleSystemTask(subtype: string, chunk: any, sessionId: string | undefined): boolean {
    const changed = applySystemTaskChunk({
      subtype,
      chunk,
      tasks: this.activeTasks,
      draining: this.drainingBackgroundTasks,
      graceExpired: this.drainGraceExpired,
      notifications: this.drainTerminalNotifications,
      log: (message) => console.log(message),
    });
    if (changed) {
      this.emitTaskUpdate(sessionId).catch(() => {});
      this.publishBackgroundWait(sessionId);
    }
    return changed;
  }

  /**
   * Tell the renderer which background tasks the session is waiting on after the
   * lead's turn ended (an empty list clears it). Rides the metadata-updated
   * forwarder to `sessions:session-updated`; not persisted, since the tasks die
   * with the process.
   */
  private publishBackgroundWait(sessionId: string | undefined): void {
    if (!sessionId) return;
    const backgroundTasks = summarizeBackgroundWait(this.drainingBackgroundTasks, this.activeTasks.values());
    const key = backgroundTasks.map((t) => t.taskId).join(',');
    if (key === this.publishedBackgroundWaitKey) return;
    this.publishedBackgroundWaitKey = key;
    this.emit('session:metadata-updated', { sessionId, metadata: { backgroundTasks } });
  }

  private processTeammateToolResult(
    sessionId: string | undefined,
    toolName: string,
    toolArguments: Record<string, unknown> | undefined,
    toolResult: unknown,
    isError: boolean,
    toolUseId?: string,
  ): void {
    // Detect shutdown_request results from SDK-handled SendMessage.
    // Skip if handlePreToolUse already handled this shutdown (resumed the teammate
    // for approval handshake) — otherwise we'd redundantly abort the just-resumed teammate.
    if (toolName === 'SendMessage' && toolArguments?.type === 'shutdown_request') {
      if (!this.teammateManager.consumeHandledShutdown(toolUseId)) {
        const shutdownRecipient = toolArguments.recipient;
        if (typeof shutdownRecipient === 'string' && shutdownRecipient) {
          this.teammateManager.handleShutdownResult(sessionId, shutdownRecipient);
        }
      }
    }

    // Track team context from TeamCreate/TeamDelete results
    this.teammateManager.updateTeamContextFromToolResult(
      toolName,
      toolArguments,
      toolResult,
      isError,
    );
  }

  /**
   * Update session metadata with current todos
   * Uses the existing metadata update mechanism instead of custom IPC events
   */
  private async handleScheduleWakeupTool(
    sessionId: string,
    workspacePath: string,
    args: { delaySeconds?: unknown; prompt?: unknown; reason?: unknown }
  ): Promise<void> {
    const rawDelay = args.delaySeconds;
    const delaySeconds = typeof rawDelay === 'number' ? rawDelay : Number(rawDelay);
    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
    const reason = typeof args.reason === 'string' ? args.reason : '';

    if (!Number.isFinite(delaySeconds) || delaySeconds < 60 || delaySeconds > 604800) {
      console.warn(`[CLAUDE-CODE] ScheduleWakeup ignored: invalid delaySeconds=${rawDelay}`);
      return;
    }
    if (!prompt) {
      console.warn('[CLAUDE-CODE] ScheduleWakeup ignored: missing prompt');
      return;
    }

    const handler = ClaudeCodeProvider.scheduleWakeupHandler;
    if (!handler) {
      console.warn('[CLAUDE-CODE] ScheduleWakeup ignored: no handler registered');
      return;
    }

    await handler({ sessionId, workspacePath, delaySeconds, prompt, reason });
  }

  private async emitTodoUpdate(sessionId: string | undefined, todos: any[]): Promise<void> {
    if (!sessionId) return;
    await persistCurrentTodos(sessionId, todos, () => this.emit('message:logged', { sessionId, direction: 'output' }));
  }

  private async emitTaskUpdate(sessionId: string | undefined): Promise<void> {
    if (!sessionId) return;
    await persistCurrentTasks(sessionId, this.activeTasks, () => this.emit('message:logged', { sessionId, direction: 'output' }));
  }

  /**
   * Reconstruct the SDK-native task list from TaskCreate/TaskUpdate tool calls.
   * TaskUpdate only carries the changed fields, so we keep a running map keyed by
   * the SDK-assigned id and merge each mutation. TaskCreate does not echo the id
   * in its args — it appears only in the result text ("Task #3 created ...") — so
   * this must run on tool_result, not tool_use.
   */
  private captureTaskListMutation(
    sessionId: string | undefined,
    toolName: string,
    args: Record<string, unknown> | undefined,
    resultContent: unknown,
  ): void {
    if (!sessionId) return;
    const resultText = typeof resultContent === 'string' ? resultContent : '';
    const changed = applyTaskListMutation(this.taskListItems, toolName, args, resultText);
    if (changed) {
      this.emitTaskListUpdate(sessionId).catch(() => {});
    }
  }

  private async emitTaskListUpdate(sessionId: string | undefined): Promise<void> {
    if (!sessionId) return;
    await persistCurrentTaskList(sessionId, this.taskListItems, () => this.emit('message:logged', { sessionId, direction: 'output' }));
  }

  /**
   * Start periodic MCP server health checks during an active session.
   * Polls the SDK for server status and emits events when servers disconnect.
   */
  private startMcpHealthChecks(): void {
    this.stopMcpHealthChecks();
    // Poll once immediately so the in-session status surface has something to
    // show during the first 30 seconds. Without this the UI cannot tell an
    // unpolled session from one whose servers all vanished.
    this.checkMcpServerStatuses().catch(() => {});
    // Poll every 30 seconds
    this.mcpHealthCheckInterval = setInterval(() => {
      this.checkMcpServerStatuses().catch(() => {});
    }, 30_000);
  }

  private stopMcpHealthChecks(): void {
    if (this.mcpHealthCheckInterval) {
      clearInterval(this.mcpHealthCheckInterval);
      this.mcpHealthCheckInterval = null;
    }
  }

  /**
   * Query MCP server status from the SDK and emit events for any changes.
   * Uses mcpQuery (persistent across turns) rather than leadQuery (per-turn).
   */
  private async checkMcpServerStatuses(): Promise<void> {
    const q = this.mcpQuery;
    if (!q) return;
    if (
      this.permissions.pendingToolPermissions.size > 0
      || (this.permissionService?.hasPendingPermissions() ?? false)
    ) {
      return;
    }

    try {
      const statuses: McpServerStatusInfo[] = await (this.mcpAppCaptures.get(q)?.refreshStatuses() ?? q.mcpServerStatus());
      if (q !== this.mcpQuery) return;
      if (this.mcpAppSessionId) mcpAppRecords.reconcileServers(this.mcpAppSessionId, statuses);
      const changes: McpServerStatusInfo[] = [];

      for (const server of statuses) {
        const prev = this.mcpServerStatuses.get(server.name);
        if (!prev || prev.status !== server.status) {
          changes.push(server);
          if (prev && prev.status === 'connected' && server.status === 'failed') {
            console.warn(`[CLAUDE-CODE] MCP server "${server.name}" disconnected: ${server.error || 'unknown reason'}`);
          }
        }
      }

      // A server that drops out of the list entirely is a change too. Keeping
      // the stale entry would leave the UI claiming it is still connected.
      const reported = new Set(statuses.map((s) => s.name));
      let removed = false;
      for (const name of Array.from(this.mcpServerStatuses.keys())) {
        if (!reported.has(name)) {
          this.mcpServerStatuses.delete(name);
          removed = true;
        }
      }

      for (const server of statuses) {
        this.mcpServerStatuses.set(server.name, server);
      }
      this.mcpStatusesLastCheckedAt = Date.now();

      if (changes.length > 0 || removed) {
        this.emit('mcpServerStatus:changed', {
          sessionId: this.currentSessionId,
          servers: Array.from(this.mcpServerStatuses.values()),
          changes,
          lastCheckedAt: this.mcpStatusesLastCheckedAt,
          configuredNames: this.mcpSnapshotServerNames,
          withheldNames: this.mcpWithheldServerNames,
        });
      }
    } catch {
      // Query may be closing, ignore
    }
  }

  /**
   * Reconnect a disconnected MCP server by name.
   * Can be called from the UI via IPC.
   * Uses mcpQuery (persistent across turns) so reconnect works between turns.
   */
  async reconnectMcpServer(serverName: string): Promise<void> {
    const q = this.mcpQuery;
    if (!q) {
      throw new Error('No active session to reconnect MCP server');
    }
    console.log(`[CLAUDE-CODE] Reconnecting MCP server: ${serverName}`);
    if (this.mcpAppSessionId) mcpAppRecords.revokeServer(serverName, this.mcpAppSessionId);
    await q.reconnectMcpServer(serverName);
    // Re-check statuses immediately after reconnect attempt
    await this.checkMcpServerStatuses();
  }

  /**
   * Get current MCP server statuses (cached from last health check).
   */
  getMcpServerStatuses(): McpServerStatusInfo[] {
    return Array.from(this.mcpServerStatuses.values());
  }

  /**
   * Server names from the frozen per-session MCP config snapshot, or null if
   * that snapshot has not settled yet.
   *
   * Synchronous by design. Awaiting `mcpServersSnapshotJsonPromise` here would
   * force the config read this session deliberately defers/freezes, so an
   * unsettled snapshot reports nothing rather than triggering one. Names only —
   * the snapshot values hold credentials. See NIM-1988.
   */
  getMcpConfiguredServerNames(): string[] | null {
    return this.mcpSnapshotServerNames ? [...this.mcpSnapshotServerNames] : null;
  }

  /**
   * Servers configured for this session but withheld from the CLI for failing
   * the OAuth check. Names only, same as above — the config values hold
   * credentials.
   */
  getMcpWithheldServerNames(): string[] | null {
    return this.mcpWithheldServerNames ? [...this.mcpWithheldServerNames] : null;
  }

  /** Epoch ms of the last poll that returned, or null if never polled. */
  getMcpStatusLastCheckedAt(): number | null {
    return this.mcpStatusesLastCheckedAt;
  }

  /**
   * Everything the in-session MCP status surface needs, in one call.
   * Read-only: no SDK round trip, no config read, no prompt bytes.
   */
  getMcpSessionStatus(): {
    servers: McpServerStatusInfo[];
    configuredNames: string[] | null;
    withheldNames: string[] | null;
    lastCheckedAt: number | null;
  } {
    return {
      servers: this.getMcpServerStatuses(),
      configuredNames: this.getMcpConfiguredServerNames(),
      withheldNames: this.getMcpWithheldServerNames(),
      lastCheckedAt: this.mcpStatusesLastCheckedAt,
    };
  }

  getCapabilities(): ProviderCapabilities {
    return {
      streaming: true,
      tools: true,
      mcpSupport: true,  // Full MCP support
      edits: true,
      resumeSession: true,  // Can resume Claude Code sessions
      supportsFileTools: true  // Uses tools to access files (Read, Glob, etc.)
    };
  }

  getProviderSessionData(sessionId: string): any {
    const { providerSessionId } = this.sessions.getProviderSessionData(sessionId);
    return {
      claudeSessionId: providerSessionId,
    };
  }

  /**
   * Handle ExitPlanMode in canUseTool - blocks until user approves or denies.
   * This is the primary mechanism for ExitPlanMode confirmation since the Claude Agent SDK
   * does not support the `hooks` option. The canUseTool callback is the only way to block
   * tool execution from the SDK.
   */
  private async handleExitPlanMode(
    sessionId: string | undefined,
    input: any,
    options: { signal: AbortSignal; toolUseID?: string },
  ): Promise<{ behavior: 'allow' | 'deny'; updatedInput?: any; message?: string }> {
    // If not in planning mode, allow immediately (no confirmation needed).
    // Not on a host: the CLI enters plan mode for EnterPlanMode without calling
    // canUseTool, so `currentMode` can still read agent here, and it refuses
    // ExitPlanMode outside plan mode before asking. On a host this ask is the
    // proof the CLI is planning, and the plan goes to the person: a host allows
    // every tool, but questions and plan approvals still reach whoever is
    // connected. The desktop path is unchanged.
    if (this.currentMode !== 'planning' && !this.decisionSink) {
      return { behavior: 'allow', updatedInput: input };
    }

    const planFilePath = input?.planFilePath || '';
    if (!planFilePath) {
      return {
        behavior: 'deny',
        message: 'ExitPlanMode requires the planFilePath argument. Try ExitPlanMode again and include the fully qualified plan file path.',
      };
    }

    if (this.decisionSink) {
      return handleExitPlanModeViaSink(
        {
          sink: this.decisionSink,
          liveDecisions: this.liveDecisions,
          sessionId,
          generation: this.decisionGeneration,
          flushBeforeRaise: () => this.flushPendingWritesNow(),
          onApproved: () => { this.currentMode = 'agent'; },
        },
        { input, signal: options.signal, toolUseID: options.toolUseID },
      );
    }

    const requestId = options.toolUseID || `exit-plan-${sessionId}-${Date.now()}`;
    const planSummary = input?.plan || '';

    // Create a promise that will be resolved when user responds via the widget
    const confirmationPromise = new Promise<ExitPlanModeResponse>((resolve, reject) => {
      this.pendingExitPlanModeConfirmations.set(requestId, { resolve, reject });

      if (options.signal) {
        options.signal.addEventListener('abort', () => {
          this.pendingExitPlanModeConfirmations.delete(requestId);
          // Persist cancellation to DB so orphaned requests don't appear as perpetually pending
          if (sessionId) {
            const cancelContent = {
              type: 'exit_plan_mode_response' as const,
              requestId,
              approved: false,
              cancelled: true,
              respondedAt: Date.now(),
              respondedBy: 'system',
            };
            this.logAgentMessage(
              sessionId, 'claude-code', 'output',
              JSON.stringify(cancelContent),
              { messageType: 'exit_plan_mode_response' }
            ).catch(() => {});
          }
          reject(new Error('Request aborted'));
        }, { once: true });
      }
    });

    // Persist the request as a durable prompt
    const exitPlanModeContent = {
      type: 'exit_plan_mode_request' as const,
      requestId,
      planSummary,
      planFilePath,
      timestamp: Date.now(),
      status: 'pending' as const,
    };

    if (sessionId) {
      await this.logAgentMessage(
        sessionId, 'claude-code', 'output',
        JSON.stringify(exitPlanModeContent),
        { messageType: 'exit_plan_mode_request' }
      );
    }

    // Emit event to notify renderer to show confirmation UI
    this.emit('exitPlanMode:confirm', {
      requestId,
      sessionId,
      planSummary,
      planFilePath,
      timestamp: Date.now(),
    });

    try {
      const response = await confirmationPromise;

      if (response.approved) {
        this.currentMode = 'agent';
        return { behavior: 'allow', updatedInput: input };
      } else {
        return {
          behavior: 'deny',
          message: exitPlanModeDenialReason(response),
        };
      }
    } catch (error) {
      return {
        behavior: 'deny',
        message: 'ExitPlanMode was cancelled or interrupted.',
      };
    }
  }

  /**
   * Resolve a pending ExitPlanMode confirmation request
   * Called by AIService when renderer responds to confirmation prompt
   * @param requestId - Unique ID for this confirmation request
   * @param response - User's response containing:
   *   - approved: Whether to exit plan mode
   *   - clearContext: If true, clear the session context for a fresh start
   *   - feedback: Optional feedback message when denying (continue planning)
   */
  public resolveExitPlanModeConfirmation(
    requestId: string,
    response: ExitPlanModeResponse,
    sessionId?: string,
    respondedBy: 'desktop' | 'mobile' = 'desktop'
  ): void {
    const pending = this.pendingExitPlanModeConfirmations.get(requestId);
    if (pending) {
      pending.resolve(response);
      this.pendingExitPlanModeConfirmations.delete(requestId);

      // Mirror AskUserQuestion / ToolPermission semantics: emit a resolved
      // event so MessageStreamingHandler can flip the SessionStateManager
      // status back to 'running'. Without this, the multi-project rail
      // misses the resume transition after an ExitPlanMode denial and the
      // "Thinking…" spinner stays hidden until the rail is remounted.
      this.emit('exitPlanMode:resolved', {
        requestId,
        sessionId,
        approved: response.approved,
        respondedBy,
        timestamp: Date.now(),
      });

      // Mobile response handlers persist the durable response before invoking
      // the provider so stale-response cutoffs remain correct. Desktop callers
      // still rely on the provider-owned write here.
      if (sessionId && respondedBy !== 'mobile') {
        const responseContent = {
          type: 'exit_plan_mode_response' as const,
          requestId,
          approved: response.approved,
          clearContext: response.clearContext,
          feedback: response.feedback,
          respondedAt: Date.now(),
          respondedBy,
        };
        this.logAgentMessage(
          sessionId,
          'claude-code',
          'output',
          JSON.stringify(responseContent),
          { messageType: 'exit_plan_mode_response' }
        ).catch(err => {
          console.error('[CLAUDE-CODE] Failed to persist ExitPlanMode response:', err);
        });
      }
      // TODO: Debug logging - uncomment if needed
    } else {
      console.warn(`[CLAUDE-CODE] No pending ExitPlanMode confirmation found for requestId: ${requestId}`);
    }
  }

  /**
   * Reject all pending ExitPlanMode confirmations (e.g., on abort)
   */
  public rejectAllPendingConfirmations(): void {
    for (const [requestId, pending] of this.pendingExitPlanModeConfirmations) {
      pending.reject(new Error('Request aborted'));
    }
    this.pendingExitPlanModeConfirmations.clear();
    this.closeLiveDecisions('exitPlanMode');
  }

  /**
   * Resolve a pending AskUserQuestion request with user's answers
   * Called by IPC handler when renderer provides answers
   * @param sessionId - Session ID for persisting the response message
   * @param respondedBy - Device that responded ('desktop' or 'mobile')
   */
  public resolveAskUserQuestion(
    questionId: string,
    answers: Record<string, string>,
    sessionId?: string,
    respondedBy: 'desktop' | 'mobile' = 'desktop'
  ): boolean {
    const pending = this.pendingAskUserQuestions.get(questionId);
    if (pending) {
      pending.resolve(answers);
      this.pendingAskUserQuestions.delete(questionId);

      // Log as nimbalyst_tool_result to complete the tool call
      // This sets toolCall.result which changes widget from interactive to completed
      if (sessionId) {
        this.logAgentMessage(
          sessionId,
          'claude-code',
          'output',
          JSON.stringify({
            type: 'nimbalyst_tool_result',
            tool_use_id: questionId,
            result: JSON.stringify({ answers, respondedAt: Date.now(), respondedBy })
          })
        ).catch(err => {
          console.error('[CLAUDE-CODE] Failed to persist AskUserQuestion response:', err);
        });
      }
      return true;
    } else {
      console.warn(`[CLAUDE-CODE] No pending AskUserQuestion found for questionId: ${questionId}`);
      return false;
    }
  }

  /**
   * Reject a pending AskUserQuestion request because the user dismissed it
   * (the widget's cancel on desktop or mobile). Turn aborts go through
   * `rejectAllPendingQuestions` instead.
   *
   * Returns 'dismissed' when the CLI takes the dismissal as an answer
   * (`ask_user_question_unanswered_v1`): the turn continues and the model reads
   * it, so the caller must not abort.
   */
  public rejectAskUserQuestion(questionId: string, error: Error): 'dismissed' | void {
    const pending = this.pendingAskUserQuestions.get(questionId);
    if (pending) {
      pending.reject(error instanceof AskUserQuestionDismissedError ? error : new AskUserQuestionDismissedError(error.message));
      this.pendingAskUserQuestions.delete(questionId);
      // The cancelled tool result is logged by handleAskUserQuestionTool's catch block,
      // which fires when the promise rejects. It correctly handles all questionId formats
      // (both legacy ask-{sessionId}-{timestamp} and new toolu_... Claude tool use IDs).
      if (this.cliCapabilities.has(ASK_USER_QUESTION_UNANSWERED_CAPABILITY)) return 'dismissed';
    }
  }

  /**
   * Reject all pending AskUserQuestion requests (e.g., on abort)
   */
  public rejectAllPendingQuestions(): void {
    for (const [questionId, pending] of this.pendingAskUserQuestions) {
      pending.reject(new Error('Request aborted'));
    }
    this.pendingAskUserQuestions.clear();
    this.closeLiveDecisions('askUserQuestion');
  }

  /**
   * Install the host's decision sink for this provider's turns, or remove it
   * with null. Only a host calls this; with no sink every path is the desktop's.
   */
  public setDecisionSink(sink: DecisionSink | null): void {
    this.decisionSink = sink;
  }

  /**
   * Install the host's stop signal for the turns this provider starts, or
   * remove it with null. A turn whose signal has aborted by the time its query
   * would be created starts none. Only a host calls this.
   */
  public setHostTurnSignal(signal: AbortSignal | null): void {
    this.hostTurnSignal = signal;
  }

  /** Abort and teardown close sink-raised decisions the way they reject the waiter maps. */
  private closeLiveDecisions(kind: 'askUserQuestion' | 'exitPlanMode'): void {
    for (const live of [...this.liveDecisions]) {
      if (live.handle.kind === kind) live.close({ reason: 'aborted' });
    }
  }

  /**
   * Resolve a pending Bash permission request with user's response
   * Called by IPC handler when renderer provides a permission response
   * @param sessionId - Session ID for persisting the response message
   * @param respondedBy - Device that responded ('desktop' or 'mobile')
   */
  public resolveToolPermission(
    requestId: string,
    response: { decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' },
    sessionId?: string,
    respondedBy: 'desktop' | 'mobile' = 'desktop'
  ): void {
    // Try ToolPermissionService first (primary path when service is available)
    if (this.permissionService) {
      this.permissionService.resolvePermission(requestId, response);
    }

    // Also check the inline pending map (used by AgentToolHooks compound bash checks,
    // including those from teammate sessions which create promises in this map)
    if (this.permissions.pendingToolPermissions.has(requestId)) {
      this.permissions.resolveToolPermission(
        requestId,
        response,
        (_reqId, resp, by) => {
          if (sessionId) {
            this.logAgentMessage(
              sessionId,
              'claude-code',
              'output',
              this.createPermissionResultMessage(_reqId, resp, by)
            ).catch(err => {
              console.error('[CLAUDE-CODE] Failed to persist permission response:', err);
            });
          }
        },
        respondedBy
      );
      return;
    }

    // Persist the response as nimbalyst_tool_result for widget rendering
    if (this.permissionService && sessionId) {
      this.logAgentMessage(
        sessionId,
        'claude-code',
        'output',
        this.createPermissionResultMessage(requestId, response, respondedBy)
      ).catch(err => {
        console.error('[CLAUDE-CODE] Failed to persist permission response:', err);
      });
      return;
    }

    // Fallback: resolve via the mixin's pending map (for tests or when service not available)
    this.permissions.resolveToolPermission(
      requestId,
      response,
      (_reqId, resp, by) => {
        if (sessionId) {
          this.logAgentMessage(
            sessionId,
            'claude-code',
            'output',
            this.createPermissionResultMessage(_reqId, resp, by)
          ).catch(err => {
            console.error('[CLAUDE-CODE] Failed to persist permission response:', err);
          });
        }
      },
      respondedBy
    );
  }

  /**
   * Reject a pending tool permission request (e.g., on cancel/abort)
   * @param sessionId - Session ID for persisting the cancellation message
   */
  public rejectToolPermission(requestId: string, error: Error, sessionId?: string): void {
    // Try ToolPermissionService first (primary path)
    if (this.permissionService) {
      this.permissionService.rejectPermission(requestId, error);
      if (sessionId) {
        this.logAgentMessage(
          sessionId,
          'claude-code',
          'output',
          this.createPermissionCancellationMessage(requestId)
        ).catch(err => {
          console.error('[CLAUDE-CODE] Failed to persist permission cancellation:', err);
        });
      }
      return;
    }

    // Fallback: reject via the mixin's pending map
    this.permissions.rejectToolPermission(requestId, error, (_reqId) => {
      if (sessionId) {
        this.logAgentMessage(
          sessionId,
          'claude-code',
          'output',
          this.createPermissionCancellationMessage(_reqId)
        ).catch(err => {
          console.error('[CLAUDE-CODE] Failed to persist permission cancellation:', err);
        });
      }
    });
  }

  /** An app approval owns one checked call even when it shares the normal turn's pipe. */
  public cancelMcpAppToolPermission(requestId: string, error: Error, sessionId: string): boolean {
    if (!requestId.startsWith(MCP_APP_CONTROL_PERMISSION_PREFIX)) return false;
    const cancelledInService = this.permissionService?.rejectPermission(requestId, error);
    const cancelledInMixin = this.permissions.pendingToolPermissions.has(requestId);
    this.permissions.rejectToolPermission(requestId, error);
    // The auto-denied hook records its own cancellation. Other approval
    // cards need the normal terminal record so they stay closed on reload.
    if ((cancelledInService || cancelledInMixin) && requestId.startsWith(`${MCP_APP_CONTROL_PERMISSION_PREFIX}tool-`)) {
      void this.logAgentMessage(sessionId, 'claude-code', 'output', this.createPermissionCancellationMessage(requestId))
        .catch(err => console.error('[CLAUDE-CODE] Failed to persist app permission cancellation:', err));
    }
    return true;
  }

  /**
   * Reject all pending tool permission requests (e.g., on abort)
   */
  public rejectAllPendingPermissions(): void {
    this.permissions.rejectAllPendingPermissions();
  }

  /**
   * Poll for a permission response message in the session.
   * This enables mobile and cross-session responses.
   * When a response is found, it resolves the pending permission promise.
   */
  protected async pollForPermissionResponse(
    sessionId: string,
    requestId: string,
    signal: AbortSignal
  ): Promise<void> {
    const pollInterval = 500; // ms
    const maxPollTime = 10 * 60 * 1000; // 10 minutes max
    const startTime = Date.now();

    while (!signal.aborted && Date.now() - startTime < maxPollTime) {
      // Check if request was already resolved (e.g., via IPC)
      if (!this.permissions.pendingToolPermissions.has(requestId)) {
        return; // Already resolved, stop polling
      }

      try {
        // Get the newest messages for this session. `list` reads from the oldest row,
        // so in a long session it would never reach an answer written late.
        const messages = await AgentMessagesRepository.listTail(sessionId, 50);

        // Look for a nimbalyst_tool_result that matches our requestId
        for (const msg of messages) {
          try {
            const content = JSON.parse(msg.content);
            // Check for new nimbalyst_tool_result format
            if (content.type === 'nimbalyst_tool_result' && content.tool_use_id === requestId) {
              // Found a response - parse the result and resolve
              const result = typeof content.result === 'string' ? JSON.parse(content.result) : content.result;
              const pending = this.permissions.pendingToolPermissions.get(requestId);
              if (pending && result.decision) {
                pending.resolve({
                  decision: result.decision,
                  scope: result.scope
                });
                this.permissions.pendingToolPermissions.delete(requestId);
                this.logSecurity('[pollForPermissionResponse] Found nimbalyst_tool_result:', {
                  requestId,
                  decision: result.decision,
                  scope: result.scope,
                  respondedBy: result.respondedBy
                });
              }
              return;
            }
            // Legacy: also check for permission_response (for backwards compatibility)
            if (content.type === 'permission_response' && content.requestId === requestId) {
              const pending = this.permissions.pendingToolPermissions.get(requestId);
              if (pending) {
                pending.resolve({
                  decision: content.decision,
                  scope: content.scope
                });
                this.permissions.pendingToolPermissions.delete(requestId);
                this.logSecurity('[pollForPermissionResponse] Found legacy permission_response:', {
                  requestId,
                  decision: content.decision,
                  scope: content.scope,
                  respondedBy: content.respondedBy
                });
              }
              return;
            }
          } catch {
            // Not valid JSON, skip
          }
        }
      } catch (error) {
        // Log but continue polling
        console.error('[CLAUDE-CODE] Error polling for permission response:', error);
      }

      // Wait before polling again
      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }

    // Timeout - don't reject, let IPC path handle it or let it stay pending
    this.logSecurity('[pollForPermissionResponse] Polling timed out:', { requestId });
  }

  /**
   * Poll for an AskUserQuestion response message in the session.
   * This enables mobile and cross-session responses.
   * When a response is found, it resolves the pending question promise.
   */
  private async pollForAskUserQuestionResponse(
    sessionId: string,
    questionId: string,
    signal: AbortSignal
  ): Promise<void> {
    return pollForAskUserQuestionResponse(
      {
        pendingAskUserQuestions: this.pendingAskUserQuestions,
        // Newest rows, oldest-first. `list` would return the oldest rows and miss a late answer.
        listRecentMessages: async (resolvedSessionId, limit) =>
          AgentMessagesRepository.listTail(resolvedSessionId, limit),
        logTimeout: (resolvedQuestionId) =>
          this.logSecurity('[pollForAskUserQuestionResponse] Polling timed out:', { questionId: resolvedQuestionId }),
        logResolved: (resolvedQuestionId, answersCount, respondedBy) =>
          this.logSecurity('[pollForAskUserQuestionResponse] Found response message:', {
            questionId: resolvedQuestionId,
            answersCount,
            respondedBy
          }),
        logCancelled: (resolvedQuestionId, respondedBy) =>
          this.logSecurity('[pollForAskUserQuestionResponse] Question cancelled:', {
            questionId: resolvedQuestionId,
            respondedBy
          }),
        logError: (error) =>
          console.error('[CLAUDE-CODE] Error polling for AskUserQuestion response:', error),
      },
      {
        sessionId,
        questionId,
        signal,
      }
    );
  }


  /**
   * Build a human-readable description of a tool call for permission checking.
   * For Bash, the command itself is used. For other tools, we create a descriptive string.
   */

  /**
   * Create canUseTool handler for permission requests.
   * The SDK evaluates settings.json rules first. This handler is only called when:
   * 1. No matching rule was found in settings.json
   * 2. The tool needs user approval
   *
   * Our job is to show UI, wait for user response, and save patterns if "Always" is chosen.
   *
   * `queryPermissionMode` is the SDK permission mode of the query that owns this
   * handler when it is fixed for that query (teammates run 'default'). Omitted for
   * the lead, whose mode is read live from `currentMode` (it can change mid-turn).
   */
  private createCanUseToolHandler(
    sessionId?: string,
    workspacePath?: string,
    permissionsPath?: string,
    teammateName?: string,
    queryPermissionMode?: 'plan' | 'auto' | 'default',
    controlOnly = false,
    approval?: McpAppApproval,
  ) {
    // Use permissionsPath for trust checks (parent project for worktrees), workspacePath for everything else
    const pathForTrust = permissionsPath || workspacePath;
    // Only the query that is itself running in auto mode had its calls escalated by the classifier
    const isAutoModeQuery = () => (queryPermissionMode ?? resolvePermissionMode(this.currentMode)) === 'auto';

    let canUseToolCallCount = 0;

    const promptForTool = (
      toolName: string,
      input: any,
      options: ToolPermissionOptions,
      warnings?: string[]
    ) => {
      const appPermission = controlOnly || approval?.matches(toolName, options.toolUseID) === true;
      const beginApprovalWait = () => approval?.wait(toolName, options.toolUseID);
      return (this.permissionService && sessionId && workspacePath)
        ? this.handleToolPermissionWithService(
          toolName,
          input,
          options,
          sessionId,
          workspacePath,
          permissionsPath,
          teammateName,
          warnings,
          isAutoModeQuery(),
          appPermission,
          beginApprovalWait,
        )
        : this.handleToolPermissionFallback(toolName, input, options, sessionId, workspacePath, warnings, appPermission, beginApprovalWait);
    };

    return async (
      toolName: string,
      input: any,
      options: ToolPermissionOptions
    ): Promise<{ behavior: 'allow' | 'deny'; updatedInput?: any; message?: string }> => {
      const callNum = ++canUseToolCallCount;
      const callStart = Date.now();
      // console.log(`[canUseTool] #${callNum} ENTER tool="${toolName}" toolUseID=${options.toolUseID}`);

      let result: { behavior: 'allow' | 'deny'; updatedInput?: any; message?: string };

      try {
        const immediateDecision = await this.resolveImmediateToolDecision(
          toolName,
          input,
          options,
          sessionId,
          pathForTrust,
          isAutoModeQuery
        );
        // In Auto mode the SDK classifier escalated this call, so the user
        // decides on the command as a whole rather than part by part.
        const compoundDecision = !immediateDecision && toolName === 'Bash' && !isAutoModeQuery()
          ? await authorizeCompoundBashCommand(
              {
                isPartPreApproved: createCompoundPartPreApprovalCheck(
                  () => [this.permissions.sessionApprovedPatterns, this.permissionService?.getSessionApprovedPatterns()],
                  ClaudeCodeDeps.claudeSettingsPatternChecker ?? undefined,
                  workspacePath
                ),
                authorizePart: (partInput, warnings) => promptForTool(toolName, partInput, options, warnings),
                logSecurity: (message, data) => this.logSecurity(message, data),
              },
              input, options
            )
          : null;
        if (immediateDecision) {
          result = immediateDecision;
        } else if (compoundDecision) {
          result = compoundDecision;
        } else {
          result = await promptForTool(toolName, input, options);
        }
      } catch (error) {
        console.error(`[canUseTool] #${callNum} EXCEPTION tool="${toolName}" after ${Date.now() - callStart}ms:`, error);
        throw error;
      }

      // Normalize the response to satisfy the native binary's Zod schema:
      // - allow MUST have updatedInput (Record)
      // - deny MUST have message (string)
      if (result.behavior === 'allow' && result.updatedInput === undefined) {
        result.updatedInput = input;
      } else if (result.behavior === 'deny' && result.message === undefined) {
        result.message = 'Tool call denied';
      }

      // console.log(`[canUseTool] #${callNum} EXIT tool="${toolName}" -> ${result.behavior} (${Date.now() - callStart}ms)`);

      return result;
    };
  }

  private async resolveImmediateToolDecision(
    toolName: string,
    input: any,
    options: ToolPermissionOptions,
    sessionId: string | undefined,
    pathForTrust: string | undefined,
    isAutoModeQuery: () => boolean
  ): Promise<{ behavior: 'allow' | 'deny'; updatedInput?: any; message?: string } | null> {
    return resolveImmediateToolDecisionHelper(
      {
        internalMcpTools: INTERNAL_MCP_TOOLS,
        teamTools: TEAM_TOOLS,
        trustChecker: BaseAgentProvider.trustChecker ?? undefined,
        resolveTeamContext: (resolvedSessionId) => this.teammateManager.resolveTeamContext(resolvedSessionId),
        handleAskUserQuestion: (resolvedSessionId, resolvedInput, resolvedOptions, resolvedToolUseId) =>
          this.handleAskUserQuestion(resolvedSessionId, resolvedInput, resolvedOptions, resolvedToolUseId),
        handleExitPlanMode: (resolvedSessionId, resolvedInput, resolvedOptions) =>
          this.handleExitPlanMode(resolvedSessionId, resolvedInput, resolvedOptions),
        setCurrentMode: (mode) => { this.currentMode = mode; },
        // The invoking query's mode, not the lead's: a teammate of an auto-mode lead runs 'default'
        getCurrentMode: () => isAutoModeQuery() ? 'auto' : this.currentMode === 'auto' ? 'agent' : this.currentMode,
        logSecurity: (message, data) => this.logSecurity(message, data),
      },
      {
        toolName,
        input,
        options,
        sessionId,
        pathForTrust,
      }
    );
  }

  private async handleToolPermissionWithService(
    toolName: string,
    input: any,
    options: ToolPermissionOptions,
    sessionId: string,
    workspacePath: string,
    permissionsPath: string | undefined,
    teammateName: string | undefined,
    warnings: string[] | undefined,
    requiresUserDecision: boolean,
    controlOnly: boolean,
    beginApprovalWait: () => (() => void) | undefined,
  ): Promise<{ behavior: 'allow' | 'deny'; updatedInput?: any; message?: string }> {
    return handleToolPermissionWithServiceHelper(
      {
        logSecurity: (message, data) => this.logSecurity(message, data),
        logAgentMessage: (resolvedSessionId, content) =>
          this.logAgentMessage(resolvedSessionId, 'claude-code', 'output', content),
        requestToolPermission: request => this.permissionService!.requestToolPermission({ ...request, controlOnly, beginApprovalWait }),
      },
      {
        toolName,
        input,
        options,
        sessionId,
        workspacePath,
        permissionsPath,
        teammateName,
        warnings,
        // In auto mode canUseTool only runs for calls the classifier or a hook escalated (#1740)
        requiresUserDecision,
        controlOnly,
      }
    );
  }

  private async handleToolPermissionFallback(
    toolName: string,
    input: any,
    options: ToolPermissionOptions,
    sessionId: string | undefined,
    workspacePath: string | undefined,
    warnings?: string[],
    controlOnly = false,
    beginApprovalWait?: () => (() => void) | undefined,
  ): Promise<{ behavior: 'allow' | 'deny'; updatedInput?: any; message?: string }> {
    return handleToolPermissionFallbackHelper(
      {
        permissions: this.permissions,
        logSecurity: (message, data) => this.logSecurity(message, data),
        logAgentMessage: (resolvedSessionId, content) =>
          this.logAgentMessage(resolvedSessionId, 'claude-code', 'output', content),
        emit: (event, payload) => this.emit(event, controlOnly ? { ...payload, controlOnly } : payload),
        pollForPermissionResponse: (resolvedSessionId, requestId, signal) =>
          this.pollForPermissionResponse(resolvedSessionId, requestId, signal),
        savePattern: ClaudeCodeDeps.claudeSettingsPatternSaver
          ? (path, pattern) => ClaudeCodeDeps.claudeSettingsPatternSaver!(path, pattern)
          : undefined,
        logError: (message, error) => console.error(message, error),
      },
      {
        toolName,
        input,
        options,
        sessionId,
        workspacePath,
        warnings,
        controlOnly,
        beginApprovalWait,
      }
    );
  }

  /**
   * Handle AskUserQuestion tool - get user input for questions
   *
   * The toolUseID is the SDK's ID for this tool call. We use it so our synthetic
   * tool_use message has the same ID the SDK will use, allowing the widget to
   * correlate the pending question with the eventual tool_result.
   */
  private async handleAskUserQuestion(
    sessionId: string | undefined,
    input: any,
    options: { signal: AbortSignal },
    toolUseID?: string
  ): Promise<{ behavior: 'allow' | 'deny'; updatedInput?: any; message?: string }> {
    if (this.decisionSink) {
      return handleAskUserQuestionViaSink(
        {
          sink: this.decisionSink,
          liveDecisions: this.liveDecisions,
          sessionId,
          generation: this.decisionGeneration,
          flushBeforeRaise: () => this.flushPendingWritesNow(),
          supportsUnansweredAnnotation: () => this.cliCapabilities.has(ASK_USER_QUESTION_UNANSWERED_CAPABILITY),
        },
        { input, signal: options.signal, toolUseID },
      );
    }
    return handleAskUserQuestionTool(
      {
        sessionId,
        pendingAskUserQuestions: this.pendingAskUserQuestions,
        supportsUnansweredAnnotation: () => this.cliCapabilities.has(ASK_USER_QUESTION_UNANSWERED_CAPABILITY),
        pollForResponse: (resolvedSessionId, questionId, signal) =>
          this.pollForAskUserQuestionResponse(resolvedSessionId, questionId, signal),
        emit: (event, payload) => this.emit(event, payload),
        logAgentMessage: async (resolvedSessionId, content) =>
          this.logAgentMessage(resolvedSessionId, 'claude-code', 'output', content),
        onError: (error) => {
          console.error('[CLAUDE-CODE] AskUserQuestion failed:', error);
        },
      },
      {
        input,
        signal: options.signal,
        toolUseID,
      }
    );
  }


  /**
   * Resolve the session's git snapshot and naming decision on the first turn and
   * freeze them. `buildSystemPrompt` is synchronous, so this must be awaited
   * before it runs.
   *
   * #1177: the frozen-ness is the whole point. We disable the CLI's own
   * git-status block because it is regenerated from the live working tree by
   * every resumed turn's process, invalidating the message prefix behind it.
   * Replacing it with a section that ALSO moves between turns would fix nothing.
   * Overlapping turns share one promise, so they cannot resolve two values.
   *
   * #2343: the values are saved on the session because a restart or an archive
   * replaces this instance. A failed read rejects and is retried on the next
   * turn: resolving again could overwrite the values the cached prompt has.
   */
  protected ensureGitContext(workspacePath?: string, sessionId?: string, documentContext?: DocumentContext): Promise<void> {
    this.promptContextReady ??= this.freezePromptContext(workspacePath, sessionId, documentContext?.hasBeenNamed === true)
      .catch((error) => {
        this.promptContextReady = undefined;
        throw error;
      });
    return this.promptContextReady;
  }

  private async freezePromptContext(workspacePath: string | undefined, sessionId: string | undefined, namedOutOfBand: boolean): Promise<void> {
    const { claudePromptContext: saved } = await this.sessionDirectives.getPromptInputs(sessionId);
    if (saved) {
      this.frozenGitContext = saved.gitContext;
      this.outOfBandNamingDecision = saved.namedOutOfBand;
      return;
    }

    let gitContext = '';
    try {
      if (workspacePath) gitContext = (await ClaudeCodeDeps.gitContextLoader?.(workspacePath)) || '';
    } catch (error) {
      // Degrade to no git context for the life of the session. A hung `git
      // status` froze new agent sessions once already (#929) — never let this
      // block a turn, and never retry it later.
      console.warn('[CLAUDE-CODE] Failed to resolve git context:', error);
    }
    this.frozenGitContext = gitContext;
    this.outOfBandNamingDecision = namedOutOfBand;

    if (!sessionId || !workspacePath) return;
    try {
      // '' and not null for "none": the SQLite metadata merge drops null keys.
      await AISessionsRepository.updateMetadata(sessionId, {
        metadata: { claudePromptContext: { gitContext, namedOutOfBand } },
      });
    } catch (error) {
      console.warn('[CLAUDE-CODE] Failed to save the prompt context:', error);
    }
  }

  protected buildSystemPrompt(documentContext?: DocumentContext, enableAgentTeams?: boolean, isMetaAgent: boolean = false, workflowPreset: MetaAgentWorkflowPreset = 'default'): string {
    if (isMetaAgent) {
      return buildMetaAgentSystemPrompt('claude', workflowPreset, {
        provider: 'claude-code',
        model: this.config.model ?? undefined,
        sessionDirective: this.frozenSessionDirective,
      });
    }

    const hasSessionNaming = isInternalMcpServerEnabled();
    const worktreePath = documentContext?.worktreePath;
    const isVoiceMode = (documentContext as any)?.isVoiceMode;
    const voiceModeCodingAgentPrompt = (documentContext as any)?.voiceModeCodingAgentPrompt;

    // ── Session naming: correctness AND prompt-cache invariant (NIM-1988) ──
    //
    // Behavior we want:
    //   - A session already named out-of-band (e.g. a spawn_session child titled
    //     by its parent, hasBeenNamed=true at creation) must NOT self-name, or it
    //     clobbers that title -> hasOutOfBandNaming = true ("do NOT set name").
    //   - Every other session names itself in-band via update_session_meta (the
    //     same call it already makes for tags/phase, so no extra paid request).
    //     We removed the SDK's generateSessionTitle side-call (NIM-1988: a
    //     byte-identical paid auxiliary request per first turn), so a fresh
    //     session MUST self-name in-band or it keeps only the host's provisional
    //     truncated first-prompt title -> hasOutOfBandNaming = false.
    //
    // Why this is memoized and NOT recomputed per turn (the part that keeps
    // biting us — do not "simplify" it back):
    //   This system prompt is sent as `--append-system-prompt` and re-sent on
    //   EVERY resumed turn (see sdkOptionsBuilder), sitting at the front of the
    //   prompt-cache prefix. `hasBeenNamed` is MUTABLE: a normal session is
    //   unnamed on turn 1 (false -> in-band variant), the agent names it, and
    //   turn 2 reads true. Gating on the live flag would flip the naming section
    //   between turns -> a full system_changed cache miss on turn 2 of every
    //   multi-turn session, re-billing the entire ~47k prefix uncached. That
    //   costs far more than the ~630 tokens the naming change saves.
    //   The session's first turn runs BEFORE the agent's in-band naming, so
    //   hasBeenNamed there means "named by a caller", which is exactly the signal
    //   we want. ensureGitContext freezes it then and saves it for the providers
    //   that later resume the session (#2343). Invariant covered by
    //   ClaudeCodeProvider.sessionNaming.test.ts ("stable after ... named
    //   mid-session" asserts turn2 === turn1 byte-for-byte).
    if (this.outOfBandNamingDecision === undefined) {
      this.outOfBandNamingDecision = documentContext?.hasBeenNamed === true;
    }
    const alreadyNamedOutOfBand = this.outOfBandNamingDecision;

    const prompt = buildClaudeCodeSystemPrompt({
      hasSessionNaming,
      hasOutOfBandNaming: alreadyNamedOutOfBand,
      worktreePath,
      gitContext: this.frozenGitContext,
      sessionDirective: this.frozenSessionDirective,
      isVoiceMode,
      voiceModeCodingAgentPrompt,
      enableAgentTeams,
      trackersEnabled: areTrackerToolsEnabled(resolveTrackersWorkspacePath(documentContext)),
    }, this.frozenInstructions);

    // console.log('[CLAUDE-CODE] Built system prompt - length:', prompt.length, 'characters');
    return prompt;
  }

  /**
   * Get Claude Code models.
   * Returns standard models plus Sonnet 1M variant (access controlled by Anthropic).
   */
  static async getModels(workspacePath?: string): Promise<AIModel[]> {
    // One row per model the SDK lists (static fallback until it has answered),
    // plus `-1m` rows for the variants that gate 1M behind the suffix.
    const models = buildClaudeAgentModelRows('claude-code', 'Claude Agent');

    // User-defined gateway models from Claude settings `modelPicker`.
    return withClaudeCustomModels('claude-code', models, workspacePath);
  }

  /**
   * Get default model
   */
  static getDefaultModel(): string {
    return this.DEFAULT_MODEL;
  }

  /**
   * Get available slash commands discovered from the SDK.
   * Falls back to static cache from a previous session if this provider hasn't initialized yet.
   */
  getSlashCommands(): string[] {
    const commands = this.slashCommands.length > 0 ? this.slashCommands : ClaudeCodeProvider.cachedSdkSlashCommands;
    return [...commands];
  }

  /**
   * Get available skills discovered from the SDK init payload.
   * Falls back to static cache from a previous session if this provider hasn't initialized yet.
   */
  getSkills(): string[] {
    const skills = this.skills.length > 0 ? this.skills : ClaudeCodeProvider.cachedSdkSkills;
    return [...skills];
  }

  /**
   * Static accessors for the SDK cache - used by AIService when no provider instance exists.
   */
  static getCachedSdkSlashCommands(): string[] {
    return [...ClaudeCodeProvider.cachedSdkSlashCommands];
  }

  static getCachedSdkSkills(): string[] {
    return [...ClaudeCodeProvider.cachedSdkSkills];
  }

  /**
   * Get the known built-in Claude Code slash commands
   * These are always available, even before a session is initialized
   */
  static getKnownSlashCommands(): string[] {
    return [
      'compact',
      'clear',
      'context',
      'cost',
      'init',
      'output-style:new',
      'pr-comments',
      'release-notes',
      'todos',
      'review',
      'security-review'
    ];
  }

  /**
   * Get initialization data for analytics tracking
   * Returns counts for MCP servers, slash commands, agents, skills, plugins, tools, and helper method
   */
  getInitData(): {
    mcpServerCount: number;
    slashCommandCount: number;
    agentCount: number;
    skillCount: number;
    pluginCount: number;
    toolCount: number;
    helperMethod: 'native' | 'custom';
  } | null {
    const baseData = (this as any)._initData;
    if (!baseData) return null;
    return {
      ...baseData,
      helperMethod: this.helperMethod
    };
  }

  /**
   * Soft diagnostic: checks whether a session ID appears in ~/.claude/history.jsonl.
   * Not authoritative -- history.jsonl races with SDK writes and may not reflect
   * programmatic sessions at all. Callers must treat a false result as a hint, not
   * a decision. Fails open (returns true) when the file is missing or unreadable.
   */
  private async checkSessionExists(sessionId: string): Promise<boolean> {
    try {
      const fs = await import('fs/promises');
      const path = await import('path');

      const historyPath = path.join(resolveClaudeConfigDir(), 'history.jsonl');

      let content: string;
      try {
        content = await fs.readFile(historyPath, 'utf-8');
      } catch {
        // File missing (e.g., Windows uses %APPDATA%\Claude, not ~/.claude) --
        // we can't tell whether the session exists, so fail open.
        return true;
      }

      return content.includes(sessionId);
    } catch (error) {
      console.warn('[CLAUDE-CODE] Failed to check session existence:', error);
      return true; // Assume it exists if we can't check (fail open)
    }
  }
}
