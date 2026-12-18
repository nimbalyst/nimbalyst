import { managedClaudeEnvironment } from '../../../../electron/managedClaudeEnvironment';
/**
 * Builds the SDK options object for a Claude Code query() call.
 *
 * Consolidates all the configuration loading, environment setup, session
 * resumption, tool restrictions, and prompt construction that happens
 * before the streaming loop begins.
 */

import type { ContentBlockParam, TextBlockParam, MessageParam } from '@anthropic-ai/sdk/resources';
// Type-only, so it is erased at build time and the SDK stays dynamically
// loaded. #1361 shipped a 20-version SDK jump whose compatibility could only be
// verified by diffing the .d.ts by hand, because this object was `any`. Bound to
// the SDK's own type, a removed or renamed option fails typecheck at the next
// bump instead of silently becoming a no-op at runtime.
import type { HookCallback, HookJSONOutput, Options as ClaudeAgentSdkOptions, SettingSource } from '@anthropic-ai/claude-agent-sdk';
import path from 'path';
import { getHostEnvironment } from '../../../../host/hostEnvironment';
import { ClaudeCodeDeps, type LateAnswerBatch } from './dependencyInjection';
import { CLAUDE_TASK_TOOLS, createClaudeSystemPrompt } from './sdkCompatibility';
import { INTERNAL_MCP_TOOLS } from './toolPolicy';
import { wantsPromptSuggestion } from './promptSuggestionWait';
import { resolveClaudeAgentCliPath } from './cliPathResolver';
import { hasEnterpriseManagedMcpConfig } from './enterpriseMcpConfig';
import { canDisableClaudeThinking } from '../../../modelConstants';
import { behavesAsVariantForModelId } from '../../../claudeCustomModels';
import { type ThinkingMode } from '../../effortLevels';

type SessionMode = 'planning' | 'agent' | 'auto' | undefined;

type SDKUserMessage = {
  type: 'user';
  message: MessageParam;
  parent_tool_use_id: string | null;
  /** 'next' folds the message into a running turn at the next model request. */
  priority?: 'now' | 'next' | 'later';
  origin?: { kind: 'human' };
  /** The CLI stamps the reply to this message with it (`user_message_uuid`). */
  uuid?: string;
};

export interface BuildSdkOptionsDeps {
  resolveModelVariant: () => string;
  getMcpServersSnapshot: (params: {
    sessionId?: string;
    workspacePath: string;
    profile?: 'standard' | 'meta-agent';
  }) => Promise<Record<string, any>>;
  createCanUseToolHandler: (sessionId?: string, workspacePath?: string, permissionsPath?: string) => any;
  toolHooksService: {
    createPreToolUseHook: () => any;
    createPostToolUseHook: () => any;
    createPermissionDeniedHook: () => any;
  };
  teammateManager: {
    lastUsedCwd?: string | undefined;
    lastUsedSessionId?: string | undefined;
    lastUsedPermissionsPath?: string | undefined;
    packagedBuildOptions?: any;
    resolveTeamContext: (sessionId?: string) => Promise<string | undefined>;
  };
  sessions: { getSessionId: (sessionId: string) => string | null | undefined };
  config: { model?: string; apiKey?: string; effortLevel?: string; thinkingMode?: ThinkingMode };
  abortController: AbortController;
  /**
   * True when an enterprise `managed-mcp.json` forbids passing MCP servers at
   * all (NIM-2372). Injectable for tests; defaults to the real filesystem probe.
   */
  hasEnterpriseMcpLockdown?: () => boolean;
}

export interface BuildSdkOptionsParams {
  message: string;
  workspacePath: string;
  sessionId?: string;
  documentContext?: any;
  settingsEnv: Record<string, string>;
  shellEnv: Record<string, string>;
  systemPrompt: string;
  currentMode: SessionMode;
  imageContentBlocks: ContentBlockParam[];
  documentContentBlocks: ContentBlockParam[];
  permissionsPath?: string;
  mcpConfigWorkspacePath?: string;
  isMetaAgent?: boolean;
  controlOnly?: boolean;
}

/**
 * Controls the lifetime of the prompt AsyncIterable so the SDK keeps the
 * binary's stdin pipe open for the duration of the turn. Calling end() lets
 * the generator return, which in turn lets the SDK call transport.endInput()
 * and close stdin normally.
 *
 * We always use an AsyncIterable prompt (never a bare string) so the SDK
 * sets isSingleUserTurn=false and does NOT preemptively close stdin when
 * `type: 'result'` arrives -- that forced close is the root cause of the
 * "Tool permission request failed: Error: Stream closed" errors on turns
 * where the binary emits a late can_use_tool after result.
 *
 * See nimbalyst-local/plans/stream-closed-native-binary-investigation.md
 * for full root cause and history of the previous reverted attempt.
 */
export interface PromptStreamController {
  end(reason: string): void;
  isEnded(): boolean;
  /**
   * Deliver another user message on the same open stream. Returns false once
   * the stream has ended. Used to hand a follow-up to a query that a
   * background shell is keeping alive (see ClaudeCodeProvider drain handoff).
   */
  push(message: SDKUserMessage): boolean;
  /**
   * Push a message and resolve true once the SDK has taken it, which is when
   * it asks for the following one: by then it has written this one to the
   * CLI. Resolves false if the stream has ended, or if the SDK has not taken
   * the message within `timeoutMs`, in which case it is withdrawn.
   */
  deliver(message: SDKUserMessage, timeoutMs: number): Promise<boolean>;
}

export interface BuildSdkOptionsResult {
  options: ClaudeAgentSdkOptions;
  promptInput: AsyncIterable<SDKUserMessage>;
  promptController: PromptStreamController;
  helperMethod: 'native' | 'custom';
}

export function createPersistentPromptStream(
  initialMessage?: SDKUserMessage,
): { iterable: AsyncIterable<SDKUserMessage>; controller: PromptStreamController } {
  let ended = false;
  const pushed: Array<{ message: SDKUserMessage; taken?: () => void }> = [];
  let wake: (() => void) | null = null;
  const signal = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };

  async function* generator(): AsyncGenerator<SDKUserMessage> {
    if (initialMessage) yield initialMessage;
    // Block here so the SDK's streamInput() doesn't finish iterating and
    // doesn't call transport.endInput() to close the binary's stdin. The
    // ClaudeCodeProvider arms a grace-period timer on the first `result`
    // chunk and calls controller.end() to release us; safety nets in
    // sendMessage's finally block and abort() ensure we always exit.
    while (true) {
      if (pushed.length > 0) {
        const entry = pushed.shift()!;
        yield entry.message;
        // Resumed by the SDK's request for the next message.
        entry.taken?.();
        continue;
      }
      if (ended) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }

  return {
    iterable: generator(),
    controller: {
      end: (_reason: string) => {
        if (ended) return;
        // console.log(`[CLAUDE-CODE] PromptStreamController.end(reason="${_reason}")`);
        ended = true;
        signal();
      },
      isEnded: () => ended,
      push: (message: SDKUserMessage) => {
        if (ended) return false;
        pushed.push({ message });
        signal();
        return true;
      },
      deliver: (message: SDKUserMessage, timeoutMs: number) => {
        if (ended) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
          const entry = {
            message,
            taken: () => {
              clearTimeout(timer);
              resolve(true);
            },
          };
          const timer = setTimeout(() => {
            const index = pushed.indexOf(entry);
            // Already handed to the SDK: it was written, so count it.
            if (index === -1) return resolve(true);
            pushed.splice(index, 1);
            resolve(false);
          }, timeoutMs);
          pushed.push(entry);
          signal();
        });
      },
    },
  };
}

/** How long the SDK may take to pick up the message before it is withdrawn. */
const DELIVERY_TIMEOUT_MS = 2_000;

/**
 * A widget answer that reaches no live waiter while the turn is running is
 * queued, not sent, because a send would replace the running turn. Left in
 * the queue it waits for the turn to end, which in a long turn means the agent
 * works on without the user's reply. This hook hands it to the running turn at
 * its next tool boundary instead.
 *
 * It goes in as a user message with priority 'next', which Claude Code reads
 * in the same turn once the running tool calls finish. Hook `additionalContext`
 * is not usable for this: it is attached to the tool result, and the model
 * rightly ignores "the user answered" text that arrives inside a tool result
 * (seen in a live run on 2026-11-09).
 *
 * PostToolBatch fires after a batch's tool calls resolve and before the next
 * model request. The message is handed to the SDK before this hook replies,
 * so it reaches the CLI first and the next request carries it; the turn
 * cannot end in between. A turn that makes no further tool calls leaves the
 * answer to the queue at turn end, as before.
 */
export function createLateAnswerHook(
  sessionId: string | undefined,
  getPromptStream: () => PromptStreamController | null,
): HookCallback {
  return async (input): Promise<HookJSONOutput> => {
    const load = ClaudeCodeDeps.lateAnswerLoader;
    const stream = getPromptStream();
    // A sub-agent's batch carries agent_id. The answer is the lead's.
    if (!sessionId || !load || input.agent_id || !stream || stream.isEnded()) return {};

    let batch: LateAnswerBatch | null;
    try {
      batch = await load(sessionId);
    } catch (error) {
      // The answers stay queued for the turn end; never fail the batch over them.
      console.warn(`[CLAUDE-CODE] Could not read queued answers for the running turn of ${sessionId}:`, error);
      return {};
    }
    if (!batch) return {};

    const delivered = await stream.deliver({
      type: 'user',
      message: { role: 'user', content: batch.text },
      parent_tool_use_id: null,
      priority: 'next',
      origin: { kind: 'human' },
    }, DELIVERY_TIMEOUT_MS);
    console.log(`[CLAUDE-CODE] Queued answers ${delivered ? 'handed to' : 'could not reach'} the running turn of ${sessionId}`);
    await batch.settle(delivered).catch((error) => {
      console.error(`[CLAUDE-CODE] Could not settle queued answers for ${sessionId} (delivered=${delivered}):`, error);
    });
    return {};
  };
}

/**
 * Resolve the SDK `permissionMode` from the session mode.
 *
 * - `planning` -> `plan` (SDK enforces read-only planning, scoped to plan file)
 * - `auto` -> `auto` (SDK classifier approves safe ops silently and escalates
 *   destructive or uncertain ones through `canUseTool` to the regular
 *   permission prompt; silent auto-deny only fires for SDK-level deny rules
 *   or `dontAsk` mode, not as the classifier's default response to risky tools)
 * - everything else (incl. `agent` and `undefined`) -> `default`
 *
 * See issue #371 and @anthropic-ai/claude-agent-sdk PermissionMode.
 */
export function resolvePermissionMode(
  currentMode: SessionMode
): 'plan' | 'auto' | 'default' {
  if (currentMode === 'planning') return 'plan';
  if (currentMode === 'auto') return 'auto';
  return 'default';
}

export async function buildSdkOptions(
  deps: BuildSdkOptionsDeps,
  params: BuildSdkOptionsParams
): Promise<BuildSdkOptionsResult> {
  const {
    resolveModelVariant,
    getMcpServersSnapshot,
    createCanUseToolHandler,
    toolHooksService,
    teammateManager,
    sessions,
    config,
    abortController,
    hasEnterpriseMcpLockdown = hasEnterpriseManagedMcpConfig,
  } = deps;

  const mcpLockdown = hasEnterpriseMcpLockdown();

  const {
    message,
    workspacePath,
    sessionId,
    documentContext,
    settingsEnv,
    shellEnv,
    systemPrompt,
    currentMode,
    imageContentBlocks,
    documentContentBlocks,
    permissionsPath,
    mcpConfigWorkspacePath,
    isMetaAgent,
    controlOnly,
  } = params;

  let helperMethod: 'native' | 'custom' = 'native';

  // Determine which settings sources to use based on user preferences
  let settingSources: SettingSource[] = ['local'];
  if (ClaudeCodeDeps.claudeCodeSettingsLoader) {
    try {
      const ccSettings = await ClaudeCodeDeps.claudeCodeSettingsLoader();
      if (ccSettings.userCommandsEnabled) {
        settingSources.push('user');
      }
      if (ccSettings.projectCommandsEnabled) {
        settingSources.push('project');
      }
    } catch (error) {
      console.warn('[CLAUDE-CODE] Failed to load Claude Code settings, using defaults:', error);
      settingSources = ['user', 'project', 'local'];
    }
  } else {
    settingSources = ['user', 'project', 'local'];
  }

  const enhancedPath = ClaudeCodeDeps.enhancedPathLoader?.() || undefined;
  const customPath = ClaudeCodeDeps.customClaudeCodePathLoader?.(workspacePath) || '';
  let resolvedBinaryPath: string | undefined;
  try {
    resolvedBinaryPath = await resolveClaudeAgentCliPath(enhancedPath);
  } catch (err) {
    // NIM-1573: In packaged builds there is no SDK self-resolve fallback --
    // letting pathToClaudeCodeExecutable become undefined makes the native SDK
    // emit a misleading "does not match this system's libc ... musl"
    // ReferenceError (e.g. after an interrupted CLI self-update orphaned the
    // bundled binary). Fail honestly with resolveClaudeAgentCliPath's
    // "repair Nimbalyst" message instead, so the provider's catch surfaces it
    // verbatim. In dev the SDK resolves its own native binary via
    // require.resolve, so a failure here is non-fatal; a user-configured custom
    // path also overrides.
    if (getHostEnvironment().isPackaged() && !customPath) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    resolvedBinaryPath = undefined;
  }
  const effectivePath = customPath || resolvedBinaryPath;
  // console.log(`[CLAUDE-CODE] Binary path: custom=${customPath || '(none)'} resolved=${resolvedBinaryPath ?? '(none)'} effective=${effectivePath ?? '(none)'}`);
  const resolvedModel = resolveModelVariant();
  const explicitOnly = getHostEnvironment().agentConfiguration === 'explicit-only';

  // The late-answer hook needs this query's prompt stream, which is created
  // after the options below.
  let promptStreamForHooks: PromptStreamController | null = null;
  const options: ClaudeAgentSdkOptions = {
    pathToClaudeCodeExecutable: effectivePath,
    // NOTE: this `append` string is re-sent on EVERY resumed turn and sits at
    // the front of the prompt-cache prefix. It MUST be byte-identical across a
    // session's turns — any per-turn variation (e.g. a naming section that flips
    // once the agent names the session) forces a system_changed cache miss on
    // the whole prefix. See ClaudeCodeProvider.buildSystemPrompt / NIM-1988.
    systemPrompt: createClaudeSystemPrompt(systemPrompt, isMetaAgent),
    // Meta-agent tool availability is restricted by its profile in turnPrologue.
    // INTERNAL_MCP_TOOLS are CLI allow rules too, not only canUseTool decisions:
    // a forked command (e.g. /review) cannot prompt, so the CLI denies "ask"
    // tools there without ever calling canUseTool (NIM-7758).
    ...(!isMetaAgent && { allowedTools: [...CLAUDE_TASK_TOOLS, ...INTERNAL_MCP_TOOLS] }),
    settingSources: explicitOnly ? [] : settingSources,
    // Agent Features toggle, human-sent prompts only. The SDK then emits one `prompt_suggestion`
    // frame after each turn's `result`; see promptSuggestionWait.ts for how it is read.
    ...(!controlOnly && wantsPromptSuggestion(ClaudeCodeDeps.promptSuggestionsEnabledLoader?.() === true, documentContext)
      ? { promptSuggestions: true }
      : {}),
    // Claude in Chrome: the CLI only registers its browser MCP server when started
    // with --chrome; a project settings file cannot turn it on. Headless
    // explicit-only runs never get the user's real browser.
    ...(!explicitOnly && ClaudeCodeDeps.claudeInChromeEnabledLoader?.() === true
      ? { extraArgs: { chrome: null } }
      : {}),
    // Headless provisioned servers must not be merged with repository or user discovery.
    ...(explicitOnly && !mcpLockdown ? { strictMcpConfig: true } : {}),
    // NIM-1988: this is the provider-owned, first-build snapshot, not a live
    // config read. The SDK rebuilds the API tool prefix on resumed turns, so a
    // server appearing/disappearing here would force a tools_changed miss over
    // the whole cached conversation. Do not move the live McpConfigService read
    // back into this per-turn builder; ClaudeCodeProvider freezes it once.
    // NIM-2372: no `strictMcpConfig`. It made the SDK ignore its own discovery
    // (~/.claude.json, project .mcp.json, enterprise config, claude.ai
    // connectors), which silently stripped every account connector and hard-
    // failed on managed machines. Nimbalyst's off-toggle is written into Claude
    // Code's own `disabledMcpServers` instead — see claudeCodeDisabledServers.ts.
    //
    // Under an enterprise MCP lockdown the binary rejects ANY dynamically-passed
    // server (the SDK serializes this map into `--mcp-config`), so we pass none
    // and the session runs on the enterprise's servers alone.
    mcpServers: mcpLockdown
      ? {}
      : await getMcpServersSnapshot({
          sessionId,
          workspacePath: mcpConfigWorkspacePath || workspacePath,
          profile: isMetaAgent ? 'meta-agent' : 'standard',
        }),
    cwd: workspacePath,
    abortController,
    model: resolvedModel,
    // IMPORTANT: Do NOT add manual tool restrictions or prompt injections for plan mode here.
    // The SDK's `permissionMode: 'plan'` natively enforces planning restrictions (scopes
    // Write to the plan file only). Manual filtering was removed in favour of this approach.
    //
    // `permissionMode: 'auto'` delegates decisions to the SDK's classifier. The
    // classifier approves safe operations silently and ESCALATES destructive or
    // uncertain ones to `canUseTool` (which renders the normal permission prompt
    // for the user). It does not silently deny destructive tools by default --
    // silent auto-deny is reserved for SDK-level deny rules / dontAsk mode.
    // Because escalation still hits `canUseTool`, Nimbalyst's workspace rules
    // (allow-all / bypass-all in immediateToolDecision.ts) continue to apply on
    // the escalation path.
    permissionMode: resolvePermissionMode(currentMode),
    // When plan tracking is enabled, direct plan files to the project's plans folder
    // (relative to cwd). This applies whenever the agent enters plan mode, even mid-session.
    settings: {
      ...(ClaudeCodeDeps.planTrackingEnabled && { plansDirectory: 'nimbalyst-local/plans' }),
      // Nimbalyst renders its own AskUserQuestion widget and waits for a real
      // human answer, so the CLI's idle auto-continue -- which fills in
      // whatever options are selected so far and hands them back as if a
      // person had chosen them -- must never run. The SDK's own default is
      // already 'never'; pinning it stops an inherited user or enterprise
      // settings file from turning it on underneath us. See #1549.
      askUserQuestionTimeout: 'never' as const,
    },
    canUseTool: createCanUseToolHandler(sessionId, workspacePath, permissionsPath),
    hooks: {
      // The plan/question dialogs block inside this hook until the user
      // answers. Without an explicit timeout the CLI kills it after 600s and
      // the dialog vanishes while the user is away (seconds, not ms).
      'PreToolUse': [{ hooks: [toolHooksService.createPreToolUseHook()], timeout: 86400 }],
      'PostToolUse': [{ hooks: [toolHooksService.createPostToolUseHook()] }],
      // Widget answers queued while this turn runs, delivered before the next
      // model request instead of after the turn ends.
      ...(!controlOnly && { 'PostToolBatch': [{ hooks: [createLateAnswerHook(sessionId, () => promptStreamForHooks)] }] }),
      // PermissionDenied fires when the SDK denies a tool call without
      // escalating through canUseTool (auto-mode classifier confident deny,
      // headless auto-deny, deny rules, dontAsk mode). In auto-mode sessions
      // we mirror the Claude Code CLI behaviour and re-prompt the user
      // instead of leaving the call dead -- returning `retry: true` from the
      // hook causes the SDK to re-run the original tool call.
      'PermissionDenied': [{ hooks: [toolHooksService.createPermissionDeniedHook()] }],
    },
  };

  if (explicitOnly) {
    // These channels are separate from filesystem settings. Assign through the
    // SDK Options type so incompatible SDK changes are caught at compilation.
    options.skills = [];
    options.agents = {};
    options.plugins = [];
  }

  if (config.thinkingMode === 'disabled') {
    // A custom gateway model is judged by the model it behaves as.
    if (canDisableClaudeThinking(behavesAsVariantForModelId(config.model) ?? resolvedModel)) {
      options.thinking = { type: 'disabled' as const };
    } else {
      console.warn(`[CLAUDE-CODE] Extended thinking cannot be disabled for model "${resolvedModel}"; omitting SDK thinking option.`);
    }
  }

  if (currentMode === 'planning') {
    console.log('[CLAUDE-CODE] Plan mode active: delegating tool restrictions to SDK permissionMode=plan');
  } else if (currentMode === 'auto') {
    console.log('[CLAUDE-CODE] Auto mode active: SDK classifier handling permission decisions');
  }

  // Capture lead config for teammate spawning
  teammateManager.lastUsedCwd = workspacePath;
  teammateManager.lastUsedSessionId = sessionId;
  teammateManager.lastUsedPermissionsPath = permissionsPath;

  // Load extension plugins
  if (!explicitOnly && ClaudeCodeDeps.extensionPluginsLoader) {
    try {
      const extensionPlugins = await ClaudeCodeDeps.extensionPluginsLoader(workspacePath);
      if (extensionPlugins.length > 0) {
        options.plugins = extensionPlugins;
      }
    } catch (error) {
      console.warn('[CLAUDE-CODE] Failed to load extension plugins:', error);
    }
  }

  // Add additional directories based on workspace context
  if (ClaudeCodeDeps.additionalDirectoriesLoader) {
    try {
      const additionalDirs = ClaudeCodeDeps.additionalDirectoriesLoader(workspacePath);
      if (additionalDirs.length > 0) {
        options.additionalDirectories = additionalDirs;
      }
    } catch (error) {
      console.warn('[CLAUDE-CODE] Failed to load additional directories:', error);
    }
  }

  // Set up environment variables.
  // Strip API keys from every env source we compose so we never silently use
  // a key the user didn't explicitly configure in Nimbalyst settings. A user's
  // .env file with ANTHROPIC_API_KEY was picked up here and billed their
  // personal Anthropic account $100+.
  //
  // Defense-in-depth: the main-process bootstrap already deletes these from
  // process.env before any code runs, and we also strip them from shell/settings
  // overlays here. Do not set ANTHROPIC_API_KEY='' for login-based sessions:
  // the Claude native binary treats the mere presence of that variable as an
  // API-key auth signal, which can shadow a valid OAuth/CLI login and produce
  // "Authentication failed" even though accountInfo() succeeds in settings.
  // Preserve only OS/runtime locations for a headless child. Repository MCP,
  // hooks, endpoint overrides and unrelated host credentials are not inputs.
  const platformKeys = new Set([
    'PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'USER', 'LOGNAME', 'SHELL',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO',
    'APPDATA', 'LOCALAPPDATA', 'SYSTEMDRIVE', 'HOMEDRIVE', 'HOMEPATH',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'OS',
  ]);
  const inheritedEnv = explicitOnly
    ? Object.fromEntries(Object.entries(process.env).filter(([key]) => platformKeys.has(key.toUpperCase())))
    : process.env;
  const { ANTHROPIC_API_KEY: _envAnthropicKey, OPENAI_API_KEY: _envOpenaiKey, ...sanitizedProcessEnv } = inheritedEnv;
  const { ANTHROPIC_API_KEY: _shellAnthropicKey, OPENAI_API_KEY: _shellOpenaiKey, ...sanitizedShellEnv } = explicitOnly ? {} : shellEnv;
  const { ANTHROPIC_API_KEY: _settingsAnthropicKey, OPENAI_API_KEY: _settingsOpenaiKey, ...sanitizedSettingsEnv } = explicitOnly ? {} : settingsEnv;

  const enableAgentTeams = sanitizedSettingsEnv.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS === '1';
  const env: any = managedClaudeEnvironment({
    ...sanitizedProcessEnv,
    ...sanitizedShellEnv,
    ...sanitizedSettingsEnv,
    // 'true' = unconditional tool-search deferral: every MCP tool defers
    // regardless of the model's context window, except the core subset marked
    // always-load via per-tool _meta (CORE_ALWAYS_LOAD_TOOLS). The CLI's `auto:N` mode is all-or-nothing against a
    // threshold of N% of the context window (integer N only), so the previous
    // `auto:2` default meant a 20K-token eager floor on 1M-context models —
    // any tool corpus under that loaded entirely upfront on every session.
    // Default only — a user-set ENABLE_TOOL_SEARCH (settings env vars, shell,
    // or process env) must win, otherwise the `ENABLE_TOOL_SEARCH = false`
    // remediation that buildBedrockToolErrorGuidance tells users to apply is
    // silently clobbered. (NIM-1475)
    ...(sanitizedProcessEnv.ENABLE_TOOL_SEARCH == null &&
      sanitizedShellEnv.ENABLE_TOOL_SEARCH == null &&
      sanitizedSettingsEnv.ENABLE_TOOL_SEARCH == null && {
        ENABLE_TOOL_SEARCH: 'true',
      }),
    // The bundled SDK at assistant.mjs sets CLAUDE_CODE_ENTRYPOINT to "sdk-ts"
    // when not already set in the environment. Anthropic's backend treats
    // `cli` traffic as first-party and `sdk-ts` traffic as third-party,
    // which puts the latter into a deprioritized lane that gets throttled
    // first under load. Users on Pro/Max OAuth report rate-limit errors when
    // running Nimbalyst alongside the standalone Claude Code CLI even at low
    // usage; setting this to `cli` aligns Nimbalyst's classification with
    // the official CLI and removes that asymmetry. The user can still
    // override via their own env var if they want the original sdk-ts label.
    ...(sanitizedProcessEnv.CLAUDE_CODE_ENTRYPOINT == null && { CLAUDE_CODE_ENTRYPOINT: 'cli' }),
    // The CLI reports whether it is working (session_state_changed). By default
    // the SDK consumes those reports itself; this passes them on too, without
    // changing what the SDK does with them. ClaudeCodeProvider reads them to
    // tell a CLI that started no turn about a settled background task from one
    // that is still working on it (#1946, #2079).
    ...(sanitizedProcessEnv.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS == null && { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }),
    // The Claude CLI currently defaults to xhigh when this variable is absent.
    // Always forward a resolved Nimbalyst selection, including "high", so the
    // effort shown in the selector matches the request sent to the CLI.
    ...(config.effortLevel && {
      CLAUDE_CODE_EFFORT_LEVEL: config.effortLevel
    }),
    // The bundled claude binary runs a per-tool idle-timeout watchdog (default
    // 300s) over MCP servers whose transport is http/sse/ws. ALL Nimbalyst
    // in-app MCP servers use SSE, and the interactive input tools
    // (PromptForUserInput, AskUserQuestion) block indefinitely waiting for the
    // human — so the watchdog aborts them at 300s and the prompt collapses
    // (#758). Our SSE servers are local in-process, so a "hung" tool is our own
    // bug rather than a flaky network the watchdog guards against; disable it
    // by default. A user-set value (settings/shell/process env) still wins.
    ...(sanitizedProcessEnv.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT == null &&
      sanitizedShellEnv.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT == null &&
      sanitizedSettingsEnv.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT == null && {
        CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
      }),
    // #1177: Suppress the CLI's own "git status at the start of the
    // conversation" block. That block is rebuilt from the LIVE working tree by
    // every CLI process and injected at the head of the conversation, and it is
    // never persisted to the transcript, so `--resume` always regenerates it.
    // Nimbalyst runs each user turn as a separate process, so in an agentic
    // session -- where the agent itself edits files between turns -- the block
    // differs on most turns and every message block behind it is a cache miss.
    // Measured over 19,073 local turns: 62.8% full-prefix rewrite on resume
    // turns against 0.4% on in-process turns, carrying ~63% of all cache-write
    // tokens. Cache writes bill at 1.25x base input where reads bill at 0.1x.
    // The equivalent context is re-added as a FROZEN section resolved once per
    // session (see buildClaudeCodeSystemPrompt's gitContext) so it cannot move
    // between turns. Default only -- a user-set value (settings/shell/process
    // env) still wins, so anyone who wants the CLI's live snapshot back can
    // have it.
    ...(sanitizedProcessEnv.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS == null &&
      sanitizedShellEnv.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS == null &&
      sanitizedSettingsEnv.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS == null && {
        CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
      }),
  });

  // NIM-376: Overlay enhanced PATH so the Claude Code SDK can find stdio MCP
  // subprocess binaries (`npx`, `uvx`, `docker`, ...) when Nimbalyst is launched
  // from Dock/Finder. GUI-launched Electron on macOS has a minimal PATH
  // (/usr/bin:/bin:/usr/sbin:/sbin) that doesn't include Homebrew/nvm/volta,
  // and CLIManager's cachedShellEnvironment deliberately strips PATH so
  // shellEnv can't contribute it either.
  if (enhancedPath) {
    env.PATH = enhancedPath;
  }

  // NIM-838: On Windows, force HOME to mirror USERPROFILE so the native binary
  // resolves the same ~/.claude root on every spawn, regardless of whether its
  // internal logic prefers HOME (Unix-style) or USERPROFILE. process.env on
  // Windows usually has USERPROFILE but no HOME, leaving the binary to make a
  // platform-specific choice; a mismatch between turn-1 write and turn-2 read
  // would manifest exactly as the resume failures we're seeing.
  if (process.platform === 'win32') {
    const winHome = env.USERPROFILE || process.env.USERPROFILE;
    if (winHome) {
      env.HOME = winHome;
      env.USERPROFILE = winHome;
    }
  }

  if (enableAgentTeams) {
    env.CLAUDE_CODE_ENABLE_TASKS = '1';
  }

  const effectiveTeamContext = enableAgentTeams
    ? await teammateManager.resolveTeamContext(sessionId)
    : undefined;

  if (effectiveTeamContext) {
    env.CLAUDE_CODE_TEAM_NAME = effectiveTeamContext;
    env.CLAUDE_CODE_TASK_LIST_ID = effectiveTeamContext;
    env.CLAUDE_CODE_AGENT_ID = `team-lead@${effectiveTeamContext}`;
    env.CLAUDE_CODE_AGENT_NAME = 'team-lead';
    env.CLAUDE_CODE_AGENT_TYPE = 'team-lead';
  }

  // Production packaged build setup.
  // The env built above already starts from process.env (with API keys stripped).
  // The native binary only needs HOME/USERPROFILE (already in process.env) to
  // find ~/.claude/. We no longer overlay setupClaudeCodeEnvironment() because
  // it was designed for the old Node.js execution path and its Object.assign
  // clobbered our sanitized env.
  if (getHostEnvironment().isPackaged()) {
    if (customPath) {
      helperMethod = 'custom';
    } else {
      console.log(`[ClaudeCodeProvider] Pre-resolved native binary for packaged build: ${resolvedBinaryPath ?? '(resolveClaudeAgentCliPath returned undefined)'}`);
    }

    teammateManager.packagedBuildOptions = {
      env: env as Record<string, string | undefined>,
      pathToClaudeCodeExecutable: customPath || resolvedBinaryPath,
    };
  }

  // Per-session API key
  if (config.apiKey) {
    env.ANTHROPIC_API_KEY = config.apiKey;
    if (teammateManager.packagedBuildOptions?.env) {
      teammateManager.packagedBuildOptions.env.ANTHROPIC_API_KEY = config.apiKey;
    }
  }

  options.env = env;

  // Handle session resumption and branching
  if (sessionId) {
    const claudeSessionId = sessions.getSessionId(sessionId);
    if (claudeSessionId) {
      options.resume = claudeSessionId;
    } else {
      const branchedFromSessionId = documentContext?.branchedFromSessionId;
      const branchedFromProviderSessionId = documentContext?.branchedFromProviderSessionId;
      if (documentContext?.branchPointMessageId != null) {
        // A fork from a message (#2117) made its provider fork when the user
        // clicked and stored it as this session's own provider id. Without one
        // it has no history before the clicked message, so it starts fresh:
        // resuming the parent here would fork from the parent's end instead.
      } else if (branchedFromSessionId && branchedFromProviderSessionId) {
        options.resume = branchedFromProviderSessionId;
        options.forkSession = true;
      } else if (branchedFromSessionId) {
        const sourceClaudeSessionId = sessions.getSessionId(branchedFromSessionId);
        if (sourceClaudeSessionId) {
          options.resume = sourceClaudeSessionId;
          options.forkSession = true;
        } else {
          console.warn('[CLAUDE-CODE] Cannot branch: source provider session ID not available. branchedFromSessionId:', branchedFromSessionId);
        }
      }
    }
  }

  // Build prompt input. Always use a persistent AsyncIterable (never a bare
  // string) so isSingleUserTurn=false in the SDK -- this prevents the SDK
  // from closing the binary's stdin pipe on `type: 'result'` and avoids the
  // "Stream closed" tool permission errors on long turns.
  const hasAttachmentBlocks = imageContentBlocks.length > 0 || documentContentBlocks.length > 0;
  const userContent: string | ContentBlockParam[] = hasAttachmentBlocks
    ? [
        ...imageContentBlocks,
        ...documentContentBlocks,
        { type: 'text', text: message } as TextBlockParam,
      ]
    : message;

  const initialMessage: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content: userContent as any },
    parent_tool_use_id: null,
  };

  const { iterable: promptInput, controller: promptController } =
    createPersistentPromptStream(controlOnly ? undefined : initialMessage);
  promptStreamForHooks = promptController;

  return { options, promptInput, promptController, helperMethod };
}
