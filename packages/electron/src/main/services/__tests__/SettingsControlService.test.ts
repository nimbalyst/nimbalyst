// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

// SettingsControlService imports from many other modules (electron, store,
// StytchAuthService, WindowManager). For these invariants we only need the
// exported constants, so stub the heavy modules to keep the test fast.

vi.mock('electron', async () => ({
  app: (await import('../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../../utils/store', () => ({
  ALLOWED_APP_KEYS: undefined, // not used here
  addToRecentItems: vi.fn(),
  clearPendingThemeFallback: vi.fn(),
  getAppSetting: vi.fn(() => undefined),
  getAppStore: vi.fn(() => ({ set: vi.fn(), get: vi.fn(() => undefined) })),
  getDefaultAIModel: vi.fn(() => undefined),
  getReleaseChannel: vi.fn(() => 'stable'),
  getSessionSyncConfig: vi.fn(() => undefined),
  getTheme: vi.fn(() => 'dark'),
  getWorkspaceState: vi.fn(() => ({})),
  getWorkspaceWindowState: vi.fn(() => undefined),
  isAnalyticsEnabled: vi.fn(() => false),
  isSettingsAgentToolsDisabled: vi.fn(() => false),
  setAnalyticsEnabled: vi.fn(),
  setAppSetting: vi.fn(),
  setDefaultAIModel: vi.fn(),
  setPreferredAgentLanguage: vi.fn(),
  setSessionSyncConfig: vi.fn(),
  setTheme: vi.fn(),
  setWorkspaceTrusted: vi.fn(),
  updateWorkspaceState: vi.fn(),
}));

vi.mock('../StytchAuthService', () => ({
  isAuthenticated: vi.fn(() => false),
  getUserEmail: vi.fn(() => null),
  getPersonalOrgId: vi.fn(() => null),
  getPersonalUserId: vi.fn(() => null),
}));

const holdProjects = vi.hoisted(() => vi.fn());
vi.mock('../sync/transcriptBackfill', () => ({ transcriptBackfill: { holdProjects } }));
vi.mock('../RepositoryManager', () => ({ repositoryManager: { reinitializeSyncWithNewConfig: vi.fn().mockResolvedValue(undefined) } }));

vi.mock('../SessionNamingService', () => ({
  SessionNamingService: {
    getInstance: () => ({ setLanguage: vi.fn() }),
  },
}));

const setTrackerIssueKeyPrefix = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true }));
vi.mock('../TrackerSyncManager', () => ({ setTrackerIssueKeyPrefix }));

vi.mock('../../theme/ThemeManager', () => ({
  updateNativeTheme: vi.fn(),
  updateWindowTitleBars: vi.fn(),
}));

vi.mock('../../window/WindowManager', () => ({
  createWindow: vi.fn(),
  findWindowByWorkspace: vi.fn(() => null),
}));

vi.mock('../../window/EmptyWindow', () => ({
  openProjectWindow: vi.fn(),
}));

vi.mock('../../utils/logger', () => ({
  logger: {
    store: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  },
}));

const { startExtensionBackendModules, stopExtensionBackendModules } = vi.hoisted(() => ({
  startExtensionBackendModules: vi.fn().mockResolvedValue(undefined),
  stopExtensionBackendModules: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../extensions/backendModuleLifecycle', () => ({
  startExtensionBackendModules,
  stopExtensionBackendModules,
  getDefaultBackendModuleLifecycleDeps: vi.fn(() => ({})),
}));

import { ALPHA_FEATURES } from '../../../shared/alphaFeatures';
import { DEVELOPER_FEATURES } from '../../../shared/developerFeatures';
import { getAppSetting, getSessionSyncConfig, setAppSetting, setSessionSyncConfig, type SessionSyncConfig } from '../../utils/store';
import { getPersonalOrgId, getPersonalUserId, isAuthenticated } from '../StytchAuthService';
import { createProjectSyncScopeWrites } from '../sync/projectSyncScopeWrites';
import { asPersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import {
  ALLOWED_APP_KEYS,
  ALLOWED_WORKSPACE_KEYS,
  DENIED_APP_KEYS,
  SettingsControlService,
} from '../SettingsControlService';
import { getWorkspaceState, type WorkspaceState } from '../../utils/store';
import { createWindow, findWindowByWorkspace } from '../../window/WindowManager';
import { openProjectWindow } from '../../window/EmptyWindow';

describe('SettingsControlService permission diagnostics', () => {
  it.each([
    [{ permissionMode: 'bypass-all', allowAllUsesClassifier: true }, 'Agent-verified', true],
    [{ permissionMode: 'bypass-all', allowAllUsesClassifier: false }, 'Allow everything', false],
    [{ permissionMode: 'bypass-all' }, 'Allow everything', false],
    [{ permissionMode: 'allow-all', allowAllUsesClassifier: true }, 'Allow edits only', true],
    [{ permissionMode: 'ask', allowAllUsesClassifier: true }, 'Ask every time', true],
    [{ permissionMode: null, allowAllUsesClassifier: true }, 'Untrusted', true],
    [undefined, 'Untrusted', false],
  ] as const)('distinguishes the workspace policy for %j', (agentPermissions, agentTrustLabel, allowAllUsesClassifier) => {
    vi.mocked(getWorkspaceState).mockReturnValueOnce({ agentPermissions } as WorkspaceState);

    expect(SettingsControlService.getInstance().getOverview('/workspace').workspace).toMatchObject({
      agentPermissionMode: agentPermissions?.permissionMode ?? null,
      allowAllUsesClassifier,
      agentTrustLabel,
    });
  });

  it('does not invent workspace permissions without a workspace', () => {
    expect(SettingsControlService.getInstance().getOverview(undefined)).not.toHaveProperty('workspace');
  });
});

describe('SettingsControlService allowlist invariants', () => {
  it('does not include any DENIED_APP_KEYS in ALLOWED_APP_KEYS', () => {
    // The whole point of the deny list: if anyone ever adds, say, `apiKeys` to
    // the allow list (intentionally or via a bad merge), this fails in CI.
    const allow = new Set<string>(ALLOWED_APP_KEYS);
    for (const denied of DENIED_APP_KEYS) {
      expect(allow.has(denied), `denied key "${denied}" must NOT be in ALLOWED_APP_KEYS`).toBe(false);
    }
  });

  it('explicitly denies known secret-bearing keys', () => {
    // Sanity check the deny list itself didn't get accidentally emptied.
    const denied = new Set<string>(DENIED_APP_KEYS);
    expect(denied.has('apiKeys')).toBe(true);
    expect(denied.has('globalApiKeys')).toBe(true);
    expect(denied.has('stytchAuth')).toBe(true);
    expect(denied.has('shareKeys')).toBe(true);
  });

  it('only allows curated app-level keys', () => {
    // If you intentionally add a new allowed key, update this assertion. The
    // point is to make new additions a deliberate, visible diff.
    expect([...ALLOWED_APP_KEYS].sort()).toEqual(
      [
        'alphaFeatures',
        'analyticsEnabled',
        'betaFeatures',
        'completionSoundEnabled',
        'defaultAIModel',
        'developerFeatures',
        'extensionSettings',
        'osNotificationsEnabled',
        'preferredAgentLanguage',
        'sessionSync',
        'settingsAgentToolsDisabled',
        'spellcheckEnabled',
        'spellcheckLanguages',
        'theme',
        'voiceMode',
      ].sort(),
    );
  });

  it('only allows curated workspace-level keys', () => {
    expect([...ALLOWED_WORKSPACE_KEYS].sort()).toEqual(
      ['agentPermissions', 'issueKeyPrefix'].sort(),
    );
  });
});

describe('SettingsControlService.setExtensionEnabled', () => {
  it('starts backend modules when enabling, mirroring the Settings UI IPC path', async () => {
    const service = SettingsControlService.getInstance();
    await service.setExtensionEnabled('session-1', {
      extensionId: 'com.nimbalyst.github-issues-importer',
      enabled: true,
    });
    expect(startExtensionBackendModules).toHaveBeenCalledWith(
      'com.nimbalyst.github-issues-importer',
      expect.anything(),
    );
    expect(stopExtensionBackendModules).not.toHaveBeenCalled();
  });

  it('stops backend modules when disabling', async () => {
    const service = SettingsControlService.getInstance();
    await service.setExtensionEnabled('session-1', {
      extensionId: 'com.nimbalyst.github-issues-importer',
      enabled: false,
    });
    expect(stopExtensionBackendModules).toHaveBeenCalledWith(
      'com.nimbalyst.github-issues-importer',
      expect.anything(),
    );
  });
});

describe('SettingsControlService.setIssueKeyPrefix', () => {
  it('returns the server conflict message instead of persisting a taken prefix', async () => {
    setTrackerIssueKeyPrefix.mockResolvedValueOnce({
      success: false,
      error: 'Prefix NIM is already used by project "Nimbalyst Core". Try NIMA.',
      suggestedPrefix: 'NIMA',
    });
    const result = await SettingsControlService.getInstance().setIssueKeyPrefix('session-prefix', {
      workspacePath: '/workspace',
      prefix: 'NIM',
    });

    expect(result).toEqual({
      ok: false,
      message: 'Prefix NIM is already used by project "Nimbalyst Core". Try NIMA.',
    });
  });
});

describe('SettingsControlService.toggleFeature', () => {
  // Developer Mode on, so the gate is never what a failure below is about.
  function developerModeOn() {
    vi.mocked(getAppSetting).mockImplementation((key: string) =>
      key === 'developerMode' ? (true as never) : (undefined as never),
    );
  }

  it('refuses a tag this build does not register instead of writing a dead key', async () => {
    // #1501: `alphaFeatures.session-fleet: true` was persisted and shown as
    // enabled, while no such feature exists -- so the flag "had no effect".
    developerModeOn();
    vi.mocked(setAppSetting).mockClear();

    const result = await SettingsControlService.getInstance().toggleFeature('session-unknown-tag', {
      bucket: 'alpha',
      tag: 'session-fleet',
      enabled: true,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('session-fleet');
    // The caller is told what it could have asked for.
    for (const feature of ALPHA_FEATURES) {
      expect(result.message).toContain(feature.tag);
    }
    expect(setAppSetting).not.toHaveBeenCalled();
  });

  it('still toggles every registered tag', async () => {
    developerModeOn();

    for (const [bucket, registry, key] of [
      ['alpha', ALPHA_FEATURES, 'alphaFeatures'],
      ['developer', DEVELOPER_FEATURES, 'developerFeatures'],
    ] as const) {
      for (const feature of registry) {
        vi.mocked(setAppSetting).mockClear();
        const result = await SettingsControlService.getInstance().toggleFeature(
          `session-${bucket}-${feature.tag}`,
          { bucket, tag: feature.tag, enabled: true },
        );

        expect(result, `${bucket}/${feature.tag} must remain toggleable`).toMatchObject({
          ok: true,
          after: true,
        });
        expect(setAppSetting).toHaveBeenCalledWith(key, { [feature.tag]: true });
      }
    }
  });

  it('rejects an unknown bucket rather than writing it into developerFeatures', async () => {
    developerModeOn();
    vi.mocked(setAppSetting).mockClear();

    const result = await SettingsControlService.getInstance().toggleFeature('session-bad-bucket', {
      // The MCP tool schema declares an enum but nothing enforces it at runtime,
      // and the old key fallback made every unknown bucket a developer write.
      bucket: 'gamma' as 'alpha',
      tag: 'worktrees',
      enabled: true,
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('gamma');
    expect(setAppSetting).not.toHaveBeenCalled();
  });

  it.each(['constructor', '__proto__', 'toString'])(
    'rejects inherited object property "%s" as a bucket',
    async (bucket) => {
      developerModeOn();
      vi.mocked(setAppSetting).mockClear();

      const result = await SettingsControlService.getInstance().toggleFeature(`session-proto-${bucket}`, {
        bucket: bucket as 'alpha',
        tag: 'worktrees',
        enabled: true,
      });

      expect(result).toMatchObject({ ok: false });
      expect(result.message).toContain('Unknown feature bucket');
      expect(setAppSetting).not.toHaveBeenCalled();
    },
  );

  it('reports the missing tag before asking the user for Developer Mode', async () => {
    // Developer Mode off: an unregistered tag can never be toggled, so sending
    // the user to Settings > Advanced first would be a dead end.
    vi.mocked(getAppSetting).mockImplementation(() => undefined as never);
    vi.mocked(setAppSetting).mockClear();

    const result = await SettingsControlService.getInstance().toggleFeature('session-no-devmode', {
      bucket: 'alpha',
      tag: 'session-fleet',
      enabled: true,
    });

    expect(result.ok).toBe(false);
    expect(result.requiresUserAction).toBeUndefined();
    expect(result.message).toContain('session-fleet');
    expect(setAppSetting).not.toHaveBeenCalled();
  });
});

describe('SettingsControlService.openWorkspace', () => {
  // The agent's workspace_open tool opens projects like every other path: the
  // shared helper focuses (and switches) the window that has it, else binds the
  // start page window, else creates one.
  it('opens through the shared project-window helper rather than creating a window itself', async () => {
    const result = await SettingsControlService.getInstance().openWorkspace('session-open', { workspacePath: process.cwd() });

    expect(result.ok).toBe(true);
    expect(openProjectWindow).toHaveBeenCalledWith(process.cwd());
    expect(createWindow).not.toHaveBeenCalled();
  });
});

describe('SettingsControlService.setProjectSync (sync_set_for_project)', () => {
  function run(stored: SessionSyncConfig, enableSessionSync: boolean, sessionId: string) {
    vi.mocked(isAuthenticated).mockReturnValue(true);
    vi.mocked(getSessionSyncConfig).mockReturnValue(stored);
    vi.mocked(setSessionSyncConfig).mockClear();
    holdProjects.mockClear();
    return SettingsControlService.getInstance().setProjectSync(sessionId, { workspacePath: '/p', enableSessionSync });
  }

  it('under all mode, disabling excludes the project and enabling removes the exclusion', async () => {
    const all: SessionSyncConfig = { enabled: true, serverUrl: '', enabledProjects: [], projectMode: 'all', excludedProjects: [] };
    const off = await run(all, false, 'sync-all-off');
    expect(off.ok).toBe(true);
    expect(vi.mocked(setSessionSyncConfig).mock.calls[0][0]).toMatchObject({ enabled: true, excludedProjects: ['/p'], enabledProjects: [] });
    expect(holdProjects).not.toHaveBeenCalled();

    await run({ ...all, excludedProjects: ['/p'] }, true, 'sync-all-on');
    expect(vi.mocked(setSessionSyncConfig).mock.calls[0][0]).toMatchObject({ enabled: true, excludedProjects: [] });
    expect(holdProjects).toHaveBeenCalledWith(['/p']);
  });

  it('under selected mode edits the enabled list as before', async () => {
    await run({ enabled: false, serverUrl: '', enabledProjects: [] }, true, 'sync-selected-on');
    expect(vi.mocked(setSessionSyncConfig).mock.calls[0][0]).toMatchObject({ enabled: true, enabledProjects: ['/p'] });
    expect(holdProjects).toHaveBeenCalledWith(['/p']);
    await run({ enabled: true, serverUrl: '', enabledProjects: ['/p'] }, false, 'sync-selected-off');
    const written = vi.mocked(setSessionSyncConfig).mock.calls[0][0];
    expect(written).toMatchObject({ enabled: false, enabledProjects: [] });
    expect(written?.excludedProjects).toBeUndefined();
  });

  it('M1: enabled then disabled through the tool, the Mobile App page leaves sync off instead of starting All', async () => {
    let stored: SessionSyncConfig | undefined = { enabled: false, serverUrl: '', enabledProjects: [] }; // sign-in bootstrap
    vi.mocked(isAuthenticated).mockReturnValue(true);
    vi.mocked(getPersonalOrgId).mockReturnValue('org-1');
    vi.mocked(getPersonalUserId).mockReturnValue(asPersonalMemberId('member-1'));
    vi.mocked(getSessionSyncConfig).mockImplementation(() => stored);
    vi.mocked(setSessionSyncConfig).mockImplementation(config => { stored = config; });
    try {
      expect((await SettingsControlService.getInstance().setProjectSync('m1-on', { workspacePath: '/p', enableSessionSync: true })).ok).toBe(true);
      expect((await SettingsControlService.getInstance().setProjectSync('m1-off', { workspacePath: '/p', enableSessionSync: false })).ok).toBe(true);
      expect(stored).toMatchObject({ enabled: false, enabledProjects: [] });
      expect(stored?.projectMode).toBeUndefined();
      expect(stored?.mobileProjectPreselectDone).toBeUndefined();

      const page = createProjectSyncScopeWrites({
        getConfig: () => stored, setConfig: config => { stored = config; }, holdProjects: vi.fn(), listCoverageCandidates: async () => ['/p', '/q'],
        resolve: path => path, refreshProjectConfig: vi.fn(), applySync: vi.fn(async () => {}), log: vi.fn(),
        hasSyncHistory: () => false, // even if sync never ran long enough to leave other traces
      });
      expect(await page.preselectOnce('/p')).toMatchObject({ success: true, selected: false });
      expect(stored).toMatchObject({ enabled: false, enabledProjects: [], mobileProjectPreselectDone: true });
      expect(stored?.projectMode).toBeUndefined();
    } finally {
      vi.mocked(getSessionSyncConfig).mockReset().mockReturnValue(undefined);
      vi.mocked(setSessionSyncConfig).mockReset();
      vi.mocked(getPersonalOrgId).mockReturnValue(null);
      vi.mocked(getPersonalUserId).mockReturnValue(null);
    }
  });

  it('reports the mode and exclusions in the overview', () => {
    vi.mocked(getSessionSyncConfig).mockReturnValue({ enabled: true, serverUrl: '', projectMode: 'all', excludedProjects: ['/x'] });
    const overview = SettingsControlService.getInstance().getOverview('/p');
    // Holding uploads for a phone is not reported as sync being off.
    expect(overview.sessionSync).toMatchObject({ enabled: true, awaitingOtherDevice: true, projectMode: 'all', excludedProjects: ['/x'], enabledProjects: [] });
    expect(overview.workspace).toMatchObject({ sessionSyncEnabled: true });
  });
});
