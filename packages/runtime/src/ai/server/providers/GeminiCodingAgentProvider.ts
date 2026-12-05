/**
 * Native coding sessions use agy/<model> IDs. Previously saved model IDs
 * continue through the language server and can reopen their original chats.
 */
import type { GrokAskUserQuestionHandler } from '../protocols/GrokACPProtocol';
import { geminiMcpResult, geminiMcpToolName } from "../transcript/geminiMcpTool";
import { presentAgyQuestion } from './geminiAntigravity/agyQuestion';
import type { spawn } from 'node:child_process';
import { agentCapabilitiesForProviderType, isAntigravityCliModel } from '../agentCapabilities';
import { GeminiAntigravityProvider } from './GeminiAntigravityProvider';
import { listAgyModels, resolveAgyBinaryPath } from './geminiAntigravity/agyModels';
import { BaseAgentProvider } from './BaseAgentProvider';
import { CodexACPProtocol, type ACPAvailableCommand, type ACPToolPermissionRequest } from '../protocols/CodexACPProtocol';
import { parseLeadingSlashInvocation, workflowPromptForMessage } from './explicitWorkflowInvocation';
import { getMcpConfigService, isInternalToolProxy, isInternalMcpServerEnabled, areTrackerToolsEnabled, resolveTrackersWorkspacePath } from '../services/mcpServerConfig';
import { MCP_CORE, MCP_HOST, MCP_TRACKERS, MCP_SITUATIONAL, FIRST_PARTY_TOOL_TO_SERVER, MCP_PROXY_TOOL_NAMES, parseMcpProxyCall } from '../services/mcpTopology';
import type { MCPServerConfig } from '../../../types/MCPServerConfig';
import { generateToolPattern } from '../permissions/toolPermissionHelpers';
import { handleToolPermissionFallback } from './claudeCode/toolAuthorization';
import { describeUnusableWorkspacePath } from './workspacePreconditions';
import { buildUserMessageAddition } from './documentContextUtils';
import { buildClaudeCodeSystemPrompt } from '../../prompt';
import type { AIModel, AgentToolDefinition, ChatAttachment, DocumentContext, Message, StreamChunk } from '../types';

export const AGY_MCP_TOOL_ALLOWLIST: Record<string, readonly string[]> = {
  [MCP_CORE]: [
    'PromptForUserInput',
    'developer_git_commit_proposal',
    'display_to_user',
    'update_session_meta',
    'AskUserQuestion',
    'capture_editor_screenshot',
    'get_session_edited_files',
  ],
  [MCP_HOST]: [
    'create_session',
    'spawn_session',
    'send_prompt',
    'update_session_board',
    'list_spawned_sessions',
    'get_session_status',
    'get_session_result',
    'get_session_summary',
    'get_workstream_overview',
    'list_recent_sessions',
    'schedule_wakeup',
    'notify_user',
    'respond_to_prompt',
    'list_queued_prompts',
    'consume_session_inbox',
    'get_workstream_edited_files',
    'list_worktrees',
  ],
  [MCP_TRACKERS]: [
    'tracker_list',
    'tracker_get',
    'tracker_create',
    'tracker_update',
    'tracker_add_comment',
    'tracker_link_session',
    'tracker_list_types',
    'work_radar',
    'tracker_get_by_urn',
    'tracker_link_file',
  ],
  [MCP_SITUATIONAL]: ['searchPages', 'readCollabDoc'],
};

// agy emits "Run mcp_<server>_<tool>" in ACP tool and approval events.
const AGY_PROXY_CALL = `Run mcp_${MCP_CORE}_${MCP_PROXY_TOOL_NAMES.CALL}`;

function resolveProxyTarget(input: unknown) {
  const call = parseMcpProxyCall(input);
  const server = call && FIRST_PARTY_TOOL_TO_SERVER.get(call.name);
  if (call && server && AGY_MCP_TOOL_ALLOWLIST[server]?.includes(call.name)) {
    return { name: `mcp__${server}__${call.name}`, arguments: call.args };
  }
  return undefined;
}

/**
 * How long a turn that invokes a host workflow waits for agy's command
 * catalog before deciding the command is not agy-native. agy publishes the
 * catalog 20-90 ms after session/new or session/load returns (measured on
 * agy 1.5.24); the wait only happens on a `/name` turn whose session has not
 * reported one yet.
 */
const NATIVE_CATALOG_WAIT_MS = 2000;

/** Workspaces whose agy catalog is remembered for the picker before a session starts. */
const MAX_CACHED_CATALOG_WORKSPACES = 32;

const AGY_FILE_TOOLS = new Set(['Edit', 'Write', 'ApplyPatch', 'Read', 'Glob', 'Grep', 'LS', 'NotebookEdit']);

/**
 * Map Nimbalyst workspace permission modes to Antigravity ACP (`agy acp`)
 * session modes (`default`, `accept-edits`, `auto`, `plan`).
 */
export function mapAgyPermissionMode(permissionMode: string): string {
  if (permissionMode === 'bypass-all') {
    return 'auto';
  }
  if (permissionMode === 'allow-all') {
    return 'accept-edits';
  }
  return 'default';
}

export class GeminiCodingAgentProvider extends GeminiAntigravityProvider {
  private static presentQuestion?: GrokAskUserQuestionHandler;
  static setAskUserQuestionHandler(handler?: GrokAskUserQuestionHandler): void {
    this.presentQuestion = handler;
  }

  private static loadMcp?: (workspacePath?: string) => Promise<Record<string, MCPServerConfig>>;
  private static loadEnv?: () => Record<string, string> | null;
  private static loadPath?: () => string;
  /**
   * agy's command catalog per workspace, from the most recent session there.
   * The `/` picker runs before a session has a live provider; this lets it
   * list agy's commands for a workspace a previous session has already seen.
   * Keyed by workspace, never shared across projects: agy's catalog includes
   * the workspace's own skills.
   */
  private static readonly cachedSlashCommands = new Map<string, ACPAvailableCommand[]>();
  private activeTurn?: { id: string; sessionId: string; permissionsPath: string; toolProxy: boolean; signal: AbortSignal };
  /** ACP session of this provider's most recent native turn; its catalog is what `getSlashCommands` reports. */
  private currentAcpSessionId?: string;
  /** Workspace each ACP session's catalog is cached under (the one agy ran in). */
  private readonly connectedSessions = new Map<string, { workspace: string; toolProxy: boolean }>();
  private readonly presentQuestion = GeminiCodingAgentProvider.presentQuestion;
  private readonly protocol: CodexACPProtocol;

  constructor(spawnProcess?: typeof spawn) {
    super();
    const present = this.presentQuestion;
    this.protocol = new CodexACPProtocol('', {
      spawnProcess,
      platform: 'antigravity-gemini-acp',
      agentLabel: 'Antigravity ACP',
      apiKeyEnvVar: null,
      commandResolver: () => GeminiCodingAgentProvider.cliPath() ?? 'agy',
      args: ['acp', '--process-per-session'],
      envLoader: () => GeminiCodingAgentProvider.childEnvironment(),
      mapPermissionMode: mode => mode === 'planning' ? 'plan' : mapAgyPermissionMode(mode),
      applyModel: true,
      ...(present && {
        onElicitation: (request, sessionId, signal) =>
          presentAgyQuestion(request, sessionId, signal, present),
      }),
      onPermissionRequest: request => this.handleProtocolPermissionRequest(request),
      onSessionConnected: (id, options) => this.connectedSessions.set(id, {
        workspace: options.workspacePath, toolProxy: isInternalToolProxy(options.mcpServers?.[MCP_CORE]),
      }),
      onAvailableCommands: (acpSessionId, commands) => this.rememberCatalog(acpSessionId, commands),
    });
  }

  /** agy's commands for a workspace, as last reported by any session there. */
  static getCachedSlashCommands(workspacePath?: string): string[] {
    return this.getCachedSlashCommandDetails(workspacePath).map(command => command.name);
  }

  static getCachedSlashCommandDetails(workspacePath?: string): ACPAvailableCommand[] {
    if (!workspacePath) return [];
    return (this.cachedSlashCommands.get(workspacePath) ?? []).map(command => ({ ...command }));
  }

  /** Test-only: clear the cross-session catalog cache. */
  static resetCachedSlashCommandsForTests(): void {
    this.cachedSlashCommands.clear();
  }

  private rememberCatalog(acpSessionId: string, commands: ACPAvailableCommand[]): void {
    const workspace = this.connectedSessions.get(acpSessionId)?.workspace;
    if (!workspace) return;
    const cache = GeminiCodingAgentProvider.cachedSlashCommands;
    cache.delete(workspace);
    cache.set(workspace, commands.map(command => ({ ...command })));
    while (cache.size > MAX_CACHED_CATALOG_WORKSPACES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /** Native commands for the current session; empty for a desktop language-server model. */
  getSlashCommands(): string[] {
    return this.getSlashCommandDetails().map(command => command.name);
  }

  getSlashCommandDescriptions(): Record<string, string> {
    const descriptions: Record<string, string> = {};
    for (const command of this.getSlashCommandDetails()) {
      if (command.description) descriptions[command.name] = command.description;
    }
    return descriptions;
  }

  /**
   * A native model whose ACP session has not published a catalog yet: the
   * provider was initialized (the host creates one eagerly when a session
   * opens) but agy has said nothing, so an empty list here means "unknown",
   * not "none". A published empty catalog is authoritative.
   */
  isSlashCommandCatalogPending(): boolean {
    if (!isAntigravityCliModel(this.config?.model)) return false;
    return !this.currentAcpSessionId || !this.protocol.hasAvailableCommands(this.currentAcpSessionId);
  }

  private getSlashCommandDetails(): ACPAvailableCommand[] {
    if (!isAntigravityCliModel(this.config?.model) || !this.currentAcpSessionId) return [];
    return this.protocol.getAvailableCommands(this.currentAcpSessionId);
  }

  static configureCli(loadMcp: NonNullable<typeof this.loadMcp>, loadEnv: NonNullable<typeof this.loadEnv>, loadPath: () => string) {
    this.loadMcp = loadMcp;
    this.loadEnv = loadEnv;
    this.loadPath = loadPath;
  }

  static cliPath() {
    return resolveAgyBinaryPath({ enhancedPath: this.loadPath?.() });
  }

  private static childEnvironment() {
    const enhancedPath = this.loadPath?.();
    return { ...this.loadEnv?.(), ...(enhancedPath ? { PATH: enhancedPath } : {}) };
  }

  static async getModels(): Promise<AIModel[]> {
    const cli = this.cliPath();
    if (!cli) return super.getModels();
    const native = await listAgyModels(cli, this.childEnvironment());
    return super.isInstalled() ? [...native, ...await super.getModels()] : native;
  }

  static getDefaultModel(): string {
    return this.cliPath() ? 'antigravity-gemini-agent:agy/default' : super.getDefaultModel();
  }

  getAgentCapabilities() {
    return agentCapabilitiesForProviderType(this.getProviderName(), this.config?.model);
  }

  getProviderSessionData(sessionId: string) {
    return this.sessions.hasSession(sessionId) ? this.sessions.getProviderSessionData(sessionId) : super.getProviderSessionData(sessionId);
  }

  async *sendMessage(
    message: string, documentContext?: DocumentContext, sessionId?: string,
    messages?: Message[], workspacePath?: string, attachments?: ChatAttachment[],
    tools?: AgentToolDefinition[], systemPrompt?: string,
  ): AsyncIterableIterator<StreamChunk> {
    const model = this.config?.model?.replace(/^antigravity-gemini-agent:/, '');
    if (!model || !isAntigravityCliModel(model)) {
      if (sessionId && this.sessions.hasSession(sessionId)) this.sessions.expireSession(sessionId);
      yield* super.sendMessage(message, documentContext, sessionId, messages, workspacePath, attachments, tools, systemPrompt);
      return;
    }
    const workspaceError = describeUnusableWorkspacePath(workspacePath);
    if (!workspacePath || workspaceError || !sessionId) {
      yield { type: 'error', error: workspaceError ?? 'Antigravity CLI requires a workspace and a session.' };
      return;
    }
    if (documentContext?.agentToolScope === 'read' || documentContext?.agentToolScope === 'write' || this.config?.agentRole === 'meta-agent') {
      yield { type: 'error', error: 'This session limits which tools can run. Select a Gemini language-server model to use the scoped tools.' };
      return;
    }

    const permissionsPath = documentContext?.permissionsPath || workspacePath;
    const trust = BaseAgentProvider.trustChecker?.(permissionsPath);
    if (!trust?.trusted) {
      yield { type: 'error', error: 'Trust the workspace before starting Antigravity CLI.' };
      return;
    }
    const controller = new AbortController();
    this.abortController = controller;
    let pendingText = '';
    const flushText = async () => {
      if (!pendingText) return;
      await this.logAgentMessageBestEffort(sessionId, 'output', pendingText, { metadata: { role: 'assistant' } });
      pendingText = '';
    };
    try {
      if (await this.getAgentRole(sessionId) === 'meta-agent') {
        yield { type: 'error', error: 'Select a Gemini language-server model for a coordinator session with scoped tools.' };
        return;
      }
      const prompt = buildClaudeCodeSystemPrompt({
        hasSessionNaming: isInternalMcpServerEnabled(),
        trackersEnabled: areTrackerToolsEnabled(resolveTrackersWorkspacePath(documentContext)),
        toolReferenceStyle: 'codex', sessionDirective: await this.getSessionDirective(sessionId),
        worktreePath: documentContext?.worktreePath, hasOutOfBandNaming: this.isNamedOutOfBand(sessionId, documentContext),
      });
      const { messageWithContext } = buildUserMessageAddition(message, documentContext);
      await this.logAgentMessageBestEffort(sessionId, 'input', messageWithContext, {
        metadata: { ...this.withPromptProvenanceMetadata(documentContext), role: 'user', mode: documentContext?.mode, attachments },
      });
      const mcpServers = await getMcpConfigService({
        mcpConfigLoader: GeminiCodingAgentProvider.loadMcp ?? null,
        shellEnvironmentLoader: GeminiCodingAgentProvider.loadEnv ?? null,
        claudeSettingsEnvLoader: null,
      }).getMcpServersConfig({
        sessionId, workspacePath: documentContext?.mcpConfigWorkspacePath || workspacePath,
        internalTransport: 'http', toolProxy: AGY_MCP_TOOL_ALLOWLIST,
      });
      if (controller.signal.aborted) return;
      const prior = this.sessions.getSessionId(sessionId);
      // A chat switching from the desktop model has a transcript but no ACP thread.
      const history = prior ? [] : (messages ?? []).filter(m => (m.role === 'user' || m.role === 'assistant') && m.content);
      if (history.at(-1)?.role === 'user' && history.at(-1)?.content.trim() === message.trim()) history.pop();
      const earlier = history.length
        ? 'Earlier conversation before switching to Antigravity CLI:\n' + JSON.stringify(history.map(({ role, content }) => ({ role, content })))
        : '';
      // A leading `/name` must stay first in the turn for agy to service it,
      // so its carried-over history rides with the system instructions
      // (appended at session/new) instead of in front of the command.
      const historyOutOfBand = !!earlier && !!parseLeadingSlashInvocation(message);
      const instructions = isInternalToolProxy(mcpServers[MCP_CORE])
        ? prompt + '\nFor Nimbalyst tools named in these instructions, search by bare name using tool_search, then use call_tool with the returned name and arguments_json.'
        : prompt;
      const sessionPrompt = historyOutOfBand ? `${instructions}\n\n${earlier}` : instructions;
      const key = model.slice(4);
      // agy 1.5.24 advertises `_meta.antigravity.systemPrompt.append`; the
      // protocol uses it at session/new and session/load when offered, so
      // the turn's text (and any `/command` in it) reaches agy first.
      const options = {
        workspacePath, mcpServers, model: key === 'default' ? undefined : key,
        permissionMode: documentContext?.mode === 'planning' ? 'planning' : trust.mode ?? 'ask',
        systemPrompt: sessionPrompt,
        // The separate effort selector; applied as agy's `thought_level` and
        // clamped by the protocol to the levels the session offers.
        ...(this.config?.effortLevel ? { raw: { effortLevel: this.config.effortLevel } } : {}),
      };
      const session = prior ? await this.protocol.resumeSession(prior, options) : await this.protocol.createSession(options);
      this.sessions.captureSessionId(sessionId, session.id);
      this.currentAcpSessionId = session.id;
      // An already-connected ACP session keeps the MCP config it accepted.
      const toolProxy = this.connectedSessions.get(session.id)?.toolProxy === true;
      const known = this.protocol.getAvailableCommands(session.id);
      if (known.length) this.rememberCatalog(session.id, known);
      if (controller.signal.aborted) return;
      // A host workflow is sent expanded unless agy services the same `/name`
      // itself: a native command keeps its slash and reaches agy verbatim.
      let turnText = messageWithContext;
      const workflowPrompt = workflowPromptForMessage(message, documentContext?.workflowInvocation);
      if (workflowPrompt) {
        const native = await this.protocol.waitForAvailableCommands(session.id, NATIVE_CATALOG_WAIT_MS);
        if (controller.signal.aborted) return;
        const name = documentContext!.workflowInvocation!.name;
        if (!native?.some(command => command.name === name)) turnText = workflowPrompt;
      }
      this.activeTurn = { id: session.id, sessionId, permissionsPath, toolProxy, signal: controller.signal };
      const content = earlier && !historyOutOfBand ? `${earlier}\n\n${turnText}` : turnText;
      const input = { content, systemPrompt: sessionPrompt, attachments, sessionId, abortSignal: controller.signal };
      for await (const event of this.protocol.sendMessage(session, input)) {
        if (controller.signal.aborted) break;
        if (event.type === 'text' && event.content) {
          pendingText += event.content;
          yield { type: 'text', content: event.content };
        } else if (event.type === 'tool_call' && event.toolCall) {
          await flushText();
          const target = toolProxy && event.toolCall.name === AGY_PROXY_CALL
            ? resolveProxyTarget(event.toolCall.arguments) : undefined;
          const call = target ? { ...event.toolCall, ...target } : { ...event.toolCall, name: geminiMcpToolName(event.toolCall.name) };
          // The elicitation handler persists the answerable card and its result.
          if (this.presentQuestion && (call.name === 'Run ask_question' || call.name === 'ask_question')) continue;
          // These handlers publish a pending card under their own response ID.
          // Keep transport failures visible if the handler was never reached.
          const isHostPrompt = call.name === `mcp__${MCP_CORE}__AskUserQuestion`
            || call.name === `mcp__${MCP_CORE}__PromptForUserInput`
            || call.name === `mcp__${MCP_CORE}__developer_git_commit_proposal`;
          if (isHostPrompt && (call.result === undefined ||
              (typeof call.result === 'object' && call.result?.success === true))) continue;
          if (call.result !== undefined) {
            const result = typeof call.result === 'object' && call.result.success === false ? { ...call.result, isError: true } : call.result;
            await this.logAgentMessageBestEffort(sessionId, 'output', JSON.stringify({ name: call.name, args: call.arguments, result }), {
              metadata: { role: 'tool', toolUseId: call.id },
            });
          }
          const normalized = geminiMcpResult(call.name, call.result);
          yield { type: 'tool_call', toolCall: normalized !== undefined ? { ...call, result: normalized } : call };
        } else if (event.type === 'complete') {
          await flushText();
          yield { type: 'complete', isComplete: true, usage: event.usage, contextFillTokens: event.contextFillTokens, contextWindow: event.contextWindow };
        } else if (event.type === 'error') {
          throw new Error(event.error);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const detail = error instanceof Error ? error.message : String(error);
        const auth = /authentication required|unauthenticated|not authenticated|sign in|not logged in/i.test(detail);
        yield { type: 'error', isAuthError: auth, error: auth ? 'Run agy acp --login to sign in to Antigravity CLI.' : detail };
      }
    } finally {
      controller.abort(); // Settle an open form if the ACP process exits mid-question.
      await flushText();
      this.activeTurn = undefined;
      if (this.abortController === controller) this.abortController = null;
    }
  }

  destroy(): void {
    this.abort();
    this.currentAcpSessionId = undefined;
    this.connectedSessions.clear();
    this.protocol.destroy();
    super.destroy();
  }

  private async handleProtocolPermissionRequest(
    request: ACPToolPermissionRequest,
  ): Promise<{ decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' | 'always-all' }> {
    const ctx = this.activeTurn;
    if (!ctx || ctx.id !== request.sessionId || ctx.signal.aborted) return { decision: 'deny', scope: 'once' };
    const { permissionsPath } = ctx;
    const trust = BaseAgentProvider.trustChecker?.(permissionsPath);
    if (!trust?.trusted) return { decision: 'deny', scope: 'once' };
    if (trust.mode === 'bypass-all') {
      return { decision: 'allow', scope: 'once' };
    }
    // Discovery returns schemas that direct MCP clients already get via tools/list.
    if (ctx.toolProxy && request.toolName === `Run mcp_${MCP_CORE}_${MCP_PROXY_TOOL_NAMES.SEARCH}`) {
      return { decision: 'allow', scope: 'once' };
    }
    if (trust.mode === 'allow-all' && AGY_FILE_TOOLS.has(request.toolName)) {
      return { decision: 'allow', scope: 'once' };
    }

    const input = (
      request.toolInput && typeof request.toolInput === 'object' && !Array.isArray(request.toolInput)
        ? request.toolInput
        : {}
    ) as Record<string, unknown>;

    const proxyCall = ctx.toolProxy && request.toolName === AGY_PROXY_CALL;
    const target = proxyCall ? resolveProxyTarget(input) : undefined;
    if (proxyCall && !target) return { decision: 'deny', scope: 'once' };
    const toolName = target?.name ?? request.toolName;
    const toolInput = target?.arguments ?? input;

    if (permissionsPath) {
      const pattern = generateToolPattern(toolName, toolInput);
      if (
        BaseAgentProvider.permissionPatternChecker
        && await BaseAgentProvider.permissionPatternChecker(permissionsPath, pattern)
      ) {
        this.permissions.sessionApprovedPatterns.add(pattern);
        return { decision: 'allow', scope: 'once' };
      }
    }

    const authorization = await handleToolPermissionFallback(
      {
        permissions: this.permissions,
        logSecurity: (msg, data) => this.logSecurity(msg, data),
        logAgentMessage: (sid, content) =>
          this.logAgentMessage(sid, this.getProviderName(), 'output', content),
        emit: (event, payload) => this.emit(event, payload),
        pollForPermissionResponse: (sid, reqId, signal) =>
          this.pollForPermissionResponse(sid, reqId, signal),
        savePattern: BaseAgentProvider.permissionPatternSaver ?? undefined,
        logError: (msg, error) => console.error(msg, error),
      },
      {
        toolName,
        input: toolInput,
        options: { signal: ctx.signal, toolUseID: request.requestId },
        sessionId: ctx.sessionId,
        workspacePath: permissionsPath,
      },
    );

    return {
      decision: authorization.behavior === 'allow' ? 'allow' : 'deny',
      scope: 'once',
    };
  }
}
