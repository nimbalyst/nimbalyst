/**
 * Gemini agent provider, backed by the Antigravity CLI over ACP (`agy acp`).
 *
 * This is the only Gemini transport. Sessions saved with a desktop
 * language-server id (no `agy/` prefix) run on agy at the matching family and
 * effort; see `resolveTurnModel`. Without agy installed a turn yields an
 * install-required error and starts nothing.
 *
 * Auth rides agy's own sign-in (`agy login`). Nimbalyst stores no key for it
 * and reads no environment variable.
 */
import type { GrokAskUserQuestionHandler } from '../protocols/GrokACPProtocol';
import { geminiMcpProxyTarget, geminiMcpResult, geminiMcpToolName } from "../transcript/geminiMcpTool";
import { presentAgyQuestion } from './geminiAntigravity/agyQuestion';
import { execFile, type spawn } from 'node:child_process';
import { agyModelForDesktopId, isAntigravityCliModel } from '../agentCapabilities';
import { parseAgyLoginStatus, parseAgyUsageJson, type AgyLoginStatus, type AgyUsageSnapshot } from './geminiAntigravity/agyUsage';
import type { ProviderSessionData } from './ProviderSessionManager';
import { getCustomCliPath } from '../customCliPath';
import { listAgyModels, resolveAgyBinaryPath } from './geminiAntigravity/agyModels';
import { BaseAgentProvider } from './BaseAgentProvider';
import { CodexACPProtocol, type ACPAvailableCommand, type ACPToolPermissionRequest } from '../protocols/CodexACPProtocol';
import { parseLeadingSlashInvocation, workflowPromptForMessage } from './explicitWorkflowInvocation';
import { getMcpConfigService, isInternalToolProxy, isInternalMcpServerEnabled, areTrackerToolsEnabled, resolveTrackersWorkspacePath } from '../services/mcpServerConfig';
import { MCP_CORE, MCP_PROXY_TOOL_NAMES } from '../services/mcpTopology';
import type { MCPServerConfig } from '../../../types/MCPServerConfig';
import { generateToolPattern } from '../permissions/toolPermissionHelpers';
import { scrubProviderApiKeys } from '../providerApiKeyScrub';
import { handleToolPermissionFallback } from './claudeCode/toolAuthorization';
import { describeUnusableWorkspacePath } from './workspacePreconditions';
import { buildUserMessageAddition } from './documentContextUtils';
import { providerHistoryFromMessages } from '../transcript/providerHistory';
import { buildClaudeCodeSystemPrompt, buildMetaAgentSystemPrompt } from '../../prompt';
import type { ClaudeInstructionPreference } from '../../claudeInstructions';
import type { AIModel, AIProviderType, AgentToolDefinition, ChatAttachment, DocumentContext, Message, ProviderConfig, StreamChunk, ToolHandler } from '../types';

export const GEMINI_ANTIGRAVITY_PROVIDER: AIProviderType = 'antigravity-gemini-agent';

/** Timeout for the one-shot `agy usage` and `agy login --status` probes. */
const AGY_PROBE_TIMEOUT_MS = 15_000;

/**
 * Run an agy subcommand and resolve with its output and exit code. Never
 * rejects: a spawn failure or timeout resolves with `exitCode: -1`. An
 * explicit Promise rather than `promisify(execFile)`, whose custom
 * implementation bypasses test spies on `execFile`. Provider API keys are
 * scrubbed from the final map, as on agy's catalog and ACP launch paths.
 */
function runAgy(cli: string, args: string[], env: Record<string, string>): Promise<{ stdout: string; exitCode: number }> {
  return new Promise(resolve => {
    try {
      execFile(cli, args, { env: scrubProviderApiKeys({ ...process.env, ...env }), timeout: AGY_PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1) : 0;
          resolve({ stdout: String(stdout ?? ''), exitCode: code });
        });
    } catch {
      resolve({ stdout: '', exitCode: -1 });
    }
  });
}

function internalProxyKey(servers?: Record<string, MCPServerConfig>): string | undefined {
  return Object.entries(servers ?? {}).find(([, config]) => isInternalToolProxy(config))?.[0];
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
 * What a restricted session may not do on agy. `read` (an analyze child) runs
 * no commands and edits nothing; `write` edits but runs no commands; a
 * coordinator orchestrates through Nimbalyst's tools and leaves edits and
 * commands to its children, as on the other providers.
 */
export type AgyToolScope = 'read' | 'write' | 'coordinator';

const AGY_WRITE_TOOLS = new Set(['Edit', 'Write', 'ApplyPatch', 'NotebookEdit', 'MultiEdit']);
const AGY_WRITE_KINDS = new Set(['edit', 'delete', 'move']);

/**
 * True when `scope` excludes an agy tool. MCP calls (Nimbalyst's own tools,
 * through the proxy or directly) are never excluded: they are how a
 * coordinator spawns and how any session reports. agy tags those calls with
 * an `edit` kind, so they are recognized by name before the kind is read.
 */
export function agyScopeDenies(scope: AgyToolScope | undefined, toolName: string, toolKind?: string | null): boolean {
  if (!scope) return false;
  if (/^(?:Run )?mcp_/.test(toolName) || toolName.startsWith('mcp__')) return false;
  const runsCommand = toolKind === 'execute' || toolName === 'Bash';
  if (runsCommand) return true;
  if (scope === 'write') return false;
  return AGY_WRITE_TOOLS.has(toolName) || AGY_WRITE_KINDS.has(toolKind ?? '');
}

const AGY_SCOPE_INSTRUCTIONS: Record<AgyToolScope, string> = {
  read: 'Tool scope: read. This session cannot run commands or change files; those tool calls are refused. Do not claim to have built, run, or edited anything.',
  write: 'Tool scope: write. This session can read and edit files but cannot run commands; those tool calls are refused. Do not claim to have built, run, or tested anything.',
  coordinator: 'You coordinate through the Nimbalyst session tools. Edits and commands are refused in this session; hand that work to the sessions you create.',
};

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

export class GeminiCodingAgentProvider extends BaseAgentProvider {
  static readonly INSTALL_REQUIRED_MESSAGE =
    'Gemini runs on the Antigravity CLI (agy), which is not installed. Install it, then try again.';

  static readonly LOGIN_REQUIRED_MESSAGE = 'Run agy login to sign in to Antigravity CLI.';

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
  private activeTurn?: { id: string; sessionId: string; permissionsPath: string; proxyKey?: string; scope?: AgyToolScope; signal: AbortSignal };
  /** ACP session of this provider's most recent native turn; its catalog is what `getSlashCommands` reports. */
  private currentAcpSessionId?: string;
  /** Workspace each ACP session's catalog is cached under (the one agy ran in). */
  private readonly connectedSessions = new Map<string, { workspace: string; proxyKey?: string }>();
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
        workspace: options.workspacePath, proxyKey: internalProxyKey(options.mcpServers),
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

  getProviderName(): AIProviderType {
    return GEMINI_ANTIGRAVITY_PROVIDER;
  }

  async initialize(config: ProviderConfig): Promise<void> {
    this.config = config;
  }

  registerToolHandler(_handler: ToolHandler): void {
    // agy runs its own tools; Nimbalyst's arrive over MCP. Kept so the class
    // satisfies `AIProvider`.
  }

  /** Native commands for the current session; empty until agy publishes them. */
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
    return !this.currentAcpSessionId || !this.protocol.hasAvailableCommands(this.currentAcpSessionId);
  }

  private getSlashCommandDetails(): ACPAvailableCommand[] {
    if (!this.currentAcpSessionId) return [];
    return this.protocol.getAvailableCommands(this.currentAcpSessionId);
  }

  static configureCli(loadMcp: NonNullable<typeof this.loadMcp>, loadEnv: NonNullable<typeof this.loadEnv>, loadPath: () => string) {
    this.loadMcp = loadMcp;
    this.loadEnv = loadEnv;
    this.loadPath = loadPath;
  }

  static cliPath() {
    return getCustomCliPath('antigravity-gemini-agent') ?? resolveAgyBinaryPath({ enhancedPath: this.loadPath?.() });
  }

  private static childEnvironment() {
    const enhancedPath = this.loadPath?.();
    return { ...this.loadEnv?.(), ...(enhancedPath ? { PATH: enhancedPath } : {}) };
  }

  static async getModels(): Promise<AIModel[]> {
    const cli = this.cliPath();
    // Saved desktop language-server ids still run, mapped onto agy per turn.
    return cli ? listAgyModels(cli, this.childEnvironment()) : [];
  }

  static getDefaultModel(): string {
    return 'antigravity-gemini-agent:agy/default';
  }

  /** Account quota from `agy usage --json`; null when agy is missing or the output is unreadable. */
  static async readUsage(): Promise<AgyUsageSnapshot | null> {
    const cli = this.cliPath();
    if (!cli) return null;
    const { stdout, exitCode } = await runAgy(cli, ['usage', '--json'], this.childEnvironment());
    return exitCode === 0 ? parseAgyUsageJson(stdout) : null;
  }

  /** Sign-in state from `agy login --status`; signed out when agy is missing. */
  static async readLoginStatus(): Promise<AgyLoginStatus> {
    const cli = this.cliPath();
    if (!cli) return { signedIn: false };
    const { stdout, exitCode } = await runAgy(cli, ['login', '--status'], this.childEnvironment());
    return parseAgyLoginStatus(stdout, exitCode);
  }

  /**
   * The agy model this turn runs on. A desktop language-server id (no `agy/`),
   * saved before the language-server path was removed, runs as the matching
   * agy family at the effort the id names, else agy's default. Checked
   * against the cached agy catalog, never by spawning `agy models` on the
   * turn path.
   */
  private async resolveTurnModel(): Promise<{ model: string; effortLevel?: string }> {
    const model = this.config?.model?.replace(/^antigravity-gemini-agent:/, '');
    if (!model) return { model: 'agy/default' };
    if (isAntigravityCliModel(model)) return { model };
    const { ModelRegistry } = await import('../ModelRegistry');
    const offered = (ModelRegistry.getCachedModels('antigravity-gemini-agent') ?? [])
      .map(entry => entry.id)
      .filter(id => isAntigravityCliModel(id));
    const mapped = agyModelForDesktopId(model, offered);
    if (mapped) return { ...mapped, model: mapped.model.replace(/^antigravity-gemini-agent:/, '') };
    // Catalog not fetched yet: agy lists the same gemini-* keys the desktop does.
    if (!offered.length && /^gemini-/.test(model)) return { model: `agy/${model}` };
    return { model: 'agy/default' };
  }

  getProviderSessionData(sessionId: string): ProviderSessionData | null {
    return this.sessions.hasSession(sessionId) ? this.sessions.getProviderSessionData(sessionId) : null;
  }

  /** System prompt for one turn, from the session's frozen prompt inputs. */
  protected async buildTurnSystemPrompt(documentContext: DocumentContext | undefined, sessionId?: string): Promise<string> {
    const coreInstructions: ClaudeInstructionPreference | undefined = await this.getSessionCoreInstructions(sessionId);
    return buildClaudeCodeSystemPrompt({
      hasSessionNaming: isInternalMcpServerEnabled(),
      trackersEnabled: areTrackerToolsEnabled(resolveTrackersWorkspacePath(documentContext)),
      toolReferenceStyle: 'codex', sessionDirective: await this.getSessionDirective(sessionId),
      worktreePath: documentContext?.worktreePath, hasOutOfBandNaming: this.isNamedOutOfBand(sessionId, documentContext),
    }, coreInstructions);
  }

  async *sendMessage(
    message: string, documentContext?: DocumentContext, sessionId?: string,
    messages?: Message[], workspacePath?: string, attachments?: ChatAttachment[],
    _tools?: AgentToolDefinition[], _systemPrompt?: string,
  ): AsyncIterableIterator<StreamChunk> {
    if (!GeminiCodingAgentProvider.cliPath()) {
      yield { type: 'error', error: GeminiCodingAgentProvider.INSTALL_REQUIRED_MESSAGE, isAgyInstallRequired: true };
      return;
    }
    const turnModel = await this.resolveTurnModel();
    const model = turnModel.model;
    const workspaceError = describeUnusableWorkspacePath(workspacePath);
    if (!workspacePath || workspaceError || !sessionId) {
      yield { type: 'error', error: workspaceError ?? 'Antigravity CLI requires a workspace and a session.' };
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
      const isCoordinator = this.config?.agentRole === 'meta-agent' || await this.getAgentRole(sessionId) === 'meta-agent';
      const scope: AgyToolScope | undefined = isCoordinator ? 'coordinator'
        : documentContext?.agentToolScope === 'read' || documentContext?.agentToolScope === 'write' ? documentContext.agentToolScope
        : undefined;
      const basePrompt = isCoordinator
        ? buildMetaAgentSystemPrompt('codex', await this.getWorkflowPreset(sessionId), {
          provider: this.getProviderName(), model: this.config?.model ?? undefined, sessionDirective: await this.getSessionDirective(sessionId),
        })
        : await this.buildTurnSystemPrompt(documentContext, sessionId);
      const prompt = scope ? `${basePrompt}\n\n${AGY_SCOPE_INSTRUCTIONS[scope]}` : basePrompt;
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
        internalTransport: 'http', toolProxy: true, profile: isCoordinator ? 'meta-agent' : 'standard',
      });
      if (controller.signal.aborted) return;
      const prior = this.sessions.getSessionId(sessionId);
      // A chat saved on the removed desktop path has a transcript but no ACP thread.
      const history = prior ? [] : providerHistoryFromMessages(messages).filter(m => (m.role === 'user' || m.role === 'assistant') && m.content);
      if (history.at(-1)?.role === 'user' && history.at(-1)?.content.trim() === message.trim()) history.pop();
      const earlier = history.length
        ? 'Earlier conversation before switching to Antigravity CLI:\n' + JSON.stringify(history.map(({ role, content }) => ({ role, content })))
        : '';
      // A leading `/name` must stay first in the turn for agy to service it,
      // so its carried-over history rides with the system instructions
      // (appended at session/new) instead of in front of the command.
      const historyOutOfBand = !!earlier && !!parseLeadingSlashInvocation(message);
      const proxyKey = internalProxyKey(mcpServers);
      const instructions = proxyKey
        ? prompt + `\nFor Nimbalyst tools named in these instructions, use the ${proxyKey} server's tool_search to discover the tool, then pass its returned name and arguments_json to its call_tool.`
        : prompt;
      const sessionPrompt = historyOutOfBand ? `${instructions}\n\n${earlier}` : instructions;
      const key = model.slice(4);
      // agy 1.5.24 advertises `_meta.antigravity.systemPrompt.append`; the
      // protocol uses it at session/new and session/load when offered, so
      // the turn's text (and any `/command` in it) reaches agy first.
      const options = {
        workspacePath, mcpServers, model: key === 'default' ? undefined : key,
        // A scoped session runs in agy's `default` mode so every tool asks
        // first and the permission handler can refuse the ones the scope
        // excludes; `auto` would run them without asking.
        permissionMode: documentContext?.mode === 'planning' ? 'planning' : scope ? 'ask' : trust.mode ?? 'ask',
        systemPrompt: sessionPrompt,
        // The separate effort selector; applied as agy's `thought_level` and
        // clamped by the protocol to the levels the session offers.
        ...(this.config?.effortLevel ?? turnModel.effortLevel
          ? { raw: { effortLevel: this.config?.effortLevel ?? turnModel.effortLevel } } : {}),
      };
      const session = prior ? await this.protocol.resumeSession(prior, options) : await this.protocol.createSession(options);
      this.sessions.captureSessionId(sessionId, session.id);
      this.currentAcpSessionId = session.id;
      // An already-connected ACP session keeps the MCP config it accepted.
      const connectedProxyKey = this.connectedSessions.get(session.id)?.proxyKey;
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
      this.activeTurn = { id: session.id, sessionId, permissionsPath, proxyKey: connectedProxyKey, scope, signal: controller.signal };
      const content = earlier && !historyOutOfBand ? `${earlier}\n\n${turnText}` : turnText;
      const input = { content, systemPrompt: sessionPrompt, attachments, sessionId, abortSignal: controller.signal };
      for await (const event of this.protocol.sendMessage(session, input)) {
        if (controller.signal.aborted) break;
        if (event.type === 'text' && event.content) {
          pendingText += event.content;
          yield { type: 'text', content: event.content };
        } else if (event.type === 'tool_call' && event.toolCall) {
          await flushText();
          const target = connectedProxyKey && event.toolCall.name === `Run mcp_${connectedProxyKey}_${MCP_PROXY_TOOL_NAMES.CALL}`
            ? geminiMcpProxyTarget(event.toolCall.arguments) : undefined;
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
        yield auth
          // Not isAuthError: that flag means Claude's login, and it is persisted
          // with the row, so a reloaded transcript would show Claude's sign-in.
          ? { type: 'error', isAuthError: false, isAgyLoginRequired: true, error: GeminiCodingAgentProvider.LOGIN_REQUIRED_MESSAGE }
          : { type: 'error', isAuthError: false, error: detail };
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
    if (agyScopeDenies(ctx.scope, request.toolName, request.toolKind)) {
      this.logSecurity('[GeminiCodingAgentProvider] Denied a tool outside the session scope', {
        scope: ctx.scope, toolName: request.toolName, toolKind: request.toolKind,
      });
      return { decision: 'deny', scope: 'once' };
    }
    if (trust.mode === 'bypass-all') {
      return { decision: 'allow', scope: 'once' };
    }
    // Discovery returns schemas that direct MCP clients already get via tools/list.
    if (ctx.proxyKey && request.toolName === `Run mcp_${ctx.proxyKey}_${MCP_PROXY_TOOL_NAMES.SEARCH}`) {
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

    const proxyCall = ctx.proxyKey && request.toolName === `Run mcp_${ctx.proxyKey}_${MCP_PROXY_TOOL_NAMES.CALL}`;
    const target = proxyCall ? geminiMcpProxyTarget(input) : undefined;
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
