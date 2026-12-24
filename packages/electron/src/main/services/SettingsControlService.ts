import { applyAnalyticsEnabled } from './analytics/applyAnalyticsEnabled';
/**
 * SettingsControlService
 *
 * Single writer for the Settings Control MCP server. All mutations from the
 * `nimbalyst-settings` MCP tools route through this service so the allow-list,
 * deny-list, rate-limit, and audit logging are enforced in exactly one place.
 *
 * Design rules:
 * - Only keys explicitly listed in `ALLOWED_APP_KEYS` / `ALLOWED_WORKSPACE_KEYS`
 *   are writable. Anything else throws.
 * - Sensitive keys (`DENIED_APP_KEYS`) are asserted-not-in-allowlist by a unit
 *   test so a future contributor can't accidentally add a secret to the
 *   allow-list.
 * - The service does not perform Stytch sign-in; if auth is required, tools
 *   return `requiresUserAction: 'stytch-signin'` so the agent can surface a
 *   clear next step to the user.
 */

import { existsSync, readdirSync } from 'fs';
import { mkdir } from 'fs/promises';
import path from 'path';
import { BrowserWindow } from 'electron';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';

import {
  addToRecentItems,
  clearPendingThemeFallback,
  getAppSetting,
  getDefaultAIModel as storeGetDefaultAIModel,
  getReleaseChannel as storeGetReleaseChannel,
  getSessionSyncConfig,
  getTheme as storeGetTheme,
  getWorkspaceState,
  isAnalyticsEnabled as storeIsAnalyticsEnabled,
  isSettingsAgentToolsDisabled,
  setAppSetting,
  setDefaultAIModel as storeSetDefaultAIModel,
  setPreferredAgentLanguage,
  setSessionSyncConfig,
  setTheme as storeSetTheme,
  setWorkspaceTrusted,
  updateWorkspaceState,
  type AgentPermissionMode,
  type AppTheme,
  type SessionSyncConfig,
} from '../utils/store';
import * as StytchAuth from './StytchAuthService';
import { logger } from '../utils/logger';
import { resolveSpellCheckerLanguages } from '../utils/spellcheckLanguages';
import {
  startExtensionBackendModules,
  stopExtensionBackendModules,
  getDefaultBackendModuleLifecycleDeps,
} from '../extensions/backendModuleLifecycle';
import { ALPHA_FEATURES } from '../../shared/alphaFeatures';
import { BETA_FEATURES } from '../../shared/betaFeatures';
import { DEVELOPER_FEATURES } from '../../shared/developerFeatures';
import { FeatureUsageService, FEATURES } from './FeatureUsageService';
import { SessionNamingService } from './SessionNamingService';
import { setTrackerIssueKeyPrefix } from './TrackerSyncManager';
import { updateNativeTheme, updateWindowTitleBars } from '../theme/ThemeManager';
import { openProjectWindow } from '../window/EmptyWindow';
import { agentTrustLabelFor, getWorkspaceSettingsOverview } from './workspaceSettingsOverview';
import { sameWorkspaceIdentity } from '../utils/workspaceIdentity';
import { requestHostConfirmation, type HostConfirmationCall } from '../mcp/tools/hostConfirmation';
import { transcriptBackfill } from './sync/transcriptBackfill';
import { withProjectCovered } from './sync/projectSyncConfig';
import { rollBackIfCurrent, runProjectScopeWrite } from './sync/projectSyncScopeWrites';
import { otherDeviceGate } from './sync/otherDeviceGate';
import { isProjectSyncOn, isProjectSynced, resolveProjectSyncMode } from '../../shared/sync/projectSyncMode';
import { persistActivePersonalSyncProfile } from './PersonalSyncProfiles';

// ─── Allow / deny lists ─────────────────────────────────────────────

/**
 * Top-level app-store keys writable through this service. Each one maps to a
 * specific tool; we do not expose a generic key/value setter.
 */
export const ALLOWED_APP_KEYS = [
  'theme',
  'completionSoundEnabled',
  'osNotificationsEnabled',
  'spellcheckEnabled',
  'spellcheckLanguages',
  'analyticsEnabled',
  'defaultAIModel',
  'preferredAgentLanguage',
  'sessionSync',
  'voiceMode',
  'alphaFeatures',
  'betaFeatures',
  'developerFeatures',
  'extensionSettings',
  'settingsAgentToolsDisabled',
] as const satisfies readonly string[];

/**
 * Keys this service must NEVER write. The companion unit test asserts that
 * every entry below is absent from ALLOWED_APP_KEYS. Adding a key here is a
 * one-liner; forgetting to add a new secret-bearing key is a bug we want to
 * catch in CI.
 */
export const DENIED_APP_KEYS = [
  'apiKeys',
  'globalApiKeys',
  'stytchAuth',
  'shareKeys',
] as const satisfies readonly string[];

/**
 * Workspace-scoped keys writable through this service.
 */
export const ALLOWED_WORKSPACE_KEYS = [
  'issueKeyPrefix',
  'agentPermissions',
] as const satisfies readonly string[];

// ─── Rate limit ─────────────────────────────────────────────────────

interface RateLimitBucket {
  windowStart: number;
  count: number;
}
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;
const rateLimitBuckets = new Map<string, RateLimitBucket>();

function rateLimit(sessionId: string): void {
  const bucket = rateLimitBuckets.get(sessionId);
  const now = Date.now();
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitBuckets.set(sessionId, { windowStart: now, count: 1 });
    return;
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX) {
    throw new Error(
      `Rate limit exceeded: more than ${RATE_LIMIT_MAX} settings writes in 60s for session ${sessionId}. Wait and retry.`,
    );
  }
}

// ─── Feature buckets ────────────────────────────────────────────────

/**
 * The three feature buckets: which app-store key each one writes, and the
 * registry that decides which tags exist in this build. Keeping the key and
 * the registry together is what stops an unknown bucket from falling through
 * into `developerFeatures`.
 */
const FEATURE_BUCKETS = {
  alpha: { key: 'alphaFeatures', registry: ALPHA_FEATURES },
  beta: { key: 'betaFeatures', registry: BETA_FEATURES },
  developer: { key: 'developerFeatures', registry: DEVELOPER_FEATURES },
} as const satisfies Record<
  string,
  { key: (typeof ALLOWED_APP_KEYS)[number]; registry: readonly { tag: string }[] }
>;

// ─── Result type ─────────────────────────────────────────────────────

export interface WorkspaceTrustState {
  permissionMode: AgentPermissionMode;
  allowAllUsesClassifier: boolean;
}

export interface SettingsToolResult<TBefore = unknown, TAfter = unknown> {
  ok: boolean;
  before?: TBefore;
  after?: TAfter;
  requiresUserAction?: 'stytch-signin' | 'confirm-overwrite' | 'developer-mode';
  message?: string;
}

// ─── Service ────────────────────────────────────────────────────────

export class SettingsControlService {
  private static instance: SettingsControlService | null = null;

  static getInstance(): SettingsControlService {
    if (!SettingsControlService.instance) {
      SettingsControlService.instance = new SettingsControlService();
    }
    return SettingsControlService.instance;
  }

  private audit(tool: string, sessionId: string, payload: Record<string, unknown>): void {
    logger.store.info(`[SettingsControl] ${tool}`, { sessionId, ...payload });
  }

  // ── Inspection ────────────────────────────────────────────────────

  getOverview(workspacePath: string | undefined): Record<string, unknown> {
    const sync = getSessionSyncConfig();
    const overview: Record<string, unknown> = {
      theme: storeGetTheme(),
      releaseChannel: storeGetReleaseChannel(),
      defaultAIModel: storeGetDefaultAIModel() ?? null,
      analyticsEnabled: storeIsAnalyticsEnabled(),
      completionSoundEnabled: getAppSetting<boolean>('completionSoundEnabled') ?? false,
      spellcheckEnabled: getAppSetting<boolean>('spellcheckEnabled') ?? true,
      spellcheckLanguages: getAppSetting<string[]>('spellcheckLanguages') ?? [],
      preferredAgentLanguage: getAppSetting<string>('preferredAgentLanguage') ?? '',
      voiceMode: getAppSetting<unknown>('voiceMode') ?? null,
      sessionSync: sync
        ? {
            enabled: sync.enabled,
            // 'all': every project except excludedProjects; 'selected': only enabledProjects.
            projectMode: resolveProjectSyncMode(sync),
            enabledProjects: sync.enabledProjects ?? [],
            excludedProjects: sync.excludedProjects ?? [],
            // Sync is on; uploads wait until another device is seen on this account.
            awaitingOtherDevice: sync.enabled && !otherDeviceGate.isOpen(),
            docSyncEnabledProjects: sync.docSyncEnabledProjects ?? [],
            environment: sync.environment ?? null,
          }
        : null,
      stytch: {
        authenticated: StytchAuth.isAuthenticated(),
        userEmail: StytchAuth.getUserEmail(),
        personalOrgId: StytchAuth.getPersonalOrgId(),
      },
      alphaFeatures: getAppSetting<Record<string, boolean>>('alphaFeatures') ?? {},
      betaFeatures: getAppSetting<Record<string, boolean>>('betaFeatures') ?? {},
      developerFeatures: getAppSetting<Record<string, boolean>>('developerFeatures') ?? {},
      developerMode: getAppSetting<boolean>('developerMode') ?? false,
      settingsAgentToolsDisabled: isSettingsAgentToolsDisabled(),
    };
    if (workspacePath) {
      overview.workspace = getWorkspaceSettingsOverview(workspacePath, getWorkspaceState(workspacePath), sync);
    }
    return overview;
  }

  // ── Workspace lifecycle ──────────────────────────────────────────

  async createWorkspace(
    sessionId: string,
    args: { targetPath: string; openAfterCreate?: boolean; force?: boolean },
  ): Promise<SettingsToolResult<null, { path: string; opened: boolean }>> {
    rateLimit(sessionId);
    const { targetPath, openAfterCreate = true, force = false } = args;
    if (!targetPath || !path.isAbsolute(targetPath)) {
      return { ok: false, message: 'targetPath must be an absolute path.' };
    }

    const exists = existsSync(targetPath);
    if (exists) {
      const entries = readdirSync(targetPath);
      const nonEmpty = entries.filter((e) => !e.startsWith('.DS_Store')).length > 0;
      if (nonEmpty && !force) {
        return {
          ok: false,
          requiresUserAction: 'confirm-overwrite',
          message: `Path ${targetPath} already exists and is non-empty. Ask the user to confirm, then retry with force: true.`,
        };
      }
    } else {
      await mkdir(targetPath, { recursive: true });
    }

    addToRecentItems('workspaces', targetPath, path.basename(targetPath));

    let opened = false;
    if (openAfterCreate) {
      this.openWorkspaceInternal(targetPath);
      opened = true;
    }

    this.audit('workspace_create', sessionId, { targetPath, opened });
    return { ok: true, after: { path: targetPath, opened } };
  }

  async openWorkspace(
    sessionId: string,
    args: { workspacePath: string },
  ): Promise<SettingsToolResult<null, { path: string }>> {
    rateLimit(sessionId);
    if (!args.workspacePath || !path.isAbsolute(args.workspacePath)) {
      return { ok: false, message: 'workspacePath must be an absolute path.' };
    }
    if (!existsSync(args.workspacePath)) {
      return { ok: false, message: `Path ${args.workspacePath} does not exist.` };
    }
    this.openWorkspaceInternal(args.workspacePath);
    this.audit('workspace_open', sessionId, { path: args.workspacePath });
    return { ok: true, after: { path: args.workspacePath } };
  }

  private openWorkspaceInternal(workspacePath: string): void {
    // Focuses (and switches) the window that has the project, else binds the
    // start page window, else creates one.
    openProjectWindow(workspacePath);
  }

  // ── Sync ─────────────────────────────────────────────────────────

  async setProjectSync(
    sessionId: string,
    args: {
      workspacePath: string;
      enableSessionSync?: boolean;
      enableDocumentSync?: boolean;
    },
  ): Promise<SettingsToolResult<SessionSyncConfig | null, SessionSyncConfig>> {
    rateLimit(sessionId);
    const { workspacePath, enableSessionSync, enableDocumentSync } = args;
    if (!workspacePath) {
      return { ok: false, message: 'workspacePath is required.' };
    }

    if (!StytchAuth.isAuthenticated()) {
      return {
        ok: false,
        requiresUserAction: 'stytch-signin',
        message:
          'Sync requires sign-in. Ask the user to sign in via Settings > Mobile App (or use the existing UI), then retry this tool.',
      };
    }

    // One at a time with the Mobile App page's scope writes (projectSyncScopeWrites.ts).
    return runProjectScopeWrite(() => this.setProjectSyncNow(sessionId, workspacePath, enableSessionSync, enableDocumentSync));
  }

  private async setProjectSyncNow(
    sessionId: string,
    workspacePath: string,
    enableSessionSync: boolean | undefined,
    enableDocumentSync: boolean | undefined,
  ): Promise<SettingsToolResult<SessionSyncConfig | null, SessionSyncConfig>> {
    const before: SessionSyncConfig | null = getSessionSyncConfig() ?? null;
    const base: SessionSyncConfig = before
      ? { ...before }
      : { enabled: false, serverUrl: '', enabledProjects: [] };

    const docEnabled = new Set(base.docSyncEnabledProjects ?? []);

    // Under all-projects mode, turning a project off adds it to the
    // exclusions and turning it on removes it; under selected mode it edits
    // the enabled list. Either way `enabled` follows isProjectSyncOn.
    let scoped: SessionSyncConfig = base;
    if (enableSessionSync === true || enableSessionSync === false) {
      // Keep the project's sessions marked until the reinit's reconcile queues their withheld transcripts.
      if (enableSessionSync && !(isProjectSyncOn(base) && isProjectSynced(base, workspacePath))) {
        transcriptBackfill.holdProjects([workspacePath]);
      }
      scoped = withProjectCovered(base, workspacePath, enableSessionSync);
    }

    if (enableDocumentSync === true) {
      docEnabled.add(workspacePath);
    } else if (enableDocumentSync === false) {
      docEnabled.delete(workspacePath);
    }

    const next: SessionSyncConfig = persistActivePersonalSyncProfile({
      ...scoped,
      enabled: isProjectSyncOn(scoped),
      docSyncEnabledProjects: Array.from(docEnabled),
      personalOrgId: base.personalOrgId ?? (StytchAuth.getPersonalOrgId() ?? undefined),
      personalUserId: base.personalUserId ?? (StytchAuth.getPersonalUserId() ?? undefined),
    });

    setSessionSyncConfig(next);

    try {
      const { repositoryManager } = await import('./RepositoryManager');
      await repositoryManager.reinitializeSyncWithNewConfig();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.store.error('[SettingsControl] sync reinit failed; rolling back', error);
      rollBackIfCurrent(getSessionSyncConfig, setSessionSyncConfig, before ?? undefined, next, message => logger.store.warn(message));
      return {
        ok: false,
        before,
        after: next,
        message: `Failed to reinitialize sync, rolled back. ${message}`,
      };
    }

    this.audit('sync_set_for_project', sessionId, {
      workspacePath,
      enableSessionSync,
      enableDocumentSync,
    });
    return { ok: true, before, after: next };
  }

  // ── Appearance ───────────────────────────────────────────────────

  async setTheme(
    sessionId: string,
    args: { theme: string },
  ): Promise<SettingsToolResult<AppTheme, AppTheme>> {
    rateLimit(sessionId);
    const before = storeGetTheme();
    const next = args.theme as AppTheme;
    // Validate: built-in or `extensionId:themeId` form.
    const builtIn = new Set<string>(['dark', 'light', 'system', 'auto', 'crystal-dark']);
    if (!builtIn.has(next) && !next.includes(':')) {
      return {
        ok: false,
        message: `Unknown theme "${next}". Use a built-in (dark/light/system/auto/crystal-dark) or extension theme in the form extensionId:themeId.`,
      };
    }
    storeSetTheme(next);
    FeatureUsageService.getInstance().recordUsage(FEATURES.THEME_CHANGED);
    // Mirror the renderer-triggered `set-theme` IPC path: clear any pending
    // fallback banner, update native theme + window title bars, and broadcast
    // on `theme-change` (the channel the renderer's themeListeners subscribes
    // to). Sending `theme:changed` here had no listener, so the live UI never
    // updated.
    clearPendingThemeFallback();
    updateNativeTheme();
    this.broadcast('theme-change', next);
    updateWindowTitleBars();
    this.audit('appearance_set_theme', sessionId, { before, after: next });
    return { ok: true, before, after: next };
  }

  async setCompletionSound(
    sessionId: string,
    args: { enabled: boolean },
  ): Promise<SettingsToolResult<boolean, boolean>> {
    rateLimit(sessionId);
    const before = getAppSetting<boolean>('completionSoundEnabled') ?? false;
    setAppSetting('completionSoundEnabled', args.enabled);
    this.audit('appearance_set_completion_sound', sessionId, { before, after: args.enabled });
    return { ok: true, before, after: args.enabled };
  }

  async setSpellcheck(
    sessionId: string,
    args: { enabled: boolean },
  ): Promise<SettingsToolResult<boolean, boolean>> {
    rateLimit(sessionId);
    const before = getAppSetting<boolean>('spellcheckEnabled') ?? true;
    setAppSetting('spellcheckEnabled', args.enabled);
    // Apply to current sessions
    try {
      const { session } = await import('electron');
      session.defaultSession.setSpellCheckerEnabled(args.enabled);
    } catch {
      // Non-fatal: the persisted setting still applies on next launch.
    }
    this.audit('appearance_set_spellcheck', sessionId, { before, after: args.enabled });
    return { ok: true, before, after: args.enabled };
  }

  /**
   * Set the spellchecker language(s) as Chromium BCP-47 codes (e.g. ["en-CA"]).
   * An empty list clears the override, so launch derives the language from the
   * OS locale again. Applied live where possible; the persisted value governs
   * the next launch regardless. No-op on macOS (system spellchecker).
   */
  async setSpellcheckLanguages(
    sessionId: string,
    args: { languages: string[] },
  ): Promise<SettingsToolResult<string[], string[]>> {
    rateLimit(sessionId);
    const before = getAppSetting<string[]>('spellcheckLanguages') ?? [];
    const after = Array.isArray(args.languages) ? args.languages : [];
    setAppSetting('spellcheckLanguages', after);
    try {
      const { session } = await import('electron');
      if (process.platform !== 'darwin') {
        const available = session.defaultSession.availableSpellCheckerLanguages ?? [];
        const langs = resolveSpellCheckerLanguages(undefined, available, after);
        if (langs.length > 0) {
          session.defaultSession.setSpellCheckerLanguages(langs);
        }
      }
    } catch {
      // Non-fatal: the persisted setting still applies on next launch.
    }
    this.audit('appearance_set_spellcheck_languages', sessionId, { before, after });
    return { ok: true, before, after };
  }

  async setAnalytics(
    sessionId: string,
    args: { enabled: boolean },
  ): Promise<SettingsToolResult<boolean, boolean>> {
    rateLimit(sessionId);
    const before = storeIsAnalyticsEnabled();
    // Shared applier persists consent and updates both analytics sinks.
    // Renderer events use this same main-process gate over IPC.
    await applyAnalyticsEnabled(args.enabled);
    this.audit('analytics_set_enabled', sessionId, { before, after: args.enabled });
    return { ok: true, before, after: args.enabled };
  }

  // ── AI defaults ──────────────────────────────────────────────────

  async setDefaultAIModel(
    sessionId: string,
    args: { providerModel: string },
  ): Promise<SettingsToolResult<string | null, string>> {
    rateLimit(sessionId);
    const before = storeGetDefaultAIModel() ?? null;
    if (!args.providerModel || !args.providerModel.includes(':')) {
      return {
        ok: false,
        message: `providerModel must be in the form "provider:model" (e.g. "claude-code:sonnet"). Got "${args.providerModel}".`,
      };
    }
    storeSetDefaultAIModel(args.providerModel);
    this.audit('ai_set_default_model', sessionId, { before, after: args.providerModel });
    return { ok: true, before, after: args.providerModel };
  }

  async setPreferredAgentLanguage(
    sessionId: string,
    args: { language: string },
  ): Promise<SettingsToolResult<string | undefined, string>> {
    rateLimit(sessionId);
    const before = getAppSetting<string>('preferredAgentLanguage');
    setPreferredAgentLanguage(args.language);
    // Also push into the runtime singleton so providers and prompt builders
    // pick up the change without a restart -- matches the IPC handler.
    SessionNamingService.getInstance().setLanguage(args.language);
    this.audit('ai_set_preferred_language', sessionId, { before, after: args.language });
    return { ok: true, before, after: args.language };
  }

  // ── Feature flags ────────────────────────────────────────────────

  async toggleFeature(
    sessionId: string,
    args: { bucket: 'alpha' | 'beta' | 'developer'; tag: string; enabled: boolean },
  ): Promise<SettingsToolResult<boolean | undefined, boolean>> {
    rateLimit(sessionId);
    const { bucket, tag, enabled } = args;
    // `tag` arrives as a free-form string from the MCP tool schema, and a flag
    // only does anything if this build registers it. Writing an unregistered
    // tag used to succeed: the key was persisted, Settings showed the feature
    // as enabled, and nothing ever read it -- indistinguishable from a feature
    // that is broken (#1501). `bucket` is unvalidated too, and every value
    // other than 'alpha'/'beta' silently landed in `developerFeatures`.
    // Own-property check: a plain index would resolve `constructor`,
    // `__proto__`, etc. from Object.prototype. (`Object.hasOwn` is ES2022;
    // this package's lib is ES2020.)
    const definition = Object.prototype.hasOwnProperty.call(FEATURE_BUCKETS, bucket)
      ? FEATURE_BUCKETS[bucket]
      : undefined;
    if (!definition) {
      return {
        ok: false,
        message: `Unknown feature bucket "${bucket}". Use alpha, beta, or developer.`,
      };
    }
    const { key, registry } = definition;
    // Checked before the Developer Mode gate on purpose: an unregistered tag
    // can never be toggled, so answering requiresUserAction first would ask
    // the user to turn on Developer Mode for a flag that does not exist.
    if (!registry.some((feature) => feature.tag === tag)) {
      const known = registry.map((feature) => feature.tag);
      return {
        ok: false,
        message:
          known.length > 0
            ? `Unknown ${bucket} feature "${tag}". This build registers: ${known.join(', ')}.`
            : `Unknown ${bucket} feature "${tag}". This build registers no ${bucket} features.`,
      };
    }

    if (bucket !== 'beta') {
      const devMode = getAppSetting<boolean>('developerMode') ?? false;
      if (!devMode) {
        return {
          ok: false,
          requiresUserAction: 'developer-mode',
          message: `Toggling ${bucket} features requires Developer Mode. Ask the user to enable it in Settings > Advanced.`,
        };
      }
    }

    const current = (getAppSetting<Record<string, boolean>>(key) ?? {}) as Record<string, boolean>;
    const before = current[tag];
    const next = { ...current, [tag]: enabled };
    setAppSetting(key, next);
    this.audit('features_toggle', sessionId, { bucket, tag, before, after: enabled });
    return { ok: true, before, after: enabled };
  }

  // ── Extensions ───────────────────────────────────────────────────

  async setExtensionEnabled(
    sessionId: string,
    args: { extensionId: string; enabled: boolean },
  ): Promise<SettingsToolResult<boolean | undefined, boolean>> {
    rateLimit(sessionId);
    const { extensionId, enabled } = args;
    if (!extensionId) {
      return { ok: false, message: 'extensionId is required.' };
    }
    const all =
      (getAppSetting<Record<string, { enabled: boolean; configuration?: Record<string, unknown> }>>(
        'extensionSettings',
      ) ?? {}) as Record<
        string,
        { enabled: boolean; configuration?: Record<string, unknown> }
      >;
    const before = all[extensionId]?.enabled;
    const next = {
      ...all,
      [extensionId]: { ...(all[extensionId] ?? {}), enabled },
    };
    setAppSetting('extensionSettings', next);
    this.audit('extension_set_enabled', sessionId, { extensionId, before, after: enabled });

    // Start/stop any backend modules the extension declares, mirroring the
    // Settings UI's IPC path (see ExtensionHandlers.ts 'extensions:set-enabled').
    // Without this, toggling via this MCP tool leaves a crashed or stale
    // backend module untouched. Fire-and-forget so the tool call returns
    // promptly (startModule awaits utility-process readiness, up to 15s).
    const lifecycleDeps = getDefaultBackendModuleLifecycleDeps();
    if (enabled) {
      void startExtensionBackendModules(extensionId, lifecycleDeps).catch((err) =>
        logger.main.error(`[SettingsControlService] backend-module start failed for ${extensionId}:`, err)
      );
    } else {
      void stopExtensionBackendModules(extensionId, lifecycleDeps).catch((err) =>
        logger.main.error(`[SettingsControlService] backend-module stop failed for ${extensionId}:`, err)
      );
    }

    return { ok: true, before, after: enabled };
  }

  // ── Agent trust / permissions (workspace-scoped) ─────────────────

  async setWorkspaceTrust(
    sessionId: string,
    args: {
      workspacePath: string;
      trusted: boolean;
      mode?: 'ask' | 'allow-all' | 'bypass-all';
      allowAllUsesClassifier?: boolean;
    },
    caller: { workspacePath: string | undefined; call: HostConfirmationCall },
  ): Promise<SettingsToolResult<WorkspaceTrustState, WorkspaceTrustState>> {
    rateLimit(sessionId);
    const { workspacePath, trusted, mode = 'ask', allowAllUsesClassifier } = args;
    if (!workspacePath) {
      return { ok: false, message: 'workspacePath is required.' };
    }
    if (trusted && !['ask', 'allow-all', 'bypass-all'].includes(mode)) {
      return {
        ok: false,
        message: `mode must be one of: ask, allow-all, bypass-all. Got "${mode}".`,
      };
    }
    if (allowAllUsesClassifier !== undefined && typeof allowAllUsesClassifier !== 'boolean') {
      return { ok: false, message: 'allowAllUsesClassifier must be a boolean when provided.' };
    }
    const readTrustState = (): WorkspaceTrustState => {
      const permissions = getWorkspaceState(workspacePath).agentPermissions;
      return {
        permissionMode: permissions?.permissionMode ?? null,
        allowAllUsesClassifier: permissions?.allowAllUsesClassifier === true,
      };
    };
    // Trust decides what agents may do in a project without asking, so an agent
    // working in one project cannot settle it for another on its own.
    if (!sameWorkspaceIdentity(workspacePath, caller.workspacePath)) {
      const refusal = await this.confirmOtherProjectTrust(sessionId, {
        workspacePath,
        now: readTrustState(),
        next: {
          permissionMode: trusted ? mode : null,
          allowAllUsesClassifier: allowAllUsesClassifier ?? readTrustState().allowAllUsesClassifier,
        },
      }, caller);
      if (refusal) {
        this.audit('workspace_set_trust_refused', sessionId, { workspacePath, trusted, mode, allowAllUsesClassifier, refusal });
        return { ok: false, message: refusal };
      }
    }
    const before = readTrustState();
    setWorkspaceTrusted(workspacePath, trusted, mode, allowAllUsesClassifier);
    const after = readTrustState();
    this.audit('workspace_set_trust', sessionId, {
      workspacePath,
      trusted,
      mode,
      allowAllUsesClassifier,
      before,
      after,
    });
    return { ok: true, before, after };
  }

  /** Ask the user about another project's trust. Returns why not, or null to go ahead. */
  private async confirmOtherProjectTrust(
    sessionId: string,
    change: { workspacePath: string; now: WorkspaceTrustState; next: WorkspaceTrustState },
    caller: { workspacePath: string | undefined; call: HostConfirmationCall },
  ): Promise<string | null> {
    if (!sessionId || !(await AISessionsRepository.get(sessionId))) {
      return "Changing another project's trust needs the user's confirmation, and there is no session to ask in. The user can change it in Settings > Project > Agent Permissions.";
    }
    const label = (state: WorkspaceTrustState) => agentTrustLabelFor(state.permissionMode, state.allowAllUsesClassifier);
    // The path comes from the agent. Escaping control and format characters
    // keeps it from drawing extra lines, or reordering text, on the card.
    const shownPath = change.workspacePath.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
    const outcome = await requestHostConfirmation({
      sessionId,
      prompt: {
        title: "Change another project's agent permissions?",
        intro: 'The agent in this session wants to change what agents may do in a different project. Nothing changes unless you choose Yes.',
        question: 'Allow this change',
        detail: `Project: ${shownPath}. Agent permissions would go from "${label(change.now)}" to "${label(change.next)}".`,
      },
      call: caller.call,
    });
    switch (outcome) {
      case 'allowed': return null;
      case 'declined': return 'The user declined. The trust setting was not changed.';
      case 'expired': return 'The user did not answer in time. The trust setting was not changed.';
      case 'abandoned': return 'The call ended before the user answered. The trust setting was not changed.';
    }
  }

  async setIssueKeyPrefix(
    sessionId: string,
    args: { workspacePath: string; prefix: string },
  ): Promise<SettingsToolResult<string | undefined, string>> {
    rateLimit(sessionId);
    const { workspacePath, prefix } = args;
    if (!workspacePath) {
      return { ok: false, message: 'workspacePath is required.' };
    }
    if (!/^[A-Z]{2,5}$/.test(prefix)) {
      return {
        ok: false,
        message: 'prefix must be 2-5 uppercase letters.',
      };
    }
    const before = getWorkspaceState(workspacePath).issueKeyPrefix;
    const result = await setTrackerIssueKeyPrefix(workspacePath, prefix);
    if (!result.success) {
      return {
        ok: false,
        message: result.error ?? 'The server rejected the issue-key prefix.',
      };
    }
    this.audit('tracker_set_issue_key_prefix', sessionId, { workspacePath, before, after: prefix });
    return { ok: true, before, after: prefix };
  }

  // ── Broadcast helper ─────────────────────────────────────────────

  private broadcast(channel: string, payload: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        try {
          win.webContents.send(channel, payload);
        } catch {
          // ignore destroyed renderer
        }
      }
    }
  }
}
