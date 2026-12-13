// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

vi.mock('../../../analytics/track', () => ({ track: vi.fn() }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} />,
}));
vi.mock('../../Accounts/AccountLoginForm', () => ({ AccountLoginForm: () => null }));
vi.mock('../MobilePairingCode', () => ({
  MOBILE_APP_STORE_URL: 'https://example.invalid',
  MobilePairingCode: ({ surface }: { surface: string }) => <div data-testid={`pairing-code-${surface}`} />,
  MobilePairingKeyNote: () => null,
}));

import { track } from '../../../analytics/track';
import { syncConfigAtom, type SyncConfig } from '../../../store/atoms/appSettings';
import { stytchAuthAtom } from '../../../store/atoms/stytchAuth';
import { ALL_PROJECTS_OFFER_DISMISSED_KEY, MobileProjectModeChoice } from '../MobileProjectModeChoice';
import { MobileAppPanel } from '../MobileAppPanel';
import { MobilePairingSteps } from '../MobilePairingSteps';
import { useMobileProjectSync, type MobileProjectSync } from '../useMobileProjectSync';

function makeSync(overrides: Partial<MobileProjectSync> = {}): MobileProjectSync {
  const base: MobileProjectSync = {
    projects: [],
    mode: 'selected',
    syncOn: false,
    enabledProjects: [],
    excludedProjects: [],
    docSyncEnabledProjects: [],
    isOnPhone: () => false,
    docSyncStatus: {},
    isAlpha: false,
    applyProjectSync: vi.fn(async () => {}),
    setProjectMode: vi.fn(async () => true),
    projectsLoadFailed: false,
    retryProjects: vi.fn(async () => {}),
  };
  return { ...base, ...overrides };
}

const featureUsage = { get: vi.fn(async (_key: string) => undefined as unknown), record: vi.fn(async (_key: string) => ({})) };

function mount(signedIn: boolean, mainResult: unknown, sync: MobileProjectSync = makeSync()) {
  const invoke = vi.fn(async (channel: string, ..._args: unknown[]) =>
    channel === 'sync:preselect-mobile-project-once' ? mainResult : null);
  (window as any).electronAPI = { invoke, stytch: {}, featureUsage };
  const store = createStore();
  store.set(syncConfigAtom, { enabled: false, serverUrl: '', enabledProjects: [], idleTimeoutMinutes: 7 });
  store.set(stytchAuthAtom, { isAuthenticated: signedIn, user: signedIn ? { user_id: 'u1' } : null });
  render(
    <Provider store={store}>
      <MobilePairingSteps workspacePath="/work/app" sync={sync} onPaired={vi.fn()} surface="settings-setup" />
    </Provider>,
  );
  return { invoke, store };
}

describe('MobilePairingSteps pre-select', () => {
  afterEach(() => {
    cleanup();
    vi.mocked(track).mockClear();
  });

  it('applies a new setup that main started in All projects mode, with sync on and the mode reported', async () => {
    const { store } = mount(true, {
      success: true,
      selected: true,
      config: { enabled: true, projectMode: 'all', enabledProjects: [], excludedProjects: [], mobileProjectPreselectDone: true },
    });

    await waitFor(() => expect(store.get(syncConfigAtom).projectMode).toBe('all'));
    // `enabled` is main's: on, although the selected list is empty.
    expect(store.get(syncConfigAtom).enabled).toBe(true);
    expect(track).toHaveBeenCalledWith('sync_enabled', { projectCount: 0, mode: 'all' });
  });

  it('asks main to pre-select the workspace and applies the config main returns', async () => {
    const { invoke, store } = mount(true, {
      success: true,
      selected: true,
      config: { enabled: true, enabledProjects: ['/work/app'], mobileProjectPreselectDone: true },
    });

    expect(invoke).toHaveBeenCalledWith('sync:preselect-mobile-project-once', '/work/app');
    await waitFor(() => expect(store.get(syncConfigAtom).enabledProjects).toEqual(['/work/app']));
    // Fields main did not return are kept, not reset.
    expect(store.get(syncConfigAtom)).toMatchObject({ mobileProjectPreselectDone: true, idleTimeoutMinutes: 7 });
  });

  it('does not ask while signed out', async () => {
    const { invoke } = mount(false, null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(invoke).not.toHaveBeenCalledWith('sync:preselect-mobile-project-once', expect.anything());
  });
});

describe('MobilePairingSteps project choice', () => {
  afterEach(() => cleanup());

  const projects = [{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }];

  it('keeps retained project choices editable while signed out', () => {
    const sync = makeSync({ projects, mode: 'selected', syncOn: true, enabledProjects: ['/a'], isOnPhone: (path) => path === '/a' });
    mount(false, null, sync);

    fireEvent.click(screen.getByTestId('mobile-pairing-change-projects'));
    fireEvent.click(screen.getByLabelText('Sync b to mobile'));

    expect(sync.applyProjectSync).toHaveBeenCalledWith('mobile', ['/b'], true);
  });

  it('keeps retained choices editable while signed out even when main reports sync off', () => {
    // Stored config is off (enabled: false) but still holds a selection.
    const sync = makeSync({ projects, mode: 'selected', syncOn: false, enabledProjects: ['/a'], isOnPhone: (path) => path === '/a' });
    mount(false, null, sync);

    fireEvent.click(screen.getByTestId('mobile-pairing-change-projects'));
    fireEvent.click(screen.getByLabelText('Sync a to mobile'));

    expect(sync.applyProjectSync).toHaveBeenCalledWith('mobile', ['/a'], false);
  });

  it('signed in with sync off and nothing selected, choosing All projects goes through the mode switch', () => {
    const sync = makeSync({ projects, mode: 'selected', syncOn: false });
    mount(true, null, sync);

    fireEvent.click(screen.getByRole('radio', { name: /All projects/ }));

    expect(sync.setProjectMode).toHaveBeenCalledWith('all');
  });

  it('with sync off, a project checked in the choice that opened itself is written for the phone', () => {
    const sync = makeSync({ projects, mode: 'selected', syncOn: false });
    mount(true, null, sync);

    fireEvent.click(screen.getByLabelText('Sync a to mobile'));

    expect(sync.applyProjectSync).toHaveBeenCalledWith('mobile', ['/a'], true);
  });
});

describe('MobileProjectModeChoice', () => {
  beforeEach(() => {
    featureUsage.get.mockReset().mockResolvedValue(undefined);
    featureUsage.record.mockClear();
  });

  afterEach(() => {
    cleanup();
    featureUsage.get.mockReset().mockResolvedValue(undefined);
    featureUsage.record.mockClear();
  });

  function renderChoice(sync: MobileProjectSync) {
    (window as any).electronAPI = { invoke: vi.fn(), featureUsage };
    render(<Provider store={createStore()}><MobileProjectModeChoice sync={sync} /></Provider>);
  }

  const projects = [{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }, { path: '/c', name: 'c' }];

  it('"Not now" hides the offer and remembers it, and a remembered dismissal stays hidden', async () => {
    renderChoice(makeSync({ projects, mode: 'selected', syncOn: true, enabledProjects: ['/a'] }));
    fireEvent.click(await screen.findByTestId('mobile-project-all-offer-dismiss'));
    expect(screen.queryByTestId('mobile-project-all-offer')).toBeNull();
    expect(featureUsage.record).toHaveBeenCalledWith(ALL_PROJECTS_OFFER_DISMISSED_KEY);

    cleanup();
    featureUsage.get.mockResolvedValue({ count: 1 });
    renderChoice(makeSync({ projects, mode: 'selected', syncOn: true, enabledProjects: ['/a'] }));
    await waitFor(() => expect(featureUsage.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('mobile-project-all-offer')).toBeNull();
  });

  it('"Sync all projects" switches the mode and only then uses up the offer', async () => {
    const sync = makeSync({ projects, mode: 'selected', syncOn: true, enabledProjects: ['/a'] });
    renderChoice(sync);
    fireEvent.click(await screen.findByTestId('mobile-project-all-offer-accept'));
    await waitFor(() => expect(featureUsage.record).toHaveBeenCalledWith(ALL_PROJECTS_OFFER_DISMISSED_KEY));
    expect(sync.setProjectMode).toHaveBeenCalledWith('all');
  });

  it('a failed project-list load offers a retry that loads it again', () => {
    const sync = makeSync({ projects, mode: 'all', syncOn: true, projectsLoadFailed: true });
    renderChoice(sync);
    fireEvent.click(screen.getByTestId('mobile-project-load-retry'));
    expect(sync.retryProjects).toHaveBeenCalled();
  });

  it('a failed "Sync all projects" keeps the offer', async () => {
    const sync = makeSync({ projects, mode: 'selected', syncOn: true, enabledProjects: ['/a'], setProjectMode: vi.fn(async () => false) });
    renderChoice(sync);
    fireEvent.click(await screen.findByTestId('mobile-project-all-offer-accept'));
    await waitFor(() => expect(sync.setProjectMode).toHaveBeenCalledWith('all'));
    expect(featureUsage.record).not.toHaveBeenCalled();
  });
});

describe('useMobileProjectSync modes', () => {
  const baseConfig: SyncConfig = { enabled: true, serverUrl: '', enabledProjects: [], docSyncEnabledProjects: [], projectMode: 'all', excludedProjects: ['/c'] };

  function setup(config: SyncConfig, modeResult: (request: any) => unknown) {
    const invoke = vi.fn(async (channel: string, ...args: any[]) => {
      if (channel === 'get-recent-workspaces') return [{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }, { path: '/c', name: 'c' }];
      if (channel === 'sync:set-project-mode') return modeResult(args[0]);
      return { success: true };
    });
    (window as any).electronAPI = { invoke };
    const store = createStore();
    store.set(syncConfigAtom, config);
    const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;
    const hook = renderHook(() => useMobileProjectSync(null), { wrapper });
    return { invoke, store, hook };
  }

  afterEach(() => {
    cleanup();
    vi.mocked(track).mockClear();
  });

  it('leaving All with nothing selected seeds the selection with what the phone shows, and applies what main saved', async () => {
    const { invoke, store, hook } = setup(baseConfig, (request) => ({
      success: true,
      config: { ...baseConfig, projectMode: 'selected', enabledProjects: request.enabledProjects },
    }));
    await waitFor(() => expect(hook.result.current.projects).toHaveLength(3));

    await act(async () => {
      await hook.result.current.setProjectMode('selected');
    });

    expect(invoke).toHaveBeenCalledWith('sync:set-project-mode', { mode: 'selected', enabledProjects: ['/a', '/b'] });
    expect(store.get(syncConfigAtom)).toMatchObject({ projectMode: 'selected', enabledProjects: ['/a', '/b'], enabled: true });
    // Sync stayed on, so no enable/disable event.
    expect(track).not.toHaveBeenCalled();
  });

  it('under All, unchecking a project sends the new exclusions instead of the selected list', async () => {
    const { invoke, store, hook } = setup(baseConfig, (request) => ({
      success: true,
      config: { ...baseConfig, excludedProjects: request.excludedProjects },
    }));
    await waitFor(() => expect(hook.result.current.projects).toHaveLength(3));
    expect(hook.result.current.isOnPhone('/a')).toBe(true);
    expect(hook.result.current.isOnPhone('/c')).toBe(false);

    await act(async () => {
      await hook.result.current.applyProjectSync('mobile', ['/a'], false);
    });

    expect(invoke).toHaveBeenCalledWith('sync:set-project-mode', { mode: 'all', excludedProjects: ['/c', '/a'] });
    expect(invoke).not.toHaveBeenCalledWith('sync:set-project-selection', expect.anything());
    expect(store.get(syncConfigAtom).excludedProjects).toEqual(['/c', '/a']);
    expect(hook.result.current.isOnPhone('/a')).toBe(false);
  });

  it('rolls an exclusion back when main refuses it and reports the old config', async () => {
    const { store, hook } = setup(baseConfig, () => ({ success: false, error: 'busy', config: null }));
    const invoke = (window as any).electronAPI.invoke;
    const defaultImpl = invoke.getMockImplementation();
    invoke.mockImplementation(async (channel: string, ...args: any[]) =>
      channel === 'sync:get-config' ? baseConfig : defaultImpl(channel, ...args));
    await waitFor(() => expect(hook.result.current.projects).toHaveLength(3));
    await act(async () => {
      await hook.result.current.applyProjectSync('mobile', ['/a'], false);
    });
    expect(store.get(syncConfigAtom).excludedProjects).toEqual(['/c']);
  });

  function setupWith(config: SyncConfig, handlers: Record<string, (...args: any[]) => unknown>) {
    const invoke = vi.fn(async (channel: string, ...args: any[]) => {
      if (handlers[channel]) return handlers[channel](...args);
      if (channel === 'get-recent-workspaces') return [{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }, { path: '/c', name: 'c' }];
      return { success: true };
    });
    (window as any).electronAPI = { invoke };
    const store = createStore();
    store.set(syncConfigAtom, config);
    const wrapper = ({ children }: { children: React.ReactNode }) => <Provider store={store}>{children}</Provider>;
    const hook = renderHook(() => useMobileProjectSync(null), { wrapper });
    return { invoke, store, hook };
  }

  it('after the first of two writes lands and the second fails, shows what main saved, not the old snapshot', async () => {
    // Docs on for an excluded project under All: the exclusion is removed
    // (call 1 succeeds), then the doc list write resolves with a failure.
    const mainSaved: SyncConfig = { ...baseConfig, excludedProjects: [], docSyncEnabledProjects: [] };
    const { store, hook } = setupWith(baseConfig, {
      'sync:set-project-mode': () => ({ success: true, config: mainSaved }),
      'sync:set-project-selection': () => ({ success: false, error: 'reinit failed' }),
      'sync:get-config': () => mainSaved,
    });
    await waitFor(() => expect(hook.result.current.projects).toHaveLength(3));

    await act(async () => {
      await hook.result.current.applyProjectSync('docs', ['/c'], true);
    });

    expect(store.get(syncConfigAtom)).toMatchObject({ excludedProjects: [], docSyncEnabledProjects: [], enabled: true });
    expect(hook.result.current.isOnPhone('/c')).toBe(true);
  });

  it('a refused mode change leaves the atom equal to the config main reports', async () => {
    // Main may roll back or keep the write; either way the UI re-reads it.
    const mainSaved: SyncConfig = { ...baseConfig, projectMode: 'selected', enabledProjects: ['/a', '/b'] };
    const { store, hook } = setupWith(baseConfig, {
      'sync:set-project-mode': () => ({ success: false, error: 'init failed', config: mainSaved }),
      'sync:get-config': () => mainSaved,
    });
    await waitFor(() => expect(hook.result.current.projects).toHaveLength(3));

    let ok = true;
    await act(async () => {
      ok = await hook.result.current.setProjectMode('selected');
    });

    expect(ok).toBe(false);
    expect(store.get(syncConfigAtom)).toMatchObject({ projectMode: 'selected', enabledProjects: ['/a', '/b'] });
  });

  it('waits for the project list before planning All to Selected, so the seed is not empty', async () => {
    let releaseProjects: (value: unknown) => void = () => {};
    const projectsLoaded = new Promise((resolve) => {
      releaseProjects = resolve;
    });
    const { invoke, hook } = setupWith({ ...baseConfig, excludedProjects: [] }, {
      'get-recent-workspaces': () => projectsLoaded,
      'sync:set-project-mode': (request: any) => ({ success: true, config: { ...baseConfig, projectMode: 'selected', enabledProjects: request.enabledProjects } }),
    });

    let switched: Promise<boolean> = Promise.resolve(false);
    act(() => {
      switched = hook.result.current.setProjectMode('selected');
    });
    expect(invoke).not.toHaveBeenCalledWith('sync:set-project-mode', expect.anything());

    await act(async () => {
      releaseProjects([{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }]);
      await switched;
    });

    expect(invoke).toHaveBeenCalledWith('sync:set-project-mode', { mode: 'selected', enabledProjects: ['/a', '/b'] });
  });

  it('does not plan All to Selected from a failed project-list load; it keeps the mode, reports it, and retries', async () => {
    let failLoad = true;
    const { invoke, store, hook } = setupWith({ ...baseConfig, excludedProjects: [] }, {
      'get-recent-workspaces': async () => {
        if (failLoad) throw new Error('offline');
        return [{ path: '/a', name: 'a' }];
      },
      'sync:set-project-mode': (request: any) => ({ success: true, config: { ...baseConfig, projectMode: 'selected', enabledProjects: request.enabledProjects } }),
    });

    let ok = true;
    await act(async () => {
      ok = await hook.result.current.setProjectMode('selected');
    });

    expect(ok).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith('sync:set-project-mode', expect.anything());
    expect(store.get(syncConfigAtom).projectMode).toBe('all');
    expect(hook.result.current.projectsLoadFailed).toBe(true);

    failLoad = false;
    await act(async () => {
      await hook.result.current.retryProjects();
    });
    expect(hook.result.current.projectsLoadFailed).toBe(false);
    await act(async () => {
      ok = await hook.result.current.setProjectMode('selected');
    });
    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith('sync:set-project-mode', { mode: 'selected', enabledProjects: ['/a'] });
  });

  it('reports a legacy config main reported as off as off, even with a retained selection', () => {
    const legacyOff: SyncConfig = { enabled: false, serverUrl: '', enabledProjects: ['/p'], docSyncEnabledProjects: [] };
    const { hook } = setupWith(legacyOff, {});
    expect(hook.result.current.syncOn).toBe(false);
  });

  it('after a successful selection write, the atom takes the config main reports, not the optimistic one', async () => {
    const off: SyncConfig = { enabled: false, serverUrl: '', enabledProjects: [], docSyncEnabledProjects: [] };
    // Main saved the selection but reports sync still off (for example no account yet).
    const mainSaved: SyncConfig = { ...off, enabledProjects: ['/a'] };
    const { store, hook } = setupWith(off, { 'sync:get-config': () => mainSaved });
    await waitFor(() => expect(hook.result.current.projects).toHaveLength(3));

    await act(async () => {
      await hook.result.current.applyProjectSync('mobile', ['/a'], true);
    });

    expect(store.get(syncConfigAtom)).toMatchObject({ enabled: false, enabledProjects: ['/a'] });
  });

  it('choosing All from an off setup turns sync on and reports the mode', async () => {
    const off: SyncConfig = { enabled: false, serverUrl: '', enabledProjects: [], docSyncEnabledProjects: [] };
    const { store, hook } = setup(off, () => ({ success: true, config: { ...off, projectMode: 'all', enabled: true } }));
    await act(async () => {
      await hook.result.current.setProjectMode('all');
    });
    expect(store.get(syncConfigAtom).enabled).toBe(true);
    expect(track).toHaveBeenCalledWith('sync_enabled', { projectCount: 0, mode: 'all' });
  });
});

describe('MobileAppPanel Devices section', () => {
  afterEach(() => cleanup());

  it('starts collapsed at the bottom, and "Pair another device" on the collapsed heading expands it with the pairing card', async () => {
    const phone = { deviceId: 'phone', name: 'My iPhone', type: 'mobile', platform: 'ios', isOnline: true };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'sync:get-devices') return { success: true, accountId: 'acc', inventoryVersion: 1, devices: [phone] };
      if (channel === 'get-recent-workspaces') return [];
      return null;
    });
    (window as any).electronAPI = { invoke, stytch: {}, featureUsage };
    const store = createStore();
    store.set(syncConfigAtom, { enabled: true, serverUrl: '', projectMode: 'all', enabledProjects: [], excludedProjects: [] });
    store.set(stytchAuthAtom, { isAuthenticated: true, user: { user_id: 'u1' } });
    render(<Provider store={store}><MobileAppPanel /></Provider>);

    const disclosure = await screen.findByTestId('device-inventory-disclosure');
    await waitFor(() => expect(disclosure.textContent).toContain('Devices (1)'));
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    // Collapsed: the rows are not rendered.
    expect(screen.queryByText('My iPhone')).toBeNull();
    // Devices comes after the project choice on the page.
    const choice = screen.getByTestId('mobile-project-mode-choice');
    expect(choice.compareDocumentPosition(disclosure) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    fireEvent.click(screen.getByTestId('mobile-app-pair-another'));

    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('pairing-code-settings-pair-another')).toBeDefined();
  });
});
