// @vitest-environment node
import { EventEmitter } from 'node:events';
import { TranscriptRuntime } from '@nimbalyst/runtime/ai/server/transcript/TranscriptRuntime';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import { beforeAll, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ handlers: new Map<string, Function>(), create: vi.fn(), get: vi.fn(), updateMetadata: vi.fn(), recordUsage: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', on: vi.fn(), getName: () => 'x', getVersion: () => '1' }, ipcMain: { handle: vi.fn(), on: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (k: string, f: Function) => h.handlers.set(k, f), safeOn: (k: string, f: Function) => h.handlers.set(k, f), removeHandler: vi.fn() }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { list: vi.fn(async () => [{ id: 'root' }]), create: h.create, get: h.get, updateMetadata: h.updateMetadata } }));

// Nothing asserted below depends on these modules; only analytics is called (after
// the row is written). Loaded for real, they put about 1,600 modules behind the
// import (26 s on a quiet machine), and under the full suite's load the import
// outran its hook timeout.
// Main-process services; the first two reach WindowManager and most of main.
vi.mock('../sessionPromptResponseHandler', () => ({ registerSessionPromptResponseHandler: vi.fn() }));
vi.mock('../../services/ai/remoteSessions', () => ({ remoteSessions: { get: vi.fn(), list: (_workspace: string, rows: unknown[]) => rows } }));
vi.mock('../../services/PGLiteSessionStore', () => ({ providerSessionAliases: vi.fn(), resolveProviderSessionId: vi.fn(), getSessionMessagesForSyncBatch: vi.fn() }));
vi.mock('../../services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ nextSessionOrdinal: () => 1, sendEvent: vi.fn() }) } }));
vi.mock('../../services/FeatureUsageService', () => ({ FEATURES: { SESSION_CREATED: 'session_created' }, FeatureUsageService: { getInstance: () => ({ recordUsage: h.recordUsage }) } }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('../../utils/workspaceUncommittedFiles', () => ({ getWorkspaceUncommittedFiles: vi.fn() }));
// The provider barrel loads every provider; the real SessionManager is light and stays.
vi.mock('@nimbalyst/runtime/ai/server', async () => ({ SessionManager: (await import('@nimbalyst/runtime/ai/server/SessionManager')).SessionManager, ProviderFactory: {} }));
vi.mock('@nimbalyst/runtime/ai/server/transcript', () => ({ TranscriptProjector: {} }));
// SessionHandlers takes its repositories from the `@nimbalyst/runtime` barrel, which
// also re-exports the editor and transcript UI. The barrel itself may not be mocked,
// so its heaviest UI sub-modules are; no main-process file imports them directly.
vi.mock('@nimbalyst/runtime/editor', () => ({}));
vi.mock('@nimbalyst/runtime/editors', () => ({}));
vi.mock('@nimbalyst/runtime/ui/AgentTranscript', () => ({}));
vi.mock('@nimbalyst/runtime/extensions', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/TrackerPlugin', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/TrackerLinkPlugin', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/FrontmatterPlugin', () => ({}));
vi.mock('@nimbalyst/runtime/plugins/DocumentLinkPlugin', () => ({}));

import { getWorkspaceUncommittedFiles } from '../../utils/workspaceUncommittedFiles';
import { registerSessionHandlers } from '../SessionHandlers';

// The import runs at collection, outside any timeout; registration takes milliseconds.
beforeAll(() => registerSessionHandlers());

it.each(['destroyed', 'render-process-gone', 'did-navigate', 'explicit release'])('releases only that window’s transcript holds on %s', async event => {
  const update = h.handlers.get('transcript:set-held');
  expect(update).toBeTypeOf('function');
  const runtime = new TranscriptRuntime({ getMessages: async () => [] }, { cacheCap: 1 });
  TranscriptMigrationRepository.setService(runtime);
  const first = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const second = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  try {
    update!({ sender: first }, '/ws', 'a', true);
    update!({ sender: first }, '/ws', 'a', true);
    update!({ sender: first }, '/ws', 'b', true);
    update!({ sender: second }, '/ws', 'b', true);
    await runtime.getCanonicalEvents('a', 'claude-code');
    await runtime.getCanonicalEvents('b', 'claude-code');
    expect(await runtime.needsTransformation('a')).toBe(false);
    expect(await runtime.needsTransformation('b')).toBe(false);
    first.emit('did-navigate-in-page');
    expect(await runtime.needsTransformation('a')).toBe(false);
    if (event === 'explicit release') {
      update!({ sender: first }, '/ws', 'a', false);
      update!({ sender: first }, '/ws', 'b', false);
    } else {
      first.emit(event);
    }
    expect(await runtime.needsTransformation('a')).toBe(true);
    await runtime.getCanonicalEvents('c', 'claude-code');
    expect(await runtime.needsTransformation('b')).toBe(false);
    update!({ sender: second }, '/ws', 'b', false);
    await runtime.getCanonicalEvents('c', 'claude-code');
    expect(await runtime.needsTransformation('b')).toBe(true);
    if (event === 'did-navigate') {
      update!({ sender: first }, '/ws', 'c', true);
      await runtime.getCanonicalEvents('d', 'claude-code');
      expect(await runtime.needsTransformation('c')).toBe(false);
      first.emit('did-navigate');
      await runtime.getCanonicalEvents('d', 'claude-code');
      expect(await runtime.needsTransformation('c')).toBe(true);
    }
  } finally {
    first.emit('destroyed');
    second.emit('destroyed');
    TranscriptMigrationRepository.clearService();
  }
});

it('serves navigation lists while a count-bearing request for the same workspace waits on Git', async () => {
  let release!: (files: Set<string>) => void;
  vi.mocked(getWorkspaceUncommittedFiles).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const list = h.handlers.get('sessions:list')!;
  const counted = list({}, '/project');
  await vi.waitFor(() => expect(getWorkspaceUncommittedFiles).toHaveBeenCalledTimes(1));
  try {
    const options = { includeUncommittedCounts: false };
    expect(await list({}, '/project', options)).toMatchObject({ success: true, sessions: [{ id: 'root' }] });
    expect(await h.handlers.get('sessions:list-children')!({}, 'root', '/project', options))
      .toMatchObject({ success: true, children: [] });
    expect(getWorkspaceUncommittedFiles).toHaveBeenCalledTimes(1);
  } finally {
    release(new Set());
  }
  expect(await counted).toMatchObject({ success: true });
});

it('creates a workstream container row and never lets the renderer type any other session', async () => {
  const create = (session: Record<string, unknown>) =>
    h.handlers.get('sessions:create')!({}, { session: { provider: 'claude-code', ...session }, workspaceId: '/p' });
  await create({ id: 'ws', sessionType: 'workstream', metadata: { userWorkstream: true } });
  await create({ id: 'other', sessionType: 'blitz' });
  expect(h.create.mock.calls[0][0]).toMatchObject({ id: 'ws', sessionType: 'workstream', metadata: { userWorkstream: true } });
  expect(h.create.mock.calls[1][0].sessionType).toBeUndefined();
});

it('counts a created session toward the usage total that tips read, but not a workstream container', async () => {
  // Tips gate on this count. It used to be recorded only by the retired
  // `ai:createSession` path, so it stayed near zero and those tips never showed.
  h.recordUsage.mockClear();
  const create = (session: Record<string, unknown>) =>
    h.handlers.get('sessions:create')!({}, { session: { provider: 'claude-code', ...session }, workspaceId: '/p' });
  await create({ id: 'counted' });
  await create({ id: 'container', sessionType: 'workstream', metadata: { userWorkstream: true } });
  expect(h.recordUsage.mock.calls).toEqual([['session_created']]);

  // A session added under another one is a session too.
  h.get.mockImplementation(async (id: string) => (id === 'counted' ? { id, workspacePath: '/p', provider: 'claude-code' } : null));
  expect(await h.handlers.get('sessions:create-child')!({}, { parentSessionId: 'counted', workspacePath: '/p' }))
    .toMatchObject({ success: true });
  expect(h.recordUsage).toHaveBeenCalledTimes(2);
});

it('moves a session without naming its new parent as manager; only an undo restores a manager', async () => {
  const rows: Record<string, any> = {
    s: { id: 's', workspacePath: '/p', parentSessionId: null, createdBySessionId: 'spawner' },
    ws: { id: 'ws', workspacePath: '/p', sessionType: 'workstream' },
    spawner: { id: 'spawner', workspacePath: '/p' },
  };
  h.get.mockImplementation(async (id: string) => rows[id] ?? null);
  const setParent = h.handlers.get('sessions:set-parent')!;
  expect(await setParent({}, { sessionId: 's', newParentId: 'ws', workspacePath: '/p' })).toMatchObject({ success: true });
  // Absent, so the store keeps or drops the existing manager by the move rule.
  expect(h.updateMetadata.mock.calls[0][1]).not.toHaveProperty('createdBySessionId');
  expect(h.updateMetadata.mock.calls[0][1]).toMatchObject({ parentSessionId: 'ws' });
  await setParent({}, { sessionId: 's', newParentId: null, workspacePath: '/p', restoreManagerId: 'spawner' });
  expect(h.updateMetadata.mock.calls[1][1]).toMatchObject({ parentSessionId: null, createdBySessionId: 'spawner' });
});
