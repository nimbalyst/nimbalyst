// @vitest-environment node
import { afterEach, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  gate: { state: 'unverified', reason: null, detail: null } as import('@nimbalyst/runtime/sync').PersonalSyncWriteGateSnapshot,
  gateChanged: undefined as undefined | ((gate: import('@nimbalyst/runtime/sync').PersonalSyncWriteGateSnapshot) => void),
  joined: undefined as undefined | ((devices: unknown[]) => void),
  settings: vi.fn(() => ({})), refresh: vi.fn(async () => {}), warn: vi.fn(),
  sentSettings: vi.fn(async (_settings: { version: number }) => {}),
  persisted: new Map<string, unknown>(),
  running: new Set<string>(),
  localMessages: [] as Array<{ id: number; sessionId: string; createdAt: number }>,
  backfill: undefined as unknown as import('../sync/transcriptBackfill').TranscriptBackfill,
  pushed: vi.fn(async (_id: string, _change: unknown) => ({ published: true })),
  configDeps: undefined as undefined | { isProjectEnabled(path: string): boolean },
  failWrite: false,
  credentials: vi.fn(() => ({ encryptionKeySeed: 'seed' })),
  hostname: 'original-host', member: 'member', userData: '',
  deviceInfo: undefined as undefined | (() => {deviceId: string}),
  fetchIndex: vi.fn(async () => ({ complete: true, indexProtocolVersion: 2, sessions: [], projects: [], deletedSessionIds: [] } as Awaited<ReturnType<NonNullable<import('@nimbalyst/runtime/sync/types').SyncProvider['fetchIndex']>>>)),
  publishRows: vi.fn(async (rows: import('@nimbalyst/runtime/sync/types').SessionIndexData[]) => ({ published: true, publishedSessionIds: rows.map(row => row.id) })),
  loadLocal: vi.fn(async (_messages: boolean, _options: { isProjectEnabled: (id: string) => boolean }) => [] as import('@nimbalyst/runtime/sync/types').SessionIndexData[]),
}));
vi.mock('@nimbalyst/runtime/sync', () => ({
  setSyncImageCompressor: vi.fn(), setSyncLocalImageLoader: vi.fn(), setSyncClientInfo: vi.fn(),
  deriveEncryptionKey: vi.fn(async () => ({})), personalSyncEncryptionSalt: vi.fn(),
  createCollabV3Sync: (config: {getDeviceInfo: typeof h.deviceInfo}) => { h.deviceInfo = config.getDeviceInfo; return ({ getPersonalSyncWriteGate: () => h.gate, onPersonalSyncWriteGateChange: (cb: typeof h.gateChanged) => { h.gateChanged = cb; return () => {}; }, onDeviceStatusChange: (cb: typeof h.joined) => { h.joined = cb; }, syncSettings: h.sentSettings, fetchIndex: h.fetchIndex, syncSessionsToIndex: h.publishRows, pushChange: h.pushed, getLocalDeviceInfo: () => ({ deviceId: 'this-mac' }), disconnectAll: vi.fn() }); },
  createSyncedSessionStore: (store: unknown) => store, createMessageSyncHandler: vi.fn(),
}));
vi.mock('../sync/projectConfigSync', () => ({ createProjectConfigSync: (deps: typeof h.configDeps) => { h.configDeps = deps; return { refresh: h.refresh, stop: vi.fn() }; } }));
// Sync startup also resumes durable hierarchy publication; this fixture has no pending sessions.
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { getStore: () => ({ listPendingHierarchyIntents: async () => [] }) },
}));
vi.mock('../sync/projectConfigSources', () => ({ projectConfigSources: {} }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => ({ getSessionState: (id: string) => ({ status: h.running.has(id) ? 'running' : 'idle' }) }) }));
vi.mock('../PGLiteSessionStore', () => ({ getAllSessionsForSync: h.loadLocal, getSessionMessagesForSyncBatch: async (requests: Array<{ sessionId: string; sinceTimestamp: number }>) => new Map(requests.map(r => [r.sessionId, h.localMessages.filter(m => m.sessionId === r.sessionId && m.createdAt > r.sinceTimestamp)])) }));
// The real backfill over the persisted map, so a restart reads what the last run wrote.
vi.mock('../sync/transcriptBackfill', async (importOriginal) => ({
  ...await importOriginal<typeof import('../sync/transcriptBackfill')>(),
  transcriptBackfill: new Proxy({}, { get: (_target, key) => (h.backfill as unknown as Record<string | symbol, unknown>)[key] }),
}));
vi.mock('../../utils/store', () => ({
  getSessionSyncConfig: () => ({ enabled: true }), setSessionSyncConfig: vi.fn(),
  getReleaseChannel: () => 'stable', getAlphaFeatures: h.settings, getDefaultAIModel: vi.fn(),
  getPreferredAgentLanguage: vi.fn(), store: { get: (key: string) => h.persisted.get(key), set: (key: string, value: unknown) => { if (h.failWrite) throw new Error('disk full'); h.persisted.set(key, value); } },
}));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), debug: vi.fn(), warn: h.warn, error: vi.fn() } } }));
vi.mock('../../utils/privateSettingsStore', () => ({ default: class { get(_key: string, fallback?: unknown) { return fallback; } } }));
vi.mock('../credentials/providerCredentials', () => ({ subscribeProviderCredentialChanges: vi.fn(), getProviderCredentials: () => ({ availableKeys: () => ({}), mobileOpenAIKey: vi.fn() }) }));
vi.mock('../CredentialService', () => ({ getCredentials: h.credentials }));
vi.mock('../StytchAuthService', () => ({ isAuthenticated: () => true, getStytchUserId: () => 'member', resolvePersonalUserId: async () => h.member, getPersonalOrgId: () => 'org' }));
vi.mock('../ai/remoteSessions', () => ({ remoteSessions: { setProvider: vi.fn() } }));
vi.mock('../ProjectFileSyncService', () => ({ getProjectFileSyncService: vi.fn() }));
vi.mock('../../file/WorkspaceWatcher', () => ({ startProjectFileSync: vi.fn(), stopAllProjectFileSync: vi.fn() }));
vi.mock('../../window/WindowManager', () => ({ windowStates: new Map() }));
vi.mock('../../utils/gitUtils', () => ({ getGitRemoteIdentities: vi.fn() }));
vi.mock('../AgentWorkflowService', () => ({ getAgentWorkflowService: vi.fn() }));
vi.mock('../ActionPromptService', () => ({ getActionPromptService: vi.fn() }));
vi.mock('../PowerSaveService', () => ({ setSleepPreventionMode: vi.fn(), setSyncConnected: vi.fn(), shutdownSleepPrevention: vi.fn() }));
vi.mock('../TrackerSyncManager', () => ({ reconnectAllTrackerSyncs: vi.fn() }));
vi.mock('../../mcp/mcpImageCompression', () => ({ compressImageIfNeeded: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server/ModelRegistry', () => ({ ModelRegistry: { getAllModels: async () => [] } }));
vi.mock('electron', () => ({ app: { getVersion: () => 'test', getPath: () => h.userData }, BrowserWindow: { getAllWindows: () => [] } }));

vi.mock('os', async importOriginal => ({...await importOriginal<typeof import('os')>(), hostname: () => h.hostname }));

const identityRoot = mkdtempSync(join(tmpdir(), 'nimbalyst-identity-test-'));
afterAll(() => rmSync(identityRoot, {recursive: true, force: true}));

import { getSyncProvider, initializeSync, shutdownSync, syncSettingsToMobile, triggerIncrementalSync } from '../SyncManager';
import { markRepairRerun } from '../sync/markRepairRerun';

async function newBackfill() {
  const { createTranscriptBackfill } = await vi.importActual<typeof import('../sync/transcriptBackfill')>('../sync/transcriptBackfill');
  return createTranscriptBackfill({ read: () => h.persisted.get('transcriptBackfill'), write: state => { h.persisted.set('transcriptBackfill', structuredClone(state)); } }, path => path);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.settings.mockImplementation(() => ({}));
  h.refresh.mockResolvedValue(undefined);
  h.fetchIndex.mockReset().mockResolvedValue({ complete: true, indexProtocolVersion: 2, sessions: [], projects: [], deletedSessionIds: [] });
  h.loadLocal.mockReset().mockResolvedValue([]);
  h.joined = undefined;
  h.persisted.clear();
  // These scenarios are an account that already has another device; the gate tests below clear this.
  h.persisted.set('personalSyncOtherDeviceSeen', { member: 1 });
  h.running.clear();
  h.localMessages = [];
  h.backfill = await newBackfill();
  h.failWrite = false;
  h.credentials.mockReset().mockReturnValue({ encryptionKeySeed: 'seed' });
  h.userData = mkdtempSync(join(identityRoot, 'profile-'));
  h.member = 'member'; h.hostname = 'original-host';
  await initializeSync({} as never);
  expect(h.joined).toBeTypeOf('function');
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('recovers an existing phone-created row through the real reconciliation on mobile join', async () => {
  const now = Date.now();
  const row = { id: 'already-created', title: 'Existing from phone', provider: 'claude-code',
    model: 'claude-code:claudex-gpt-6-1-sol', workspaceId: '/workspace',
    updatedAt: now, createdAt: now, messageCount: 0 };
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  const existing = { ...row, id: 'already-indexed', title: 'Older local title' };
  h.fetchIndex.mockResolvedValue({ complete: true, indexProtocolVersion: 2, projects: [], sessions: [
    { ...existing, sessionId: existing.id, projectId: '/workspace', title: 'Newer remote title', lastMessageAt: now },
  ] });
  h.loadLocal.mockImplementation(async (_messages, { isProjectEnabled }) => isProjectEnabled('/workspace') ? [row, existing] : []);
  h.publishRows.mockClear();
  h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 1 }]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.fetchIndex).toHaveBeenCalled();
  expect(h.publishRows).toHaveBeenCalledWith([row], expect.objectContaining({ syncMessages: true }));
  expect(h.publishRows.mock.calls.flatMap(([rows]) => rows.map(item => item.id))).not.toContain(existing.id);
});

it.each([
  { queued: [true], expectFull: false },
  { queued: [true, false, true], expectFull: true },
  { queued: [false, true], expectFull: true },
])('preserves forced-sync intent across an in-flight missing-row pass: $queued', async ({ queued, expectFull }) => {
  const now = Date.now();
  const missing = { id: 'missing', title: 'Phone', provider: 'claude-code', workspaceId: '/workspace', createdAt: now, updatedAt: now, messageCount: 0 };
  const existing = { ...missing, id: 'existing', title: 'Local title' };
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.loadLocal.mockResolvedValue([missing, existing]);
  const snapshot = { complete: true, indexProtocolVersion: 2 as const, projects: [], sessions: [
    { ...existing, sessionId: existing.id, projectId: '/workspace', title: 'Remote title', lastMessageAt: now },
  ] };
  let release!: (value: typeof snapshot) => void;
  h.fetchIndex.mockResolvedValue(snapshot).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  h.publishRows.mockClear();
  const first = triggerIncrementalSync({ force: true, onlyMissing: true });
  await vi.waitFor(() => expect(h.fetchIndex).toHaveBeenCalledTimes(1));
  for (const onlyMissing of queued) await triggerIncrementalSync({ force: true, onlyMissing });
  release(snapshot);
  await first;
  await vi.waitFor(() => expect(h.publishRows).toHaveBeenCalledTimes(2));
  expect(h.publishRows.mock.calls[0][0]).toEqual([missing]);
  expect(h.publishRows.mock.calls[1][0].map(row => row.id)).toEqual(expectFull ? ['missing', 'existing'] : ['missing']);
});

it.each(['tombstone', 'partial'])('does not revive or infer missing rows during mobile recovery: %s', async scenario => {
  const now = Date.now();
  h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
  h.loadLocal.mockResolvedValue([{ id: 'already-created', title: 'Existing', provider: 'claude-code', workspaceId: '/workspace', updatedAt: now, createdAt: now, messageCount: 0 }]);
  h.fetchIndex.mockResolvedValue({ complete: scenario !== 'partial', indexProtocolVersion: 2, sessions: [], projects: [], deletedSessionIds: scenario === 'tombstone' ? ['already-created'] : [] });
  h.publishRows.mockClear();
  h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 1 }]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.fetchIndex).toHaveBeenCalled();
  expect(h.publishRows).not.toHaveBeenCalled();
});

it('preserves unreadable credentials, reports sync failure, and keeps the local store usable', async () => {
  vi.resetModules();
  const credentials = await vi.importActual<typeof import('../CredentialService')>('../CredentialService');
  h.credentials.mockImplementation(credentials.getCredentials);
  const credentialPath = join(h.userData, 'sync-credentials.enc');
  const originalBytes = Buffer.from('{damaged credential json');
  writeFileSync(credentialPath, originalBytes);
  const manager = await import('../SyncManager');
  const listener = vi.fn();
  const unsubscribe = manager.onSyncStatusChange(listener);
  const baseStore = { local: true };
  h.joined = undefined;
  try {
    await expect(manager.initializeSync(baseStore as never)).resolves.toBe(baseStore);
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ connected: false, syncing: false, error: expect.any(String) }));
    expect(manager.getSyncProvider()).toBeNull();
    expect(h.joined).toBeUndefined();
    expect(readFileSync(credentialPath)).toEqual(originalBytes);
  } finally {
    unsubscribe();
  }
});

it('publishes config at sync start without waiting for a composer or session reconciliation', async () => {
  expect(h.refresh).toHaveBeenCalledTimes(1);
});

it('does not refresh project config during turn-idle incremental session sync', async () => {
  h.refresh.mockClear();
  await triggerIncrementalSync();
  expect(h.refresh).not.toHaveBeenCalled();
});

it('seeds the first persisted settings revision above a pre-upgrade counter', async () => {
  await syncSettingsToMobile();
  expect(h.sentSettings.mock.calls.at(-1)![0].version).toBeGreaterThan(7);
  expect(h.persisted.get('mobileSettingsVersion')).toBeGreaterThanOrEqual(Date.now());
});

it('persists the settings version and advances it after a desktop module restart', async () => {
  h.persisted.set('mobileSettingsVersion', 100);
  await syncSettingsToMobile();
  const first = h.sentSettings.mock.calls.at(-1)![0].version;
  expect(first).toBeGreaterThan(100);
  expect(h.persisted.get('mobileSettingsVersion')).toBe(first);
  vi.resetModules();
  const restarted = await import('../SyncManager');
  await restarted.initializeSync({} as never);
  await restarted.syncSettingsToMobile();
  const second = h.sentSettings.mock.calls.at(-1)![0].version;
  expect(second).toBeGreaterThan(first);
  expect(h.persisted.get('mobileSettingsVersion')).toBe(second);
});

it('keeps concurrent settings snapshots on distinct revisions and heals an invalid persisted counter', async () => {
  await Promise.all([syncSettingsToMobile(), syncSettingsToMobile()]);
  expect(new Set(h.sentSettings.mock.calls.map(([settings]) => settings.version)).size).toBe(2);
  h.sentSettings.mockClear();
  h.persisted.set('mobileSettingsVersion', -1);
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  expect(h.sentSettings.mock.calls.at(-1)![0].version).toBeGreaterThanOrEqual(Date.now());
  expect(h.persisted.get('mobileSettingsVersion')).toBe(h.sentSettings.mock.calls.at(-1)![0].version);
});

it.each(['settings', 'project config', 'both'])('runs both refreshes and identifies each rejection: %s', async (failure) => {
  h.refresh.mockClear();
  const settingsError = new Error('settings unavailable');
  const configError = new Error('config unavailable');
  if (failure !== 'project config') h.settings.mockImplementation(() => { throw settingsError; });
  if (failure !== 'settings') h.refresh.mockRejectedValue(configError);
  h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 1 }]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.settings).toHaveBeenCalledTimes(1);
  expect(h.refresh).toHaveBeenCalledTimes(1);
  expect(h.warn).toHaveBeenCalledTimes(failure === 'both' ? 2 : 1);
  if (failure !== 'project config') expect(h.warn).toHaveBeenCalledWith('[SyncManager] Failed to refresh mobile device settings:', settingsError);
  if (failure !== 'settings') expect(h.warn).toHaveBeenCalledWith('[SyncManager] Failed to refresh mobile device project config:', configError);
});

it('does not reject or send an unpersisted version when the settings store fails, and retries later', async () => {
  h.failWrite = true;
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  expect(h.sentSettings).not.toHaveBeenCalled();
  expect(h.warn).toHaveBeenCalledTimes(1);
  h.failWrite = false;
  await syncSettingsToMobile();
  expect(h.sentSettings).toHaveBeenCalledTimes(1);
  expect(h.persisted.get('mobileSettingsVersion')).toBe(h.sentSettings.mock.calls[0][0].version);
  h.failWrite = true;
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  await expect(syncSettingsToMobile()).resolves.toBeUndefined();
  expect(h.warn).toHaveBeenCalledTimes(2);
});

 it('keeps identity across hostname changes and module restarts, but separates accounts and data directories', async () => {
  const first = h.deviceInfo!().deviceId;
  h.hostname = 'renamed-host';
  vi.resetModules();
  const restarted = await import('../SyncManager');
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).toBe(first);
  h.member = 'second-member';
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).not.toBe(first);
  h.member = 'member';
  const directory = h.userData;
  h.userData = mkdtempSync(join(identityRoot, 'profile-'));
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).not.toBe(first);
  h.userData = directory;
  await restarted.initializeSync({} as never);
  expect(h.deviceInfo!().deviceId).toBe(first);
});

it('uses the same gate snapshot for initial status and live changes without clearing it at initialization', async () => {
  const manager = await import('../SyncManager');
  await manager.initializeSync({} as never);
  const listener = vi.fn();
  const off = manager.onSyncStatusChange(listener);
  try {
    expect(listener.mock.calls.at(-1)![0]).toMatchObject({ personalSyncWriteGate: h.gate });
    h.gate = { state: 'blocked', reason: 'update-required', detail: 'Update required' };
    h.gateChanged!(h.gate);
    expect(listener.mock.calls.at(-1)![0]).toEqual(manager.getSyncStatusSnapshot());
    expect(manager.getSyncStatusSnapshot().personalSyncWriteGate?.state).toBe('blocked');
    h.gate = { state: 'verified', reason: null, detail: null };
    h.gateChanged!(h.gate);
    expect(listener.mock.calls.at(-1)![0].personalSyncWriteGate.state).toBe('verified');
  } finally { off(); }
});

describe('withheld-mark rerun (NIM-7951)', () => {
  const row = { id: 'local', title: 'Local', provider: 'claude-code', workspaceId: '/workspace', updatedAt: Date.now(), createdAt: Date.now(), messageCount: 0 };
  /** The provider's outcome for the next publish: one mark change left for a later pass, with room in 60 s. */
  const leavesMarkChange = () => h.publishRows.mockImplementationOnce(async rows =>
    ({ published: true, publishedSessionIds: rows.map(r => r.id), markRepair: { sent: 0, deferred: 1, retryAt: Date.now() + 60_000 } }));
  async function passLeavingChanges() {
    h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
    h.loadLocal.mockImplementation(async (_messages, { isProjectEnabled }) => isProjectEnabled('/workspace') ? [row] : []);
    await vi.advanceTimersByTimeAsync(2500); // startup reconcile
    h.fetchIndex.mockClear(); h.publishRows.mockClear();
    leavesMarkChange();
    await triggerIncrementalSync({ force: true });
    expect(h.fetchIndex).toHaveBeenCalledTimes(1);
    expect(markRepairRerun.isScheduled()).toBe(true);
  }
  afterEach(() => markRepairRerun.cancel());

  it('runs one more pass at the reported time when a publish left mark changes, and none when it did not', async () => {
    await passLeavingChanges();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.fetchIndex).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.fetchIndex).toHaveBeenCalledTimes(2);
    // That pass's outcome reported nothing: no further pass.
    expect(markRepairRerun.isScheduled()).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.fetchIndex).toHaveBeenCalledTimes(2);
  });

  it('cancels the scheduled rerun when sync shuts down', async () => {
    await passLeavingChanges();
    shutdownSync();
    expect(markRepairRerun.isScheduled()).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.fetchIndex).toHaveBeenCalledTimes(1);
    expect(h.publishRows).toHaveBeenCalledTimes(1);
  });

  it('reads and writes nothing once the other-device gate has closed', async () => {
    // An account already syncing when this version first ran: presumed open until its first device list.
    shutdownSync();
    h.persisted.set('personalSyncOtherDeviceSeen', { accounts: { member: { presumed: true } } });
    await initializeSync({} as never);
    await passLeavingChanges();
    // A presumed account's first device list shows only this install: the gate closes, the provider stays.
    h.joined!([{ type: 'desktop', deviceId: 'this-mac', name: 'Mac', connectedAt: 1 }]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.fetchIndex).toHaveBeenCalledTimes(1);
    expect(h.publishRows).toHaveBeenCalledTimes(1);
  });
});

describe('no other device, no upload', () => {
  const now = Date.now();
  const row = { id: 'local', title: 'Local', provider: 'claude-code', workspaceId: '/workspace', updatedAt: now, createdAt: now, messageCount: 0 };

  async function startAlone(scope: Record<string, unknown>) {
    h.persisted.set('personalSyncOtherDeviceSeen', { accounts: {} }); // Sync turned on under this version: no presumption.
    h.persisted.set('sessionSync', scope);
    h.loadLocal.mockImplementation(async (_messages, { isProjectEnabled }) => isProjectEnabled('/workspace') ? [row] : []);
    await initializeSync({} as never);
    h.fetchIndex.mockClear(); h.publishRows.mockClear(); h.pushed.mockClear(); h.refresh.mockClear();
  }

  it.each([
    ['selected', { enabledProjects: ['/workspace'] }],
    ['all', { projectMode: 'all', enabledProjects: [] }],
  ])('sends nothing session-related while the list has only this install, then catches up once (%s mode)', async (_mode, scope) => {
    await startAlone(scope);
    await vi.advanceTimersByTimeAsync(2500); // startup reconcile
    await triggerIncrementalSync({ force: true });
    await getSyncProvider()!.pushChange('local', { type: 'metadata_updated', metadata: { isExecuting: true } } as never);
    expect(h.configDeps!.isProjectEnabled('/workspace')).toBe(false);
    h.joined!([{ type: 'desktop', deviceId: 'this-mac', name: 'Mac', connectedAt: 1 }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.fetchIndex).not.toHaveBeenCalled();
    expect(h.publishRows).not.toHaveBeenCalled();
    expect(h.pushed).not.toHaveBeenCalled();
    expect(h.persisted.get('personalSyncOtherDeviceSeen')).toEqual({ accounts: {} });

    // A phone joins: the marker is stored and the full catch-up runs once.
    h.joined!([{ type: 'desktop', deviceId: 'this-mac', name: 'Mac', connectedAt: 1 }, { type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 2 }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.persisted.get('personalSyncOtherDeviceSeen')).toMatchObject({ accounts: { member: { seenAt: expect.any(Number) } } });
    expect(h.fetchIndex).toHaveBeenCalledTimes(1);
    expect(h.publishRows).toHaveBeenCalledWith([row], expect.objectContaining({ syncMessages: true }));
    expect(h.refresh).toHaveBeenCalled();
    expect(h.configDeps!.isProjectEnabled('/workspace')).toBe(true);
    await getSyncProvider()!.pushChange('local', { type: 'metadata_updated', metadata: { isExecuting: false } } as never);
    expect(h.pushed).toHaveBeenCalledTimes(1);

    // A later list is not a first sight.
    h.fetchIndex.mockClear();
    h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 2 }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.fetchIndex).not.toHaveBeenCalled();
  });

  it('an account whose phone is already on the server uploads on first connect, without a withheld pass first', async () => {
    await startAlone({ enabledProjects: ['/workspace'] });
    // The connect-time list includes the offline phone the server remembers.
    h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 1, isOnline: false }]);
    await vi.advanceTimersByTimeAsync(2500);
    expect(h.publishRows).toHaveBeenCalled();
    // Every publish carried transcripts; nothing went out before the marker was learned.
    for (const call of h.publishRows.mock.calls as unknown as Array<[unknown, unknown]>) expect(call[1]).toEqual(expect.objectContaining({ syncMessages: true }));
  });

  it('a second computer on the account opens the gate, not only a phone', async () => {
    await startAlone({ enabledProjects: ['/workspace'] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(h.publishRows).not.toHaveBeenCalled();
    h.joined!([{ type: 'desktop', deviceId: 'this-mac', name: 'Mac', connectedAt: 1 }, { type: 'desktop', deviceId: 'other-mac', name: 'Other Mac', connectedAt: 2, isOnline: false }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.persisted.get('personalSyncOtherDeviceSeen')).toMatchObject({ accounts: { member: { seenAt: expect.any(Number) } } });
    expect(h.publishRows).toHaveBeenCalledWith([row], expect.objectContaining({ syncMessages: true }));
  });
});

describe('existing users and a failed first catch-up', () => {
  it('an account already syncing when this version first runs uploads from connect; its first list decides', async () => {
    h.persisted.delete('personalSyncOtherDeviceSeen'); // first launch of this version
    h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
    await initializeSync({} as never);
    h.pushed.mockClear();
    // No device list yet: nothing is held.
    await getSyncProvider()!.pushChange('s', { type: 'message_added', message: { id: 1, sessionId: 's', createdAt: Date.now() } } as never);
    expect(h.pushed).toHaveBeenCalledTimes(1);
    expect(h.backfill.pendingSessions().has('s')).toBe(false);
    // The first list has only this install: closed from now on.
    h.joined!([{ type: 'desktop', deviceId: 'this-mac', name: 'Mac', connectedAt: 1 }]);
    await getSyncProvider()!.pushChange('s', { type: 'message_added', message: { id: 2, sessionId: 's', createdAt: Date.now() } } as never);
    expect(h.pushed).toHaveBeenCalledTimes(1);
    await initializeSync({} as never);
    await getSyncProvider()!.pushChange('s', { type: 'message_added', message: { id: 3, sessionId: 's', createdAt: Date.now() } } as never);
    expect(h.pushed).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('a legacy start with no saved identity that fails leaves a later account held (shutdown in between: %s)', async (shutdown) => {
    h.persisted.delete('personalSyncOtherDeviceSeen'); // first launch of this version; the stored config is on with no identity
    h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
    vi.resetModules();
    const manager = await import('../SyncManager');
    h.credentials.mockImplementationOnce(() => { throw new Error('credentials unreadable'); }); // this start ends before a provider exists
    await manager.initializeSync({} as never);
    expect(manager.getSyncProvider()).toBeNull();
    if (shutdown) manager.shutdownSync();
    // The user signs in to account B in the same process and sync starts for it.
    h.member = 'member-b';
    await manager.initializeSync({} as never);
    h.pushed.mockClear();
    await manager.getSyncProvider()!.pushChange('s', { type: 'message_added', message: { id: 1, sessionId: 's', createdAt: Date.now() } } as never);
    expect(h.pushed).not.toHaveBeenCalled();
    expect(h.backfill.pendingSessions().has('s')).toBe(true);
  });

  it('a first catch-up that fails is retried until a full pass succeeds, and only then do live writes go out', async () => {
    h.persisted.set('personalSyncOtherDeviceSeen', { accounts: {} });
    h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
    await initializeSync({} as never);
    await vi.advanceTimersByTimeAsync(2500); // startup pass skipped: gate closed
    h.fetchIndex.mockClear(); h.pushed.mockClear();
    h.fetchIndex.mockRejectedValueOnce(new Error('index not ready'));
    h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 2 }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.fetchIndex).toHaveBeenCalledTimes(1);
    await getSyncProvider()!.pushChange('s', { type: 'metadata_updated', metadata: { isExecuting: true } } as never);
    expect(h.pushed).not.toHaveBeenCalled();
    // Repeated lists are not a first sight; the retry is what runs the pass again.
    h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 2 }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.fetchIndex).toHaveBeenCalledTimes(2);
    await getSyncProvider()!.pushChange('s', { type: 'metadata_updated', metadata: { isExecuting: false } } as never);
    expect(h.pushed).toHaveBeenCalledTimes(1);
  });
});

describe('R1: transcript writes dropped while uploads are held are recovered', () => {
  it.each([false, true])('a mid-turn session already on the server sends every local message (restart while held: %s)', async (restart) => {
    const t0 = Date.now() - 60_000;
    const local = { id: 'local', title: 'Running', provider: 'claude-code', workspaceId: '/workspace', updatedAt: t0, createdAt: t0 - 1000, messageCount: 0 };
    h.persisted.set('personalSyncOtherDeviceSeen', { accounts: {} }); // Sync turned on under this version: no presumption.
    h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
    h.running.add('local');
    h.loadLocal.mockImplementation(async (_messages, { isProjectEnabled }) => isProjectEnabled('/workspace') ? [local] : []);
    // The server has the row and the first message (a stale record, or a phone not yet listed); the phone is about to be seen.
    h.fetchIndex.mockResolvedValue({ complete: true, indexProtocolVersion: 2, projects: [], deletedSessionIds: [], sessions: [
      { ...local, sessionId: 'local', projectId: '/workspace', updatedAt: t0 + 5000, messageCount: 1, lastMessageAt: t0 },
    ] });
    h.localMessages = [{ id: 0, sessionId: 'local', createdAt: t0 }];
    let manager = { initializeSync, getSyncProvider };
    await manager.initializeSync({} as never);
    h.publishRows.mockClear(); h.pushed.mockClear(); h.fetchIndex.mockClear();

    // Between connect and the first device list the turn writes two rows; they are held.
    for (const id of [1, 2]) {
      const message = { id, sessionId: 'local', createdAt: t0 + id * 1000 };
      h.localMessages.push(message);
      await manager.getSyncProvider()!.pushChange('local', { type: 'message_added', message } as never);
    }
    expect(h.pushed).not.toHaveBeenCalled();

    if (restart) {
      vi.resetModules();
      h.backfill = await newBackfill();
      manager = await import('../SyncManager');
      await manager.initializeSync({} as never);
    }

    // The connect-time list names the phone: the catch-up runs while the turn is still going.
    h.joined!([{ type: 'desktop', deviceId: 'this-mac', name: 'Mac', connectedAt: 1 }, { type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 2, isOnline: false }]);
    await vi.advanceTimersByTimeAsync(2500);

    const calls = h.publishRows.mock.calls as unknown as Array<[unknown, unknown]>;
    const call = calls.find(([, options]) => (options as { messageSyncRequests?: Array<{ sessionId: string }> } | undefined)?.messageSyncRequests?.some(request => request.sessionId === 'local'));
    expect(call).toBeDefined();
    const options = call![1] as unknown as { messageSyncRequests: Array<{ sessionId: string; sinceTimestamp: number }>; getMessagesForSync: (r: unknown) => Promise<Map<string, Array<{ id: number }>>> };
    expect(options.messageSyncRequests).toContainEqual({ sessionId: 'local', sinceTimestamp: 0 });
    const sent = new Set((await options.getMessagesForSync(options.messageSyncRequests)).get('local')!.map(message => message.id));

    // Live writes follow the catch-up.
    const later = { id: 3, sessionId: 'local', createdAt: t0 + 3000 };
    h.localMessages.push(later);
    await manager.getSyncProvider()!.pushChange('local', { type: 'message_added', message: later } as never);
    for (const [, change] of h.pushed.mock.calls) sent.add((change as { message: { id: number } }).message.id);
    expect([...sent].sort()).toEqual([0, 1, 2, 3]);
  });

  it('a live write after first sight but before the catch-up has published is held, recorded, and gets one more pass', async () => {
    h.persisted.set('personalSyncOtherDeviceSeen', { accounts: {} }); // Sync turned on under this version: no presumption.
    h.persisted.set('sessionSync', { enabledProjects: ['/workspace'] });
    let release!: (value: Awaited<ReturnType<typeof h.fetchIndex>>) => void;
    h.fetchIndex.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await initializeSync({} as never);
    h.pushed.mockClear();
    h.joined!([{ type: 'mobile', deviceId: 'phone', name: 'Phone', connectedAt: 2 }]);
    await vi.waitFor(() => expect(h.fetchIndex).toHaveBeenCalled());
    // The catch-up is still reading the server: a new session's row must not get there first.
    await getSyncProvider()!.pushChange('new', { type: 'message_added', message: { id: 9, sessionId: 'new', createdAt: Date.now() } } as never);
    expect(h.pushed).not.toHaveBeenCalled();
    expect(h.backfill.pendingSessions().has('new')).toBe(true);
    h.fetchIndex.mockClear();
    release({ complete: true, indexProtocolVersion: 2, sessions: [], projects: [], deletedSessionIds: [] });
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.fetchIndex).toHaveBeenCalledTimes(1); // the extra pass
    await getSyncProvider()!.pushChange('new', { type: 'message_added', message: { id: 10, sessionId: 'new', createdAt: Date.now() } } as never);
    expect(h.pushed).toHaveBeenCalledTimes(1);
  });
});
