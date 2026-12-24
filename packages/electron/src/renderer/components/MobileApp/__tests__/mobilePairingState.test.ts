// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  derivePairingStepStates,
  findNewlyPairedDevice,
  mobileAppNeedsSetup,
  pairingPollDelayMs,
  resolveMobileAppMenuEntry,
  resolveMobileAppPageBlocks,
  takePairingBaseline,
} from '../mobilePairingState';

describe('derivePairingStepStates', () => {
  it('has two steps; connect stays pending until the user signs in', () => {
    expect(derivePairingStepStates({ signedIn: false, syncOn: true, phoneConnected: false }))
      .toEqual({ signIn: 'active', connect: 'pending', connectBody: 'install-hint' });
  });

  it('shows the code as soon as the user is signed in and sync is on, with no project step', () => {
    expect(derivePairingStepStates({ signedIn: true, syncOn: true, phoneConnected: false }))
      .toEqual({ signIn: 'done', connect: 'active', connectBody: 'code' });
    expect(derivePairingStepStates({ signedIn: true, syncOn: true, phoneConnected: true }))
      .toEqual({ signIn: 'done', connect: 'done', connectBody: 'none' });
  });

  it('asks for projects instead of a code that could never detect the phone while sync is off', () => {
    // Selected mode with nothing selected: the device list cannot be read.
    expect(derivePairingStepStates({ signedIn: true, syncOn: false, phoneConnected: false }))
      .toEqual({ signIn: 'done', connect: 'active', connectBody: 'needs-projects' });
  });
});

describe('findNewlyPairedDevice', () => {
  const mac = { deviceId: 'mac', type: 'desktop' as const, platform: 'darwin', isOnline: true, connectedAt: 100 };
  const phone = { deviceId: 'phone', type: 'mobile' as const, platform: 'ios', isOnline: true, connectedAt: 200 };

  it('ignores devices that are unchanged since the baseline', () => {
    expect(findNewlyPairedDevice(takePairingBaseline([mac, phone]), [mac, phone])).toBeNull();
  });

  it('returns a new phone, preferring it over another new computer', () => {
    const otherMac = { deviceId: 'mac-2', type: 'desktop' as const, platform: 'darwin' };
    expect(findNewlyPairedDevice(takePairingBaseline([mac]), [mac, otherMac, phone])).toBe(phone);
    expect(findNewlyPairedDevice(takePairingBaseline([mac]), [mac, otherMac])).toBeNull();
  });

  it('accepts a new device of unknown kind unless its platform is a computer', () => {
    const legacyPhone = { deviceId: 'legacy', platform: 'iOS 17.4' };
    expect(findNewlyPairedDevice(takePairingBaseline([mac]), [mac, legacyPhone])).toBe(legacyPhone);
    for (const platform of ['darwin', 'macos', 'windows', 'win32', 'linux']) {
      const computer = { deviceId: `pc-${platform}`, platform };
      expect(findNewlyPairedDevice(takePairingBaseline([mac]), [mac, computer])).toBeNull();
    }
  });

  it('treats re-pairing a known phone as connected: offline to online, or a later connectedAt', () => {
    const offlinePhone = { ...phone, isOnline: false };
    expect(findNewlyPairedDevice(takePairingBaseline([offlinePhone]), [phone])).toBe(phone);

    const reconnected = { ...phone, connectedAt: 201 };
    expect(findNewlyPairedDevice(takePairingBaseline([phone]), [reconnected])).toBe(reconnected);
    // A computer reconnecting is not a phone pairing.
    expect(findNewlyPairedDevice(takePairingBaseline([{ ...mac, isOnline: false }]), [mac])).toBeNull();
  });
});

describe('pairingPollDelayMs', () => {
  it('polls every 3s for the first two minutes, then every 15s', () => {
    expect(pairingPollDelayMs(0)).toBe(3000);
    expect(pairingPollDelayMs(119_999)).toBe(3000);
    expect(pairingPollDelayMs(120_000)).toBe(15000);
  });
});

describe('resolveMobileAppPageBlocks', () => {
  const phone = { deviceId: 'p', type: 'mobile' as const };
  const mac = { deviceId: 'm', type: 'desktop' as const };
  const base = { devicesError: false, syncEnabled: true, justPaired: false };

  it('shows the steps signed out, with push delay still reachable and no devices panel', () => {
    expect(resolveMobileAppPageBlocks({ ...base, signedIn: false, devices: null, syncEnabled: false }))
      .toEqual({ steps: 'show', management: false, devices: false, keepAwake: false, pushDelay: true });
  });

  it('keeps the devices panel and keep-awake beside the steps when only computers are paired', () => {
    expect(resolveMobileAppPageBlocks({ ...base, signedIn: true, devices: [mac] }))
      .toEqual({ steps: 'show', management: false, devices: true, keepAwake: true, pushDelay: true });
  });

  it('shows the steps again, with the old controls, after every project is unchecked', () => {
    // Sync off: the device list cannot be fetched, so no phone is known.
    expect(resolveMobileAppPageBlocks({ ...base, signedIn: true, devices: null, devicesError: true, syncEnabled: false }))
      .toEqual({ steps: 'show', management: false, devices: true, keepAwake: false, pushDelay: true });
  });

  it('hides the steps once a phone is known, and waits rather than flashing them while loading', () => {
    expect(resolveMobileAppPageBlocks({ ...base, signedIn: true, devices: [mac, phone] }).steps).toBe('hide');
    expect(resolveMobileAppPageBlocks({ ...base, signedIn: true, devices: null }).steps).toBe('loading');
    expect(resolveMobileAppPageBlocks({ ...base, signedIn: true, devices: [mac], justPaired: true }))
      .toMatchObject({ steps: 'hide', management: true });
  });
});

describe('resolveMobileAppMenuEntry', () => {
  it('opens the pairing dialog when signed out or when no project syncs yet', () => {
    expect(resolveMobileAppMenuEntry({ signedIn: false, syncEnabled: true, hasSyncSummary: false }))
      .toEqual({ target: 'pairing-dialog' });
    expect(resolveMobileAppMenuEntry({ signedIn: true, syncEnabled: false, hasSyncSummary: true }))
      .toEqual({ target: 'pairing-dialog' });
  });

  it('opens Settings once set up', () => {
    expect(resolveMobileAppMenuEntry({ signedIn: true, syncEnabled: true, hasSyncSummary: true }))
      .toEqual({ target: 'settings' });
  });
});

describe('mobileAppNeedsSetup', () => {
  it('flags setup when signed out or nothing syncs, but not before auth has loaded', () => {
    expect(mobileAppNeedsSetup({ signedIn: false, syncEnabled: true })).toBe(true);
    expect(mobileAppNeedsSetup({ signedIn: true, syncEnabled: false })).toBe(true);
    expect(mobileAppNeedsSetup({ signedIn: true, syncEnabled: true })).toBe(false);
    expect(mobileAppNeedsSetup({ signedIn: null, syncEnabled: false })).toBe(false);
  });
});
