// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

vi.mock('../../../analytics/track', () => ({ track: vi.fn() }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} />,
}));
vi.mock('../../Accounts/AccountLoginForm', () => ({ AccountLoginForm: () => null }));
vi.mock('../MobilePairingCode', () => ({
  MOBILE_APP_STORE_URL: 'https://example.invalid',
  MobilePairingCode: () => null,
}));

import { syncConfigAtom } from '../../../store/atoms/appSettings';
import { stytchAuthAtom } from '../../../store/atoms/stytchAuth';
import { MobilePairingSteps } from '../MobilePairingSteps';
import type { MobileProjectSync } from '../useMobileProjectSync';

const sync: MobileProjectSync = {
  projects: [],
  enabledProjects: [],
  docSyncEnabledProjects: [],
  docSyncStatus: {},
  isAlpha: false,
  applyProjectSync: vi.fn(async () => {}),
};

function mount(signedIn: boolean, mainResult: unknown) {
  const invoke = vi.fn(async (channel: string, ..._args: unknown[]) =>
    channel === 'sync:preselect-mobile-project-once' ? mainResult : null);
  (window as any).electronAPI = { invoke, stytch: {} };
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
  afterEach(() => cleanup());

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
