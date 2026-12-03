/**
 * Native coding sessions use agy/<model> IDs. Previously saved model IDs
 * continue through the language server and can reopen their original chats.
 */
import type { spawn } from 'node:child_process';
import { agentCapabilitiesForProviderType, isAntigravityCliModel } from '../agentCapabilities';
import { GeminiAntigravityProvider } from './GeminiAntigravityProvider';
import { listAgyModels, resolveAgyBinaryPath } from './geminiAntigravity/agyModels';
import { BaseAgentProvider } from './BaseAgentProvider';
import { CodexACPProtocol, type ACPToolPermissionRequest } from '../protocols/CodexACPProtocol';
import { getMcpConfigService, isInternalMcpServerEnabled, areTrackerToolsEnabled, resolveTrackersWorkspacePath } from '../services/mcpServerConfig';
import { MCP_CORE, MCP_HOST, MCP_TRACKERS, MCP_SITUATIONAL } from '../services/mcpTopology';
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
  private static loadMcp?: (workspacePath?: string) => Promise<Record<string, MCPServerConfig>>;
  private static loadEnv?: () => Record<string, string> | null;
  private static loadPath?: () => string;
  private activeTurn?: { id: string; sessionId: string; permissionsPath: string; signal: AbortSignal };
  private readonly protocol: CodexACPProtocol;

  constructor(spawnProcess?: typeof spawn) {
    super();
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
      onPermissionRequest: request => this.handleProtocolPermissionRequest(request),
    });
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
        internalTransport: 'http', toolAllowlist: AGY_MCP_TOOL_ALLOWLIST,
      });
      if (controller.signal.aborted) return;
      const prior = this.sessions.getSessionId(sessionId);
      const key = model.slice(4);
      const options = {
        workspacePath, mcpServers, model: key === 'default' ? undefined : key,
        permissionMode: documentContext?.mode === 'planning' ? 'planning' : trust.mode ?? 'ask',
      };
      const session = prior ? await this.protocol.resumeSession(prior, options) : await this.protocol.createSession(options);
      this.sessions.captureSessionId(sessionId, session.id);
      if (controller.signal.aborted) return;
      this.activeTurn = { id: session.id, sessionId, permissionsPath, signal: controller.signal };
      // A chat switching from the desktop model has a transcript but no ACP thread.
      const history = prior ? [] : (messages ?? []).filter(m => (m.role === 'user' || m.role === 'assistant') && m.content);
      if (history.at(-1)?.role === 'user' && history.at(-1)?.content.trim() === message.trim()) history.pop();
      const content = history.length
        ? 'Earlier conversation before switching to Antigravity CLI:\n' + JSON.stringify(history.map(({ role, content }) => ({ role, content }))) + '\n\n' + messageWithContext
        : messageWithContext;
      const input = { content, systemPrompt: prompt, attachments, sessionId, abortSignal: controller.signal };
      for await (const event of this.protocol.sendMessage(session, input)) {
        if (controller.signal.aborted) break;
        if (event.type === 'text' && event.content) {
          pendingText += event.content;
          yield { type: 'text', content: event.content };
        } else if (event.type === 'tool_call' && event.toolCall) {
          await flushText();
          const call = event.toolCall;
          if (call.result !== undefined) {
            const result = typeof call.result === 'object' && call.result.success === false ? { ...call.result, isError: true } : call.result;
            await this.logAgentMessageBestEffort(sessionId, 'output', JSON.stringify({ name: call.name, args: call.arguments, result }), {
              metadata: { role: 'tool', toolUseId: call.id },
            });
          }
          yield { type: 'tool_call', toolCall: call };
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
      await flushText();
      this.activeTurn = undefined;
      if (this.abortController === controller) this.abortController = null;
    }
  }

  destroy(): void {
    this.abort();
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
    if (trust.mode === 'allow-all' && AGY_FILE_TOOLS.has(request.toolName)) {
      return { decision: 'allow', scope: 'once' };
    }

    const input = (
      request.toolInput && typeof request.toolInput === 'object' && !Array.isArray(request.toolInput)
        ? request.toolInput
        : {}
    ) as Record<string, unknown>;

    if (permissionsPath) {
      const pattern = generateToolPattern(request.toolName, input);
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
        toolName: request.toolName,
        input,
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
