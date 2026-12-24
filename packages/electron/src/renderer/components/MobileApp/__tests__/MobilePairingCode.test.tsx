// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

vi.mock('../../../analytics/track', () => ({ track: vi.fn() }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} />,
}));
vi.mock('@nimbalyst/runtime/utils/clipboard', () => ({ copyToClipboard: vi.fn() }));
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,') } }));

// Capture the watch's callback so the test can report a phone connecting.
const watch: { onConnected?: (device: any) => void; all: Array<(device: any) => void> } = { all: [] };
vi.mock('../usePairedDeviceWatch', () => ({
  usePairedDeviceWatch: (_active: boolean, onConnected: (device: any) => void) => {
    watch.onConnected = onConnected;
    if (!watch.all.includes(onConnected)) watch.all.push(onConnected);
    return { baselineAttempted: true };
  },
}));

import { track } from '../../../analytics/track';
import { MobilePairingCode } from '../MobilePairingCode';

describe('MobilePairingCode', () => {
  // Stands in for main's in-memory claim set, which every window shares.
  let claimed: Set<string>;
  let claimImpl: (request: { key: string }) => Promise<unknown>;

  beforeEach(() => {
    claimed = new Set();
    claimImpl = async ({ key }) => {
      const first = !claimed.has(key);
      claimed.add(key);
      return { first };
    };
    (window as any).electronAPI = {
      invoke: vi.fn(async (channel: string, request: { key: string }) =>
        channel === 'sync:claim-phone-paired' ? claimImpl(request) : null),
      credentials: { generateQRPayload: vi.fn(async () => ({ seed: 'x' })) },
      network: { getLocalIP: vi.fn(async () => null) },
      openExternal: vi.fn(),
    };
  });

  afterEach(() => {
    cleanup();
    vi.mocked(track).mockClear();
    watch.all = [];
  });

  function mountCode(surface: 'dialog' | 'settings-setup') {
    return render(
      <Provider store={createStore()}>
        <MobilePairingCode email="me@example.com" onConnected={vi.fn()} surface={surface} />
      </Provider>,
    );
  }

  const pairedEvents = () => vi.mocked(track).mock.calls.filter(([name]) => name === 'sync_phone_paired');

  it('reports sync_phone_paired with its surface when main says this is the first claim', async () => {
    mountCode('dialog');
    await act(async () => {
      watch.onConnected?.({ deviceId: 'p', type: 'mobile', connectedAt: 500 });
    });
    expect(pairedEvents()).toEqual([['sync_phone_paired', { surface: 'dialog' }]]);
    expect((window as any).electronAPI.invoke).toHaveBeenCalledWith('sync:claim-phone-paired', { key: ':p:500' });
  });

  it('reports one sync_phone_paired when two windows watch the same pairing', async () => {
    mountCode('settings-setup');
    mountCode('dialog');
    const phone = { deviceId: 'p', type: 'mobile', connectedAt: 500 };
    await act(async () => {
      for (const report of watch.all) report(phone);
    });
    expect(pairedEvents()).toHaveLength(1);
  });

  it('counts a later re-pairing of the same phone again', async () => {
    mountCode('dialog');
    await act(async () => {
      watch.onConnected?.({ deviceId: 'p', type: 'mobile', connectedAt: 500 });
    });
    cleanup();
    watch.all = [];
    mountCode('dialog');
    await act(async () => {
      watch.onConnected?.({ deviceId: 'p', type: 'mobile', connectedAt: 900 });
    });
    expect(pairedEvents()).toHaveLength(2);
  });

  it('sends no event when the claim call fails, and still reports the connection', async () => {
    claimImpl = async () => {
      throw new Error('no handler');
    };
    const onConnected = vi.fn();
    render(
      <Provider store={createStore()}>
        <MobilePairingCode email="me@example.com" onConnected={onConnected} surface="dialog" />
      </Provider>,
    );
    const phone = { deviceId: 'p', type: 'mobile', connectedAt: 500 };
    await act(async () => {
      watch.onConnected?.(phone);
    });
    expect(pairedEvents()).toHaveLength(0);
    expect(onConnected).toHaveBeenCalledWith(phone);
  });
});
