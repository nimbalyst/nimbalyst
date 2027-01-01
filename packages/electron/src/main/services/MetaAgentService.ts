import type { OrchestrationMessageKind } from '@nimbalyst/runtime/ai/server/types';
import path from 'path';
import { BrowserWindow } from 'electron';
import { createUnderParentOrBeside } from './sessionHierarchy';
import { randomUUID } from 'crypto';
import { safeHandle } from '../utils/ipcRegistry';
import { SessionManager } from '@nimbalyst/runtime/ai/server';
import type { AIProviderType, PromptProvenance } from '@nimbalyst/runtime/ai/server/types';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import { agyModelForDesktopId, isAntigravityCliModel } from '@nimbalyst/runtime/ai/server/agentCapabilities';
import {
  EFFORT_LEVELS,
  clampEffortLevel,
  type EffortLevel,
} from '@nimbalyst/runtime/ai/server/effortLevels';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { SessionFilesRepository } from '@nimbalyst/runtime/storage/repositories/SessionFilesRepository';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { getDefaultAIModel } from '../utils/store';
import { resolveStoredWorkspaceId, sameWorkspaceIdentity } from '../utils/workspaceIdentity';
import {
  reserveChildSpawnCapacity,
  getSessionStatusRow as querySessionStatusRow,
  getSpawnedSessionRows,
} from './metaAgentSessionQueries';
import { toMillis } from '../utils/timestampUtils';
import { createWorktreeStore } from './WorktreeStore';
import { GitWorktreeService } from './GitWorktreeService';
import { database as databaseWorker } from '../database/PGLiteDatabaseWorker';
import { getDatabase } from '../database/initialize';
import { gitRefWatcher } from '../file/GitRefWatcher';
import { AIService } from './ai/AIService';
import { setMetaAgentToolFns } from '../mcp/metaAgentServer';
import { computeNotificationSignature } from './metaAgentNotificationSignature';
import { deletePendingChildUpdates } from './ai/pendingChildUpdates';
import { unreadReportGuidance } from './ai/reportFolding';
import { inheritedOwnership, isParentNotificationSuppressed } from './extensionSessions/sessionOwnership';
import { childReportingMetadata, resolveChildReporting, type ChildReporting } from './childReporting';
import { getSettingsService } from './SettingsService';
import { startExtensionSessionService } from './extensionSessions/extensionSessionsService';
import { broadcastSessionCreated } from './session/broadcastSessionCreated';
import { extractMessageText, extractUserPrompts } from './metaAgentMessageText';
import type { NotificationOptions, NotificationResult } from './NotificationService';
import type { MobilePushResult } from '@nimbalyst/runtime/sync/types';
import { composeNotificationTitle } from '../../shared/notificationTitle';
import { replaceDeprecatedSelection } from '@nimbalyst/runtime/ai/retiredProviders';
import { listModelsForAgent, loadAgentModelCatalog } from './ai/agentModelCatalog';
import { describeUnresolvedModel, resolveModelName } from './ai/modelNameMatching';

type SessionStatusValue = 'idle' | 'running' | 'waiting_for_input' | 'error' | 'interrupted';
type PromptType = 'permission_request' | 'ask_user_question_request' | 'exit_plan_mode_request';

interface PendingInteractivePrompt {
  id: string;
  promptId: string;
  promptType: PromptType;
  createdAt: number;
  content: Record<string, any>;
}

interface SessionResultData {
  sessionId: string;
  title: string;
  provider: string;
  model: string | null;
  status: SessionStatusValue;
  lastActivity: number | null;
  originalPrompt: string | null;
  userPrompts: string[];
  lastResponse: string | null;
  /** Full final assistant response (large cap), for get_session_result so the
   *  meta-agent can synthesize from the child's real work, not a 500-char stub.
   *  The notification preview deliberately uses lastResponse, not this. */
  fullResponse: string | null;
  recentMessages: Array<{ direction: 'input' | 'output'; text: string }>;
  editedFiles: string[];
  pendingPrompt: PendingInteractivePrompt | null;
  errorMessage?: string | null;
  createdAt: number;
  updatedAt: number;
  worktreeId?: string | null;
  /** Capability scope the child was granted (read|write|full). The objective
   *  record of what the child COULD do; null/full means all tools. */
  toolScope?: string | null;
}

interface CreateChildSessionArgs {
  title?: string;
  provider?: string;
  model?: string;
  prompt?: string;
  useWorktree?: boolean;
  worktreeId?: string;
  toolScope?: string;
  /**
   * Reasoning effort for the new session. Omit to leave the child on the
   * app-wide default (what every spawn did before this existed) — an omitted
   * value is NOT inherited from the caller.
   */
  effortLevel?: string;
  /** none (default) | final | messages; see childReporting.ts. */
  reporting?: string;
}

/**
 * Validate a caller-supplied effort level. Deliberately throws instead of
 * using `parseEffortLevel`, which returns the 'high' default for unrecognized
 * input — that would turn a typo ('mid') into a silent, plausible-looking
 * choice the caller never made.
 */
function validateRequestedEffortLevel(value: string | undefined): EffortLevel | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const match = EFFORT_LEVELS.find((entry) => entry.key === value);
  if (!match) {
    throw new Error(
      `Invalid effortLevel "${value}". Expected one of: ${EFFORT_LEVELS.map((entry) => entry.key).join(', ')}`
    );
  }
  return match.key;
}

function normalizeStoredChildModelIdentifier(
  provider: string | null | undefined,
  model: string | null | undefined
): string | null {
  if (!model) {
    return null;
  }

  if (provider === 'claude-code' || model.startsWith('claude-code:')) {
    const parsed = ModelIdentifier.parse(model);
    if (provider === 'claude-code' && parsed.provider !== 'claude-code') {
      throw new Error(`Claude Agent child sessions require a claude-code:* model identifier. Received: ${model}`);
    }
    return parsed.combined;
  }

  return model;
}

/** Reported to the caller when the model it asked for was not a valid identifier. */
interface ModelResolutionReport {
  requested: string;
  /** The offered model id the name was resolved to. */
  resolved?: string;
  /** Why the name was used as given instead, with the offered models it could mean. */
  note?: string;
}

interface SpawnSessionArgs {
  title?: string;
  prompt: string;
  useWorktree?: boolean;
  model?: string;
  /**
   * When true and `model` is not explicitly set, the new session uses the
   * caller's model instead of the global app default. Ignored if `model` is
   * provided explicitly.
   */
  inheritModel?: boolean;
  /** Legacy form of `reporting: 'final'`; used only when `reporting` is omitted. */
  notifyOnComplete?: boolean;
  /** none (default) | final | messages; see childReporting.ts. */
  reporting?: string;
  /**
   * When true, the new session is created at the top level — no parent, no
   * workstream container, no shared files-edited or tabs with the caller.
   * Use for fix-and-commit-separately work that should not pollute the
   * caller's workstream.
   */
  isolated?: boolean;
  /**
   * When true, the new session goes beside the caller (under the caller's
   * parent) instead of under it, still managed by the caller. For handoff
   * chains where each session passes work to a successor.
   */
  besideCaller?: boolean;
  /**
   * Reasoning effort for the new session (e.g. spawn an
   * `openai-codex:gpt-6-astra` session at 'medium'). Clamped to the resolved
   * model's ceiling. Omit to leave the child on the app-wide default; unlike
   * `model` there is no inherit-from-caller mode.
   */
  effortLevel?: string;
}

interface NotifyUserArgs {
  title?: string;
  body?: string;
  sessionId?: string;
  bypassFocusCheck?: boolean;
  silent?: boolean;
  urgency?: 'normal' | 'critical' | 'low';
}

type ShowNotificationWithResult = (
  options: NotificationOptions
) => Promise<NotificationResult>;

/**
 * Injected rather than imported: `SyncManager` pulls in the runtime barrel, the
 * window manager and the Stytch client, and this service is imported by a lot of
 * tests that have no business loading any of that.
 */
type RequestMobilePush = (
  sessionId: string,
  title: string,
  body: string,
  options: { force?: boolean; reason?: string }
) => Promise<MobilePushResult | null>;

export class MetaAgentService {
  private static instance: MetaAgentService | null = null;
  private starting: Promise<void> | null = null;
  private started = false;
  private serverPort: number | null = null;
  private aiService: AIService | null = null;
  private sessionManager: SessionManager | null = null;
  private unsubscribeStateListener: (() => void) | null = null;
  private notificationSignatures = new Map<string, string>();
  private planReviewsInFlight = new Set<string>();
  private ipcHandlersRegistered = false;
  private showNotificationWithResult: ShowNotificationWithResult | null = null;
  private requestMobilePush: RequestMobilePush | null = null;

  private constructor() {}

  public static getInstance(): MetaAgentService {
    if (!MetaAgentService.instance) {
      MetaAgentService.instance = new MetaAgentService();
    }
    return MetaAgentService.instance;
  }

  public getPort(): number | null {
    return this.serverPort;
  }

  private shouldBypassChildAgentExecutionForTests(): boolean {
    return (
      process.env.PLAYWRIGHT === '1' ||
      process.env.PLAYWRIGHT_TEST === 'true' ||
      process.env.NODE_ENV === 'test'
    );
  }

  private async persistSyntheticInputMessage(
    sessionId: string,
    prompt: string,
    promptProvenance?: PromptProvenance,
  ): Promise<void> {
    await AgentMessagesRepository.create({
      sessionId,
      source: 'nimbalyst-meta-agent',
      direction: 'input',
      content: prompt,
      createdAt: new Date(),
      searchable: true,
      metadata: promptProvenance ? { promptProvenance } : undefined,
    });
  }

  public async start(
    aiService: AIService,
    showNotificationWithResult: ShowNotificationWithResult,
    requestMobilePush?: RequestMobilePush
  ): Promise<void> {
    if (this.started) {
      return;
    }

    if (this.starting) {
      await this.starting;
      return;
    }

    this.starting = (async () => {
      this.aiService = aiService;
      this.showNotificationWithResult = showNotificationWithResult;
      this.requestMobilePush = requestMobilePush ?? null;
      this.sessionManager = new SessionManager();
      await this.sessionManager.initialize();
      // Extension backend modules drive their owned sessions through the same
      // prompt queue, and receive their settles from the same state feed.
      startExtensionSessionService(aiService);

      setMetaAgentToolFns({
        listWorktrees: (metaSessionId, workspaceId) =>
          this.listWorktreesJson(metaSessionId, workspaceId),
        listModels: (_metaSessionId, workspaceId, args) =>
          listModelsForAgent(workspaceId || undefined, args.query),
        createSession: (metaSessionId, workspaceId, args) =>
          this.createChildSession(metaSessionId, workspaceId, args),
        spawnSession: (callerSessionId, workspaceId, args) =>
          this.spawnSession(callerSessionId, workspaceId, args),
        getSessionStatus: (_metaSessionId, workspaceId, targetSessionId) =>
          this.getSessionStatusJson(targetSessionId, workspaceId),
        getSessionResult: (_metaSessionId, workspaceId, targetSessionId, options) =>
          this.getSessionResultJson(targetSessionId, workspaceId, options),
        listQueuedPrompts: (_metaSessionId, workspaceId, targetSessionId, options) =>
          this.listQueuedPromptsJson(targetSessionId, workspaceId, options),
        sendPrompt: (metaSessionId, workspaceId, targetSessionId, prompt, interrupt, messageKind) =>
          this.sendPromptToSession(metaSessionId, targetSessionId, workspaceId, prompt, interrupt, messageKind),
        notifyUser: (callerSessionId, workspaceId, args) =>
          this.notifyUserJson(callerSessionId, workspaceId, args),
        respondToPrompt: (_metaSessionId, workspaceId, args) =>
          this.respondToPrompt(workspaceId, args),
        listSpawnedSessions: (metaSessionId, workspaceId) =>
          this.listSpawnedSessionsJson(metaSessionId, workspaceId),
      });

      // MCP consolidation Phase 7: meta-agent tools are served by the unified
      // server's `/mcp/host` endpoint via `dispatchMetaAgentTool`, which uses the
      // toolFns injected above. This service no longer starts a standalone HTTP
      // server.

      this.unsubscribeStateListener = getSessionStateManager().subscribe((event) => {
        // NIM-6 follow-up: dedup signatures only describe one turn; clear them
        // when a child becomes active again so two distinct turns whose final
        // text happens to match (e.g. "done", "ok") still each notify the
        // parent.
        if (event.type === 'session:started' || event.type === 'session:streaming') {
          this.notificationSignatures.delete(event.sessionId);
          return;
        }
        if (event.type === 'session:completed' || event.type === 'session:error' || event.type === 'session:waiting' || event.type === 'session:interrupted') {
          void this.handleChildSessionEvent(event.sessionId, event.type);
        }
      });

      this.registerIpcHandlers();
      this.started = true;
    })();

    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  public async shutdown(): Promise<void> {
    if (!this.started) {
      return;
    }

    this.unsubscribeStateListener?.();
    this.unsubscribeStateListener = null;
    this.notificationSignatures.clear();
    this.showNotificationWithResult = null;
    // No standalone HTTP server to tear down (Phase 7); the injected toolFns are
    // process-lifetime singletons.
    this.serverPort = null;
    this.started = false;
  }

  /**
   * Launch a child session from a user-triggered
   * action prompt (the Actions dropdown in the AI composer). This is the
   * non-MCP entry point: unlike `spawnSession` (called from the meta-agent
   * MCP server), this is invoked from a human IPC and returns a typed
   * result, not stringified JSON.
   *
   * Workstream/worktree/model resolution mirrors `spawnSession` exactly:
   * - child of the caller inside the same container
   * - inherit parent's worktree unless `useWorktree=true`
   * - explicit `model` wins; otherwise inherit caller's model
   *
   * When `autoSubmit=true` the prompt is queued and processing starts; when
   * `autoSubmit=false` the session is created with no queued prompt so the
   * renderer can prefill the draft input for the user to edit before sending.
   */
  public async launchActionSession(
    parentSessionId: string,
    workspaceId: string,
    args: {
      prompt: string;
      title?: string;
      model?: string;
      effortLevel?: string;
      autoSubmit: boolean;
      useWorktree?: boolean;
    }
  ): Promise<{
    sessionId: string;
    workstreamId: string | null;
    worktreeId: string | null;
    promotedParent: boolean;
    queuedInitialPrompt: boolean;
    workspacePath: string;
  }> {
    if (!args?.prompt?.trim()) {
      throw new Error('prompt is required');
    }

    const parent = await AISessionsRepository.get(parentSessionId);
    if (!parent || !sameWorkspaceIdentity(parent.workspacePath, workspaceId)) {
      throw new Error(`Parent session ${parentSessionId} not found in this workspace`);
    }

    // Everything this launch writes goes under the parent's own key, not the
    // canonicalized one the tool dispatcher handed us (#1551).
    const workspaceKey = resolveStoredWorkspaceId(parent.workspacePath, workspaceId);

    const workstreamId = args.useWorktree ? null : parent.id;
    const inheritedWorktreeId = args.useWorktree ? undefined : parent.worktreeId ?? undefined;

    // Explicit model wins; otherwise inherit caller's model (e.g. keep "opus"
    // on "opus") rather than dropping to the global default.
    const effectiveModel = args.model ?? parent.model ?? undefined;

    // Pass prompt only when autoSubmit is true; createChildSessionInternal
    // queues + triggers only when a prompt is supplied. For prefill mode we
    // omit it so nothing runs until the user hits Send in the new session.
    const childResult = await this.createChildSessionInternal(parentSessionId, workspaceKey, {
      // The title is the action's label ("Continue in New Session"), which says
      // nothing about the work. Show it until the agent names the session.
      title: args.title,
      provisionalTitle: true,
      prompt: args.autoSubmit ? args.prompt : undefined,
      useWorktree: !!args.useWorktree,
      worktreeId: inheritedWorktreeId,
      model: effectiveModel,
      effortLevel: args.effortLevel,
      parentSessionIdOverride: workstreamId,
      // Always fire-and-forget for human-triggered launches — the user can
      // watch the new session themselves; no need to surface child-completion
      // notifications back to the originating session.
      childReporting: 'none',
    });

    return {
      sessionId: childResult.sessionId,
      workstreamId,
      worktreeId: childResult.worktreeId ?? null,
      promotedParent: false,
      queuedInitialPrompt: childResult.queuedInitialPrompt,
      workspacePath: workspaceKey,
    };
  }

  private registerIpcHandlers(): void {
    if (this.ipcHandlersRegistered) {
      return;
    }

    safeHandle('meta-agent:list-spawned-sessions', async (_event, metaSessionId: string, workspaceId: string) => {
      try {
        const sessions = await this.getSpawnedSessions(metaSessionId, workspaceId);
        return { success: true, sessions };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error), sessions: [] };
      }
    });

    if (process.env.PLAYWRIGHT === '1' || process.env.PLAYWRIGHT_TEST === 'true' || process.env.NODE_ENV === 'test') {
      safeHandle('meta-agent:get-server-port', async () => {
        return { success: true, port: this.serverPort };
      });
    }

    this.ipcHandlersRegistered = true;
  }

  private async createChildSession(
    metaSessionId: string,
    workspaceId: string,
    args: CreateChildSessionArgs
  ): Promise<string> {
    const childReporting = resolveChildReporting(args.reporting);
    const requested = await this.resolveRequestedModel(args.model, {
      provider: args.provider,
      callerSessionId: metaSessionId,
      workspacePath: workspaceId,
    });
    const result = await this.createChildSessionInternal(metaSessionId, workspaceId, {
      ...args,
      model: requested.model,
      provider: requested.provider,
      effortLevel: args.effortLevel ?? requested.effortLevel,
      childReporting,
    });
    return JSON.stringify({
      ...result,
      reporting: childReporting,
      ...(requested.report ? { modelResolution: requested.report } : {}),
    }, null, 2);
  }

  /**
   * Turn the model an agent asked for into one this install offers. A valid
   * identifier is used as given and costs nothing here. Anything else ("neon")
   * is matched against the offered models: exactly one match is used, and the
   * caller is told which id that was.
   *
   * A name that matches none or several is left to the existing resolution, so
   * nothing that worked before stops working (a non-Claude caller may pass a
   * raw model id the picker does not list). Where that resolution rejects the
   * name, the error now names the models it could have meant.
   */
  private async resolveRequestedModel(
    requested: string | undefined,
    options: {
      provider?: string;
      callerSessionId: string;
      callerProvider?: string | null;
      workspacePath: string;
    }
  ): Promise<{ model?: string; provider?: string; effortLevel?: string; report?: ModelResolutionReport }> {
    const { provider } = options;
    const parsed = requested ? ModelIdentifier.tryParse(requested) : null;
    if (requested && parsed?.provider === 'antigravity-gemini-agent' && !isAntigravityCliModel(requested)) {
      return this.resolveDesktopGeminiModel(requested, provider, options.workspacePath);
    }
    if (!requested || parsed) {
      return { model: requested, provider };
    }

    const callerProvider = options.callerProvider !== undefined
      ? options.callerProvider
      : (await AISessionsRepository.get(options.callerSessionId))?.provider ?? null;

    let catalog;
    try {
      catalog = await loadAgentModelCatalog(options.workspacePath || undefined);
    } catch (error) {
      // The catalog asks every enabled provider for its models. If that fails,
      // the name is handled exactly as it was before this lookup existed.
      console.warn('[MetaAgentService] Could not list offered models to resolve a model name:', error);
      return { model: requested, provider };
    }

    const resolution = resolveModelName(
      requested,
      provider ? catalog.filter(model => model.provider === provider) : catalog,
      callerProvider,
    );
    if (resolution.kind === 'resolved') {
      const { id, provider: modelProvider } = resolution.model;
      return {
        model: id,
        // An extension agent may offer ids with no "provider:" prefix; those
        // only run when the provider travels with them.
        provider: provider ?? (id.startsWith(`${modelProvider}:`) ? undefined : modelProvider),
        report: { requested, resolved: id },
      };
    }

    const guidance = describeUnresolvedModel(requested, resolution);
    try {
      normalizeStoredChildModelIdentifier(provider ?? callerProvider, requested);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}. ${guidance}`);
    }
    return { model: requested, provider, report: { requested, note: guidance } };
  }

  /**
   * A Gemini id without `agy/` is a retired desktop language-server id. Gemini
   * runs only on agy, so the child gets the matching agy family at the effort
   * the id names, or an error naming the agy ids. With no agy models offered
   * the Antigravity CLI is not installed, and the error says to install it.
   */
  private async resolveDesktopGeminiModel(
    requested: string,
    provider: string | undefined,
    workspacePath: string,
  ): Promise<{ model?: string; provider?: string; effortLevel?: string; report?: ModelResolutionReport }> {
    let agyIds: string[];
    try {
      agyIds = (await loadAgentModelCatalog(workspacePath || undefined))
        .map(model => model.id)
        .filter(id => isAntigravityCliModel(id));
    } catch (error) {
      console.warn('[MetaAgentService] Could not list offered models to map a desktop Gemini id:', error);
      return { model: requested, provider };
    }
    if (agyIds.length === 0) {
      throw new Error(
        `${requested} is a Gemini model, and Gemini sessions run on the Antigravity CLI, which is not installed. `
        + 'Install the Antigravity CLI (Settings > Gemini), or spawn the child on another provider.',
      );
    }
    const mapped = agyModelForDesktopId(requested, agyIds);
    if (!mapped) {
      throw new Error(
        `${requested} is an Antigravity desktop model, and Gemini sessions run on the Antigravity CLI. `
        + `Pass one of: ${agyIds.join(', ')}.`,
      );
    }
    return {
      model: mapped.model,
      provider,
      ...(mapped.effortLevel ? { effortLevel: mapped.effortLevel } : {}),
      report: { requested, resolved: mapped.model },
    };
  }

  private async createChildSessionInternal(
    metaSessionId: string,
    workspaceId: string,
    args: CreateChildSessionArgs & {
      parentSessionIdOverride?: string | null;
      /** Written on the row before the first prompt is queued; see childReporting.ts. */
      childReporting: ChildReporting;
      /** Show `title` until the session names itself, instead of locking it in. */
      provisionalTitle?: boolean;
      /** Place the new session beside the caller rather than under it; the caller still manages it. */
      besideCaller?: boolean;
    }
  ): Promise<{
    sessionId: string;
    title: string;
    provider: string;
    model: string;
    worktreeId: string | null;
    worktreePath: string | null;
    worktreeMode: 'existing' | 'new' | 'none';
    createdBySessionId: string;
    queuedInitialPrompt: boolean;
    parentSessionId: string | null;
    /** Effort actually applied, after clamping; null when left on the app default. */
    effortLevel: string | null;
  }> {
    if (!this.aiService) {
      throw new Error('AI service not initialized');
    }
    if (args.useWorktree && args.worktreeId) {
      throw new Error('useWorktree and worktreeId cannot be combined');
    }

    // Validate before any side effect, so a bad effortLevel can't leave a
    // half-created worktree or session row behind.
    const requestedEffortLevel = validateRequestedEffortLevel(args.effortLevel);

    // Defense-in-depth: a child-completion notification (built in
    // buildNotificationMessage) starts literally with '[Child Session Update]'.
    // If such text is ever re-ingested as a spawn prompt/title, the derived
    // title recurses into '[Child Session Update] Session: "[Child Session
    // Update]..."'. Refuse outright so an update notification can never become
    // a new child session.
    const CHILD_UPDATE_PREFIX = '[Child Session Update]';
    const promptHead = args.prompt?.trim() ?? '';
    const titleHead = args.title?.trim() ?? '';
    if (promptHead.startsWith(CHILD_UPDATE_PREFIX) || titleHead.startsWith(CHILD_UPDATE_PREFIX)) {
      throw new Error(
        'Refusing to spawn a child session from a child-completion notification ' +
        '(prompt/title begins with "[Child Session Update]").'
      );
    }

    // Inherit the calling session's provider+model as the primary fallback so a
    // non-Claude parent (Gemini, OpenAI-Codex, LM Studio, etc.) spawning a child
    // via the meta-agent tools without an explicit model does NOT silently land
    // on the hardcoded Opus default and bill the user's Anthropic pool. Only fall
    // through to getDefaultAIModel() / the last-resort default when the parent
    // session cannot be loaded (orphan call) or carries no usable provider+model.
    // An explicit args.provider/args.model still wins; that is what they are for.
    let parentProvider: string | null = null;
    let parentModel: string | null = null;
    let callerWorkspacePath: string | null = null;
    // A failed read is NOT treated like an orphan: the caller may be
    // extension-owned, and a child created without its owner would escape the
    // owner's roster and settle routing. Only a missing row falls through.
    const parentSession = await AISessionsRepository.get(metaSessionId);
    const callerMetadata: unknown = parentSession?.metadata ?? null;
    try {
      if (parentSession) {
        parentProvider = parentSession.provider ?? null;
        callerWorkspacePath = parentSession.workspacePath ?? null;
        parentModel = normalizeStoredChildModelIdentifier(parentProvider, parentSession.model ?? null);
      }
    } catch {
      // Best-effort lookup; fall through to the hardcoded default below.
    }

    // Keyed by the workspace the CALLER is registered under, not the spelling
    // the dispatcher canonicalized to: a child filed under a spelling no window
    // is open on is created and then never started (#1551). An orphaned caller
    // falls back to the caller's own key, as before.
    const workspaceKey = resolveStoredWorkspaceId(callerWorkspacePath, workspaceId);

    const defaultModel =
      parentModel
      || normalizeStoredChildModelIdentifier(null, getDefaultAIModel())
      || 'claude-code:opus';
    // For an explicit model, the model's own "provider:" prefix is
    // authoritative (e.g. a claude-code parent launching an
    // "openai-codex:gpt-5.5" action). Only fall back to the parent's provider
    // for a bare, prefix-less variant; passing the parent provider for a
    // self-describing identifier wrongly trips the claude-code mismatch guard.
    const explicitModelProvider =
      args.provider
      ?? (args.model?.includes(':') ? ModelIdentifier.tryParse(args.model)?.provider : undefined)
      ?? parentProvider;
    const explicitModel = normalizeStoredChildModelIdentifier(explicitModelProvider, args.model ?? null);
    const model = explicitModel || defaultModel;
    const parsed = ModelIdentifier.tryParse(model);
    const resolvedProvider = (args.provider ||
      parsed?.provider ||
      parentProvider ||
      'claude-code') as AIProviderType;
    // Provider and model MUST agree. Otherwise a child is persisted with, e.g.,
    // provider=claude-code + an antigravity-gemini model, gets routed to the
    // Claude Code provider, is rejected ("requires a claude-code:* identifier"),
    // and dies with no output. Only reuse the parent model when it actually
    // belongs to the resolved provider; otherwise use that provider default.
    const parentModelProvider = parentModel
      ? (ModelIdentifier.tryParse(parentModel)?.provider ?? parentProvider)
      : null;
    const resolvedModel =
      explicitModel
      || (parentModel && parentModelProvider === resolvedProvider ? parentModel : null)
      || ModelIdentifier.getDefaultModelId(resolvedProvider);
    // A new child never runs on a deprecated provider, whatever its parent runs on.
    const replacedSelection = replaceDeprecatedSelection(resolvedProvider, resolvedModel);
    const provider = replacedSelection.provider as AIProviderType;
    const normalizedModel = replacedSelection.model;

    const callerProvidedTitle = !!args.title?.trim() && !args.provisionalTitle;
    const title = (args.title || this.deriveTitleFromPrompt(args.prompt) || 'Meta Task').trim();

    const sessionId = randomUUID();
    const releaseCapacity = await reserveChildSpawnCapacity(workspaceKey, metaSessionId, sessionId, databaseWorker,
      () => getSettingsService().get('ai.childReportingMode') === 'automatic');
    try {
      let worktreeId: string | null = null;
      let worktreePath: string | null = null;

      const db = getDatabase();
      if ((args.useWorktree || args.worktreeId) && !db) {
        throw new Error('Database not initialized');
      }
      const worktreeStore = db ? createWorktreeStore(db) : null;

      if (args.worktreeId) {
        if (!worktreeStore) {
          throw new Error('Worktree store not initialized');
        }

        const existingWorktree = await worktreeStore.get(args.worktreeId);
        if (!existingWorktree) {
          throw new Error(`Worktree ${args.worktreeId} not found`);
        }
        if (!sameWorkspaceIdentity(existingWorktree.projectPath, workspaceKey)) {
          throw new Error(`Worktree ${args.worktreeId} does not belong to this workspace`);
        }
        if (existingWorktree.isArchived) {
          throw new Error(`Worktree ${args.worktreeId} is archived`);
        }

        worktreeId = existingWorktree.id;
        worktreePath = existingWorktree.path;
      } else if (args.useWorktree) {
        if (!worktreeStore) {
          throw new Error('Worktree store not initialized');
        }

        const gitWorktreeService = new GitWorktreeService();
        const [dbNames, filesystemNames, branchNames] = await Promise.all([
          worktreeStore.getAllNames(),
          Promise.resolve(gitWorktreeService.getExistingWorktreeDirectories(workspaceKey)),
          gitWorktreeService.getAllBranchNames(workspaceKey),
        ]);
        const existingNames = new Set<string>();
        for (const name of dbNames) existingNames.add(name);
        for (const name of filesystemNames) existingNames.add(name);
        for (const name of branchNames) existingNames.add(name);
        const finalName = gitWorktreeService.generateUniqueWorktreeName(existingNames);
        // As-opened spelling, so the new worktree's projectPath matches the key
        // the window and its sessions use.
        const worktree = await gitWorktreeService.createWorktree(workspaceKey, { name: finalName });
        await worktreeStore.create(worktree);
        gitRefWatcher.start(worktree.path, undefined, workspaceId).catch((error: Error) => {
          console.error('[MetaAgentService] Failed to start GitRefWatcher for meta-agent worktree:', error);
        });
        worktreeId = worktree.id;
        worktreePath = worktree.path;
      }

      // create_session shares the caller's container just like spawn_session.
      // Explicit isolation or a different worktree keeps the manager but no tree edge.
      if (!args.useWorktree && !args.worktreeId && parentSession?.worktreeId) {
        worktreeId = parentSession.worktreeId;
        worktreePath = parentSession.worktreePath ?? null;
      }
      // Beside the caller = under the caller's own parent (top level for a root caller).
      const besideCallerParentId = parentSession?.parentSessionId ?? null;
      const preferredParentId = args.parentSessionIdOverride === null ? null
        : !parentSession || (parentSession.worktreeId ?? null) !== (worktreeId ?? null) ? null
        : args.besideCaller ? besideCallerParentId : metaSessionId;

      // NIM-858: do NOT auto-promote the spawning parent to agent_role='meta-agent'.
      // Spawned sessions keep their configured role; parentage carries the tree.


      // Read-only tool segregation: persist a restricted capability scope so the
      // child is granted only the matching dev tools at turn time (an analyze
      // child physically cannot run_command, so it cannot build or claim to).
      const childToolScope =
        args.toolScope === 'read' || args.toolScope === 'write' ? args.toolScope : undefined;

      // Reasoning effort: every turn reads it back out of session metadata
      // (MessageStreamingHandler for codex/others, buildClaudeCodeRuntimeConfig
      // for claude-code). Clamp to the resolved model's ceiling so the child's
      // effort selector displays the same level the provider will actually run
      // at, rather than a level the transport would silently lower. Writing
      // nothing leaves the child on the app-wide default.
      const childEffortLevel = requestedEffortLevel
        ? clampEffortLevel(requestedEffortLevel, normalizedModel)
        : undefined;

      // Everything a reader must never see missing goes in the insert itself:
      // notifyParent written after the prompt was queued let a fast child settle
      // notify a parent that asked not to be told. A child of an extension-owned
      // session inherits the owner (never the directive).
      const childMetadata: Record<string, unknown> = {
        ...inheritedOwnership(callerMetadata),
        ...(childToolScope ? { toolScope: childToolScope } : {}),
        ...(childEffortLevel ? { effortLevel: childEffortLevel } : {}),
        ...childReportingMetadata(args.childReporting, metaSessionId, getSettingsService().get('ai.childReportingMode')),
        ...(args.parentSessionIdOverride === null && !args.useWorktree ? { isolated: true } : {}),
      };

      const treeParentId = await createUnderParentOrBeside(parentSessionId => AISessionsRepository.create({
        id: sessionId,
        provider,
        model: normalizedModel,
        title,
        workspaceId: workspaceKey,
        worktreeId: worktreeId ?? undefined,
        agentRole: 'standard',
        createdBySessionId: metaSessionId,
        parentSessionId,
        // When the meta-agent (or any caller of spawn_session) supplies an
        // explicit title, treat the session as already named. claude-code reads
        // this flag (via documentContext.hasBeenNamed) to set hasOutOfBandNaming
        // and suppress in-band self-naming, so the child keeps the parent's title.
        hasBeenNamed: callerProvidedTitle,
        metadata: childMetadata,
      }), preferredParentId, besideCallerParentId);

      // A successor started beside its caller takes over the caller's slot in
      // the session list, so it keeps the caller's pin (#1898).
      if (args.besideCaller === true && parentSession?.isPinned) {
        await AISessionsRepository.updateMetadata(sessionId, { isPinned: true } as any);
      }

      const initialPrompt = args.prompt?.trim();
      const shouldBypassExecution = this.shouldBypassChildAgentExecutionForTests();

      if (initialPrompt) {
        const promptProvenance: PromptProvenance = {
          actor: 'agent',
          origin: 'session-orchestration',
          originSessionId: metaSessionId,
        };
        if (shouldBypassExecution) {
          await this.persistSyntheticInputMessage(sessionId, initialPrompt, promptProvenance);
        } else {
          await this.aiService.queuePromptForSession(sessionId, initialPrompt, undefined, { promptProvenance });
        }
      }

      broadcastSessionCreated({
        workspacePath: workspaceKey,
        sessionId,
        parentSessionId: treeParentId,
        worktreeId,
      });

      if (initialPrompt && !shouldBypassExecution) {
        await this.aiService.triggerQueuedPromptProcessingForSession(sessionId, worktreePath || workspaceKey, 'meta-agent');
      }

      return {
        sessionId,
        title,
        provider,
        model: normalizedModel,
        worktreeId,
        worktreePath,
        worktreeMode: args.useWorktree ? 'new' : worktreeId ? 'existing' : 'none',
        createdBySessionId: metaSessionId,
        queuedInitialPrompt: !!initialPrompt,
        parentSessionId: treeParentId,
        effortLevel: childEffortLevel ?? null,
      };
    } finally { releaseCapacity(); }
  }

  private async spawnSession(
    parentSessionId: string,
    workspaceId: string,
    args: SpawnSessionArgs
  ): Promise<string> {
    if (!args?.prompt?.trim()) {
      throw new Error('prompt is required');
    }

    const parent = await AISessionsRepository.get(parentSessionId);
    if (!parent || !sameWorkspaceIdentity(parent.workspacePath, workspaceId)) {
      throw new Error(`Parent session ${parentSessionId} not found in this workspace`);
    }

    // The parent's stored spelling is the one the window and every sibling are
    // registered under; keep writing that (#1551).
    const workspaceKey = resolveStoredWorkspaceId(parent.workspacePath, workspaceId);

    const isolated = args.isolated === true;
    const reporting = resolveChildReporting(args.reporting, args.notifyOnComplete === true);
    // An isolated session is top-level; one that reports back is really a
    // worker, and would be filed outside the caller's tree (#1876).
    if (isolated && reporting !== 'none') {
      throw new Error(
        `isolated cannot be combined with reporting "${reporting}": isolated is for unrelated, fire-and-forget work. ` +
        'To get this worker\'s result back, omit isolated so it nests under you.'
      );
    }

    const workstreamId = isolated || args.useWorktree ? null : parent.id;
    const promotedParent = false;

    // Inherit the caller's worktree by default. spawn_session means "continue
    // work in the same checkout I'm in"; without this, a child created from a
    // worktree-resident parent silently lands in the project root and any edits
    // it makes go to the wrong tree. Skip inheritance only when the caller
    // explicitly asked for a brand-new worktree (useWorktree=true).
    const inheritedWorktreeId =
      !args.useWorktree && parent.worktreeId ? parent.worktreeId : undefined;

    // Resolve effective model: explicit `model` wins; otherwise `inheritModel`
    // copies the caller's model so the new session keeps the same provider/model
    // (e.g. opus stays on opus). Falling through to undefined lets
    // createChildSessionInternal use the global default.
    const requested = await this.resolveRequestedModel(args.model, {
      callerSessionId: parentSessionId,
      callerProvider: parent.provider ?? null,
      workspacePath: workspaceKey,
    });
    const effectiveModel =
      requested.model ?? (args.inheritModel ? parent.model ?? undefined : undefined);

    const childResult = await this.createChildSessionInternal(parentSessionId, workspaceKey, {
      title: args.title,
      prompt: args.prompt,
      useWorktree: !!args.useWorktree,
      worktreeId: inheritedWorktreeId,
      model: effectiveModel,
      provider: requested.provider,
      effortLevel: args.effortLevel ?? requested.effortLevel,
      parentSessionIdOverride: workstreamId,
      besideCaller: args.besideCaller === true,
      // Default is fire-and-forget: kicking off work in a fresh session is the
      // common /launch-new-session use case (escape a long parent context).
      childReporting: reporting,
    });

    return JSON.stringify({
      ...childResult,
      isolated,
      workstreamId,
      promotedParent,
      reporting,
      ...(requested.report ? { modelResolution: requested.report } : {}),
    }, null, 2);
  }

  private async listWorktreesJson(metaSessionId: string, workspaceId: string): Promise<string> {
    const db = getDatabase();
    if (!db) {
      throw new Error('Database not initialized');
    }

    // Worktree rows are keyed by the project as opened, which a canonicalized
    // or case-variant caller path cannot be turned back into on its own (#1551);
    // the caller's own session row is what still knows that spelling.
    const workspaceKey = (await this.resolveSessionWorkspaceKey(metaSessionId, workspaceId)) ?? workspaceId;
    const worktreeStore = createWorktreeStore(db);
    const worktrees = await worktreeStore.list(workspaceKey);
    const summaries = await Promise.all(
      worktrees.map(async (worktree) => {
        const sessionIds = await worktreeStore.getWorktreeSessions(worktree.id);
        return {
          id: worktree.id,
          name: worktree.name,
          displayName: worktree.displayName || null,
          path: worktree.path,
          branch: worktree.branch,
          baseBranch: worktree.baseBranch,
          sessionCount: sessionIds.length,
          createdAt: worktree.createdAt,
          updatedAt: worktree.updatedAt ?? null,
        };
      })
    );

    return JSON.stringify(summaries, null, 2);
  }

  private async getSessionStatusJson(sessionId: string, workspaceId: string): Promise<string> {
    const workspaceKey = await this.resolveSessionWorkspaceKey(sessionId, workspaceId);
    const row = workspaceKey ? await this.getSessionStatusRow(sessionId, workspaceKey) : null;
    if (!row) {
      throw new Error(`Session ${sessionId} not found`);
    }

    const status = row.status || 'idle';
    const result: Record<string, unknown> = {
      sessionId: row.id,
      title: row.title || 'Untitled Session',
      status,
      lastActivity: toMillis(row.last_activity),
      updatedAt: toMillis(row.updated_at),
      provider: row.provider,
      model: row.model || null,
      createdBySessionId: row.created_by_session_id || null,
      agentRole: row.agent_role || 'standard',
      waitingForInput: status === 'waiting_for_input',
    };

    return JSON.stringify(result, null, 2);
  }

  private async getSessionResultJson(
    sessionId: string,
    workspaceId: string,
    options: { includeFullResponse?: boolean } = {}
  ): Promise<string> {
    const data = await this.buildSessionResultData(
      sessionId,
      workspaceId,
      undefined,
      options.includeFullResponse ?? true
    );
    return JSON.stringify(data, null, 2);
  }

  private async listQueuedPromptsJson(
    sessionId: string,
    workspaceId: string,
    options: { includeCompleted?: boolean; includePromptText?: boolean } = {}
  ): Promise<string> {
    if (!sessionId) {
      throw new Error('sessionId is required');
    }

    const session = await AISessionsRepository.get(sessionId);
    if (!session || !sameWorkspaceIdentity(session.workspacePath, workspaceId)) {
      throw new Error(`Session ${sessionId} not found`);
    }

    const { getQueuedPromptsStore } = await import('./RepositoryManager');
    const queueStore = getQueuedPromptsStore();
    const prompts = await queueStore.listForSession(sessionId, {
      includeCompleted: options.includeCompleted === true,
    });

    return JSON.stringify({
      sessionId,
      count: prompts.length,
      includeCompleted: options.includeCompleted === true,
      prompts: prompts.map((prompt) => ({
        id: prompt.id,
        status: prompt.status,
        createdAt: prompt.createdAt,
        claimedAt: prompt.claimedAt ?? null,
        completedAt: prompt.completedAt ?? null,
        errorMessage: prompt.errorMessage ?? null,
        promptPreview: prompt.prompt.length > 300
          ? `${prompt.prompt.slice(0, 300)}...`
          : prompt.prompt,
        ...(options.includePromptText === true ? { prompt: prompt.prompt } : {}),
      })),
    }, null, 2);
  }

  /**
   * Queue a prompt for another session, optionally stopping whatever that
   * session is doing first.
   *
   * `interrupt` is the tool-side twin of the transcript's send-now lightning
   * bolt (SessionTranscript.handleSendNowQueuedPrompt): stop the turn, then
   * drive the queue. Like the button, it drains FIFO -- if the target already
   * has pending rows, the interrupt delivers the oldest one, not necessarily
   * this prompt.
   */
  private async sendPromptToSession(
    originSessionId: string,
    sessionId: string,
    workspaceId: string,
    prompt: string,
    interrupt = false,
    messageKind: OrchestrationMessageKind = 'instruction',
  ): Promise<string> {
    if (!this.aiService) {
      throw new Error('AI service not initialized');
    }
    if (!prompt?.trim()) {
      throw new Error('prompt is required');
    }

    const session = await AISessionsRepository.get(sessionId);
    if (!session || !sameWorkspaceIdentity(session.workspacePath, workspaceId)) {
      throw new Error(`Session ${sessionId} not found`);
    }

    // Validated by the guard above; this hands the same stored key back verbatim.
    const sessionWorkspaceKey = resolveStoredWorkspaceId(session.workspacePath, workspaceId);
    const normalizedPrompt = prompt.trim();
    const shouldBypassExecution = this.shouldBypassChildAgentExecutionForTests();
    const statusRow = await this.getSessionStatusRow(sessionId, sessionWorkspaceKey);
    const statusBeforeQueue = (statusRow?.status || 'idle') as SessionStatusValue;
    const promptProvenance: PromptProvenance = {
      actor: 'agent',
      origin: 'session-orchestration',
      messageKind,
      originSessionId,
    };

    if (shouldBypassExecution) {
      await this.persistSyntheticInputMessage(sessionId, normalizedPrompt, promptProvenance);
      return JSON.stringify({
        sessionId,
        queuedPromptId: null,
        prompt: normalizedPrompt,
        statusBeforeQueue,
        processingTriggered: false,
        interrupted: false,
        bypassedExecutionForTest: true,
      }, null, 2);
    }

    // Queue before interrupting: the drive that follows the interrupt has to
    // find this row, and an interrupt that lands first would just idle the
    // session with nothing waiting for it.
    //
    // A report or status joins the sender's own still-pending report row when
    // there is one, so a backlog from one sender stays one row and the sender
    // learns it is unread (NIM-7822). Never for an interrupt: that caller wants
    // this message to drive the queue now.
    const isReport = messageKind === 'report' || messageKind === 'status';
    const folded = isReport && !interrupt
      ? await this.aiService.foldReportIntoPending(sessionId, originSessionId, normalizedPrompt)
      : null;
    const queued = folded
      ? { id: folded.id, prompt: normalizedPrompt }
      : await this.aiService.queuePromptForSession(
        sessionId,
        normalizedPrompt,
        undefined,
        { promptProvenance },
      );
    const unreadGuidance = folded ? unreadReportGuidance(folded.parts) : null;
    const status = (statusRow?.status || 'idle') as SessionStatusValue;
    const workspaceForDrive = session.worktreePath || session.workspacePath || workspaceId;
    // Batch informational arrivals without depending on a mounted transcript.
    const idle = status === 'idle' || status === 'interrupted' || status === 'error';
    const heldForNextTurn = idle && !interrupt && (messageKind === 'report' || messageKind === 'status');
    const idleEnoughToDrive = idle && !heldForNextTurn;
    const interruptSkippedReason = interrupt
      ? this.reasonToSkipInterrupt(status, session.provider)
      : null;
    const shouldInterrupt = interrupt && !interruptSkippedReason;

    let processingTriggered = idleEnoughToDrive;
    let interrupted = false;
    let interruptMethod: string | null = null;
    let interruptDeferred: string | null = null;
    let driveOutcome: string | null = null;
    const deferredDrive = heldForNextTurn
      ? this.aiService.requestDeferredReportDrive(sessionId, workspaceForDrive)
      : null;

    if (shouldInterrupt) {
      const result = await this.aiService.interruptCurrentTurn(sessionId);
      interrupted = result.success;
      interruptMethod = result.method ?? null;
      // #1682: mid-commit, the interrupt waits for the commit call and then runs.
      interruptDeferred = result.deferred ?? null;
      // The drive runs even when the interrupt found no live provider: a session
      // that only nominally reports running has nothing else coming to trigger it.
      //
      // 'send-now' rather than 'meta-agent' so a closed project window can be
      // opened to receive the prompt, matching the lightning bolt.
      const outcome = await this.aiService.driveQueuedPrompts(sessionId, workspaceForDrive, 'send-now');
      driveOutcome = outcome.kind;
      // A deferred drive is not a failure: the interrupt may not have settled
      // yet, and the driver arms a session-idle wake to dispatch when it does.
      processingTriggered = outcome.kind === 'dispatched';
    } else if (idleEnoughToDrive) {
      await this.aiService.triggerQueuedPromptProcessingForSession(
        sessionId,
        workspaceForDrive,
        'meta-agent'
      );
    }

    return JSON.stringify({
      sessionId,
      queuedPromptId: queued.id,
      prompt: queued.prompt,
      statusBeforeQueue: status,
      processingTriggered,
      interrupted,
      ...(folded ? { foldedIntoPendingReport: true, unreadReportsFromYou: folded.parts } : {}),
      ...(unreadGuidance ? { guidance: unreadGuidance } : {}),
      ...(heldForNextTurn ? { heldForNextTurn } : {}),
      ...(deferredDrive ? {
        deferredDriveScheduled: deferredDrive.scheduled,
        ...(deferredDrive.scheduled
          ? { deferredDriveCoalesced: deferredDrive.coalesced,
            ...(!deferredDrive.coalesced ? { deferredDriveDelayMs: deferredDrive.delayMs } : {}) }
          : { deferredDriveHeldReason: deferredDrive.reason }),
      } : {}),
      ...(interruptMethod ? { interruptMethod } : {}),
      ...(interruptSkippedReason ? { interruptSkippedReason } : {}),
      ...(interruptDeferred ? { interruptDeferred } : {}),
      ...(driveOutcome ? { driveOutcome } : {}),
    }, null, 2);
  }

  /**
   * Why an `interrupt: true` request must not actually interrupt.
   *
   * - `waiting_for_input`: the session is parked on an interactive prompt.
   *   Interrupting aborts the question instead of answering it; the caller
   *   wants respond_to_prompt.
   * - `claude-code-cli`: a terminal-backed session drains its queue through the
   *   CLI flush path, not the provider queue driver. The transcript hides the
   *   lightning bolt for these for the same reason.
   * - Already idle: there is no turn in the way, so the ordinary drive applies.
   */
  private reasonToSkipInterrupt(
    status: SessionStatusValue,
    provider: string | undefined,
  ): string | null {
    if (provider === 'claude-code-cli') return 'terminal-session';
    if (status === 'waiting_for_input') return 'waiting-for-input';
    if (status === 'idle' || status === 'interrupted' || status === 'error') return 'session-not-running';
    return null;
  }

  private async notifyUserJson(
    callerSessionId: string,
    workspaceId: string,
    args: NotifyUserArgs
  ): Promise<string> {
    const title = args.title?.trim();
    const body = args.body?.trim();
    if (!title) {
      throw new Error('title is required');
    }
    if (!body) {
      throw new Error('body is required');
    }

    const targetSessionId = args.sessionId?.trim() || callerSessionId;
    const session = await AISessionsRepository.get(targetSessionId);
    if (!session || !sameWorkspaceIdentity(session.workspacePath, workspaceId)) {
      throw new Error(`Session ${targetSessionId} not found`);
    }

    if (!this.showNotificationWithResult) {
      throw new Error('Notification delivery is not initialized');
    }

    const boundedBody = body.length > 1000 ? `${body.slice(0, 997)}...` : body;
    const rawSourceLabel = session.title || session.provider || `Session ${targetSessionId.slice(0, 8)}`;
    const sourceLabel = rawSourceLabel.trim().slice(0, 60) || `Session ${targetSessionId.slice(0, 8)}`;
    const result = await this.showNotificationWithResult({
      title: composeNotificationTitle(sourceLabel, title),
      body: boundedBody,
      kind: 'agent-complete',
      sessionId: targetSessionId,
      workspacePath: resolveStoredWorkspaceId(session.workspacePath, workspaceId),
      sourceLabel,
      provider: 'agent',
      bypassFocusCheck: args.bypassFocusCheck === true,
      silent: args.silent === true,
      urgency: args.urgency || 'normal',
    });

    // Forced (#1268): `urgency: 'critical'` is the agent saying the human is
    // needed now, which is exactly the case the server's presence suppression
    // must not swallow. Anything below critical stays desktop-only.
    const isUrgent = args.urgency === 'critical';
    let mobilePush: MobilePushResult | null = null;
    if (isUrgent && this.requestMobilePush) {
      try {
        mobilePush = await this.requestMobilePush(targetSessionId, sourceLabel, boundedBody, {
          force: true,
          reason: 'notify_urgent',
        });
      } catch (err) {
        console.warn('[MetaAgentService] notify_user mobile push failed:', err);
      }
    }

    return JSON.stringify({
      tool: 'notify_user',
      deliveryChannel: mobilePush ? 'os_notification+mobile_push' : 'os_notification',
      mobilePushAttempted: mobilePush !== null,
      mobilePush: mobilePush ?? undefined,
      sessionId: targetSessionId,
      bypassFocusCheck: args.bypassFocusCheck === true,
      result,
    }, null, 2);
  }

  private async respondToPrompt(workspaceId: string, args: {
    sessionId: string;
    promptId: string;
    promptType: PromptType;
    response: Record<string, unknown>;
  }): Promise<string> {
    if (!this.aiService) {
      throw new Error('AI service not initialized');
    }

    const session = await AISessionsRepository.get(args.sessionId);
    if (!session || !sameWorkspaceIdentity(session.workspacePath, workspaceId)) {
      throw new Error(`Session ${args.sessionId} not found`);
    }

    const result = await this.aiService.respondToInteractivePrompt({
      sessionId: args.sessionId,
      promptId: args.promptId,
      promptType: args.promptType,
      response: args.response,
      respondedBy: 'desktop',
    });

    if (!result.success) {
      throw new Error(result.error || 'Failed to respond to prompt');
    }

    return JSON.stringify({
      sessionId: args.sessionId,
      promptId: args.promptId,
      promptType: args.promptType,
      success: true,
    }, null, 2);
  }

  private async listSpawnedSessionsJson(metaSessionId: string, workspaceId: string): Promise<string> {
    const sessions = await this.getSpawnedSessions(metaSessionId, workspaceId);
    return JSON.stringify(sessions, null, 2);
  }

  private async getSpawnedSessions(metaSessionId: string, workspaceId: string): Promise<Array<Record<string, unknown>>> {
    // Children are filed under the caller's own workspace key -- the spelling
    // the project was opened by, not the one a worktree caller resolves to
    // (#1551) -- so the caller's spelling finds no rows.
    const workspaceKey = (await this.resolveSessionWorkspaceKey(metaSessionId, workspaceId)) ?? workspaceId;
    const rows = await getSpawnedSessionRows(metaSessionId, workspaceKey);

    const sessions: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const data = await this.buildSessionResultData(row.id, workspaceKey, {
        title: row.title || 'Untitled Session',
        provider: row.provider,
        model: row.model || null,
        status: row.status || 'idle',
        lastActivity: toMillis(row.last_activity),
        createdAt: toMillis(row.created_at)!,
        updatedAt: toMillis(row.updated_at)!,
        worktreeId: row.worktree_id || null,
      }, false);
      sessions.push({
        sessionId: data.sessionId,
        title: data.title,
        provider: data.provider,
        model: data.model,
        status: data.status,
        lastActivity: data.lastActivity,
        originalPrompt: data.originalPrompt,
        lastResponse: data.lastResponse,
        editedFiles: data.editedFiles,
        pendingPrompt: data.pendingPrompt,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        worktreeId: data.worktreeId || null,
      });
    }

    return sessions;
  }

  private async handleChildSessionEvent(sessionId: string, eventType: 'session:completed' | 'session:error' | 'session:waiting' | 'session:interrupted'): Promise<void> {
    try {
      if (!this.aiService) {
        return;
      }

      const session = await AISessionsRepository.get(sessionId);
      if (!session || !session.createdBySessionId || !session.workspacePath) {
        return;
      }

      // Honor fire-and-forget (spawn_session writes notifyParent=false on the
      // child for /launch-new-session-style hand-offs), and owners that route
      // child settles to themselves (extensionSessionsService delivers those).
      if (isParentNotificationSuppressed(session.metadata)) {
        return;
      }

      const automatic = () => session.metadata?.childReportingMode !== 'manual'
        && getSettingsService().get('ai.childReportingMode') === 'automatic';
      if (!automatic()) {
        if (eventType === 'session:waiting') {
          const result = await this.buildSessionResultData(sessionId, session.workspacePath, undefined, false);
          await this.ensurePlanTrackerItem(session.workspacePath, sessionId, result);
        }
        return;
      }

      const metaSession = await AISessionsRepository.get(session.createdBySessionId);
      if (!metaSession?.workspacePath) {
        return;
      }

      // NIM-6: session:completed fires on every turn idle, not only on terminal
      // completion. If the child still has more prompts queued AFTER the one
      // that just finished, this idle is a between-turn pause -- another
      // session:completed will follow once the queue drains. Suppress it; the
      // parent will be notified on the genuinely terminal idle (queue empty).
      //
      // The just-finished prompt is still in `executing` status at the moment
      // session:completed fires (MessageStreamingHandler marks it `completed`
      // only after endSession returns). So we count only `pending` rows --
      // counting `executing` would include the current turn itself and
      // suppress every notification, including the final terminal one.
      //
      // The other event types (error/waiting/interrupted) are always
      // meaningful and pass through.
      if (eventType === 'session:completed') {
        const { rows: pendingRows } = await databaseWorker.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM queued_prompts
           WHERE session_id = $1 AND status = 'pending'`,
          [sessionId]
        );
        const pendingCount = Number(pendingRows[0]?.count ?? '0');
        if (pendingCount > 0) {
          return;
        }
      }

      const metaStatusRow = await this.getSessionStatusRow(metaSession.id, metaSession.workspacePath);
      const metaStatus = (metaStatusRow?.status || 'idle') as SessionStatusValue;

      const result = await this.buildSessionResultData(sessionId, session.workspacePath, undefined, false);

      // NIM-6: real dedup gate. Drop notifications whose semantic content is
      // identical to the last one delivered for this child. The previous code
      // mixed in an always-incrementing counter, which made every signature
      // unique and the dedup useless. The signature is reset on
      // session:started/session:streaming (see start()), so it only collapses
      // duplicates within a single child turn -- not across turns.
      const signature = computeNotificationSignature(eventType, result);
      if (this.notificationSignatures.get(sessionId) === signature) {
        return;
      }
      this.notificationSignatures.set(sessionId, signature);

      if (result.pendingPrompt?.promptType === 'exit_plan_mode_request') {
        await this.ensurePlanTrackerItem(session.workspacePath, sessionId, result);
      }

      const notification = this.buildNotificationMessage(eventType, result);

      // Supersede rather than append. The signature dedup above only collapses
      // duplicates within a single child turn (it resets on
      // session:started/session:streaming), so a child that cycles
      // idle -> running -> idle emits a fresh session:completed every cycle and
      // the parent accumulates one row per cycle per child. Those rows are not
      // independent facts: each is a snapshot of the same child, and the newest
      // is the only one still true by the time the parent reads it. Dropping the
      // stale pending row keeps the parent's queue proportional to the number of
      // children rather than to the number of turns they take.
      //
      if (!automatic()) return;
      await deletePendingChildUpdates(session.createdBySessionId, session.id);
      if (!automatic()) return;

      await this.aiService.queuePromptForSession(
        session.createdBySessionId,
        notification,
        undefined,
        {
          promptProvenance: {
            actor: 'agent',
            origin: 'child-session-update',
            messageKind: eventType === 'session:completed' ? 'report' : eventType === 'session:waiting' ? 'question' : 'error',
            originSessionId: session.id,
          },
        },
      );

      // Do not auto-re-drive the parent when THIS child settle was an error.
      // The [Child Session Update] notification above is still queued for
      // visibility, but re-triggering the parent's queue on every error settle
      // spins the meta-agent wakeup loop with no backoff (an antigravity 429
      // child settles instantly into 'error' every cycle). Native children
      // settle 'session:completed', so this gate is a no-op for them.
      if (automatic() && eventType !== 'session:error' && (metaStatus === 'idle' || metaStatus === 'interrupted' || metaStatus === 'error')) {
        await this.aiService.triggerQueuedPromptProcessingForSession(metaSession.id, metaSession.workspacePath, 'meta-agent');
      }
    } catch (error) {
      console.error(`[MetaAgentService] handleChildSessionEvent failed for session ${sessionId} (${eventType}):`, error);
    }
  }

  private buildNotificationMessage(
    eventType: 'session:completed' | 'session:error' | 'session:waiting' | 'session:interrupted',
    result: SessionResultData
  ): string {
    const lines = [
      '[Child Session Update]',
      `Session: "${result.title}" (${result.sessionId})`,
      `Status: ${result.status}`,
      `Event: ${eventType}`,
    ];

    // The original task is deliberately not repeated here. This notification is
    // only ever queued to the child's `createdBySessionId`, which is the session
    // that wrote that prompt in the first place -- it is already in the parent's
    // own transcript. Re-embedding up to 2,000 characters of it in every update
    // was the largest part of each row, repeated once per child turn. The title
    // and session id above are enough to identify the child; `get_session_result`
    // returns the full prompt when a parent genuinely needs it.
    if (result.recentMessages.length > 0) {
      lines.push('Recent messages:');
      for (const message of result.recentMessages) {
        const label = message.direction === 'input' ? 'User' : 'Assistant';
        lines.push(`- ${label}: ${message.text}`);
      }
    } else if (result.lastResponse) {
      lines.push(`Last response: ${result.lastResponse}`);
    }
    if (result.editedFiles.length > 0) {
      lines.push('Files modified:');
      for (const filePath of result.editedFiles) {
        lines.push(`- ${filePath}`);
      }
    }
    if (result.toolScope === 'read' || result.toolScope === 'write') {
      const denied = result.toolScope === 'read' ? 'write_file or run_command' : 'run_command';
      lines.push(
        `Tool scope: ${result.toolScope} (this child had NO ${denied}). Any claim it ran, built, or tested anything is false; "Files modified" above is the complete list of files it changed.`,
      );
    }
    if (result.errorMessage) {
      lines.push(`Error: ${result.errorMessage}`);
    }
    // Keep the actionable prompt last so the parent session cannot miss the
    // question beneath ordinary recap or error text.
    if (result.pendingPrompt) {
      lines.push('');
      lines.push(`ACTION REQUIRED: This session is blocked on an interactive prompt.`);
      lines.push(`Use respond_to_prompt with these arguments:`);
      lines.push(`  sessionId: "${result.sessionId}"`);
      lines.push(`  promptId: "${result.pendingPrompt.promptId}"`);
      lines.push(`  promptType: "${result.pendingPrompt.promptType}"`);

      if (result.pendingPrompt.promptType === 'ask_user_question_request') {
        const questions = result.pendingPrompt.content?.questions;
        if (Array.isArray(questions)) {
          lines.push('  Questions:');
          for (const q of questions) {
            const questionText = q.question || q.text || JSON.stringify(q);
            lines.push(`    - ${questionText}`);
            if (Array.isArray(q.options)) {
              for (const opt of q.options) {
                const label = typeof opt === 'string' ? opt : opt.label || opt.value || JSON.stringify(opt);
                lines.push(`      * ${label}`);
              }
            }
          }
        }
        lines.push(`  response format: { "answers": { "<question text>": "<your answer>" } }`);
      } else if (result.pendingPrompt.promptType === 'permission_request') {
        const toolName = result.pendingPrompt.content?.toolName || result.pendingPrompt.content?.request?.tool || 'unknown';
        lines.push(`  Tool requesting permission: ${toolName}`);
        lines.push(`  response: { "decision": "allow", "scope": "session" }`);
      } else if (result.pendingPrompt.promptType === 'exit_plan_mode_request') {
        if (result.pendingPrompt.content?.planFilePath) {
          lines.push(`  Plan file: ${result.pendingPrompt.content.planFilePath}`);
        }
        lines.push(`  response: { "approved": true }`);
      }
    }
    return lines.join('\n');
  }

  private async buildSessionResultData(
    sessionId: string,
    workspaceId: string,
    prefetchedSession?: { title: string; provider: string; model: string | null; status: string; lastActivity: number | null; createdAt: number; updatedAt: number; worktreeId: string | null },
    // Skip the heavier full-turn extract when the caller only needs preview
    // fields (the list and notification paths discard fullResponse).
    includeFullResponse: boolean = true
  ): Promise<SessionResultData> {
    let sessionTitle: string;
    let sessionProvider: string;
    let sessionModel: string | null;
    let sessionStatus: SessionStatusValue;
    let sessionLastActivity: number | null;
    let sessionCreatedAt: number;
    let sessionUpdatedAt: number;
    let sessionWorktreeId: string | null;
    let sessionToolScope: string | null = null;

    if (prefetchedSession) {
      sessionTitle = prefetchedSession.title;
      sessionProvider = prefetchedSession.provider;
      sessionModel = prefetchedSession.model;
      sessionStatus = prefetchedSession.status as SessionStatusValue;
      sessionLastActivity = prefetchedSession.lastActivity;
      sessionCreatedAt = prefetchedSession.createdAt;
      sessionUpdatedAt = prefetchedSession.updatedAt;
      sessionWorktreeId = prefetchedSession.worktreeId;
    } else {
      const session = await AISessionsRepository.get(sessionId);
      if (!session || !sameWorkspaceIdentity(session.workspacePath, workspaceId)) {
        throw new Error(`Session ${sessionId} not found`);
      }
      const statusRow = await this.getSessionStatusRow(sessionId, resolveStoredWorkspaceId(session.workspacePath, workspaceId));
      sessionTitle = session.title || 'Untitled Session';
      sessionProvider = session.provider;
      sessionModel = session.model || null;
      sessionStatus = (statusRow?.status || 'idle') as SessionStatusValue;
      sessionLastActivity = toMillis(statusRow?.last_activity);
      sessionCreatedAt = session.createdAt;
      sessionUpdatedAt = session.updatedAt;
      sessionWorktreeId = session.worktreeId || null;
      sessionToolScope =
        ((session.metadata as Record<string, unknown> | undefined)?.toolScope as string | undefined) ?? null;
    }

    // NIM-7428: list() is oldest-first, so reading one page of it froze the
    // response fields mid-session once a child passed 500 rows. Results come from
    // the newest page; the first page is read only for the prompts it adds.
    const PAGE = 500;
    const messages = await AgentMessagesRepository.listTail(sessionId, PAGE);
    const firstTailId = messages[0]?.id ?? Number.POSITIVE_INFINITY;
    const head = messages.length < PAGE ? [] : await AgentMessagesRepository.list(sessionId, { limit: PAGE });
    const userPrompts = extractUserPrompts([...head.filter((m) => (m.id ?? 0) < firstTailId), ...messages]);
    const recentMessages = this.extractRecentMessages(messages, 3);
    const pendingPrompt = await this.getPendingInteractivePrompt(sessionId);

    let editedFiles: string[] = [];
    try {
      const fileLinks = await SessionFilesRepository.getFilesBySession(sessionId, 'edited');
      // #1244: these rows are the per-edit-EVENT history (deduped upstream on
      // toolUseId, not on path), so a file edited twenty times appears twenty
      // times. Consumers here want the set of files touched -- collapse to
      // unique paths, keeping first-edit order.
      editedFiles = [
        ...new Set(fileLinks.map((file: any) => this.stripWorkspacePath(file.filePath, workspaceId))),
      ];
    } catch {
      editedFiles = [];
    }

    return {
      sessionId,
      title: sessionTitle,
      provider: sessionProvider,
      model: sessionModel,
      status: sessionStatus,
      lastActivity: sessionLastActivity,
      originalPrompt: userPrompts[0] || null,
      userPrompts,
      lastResponse: this.extractLastAgentResponse(messages),
      fullResponse: includeFullResponse ? this.extractLastAgentTurn(messages, 50000) : null,
      recentMessages,
      editedFiles,
      pendingPrompt,
      errorMessage: this.extractErrorMessage(messages),
      createdAt: sessionCreatedAt,
      updatedAt: sessionUpdatedAt,
      worktreeId: sessionWorktreeId,
      toolScope: sessionToolScope,
    };
  }

  private async getPendingInteractivePrompt(sessionId: string): Promise<PendingInteractivePrompt | null> {
    // Interactive prompts are persisted in three different formats:
    // 1. AskUserQuestion:  { type: "nimbalyst_tool_use", name: "AskUserQuestion", id: "...", input: { questions } }
    // 2. ToolPermission:   { type: "nimbalyst_tool_use", name: "ToolPermission", id: "...", input: { requestId, toolName, ... } }
    // 3. ExitPlanMode:     { type: "exit_plan_mode_request", status: "pending", requestId: "..." }
    const { rows } = await databaseWorker.query<{
      id: string;
      content: string;
      created_at: Date;
    }>(
      `SELECT id, content, created_at
       FROM ai_agent_messages
       WHERE session_id = $1
         AND (hidden = FALSE OR hidden IS NULL)
         AND (
           (content LIKE '%"type":"exit_plan_mode_request"%' AND content LIKE '%"status":"pending"%')
           OR (content LIKE '%"type":"nimbalyst_tool_use"%' AND content LIKE '%"name":"AskUserQuestion"%')
           OR (content LIKE '%"type":"nimbalyst_tool_use"%' AND content LIKE '%"name":"ToolPermission"%')
         )
       ORDER BY created_at ASC`,
      [sessionId]
    );

    for (const row of rows) {
      try {
        const content = JSON.parse(row.content);

        // Handle nimbalyst_tool_use format (AskUserQuestion and ToolPermission)
        if (content.type === 'nimbalyst_tool_use') {
          const promptId = content.id || content.input?.requestId;
          if (!promptId) {
            continue;
          }

          // Check if there's already a response for this prompt
          const escapedPromptId = this.escapeLikePattern(promptId);
          const { rows: resultRows } = await databaseWorker.query<{ id: string }>(
            `SELECT id
             FROM ai_agent_messages
             WHERE session_id = $1
               AND (
                 (content LIKE '%"type":"nimbalyst_tool_result"%' AND content LIKE $2)
                 OR (content LIKE '%"type":"ask_user_question_response"%' AND content LIKE $2)
                 OR (content LIKE '%"type":"permission_response"%' AND content LIKE $2)
               )
             LIMIT 1`,
            [sessionId, `%"${escapedPromptId}"%`]
          );

          if (resultRows.length > 0) {
            continue;
          }

          if (content.name === 'AskUserQuestion') {
            return {
              id: row.id,
              promptId,
              promptType: 'ask_user_question_request',
              createdAt: toMillis(row.created_at)!,
              content: {
                ...content,
                questions: content.input?.questions || [],
                questionId: promptId,
              },
            };
          }

          if (content.name === 'ToolPermission') {
            return {
              id: row.id,
              promptId: content.input?.requestId || promptId,
              promptType: 'permission_request',
              createdAt: toMillis(row.created_at)!,
              content: {
                type: 'permission_request',
                requestId: content.input?.requestId || promptId,
                toolName: content.input?.toolName || 'unknown',
                rawCommand: content.input?.rawCommand || '',
                pattern: content.input?.pattern || '',
                patternDisplayName: content.input?.patternDisplayName || '',
                isDestructive: content.input?.isDestructive || false,
                warnings: content.input?.warnings || [],
                status: 'pending',
              },
            };
          }

          continue;
        }

        // Handle exit_plan_mode_request format
        if (content.type === 'exit_plan_mode_request' && content.status === 'pending') {
          const promptId = content.requestId;
          if (!promptId) {
            continue;
          }

          const escapedPromptId = this.escapeLikePattern(promptId);
          const { rows: responseRows } = await databaseWorker.query<{ id: string }>(
            `SELECT id
             FROM ai_agent_messages
             WHERE session_id = $1
               AND content LIKE '%"type":"exit_plan_mode_response"%'
               AND content LIKE $2
             LIMIT 1`,
            [sessionId, `%"requestId":"${escapedPromptId}"%`]
          );

          if (responseRows.length > 0) {
            continue;
          }

          return {
            id: row.id,
            promptId,
            promptType: 'exit_plan_mode_request',
            createdAt: toMillis(row.created_at)!,
            content,
          };
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  /** Status read, scoped to the key the session is stored under. */
  private getSessionStatusRow(sessionId: string, workspaceId: string): Promise<any | null> {
    return querySessionStatusRow(sessionId, workspaceId);
  }

  /**
   * The spelling a session row is stored under, for a tool called with
   * `workspaceId` — or null when that session belongs to another project.
   * `ai_sessions.workspace_id` holds the path the project was opened by, which
   * is not always the path the caller arrives with (#1551), so workspace-scoped
   * queries run under the session's key rather than the caller's.
   */
  private async resolveSessionWorkspaceKey(sessionId: string, workspaceId: string): Promise<string | null> {
    if (!sessionId) {
      return null;
    }
    const session = await AISessionsRepository.get(sessionId);
    if (!session || !sameWorkspaceIdentity(session.workspacePath, workspaceId)) {
      return null;
    }
    return resolveStoredWorkspaceId(session.workspacePath, workspaceId);
  }

  private async ensurePlanTrackerItem(workspaceId: string, sessionId: string, result: SessionResultData): Promise<void> {
    const pendingPrompt = result.pendingPrompt;
    if (!pendingPrompt || pendingPrompt.promptType !== 'exit_plan_mode_request') {
      return;
    }

    const sourceRef = `meta-agent-plan:${sessionId}:${pendingPrompt.promptId}`;
    if (this.planReviewsInFlight.has(sourceRef)) return;
    this.planReviewsInFlight.add(sourceRef);
    try {
      await this.createPlanTrackerItem(workspaceId, sessionId, sourceRef, result.title, pendingPrompt);
    } finally {
      this.planReviewsInFlight.delete(sourceRef);
    }
  }

  private async createPlanTrackerItem(
    workspaceId: string,
    sessionId: string,
    sourceRef: string,
    sessionTitle: string,
    pendingPrompt: NonNullable<SessionResultData['pendingPrompt']>,
  ): Promise<void> {
    const { rows: existing } = await databaseWorker.query<{ id: string }>(
      `SELECT id FROM tracker_items WHERE workspace = $1 AND source_ref = $2 LIMIT 1`,
      [workspaceId, sourceRef]
    );
    if (existing.length > 0) {
      return;
    }

    const trackerId = randomUUID();
    const title = `Plan review: ${sessionTitle}`;
    const description = typeof pendingPrompt.content.planFilePath === 'string'
      ? `Plan generated by child session ${sessionId}.\nPlan file: ${pendingPrompt.content.planFilePath}`
      : `Plan generated by child session ${sessionId}.`;

    const data = {
      title,
      status: 'in-review',
      priority: 'medium',
      created: new Date().toISOString().split('T')[0],
      description,
      tags: ['meta-agent', 'plan-review'],
      childSessionId: sessionId,
    };

    await databaseWorker.query(
      `INSERT INTO tracker_items (
        id, type, data, workspace, document_path, line_number,
        created, updated, last_indexed, sync_status,
        content, archived, source, source_ref
      ) VALUES ($1, $2, $3, $4, '', NULL, NOW(), NOW(), NOW(), 'pending', $5, FALSE, $6, $7)`,
      [
        trackerId,
        'plan',
        JSON.stringify(data),
        workspaceId,
        JSON.stringify({
          planFilePath: pendingPrompt.content.planFilePath || null,
          allowedPrompts: pendingPrompt.content.allowedPrompts || [],
        }),
        'meta-agent',
        sourceRef,
      ]
    );

    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send('document-service:tracker-items-changed', {
          added: [],
          updated: [],
          removed: [],
          timestamp: new Date(),
        });
      }
    }
  }

  private extractLastAgentResponse(messages: Array<{ direction: string; content: string; metadata?: Record<string, unknown> | null }>, maxLength: number = 500): string | null {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message.direction !== 'output') continue;
      const extracted = extractMessageText(message.content, message.metadata);
      if (extracted) {
        return extracted.length > maxLength ? `${extracted.slice(0, maxLength)}...` : extracted;
      }
    }
    return null;
  }

  /**
   * The child's full final turn: every output message since the last input
   * (user) message, joined. extractLastAgentResponse returns only the single
   * last output message, which decapitates a child whose substance spans
   * several output messages (tool narration then a final answer). Capped, with
   * an explicit marker when truncated so the reader knows content was dropped.
   */
  private extractLastAgentTurn(
    messages: Array<{ direction: string; content: string; metadata?: Record<string, unknown> | null }>,
    maxLength: number = 50000
  ): string | null {
    let lastInputIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].direction === 'input') {
        lastInputIndex = index;
        break;
      }
    }
    const parts: string[] = [];
    for (let index = lastInputIndex + 1; index < messages.length; index += 1) {
      const message = messages[index];
      if (message.direction !== 'output') continue;
      const text = extractMessageText(message.content, message.metadata);
      if (text) parts.push(text);
    }
    if (lastInputIndex === -1 || parts.length === 0) {
      // No input row to anchor the turn (or no output after it): use the single
      // last output message rather than concatenating output across turns.
      return this.extractLastAgentResponse(messages, maxLength);
    }
    const sep = String.fromCharCode(10) + String.fromCharCode(10);
    const joined = parts.join(sep);
    return joined.length > maxLength
      ? joined.slice(0, maxLength) + sep + '[truncated: turn exceeded ' + maxLength + ' characters]'
      : joined;
  }

  private extractRecentMessages(
    messages: Array<{ direction: string; content: string; metadata?: Record<string, unknown> | null }>,
    limit: number,
    // Cap each message so a verbose child cannot inline an unbounded block
    // into the auto-injected [Child Session Update] notification.
    maxPerMessage: number = 2000
  ): Array<{ direction: 'input' | 'output'; text: string }> {
    const collected: Array<{ direction: 'input' | 'output'; text: string }> = [];
    for (let index = messages.length - 1; index >= 0 && collected.length < limit; index -= 1) {
      const message = messages[index];
      const text = extractMessageText(message.content, message.metadata);
      if (!text) {
        continue;
      }
      collected.push({
        direction: message.direction === 'input' ? 'input' : 'output',
        text: text.length > maxPerMessage ? `${text.slice(0, maxPerMessage)}...` : text,
      });
    }
    return collected.reverse();
  }

  private extractErrorMessage(messages: Array<{ direction: string; content: string }>): string | null {
    // Only the latest turn counts: a later successful turn must not inherit
    // an error from an earlier one.
    let turnStart = 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].direction === 'input') {
        turnStart = index + 1;
        break;
      }
    }
    for (let index = messages.length - 1; index >= turnStart; index -= 1) {
      const message = messages[index];
      try {
        const parsed = JSON.parse(message.content);
        const errorText = extractRawErrorMessage(parsed);
        if (errorText) {
          return errorText;
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  private deriveTitleFromPrompt(prompt?: string): string | null {
    if (!prompt?.trim()) {
      return null;
    }
    const firstLine = prompt.trim().split('\n')[0].trim();
    if (!firstLine) {
      return null;
    }
    return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
  }

  private escapeLikePattern(value: string): string {
    return value.replace(/[%_\\]/g, '\\$&');
  }

  private stripWorkspacePath(filePath: string, workspacePath: string): string {
    if (!workspacePath) return filePath;
    return path.relative(workspacePath, filePath);
  }
}

/**
 * Pull a failure message out of a persisted provider message. Covers the
 * Nimbalyst error rows (`{ type: 'error', error: '<text>' }`) and the Codex
 * raw event shapes that carry the failure nested: a standalone `error` event
 * (`{ type: 'error', message }` or `error: { message }`), a legacy
 * `task_complete` / `turn.failed` event (`error: { message }`), and an
 * app-server notification (`{ method: 'error' | 'turn/failed', params }`).
 */
function extractRawErrorMessage(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const direct = typeof record.error === 'string' ? record.error.trim() : '';
  if (direct) return direct;
  const nested = getErrorMessageText(record.error);
  if (nested) return nested;
  if (record.type === 'error' && typeof record.message === 'string' && record.message.trim()) {
    return record.message.trim();
  }
  if (record.method === 'error' || record.method === 'turn/failed') {
    const params = record.params;
    if (params && typeof params === 'object' && !Array.isArray(params)) {
      const paramsRecord = params as Record<string, unknown>;
      const fromError = getErrorMessageText(paramsRecord.error);
      if (fromError) return fromError;
      if (typeof paramsRecord.message === 'string' && paramsRecord.message.trim()) {
        return paramsRecord.message.trim();
      }
    }
  }
  return null;
}

function getErrorMessageText(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const message = (value as Record<string, unknown>).message;
  return typeof message === 'string' && message.trim() ? message.trim() : null;
}
