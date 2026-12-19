// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'fs/promises';
import { appendFileSync, existsSync, readdirSync } from 'fs';

// Pass-through spies on the fs calls the service, its local-copy probe and the
// inline manifest hasher and scan make (`fs/promises` and `node:fs/promises`
// share them), so a test can fail one path the way Node fails it. Every other
// path, and every test that injects nothing, gets the real call.
const fsMock = vi.hoisted(() => {
  const names = ['stat', 'lstat', 'access', 'readFile', 'readdir', 'opendir', 'writeFile', 'mkdir', 'utimes'] as const;
  const state = {
    names,
    real: {} as Record<(typeof names)[number], (...args: any[]) => any>,
    spies: {} as Record<(typeof names)[number], import('vitest').Mock>,
    module: null as Record<string, unknown> | null,
  };
  return {
    ...state,
    async build(importOriginal: () => Promise<Record<string, unknown>>) {
      if (state.module) return state.module;
      const real = await importOriginal();
      for (const name of names) {
        state.real[name] = real[name] as (...args: any[]) => any;
        state.spies[name] = vi.fn(state.real[name]);
      }
      state.module = { ...real, ...state.spies, default: { ...(real.default as object), ...state.spies } };
      return state.module;
    },
  };
});
vi.mock('fs/promises', (importOriginal) => fsMock.build(importOriginal as () => Promise<Record<string, unknown>>));
vi.mock('node:fs/promises', (importOriginal) => fsMock.build(importOriginal as () => Promise<Record<string, unknown>>));

// SyncManager pulls in heavy main-process wiring; stub the only function the
// service touches at import/runtime so the unit can construct in isolation.
vi.mock('../SyncManager', () => ({
  getPersonalDocSyncConfig: () => null,
}));

// In-memory stand-in for the durable baseline table (project_file_sync_baseline),
// shared by the mocked `database` below. Cleared per-test where it matters.
const dbBaselineStore = vi.hoisted(() => new Map<string, {
  project_id: string; sync_id: string; content_hash: string; last_synced_mtime: number;
  disk_hash?: string; disk_size?: number; disk_mtime?: number;
}>());

// Every path handed to the manifest hasher, so a test can count rehashes. The
// real inline hasher still does the work.
const hashedPaths = vi.hoisted(() => [] as string[]);
vi.mock('../ProjectManifestHasher', async (importOriginal) => {
  const real = await importOriginal<typeof import('../ProjectManifestHasher')>();
  const { scanProjectSyncCandidatesInline } = await import('../sync/projectSyncScan');
  return {
    ...real,
    scanProjectSyncCandidates: scanProjectSyncCandidatesInline,
    hashProjectFiles: vi.fn(async (files: string[]) => {
      hashedPaths.push(...files);
      return real.__hashInlineForTests(files);
    }),
  };
});

vi.mock('../../database/PGLiteDatabaseWorker', () => ({
  database: {
    query: vi.fn(async (sql: string, params: any[] = []) => {
      const s = sql.trim();
      if (s.startsWith('INSERT INTO project_file_sync_baseline') && s.includes('disk_hash')) {
        // Stamp upsert: 8 params per row; only the stamp columns move on conflict.
        for (let i = 0; i < params.length; i += 8) {
          const [project_id, sync_id, content_hash, last_synced_mtime, , disk_hash, disk_size, disk_mtime] = params.slice(i, i + 8);
          const key = `${project_id}|${sync_id}`;
          const prev = dbBaselineStore.get(key) ?? { project_id, sync_id, content_hash, last_synced_mtime };
          dbBaselineStore.set(key, { ...prev, disk_hash, disk_size, disk_mtime });
        }
        return { rows: [] };
      }
      if (s.startsWith('INSERT INTO project_file_sync_baseline')) {
        const [project_id, sync_id, content_hash, last_synced_mtime] = params;
        const prev = dbBaselineStore.get(`${project_id}|${sync_id}`);
        dbBaselineStore.set(`${project_id}|${sync_id}`, { ...prev, project_id, sync_id, content_hash, last_synced_mtime });
        return { rows: [] };
      }
      if (s.startsWith('SELECT') && s.includes('project_file_sync_baseline')) {
        const [project_id] = params;
        return { rows: [...dbBaselineStore.values()].filter((r) => r.project_id === project_id) };
      }
      if (s.startsWith('DELETE FROM project_file_sync_baseline')) {
        const [project_id, sync_id] = params;
        dbBaselineStore.delete(`${project_id}|${sync_id}`);
        return { rows: [] };
      }
      return { rows: [] };
    }),
  },
}));

import { ProjectFileSyncService } from '../ProjectFileSyncService';
import { readLocalCopy } from '../projectFileSyncLocalState';
import { dirtyEditorRegistry } from '../DirtyEditorRegistry';
import { logger } from '../../utils/logger';

/** Provider push stubs that report every file stored, like a server ack. */
const ackContent = async (_projectId: string, syncId: string) => ({ stored: [syncId], rejected: [], unconfirmed: [] });
const ackBatch = async (_projectId: string, files: Array<{ syncId: string }>) => ({
  stored: files.map((f) => f.syncId), rejected: [], unconfirmed: [],
});

/** Deterministic syncId derivation -- must match ProjectFileSyncService.syncIdFromPath. */
function syncIdFromPath(relativePath: string): string {
  return createHash('sha256').update(relativePath).digest('hex');
}

describe('ProjectFileSyncService.handleFileSaved', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;
  let pushFileContent: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-test-'));
    service = new ProjectFileSyncService();

    pushFileContent = vi.fn(ackContent);
    // Inject a mock provider so no real WebSocket / encryption is needed.
    (service as any).provider = { pushFileContent };

    // Simulate a project that completed its startup sweep: the file-map cache
    // exists (keyed by encryptedProjectId) and a project state map is present.
    (service as any)._fileMapCache = new Map<string, { fileMap: Map<string, string>; workspacePath: string }>();
    (service as any)._fileMapCache.set('proj-enc', { fileMap: new Map<string, string>(), workspacePath: tmpDir });
    (service as any).projectStates.set('proj-enc', new Map());
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('pushes a newly created markdown file to the server', async () => {
    const fsp = await import('fs/promises');
    const filePath = path.join(tmpDir, 'design', 'new-doc.md');
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '# Hello\n', 'utf-8');

    await service.handleFileSaved(filePath, tmpDir, 'proj-enc');

    expect(pushFileContent).toHaveBeenCalledTimes(1);
  });

  it('registers the newly created file in the project file-map for remote round-trips', async () => {
    const fsp = await import('fs/promises');
    const filePath = path.join(tmpDir, 'design', 'round-trip.md');
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '# Round trip\n', 'utf-8');

    await service.handleFileSaved(filePath, tmpDir, 'proj-enc');

    const relativePath = path.relative(tmpDir, filePath);
    const syncId = syncIdFromPath(relativePath);
    const cache = (service as any)._fileMapCache.get('proj-enc') as { fileMap: Map<string, string> };

    // The new file must be discoverable by syncId so a later remote delete /
    // update from mobile can be applied to the correct local path.
    expect(cache.fileMap.get(syncId)).toBe(filePath);
  });

  it('does not push a save whose content equals the baseline, and stamps the new mtime', async () => {
    const fsp = await import('fs/promises');
    const filePath = path.join(tmpDir, 'same.md');
    const syncId = syncIdFromPath('same.md');
    await writeFile(filePath, '# Same\n', 'utf-8');
    (service as any).projectStates.get('proj-enc').set(syncId, { syncId, contentHash: sha256('# Same\n'), lastSyncedMtime: 1 });

    // A whole second: utimes takes fractional seconds, and reading a
    // millisecond time back can land 1 ms low, so the stamp check flaked.
    const touched = new Date(Math.floor((Date.now() + 5_000) / 1000) * 1000);
    await fsp.utimes(filePath, touched, touched);
    await service.handleFileSaved(filePath, tmpDir, 'proj-enc');

    expect(pushFileContent).not.toHaveBeenCalled();
    const stamp = (service as any).diskStamps.get('proj-enc').get(syncId);
    expect(stamp).toEqual({ hash: sha256('# Same\n'), size: 7, mtime: Math.floor(touched.getTime()) });

    // Changed content still pushes.
    await writeFile(filePath, '# Changed\n', 'utf-8');
    await service.handleFileSaved(filePath, tmpDir, 'proj-enc');
    expect(pushFileContent).toHaveBeenCalledTimes(1);
  });
});

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * NIM-853 regression: the personal docs sync (System A) must never overwrite a
 * newer local file with an older server snapshot. The reported data loss came
 * from a stale reconnect manifest causing the server to push its older copy
 * back in `updatedFiles`, which `writeRemoteFileToDisk` then applied blindly.
 */
describe('ProjectFileSyncService remote-write conflict guard', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;
  let pushFileBatch: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-guard-'));
    service = new ProjectFileSyncService();

    pushFileBatch = vi.fn(ackBatch);
    (service as any).provider = {
      pushFileContent: vi.fn(ackContent),
      pushFileBatch,
    };
    (service as any)._fileMapCache = new Map<string, { fileMap: Map<string, string>; workspacePath: string }>();
    (service as any)._fileMapCache.set('proj-enc', { fileMap: new Map<string, string>(), workspacePath: tmpDir });
    (service as any).projectStates.set('proj-enc', new Map());
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Seed the on-disk file + baseline + file-map for a synced file. */
  async function seedSyncedFile(relPath: string, baselineContent: string, baselineMtime: number) {
    const fsp = await import('fs/promises');
    const filePath = path.join(tmpDir, relPath);
    const syncId = syncIdFromPath(relPath);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, baselineContent, 'utf-8');
    await fsp.utimes(filePath, new Date(baselineMtime), new Date(baselineMtime));
    (service as any).projectStates.get('proj-enc').set(syncId, {
      syncId,
      contentHash: sha256(baselineContent),
      lastSyncedMtime: baselineMtime,
    });
    (service as any)._fileMapCache.get('proj-enc').fileMap.set(syncId, filePath);
    return { filePath, syncId };
  }

  it('does not overwrite a newer local file with an older remote snapshot', async () => {
    const fsp = await import('fs/promises');
    const relPath = path.join('planning', 'big.md');
    const oldMtime = Date.now() - 60_000;
    const oldContent = '# Old\n' + 'x'.repeat(100);
    const { filePath, syncId } = await seedSyncedFile(relPath, oldContent, oldMtime);

    // Local edits land: much larger + newer on disk than the baseline.
    const newContent = '# New\n' + 'y'.repeat(5000);
    const newMtime = Date.now();
    await writeFile(filePath, newContent, 'utf-8');
    await fsp.utimes(filePath, new Date(newMtime), new Date(newMtime));

    // Server replays its OLD copy (stale-manifest scenario).
    const response = {
      updatedFiles: [{
        syncId,
        relativePath: relPath,
        title: 'big',
        content: oldContent,
        contentHash: sha256(oldContent),
        lastModifiedAt: oldMtime,
        hasYjs: false,
      }],
      newFiles: [],
      deletedSyncIds: [],
      needFromClient: [],
      yjsUpdates: [],
    };

    await (service as any).handleSyncResponse('proj-enc', response);

    const after = await fsp.readFile(filePath, 'utf-8');
    expect(after).toBe(newContent);
  });

  it('sends a delete instead of restoring a file this desktop synced and then deleted (NIM-7587)', async () => {
    const fsp = await import('fs/promises');
    const deleteFile = vi.fn();
    (service as any).provider.deleteFile = deleteFile;
    const remoteFile = (relPath: string, content: string) => ({
      syncId: syncIdFromPath(relPath), relativePath: relPath, title: path.basename(relPath, '.md'),
      content, contentHash: sha256(content), lastModifiedAt: Date.now() - 60_000, hasYjs: false,
    });
    // Synced here, then removed with its folder (no per-file unlink reached sync).
    const deletedRel = path.join('temptests', 'wt', 'README.md');
    const { filePath: deletedPath, syncId: deletedId } = await seedSyncedFile(deletedRel, '# Readme\n', Date.now() - 60_000);
    await rm(path.join(tmpDir, 'temptests'), { recursive: true, force: true });
    // Never synced here: another device's new file still arrives.
    const newRel = path.join('docs', 'from-phone.md');
    // Synced here, deleted, then edited on another device: the edit wins.
    const editedRel = path.join('docs', 'edited-elsewhere.md');
    const { filePath: editedPath } = await seedSyncedFile(editedRel, 'before\n', Date.now() - 60_000);
    await rm(editedPath);

    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [],
      newFiles: [remoteFile(deletedRel, '# Readme\n'), remoteFile(newRel, 'hello\n'), remoteFile(editedRel, 'after\n')],
      deletedSyncIds: [], needFromClient: [], yjsUpdates: [],
    });

    await expect(fsp.access(deletedPath)).rejects.toThrow();
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(deleteFile).toHaveBeenCalledWith('proj-enc', deletedId);
    expect((service as any).projectStates.get('proj-enc').has(deletedId)).toBe(false);
    expect(await fsp.readFile(path.join(tmpDir, newRel), 'utf-8')).toBe('hello\n');
    expect(await fsp.readFile(editedPath, 'utf-8')).toBe('after\n');
  });
});

/**
 * Push acks over the real provider and a fake socket, so the baseline the guard
 * consults is whatever the provider's outcome actually produced. A server that
 * predates `fileContentPushAck` never answers a push; one that acks can still
 * lose an ack with its connection.
 */
describe('ProjectFileSyncService push acks over a live provider', () => {
  class FakeSocket {
    static OPEN = 1;
    static last: FakeSocket;
    readyState = FakeSocket.OPEN;
    sent: any[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { FakeSocket.last = this; }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  // Bounded by time, not loop turns: the encryption behind each send runs on the
  // threadpool, and under a loaded full-suite run 200 turns could pass before the
  // request was sent, leaving `request` undefined.
  const settle = async (done: () => boolean) => {
    const deadline = Date.now() + 4_000;
    while (!done() && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  };
  /** Let already-queued async work run for a fixed number of turns. */
  const drain = async () => {
    for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
  };
  const rel = 'note.md';
  const syncId = syncIdFromPath(rel);
  let tmpDir: string;
  let filePath: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-ack-'));
    filePath = path.join(tmpDir, rel);
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** A synced note at A, connected, with the server's first answer advertising acks or not. */
  async function connected(pushAck: boolean) {
    const fsp = await import('fs/promises');
    const { ProjectSyncProvider } = await import('@nimbalyst/runtime/sync');
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const encrypt = async (text: string) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
      return { encrypted: Buffer.from(data).toString('base64'), iv: Buffer.from(iv).toString('base64') };
    };
    /** The wire entry another device's write of `content` produces. */
    const remoteEntry = async (content: string) => {
      const [c, p, t] = await Promise.all([encrypt(content), encrypt(rel), encrypt('note')]);
      return {
        syncId, encryptedContent: c.encrypted, contentIv: c.iv, contentHash: sha256(content), encryptedPath: p.encrypted,
        pathIv: p.iv, encryptedTitle: t.encrypted, titleIv: t.iv, lastModifiedAt: Date.now() + 60_000, hasYjs: false,
      };
    };
    const provider = new ProjectSyncProvider({
      serverUrl: 'https://sync.test', orgId: 'org', personalMemberId: 'member' as any, encryptionKey: key, getJwt: async () => 'jwt' as any,
    });
    const service = new ProjectFileSyncService();
    (service as any).provider = provider;
    provider.onSyncResponse((projectId, response) => (service as any).handleSyncResponse(projectId, response));
    provider.onFileUpdate((projectId, file) => (service as any).handleRemoteFileUpdate(projectId, file));

    const t0 = Date.now() - 120_000;
    await writeFile(filePath, 'A', 'utf-8');
    await fsp.utimes(filePath, new Date(t0), new Date(t0));
    (service as any).projectStates.set('proj-enc', new Map([[syncId, { syncId, contentHash: sha256('A'), lastSyncedMtime: t0 }]]));
    (service as any)._fileMapCache = new Map([['proj-enc', { fileMap: new Map([[syncId, filePath]]), workspacePath: tmpDir }]]);

    await provider.connect('proj-enc', () => (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: false }));
    const open = async () => {
      const ws = FakeSocket.last;
      ws.onopen!();
      await settle(() => ws.sent.some((m) => m.type === 'projectSyncRequest'));
      return { ws, request: ws.sent.find((m) => m.type === 'projectSyncRequest') };
    };
    const { ws } = await open();
    ws.onmessage!({ data: JSON.stringify({ type: 'projectSyncResponse', ...(pushAck ? { pushAck } : {}), updatedFiles: [], newFiles: [], yjsUpdates: [], needFromClient: [], deletedSyncIds: [] }) });

    /** Save B, then lose the connection before any ack. */
    const saveBAndDrop = async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await writeFile(filePath, 'B', 'utf-8');
      const saved = service.handleFileSaved(filePath, tmpDir, 'proj-enc');
      await settle(() => ws.sent.some((m) => m.type === 'fileContentPush'));
      ws.onclose!();
      await saved;
      await vi.advanceTimersByTimeAsync(30_000); // reconnect backoff
      vi.useRealTimers();
      expect(FakeSocket.last).not.toBe(ws);
      return open();
    };
    const mdContents = async () => Promise.all((await fsp.readdir(tmpDir)).filter((f) => f.endsWith('.md')).sort()
      .map((f) => fsp.readFile(path.join(tmpDir, f), 'utf-8')));
    return { fsp, provider, service, ws, remoteEntry, saveBAndDrop, mdContents };
  }

  const response = (extra: object) => ({ data: JSON.stringify({
    type: 'projectSyncResponse', pushAck: true, updatedFiles: [], newFiles: [], yjsUpdates: [], needFromClient: [], deletedSyncIds: [], ...extra,
  }) });

  it('keeps a later mobile edit after a save the server stored without acking', async () => {
    const { fsp, provider, service, ws, remoteEntry } = await connected(false);

    // Save A -> B. The server stores it and, being old, sends nothing back.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await writeFile(filePath, 'B', 'utf-8');
    const saved = service.handleFileSaved(filePath, tmpDir, 'proj-enc');
    await settle(() => ws.sent.some((m) => m.type === 'fileContentPush'));
    await vi.advanceTimersByTimeAsync(60_000);
    await saved;
    vi.useRealTimers();

    // Mobile then edits the stored B into C.
    ws.sent = [];
    ws.onmessage!({ data: JSON.stringify({ type: 'fileContentBroadcast', ...(await remoteEntry('C')), fromConnectionId: 'mobile' }) });

    await vi.waitFor(async () => expect(await fsp.readFile(filePath, 'utf-8')).toBe('C'));
    expect(ws.sent.filter((m) => m.type === 'fileContentPush')).toEqual([]);
    provider.disconnectAll();
  });

  it('keeps both sides when a lost ack hid a failed store and another device wrote meanwhile', async () => {
    const { fsp, provider, remoteEntry, saveBAndDrop, mdContents } = await connected(true);
    // The server failed to store B; its rejection ack went down with the socket.
    const { ws, request } = await saveBAndDrop();
    expect(request.confirm).toEqual([syncId]);
    // Another device wrote C on top of A while this desktop was away.
    ws.onmessage!(response({
      pushConfirmations: [{ syncId, contentHash: sha256('C') }],
      updatedFiles: [await remoteEntry('C')],
    }));

    await vi.waitFor(async () => expect(await mdContents()).toHaveLength(2));
    expect(await fsp.readFile(filePath, 'utf-8')).toBe('B');
    expect((await mdContents()).sort()).toEqual(['B', 'C']);
    provider.disconnectAll();
  });

  it('confirms a push whose ack was lost from the next sync response, so a later edit applies', async () => {
    const { fsp, provider, remoteEntry, saveBAndDrop, mdContents } = await connected(true);
    const { ws, request } = await saveBAndDrop();
    // The server did store B. It reports the hash it holds for each file the client asks about.
    ws.onmessage!(response({
      pushConfirmations: (request.confirm ?? []).map((id: string) => ({ syncId: id, contentHash: sha256('B') })),
    }));
    await drain();

    ws.onmessage!({ data: JSON.stringify({ type: 'fileContentBroadcast', ...(await remoteEntry('C')), fromConnectionId: 'mobile' }) });
    await vi.waitFor(async () => expect(await fsp.readFile(filePath, 'utf-8')).toBe('C'));
    expect(await mdContents()).toEqual(['C']);
    provider.disconnectAll();
  });
});

/**
 * Layer 1: the manifest must be rebuilt from *current* disk on every (re)connect,
 * not captured once at startup -- otherwise a reconnect re-announces stale state
 * and the server pushes its older copy down (the NIM-853 trigger).
 */
/**
 * syncProject sweeps disk, then the provider asks for a manifest as soon as the
 * socket opens. Walking again right away cost 7 extra walks on a 7-project
 * launch, HomeScanner's second one 15.4s (NIM-7868). The sweep's manifest is
 * handed to that first request unless something on disk moved since.
 */
describe('ProjectFileSyncService.syncProject manifest handoff', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;
  let walks: MockInstance;
  let builder: ((opts: { fullRehash: boolean }) => Promise<Array<{ syncId: string; contentHash: string }>>) | undefined;
  let beforeFirstRequest: () => Promise<void>;
  let firstRequest: Array<{ syncId: string; contentHash: string }> | undefined;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-handoff-'));
    await writeFile(path.join(tmpDir, 'doc.md'), 'v1', 'utf-8');
    service = new ProjectFileSyncService();
    beforeFirstRequest = async () => {};
    firstRequest = undefined;
    (service as any).provider = {
      pushFileContent: vi.fn(ackContent),
      connect: vi.fn(async (_id: string, getManifest: typeof builder) => {
        builder = getManifest;
        await beforeFirstRequest();
        firstRequest = await getManifest!({ fullRehash: false });
      }),
    };
    walks = vi.spyOn(service as any, 'scanSyncFiles');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('the first sync request reuses the startup sweep instead of walking again', async () => {
    await service.syncProject(tmpDir, 'proj-enc');

    expect(walks).toHaveBeenCalledTimes(1);
    expect(firstRequest?.map((f) => f.contentHash)).toEqual([sha256('v1')]);
  });

  it('a save between the sweep and the first request makes it walk current disk', async () => {
    beforeFirstRequest = async () => {
      await writeFile(path.join(tmpDir, 'doc.md'), 'v2-after-sweep', 'utf-8');
      await service.handleFileSaved(path.join(tmpDir, 'doc.md'), tmpDir, 'proj-enc');
    };
    await service.syncProject(tmpDir, 'proj-enc');

    expect(walks).toHaveBeenCalledTimes(2);
    expect(firstRequest?.map((f) => f.contentHash)).toEqual([sha256('v2-after-sweep')]);
  });

  it('reconnects and explicit resyncs still walk disk', async () => {
    await service.syncProject(tmpDir, 'proj-enc');
    await builder!({ fullRehash: false });
    await builder!({ fullRehash: true });

    expect(walks).toHaveBeenCalledTimes(3);
  });
});

describe('ProjectFileSyncService.buildManifest', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-manifest-'));
    service = new ProjectFileSyncService();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('reflects current disk content on rebuild, and does not reseed the baseline', async () => {
    const filePath = path.join(tmpDir, 'doc.md');
    await writeFile(filePath, 'v1', 'utf-8');

    const syncId = syncIdFromPath('doc.md');
    const m1 = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });
    expect(m1.find((f: any) => f.syncId === syncId)?.contentHash).toBe(sha256('v1'));

    // Local edit lands after the initial sweep.
    await writeFile(filePath, 'v2-much-longer-content', 'utf-8');

    // A reconnect rebuild must carry the NEW hash...
    const m2 = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: false });
    expect(m2.find((f: any) => f.syncId === syncId)?.contentHash).toBe(sha256('v2-much-longer-content'));

    // ...but must NOT reseed the baseline (still the last agreed point, v1), so
    // the write-time guard can still tell local has diverged.
    const baseline = (service as any).projectStates.get('proj-enc').get(syncId);
    expect(baseline.contentHash).toBe(sha256('v1'));
  });

  it('includes files under nimbalyst-local/ -- personal sync mirrors local working docs', async () => {
    const fsp = await import('fs/promises');
    const rel = path.join('nimbalyst-local', 'plans', 'x.md');
    const filePath = path.join(tmpDir, rel);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, '# plan\n', 'utf-8');

    const manifest = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });
    const syncId = syncIdFromPath(rel);
    expect(manifest.some((f: any) => f.syncId === syncId)).toBe(true);
  });

  it('leaves out git worktrees wherever they sit, but keeps submodules and a workspace that is itself a worktree', async () => {
    const fsp = await import('fs/promises');
    const put = async (rel: string, content: string) => {
      await fsp.mkdir(path.dirname(path.join(tmpDir, rel)), { recursive: true });
      await writeFile(path.join(tmpDir, rel), content, 'utf-8');
    };
    await put('.git', 'gitdir: /elsewhere/repo/.git/worktrees/this-one\n');
    await put('doc.md', '# root\n');
    await put('.claude/worktrees/agent-1/.git', 'gitdir: /elsewhere/repo/.git/worktrees/agent-1\n');
    await put('.claude/worktrees/agent-1/doc.md', '# copy\n');
    await put('scratch/by-hand/.git', 'gitdir: ../../.git/worktrees/by-hand\n');
    await put('scratch/by-hand/notes.md', '# copy\n');
    await put('vendor/lib/.git', 'gitdir: ../../.git/modules/lib\n');
    await put('vendor/lib/README.md', '# submodule\n');

    const { scanProjectSyncCandidatesInline } = await import('../sync/projectSyncScan');
    const request = { root: tmpDir, extensions: ['.md'], names: [] };
    const fallback = await scanProjectSyncCandidatesInline(request);
    expect(await scanProjectSyncCandidatesInline(request, 'worker')).toEqual(fallback);


    const manifest = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });
    expect(manifest.map((f: any) => f.syncId).sort()).toEqual(
      ['doc.md', path.join('vendor', 'lib', 'README.md')].map(syncIdFromPath).sort(),
    );
  });

  it('leaves out a file whose encrypted form exceeds the server row cap, warning once (NIM-7337)', async () => {
    // 1.6 MB of plaintext is ~2.1 MB once encrypted and base64'd: over the 2 MB DO SQLite cap.
    await writeFile(path.join(tmpDir, 'huge.md'), 'x'.repeat(1_600_000), 'utf-8');
    await writeFile(path.join(tmpDir, 'ok.md'), 'x'.repeat(1_000_000), 'utf-8');
    const warn = vi.spyOn(logger.main, 'warn');

    const m1 = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });
    const m2 = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: false });

    for (const manifest of [m1, m2]) {
      expect(manifest.map((f: any) => f.syncId)).toEqual([syncIdFromPath('ok.md')]);
    }
    expect((service as any).projectStates.get('proj-enc').has(syncIdFromPath('huge.md'))).toBe(false);
    expect(warn.mock.calls.filter(([msg]) => String(msg).includes('huge.md'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('hashes nothing on a rebuild with unchanged files, and rehashes only a file whose mtime or size moved', async () => {
    const fsp = await import('fs/promises');
    const t0 = new Date(Date.now() - 60_000);
    for (const name of ['a.md', 'b.md', 'c.md']) {
      await writeFile(path.join(tmpDir, name), `# ${name}\n`, 'utf-8');
      await fsp.utimes(path.join(tmpDir, name), t0, t0);
    }
    hashedPaths.length = 0;
    const m1 = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });
    expect(hashedPaths).toHaveLength(3);

    hashedPaths.length = 0;
    const m2 = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: false });
    expect(hashedPaths).toEqual([]);
    expect(m2).toEqual(m1);

    // Same size, new mtime: rehashed.
    const t1 = new Date(Date.now() - 30_000);
    await writeFile(path.join(tmpDir, 'a.md'), '# A.md\n', 'utf-8');
    await fsp.utimes(path.join(tmpDir, 'a.md'), t1, t1);
    // Same mtime, new size: rehashed.
    await writeFile(path.join(tmpDir, 'b.md'), '# b.md, longer\n', 'utf-8');
    await fsp.utimes(path.join(tmpDir, 'b.md'), t0, t0);

    hashedPaths.length = 0;
    const m3 = await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: false });
    expect(hashedPaths.map((p) => path.basename(p)).sort()).toEqual(['a.md', 'b.md']);
    expect(m3.find((f: any) => f.syncId === syncIdFromPath('a.md'))?.contentHash).toBe(sha256('# A.md\n'));
    expect(m3.find((f: any) => f.syncId === syncIdFromPath('b.md'))?.contentHash).toBe(sha256('# b.md, longer\n'));

    // An explicit full rehash reads everything again.
    hashedPaths.length = 0;
    await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: false, fullRehash: true });
    expect(hashedPaths).toHaveLength(3);
  });

  it('reuses persisted stamps after a restart', async () => {
    dbBaselineStore.clear();
    const fsp = await import('fs/promises');
    const t0 = new Date(Date.now() - 60_000);
    await writeFile(path.join(tmpDir, 'doc.md'), '# doc\n', 'utf-8');
    await fsp.utimes(path.join(tmpDir, 'doc.md'), t0, t0);
    await (service as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });

    const restarted = new ProjectFileSyncService();
    await (restarted as any).loadBaseline('proj-enc');
    hashedPaths.length = 0;
    const manifest = await (restarted as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });
    expect(hashedPaths).toEqual([]);
    expect(manifest[0].contentHash).toBe(sha256('# doc\n'));
  });
});

/**
 * Layer 3: the baseline is persisted durably, so after a restart the write-time
 * guard can still tell that a file diverged locally even when the remote copy
 * carries a newer mtime (the case Guard 1 alone cannot catch).
 */
describe('ProjectFileSyncService durable baseline', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-durable-'));
    dbBaselineStore.clear();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('persists the baseline and refuses an overwrite of a locally-diverged file after restart', async () => {
    const fsp = await import('fs/promises');
    const rel = path.join('planning', 'durable.md');
    const filePath = path.join(tmpDir, rel);
    const syncId = syncIdFromPath(rel);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });

    // First instance seeds + persists the baseline from disk (initial sweep).
    const baselineContent = '# Base\n' + 'a'.repeat(50);
    const baselineMtime = Date.now() - 120_000;
    await writeFile(filePath, baselineContent, 'utf-8');
    await fsp.utimes(filePath, new Date(baselineMtime), new Date(baselineMtime));

    const first = new ProjectFileSyncService();
    await (first as any).buildManifest(tmpDir, 'proj-enc', { seedBaseline: true });
    expect(dbBaselineStore.has(`proj-enc|${syncId}`)).toBe(true);

    // Local edit lands (content diverges from baseline) with a mtime that is
    // NEWER than baseline but OLDER than the incoming remote -- so the mtime
    // guard alone would let the remote win; only the baseline saves it.
    const localContent = '# Local edit\n' + 'b'.repeat(4000);
    const localMtime = Date.now() - 60_000;
    await writeFile(filePath, localContent, 'utf-8');
    await fsp.utimes(filePath, new Date(localMtime), new Date(localMtime));

    // Restart: a brand-new instance with an empty in-memory cache.
    const second = new ProjectFileSyncService();
    (second as any).provider = {
      pushFileContent: vi.fn(ackContent),
      pushFileBatch: vi.fn(ackBatch),
    };
    (second as any)._fileMapCache = new Map();
    (second as any)._fileMapCache.set('proj-enc', { fileMap: new Map([[syncId, filePath]]), workspacePath: tmpDir });
    await (second as any).loadBaseline('proj-enc');

    // Server replays a different copy with the NEWEST mtime.
    const serverContent = '# Server\n' + 'c'.repeat(2000);
    const response = {
      updatedFiles: [{
        syncId,
        relativePath: rel,
        title: 'durable',
        content: serverContent,
        contentHash: sha256(serverContent),
        lastModifiedAt: Date.now(),
        hasYjs: false,
      }],
      newFiles: [],
      deletedSyncIds: [],
      needFromClient: [],
      yjsUpdates: [],
    };
    await (second as any).handleSyncResponse('proj-enc', response);

    // The locally-diverged content must survive; the durable baseline is what
    // makes Guard 2 fire after the restart.
    const after = await fsp.readFile(filePath, 'utf-8');
    expect(after).toBe(localContent);
  });
});

/**
 * Layer 4: a remote write must not clobber an editor's unsaved buffer. While the
 * path is dirty the write is deferred, and it applies once the editor is clean.
 */
describe('ProjectFileSyncService dirty-editor deferral', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;

  beforeEach(async () => {
    dirtyEditorRegistry.clear();
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-dirty-'));
    service = new ProjectFileSyncService();
    (service as any).provider = {
      pushFileContent: vi.fn(ackContent),
      pushFileBatch: vi.fn(ackBatch),
      disconnectAll: vi.fn(),
    };
    (service as any)._fileMapCache = new Map();
    (service as any)._fileMapCache.set('proj-enc', { fileMap: new Map(), workspacePath: tmpDir });
    (service as any).projectStates.set('proj-enc', new Map());
  });

  afterEach(async () => {
    service.shutdown();
    dirtyEditorRegistry.clear();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('defers a remote write while the editor is dirty, then applies it once clean', async () => {
    const fsp = await import('fs/promises');
    const rel = 'doc.md';
    const filePath = path.join(tmpDir, rel);
    const syncId = syncIdFromPath(rel);

    // A clean, in-sync file: local == baseline, so a genuinely newer remote would
    // normally fast-forward straight to disk.
    const diskContent = '# Disk\n' + 'a'.repeat(20);
    const diskMtime = Date.now() - 60_000;
    await writeFile(filePath, diskContent, 'utf-8');
    await fsp.utimes(filePath, new Date(diskMtime), new Date(diskMtime));
    (service as any).projectStates.get('proj-enc').set(syncId, {
      syncId, contentHash: sha256(diskContent), lastSyncedMtime: diskMtime,
    });
    (service as any)._fileMapCache.get('proj-enc').fileMap.set(syncId, filePath);

    // Editor has unsaved edits for this path.
    dirtyEditorRegistry.setDirty(filePath, true);

    // A legitimately newer remote update arrives.
    const remoteContent = '# Remote\n' + 'b'.repeat(2000);
    const response = {
      updatedFiles: [{
        syncId, relativePath: rel, title: 'doc',
        content: remoteContent, contentHash: sha256(remoteContent),
        lastModifiedAt: Date.now(), hasYjs: false,
      }],
      newFiles: [], deletedSyncIds: [], needFromClient: [], yjsUpdates: [],
    };
    await (service as any).handleSyncResponse('proj-enc', response);

    // Deferred: disk untouched while the editor is dirty.
    expect(await fsp.readFile(filePath, 'utf-8')).toBe(diskContent);

    // Editor saves/closes -> clean -> deferred write flushes and applies. The
    // flush is fire-and-forget I/O, so poll until it lands.
    dirtyEditorRegistry.setDirty(filePath, false);
    const start = Date.now();
    let settled = diskContent;
    while (Date.now() - start < 1000) {
      settled = await fsp.readFile(filePath, 'utf-8');
      if (settled === remoteContent) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(settled).toBe(remoteContent);
  });
});

/**
 * Review follow-ups (NIM-853): three edge cases in handleSyncResponse.
 */
describe('ProjectFileSyncService sync-response edge cases', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;
  let pushFileBatch: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dirtyEditorRegistry.clear();
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-edge-'));
    service = new ProjectFileSyncService();
    pushFileBatch = vi.fn(ackBatch);
    (service as any).provider = {
      pushFileContent: vi.fn(ackContent),
      pushFileBatch,
      disconnectAll: vi.fn(),
    };
    (service as any)._fileMapCache = new Map();
    (service as any)._fileMapCache.set('proj-enc', { fileMap: new Map(), workspacePath: tmpDir });
    (service as any).projectStates.set('proj-enc', new Map());
  });

  afterEach(async () => {
    service.shutdown();
    dirtyEditorRegistry.clear();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('advances the baseline after a needFromClient push so later remote edits are accepted', async () => {
    const fsp = await import('fs/promises');
    const rel = 'doc.md';
    const filePath = path.join(tmpDir, rel);
    const syncId = syncIdFromPath(rel);

    // Local file diverged from an old baseline (the server will request it).
    const localContent = '# Local newer\n' + 'x'.repeat(100);
    const localMtime = Date.now() - 30_000;
    await writeFile(filePath, localContent, 'utf-8');
    await fsp.utimes(filePath, new Date(localMtime), new Date(localMtime));
    (service as any).projectStates.get('proj-enc').set(syncId, {
      syncId, contentHash: sha256('# Old baseline\n'), lastSyncedMtime: Date.now() - 90_000,
    });
    (service as any)._fileMapCache.get('proj-enc').fileMap.set(syncId, filePath);

    // Server asks for our copy.
    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [], newFiles: [], deletedSyncIds: [], needFromClient: [syncId], yjsUpdates: [],
    });
    expect(pushFileBatch).toHaveBeenCalledTimes(1);

    // Baseline must now equal what we pushed (current local content).
    const baseline = (service as any).projectStates.get('proj-enc').get(syncId);
    expect(baseline.contentHash).toBe(sha256(localContent));

    // A genuinely newer remote edit must now fast-forward, not be rejected.
    const remoteContent = '# Mobile edit\n' + 'y'.repeat(200);
    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [{
        syncId, relativePath: rel, title: 'doc',
        content: remoteContent, contentHash: sha256(remoteContent),
        lastModifiedAt: Date.now(), hasYjs: false,
      }],
      newFiles: [], deletedSyncIds: [], needFromClient: [], yjsUpdates: [],
    });
    expect(await fsp.readFile(filePath, 'utf-8')).toBe(remoteContent);
  });

  it('advances baselines only for files the server confirmed stored (NIM-7337)', async () => {
    const files = ['stored.md', 'rejected.md'].map((rel) => ({ rel, filePath: path.join(tmpDir, rel), syncId: syncIdFromPath(rel) }));
    for (const f of files) {
      await writeFile(f.filePath, `# ${f.rel} local\n`, 'utf-8');
      (service as any).projectStates.get('proj-enc').set(f.syncId, { syncId: f.syncId, contentHash: sha256('old'), lastSyncedMtime: 1 });
      (service as any)._fileMapCache.get('proj-enc').fileMap.set(f.syncId, f.filePath);
    }
    pushFileBatch.mockResolvedValueOnce({
      stored: [files[0].syncId],
      rejected: [{ syncId: files[1].syncId, code: 'store_failed', message: 'boom' }],
      unconfirmed: [],
    });

    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [], newFiles: [], deletedSyncIds: [], needFromClient: files.map((f) => f.syncId), yjsUpdates: [],
    });

    const state = (service as any).projectStates.get('proj-enc');
    expect(state.get(files[0].syncId).contentHash).toBe(sha256('# stored.md local\n'));
    expect(state.get(files[1].syncId).contentHash).toBe(sha256('old'));
  });

  it('does not delete a file that is open with unsaved edits', async () => {
    const fsp = await import('fs/promises');
    const rel = 'keep.md';
    const filePath = path.join(tmpDir, rel);
    const syncId = syncIdFromPath(rel);
    await writeFile(filePath, '# Keep me\n', 'utf-8');
    (service as any)._fileMapCache.get('proj-enc').fileMap.set(syncId, filePath);

    dirtyEditorRegistry.setDirty(filePath, true);
    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [], newFiles: [], deletedSyncIds: [syncId], needFromClient: [], yjsUpdates: [],
    });

    // File survives the remote delete because the editor has unsaved changes.
    expect(await fsp.readFile(filePath, 'utf-8')).toBe('# Keep me\n');
  });

  it('does not delete files in a bulk deletedSyncIds burst with no editor open', async () => {
    const fsp = await import('fs/promises');
    // The real regression: a workspace is scanned wholesale for .md files, so
    // ordinary repo source files (extension docs, command definitions) end up
    // in the room. One stale tombstone per path then unlinked all of them from
    // the git working tree on every sync -- no editor involved, so the
    // dirty-editor guard above never applied.
    const rels = ['docs/a.md', 'docs/b.md', 'docs/c.md'];
    const syncIds: string[] = [];
    await fsp.mkdir(path.join(tmpDir, 'docs'), { recursive: true });
    for (const rel of rels) {
      const filePath = path.join(tmpDir, rel);
      const syncId = syncIdFromPath(rel);
      syncIds.push(syncId);
      await writeFile(filePath, `# ${rel}\n`, 'utf-8');
      (service as any)._fileMapCache.get('proj-enc').fileMap.set(syncId, filePath);
    }

    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [], newFiles: [], deletedSyncIds: syncIds, needFromClient: [], yjsUpdates: [],
    });

    for (const rel of rels) {
      expect(await fsp.readFile(path.join(tmpDir, rel), 'utf-8')).toBe(`# ${rel}\n`);
    }
  });

  it('registers a remote-created file in the file map for later delete resolution', async () => {
    const fsp = await import('fs/promises');
    const rel = 'from-mobile.md';
    const filePath = path.join(tmpDir, rel);
    const syncId = syncIdFromPath(rel);
    const content = '# Created on mobile\n';

    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [], deletedSyncIds: [], needFromClient: [], yjsUpdates: [],
      newFiles: [{
        syncId, relativePath: rel, title: 'from-mobile',
        content, contentHash: sha256(content), lastModifiedAt: Date.now(), hasYjs: false,
      }],
    });

    // Written to disk AND registered, so a later remote delete can resolve it.
    expect(await fsp.readFile(filePath, 'utf-8')).toBe(content);
    const cache = (service as any)._fileMapCache.get('proj-enc');
    expect(cache.fileMap.get(syncId)).toBe(filePath);
  });
});

/**
 * Review follow-up: a remote delete deferred while the editor is dirty must be
 * resolved when the editor becomes clean -- applied if the on-disk file is
 * unchanged, or overridden (resurrected) if a saved local edit diverged it.
 */
describe('ProjectFileSyncService deferred remote delete', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;
  let pushFileContent: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dirtyEditorRegistry.clear();
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-del-'));
    service = new ProjectFileSyncService();
    pushFileContent = vi.fn(ackContent);
    (service as any).provider = { pushFileContent, pushFileBatch: vi.fn(ackBatch), disconnectAll: vi.fn() };
    (service as any)._fileMapCache = new Map();
    (service as any)._fileMapCache.set('proj-enc', { fileMap: new Map(), workspacePath: tmpDir });
    (service as any).projectStates.set('proj-enc', new Map());
  });

  afterEach(async () => {
    service.shutdown();
    dirtyEditorRegistry.clear();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Seed an on-disk file + baseline + file-map entry, then defer a delete for it. */
  async function deferDeleteFor(rel: string, content: string) {
    const filePath = path.join(tmpDir, rel);
    const syncId = syncIdFromPath(rel);
    await writeFile(filePath, content, 'utf-8');
    (service as any).projectStates.get('proj-enc').set(syncId, {
      syncId, contentHash: sha256(content), lastSyncedMtime: Date.now() - 60_000,
    });
    (service as any)._fileMapCache.get('proj-enc').fileMap.set(syncId, filePath);
    dirtyEditorRegistry.setDirty(filePath, true);
    await (service as any).handleSyncResponse('proj-enc', {
      updatedFiles: [], newFiles: [], deletedSyncIds: [syncId], needFromClient: [], yjsUpdates: [],
    });
    return { filePath, syncId };
  }

  it('never removes the local file, even once the editor is clean and it matches the baseline', async () => {
    const fsp = await import('fs/promises');
    const { filePath } = await deferDeleteFor('drop.md', '# Drop me\n');

    // Still present while dirty.
    expect(await fsp.readFile(filePath, 'utf-8')).toBe('# Drop me\n');

    // Editor goes clean and the file is byte-identical to the last sync, so
    // this is the case that used to `fs.unlink` it. A workspace is a real
    // directory (often a git working tree) and a tombstone in the room state
    // is not consent to destroy the user's copy: a single stale tombstone
    // deleted the same paths on every client on every sync, indefinitely.
    dirtyEditorRegistry.setDirty(filePath, false);
    const start = Date.now();
    while (Date.now() - start < 300) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await fsp.readFile(filePath, 'utf-8')).toBe('# Drop me\n');
  });

  it('a saved local edit overrides the deferred delete (resurrect via re-push)', async () => {
    const fsp = await import('fs/promises');
    const { filePath } = await deferDeleteFor('survive.md', '# Original\n');

    // Simulate the user saving a real edit before the tab goes clean: disk now
    // diverges from the baseline.
    const edited = '# Saved edit\n' + 'z'.repeat(200);
    await writeFile(filePath, edited, 'utf-8');

    dirtyEditorRegistry.setDirty(filePath, false);
    const start = Date.now();
    while (Date.now() - start < 1000) {
      if (pushFileContent.mock.calls.length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    // File preserved and re-pushed (resurrected on the server), not deleted.
    expect(await fsp.readFile(filePath, 'utf-8')).toBe(edited);
    expect(pushFileContent).toHaveBeenCalledTimes(1);
  });
});

describe('ProjectFileSyncService local delete', () => {
  let tmpDir: string;
  let service: ProjectFileSyncService;
  let deleteFile: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dbBaselineStore.clear();
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pfs-localdel-'));
    service = new ProjectFileSyncService();
    deleteFile = vi.fn();
    (service as any).provider = { deleteFile, isConnected: vi.fn(() => true), disconnectAll: vi.fn() };
    (service as any)._fileMapCache = new Map();
    (service as any)._fileMapCache.set('proj-enc', { fileMap: new Map(), workspacePath: tmpDir });
    (service as any).projectStates.set('proj-enc', new Map());
  });

  afterEach(async () => {
    service.shutdown();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('pushes the deletion with the path-derived syncId and clears baseline + file map', async () => {
    const rel = path.join('design', 'gone.md');
    const filePath = path.join(tmpDir, rel);
    const syncId = syncIdFromPath(rel);

    (service as any).projectStates.get('proj-enc').set(syncId, {
      syncId, contentHash: 'abc', lastSyncedMtime: 123,
    });
    (service as any)._fileMapCache.get('proj-enc').fileMap.set(syncId, filePath);
    dbBaselineStore.set(`proj-enc|${syncId}`, {
      project_id: 'proj-enc', sync_id: syncId, content_hash: 'abc', last_synced_mtime: 123,
    });

    // Resolves once the path is checked again and the delete is sent.
    await service.handleFileDeletedByPath(filePath, tmpDir, 'proj-enc');

    expect(deleteFile).toHaveBeenCalledWith('proj-enc', syncId);
    expect((service as any).projectStates.get('proj-enc').has(syncId)).toBe(false);
    expect((service as any)._fileMapCache.get('proj-enc').fileMap.has(syncId)).toBe(false);
    expect(dbBaselineStore.has(`proj-enc|${syncId}`)).toBe(false);
  });

  it('reports per-project stats for the settings UI', () => {
    const syncId = syncIdFromPath('a.md');
    (service as any).projectStates.get('proj-enc').set(syncId, {
      syncId, contentHash: 'abc', lastSyncedMtime: 123,
    });

    expect(service.getProjectStats('proj-enc')).toEqual({ connected: true, fileCount: 1 });
    expect(service.getProjectStats('unknown')).toEqual({ connected: true, fileCount: 0 });
  });
});

/**
 * A synced doc that is on disk but cannot be read was reported to the server as
 * deleted (the catch-all around stat + read meant "not here"), so every other
 * device lost it. Only ENOENT/ENOTDIR with the workspace root present is an
 * absence; anything else is unknown, and unknown is left alone until a later
 * sync can read it. A real absence is re-checked once before the delete goes
 * out. Test titles carry the pre-mortem row ids of this fix.
 */
describe('ProjectFileSyncService with a synced doc it cannot read', () => {
  const noChmod = process.getuid?.() === 0 || process.platform === 'win32';
  /** Each chmod case also runs with the error injected at the fs boundary, so a root or Windows run still covers the logic. */
  const HOWS = [['chmod', noChmod], ['injected', false]] as const;
  const T0 = Math.floor((Date.now() - 120_000) / 1000) * 1000;
  let ws: string;
  let service: ProjectFileSyncService;
  let provider: Record<'pushFileContent' | 'pushFileBatch' | 'deleteFile' | 'resync' | 'disconnectAll', Mock>;
  let waits: Mock;
  /** The service's own wait (a real timer), which `newService` replaces with `waits`. */
  let productionWait: () => Promise<void>;
  let warn: MockInstance;
  let info: MockInstance;
  const locked: string[] = [];
  const extraDirs: string[] = [];

  function newService(): { svc: ProjectFileSyncService; prov: typeof provider; wait: Mock; ownWait: () => Promise<void> } {
    const svc = new ProjectFileSyncService();
    const prov = {
      pushFileContent: vi.fn(ackContent), pushFileBatch: vi.fn(ackBatch), deleteFile: vi.fn(), resync: vi.fn(), disconnectAll: vi.fn(),
    };
    (svc as any).provider = prov;
    const ownWait = (svc as any).waitBeforeLocalDelete;
    const wait = vi.fn(async () => {});
    (svc as any).waitBeforeLocalDelete = wait;
    return { svc, prov, wait, ownWait };
  }

  beforeEach(async () => {
    dirtyEditorRegistry.clear();
    dbBaselineStore.clear();
    ws = await mkdtemp(path.join(os.tmpdir(), 'pfs-unreadable-'));
    ({ svc: service, prov: provider, wait: waits, ownWait: productionWait } = newService());
    (service as any)._fileMapCache = new Map([['proj', { fileMap: new Map(), workspacePath: ws }]]);
    (service as any).projectStates.set('proj', new Map());
    warn = vi.spyOn(logger.main, 'warn');
    info = vi.spyOn(logger.main, 'info');
  });

  afterEach(async () => {
    warn.mockRestore();
    info.mockRestore();
    for (const name of fsMock.names) fsMock.spies[name].mockImplementation(fsMock.real[name]);
    for (const p of locked.splice(0)) await chmod(p, 0o755).catch(() => undefined);
    service.shutdown();
    dirtyEditorRegistry.clear();
    for (const dir of [ws, `${ws}-moved`, ...extraDirs.splice(0)]) await rm(dir, { recursive: true, force: true });
  });

  /** An error shaped like Node's own: code, errno, syscall, path, and its message format. */
  function nodeError(code: string | undefined, syscall: string, filePath: string): NodeJS.ErrnoException {
    if (code === undefined) return new Error('injected failure without a code');
    const err = new Error(`${code}: injected, ${syscall} '${filePath}'`) as NodeJS.ErrnoException;
    err.code = code;
    const errno = (os.constants.errno as Record<string, number>)[code];
    if (errno !== undefined) err.errno = -errno;
    err.syscall = syscall;
    err.path = filePath;
    return err;
  }

  type FsCall = 'stat' | 'lstat' | 'access' | 'readFile' | 'readdir' | 'opendir';
  const SYSCALL: Record<FsCall, string> = { stat: 'stat', lstat: 'lstat', access: 'access', readFile: 'open', readdir: 'scandir', opendir: 'opendir' };
  /** Fail `call` for every path `match` accepts. Returns the paths it failed, so a test can prove it was hit. */
  function failFs(call: FsCall, match: (p: string) => boolean, code: string | undefined): string[] {
    const hits: string[] = [];
    const previous = fsMock.spies[call].getMockImplementation()!;
    fsMock.spies[call].mockImplementation(async (p: unknown, ...rest: unknown[]) => {
      if (match(String(p))) {
        hits.push(String(p));
        throw nodeError(code, SYSCALL[call], String(p));
      }
      return previous(p, ...rest);
    });
    return hits;
  }

  async function lock(p: string, mode: number): Promise<void> {
    locked.push(p);
    await chmod(p, mode);
  }

  /** chmod 000, or the EACCES Node gives on opening such a file. Returns the injected hits. */
  async function makeUnreadable(abs: string, how: 'chmod' | 'injected'): Promise<string[]> {
    if (how === 'chmod') {
      await lock(abs, 0o000);
      return [];
    }
    return failFs('readFile', (p) => p === abs, 'EACCES');
  }

  /** A file this desktop synced at `content`: on disk, with a baseline (memory and table) and a file-map entry, no disk stamp. */
  async function seed(rel: string, content: string, mtime = T0, svc = service, root = ws) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf-8');
    await utimes(abs, new Date(mtime), new Date(mtime));
    const syncId = syncIdFromPath(rel);
    await (svc as any).setBaseline('proj', syncId, sha256(content), mtime);
    (svc as any)._fileMapCache.get('proj').fileMap.set(syncId, abs);
    return { rel, abs, syncId, content };
  }

  const offer = (rel: string, content: string, lastModifiedAt = T0) => ({
    syncId: syncIdFromPath(rel), relativePath: rel, title: path.basename(rel, '.md'),
    content, contentHash: sha256(content), lastModifiedAt, hasYjs: false,
  });

  const respond = (extra: Record<string, unknown>, svc = service) => (svc as any).handleSyncResponse('proj', {
    updatedFiles: [], newFiles: [], deletedSyncIds: [], needFromClient: [], yjsUpdates: [], ...extra,
  });

  /** Everything sync keeps about one file. */
  const stateOf = (syncId: string, svc = service) => ({
    baseline: (svc as any).projectStates.get('proj')?.get(syncId),
    row: dbBaselineStore.get(`proj|${syncId}`) ? { ...dbBaselineStore.get(`proj|${syncId}`) } : undefined,
    stamp: (svc as any).diskStamps.get('proj')?.get(syncId),
    mapped: (svc as any)._fileMapCache.get('proj')?.fileMap.get(syncId),
  });

  /** Each sync response's summary line: outcome -> { count, ids }, written -> { count }. */
  function summaries(): Array<Record<string, { count: number; ids?: string[] }>> {
    return info.mock.calls.map(([m]) => String(m)).filter((m) => m.includes('handleSyncResponse offered')).map((m) => {
      const out: Record<string, { count: number; ids?: string[] }> = {};
      for (const [, name, count, ids] of m.matchAll(/ ([a-z-]+)=(\d+)(?: \[([^\]]*)\])?/g)) {
        out[name] = ids === undefined ? { count: Number(count) } : { count: Number(count), ids: ids.split(',') };
      }
      return out;
    });
  }

  const warnings = (needle: string) => warn.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(needle));
  const underWs = (p: string) => p === ws || p.startsWith(ws + path.sep);

  for (const [how, skip] of HOWS) {
    it.skipIf(skip)(`PM-1 (${how}): an unreadable synced doc offered back at the agreed version is not deleted, written or forgotten`, async () => {
      const a = await seed(path.join('docs', 'a.md'), '# A\n');
      const hits = await makeUnreadable(a.abs, how);
      const manifest = await (service as any).buildManifest(ws, 'proj', { seedBaseline: false });
      expect(manifest.map((f: any) => f.syncId)).not.toContain(a.syncId);
      const before = stateOf(a.syncId);

      await respond({ newFiles: [offer(a.rel, a.content)] });

      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual([{ 'unknown-local': { count: 1, ids: [a.syncId] } }]);
      expect(stateOf(a.syncId)).toEqual(before);
      expect(before.stamp).toBeUndefined();
      expect(before.mapped).toBe(a.abs);
      expect(await readdir(path.join(ws, 'docs'))).toEqual(['a.md']);
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      expect(provider.pushFileBatch).not.toHaveBeenCalled();
      expect(warnings(a.rel).filter((m) => m.includes('EACCES'))).toHaveLength(1);
      if (how === 'chmod') expect((await stat(a.abs)).mode & 0o777).toBe(0);
      else expect(hits.filter((p) => p === a.abs).length).toBeGreaterThanOrEqual(2); // the hasher and the offer path
      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      await chmod(a.abs, 0o644);
      expect(await readFile(a.abs, 'utf-8')).toBe('# A\n');
    });
  }

  /** a.md and b.md in docs/, synced and stamped by a real first sweep. */
  async function syncedFolder() {
    const docs = path.join(ws, 'docs');
    await mkdir(docs);
    const files = ['a.md', 'b.md'].map((name) => ({ rel: path.join('docs', name), abs: path.join(docs, name), syncId: syncIdFromPath(path.join('docs', name)), content: `# ${name}\n` }));
    for (const f of files) {
      await writeFile(f.abs, f.content, 'utf-8');
      await utimes(f.abs, new Date(T0), new Date(T0));
    }
    await (service as any).buildManifest(ws, 'proj', { seedBaseline: true });
    for (const f of files) expect(stateOf(f.syncId).stamp).toBeDefined();
    return { docs, files };
  }

  for (const [label, mode, skip] of [['chmod 000', 0o000, noChmod], ['chmod 600', 0o600, noChmod], ['injected', null, false]] as const) {
    it.skipIf(skip)(`PM-2 (${label}): a folder of synced docs that cannot be listed or entered is not deleted, and a new doc still arrives`, async () => {
      const { docs, files } = await syncedFolder();
      const injected = { readdir: [] as string[], stat: [] as string[] };
      if (mode !== null) await lock(docs, mode);
      else {
        injected.readdir = failFs('readdir', (p) => p === docs, 'EACCES');
        injected.stat = failFs('stat', (p) => p.startsWith(docs + path.sep), 'EACCES');
        failFs('lstat', (p) => p.startsWith(docs + path.sep), 'EACCES');
      }
      const manifest = await (service as any).buildManifest(ws, 'proj', { seedBaseline: false });
      expect(manifest).toEqual([]);
      const before = files.map((f) => stateOf(f.syncId));

      const fresh = path.join('notes', 'new.md');
      await respond({ newFiles: [...files.map((f) => offer(f.rel, f.content)), offer(fresh, 'hello\n', Date.now())] });

      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(await readFile(path.join(ws, fresh), 'utf-8')).toBe('hello\n');
      expect(summaries()).toEqual([{ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) }, written: { count: 1 } }]);
      expect(files.map((f) => stateOf(f.syncId))).toEqual(before);
      if (mode === null) {
        expect(injected.readdir).toContain(docs);
        expect(injected.stat).toEqual(expect.arrayContaining(files.map((f) => f.abs)));
      }
      await chmod(docs, 0o755);
      for (const f of files) expect(await readFile(f.abs, 'utf-8')).toBe(f.content);
    });
  }

  it.skipIf(noChmod)('PM-2 (chmod 300): a folder that can be entered but not listed is left out of the manifest, and its docs read as in sync', async () => {
    const { docs, files } = await syncedFolder();
    await lock(docs, 0o300);
    expect(await (service as any).buildManifest(ws, 'proj', { seedBaseline: false })).toEqual([]);
    await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(summaries()).toEqual([{ 'in-sync': { count: 2, ids: files.map((f) => f.syncId) } }]);
  });

  for (const [label, code] of [['EPERM everywhere, as macOS privacy settings deny a folder', 'EPERM'], ['EMFILE on every read', 'EMFILE']] as const) {
    it(`PM-3 (${label}): a whole workspace the app cannot read sends no deletes and writes nothing`, async () => {
      const docs = [];
      for (let i = 0; i < 20; i++) docs.push(await seed(path.join('docs', `d${i}.md`), `# ${i}\n`));
      const hitLists = code === 'EPERM'
        ? (['stat', 'lstat', 'access', 'readFile', 'readdir', 'opendir'] as const).map((call) => failFs(call, underWs, 'EPERM'))
        : [failFs('readFile', underWs, 'EMFILE')];
      expect(await (service as any).buildManifest(ws, 'proj', { seedBaseline: false })).toEqual([]);
      const before = docs.map((d) => stateOf(d.syncId));
      fsMock.spies.writeFile.mockClear();
      fsMock.spies.mkdir.mockClear();

      await respond({ newFiles: docs.map((d) => offer(d.rel, d.content)) });

      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(fsMock.spies.writeFile.mock.calls.filter(([p]) => underWs(String(p)))).toEqual([]);
      expect(fsMock.spies.mkdir.mock.calls.filter(([p]) => underWs(String(p)))).toEqual([]);
      expect(summaries()[0]['unknown-local'].count).toBe(20);
      expect(docs.map((d) => stateOf(d.syncId))).toEqual(before);
      expect(hitLists.flat().length).toBeGreaterThan(0);
    });
  }

  const UNKNOWN_CODES = ['EACCES', 'EPERM', 'EISDIR', 'EIO', 'EMFILE', 'ENFILE', 'EBUSY', 'ELOOP', 'ETIMEDOUT', 'ESTALE', 'EDEADLK', 'EAGAIN', 'ENAMETOOLONG', 'ERR_STRING_TOO_LONG', 'UNKNOWN', undefined];

  it('PM-4: every stat or read error other than ENOENT and ENOTDIR leaves the doc alone; those two send the delete', async () => {
    const rows: Array<{ code: string; call: string; outcome: string; deleted: boolean; hit: boolean }> = [];
    for (const code of [...UNKNOWN_CODES, 'ENOENT', 'ENOTDIR']) {
      for (const call of ['stat', 'readFile'] as const) {
        const f = await seed(path.join('docs', `${code ?? 'no-code'}-${call}.md`), `# ${code} ${call}\n`);
        const hits = failFs(call, (p) => p === f.abs, code);
        // lstat fails the same way, as it does when the error comes from the path or a folder above it.
        failFs('lstat', (p) => p === f.abs, code);
        const outcome = await (service as any).writeRemoteFileToDisk('proj', ws, offer(f.rel, f.content));
        rows.push({ code: code ?? 'no code', call, outcome, deleted: provider.deleteFile.mock.calls.some(([, id]) => id === f.syncId), hit: hits.includes(f.abs) });
      }
    }
    // A doc whose name contains "ENOENT" behind an EACCES: the code decides, never the message.
    const named = await seed(path.join('docs', 'ENOENT notes.md'), '# named\n');
    const namedHits = failFs('readFile', (p) => p === named.abs, 'EACCES');
    const namedOutcome = await (service as any).writeRemoteFileToDisk('proj', ws, offer(named.rel, named.content));

    expect(rows).toEqual(rows.map((r) => ({
      ...r,
      outcome: r.code === 'ENOENT' || r.code === 'ENOTDIR' ? 'deleted-locally' : 'unknown-local',
      deleted: r.code === 'ENOENT' || r.code === 'ENOTDIR',
      hit: true,
    })));
    expect(namedOutcome).toBe('unknown-local');
    expect(namedHits).toContain(named.abs);
    expect(provider.deleteFile.mock.calls.map(([, id]) => id)).not.toContain(named.syncId);
  });

  it('PM-4 (real fs): a folder where the doc was (EISDIR) and a symlink loop (ELOOP) are left alone', async () => {
    const dir = await seed(path.join('docs', 'dir.md'), '# dir\n');
    await rm(dir.abs);
    await mkdir(dir.abs);
    const cases = [dir];
    if (process.platform !== 'win32') {
      const loop = await seed(path.join('docs', 'loop.md'), '# loop\n');
      await rm(loop.abs);
      await symlink('loop.md', loop.abs);
      cases.push(loop);
    }
    await respond({ newFiles: cases.map((c) => offer(c.rel, c.content)) });
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(summaries()).toEqual([{ 'unknown-local': { count: cases.length, ids: cases.map((c) => c.syncId) } }]);
    expect(warnings(dir.rel).filter((m) => m.includes('(EISDIR)'))).toHaveLength(1);
    expect((await stat(dir.abs)).isDirectory()).toBe(true);
    if (cases[1]) expect(warnings(cases[1].rel).filter((m) => m.includes('(ELOOP)'))).toHaveLength(1);
    if (cases[1]) expect((await lstat(cases[1].abs)).isSymbolicLink()).toBe(true);
  });

  it('PM-5: a doc locked right after another app saved it (EBUSY) is left alone, and its edit is pushed once the lock is gone', async () => {
    const a = await seed(path.join('docs', 'a.md'), 'v1\n');
    const saved = Math.floor((Date.now() - 30_000) / 1000) * 1000;
    await writeFile(a.abs, 'v2 saved by another app\n', 'utf-8');
    await utimes(a.abs, new Date(saved), new Date(saved));
    const hits = failFs('readFile', (p) => p === a.abs, 'EBUSY');

    expect((await (service as any).buildManifest(ws, 'proj', { seedBaseline: false })).map((f: any) => f.syncId)).not.toContain(a.syncId);
    expect(hits).toHaveLength(1); // the hasher
    await respond({ newFiles: [offer(a.rel, 'v1\n')] });
    expect(hits).toHaveLength(2); // and the offer path
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(summaries()).toEqual([{ 'unknown-local': { count: 1, ids: [a.syncId] } }]);

    // The lock is gone; the next manifest carries the edit and the server asks for it.
    fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
    const manifest = await (service as any).buildManifest(ws, 'proj', { seedBaseline: false });
    expect(manifest.find((f: any) => f.syncId === a.syncId)?.contentHash).toBe(sha256('v2 saved by another app\n'));
    await respond({ needFromClient: [a.syncId] });
    expect(provider.pushFileBatch).toHaveBeenCalledTimes(1);
    expect(provider.pushFileBatch.mock.calls[0][1].map((f: any) => [f.syncId, f.content])).toEqual([[a.syncId, 'v2 saved by another app\n']]);
    expect(stateOf(a.syncId).baseline.contentHash).toBe(sha256('v2 saved by another app\n'));
  });

  for (const [how, skip] of HOWS) {
    for (const baseline of ['no baseline', 'a baseline the phone moved off'] as const) {
      for (const list of ['newFiles', 'updatedFiles'] as const) {
        it.skipIf(skip)(`PM-6 (${how}, ${baseline}, ${list}): a write-only doc is never overwritten with the remote copy`, async () => {
          const rel = path.join('docs', 'w.md');
          const abs = path.join(ws, rel);
          await mkdir(path.dirname(abs), { recursive: true });
          await writeFile(abs, 'LOCAL\n', 'utf-8');
          await utimes(abs, new Date(T0), new Date(T0));
          if (baseline !== 'no baseline') await (service as any).setBaseline('proj', syncIdFromPath(rel), sha256('LOCAL\n'), T0);
          const hits = how === 'chmod' ? [] : failFs('readFile', (p) => p === abs, 'EACCES');
          if (how === 'chmod') await lock(abs, 0o200);
          const before = stateOf(syncIdFromPath(rel));

          await respond({ [list]: [offer(rel, 'REMOTE\n', Date.now())] });

          await chmod(abs, 0o644);
          fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
          expect(await readFile(abs, 'utf-8')).toBe('LOCAL\n');
          expect(Math.floor((await stat(abs)).mtimeMs)).toBe(T0);
          expect(await readdir(path.dirname(abs))).toEqual(['w.md']);
          expect(stateOf(syncIdFromPath(rel))).toEqual(before);
          expect(before.stamp).toBeUndefined();
          expect(provider.resync).not.toHaveBeenCalled();
          expect(provider.deleteFile).not.toHaveBeenCalled();
          if (how === 'injected') expect(hits).toContain(abs);
        });
      }
    }
  }

  it.skipIf(noChmod)('PM-7: two syncs over an unreadable doc and a write-only doc leave no conflict copy and push nothing', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    const w = await seed(path.join('docs', 'w.md'), 'LOCAL\n');
    await lock(a.abs, 0o000);
    await lock(w.abs, 0o200);
    for (let round = 0; round < 2; round++) {
      await respond({ newFiles: [offer(a.rel, a.content)], updatedFiles: [offer(w.rel, 'REMOTE\n', Date.now())] });
    }
    expect((await readdir(path.join(ws, 'docs'))).sort()).toEqual(['a.md', 'w.md']);
    expect(provider.pushFileContent).not.toHaveBeenCalled();
    expect(provider.pushFileBatch).not.toHaveBeenCalled();
    expect(provider.deleteFile).not.toHaveBeenCalled();
  });

  it('PM-11: a doc deleted while the app was closed is deleted on the server at the next launch, after one re-check', async () => {
    const rel = path.join('docs', 'a.md');
    await mkdir(path.join(ws, 'docs'));
    await writeFile(path.join(ws, rel), '# A\n', 'utf-8');
    await utimes(path.join(ws, rel), new Date(T0), new Date(T0));
    await (service as any).buildManifest(ws, 'proj', { seedBaseline: true });
    expect(dbBaselineStore.has(`proj|${syncIdFromPath(rel)}`)).toBe(true);
    await rm(path.join(ws, rel));

    const { svc: second, prov, wait } = newService();
    await (second as any).loadBaseline('proj');
    await (second as any).buildManifest(ws, 'proj', { seedBaseline: true });
    await respond({ newFiles: [offer(rel, '# A\n')] }, second);
    second.shutdown();

    expect(prov.deleteFile.mock.calls).toEqual([['proj', syncIdFromPath(rel)]]);
    expect(dbBaselineStore.has(`proj|${syncIdFromPath(rel)}`)).toBe(false);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait.mock.invocationCallOrder[0]).toBeLessThan(prov.deleteFile.mock.invocationCallOrder[0]);
  });

  it('PM-12: a doc whose folder was replaced by a file (ENOTDIR) is deleted on the server after one re-check', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    await rm(path.join(ws, 'docs'), { recursive: true });
    await writeFile(path.join(ws, 'docs'), 'not a folder', 'utf-8');
    await respond({ newFiles: [offer(a.rel, a.content)] });
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    expect(waits).toHaveBeenCalledTimes(1);
  });

  it('PM-13: a doc removed between the stat and the read is treated as absent, not unknown', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    let removed = false;
    fsMock.spies.readFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === a.abs && !removed) {
        removed = true;
        await rm(a.abs);
        throw nodeError('ENOENT', 'open', a.abs);
      }
      return fsMock.real.readFile(p, ...rest);
    });
    await respond({ newFiles: [offer(a.rel, a.content)] });
    expect(removed).toBe(true);
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    expect(waits).toHaveBeenCalledTimes(1);
  });

  it('PM-14: a new doc from the phone in a folder this desktop lacks is written, stamped and registered', async () => {
    const rel = path.join('docs', 'new', 'x.md');
    await respond({ newFiles: [offer(rel, 'x\n', T0)] });
    expect(await readFile(path.join(ws, rel), 'utf-8')).toBe('x\n');
    const state = stateOf(syncIdFromPath(rel));
    expect(state.baseline?.contentHash).toBe(sha256('x\n'));
    expect(state.stamp?.hash).toBe(sha256('x\n'));
    expect(state.mapped).toBe(path.join(ws, rel));
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(waits).not.toHaveBeenCalled();
  });

  it('PM-15: one unreadable doc in a mixed batch gets its own outcome and the rest of the batch still runs', async () => {
    const unreadable = await seed(path.join('docs', 'u.md'), '# U\n');
    const hits = failFs('readFile', (p) => p === unreadable.abs, 'EACCES');
    const gone = await seed(path.join('old', 'gone.md'), '# gone\n');
    await rm(path.join(ws, 'old'), { recursive: true });
    const same = await seed(path.join('docs', 'same.md'), '# same\n');
    const need = await seed(path.join('docs', 'need.md'), 'old\n');
    await writeFile(need.abs, 'local edit\n', 'utf-8');
    const tomb = await seed(path.join('docs', 'tomb.md'), '# tomb\n');
    const fresh = path.join('docs', 'new.md');

    await respond({
      newFiles: [offer(unreadable.rel, unreadable.content), offer(gone.rel, gone.content), offer(fresh, 'new\n', Date.now()), offer(same.rel, same.content)],
      needFromClient: [need.syncId], deletedSyncIds: [tomb.syncId],
    });

    expect(summaries()).toEqual([{
      'unknown-local': { count: 1, ids: [unreadable.syncId] }, 'deleted-locally': { count: 1, ids: [gone.syncId] },
      'in-sync': { count: 1, ids: [same.syncId] }, written: { count: 1 },
    }]);
    expect(provider.deleteFile.mock.calls).toEqual([['proj', gone.syncId]]);
    expect(provider.pushFileBatch.mock.calls[0][1].map((f: any) => [f.syncId, f.content])).toEqual([[need.syncId, 'local edit\n']]);
    expect(await readFile(path.join(ws, fresh), 'utf-8')).toBe('new\n');
    expect(await readFile(tomb.abs, 'utf-8')).toBe('# tomb\n');
    expect(hits).toContain(unreadable.abs);
  });

  /**
   * Stands in for ProjectSyncRoom with the relay rules of projectSyncWikiRoundTrip.test.ts:
   * the latest content per syncId, tombstones, and the manifest diff on connect.
   */
  class Room {
    files = new Map<string, { syncId: string; relativePath: string; content: string; contentHash: string; lastModifiedAt: number; deleted: boolean }>();
    hold(rel: string, content: string, lastModifiedAt = T0): void {
      this.files.set(syncIdFromPath(rel), { syncId: syncIdFromPath(rel), relativePath: rel, content, contentHash: sha256(content), lastModifiedAt, deleted: false });
    }
    attach(svc: ProjectFileSyncService): void {
      const prov = (svc as any).provider;
      prov.pushFileBatch.mockImplementation(async (_p: string, files: Array<{ syncId: string; content: string; relativePath: string; lastModifiedAt: number }>) => {
        for (const f of files) this.hold(f.relativePath, f.content, f.lastModifiedAt);
        return ackBatch(_p, files);
      });
      prov.deleteFile.mockImplementation((_p: string, syncId: string) => {
        const held = this.files.get(syncId);
        if (held) held.deleted = true;
      });
    }
    async connect(svc: ProjectFileSyncService, workspacePath: string) {
      const manifest: Array<{ syncId: string; contentHash: string; lastModifiedAt: number }> =
        await (svc as any).buildManifest(workspacePath, 'proj', { seedBaseline: false });
      const listed = new Set(manifest.map((m) => m.syncId));
      const wire = (f: { relativePath: string }) => ({ ...f, title: path.basename(f.relativePath, '.md'), hasYjs: false });
      const response = { updatedFiles: [] as unknown[], newFiles: [] as unknown[], deletedSyncIds: [] as string[], needFromClient: [] as string[], yjsUpdates: [] };
      for (const m of manifest) {
        const held = this.files.get(m.syncId);
        if (!held) response.needFromClient.push(m.syncId);
        else if (held.deleted) response.deletedSyncIds.push(m.syncId);
        else if (held.contentHash !== m.contentHash) {
          if (held.lastModifiedAt > m.lastModifiedAt) response.updatedFiles.push(wire(held));
          else response.needFromClient.push(m.syncId);
        }
      }
      for (const held of this.files.values()) if (!held.deleted && !listed.has(held.syncId)) response.newFiles.push(wire(held));
      await (svc as any).handleSyncResponse('proj', response);
      return response;
    }
  }

  /** A second desktop that holds the same doc, on its own workspace. */
  async function secondDesktop(rel: string, content: string) {
    const ws2 = await mkdtemp(path.join(os.tmpdir(), 'pfs-unreadable-2-'));
    extraDirs.push(ws2);
    const { svc } = newService();
    (svc as any)._fileMapCache = new Map([['proj', { fileMap: new Map(), workspacePath: ws2 }]]);
    (svc as any).projectStates.set('proj', new Map());
    const doc = await seed(rel, content, T0, svc, ws2);
    return { svc, ws2, doc };
  }

  for (const [how, skip] of HOWS) {
    it.skipIf(skip)(`PM-16 (${how}): three syncs while unreadable then readable never delete, keep the server copy and the other desktop's`, async () => {
      const room = new Room();
      room.attach(service);
      const a = await seed(path.join('docs', 'a.md'), '# A\n');
      room.hold(a.rel, a.content);
      const other = await secondDesktop(a.rel, a.content);
      room.attach(other.svc);
      const hits = await makeUnreadable(a.abs, how);
      const before = stateOf(a.syncId);

      const offered: string[][] = [];
      for (const round of [1, 2, 3]) {
        if (round === 3) {
          await chmod(a.abs, 0o644);
          fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
        }
        const response = await room.connect(service, ws);
        offered.push((response.newFiles as Array<{ syncId: string }>).map((f) => f.syncId));
        // Readable again, the manifest stamps what it hashed; the baseline still never moved.
        if (round < 3) expect(stateOf(a.syncId)).toEqual(before);
        else expect(stateOf(a.syncId).baseline).toEqual(before.baseline);
        expect((service as any).deferredRemoteWrites.size + (service as any).deferredRemoteDeletes.size).toBe(0);
      }

      expect(offered).toEqual([[a.syncId], [a.syncId], []]);
      expect(summaries()).toEqual([1, 2].map(() => ({ 'unknown-local': { count: 1, ids: [a.syncId] } })));
      expect(warnings(a.rel)).toHaveLength(1); // once per file per app run
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(room.files.get(a.syncId)?.deleted).toBe(false);
      const otherResponse = await room.connect(other.svc, other.ws2);
      expect(otherResponse.deletedSyncIds).toEqual([]);
      expect(await readFile(other.doc.abs, 'utf-8')).toBe('# A\n');
      if (how === 'injected') expect(hits).toContain(a.abs);
      other.svc.shutdown();
    });

    it.skipIf(skip)(`PM-17 (${how}): an edit made while the doc was unreadable reaches the server and the other desktop once it is readable`, async () => {
      const room = new Room();
      room.attach(service);
      const a = await seed(path.join('docs', 'a.md'), '# A\n');
      room.hold(a.rel, a.content);
      const other = await secondDesktop(a.rel, a.content);
      room.attach(other.svc);
      const edited = Math.floor((Date.now() - 10_000) / 1000) * 1000;
      await writeFile(a.abs, 'EDITED\n', 'utf-8');
      await utimes(a.abs, new Date(edited), new Date(edited));
      const hits = await makeUnreadable(a.abs, how);

      await room.connect(service, ws);
      expect(provider.deleteFile).not.toHaveBeenCalled();
      if (how === 'injected') expect(hits).toContain(a.abs);

      await chmod(a.abs, 0o644);
      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      const round2 = await room.connect(service, ws);
      expect(round2.needFromClient).toEqual([a.syncId]);
      expect(provider.pushFileBatch.mock.calls[0][1].map((f: any) => f.content)).toEqual(['EDITED\n']);
      expect(stateOf(a.syncId).baseline.contentHash).toBe(sha256('EDITED\n'));
      expect(room.files.get(a.syncId)).toMatchObject({ content: 'EDITED\n', deleted: false });

      await room.connect(other.svc, other.ws2);
      expect(await readFile(other.doc.abs, 'utf-8')).toBe('EDITED\n');
      other.svc.shutdown();
    });

    it.skipIf(skip)(`PM-18 (${how}): two launches while a doc cannot be read leave its baseline row exactly as it was`, async () => {
      const rel = path.join('docs', 'a.md');
      const abs = path.join(ws, rel);
      await mkdir(path.dirname(abs));
      await writeFile(abs, '# A\n', 'utf-8');
      await utimes(abs, new Date(T0), new Date(T0));
      await (service as any).buildManifest(ws, 'proj', { seedBaseline: true });
      // A sudo edit: new bytes and mtime, so the stamp no longer matches, and a mode this user cannot read.
      await writeFile(abs, '# A, edited as root\n', 'utf-8');
      await utimes(abs, new Date(T0 + 5_000), new Date(T0 + 5_000));
      const hits = await makeUnreadable(abs, how);
      const row = { ...dbBaselineStore.get(`proj|${syncIdFromPath(rel)}`) };
      expect(row.disk_hash).toBe(sha256('# A\n'));

      await (service as any).buildManifest(ws, 'proj', { seedBaseline: false });
      await respond({ newFiles: [offer(rel, '# A\n')] });
      const { svc: second, prov } = newService();
      await (second as any).loadBaseline('proj');
      await (second as any).buildManifest(ws, 'proj', { seedBaseline: true });
      await respond({ newFiles: [offer(rel, '# A\n')] }, second);
      second.shutdown();

      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(prov.deleteFile).not.toHaveBeenCalled();
      expect(dbBaselineStore.get(`proj|${syncIdFromPath(rel)}`)).toEqual(row);
      if (how === 'injected') expect(hits).toContain(abs);
    });

    it.skipIf(skip)(`PM-19 (${how}): a phone broadcast for an unreadable or write-only doc deletes and writes nothing`, async () => {
      const a = await seed(path.join('docs', 'a.md'), '# A\n');
      const w = await seed(path.join('docs', 'w.md'), 'LOCAL\n');
      if (how === 'chmod') {
        await lock(a.abs, 0o000);
        await lock(w.abs, 0o200);
      }
      const hits = how === 'chmod' ? [] : failFs('readFile', (p) => p === a.abs || p === w.abs, 'EACCES');

      await (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
      await (service as any).handleRemoteFileUpdate('proj', offer(w.rel, 'REMOTE\n', Date.now()));

      expect(provider.deleteFile).not.toHaveBeenCalled();
      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      for (const f of [a, w]) await chmod(f.abs, 0o644);
      expect(await readFile(a.abs, 'utf-8')).toBe('# A\n');
      expect(await readFile(w.abs, 'utf-8')).toBe('LOCAL\n');
      if (how === 'injected') expect(hits).toEqual(expect.arrayContaining([a.abs, w.abs]));
    });

    it.skipIf(skip)(`PM-19 (${how}, deferred): a remote write held for a dirty editor and flushed once the doc cannot be read writes nothing and is not held again`, async () => {
      const w = await seed(path.join('docs', 'w.md'), 'LOCAL\n');
      dirtyEditorRegistry.setDirty(w.abs, true);
      await respond({ updatedFiles: [offer(w.rel, 'REMOTE\n', Date.now())] });
      expect((service as any).deferredRemoteWrites.has(w.abs)).toBe(true);
      const hits = how === 'chmod' ? [] : failFs('readFile', (p) => p === w.abs, 'EACCES');
      if (how === 'chmod') await lock(w.abs, 0o200);

      const flush = vi.spyOn(service as any, 'flushDeferredWrite');
      dirtyEditorRegistry.setDirty(w.abs, false);
      await flush.mock.results[0].value;

      expect((service as any).deferredRemoteWrites.has(w.abs)).toBe(false);
      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      await chmod(w.abs, 0o644);
      expect(await readFile(w.abs, 'utf-8')).toBe('LOCAL\n');
      expect(warnings(w.rel)).toHaveLength(1);
      if (how === 'injected') expect(hits).toContain(w.abs);
    });

    it.skipIf(skip)(`PM-26 (${how}): a deferred remote delete flushed while the doc cannot be read keeps its sync state, so a later remote copy cannot overwrite the unpushed edit`, async () => {
      const a = await seed(path.join('docs', 'a.md'), 'X\n');
      dirtyEditorRegistry.setDirty(a.abs, true);
      await respond({ deletedSyncIds: [a.syncId] });
      expect((service as any).deferredRemoteDeletes.has(a.abs)).toBe(true);
      // The editor saved an edit that never reached the server (the save's push could not read the file either).
      const savedAt = Math.floor((Date.now() - 10_000) / 1000) * 1000;
      await writeFile(a.abs, 'X edited\n', 'utf-8');
      await utimes(a.abs, new Date(savedAt), new Date(savedAt));
      const hits = await makeUnreadable(a.abs, how);

      const flush = vi.spyOn(service as any, 'flushDeferredDelete');
      dirtyEditorRegistry.setDirty(a.abs, false);
      await flush.mock.results[0].value;
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('X\n'));
      expect(stateOf(a.syncId).mapped).toBe(a.abs);
      if (how === 'injected') expect(hits).toContain(a.abs);

      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      await chmod(a.abs, 0o644);
      await respond({ updatedFiles: [offer(a.rel, 'R from the phone\n', Date.now())] });
      expect(await readFile(a.abs, 'utf-8')).toBe('X edited\n');
    });
  }

  // A Windows folder ACL can allow attribute access (stat, access) and deny
  // listing. Only a listing proves the root readable; anything less must keep
  // a missing doc "unknown" rather than "absent", or a delete can follow.
  it('PM-20 (listing denied, attributes allowed): a missing doc reads as unknown, not absent', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    await rm(a.abs);
    const denied = failFs('readdir', (p) => p === ws, 'EACCES');
    expect(await readLocalCopy(a.abs, ws)).toEqual({ kind: 'unknown', code: 'EACCES', reason: 'root' });
    expect(denied).toContain(ws);
  });

  it('PM-20 (listing denied after an ok): a cached ok root never turns a missing doc into absent', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    const b = await seed(path.join('docs', 'b.md'), '# B\n');
    expect((await readLocalCopy(a.abs, ws)).kind).toBe('present');
    await rm(b.abs);
    failFs('readdir', (p) => p === ws, 'EACCES');
    expect(await readLocalCopy(b.abs, ws)).toMatchObject({ kind: 'unknown', reason: 'root' });
  });

  it('PM-26 (absent): a deferred remote delete for a doc that is already gone still clears its sync state', async () => {
    const a = await seed(path.join('docs', 'a.md'), 'X\n');
    dirtyEditorRegistry.setDirty(a.abs, true);
    await respond({ deletedSyncIds: [a.syncId] });
    await rm(a.abs);
    const flush = vi.spyOn(service as any, 'flushDeferredDelete');
    dirtyEditorRegistry.setDirty(a.abs, false);
    await flush.mock.results[0].value;
    expect(stateOf(a.syncId)).toEqual({ baseline: undefined, row: undefined, stamp: undefined, mapped: undefined });
    expect(provider.deleteFile).not.toHaveBeenCalled();
  });

  for (const how of ['renamed', 'removed', 'unlistable'] as const) {
    it(`PM-20 (${how}): with the workspace root ${how}, no doc is deleted or written and the root is not recreated`, async () => {
      const docs = [];
      for (let i = 0; i < 22; i++) docs.push(await seed(path.join('docs', `d${i}.md`), `# ${i}\n`));
      if (how === 'renamed') await rename(ws, `${ws}-moved`);
      if (how === 'removed') await rm(ws, { recursive: true });
      const injected = how === 'unlistable'
        ? { readdir: failFs('readdir', (p) => p === ws, 'EACCES') }
        : null;
      fsMock.spies.opendir.mockClear();
      expect(await (service as any).buildManifest(ws, 'proj', { seedBaseline: false })).toEqual([]);
      fsMock.spies.writeFile.mockClear();
      fsMock.spies.mkdir.mockClear();

      // The server offers every doc back; two carry newer edits from the phone.
      await respond({ newFiles: docs.map((d, i) => (i < 20 ? offer(d.rel, d.content) : offer(d.rel, `# ${i} phone\n`, Date.now()))) });

      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(fsMock.spies.writeFile.mock.calls.filter(([p]) => underWs(String(p)))).toEqual([]);
      expect(fsMock.spies.mkdir.mock.calls.filter(([p]) => underWs(String(p)))).toEqual([]);
      if (how !== 'unlistable') await expect(stat(ws)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(summaries()[0]['unknown-local'].count).toBe(22);
      expect(warnings(ws)).toHaveLength(1);
      if (injected) {
        expect(injected.readdir).toContain(ws);
      }
      // A Dir handle's completion callback is where Windows crash dumps fault (#2124); the probe never opens one.
      expect(fsMock.spies.opendir).not.toHaveBeenCalled();
    });
  }

  it.skipIf(process.platform === 'win32')('PM-21: a synced doc replaced by a link to a missing target is left alone, and nothing is written through the link', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'pfs-unreadable-outside-'));
    extraDirs.push(outside);
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    const b = await seed(path.join('docs', 'b.md'), '# B\n');
    for (const f of [a, b]) {
      await rm(f.abs);
      await symlink(path.join(outside, `${path.basename(f.abs)}-target`), f.abs);
    }
    await respond({ newFiles: [offer(a.rel, a.content), offer(b.rel, '# B from the phone\n', Date.now())] });
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual([]);
    for (const f of [a, b]) expect((await lstat(f.abs)).isSymbolicLink()).toBe(true);
    expect(summaries()).toEqual([{ 'unknown-local': { count: 2, ids: [a.syncId, b.syncId] } }]);
  });

  it('PM-22: a doc missing for a moment during a safe save (moved aside, then back) is re-checked and not deleted', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    await rename(a.abs, `${a.abs}~`);
    waits.mockImplementation(async () => {
      await rename(`${a.abs}~`, a.abs);
    });
    await respond({ newFiles: [offer(a.rel, a.content)] });
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(waits).toHaveBeenCalledTimes(1);
    expect(summaries()).toEqual([{ 'in-sync': { count: 1, ids: [a.syncId] } }]);
    expect(await readFile(a.abs, 'utf-8')).toBe('# A\n');
  });

  it('PM-22 (broadcast): a live update at the agreed version for a doc missing for a moment waits, re-checks and is not deleted', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    await rename(a.abs, `${a.abs}~`);
    waits.mockImplementation(async () => {
      await rename(`${a.abs}~`, a.abs);
    });
    await (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
    expect(waits).toHaveBeenCalledTimes(1);
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('# A\n'));
    expect(stateOf(a.syncId).mapped).toBe(a.abs);
  });

  it('PM-23: removing a folder of 300 synced docs sends 300 deletes after one shared re-check wait', async () => {
    const docs = [];
    for (let i = 0; i < 300; i++) docs.push(await seed(path.join('big', `d${i}.md`), `# ${i}\n`));
    await rm(path.join(ws, 'big'), { recursive: true });
    await respond({ newFiles: docs.map((d) => offer(d.rel, d.content)) });
    expect(provider.deleteFile).toHaveBeenCalledTimes(300);
    expect(new Set(provider.deleteFile.mock.calls.map(([, id]) => id))).toEqual(new Set(docs.map((d) => d.syncId)));
    expect(waits).toHaveBeenCalledTimes(1);
    expect(summaries()[0]['deleted-locally'].count).toBe(300);
  });

  // chokidar 4.0.3 on Linux reports every file of a watched folder as unlinked when the folder loses
  // its read or search bit, while the files are still there (seen with a real watcher on a temp tree).
  for (const [label, mode, skip] of [['chmod 000', 0o000, noChmod], ['chmod 600', 0o600, noChmod], ['chmod 300', 0o300, noChmod], ['injected', null, false]] as const) {
    it.skipIf(skip)(`PM-24 (${label}): the watcher's unlinks for docs still on disk in a folder that just became unreadable send no delete`, async () => {
      const { docs, files } = await syncedFolder();
      const before = files.map((f) => stateOf(f.syncId));
      const hits = mode === null ? failFs('stat', (p) => p.startsWith(docs + path.sep), 'EACCES') : [];
      if (mode !== null) await lock(docs, mode);

      for (const f of files) await service.handleFileDeletedByPath(f.abs, ws, 'proj');

      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(files.map((f) => stateOf(f.syncId))).toEqual(before);
      // 300 can still enter the folder and read the docs: they are present, nothing to warn about.
      for (const f of files) expect(warnings(f.rel)).toHaveLength(mode === 0o300 ? 0 : 1);
      if (mode === null) expect(hits).toEqual(files.map((f) => f.abs));
      expect((service as any).localDeleteChecks.size).toBe(0);

      // Readable again, then really removed: the next unlink sends the delete and clears the state.
      await chmod(docs, 0o755);
      fsMock.spies.stat.mockImplementation(fsMock.real.stat);
      for (const f of files) expect(await readFile(f.abs, 'utf-8')).toBe(f.content);
      await rm(docs, { recursive: true });
      for (const f of files) await service.handleFileDeletedByPath(f.abs, ws, 'proj');
      expect(provider.deleteFile.mock.calls).toEqual(files.map((f) => ['proj', f.syncId]));
      for (const f of files) expect(stateOf(f.syncId)).toEqual({ baseline: undefined, row: undefined, stamp: undefined, mapped: undefined });
    });
  }

  it('PM-24 (root renamed): the watcher\'s unlinks after the workspace folder is renamed send no delete, with one warning', async () => {
    const docs = [];
    for (let i = 0; i < 3; i++) docs.push(await seed(path.join('docs', `d${i}.md`), `# ${i}\n`));
    const before = docs.map((d) => stateOf(d.syncId));
    await rename(ws, `${ws}-moved`);

    for (const d of docs) await service.handleFileDeletedByPath(d.abs, ws, 'proj');

    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(docs.map((d) => stateOf(d.syncId))).toEqual(before);
    expect(warnings(ws)).toHaveLength(1);
  });

  it('PM-25: an unlink then an add for the same doc (a non-atomic save) sends no delete after the push', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    // The re-check saw the doc gone (between the unlink and the add) but answers only after the save is pushed.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const reachedCheck = new Promise<void>((resolve) => { reached = resolve; });
    const held: string[] = [];
    const previous = fsMock.spies.lstat.getMockImplementation()!;
    fsMock.spies.lstat.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
      if (String(p) !== a.abs) return previous(p, ...rest);
      held.push(String(p));
      reached();
      await gate;
      throw nodeError('ENOENT', 'lstat', String(p));
    });

    await rm(a.abs);
    const deleted = service.handleFileDeletedByPath(a.abs, ws, 'proj');
    await Promise.race([reachedCheck, Promise.resolve(deleted)]);
    await writeFile(a.abs, '# A saved\n', 'utf-8');
    await service.handleFileSaved(a.abs, ws, 'proj');
    release();
    await deleted;

    expect(provider.pushFileContent).toHaveBeenCalledTimes(1);
    const pushedAt = provider.pushFileContent.mock.invocationCallOrder[0];
    expect(provider.deleteFile.mock.invocationCallOrder.filter((order) => order > pushedAt)).toEqual([]);
    expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('# A saved\n'));
    expect(stateOf(a.syncId).mapped).toBe(a.abs);
    // The re-check really was in flight across the save.
    expect(held).toEqual([a.abs]);
    expect((service as any).localDeleteChecks.size).toBe(0);
  });

  // Review round 1: S-1 (a dangling folder link), S-3 (the root moves during the probe), B1 (the
  // production wait, with fake timers) and B2 (a held delete acts only for the version it checked).

  /** docs/ moved to another drive (a temp folder) and linked back, as `ln -s /media/usb/docs docs` leaves it. */
  async function linkFolderToDrive(folder: string) {
    const drive = await mkdtemp(path.join(os.tmpdir(), 'pfs-unreadable-drive-'));
    extraDirs.push(drive, `${drive}-unplugged`);
    const target = path.join(drive, path.basename(folder));
    await rename(folder, target);
    await symlink(target, folder);
    return { target, unplug: () => rename(drive, `${drive}-unplugged`), replug: () => rename(`${drive}-unplugged`, drive) };
  }

  it.skipIf(process.platform === 'win32')('S-1: docs in a synced folder that is a link to an unplugged drive are not deleted by a sync or by the watcher', async () => {
    const { docs, files } = await syncedFolder();
    const drive = await linkFolderToDrive(docs);
    // Mounted: the scan does not follow the linked folder, and the server's offers read as in sync.
    expect(await (service as any).buildManifest(ws, 'proj', { seedBaseline: false })).toEqual([]);
    await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
    expect(summaries()).toEqual([{ 'in-sync': { count: 2, ids: files.map((f) => f.syncId) } }]);
    const before = files.map((f) => stateOf(f.syncId));
    fsMock.spies.mkdir.mockClear();
    fsMock.spies.writeFile.mockClear();

    await drive.unplug();
    await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
    for (const f of files) await service.handleFileDeletedByPath(f.abs, ws, 'proj');

    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(waits).not.toHaveBeenCalled();
    expect(summaries()[1]).toEqual({ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) } });
    expect(files.map((f) => stateOf(f.syncId))).toEqual(before);
    for (const f of files) expect(warnings(f.rel).filter((m) => m.includes('linked folder'))).toHaveLength(1);
    expect(fsMock.spies.mkdir.mock.calls.filter(([p]) => underWs(String(p)))).toEqual([]);
    expect(fsMock.spies.writeFile.mock.calls.filter(([p]) => underWs(String(p)))).toEqual([]);
    await drive.replug();
    for (const f of files) expect(await readFile(f.abs, 'utf-8')).toBe(f.content);
  });

  it.skipIf(process.platform === 'win32')('S-1 (deeper): a doc two folders below a dangling folder link is not deleted', async () => {
    const a = await seed(path.join('docs', 'sub', 'a.md'), '# A\n');
    const drive = await linkFolderToDrive(path.join(ws, 'docs'));
    await drive.unplug();
    await respond({ newFiles: [offer(a.rel, a.content)] });
    await service.handleFileDeletedByPath(a.abs, ws, 'proj');
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(summaries()).toEqual([{ 'unknown-local': { count: 1, ids: [a.syncId] } }]);
    await drive.replug();
    expect(await readFile(a.abs, 'utf-8')).toBe('# A\n');
  });

  it.skipIf(process.platform === 'win32')('S-1 (mounted): a doc deleted inside a linked folder whose drive is mounted is still deleted on the server', async () => {
    const { docs, files } = await syncedFolder();
    const drive = await linkFolderToDrive(docs);
    await rm(path.join(drive.target, 'a.md'));
    await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
    expect(provider.deleteFile.mock.calls).toEqual([['proj', files[0].syncId]]);
    expect(summaries()).toEqual([{ 'in-sync': { count: 1, ids: [files[1].syncId] }, 'deleted-locally': { count: 1, ids: [files[0].syncId] } }]);
  });

  it('S-1 (injected): a missing doc whose folder cannot be checked (EIO on lstat) is left alone', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    await rm(a.abs);
    const hits = failFs('lstat', (p) => p === path.join(ws, 'docs'), 'EIO');
    await respond({ newFiles: [offer(a.rel, a.content)] });
    await service.handleFileDeletedByPath(a.abs, ws, 'proj');
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(hits).toEqual([path.join(ws, 'docs'), path.join(ws, 'docs')]);
    expect(summaries()).toEqual([{ 'unknown-local': { count: 1, ids: [a.syncId] } }]);
    expect(warnings(a.rel).filter((m) => m.includes('EIO'))).toHaveLength(1);
  });

  it('S-3: a workspace moved between the root check and the doc probe of the re-check sends no delete', async () => {
    const { files } = await syncedFolder();
    const a = files[0];
    await rename(a.abs, `${a.abs}.saving`); // a safe save has the doc aside at the first look
    waits.mockImplementation(async () => { await rename(`${a.abs}.saving`, a.abs); }); // and is done during the wait
    let statsOfA = 0;
    const previous = fsMock.spies.stat.getMockImplementation()!;
    fsMock.spies.stat.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
      // The re-check's probe: the user's move of the workspace folder lands just before it.
      if (String(p) === a.abs && ++statsOfA === 2) await rename(ws, `${ws}-moved`);
      return previous(p, ...rest);
    });
    await respond({ newFiles: [offer(a.rel, a.content)] });
    expect(statsOfA).toBe(2);
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(await readFile(path.join(`${ws}-moved`, a.rel), 'utf-8')).toBe(a.content);
    expect(summaries()).toEqual([{ 'unknown-local': { count: 1, ids: [a.syncId] } }]);
    expect(warnings(ws)).toHaveLength(1);
  });

  it('S-3 (watcher): a workspace moved while an unlink is checked sends no delete', async () => {
    const a = await seed(path.join('docs', 'a.md'), '# A\n');
    let statsOfA = 0;
    const previous = fsMock.spies.stat.getMockImplementation()!;
    fsMock.spies.stat.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === a.abs && ++statsOfA === 1) await rename(ws, `${ws}-moved`);
      return previous(p, ...rest);
    });
    await service.handleFileDeletedByPath(a.abs, ws, 'proj');
    expect(statsOfA).toBe(1);
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('# A\n'));
    expect(await readFile(path.join(`${ws}-moved`, a.rel), 'utf-8')).toBe('# A\n');
  });

  it('B1 (T4b): the production re-check wait lasts LOCAL_DELETE_RECHECK_MS, 250 ms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let done = false;
      const waited = productionWait().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(249);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waited;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // The production wait with fake timers (only setTimeout is faked, so the fs is real). Each case waits on
  // conditions, never on the clock: before the 250 ms are up only the first look has run, whatever the load.
  for (const via of ['response', 'broadcast', 'deferred write'] as const) {
    it(`B1 (T4, ${via}): with the production wait, a doc missing for a moment is not decided on before LOCAL_DELETE_RECHECK_MS`, async () => {
      const a = await seed(path.join('docs', 'a.md'), '# A\n');
      (service as any).waitBeforeLocalDelete = productionWait;
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      if (via === 'deferred write') {
        dirtyEditorRegistry.setDirty(a.abs, true);
        await respond({ newFiles: [offer(a.rel, a.content)] });
        expect(summaries()).toEqual([{ 'deferred-dirty': { count: 1, ids: [a.syncId] } }]);
      }
      const firstLooks = via === 'deferred write' ? 2 : 1;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await rename(a.abs, `${a.abs}~`); // a safe save has the doc aside
        let started: Promise<unknown>;
        if (via === 'response') started = respond({ newFiles: [offer(a.rel, a.content)] });
        else if (via === 'broadcast') started = (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
        else {
          const flush = vi.spyOn(service as any, 'flushDeferredWrite');
          dirtyEditorRegistry.setDirty(a.abs, false);
          started = flush.mock.results[0].value;
        }
        let settled = false;
        const pending = started.then(() => { settled = true; });
        // Real I/O turns until the first look parks on its one timer (or finishes without one).
        while (!settled && vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
        expect(vi.getTimerCount()).toBe(1);
        expect(looks).toHaveBeenCalledTimes(firstLooks); // the re-check has not started
        await vi.advanceTimersByTimeAsync(249);
        for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
        expect(looks).toHaveBeenCalledTimes(firstLooks);
        expect(provider.deleteFile).not.toHaveBeenCalled();
        expect(settled).toBe(false);
        await rename(`${a.abs}~`, a.abs); // the save is done inside the wait
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(looks).toHaveBeenCalledTimes(firstLooks + 1);
      } finally {
        vi.useRealTimers();
      }
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(await readFile(a.abs, 'utf-8')).toBe('# A\n');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('# A\n'));
    });
  }

  /** a.md synced at A, then removed here without its unlink reaching sync (a folder removal, or while the app was closed). */
  const syncedThenRemoved = async () => {
    const a = await seed(path.join('docs', 'a.md'), 'A\n');
    await rm(a.abs);
    return a;
  };
  const phoneB = (rel: string) => offer(rel, 'B from the phone\n', Date.now());

  /** The next re-check wait holds until released; later waits pass at once. */
  function holdNextWait(): { holding: Promise<void>; release: () => void } {
    let release: (() => void) | undefined;
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => { reached = resolve; });
    waits.mockImplementationOnce(() => {
      reached();
      return new Promise<void>((resolve) => { release = resolve; });
    });
    return { holding, release: () => release!() };
  }

  /** The `n`th lstat of `p` waits until released, then gives the ENOENT it saw before a newer copy could land. */
  function holdProbe(p: string, n: number): { reached: Promise<void>; release: () => void } {
    let seen = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const previous = fsMock.spies.lstat.getMockImplementation()!;
    fsMock.spies.lstat.mockImplementation(async (q: unknown, ...rest: unknown[]) => {
      if (String(q) !== p || ++seen !== n) return previous(q, ...rest);
      reach();
      await gate;
      throw nodeError('ENOENT', 'lstat', p);
    });
    return { reached, release };
  }

  for (const via of ['response', 'broadcast'] as const) {
    it(`B2 (T5, ${via}): a newer phone edit deferred for a dirty editor during the hold is kept, and no delete goes out`, async () => {
      const a = await syncedThenRemoved();
      const { holding, release } = holdNextWait();
      const pending = via === 'response'
        ? respond({ newFiles: [offer(a.rel, a.content)] })
        : (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
      await holding;
      // Inside the hold: the still-open tab gets an edit, and the phone saves a newer B.
      dirtyEditorRegistry.setDirty(a.abs, true);
      await (service as any).handleRemoteFileUpdate('proj', phoneB(a.rel));
      release();
      await pending;
      expect((service as any).deferredRemoteWrites.get(a.abs)?.file.content).toBe('B from the phone\n');
      if (via === 'response') expect(summaries()).toEqual([{ 'dirty-at-recheck': { count: 1, ids: [a.syncId] } }]);
      expect((service as any).heldDeletes.size).toBe(0);

      // The edits are discarded: the deferred B is written, and nothing is deleted.
      const flush = vi.spyOn(service as any, 'flushDeferredWrite');
      dirtyEditorRegistry.setDirty(a.abs, false);
      await flush.mock.results[0].value;
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('B from the phone\n'));
    });
  }

  for (const [editor, via] of [['dirty', 'response'], ['clean', 'response'], ['dirty', 'broadcast'], ['clean', 'broadcast']] as const) {
    it(`B2 (${editor} editor, ${via}): a newer phone edit that arrives while the re-check reads the disk stops the held offer`, async () => {
      const a = await syncedThenRemoved();
      const probe = holdProbe(a.abs, 2); // the first look's lstat is the 1st, the re-check's the 2nd
      const pending = via === 'response'
        ? respond({ newFiles: [offer(a.rel, a.content)] })
        : (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
      await probe.reached;
      if (editor === 'dirty') dirtyEditorRegistry.setDirty(a.abs, true);
      await (service as any).handleRemoteFileUpdate('proj', phoneB(a.rel));
      probe.release();
      await pending;
      expect(provider.deleteFile).not.toHaveBeenCalled();
      if (via === 'response') expect(summaries()).toEqual([{ superseded: { count: 1, ids: [a.syncId] } }]);
      if (editor === 'dirty') {
        const flush = vi.spyOn(service as any, 'flushDeferredWrite');
        dirtyEditorRegistry.setDirty(a.abs, false);
        await flush.mock.results[0].value;
      }
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('B from the phone\n'));
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect((service as any).heldDeletes.size).toBe(0);
    });
  }

  for (const via of ['broadcast', 'response'] as const) {
    it(`B2 (T6, ${via}): a remote delete of the doc during the hold supersedes it, so the doc is not written back`, async () => {
      const a = await syncedThenRemoved();
      const { holding, release } = holdNextWait();
      const pending = respond({ newFiles: [offer(a.rel, a.content)] });
      await holding;
      // Inside the hold: the still-open tab goes dirty, the phone deletes the doc, the tab is closed unsaved.
      dirtyEditorRegistry.setDirty(a.abs, true);
      if (via === 'broadcast') await (service as any).handleRemoteFileDelete('proj', a.syncId);
      else await respond({ deletedSyncIds: [a.syncId] });
      const flush = vi.spyOn(service as any, 'flushDeferredDelete');
      dirtyEditorRegistry.setDirty(a.abs, false);
      await flush.mock.results[0].value;
      release();
      await pending;
      await expect(stat(a.abs)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual([{ superseded: { count: 1, ids: [a.syncId] } }]);
      expect(stateOf(a.syncId)).toEqual({ baseline: undefined, row: undefined, stamp: undefined, mapped: undefined });
      expect((service as any).heldDeletes.size).toBe(0);
    });
  }

  it('B2 (two responses): a second sync response offering the doc during the hold supersedes the first, and one delete goes out', async () => {
    const a = await syncedThenRemoved();
    const { holding, release } = holdNextWait();
    const first = respond({ newFiles: [offer(a.rel, a.content)] });
    await holding;
    await respond({ newFiles: [offer(a.rel, a.content)] }); // a resync's answer; its own wait passes at once
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    release();
    await first;
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    await expect(stat(a.abs)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(summaries()).toEqual([{ 'deleted-locally': { count: 1, ids: [a.syncId] } }, { superseded: { count: 1, ids: [a.syncId] } }]);
    expect((service as any).heldDeletes.size).toBe(0);
  });

  it('B2 (two holds): a hold released after a newer one replaced it leaves the newer one in place to be superseded', async () => {
    const a = await syncedThenRemoved();
    const first = holdNextWait();
    const fromResponse = respond({ newFiles: [offer(a.rel, a.content)] });
    await first.holding;
    const second = holdNextWait();
    const live = (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content)); // the same version again, live
    await second.holding;
    first.release();
    await fromResponse;
    expect(summaries()).toEqual([{ superseded: { count: 1, ids: [a.syncId] } }]);
    // Inside the live update's hold: the tab goes dirty, the phone deletes the doc, the tab is closed unsaved.
    dirtyEditorRegistry.setDirty(a.abs, true);
    await (service as any).handleRemoteFileDelete('proj', a.syncId);
    const flush = vi.spyOn(service as any, 'flushDeferredDelete');
    dirtyEditorRegistry.setDirty(a.abs, false);
    await flush.mock.results[0].value;
    second.release();
    await live;
    await expect(stat(a.abs)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect((service as any).heldDeletes.size).toBe(0);
  });

  /** The first lstat of `abs` waits until `open()`; every other call, and later ones, pass through. */
  function gateFirstLstat(abs: string): { reached: Promise<void>; open: () => void } {
    let seen = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const previous = fsMock.spies.lstat.getMockImplementation()!;
    fsMock.spies.lstat.mockImplementation(async (q: unknown, ...rest: unknown[]) => {
      if (String(q) === abs && ++seen === 1) { reach(); await gate; }
      return previous(q, ...rest);
    });
    return { reached, open };
  }

  /** A newer copy of `a` cannot be written here: a read-only folder, or a full disk. */
  async function makeUnwritable(a: { abs: string }, how: 'chmod' | 'injected'): Promise<void> {
    if (how === 'chmod') {
      await lock(path.dirname(a.abs), 0o555);
      return;
    }
    const before = fsMock.spies.writeFile.getMockImplementation()!;
    fsMock.spies.writeFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === a.abs) throw nodeError('ENOSPC', 'write', a.abs);
      return before(p, ...rest);
    });
  }

  /**
   * Two offers of the same version A of a doc removed here, whose first looks overlap: the first lstat of the
   * response's look waits until the second offer's look is done and holds. The response's look started first and
   * ends after a newer message about the doc, so it registers no hold (R3-V1) and only the second offer's hold
   * is left. Resolves once the response is done and the second offer's wait is held.
   */
  async function overlappingFirstLooks(a: { rel: string; abs: string; content: string; syncId: string }, via: 'live update' | 'second response') {
    const gate = gateFirstLstat(a.abs);
    const wait = holdNextWait(); // the second offer's wait
    const fromResponse = respond({ newFiles: [offer(a.rel, a.content)] });
    await gate.reached;
    const second = via === 'live update'
      ? (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content))
      : respond({ newFiles: [offer(a.rel, a.content)] }); // a second response: a reconnect, or the wiki marker's resync
    await wait.holding;
    gate.open();
    await fromResponse;
    expect(summaries()).toEqual([{ superseded: { count: 1, ids: [a.syncId] } }]); // the older look holds nothing
    expect((service as any).heldDeletes.size).toBe(1); // the second look's hold is the only one
    return { wait, second };
  }

  for (const via of ['live update', 'second response'] as const)
  for (const [how, skip] of HOWS) {
    it.skipIf(skip)(`B2 (R2-C1, ${via}, ${how}): a newer phone edit that cannot be written here, inside the hold left by overlapping first looks, supersedes it`, async () => {
      const a = await syncedThenRemoved();
      const { wait, second } = await overlappingFirstLooks(a, via);
      await makeUnwritable(a, how);
      expect(await (service as any).writeRemoteFileToDisk('proj', ws, phoneB(a.rel))).toBe('failed');
      wait.release();
      await second;
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect((service as any).heldDeletes.size).toBe(0);
    });
  }

  for (const via of ['live update', 'second response'] as const)
  it(`B2 (R2-C1 control, ${via}): overlapping first looks of the same version send exactly one delete when nothing newer comes`, async () => {
    const a = await syncedThenRemoved();
    const { wait, second } = await overlappingFirstLooks(a, via);
    wait.release();
    await second;
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    await expect(stat(a.abs)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((service as any).heldDeletes.size).toBe(0);
  });

  // R3-V1: a newer message that arrives while an older offer's first look is still running, before its hold
  // exists, has nothing to supersede. The look ends after the message and must not hold or send a delete.
  for (const via of ['response', 'live update'] as const)
  for (const [how, skip] of HOWS) {
    it.skipIf(skip)(`B2 (R3-V1, A via ${via}, ${how}): a newer phone edit that cannot be written here and arrives during the first look of an older offer is not deleted`, async () => {
      const a = await syncedThenRemoved();
      const gate = gateFirstLstat(a.abs);
      const aWait = holdNextWait();
      const fromA = via === 'response'
        ? respond({ newFiles: [offer(a.rel, a.content)] })
        : (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
      await gate.reached; // A's first look has started, nothing is held, and the look is stuck in its read
      await makeUnwritable(a, how);
      // The phone's B: its whole look (start, read, failed write) runs inside A's look.
      expect(await (service as any).writeRemoteFileToDisk('proj', ws, phoneB(a.rel))).toBe('failed');
      gate.open(); // A's look ends: absent, baseline A equals the offered A
      // A build that still holds here waits for `aWait`; release it so the test ends and its assertions fail.
      let holding = false;
      await Promise.race([fromA, aWait.holding.then(() => { holding = true; })]);
      if (holding) { aWait.release(); await fromA; }
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(waits).not.toHaveBeenCalled(); // A held nothing
      expect((service as any).heldDeletes.size).toBe(0);
    });
  }

  for (const via of ['remote delete', 'response deleted ids'] as const)
  it(`B2 (R3-V1, ${via}): the server's delete of a doc that arrives during the first look of an older offer leaves nothing held and sends no delete`, async () => {
    const a = await syncedThenRemoved();
    const gate = gateFirstLstat(a.abs);
    const fromA = respond({ newFiles: [offer(a.rel, a.content)] });
    await gate.reached;
    if (via === 'remote delete') await (service as any).handleRemoteFileDelete('proj', a.syncId);
    else await respond({ deletedSyncIds: [a.syncId] });
    gate.open();
    await fromA;
    expect(waits).not.toHaveBeenCalled(); // A held nothing
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect((service as any).heldDeletes.size).toBe(0);
  });

  it('B2 (R3-V1 control): the same first look with nothing newer in between holds and sends exactly one delete', async () => {
    const a = await syncedThenRemoved();
    const gate = gateFirstLstat(a.abs);
    const fromA = respond({ newFiles: [offer(a.rel, a.content)] });
    await gate.reached;
    gate.open();
    await fromA;
    expect(waits).toHaveBeenCalledTimes(1);
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    expect((service as any).heldDeletes.size).toBe(0);
  });

  it('B2 (R3-V1, exit): the notes of what arrived for a doc go when its project disconnects, or the service shuts down', async () => {
    const a = await syncedThenRemoved();
    await respond({ newFiles: [offer(a.rel, a.content)] }); // one look: a note for the doc
    (service as any).supersedeHeldDelete('other', a.syncId);
    const notes = (service as any).lastMessageAbout as Map<string, number>;
    expect(notes.size).toBe(2);
    (provider as any).disconnect = vi.fn();
    service.disconnectProject('proj');
    expect([...notes.keys()].map((k) => k.split('\0')[0])).toEqual(['other']);
    service.shutdown();
    expect(notes.size).toBe(0);
  });

  // R2-N1 and R3-V2: two projects with a doc at the same relative path have the same syncId. A message
  // about one project's doc is not a newer message about the other's.
  describe('two projects with a doc at the same relative path', () => {
    let ws2: string;
    beforeEach(async () => {
      ws2 = await mkdtemp(path.join(os.tmpdir(), 'pfs-unreadable-2-'));
      extraDirs.push(ws2);
      (service as any)._fileMapCache.set('p2', { fileMap: new Map(), workspacePath: ws2 });
      (service as any).projectStates.set('p2', new Map());
    });
    const respondFor = (projectId: string, extra: Record<string, unknown>) => (service as any).handleSyncResponse(projectId, {
      updatedFiles: [], newFiles: [], deletedSyncIds: [], needFromClient: [], yjsUpdates: [], ...extra,
    });
    /** README.md synced in both projects, then removed in `proj` only. */
    async function bothSynced() {
      const one = await seed('README.md', 'project one\n');
      const abs2 = path.join(ws2, 'README.md');
      await writeFile(abs2, 'project two\n', 'utf-8');
      await (service as any).setBaseline('p2', one.syncId, sha256('project two\n'), T0);
      await rm(one.abs);
      return { one, abs2 };
    }

    it('B2 (R2-N1): project two\'s offer during project one\'s hold does not supersede it', async () => {
      const { one, abs2 } = await bothSynced();
      const hold = holdNextWait();
      const pending = respond({ newFiles: [offer(one.rel, one.content)] });
      await hold.holding;
      await respondFor('p2', { updatedFiles: [offer('README.md', 'project two, edited on the phone\n', Date.now() + 60_000)] });
      hold.release();
      await pending;
      expect(await readFile(abs2, 'utf-8')).toBe('project two, edited on the phone\n');
      expect(provider.deleteFile.mock.calls).toEqual([['proj', one.syncId]]);
      expect((service as any).heldDeletes.size).toBe(0);
    });

    it('B2 (R3-V2): project two\'s look, started during project one\'s first look, does not stop project one\'s delete, nor does one\'s hold replace two\'s', async () => {
      const { one, abs2 } = await bothSynced();
      await rm(abs2); // removed in both
      const gate = gateFirstLstat(one.abs);
      const twoWait = holdNextWait(); // project two's look finishes first and holds first
      const oneWait = holdNextWait();
      const fromOne = respond({ newFiles: [offer(one.rel, 'project one\n')] });
      await gate.reached;
      const fromTwo = respondFor('p2', { newFiles: [offer('README.md', 'project two\n')] });
      await twoWait.holding;
      gate.open();
      await oneWait.holding;
      expect((service as any).heldDeletes.size).toBe(2);
      oneWait.release();
      twoWait.release();
      await fromOne;
      await fromTwo;
      expect(provider.deleteFile.mock.calls.map(([p]) => p).sort()).toEqual(['p2', 'proj']);
      expect((service as any).heldDeletes.size).toBe(0);
    });
  });

  it('B2 (exit): a live update\'s hold that nothing superseded is released once its re-check has sent the delete', async () => {
    const a = await syncedThenRemoved();
    await (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
    expect(waits).toHaveBeenCalledTimes(1);
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    expect((service as any).heldDeletes.size).toBe(0);
  });

  it('B2 (next sync): a delete left at the re-check for a dirty editor goes out at the next sync once the editor is clean', async () => {
    const a = await syncedThenRemoved();
    const { holding, release } = holdNextWait();
    const pending = respond({ newFiles: [offer(a.rel, a.content)] });
    await holding;
    dirtyEditorRegistry.setDirty(a.abs, true);
    release();
    await pending;
    expect(summaries()).toEqual([{ 'dirty-at-recheck': { count: 1, ids: [a.syncId] } }]);
    expect((service as any).deferredRemoteWrites.size).toBe(0);
    dirtyEditorRegistry.setDirty(a.abs, false);
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('A\n'));

    await respond({ newFiles: [offer(a.rel, a.content)] });
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    expect((service as any).heldDeletes.size).toBe(0);
  });

  // Watcher deletes go through the same per-doc supersession and held re-check as the sync-response path.
  for (const [how, skip] of HOWS) {
    it.skipIf(skip)(`W-1 (probe, ${how}): a newer phone edit that cannot be written here and arrives while an unlink is probed is not deleted`, async () => {
      const a = await syncedThenRemoved();
      const gate = gateFirstLstat(a.abs);
      const deleted = service.handleFileDeletedByPath(a.abs, ws, 'proj');
      await gate.reached;
      await makeUnwritable(a, how);
      expect(await (service as any).writeRemoteFileToDisk('proj', ws, phoneB(a.rel))).toBe('failed');
      gate.open();
      await deleted;
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect((service as any).heldDeletes.size).toBe(0);
      expect((service as any).localDeleteChecks.size).toBe(0);
    });

    it.skipIf(skip)(`W-1 (wait, ${how}): a newer phone edit that cannot be written here and arrives during the unlink's re-check wait is not deleted`, async () => {
      const a = await syncedThenRemoved();
      const hold = holdNextWait();
      const deleted = service.handleFileDeletedByPath(a.abs, ws, 'proj');
      // A build without a wait sends the delete at once; then `holding` never comes.
      let holding = false;
      await Promise.race([deleted, hold.holding.then(() => { holding = true; })]);
      expect(holding).toBe(true);
      await makeUnwritable(a, how);
      expect(await (service as any).writeRemoteFileToDisk('proj', ws, phoneB(a.rel))).toBe('failed');
      hold.release();
      await deleted;
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect((service as any).heldDeletes.size).toBe(0);
    });
  }

  it('W-1 (wait): a doc that is back when the unlink\'s re-check wait ends sends no delete; with nothing in between, one wait and one delete', async () => {
    const a = await syncedThenRemoved();
    waits.mockImplementationOnce(async () => { await writeFile(a.abs, a.content, 'utf-8'); }); // a safe save lands in the wait
    await service.handleFileDeletedByPath(a.abs, ws, 'proj');
    expect(waits).toHaveBeenCalledTimes(1);
    expect(provider.deleteFile).not.toHaveBeenCalled();
    expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256(a.content));

    await rm(a.abs);
    await service.handleFileDeletedByPath(a.abs, ws, 'proj');
    expect(waits).toHaveBeenCalledTimes(2);
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    expect((service as any).heldDeletes.size).toBe(0);
  });

  it('W-2: of two overlapping unlink checks of a doc, the older one sends no delete after a later save is pushed', async () => {
    const a = await syncedThenRemoved();
    const probe = holdProbe(a.abs, 1); // the older check saw the doc gone, and answers late
    const older = service.handleFileDeletedByPath(a.abs, ws, 'proj');
    await probe.reached;
    await service.handleFileDeletedByPath(a.abs, ws, 'proj'); // a second unlink: confirmed, one delete
    expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    await writeFile(a.abs, 'A again\n', 'utf-8');
    await service.handleFileSaved(a.abs, ws, 'proj');
    probe.release();
    await older;
    expect(provider.pushFileContent).toHaveBeenCalledTimes(1);
    const pushedAt = provider.pushFileContent.mock.invocationCallOrder[0];
    expect(provider.deleteFile.mock.invocationCallOrder.filter((order) => order > pushedAt)).toEqual([]);
    expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('A again\n'));
    expect(stateOf(a.syncId).mapped).toBe(a.abs);
    expect((service as any).localDeleteChecks.size).toBe(0);
  });

  // L: a disconnect or shutdown ends every operation of the project still running: a hold, an unlink check, a
  // look. A `fileDelete` sent to a disconnected provider is queued and replayed on reconnect, where it carries
  // no version and would remove whatever newer copy the server got meanwhile.
  for (const end of ['disconnect', 'shutdown'] as const) {
    const ending = () => {
      if (end === 'disconnect') { (provider as any).disconnect = vi.fn(); service.disconnectProject('proj'); }
      else service.shutdown();
    };

    it(`L-1 (watcher wait, ${end}): an unlink held for its re-check across a ${end} sends no delete`, async () => {
      const a = await syncedThenRemoved();
      const hold = holdNextWait();
      const deleted = service.handleFileDeletedByPath(a.abs, ws, 'proj');
      await hold.holding;
      ending();
      hold.release();
      await deleted;
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect((service as any).heldDeletes.size).toBe(0);
      expect((service as any).localDeleteChecks.size).toBe(0);
    });

    it(`L-1 (watcher probe, ${end}): an unlink whose probe spans a ${end} sends no delete`, async () => {
      const a = await syncedThenRemoved();
      const gate = gateFirstLstat(a.abs);
      const deleted = service.handleFileDeletedByPath(a.abs, ws, 'proj');
      await gate.reached;
      ending();
      gate.open();
      await deleted;
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(waits).not.toHaveBeenCalled();
    });

    for (const via of ['response', 'live update'] as const) {
      it(`L-2 (${via}, ${end}): a delete an offer held across a ${end} is neither sent nor turned into a write`, async () => {
        const a = await syncedThenRemoved();
        const hold = holdNextWait();
        const pending = via === 'response'
          ? respond({ newFiles: [offer(a.rel, a.content)] })
          : (service as any).handleRemoteFileUpdate('proj', offer(a.rel, a.content));
        await hold.holding;
        ending();
        hold.release();
        await pending;
        expect(provider.deleteFile).not.toHaveBeenCalled();
        await expect(stat(a.abs)).rejects.toMatchObject({ code: 'ENOENT' });
        expect((service as any).heldDeletes.size).toBe(0);
      });
    }
  }

  it('L-3: a disconnect while a sync response is underway stops the rest of it: no overwrite of a later unpushed edit, no push', async () => {
    const a = await seed(path.join('docs', 'a.md'), 'A\n');
    const b = await seed(path.join('docs', 'b.md'), 'B\n');
    const c = await seed(path.join('docs', 'c.md'), 'C\n');
    await writeFile(b.abs, 'B edited here, not pushed\n', 'utf-8');
    // The response's read of a.md waits until the disconnect.
    let reads = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    fsMock.spies.readFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === a.abs && ++reads === 1) { reach(); await gate; }
      return fsMock.real.readFile(p, ...rest);
    });
    const later = Date.now() + 60_000;
    const pending = respond({
      updatedFiles: [offer(a.rel, 'A from the phone\n', later), offer(b.rel, 'B from the phone\n', later)],
      needFromClient: [c.syncId],
    });
    await reached;
    (provider as any).disconnect = vi.fn();
    service.disconnectProject('proj');
    open();
    await pending;
    expect(await readFile(a.abs, 'utf-8')).toBe('A\n');
    expect(await readFile(b.abs, 'utf-8')).toBe('B edited here, not pushed\n');
    expect(provider.pushFileBatch).not.toHaveBeenCalled();
    expect(provider.pushFileContent).not.toHaveBeenCalled();
    expect(provider.deleteFile).not.toHaveBeenCalled();
  });

  // U: an unknown local copy (a lock, a denied read) that clears with no file event is looked at again on a
  // bounded backoff, and the retry runs the whole guard again. The clock is faked; the fs is real.
  describe('retry of an unknown local copy', () => {
    afterEach(() => { vi.useRealTimers(); });

    /** a.md synced at A, then locked (EBUSY on read) while the phone offers a newer B. */
    async function lockedWhileOffered() {
      const a = await seed(path.join('docs', 'a.md'), 'A\n');
      const hits = failFs('readFile', (p) => p === a.abs, 'EBUSY');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const b = offer(a.rel, 'B from the phone\n', Date.now() + 60_000);
      expect(await (service as any).writeRemoteFileToDisk('proj', ws, b)).toBe('unknown-local');
      expect(hits).toEqual([a.abs]);
      return { a, b, unlock: () => fsMock.spies.readFile.mockImplementation(fsMock.real.readFile) };
    }

    it('U-1: a remote update dropped on EBUSY is written once the lock clears, with no file event and no reconnect', async () => {
      const { a, unlock } = await lockedWhileOffered();
      expect(vi.getTimerCount()).toBe(1);
      unlock();
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      await vi.advanceTimersToNextTimerAsync();
      expect(looks).toHaveBeenCalledTimes(1);
      expect(await looks.mock.results[0].value).toBe('written');
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('B from the phone\n'));
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('U-1 (bounded): a lock that never clears is retried a few times, then left alone, never written or deleted', async () => {
      const { a } = await lockedWhileOffered();
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      while (vi.getTimerCount() > 0 && looks.mock.calls.length < 20) {
        await vi.advanceTimersToNextTimerAsync();
        await looks.mock.results[looks.mock.results.length - 1].value;
      }
      expect(looks.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(looks.mock.calls.length).toBeLessThanOrEqual(6);
      expect(vi.getTimerCount()).toBe(0);
      expect(provider.deleteFile).not.toHaveBeenCalled();
      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      expect(await readFile(a.abs, 'utf-8')).toBe('A\n');
    });

    for (const by of ['a remote delete', 'a newer offer', 'disconnect', 'shutdown'] as const) {
      it(`U-1 (cancel, ${by}): the pending retry is dropped by ${by}`, async () => {
        const { a, unlock } = await lockedWhileOffered();
        expect(vi.getTimerCount()).toBe(1);
        unlock();
        if (by === 'a remote delete') await (service as any).handleRemoteFileDelete('proj', a.syncId);
        else if (by === 'a newer offer') expect(await (service as any).writeRemoteFileToDisk('proj', ws, offer(a.rel, 'C\n', Date.now() + 120_000))).toBe('written');
        else if (by === 'disconnect') { (provider as any).disconnect = vi.fn(); service.disconnectProject('proj'); }
        else service.shutdown();
        const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
        await vi.runAllTimersAsync();
        expect(looks).not.toHaveBeenCalled();
        expect(await readFile(a.abs, 'utf-8')).toBe(by === 'a newer offer' ? 'C\n' : 'A\n');
      });
    }

    it('U-3: a local save after the EBUSY drops the pending retry, so the older phone copy does not replace the save', async () => {
      const { a, unlock } = await lockedWhileOffered();
      unlock();
      await writeFile(a.abs, 'C saved here\n', 'utf-8');
      await service.handleFileSaved(a.abs, ws, 'proj');
      expect(provider.pushFileContent).toHaveBeenCalledTimes(1);
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('C saved here\n'));
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      await vi.runAllTimersAsync();
      for (const r of looks.mock.results) await r.value;
      expect(await readFile(a.abs, 'utf-8')).toBe('C saved here\n');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('C saved here\n'));
    });

    it('U-4: a save that leaves the doc at its baseline keeps the pending retry, so the phone copy still lands', async () => {
      const { a, unlock } = await lockedWhileOffered();
      unlock();
      await service.handleFileSaved(a.abs, ws, 'proj'); // a re-save of the unchanged A: nothing to push
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      await vi.advanceTimersToNextTimerAsync();
      expect(await looks.mock.results[0].value).toBe('written');
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
    });

    /**
     * A remote write of the phone's B that has read A (the baseline) and waits at its mkdir, and a save of the doc
     * that starts meanwhile and waits at its first stat until the write is done. Returns both, and the write's outcome.
     */
    async function writeAtMkdirAcrossSave(saved: string | null) {
      vi.useRealTimers();
      const a = await seed(path.join('docs', 'a.md'), 'A\n');
      const gateAt = (call: 'mkdir' | 'stat', target: string) => {
        let seen = 0;
        let open!: () => void;
        const gate = new Promise<void>((resolve) => { open = resolve; });
        let reach!: () => void;
        const reached = new Promise<void>((resolve) => { reach = resolve; });
        const previous = fsMock.spies[call].getMockImplementation()!;
        fsMock.spies[call].mockImplementation(async (p: unknown, ...rest: unknown[]) => {
          if (String(p) === target && ++seen === 1) { reach(); await gate; }
          return previous(p, ...rest);
        });
        return { reached, open };
      };
      const mkdirGate = gateAt('mkdir', path.dirname(a.abs));
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      const writing = (service as any).writeRemoteFileToDisk('proj', ws, offer(a.rel, 'B from the phone\n', Date.now() + 60_000));
      await mkdirGate.reached;
      if (saved !== null) await writeFile(a.abs, saved, 'utf-8');
      const statGate = gateAt('stat', a.abs);
      const saving = service.handleFileSaved(a.abs, ws, 'proj');
      mkdirGate.open();
      const outcome = await writing;
      statGate.open();
      await saving;
      return { a, outcome, looks };
    }

    it('U-5: a changed save that starts while an older remote write waits at its mkdir is kept and pushed', async () => {
      const { a, outcome } = await writeAtMkdirAcrossSave('C saved here\n');
      expect(outcome).toBe('superseded');
      expect(await readFile(a.abs, 'utf-8')).toBe('C saved here\n');
      expect(provider.pushFileContent).toHaveBeenCalledTimes(1);
      expect(provider.pushFileContent.mock.calls[0][2]).toBe('C saved here\n');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('C saved here\n'));
    });

    it('U-5 (unchanged): an unchanged save that starts while a remote write waits at its mkdir lets the write run again after it', async () => {
      const { a, outcome, looks } = await writeAtMkdirAcrossSave(null);
      expect(outcome).toBe('superseded');
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(looks).toHaveBeenCalledTimes(2));
      expect(await looks.mock.results[1].value).toBe('written');
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
    });

    it('U-3 (in flight): a local save while the retry reads the doc stops the retry before it writes', async () => {
      const { a, unlock } = await lockedWhileOffered();
      unlock();
      // The retry's read of the doc waits until the save is pushed; it then reads the saved C.
      let reads = 0;
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      fsMock.spies.readFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
        if (String(p) === a.abs && ++reads === 1) { reach(); await gate; }
        return fsMock.real.readFile(p, ...rest);
      });
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      await vi.advanceTimersToNextTimerAsync();
      await reached;
      await writeFile(a.abs, 'C saved here\n', 'utf-8');
      await service.handleFileSaved(a.abs, ws, 'proj');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('C saved here\n'));
      open();
      expect(await looks.mock.results[0].value).toBe('superseded');
      expect(await readFile(a.abs, 'utf-8')).toBe('C saved here\n');
      expect(stateOf(a.syncId).baseline?.contentHash).toBe(sha256('C saved here\n'));
    });

    it('U-2: a deferred remote delete that met EBUSY when the editor became clean is resolved once the lock clears', async () => {
      const a = await seed(path.join('docs', 'a.md'), 'A\n');
      await writeFile(a.abs, 'A edited here\n', 'utf-8'); // a saved local edit: local wins over the delete, and is re-pushed
      dirtyEditorRegistry.setDirty(a.abs, true);
      await (service as any).handleRemoteFileDelete('proj', a.syncId);
      expect((service as any).deferredRemoteDeletes.has(a.abs)).toBe(true);
      const hits = failFs('readFile', (p) => p === a.abs, 'EBUSY');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const flush = vi.spyOn(service as any, 'flushDeferredDelete');
      dirtyEditorRegistry.setDirty(a.abs, false);
      await flush.mock.results[0].value;
      expect(hits).toEqual([a.abs]);
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      await vi.advanceTimersToNextTimerAsync();
      vi.useRealTimers();
      await vi.waitFor(() => expect(provider.pushFileContent).toHaveBeenCalledTimes(1));
      expect(provider.pushFileContent.mock.calls[0][2]).toBe('A edited here\n');
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });
  });

  it('PM-30: planRemoteWrite decides unknown before any delete or write, and keeps the guards in order', async () => {
    const { planRemoteWrite } = await import('../projectFileSyncLocalState');
    const offered = { contentHash: sha256('R'), lastModifiedAt: 2_000 };
    const at = (hash: string, mtimeMs: number) => ({ kind: 'present' as const, hash, mtimeMs });
    const facts = (local: any, baselineHash: string | undefined, extra: { inWiki?: boolean; movedAway?: boolean } = {}) =>
      ({ local, offered, baselineHash, inWiki: extra.inWiki ?? false, movedAway: extra.movedAway ?? false });
    const table: Array<[string, ReturnType<typeof facts>, string]> = [
      ['unknown, baseline at the offer', facts({ kind: 'unknown' }, sha256('R')), 'leave-unknown'],
      ['unknown, moved away', facts({ kind: 'unknown' }, sha256('R'), { movedAway: true }), 'leave-unknown'],
      ['unknown, in the wiki', facts({ kind: 'unknown' }, undefined, { inWiki: true }), 'leave-unknown'],
      ['present, same content', facts(at(sha256('R'), 1_000), sha256('B')), 'in-sync'],
      ['present, local newer', facts(at(sha256('L'), 3_000), sha256('L')), 'keep-local-newer'],
      ['present, older, diverged from the baseline', facts(at(sha256('L'), 1_000), sha256('B')), 'keep-local-diverged'],
      ['present, older, at the baseline', facts(at(sha256('L'), 1_000), sha256('L')), 'write'],
      ['present, older, never synced', facts(at(sha256('L'), 1_000), undefined), 'write'],
      ['absent, moved away in the wiki', facts({ kind: 'absent' }, sha256('R'), { inWiki: true, movedAway: true }), 'delete-moved-away'],
      ['absent, synced at the offer', facts({ kind: 'absent' }, sha256('R')), 'delete-deleted-locally'],
      ['absent, synced at the offer, in the wiki', facts({ kind: 'absent' }, sha256('R'), { inWiki: true }), 'write'],
      ['absent, edited elsewhere since', facts({ kind: 'absent' }, sha256('B')), 'write'],
      ['absent, never synced', facts({ kind: 'absent' }, undefined), 'write'],
    ];
    expect(table.map(([name, f]) => [name, planRemoteWrite(f)])).toEqual(table.map(([name, , plan]) => [name, plan]));
  });

  // Follow-ups to the #2088 review: the folder identity per app run (S-N1, R2-N3), a newer version that could not
  // be written here (R4-V1), iCloud placeholders (S-N4), the re-push size cap, bounded and shared checks (T-N3,
  // R2-N4), and the mutants no test killed (R4-N2, T-N5). Each title starts with its pre-mortem row.
  describe('doc-sync follow-ups', () => {
    const PAUSE = 'paused, with no deletes, writes or uploads';
    const pauseLines = () => warnings(PAUSE);
    const infos = (needle: string) => info.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(needle));
    const under = (root: string) => (p: string) => p === root || p.startsWith(root + path.sep);
    const writesUnder = (root: string) => fsMock.spies.writeFile.mock.calls.map(([p]) => String(p)).filter(under(root));
    const mkdirsUnder = (root: string) => fsMock.spies.mkdir.mock.calls.map(([p]) => String(p)).filter(under(root));
    const measure = (line: string) => { if (process.env.PFSS_MEASURE_OUT) appendFileSync(process.env.PFSS_MEASURE_OUT, `${line}\n`); };
    const docKey = (syncId: string, projectId = 'proj') => `${projectId}\0${syncId}`;
    const unwrittenOf = (syncId: string, projectId = 'proj') => (service as any).unwritten?.get(docKey(syncId, projectId)) as Map<string, number> | undefined;
    const write = (file: ReturnType<typeof offer>, projectId = 'proj', root = ws) => (service as any).writeRemoteFileToDisk(projectId, root, file);

    beforeEach(() => {
      (provider as any).disconnect = vi.fn();
      (provider as any).connect = vi.fn(async () => {});
    });

    /** ADV-S-2b: the workspace is moved aside, and an app write (mkdir -p) makes its path again. */
    async function replaceRoot(): Promise<void> {
      await rename(ws, `${ws}-moved`);
      await mkdir(path.join(ws, '.nimbalyst', 'trackers'), { recursive: true });
    }

    async function tempDir(prefix: string, base = os.tmpdir()): Promise<string> {
      const dir = await mkdtemp(path.join(base, prefix));
      extraDirs.push(dir);
      return dir;
    }

    /** The first `call` of each path `match` accepts waits until `open()`; `reached(n)` resolves once n paths wait. */
    function gateFirst(call: FsCall, match: (p: string) => boolean) {
      const seen = new Set<string>();
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const waiters: Array<[number, () => void]> = [];
      const previous = fsMock.spies[call].getMockImplementation()!;
      fsMock.spies[call].mockImplementation(async (p: unknown, ...rest: unknown[]) => {
        const q = String(p);
        if (match(q) && !seen.has(q)) {
          seen.add(q);
          for (const [n, resolve] of waiters) if (seen.size >= n) resolve();
          await gate;
        }
        return previous(p, ...rest);
      });
      const reached = (n = 1) => new Promise<void>((resolve) => { if (seen.size >= n) resolve(); else waiters.push([n, resolve]); });
      return { open, reached, waiting: () => seen.size };
    }

    /** Runs every scheduled retry of an unknown local copy (fake timers), waiting for each look's real I/O. */
    async function runAllRetries(looks: MockInstance): Promise<void> {
      for (let i = 0; i < 40 && vi.getTimerCount() > 0; i++) {
        await vi.advanceTimersToNextTimerAsync();
        await Promise.all(looks.mock.results.map((r) => r.value));
      }
    }

    /** `count` docs in docs/, written at T0 and synced by a real first sweep. */
    async function sweptDocs(count: number, folder = 'docs') {
      await mkdir(path.join(ws, folder), { recursive: true });
      const files = Array.from({ length: count }, (_, i) => {
        const rel = path.join(folder, `d${i}.md`);
        return { rel, abs: path.join(ws, rel), syncId: syncIdFromPath(rel), content: `# ${i}\n` };
      });
      for (const f of files) {
        await writeFile(f.abs, f.content);
        await utimes(f.abs, new Date(T0), new Date(T0));
      }
      await (service as any).buildManifest(ws, 'proj', { seedBaseline: true });
      return files;
    }

    // ---- S-N1: the workspace folder's identity, remembered per app run

    it('FU-1 (ADV-S-2b): a workspace moved aside and made again at its path gets no delete and no write, from offers, unlinks, a live update or any retry', async () => {
      const { files } = await syncedFolder();
      await replaceRoot();
      fsMock.spies.writeFile.mockClear();
      fsMock.spies.mkdir.mockClear();
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
        for (const f of files) await service.handleFileDeletedByPath(f.abs, ws, 'proj');
        await (service as any).handleRemoteFileUpdate('proj', phoneB(files[0].rel));
        await runAllRetries(looks);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual([{ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) } }]);
      const outcomes = await Promise.all(looks.mock.results.map((r) => r.value));
      expect(outcomes).toEqual(Array(3 + 2 * 4).fill('unknown-local')); // two offers and the live update, then four retries of each doc
      expect([...writesUnder(ws), ...writesUnder(`${ws}-moved`), ...mkdirsUnder(ws), ...mkdirsUnder(`${ws}-moved`)]).toEqual([]);
      expect(await readdir(path.join(`${ws}-moved`, 'docs'))).toEqual(['a.md', 'b.md']);
      expect(pauseLines()).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32' || !existsSync('/dev/shm'))('FU-2 (a), FU-10 (a): a workspace reached through a link repointed to an empty folder on another filesystem gets no delete and no write', async () => {
      const real = await tempDir('pfs-fu-real-');
      await rm(ws, { recursive: true });
      await symlink(real, ws);
      const { files } = await syncedFolder();
      const shm = await tempDir('pfs-fu-shm-', '/dev/shm');
      await unlink(ws);
      await symlink(shm, ws);
      fsMock.spies.writeFile.mockClear();
      fsMock.spies.mkdir.mockClear();
      await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
      for (const f of files) await service.handleFileDeletedByPath(f.abs, ws, 'proj');
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual([{ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) } }]);
      expect([...writesUnder(ws), ...writesUnder(shm), ...writesUnder(real), ...mkdirsUnder(ws)]).toEqual([]);
      expect(await readdir(shm)).toEqual([]);
      expect(await readdir(path.join(real, 'docs'))).toEqual(['a.md', 'b.md']);
    });

    it('FU-2 (b): docs moved out of an intact workspace (ADV-S-2 as first written) are a real delete, and both deletes go out after one wait', async () => {
      const { docs, files } = await syncedFolder();
      const ext = await tempDir('pfs-fu-ext-');
      await rename(docs, path.join(ext, 'docs'));
      await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
      expect(provider.deleteFile.mock.calls.map(([, id]) => id).sort()).toEqual(files.map((f) => f.syncId).sort());
      expect(waits).toHaveBeenCalledTimes(1);
      expect(pauseLines()).toEqual([]);
    });

    for (const when of ['after the first sweep', 'during the first walk'] as const) {
      it(`FU-3 (${when}): the identity is taken as the first sweep begins, so a later stand-in sends no sync request, no delete and no write`, async () => {
        const docs = [await seed(path.join('docs', 'a.md'), 'A\n'), await seed(path.join('docs', 'b.md'), 'B\n')]; // rows in the baseline table
        const { svc, prov } = newService();
        const builders: Array<(opts: { fullRehash?: boolean }) => Promise<unknown>> = [];
        (prov as any).connect = vi.fn(async (_p: string, build: (opts: { fullRehash?: boolean }) => Promise<unknown>) => { builders.push(build); });
        if (when === 'during the first walk') {
          const previous = fsMock.spies.readdir.getMockImplementation()!;
          let swapped = false;
          fsMock.spies.readdir.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
            if (!swapped && String(p) === ws) {
              swapped = true;
              await replaceRoot();
            }
            return previous(p, ...rest);
          });
        }
        try {
          await svc.syncProject(ws, 'proj');
          expect(builders).toHaveLength(1);
          if (when === 'after the first sweep') await replaceRoot();
          fsMock.spies.writeFile.mockClear();
          fsMock.spies.mkdir.mockClear();
          await expect(builders[0]({})).rejects.toThrow(/replaced/);
          await respond({ newFiles: docs.map((d) => offer(d.rel, d.content)) }, svc);
          for (const d of docs) await svc.handleFileDeletedByPath(d.abs, ws, 'proj');
          expect(prov.deleteFile).not.toHaveBeenCalled();
          expect([...writesUnder(ws), ...mkdirsUnder(ws)]).toEqual([]);
          expect(await readdir(path.join(`${ws}-moved`, 'docs'))).toEqual(['a.md', 'b.md']);
        } finally {
          svc.shutdown();
        }
      });
    }

    it('FU-3 (during a later walk): a stand-in made while a resync walks the folder gives no manifest from that walk', async () => {
      await seed(path.join('docs', 'a.md'), 'A\n');
      const { svc, prov } = newService();
      const builders: Array<(opts: { fullRehash?: boolean }) => Promise<unknown>> = [];
      (prov as any).connect = vi.fn(async (_p: string, build: (opts: { fullRehash?: boolean }) => Promise<unknown>) => { builders.push(build); });
      try {
        await svc.syncProject(ws, 'proj');
        await builders[0]({}); // takes the sweep's manifest
        const previous = fsMock.spies.readdir.getMockImplementation()!;
        let swapped = false;
        fsMock.spies.readdir.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
          if (!swapped && String(p) === ws) {
            swapped = true;
            await replaceRoot();
          }
          return previous(p, ...rest);
        });
        await expect(builders[0]({})).rejects.toThrow(/replaced/);
        expect(swapped).toBe(true);
      } finally {
        svc.shutdown();
      }
    });

    it('FU-4: the pause outlasts more offers, a disconnect and reconnect, and a shutdown and restart of the service', async () => {
      const { files } = await syncedFolder();
      await replaceRoot();
      const connect = vi.fn(async () => {});
      (provider as any).connect = connect;
      fsMock.spies.writeFile.mockClear();
      fsMock.spies.mkdir.mockClear();
      const offers = files.map((f) => offer(f.rel, f.content));
      const unlinks = async () => { for (const f of files) await service.handleFileDeletedByPath(f.abs, ws, 'proj'); };
      await respond({ newFiles: offers });
      await respond({ newFiles: offers });
      await unlinks();
      service.disconnectProject('proj');
      await service.syncProject(ws, 'proj');
      await respond({ newFiles: offers });
      await unlinks();
      service.shutdown();
      (service as any).provider = provider;
      await service.syncProject(ws, 'proj');
      await respond({ newFiles: offers });
      await unlinks();
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual(Array(4).fill({ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) } }));
      expect([...writesUnder(ws), ...mkdirsUnder(ws)]).toEqual([]);
      expect(connect).toHaveBeenCalledTimes(2); // still connected, so the pause can lift when the folder is back
    });

    it('FU-4 (Q8): the pause lifts when the remembered folder is back at its path, logged once, and a later stand-in pauses it again', async () => {
      const { files: [a, b] } = await syncedFolder();
      const both = () => [offer(a.rel, a.content), offer(b.rel, b.content)];
      await replaceRoot();
      await respond({ newFiles: both() });
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(pauseLines()).toHaveLength(1);
      extraDirs.push(`${ws}-standin`);
      await rename(ws, `${ws}-standin`);
      await rename(`${ws}-moved`, ws); // the person puts the folder back
      await rm(a.abs);
      await respond({ newFiles: both() });
      expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
      expect(infos('project sync for it resumes')).toHaveLength(1);
      await replaceRoot();
      await respond({ newFiles: both() });
      expect(provider.deleteFile).toHaveBeenCalledTimes(1);
      expect(pauseLines()).toHaveLength(2);
    });

    it('FU-5: a re-clone holding older copies with newer mtimes is not written over, copied or pushed, from offers or from saves', async () => {
      const { files } = await syncedFolder();
      await replaceRoot();
      await mkdir(path.join(ws, 'docs'));
      for (const f of files) await writeFile(f.abs, `older committed ${f.rel}\n`); // checked out now: newer than the server's
      fsMock.spies.writeFile.mockClear();
      await respond({ updatedFiles: files.map((f) => offer(f.rel, `newer on the server ${f.rel}\n`, T0 + 1000)) });
      for (const f of files) await service.handleFileSaved(f.abs, ws, 'proj');
      expect(summaries()).toEqual([{ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) } }]);
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      expect(provider.pushFileBatch).not.toHaveBeenCalled();
      expect(writesUnder(ws)).toEqual([]);
      expect(await readdir(path.join(ws, 'docs'))).toEqual(['a.md', 'b.md']);
      for (const f of files) expect(stateOf(f.syncId).baseline?.contentHash).toBe(sha256(f.content));
    });

    it('FU-6 (a-d): while paused, a save, pushLocalFileNow and needFromClient push nothing, and the manifest builder builds nothing', async () => {
      const { files } = await syncedFolder();
      await replaceRoot();
      await mkdir(path.join(ws, 'docs'));
      const fresh = path.join(ws, 'docs', 'new.md');
      await writeFile(fresh, 'new here\n');
      await writeFile(files[0].abs, 'older committed copy\n');
      await service.handleFileSaved(fresh, ws, 'proj');
      await service.pushLocalFileNow(fresh, ws, 'proj');
      await respond({ needFromClient: [files[0].syncId] });
      await expect((service as any).buildManifest(ws, 'proj', { seedBaseline: false })).rejects.toThrow(/replaced/);
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      expect(provider.pushFileBatch).not.toHaveBeenCalled();
      expect(stateOf(files[0].syncId).baseline?.contentHash).toBe(sha256(files[0].content));
    });

    it('FU-6 (re-push): a root replaced between a doc\'s look and its re-push pushes nothing from the stand-in', async () => {
      const a = await seed(path.join('docs', 'a.md'), 'A\n');
      await writeFile(a.abs, 'edited here\n'); // mtime now: the local copy is newer than the phone's B
      const repush = (service as any).repushLocalFile.bind(service);
      vi.spyOn(service as any, 'repushLocalFile').mockImplementation(async (...args: unknown[]) => {
        await replaceRoot();
        await mkdir(path.join(ws, 'docs'));
        await writeFile(a.abs, 'stand-in copy\n');
        return repush(...args);
      });
      await respond({ newFiles: [offer(a.rel, 'B from the phone\n', Date.now() - 60_000)] });
      expect((service as any).repushLocalFile).toHaveBeenCalledTimes(1);
      expect(provider.pushFileContent).not.toHaveBeenCalled();
    });

    it('FU-7: a replaced workspace pauses only its own project; another project still deletes, writes and pushes', async () => {
      const ws2 = await tempDir('pfs-fu-two-');
      (service as any)._fileMapCache.set('p2', { fileMap: new Map(), workspacePath: ws2 });
      (service as any).projectStates.set('p2', new Map());
      const { files } = await syncedFolder();
      const two = ['gone.md', 'phone.md', 'saved.md'].map((name) => {
        const rel = path.join('docs', name);
        return { rel, abs: path.join(ws2, rel), syncId: syncIdFromPath(rel), content: `${name}\n` };
      });
      await mkdir(path.join(ws2, 'docs'));
      for (const t of two) {
        await writeFile(t.abs, t.content);
        await utimes(t.abs, new Date(T0), new Date(T0));
      }
      await (service as any).buildManifest(ws2, 'p2', { seedBaseline: true });
      await replaceRoot();
      await rm(two[0].abs);
      await writeFile(two[2].abs, 'saved in project two\n');
      await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
      await (service as any).handleSyncResponse('p2', {
        updatedFiles: [offer(two[1].rel, 'phone edit\n', Date.now())], newFiles: [offer(two[0].rel, two[0].content)], deletedSyncIds: [], needFromClient: [], yjsUpdates: [],
      });
      await service.handleFileSaved(two[2].abs, ws2, 'p2');
      expect(provider.deleteFile.mock.calls).toEqual([['p2', two[0].syncId]]);
      expect(await readFile(two[1].abs, 'utf-8')).toBe('phone edit\n');
      expect(provider.pushFileContent.mock.calls.map(([p, id]) => [p, id])).toEqual([['p2', two[2].syncId]]);
      expect(pauseLines()).toHaveLength(1);
      expect(pauseLines()[0]).toContain(`Workspace ${ws} `);
    });

    for (const call of ['readdir', 'stat'] as const) {
      for (const code of ['EMFILE', 'EACCES', 'EPERM', 'ENOENT'] as const) {
        it(`FU-8 (${call} ${code} once): a root that fails one look reads unknown and does not pause; the next look deletes`, async () => {
          const { files } = await syncedFolder();
          await rm(files[0].abs);
          let calls = 0;
          const previous = fsMock.spies[call].getMockImplementation()!;
          fsMock.spies[call].mockImplementation(async (p: unknown, ...rest: unknown[]) => {
            if (String(p) === ws && calls++ === 0) throw nodeError(code, SYSCALL[call], ws);
            return previous(p, ...rest);
          });
          await respond({ newFiles: [offer(files[0].rel, files[0].content)] });
          expect(provider.deleteFile).not.toHaveBeenCalled();
          await respond({ newFiles: [offer(files[0].rel, files[0].content)] });
          expect(calls).toBeGreaterThanOrEqual(2);
          expect(provider.deleteFile.mock.calls).toEqual([['proj', files[0].syncId]]);
          expect(summaries()).toEqual([{ 'unknown-local': { count: 1, ids: [files[0].syncId] } }, { 'deleted-locally': { count: 1, ids: [files[0].syncId] } }]);
          expect(pauseLines()).toEqual([]);
        });
      }
    }

    it.skipIf(process.platform === 'win32')('FU-9: saves, folder changes, chmod, utimes, a rename away and back and 200 looks keep the identity, and a delete still goes out', async () => {
      const { files } = await syncedFolder();
      const b = files[1].abs;
      await writeFile(`${b}.tmp`, 'atomic save\n');
      await rename(`${b}.tmp`, b);
      await rename(b, `${b}~`);
      await writeFile(b, 'safe save\n');
      await rm(`${b}~`);
      await mkdir(path.join(ws, 'sub', 'deeper'), { recursive: true });
      await rm(path.join(ws, 'sub'), { recursive: true });
      await chmod(ws, 0o700);
      await chmod(ws, 0o755);
      await utimes(ws, new Date(), new Date());
      await rename(ws, `${ws}-moved`);
      await rename(`${ws}-moved`, ws);
      for (let i = 0; i < 200; i++) await service.handleFileDeletedByPath(b, ws, 'proj'); // still there: each look reads the identity
      await rm(files[0].abs);
      await respond({ newFiles: [offer(files[0].rel, files[0].content)] });
      expect(provider.deleteFile.mock.calls).toEqual([['proj', files[0].syncId]]);
      expect(pauseLines()).toEqual([]);
    });

    it('FU-10 (b), FU-11: identities compare exactly as bigints; a device change alone is no stand-in, a birthtime change is, and a zero birthtime leaves it to the inode', async () => {
      const { sameFolder } = await import('../projectFileSyncLocalState');
      const id = (ino: bigint, birthtimeNs = 5n, dev = 1n) => ({ dev, ino, birthtimeNs });
      const drvfs = 170010885933265386n; // a WSL /mnt/c inode, above 2^53
      expect(Number(drvfs)).toBe(Number(drvfs + 1n)); // a Number compare would miss it
      expect([
        sameFolder(id(drvfs), id(drvfs + 1n)),
        sameFolder(id(drvfs), id(drvfs)),
        sameFolder(id(7n, 5n, 1n), id(7n, 5n, 2n)), // a remount (Q2)
        sameFolder(id(7n, 5n), id(7n, 6n)), // ext4 hands the inode back after rm -rf and mkdir (Q3)
        sameFolder(id(7n, 0n), id(7n, 6n)),
        sameFolder(id(7n, 0n, 1n), id(7n, 0n, 9n)), // drvfs reports no birthtime
        sameFolder(id(7n, 0n), id(8n, 0n)),
      ]).toEqual([false, true, true, false, true, true, false]);
    });

    for (const [field, pauses] of [['dev', false], ['birthtimeNs', true], ['ino', true]] as const) {
      it(`FU-11 (${field} changes): ${pauses ? 'the folder is a stand-in and nothing is deleted' : 'a remount with the same inode and birthtime is not a stand-in, and the delete goes out'}`, async (ctx) => {
        if (field === 'birthtimeNs' && (await stat(ws, { bigint: true })).birthtimeNs === 0n) ctx.skip(); // no birthtime on this filesystem
        const { files } = await syncedFolder();
        await rm(files[0].abs);
        const previous = fsMock.spies.stat.getMockImplementation()!;
        fsMock.spies.stat.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
          const real = await previous(p, ...rest);
          if (String(p) !== ws || !(rest[0] as { bigint?: boolean } | undefined)?.bigint) return real;
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { [field]: real[field] + 1n });
        });
        await respond({ newFiles: [offer(files[0].rel, files[0].content)] });
        expect(provider.deleteFile).toHaveBeenCalledTimes(pauses ? 0 : 1);
        expect(pauseLines()).toHaveLength(pauses ? 1 : 0);
      });
    }

    it('FU-12: a paused workspace of 1000 docs logs one line for the pause, naming the workspace, and none per doc', async () => {
      const files = await sweptDocs(1000);
      await replaceRoot();
      warn.mockClear();
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
        await Promise.all(files.map((f) => service.handleFileDeletedByPath(f.abs, ws, 'proj')));
        await vi.advanceTimersByTimeAsync(2_000); // the first retry of every doc
        await Promise.all(looks.mock.results.map((r) => r.value));
        expect(looks).toHaveBeenCalledTimes(2000);
      } finally {
        vi.useRealTimers();
      }
      expect(provider.deleteFile).not.toHaveBeenCalled();
      const lines = warn.mock.calls.map(([m]) => String(m));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`Workspace ${ws} `);
      expect(lines[0]).toContain('replaced');
      expect(lines[0]).toContain(PAUSE);
      expect(lines[0]).toContain('until that folder is back or the app restarts');
    }, 60_000);

    // ---- R2-N3: a synced folder that is a link, its target's identity remembered per app run

    it.skipIf(process.platform === 'win32')('FU-13 (R2-N3): docs in a folder linked to a mount point that is now empty are left alone by syncs and the watcher, across a disconnect and a shutdown', async () => {
      const { docs, files } = await syncedFolder();
      const ext = await tempDir('pfs-fu-ext-');
      const mount = path.join(ext, 'mnt');
      await rename(docs, mount);
      await symlink(mount, docs);
      const offers = files.map((f) => offer(f.rel, f.content));
      await respond({ newFiles: offers }); // mounted: in sync
      await rename(mount, `${mount}-drive`); // "unmount": the mount point stays, empty
      await mkdir(mount);
      fsMock.spies.writeFile.mockClear();
      fsMock.spies.mkdir.mockClear();
      await respond({ newFiles: offers });
      for (const f of files) await service.handleFileDeletedByPath(f.abs, ws, 'proj');
      service.disconnectProject('proj');
      await (service as any).loadBaseline('proj'); // as the reconnect does
      await respond({ newFiles: offers });
      service.shutdown();
      (service as any).provider = provider;
      await (service as any).loadBaseline('proj');
      await respond({ newFiles: offers });
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual([
        { 'in-sync': { count: 2, ids: files.map((f) => f.syncId) } },
        ...Array(3).fill({ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) } }),
      ]);
      expect([...writesUnder(ext), ...writesUnder(ws), ...mkdirsUnder(ext), ...mkdirsUnder(ws)]).toEqual([]);
      expect(await readdir(mount)).toEqual([]);
      expect(warnings('points to a different folder')).toHaveLength(1);
    });

    /** docs/linked is a link to a checkout holding sub/a.md and sub/b.md, looked at once (in sync). */
    async function linkedCheckout() {
      const ext = await tempDir('pfs-fu-ext-');
      const target = path.join(ext, 'checkout');
      await mkdir(path.join(target, 'sub'), { recursive: true });
      await mkdir(path.join(ws, 'docs'));
      await symlink(target, path.join(ws, 'docs', 'linked'));
      const docs = [await seed(path.join('docs', 'linked', 'sub', 'a.md'), 'A\n'), await seed(path.join('docs', 'linked', 'sub', 'b.md'), 'B\n')];
      await respond({ newFiles: docs.map((d) => offer(d.rel, d.content)) });
      expect(summaries()).toEqual([{ 'in-sync': { count: 2, ids: docs.map((d) => d.syncId) } }]);
      const swap = async () => {
        await rename(target, `${target}-old`);
        await mkdir(path.join(target, 'sub'), { recursive: true });
      };
      return { ext, target, docs, swap };
    }

    for (const shape of ['an empty sub/', 'a sub/ holding only b.md'] as const) {
      it.skipIf(process.platform === 'win32')(`FU-14 (${shape}): a doc below a replaced linked folder is unknown, though a real folder sits between them`, async () => {
        const { docs: [a, b], target, swap } = await linkedCheckout();
        await swap();
        if (shape === 'a sub/ holding only b.md') {
          await writeFile(path.join(target, 'sub', 'b.md'), b.content);
          await utimes(path.join(target, 'sub', 'b.md'), new Date(T0), new Date(T0));
        }
        await respond({ newFiles: [offer(a.rel, a.content), offer(b.rel, b.content)] });
        await service.handleFileDeletedByPath(a.abs, ws, 'proj');
        expect(provider.deleteFile).not.toHaveBeenCalled();
        expect(summaries()[1]).toEqual({ 'unknown-local': { count: 2, ids: [a.syncId, b.syncId] } });
      });
    }

    it.skipIf(process.platform === 'win32')('FU-15: older copies below a replaced linked folder are not written over, copied or pushed when newer versions arrive', async () => {
      const { docs, target, swap } = await linkedCheckout();
      await swap();
      for (const d of docs) await writeFile(path.join(target, 'sub', path.basename(d.rel)), `older ${d.rel}\n`); // mtime now
      fsMock.spies.writeFile.mockClear();
      await respond({ updatedFiles: docs.map((d) => offer(d.rel, `newer ${d.rel}\n`, T0 + 1000)) });
      expect(summaries()[1]).toEqual({ 'unknown-local': { count: 2, ids: docs.map((d) => d.syncId) } });
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      expect(writesUnder(target)).toEqual([]);
      expect(await readdir(path.join(target, 'sub'))).toEqual(['a.md', 'b.md']);
    });

    // ---- S-N4: an iCloud placeholder (macOS "Optimize Mac Storage") is not a delete

    it('FU-16 (a, b): a doc evicted to an iCloud placeholder is not deleted when offered back, nor written when a newer version arrives', async () => {
      const a = await seed(path.join('docs', 'a.md'), '# A\n');
      await rename(a.abs, path.join(ws, 'docs', '.a.md.icloud'));
      fsMock.spies.writeFile.mockClear();
      await respond({ newFiles: [offer(a.rel, a.content)] });
      await respond({ updatedFiles: [offer(a.rel, '# A from the phone\n', Date.now())] });
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual(Array(2).fill({ 'unknown-local': { count: 1, ids: [a.syncId] } }));
      expect(await readdir(path.join(ws, 'docs'))).toEqual(['.a.md.icloud']);
      expect(writesUnder(ws)).toEqual([]);
      expect(warnings(a.rel).filter((m) => m.includes('iCloud'))).toHaveLength(1);
    });

    it('FU-16 (c): the watcher\'s unlink of an evicted doc sends no delete, with the placeholder there at the first look or only by the re-check', async () => {
      const a = await seed(path.join('docs', 'a.md'), '# A\n');
      const b = await seed(path.join('docs', 'b.md'), '# B\n');
      await rename(a.abs, path.join(ws, 'docs', '.a.md.icloud'));
      await service.handleFileDeletedByPath(a.abs, ws, 'proj');
      expect(waits).not.toHaveBeenCalled();
      await rm(b.abs);
      waits.mockImplementationOnce(async () => { await writeFile(path.join(ws, 'docs', '.b.md.icloud'), ''); });
      await service.handleFileDeletedByPath(b.abs, ws, 'proj');
      expect(waits).toHaveBeenCalledTimes(1);
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('FU-17: only the doc\'s own placeholder holds its delete, and a placeholder check that fails leaves the doc alone', async () => {
      const a = await syncedThenRemoved();
      await writeFile(path.join(ws, 'docs', '.other.md.icloud'), '');
      await writeFile(path.join(ws, 'docs', 'a.md.icloud'), '');
      const c = await seed(path.join('docs', 'c.md'), 'C\n');
      await rm(c.abs);
      const hits = failFs('lstat', (p) => p === path.join(ws, 'docs', '.c.md.icloud'), 'EACCES');
      await respond({ newFiles: [offer(a.rel, a.content), offer(c.rel, c.content)] });
      expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
      expect(summaries()).toEqual([{ 'unknown-local': { count: 1, ids: [c.syncId] }, 'deleted-locally': { count: 1, ids: [a.syncId] } }]);
      expect(hits.length).toBeGreaterThan(0);
    });

    // ---- R4-V1: a newer version that could not be written here is never deleted by an older offer's delete

    for (const shape of ['response on an earlier file', 'B handed over before the response', 'B unreadable here'] as const) {
      for (const [how, skip] of HOWS) {
        it.skipIf(skip)(`FU-18 (R4-V1, ${shape}, ${how}): a newer B that cannot be written here is not deleted by the older offer's delete`, async () => {
          const other = await seed('other.md', 'other\n');
          const a = await syncedThenRemoved();
          const docs = path.join(ws, 'docs');
          const phone = phoneB(a.rel);
          const fail = async () => {
            if (shape === 'B unreadable here') {
              if (how === 'chmod') await lock(docs, 0o000);
              else for (const call of ['stat', 'lstat'] as const) failFs(call, (p) => p === a.abs, 'EACCES');
              expect(await write(phone)).toBe('unknown-local');
            } else {
              await makeUnwritable(a, how);
              expect(await write(phone)).toBe('failed');
            }
          };
          const restore = async () => {
            for (const name of fsMock.names) fsMock.spies[name].mockImplementation(fsMock.real[name]);
            await chmod(docs, 0o755);
          };
          if (shape === 'response on an earlier file') {
            const gate = gateFirst('readFile', (p) => p === other.abs);
            const fromResponse = respond({ newFiles: [offer(other.rel, 'other v2\n', Date.now()), offer(a.rel, a.content)] });
            await gate.reached(); // the response is reading other.md; a.md's look has not begun
            await fail();
            await restore();
            gate.open();
            await fromResponse;
          } else {
            await fail();
            await restore();
            await respond({ newFiles: [offer(a.rel, a.content)] });
          }
          expect(provider.deleteFile).not.toHaveBeenCalled();
          await expect(stat(a.abs)).rejects.toMatchObject({ code: 'ENOENT' });
          expect([...(unwrittenOf(a.syncId)?.keys() ?? [])]).toEqual([phone.contentHash]);
        });
      }
    }

    for (const via of ['response', 'live update', 'deferred flush', 'unknown retry'] as const) {
      it(`FU-19 (${via}): with a newer unwritable B recorded, the older A's delete is refused: no hold, no delete, A not written back`, async () => {
        const a = await syncedThenRemoved();
        const phone = phoneB(a.rel);
        await makeUnwritable(a, 'injected');
        expect(await write(phone)).toBe('failed');
        fsMock.spies.writeFile.mockImplementation(fsMock.real.writeFile);
        const holds = vi.spyOn(service as any, 'holdDelete');
        const older = offer(a.rel, a.content);
        if (via === 'response') {
          await respond({ newFiles: [older] });
          expect(summaries()).toEqual([{ 'newer-unwritten': { count: 1, ids: [a.syncId] } }]);
        } else if (via === 'live update') {
          await (service as any).handleRemoteFileUpdate('proj', older);
        } else if (via === 'deferred flush') {
          dirtyEditorRegistry.setDirty(a.abs, true);
          expect(await write(older)).toBe('deferred-dirty');
          const flush = vi.spyOn(service as any, 'flushDeferredWrite');
          dirtyEditorRegistry.setDirty(a.abs, false);
          await flush.mock.results[0].value;
        } else {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          try {
            const hits = failFs('lstat', (p) => p === path.join(ws, 'docs'), 'EIO');
            expect(await write(older)).toBe('unknown-local');
            expect(hits.length).toBeGreaterThan(0);
            fsMock.spies.lstat.mockImplementation(fsMock.real.lstat);
            const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
            await vi.advanceTimersToNextTimerAsync();
            expect(await looks.mock.results[0].value).toBe('newer-unwritten');
          } finally {
            vi.useRealTimers();
          }
        }
        expect(provider.deleteFile).not.toHaveBeenCalled();
        expect(holds).not.toHaveBeenCalled();
        await expect(stat(a.abs)).rejects.toMatchObject({ code: 'ENOENT' });
        expect([...(unwrittenOf(a.syncId)?.keys() ?? [])]).toEqual([phone.contentHash]);
        expect(infos(a.rel).filter((m) => m.includes('newer version'))).toHaveLength(1);
      });
    }

    it('FU-20 (Q6c): a recorded B is kept from deletion even when its timestamp is older than A\'s, as when the phone\'s clock is behind', async () => {
      const a = await syncedThenRemoved();
      await makeUnwritable(a, 'injected');
      expect(await write(offer(a.rel, 'B from the phone\n', T0 - 60_000))).toBe('failed');
      fsMock.spies.writeFile.mockImplementation(fsMock.real.writeFile);
      await respond({ newFiles: [offer(a.rel, a.content, T0)] });
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('FU-19 (Q6a): the person\'s own delete of the doc here still goes out while a newer unwritten B is recorded', async () => {
      const a = await seed(path.join('docs', 'a.md'), 'A\n');
      await makeUnwritable(a, 'injected');
      expect(await write(phoneB(a.rel))).toBe('failed');
      fsMock.spies.writeFile.mockImplementation(fsMock.real.writeFile);
      expect(unwrittenOf(a.syncId)?.size).toBe(1);
      await rm(a.abs);
      await service.handleFileDeletedByPath(a.abs, ws, 'proj');
      expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    });

    const EXITS = ['B written', 'newer C written', 'server delete (response)', 'server delete (live)', 'B found in sync', 'a local save stored', 'disconnect', 'shutdown'] as const;
    for (const exit of EXITS) {
      it(`FU-21 (${exit}): the record of an unwritten B ends, and a later delete of the doc goes out exactly once`, async () => {
        const a = await syncedThenRemoved();
        await makeUnwritable(a, 'injected');
        expect(await write(phoneB(a.rel))).toBe('failed');
        fsMock.spies.writeFile.mockImplementation(fsMock.real.writeFile);
        expect(unwrittenOf(a.syncId)?.size).toBe(1);
        let agreed = offer(a.rel, a.content);
        if (exit === 'B written' || exit === 'newer C written') {
          agreed = exit === 'B written' ? phoneB(a.rel) : offer(a.rel, 'C from the phone\n', Date.now() + 1000);
          expect(await write(agreed)).toBe('written');
          await rm(a.abs);
        } else if (exit === 'server delete (response)') {
          await respond({ deletedSyncIds: [a.syncId] });
        } else if (exit === 'server delete (live)') {
          await (service as any).handleRemoteFileDelete('proj', a.syncId);
        } else if (exit === 'B found in sync') {
          await writeFile(a.abs, 'B from the phone\n');
          expect(await write(phoneB(a.rel))).toBe('in-sync');
          await rm(a.abs);
        } else if (exit === 'a local save stored') {
          (service as any).recentlyWrittenFiles.delete(a.abs); // the failed write's echo window (5 s) has passed
          await writeFile(a.abs, 'saved here\n');
          await service.handleFileSaved(a.abs, ws, 'proj');
          agreed = offer(a.rel, 'saved here\n');
          await rm(a.abs);
        } else {
          if (exit === 'disconnect') service.disconnectProject('proj');
          else {
            service.shutdown();
            (service as any).provider = provider;
          }
          await (service as any).loadBaseline('proj');
        }
        expect(unwrittenOf(a.syncId)).toBeUndefined();
        await respond({ newFiles: [agreed] });
        expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
      });
    }

    it('FU-21 (failed after the bytes landed): a B written whose mtime could not be set is cleared by the next look that finds it in sync', async () => {
      const a = await syncedThenRemoved();
      fsMock.spies.utimes.mockImplementationOnce(async (p: unknown) => { throw nodeError('EPERM', 'utime', String(p)); });
      expect(await write(phoneB(a.rel))).toBe('failed');
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
      expect(await write(phoneB(a.rel))).toBe('in-sync');
      expect(unwrittenOf(a.syncId)).toBeUndefined();
      await rm(a.abs);
      await respond({ newFiles: [offer(a.rel, a.content)] });
      expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
    });

    it('FU-22: the record is kept per project; another project\'s B blocks nothing here, and a write here does not clear it', async () => {
      const ws2 = await tempDir('pfs-fu-two-');
      (service as any)._fileMapCache.set('p2', { fileMap: new Map(), workspacePath: ws2 });
      (service as any).projectStates.set('p2', new Map());
      const rel = path.join('docs', 'a.md');
      const one = await seed(rel, 'A\n');
      await rm(one.abs);
      const abs2 = path.join(ws2, rel);
      await (service as any).setBaseline('p2', one.syncId, sha256('A\n'), T0); // synced in project two too, and gone there
      const before = fsMock.spies.writeFile.getMockImplementation()!;
      fsMock.spies.writeFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
        if (String(p) === abs2) throw nodeError('ENOSPC', 'write', abs2);
        return before(p, ...rest);
      });
      expect(await write(phoneB(rel), 'p2', ws2)).toBe('failed');
      await respond({ newFiles: [offer(rel, 'A\n')] });
      expect(provider.deleteFile.mock.calls).toEqual([['proj', one.syncId]]);
      expect(await write(offer(rel, 'written in project one\n', Date.now()))).toBe('written');
      await (service as any).handleSyncResponse('p2', { updatedFiles: [], newFiles: [offer(rel, 'A\n')], deletedSyncIds: [], needFromClient: [], yjsUpdates: [] });
      expect(provider.deleteFile.mock.calls).toEqual([['proj', one.syncId]]);
    });

    it('FU-22 (disconnect): disconnecting another project keeps this project\'s record, so the older offer here still deletes nothing', async () => {
      const a = await syncedThenRemoved();
      await makeUnwritable(a, 'injected');
      expect(await write(phoneB(a.rel))).toBe('failed');
      fsMock.spies.writeFile.mockImplementation(fsMock.real.writeFile);
      service.disconnectProject('p2');
      expect(unwrittenOf(a.syncId)?.size).toBe(1);
      await respond({ newFiles: [offer(a.rel, a.content)] });
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('FU-23 (Q6b): a newer B deferred for a dirty tab counts as unwritten, so the older A that replaced it in the queue deletes nothing when the tab is discarded', async () => {
      const a = await syncedThenRemoved();
      dirtyEditorRegistry.setDirty(a.abs, true);
      expect(await write(phoneB(a.rel))).toBe('deferred-dirty');
      expect(await write(offer(a.rel, a.content))).toBe('deferred-dirty');
      const flush = vi.spyOn(service as any, 'flushDeferredWrite');
      dirtyEditorRegistry.setDirty(a.abs, false);
      await flush.mock.results[0].value;
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    // ---- T-N3 and R2-N4: bounded, shared checks that weaken nothing

    const openFds = () => readdirSync('/proc/self/fd').length;
    async function peakExtraFds(run: () => Promise<unknown>): Promise<number> {
      const base = openFds();
      let peak = base;
      let done = false;
      const all = run().finally(() => { done = true; });
      while (!done) {
        peak = Math.max(peak, openFds());
        await new Promise((resolve) => setImmediate(resolve));
      }
      await all;
      return peak - base;
    }

    for (const shape of ['absent', 'still present'] as const) {
      it.skipIf(process.platform !== 'linux')(`FU-24 (${shape}, measure): 1000 unlinks in one burst keep the descriptors in flight bounded, and the wait holds no slot`, async () => {
        const { LOCAL_COPY_PROBES_PER_WORKSPACE: bound } = await import('../projectFileSyncLocalState');
        const files = await sweptDocs(1000);
        if (shape === 'absent') await rm(path.join(ws, 'docs'), { recursive: true });
        let inWait = 0;
        let mostInWait = 0;
        waits.mockImplementation(async () => {
          mostInWait = Math.max(mostInWait, ++inWait);
          await new Promise((resolve) => setTimeout(resolve, 20));
          inWait--;
        });
        const startedAt = Date.now();
        const extra = await peakExtraFds(() => Promise.all(files.map((f) => service.handleFileDeletedByPath(f.abs, ws, 'proj'))));
        measure(`FU-24 ${shape}: bound ${bound}, extra fds ${extra}, deletes ${provider.deleteFile.mock.calls.length}, waits ${waits.mock.calls.length}, most waits at once ${mostInWait}, ${Date.now() - startedAt} ms`);
        expect(extra).toBeLessThanOrEqual(bound + 4);
        expect(provider.deleteFile).toHaveBeenCalledTimes(shape === 'absent' ? 1000 : 0);
        if (shape === 'absent') expect(mostInWait).toBeGreaterThan(bound);
      }, 60_000);
    }

    it('FU-25 (measure): a removed 1000-doc folder costs at most one root listing per doc per look, shares the folder checks of the re-check, and keeps each doc\'s own probes', async () => {
      const files = await sweptDocs(1000, path.join('docs', 'deep'));
      await rm(path.join(ws, 'docs'), { recursive: true });
      for (const name of fsMock.names) fsMock.spies[name].mockClear();
      const startedAt = Date.now();
      await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
      const ms = Date.now() - startedAt;
      const paths = (name: (typeof fsMock.names)[number]) => fsMock.spies[name].mock.calls.map(([p]) => String(p));
      const doc = new Set(files.map((f) => f.abs));
      const counts = {
        rootListings: paths('readdir').filter((p) => p === ws).length, opendir: paths('opendir').length,
        lstat: paths('lstat').length, stat: paths('stat').length,
        docStat: paths('stat').filter((p) => doc.has(p)).length, docLstat: paths('lstat').filter((p) => doc.has(p)).length,
        deepLstat: paths('lstat').filter((p) => p === path.join(ws, 'docs', 'deep')).length,
        docsLstat: paths('lstat').filter((p) => p === path.join(ws, 'docs')).length,
      };
      measure(`FU-25: ${ms} ms, waits ${waits.mock.calls.length}, deletes ${provider.deleteFile.mock.calls.length}, fs calls ${JSON.stringify(counts)}`);
      expect(waits).toHaveBeenCalledTimes(1);
      expect(provider.deleteFile).toHaveBeenCalledTimes(1000);
      expect(counts.docStat).toBe(2000);
      expect(counts.docLstat).toBe(2000);
      expect(counts.rootListings).toBeLessThanOrEqual(2000);
      // A Dir handle's completion callback is where Windows crash dumps fault (#2124).
      expect(counts.opendir).toBe(0);
      expect(counts.deepLstat).toBeLessThan(1500);
    }, 60_000);

    it('FU-26 (a): a doc whose probe ends after another doc\'s shared checks is checked again, and a root replaced in between leaves it alone', async () => {
      const { files: [x, y] } = await syncedFolder();
      await rm(x.abs);
      await rm(y.abs);
      const gate = gateFirst('stat', (p) => p === x.abs);
      const yWait = holdNextWait();
      const fromX = service.handleFileDeletedByPath(x.abs, ws, 'proj');
      const fromY = service.handleFileDeletedByPath(y.abs, ws, 'proj');
      await gate.reached();
      await yWait.holding; // y's first look, its shared root and folder checks included, is done
      await replaceRoot();
      gate.open();
      await fromX;
      yWait.release();
      await fromY;
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === 'win32')('FU-26 (a, link): a link target replaced after another doc\'s shared checks leaves a doc whose probe ends later alone', async () => {
      const { docs: [x, y], swap } = await linkedCheckout();
      await rm(x.abs);
      await rm(y.abs);
      const gate = gateFirst('stat', (p) => p === x.abs);
      const yWait = holdNextWait();
      const fromX = service.handleFileDeletedByPath(x.abs, ws, 'proj');
      const fromY = service.handleFileDeletedByPath(y.abs, ws, 'proj');
      await gate.reached();
      await yWait.holding;
      await swap();
      gate.open();
      await fromX;
      yWait.release();
      await fromY;
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('FU-26 (b): a root replaced during the wait is caught by the re-check, which reuses nothing from the first look', async () => {
      const { files } = await syncedFolder();
      for (const f of files) await rm(f.abs);
      waits.mockImplementationOnce(replaceRoot);
      await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(summaries()).toEqual([{ 'unknown-local': { count: 2, ids: files.map((f) => f.syncId) } }]);
    });

    it('FU-26 (c): nothing is reused across bursts; a root replaced between two bursts leaves the second alone', async () => {
      const { files } = await syncedFolder();
      const more = [await seed(path.join('docs', 'c.md'), 'C\n'), await seed(path.join('docs', 'd.md'), 'D\n')];
      for (const f of [...files, ...more]) await rm(f.abs);
      await Promise.all(files.map((f) => service.handleFileDeletedByPath(f.abs, ws, 'proj')));
      expect(provider.deleteFile).toHaveBeenCalledTimes(2);
      await replaceRoot();
      await Promise.all(more.map((f) => service.handleFileDeletedByPath(f.abs, ws, 'proj')));
      expect(provider.deleteFile).toHaveBeenCalledTimes(2);
    });

    /** bound + 50 unlinks of removed docs, with the probes that hold a slot parked. */
    async function boundFull() {
      const { LOCAL_COPY_PROBES_PER_WORKSPACE: bound } = await import('../projectFileSyncLocalState');
      const n = (bound ?? 16) + 50;
      const files = [];
      for (let i = 0; i < n; i++) files.push(await seed(path.join('docs', `q${i}.md`), `# ${i}\n`));
      for (const f of files) await rm(f.abs);
      const gate = gateFirst('stat', (p) => p.startsWith(path.join(ws, 'docs') + path.sep));
      const checks = files.map((f) => service.handleFileDeletedByPath(f.abs, ws, 'proj'));
      await gate.reached(bound ?? n);
      return { files, gate, checks };
    }

    it('FU-27 (a-c): a check still queued for a slot is superseded by a remote offer, a save or a later unlink that arrive meanwhile', async () => {
      const { files, gate, checks } = await boundFull();
      const [pd, pa, pb, pc] = files.slice(-4);
      for (const p of [pd, pa, pb, pc]) expect((service as any).localDeleteChecks.has(p.abs)).toBe(true); // noted when the unlink arrived
      dirtyEditorRegistry.setDirty(pa.abs, true);
      expect(await write(phoneB(pa.rel))).toBe('deferred-dirty');
      await makeUnwritable(pd, 'injected');
      const failedB = write(phoneB(pd.rel)); // its look waits for a slot too, then fails to write
      const save = service.handleFileSaved(pb.abs, ws, 'proj');
      const later = service.handleFileDeletedByPath(pc.abs, ws, 'proj');
      gate.open();
      expect(await failedB).toBe('failed');
      await Promise.all([...checks, save, later]);
      const deleted = provider.deleteFile.mock.calls.map(([, id]) => id);
      expect(deleted).toHaveLength(files.length - 3);
      expect(deleted).not.toContain(pd.syncId);
      expect(deleted).not.toContain(pa.syncId);
      expect(deleted).not.toContain(pb.syncId);
      expect(deleted.filter((id) => id === pc.syncId)).toHaveLength(1);
    });

    it('FU-27 (d): a disconnect ends the checks still queued for a slot, which then send nothing', async () => {
      const { gate, checks } = await boundFull();
      service.disconnectProject('proj');
      gate.open();
      await Promise.all(checks);
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('FU-28 (b): probes hung in one workspace hold up no other project\'s checks', async () => {
      const ws2 = await tempDir('pfs-fu-two-');
      (service as any)._fileMapCache.set('p2', { fileMap: new Map(), workspacePath: ws2 });
      const rel = path.join('docs', 'gone.md');
      await mkdir(path.join(ws2, 'docs'));
      await (service as any).setBaseline('p2', syncIdFromPath(rel), sha256('gone\n'), T0);
      const { gate, checks } = await boundFull(); // every slot of this workspace is held by a probe that does not return
      await service.handleFileDeletedByPath(path.join(ws2, rel), ws2, 'p2');
      expect(provider.deleteFile.mock.calls).toEqual([['p2', syncIdFromPath(rel)]]);
      gate.open();
      await Promise.all(checks);
    });

    it('the re-checks of one response run at most one probe bound at a time, re-push reads and uploads included', async () => {
      const { LOCAL_COPY_PROBES_PER_WORKSPACE: bound } = await import('../projectFileSyncLocalState');
      const files = await sweptDocs(3 * bound);
      await rm(path.join(ws, 'docs'), { recursive: true });
      // During the shared wait the folder comes back with every doc edited here, so each re-check re-pushes it.
      waits.mockImplementationOnce(async () => {
        await mkdir(path.join(ws, 'docs'), { recursive: true });
        for (const f of files) await writeFile(f.abs, `${f.content}edited here\n`);
      });
      let running = 0;
      let peak = 0;
      const look = (service as any).writeRemoteFileToDisk.bind(service);
      vi.spyOn(service as any, 'writeRemoteFileToDisk').mockImplementation(async (...args: unknown[]) => {
        const recheck = typeof args[3] === 'object' && args[3] !== null && !Array.isArray(args[3]);
        if (recheck) peak = Math.max(peak, ++running);
        try {
          return await look(...args);
        } finally {
          if (recheck) running--;
        }
      });
      await respond({ newFiles: files.map((f) => offer(f.rel, f.content)) });
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(provider.pushFileContent.mock.calls.map(([, syncId]) => syncId).sort()).toEqual(files.map((f) => f.syncId).sort());
      expect(peak).toBe(bound);
    });

    it('FU-28 (a): every slot comes back when probes fail, and a later delete still goes out', async () => {
      const { LOCAL_COPY_PROBES_PER_WORKSPACE: bound } = await import('../projectFileSyncLocalState');
      const files = await sweptDocs(2 * bound);
      failFs('stat', (p) => p.startsWith(path.join(ws, 'docs') + path.sep), 'EIO');
      await Promise.all(files.map((f) => service.handleFileDeletedByPath(f.abs, ws, 'proj')));
      fsMock.spies.stat.mockImplementation(fsMock.real.stat);
      await rm(files[0].abs);
      await service.handleFileDeletedByPath(files[0].abs, ws, 'proj');
      expect(provider.deleteFile.mock.calls).toEqual([['proj', files[0].syncId]]);
    });

    // ---- S-N3 (slice 0): the size cap on the re-push path, and one conflict copy per remote version

    /** docs/big.md synced small at A, then grown here past the cap; the server refuses oversized pushes. */
    async function oversizedDoc(body: string) {
      const big = await seed(path.join('docs', 'big.md'), '# Big\n\nsmall once\n');
      await writeFile(big.abs, body); // mtime now
      expect(await (service as any).buildManifest(ws, 'proj', { seedBaseline: false })).toEqual([]);
      provider.pushFileContent.mockImplementation(async (_p: string, syncId: string) => ({ stored: [], rejected: [{ syncId, code: 'file_too_large', message: 'too big' }], unconfirmed: [] }));
      return big;
    }
    const conflictCopies = async () => (await readdir(path.join(ws, 'docs'))).filter((n) => n.includes('(conflict'));
    const BIG_X = `# Big\n\n${'x'.repeat(1_700_000)}\n`;

    for (const [kind, body] of [['x', BIG_X], ['CJK', `# Big\n\n${'漢'.repeat(600_000)}\n`]] as const) {
      it(`FU-29${kind === 'CJK' ? ', FU-30 (a)' : ''} (${kind}): a doc grown past the cap is never re-pushed, and each remote version gets one conflict copy`, async () => {
        const big = await oversizedDoc(body);
        const b = offer(big.rel, '# Big\n\nedited on the phone\n', Date.now() - 60_000);
        for (let resync = 0; resync < 3; resync++) await respond({ newFiles: [b] });
        expect(provider.pushFileContent).not.toHaveBeenCalled();
        const copies = await conflictCopies();
        expect(copies).toHaveLength(1);
        expect(await readFile(path.join(ws, 'docs', copies[0]), 'utf-8')).toBe(b.content);
        expect(await readFile(big.abs, 'utf-8')).toBe(body);
        expect(stateOf(big.syncId).baseline?.contentHash).toBe(sha256(big.content));
        const c = offer(big.rel, '# Big\n\nedited again on the phone\n', Date.now() - 30_000);
        for (let resync = 0; resync < 2; resync++) await respond({ newFiles: [c] });
        expect(await conflictCopies()).toHaveLength(2);
        expect(provider.pushFileContent).not.toHaveBeenCalled();
      });
    }

    it('FU-29 (only oversized): a doc whose offer is the agreed version gets no copy and no push over three resyncs', async () => {
      const big = await oversizedDoc(BIG_X);
      for (let resync = 0; resync < 3; resync++) await respond({ newFiles: [offer(big.rel, big.content, Date.now() - 60_000)] });
      expect(provider.pushFileContent).not.toHaveBeenCalled();
      expect(await conflictCopies()).toEqual([]);
    });

    it('FU-30 (b): once the doc is back under the cap the next refused offer re-pushes it, and the baseline never moved to the unwritten B', async () => {
      const big = await oversizedDoc(BIG_X);
      const b = offer(big.rel, '# Big\n\nedited on the phone\n', Date.now() - 60_000);
      await respond({ newFiles: [b] });
      expect(stateOf(big.syncId).baseline?.contentHash).toBe(sha256(big.content));
      provider.pushFileContent.mockImplementation(ackContent);
      await writeFile(big.abs, '# Big\n\ntrimmed here\n');
      await respond({ newFiles: [b] });
      expect(provider.pushFileContent.mock.calls.map(([, id, content]) => [id, content])).toEqual([[big.syncId, '# Big\n\ntrimmed here\n']]);
      expect(await conflictCopies()).toHaveLength(1);
    });

    it('FU-31 (a): a deferred remote delete that meets an oversized diverged copy does not re-push it', async () => {
      const big = await oversizedDoc(BIG_X);
      dirtyEditorRegistry.setDirty(big.abs, true);
      await (service as any).handleRemoteFileDelete('proj', big.syncId);
      const flush = vi.spyOn(service as any, 'flushDeferredDelete');
      dirtyEditorRegistry.setDirty(big.abs, false);
      await flush.mock.results[0].value;
      expect(provider.pushFileContent).not.toHaveBeenCalled();
    });

    // ---- T-N5: the mutants TE, TF and TG

    it('FU-33 (TE): a save inside the echo window of a remote write still supersedes a held unlink check', async () => {
      const a = await seed(path.join('docs', 'a.md'), 'A\n');
      expect(await write(phoneB(a.rel))).toBe('written'); // the echo window starts
      await rm(a.abs);
      const wait = holdNextWait();
      const check = service.handleFileDeletedByPath(a.abs, ws, 'proj');
      await wait.holding;
      const held = (service as any).localDeleteChecks.get(a.abs);
      await writeFile(a.abs, 'the person saved\n');
      await service.handleFileSaved(a.abs, ws, 'proj');
      expect(held.superseded).toBe(true);
      wait.release();
      await check;
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('FU-33 (TF): a later unlink\'s check outlives the earlier check\'s end, so an unchanged re-save still supersedes it', async () => {
      const a = await syncedThenRemoved();
      const first = holdNextWait();
      const one = service.handleFileDeletedByPath(a.abs, ws, 'proj');
      await first.holding;
      const second = holdNextWait();
      const two = service.handleFileDeletedByPath(a.abs, ws, 'proj');
      await second.holding;
      const later = (service as any).localDeleteChecks.get(a.abs);
      first.release();
      await one;
      await writeFile(a.abs, a.content); // re-saved unchanged
      await service.handleFileSaved(a.abs, ws, 'proj');
      expect(later.superseded).toBe(true);
      second.release();
      await two;
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    for (const [how, skip] of HOWS) {
      it.skipIf(skip)(`FU-33 (TG, ${how}): a later unlink that finds the path unknown still replaces an earlier held check, which then sends nothing`, async () => {
        const a = await syncedThenRemoved();
        const wait = holdNextWait();
        const one = service.handleFileDeletedByPath(a.abs, ws, 'proj');
        await wait.holding;
        const earlier = (service as any).localDeleteChecks.get(a.abs);
        if (how === 'chmod') await lock(path.join(ws, 'docs'), 0o000);
        else for (const call of ['stat', 'lstat'] as const) failFs(call, (p) => p === a.abs, 'EACCES');
        await service.handleFileDeletedByPath(a.abs, ws, 'proj');
        await chmod(path.join(ws, 'docs'), 0o755);
        for (const name of fsMock.names) fsMock.spies[name].mockImplementation(fsMock.real[name]);
        expect(earlier.superseded).toBe(true);
        wait.release();
        await one;
        expect(provider.deleteFile).not.toHaveBeenCalled();
      });
    }

    // ---- ADV-I-1 (round 1, focus I): a push reads the doc between two root checks, and pushes only when both
    // find the folder sync started with. A root that cannot be checked is not verified: nothing is pushed, and
    // nothing is paused, logged or deleted for it.

    const STAND_IN = 'older committed copy from the re-clone\n';
    const pushedContents = () => [
      ...provider.pushFileContent.mock.calls.map((c) => c[2]),
      ...provider.pushFileBatch.mock.calls.flatMap((c) => (c[1] as Array<{ content: string }>).map((f) => f.content)),
    ];
    const isRootIdentityCheck = (p: unknown, rest: unknown[]) => String(p) === ws && (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;

    // The adversary's four repros. On dc73b2144 the first root check of the call came after the read; with the
    // check before the read it is now that one, so with the original back the read is the original's.
    for (const after of ['the stand-in is removed', 'the stand-in is removed and the original put back'] as const) {
      for (const via of ['save', 'needFromClient'] as const) {
        it(`ADV-I-1 (${via}, ${after} at the first root check): the stand-in's content is not pushed`, async () => {
          const { files } = await syncedFolder();
          await replaceRoot();
          await mkdir(path.join(ws, 'docs'));
          await writeFile(files[0].abs, STAND_IN);
          // The pause is already known: a look at the other doc found the stand-in.
          await respond({ newFiles: [offer(files[1].rel, files[1].content)] });
          expect(pauseLines()).toHaveLength(1);
          const previous = fsMock.spies.stat.getMockImplementation()!;
          let swapped = false;
          fsMock.spies.stat.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
            if (!swapped && isRootIdentityCheck(p, rest)) {
              swapped = true;
              await rm(ws, { recursive: true }); // the person deletes the re-clone ...
              if (after !== 'the stand-in is removed') await rename(`${ws}-moved`, ws); // ... and puts the original back
            }
            return previous(p, ...rest);
          });
          if (via === 'save') await service.handleFileSaved(files[0].abs, ws, 'proj');
          else await respond({ needFromClient: [files[0].syncId] });
          expect(swapped).toBe(true);
          expect(pushedContents()).not.toContain(STAND_IN);
          // The original holds the agreed content: a save of it has nothing to push, and the server's request gets it.
          expect(pushedContents()).toEqual(via === 'needFromClient' && after !== 'the stand-in is removed' ? [files[0].content] : []);
        });
      }
    }

    for (const after of ['the stand-in is removed', 'the stand-in is removed and the original put back'] as const) {
      it(`ADV-I-1 (re-push, the stand-in at the path when the re-push begins, ${after} at the first root check): the stand-in's content is not pushed`, async () => {
        const a = await seed(path.join('docs', 'a.md'), 'A\n');
        await writeFile(a.abs, 'L edited here\n'); // diverged from the baseline, older than the phone's B
        await utimes(a.abs, new Date(T0), new Date(T0));
        const original = (service as any).repushLocalFile;
        let swapped = false;
        vi.spyOn(service as any, 'repushLocalFile').mockImplementation(async function (this: unknown, ...args: unknown[]) {
          await rename(ws, `${ws}-moved`); // the re-clone takes the path after the look
          await mkdir(path.join(ws, 'docs'), { recursive: true });
          await fsMock.real.writeFile(a.abs, STAND_IN);
          const previous = fsMock.spies.stat.getMockImplementation()!;
          fsMock.spies.stat.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
            if (!swapped && isRootIdentityCheck(p, rest)) {
              swapped = true;
              await rm(ws, { recursive: true });
              if (after !== 'the stand-in is removed') await rename(`${ws}-moved`, ws);
            }
            return previous(p, ...rest);
          });
          return original.apply(this, args);
        });
        expect(await write(phoneB(a.rel))).toBe('kept-local-diverged');
        expect(swapped).toBe(true);
        expect(pushedContents()).not.toContain(STAND_IN);
        // With the original back before the read, its diverged copy is what the re-push sends.
        expect(pushedContents()).toEqual(after === 'the stand-in is removed' ? [] : ['L edited here\n']);
      });
    }

    /** Right after `abs` is read (the stand-in's bytes), the stand-in is removed and the original put back. */
    function originalBackAfterRead(abs: string): { swapped: () => boolean } {
      let swapped = false;
      const previous = fsMock.spies.readFile.getMockImplementation()!;
      fsMock.spies.readFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
        const result = await previous(p, ...rest);
        if (!swapped && String(p) === abs) {
          swapped = true;
          await rm(ws, { recursive: true });
          await rename(`${ws}-moved`, ws);
        }
        return result;
      });
      return { swapped: () => swapped };
    }

    for (const via of ['save', 'needFromClient', 're-push'] as const) {
      it(`ADV-I-1 (${via}, paused, the original put back right after the doc's read): the stand-in's content is not pushed`, async () => {
        if (via === 're-push') {
          const a = await seed(path.join('docs', 'a.md'), 'A\n');
          await writeFile(a.abs, 'L edited here\n');
          await utimes(a.abs, new Date(T0), new Date(T0));
          const original = (service as any).repushLocalFile;
          vi.spyOn(service as any, 'repushLocalFile').mockImplementation(async function (this: unknown, ...args: unknown[]) {
            await rename(ws, `${ws}-moved`); // the re-clone takes the path after the look
            await mkdir(path.join(ws, 'docs'), { recursive: true });
            await fsMock.real.writeFile(a.abs, STAND_IN);
            originalBackAfterRead(a.abs);
            return original.apply(this, args);
          });
          expect(await write(phoneB(a.rel))).toBe('kept-local-diverged');
        } else {
          const { files } = await syncedFolder();
          await replaceRoot();
          await mkdir(path.join(ws, 'docs'));
          await writeFile(files[0].abs, STAND_IN);
          await respond({ newFiles: [offer(files[1].rel, files[1].content)] });
          expect(pauseLines()).toHaveLength(1);
          originalBackAfterRead(files[0].abs);
          if (via === 'save') await service.handleFileSaved(files[0].abs, ws, 'proj');
          else await respond({ needFromClient: [files[0].syncId] });
        }
        // Checked before the read, the stand-in stops it there; nothing is read, so nothing swaps back.
        expect(pushedContents()).toEqual([]);
      });
    }

    for (const via of ['save', 'needFromClient', 're-push'] as const) {
      it(`ADV-I-1 (${via}, the stand-in takes the path during the read and the root is gone at the check after it): nothing is pushed, nothing pauses, logs or deletes, and the next attempt pushes the original`, async () => {
        const a = await seed(path.join('docs', 'a.md'), 'A\n');
        const local = via === 'needFromClient' ? 'A\n' : 'L edited here\n';
        await writeFile(a.abs, local);
        await utimes(a.abs, new Date(T0), new Date(T0));
        expect(await (service as any).localCopies.rootReplaced(ws)).toBe(false); // remembered, not paused
        let armed = via !== 're-push';
        if (via === 're-push') {
          const original = (service as any).repushLocalFile;
          vi.spyOn(service as any, 'repushLocalFile').mockImplementation(async function (this: unknown, ...args: unknown[]) {
            armed = true;
            return original.apply(this, args);
          });
        }
        let swappedIn = false;
        let removed = false;
        const previousRead = fsMock.spies.readFile.getMockImplementation()!;
        fsMock.spies.readFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
          if (armed && !swappedIn && String(p) === a.abs) {
            swappedIn = true;
            await rename(ws, `${ws}-moved`);
            await mkdir(path.join(ws, 'docs'), { recursive: true });
            await fsMock.real.writeFile(a.abs, STAND_IN);
          }
          return previousRead(p, ...rest);
        });
        const previousStat = fsMock.spies.stat.getMockImplementation()!;
        fsMock.spies.stat.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
          if (swappedIn && !removed && isRootIdentityCheck(p, rest)) {
            removed = true;
            await rm(ws, { recursive: true });
          }
          return previousStat(p, ...rest);
        });
        const attempt = async () => {
          if (via === 'save') await service.handleFileSaved(a.abs, ws, 'proj');
          else if (via === 'needFromClient') await respond({ needFromClient: [a.syncId] });
          else expect(await write(phoneB(a.rel))).toBe('kept-local-diverged');
        };
        await attempt();
        expect(removed).toBe(true);
        expect(pushedContents()).toEqual([]);
        expect(pauseLines()).toEqual([]);
        // Only the re-push look's own refusal and conflict-copy lines.
        expect(warn.mock.calls.map(([m]) => String(m)).filter((m) => !m.includes('Refusing remote overwrite') && !m.includes('kept the remote version'))).toEqual([]);
        expect(provider.deleteFile).not.toHaveBeenCalled();
        // The original is back: the next attempt pushes its content, with no pause line and no resume line.
        for (const name of fsMock.names) fsMock.spies[name].mockImplementation(fsMock.real[name]);
        await rename(`${ws}-moved`, ws);
        (service as any).recentlyWrittenFiles.clear();
        await attempt();
        expect(pushedContents()).toEqual([local]);
        expect(pauseLines()).toEqual([]);
        expect(infos('resumes')).toEqual([]);
      });
    }

    // ---- ADV-V1 (round 1, focus V): a newer version is recorded from its first look, so an older offer's look
    // that overtakes it (and so leaves it unwritten) plans no delete that would remove it.

    /** The first mkdir of `dir` waits until `open()`; `reached` resolves when it does. */
    function gateMkdir(dir: string) {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      let seen = false;
      const previous = fsMock.spies.mkdir.getMockImplementation()!;
      fsMock.spies.mkdir.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
        if (!seen && String(p) === dir) { seen = true; reach(); await gate; }
        return previous(p, ...rest);
      });
      return { reached, open };
    }

    it('ADV-V1 (a, B handed over first, no gate): a newer B whose look is still running when the older A\'s look begins is not deleted by A\'s delete', async () => {
      const a = await syncedThenRemoved();
      const phone = phoneB(a.rel);
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      // The provider hands B over (fileContentBroadcast), then the response that was built before B (projectSyncResponse).
      const fromPhone = (service as any).handleRemoteFileUpdate('proj', phone);
      const fromResponse = respond({ newFiles: [offer(a.rel, a.content)] });
      await Promise.all([fromPhone, fromResponse]);
      const outcomes = await Promise.all(looks.mock.results.map((r) => r.value));
      measure(`ADV-V1 (a): outcomes ${JSON.stringify(outcomes)}, deletes ${JSON.stringify(provider.deleteFile.mock.calls)}, record ${JSON.stringify([...(unwrittenOf(a.syncId) ?? [])])}`);
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('ADV-V1 (b, response on an earlier file): a newer B still being looked at when the response reaches the older A is not deleted by A\'s delete', async () => {
      const other = await seed('other.md', 'other\n');
      const a = await syncedThenRemoved();
      const phone = phoneB(a.rel);
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      const onOther = gateFirst('readFile', (p) => p === other.abs);
      const fromResponse = respond({ newFiles: [offer(other.rel, 'other v2\n', Date.now()), offer(a.rel, a.content)] });
      await onOther.reached(); // the response is on other.md; a.md's look has not begun
      const bWrite = gateMkdir(path.dirname(a.abs));
      const fromPhone = (service as any).handleRemoteFileUpdate('proj', phone);
      await bWrite.reached; // B has read, planned 'write', and is making the folder
      onOther.open(); // the response moves on to A
      await new Promise((resolve) => setTimeout(resolve, 50));
      bWrite.open();
      await Promise.all([fromPhone, fromResponse]);
      const outcomes = await Promise.all(looks.mock.results.map((r) => r.value));
      measure(`ADV-V1 (b): outcomes ${JSON.stringify(outcomes)}, deletes ${JSON.stringify(provider.deleteFile.mock.calls)}`);
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });

    it('ADV-V1 (deferred flush): the older A, deferred for a dirty tab and flushed while B\'s look runs, deletes nothing', async () => {
      const a = await syncedThenRemoved(); // the tab still shows the doc that was removed on disk
      const phone = phoneB(a.rel);
      const bWrite = gateMkdir(path.dirname(a.abs));
      const fromPhone = (service as any).handleRemoteFileUpdate('proj', phone);
      await bWrite.reached; // B has read, planned 'write', and is making the folder
      dirtyEditorRegistry.setDirty(a.abs, true);
      expect(await write(offer(a.rel, a.content))).toBe('deferred-dirty'); // the response's older A
      const flush = vi.spyOn(service as any, 'flushDeferredWrite');
      dirtyEditorRegistry.setDirty(a.abs, false); // the tab is discarded: A's look begins while B's still runs
      expect(await flush.mock.results[0].value).toBeUndefined();
      bWrite.open();
      expect(await fromPhone).toBeUndefined();
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect([...(unwrittenOf(a.syncId)?.keys() ?? [])]).toEqual([phone.contentHash]);
      expect(infos(a.rel).filter((m) => m.includes('newer version'))).toHaveLength(1);
    });

    it('ADV-V2 (control): B written before A\'s look begins; A finds B and deletes nothing', async () => {
      const a = await syncedThenRemoved();
      await (service as any).handleRemoteFileUpdate('proj', phoneB(a.rel));
      await respond({ newFiles: [offer(a.rel, a.content)] });
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
    });

    it('ADV-V4: the record of a deferred B does not hold the person\'s own delete, and a discard after it writes nothing back', async () => {
      const a = await seed(path.join('docs', 'a.md'), 'A\n');
      dirtyEditorRegistry.setDirty(a.abs, true);
      expect(await write(phoneB(a.rel))).toBe('deferred-dirty');
      expect(unwrittenOf(a.syncId)?.size).toBe(1);
      await rm(a.abs);
      await service.handleFileDeletedByPath(a.abs, ws, 'proj');
      expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
      expect(unwrittenOf(a.syncId)).toBeUndefined();
    });

    /** ADV-V1 (a) again: B's look is overtaken by the older A's, so B stays recorded and A deletes nothing. */
    async function overtakenB() {
      const a = await syncedThenRemoved();
      const phone = phoneB(a.rel);
      await Promise.all([(service as any).handleRemoteFileUpdate('proj', phone), respond({ newFiles: [offer(a.rel, a.content)] })]);
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect([...(unwrittenOf(a.syncId)?.keys() ?? [])]).toEqual([phone.contentHash]);
      return a;
    }

    const OVERTAKEN_EXITS = ['B written', 'a newer C written', 'B found in sync', 'a local save stored', 'server delete (response)', 'server delete (live)', 'disconnect', 'the person\'s own delete'] as const;
    for (const exit of OVERTAKEN_EXITS) {
      it(`ADV-V1 (exit: ${exit}): the record of an overtaken B ends, and a later delete of the doc goes out exactly once`, async () => {
        const a = await overtakenB();
        let agreed = offer(a.rel, a.content);
        if (exit === 'B written') {
          agreed = phoneB(a.rel);
          expect(await write(agreed)).toBe('written');
          await rm(a.abs);
        } else if (exit === 'a newer C written') {
          // B was noted before C's look began, so writing C ends it (SPEC: "or a newer one").
          agreed = offer(a.rel, 'C from the phone\n', Date.now());
          expect(await write(agreed)).toBe('written');
          await rm(a.abs);
        } else if (exit === 'B found in sync') {
          await writeFile(a.abs, 'B from the phone\n');
          expect(await write(phoneB(a.rel))).toBe('in-sync'); // the baseline stays at A
          await rm(a.abs);
        } else if (exit === 'a local save stored') {
          await writeFile(a.abs, 'saved here\n');
          await service.handleFileSaved(a.abs, ws, 'proj');
          agreed = offer(a.rel, 'saved here\n');
          await rm(a.abs);
        } else if (exit === 'server delete (response)') {
          await respond({ deletedSyncIds: [a.syncId] });
        } else if (exit === 'server delete (live)') {
          await (service as any).handleRemoteFileDelete('proj', a.syncId);
        } else if (exit === 'disconnect') {
          service.disconnectProject('proj');
          await (service as any).loadBaseline('proj');
        } else {
          await service.handleFileDeletedByPath(a.abs, ws, 'proj'); // Q6a: never held by the record
          expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
          expect(unwrittenOf(a.syncId)).toBeUndefined();
          return;
        }
        expect(unwrittenOf(a.syncId)).toBeUndefined();
        await respond({ newFiles: [agreed] });
        expect(provider.deleteFile.mock.calls).toEqual([['proj', a.syncId]]);
      });
    }

    it('ADV-V1 (ordinary looks): a version written, found in sync, or refused with its re-push stored is not left recorded, so each later delete goes out', async () => {
      const written = await seed(path.join('docs', 'written.md'), 'W\n');
      const inSync = await seed(path.join('docs', 'in-sync.md'), 'S\n');
      const kept = await seed(path.join('docs', 'kept.md'), 'K\n');
      const fresh = offer(path.join('docs', 'new.md'), 'new from the phone\n', Date.now());
      await writeFile(inSync.abs, 'S2\n');
      await writeFile(kept.abs, 'K edited here\n');
      await utimes(kept.abs, new Date(T0), new Date(T0));
      const offers = [offer(written.rel, 'W2\n', Date.now()), offer(inSync.rel, 'S2\n', Date.now()), offer(kept.rel, 'K2 from the phone\n', Date.now()), fresh];
      expect(await Promise.all(offers.map((o) => write(o)))).toEqual(['written', 'in-sync', 'kept-local-diverged', 'written']);
      for (const o of offers) expect(unwrittenOf(o.syncId)).toBeUndefined();
      // Each doc removed here with no per-file unlink, then offered back at its baseline (an in-sync look keeps S).
      const agreedNow = [offer(written.rel, 'W2\n'), offer(inSync.rel, 'S\n'), offer(kept.rel, 'K edited here\n'), fresh];
      await rm(path.join(ws, 'docs'), { recursive: true });
      await respond({ newFiles: agreedNow });
      expect(provider.deleteFile.mock.calls.map(([, id]) => id).sort()).toEqual(agreedNow.map((o) => o.syncId).sort());
    });

    // ADV-R2-1: a baseline that settles an older version must not end the record of a newer one whose look began
    // after the older one's. The reviewer's repros X1 and X5 (reviews/sync-followups/r2/repros/r2-attacks.patch).

    it('ADV-R2-1 (X1): a newer B handed over first is not deleted when the same response confirms an older push L of the doc and offers L back; the next offer of B writes it and ends the record', async () => {
      // a.md synced at A. This desktop saved L and pushed it; the ack was lost, so L is unconfirmed and the
      // baseline is still A. The doc was then removed here with no per-file unlink reaching sync. On reconnect the
      // server, holding L, builds a response that confirms L and offers L back (the manifest lacks the doc). The
      // phone saves B just after that, and B's broadcast is handed over first, as in ADV-V1 (a).
      const a = await syncedThenRemoved();
      const L = 'L saved here, ack lost\n';
      const phone = phoneB(a.rel);
      const looks = vi.spyOn(service as any, 'writeRemoteFileToDisk');
      const fromPhone = (service as any).handleRemoteFileUpdate('proj', phone);
      const recordAtResponse = [...(unwrittenOf(a.syncId)?.keys() ?? [])];
      const fromResponse = respond({
        confirmedPushes: [{ syncId: a.syncId, contentHash: sha256(L), lastModifiedAt: T0 + 1000 }],
        newFiles: [offer(a.rel, L, T0 + 1000)],
      });
      await Promise.all([fromPhone, fromResponse]);
      const outcomes = await Promise.all(looks.mock.results.map((r) => r.value));
      measure(`ADV-R2-1 X1: record when the response began ${JSON.stringify(recordAtResponse.map((h) => h === phone.contentHash ? 'B' : h))}, outcomes ${JSON.stringify(outcomes)}, deletes ${JSON.stringify(provider.deleteFile.mock.calls)}, record after ${JSON.stringify([...(unwrittenOf(a.syncId)?.keys() ?? [])])}`);
      expect(recordAtResponse).toEqual([phone.contentHash]);
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect([...(unwrittenOf(a.syncId)?.keys() ?? [])]).toEqual([phone.contentHash]);
      // The exit: the next sync offers the server's B, which is written, and the record ends.
      expect(await write(phone)).toBe('written');
      expect(await readFile(a.abs, 'utf-8')).toBe('B from the phone\n');
      expect(unwrittenOf(a.syncId)).toBeUndefined();
    });

    /** The first `call` of `p` after arming waits until `open()`; `reached` resolves when it does. */
    function gateOnce(call: 'stat' | 'utimes', p: string, after?: (rest: unknown[]) => boolean) {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      let seen = false;
      const previous = fsMock.spies[call].getMockImplementation()!;
      fsMock.spies[call].mockImplementation(async (q: unknown, ...rest: unknown[]) => {
        if (!seen && String(q) === p && (after?.(rest) ?? true)) { seen = true; reach(); await gate; }
        return previous(q, ...rest);
      });
      return { reached, open };
    }

    it('ADV-R2-1 (X5): an older A written while the newer B\'s look runs does not end B\'s record, so a delayed offer of A deletes nothing; the next offer of B writes it', async () => {
      const a = await seed(path.join('docs', 'a.md'), 'A0\n'); // synced at A0
      const A = offer(a.rel, 'A from the phone\n', Date.now() - 2000); // the phone's first edit
      const B = offer(a.rel, 'B from the phone\n', Date.now()); // its second edit, a moment later
      // A's look writes its bytes and is at utimes when B's broadcast arrives.
      const aUtimes = gateOnce('utimes', a.abs);
      const lookA = write(A);
      await aUtimes.reached;
      // B's look records B and probes the doc; its probe is slow (held at its stat).
      const bProbe = gateOnce('stat', a.abs, (rest) => (rest[0] as { bigint?: boolean } | undefined)?.bigint !== true);
      const lookB = (service as any).handleRemoteFileUpdate('proj', B);
      await bProbe.reached;
      const recordWhileB = [...(unwrittenOf(a.syncId)?.keys() ?? [])];
      aUtimes.open();
      expect(await lookA).toBe('written'); // the baseline moves to A
      const recordAfterA = [...(unwrittenOf(a.syncId)?.keys() ?? [])];
      await rm(a.abs); // removed here with no per-file unlink reaching sync
      await respond({ newFiles: [A] }); // a delayed (stale) offer of A
      bProbe.open();
      await lookB;
      measure(`ADV-R2-1 X5: record while B ${JSON.stringify(recordWhileB.map((h) => h === B.contentHash ? 'B' : h))}, after A written ${JSON.stringify(recordAfterA.map((h) => h === B.contentHash ? 'B' : h))}, deletes ${JSON.stringify(provider.deleteFile.mock.calls)}, summaries ${JSON.stringify(summaries())}`);
      expect(recordWhileB).toContain(B.contentHash);
      expect(provider.deleteFile).not.toHaveBeenCalled();
      expect(recordAfterA).toEqual([B.contentHash]);
      // The exit: the next sync offers the server's B, which is written, and the record ends.
      expect(await write(B)).toBe('written');
      expect(unwrittenOf(a.syncId)).toBeUndefined();
    });

    it('a push the server stored ends only the records noted before it was sent: a newer B that could not be read here meanwhile is not deleted by a later offer of the pushed version', async () => {
      const a = await seed(path.join('docs', 'a.md'), 'A0\n');
      const L = 'L edited here\n';
      await writeFile(a.abs, L);
      // The needFromClient push of L is in flight (later frames pending) until finish().
      let sent!: () => void;
      const pushSent = new Promise<void>((resolve) => { sent = resolve; });
      let finish!: () => void;
      const pushHeld = new Promise<void>((resolve) => { finish = resolve; });
      provider.pushFileBatch.mockImplementationOnce(async (projectId: string, files: Array<{ syncId: string }>) => {
        sent();
        await pushHeld;
        return ackBatch(projectId, files);
      });
      const fromResponse = respond({ needFromClient: [a.syncId] });
      await pushSent;
      // The phone's newer B arrives meanwhile, and the local copy cannot be read, so B is recorded unwritten.
      const B = phoneB(a.rel);
      failFs('readFile', (p) => p === a.abs, 'EACCES');
      expect(await write(B)).toBe('unknown-local');
      expect([...(unwrittenOf(a.syncId)?.keys() ?? [])]).toEqual([B.contentHash]);
      finish();
      await fromResponse;
      expect([...(unwrittenOf(a.syncId)?.keys() ?? [])]).toEqual([B.contentHash]);
      // Removed here with no unlink reaching sync, then a delayed offer of L, the version this desktop pushed.
      fsMock.spies.readFile.mockImplementation(fsMock.real.readFile);
      await rm(a.abs);
      await respond({ newFiles: [offer(a.rel, L)] });
      expect(provider.deleteFile).not.toHaveBeenCalled();
    });
  });
});
