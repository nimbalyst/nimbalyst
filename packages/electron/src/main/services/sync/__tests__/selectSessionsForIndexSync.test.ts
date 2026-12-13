// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { IndexPublishOutcome } from '@nimbalyst/runtime/sync/types';

const rerun = vi.hoisted(() => ({ notes: [] as Array<IndexPublishOutcome | void> }));
vi.mock('../../../utils/store', () => ({ store: { get: vi.fn(), set: vi.fn() } }));
vi.mock('../../../utils/workspaceDetection', () => ({ resolveProjectPath: vi.fn((path: string) => path) }));
// The host's rerun scheduling is markRepairRerun.test territory; here the test runs each rerun pass itself.
vi.mock('../markRepairRerun', () => ({ markRepairRerun: { note: (outcome: IndexPublishOutcome | void) => { rerun.notes.push(outcome); } } }));

import { selectSessionsForIndexSync } from '../selectSessionsForIndexSync';
import { reconcileSessionIndex } from '../indexReconciliation';
import { createTranscriptBackfill } from '../transcriptBackfill';
import { FakeWebSocket, baseSession, createConnectedProvider, createIndexServer } from '../../../../../../runtime/src/sync/__tests__/indexServerModel';

it('recovers list entries while leaving held and already-owned transcripts with full backfill', async () => {
  const row = (id: string, workspaceId: string) => ({ id, workspaceId, provider: 'claude-code', title: id, messageCount: 1, createdAt: 1000, updatedAt: 9000 });
  const rows = [row('held', '/held'), row('owed', '/on'), row('fresh', '/on')];
  let state = { projects: ['/held'], sessions: ['owed'] };
  const backfill = createTranscriptBackfill({ read: () => state, write: next => { state = next; } }, path => path);
  const publish = vi.fn(async () => ({ published: true, publishedSessionIds: rows.map(item => item.id) }));
  await reconcileSessionIndex({ onlyMissing: true, syncSessionsToIndex: publish,
    serverIndex: { complete: true, indexProtocolVersion: 2, sessions: [], projects: [] },
    loadLocalSessions: async () => rows, getMessagesForSync: vi.fn(),
    isProjectEnabled: () => true, isMidTurn: () => false, backfill, now: 10000,
  });
  expect(publish).toHaveBeenCalledWith(rows, expect.objectContaining({
    syncMessages: true, messageSyncRequests: [{ sessionId: 'fresh', sinceTimestamp: 0 }],
  }));
  expect(state).toEqual({ projects: ['/held'], sessions: ['owed'] });
});

it('awaits missing-row recovery and preserves newer existing server metadata and tombstones', async () => {
  const local = (id: string, title: string) => ({ id, workspaceId: '/p', provider: 'claude-code', title,
    messageCount: 0, createdAt: 1000, updatedAt: 9000 });
  const missing = local('phone-created', 'Current local title');
  const server = new Map([['existing', { sessionId: 'existing', projectId: '/p', provider: 'claude-code', title: 'Newer remote title', updatedAt: 10000, lastMessageAt: 10000, createdAt: 1000, messageCount: 0 }]]);
  let commit!: () => void;
  const accepted = new Promise<void>(resolve => { commit = resolve; });
  const publish = vi.fn(async (rows: typeof missing[]) => {
    await accepted;
    for (const row of rows) server.set(row.id, { ...row, sessionId: row.id, projectId: row.workspaceId, lastMessageAt: row.updatedAt });
    return { published: true, publishedSessionIds: rows.map(row => row.id) };
  });
  const backfill = createTranscriptBackfill({ read: () => undefined, write: () => {} }, path => path);
  let complete = false;
  const recovery = reconcileSessionIndex({ onlyMissing: true,
    syncSessionsToIndex: publish, serverIndex: { complete: true, indexProtocolVersion: 2,
      sessions: [...server.values()], projects: [], deletedSessionIds: ['deleted'] },
    loadLocalSessions: async () => [missing, local('existing', 'Older local title'), local('deleted', 'Do not revive')],
    getMessagesForSync: vi.fn(), isProjectEnabled: () => true, isMidTurn: () => false, backfill, now: 10000,
  }).then(() => { complete = true; });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  expect(complete).toBe(false);
  commit();
  await recovery;
  // Read the server fixture after committed publication, not the outgoing payload.
  expect(server.get(missing.id)?.title).toBe('Current local title');
  expect(server.get('existing')?.title).toBe('Newer remote title');
  expect(server.has('deleted')).toBe(false);
  expect(publish.mock.calls[0][0]).toEqual([missing]);
});

it('heals a stale manager after process restart even when parent and activity timestamps match', () => {
  const local = { id: 'child', workspaceId: '/p', provider: 'claude-code', title: 'Child', messageCount: 0, createdAt: 10000, updatedAt: 10000, parentSessionId: 'root', createdBySessionId: 'root' };
  const remote = { ...local, sessionId: 'child', projectId: '/p', lastMessageAt: 10000, createdBySessionId: 'previous-manager' };
  const result = selectSessionsForIndexSync([local], { complete: true, sessions: [remote], projects: [] }, 10000);
  expect(result.sessionsNeedingIndexUpdate).toEqual([local]);
  expect(result.sessionsNeedingMessageSync).toEqual([]);
});

it('republishes a local session whose server row is unreadable under the current key', () => {
  // An undecryptable row carries no value, so the mirror snapshot omits the session and it reads as absent.
  const local = { id: 'old-key', workspaceId: '/p', provider: 'claude-code', title: 'Old', messageCount: 3, createdAt: 5000, updatedAt: 6000 };
  const result = selectSessionsForIndexSync([local], { complete: true, indexProtocolVersion: 2, sessions: [], projects: [] }, 7000);
  expect(result.sessionsNeedingIndexUpdate).toEqual([local]);
});

it('does not re-send a running turn whose server sort timestamp and count are held, but still repairs fields', () => {
  const local = { id: 'running', workspaceId: '/p', provider: 'claude-code', title: 'Run', messageCount: 40, createdAt: 1000, updatedAt: 9000 };
  const remote = { ...local, sessionId: 'running', projectId: '/p', messageCount: 12, updatedAt: 2000, lastMessageAt: 8000 };
  const index = { complete: true, sessions: [remote], projects: [] };
  // Without the predicate this is the mid-turn re-upload: the whole turn goes again.
  expect(selectSessionsForIndexSync([local], index, 9000).sessionsNeedingMessageSync).toEqual(['running']);
  const midTurn = selectSessionsForIndexSync([local], index, 9000, (id) => id === 'running');
  expect(midTurn).toEqual({ sessionsNeedingIndexUpdate: [], sessionsNeedingMessageSync: [] });
  const renamed = selectSessionsForIndexSync([{ ...local, title: 'Renamed' }], index, 9000, () => true);
  expect(renamed.sessionsNeedingIndexUpdate).toHaveLength(1);
  expect(renamed.sessionsNeedingMessageSync).toEqual([]);
});

it('marks listed sessions of projects not enabled once, and uploads a marked transcript from the start once enabled (NIM-7545)', async () => {
  const local = (id: string, workspaceId: string) => ({ id, workspaceId, provider: 'claude-code', title: id, messageCount: 0, createdAt: 1000, updatedAt: 5000 });
  const db = [local('listed-off', '/off'), local('marked-off', '/off'), local('unlisted-off', '/off'), local('marked-on', '/on')];
  const row = (session: ReturnType<typeof local>, extra: Record<string, unknown> = {}) =>
    ({ ...session, sessionId: session.id, projectId: session.workspaceId, lastMessageAt: 5000, ...extra });
  const serverIndex = { complete: true, projects: [], sessions: [
    row(db[0]),
    row(db[1], { transcriptSyncDisabled: true }),
    // Index publishes advanced lastMessageAt while no transcript row was uploaded.
    row(db[3], { transcriptSyncDisabled: true, lastMessageAt: 9000 }),
    // Another desktop's session in a path this one also has: never republished from here.
    { ...row(local('foreign', '/off')) },
  ] };
  const syncSessionsToIndex = vi.fn();
  const loadLocalSessions = vi.fn(async (accept: (workspaceId: string) => boolean) => db.filter(s => accept(s.workspaceId)));
  const memoryBackfill = () => { let state: unknown; return createTranscriptBackfill({ read: () => state, write: next => { state = next; } }, path => path); };
  const input = {
    syncSessionsToIndex, serverIndex, loadLocalSessions, getMessagesForSync: vi.fn(), backfill: memoryBackfill(),
    isProjectEnabled: (workspaceId: string) => workspaceId === '/on', isMidTurn: () => true, now: 10_000,
  };

  await reconcileSessionIndex(input);
  expect(syncSessionsToIndex).toHaveBeenCalledTimes(2);
  // Enabled and marked: full publish plus the whole transcript, even mid-turn.
  expect(syncSessionsToIndex).toHaveBeenCalledWith([db[3]], expect.objectContaining({
    syncMessages: true, messageSyncRequests: [{ sessionId: 'marked-on', sinceTimestamp: 0 }],
  }));
  // Listed without the mark: the mark only. Already marked and never-listed sessions cost nothing.
  expect(syncSessionsToIndex).toHaveBeenCalledWith([db[0]], { syncMessages: false, markOnly: true });

  // A forced row (startup's stale isExecuting clear) needs its row, so it publishes apart from the mark-only rows.
  syncSessionsToIndex.mockClear();
  await reconcileSessionIndex({ ...input, backfill: memoryBackfill(), forceIndexOnlySessionIds: new Set(['marked-off']) });
  expect(syncSessionsToIndex).toHaveBeenCalledWith([db[1]], { syncMessages: false });
  expect(syncSessionsToIndex).toHaveBeenCalledWith([db[0]], { syncMessages: false, markOnly: true });

  // Steady state: every opted-out row is marked, so no opted-out query and no write.
  syncSessionsToIndex.mockClear();
  loadLocalSessions.mockClear();
  const steady = { ...serverIndex, sessions: serverIndex.sessions.filter(s => s.sessionId !== 'foreign')
    .map(s => ({ ...s, lastMessageAt: 5000, transcriptSyncDisabled: s.projectId === '/off' })) };
  // (The marked-on transcript was delivered, so nothing is owed.)
  await reconcileSessionIndex({ ...input, serverIndex: steady, backfill: memoryBackfill() });
  expect(loadLocalSessions).toHaveBeenCalledTimes(1);
  expect(syncSessionsToIndex).not.toHaveBeenCalled();
});

it('re-requests an enabled project\'s earlier transcript from zero until delivery is confirmed, across a restart and after the flag is gone (NIM-7545)', async () => {
  let persisted: unknown;
  const storage = { read: () => persisted, write: (state: unknown) => { persisted = structuredClone(state); } };
  const session = { id: 's', workspaceId: '/on', provider: 'claude-code', title: 's', messageCount: 0, createdAt: 1000, updatedAt: 5000 };
  const serverRow = (extra: Record<string, unknown>) => ({ ...session, sessionId: 's', projectId: '/on', lastMessageAt: 5000, ...extra });
  const index = (row: ReturnType<typeof serverRow>) => ({ complete: true, projects: [], sessions: [row] });
  const syncSessionsToIndex = vi.fn();
  const base = {
    syncSessionsToIndex, getMessagesForSync: vi.fn(), now: 10_000,
    loadLocalSessions: async (accept: (workspaceId: string) => boolean) => [session].filter(s => accept(s.workspaceId)),
    isProjectEnabled: (workspaceId: string) => workspaceId === '/on', isMidTurn: () => false,
  };
  const transcriptRequests = () => syncSessionsToIndex.mock.calls.filter(([, options]) => options?.syncMessages);

  const first = createTranscriptBackfill(storage, path => path);
  await reconcileSessionIndex({ ...base, serverIndex: index(serverRow({ transcriptSyncDisabled: true, lastMessageAt: 9000 })), backfill: first });
  expect(transcriptRequests()).toHaveLength(1);
  expect(transcriptRequests()[0][1].messageSyncRequests).toEqual([{ sessionId: 's', sinceTimestamp: 0 }]);
  // The index row went out, the upload did not.
  transcriptRequests()[0][1].onTranscriptSynced?.('s', { published: false, reason: 'socket closed before the write finished', retryable: true });

  // Restart. The server row no longer says anything is missing.
  syncSessionsToIndex.mockClear();
  const restarted = createTranscriptBackfill(storage, path => path);
  await reconcileSessionIndex({ ...base, serverIndex: index(serverRow({})), backfill: restarted });
  expect(transcriptRequests()).toHaveLength(1);
  expect(transcriptRequests()[0][1].messageSyncRequests).toEqual([{ sessionId: 's', sinceTimestamp: 0 }]);
  // The session keeps its mark until the history is delivered...
  expect(restarted.isWithheld('/on', 's')).toBe(true);
  transcriptRequests()[0][1].onTranscriptSynced?.('s', { published: true });
  // ...then the mark is cleared with an index-only republish, and nothing more is owed.
  expect(restarted.isWithheld('/on', 's')).toBe(false);
  expect(syncSessionsToIndex).toHaveBeenLastCalledWith([session], { syncMessages: false, markOnly: true });
  syncSessionsToIndex.mockClear();
  await reconcileSessionIndex({ ...base, serverIndex: index(serverRow({})), backfill: createTranscriptBackfill(storage, path => path) });
  expect(syncSessionsToIndex).not.toHaveBeenCalled();
});

describe('owed transcripts against the selector rules and the resend bound', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 40 * DAY;
  const session = (id: string, updatedAt = now - 1000) => ({ id, workspaceId: '/on', provider: 'claude-code', title: id, messageCount: 2, createdAt: updatedAt - 1000, updatedAt });
  const serverRow = (local: ReturnType<typeof session>) => ({ ...local, sessionId: local.id, projectId: '/on', lastMessageAt: local.updatedAt });
  function persistentBackfill() {
    let persisted: unknown;
    const storage = { read: () => persisted, write: (state: unknown) => { persisted = structuredClone(state); } };
    return { backfill: createTranscriptBackfill(storage, path => path), restart: () => createTranscriptBackfill(storage, path => path) };
  }
  type Options = { messageSyncRequests?: Array<{ sessionId: string; sinceTimestamp: number }>; onTranscriptSynced?: (id: string, outcome: { published: boolean; retryable?: boolean }) => void };
  const run = async (backfill: ReturnType<typeof createTranscriptBackfill>, local: Array<ReturnType<typeof session>>, deletedSessionIds: string[] = []) => {
    const syncSessionsToIndex = vi.fn();
    await reconcileSessionIndex({
      syncSessionsToIndex, getMessagesForSync: vi.fn(), now, backfill,
      serverIndex: { complete: true, projects: [], deletedSessionIds, sessions: local.filter(s => !deletedSessionIds.includes(s.id)).map(serverRow) },
      loadLocalSessions: async () => local,
      // Every session is mid-turn and already on the server: only owed work can request a transcript.
      isProjectEnabled: () => true, isMidTurn: () => true,
    });
    const call = syncSessionsToIndex.mock.calls.find(([, options]) => (options as Options)?.messageSyncRequests);
    return call ? call[1] as Options : undefined;
  };

  it('overflow owes every local session in the transcript window from zero, cleared only when that pass delivered all of them', async () => {
    const { backfill, restart } = persistentBackfill();
    backfill.resendFromStart(Array.from({ length: 501 }, (_, i) => `dropped-${i}`));
    expect(backfill.resendAllGeneration()).toBe(1);
    const local = [session('a'), session('b'), session('c'), session('old', now - 8 * DAY)];

    const first = await run(backfill, local);
    expect(first?.messageSyncRequests).toEqual(expect.arrayContaining([
      { sessionId: 'a', sinceTimestamp: 0 }, { sessionId: 'b', sinceTimestamp: 0 }, { sessionId: 'c', sinceTimestamp: 0 },
    ]));
    expect(first?.messageSyncRequests?.some(request => request.sessionId === 'old')).toBe(false);
    first!.onTranscriptSynced!('a', { published: true });
    first!.onTranscriptSynced!('b', { published: false, retryable: true });
    first!.onTranscriptSynced!('c', { published: true });
    // One retryable failure: the obligation stands, across a restart.
    expect(restart().resendAllGeneration()).toBe(1);

    const second = await run(restart(), local);
    for (const id of ['a', 'b', 'c']) second!.onTranscriptSynced!(id, { published: true });
    expect(restart().resendAllGeneration()).toBe(0);
  });

  it('M4: debt recorded while the local load runs survives the pass, and the pass acknowledges only what its snapshot owed', async () => {
    const { backfill } = persistentBackfill();
    backfill.resendFromStart(['x']);
    const local = [session('x')];
    const syncSessionsToIndex = vi.fn();
    await reconcileSessionIndex({
      syncSessionsToIndex, getMessagesForSync: vi.fn(), now, backfill,
      serverIndex: { complete: true, projects: [], deletedSessionIds: [], sessions: local.map(serverRow) },
      loadLocalSessions: async () => {
        // During the load: a new session (absent from this snapshot) and another drop for x.
        backfill.resendFromStart(['created-during-load']);
        backfill.resendFromStart(['x']);
        return local;
      },
      isProjectEnabled: () => true, isMidTurn: () => true,
    });
    expect(backfill.pendingSessions().has('created-during-load')).toBe(true);
    const options = syncSessionsToIndex.mock.calls.find(([, o]) => (o as Options)?.messageSyncRequests)![1] as Options;
    options.onTranscriptSynced!('x', { published: true });
    // x's later drop was not covered by what this pass loaded: it stays owed.
    expect(backfill.pendingSessions().has('x')).toBe(true);
  });

  it('M4: a resend-all generation bumped while the local load runs is not cleared by the older pass', async () => {
    const { backfill, restart } = persistentBackfill();
    backfill.resendFromStart(Array.from({ length: 501 }, (_, i) => `dropped-${i}`));
    expect(backfill.resendAllGeneration()).toBe(1);
    const local = [session('a')];
    const syncSessionsToIndex = vi.fn();
    await reconcileSessionIndex({
      syncSessionsToIndex, getMessagesForSync: vi.fn(), now, backfill,
      serverIndex: { complete: true, projects: [], deletedSessionIds: [], sessions: local.map(serverRow) },
      loadLocalSessions: async () => { backfill.resendFromStart(['new-session']); return local; },
      isProjectEnabled: () => true, isMidTurn: () => true,
    });
    expect(backfill.resendAllGeneration()).toBe(2);
    const options = syncSessionsToIndex.mock.calls.find(([, o]) => (o as Options)?.messageSyncRequests)![1] as Options;
    options.onTranscriptSynced!('a', { published: true });
    expect(restart().resendAllGeneration()).toBe(2);
  });

  it('a session deleted on the server stays deleted, and its debt is dropped; one outside index retention is not requested', async () => {
    const { backfill } = persistentBackfill();
    backfill.resendFromStart(['deleted', 'expired', 'kept']);
    const options = await run(backfill, [session('deleted'), session('expired', now - 31 * DAY), session('kept')], ['deleted']);
    expect(options?.messageSyncRequests).toEqual([{ sessionId: 'kept', sinceTimestamp: 0 }]);
    expect(backfill.pendingSessions().has('deleted')).toBe(false);
    expect(backfill.pendingSessions().has('kept')).toBe(true);
  });
});

describe('re-including a project with many marked sessions (NIM-7951 S2)', () => {
  it('clears the marks inside the write budget with mark-only patches after settlement, and the reruns finish the rest', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 40 * DAY });
    vi.stubGlobal('WebSocket', FakeWebSocket);
    FakeWebSocket.instances = [];
    const enabled = new Set<string>();
    let persisted: unknown;
    const backfill = createTranscriptBackfill({ read: () => persisted, write: state => { persisted = structuredClone(state); } }, path => path);
    const isTranscriptSyncDisabled = (projectId: string, sessionId: string) => !enabled.has(projectId) || backfill.isWithheld(projectId, sessionId);
    // Ten days old: inside the 30-day index window, outside the 7-day transcript window, so each settles at once.
    const rows = Array.from({ length: 903 }, (_, i) => baseSession({ id: `s${i}`, workspaceId: '/p', updatedAt: 30 * DAY, createdAt: 30 * DAY }));
    const ids = rows.map(row => row.id);
    const first = await createConnectedProvider({ isTranscriptSyncDisabled });
    const server = createIndexServer(first.encryptionKey);
    server.attach(first.indexSocket);
    // Listed and marked by an earlier connection while the project was excluded.
    for (const row of rows) await first.provider.syncSessionsToIndex!([row] as never);
    expect((await Promise.all(ids.map(id => server.markOf(id)))).every(mark => mark === true)).toBe(true);
    first.provider.disconnectAll();

    // Re-included, on a fresh socket.
    backfill.holdProjects(['/p']);
    enabled.add('/p');
    FakeWebSocket.instances = [];
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled, encryptionKey: first.encryptionKey });
    server.attach(indexSocket);
    const inflight = new Set<Promise<unknown>>();
    const syncSessionsToIndex: NonNullable<typeof provider.syncSessionsToIndex> = (sessions, options) => {
      const publishing = provider.syncSessionsToIndex!(sessions, options) as Promise<IndexPublishOutcome>;
      inflight.add(publishing);
      void publishing.finally(() => inflight.delete(publishing));
      return publishing;
    };
    const pass = async () => {
      rerun.notes = [];
      await reconcileSessionIndex({ syncSessionsToIndex, serverIndex: await provider.fetchIndex!(), loadLocalSessions: async () => rows,
        getMessagesForSync: vi.fn(), isProjectEnabled: path => enabled.has(path), isMidTurn: () => false, backfill, now: Date.now() });
      while (inflight.size) await Promise.all([...inflight]);
      await vi.advanceTimersByTimeAsync(0);
      return rerun.notes.map(outcome => outcome?.markRepair).filter(Boolean) as Array<NonNullable<IndexPublishOutcome['markRepair']>>;
    };
    const unmarked = async () => (await Promise.all(ids.map(id => server.markOf(id)))).filter(mark => mark !== true).length;
    try {
      const start = Date.now();
      const earlier = server.counted.length;
      const repairs = await pass();
      const inMinute = server.counted.slice(earlier).filter(write => write.at - start < 60_000);
      // Counted mark work in the minute: the pass's one batch plus the 300 mark changes the cap admits.
      expect(inMinute.filter(write => write.type === 'indexClientMetadataPatch')).toHaveLength(300);
      expect(inMinute.length).toBeLessThanOrEqual(301);
      expect(server.refused).toEqual([]);
      expect(await unmarked()).toBe(300);
      await provider.pushChange('s0', { type: 'metadata_updated', metadata: { draftInput: 'typed by the user', draftUpdatedAt: Date.now() } as never });
      await vi.advanceTimersByTimeAsync(0);
      expect(server.refused).toEqual([]);
      expect(await server.blobOf('s0')).toMatchObject({ draftInput: 'typed by the user' });

      // The reruns the host schedules at the reported time finish the remainder, inside the budget.
      let retryAt = Math.max(...repairs.map(repair => repair.retryAt));
      for (let round = 0; round < 4 && await unmarked() < ids.length; round++) {
        await vi.advanceTimersByTimeAsync(Math.max(0, retryAt - Date.now()));
        const next = await pass();
        retryAt = Math.max(0, ...next.map(repair => repair.retryAt));
      }
      expect(await unmarked()).toBe(ids.length);
      expect(server.refused).toEqual([]);
      expect(backfill.pendingSessions().size).toBe(0);
    } finally {
      provider.disconnectAll();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }, 30_000);
});
