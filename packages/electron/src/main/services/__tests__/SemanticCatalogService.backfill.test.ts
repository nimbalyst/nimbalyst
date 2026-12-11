// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { host, docServices, settings, watermarkWrites, sessionsRepo, messagesRepo, engine } = vi.hoisted(() => {
  const engineState = {
    bySourceClass: {} as Record<string, number>,
    ingested: [] as Array<{ id: string }>,
  };
  return {
    engine: engineState,
    settings: new Map<string, unknown>(),
    watermarkWrites: { count: 0 },
    docServices: new Map<string, unknown>(),
    sessionsRepo: { list: vi.fn() },
    messagesRepo: { list: vi.fn() },
    host: {
      list: vi.fn(() => []),
      getState: vi.fn(() => ({ status: 'running' })),
      onStateChanged: vi.fn(),
      request: vi.fn(async (req: { method: string; params?: { records?: Array<{ id: string }> } }) => {
        if (req.method === 'status') {
          return { ready: true, chunks: 1, indexing: false, bySourceClass: engineState.bySourceClass };
        }
        if (req.method === 'ingestRecords') {
          engineState.ingested.push(...(req.params?.records ?? []));
          return { ingested: req.params?.records?.length ?? 0 };
        }
        return {};
      }),
    },
  };
});

vi.mock('../../extensions/PrivilegedExtensionHost', () => ({
  getPrivilegedExtensionHost: () => host,
}));
vi.mock('../../window/WindowManager', () => ({ documentServices: docServices }));
vi.mock('../../utils/store', () => ({
  getAppSetting: (key: string) => settings.get(key),
  setAppSetting: (key: string, value: unknown) => {
    if (key === 'memoryCatalogBackfill') watermarkWrites.count++;
    settings.set(key, value);
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: sessionsRepo,
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: messagesRepo,
}));

import { SemanticCatalogService } from '../SemanticCatalogService';

const WORKSPACE = '/workspace/project';
const OLD = Date.now() - 10 * 60_000;

let trackers: Array<{ id: string; title: string; type: string; updated?: string }>;
let sessions: Array<{ id: string; title: string; updatedAt: number; isArchived?: boolean }>;

/** One app launch: a fresh service sees the memory module come up and backfills. */
async function launch(): Promise<void> {
  const writesBefore = watermarkWrites.count;
  const service = new SemanticCatalogService();
  service.start();
  const listener = host.onStateChanged.mock.calls.at(-1)![0];
  listener({
    extensionId: 'com.nimbalyst.memory',
    moduleId: 'memory-engine',
    workspacePath: WORKSPACE,
    state: { status: 'running' },
  });
  // Both classes record a watermark when their pass completes.
  await vi.waitFor(() => {
    expect(watermarkWrites.count - writesBefore).toBe(2);
    const after = settings.get('memoryCatalogBackfill') as Record<string, { trackers?: number; sessions?: number }> | undefined;
    expect(after?.[WORKSPACE]?.trackers).toBeTypeOf('number');
    expect(after?.[WORKSPACE]?.sessions).toBeTypeOf('number');
  });
  // The index now holds what was ingested.
  engine.bySourceClass = { trackers: 10, sessions: 10 };
}

describe('SemanticCatalogService backfill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.clear();
    watermarkWrites.count = 0;
    settings.set('memoryIndexSessions', true);
    engine.bySourceClass = {};
    engine.ingested = [];
    trackers = [
      { id: 't1', title: 'One', type: 'bug', updated: new Date(OLD).toISOString() },
      { id: 't2', title: 'Two', type: 'task', updated: new Date(OLD).toISOString() },
    ];
    sessions = [
      { id: 's1', title: 'First', updatedAt: OLD },
      { id: 's2', title: 'Second', updatedAt: OLD },
    ];
    docServices.set(WORKSPACE, {
      watchTrackerItems: () => () => undefined,
      listTrackerItems: async () => trackers,
    });
    sessionsRepo.list.mockImplementation(async () => sessions);
    messagesRepo.list.mockImplementation(async () => [{ direction: 'input', content: 'hello' }]);
  });

  it('a relaunch with nothing changed reads no session messages and ingests nothing', async () => {
    await launch();
    expect(messagesRepo.list).toHaveBeenCalledTimes(2);
    expect(engine.ingested.map((r) => r.id).sort()).toEqual(['session:s1', 'session:s2', 'tracker:t1', 'tracker:t2']);

    messagesRepo.list.mockClear();
    engine.ingested = [];
    await launch();

    expect(messagesRepo.list).not.toHaveBeenCalled();
    expect(engine.ingested).toEqual([]);
  });

  it('a relaunch re-sends only the items changed since the last backfill', async () => {
    await launch();
    messagesRepo.list.mockClear();
    engine.ingested = [];

    trackers[1] = { ...trackers[1], updated: new Date(Date.now() + 60_000).toISOString() };
    sessions[0] = { ...sessions[0], updatedAt: Date.now() + 60_000 };
    await launch();

    expect(messagesRepo.list).toHaveBeenCalledTimes(1);
    expect(messagesRepo.list.mock.calls[0][0]).toBe('s1');
    expect(engine.ingested.map((r) => r.id).sort()).toEqual(['session:s1', 'tracker:t2']);
  });

  it('a reset index gets a full backfill even with a recorded watermark', async () => {
    await launch();
    messagesRepo.list.mockClear();
    engine.ingested = [];

    // The engine wiped its store (embedder change, format bump, manual rebuild).
    engine.bySourceClass = {};
    await launch();

    expect(messagesRepo.list).toHaveBeenCalledTimes(2);
    expect(engine.ingested.map((r) => r.id).sort()).toEqual(['session:s1', 'session:s2', 'tracker:t1', 'tracker:t2']);
  });
});
