/**
 * Pure decisions behind the Mobile App setup flow (settings page, dialog and
 * user-menu row). Kept free of React and IPC so the rules a reader cannot see
 * on screen are testable on their own.
 *
 * The one-time setup rule (a new setup starts in All projects mode) lives in
 * main (IPC `sync:preselect-mobile-project-once`) because it needs a
 * persisted install-wide marker written atomically.
 */

import type { PersonalSyncDevice } from '../../../main/services/PersonalSyncDevicesService';

export type PairingStepState = 'pending' | 'active' | 'done';

export interface PairingStepStates {
  signIn: PairingStepState;
  connect: PairingStepState;
  /**
   * What step 2 shows: the App Store hint while signed out, the pairing
   * code, or, while sync is off (selected mode with nothing selected), a
   * request to choose projects. The device list cannot be read with sync
   * off, so a code shown then could never detect the phone.
   */
  connectBody: 'install-hint' | 'code' | 'needs-projects' | 'none';
}

/**
 * Two steps: sign in, then connect the phone. There is no project step; a
 * new setup syncs all projects and the choice is a setting.
 */
export function derivePairingStepStates(input: {
  signedIn: boolean;
  /** Whether sync is on, as main last reported it. */
  syncOn: boolean;
  phoneConnected: boolean;
}): PairingStepStates {
  if (!input.signedIn) {
    return { signIn: 'active', connect: 'pending', connectBody: 'install-hint' };
  }
  if (input.phoneConnected) {
    return { signIn: 'done', connect: 'done', connectBody: 'none' };
  }
  return { signIn: 'done', connect: 'active', connectBody: input.syncOn ? 'code' : 'needs-projects' };
}

type DeviceLike = Pick<PersonalSyncDevice, 'deviceId' | 'type' | 'platform'>;
type WatchedDevice = Pick<PersonalSyncDevice, 'deviceId' | 'type' | 'platform' | 'isOnline' | 'connectedAt'>;

const MOBILE_PLATFORM = /\b(ios|ipados|iphone|ipad|android)\b/i;
const DESKTOP_PLATFORM = /\b(darwin|mac|macos|osx|windows|win32|win64|linux)\b/i;

/**
 * A phone or tablet running the mobile app. The server reports `type` for
 * current clients; older entries only carry a platform string.
 */
export function isMobileDevice(device: DeviceLike): boolean {
  if (device.type === 'mobile' || device.type === 'tablet') return true;
  if (device.type === 'desktop' || device.type === 'headless') return false;
  return MOBILE_PLATFORM.test(device.platform ?? '');
}

/** Known to be a computer, from its type or, failing that, its platform. */
function isComputer(device: DeviceLike): boolean {
  if (device.type === 'desktop' || device.type === 'headless') return true;
  if (device.type === 'mobile' || device.type === 'tablet') return false;
  return DESKTOP_PLATFORM.test(device.platform ?? '');
}

export function hasPairedMobileDevice(devices: readonly DeviceLike[]): boolean {
  return devices.some(isMobileDevice);
}

/** What the watch remembers about each device when the code is shown. */
export interface PairingBaselineEntry {
  isOnline: boolean;
  connectedAt: number | null;
}
export type PairingBaseline = ReadonlyMap<string, PairingBaselineEntry>;

export function takePairingBaseline(devices: readonly WatchedDevice[]): PairingBaseline {
  return new Map(devices.map((device) => [device.deviceId, {
    isOnline: !!device.isOnline,
    connectedAt: device.connectedAt ?? null,
  }]));
}

/**
 * The phone that connected since the baseline was taken, or null.
 *
 * - A device id not in the baseline counts if it is a mobile device, or of
 *   unknown kind on a platform that is not a computer's (an old phone client
 *   may not report its type).
 * - Re-pairing a known phone keeps its device id, so a mobile device that was
 *   offline in the baseline and is now online, or whose `connectedAt` moved
 *   past its baseline value, also counts. Only baseline values are compared,
 *   never the local clock.
 */
export function findNewlyPairedDevice<T extends WatchedDevice>(
  baseline: PairingBaseline,
  devices: readonly T[],
): T | null {
  const added = devices.filter((device) => !baseline.has(device.deviceId));
  const newDevice = added.find(isMobileDevice) ?? added.find((device) => !isComputer(device));
  if (newDevice) return newDevice;

  return devices.find((device) => {
    if (!isMobileDevice(device)) return false;
    const before = baseline.get(device.deviceId);
    if (!before) return false;
    if (!before.isOnline && device.isOnline) return true;
    return before.connectedAt !== null
      && device.connectedAt !== undefined
      && device.connectedAt > before.connectedAt;
  }) ?? null;
}

/** Fast while the user is likely holding the phone, then a slower background check. */
export const PAIRING_FAST_POLL_MS = 3000;
export const PAIRING_SLOW_POLL_MS = 15000;
export const PAIRING_FAST_WINDOW_MS = 2 * 60 * 1000;

/**
 * Delay before the next device poll. Each poll is an authenticated HTTP
 * request, so after two minutes of waiting it drops to every 15 seconds.
 */
export function pairingPollDelayMs(elapsedMs: number): number {
  return elapsedMs < PAIRING_FAST_WINDOW_MS ? PAIRING_FAST_POLL_MS : PAIRING_SLOW_POLL_MS;
}

export interface MobileAppPageBlocks {
  /**
   * The two setup steps. `loading` while a signed-in user's device list is
   * still loading, so a paired user does not see setup flash past.
   */
  steps: 'show' | 'hide' | 'loading';
  /** The connected-phone banner and the "Projects on your phone" setting. */
  management: boolean;
  /** Devices panel: signed in, as before the redesign. */
  devices: boolean;
  /** "Keep this computer awake": whenever sync is enabled, as before. */
  keepAwake: boolean;
  /** "Push notification delay": always, including signed out, as before. */
  pushDelay: boolean;
}

/**
 * Which blocks the Mobile App page renders. The setup steps show whenever the
 * user is signed out or no mobile device is known to be paired; a device list
 * that failed to load (or cannot be asked for because sync is off) means none
 * is known. Settings that existed before the redesign stay reachable under
 * their old conditions whether or not the steps show. With the steps up the
 * project choice is reached from the "Change" link under step 2.
 */
export function resolveMobileAppPageBlocks(input: {
  signedIn: boolean;
  devices: readonly DeviceLike[] | null;
  devicesError: boolean;
  syncEnabled: boolean;
  /** A phone connected during this visit, before the list reload confirms it. */
  justPaired: boolean;
}): MobileAppPageBlocks {
  const common = { devices: input.signedIn, keepAwake: input.syncEnabled, pushDelay: true };
  if (!input.signedIn) return { ...common, steps: 'show', management: false };
  if (input.justPaired) return { ...common, steps: 'hide', management: true };
  if (input.devicesError) return { ...common, steps: 'show', management: false };
  if (input.devices === null) return { ...common, steps: 'loading', management: false };
  return hasPairedMobileDevice(input.devices)
    ? { ...common, steps: 'hide', management: true }
    : { ...common, steps: 'show', management: false };
}

export interface MobileAppMenuEntry {
  /**
   * What a click opens: the pairing dialog ("Connect your phone") or
   * Settings > Mobile App with the sync detail.
   */
  target: 'pairing-dialog' | 'settings';
}

/**
 * The user-menu "Mobile App" row. Signed out, or signed in without any project
 * synced, it starts setup in a dialog. Once sync is on it keeps reporting the
 * sync state and opens the settings page as before.
 */
export function resolveMobileAppMenuEntry(input: {
  signedIn: boolean;
  syncEnabled: boolean;
  hasSyncSummary: boolean;
}): MobileAppMenuEntry {
  if (input.signedIn && input.syncEnabled && input.hasSyncSummary) {
    return { target: 'settings' };
  }
  return { target: 'pairing-dialog' };
}

/**
 * Whether the user menu and the Settings sidebar treat the mobile app as not
 * set up yet: signed out, or signed in with no project syncing to a phone.
 * `signedIn === null` means auth has not loaded; that is not "needs setup".
 */
export function mobileAppNeedsSetup(input: { signedIn: boolean | null; syncEnabled: boolean }): boolean {
  if (input.signedIn === null) return false;
  return !input.signedIn || !input.syncEnabled;
}

/**
 * One pairing, as seen from any window: the account, the phone, and when it
 * connected. A later re-pairing of the same phone has a new `connectedAt`
 * and counts again; a phone that reports no `connectedAt` counts once.
 */
export function pairingEventKey(account: string, device: Pick<PersonalSyncDevice, 'deviceId' | 'connectedAt'>): string {
  return `${account}:${device.deviceId}:${device.connectedAt ?? ''}`;
}
