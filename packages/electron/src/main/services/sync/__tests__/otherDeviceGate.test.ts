// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { SyncProvider } from '@nimbalyst/runtime/sync/types';
import { asPersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';

vi.mock('../../../utils/store', () => ({ store: { get: vi.fn(), set: vi.fn() } }));
vi.mock('../../../utils/workspaceDetection', () => ({ resolveProjectPath: (path: string) => path }));

import { createOtherDeviceGate, gateSessionUploads, personalSyncEverRan } from '../otherDeviceGate';

function memoryStorage() {
  let saved: unknown;
  return { read: () => saved, write: vi.fn((record: unknown) => { saved = structuredClone(record); }) };
}

describe('other-device gate', () => {
  const self = { deviceId: 'this-mac', type: 'desktop' };

  it('a list with only this install never opens it', () => {
    const gate = createOtherDeviceGate(memoryStorage());
    gate.setAccount(asPersonalMemberId('member-a'));
    expect(gate.observeDevices([self], 'this-mac')).toBe(false);
    expect(gate.observeDevices([], 'this-mac')).toBe(false);
    expect(gate.isOpen()).toBe(false);
  });

  it('another desktop opens it, not only a phone', () => {
    const gate = createOtherDeviceGate(memoryStorage());
    gate.setAccount(asPersonalMemberId('member-a'));
    expect(gate.observeDevices([self, { deviceId: 'other-mac', type: 'desktop' }], 'this-mac')).toBe(true);
    expect(gate.isOpen()).toBe(true);
  });

  it('without this install own id nothing counts, since it cannot be told apart', () => {
    const gate = createOtherDeviceGate(memoryStorage());
    gate.setAccount(asPersonalMemberId('member-a'));
    expect(gate.observeDevices([self, { deviceId: 'phone', type: 'mobile' }], undefined)).toBe(false);
    expect(gate.isOpen()).toBe(false);
  });

  it('opens once per account on first sight and survives a restart and an account switch', () => {
    const storage = memoryStorage();
    const firstSight = vi.fn();
    const gate = createOtherDeviceGate(storage);
    gate.setAccount(asPersonalMemberId('member-a'), firstSight);
    expect(gate.isOpen()).toBe(false);

    // An offline or hidden phone the server still remembers counts.
    expect(gate.observeDevices([self, { deviceId: 'phone', type: 'mobile' }], 'this-mac')).toBe(true);
    expect(gate.isOpen()).toBe(true);
    expect(firstSight).toHaveBeenCalledTimes(1);
    expect(gate.observeDevices([{ deviceId: 'sandbox', type: 'headless' }], 'this-mac')).toBe(false);
    expect(firstSight).toHaveBeenCalledTimes(1);

    // Another account has its own marker.
    gate.setAccount(asPersonalMemberId('member-b'));
    expect(gate.isOpen()).toBe(false);

    // Restart: a new gate over the same storage.
    const restarted = createOtherDeviceGate(storage);
    restarted.setAccount(asPersonalMemberId('member-a'));
    expect(restarted.isOpen()).toBe(true);
    restarted.setAccount(asPersonalMemberId('member-b'));
    expect(restarted.observeDevices([{ deviceId: 'tablet', type: 'tablet' }], 'this-mac')).toBe(true);
    restarted.setAccount(asPersonalMemberId('member-a'));
    expect(restarted.isOpen()).toBe(true);
  });

  it('stays closed with no account', () => {
    const gate = createOtherDeviceGate(memoryStorage());
    expect(gate.observeDevices([{ deviceId: 'phone', type: 'mobile' }], 'this-mac')).toBe(false);
    expect(gate.isOpen()).toBe(false);
  });
});

describe('gated provider', () => {
  function provider() {
    return {
      pushChange: vi.fn(async () => ({ published: true })),
      connect: vi.fn(async () => {}),
      sendSessionMessages: vi.fn(async () => ({ published: true })),
      publishLiveContext: vi.fn(async () => ({ published: true })),
      syncSessionsToIndex: vi.fn(async () => ({ published: true, publishedSessionIds: [] })),
      syncProjectsToIndex: vi.fn(),
      syncProjectConfig: vi.fn(),
      requestMobilePush: vi.fn(async () => ({ accepted: true, attemptedCount: 1, deliveredCount: 1, skipped: [] })),
      sendFleetActivity: vi.fn(async () => true),
      syncSettings: vi.fn(async () => {}),
      syncReadReceipt: vi.fn(async () => {}),
      getConnectedDevices: vi.fn(() => []),
    };
  }

  it('drops session writes, pushes and Live Activity while closed, except deletes, and forwards them once open', async () => {
    const real = provider();
    let open = false;
    let live = false;
    const dropped: string[] = [];
    const projects: string[] = [];
    const gated = gateSessionUploads(real as unknown as SyncProvider, {
      isOpen: () => open, isLiveOpen: () => live, onDropped: id => dropped.push(id), onSessionProject: path => projects.push(path),
    });

    const metadata = await gated.pushChange('s', { type: 'metadata_updated', metadata: { isExecuting: true, workspaceId: '/p' } } as never);
    expect(metadata).toMatchObject({ published: false, retryable: false });
    await gated.pushChange('s', { type: 'message_added', message: { id: 1 } } as never);
    await gated.pushChange('s', { type: 'session_deleted' } as never);
    await gated.connect('s');
    await gated.sendSessionMessages!('t', [{ id: 2 }] as never);
    await gated.publishLiveContext!('s', { tokens: 1, contextWindow: 2 });
    await gated.syncSessionsToIndex!([{ id: 'u' }] as never, { syncMessages: true });
    gated.syncProjectsToIndex!([]);
    gated.syncProjectConfig!('/p', {} as never);
    expect(await gated.requestMobilePush!('s', 'Session title', 'Reply preview')).toMatchObject({ accepted: false, deliveredCount: 0 });
    expect(await gated.sendFleetActivity!({} as never)).toBe(false);
    expect(real.pushChange).toHaveBeenCalledTimes(1);
    expect(real.pushChange).toHaveBeenCalledWith('s', { type: 'session_deleted' }, undefined);
    for (const method of [real.connect, real.sendSessionMessages, real.publishLiveContext, real.syncSessionsToIndex, real.syncProjectsToIndex, real.syncProjectConfig, real.requestMobilePush, real.sendFleetActivity]) {
      expect(method).not.toHaveBeenCalled();
    }
    // Transcript writes are recorded for a from-the-start resend; metadata is not.
    expect(dropped).toEqual(['s', 't', 'u']);
    // A created session names its project (project config eligibility).
    expect(projects).toEqual(['/p']);
    // Not session data: settings, read receipts and the device list pass through.
    await gated.syncSettings!({} as never);
    await gated.syncReadReceipt!({} as never);
    gated.getConnectedDevices!();
    expect(real.syncSettings).toHaveBeenCalledTimes(1);
    expect(real.syncReadReceipt).toHaveBeenCalledTimes(1);
    expect(real.getConnectedDevices).toHaveBeenCalledTimes(1);

    // Another device seen, catch-up not yet done: config, push and Live Activity go; live session writes still wait.
    open = true;
    gated.syncProjectConfig!('/p', {} as never);
    await gated.requestMobilePush!('s', 'Session title', 'Reply preview');
    await gated.sendFleetActivity!({} as never);
    await gated.pushChange('s', { type: 'message_added', message: { id: 3 } } as never);
    expect(real.syncProjectConfig).toHaveBeenCalledTimes(1);
    expect(real.requestMobilePush).toHaveBeenCalledTimes(1);
    expect(real.sendFleetActivity).toHaveBeenCalledTimes(1);
    expect(real.pushChange).toHaveBeenCalledTimes(1);

    live = true;
    await gated.pushChange('s', { type: 'metadata_updated', metadata: {} } as never);
    await gated.syncSessionsToIndex!([], { syncMessages: true });
    expect(real.pushChange).toHaveBeenCalledTimes(2);
    expect(real.syncSessionsToIndex).toHaveBeenCalledTimes(1);
  });
});

describe('live writes after first sight', () => {
  it('stay held until a full reconcile, and drops in that window get one more pass', () => {
    const storage = memoryStorage();
    const catchUp = vi.fn();
    const gate = createOtherDeviceGate(storage);
    gate.setAccount(asPersonalMemberId('member-a'), catchUp);
    gate.observeDevices([{ deviceId: 'phone', type: 'mobile' }], 'this-mac');
    expect(gate.isOpen()).toBe(true);
    expect(gate.isLiveOpen()).toBe(false);
    expect(catchUp).toHaveBeenCalledTimes(1);
    gate.noteDropped();
    gate.markReconciled(gate.beginPass());
    expect(gate.isLiveOpen()).toBe(true);
    expect(catchUp).toHaveBeenCalledTimes(2);
    gate.markReconciled(gate.beginPass());
    expect(catchUp).toHaveBeenCalledTimes(2);

    // An account that already had the marker at sync start is live at once.
    const restarted = createOtherDeviceGate(storage);
    restarted.setAccount(asPersonalMemberId('member-a'));
    expect(restarted.isLiveOpen()).toBe(true);
  });
});

describe('existing users on the first run of this version', () => {
  const self = { deviceId: 'this-mac', type: 'desktop' };
  const phone = { deviceId: 'phone', type: 'mobile' };

  it('an account already syncing is open at once; a list with only this install closes it for good', () => {
    const storage = memoryStorage();
    const catchUp = vi.fn();
    const gate = createOtherDeviceGate(storage);
    gate.setAccount(asPersonalMemberId('member-a'), catchUp, 'org-a', gate.recordFirstRun({ enabled: true }));
    expect(gate.isOpen()).toBe(true);
    expect(gate.isLiveOpen()).toBe(true);
    // A list that does not name this install cannot decide.
    expect(gate.observeDevices([], 'this-mac')).toBe(false);
    expect(gate.isLiveOpen()).toBe(true);
    expect(gate.observeDevices([self], 'this-mac')).toBe(false);
    expect(gate.isOpen()).toBe(false);
    expect(catchUp).not.toHaveBeenCalled();

    // Next launch: the key exists, so nothing is presumed again.
    const restarted = createOtherDeviceGate(storage);
    restarted.recordFirstRun({ enabled: true });
    restarted.setAccount(asPersonalMemberId('member-a'), undefined, 'org-a');
    expect(restarted.isOpen()).toBe(false);
  });

  it('an account already syncing whose first list has another device records the marker with nothing to catch up', () => {
    const storage = memoryStorage();
    const catchUp = vi.fn();
    const gate = createOtherDeviceGate(storage);
    gate.setAccount(asPersonalMemberId('member-a'), catchUp, 'org-a', gate.recordFirstRun({ enabled: true }));
    expect(gate.observeDevices([self, phone], 'this-mac')).toBe(false);
    expect(catchUp).not.toHaveBeenCalled();
    expect(gate.isLiveOpen()).toBe(true);
    const restarted = createOtherDeviceGate(storage);
    restarted.setAccount(asPersonalMemberId('member-a'));
    expect(restarted.isLiveOpen()).toBe(true);
  });

  it('sync turned on under this version starts closed, and only syncing accounts are presumed', () => {
    const off = createOtherDeviceGate(memoryStorage());
    off.recordFirstRun({ enabled: false });
    // Turned on later in the same run: no ticket, so not presumed.
    off.setAccount(asPersonalMemberId('member-a'), undefined, 'org-a', off.recordFirstRun({ enabled: true }));
    expect(off.isOpen()).toBe(false);

    const never = createOtherDeviceGate(memoryStorage());
    never.recordFirstRun(undefined);
    never.setAccount(asPersonalMemberId('member-a'));
    expect(never.isOpen()).toBe(false);

    const profiles = createOtherDeviceGate(memoryStorage());
    const ticket = profiles.recordFirstRun({ enabled: true, personalSyncProfiles: { 'org-b': { enabledProjects: ['/p'] }, 'org-c': { enabledProjects: [] } } });
    profiles.setAccount(asPersonalMemberId('member-a'), undefined, 'org-a', ticket);
    expect(profiles.isLiveOpen()).toBe(true);
    profiles.setAccount(asPersonalMemberId('member-b'), undefined, 'org-b');
    expect(profiles.isLiveOpen()).toBe(true);
    profiles.setAccount(asPersonalMemberId('member-c'), undefined, 'org-c');
    expect(profiles.isOpen()).toBe(false);
  });
});

describe('first-sight catch-up is durable and retried', () => {
  it('retries a failed catch-up until a full pass succeeds, and a restart in between keeps live writes held', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const catchUp = vi.fn();
      const gate = createOtherDeviceGate(storage);
      gate.setAccount(asPersonalMemberId('member-a'), catchUp);
      gate.observeDevices([{ deviceId: 'phone', type: 'mobile' }], 'this-mac');
      expect(catchUp).toHaveBeenCalledTimes(1);
      // The pass failed (no markReconciled): it is asked for again, with backoff.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(catchUp).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(catchUp).toHaveBeenCalledTimes(3);

      // Restart before any pass succeeded: reconcile may run, live writes may not.
      const restartedCatchUp = vi.fn();
      gate.setAccount(null);
      const restarted = createOtherDeviceGate(storage);
      restarted.setAccount(asPersonalMemberId('member-a'), restartedCatchUp);
      expect(restarted.isOpen()).toBe(true);
      expect(restarted.isLiveOpen()).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(restartedCatchUp).toHaveBeenCalledTimes(1);
      restarted.markReconciled(restarted.beginPass());
      expect(restarted.isLiveOpen()).toBe(true);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(restartedCatchUp).toHaveBeenCalledTimes(1);
      expect(catchUp).toHaveBeenCalledTimes(3);
      expect(createOtherDeviceGate(storage).isLiveOpen()).toBe(false); // no account yet
      const again = createOtherDeviceGate(storage);
      again.setAccount(asPersonalMemberId('member-a'));
      expect(again.isLiveOpen()).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

describe('M3: the first-run presumption is bound to the account it was recorded for', () => {
  const self = { deviceId: 'this-mac', type: 'desktop' };

  it('a saved active org is presumed only when sync starts as that org, in any later run', () => {
    const storage = memoryStorage();
    const gate = createOtherDeviceGate(storage);
    gate.recordFirstRun({ enabled: true, personalOrgId: 'org-a' });
    // Account A's start failed before setAccount; account B is turned on under this version.
    gate.setAccount(asPersonalMemberId('member-b'), undefined, 'org-b');
    expect(gate.isOpen()).toBe(false);
    // A later run starts as A: still presumed.
    const later = createOtherDeviceGate(storage);
    later.setAccount(asPersonalMemberId('member-a'), undefined, 'org-a');
    expect(later.isLiveOpen()).toBe(true);
    later.observeDevices([self], 'this-mac');
    later.setAccount(asPersonalMemberId('member-b'), undefined, 'org-b');
    expect(later.isOpen()).toBe(false);
  });

  it('with no saved identity, only the sync start that recorded it may take it, and not after a restart', () => {
    const storage = memoryStorage();
    const gate = createOtherDeviceGate(storage);
    gate.recordFirstRun({ enabled: true });
    const restarted = createOtherDeviceGate(storage);
    restarted.setAccount(asPersonalMemberId('member-a'), undefined, 'org-a');
    expect(restarted.isOpen()).toBe(false);

    // The intended case: the same start resolves its account and hands the ticket over.
    const sameRun = createOtherDeviceGate(memoryStorage());
    const ticket = sameRun.recordFirstRun({ enabled: true });
    sameRun.setAccount(asPersonalMemberId('member-a'), undefined, 'org-a', ticket);
    expect(sameRun.isLiveOpen()).toBe(true);
    sameRun.setAccount(asPersonalMemberId('member-b'), undefined, 'org-b');
    expect(sameRun.isOpen()).toBe(false);
  });

  it.each([false, true])('a start that ended without a provider leaves a later account held (setAccount(null) in between: %s)', (shutdown) => {
    const gate = createOtherDeviceGate(memoryStorage());
    const ticket = gate.recordFirstRun({ enabled: true });
    // That start returned before resolving an account; account B is then enabled in the same process.
    if (shutdown) gate.setAccount(null);
    gate.setAccount(asPersonalMemberId('member-b'), undefined, 'org-b');
    expect(gate.isOpen()).toBe(false);
    // Even a ticket that is handed over late is stale once another start has run.
    gate.setAccount(asPersonalMemberId('member-c'), undefined, 'org-c', ticket);
    expect(gate.isOpen()).toBe(false);
  });

  it('an active account that was off is not presumed, even with a non-empty retained profile', () => {
    const gate = createOtherDeviceGate(memoryStorage());
    gate.recordFirstRun({ enabled: false, personalOrgId: 'org-a', personalSyncProfiles: { 'org-a': { enabledProjects: ['/p'] } } });
    gate.setAccount(asPersonalMemberId('member-a'), undefined, 'org-a');
    expect(gate.isOpen()).toBe(false);
  });
});

describe('M5: a reconcile pass only marks the sync start it began under', () => {
  it('a pass started for A that completes after a switch to B leaves B held with its retry scheduled', async () => {
    vi.useFakeTimers();
    try {
      const storage = memoryStorage();
      const gate = createOtherDeviceGate(storage);
      gate.setAccount(asPersonalMemberId('member-a'), vi.fn());
      gate.observeDevices([{ deviceId: 'phone-a', type: 'mobile' }], 'this-mac');
      const passForA = gate.beginPass();
      const catchUpB = vi.fn();
      gate.setAccount(asPersonalMemberId('member-b'), catchUpB);
      gate.observeDevices([{ deviceId: 'phone-b', type: 'mobile' }], 'this-mac');
      expect(catchUpB).toHaveBeenCalledTimes(1);
      gate.markReconciled(passForA); // A's pass finishes late
      expect(gate.isLiveOpen()).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(catchUpB).toHaveBeenCalledTimes(2); // B's retry was not cancelled
      // A restarted provider for the same account is a new sync start too.
      const stale = gate.beginPass();
      gate.setAccount(asPersonalMemberId('member-b'), catchUpB);
      gate.markReconciled(stale);
      expect(gate.isLiveOpen()).toBe(false);
      gate.markReconciled(gate.beginPass());
      expect(gate.isLiveOpen()).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

describe('M1: personal sync history', () => {
  it('is any gate account or pending presumption, or a settings revision sent to a phone', () => {
    expect(personalSyncEverRan(() => undefined, () => undefined)).toBe(false);
    expect(personalSyncEverRan(() => ({ accounts: {} }), () => undefined)).toBe(false);
    expect(personalSyncEverRan(() => ({ accounts: { member: { seenAt: 1 } } }), () => undefined)).toBe(true);
    expect(personalSyncEverRan(() => ({ accounts: {}, pendingPresumption: { orgs: ['org'] } }), () => undefined)).toBe(true);
    expect(personalSyncEverRan(() => undefined, () => 1_700_000_000_000)).toBe(true);
  });
});

describe('device watch', () => {
  it('ignores lists from a retired provider and stops listening on dispose (R3)', async () => {
    const { watchMobileDevices } = await import('../mobileDeviceWatch');
    let listener: ((devices: unknown[]) => void) | undefined;
    const unsubscribe = vi.fn();
    const provider = { onDeviceStatusChange: (callback: typeof listener) => { listener = callback; return unsubscribe; } };
    let current = false;
    const observeDevices = vi.fn(() => false);
    const dispose = watchMobileDevices(provider as never, {
      isCurrent: () => current, observeDevices, refreshMobile: async () => [], syncMissing: async () => {}, info: vi.fn(), warn: vi.fn(),
    });
    listener!([{ deviceId: 'phone', type: 'mobile' }]);
    expect(observeDevices).not.toHaveBeenCalled();
    current = true;
    listener!([{ deviceId: 'phone', type: 'mobile' }]);
    expect(observeDevices).toHaveBeenCalledTimes(1);
    dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    listener!([{ deviceId: 'phone', type: 'mobile' }]);
    expect(observeDevices).toHaveBeenCalledTimes(1);
  });
});
