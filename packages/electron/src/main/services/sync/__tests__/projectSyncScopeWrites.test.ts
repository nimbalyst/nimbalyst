// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { asPersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import type { SessionSyncConfig } from '../../../utils/store';
import { createProjectSyncScopeWrites } from '../projectSyncScopeWrites';
import { applySyncPreferences, projectConfigPaths, withPairingIdentity } from '../projectSyncConfig';
import { createProjectConfigEligibility, noticeProjectConfigEligibility, startProjectConfigEligibility } from '../projectConfigEligibility';
import { claimPhonePaired } from '../phonePairedClaims';

vi.mock('../../../utils/store', () => ({ store: { get: (key: string) => key === 'sessionSync' ? { projectMode: 'all' } : undefined, set: vi.fn() } }));
vi.mock('../../../window/windowState', () => ({ listOpenWorkspacePaths: () => [], onWorkspaceBoundToWindow: () => () => {} }));
vi.mock('../../../file/GitWatcherLifecycle', () => ({ onWorkspaceUsageChanged: () => () => {} }));
import { persistActivePersonalSyncProfile, switchPersonalSyncProfile } from '../../PersonalSyncProfiles';

const resolve = (path: string) => path.replace(/_worktrees\/.*$/, '');

function setup(initial: SessionSyncConfig | undefined, candidates: string[] = []) {
  let stored = initial;
  const writes: SessionSyncConfig[] = [];
  const held: string[][] = [];
  const deps = {
    getConfig: () => stored,
    setConfig: vi.fn((config: SessionSyncConfig | undefined) => { stored = config; if (config) writes.push(config); }),
    holdProjects: vi.fn((paths: readonly string[]) => { held.push([...paths]); }),
    listCoverageCandidates: vi.fn(async () => candidates),
    resolve,
    refreshProjectConfig: vi.fn(),
    applySync: vi.fn(async () => {}),
    log: vi.fn(),
  };
  return { writes: createProjectSyncScopeWrites(deps), deps, configWrites: writes, held, stored: () => stored };
}

describe('sync:set-project-mode', () => {
  it('switches to all with one write and one trigger, holding only projects it newly covers', async () => {
    const { writes, deps, configWrites, held, stored } = setup({
      enabled: true, serverUrl: '', enabledProjects: ['/a'], docSyncEnabledProjects: ['/a'], personalOrgId: 'org',
    }, ['/a', '/b', '/b_worktrees/fix', '/c']);

    const result = await writes.setProjectMode({ mode: 'all', excludedProjects: ['/c'] });

    expect(result.success).toBe(true);
    expect(configWrites).toHaveLength(1);
    expect(deps.applySync).toHaveBeenCalledTimes(1);
    // Holds are written before the config, so no publish sees /b covered without its hold.
    expect(deps.holdProjects.mock.invocationCallOrder[0]).toBeLessThan(deps.setConfig.mock.invocationCallOrder[0]);
    expect(held.flat().sort()).toEqual(['/b', '/b_worktrees/fix']);
    expect(stored()).toMatchObject({
      enabled: true, projectMode: 'all', excludedProjects: ['/c'], enabledProjects: ['/a'], docSyncEnabledProjects: ['/a'],
    });
    // The mode is saved into the account's profile so it survives a switch.
    expect(stored()?.personalSyncProfiles?.org).toMatchObject({ projectMode: 'all', excludedProjects: ['/c'] });
  });

  it('holds a project whose exclusion is removed, keeps absent lists, and turns sync off for an empty selection', async () => {
    const { writes, held, stored } = setup({
      enabled: true, serverUrl: '', enabledProjects: [], projectMode: 'all', excludedProjects: ['/c', '/d'],
    }, []);
    await writes.setProjectMode({ mode: 'all', excludedProjects: ['/d'] });
    expect(held.flat()).toEqual(['/c']);

    await writes.setProjectMode({ mode: 'selected' });
    expect(stored()).toMatchObject({ enabled: false, projectMode: 'selected', excludedProjects: ['/d'], enabledProjects: [] });
  });

  it('rejects an unknown mode without writing', async () => {
    const { writes, configWrites } = setup(undefined);
    const result = await writes.setProjectMode({ mode: 'everything' as never });
    expect(result.success).toBe(false);
    expect(configWrites).toHaveLength(0);
  });
});

describe('sync:preselect-mobile-project-once', () => {
  it('starts a new setup in all mode once, and reports it turned sync on', async () => {
    const { writes, stored, deps, held } = setup(undefined, ['/a', '/b']);
    const [first, second] = await Promise.all([writes.preselectOnce('/a'), writes.preselectOnce('/a')]);
    expect(first).toMatchObject({ success: true, selected: true });
    expect(second).toMatchObject({ success: true, selected: false });
    expect(stored()).toMatchObject({ enabled: true, projectMode: 'all', mobileProjectPreselectDone: true });
    expect(stored()?.enabledProjects).toEqual([]);
    expect(held.flat().sort()).toEqual(['/a', '/b']);
    expect(deps.applySync).toHaveBeenCalledTimes(1);
  });

  it('leaves an existing selection alone', async () => {
    const { writes, stored } = setup({ enabled: true, serverUrl: '', enabledProjects: ['/a'] });
    expect(await writes.preselectOnce('/b')).toMatchObject({ success: true, selected: false });
    expect(stored()).toMatchObject({ enabledProjects: ['/a'], mobileProjectPreselectDone: true });
    expect(stored()?.projectMode).toBeUndefined();
  });
});

describe('project selection and per-project toggles', () => {
  it('selected-mode selection behaves as before: holds added projects and turns sync off when emptied', async () => {
    const { writes, held, stored, deps } = setup({ enabled: true, serverUrl: '', enabledProjects: ['/a'] });
    await writes.setProjectSelection({ enabledProjects: ['/a', '/b'], docSyncEnabledProjects: [] });
    expect(held.flat()).toEqual(['/b']);
    expect(deps.applySync).toHaveBeenLastCalledWith({ docSyncChanged: false, coverageChanged: true });
    await writes.setProjectSelection({ enabledProjects: [], docSyncEnabledProjects: [] });
    expect(stored()?.enabled).toBe(false);
  });

  it('under all mode a toggle edits the exclusions; under selected the enabled list', async () => {
    const all = setup({ enabled: true, serverUrl: '', enabledProjects: [], projectMode: 'all', excludedProjects: [] });
    await all.writes.setProjectCovered('/x', false);
    expect(all.stored()).toMatchObject({ enabled: true, excludedProjects: ['/x'], enabledProjects: [] });
    await all.writes.setProjectCovered('/x', true);
    expect(all.stored()?.excludedProjects).toEqual([]);
    expect(all.held.flat()).toEqual(['/x']);

    const selected = setup({ enabled: true, serverUrl: '', enabledProjects: ['/x'] });
    await selected.writes.setProjectCovered('/x', false);
    expect(selected.stored()).toMatchObject({ enabled: false, enabledProjects: [] });
    expect(selected.stored()?.excludedProjects).toBeUndefined();
  });
});

describe('sync:set-config stores preferences only', () => {
  const stored: SessionSyncConfig = {
    enabled: true, serverUrl: '', enabledProjects: ['/b'], docSyncEnabledProjects: ['/b'], projectMode: 'all', excludedProjects: ['/c'],
    mobileProjectPreselectDone: true, personalOrgId: 'org-b', personalUserId: asPersonalMemberId('member-b'), idleTimeoutMinutes: 5,
    personalSyncProfiles: { 'org-a': { enabledProjects: ['/A'], docSyncEnabledProjects: [], projectMode: 'selected' } },
  };

  it('takes the five preference fields and nothing else; null and junk change nothing', () => {
    const next = applySyncPreferences(stored, {
      enabled: false, serverUrl: 'wss://x', environment: 'development', idleTimeoutMinutes: 9, preventSleepMode: 'always', preventSleepWhenSyncing: undefined,
      enabledProjects: ['/A'], docSyncEnabledProjects: ['/A'], projectMode: 'selected', excludedProjects: [], personalOrgId: 'org-a',
      personalUserId: asPersonalMemberId('member-a'), personalSyncProfiles: {}, mobileProjectPreselectDone: false,
    });
    expect(next).toEqual({ ...stored, serverUrl: 'wss://x', environment: 'development', idleTimeoutMinutes: 9, preventSleepMode: 'always' });
    expect(applySyncPreferences(stored, null)).toBe(stored);
    expect(applySyncPreferences(stored, 'off')).toBe(stored);
    // An invalid value keeps the stored one.
    expect(applySyncPreferences(stored, { idleTimeoutMinutes: 'soon', preventSleepMode: 'sometimes' })).toEqual(stored);
  });

  it('N4: a legacy config stored as off stays off after any number of renderer-shaped saves', () => {
    // No mode, a selection, and off: the renderer derives enabled:true from the selection and sends it with a keep-awake change.
    let config: SessionSyncConfig | undefined = { enabled: false, serverUrl: '', enabledProjects: ['/p'] };
    for (const preventSleepMode of ['always', 'pluggedIn', 'off'] as const) {
      config = applySyncPreferences(config, { ...config, enabled: true, preventSleepMode });
    }
    expect(config).toEqual({ enabled: false, serverUrl: '', enabledProjects: ['/p'], preventSleepMode: 'off' });
  });

  it('N8: a window still holding account A cannot move A\'s selection into account B', () => {
    const accountB: SessionSyncConfig = { enabled: false, serverUrl: '', enabledProjects: [], projectMode: 'selected', personalOrgId: 'org-b', personalUserId: asPersonalMemberId('member-b') };
    const next = applySyncPreferences(accountB, { enabled: true, serverUrl: '', enabledProjects: ['/A'], docSyncEnabledProjects: ['/A'], personalOrgId: 'org-a', idleTimeoutMinutes: 7 });
    expect(next).toEqual({ ...accountB, idleTimeoutMinutes: 7 });
  });

  it('with nothing stored, preferences go into a config that is off', () => {
    expect(applySyncPreferences(undefined, null)).toBeUndefined();
    expect(applySyncPreferences(undefined, { enabled: true, enabledProjects: ['/a'], environment: 'development', serverUrl: '' }))
      .toEqual({ enabled: false, serverUrl: '', enabledProjects: [], environment: 'development' });
  });

  it('R4: A in All with exclusions survives a switch to B, a renderer null, and a switch back', () => {
    let config: SessionSyncConfig = persistActivePersonalSyncProfile({
      enabled: true, serverUrl: '', enabledProjects: [], docSyncEnabledProjects: [], projectMode: 'all', excludedProjects: ['/secret'],
      personalOrgId: 'org-a', personalUserId: asPersonalMemberId('member-a'),
    });
    config = switchPersonalSyncProfile(config, { personalOrgId: 'org-b', personalUserId: 'member-b' });
    expect(config.enabled).toBe(false);
    config = applySyncPreferences(config, null)!;
    expect(config.personalSyncProfiles?.['org-a']).toMatchObject({ projectMode: 'all', excludedProjects: ['/secret'] });
    expect(config).toMatchObject({ personalOrgId: 'org-b', personalUserId: 'member-b' });
    config = switchPersonalSyncProfile(config, { personalOrgId: 'org-a', personalUserId: 'member-a' });
    expect(config).toMatchObject({ enabled: true, projectMode: 'all', excludedProjects: ['/secret'] });
  });
});

describe('N3: scope writes run one at a time', () => {
  it('an older call that fails cannot roll back a newer call that succeeded', async () => {
    const previous: SessionSyncConfig = { enabled: true, serverUrl: '', enabledProjects: ['/old'], personalOrgId: 'org' };
    const { writes, deps, stored } = setup(previous);
    let failFirst!: (error: Error) => void;
    deps.applySync
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { failFirst = reject; }))
      .mockImplementationOnce(async () => {});
    const first = writes.setProjectSelection({ enabledProjects: ['/first'] });
    const second = writes.setProjectSelection({ enabledProjects: ['/new'] });
    const mode = writes.setProjectMode({ mode: 'all', excludedProjects: ['/secret'] });
    await vi.waitFor(() => expect(deps.applySync).toHaveBeenCalledTimes(1));
    // The second write has not started while the first is still waiting on sync.
    expect(stored()?.enabledProjects).toEqual(['/first']);
    failFirst(new Error('init failed'));
    expect(await first).toMatchObject({ success: false, config: previous });
    expect(await second).toMatchObject({ success: true, enabledProjects: ['/new'] });
    expect(await mode).toMatchObject({ success: true });
    expect(stored()).toMatchObject({ enabledProjects: ['/new'], projectMode: 'all', excludedProjects: ['/secret'] });
  });

  it('a failed call does not roll back over a write made outside the queue after it', async () => {
    const previous: SessionSyncConfig = { enabled: true, serverUrl: '', enabledProjects: ['/a'] };
    const { writes, deps, stored } = setup(previous);
    deps.applySync.mockImplementationOnce(async () => {
      // Sync start persisting the account identity while this call waits.
      deps.setConfig({ ...stored()!, personalOrgId: 'org' });
      throw new Error('init failed');
    });
    const result = await writes.setProjectMode({ mode: 'all' });
    expect(result.success).toBe(false);
    expect(stored()).toMatchObject({ projectMode: 'all', personalOrgId: 'org' });
    expect(result.config).toEqual(stored());
  });
});

describe('R6: a failed sync start rolls the write back', () => {
  it('mode change, selection change and the new-setup default leave the previous config and report it', async () => {
    const previous: SessionSyncConfig = { enabled: true, serverUrl: '', enabledProjects: ['/a'] };
    const mode = setup(previous);
    mode.deps.applySync.mockRejectedValueOnce(new Error('init failed'));
    expect(await mode.writes.setProjectMode({ mode: 'all' })).toEqual({ success: false, error: 'init failed', config: previous });
    expect(mode.stored()).toEqual(previous);

    const selection = setup(previous);
    selection.deps.applySync.mockRejectedValueOnce(new Error('init failed'));
    expect(await selection.writes.setProjectSelection({ enabledProjects: ['/a', '/b'] })).toMatchObject({ success: false, config: previous });
    expect(selection.stored()).toEqual(previous);

    const fresh = setup(undefined);
    fresh.deps.applySync.mockRejectedValueOnce(new Error('init failed'));
    expect(await fresh.writes.preselectOnce('/a')).toMatchObject({ success: false, selected: false, config: null });
    expect(fresh.stored()).toBeUndefined();
    // Nothing consumed: the next mount tries the default again.
    expect(await fresh.writes.preselectOnce('/a')).toMatchObject({ success: true, selected: true });
  });
});

describe('R10: project config for a project that becomes eligible', () => {
  it('coalesces signals into one refresh per project, only in All mode', async () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn(async (_path: string) => {});
      let all = true;
      const eligibility = createProjectConfigEligibility({ refresh, isAllMode: () => all, resolve, warn: vi.fn(), delayMs: 2000 });
      eligibility.notice('/a');
      eligibility.notice('/a_worktrees/fix');
      eligibility.notice('/b');
      await vi.advanceTimersByTimeAsync(1999);
      expect(refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(refresh.mock.calls.map(([path]) => path).sort()).toEqual(['/a', '/b']);
      all = false;
      eligibility.notice('/c');
      await vi.advanceTimersByTimeAsync(2000);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
});

describe('a window opened directly on a project (R10)', () => {
  it('the background-init hook publishes that project config while sync runs, and does nothing after', async () => {
    vi.useFakeTimers();
    try {
      noticeProjectConfigEligibility('/before'); // sync not running: nothing to do
      const refresh = vi.fn(async (_path: string) => {});
      const stop = startProjectConfigEligibility(refresh, vi.fn());
      noticeProjectConfigEligibility('/opened');
      await vi.advanceTimersByTimeAsync(2000);
      expect(refresh.mock.calls.map(([path]) => path)).toEqual(['/opened']);
      stop();
      noticeProjectConfigEligibility('/after');
      await vi.advanceTimersByTimeAsync(2000);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('M1: what can mark an earlier setup', () => {
  it('pairing persists the identity only while sync is on, so a fresh sign-in drawing its code still starts in All', async () => {
    const bootstrap: SessionSyncConfig = { enabled: false, serverUrl: '', enabledProjects: [] };
    expect(withPairingIdentity(bootstrap, { personalOrgId: 'org', personalUserId: asPersonalMemberId('member') })).toBeUndefined();
    expect(withPairingIdentity({ ...bootstrap, enabled: true, enabledProjects: ['/p'] }, { personalOrgId: 'org', personalUserId: asPersonalMemberId('member') }))
      .toMatchObject({ personalOrgId: 'org', personalUserId: asPersonalMemberId('member') });

    const fresh = setup(bootstrap, ['/a']);
    expect(await fresh.writes.preselectOnce('/a')).toMatchObject({ success: true, selected: true });
    expect(fresh.stored()).toMatchObject({ enabled: true, projectMode: 'all' });
  });

  it('a page opened on an install where sync ran leaves an emptied setup off', async () => {
    const emptied = setup({ enabled: false, serverUrl: '', enabledProjects: [] });
    const writes = createProjectSyncScopeWrites({ ...emptied.deps, hasSyncHistory: () => true });
    expect(await writes.preselectOnce('/a')).toMatchObject({ success: true, selected: false });
    expect(emptied.stored()).toMatchObject({ enabled: false, mobileProjectPreselectDone: true });
    expect(emptied.stored()?.projectMode).toBeUndefined();
  });
});

describe('sync:claim-phone-paired', () => {
  it('is first once per key in this run, whichever window asks', () => {
    expect(claimPhonePaired('pairing-1')).toEqual({ first: true });
    expect(claimPhonePaired('pairing-1')).toEqual({ first: false });
    expect(claimPhonePaired('pairing-2')).toEqual({ first: true });
    expect(() => claimPhonePaired('')).toThrow();
    expect(() => claimPhonePaired(undefined)).toThrow();
  });
});

describe('project config publish set', () => {
  it('is the enabled list under selected, and open or recently active projects minus exclusions under all', () => {
    expect(projectConfigPaths({ enabledProjects: ['/closed'] }, ['/open'], ['/recent'], resolve)).toEqual(['/closed']);
    expect(projectConfigPaths({ enabledProjects: [] }, ['/open'], ['/recent'], resolve)).toEqual([]);
    expect(projectConfigPaths(
      { projectMode: 'all', excludedProjects: ['/secret'] },
      ['/open', '/secret'],
      ['/recent_worktrees/fix', '/open', '/secret_worktrees/x'],
      resolve,
    )).toEqual(['/open', '/recent']);
  });
});
