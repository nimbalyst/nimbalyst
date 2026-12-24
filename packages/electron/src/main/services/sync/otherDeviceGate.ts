import type { PersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import type { PushChangeOutcome, SyncProvider } from '@nimbalyst/runtime/sync/types';
import { store } from '../../utils/store';
import { transcriptBackfill } from './transcriptBackfill';
import { isProjectSyncOn } from '../../../shared/sync/projectSyncMode';

/**
 * No other device, no upload. Until a device other than this install has been
 * seen on the signed-in personal account, this desktop uploads no session
 * data: index rows, transcripts, project config, Live Activity snapshots and
 * push requests (the last two carry session titles in plaintext and have no
 * recipient anyway). Someone who signs in and never pairs anything uploads
 * nothing. Not gated: the index connection, this desktop's device announce,
 * the device list, settings sync, and read receipts sent with
 * `syncReadReceipt`. A session's `lastReadAt` published as session metadata
 * is an ordinary session write and is dropped while closed.
 *
 * Opening has two steps. The marker opens reconcile and project config at
 * once. Live session writes stay held until the first full reconcile after
 * first sight has read the server and published, so a live write cannot
 * create or advance a server row ahead of the catch-up (which would make
 * reconcile skip the history it never sent). A dropped live transcript write
 * is recorded durably (transcriptBackfill `resend`), and reconcile sends that
 * session from timestamp 0, mid-turn or not, until delivered.
 *
 * Both steps are sticky and per personal account (keyed by personal member
 * id) in the app store key `personalSyncOtherDeviceSeen`, so they survive
 * restarts and account switches; a first-sight catch-up that fails is retried
 * until a full pass succeeds. "Seen" is learned from the index room's device
 * list, which includes offline and hidden devices the server still remembers
 * (phones and headless nodes for 90 days after last seen, desktops for 7).
 *
 * Existing users never wait on that list: an account that was already syncing
 * when this version first ran is presumed open and keeps uploading; the first
 * device list of its connection then records the marker (another device) or
 * closes the gate (only this install). A setup turned on under this version
 * starts closed.
 */

/**
 * Device types that read what this computer publishes, and so open the gate.
 * Phones and tablets show its sessions; another desktop, a headless sandbox
 * node and an unknown device are all treated as remote hosts by
 * RemoteSessionMirror, which lists and follows this computer's sessions
 * there. Narrowing this to `mobile` and `tablet` makes the gate phone-only.
 *
 * Caveat: a reinstall gives this computer a new device id, and the server
 * keeps the old desktop record for 7 days. That stale record counts as
 * another device and opens the gate, so that install uploads as it did
 * before the gate existed.
 */
export const CONSUMER_DEVICE_TYPES: ReadonlySet<string> = new Set(['mobile', 'tablet', 'desktop', 'headless', 'unknown']);

/** Whether the list has a consumer device other than this install. */
export function deviceListHasOtherDevice(
  devices: ReadonlyArray<{ deviceId?: string; type?: string }>,
  ownDeviceId: string,
): boolean {
  return devices.some(device => device.deviceId !== ownDeviceId && !!device.type && CONSUMER_DEVICE_TYPES.has(device.type));
}

/**
 * The gate's state for one personal account (keyed by personal member id).
 * - `seenAt`: another device was first seen. Reconcile and project config may publish.
 * - `reconciledAt`: a full reconcile succeeded after `seenAt`. Live writes may publish.
 *   Persisted, so a restart between first sight and that pass keeps live writes held
 *   and the catch-up is retried until it succeeds.
 * - `presumed`: this account was already syncing when this version first ran. It
 *   uploads as before until the first device list of a connection decides: another
 *   device writes `seenAt` and `reconciledAt`; only this install closes the gate.
 */
export interface OtherDeviceAccountState {
  seenAt?: number;
  reconciledAt?: number;
  presumed?: true;
}

export interface OtherDeviceGateRecord {
  accounts: Record<string, OtherDeviceAccountState>;
  /**
   * Personal orgs presumed open, written once on the first run of this
   * version and moved into `accounts` only when sync next starts as that org:
   * the active org when the stored config was on, and other orgs whose
   * retained profile had sync on. An org that was off is never listed.
   */
  pendingPresumption?: { orgs: string[] };
}

export interface OtherDeviceSeenStorage {
  read(): unknown;
  write(record: OtherDeviceGateRecord): void;
}

const appStoreStorage: OtherDeviceSeenStorage = {
  read: () => store.get('personalSyncOtherDeviceSeen'),
  write: record => store.set('personalSyncOtherDeviceSeen', record),
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const time = (value: unknown) => typeof value === 'number' ? value : undefined;

function normalize(raw: unknown): OtherDeviceGateRecord {
  if (!isObject(raw)) return { accounts: {} };
  if (!isObject(raw.accounts)) {
    // The first shape, from development builds: member id -> first-seen time, reconciled long ago.
    const accounts = Object.fromEntries(Object.entries(raw).filter(([, at]) => typeof at === 'number')
      .map(([id, at]) => [id, { seenAt: at as number, reconciledAt: at as number }]));
    return { accounts };
  }
  const accounts: Record<string, OtherDeviceAccountState> = {};
  for (const [id, value] of Object.entries(raw.accounts)) {
    if (!isObject(value)) continue;
    const entry: OtherDeviceAccountState = {};
    if (time(value.seenAt) !== undefined) entry.seenAt = time(value.seenAt);
    if (time(value.reconciledAt) !== undefined) entry.reconciledAt = time(value.reconciledAt);
    if (value.presumed === true) entry.presumed = true;
    accounts[id] = entry;
  }
  const pending = isObject(raw.pendingPresumption) ? raw.pendingPresumption : undefined;
  return {
    accounts,
    ...(pending ? { pendingPresumption: {
      orgs: Array.isArray(pending.orgs) ? pending.orgs.filter((org): org is string => typeof org === 'string') : [],
    } } : {}),
  };
}

/** What the gate needs from the stored sync config to decide the first-run presumption. */
export interface FirstRunSyncConfig {
  enabled?: boolean;
  personalOrgId?: string;
  personalSyncProfiles?: Record<string, { enabledProjects?: string[]; projectMode?: 'all' | 'selected' }>;
}

/** Retry delays for a first-sight catch-up that has not yet completed a full pass. */
export const CATCH_UP_RETRY_MS = [30_000, 60_000, 120_000, 300_000] as const;

export interface GateTimers {
  schedule(callback: () => void, ms: number): () => void;
}

const realTimers: GateTimers = {
  schedule(callback, ms) {
    const handle = setTimeout(callback, ms);
    (handle as { unref?: () => void }).unref?.();
    return () => clearTimeout(handle);
  },
};

export type OtherDeviceGate = ReturnType<typeof createOtherDeviceGate>;

/**
 * First run with sync on but no saved identity to bind the presumption to.
 * Returned to the one `initializeSync` attempt that recorded it and valid only
 * if that attempt hands it to its own `setAccount` before any other
 * `setAccount` (another start, an account switch, `null` at shutdown). It
 * lives in that attempt's stack, so an attempt that ends without a provider
 * drops it. Never persisted.
 */
export interface FirstRunTicket {
  readonly generation: number;
}

/** Which account and sync start a reconcile pass began under; see `beginPass`. */
export interface ReconcilePassToken {
  readonly account: string | null;
  readonly generation: number;
}

export function createOtherDeviceGate(storage: OtherDeviceSeenStorage = appStoreStorage, timers: GateTimers = realTimers) {
  let account: string | null = null;
  let catchUp: (() => void) | undefined;
  /** A live write was dropped after first sight, possibly after the catch-up read what it owes. */
  let droppedSinceFirstSight = false;
  let cancelRetry: (() => void) | undefined;
  /** Changes on every setAccount, so a pass or timer from an earlier sync start is recognisably stale. */
  let generation = 0;

  const read = () => normalize(storage.read());
  const entry = (): OtherDeviceAccountState | undefined => account === null ? undefined : read().accounts[account];
  const isOpen = () => { const state = entry(); return !!state && (state.presumed === true || state.seenAt !== undefined); };
  const isLiveOpen = () => { const state = entry(); return !!state && (state.presumed === true || (state.seenAt !== undefined && state.reconciledAt !== undefined)); };
  const writeEntry = (state: OtherDeviceAccountState | undefined) => {
    if (account === null) return;
    const record = read();
    const accounts = { ...record.accounts };
    if (state) accounts[account] = state; else delete accounts[account];
    storage.write({ ...record, accounts });
  };
  const stopRetry = () => { cancelRetry?.(); cancelRetry = undefined; };
  /** Re-run the catch-up until a full pass after first sight has succeeded. */
  const retryCatchUp = (attempt = 0) => {
    stopRetry();
    const owner = generation;
    const delay = CATCH_UP_RETRY_MS[Math.min(attempt, CATCH_UP_RETRY_MS.length - 1)];
    cancelRetry = timers.schedule(() => {
      cancelRetry = undefined;
      if (generation !== owner || !isOpen() || isLiveOpen()) return;
      catchUp?.();
      retryCatchUp(attempt + 1);
    }, delay);
  };

  return {
    /**
     * Once per process, before sync starts and whether or not sync is on: if
     * the store has never had the gate's key, this is the first run of this
     * version. Accounts that were already syncing are presumed open (see
     * OtherDeviceAccountState.presumed); anything turned on later starts
     * closed. Writing the key here is what makes every later setup "new".
     */
    recordFirstRun(config: FirstRunSyncConfig | undefined): FirstRunTicket | undefined {
      if (storage.read() !== undefined) return undefined;
      const activeOrg = config?.personalOrgId;
      const on = config?.enabled === true;
      // The active org's state is the stored config's own `enabled`, never its retained profile.
      const orgs = Object.entries(config?.personalSyncProfiles ?? {})
        .filter(([org, profile]) => org !== activeOrg && isProjectSyncOn(profile))
        .map(([org]) => org);
      if (on && activeOrg) orgs.unshift(activeOrg);
      storage.write({ accounts: {}, ...(orgs.length > 0 ? { pendingPresumption: { orgs } } : {}) });
      return on && !activeOrg ? { generation } : undefined;
    },
    /**
     * The personal account sync runs as, and the catch-up to run when another
     * device is first seen on it (a full reconcile plus project config).
     * Called on every sync start; replaces both. `null` on shutdown.
     * `firstRun` is the ticket from this same start's `recordFirstRun`.
     */
    setAccount(personalMemberId: PersonalMemberId | null, onCatchUp?: () => void, personalOrgId?: string, firstRun?: FirstRunTicket): void {
      stopRetry();
      // Stale once any other setAccount ran after it was recorded.
      const unbound = firstRun !== undefined && firstRun.generation === generation;
      generation += 1;
      account = personalMemberId;
      catchUp = onCatchUp;
      droppedSinceFirstSight = false;
      if (account === null) return;
      const record = read();
      const orgs = record.pendingPresumption?.orgs ?? [];
      const boundHere = !!personalOrgId && orgs.includes(personalOrgId);
      if (!record.accounts[account] && (boundHere || unbound)) {
        const rest = orgs.filter(org => org !== personalOrgId);
        storage.write({
          accounts: { ...record.accounts, [account]: { presumed: true } },
          ...(rest.length > 0 ? { pendingPresumption: { orgs: rest } } : {}),
        });
      }
      // Seen but the catch-up never completed (it failed, or the app quit): live writes stay held until it does.
      if (isOpen() && !isLiveOpen()) retryCatchUp();
    },
    /** Another device has been seen, or the account is presumed open: reconcile and project config may publish. */
    isOpen,
    /** Live session writes may publish. */
    isLiveOpen,
    /**
     * Read a device list. On the first device other than this install for
     * this account, persist the marker and run the catch-up, retried until a
     * full pass succeeds. Returns true only for that first sight. Without
     * this install's own id nothing can be told apart from it, so nothing
     * counts. A presumed account is decided by its first list instead.
     */
    observeDevices(devices: ReadonlyArray<{ deviceId?: string; type?: string }>, ownDeviceId: string | undefined): boolean {
      if (account === null || !ownDeviceId) return false;
      const state = entry();
      const other = deviceListHasOtherDevice(devices, ownDeviceId);
      if (state?.presumed) {
        // Uploads went out as before the gate existed, so there is nothing to catch up.
        if (other) writeEntry({ seenAt: Date.now(), reconciledAt: Date.now() });
        // Only this install: no other device has ever been on the account. Closed from now on.
        else if (devices.some(device => device.deviceId === ownDeviceId)) writeEntry(undefined);
        return false;
      }
      if (state?.seenAt !== undefined || !other) return false;
      writeEntry({ seenAt: Date.now() });
      droppedSinceFirstSight = false;
      catchUp?.();
      retryCatchUp();
      return true;
    },
    /** Taken where a full reconcile pass starts and handed back to `markReconciled`. */
    beginPass(): ReconcilePassToken {
      return { account, generation };
    },
    /**
     * A full reconcile read the server and published. Releases live writes;
     * drops since first sight get one more pass. A pass that began under an
     * earlier sync start (another account, or a restarted provider) is
     * ignored: it neither marks this account nor cancels its retry.
     */
    markReconciled(pass: ReconcilePassToken): void {
      if (pass.generation !== generation || pass.account !== account) return;
      const state = entry();
      if (!state || state.presumed || state.seenAt === undefined || state.reconciledAt !== undefined) return;
      writeEntry({ ...state, reconciledAt: Date.now() });
      stopRetry();
      if (droppedSinceFirstSight) {
        droppedSinceFirstSight = false;
        catchUp?.();
      }
    },
    /** A live write was dropped (its transcript part is already recorded for resend). */
    noteDropped(): void {
      if (isOpen()) droppedSinceFirstSight = true;
    },
  };
}

export const otherDeviceGate = createOtherDeviceGate();

/**
 * Whether personal sync has ever run on this install, from state only a
 * running sync writes: an account entry or pending presumption in the gate's
 * storage, or a settings revision sent to a phone (`mobileSettingsVersion`,
 * persisted before every settings send since 2026-09). Used to tell an
 * emptied existing setup from a new one (MobileProjectPreselect.ts).
 */
export function personalSyncEverRan(readGate: () => unknown = appStoreStorage.read, readSettingsVersion: () => unknown = () => store.get('mobileSettingsVersion')): boolean {
  const record = normalize(readGate());
  return Object.keys(record.accounts).length > 0 || (record.pendingPresumption?.orgs.length ?? 0) > 0 || readSettingsVersion() !== undefined;
}

const AWAITING_OTHER_DEVICE = 'no other device has been seen on this account yet';
const withheld = (): PushChangeOutcome => ({ published: false, reason: AWAITING_OTHER_DEVICE, retryable: false });

export interface SessionUploadGate {
  /** Another device has been seen (project config, push, Live Activity). */
  isOpen(): boolean;
  /** Live session writes may publish. */
  isLiveOpen(): boolean;
  /** A live transcript write for this session was dropped; it must be sent from the start later. */
  onDropped(sessionId: string): void;
  /** A session in this workspace was published or would have been (R10: project config eligibility). */
  onSessionProject?(workspacePath: string): void;
}

const noPush = { accepted: false, attemptedCount: 0, deliveredCount: 0, skipped: [] };

/**
 * The provider as this desktop's own session publishers see it: session
 * writes are dropped (not queued) until live writes open. A dropped transcript
 * write records its session for a from-the-start resend; the catch-up
 * reconcile publishes everything else that was dropped, inside the usual
 * index and transcript windows. A delete still goes out: it removes data, and
 * a row this desktop published before the gate existed must not outlive its
 * session. Everything else passes through to the real provider.
 */
export function gateSessionUploads(provider: SyncProvider, gate: SessionUploadGate): SyncProvider {
  const gated: Partial<SyncProvider> = {
    pushChange: (sessionId, change, options) => {
      if (change.type === 'metadata_updated' && typeof change.metadata?.workspaceId === 'string') gate.onSessionProject?.(change.metadata.workspaceId);
      if (gate.isLiveOpen() || change.type === 'session_deleted') return provider.pushChange(sessionId, change, options);
      if (change.type === 'message_added') gate.onDropped(sessionId);
      return Promise.resolve(withheld());
    },
    connect: sessionId => gate.isLiveOpen() ? provider.connect(sessionId) : Promise.resolve(),
  };
  if (provider.sendSessionMessages) {
    gated.sendSessionMessages = (sessionId, messages) => {
      if (gate.isLiveOpen()) return provider.sendSessionMessages!(sessionId, messages);
      if (messages.length > 0) gate.onDropped(sessionId);
      return Promise.resolve(withheld());
    };
  }
  if (provider.publishLiveContext) {
    gated.publishLiveContext = (sessionId, context) => gate.isLiveOpen() ? provider.publishLiveContext!(sessionId, context) : Promise.resolve(withheld());
  }
  if (provider.syncSessionsToIndex) {
    gated.syncSessionsToIndex = (sessions, options) => {
      if (gate.isLiveOpen()) return provider.syncSessionsToIndex!(sessions, options);
      if (options?.syncMessages) for (const session of sessions) gate.onDropped(session.id);
      return Promise.resolve({ published: false, reason: AWAITING_OTHER_DEVICE, retryable: false, publishedSessionIds: [] });
    };
  }
  if (provider.syncProjectsToIndex) {
    gated.syncProjectsToIndex = projects => { if (gate.isOpen()) provider.syncProjectsToIndex!(projects); };
  }
  if (provider.syncProjectConfig) {
    gated.syncProjectConfig = (projectId, config) => gate.isOpen() ? provider.syncProjectConfig!(projectId, config) : undefined;
  }
  // Plaintext session titles and reply previews, with no recipient while closed.
  if (provider.requestMobilePush) {
    gated.requestMobilePush = (sessionId, title, body, options) => gate.isOpen()
      ? provider.requestMobilePush!(sessionId, title, body, options)
      : Promise.resolve({ ...noPush, skipped: [] });
  }
  if (provider.sendFleetActivity) {
    gated.sendFleetActivity = (activity, shownOnDesktop) => gate.isOpen() ? provider.sendFleetActivity!(activity, shownOnDesktop) : Promise.resolve(false);
  }
  return new Proxy(provider, {
    get(target, property, receiver) {
      if (Object.prototype.hasOwnProperty.call(gated, property)) return gated[property as keyof SyncProvider];
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const sessionProjectListeners = new Set<(workspacePath: string) => void>();

/** Called with the workspace of each session this desktop creates (R10). */
export function onSessionInProject(listener: (workspacePath: string) => void): () => void {
  sessionProjectListeners.add(listener);
  return () => sessionProjectListeners.delete(listener);
}

const appGate: SessionUploadGate = {
  isOpen: () => otherDeviceGate.isOpen(),
  isLiveOpen: () => otherDeviceGate.isLiveOpen(),
  onDropped: sessionId => {
    otherDeviceGate.noteDropped();
    try {
      transcriptBackfill.resendFromStart([sessionId]);
    } catch (error) {
      // The write failed, so this session's dropped rows may not be re-sent. Nothing else records them.
      console.warn('[otherDeviceGate] Could not record a dropped transcript write for resend:', error);
    }
  },
  onSessionProject: workspacePath => { for (const listener of sessionProjectListeners) listener(workspacePath); },
};

const gatedByProvider = new WeakMap<SyncProvider, SyncProvider>();

/** One gated view per provider, so identity comparisons between callers hold. */
export function otherDeviceGatedProvider(provider: SyncProvider): SyncProvider;
export function otherDeviceGatedProvider(provider: SyncProvider | null): SyncProvider | null;
export function otherDeviceGatedProvider(provider: SyncProvider | null): SyncProvider | null {
  if (!provider) return null;
  let gated = gatedByProvider.get(provider);
  if (!gated) {
    gated = gateSessionUploads(provider, appGate);
    gatedByProvider.set(provider, gated);
  }
  return gated;
}
