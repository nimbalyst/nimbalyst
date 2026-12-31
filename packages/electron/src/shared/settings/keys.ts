/**
 * Settings Key Registry
 *
 * Central registry of all flat-key settings managed by the SettingsService.
 * Every setting that the renderer can read or write goes through this registry.
 *
 * The two invariants this registry enforces:
 *   1. Per-key reads/writes never affect other keys (no spread, no blob merge).
 *   2. Adding a new setting is one line in this file: declare key + Zod schema.
 *      Type inference + the SettingsService picks it up automatically.
 *
 * Storage backing for each key is described by `storage`:
 *   - `store`: the electron-store instance name (e.g. 'ai-settings', 'app-settings')
 *   - `path`: the dot-notation path inside that store
 *
 * This indirection lets us keep existing on-disk shapes intact during the
 * migration -- a key like `ai.provider.claude` maps to `providerSettings.claude`
 * in `ai-settings.json`, so existing main-process code that reads
 * `aiStore.get('providerSettings.claude')` keeps working unchanged.
 */

import { z } from 'zod';

// ---------- Reusable schemas ----------

const ProviderTestStatusSchema = z.enum(['idle', 'testing', 'success', 'error']).optional();
const InstallStatusSchema = z.enum(['not-installed', 'installing', 'installed', 'error']).optional();

export const ProviderConfigSchema = z.object({
  enabled: z.boolean(),
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  models: z.array(z.string()).optional(),
  hiddenModels: z.array(z.string()).optional(),
  /**
   * Pinned default effort per model id; a model with no entry uses its
   * last-used effort. Values stay plain strings so one unknown level can't fail
   * the whole provider config's parse; `collectModelEffortDefaults` drops them.
   */
  modelEffortDefaults: z.record(z.string(), z.string()).optional(),
  testStatus: ProviderTestStatusSchema,
  testMessage: z.string().optional(),
  installed: z.boolean().optional(),
  version: z.string().optional(),
  updateAvailable: z.boolean().optional(),
  installStatus: InstallStatusSchema,
  authMethod: z.string().optional(),
}).passthrough();

export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

// ---------- The key registry ----------

/**
 * Where a key lives on disk.
 *
 * `store` is the electron-store instance name. SettingsService keeps a Map of
 * Store instances keyed by name.
 *
 * `path` is the dot-notation path inside that store. electron-store supports
 * dot-notation natively for both get and set.
 */
export interface SettingStorage {
  store: 'ai-settings' | 'app-settings';
  path: string;
}

interface SettingDescriptor<S extends z.ZodTypeAny> {
  schema: S;
  storage: SettingStorage;
  /** Optional default. Used by getAll when the key is absent on disk. */
  defaultValue?: z.infer<S>;
}

function setting<S extends z.ZodTypeAny>(
  schema: S,
  storage: SettingStorage,
  defaultValue?: z.infer<S>,
): SettingDescriptor<S> {
  return { schema, storage, defaultValue };
}

/**
 * The full settings registry. Add new settings here.
 *
 * Naming convention: `<domain>.<subdomain>.<id>` (lowercase, dot-separated).
 * Domains we have so far:
 *   - ai.provider.<id>  -- per-provider config (enabled, models, baseUrl, ...)
 *   - ai.apiKey.<name>  -- per-provider API key (string, may be empty)
 *   - ai.defaultProvider, ai.showToolCalls, ai.chatShowToolCalls, ai.aiDebugLogging,
 *     ai.showPromptAdditions, ai.customClaudeCodePath, ai.autoCommitEnabled,
 *     ai.showMcpSessionStatus, ai.trackerAutomation, ai.diffPeekSize
 */
export const SETTINGS_REGISTRY = {
  // The default cap applies to additions, not current or restored projects.
  'projects.allowUnlimited': setting(
    z.boolean(),
    { store: 'app-settings', path: 'allowUnlimitedProjects' },
    false,
  ),
  // ---- Appearance: fonts. An empty family means the built-in font stack. ----
  'appearance.uiFontFamily': setting(
    z.string(),
    { store: 'app-settings', path: 'uiFontFamily' },
    '',
  ),
  'appearance.codeFontFamily': setting(
    z.string(),
    { store: 'app-settings', path: 'codeFontFamily' },
    '',
  ),
  'appearance.editorFontSize': setting(
    z.number().int().min(8).max(32),
    { store: 'app-settings', path: 'editorFontSize' },
    14,
  ),
  'appearance.terminalFontSize': setting(
    z.number().int().min(8).max(32),
    { store: 'app-settings', path: 'terminalFontSize' },
    13,
  ),
  // Whole-window scale in percent, applied as the window zoom factor.
  'appearance.uiScale': setting(
    z.number().int().min(50).max(300),
    { store: 'app-settings', path: 'uiScale' },
    100,
  ),
  // ---- AI providers (per-key) ----
  'ai.provider.claude': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.claude' },
    { enabled: false, testStatus: 'idle' },
  ),
  'ai.provider.claude-code': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.claude-code' },
    { enabled: true, testStatus: 'idle', installStatus: 'not-installed' },
  ),
  'ai.provider.claude-code-cli': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.claude-code-cli' },
    { enabled: false, testStatus: 'idle' },
  ),
  'ai.provider.openai': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.openai' },
    { enabled: false, testStatus: 'idle' },
  ),
  'ai.provider.openai-codex': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.openai-codex' },
    { enabled: true, testStatus: 'idle', installStatus: 'not-installed' },
  ),
  'ai.provider.openai-codex-acp': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.openai-codex-acp' },
    { enabled: false, testStatus: 'idle', installStatus: 'not-installed' },
  ),
  'ai.provider.opencode': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.opencode' },
    { enabled: false, testStatus: 'idle', installStatus: 'not-installed' },
  ),
  'ai.provider.copilot-cli': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.copilot-cli' },
    { enabled: false, testStatus: 'idle', installStatus: 'not-installed' },
  ),
  'ai.provider.grok-build': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.grok-build' },
    { enabled: false, testStatus: 'idle', installStatus: 'not-installed' },
  ),
  'ai.provider.cursor-agent': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.cursor-agent' },
    { enabled: false, testStatus: 'idle', installStatus: 'not-installed' },
  ),
  'ai.provider.lmstudio': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.lmstudio' },
    { enabled: false, baseUrl: 'http://127.0.0.1:8234', testStatus: 'idle' },
  ),
  'ai.provider.openai-compatible': setting(
    ProviderConfigSchema,
    { store: 'ai-settings', path: 'providerSettings.openai-compatible' },
    { enabled: false, testStatus: 'idle' },
  ),
  // Named OpenAI-compatible endpoints (#1568). Written only by the main
  // process (OpenAICompatibleHandlers), never with keys: each endpoint's
  // optional key is in the provider credential vault.
  'ai.openAICompatible.endpoints': setting(
    z.array(z.object({
      id: z.string(),
      name: z.string(),
      baseUrl: z.string(),
      manualModelIds: z.array(z.string()).optional(),
    })),
    { store: 'ai-settings', path: 'openAICompatibleEndpoints' },
    [],
  ),

  // ---- API keys (per-key) ----
  'ai.apiKey.anthropic': setting(
    z.string(),
    { store: 'ai-settings', path: 'apiKeys.anthropic' },
    '',
  ),
  'ai.apiKey.claude-code': setting(
    z.string(),
    { store: 'ai-settings', path: 'apiKeys.claude-code' },
    '',
  ),
  'ai.apiKey.openai': setting(
    z.string(),
    { store: 'ai-settings', path: 'apiKeys.openai' },
    '',
  ),
  'ai.apiKey.openai-codex': setting(
    z.string(),
    { store: 'ai-settings', path: 'apiKeys.openai-codex' },
    '',
  ),
  // OpenCode's API key is optional (only used by Nimbalyst's connection test);
  // the panel still lets the user enter one, so it needs a registry entry or the
  // per-key flush would be rejected as an unknown key. See OpenCodePanel.tsx.
  'ai.apiKey.opencode': setting(
    z.string(),
    { store: 'ai-settings', path: 'apiKeys.opencode' },
    '',
  ),
  'ai.apiKey.lmstudio_url': setting(
    z.string(),
    { store: 'ai-settings', path: 'apiKeys.lmstudio_url' },
    'http://127.0.0.1:8234',
  ),

  // ---- Other AI-domain settings ----
  'ai.childReportingMode': setting(
    z.enum(['automatic', 'manual']),
    { store: 'ai-settings', path: 'childReportingMode' },
    'automatic',
  ),
  'ai.defaultProvider': setting(
    z.string(),
    { store: 'ai-settings', path: 'defaultProvider' },
    'claude-code',
  ),
  'ai.showToolCalls': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'showToolCalls' },
    false,
  ),
  'ai.chatShowToolCalls': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'chatShowToolCalls' },
    true,
  ),
  // #1911: each transcript row's time in the right margin. Off by default.
  'ai.chatShowMessageTimes': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'chatShowMessageTimes' },
    false,
  ),
  'ai.aiDebugLogging': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'aiDebugLogging' },
    false,
  ),
  'ai.showPromptAdditions': setting(
    z.boolean(),
    // Not `showPromptAdditions`: that path belongs to a retired developer toggle
    // that stopped rendering anything, and its stale `true` values must not turn
    // on the chat inspector.
    { store: 'ai-settings', path: 'showPromptAdditionsInChat' },
    false,
  ),
  'ai.customClaudeCodePath': setting(
    z.string(),
    { store: 'ai-settings', path: 'customClaudeCodePath' },
    '',
  ),
  'ai.autoCommitEnabled': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'autoCommitEnabled' },
    false,
  ),
  'ai.usageLimitAutoResumeEnabled': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'usageLimitAutoResumeEnabled' },
    false,
  ),
  'ai.showMcpSessionStatus': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'showMcpSessionStatus' },
    false,
  ),
  'ai.promptSuggestionsEnabled': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'promptSuggestionsEnabled' },
    true,
  ),
  'ai.claudeInChromeEnabled': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'claudeInChromeEnabled' },
    false,
  ),
  'ai.trackerAutomation': setting(
    z.object({
      enabled: z.boolean(),
      autoCloseOnCommit: z.boolean(),
    }).passthrough(),
    { store: 'ai-settings', path: 'trackerAutomation' },
    { enabled: false, autoCloseOnCommit: true },
  ),
  'ai.diffPeekSize': setting(
    z.object({ width: z.number(), height: z.number() }).nullable(),
    { store: 'ai-settings', path: 'diffPeekSize' },
    null,
  ),
  /**
   * What Enter does while a turn is running (#1978): queue the message for
   * after the turn (the default), interrupt the turn and send it, or send it
   * into the running turn where the provider takes mid-turn input.
   */
  'ai.busySendBehavior': setting(
    z.enum(['queue', 'interrupt', 'steer']),
    { store: 'ai-settings', path: 'busySendBehavior' },
    'queue',
  ),
  /**
   * Whether the composer's Actions menu lists the generated built-in actions
   * ("Review with <agent>"). Toggled from the menu itself.
   */
  'ai.showBuiltinActions': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'showBuiltinActions' },
    true,
  ),
  'ai.showUsageIndicator': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'showUsageIndicator' },
    true,
  ),
  'ai.showCodexUsageIndicator': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'showCodexUsageIndicator' },
    true,
  ),
  'ai.showGeminiUsageIndicator': setting(
    z.boolean(),
    { store: 'ai-settings', path: 'showGeminiUsageIndicator' },
    true,
  ),
  // Explicit opt-in, independent of developer mode and feature enable-all.
  'app.externalSessionFollowEnabled': setting(
    z.boolean(),
    { store: 'app-settings', path: 'externalSessionFollowEnabled' },
    false,
  ),
  /**
   * Child sessions one agent may have running at once through spawn_session /
   * create_session. Read at enforcement time (#1931, #2102).
   */
  'agent.maxConcurrentChildSessions': setting(
    z.number().int().min(1),
    { store: 'app-settings', path: 'metaAgent.maxConcurrentChildSessions' },
    4,
  ),
  /** Child sessions one agent may create in total (non-archived). #1931, #2102. */
  'agent.maxLifetimeChildSessions': setting(
    z.number().int().min(1),
    { store: 'app-settings', path: 'metaAgent.maxLifetimeChildSessions' },
    50,
  ),
  /** Width (px) of the gutter's agent sessions attention popover. */
  'agent.sessionsPopoverWidth': setting(
    z.number(),
    { store: 'app-settings', path: 'agentSessionsPopover.width' },
    420,
  ),
  'team.presence.status': setting(
    z.enum(['online', 'away']),
    { store: 'app-settings', path: 'teamPresence.status' },
    'online',
  ),
  /**
   * Message row density in the org window's conversation surfaces. Document
   * comments are deliberately out of scope: they live in a document's margin,
   * not a chat log, and are always comfortable.
   */
  'team.messages.density': setting(
    z.enum(['comfortable', 'compact']),
    { store: 'app-settings', path: 'teamMessages.density' },
    'comfortable',
  ),
  /**
   * Ids from `shared/shortcutRegistry.ts` the user turned off in the Keyboard
   * Shortcuts dialog. Their menu accelerators are omitted and the renderer
   * handlers ignore their chords (#1677). Plain strings, so an id a later
   * build drops does not fail the parse.
   */
  'keyboard.disabledShortcuts': setting(
    z.array(z.string()),
    { store: 'app-settings', path: 'keyboardShortcuts.disabled' },
    [],
  ),
} as const;

export type SettingKey = keyof typeof SETTINGS_REGISTRY;
export type SettingValue<K extends SettingKey> = z.infer<typeof SETTINGS_REGISTRY[K]['schema']>;

export const SETTING_KEYS = Object.keys(SETTINGS_REGISTRY) as SettingKey[];

/**
 * Dynamic AI provider / API-key keys.
 *
 * Built-in providers are declared statically above, but extension-contributed
 * agent providers (e.g. `antigravity-gemini-agent`) are registered at runtime,
 * so their `ai.provider.<id>` / `ai.apiKey.<id>` keys can never appear in the
 * static registry. Rejecting them made the provider look configurable while
 * every save threw "Unknown setting key" (issue #803 / NIM-1581).
 *
 * We accept any well-formed single-segment id under these two namespaces and
 * synthesize a descriptor that maps to the same on-disk shape as the built-ins
 * (`providerSettings.<id>` / `apiKeys.<id>`). The value is still Zod-validated,
 * so this is a scoped namespace, not a blanket bypass. The `<id>` charset is
 * kept conservative (dot-free) so a key stays a single storage segment.
 */
const DYNAMIC_PROVIDER_KEY = /^ai\.provider\.[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const DYNAMIC_API_KEY = /^ai\.apiKey\.[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function dynamicDescriptor(key: string): SettingDescriptor<z.ZodTypeAny> | undefined {
  if (DYNAMIC_PROVIDER_KEY.test(key)) {
    const id = key.slice('ai.provider.'.length);
    return setting(
      ProviderConfigSchema,
      { store: 'ai-settings', path: `providerSettings.${id}` },
      { enabled: false, testStatus: 'idle' },
    );
  }
  if (DYNAMIC_API_KEY.test(key)) {
    const name = key.slice('ai.apiKey.'.length);
    return setting(z.string(), { store: 'ai-settings', path: `apiKeys.${name}` }, '');
  }
  return undefined;
}

/**
 * Keys only the main process writes. The generic settings IPC refuses them:
 * the OpenAI-compatible endpoint list is validated and kept in step with
 * vault keys by OpenAICompatibleHandlers (#1568).
 */
const MAIN_PROCESS_ONLY_SETTING_KEYS: ReadonlySet<string> = new Set(['ai.openAICompatible.endpoints']);

export function assertRendererMayWriteSetting(key: string): void {
  if (MAIN_PROCESS_ONLY_SETTING_KEYS.has(key)) {
    throw new Error(`[settings] ${key} is written only by the main process`);
  }
}

export function isSettingKey(key: string): key is SettingKey {
  return key in SETTINGS_REGISTRY || dynamicDescriptor(key) !== undefined;
}

export function getDescriptor<K extends SettingKey>(key: K): SettingDescriptor<typeof SETTINGS_REGISTRY[K]['schema']> {
  const d = SETTINGS_REGISTRY[key];
  if (d) return d as SettingDescriptor<typeof SETTINGS_REGISTRY[K]['schema']>;
  const dynamic = dynamicDescriptor(key);
  if (dynamic) return dynamic as SettingDescriptor<typeof SETTINGS_REGISTRY[K]['schema']>;
  throw new Error(`Unknown setting key: ${key}`);
}

/**
 * Snapshot type used by `settings:getAll` IPC.
 *
 * `unknown` here is intentional: this crosses the IPC boundary, the renderer
 * narrows per-key via the SettingValue<K> type when it pulls from the snapshot.
 */
export type SettingsSnapshot = Partial<Record<SettingKey, unknown>>;
