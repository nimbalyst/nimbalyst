// @vitest-environment jsdom
/**
 * Renders every built-in settings page with its prerequisites turned on and
 * compares what is there with the palette's catalog, in both directions.
 */
import React from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { DialogProvider } from '../../../contexts/DialogContext';
import {
  advancedSettingsAtom,
  aiProviderSettingsAtom,
  developerFeatureSettingsAtom,
  notificationSettingsAtom,
  syncConfigAtom,
  voiceModeSettingsAtom,
} from '../../../store/atoms/appSettings';
import { dbActiveBackendAtom } from '../../../store/atoms/dbMigration';
import { dictationSettingsAtom } from '../../../store/atoms/dictation';
import { activeWorkspacePathAtom, multiProjectModeAtom } from '../../../store/atoms/openProjects';
import { stytchAuthAtom } from '../../../store/atoms/stytchAuth';
import { trackerAutomationAtom } from '../../../store/atoms/trackerAutomationAtoms';
import { SettingsView } from '../SettingsView';
import { SETTING_IDS, SETTINGS_CONTROLS, settingExistsHere, settingRoute, type SettingId } from '../settingsControls';
import { settingsRoutes, type SettingsDestination } from '../settingsRoutes';

const WORKSPACE = '/w/app';

/** Replies by invoke channel, or by method path for the typed bridges. Anything else answers undefined. */
const REPLIES: Record<string, unknown> = {
  'app-settings:get': true,
  'sync:get-devices': { success: true, devices: [{ deviceId: 'phone', name: 'Phone', type: 'mobile', platform: 'ios', connectedAt: 1, lastActiveAt: 1 }] },
  'claudeCode.getEnv': {},
  'claude-plugin:fetch-marketplace': { success: true, data: { plugins: [] } },
  'claude-plugin:list-installed': { success: true, data: [] },
  'mcp-config:read-user': { mcpServers: {} },
  'mcp-config:read-workspace': { mcpServers: {} },
  'db:migration:get-status': { success: true, activeBackend: 'pglite', migratedDirs: ['/w/pglite-db.migrated-1'], pgliteDirExists: true },
  'extension-marketplace:fetch-registry': { success: true, data: { extensions: [], categories: [] } },
  'extension-marketplace:get-installed': { success: true, data: {} },
  'extension-marketplace:check-updates': { success: true, data: [] },
  'extensions:list-installed': [],
  'extensions.permissions.listEnabledModules': [],
  'extensions.permissions.listHostState': [],
  'extensions.permissions.usageSummary': [],
  'extensions.permissions.usageEventsAll': [],
  'extensions.permissions.listDescriptors': [],
  'permissions:getWorkspacePermissions': {
    permissionMode: 'ask', allowedPatterns: [], additionalDirectories: [], allowedUrlPatterns: [],
    inboundProjects: [], orchestration: { project: null, targets: [] },
  },
  'tracker-local-key:get-prefix-config': { prefix: 'APP', hasIssuedNumbers: false },
  'stytch.getAuthState': { isAuthenticated: true, user: { user_id: 'u' } },
  'team.getGitRemote': { success: true, remote: null },
  'team.findForWorkspace': { success: true, team: null },
  'openai-compatible:list': [{ id: 'cloud', name: 'Ollama Cloud', baseUrl: 'https://ollama.com', hasApiKey: true }],
  'ollama-usage:get-settings': { enabled: true, endpointId: 'cloud' },
  prGhAccounts: { success: true, data: [{ login: 'octo', host: 'github.com', active: true }] },
  prGetAccountConfig: { success: true, data: { defaultAccount: 'octo', override: null, effective: 'octo' } },
};

const ALL_PROVIDERS = [
  'claude', 'claude-code', 'claude-code-cli', 'openai', 'openai-codex', 'opencode', 'copilot-cli', 'grok-build',
  'cursor-agent', 'antigravity-gemini-agent', 'lmstudio', 'openai-compatible',
];

function turnEverythingOn() {
  store.set(advancedSettingsAtom, (prev) => ({ ...prev, showDirectChatProviders: true }));
  store.set(developerFeatureSettingsAtom, (prev) => ({ ...prev, developerMode: true }));
  store.set(notificationSettingsAtom, (prev) => ({ ...prev, completionSoundEnabled: true, osNotificationsEnabled: true }));
  store.set(dictationSettingsAtom, (prev) => ({ ...prev, enabled: true }));
  store.set(trackerAutomationAtom, (prev) => ({ ...prev, enabled: true }));
  store.set(voiceModeSettingsAtom, (prev) => ({ ...prev, enabled: true, engine: 'realtime' as const }));
  store.set(multiProjectModeAtom, true);
  store.set(activeWorkspacePathAtom, WORKSPACE);
  store.set(dbActiveBackendAtom, 'pglite');
  store.set(syncConfigAtom, (prev) => ({ ...prev, enabled: true }));
  store.set(stytchAuthAtom, { isAuthenticated: true, user: { user_id: 'u', emails: [{ email: 'a@example.com' }] } });
  store.set(aiProviderSettingsAtom, (prev) => ({
    ...prev,
    providers: Object.fromEntries(ALL_PROVIDERS.map((id) => [id, { enabled: true, testStatus: 'idle' as const }])),
    apiKeys: { openai: 'test' },
  }));
}

/** Same object for the same path, as the real bridge gives: panels list parts of it as effect dependencies. */
const bridge = new Map<string, unknown>();
function callable(path: string): unknown {
  if (!bridge.has(path)) {
    bridge.set(path, new Proxy(
      async (...args: unknown[]) => REPLIES[path === 'invoke' ? String(args[0]) : path],
      {
        get: (_target, key) => {
          if (typeof key !== 'string' || key === 'then') return undefined;
          if (/^on([A-Z]|$)/.test(key)) return () => () => {};
          return callable(path ? `${path}.${key}` : key);
        },
      },
    ));
  }
  return bridge.get(path);
}

/** Inputs that are not settings. Everything else has to be in the catalog. */
const NOT_SETTINGS = [
  'account: you@example.com', // signs in another account
  'claude-plugins: Search Claude Code plugins',
  'marketplace: Search extensions...',
];

const EVERYTHING_AVAILABLE = { developerMode: true, showDirectChatProviders: true, teamsConfigured: true, pgliteActive: true };
const pages = settingsRoutes.filter((route) => route.isAvailable?.(EVERYTHING_AVAILABLE) ?? true);

class Boundary extends React.Component<{ children: React.ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() { return this.state.error ? <pre data-crash>{String(this.state.error.stack)}</pre> : this.props.children; }
}

const unlisted: string[] = [];
const crashed: string[] = [];
const shown = new Map<string, string>();

beforeAll(async () => {
  (window as unknown as { electronAPI: unknown }).electronAPI = callable('');
  HTMLElement.prototype.scrollIntoView = vi.fn();
  for (const route of pages) {
    turnEverythingOn();
    const destination = (route.scope === 'project'
      ? { scope: 'project', category: route.id, target: { kind: 'workspace', workspacePath: WORKSPACE } }
      : { scope: route.scope, category: route.id }) as SettingsDestination;
    const view = render(
      <Provider store={store}>
        <Boundary>
          <DialogProvider>
            <SettingsView
              workspacePath={WORKSPACE}
              workspaceName="app"
              onClose={() => {}}
              initialCategory={route.id}
              initialScope={route.scope}
              initialDestination={destination}
            />
          </DialogProvider>
        </Boundary>
      </Provider>,
    );
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    const crash = view.container.querySelector('[data-crash]');
    if (crash) crashed.push(`${route.id}: ${crash.textContent?.slice(0, 300)}`);
    const page = view.container.querySelector('main');
    page?.querySelectorAll<HTMLElement>('[data-setting-id]').forEach((element) => {
      const id = element.dataset.settingId!;
      shown.set(id, `${shown.get(id) ?? ''} ${element.textContent} ${element.getAttribute('aria-label') ?? ''}`);
    });
    page?.querySelectorAll<HTMLInputElement>('input, select, textarea').forEach((control) => {
      const id = control.closest<HTMLElement>('[data-setting-id]')?.dataset.settingId as SettingId | undefined;
      if (id && settingRoute(id) === route.id) return;
      unlisted.push(`${route.id}: ${control.ariaLabel || control.placeholder || control.id || control.closest('div')?.textContent?.slice(0, 80)}`);
    });
    view.unmount();
  }
}, 40_000);
afterAll(cleanup);

describe('settings the palette can find', () => {
  it('are compared against pages that all rendered', () => expect(crashed).toEqual([]));
  it('include every input on every page', () => {
    expect(unlisted.filter((control) => !NOT_SETTINGS.includes(control))).toEqual([]);
  });
  it('are all on their page, under the title that search shows', () => {
    const missing = SETTING_IDS
      .filter((id) => settingExistsHere(id))
      .filter((id) => !shown.get(id)?.includes(SETTINGS_CONTROLS[id].title))
      .map((id) => `${id} ${shown.has(id) ? `says "${shown.get(id)?.slice(0, 60)}"` : 'is not shown'}`);
    expect(missing).toEqual([]);
  });
});
