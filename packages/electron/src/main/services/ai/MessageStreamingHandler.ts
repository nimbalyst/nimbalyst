import { claimExternalSessionForLocalExecution } from '../externalSessions/ExternalSessionService';
import { warnIfUnpublished } from '@nimbalyst/runtime/sync/pushOutcome';
import type { SessionChange } from '@nimbalyst/runtime/sync/types';
import { sessionInbox } from './sessionInboxService';
import { codexQuestionTurns } from './codexQuestionTurns';
import { supersedeOpenQuestions } from './supersedeOpenQuestions';
import { beginTurnSetup, cancelTurnSetup, TurnSetupCancelledError } from './turnSetupStages';
import { sessionStopGeneration, stoppedSince } from './sessionStopGeneration';
import { canDispatchIntoDrain, isLeadTurnPending } from './drainFollowUp';
import { publishTurnNotExecuting } from './turnExecutingSync';
import { cancelUsageLimitResume, maybeScheduleUsageLimitResume } from './usageLimitAutoResume';
/**
 * Streaming message handler for AIService.
 *
 * Extracted from AIService.ts to keep that file manageable. This class owns
 * the full per-message lifecycle: load session, ensure provider, wire provider
 * event listeners, run the streaming loop, handle tool calls, queue chain
 * re-entry on completion, and error recovery.
 *
 * It accesses several internal members of AIService (state Maps, helper methods)
 * via an `AIServiceInternal` cast — this keeps AIService's public API surface
 * unchanged while letting the handler reach into the same shared state it had
 * when it lived inline in `setupIpcHandlers()`.
 */

import { BrowserWindow } from 'electron';
import * as path from 'path';
import {
  ProviderFactory,
  ModelRegistry,
  isAgentProvider,
  onAgentMessageBatch,
  type AIProvider,
  type SessionManager,
} from '@nimbalyst/runtime/ai/server';
import {
  type Message,
  type AIProviderType,
  type SessionData,
  type ToolHandler,
  type ToolResult,
  type ProviderConfig,
  type DocumentContext,
} from '@nimbalyst/runtime/ai/server/types';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { startTurnLivenessTicker } from './turnLivenessTicker';
import { agentCapabilitiesForProviderType } from '@nimbalyst/runtime/ai/server/agentCapabilities';
import { isBedrockToolSearchError } from '@nimbalyst/runtime/ai/server/utils/errorDetection';
import { resolveSessionEffortLevel, resolveThinkingMode } from '@nimbalyst/runtime/ai/server/effortLevels';
import type { RawDocumentContext } from '@nimbalyst/runtime/ai/services/types';
import type { DocumentContextService } from '@nimbalyst/runtime/ai/services/DocumentContextService';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { resolveClaudeCodeParentContextWindow } from '@nimbalyst/runtime/ai/modelConstants';
import { resolveModelForRun } from './resolveModelForRun';
import { ApiRetryTracker } from '@nimbalyst/runtime/ai/server/providers/claudeCode/apiRetry';
import { accumulateClaudeCodeTurnUsage, accumulateProviderTurnUsage } from './tokenUsageAccumulation';
import { provisionalTitleForFirstMessage } from './provisionalSessionTitle';
import { sessionNotFoundMessage } from './sessionNotFoundMessage';
import {
  buildMcpSessionStatusSnapshot,
  type McpSessionStatusInput,
} from '@nimbalyst/runtime/types/MCPServerConfig';
import { toolRegistry } from './tools';
import type { DriveReason } from './QueueDriveService';
import { resolveExtensionAgentRef } from './providerResolution';
import { resolveToolLoopTurnConfig } from './toolLoopTurnConfig';
import { resolveProviderAuthRequirement } from './providerAuthRequirement';
import { isWikiSkillAvailable } from './wikiSkillAvailability';

/**
 * Read the OpenCode session role the user picked, from session metadata.
 *
 * OpenCode-only: `opencodeAgent` names an `app.agents` primary agent and means
 * nothing to any other provider, so it is never forwarded to one.
 */
function resolveOpenCodeAgentRole(session: { provider?: string; metadata?: unknown }): string | undefined {
  if (session.provider !== 'opencode') return undefined;
  const role = (session.metadata as Record<string, unknown> | undefined)?.opencodeAgent;
  if (typeof role !== 'string') return undefined;
  const trimmed = role.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

import { extractFilePath } from './tools/extractFilePath';
import { geminiUsageService } from '../GeminiUsageService';
import { SoundNotificationService } from '../SoundNotificationService';
import { notificationService } from '../NotificationService';
import { TrayManager } from '../../tray/TrayManager';
import { composeNotificationTitle } from '../../../shared/notificationTitle';
import { logger } from '../../utils/logger';
import { windowStates, findWindowByWorkspace } from '../../window/WindowManager';
import { sessionFileTracker } from '../SessionFileTracker';
import { codexEditWindowRegistry, shouldOpenCodexEditWindow } from '../CodexEditWindowRegistry';
import { toolCallMatcher, unwrapShellCommand } from '../ToolCallMatcher';
import { getGitOperationLogService } from '../GitOperationLogService';
import { GitActivityBridge, bashCommandObservation } from './GitActivityBridge';
import { FeatureUsageService, FEATURES } from '../FeatureUsageService.ts';
import { ToolUsageService } from '../ToolUsageService';
import { historyManager } from '../../HistoryManager';
import { addGitignoreBypass } from '../../file/WorkspaceEventBus';
import { getSyncProvider, isDesktopTrulyAway } from '../SyncManager';
import { publishContextUsage } from './publishContextUsage';
import { requestMobilePush } from './mobilePushRequest';
import { createAskUserQuestionListeners } from './askUserQuestionListeners';
import { createTeammateIdleWakeListener, heldWakeReleaseOutcome, type TeammateIdleWakeDeps } from './teammateIdleWake';
// The per-session pending-prompt bit is derived from the set of prompts still
// open, so one prompt settling cannot clear the indicator for another that is
// still waiting on the user. Refs #1549.
import { openPrompt, resolvePrompt, hasOpenPrompts } from './openPromptRegistry';
import { isSessionBlockedOnUser, onSessionUnblocked } from './idleWakeSignals';
import { createHeldIdleWakeRelease, deferIdleWakeMessage, peekDeferredIdleWakeMessages } from './idleWakeGating';
import { getAgentWorkflowService } from '../AgentWorkflowService';
import { repairOrphanedSessionMetaCall } from './repairOrphanedSessionMetaCall';
import {
  shouldShowCommunityPopup,
  markCommunityPopupShown,
  wasCommunityPopupShownThisLaunch,
  incrementCompletedSessionsWithTools,
  getDefaultEffortLevelForModel,
  getDefaultThinkingMode,
  getAppSetting,
} from '../../utils/store';
import {
  safeSend,
  previewForLog,
  extractModelForProvider,
  bucketMessageLength,
  bucketResponseTime,
  bucketChunkCount,
  bucketContentLength,
  attachMentionedFiles,
  tagFileBeforeEdit,
  detectConfiguredAIProvider,
  detectNimbalystSlashCommand,
  readFileContentOrNull,
  getFileExtensionForAnalytics,
} from './aiServiceUtils';
import { disableParentNotificationsAfterDirectTakeover } from './childSessionTakeover';
import { installScopedProviderListener } from './providerListenerRegistry';
import { shouldSettleUnterminatedTurn } from './sessionSettlePolicy';
import { captureTutorialMilestone } from '../tutorial/tutorialAnalytics';
import { trackSendBlocked } from '../analytics/sendWallAnalytics';
import { trackMcpServerStartFailed, trackProviderStartFailed } from '../analytics/failureTelemetry';
import { classifyFailure } from '../../../shared/analytics/failureCause';
import { addNimAssetRoot } from '../../protocols/nimAssetProtocol';
import { registerSessionWorktreeAssetRoot } from '../../protocols/nimAssetWorktreeRoots';
import type Store from 'electron-store';
import type { AIService } from './AIService';
import type { HooklessAgentFileWatcher } from './HooklessAgentFileWatcher';
import type { WorkspaceFileAttributionMode } from '../WorkspaceFileAttributionPolicy';
import { isShellWindowLifecycleConfigured } from './HooklessAgentFileWatcher';
import {
  attributionModeForProvider,
  fileChangeFidelityForProviderType,
  isProviderEditTool,
  type FileChangeFidelity,
} from '@nimbalyst/runtime/ai/server/providerFileTracking';

/**
 * Ask the provider how well it reports its own file changes, and derive the
 * watcher's attribution mode from that.
 *
 * A live instance is authoritative because fidelity can depend on the active
 * transport. When there is none yet — the policy is set before the provider is
 * constructed — fall back to the provider type's declaration, with one
 * exception noted below.
 */
function resolveWorkspaceFileAttributionMode(
  providerName: string,
  provider: AIProvider | null | undefined,
): WorkspaceFileAttributionMode {
  const liveProvider = provider as (AIProvider & {
    getFileChangeFidelity?: () => FileChangeFidelity;
  }) | null | undefined;
  const shellWindow = isShellWindowLifecycleConfigured();
  const live = liveProvider?.getFileChangeFidelity?.();
  if (live) return attributionModeForProvider(providerName, live, shellWindow);

  // Codex is the only provider whose fidelity is a user-selected setting: the
  // legacy SDK transport has no `fileChange` item. Without a live instance to
  // ask, read the setting rather than crediting it with the app-server's
  // structured changes.
  if (
    providerName === 'openai-codex'
    && getAppSetting<{ transport?: 'sdk' | 'app-server' }>('openaiCodex')?.transport === 'sdk'
  ) {
    return 'fuzzy';
  }

  return attributionModeForProvider(providerName, fileChangeFidelityForProviderType(providerName), shellWindow);
}

export type SendMessageHandler = (
  event: Electron.IpcMainInvokeEvent,
  message: string,
  documentContext?: DocumentContext,
  sessionId?: string,
  workspacePath?: string,
  // `stopped`: a queued prompt was not sent because a user Stop covered it
  // (#1744); the caller marks it stopped instead of completed.
) => Promise<{ content: string; stopped?: boolean }>;

/**
 * Structural view of the AIService members this handler needs. Keeping it
 * declared here (rather than reaching into the AIService class via `private`
 * access) means AIService's class declaration stays untouched — we just cast
 * the injected service reference to this shape internally.
 */
interface AIServiceInternal {
  // Shared state
  sessionManager: SessionManager;
  analytics: { sendEvent(event: string, props?: any): void };
  sendMessageHandler: SendMessageHandler | null;
  processingQueuedPromptIds: Set<string>;
  matchDebounceTimers: Map<string, ReturnType<typeof setTimeout>>;
  sessionsProcessingQueue: Set<string>;
  documentContextService: DocumentContextService;
  hooklessWatcher: HooklessAgentFileWatcher;

  // Helper methods
  getSettingsStore(): Store<Record<string, unknown>>;
  getNormalizedProviderSettings(): Record<string, any>;
  getApiKeyForProvider(provider: string, workspacePath?: string): string | undefined;
  buildClaudeCodeRuntimeConfig(session: SessionData, workspacePath?: string): Promise<ProviderConfig>;
  continueQueuedPromptChain(
    sessionId: string,
    workspacePath: string,
    targetWindow: Electron.BrowserWindow | null,
    source: string,
  ): Promise<void>;
  tryDispatchNextQueuedPrompt(
    sessionId: string,
    workspacePath: string,
    targetWindow: Electron.BrowserWindow | null,
    source: string,
  ): Promise<boolean>;
  requestQueueDrive(sessionId: string, workspacePath: string, reason: DriveReason): void;
  queuePromptForSession(
    sessionId: string,
    prompt: string,
    attachments?: any[],
    documentContext?: any,
  ): Promise<{ id: string; prompt: string; createdAt: number }>;
  runAutoContextCommand(
    session: SessionData,
    workspacePath: string,
    event: Electron.IpcMainInvokeEvent,
  ): Promise<void>;
  createToolHandler(
    webContents: Electron.WebContents,
    documentContext?: DocumentContext,
    sessionId?: string,
    workspaceId?: string,
  ): ToolHandler;
  inferWorktreePathFromFilePath(workspacePath: string, filePath: string): string | null;
  inferWorktreePathFromCommand(command: string | undefined, workspacePath: string): string | null;
  adoptWorktreeForSession(
    session: SessionData,
    worktreePath: string,
    event: Electron.IpcMainInvokeEvent,
  ): Promise<void>;
}

/**
 * Codex `apply_patch` tool args carry per-file change descriptors under
 * `changes: { [path]: { type: 'add'|'update'|'delete'|'move', unified_diff?, move_path? } }`.
 * Returns the entry's type for a given file path, or null if the args don't
 * match the apply_patch shape (e.g. a non-Codex tool).
 */
function extractApplyPatchEntryType(args: any, filePath: string): string | null {
  const changes = args?.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return null;
  const entry = (changes as Record<string, unknown>)[filePath];
  if (!entry || typeof entry !== 'object') return null;
  const type = (entry as { type?: unknown }).type;
  return typeof type === 'string' ? type : null;
}

/**
 * The tool name and arguments of a call, with every shell call reported as
 * `Bash` and its command unwrapped. Codex emits a shell call with the raw
 * command as the tool name (e.g. "/bin/zsh -lc ls") and no arguments.
 */
function normalizeShellToolCall(toolCall: { name: string; arguments?: any }): { name: string; args: any } {
  const { name, arguments: args } = toolCall;
  if (name === 'command_execution' && typeof args?.command === 'string') {
    return { name: 'Bash', args };
  }
  if (/^\/(?:bin|usr\/bin)\//.test(name) || /\/(?:bash|zsh|sh)\b/.test(name) || /(?:powershell|pwsh|cmd)(?:\.exe)?\b/i.test(name)) {
    return { name: 'Bash', args: { command: unwrapShellCommand(name) } };
  }
  return { name, args };
}

// Notification listeners outlive the local `session` reference loaded at the top
// of `sendMessage`, and SessionManager.updateSessionTitle creates a new session
// object rather than mutating the existing one. Reading from the DB at notify
// time picks up SessionNamingService renames that happen mid-turn.
async function getCurrentSessionTitle(sessionId: string, fallback = 'AI Session'): Promise<string> {
  try {
    const fresh = await AISessionsRepository.get(sessionId);
    if (fresh?.title) return fresh.title;
  } catch {
    // Ignore - fall back below
  }
  return fallback;
}

// Cache of sessionId -> workspacePath so per-batch broadcast routing doesn't
// hit the DB on every flush. A session's workspace is immutable, so the cache
// never needs invalidation; it grows with the number of distinct sessions
// seen. First lookup for an unknown session pays one AISessionsRepository.get;
// subsequent lookups are O(1).
const sessionWorkspaceCache = new Map<string, string>();

async function getWorkspacePathForSession(sessionId: string): Promise<string | null> {
  const cached = sessionWorkspaceCache.get(sessionId);
  if (cached) return cached;
  try {
    const session = await AISessionsRepository.get(sessionId);
    if (session?.workspacePath) {
      sessionWorkspaceCache.set(sessionId, session.workspacePath);
      return session.workspacePath;
    }
  } catch {
    // Ignore — caller will skip the broadcast.
  }
  return null;
}

/** The Claude Code provider's idle-wake hooks, when the session has one (#2079). */
function idleWakeProvider(sessionId: string): {
  onIdleWakeHeld?: () => void;
  onIdleWakeDropped?: () => void;
  canTakeIdleWakeNow?: () => boolean;
  getStopCount?: () => number;
} | null {
  return ProviderFactory.getProvider('claude-code', sessionId) as never;
}

/**
 * Changes when the session is stopped (the provider's Stop count) or its
 * provider is destroyed (deleted, archived). Send now's reset of a stuck
 * session changes neither, so it cancels no wake (V1-18).
 */
function idleWakeStopEpoch(sessionId: string): number {
  const provider = idleWakeProvider(sessionId);
  return provider ? (provider.getStopCount?.() ?? 0) * 2 : -1;
}

export class MessageStreamingHandler {
  private readonly svc: AIServiceInternal;
  private readonly unsubscribeBatchListener: () => void;
  // Releases wakes held while a lead was waiting on the user (#1557). One
  // subscription for the handler's lifetime, not one per handle() call, so the
  // per-session release ordering is shared by every turn.
  private readonly unsubscribePromptCleared: () => void;
  // Sessions with a handle() turn between its in-flight point and its finally.
  // Counted, not a set: an idle wake can overlap a turn that is still unwinding.
  // A held wake released while a completed turn is still in flight goes only
  // into that turn's live query; otherwise its end releases it again.
  private readonly turnsInFlight = new Map<string, number>();
  // Sessions with a handle() turn between its in-flight point and its
  // `complete` chunk (or its finally, if it never completes). An idle wake that
  // arrives meanwhile is held, not sent: a send would replace the running
  // request and its in-flight tool calls would read as the user declining
  // them (#2079). A turn draining background tasks after `complete` is not
  // counted; its wakes go into the live query.
  private readonly turnsBeforeComplete = new Map<string, number>();
  private readonly releaseHeldWakes: (sessionId: string) => Promise<void>;
  // A started idle wake counts as a running turn until the turn its send starts
  // takes the reservation in handle() (V1-02).
  private readonly wakeReservations = new Map<string, Array<{ consumed: boolean; cancelled: boolean }>>();

  // Per-provider map of event -> currently-installed listener. Used by
  // installListener so handle() can re-wire its own subscriptions on every
  // ai:sendMessage call without nuking listeners owned by other modules.
  // WeakMap so a discarded provider instance is garbage-collected normally.
  private readonly providerListeners = new WeakMap<
    AIProvider,
    Map<string, (...args: any[]) => void>
  >();

  constructor(service: AIService) {
    this.svc = service as unknown as AIServiceInternal;

    // Release what the idle-wake listener held once the prompt clears (#1557).
    // With no turn in flight, wake the lead the same way an unheld wake would:
    // its end was deferred for exactly that send, so its status still reads
    // running and the queue driver would wait for an end that never comes. If
    // the answer (or a message that superseded the question) already started a
    // turn, keep holding: that turn's completion releases them (#2079).
    const releaseHeldWakes = createHeldIdleWakeRelease({
      isBlockedOnUser: (id) => isSessionBlockedOnUser(id),
      // Released again when that turn completes (#2079).
      isTurnRunning: (id) => this.isTurnRunning(id),
      isSessionActive: (id) => getSessionStateManager().isSessionActive(id),
      stopEpoch: (id) => idleWakeStopEpoch(id),
      onDropped: (id) => idleWakeProvider(id)?.onIdleWakeDropped?.(),
      deliver: async (id, message, kind) => {
        // The release dropped items held before a Stop just now; the rest were
        // held under this count. Read before the await below (V1-18).
        const stopEpochAtHold = idleWakeStopEpoch(id);
        const workspacePath = await getWorkspacePathForSession(id);
        if (!workspacePath) return false;
        // A completed turn still unwinding, or draining background tasks: send
        // only into its live query. Otherwise the send would replace it; its
        // own end releases again.
        if (this.turnsInFlight.has(id) && !idleWakeProvider(id)?.canTakeIdleWakeNow?.()) return false;
        const wake = this.createIdleWakeListener(() => workspacePath, {
          // The release already checked the prompt. A Stop or a turn that lands
          // during the hand-off is re-checked by the listener, which holds the
          // message again itself ('held').
          isBlockedOnUser: () => false,
          holdForUser: (heldId, heldMessage, heldKind) => deferIdleWakeMessage(heldId, heldMessage, heldKind, idleWakeStopEpoch(heldId)),
        });
        return heldWakeReleaseOutcome(await wake({ sessionId: id, message, kind, stopEpochAtHold }));
      },
      logInfo: (message) => logger.main.info(message),
      logWarn: (message, error) => logger.main.warn(message, error),
    });
    this.releaseHeldWakes = releaseHeldWakes;

    this.unsubscribePromptCleared = onSessionUnblocked((sessionId) => {
      void releaseHeldWakes(sessionId);
    });

    // The shared AgentMessageWriteQueue (in BaseAIProvider) coalesces streaming
    // chunk writes to relieve PGLite writer-lock contention. Per-row
    // 'message:logged' is still emitted from BaseAIProvider.logAgentMessage
    // (awaited writes: user input, final output, errors, can_use_tool audit),
    // but the streaming firehose no longer fires per-row. Forward one batch
    // event per flush per session so any window viewing that session can
    // refresh once instead of N times. The queue already excludes hidden rows
    // from the count, so we don't filter again here.
    this.unsubscribeBatchListener = onAgentMessageBatch((batch) => {
      // Route to only the window owning this session's workspace. The previous
      // BrowserWindow.getAllWindows() fan-out caused every window to react to
      // every other window's session activity, which surfaced as
      // [SessionManager] Rejecting session ... rejection logs because the
      // receiving window's renderer would call aiLoadSession with its own
      // workspace path. The session's workspace is immutable, so we cache the
      // lookup. findWindowByWorkspace is rail-aware, so it correctly resolves
      // a window that hosts the session's project as a rail-warm
      // (additionalWorkspacePaths) entry, not just as the active one.
      // See docs/IPC_GUIDE.md "Workspace-Scoped IPC".
      void getWorkspacePathForSession(batch.sessionId).then((workspacePath) => {
        if (!workspacePath) {
          return;
        }
        const targetWindow = findWindowByWorkspace(workspacePath);
        if (targetWindow && !targetWindow.isDestroyed()) {
          targetWindow.webContents.send('ai:messages-logged-batch', {
            ...batch,
            workspacePath,
          });
        }
      });
    });
  }

  /** A handle() turn on the session has started and not yet completed, or a started wake is about to begin one. */
  private isTurnRunning(sessionId: string): boolean {
    return (this.turnsBeforeComplete.get(sessionId) ?? 0) > 0
      || (this.wakeReservations.get(sessionId) ?? []).some((r) => !r.consumed && !r.cancelled);
  }

  private reserveWakeTurn(sessionId: string) {
    const reservation = { consumed: false, cancelled: false };
    const list = this.wakeReservations.get(sessionId) ?? [];
    list.push(reservation);
    this.wakeReservations.set(sessionId, list);
    const forget = () => {
      const current = (this.wakeReservations.get(sessionId) ?? []).filter((r) => r !== reservation);
      if (current.length) this.wakeReservations.set(sessionId, current);
      else this.wakeReservations.delete(sessionId);
    };
    return {
      // Another turn began: it took this reservation, or is counted on its own.
      superseded: () => reservation.consumed || (this.turnsBeforeComplete.get(sessionId) ?? 0) > 0,
      cancel: () => { reservation.cancelled = true; forget(); },
    };
  }

  /** The turn handle() is starting takes the oldest open wake reservation. */
  private consumeWakeReservation(sessionId: string): void {
    const open = (this.wakeReservations.get(sessionId) ?? []).find((r) => !r.consumed && !r.cancelled);
    if (open) open.consumed = true;
  }

  /** The teammate idle-wake listener, bound to this service. See teammateIdleWake.ts. */
  private createIdleWakeListener(
    turnWorkspacePath: () => string,
    gate: Pick<TeammateIdleWakeDeps, 'isBlockedOnUser' | 'holdForUser'>,
  ) {
    const sessionStateManagerForWake = getSessionStateManager();
    return createTeammateIdleWakeListener({
      isSessionActive: (id) => sessionStateManagerForWake.isSessionActive(id),
      startSession: (options) => sessionStateManagerForWake.startSession(options),
      endSession: (id) => sessionStateManagerForWake.endSession(id),
      isTurnRunning: (id) => this.isTurnRunning(id),
      reserveTurn: (id) => this.reserveWakeTurn(id),
      stopEpoch: (id) => idleWakeStopEpoch(id),
      onHeld: (id) => idleWakeProvider(id)?.onIdleWakeHeld?.(),
      onDropped: (id) => idleWakeProvider(id)?.onIdleWakeDropped?.(),
      ...gate,
      turnWorkspacePath,
      resolveOwnerWorkspacePath: getWorkspacePathForSession,
      findWindow: (wakePath) => findWindowByWorkspace(wakePath),
      sendMessage: async (targetWindow, message, wakeSessionId, wakePath) => {
        if (!this.svc.sendMessageHandler) {
          throw new Error('sendMessageHandler is not registered');
        }
        const mockEvent = {
          sender: targetWindow.webContents,
          senderFrame: targetWindow.webContents.mainFrame,
        } as Electron.IpcMainInvokeEvent;
        return this.svc.sendMessageHandler(mockEvent, message, {} as any, wakeSessionId, wakePath);
      },
      defer: (fn) => { setImmediate(fn); },
      logInfo: (message) => logger.main.info(message),
      logWarn: (message) => logger.main.warn(message),
      logError: (message, error) => logger.main.error(`${message}:`, error),
    });
  }

  /** Used by AIService teardown to unwire the singleton batch listener. */
  destroy(): void {
    this.unsubscribeBatchListener();
    this.unsubscribePromptCleared();
  }

  /**
   * Replace the previously-installed listener for this (provider, event) pair
   * without touching listeners owned by other modules. handle() registers its
   * subscriptions on every ai:sendMessage call against the same cached
   * per-session provider instance, so it needs to remove its own prior
   * listener but not the whole event channel (the old removeAllListeners
   * pattern silently dropped any other module that started subscribing).
   */
  private installListener(
    provider: AIProvider,
    event: string,
    listener: (...args: any[]) => void,
  ): void {
    installScopedProviderListener(this.providerListeners, provider, event, listener);
  }

  handle: SendMessageHandler = async (
    event,
    message: string,
    documentContext?: DocumentContext,
    sessionId?: string,
    workspacePath?: string,
  ) => {
    // #1744: a Stop that begins after this send started stops it. Read before
    // any await; a queued prompt uses the count from when it was claimed.
    const stopGenerationAtSend = sessionStopGeneration(sessionId ?? '');
    // Check for queued prompt deduplication - prevents duplicate execution from multiple renderer panels
    const queuedPromptId = (documentContext as any)?.queuedPromptId as string | undefined;
    if (queuedPromptId) {
      if (this.svc.processingQueuedPromptIds.has(queuedPromptId)) {
        logger.main.info(`[AIService] SKIPPING duplicate queued prompt: ${queuedPromptId}`);
        trackSendBlocked('duplicate_prompt');
        return { content: '' }; // Already being processed, return empty response
      }

      // Mark prompt ID as processing
      // Note: session lock is already set in claimQueuedPrompt handler, no need to check here
      this.svc.processingQueuedPromptIds.add(queuedPromptId);
      logger.main.info(`[AIService] Processing queued prompt: ${queuedPromptId}, session: ${sessionId}, total prompts in progress: ${this.svc.processingQueuedPromptIds.size}`);
    }

    // Track prompt submission in feature usage system
    FeatureUsageService.getInstance().recordUsage(FEATURES.AI_PROMPT_SUBMITTED);

    // Extract attachments from documentContext if present
    // Mobile attachments arrive as EncryptedAttachment[] (with encryptedData/iv fields)
    // and need decryption + temp file writing before they can be used as ChatAttachments
    let attachments = (documentContext as any)?.attachments;
    if (attachments && attachments.length > 0 && attachments[0].encryptedData && workspacePath) {
      try {
        const { decryptMobileAttachments } = await import('../SyncManager');
        attachments = await decryptMobileAttachments(attachments, workspacePath, sessionId!);
        logger.main.info(`[AIService] Decrypted ${attachments.length} mobile attachments`);
      } catch (err) {
        logger.main.error('[AIService] Failed to decrypt mobile attachments:', err);
        attachments = undefined;
      }
    }
    const startTime = Date.now();
    const perfLog: any = {
      startTime,
      provider: '',
      model: '',
      messageLength: message.length,
      hasDocumentContext: !!documentContext
    };

    // ALWAYS load session by ID - never use "current" session (causes cross-window issues)
    if (!sessionId) {
      trackSendBlocked('no_session_id');
      throw new Error('No session ID provided - cannot send message');
    }

    // Get workspace path from window state if not provided
    if (!workspacePath) {
      const windowState = windowStates.get(event.sender.id);
      workspacePath = windowState?.workspacePath || undefined;
    }

    // Require workspace path for AI operations
    if (!workspacePath) {
      trackSendBlocked('no_workspace');
      throw new Error('No workspace path available - AI operations require an open workspace');
    }

    const loadStartTime = Date.now();
    const storedSession = await this.svc.sessionManager.loadSession(sessionId, workspacePath);
    perfLog.sessionLoadTime = Date.now() - loadStartTime;

    if (!storedSession) {
      trackSendBlocked('session_not_found');
      throw new Error(sessionNotFoundMessage(sessionId, workspacePath, await AISessionsRepository.get(sessionId).catch(() => null)));
    }

    // Verify we got the right session
    if (storedSession.id !== sessionId) {
      console.error(`[AIService] CRITICAL ERROR: Requested session ${sessionId} but got session ${storedSession.id}!`);
      trackSendBlocked('session_mismatch', storedSession.provider);
      throw new Error(`Session mismatch: requested ${sessionId} but got ${storedSession.id}`);
    }

    // A workstream container only groups sessions; it has no agent of its own.
    if (storedSession.sessionType === 'workstream') {
      throw new Error(`Cannot send a message to workstream ${sessionId}; start a session inside it instead`);
    }

    // Actions can switch models on an existing session. Resolve once for this
    // turn without replacing the stored choice or mutating the session cache.
    const selection = storedSession.model || storedSession.providerConfig?.model;
    const resolved = selection && await resolveModelForRun(
      this.svc, storedSession.provider as AIProviderType, selection, storedSession.worktreePath || workspacePath,
    );
    const session = resolved && resolved !== selection ? { ...storedSession, model: resolved } : storedSession;

    if (session.providerConfig && 'imported' in session.providerConfig && session.providerConfig.imported === true) {
      await claimExternalSessionForLocalExecution(session.id);
    }

    const inputType = (documentContext as any)?.inputType as string | undefined;
    if (inputType === 'user' && !queuedPromptId) {
      await this.disableParentNotificationsAfterDirectTakeover(session);
    }

    // CRITICAL: If session has a worktree, use its path instead of workspace path
    // This ensures Claude Code runs in the worktree directory
    let effectiveWorkspacePath = session.worktreePath || workspacePath;

    // #1343: a worktree is a sibling of the workspace root, so it never matches
    // the root registered at window creation and `nim-asset://` 403s every image
    // written inside it. Register the directory this session already runs in.
    registerSessionWorktreeAssetRoot(session, {
      addRoot: addNimAssetRoot,
      logWarn: (message) => logger.ai.warn(message),
    });

    // For worktree sessions, use the parent project path for permission lookups
    // This is passed through documentContext to avoid changing sendMessage signature
    let permissionsPath = session.worktreeProjectPath || effectiveWorkspacePath;
    if (isAgentProvider(session.provider)) {
      const existingProvider = ProviderFactory.getProvider(session.provider as AIProviderType, session.id);
      await this.svc.hooklessWatcher.ensureForSession(session.id, effectiveWorkspacePath, {
        attributionMode: resolveWorkspaceFileAttributionMode(session.provider, existingProvider),
      });
    }

    // Comprehensive logging of what we're sending to Claude
    //   hasDocument: !!documentContext,
    //   filePath: documentContext?.filePath || 'none',
    //   fileType: documentContext?.fileType || 'none',
    //   contentLength: documentContext?.content?.length || 0,
    // });

    if (documentContext?.content) {
      //   documentContext.content.substring(0, 500) +
      //   (documentContext.content.length > 500 ? '...' : ''));

      // Check for frontmatter (`\r?\n` tolerates Windows CRLF; nimbalyst#68)
      const frontmatterMatch = documentContext.content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (frontmatterMatch) {
      } else {
      }
    }

    // Show available tools
    const tools = toolRegistry.getAll();
    console.groupEnd();

    perfLog.provider = session.provider;
    perfLog.model = session.model || 'default';

    // Add user message to session (include attachments if present)
    const userMessage: Message = {
      role: 'user',
      content: message,
      timestamp: Date.now(),
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      mode: documentContext?.mode,
    };
    // logger.main.info(`[AIService] Adding user message to session ${session.id}: "${message.substring(0, 50)}..." (queuedPromptId: ${queuedPromptId || 'none'}, mode: ${documentContext?.mode})`);
    // #1744: a user Stop after the queue claimed this prompt marked it
    // stopped. Checked here, before the message is recorded, and again once
    // turn setup is tracked, so a Stop at any point before the provider starts
    // keeps the prompt from running.
    const queuedStopGeneration = (documentContext as any)?.queuedStopGeneration as number | undefined;
    const stoppedSinceQueued = () =>
      queuedStopGeneration !== undefined && stoppedSince(session.id, queuedStopGeneration);
    if (stoppedSinceQueued()) {
      if (queuedPromptId) this.svc.processingQueuedPromptIds.delete(queuedPromptId);
      logger.main.info(`[AIService] Not sending queued prompt ${queuedPromptId ?? ''} for session ${session.id}: stopped after it was claimed (#1744)`);
      return { content: '', stopped: true };
    }
    await this.svc.sessionManager.addMessage(userMessage, session.id);
    // logger.main.info(`[AIService] User message added successfully to session ${session.id}`);

    // Provisional title from the first user message, unless the session was named at creation
    const title = provisionalTitleForFirstMessage(session, message);
    if (title !== null) {
      // Without locking out auto-naming
      await this.svc.sessionManager.updateSessionTitle(session.id, title, {
        force: true,
        markAsNamed: false,
      });
      TrayManager.getInstance().onSessionTitleChanged(session.id, title);

      // Keep session-history UI in sync with provisional title updates without forcing a full refresh.
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send('sessions:session-updated', session.id, { title });
        }
      }
    }

    // Get or create provider for this session
    const providerStartTime = Date.now();
    const isProviderClaudeCode = session.provider === 'claude-code';

    // if (isProviderClaudeCode) {
    // }

    let provider = ProviderFactory.getProvider(session.provider as AIProviderType, session.id);
    perfLog.getProviderTime = Date.now() - providerStartTime;

    // If provider doesn't exist, create and initialize it
    if (!provider) {
      if (isProviderClaudeCode) {
      }

      // Get the correct API key based on provider
      let apiKey: string | undefined;
      let errorMessage = 'API key not configured';
      let requiresApiKey = true;
      const effectiveWorkspacePath = session.workspacePath || workspacePath;
      apiKey = this.svc.getApiKeyForProvider(session.provider, effectiveWorkspacePath);

      // Resolve the extension-agent ref (null for built-in providers). The
      // built-in switch below is the legacy path; the registry lookup is the
      // shim that lets aiAgentProviders contributions ride the same streaming
      // hot path until `session.provider` is widened to a discriminated union
      // (flagged in the seed PR).
      const extensionAgentRef = resolveExtensionAgentRef(session.provider);

      if (extensionAgentRef) {
        // Extension-agent providers defer auth to their own backend module
        // (e.g. Antigravity rides ~/.gemini OAuth). No host-side apiKey check.
        requiresApiKey = false;
      } else {
        // Shared with the session-create auth check in AIService. Keeping the
        // decision in one exhaustive place is what stops a newly-added
        // provider from reaching a `default:` throw on the send path.
        const authRequirement = resolveProviderAuthRequirement(session.provider as AIProviderType);
        if (!authRequirement) {
          trackSendBlocked('no_provider', session.provider);
          throw new Error(`Unknown provider: ${session.provider}`);
        }
        requiresApiKey = authRequirement.requiresApiKey;
        errorMessage = authRequirement.missingKeyMessage;
        if (authRequirement.placeholderApiKey) {
          apiKey = authRequirement.placeholderApiKey;
        }
      }

      if (!apiKey && requiresApiKey) {
        trackSendBlocked('no_api_key', session.provider);
        throw new Error(errorMessage);
      }

      // Create the provider
      if (isProviderClaudeCode) {
      }
      if (extensionAgentRef) {
        // Route to the extension-agent factory branch. createExtensionAgentProvider
        // is a thin wrapper that defers lazy-spawn of the backend module to the
        // first `initialize` call routed through the AgentBridge. Cache key is
        // namespaced to avoid collision with built-in providers.
        provider =
          ProviderFactory.getExtensionAgentProvider({
            extensionId: extensionAgentRef.extensionId,
            contributionId: extensionAgentRef.contributionId,
            sessionId: session.id,
          }) ??
          ProviderFactory.createExtensionAgentProvider({
            extensionId: extensionAgentRef.extensionId,
            contributionId: extensionAgentRef.contributionId,
            sessionId: session.id,
            model: session.model,
          });
      } else {
        // The inner switch above is exhaustive over AIProviderType + throws on
        // default, so by this point session.provider is statically narrowable
        // to AIProviderType. The cast makes the narrowing explicit since the
        // exhaustiveness sits inside a conditional block.
        provider = ProviderFactory.createProvider(session.provider as AIProviderType, session.id);
      }

      if (isProviderClaudeCode) {
      }

      const reinitEffortLevel = resolveSessionEffortLevel((session.metadata as any)?.effortLevel, session.model || session.providerConfig?.model, getDefaultEffortLevelForModel(session.model || session.providerConfig?.model, session.provider));
      const reinitConfig: any = {
        apiKey,
        maxTokens: (session.providerConfig as any)?.maxTokens,
        temperature: (session.providerConfig as any)?.temperature,
        // Effort level: explicit session value, else the app-wide default the
        // selector displays (Opus 4.6 adaptive reasoning).
        ...(reinitEffortLevel && { effortLevel: reinitEffortLevel }),
        ...(isProviderClaudeCode ? {
          thinkingMode: resolveThinkingMode((session.metadata as any)?.thinkingMode, getDefaultThinkingMode()),
        } : {}),
      };

      // Add baseUrl for LMStudio
      if (session.provider === 'lmstudio') {
        const providerSettings = this.svc.getSettingsStore().get('providerSettings', {}) as any;
        reinitConfig.baseUrl = providerSettings['lmstudio']?.baseUrl || 'http://127.0.0.1:8234';
      }

      // Pass model to provider config for all providers including claude-code
      // Claude Code uses the model field to select variants (opus/sonnet/haiku)
      if (session.model || session.providerConfig?.model) {
        const fullModel = session.model || session.providerConfig?.model;

        if (fullModel) {
          // For claude-code, pass the full model ID (e.g., "claude-code:opus")
          // For other providers, extract the model-only part
          if (isProviderClaudeCode) {
            reinitConfig.model = fullModel;
          } else {
            const modelForProvider = extractModelForProvider(fullModel, session.provider as AIProviderType);
            if (modelForProvider !== null) {
              reinitConfig.model = modelForProvider;
            } else {
              // extractModelForProvider returned null - fall back to default
              const defaultModel = await ModelRegistry.getDefaultModel(session.provider as AIProviderType);
              if (defaultModel) {
                const defaultModelForProvider = extractModelForProvider(defaultModel, session.provider as AIProviderType);
                if (defaultModelForProvider !== null) {
                  reinitConfig.model = defaultModelForProvider;
                  logger.main.info(`[AIService] Fell back to default model "${defaultModel}" for provider ${session.provider}`);
                }
              }
            }
          }
        }
      } else {
        // No model specified - get default
        const defaultModel = await ModelRegistry.getDefaultModel(session.provider as AIProviderType);
        if (defaultModel) {
          if (isProviderClaudeCode) {
            reinitConfig.model = defaultModel;
          } else {
            const defaultModelForProvider = extractModelForProvider(defaultModel, session.provider as AIProviderType);
            if (defaultModelForProvider !== null) {
              reinitConfig.model = defaultModelForProvider;
            }
          }
        }
      }

      if (isProviderClaudeCode) {
        const safeConfig = { ...reinitConfig, apiKey: reinitConfig.apiKey ? '***' : undefined };
      }
      const safeConfig = { ...reinitConfig, apiKey: reinitConfig.apiKey ? '***' : undefined };
      const initStartTime = Date.now();

      try {
        await provider.initialize(reinitConfig);
        perfLog.providerInitTime = Date.now() - initStartTime;

        if (isProviderClaudeCode) {
        }
      } catch (initError: any) {
        if (isProviderClaudeCode) {
          console.error('[CLAUDE-CODE-SERVICE] Failed to initialize provider:', initError);
          console.error('[CLAUDE-CODE-SERVICE] Init config was:', reinitConfig);
        }

        trackProviderStartFailed(session.provider, 'initialize', initError);

        // Add provider initialization error as an assistant message in the conversation
        // This provides better UX than showing a generic "Failed to load session" error
        const errorMessage: Message = {
          role: 'assistant',
          content: `I encountered an error connecting to ${session.provider}:\n\n${initError.message || String(initError)}`,
          timestamp: Date.now()
        };

        await this.svc.sessionManager.addMessage(errorMessage, session.id);

        // Clean up processing state
        if (queuedPromptId) {
          this.svc.processingQueuedPromptIds.delete(queuedPromptId);
        }

        // Return empty response instead of throwing - the error message is now in the conversation.
        // A Stop during initialization: the prompt was never sent (#1744).
        return stoppedSinceQueued() ? { content: '', stopped: true } : { content: '' };
      }

      // CRITICAL: Restore provider session data from database
      // This is essential for session resumption (e.g., Claude Code sessions)
      if (session.providerSessionId && provider.setProviderSessionData) {
        provider.setProviderSessionData(session.id, {
          providerSessionId: session.providerSessionId,
          // Backward-compatible keys for existing providers
          claudeSessionId: session.providerSessionId,
          codexThreadId: session.providerSessionId,
        });
      }

      // Register tool handler - targetFilePath will be determined dynamically per tool call
      const toolHandler = this.svc.createToolHandler(event.sender, documentContext, session.id, effectiveWorkspacePath);
      provider.registerToolHandler(toolHandler);
    }

    // CRITICAL: Restore provider session data unconditionally (even when the provider
    // already exists in the factory cache). The `if (!provider)` block above only runs
    // on first creation, but the provider can outlive its in-memory session ID mapping
    // across Nimbalyst restarts (process restart -> empty map). Running this on every
    // message guarantees `options.resume` is populated.
    if (session.providerSessionId && (provider as any).setProviderSessionData) {
      (provider as any).setProviderSessionData(session.id, {
        providerSessionId: session.providerSessionId,
        claudeSessionId: session.providerSessionId,
        codexThreadId: session.providerSessionId,
      });

      // Fail loud if the restore didn't actually take effect. Prevents us from
      // handing a resumable session to the provider with an empty in-memory map
      // (which would silently start a fresh conversation on the SDK side).
      const restored = (provider as any).getProviderSessionData?.(session.id);
      const restoredId = restored?.providerSessionId ?? restored?.claudeSessionId;
      if (restoredId !== session.providerSessionId) {
        throw new Error(
          `[AIService] Provider session restore failed for session ${session.id}: ` +
          `DB has providerSessionId="${session.providerSessionId}" but provider reports ` +
          `"${restoredId ?? 'undefined'}". Resume would silently start a fresh conversation.`
        );
      }
    }

    // Chat providers are lightweight direct API clients, and unlike agent
    // providers they do not maintain provider-side conversation state. Refresh
    // their runtime config from the persisted session before each send so a
    // cached provider cannot keep an empty or stale model after the picker
    // updates session.model and invalidates the prior instance.
    if (['claude', 'openai', 'lmstudio', 'openai-compatible'].includes(session.provider)) {
      let expectedModel: string | undefined;
      const fullModel = session.model || session.providerConfig?.model;
      if (fullModel) {
        const modelForProvider = extractModelForProvider(fullModel, session.provider as AIProviderType);
        if (modelForProvider !== null) {
          expectedModel = modelForProvider;
        }
      }

      if (!expectedModel) {
        const defaultModel = await ModelRegistry.getDefaultModel(session.provider as AIProviderType);
        const defaultModelForProvider = extractModelForProvider(defaultModel, session.provider as AIProviderType);
        if (defaultModelForProvider !== null) {
          expectedModel = defaultModelForProvider;
        }
      }

      const currentModel = ((provider as any).config as ProviderConfig | undefined)?.model;
      if (expectedModel && currentModel !== expectedModel) {
        const effectiveWorkspacePath = session.workspacePath || workspacePath;
        // LM Studio needs no key; an OpenAI-compatible endpoint's key is read
        // by the provider itself from the credential vault.
        const keylessProvider = session.provider === 'lmstudio' || session.provider === 'openai-compatible';
        const apiKey = keylessProvider
          ? 'not-required'
          : this.svc.getApiKeyForProvider(session.provider, effectiveWorkspacePath);
        if (!apiKey && !keylessProvider) {
          throw new Error(session.provider === 'openai' ? 'OpenAI API key not configured' : 'Anthropic API key not configured');
        }

        const refreshedConfig: ProviderConfig = {
          apiKey,
          model: expectedModel,
          maxTokens: (session.providerConfig as any)?.maxTokens,
          temperature: (session.providerConfig as any)?.temperature,
        };

        if (session.provider === 'lmstudio') {
          const providerSettings = this.svc.getSettingsStore().get('providerSettings', {}) as any;
          refreshedConfig.baseUrl = providerSettings['lmstudio']?.baseUrl || 'http://127.0.0.1:8234';
        }

        await provider.initialize(refreshedConfig);
      }
    }

    // NOTE: No longer tracking provider per-window - each session has its own provider instance

    // Resolve the selected model's context window from the model registry.
    // This is the authoritative source for context window size. We cannot use the SDK's modelUsage
    // because it contains entries for both the parent model AND subagent models (e.g., Haiku 200k),
    // and iteration order is not guaranteed, so we'd intermittently pick up a subagent's smaller window.
    let selectedModelContextWindow: number | undefined;
    let codexServiceTier: DocumentContext['codexServiceTier'];
    const sessionModelId = session.model || session.providerConfig?.model;
    if (sessionModelId) {
      const models = await ModelRegistry.getModelsForProvider(
        session.provider as AIProviderType,
        effectiveWorkspacePath,
      );
      const selectedModel = models.find(m => m.id === sessionModelId);
      selectedModelContextWindow = selectedModel?.contextWindow;
      // The session preference can outlive a model switch or a catalog refresh.
      const tier = session.metadata?.codexServiceTier;
      if (session.provider === 'openai-codex' && selectedModel?.supportsCodexFast &&
          (tier === 'priority' || tier === 'default')) {
        codexServiceTier = tier;
      }
    }

    // Re-register tool handler with the CURRENT document context from this message
    // This ensures applyDiff targets the correct file even when switching tabs
    //   filePath: documentContext?.filePath,
    //   hasContext: !!documentContext
    // });
    const toolHandler = this.svc.createToolHandler(event.sender, documentContext, session.id, effectiveWorkspacePath);
    provider.registerToolHandler(toolHandler);

    // Listen for message:logged events and forward to renderer to trigger UI updates.
    // Skip hidden messages - they shouldn't trigger UI refreshes.
    //
    // Multi-project rail: include the session's workspacePath in the payload
    // so the renderer can route the reload to the correct workspace even
    // when the session is in a project that is not currently visible. The
    // renderer's session registry holds only the visible project's
    // sessions, so it can't always resolve the path on its own.
    const onMessageLogged = (data: { sessionId: string; direction: string; hidden?: boolean }) => {
      if (data.hidden) return;
      safeSend(event, 'ai:message-logged', { ...data, workspacePath: effectiveWorkspacePath });
    };
    // Replace this handler's previous 'message:logged' subscription only,
    // so other modules subscribing to the same provider event stay wired.
    this.installListener(provider, 'message:logged', onMessageLogged);

    // Per-session MCP health transitions (NIM-2272 / GH #1089). The provider's
    // 30s poll runs *between* turns as well as during them — mcpQuery outlives
    // leadQuery specifically so it can — so this listener has to survive turn
    // boundaries. installScopedProviderListener replaces only its own prior
    // subscription, so re-running handle() on the next turn rewires without a
    // gap. Payload is built by the same function the pull handler uses, so a
    // pushed snapshot and a pulled one are byte-identical.
    const onMcpServerStatusChanged = (data: {
      sessionId?: string;
      servers?: unknown[];
      changes?: Array<{ name: string; status: string; scope?: string; error?: string }>;
      lastCheckedAt?: number | null;
      configuredNames?: string[] | null;
      withheldNames?: string[] | null;
    }) => {
      for (const server of data?.changes ?? []) {
        if (server.status === 'failed') trackMcpServerStartFailed(session.provider, server);
      }
      const mcpSessionId = data?.sessionId || session.id;
      safeSend(event, 'ai:mcp-status:changed', {
        ...buildMcpSessionStatusSnapshot({
          sessionId: mcpSessionId,
          supported: true,
          active: true,
          statuses: (data?.servers || []) as McpSessionStatusInput[],
          configuredNames: data?.configuredNames ?? null,
          withheldNames: data?.withheldNames ?? null,
          lastCheckedAt: data?.lastCheckedAt ?? null,
        }),
        workspacePath: effectiveWorkspacePath,
      });
    };
    this.installListener(provider, 'mcpServerStatus:changed', onMcpServerStatusChanged);

    // Forward any provider-side title updates to all renderers so the session
    // list updates in real time.
    // Mirrors the broadcast that SessionNamingService does for the MCP-tool path.
    const onSessionTitleUpdated = (data: { sessionId: string; title: string }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send('session:title-updated', data);
        }
      }
    };
    this.installListener(provider, 'session:title-updated', onSessionTitleUpdated);

    // Forward provider-side metadata updates (e.g. tags/phase from the SDK's
    // out-of-band naming side-question and the default-phase fallback) to all
    // renderers AND mobile sync. Mirrors what SessionNamingService does for
    // the MCP-tool path so direct repo writes from the provider do not bypass
    // the kanban refresh and iOS push.
    const onSessionMetadataUpdated = async (data: { sessionId: string; metadata: Record<string, unknown> }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send('sessions:session-updated', data.sessionId, data.metadata);
        }
      }
      const sp = getSyncProvider();
      if (sp && (data.metadata.phase !== undefined || data.metadata.tags !== undefined)) {
        const syncMeta: Extract<SessionChange, { type: 'metadata_updated' }>['metadata'] = {};
        if (data.metadata.phase !== undefined) syncMeta.phase = data.metadata.phase as string;
        if (data.metadata.tags !== undefined) syncMeta.tags = data.metadata.tags as string[];
        try {
          const outcome = await sp.pushChange(data.sessionId, {
            type: 'metadata_updated',
            metadata: syncMeta,
          });
          warnIfUnpublished(message => logger.main.warn(message), data.sessionId, '[AIService] Failed to publish sync change', outcome);
        } catch (error) {
          logger.main.warn(`[AIService] Failed to publish sync change for session ${data.sessionId}:`, error);
        }
      }
    };
    this.installListener(provider, 'session:metadata-updated', onSessionMetadataUpdated);

    // Pending-prompt state is now opened/resolved per prompt id through
    // openPromptRegistry, which persists to ai_sessions.metadata and pushes to
    // mobile via pendingPromptPersistence. We persist locally because the
    // in-memory atom can desync from reality if a resolve event is missed
    // (renderer reload, HMR, late delivery), and the only recovery is
    // rehydrating from the DB on the next session list refresh. The prompt
    // `kind` colours the menu bar strip's dot: a tap versus thinking required.

    // Listen for ExitPlanMode confirmation requests and forward to renderer
    const onExitPlanModeConfirm = async (data: { requestId: string; sessionId: string; planSummary: string; timestamp: number }) => {
      logger.main.info('[AIService] ExitPlanMode confirmation requested:', data.requestId);
      safeSend(event, 'ai:exitPlanModeConfirm', { ...data, workspacePath: effectiveWorkspacePath });
      openPrompt(data.sessionId, data.requestId, 'decision');

      // Update session status so all windows show the pending indicator
      getSessionStateManager().updateActivity({
        sessionId: data.sessionId,
        status: 'waiting_for_input',
      }).catch((err) => {
        logger.main.error('[AIService] Failed to update session status to waiting_for_input:', err);
      });

      // Show OS notification if app is backgrounded
      const sessionTitle = await getCurrentSessionTitle(data.sessionId);
      notificationService.showBlockedNotification(
        data.sessionId,
        sessionTitle,
        'plan_approval',
        effectiveWorkspacePath
      );
    };
    this.installListener(provider, 'exitPlanMode:confirm', onExitPlanModeConfirm);

    // Listen for ExitPlanMode resolutions (approve/deny) and flip session
    // status back to 'running' so SessionStateManager emits session:streaming
    // for every subscribed window. Required for the "Continued Planning"
    // denial path in the multi-project rail: without this, state stays at
    // waiting_for_input and the AGENT panel's "Thinking…" indicator does
    // not re-appear when the SDK resumes streaming. Mirrors the
    // askUserQuestion:answered and toolPermission:resolved patterns above.
    const onExitPlanModeResolved = (data: {
      requestId: string;
      sessionId: string;
      approved: boolean;
      respondedBy?: 'desktop' | 'mobile';
      timestamp: number;
    }) => {
      logger.main.info('[AIService] ExitPlanMode resolved:', data.requestId, 'approved=', data.approved);
      resolvePrompt(data.sessionId, data.requestId);
      if (hasOpenPrompts(data.sessionId)) return;

      getSessionStateManager().updateActivity({
        sessionId: data.sessionId,
        status: 'running',
        isStreaming: true,
      }).catch((err) => {
        logger.main.error('[AIService] Failed to update session status to running after ExitPlanMode resolve:', err);
      });
    };
    this.installListener(provider, 'exitPlanMode:resolved', onExitPlanModeResolved);

    // AskUserQuestion pending/answered/cancelled lifecycle. Extracted so the
    // state transitions -- in particular the cancelled path, which must NOT
    // resurrect a stopped session -- are testable on their own. See #1549.
    const askUserQuestionListeners = createAskUserQuestionListeners({
      sendToRenderer: (channel, payload) => { safeSend(event, channel, payload); },
      openPrompt,
      resolvePrompt,
      hasOpenPrompts,
      updateSessionActivity: (update) => getSessionStateManager().updateActivity(update),
      getSessionTitle: (sessionId) => getCurrentSessionTitle(sessionId),
      showBlockedNotification: (sessionId, sessionTitle) => {
        void notificationService.showBlockedNotification(
          sessionId,
          sessionTitle,
          'question',
          effectiveWorkspacePath,
        );
      },
      workspacePath: effectiveWorkspacePath,
      logError: (message, err) => { logger.main.error(`[AIService] ${message}:`, err); },
    });
    this.installListener(provider, 'askUserQuestion:pending', askUserQuestionListeners.onPending);
    this.installListener(provider, 'askUserQuestion:answered', askUserQuestionListeners.onAnswered);
    this.installListener(provider, 'askUserQuestion:cancelled', askUserQuestionListeners.onCancelled);

    // Listen for tool permission requests and forward to renderer
    const onToolPermissionPending = async (data: { requestId: string; sessionId: string; workspacePath: string; request: any; timestamp: number; controlOnly?: boolean }) => {
      logger.main.info('[AIService] Tool permission requested:', data.requestId);
      safeSend(event, 'ai:toolPermission', data);
      openPrompt(data.sessionId, data.requestId, 'approval');

      // Update session status so all windows show the pending indicator
      if (!data.controlOnly) {
        getSessionStateManager().updateActivity({
          sessionId: data.sessionId,
          status: 'waiting_for_input',
        }).catch((err) => {
          logger.main.error('[AIService] Failed to update session status to waiting_for_input:', err);
        });
      }

      // Play permission request sound (don't block on async title lookup)
      const soundService = SoundNotificationService.getInstance();
      soundService.playPermissionSound(data.workspacePath);

      // Show OS notification if app is backgrounded
      const sessionTitle = await getCurrentSessionTitle(data.sessionId);
      notificationService.showBlockedNotification(
        data.sessionId,
        sessionTitle,
        'permission',
        data.workspacePath
      );
    };
    this.installListener(provider, 'toolPermission:pending', onToolPermissionPending);

    // Listen for tool permission resolved and forward to renderer
    const onToolPermissionResolved = (data: { requestId: string; sessionId: string; response: any; timestamp: number; controlOnly?: boolean }) => {
      logger.main.info('[AIService] Tool permission resolved:', data.requestId);
      safeSend(event, 'ai:toolPermissionResolved', { ...data, workspacePath: effectiveWorkspacePath });
      resolvePrompt(data.sessionId, data.requestId);
      // A permission response for a control-only query must not create a
      // streaming turn or keep queued prompts waiting for a completion event.
      if (data.controlOnly || hasOpenPrompts(data.sessionId)) return;

      // Update session status back to running so all windows clear the pending indicator
      getSessionStateManager().updateActivity({
        sessionId: data.sessionId,
        status: 'running',
        isStreaming: true,
      }).catch(() => {});
    };
    this.installListener(provider, 'toolPermission:resolved', onToolPermissionResolved);

    // Listen for prompt additions and forward to renderer for debug display
    const onPromptAdditions = (data: {
      sessionId: string;
      systemPromptAddition: string | null;
      userMessageAddition: string | null;
      attachments?: Array<{ type: string; filename: string; mimeType?: string; filepath?: string }>;
      timestamp: number;
    }) => {
      safeSend(event, 'ai:promptAdditions', data);
    };
    this.installListener(provider, 'promptAdditions', onPromptAdditions);

    // Listen for expired session events and clear the providerSessionId from database
    // This ensures subsequent messages start fresh even after app restart
    const onProviderSessionExpired = async (data: { sessionId: string }) => {
      logger.main.info(`[AIService] Provider session expired for ${data.sessionId}, clearing providerSessionId from database`);
      try {
        await this.svc.sessionManager.updateProviderSessionData(data.sessionId, undefined);
      } catch (error) {
        logger.main.error('[AIService] Failed to clear expired providerSessionId:', error);
      }
    };
    this.installListener(provider, 'session:providerSessionExpired', onProviderSessionExpired);

    // Listen for provider session ID received and persist immediately
    // This ensures session can be resumed even if interrupted/cancelled
    const onProviderSessionReceived = async (data: { sessionId: string; providerSessionId: string }) => {
      try {
        await this.svc.sessionManager.updateProviderSessionData(data.sessionId, data.providerSessionId);
      } catch (error) {
        logger.main.error('[AIService] Failed to persist providerSessionId:', error);
      }
    };
    this.installListener(provider, 'session:providerSessionReceived', onProviderSessionReceived);

    // Wake the lead when a teammate message or finished background task
    // arrives after its turn ended. See teammateIdleWake.ts. A lead parked on
    // an interactive prompt is blocked on the user, not idle, so its wake is
    // held until the prompt clears (#1557).
    const onTeammateMessageWhileIdle = this.createIdleWakeListener(() => effectiveWorkspacePath, {
      isBlockedOnUser: (id) => isSessionBlockedOnUser(id),
      holdForUser: (id, message, kind) => deferIdleWakeMessage(id, message, kind, idleWakeStopEpoch(id)),
    });
    this.installListener(provider, 'teammate:messageWhileIdle', onTeammateMessageWhileIdle);

    // What the listener holds is released from the constructor's
    // onSessionUnblocked subscription once the user has answered.

    // Listen for all teammates completing. When the lead finished but teammates
    // were still active, endSession was deferred. Now that all teammates are
    // done, end the session and play the completion sound.
    const onTeammatesAllCompleted = async (data: { sessionId: string }) => {
      if (!data.sessionId) return;
      // Only end the session if it's still tracked as active (lead deferred ending)
      if (stateManager.isSessionActive(data.sessionId)) {
        // Don't end the session if the lead is currently processing or about to
        // process a message. The lead's sendMessage completion will handle endSession.
        // This prevents a race where teammates:allCompleted fires while the lead's
        // resumed CLI subprocess is still spawning (can take 10+ seconds).
        const isLeadBusy = typeof (provider as any).isLeadBusy === 'function'
          && (provider as any).isLeadBusy();
        if (isLeadBusy) {
          logger.main.info(`[AIService] All teammates completed for ${data.sessionId}, but lead is busy — deferring endSession to sendMessage completion`);
          return;
        }

        logger.main.info(`[AIService] All teammates completed for session ${data.sessionId}, ending deferred session`);
        await stateManager.endSession(data.sessionId);
        // Stop file watcher - session is fully complete (teammates done)
        await this.svc.hooklessWatcher.stopForSession(data.sessionId);
        codexEditWindowRegistry.clearSession(data.sessionId);

        // Play completion sound now that the session is truly done
        const soundService = SoundNotificationService.getInstance();
        soundService.playCompletionSound(workspacePath);
      }
    };
    this.installListener(provider, 'teammates:allCompleted', onTeammatesAllCompleted);

    // Listen for a background sub-agent drain settling. When the lead finished but
    // a native (non-teammate) sub-agent was still running, endSession was deferred
    // (willResumeAfterCompletion). Once the drain settles with no continuation, end
    // the deferred session. Mirrors onTeammatesAllCompleted. See NIM-1344 / #732.
    const onSubagentsDrainSettled = async (data: { sessionId: string }) => {
      if (!data.sessionId) return;
      if (!stateManager.isSessionActive(data.sessionId)) return;
      const isLeadBusy = typeof (provider as any).isLeadBusy === 'function'
        && (provider as any).isLeadBusy();
      if (isLeadBusy) {
        logger.main.info(`[AIService] Sub-agent drain settled for ${data.sessionId}, but lead is busy — deferring endSession`);
        return;
      }
      // A queued/continuation turn may already be taking over; let it own the end.
      if (this.svc.sessionsProcessingQueue.has(data.sessionId)) return;

      logger.main.info(`[AIService] Sub-agent drain settled for session ${data.sessionId}, ending deferred session`);
      await stateManager.endSession(data.sessionId);
      await this.svc.hooklessWatcher.stopForSession(data.sessionId);
      codexEditWindowRegistry.clearSession(data.sessionId);

      const soundService = SoundNotificationService.getInstance();
      soundService.playCompletionSound(workspacePath);
    };
    this.installListener(provider, 'subagents:drainSettled', onSubagentsDrainSettled);

    // Track user @ mentions in the message
    try {
      await sessionFileTracker.trackUserMessage(
        session.id,
        effectiveWorkspacePath,
        message,
        session.messages.length // Current message index
      );
      // Notify renderer that files were tracked (if message had @ mentions)
      if (message.includes('@')) {
        safeSend(event, 'session-files:updated', session.id);
      }
    } catch (error) {
      logger.main.warn('[AIService] Failed to track user @ mentions:', error);
    }

    // Track ai_message_sent analytics event
    const slashCommandInfo = detectNimbalystSlashCommand(message, effectiveWorkspacePath);
    const contentMode = (documentContext as any)?.contentMode;
    const fileExtension = getFileExtensionForAnalytics(documentContext?.filePath);
    this.svc.analytics.sendEvent('ai_message_sent', {
      provider: session.provider,
      hasDocumentContext: !!documentContext,
      hasAttachments: !!(attachments && attachments.length > 0),
      attachmentCount: attachments?.length || 0,
      messageLength: bucketMessageLength(message.length),
      contentMode: contentMode || 'unknown',
      // Include session mode (planning/agent) when available
      ...(session.mode && { sessionMode: session.mode }),
      // Include file extension when document context is present
      ...(fileExtension && { fileExtension }),
      // Slash command tracking - only included if a Nimbalyst package command was used
      ...(slashCommandInfo && {
        usedSlashCommand: true,
        slashCommandName: slashCommandInfo.commandName,
        slashCommandPackageId: slashCommandInfo.packageId,
      }),
    });

    // Separates "opened the tutorial" from "actually used it". No-ops for every
    // other workspace.
    void captureTutorialMilestone(effectiveWorkspacePath, 'prompt_sent');

    // Mark session as running/active
    const stateManager = getSessionStateManager();
    await stateManager.startSession({
      sessionId: session.id,
      workspacePath: session.workspacePath || effectiveWorkspacePath,
    });

    // Mark session as executing for mobile sync (shows "Running" indicator)
    const syncProvider = getSyncProvider();
    if (syncProvider) {
      // First-token latency must not wait for index publication. This task catches failures internally.
      void (async () => {
        try {
          const outcome = await syncProvider.pushChange(session.id, {
            type: 'metadata_updated',
            metadata: { isExecuting: true },
          });
          warnIfUnpublished(message => logger.main.warn(message), session.id, '[AIService] Failed to publish sync change', outcome);
        } catch (error) {
          logger.main.warn(`[AIService] Failed to publish sync change for session ${session.id}:`, error);
        }
      })();
    }

    // Mirrors this turn's direct Git commands into the workspace Git journal so
    // they appear in the menu-bar indicator and the Git Output tab. Declared
    // outside the try so a stream that throws still terminalizes its entries --
    // otherwise the indicator spins until the next app restart.
    const gitActivityBridge = new GitActivityBridge(
      getGitOperationLogService(),
      session.id,
      session.provider,
    );
    // Failure is isolated but logged: losing observability must not break the
    // agent's command, and must not be silent either.
    const recordGitActivity = async (toolCall: unknown, workspacePath: string): Promise<void> => {
      const observation = bashCommandObservation(toolCall, session.provider);
      if (!observation) return;
      try {
        await gitActivityBridge.observe({ ...observation, workspacePath });
      } catch (gitActivityError) {
        logger.main.error('[AIService] Failed to record agent Git activity:', gitActivityError);
      }
    };

    // A worktree a command created is adopted when its result arrives, which can
    // be after a later call or file edit moved the session. Each call is numbered
    // so that such a result does not move it back.
    let worktreeSequence = 0;
    let worktreeSelectedAt = 0;
    const shellCallSequence = new WeakMap<object, number>();
    const selectWorktree = async (worktreePath: string, sequence: number): Promise<void> => {
      try {
        await this.svc.adoptWorktreeForSession(session, worktreePath, event);
      } finally {
        // Adoption saves the selection before it attaches the watcher, so it can
        // fail with the session already moved. One that failed earlier selected
        // nothing and must not hold back an older result.
        if (session.worktreePath === worktreePath) worktreeSelectedAt = sequence;
      }
      effectiveWorkspacePath = session.worktreePath || effectiveWorkspacePath;
      permissionsPath = session.worktreeProjectPath || permissionsPath;
    };
    // Moves the session to the existing worktree a shell command names, if any.
    const adoptWorktreeFromShellCall = async (toolCall: { name: string; arguments?: any }, sequence: number): Promise<void> => {
      const { name, args } = normalizeShellToolCall(toolCall);
      if (name !== 'Bash' || typeof args?.command !== 'string') return;
      const inferredWorktreePath = this.svc.inferWorktreePathFromCommand(args.command, workspacePath);
      if (inferredWorktreePath) await selectWorktree(inferredWorktreePath, sequence);
    };

    // The turn is in flight from here. The tray's ambient surfaces call a
    // running session "not responding" after a silence, and a turn sitting
    // inside one long tool call emits nothing they can hear -- so the tick, not
    // the chunk stream, is what tells them it is still working. Stopped in the
    // `finally` below, for the same reason the git activity journal is.
    const stopTurnLiveness = startTurnLivenessTicker({
      sessionId: session.id,
      markAlive: (sessionId) => stateManager.markTurnAlive(sessionId),
    });

    let inboxTurn: ReturnType<typeof sessionInbox.current>;
    let questionTurn: ReturnType<typeof codexQuestionTurns.current>;
    const setup = beginTurnSetup(session.id, { submissionId: (documentContext as any)?.submissionId });
    // Stopped between recording the message and here: the next setup stage
    // throws TurnSetupCancelledError, as for a Stop during setup (#1744).
    if (stoppedSinceQueued()) cancelTurnSetup(session.id);
    // Counted in turnsBeforeComplete until `complete` (or the finally) ends it.
    let turnCountedBeforeComplete = false;
    const endTurnBeforeComplete = (): void => {
      if (!turnCountedBeforeComplete) return;
      turnCountedBeforeComplete = false;
      const left = (this.turnsBeforeComplete.get(session.id) ?? 1) - 1;
      if (left > 0) this.turnsBeforeComplete.set(session.id, left);
      else this.turnsBeforeComplete.delete(session.id);
    };
    const apiRetryTracker = new ApiRetryTracker();
    try {
      this.turnsInFlight.set(session.id, (this.turnsInFlight.get(session.id) ?? 0) + 1);
      this.turnsBeforeComplete.set(session.id, (this.turnsBeforeComplete.get(session.id) ?? 0) + 1);
      turnCountedBeforeComplete = true;
      this.consumeWakeReservation(session.id);
      inboxTurn = ['claude-code', 'openai-codex'].includes(session.provider)
        ? await setup.stage('inbox', () => sessionInbox.begin(session.id, session.workspacePath ?? workspacePath)) : undefined;
      questionTurn = session.provider === 'openai-codex' ? codexQuestionTurns.begin(session.id) : undefined;
      await setup.stage('supersede-questions', () => supersedeOpenQuestions({ sessionId: session.id, provider: session.provider, context: documentContext }));
      let fullResponse = '';
      let lastTextSection = '';  // Track text after the last tool call (for notifications)
      let prevTextSection = '';  // Previous non-empty text section (fallback if last section is empty)
      const toolCalls: any[] = [];
      const edits: any[] = [];  // Track edits for the assistant message
      let hasStreamingContent = false;  // Track if we used streamContent tool
      let hadError = false;  // Track if an error occurred during the stream
      let providerError: string | undefined;
      let providerCrashed = false;  // The agent subprocess died from a native fault (#1361)
      let sawCompleteChunk = false;  // A terminal 'complete' chunk arrived
      let endedSessionAtComplete = false;  // This turn called endSession; a later 'running' is a new turn
      let settledOnErrorChunk = false;  // The error branch already ended the session
      let firstChunkTime: number | undefined;
      let chunkCount = 0;
      let textChunks = 0;
      let toolCallCount = 0;
      const processedBashCommandItemIds = new Set<string>();
      const bashCommandOccurrences = new Map<string, number>();
      const pendingBashCommands = new Map<string, string>();

      // Get existing messages from session for context
      const sessionMessages = session.messages || [];

      const streamStartTime = Date.now();

      // Send performance metrics to renderer
      safeSend(event, 'ai:performanceMetrics', {
        phase: 'start',
        provider: session.provider,
        model: session.model || 'default',
        messageLength: message.length,
        contextMessages: sessionMessages.length
      });

      // Stream the response
      const isClaudeCode = session.provider === 'claude-code';
      const logPrefix = isClaudeCode ? '[CLAUDE-CODE-SERVICE]' : '[AIService]';

      if (isClaudeCode) {
        // Refresh provider config every turn so auth/key changes in settings apply immediately.
        const refreshedConfig = await setup.stage('runtime-config', () => this.svc.buildClaudeCodeRuntimeConfig(session, effectiveWorkspacePath));
        await setup.stage('initialize', () => provider.initialize(refreshedConfig));

        //   messageLength: message.length,
        //   hasContext: !!documentContext,
        //   sessionId: session.id,
        //   sessionMessages: sessionMessages.length,
        //   workspacePath
        // }, null, 2));

        // Session naming is now handled automatically via MCP URL parameters
        // No need to configure per-session context
      } else {
        // Refresh credentials every turn for all providers so key changes in settings apply immediately.
        const freshApiKey = this.svc.getApiKeyForProvider(session.provider, effectiveWorkspacePath);
        const turnEffortLevel = resolveSessionEffortLevel((session.metadata as any)?.effortLevel, session.model || session.providerConfig?.model, getDefaultEffortLevelForModel(session.model || session.providerConfig?.model, session.provider));
        const turnConfig: any = {
          apiKey: freshApiKey,
          maxTokens: (session.providerConfig as any)?.maxTokens,
          temperature: (session.providerConfig as any)?.temperature,
          ...(turnEffortLevel && { effortLevel: turnEffortLevel }),
        };
        const fullTurnModel = session.model || session.providerConfig?.model;
        if (fullTurnModel) {
          const modelForProvider = extractModelForProvider(fullTurnModel, session.provider as AIProviderType);
          if (modelForProvider !== null) {
            turnConfig.model = modelForProvider;
          }
        }
        // OpenCode session role. This is the last initialize() before the turn
        // and OpenCode's initialize() replaces the whole config, so the role has
        // to be re-supplied here or it is erased exactly the way the model was
        // in #730.
        const turnAgentRole = resolveOpenCodeAgentRole(session);
        if (turnAgentRole) {
          turnConfig.agentRole = turnAgentRole;
        }
        await setup.stage('initialize', () => provider.initialize(turnConfig));
      }

      // Attach @ mentioned files for non-agent providers
      const { enhancedMessage, attachedFiles } = await setup.stage('mentions', () => attachMentionedFiles(message, workspacePath, provider));
      const messageToSend = enhancedMessage;

      if (attachedFiles.length > 0) {
        logger.main.info(`[AIService] Attached ${attachedFiles.length} files via @ mentions`, {
          files: attachedFiles.map(f => ({ path: f.path, size: f.size }))
        });
      }

      // Prepare document context using the service (handles transition detection, diff computation, etc.)
      const rawContext: RawDocumentContext | undefined = documentContext ? {
        filePath: documentContext.filePath,
        fileType: documentContext.fileType,
        content: documentContext.content || '',
        cursorPosition: documentContext.cursorPosition,
        selection: documentContext.selection,
        textSelection: documentContext.textSelection,
        textSelectionTimestamp: documentContext.textSelectionTimestamp,
        mockupSelection: (documentContext as any).mockupSelection,
        mockupDrawing: (documentContext as any).mockupDrawing,
        editorContextItems: (documentContext as any).editorContextItems,
      } : undefined;

      const { documentContext: preparedContext, userMessageAdditions } = this.svc.documentContextService.prepareContext(
        rawContext,
        session.id,
        session.provider as AIProviderType,
        undefined, // No mode transition for now - will be added when integrating with SessionTranscript
        { wikiSkillAvailable: isWikiSkillAvailable() }
      );

      // Merge prepared document context with session metadata
      const effectiveMode = documentContext?.mode ?? session.mode;

      const contextWithSession: DocumentContext = {
        ...(codexServiceTier && { codexServiceTier }),
        agentToolScope: session.metadata?.toolScope === 'read' || session.metadata?.toolScope === 'write' ? session.metadata.toolScope : undefined,
        // Document fields from prepared context
        filePath: preparedContext.filePath,
        fileType: preparedContext.fileType,
        content: preparedContext.content,  // Omitted when transition is 'none' (content unchanged)
        documentDiff: preparedContext.documentDiff,
        documentTransition: preparedContext.documentTransition,
        previousFilePath: preparedContext.previousFilePath,

        // Selection fields
        textSelection: preparedContext.textSelection,

        // Legacy fields (keep for backward compatibility)
        selection: documentContext?.selection,
        textSelectionTimestamp: documentContext?.textSelectionTimestamp,
        cursorPosition: documentContext?.cursorPosition,

        // Session metadata
        sessionType: documentContext?.sessionType ?? session.sessionType,
        // Whether the session already has a caller-assigned name (e.g. a
        // spawn_session child titled by its parent). claude-code reads this only
        // on its FIRST turn to decide whether to self-name in-band; it then
        // freezes that decision so the appended system prompt stays cache-stable
        // (see ClaudeCodeProvider.buildSystemPrompt). This is the raw, mutable
        // flag — it flips true once any session self-names — so downstream must
        // not gate per-turn behavior on it.
        hasBeenNamed: session.hasBeenNamed,
        mode: effectiveMode,
        permissionsPath,  // For worktree sessions, this is the parent project path
        mcpConfigWorkspacePath: session.worktreeProjectPath || effectiveWorkspacePath,  // Use parent project for MCP config lookup
        attachments,

        // Worktree context
        worktreeId: session.worktreeId,
        worktreePath: session.worktreePath,
        worktreeProjectPath: session.worktreeProjectPath,

        // Branch tracking for session forking
        branchedFromSessionId: session.branchedFromSessionId,
        branchedFromProviderSessionId: session.branchedFromProviderSessionId,
        branchPointMessageId: session.branchPointMessageId,

        // Pre-built prompts from DocumentContextService (for user message additions)
        documentContextPrompt: userMessageAdditions.documentContextPrompt,
        editingInstructions: userMessageAdditions.editingInstructions,

        // Origin of this message (e.g. 'wakeup_resume' for ScheduleWakeup-triggered prompts).
        // The transcript parser uses this to render wakeup resumes as a system marker
        // instead of a user-lane message.
        promptOrigin: documentContext?.promptOrigin,

        // Queued orchestration paths provide their own provenance. A direct
        // ai:sendMessage call is a human composer submission. Older queued
        // rows intentionally remain unclassified rather than being guessed.
        promptProvenance: documentContext?.promptProvenance ?? (
          queuedPromptId
            ? undefined
            : { actor: 'human', origin: 'composer' }
        ),
      };

      // Update MCP document state for Claude Code provider so it knows which tools to show
      // Always update with workspacePath, even if no file is open, so global-scoped tools are available
      if (isClaudeCode && effectiveWorkspacePath) {
        const { updateDocumentState, registerWorkspaceWindow } = await import('../../mcp/httpServer');
        updateDocumentState({
          filePath: contextWithSession?.filePath,
          workspacePath: effectiveWorkspacePath,
          fileType: contextWithSession?.fileType
        }, session.id);

        // Also register the workspace->window mapping so MCP tools can route to the correct window
        const { BrowserWindow } = await import('electron');
        const window = BrowserWindow.fromWebContents(event.sender);
        if (window) {
          registerWorkspaceWindow(effectiveWorkspacePath, window.id);
        }
      }

      const workspaceFileAttributionMode = resolveWorkspaceFileAttributionMode(session.provider, provider);

      // Start file snapshot cache + watcher for providers that need listener
      // attribution. App-server Codex registers a disabled policy instead and
      // relies solely on its authoritative fileChange items.
      if (isAgentProvider(session.provider)
        && effectiveWorkspacePath
      ) {
        try {
          await setup.stage('file-watcher', () => this.svc.hooklessWatcher.ensureForSession(session.id, effectiveWorkspacePath, {
            attributionMode: workspaceFileAttributionMode,
          }));
        } catch (watcherError) {
          if (watcherError instanceof TurnSetupCancelledError) throw watcherError;
          logger.main.error('[AIService] Failed to start Codex file cache:', watcherError);
        }
      }

      if (session.provider === 'openai-codex' && effectiveWorkspacePath) {
        try {
          await setup.stage('codex-exports', () => getAgentWorkflowService(effectiveWorkspacePath).ensureCodexExports());
        } catch (workflowError) {
          if (workflowError instanceof TurnSetupCancelledError) throw workflowError;
          logger.main.error('[AIService] Failed to sync Codex workflow exports:', workflowError);
        }
      }

      // Gemini loads no workspace or extension workflows itself. An explicit
      // leading `/name` that one of them backs is expanded here and carried on
      // the context; the provider sends the expansion to the model (unless agy
      // services `/name` natively) and keeps the typed text in the transcript.
      if (session.provider === 'antigravity-gemini-agent' && effectiveWorkspacePath) {
        try {
          const invocation = await setup.stage('gemini-workflow', () =>
            getAgentWorkflowService(effectiveWorkspacePath).resolveExplicitInvocation(messageToSend, session.provider));
          if (invocation) contextWithSession.workflowInvocation = invocation;
        } catch (workflowError) {
          if (workflowError instanceof TurnSetupCancelledError) throw workflowError;
          logger.main.error('[AIService] Failed to resolve Gemini workflow invocation:', workflowError);
        }
      }

      const { isToolLoopSession, toolLoopTools, toolLoopSystemPrompt } = resolveToolLoopTurnConfig(session, effectiveWorkspacePath);

      setup.finish();
      // Awaited so it can never cancel the resume this same turn schedules on its own limit error.
      await cancelUsageLimitResume(session.id).catch(error => logger.main.error('[AIService] Failed to cancel usage-limit resume:', error));
      // #1744: the guarantee that nothing starts after a Stop. Synchronous and
      // immediately before the provider call, with no await in between, so
      // every await above is covered, including ones added later. The earlier
      // checks only save work. A provider may create a fresh abort controller
      // when the call starts, so an abort that came earlier would not stop it.
      const stoppedBeforeSend = queuedStopGeneration !== undefined
        ? stoppedSinceQueued()
        : sessionStopGeneration(session.id) !== stopGenerationAtSend;
      if (stoppedBeforeSend) throw new TurnSetupCancelledError();
      for await (const chunk of provider.sendMessage(messageToSend, contextWithSession, session.id, sessionMessages, effectiveWorkspacePath, attachments, toolLoopTools, toolLoopSystemPrompt)) {
        if (!chunk) continue;
        chunkCount++;

        if (!firstChunkTime) {
          firstChunkTime = Date.now();
          perfLog.timeToFirstChunk = firstChunkTime - startTime;

          // Send first chunk metrics
          safeSend(event, 'ai:performanceMetrics', {
            phase: 'firstChunk',
            timeToFirstChunk: perfLog.timeToFirstChunk
          });
        }
        // #1911: show an API retry in the waiting indicator until the next chunk.
        if (chunk.type === 'api_retry') {
          if (chunk.apiRetry) {
            safeSend(event, 'ai:apiRetry', { sessionId: session.id, retry: apiRetryTracker.onRetry(chunk.apiRetry, Date.now()) });
          }
        } else if (apiRetryTracker.onOtherChunk() === null) {
          safeSend(event, 'ai:apiRetry', { sessionId: session.id, retry: null });
        }
        switch (chunk.type) {
          case 'prompt_suggestion': {
            // Ephemeral next-prompt prediction: straight to the renderer, never stored or synced.
            if (chunk.suggestion) safeSend(event, 'ai:promptSuggestion', { sessionId: session.id, suggestion: chunk.suggestion });
            break;
          }
          case 'context_usage': {
            // Mid-turn context-fill snapshot (NIM-868). Updates ONLY
            // currentContext so the indicator refreshes per assistant step
            // during a long agentic turn. Must not touch cumulative
            // input/output counters -- those settle on the 'complete' chunk.
            const partialContextFill: number | undefined = chunk.contextFillTokens;
            const partialContextWindow = selectedModelContextWindow || session.tokenUsage?.contextWindow;
            if (partialContextFill !== undefined && partialContextWindow) {
              const currentUsage = session.tokenUsage ?? {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
              };
              const updatedUsage: NonNullable<SessionData['tokenUsage']> = {
                ...currentUsage,
                contextWindow: partialContextWindow,
                currentContext: { tokens: partialContextFill, contextWindow: partialContextWindow },
              };

              await this.svc.sessionManager.updateSessionTokenUsage(session.id, updatedUsage);
              safeSend(event, 'ai:tokenUsageUpdated', {
                sessionId: session.id,
                tokenUsage: updatedUsage,
              });

              // Push live context usage to mobile sync
              const syncProvider = getSyncProvider();
              if (syncProvider) {
                // Streaming chunks must not wait for publication; the helper catches its own failures.
                void publishContextUsage(syncProvider, session.id, { tokens: partialContextFill, contextWindow: partialContextWindow });
              }

              session.tokenUsage = updatedUsage;
            }
            break;
          }

          case 'text':
            textChunks++;
            const chunkContent = chunk.content || '';
            fullResponse += chunkContent;
            lastTextSection += chunkContent;  // Accumulate for notification (reset on tool calls)

            // Update activity to indicate streaming
            if (textChunks === 1) {
              await stateManager.updateActivity({
                sessionId: session.id,
                isStreaming: true
              });
            }
            // if (isClaudeCode && textChunks <= 5) {
            // }
            // Send ACCUMULATED response to renderer (not just the chunk)
            safeSend(event, 'ai:streamResponse', {
              sessionId: session.id,
              partial: fullResponse,  // Send the full accumulated text
              isComplete: false
            });
            break;

          case 'pre_edit_snapshot':
            // OpenAICodexProvider yields this on the first `item.started`
            // observation of a `file_change` -- BEFORE Codex applies the
            // patch on disk. The chunk carries each affected path's true
            // pre-edit content, read from disk at the right moment. We
            // write it as a local-history pre-edit tag so the diff
            // renderer always has a real baseline (gitignored files,
            // never-cached files, post-boot-created files all included).
            // This replaces the watcher/cache/recoverBaseline fallback
            // that previously ran at item.completed and produced
            // empty-baseline diffs for any path the cache hadn't seen.
            if (chunk.preEditSnapshot) {
              const { toolUseId, entries, authoritative } = chunk.preEditSnapshot;

              // Worktree adoption: any change path may live under a
              // worktree the session hasn't adopted yet. Adopt before
              // writing tags so they land in the correct workspace
              // history.
              for (const entry of entries) {
                if (!entry?.path) continue;
                const absPath = path.isAbsolute(entry.path)
                  ? path.normalize(entry.path)
                  : path.resolve(effectiveWorkspacePath, entry.path);
                const inferredWorktreePath = this.svc.inferWorktreePathFromFilePath(workspacePath, absPath);
                if (inferredWorktreePath) {
                  await selectWorktree(inferredWorktreePath, ++worktreeSequence);
                  break;
                }
              }

              // Baseline source policy (per-transport):
              // - SDK transport (authoritative === undefined/false): the
              //   provider's disk-read at item.started races with Codex's
              //   apply_patch, so for 'update' kinds we prefer
              //   FileSnapshotCache (session-start snapshot, guaranteed
              //   pre-edit). For 'add', the provider already forces empty.
              // - App-server transport (authoritative === true): the
              //   provider reverse-applies the codex diff against post-apply
              //   disk content to recover pre-edit deterministically. That
              //   content is authoritative; the cache lookup must NOT
              //   override it (on fresh gitignored sessions chokidar may
              //   only have observed the post-edit write, which would
              //   clobber correct content with the post-edit body -- the
              //   all-green diff regression the migration was built to fix).
              const watcherEntryForBaseline = authoritative
                ? null
                : this.svc.hooklessWatcher.getEntry(session.id);
              for (const entry of entries) {
                if (!entry?.path) continue;
                const absPath = path.isAbsolute(entry.path)
                  ? path.normalize(entry.path)
                  : path.resolve(effectiveWorkspacePath, entry.path);
                addGitignoreBypass(effectiveWorkspacePath, absPath);
                const tagId = `ai-edit-pending-${session.id}-${toolUseId}`;

                let baselineContent: string = entry.content ?? '';
                const isAddKind = entry.kind === 'add' || entry.kind === 'create' || entry.kind === 'new';
                if (!authoritative && !isAddKind && watcherEntryForBaseline) {
                  try {
                    const cached = await watcherEntryForBaseline.cache.getBeforeState(absPath);
                    if (typeof cached === 'string') {
                      baselineContent = cached;
                    }
                  } catch {
                    // Cache miss / cache error -- fall through to disk-read content.
                  }
                }

                try {
                  // replaceSpeculative: this is the authoritative
                  // pre-edit baseline source for Codex `file_change` --
                  // FileSnapshotCache is the primary source (captured at
                  // session start, guaranteed pre-edit) with disk read as
                  // fallback. Override any tag the bash-watcher /
                  // workspace-watcher paths may have written speculatively
                  // earlier this turn (their attribution can mis-score a
                  // recent `sed` command higher than the still-being-stored
                  // file_change in the same chokidar tick).
                  await historyManager.createTag(
                    effectiveWorkspacePath,
                    absPath,
                    tagId,
                    baselineContent,
                    session.id,
                    toolUseId,
                    { replaceSpeculative: true },
                  );
                  await sessionFileTracker.trackToolExecution(
                    session.id,
                    effectiveWorkspacePath,
                    'file_change',
                    { changes: [{ path: absPath, kind: entry.kind ?? 'update' }] },
                    undefined,
                    toolUseId,
                    null,
                  );
                } catch (preEditError) {
                  const errorStr = String(preEditError);
                  if (
                    !errorStr.includes('unique') &&
                    !errorStr.includes('UNIQUE') &&
                    !errorStr.includes('duplicate')
                  ) {
                    logger.ai.error(
                      '[AIService] pre_edit_snapshot tag write failed',
                      preEditError,
                    );
                  }
                }
              }
            }
            break;

          case 'post_edit_snapshot':
            // OpenAICodexProvider yields this on `item.completed` for a
            // `file_change` -- AFTER Codex has applied the patch on disk. The
            // chunk carries each affected path's post-edit content. We write
            // it as an `ai-edit` history snapshot tagged with the session ID
            // so session-aware diffs can render pre-edit -> post-edit even
            // after the user later modifies the file (current-disk
            // comparison would otherwise conflate AI and user changes).
            // This is the codex analogue of Claude's
            // AgentToolHooks.createTurnEndSnapshots, which the codex
            // pipeline doesn't go through.
            if (chunk.postEditSnapshot) {
              const { toolUseId, entries } = chunk.postEditSnapshot;
              for (const entry of entries) {
                if (!entry?.path) continue;
                const absPath = path.isAbsolute(entry.path)
                  ? path.normalize(entry.path)
                  : path.resolve(effectiveWorkspacePath, entry.path);
                try {
                  await historyManager.createSnapshot(
                    absPath,
                    entry.content,
                    'ai-edit',
                    `AI edit (session: ${session.id})`,
                    { sessionId: session.id, toolUseId },
                  );
                } catch (postEditError) {
                  logger.ai.error(
                    '[AIService] post_edit_snapshot ai-edit write failed',
                    postEditError,
                  );
                }
              }
            }
            break;

          case 'tool_call':
            if (chunk.toolCall) {
              await codexQuestionTurns.observe(questionTurn, chunk.toolCall);
              toolCallCount++;
              toolCalls.push(chunk.toolCall);

              // The agent announced this call and the turn ended without it
              // ever settling (CodexAppServerProtocol.sweepOrphanedMcpCalls).
              // The agent believes it is still pending and will not retry, so
              // an update_session_meta dropped this way would silently lose the
              // name/tags/phase it asked for. Re-apply it here.
              if ((chunk.toolCall as { orphaned?: boolean }).orphaned) {
                void repairOrphanedSessionMetaCall(chunk.toolCall, session.id);
              }
              if (lastTextSection.trim()) prevTextSection = lastTextSection.trim();
              lastTextSection = '';  // Reset so notification shows text after last tool call
              console.groupEnd();

              // Track file interactions for all tool calls
              // Also attach file watchers for edited files to detect subsequent changes
              // Note: Codex command_execution events have arguments=undefined (command is in name),
              // so we cannot guard on chunk.toolCall.arguments being truthy.
              if (effectiveWorkspacePath) {
                try {
                  // Get window from event sender to enable file watcher attachment
                  const window = BrowserWindow.fromWebContents(event.sender);

                  // Normalized so the tracker's existing shell-command file
                  // extraction logic applies to every provider's shell calls.
                  const { name: trackToolName, args: trackArgs } = normalizeShellToolCall(chunk.toolCall);

                  const sequence = ++worktreeSequence;
                  shellCallSequence.set(chunk.toolCall, sequence);
                  await adoptWorktreeFromShellCall(chunk.toolCall, sequence);

                  // Codex reuses raw item IDs (e.g. `item_0`) across turns, so we
                  // never persist them as toolUseId directly. The provider stamps
                  // a stable synthetic edit-group ID on the chunk via toolUseId
                  // (`nimtc|<encoded>|<ts>|<idx>`), matching what CodexRawParser
                  // mints on later reparse. Use that for ALL Codex tool calls --
                  // not just `file_change` -- so file edits caused by other
                  // write-capable tools attribute to the same edit group.
                  const chunkSyntheticToolUseId =
                    typeof (chunk.toolCall as any)?.toolUseId === 'string'
                      ? ((chunk.toolCall as any).toolUseId as string)
                      : undefined;
                  const isCodexProvider = session.provider === 'openai-codex';
                  const providerToolUseId = isCodexProvider
                    ? chunkSyntheticToolUseId
                    : (chunkSyntheticToolUseId ?? (typeof chunk.toolCall.id === 'string' ? chunk.toolCall.id : undefined));
                  const toolUseId = providerToolUseId;

                  // Open / close a Codex edit attribution window for write-capable
                  // tool calls on listener-backed transports. Watcher events that fire while a window is open
                  // (or within a short post-close grace period) attribute to the
                  // canonical synthetic edit-group ID instead of falling back to
                  // ToolCallMatcher's fuzzy time heuristics. We deliberately
                  // exclude command_execution per the Phase 2 scope decision.
                  const listenerAttributionDisabled = workspaceFileAttributionMode === 'disabled';
                  if (isCodexProvider && !listenerAttributionDisabled && chunkSyntheticToolUseId && shouldOpenCodexEditWindow(chunk.toolCall.name)) {
                    let codexTargetFilePath: string | null = null;
                    const argsRecord = chunk.toolCall.arguments as Record<string, unknown> | undefined;
                    if (argsRecord) {
                      if (typeof argsRecord.file_path === 'string') codexTargetFilePath = argsRecord.file_path;
                      else if (typeof argsRecord.filePath === 'string') codexTargetFilePath = argsRecord.filePath;
                      else if (typeof argsRecord.targetFilePath === 'string') codexTargetFilePath = argsRecord.targetFilePath;
                      else if (typeof argsRecord.path === 'string') codexTargetFilePath = argsRecord.path;
                    }
                    codexEditWindowRegistry.open({
                      sessionId: session.id,
                      editGroupId: chunkSyntheticToolUseId,
                      toolName: chunk.toolCall.name,
                      workspacePath: effectiveWorkspacePath,
                      targetFilePath: codexTargetFilePath,
                    });
                    // A tool_call carrying a result is terminal -- close the
                    // window so attribution stops claiming new watcher events
                    // after the post-close grace period elapses.
                    const hasResult = chunk.toolCall.result !== undefined && chunk.toolCall.result !== null;
                    if (hasResult) {
                      const resultObj = chunk.toolCall.result as Record<string, unknown> | string | undefined;
                      const looksError = typeof resultObj === 'object' && resultObj !== null
                        && (('success' in resultObj && (resultObj as Record<string, unknown>).success === false)
                          || 'error' in resultObj);
                      codexEditWindowRegistry.close(
                        chunkSyntheticToolUseId,
                        looksError ? 'error' : 'completed',
                      );
                    }
                  }

                  // Recorded after worktree adoption above so the entry attaches
                  // to the repository the command actually targeted.
                  await recordGitActivity(chunk.toolCall, effectiveWorkspacePath);

                  await sessionFileTracker.trackToolExecution(
                    session.id,
                    effectiveWorkspacePath,
                    trackToolName,
                    trackArgs,
                    chunk.toolCall.result,
                    toolUseId,
                    window  // Pass window to enable file watcher attachment for edited files
                  );

                  // Create pre-edit tags for providers whose file-editing tools
                  // are announced before the write lands. OpenCode emits
                  // tool_call with status='running' BEFORE the file is
                  // modified, so we can snapshot the current disk content as
                  // the before-state; Codex ACP emits the same shape via
                  // writeTextFile pre-edit hooks plus session/tool_call events.
                  // Tool vocabularies are per-provider (see
                  // PROVIDER_EDIT_TOOL_NAMES) so they cannot cross-talk.
                  const isProviderEdit = isProviderEditTool(session.provider, trackToolName);
                  const isCodexAcpEdit = isProviderEdit && session.provider === 'openai-codex-acp';
                  if (isProviderEdit) {
                    const editFilePath = extractFilePath(trackArgs);
                    const watcherEntry = this.svc.hooklessWatcher.getEntry(session.id);
                    // Only create the pre-edit tag for paths inside the workspace —
                    // OpenCode occasionally hands back paths the model invented outside
                    // the workspace (e.g. `/foo.txt`), and the diff workflow only needs
                    // to track edits to files we're actually watching.
                    const isInWorkspace = editFilePath
                      ? path.resolve(editFilePath).startsWith(path.resolve(effectiveWorkspacePath) + path.sep)
                      : false;
                    if (editFilePath && watcherEntry && isInWorkspace) {
                      try {
                        // Codex ApplyPatch is unique: by the time the ACP tool_call event
                        // arrives, Codex has already written the file. So both the
                        // FileSnapshotCache and disk read return the *post*-write content,
                        // not the baseline. For type:'add' (new file) we know the baseline
                        // is empty by definition -- force it so the diff renders correctly.
                        // (For type:'update' the true baseline would require reverse-applying
                        // the unified_diff; not handled here yet.)
                        const codexApplyPatchType = isCodexAcpEdit && trackToolName === 'ApplyPatch'
                          ? extractApplyPatchEntryType(trackArgs, editFilePath)
                          : null;

                        let beforeContent: string;
                        if (codexApplyPatchType === 'add') {
                          beforeContent = '';
                        } else {
                          let cached = await watcherEntry.cache.getBeforeState(editFilePath);
                          if (cached === null) {
                            // File not in cache -- read from disk (file hasn't been modified yet
                            // because OpenCode sends running state before executing the tool)
                            cached = await readFileContentOrNull(editFilePath) ?? '';
                          }
                          beforeContent = cached;
                        }
                        const editToolUseId = toolUseId || `${session.provider}-edit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                        const tagId = `ai-edit-pending-${session.id}-${editToolUseId}`;
                        // OpenCode / Codex-ACP edit tools fire on the
                        // `running` status of the actual write tool, so
                        // this is the authoritative pre-edit moment for
                        // their attribution -- override any speculative
                        // bash-watcher tag written earlier this turn.
                        await historyManager.createTag(
                          effectiveWorkspacePath,
                          editFilePath,
                          tagId,
                          beforeContent,
                          session.id,
                          editToolUseId,
                          { replaceSpeculative: true },
                        );
                      } catch (preEditError) {
                        const errorStr = String(preEditError);
                        if (!errorStr.includes('unique') && !errorStr.includes('UNIQUE') && !errorStr.includes('duplicate')) {
                          logger.ai.error(`[AIService] Failed to create pre-edit tag for ${session.provider} edit:`, preEditError);
                        }
                      }
                    }
                  }

                  // Fallback for Bash edits in ignored/unwatched paths.
                  // Codex emits both item.started and item.completed for command_execution;
                  // run fallback on the second occurrence (usually completed) so we diff
                  // against post-command file content.
                  if (!listenerAttributionDisabled && trackToolName === 'Bash' && typeof trackArgs?.command === 'string') {
                    const commandItemId = typeof chunk.toolCall.id === 'string'
                      ? chunk.toolCall.id
                      : `${trackArgs.command.slice(0, 200)}:${toolCallCount}`;
                    const seenCount = (bashCommandOccurrences.get(commandItemId) ?? 0) + 1;
                    bashCommandOccurrences.set(commandItemId, seenCount);
                    pendingBashCommands.set(commandItemId, trackArgs.command);

                    // First observation == item.started: capture each
                    // referenced file's current disk content into the cache
                    // BEFORE the bash command runs. This is the only
                    // deterministic moment to record a true pre-edit baseline
                    // for command_execution. Without it, item.completed below
                    // would compare post-command disk content against a
                    // tier-2 git-`startSha` baseline, falsely attributing
                    // read-only commands (`sed -n`, `cat`, `nl`) on
                    // working-tree-modified files as edits.
                    if (seenCount === 1) {
                      try {
                        await this.svc.hooklessWatcher.captureBashPreEditSnapshots(
                          session.id,
                          workspacePath,
                          trackArgs.command,
                        );
                      } catch (snapshotError) {
                        logger.ai.warn('[AIService] Failed to seed bash pre-edit snapshots:', snapshotError);
                      }
                    }

                    if (seenCount >= 2 && !processedBashCommandItemIds.has(commandItemId)) {
                      const tracked = await this.svc.hooklessWatcher.trackBashEditsFromCommand(
                        session,
                        workspacePath,
                        trackArgs.command,
                        commandItemId
                      );
                      if (tracked) {
                        processedBashCommandItemIds.add(commandItemId);
                      }
                    }
                  }

                  // Notify renderer that files were tracked
                  safeSend(event, 'session-files:updated', session.id);

                  // Schedule debounced tool call matching so file edits are linked
                  // to tool calls promptly during the session, not just at the end.
                  const existingTimer = this.svc.matchDebounceTimers.get(session.id);
                  if (existingTimer) clearTimeout(existingTimer);
                  this.svc.matchDebounceTimers.set(session.id, setTimeout(() => {
                    this.svc.matchDebounceTimers.delete(session.id);
                    toolCallMatcher.matchSession(session.id).then(count => {
                      if (count > 0) {
                        safeSend(event, 'session-files:updated', session.id);
                      }
                    }).catch(() => {
                      // Non-critical - end-of-session matching will retry
                    });
                  }, 1000));
                } catch (trackError) {
                  console.error('[AIService] Failed to track tool call:', trackError);
                }
              }

              const toolName = chunk.toolCall.name;
              const toolArgs = chunk.toolCall.arguments as Record<string, unknown> | undefined;
              const replacementCount = Array.isArray((toolArgs as any)?.replacements)
                ? (toolArgs as any).replacements.length
                : undefined;
              // logger.ai.info('[AIService] Tool call received', {
              //   name: toolName,
              //   replacements: replacementCount,
              //   argKeys: toolArgs ? Object.keys(toolArgs) : []
              // });

              if (toolName === 'applyDiff' && (replacementCount === undefined || replacementCount === 0)) {
                const rawArgs = toolArgs ? JSON.stringify(toolArgs) : 'null';
                logger.ai.warn('[AIService] applyDiff payload missing replacements', previewForLog(rawArgs));
              }

              // file_change handling moved to the `pre_edit_snapshot` chunk
              // (yielded by OpenAICodexProvider on item.started, before Codex
              // applies the patch). That handler does worktree adoption,
              // gitignore bypass, history-tag creation, and session_files
              // tracking with the real pre-edit baseline -- no watcher,
              // no cache, no recoverBaseline fallback. By the time this
              // tool_call arrives at item.completed, the diff record is
              // already correctly populated.

              // Agent providers (claude-code, codex, opencode) render tool calls
              // through the canonical transcript pipeline. The legacy addMessage +
              // streamResponse toolCalls path below is only for chat providers
              // (claude, openai, lmstudio) that don't have canonical transcripts.
              // Running both paths creates duplicate tool call entries.
              if (!isAgentProvider(session.provider)) {
                // Save tool call as a separate message in the session
                const toolResult = chunk.toolCall.result as any;
                const isFailedResult = toolResult?.success === false;

                if (!isFailedResult) {
                  const toolMessage: Message = {
                    role: 'tool',
                    content: '',  // Tool messages don't have text content
                    timestamp: Date.now(),
                    toolCall: {
                      ...chunk.toolCall,
                      arguments: chunk.toolCall.arguments as Record<string, unknown> | undefined,
                      result: chunk.toolCall.result as string | ToolResult | undefined
                    },
                    ...(toolResult !== undefined ? { errorMessage: toolResult?.error, isError: toolResult?.success === false } : {})
                  };
                  await this.svc.sessionManager.addMessage(toolMessage, session.id);
                }

                // Send tool call to renderer
                // For applyDiff (including MCP variants), include it as BOTH an edit AND a toolCall
                if (toolName === 'applyDiff' || toolName?.endsWith('__applyDiff')) {
                  // Create pre-edit tag BEFORE applying diff (for non-agentic providers)
                  // This enables diff visualization and persistence across app restarts
                  if (documentContext?.filePath) {
                    const toolUseId = chunk.toolCall.id || `diff-${Date.now()}`;
                    await tagFileBeforeEdit(effectiveWorkspacePath, documentContext.filePath, session.id, toolUseId);
                  }

                  const edit = {
                    type: 'diff',
                    replacements: (chunk.toolCall.arguments as any)?.replacements,
                    // MCP edits are applied automatically by the MCP server
                    applied: toolName?.endsWith('__applyDiff')
                  };
                  edits.push(edit);  // Save edit for the assistant message

                  if (!Array.isArray(edit.replacements) || edit.replacements.length === 0) {
                    logger.ai.warn('[AIService] Forwarding applyDiff edit without replacements');
                  } else {
                    logger.ai.info('[AIService] Forwarding applyDiff edit', {
                      count: edit.replacements.length
                    });
                  }

                  safeSend(event, 'ai:streamResponse', {
                    sessionId: session.id,
                    partial: '',
                    isComplete: false,
                    edits: [edit],
                    toolCalls: [chunk.toolCall]  // Also send as toolCall so it displays in chat
                  });
                } else if (chunk.toolCall.name === 'streamContent') {
                  // Mark that we used streamContent AND track the tool call
                  hasStreamingContent = true;
                  toolCallCount++;
                  toolCalls.push(chunk.toolCall);
                  // Send to renderer so it displays in chat transcript
                  safeSend(event, 'ai:streamResponse', {
                    sessionId: session.id,
                    partial: '',
                    isComplete: false,
                    toolCalls: [chunk.toolCall]
                  });
                } else {
                  // For other tools, just send the tool call
                  safeSend(event, 'ai:streamResponse', {
                    sessionId: session.id,
                    partial: '',
                    isComplete: false,
                    toolCalls: [chunk.toolCall]
                  });
                }
              }
            }
            break;

          // A tool call this turn already saw as `tool_call` has finished. It is
          // a completion signal, not a second call. Two things act on it: worktree
          // adoption, because a worktree the command created exists only now, and
          // the Git journal, whose entry would otherwise show as running for the
          // rest of the turn and then settle as `interrupted` even when the
          // command succeeded.
          case 'tool_result': {
            // Only when neither this call nor a later one has selected a worktree.
            const sequence = (chunk.toolCall && shellCallSequence.get(chunk.toolCall)) ?? 0;
            if (
              chunk.toolCall
              && !(chunk.toolCall as { isError?: boolean }).isError
              && sequence > worktreeSelectedAt
            ) {
              try {
                await adoptWorktreeFromShellCall(chunk.toolCall, sequence);
              } catch (adoptError) {
                logger.ai.error('[AIService] Failed to adopt a worktree after a command finished', adoptError);
              }
            }
            await recordGitActivity(chunk.toolCall, effectiveWorkspacePath);
            break;
          }

          case 'tool_error':
            if (chunk.toolError) {
              logger.ai.warn('[AIService] Tool error reported', {
                name: chunk.toolError.name,
                error: chunk.toolError.error
              });

              const errorMessage: Message = {
                role: 'tool',
                content: '',
                timestamp: Date.now(),
                toolCall: {
                  name: chunk.toolError.name,
                  arguments: chunk.toolError.arguments as Record<string, unknown> | undefined,
                  result: chunk.toolError.result as string | ToolResult | undefined
                },
                isError: true,
                errorMessage: chunk.toolError.error
              };
              await this.svc.sessionManager.addMessage(errorMessage, session.id);

              safeSend(event, 'ai:streamResponse', {
                sessionId: session.id,
                partial: '',
                isComplete: false,
                toolError: chunk.toolError
              });
            }
            break;

          case 'stream_edit_start':
            // Create pre-edit tag BEFORE streaming content (for non-agentic providers)
            // This enables diff visualization and persistence across app restarts
            if (documentContext?.filePath && session.provider !== 'claude-code') {
              // Generate a tool use ID based on session and timestamp
              const streamToolUseId = `stream-${Date.now()}`;
              await tagFileBeforeEdit(effectiveWorkspacePath, documentContext.filePath, session.id, streamToolUseId);
            }

            // Forward streaming edit start event to renderer
            // Include targetFilePath so renderer knows which file to edit
            safeSend(event, 'ai:streamEditStart', {
              sessionId: session.id,
              targetFilePath: documentContext?.filePath,
              ...(chunk.config as Record<string, unknown> || {})
            });
            hasStreamingContent = true;  // Mark that we're doing streaming
            break;

          case 'stream_edit_content':
            // Forward streaming content to renderer
            safeSend(event, 'ai:streamEditContent', {
              sessionId: session.id,
              content: chunk.content
            });
            break;

          case 'stream_edit_end':
            // Forward streaming end event to renderer
            safeSend(event, 'ai:streamEditEnd', {
              sessionId: session.id,
              ...(chunk.error ? { error: chunk.error } : {})
            });

            // Track the streamContent file interaction
            // Also attach file watcher for the edited file
            if (documentContext?.filePath && effectiveWorkspacePath) {
              try {
                // Get window from event sender to enable file watcher attachment
                const window = BrowserWindow.fromWebContents(event.sender);
                await sessionFileTracker.trackToolExecution(
                  session.id,
                  effectiveWorkspacePath,
                  'streamContent',
                  { file_path: documentContext.filePath },
                  { success: !chunk.error },
                  undefined,
                  window  // Pass window to enable file watcher attachment for edited files
                );
                // Notify renderer that files were tracked
                safeSend(event, 'session-files:updated', session.id);
              } catch (trackError) {
                console.error('[AIService] Failed to track streamContent:', trackError);
              }
            }
            break;

          case 'error':
            await codexQuestionTurns.end(questionTurn);
            hadError = true;  // Mark that an error occurred to skip auto /context
            if (isClaudeCode) {
              console.error('[CLAUDE-CODE-SERVICE] ERROR FROM PROVIDER:', chunk.error || 'Unknown error');
              console.error('[CLAUDE-CODE-SERVICE] Error context:', {
                chunksSoFar: chunkCount,
                textChunksSoFar: textChunks,
                responseLengthSoFar: fullResponse.length,
                timeElapsed: Date.now() - startTime,
                isAuthError: chunk.isAuthError || false
              });
            }
            console.error(`${logPrefix} Provider error:`, chunk.error || 'Unknown error');

            const failure = classifyFailure(chunk.error, chunk);

            // Track stream interruption due to error. errorCategory lets us
            // split resume_mismatch / stream_closed / auth / ... instead of
            // lumping every Claude Code failure into a single bucket.
            this.svc.analytics.sendEvent('ai_stream_interrupted', {
              provider: session.provider,
              chunksReceived: chunkCount,
              reason: 'error',
              errorCategory: failure.cause,
              ...(failure.httpStatus !== undefined && { httpStatus: failure.httpStatus }),
              // An error after text is often a turn that still answered.
              hadOutput: textChunks > 0,
            });

            // Detect Bedrock tool search error even if runtime didn't flag it
            const errorMsg = chunk.error || 'Unknown error occurred';
            providerError = errorMsg;
            if (chunk.isProcessCrash) providerCrashed = true;
            const isBedrockToolError = chunk.isBedrockToolError || isBedrockToolSearchError(errorMsg);
            const isServerError = chunk.isServerError || false;

            safeSend(event, 'ai:error', {
              sessionId: session.id,
              message: errorMsg,
              // An agy sign-in error is Gemini's, not Claude's login.
              isAuthError: (chunk.isAuthError && !chunk.isAgyLoginRequired) || false,
              isBedrockToolError,
              isServerError,
              isCodexAuthRequired: chunk.isCodexAuthRequired || false,
              isAgyInstallRequired: chunk.isAgyInstallRequired || false,
              isAgyLoginRequired: chunk.isAgyLoginRequired || false,
              isUsageLimit: chunk.usageLimitType !== undefined,
            });
            if (chunk.usageLimitResetsAtMs !== undefined) {
              maybeScheduleUsageLimitResume({ sessionId: session.id, workspacePath, resetsAtMs: chunk.usageLimitResetsAtMs })
                .catch(error => logger.main.error('[AIService] Failed to schedule usage-limit resume:', error));
            }

            // An in-band 'error' chunk from a tool-loop agent (an extension
            // agent's only failure-settle path) does NOT throw, so the outer catch never runs
            // and the session would never move off 'running'. Without a terminal
            // transition no session:error fires, a spawned child stays 'running'
            // forever and a meta-agent waits on it indefinitely while it holds a
            // spawn-cap slot. Settle it here, mirroring the outer catch. Scoped
            // to tool-loop agents; MCP-discovering providers throw or settle via
            // their SDK terminal handling.
            // Only DIRECT (non-queued) sessions need settling here. A queued
            // meta-agent child is already settled by the queued-prompt chain
            // (onChainSettled -> endSession); adding our own terminal transition
            // on top would emit a second, contradictory notification to the
            // parent. A direct tool-loop chat that errors in-band has no other
            // settle path, so without this it stays 'running'.
            if (
              isToolLoopSession
              && session?.id
              && !this.svc.sessionsProcessingQueue.has(session.id)
            ) {
              try {
                await stateManager.updateActivity({ sessionId: session.id, status: 'error' });
                await stateManager.endSession(session.id);
                await this.svc.hooklessWatcher.stopForSession(session.id);
                settledOnErrorChunk = true;
              } catch (settleErr) {
                logger.main.error('[AIService] Failed to settle tool-loop agent error chunk:', settleErr);
              }
            }
            break;

          case 'complete': {
            // #2079: wakes held while this turn ran go out now, into the live
            // query if it drains, otherwise when the turn ends. Held results
            // keep the session from ending under them.
            endTurnBeforeComplete();
            const heldWakesAtComplete = peekDeferredIdleWakeMessages(session.id).length > 0;
            if (heldWakesAtComplete) void this.releaseHeldWakes(session.id);
            await sessionInbox.end(inboxTurn, !hadError);
            await codexQuestionTurns.end(questionTurn);
            // if (isClaudeCode) {
            // }
            sawCompleteChunk = true;
            perfLog.totalTime = Date.now() - startTime;
            perfLog.streamTime = Date.now() - streamStartTime;
            perfLog.chunkCount = chunkCount;
            perfLog.textChunks = textChunks;
            perfLog.toolCallCount = toolCallCount;
            perfLog.responseLength = fullResponse.length;

            // Capture token usage if available
            const tokenUsage = chunk.usage;
            // Capture modelUsage for claude-code provider (provides per-model breakdown with input/output tokens)
            const modelUsage = chunk.modelUsage;
            // Context fill from last assistant message (actual tokens in context window)
            const contextFillTokens: number | undefined = chunk.contextFillTokens;
            // Context window for providers that emit per-turn context snapshots (e.g., OpenAI Codex)
            const contextWindowFromChunk: number | undefined = chunk.contextWindow;
            // Whether context was compacted this turn (clear stale currentContext)
            const contextCompacted: boolean = chunk.contextCompacted === true;

            // if (tokenUsage) {
            // }
            // if (modelUsage) {
            // }
            // if (fullResponse) {
            //   logger.ai.info('[AIService] Assistant final response', {
            //     length: fullResponse.length,
            //     preview: previewForLog(fullResponse)
            //   });
            // } else {
            //   logger.ai.info('[AIService] Assistant response empty', {
            //     edits: edits.length,
            //     streamed: hasStreamingContent,
            //     toolCalls: toolCallCount
            //   });
            // }
            // if (edits.length > 0) {
            //   logger.ai.info('[AIService] Collected edits', {
            //     editCount: edits.length,
            //     replacementCounts: edits.map(edit => Array.isArray(edit.replacements) ? edit.replacements.length : 0)
            //   });
            // }

            // Send completion metrics with token usage if available
            safeSend(event, 'ai:performanceMetrics', {
              phase: 'complete',
              totalTime: perfLog.totalTime,
              streamTime: perfLog.streamTime,
              chunkCount: chunkCount,
              textChunks: textChunks,
              toolCallCount: toolCallCount,
              responseLength: fullResponse.length,
              ...(tokenUsage && { tokenUsage })
            });

            // Track ai_response_received analytics event
            const hasError = false; // If we got here, no error occurred
            const responseType = toolCallCount > 0 ? 'tool_use' : 'text';
            const toolsUsed = toolCalls.map(tc => tc.name).filter((name, index, self) => self.indexOf(name) === index);
            const usedChartTool = toolsUsed.some(name => name === 'display_chart' || name === 'mcp__nimbalyst__display_chart');

            this.svc.analytics.sendEvent('ai_response_received', {
              provider: session.provider,
              responseType,
              toolsUsed,
              usedChartTool,
              responseTime: bucketResponseTime(perfLog.totalTime),
              chunkCount: bucketChunkCount(chunkCount),
              totalLength: bucketContentLength(fullResponse.length)
            });

            // Update session token usage if available
            // For claude-code: use modelUsage for cumulative tokens and contextWindow
            // For other providers: use tokenUsage from chunk.usage
            if (session.provider === 'claude-code' && modelUsage) {
              // Prefer the REAL per-model context window the CLI reports in
              // modelUsage — the registry value is only a static seed and was
              // wrong for models that changed window across CLI versions (the
              // #825 "265k / 200k (132%)" bug). modelUsage also carries subagent
              // entries (e.g. Haiku 200k) and iteration order isn't guaranteed,
              // so resolveClaudeCodeParentContextWindow deterministically picks
              // the PARENT model's window by matching the session's family.
              // Fall back to the registry seed before the first result arrives.
              const reportedContextWindow = resolveClaudeCodeParentContextWindow(sessionModelId, modelUsage);
              const contextWindowForDisplay = reportedContextWindow || selectedModelContextWindow || session.tokenUsage?.contextWindow;
              const updatedUsage = accumulateClaudeCodeTurnUsage(session.tokenUsage, {
                usage: tokenUsage,
                modelUsage,
                contextFillTokens,
                contextCompacted,
                contextWindow: contextWindowForDisplay,
              });

              await this.svc.sessionManager.updateSessionTokenUsage(session.id, updatedUsage);

              // Send IPC event to update UI immediately
              safeSend(event, 'ai:tokenUsageUpdated', {
                sessionId: session.id,
                tokenUsage: updatedUsage
              });

              // Push context usage to mobile sync
              if (contextFillTokens !== undefined && contextWindowForDisplay) {
                const syncProvider = getSyncProvider();
                if (syncProvider) {
                  await publishContextUsage(syncProvider, session.id, { tokens: contextFillTokens, contextWindow: contextWindowForDisplay });
                }
              }

              // Update local session reference for next iteration
              session.tokenUsage = updatedUsage;
            } else if (tokenUsage && session.provider !== 'claude-code') {
              // For non-claude-code providers, use tokenUsage from chunk
              const isCodexProvider = session.provider === 'openai-codex';
              const reportsCurrentContext = agentCapabilitiesForProviderType(
                session.provider, session.model,
              ).contextReporting === 'context-window';
              const codexInitData = isCodexProvider ? (provider as any).getInitData?.() : null;

              // #914: only providers measured to report both a live fill and
              // denominator may populate currentContext. A catalog window by
              // itself cannot turn cumulative token spend into a percentage.
              const reportedContextWindow = reportsCurrentContext
                ? (contextWindowFromChunk || selectedModelContextWindow || session.tokenUsage?.contextWindow)
                : undefined;

              const updatedUsage = accumulateProviderTurnUsage(session.tokenUsage, {
                usage: tokenUsage,
                // Codex SDK turn.completed usage is cumulative for the provider thread.
                threadCumulative: isCodexProvider,
                isResumedThread: codexInitData?.isResumedThread === true,
                reportsCurrentContext,
                reportedContextWindow,
                contextFillTokens,
                contextCompacted,
              });

              await this.svc.sessionManager.updateSessionTokenUsage(session.id, updatedUsage);

              // Send IPC event to update UI immediately
              safeSend(event, 'ai:tokenUsageUpdated', {
                sessionId: session.id,
                tokenUsage: updatedUsage
              });

              // Push measured context usage to mobile sync.
              if (reportsCurrentContext && contextFillTokens !== undefined && reportedContextWindow) {
                const syncProvider = getSyncProvider();
                if (syncProvider) {
                  await publishContextUsage(syncProvider, session.id, { tokens: contextFillTokens, contextWindow: reportedContextWindow });
                }
              }

              // Update local session reference for next iteration
              session.tokenUsage = updatedUsage;
            }

            // Only add assistant message if there's actual content or edits
            if (fullResponse && fullResponse.trim() !== '') {
              const assistantMessage: Message = {
                role: 'assistant',
                content: fullResponse,
                timestamp: Date.now(),
                ...(edits.length > 0 && { edits }),  // Include edits if any
                // CRITICAL: Don't include tokenUsage from chunk.usage for claude-code provider
                // Token usage for claude-code comes ONLY from /context command below
                ...(tokenUsage && session.provider !== 'claude-code' && { tokenUsage })
              };
              await this.svc.sessionManager.addMessage(assistantMessage, session.id);
            } else if (edits.length > 0) {
              // If there were edits but no text response
              const assistantMessage: Message = {
                role: 'assistant',
                content: '',  // Empty content since the action was just edits
                timestamp: Date.now(),
                edits,
                // CRITICAL: Don't include tokenUsage from chunk.usage for claude-code provider
                // Token usage for claude-code comes ONLY from /context command below
                ...(tokenUsage && session.provider !== 'claude-code' && { tokenUsage })
              };
              await this.svc.sessionManager.addMessage(assistantMessage, session.id);
            } else if (hasStreamingContent) {
              // If we used streamContent, add a message to track it
              const assistantMessage: Message = {
                role: 'assistant',
                content: '',  // Content was streamed directly to editor
                timestamp: Date.now(),
                isStreamingStatus: true,
                streamingData: {
                  position: 'document',
                  mode: 'after',
                  content: '[Content streamed to editor]',
                  isActive: false
                },
                // CRITICAL: Don't include tokenUsage from chunk.usage for claude-code provider
                // Token usage for claude-code comes ONLY from /context command below
                ...(tokenUsage && session.provider !== 'claude-code' && { tokenUsage })
              };
              await this.svc.sessionManager.addMessage(assistantMessage, session.id);
            } else if (toolCalls.length > 0) {
              // If there were only other tool calls and no text
              const assistantMessage: Message = {
                role: 'assistant',
                content: '[Tool calls executed]',
                timestamp: Date.now(),
                // CRITICAL: Don't include tokenUsage from chunk.usage for claude-code provider
                // Token usage for claude-code comes ONLY from /context command below
                ...(tokenUsage && session.provider !== 'claude-code' && { tokenUsage })
              };
              await this.svc.sessionManager.addMessage(assistantMessage, session.id);
            }

            // Update provider session data if available (redundant safety net)
            // NOTE: providerSessionId is now saved immediately when received via session:providerSessionReceived event
            // This completion-time save is kept as a fallback in case the early save was missed
            if (provider.getProviderSessionData) {
              const providerData = provider.getProviderSessionData(session.id);
              const providerSessionId =
                providerData?.providerSessionId ||
                providerData?.claudeSessionId ||
                providerData?.codexThreadId;
              if (providerSessionId) {
                await this.svc.sessionManager.updateProviderSessionData(session.id, providerSessionId);
              }
            }

            // Track Claude Code session initialization if this is the first message
            if (session.provider === 'claude-code' && session.messages.length === 0) {
              const initData = (provider as any).getInitData?.();
              if (initData) {
                const configuredProvider = detectConfiguredAIProvider();
                this.svc.analytics.sendEvent('claude_code_session_started', {
                  mcpServerCount: initData.mcpServerCount,
                  slashCommandCount: initData.slashCommandCount,
                  agentCount: initData.agentCount,
                  skillCount: initData.skillCount,
                  pluginCount: initData.pluginCount,
                  toolCount: initData.toolCount,
                  helperMethod: initData.helperMethod,
                  ...(configuredProvider && { configuredProvider })
                });
              }
            }

            // Track Codex session initialization if this is the first message
            if (session.provider === 'openai-codex' && session.messages.length === 0) {
              const initData = (provider as any).getInitData?.();
              if (initData) {
                this.svc.analytics.sendEvent('codex_session_started', {
                  model: initData.model,
                  mcpServerCount: initData.mcpServerCount,
                  isResumedThread: initData.isResumedThread,
                  ...(initData.permissionMode && { permissionMode: initData.permissionMode })
                });
              }
            }

            // Send complete response
            safeSend(event, 'ai:streamResponse', {
              sessionId: session.id,
              content: fullResponse,
              lastTextSection: lastTextSection.trim() || prevTextSection,
              isComplete: true,
              error: providerError,
              autoContextPending: session.provider === 'claude-code'
            });

            // Mark session as complete so UI shows agent is ready.
            // Skip if teammates are still active OR if the lead will resume
            // after this query completes (e.g., pending teammate messages).
            // NOTE: Use willResumeAfterCompletion() here, NOT isLeadBusy().
            // isLeadBusy() checks leadQuery which is still set at this point
            // (we're inside the generator's for-await, before the finally block
            // clears it). willResumeAfterCompletion() only checks the pending
            // re-trigger flag.
            const hasTeammates = session.provider === 'claude-code'
              && typeof (provider as any).hasActiveTeammates === 'function'
              && (provider as any).hasActiveTeammates();
            const willResume = heldWakesAtComplete || (session.provider === 'claude-code'
              && typeof (provider as any).willResumeAfterCompletion === 'function'
              && (provider as any).willResumeAfterCompletion());
            const queuedChainAlreadyActive = this.svc.sessionsProcessingQueue.has(session.id);
            let queuedContinuationScheduled = false;
            if (!hasTeammates && !willResume && !queuedChainAlreadyActive) {
              queuedContinuationScheduled = await this.svc.tryDispatchNextQueuedPrompt(
                session.id,
                workspacePath,
                BrowserWindow.fromWebContents(event.sender),
                'completion-handler queue',
              );
              if (!queuedContinuationScheduled) {
                // The direct dispatch declined (sender window gone, row claimed
                // elsewhere, ...). Hand the session to the queue driver so any
                // remaining rows retry instead of stranding until the user
                // presses Escape or restarts (#962). It defers on session-busy
                // and wakes on the endSession below.
                this.svc.requestQueueDrive(session.id, workspacePath, 'fifo-continuation');
              }
            } else if (willResume && !hasTeammates && canDispatchIntoDrain(session.id)) {
              // Answered, but a background task keeps the turn draining: a prompt
              // queued earlier goes onto the live query instead of waiting for it.
              this.svc.requestQueueDrive(session.id, workspacePath, 'drain-follow-up');
            }
            if (hasTeammates || willResume || queuedChainAlreadyActive || queuedContinuationScheduled) {
              const reason = hasTeammates
                ? 'teammates still active'
                : willResume
                ? 'lead resuming'
                : queuedChainAlreadyActive
                ? 'queued continuation already active'
                : 'queued continuation scheduled';
              // logger.main.info(`[AIService] Deferring endSession for ${session.id} - ${reason}`);
            } else {
              await stateManager.endSession(session.id);
              endedSessionAtComplete = true;
              // The stream stays open a few seconds for the next-prompt suggestion, which would hold the
              // post-loop publish back; the phone hears the turn ended now (the later publish repeats it).
              if (syncProvider && session.provider === 'claude-code' && (provider as any).willAwaitPromptSuggestion?.() === true) {
                void publishTurnNotExecuting(syncProvider, session.id);
              }
              // Stop file watcher after a brief delay to let pending
              // watcher events drain through WorkspaceFileEditAttributionService.
              // The manager cancels the scheduled stop if a new turn starts
              // before the timer fires.
              this.svc.hooklessWatcher.scheduleStop(session.id, 500);

              // Play completion sound if enabled
              const soundService = SoundNotificationService.getInstance();
              soundService.playCompletionSound(workspacePath);

              // Show OS notification if enabled and window not focused
              // Use lastTextSection (text after last tool call) for more relevant notification content
              const notificationText = lastTextSection.trim() || prevTextSection || fullResponse;
              const notificationBody = notificationText.length > 0
                ? notificationText.substring(0, 100) + (notificationText.length > 100 ? '...' : '')
                : 'Response complete';
              const sessionLabel = session.title || session.provider;

              // logger.ai.info('[AIService] Notification content', {
              //   sessionId: session.id,
              //   lastTextPreview: previewForLog(lastTextSection.trim()),
              //   prevTextPreview: previewForLog(prevTextSection),
              //   fullResponsePreview: previewForLog(fullResponse),
              //   selectedSource: lastTextSection.trim()
              //     ? 'lastTextSection'
              //     : prevTextSection
              //     ? 'prevTextSection'
              //     : 'fullResponse',
              // });

              await notificationService.showNotification({
                title: composeNotificationTitle(sessionLabel, 'Response Ready'),
                body: notificationBody,
                kind: 'agent-complete',
                sessionId: session.id,
                workspacePath: workspacePath,
                sourceLabel: sessionLabel,
                provider: session.provider
              });

              // Request mobile push notification for agent completion.
              // Only send when user has truly left their computer (screen locked or idle
              // past threshold). When the window is merely unfocused (user in another app),
              // the Electron notification above already covers it -- sending a mobile push
              // too causes duplicates via iPhone Mirroring / Continuity.
              if (syncProvider && isDesktopTrulyAway()) {
                void requestMobilePush(
                  session.id,
                  session.title || 'AI Session',
                  notificationBody,
                  { reason: 'session_complete' }
                );
              }

              // Track session completion in feature usage system
              FeatureUsageService.getInstance().recordUsage(FEATURES.SESSION_COMPLETED);
              if (!hadError && toolCallCount > 0) {
                FeatureUsageService.getInstance().recordUsage(FEATURES.SESSION_COMPLETED_WITH_TOOLS);
              }

              // Record per-tool usage counts for this response (tips + report).
              // Fire-and-forget: a counter write must never block completion.
              if (toolCalls.length > 0) {
                const observations = toolCalls
                  .filter((tc) => typeof tc?.name === 'string')
                  .map((tc) => ({
                    name: tc.name as string,
                    invocationId:
                      typeof tc?.toolUseId === 'string'
                        ? tc.toolUseId
                        : typeof tc?.id === 'string'
                          ? tc.id
                          : undefined,
                    isError:
                      tc?.isError === true ||
                      (tc?.result && (tc.result as any)?.success === false) ||
                      false,
                  }));
                void ToolUsageService.getInstance()
                  .recordBatch(observations, {
                    provider: session.provider,
                    projectPath: session.workspacePath || workspacePath || '',
                  })
                  .catch((err) =>
                    logger.ai.warn('[MessageStreamingHandler] tool usage recordBatch failed', err),
                  );
              }

              // Show community popup after 3 completed sessions that used tools.
              if (!hadError && toolCallCount > 0) {
                const count = incrementCompletedSessionsWithTools();
                if (count === 3 && shouldShowCommunityPopup() && !wasCommunityPopupShownThisLaunch()) {
                  const senderWindow = BrowserWindow.fromWebContents(event.sender);
                  if (senderWindow && !senderWindow.isDestroyed()) {
                    setTimeout(() => {
                      if (senderWindow.isDestroyed() || wasCommunityPopupShownThisLaunch()) {
                        return;
                      }
                      senderWindow.webContents.send('show-discord-invitation');
                      markCommunityPopupShown();
                    }, 2000);
                  }
                }
              }

              // AUTO-FETCH CONTEXT USAGE: disabled. Context window data comes
              // from modelUsage in the result chunk (set above) instead.
              //
              // The original reason for disabling this -- "/context no longer
              // returns parseable output as of agent-sdk 0.2.x" -- no longer
              // holds. On 0.3.241 /context returns both a parseable markdown
              // table and a structured `context_usage` field, and
              // runAutoContextCommand already prefers the structured one. It is
              // also a local command: measured at ~640ms, 0ms API time, 0 turns,
              // no token cost.
              //
              // So re-enabling is a live option, not a blocked one. What it buys
              // over modelUsage: exact token counts (the markdown path rounded to
              // three significant figures) and a per-category breakdown. What it
              // costs: that ~640ms on the end of every turn. Left off pending
              // that call.
              // if (session.provider === 'claude-code' && !hadError) {
              //   autoContextPromise = this.svc.runAutoContextCommand(session, effectiveWorkspacePath, event);
              // }
            }

            // Match file edits to tool calls now that all messages are flushed.
            // Cancel any pending incremental match timer - we'll do a final pass now.
            const pendingMatchTimer = this.svc.matchDebounceTimers.get(session.id);
            if (pendingMatchTimer) {
              clearTimeout(pendingMatchTimer);
              this.svc.matchDebounceTimers.delete(session.id);
            }
            // Delay briefly to let non-blocking message writes complete.
            if (effectiveWorkspacePath) {
              const matchSessionId = session.id;
              setTimeout(() => {
                toolCallMatcher.matchSession(matchSessionId).then(count => {
                  if (count > 0) {
                    safeSend(event, 'session-files:updated', matchSessionId);
                  }
                }).catch(err =>
                  logger.main.error(`[AIService] Tool call matching failed for session ${matchSessionId}:`, err)
                );
              }, 2000);
            }

            break;
          }
        }
      }

      await codexQuestionTurns.end(questionTurn);

      // A Gemini turn completed: refresh the usage meter from `agy usage`
      // (throttled to one read a minute inside the service). Fire-and-forget:
      // a usage refresh must never delay or fail a turn.
      if (session?.provider === 'antigravity-gemini-agent') {
        void geminiUsageService.recordActivity().catch(() => {
          /* usage display only */
        });
      }

      // A built-in provider can yield an in-band 'error' chunk and then return
      // normally instead of throwing (the Codex app-server transport catches
      // RPC failures this way). That reaches neither the 'complete' branch nor
      // the outer catch, so nothing ended the session and it stayed 'running'
      // forever -- Cancel then no-ops, because the turn is already gone, while
      // the renderer's processing reconcile keeps re-asserting the spinner.
      if (session?.id && shouldSettleUnterminatedTurn({
        sawComplete: sawCompleteChunk,
        providerError,
        alreadySettled: settledOnErrorChunk,
        queuedChainActive: this.svc.sessionsProcessingQueue.has(session.id),
        providerCrashed,
      })) {
        logger.main.warn(
          providerCrashed
            ? `[AIService] Provider subprocess for ${session.id} crashed -- settling session as errored`
            : `[AIService] Provider stream for ${session.id} ended on an error chunk without completing -- settling session`
        );
        try {
          await stateManager.updateActivity({ sessionId: session.id, status: 'error' });
          await stateManager.endSession(session.id);
          await this.svc.hooklessWatcher.stopForSession(session.id);
          codexEditWindowRegistry.clearSession(session.id);
        } catch (settleErr) {
          logger.main.error('[AIService] Failed to settle unterminated provider error:', settleErr);
        }
      }

      // Flush any Bash commands that only emitted one observable tool event
      // so they still get pending-review tags and tool-call-linked diffs.
      for (const [commandItemId, command] of pendingBashCommands.entries()) {
        if (processedBashCommandItemIds.has(commandItemId)) continue;
        try {
          const tracked = await this.svc.hooklessWatcher.trackBashEditsFromCommand(
            session,
            workspacePath,
            command,
            commandItemId
          );
          if (tracked) {
            processedBashCommandItemIds.add(commandItemId);
            // Ensure renderer updates immediately when bash fallback tracking
            // adds late session_files rows (single-event command_execution cases).
            safeSend(event, 'session-files:updated', session.id);
          }
        } catch (bashFallbackError) {
          logger.main.error('[AIService] Failed to flush Bash fallback edits:', bashFallbackError);
        }
      }

      // Clear executing and pending prompt flags for mobile sync
      // A follow-up that adopted this turn's live query during the prompt-suggestion wait is already
      // running; don't mark it idle. When the end was deferred instead, a wake turn (background-task
      // results, a teammate message) may already have taken over: its start was published before this.
      const liveState = endedSessionAtComplete ? stateManager.getSessionState(session.id) : undefined;
      const followUpRunning = endedSessionAtComplete
        ? !!liveState && (liveState.status === 'running' || liveState.isStreaming)
        : isLeadTurnPending(session.id);
      if (syncProvider && !this.svc.sessionsProcessingQueue.has(session.id) && !followUpRunning) {
        await publishTurnNotExecuting(syncProvider, session.id);
      }

      // Clean up queued prompt tracking
      if (queuedPromptId) {
        this.svc.processingQueuedPromptIds.delete(queuedPromptId);
        // logger.main.info(`[AIService] Cleared prompt tracking for ${queuedPromptId}`);
      }

      return { content: fullResponse };
    } catch (error) {
      await sessionInbox.end(inboxTurn, false).catch(err => logger.main.error('[AIService] Inbox retirement failed:', err));
      const retirement = codexQuestionTurns.end(questionTurn);
      void retirement.catch(err => logger.main.error('[AIService] Question recovery failed after stream error:', err));
      const errorTime = Date.now() - startTime;
      const isClaudeCode = session?.provider === 'claude-code';
      const logPrefix = isClaudeCode ? '[CLAUDE-CODE-SERVICE]' : '[AIService]';

      if (isClaudeCode) {
        console.error('[CLAUDE-CODE-SERVICE] ====== CRITICAL ERROR ======');
        console.error('[CLAUDE-CODE-SERVICE] Error caught in stream handler:', error);
        console.error('[CLAUDE-CODE-SERVICE] Error type:', error instanceof Error ? error.constructor.name : typeof error);
        console.error('[CLAUDE-CODE-SERVICE] Error message:', error instanceof Error ? error.message : String(error));
        console.error('[CLAUDE-CODE-SERVICE] Error stack:', error instanceof Error ? error.stack : 'No stack');
        console.error('[CLAUDE-CODE-SERVICE] Context:', {
          errorTime
        });
      }

      console.error(`${logPrefix} Error after ${errorTime}ms:`, error);

      // Track AI request failure (only if we have session info)
      if (session) {
        const failure = classifyFailure(error);
        this.svc.analytics.sendEvent('ai_request_failed', {
          provider: session.provider,
          errorType: failure.cause,
          ...(failure.httpStatus !== undefined && { httpStatus: failure.httpStatus }),
          retryAttempt: 0  // We don't currently track retry attempts
        });

        // Track ai_response_received with error
        this.svc.analytics.sendEvent('ai_response_received', {
          provider: session.provider,
          responseType: 'error',
          toolsUsed: [],
          usedChartTool: false,
          responseTime: bucketResponseTime(errorTime)
        });
      }

      // Mark session as error and end it
      if (session?.id) {
        await stateManager.updateActivity({
          sessionId: session.id,
          status: 'error'
        });

        // End the session to remove it from active sessions.
        // Skip if teammates are still active or lead is resuming - deferred to teammates:allCompleted.
        // NOTE: Use willResumeAfterCompletion() not isLeadBusy() — we're inside the
        // generator's for-await so leadQuery is still set (same issue as 'complete' handler).
        const hasTeammatesOnError = session.provider === 'claude-code'
          && typeof (provider as any).hasActiveTeammates === 'function'
          && (provider as any).hasActiveTeammates();
        const willResumeOnError = session.provider === 'claude-code'
          && typeof (provider as any).willResumeAfterCompletion === 'function'
          && (provider as any).willResumeAfterCompletion();
        const queuedChainAlreadyActiveOnError = this.svc.sessionsProcessingQueue.has(session.id);
        let queuedContinuationScheduledOnError = false;
        if (!hasTeammatesOnError && !willResumeOnError && !queuedChainAlreadyActiveOnError) {
          queuedContinuationScheduledOnError = await this.svc.tryDispatchNextQueuedPrompt(
            session.id,
            workspacePath,
            BrowserWindow.fromWebContents(event.sender),
            'error-handler queue',
          );
        }
        if (hasTeammatesOnError || willResumeOnError || queuedChainAlreadyActiveOnError || queuedContinuationScheduledOnError) {
          const reason = hasTeammatesOnError
            ? 'teammates still active'
            : willResumeOnError
            ? 'lead resuming'
            : queuedChainAlreadyActiveOnError
            ? 'queued continuation already active'
            : 'queued continuation scheduled';
          logger.main.info(`[AIService] Deferring endSession for ${session.id} on error - ${reason}`);
        } else {
          await stateManager.endSession(session.id);
          // Stop file watcher - session ended on error
          await this.svc.hooklessWatcher.stopForSession(session.id);
          codexEditWindowRegistry.clearSession(session.id);
        }

        // Clear executing and pending prompt flags for mobile sync on error
        if (syncProvider && !this.svc.sessionsProcessingQueue.has(session.id)) {
          try {
            const outcome = await syncProvider.pushChange(session.id, {
              type: 'metadata_updated',
              metadata: { isExecuting: false, hasPendingPrompt: false, updatedAt: Date.now() },
            });
            warnIfUnpublished(message => logger.main.warn(message), session.id, '[AIService] Failed to publish sync change', outcome);
          } catch (error) {
            logger.main.warn(`[AIService] Failed to publish sync change for session ${session.id}:`, error);
          }

          // Forced (#1268): a session that died unattended is exactly when the
          // user needs to hear about it, so the server -- not this process --
          // decides whether the desktop counts as present. Gating on
          // isDesktopTrulyAway() here would stop `force` ever being sent.
          void requestMobilePush(
            session.id,
            session.title || 'AI Session',
            'Error occurred',
            { force: true, reason: 'agent_error' }
          );
        }
      }

      // Send error metrics
      if (event && event.sender) {
        safeSend(event, 'ai:performanceMetrics', {
          phase: 'error',
          errorTime,
          error: error instanceof Error ? error.message : 'Unknown error'
        });

        // Send error to renderer
        safeSend(event, 'ai:error', {
          sessionId: session?.id,
          message: error instanceof Error ? error.message : 'Unknown error occurred'
        });
      }

      // Clean up queued prompt tracking on error
      if (queuedPromptId) {
        this.svc.processingQueuedPromptIds.delete(queuedPromptId);
        logger.main.info(`[AIService] Cleared prompt tracking for ${queuedPromptId} (error path)`);
      }

      throw error;
    } finally {
      const inboxRetirement = sessionInbox.end(inboxTurn, false).catch(err => logger.main.error('[AIService] Inbox retirement failed:', err));
      const questionRetirement = codexQuestionTurns.end(questionTurn);
      // First, and outside anything that can throw: a session that keeps
      // reporting itself alive after its turn died is worse than the bug this
      // ticker fixes, because nothing downstream will ever correct it. The
      // parked-generator case reaches neither exit and is covered by the
      // ticker's own expiry.
      stopTurnLiveness();
      if (apiRetryTracker.onEnd() === null) safeSend(event, 'ai:apiRetry', { sessionId: session.id, retry: null });
      const turnsLeft = (this.turnsInFlight.get(session.id) ?? 1) - 1;
      if (turnsLeft > 0) this.turnsInFlight.set(session.id, turnsLeft);
      else this.turnsInFlight.delete(session.id);
      endTurnBeforeComplete();
      // Wakes held behind this turn that did not go into its live query.
      if (peekDeferredIdleWakeMessages(session.id).length > 0) void this.releaseHeldWakes(session.id);
      await Promise.all([questionRetirement, inboxRetirement]);

      // A cancelled turn or a provider that disconnected mid-command never sends
      // the completion, so anything still open here will never settle on its
      // own. In a `finally` so both exits terminalize the journal. A turn whose
      // provider generator parks and never resumes reaches neither; that case is
      // covered by the session-level sweep in `GitOperationLogService`.
      await gitActivityBridge.interruptOutstanding();
    }
  };

  private async disableParentNotificationsAfterDirectTakeover(session: SessionData): Promise<void> {
    await disableParentNotificationsAfterDirectTakeover(session);
  }
}
