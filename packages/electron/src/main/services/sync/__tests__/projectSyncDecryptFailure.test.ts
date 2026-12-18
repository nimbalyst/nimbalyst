// @vitest-environment node
/**
 * A project doc whose path or content fails to decrypt is skipped: nothing is
 * written, deleted or pushed for it, its baseline stays, it is logged once, and
 * the next sync offers it again. The real ProjectSyncProvider, on a fake
 * socket, is wired by the service's own initialize() to the real
 * ProjectFileSyncService on a real temporary folder. A field that fails is one
 * encrypted with another key. Each test awaits the provider's message handling
 * and the service work it starts, never a fixed sleep. Row ids (PM-D*) are the
 * pre-mortem's for this fix.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { inspect } from 'util';
import { createHash } from 'crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, utimes, writeFile } from 'fs/promises';

// readFile passes through, so a test can fail or hold one path's read (the EACCES Node gives where chmod cannot: root, Windows).
const { fsMock, buildFsMock } = vi.hoisted(() => {
  const fsMock = { real: null as any, readFile: null as any, module: null as Record<string, unknown> | null };
  const buildFsMock = async (importOriginal: () => Promise<Record<string, any>>) => {
    if (fsMock.module) return fsMock.module;
    const real = await importOriginal();
    fsMock.real = real.readFile;
    fsMock.readFile = vi.fn(real.readFile);
    fsMock.module = { ...real, readFile: fsMock.readFile, default: { ...real.default, readFile: fsMock.readFile } };
    return fsMock.module;
  };
  return { fsMock, buildFsMock };
});
vi.mock('fs/promises', (importOriginal) => buildFsMock(importOriginal as () => Promise<Record<string, any>>));
vi.mock('node:fs/promises', (importOriginal) => buildFsMock(importOriginal as () => Promise<Record<string, any>>));

const syncConfig = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('../../SyncManager', () => ({ getPersonalDocSyncConfig: () => syncConfig.current }));
vi.mock('../../StytchAuthService', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPersonalSessionJwt: () => 'jwt',
}));
const dbQuery = vi.hoisted(() => vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] as unknown[] })));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: { query: dbQuery } }));

import { ProjectFileSyncService } from '../../ProjectFileSyncService';
import { dirtyEditorRegistry } from '../../DirtyEditorRegistry';
import { logger } from '../../../utils/logger';
import { setAesGcmImplementation, webCryptoAesGcm } from '@nimbalyst/runtime/sync/aesGcm';

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  /** Every message sent on any socket, in order. */
  static log: any[] = [];
  static get last(): FakeSocket { return FakeSocket.all[FakeSocket.all.length - 1]; }
  readyState = FakeSocket.OPEN;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeSocket.all.push(this); }
  send(data: string) {
    const msg = JSON.parse(data);
    this.sent.push(msg);
    FakeSocket.log.push(msg);
  }
  close() { this.readyState = 3; }
}

type Field = 'path' | 'title' | 'content';
type Line = { level: 'debug' | 'info' | 'warn' | 'error'; text: string };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** The syncId the service derives for a `/`-separated workspace path: the hash of the native relative path. */
const idOf = (rel: string) => sha256(path.join(...rel.split('/')));
/** The syncId another platform's desktop derives for the same path (the other separator). */
const foreignIdOf = (rel: string) => sha256(path.sep === '/' ? rel.split('/').join('\\') : rel);
/** A native relative path as `/`-separated, for comparisons only. */
const posixRel = (rel: string) => rel.split(path.sep).join('/');
const T0 = Math.floor((Date.now() - 600_000) / 1000) * 1000;
const SERVER_WRITES = ['fileContentPush', 'fileContentBatchPush', 'fileDelete'];

let ws: string;
let service: ProjectFileSyncService;
let provider: any;
let key: CryptoKey;
let wrongKey: CryptoKey;
let pending: Promise<unknown>[];
let lines: Line[];

async function enc(text: string, k: CryptoKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const e = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(text)));
  return { encrypted: Buffer.from(e).toString('base64'), iv: Buffer.from(iv).toString('base64') };
}
async function dec(encrypted: string, iv: string) {
  const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64') }, key, Buffer.from(encrypted, 'base64'));
  return new TextDecoder().decode(out);
}

/** A server entry for `rel`; the fields named in `bad` are encrypted with another key, so they fail to decrypt here. */
async function entry(rel: string, content: string, lastModifiedAt: number, bad: Field[] = [], opts: { syncId?: string; title?: string } = {}) {
  const k = (f: Field) => (bad.includes(f) ? wrongKey : key);
  const [p, t, c] = await Promise.all([enc(rel, k('path')), enc(opts.title ?? path.basename(rel, '.md'), k('title')), enc(content, k('content'))]);
  return {
    syncId: opts.syncId ?? idOf(rel), encryptedPath: p.encrypted, pathIv: p.iv, encryptedTitle: t.encrypted, titleIv: t.iv,
    encryptedContent: c.encrypted, contentIv: c.iv, contentHash: sha256(content), lastModifiedAt, hasYjs: false,
  };
}

/** Wait for the service work started since `from` (and any it starts meanwhile). */
async function settle(from = 0) {
  for (let i = from; i < pending.length; i++) await pending[i];
}
/** Hand one raw message to the provider as its socket would, and wait for it and the service work it starts. */
async function deliver(msg: object, projectId = 'proj') {
  const from = pending.length;
  await provider.handleMessage(projectId, JSON.stringify(msg));
  await settle(from);
}
const syncResponse = (extra: object) => ({
  type: 'projectSyncResponse', pushAck: false, updatedFiles: [], newFiles: [], yjsUpdates: [], needFromClient: [], deletedSyncIds: [], ...extra,
});
const respond = (extra: object, projectId = 'proj') => deliver(syncResponse(extra), projectId);
const broadcast = (e: object, projectId = 'proj') => deliver({ type: 'fileContentBroadcast', fromConnectionId: 'phone', ...e }, projectId);

const sentSince = (mark: number, types = SERVER_WRITES) => FakeSocket.log.slice(mark).filter((m) => types.includes(m.type));
const requests = () => FakeSocket.log.filter((m) => m.type === 'projectSyncRequest');
/** Content pushes since `mark`, single or batched, decrypted. */
async function pushesSince(mark: number) {
  const out: Array<{ syncId: string; relativePath: string; content: string }> = [];
  for (const m of FakeSocket.log.slice(mark)) {
    const files = m.type === 'fileContentPush' ? [m] : m.type === 'fileContentBatchPush' ? m.files : [];
    for (const f of files) out.push({ syncId: f.syncId, relativePath: posixRel(await dec(f.encryptedPath, f.pathIv)), content: await dec(f.encryptedContent, f.contentIv) });
  }
  return out;
}

const fmt = (args: unknown[]) => args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' ');
const skipLines = (syncId?: string) => lines.filter((l) => l.text.includes('Skipped doc ') && (!syncId || l.text.includes(syncId)));
const titleLines = (syncId?: string) => lines.filter((l) => l.text.includes('could not decrypt title') && (!syncId || l.text.includes(syncId)));
const wrongKeyLines = () => lines.filter((l) => l.text.includes('likely the wrong key'));

async function writeDocs(root: string, docs: Record<string, string>, mtime = T0) {
  for (const [rel, content] of Object.entries(docs)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), content);
    await utimes(path.join(root, rel), new Date(mtime), new Date(mtime));
  }
}

/** Synced docs on disk at T0, the real first sweep, connect, and the server's first (empty) answer. */
async function connectWith(docs: Record<string, string>, projectId = 'proj', root = ws) {
  await writeDocs(root, docs);
  await service.syncProject(root, projectId);
  const socket = FakeSocket.last;
  socket.onopen!();
  await vi.waitFor(() => expect(socket.sent.some((m) => m.type === 'projectSyncRequest')).toBe(true), { timeout: 10_000 });
  await respond({}, projectId);
  return socket;
}

async function tree(root: string) {
  const out: Array<[string, string, number]> = [];
  const walk = async (dir: string) => {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) await walk(p);
      else out.push([posixRel(path.relative(root, p)), await readFile(p, 'utf-8'), (await stat(p)).mtimeMs]);
    }
  };
  await walk(root);
  return out.sort();
}

/** What the service holds for a project, and the workspace on disk. */
async function serviceState(projectId = 'proj', root = ws) {
  const s = service as any;
  const sorted = (m: Map<string, unknown> | undefined) => [...(m ?? new Map()).entries()].sort();
  return {
    baselines: sorted(s.projectStates.get(projectId)),
    stamps: sorted(s.diskStamps.get(projectId)),
    fileMap: sorted(s.fileMapFor(projectId)?.fileMap),
    deferredWrites: [...s.deferredRemoteWrites.keys()],
    deferredDeletes: [...s.deferredRemoteDeletes.keys()],
    unknownRetries: [...s.unknownRetries.keys()],
    recentlyWritten: [...s.recentlyWrittenFiles],
    tree: await tree(root),
  };
}
const marks = () => ({ sent: FakeSocket.log.length, db: dbQuery.mock.calls.length });

/**
 * PM-D22: after a skip the service and the workspace are as they were, nothing
 * went to the server, and the durable baseline table saw no query naming the
 * skipped docs.
 */
async function expectUntouched(before: Awaited<ReturnType<typeof serviceState>>, mark: ReturnType<typeof marks>, syncIds: string[]) {
  expect(await serviceState()).toEqual(before);
  expect(sentSince(mark.sent)).toEqual([]);
  const naming = dbQuery.mock.calls.slice(mark.db).filter(([, params]) => syncIds.some((id) => JSON.stringify(params ?? []).includes(id)));
  expect(naming).toEqual([]);
}

/**
 * Make `abs` unreadable: chmod 000 where that denies reads (not as root, not on Windows), or the EACCES Node
 * gives on opening such a file, injected for that one path. Returns the undo.
 */
async function cannotRead(abs: string, how: 'chmod' | 'injected'): Promise<() => Promise<void>> {
  if (how === 'chmod') {
    await chmod(abs, 0o000);
    return () => chmod(abs, 0o644);
  }
  fsMock.readFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
    if (String(p) !== abs) return fsMock.real(p, ...rest);
    throw Object.assign(new Error(`EACCES: permission denied, open '${abs}'`), { code: 'EACCES', errno: -13, syscall: 'open', path: abs });
  });
  return async () => { fsMock.readFile.mockImplementation(fsMock.real); };
}

/** Hold the next read of `abs` until the test releases it; other reads pass through. */
function holdNextRead(abs: string) {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const gate = new Promise<void>((r) => { release = r; });
  let held = false;
  fsMock.readFile.mockImplementation(async (p: unknown, ...rest: unknown[]) => {
    if (!held && String(p) === abs) {
      held = true;
      enter();
      await gate;
    }
    return fsMock.real(p, ...rest);
  });
  return { entered, release };
}

/** Replace the pause before a delete's re-check with a gate the test opens. */
function gateDeleteRecheck() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const gate = new Promise<void>((r) => { release = r; });
  (service as any).waitBeforeLocalDelete = () => { enter(); return gate; };
  return { entered, release };
}

/** Track the looks and deferred-delete resolves a save's redo (or a retry timer) starts, so settle() waits for them. */
function trackReplays() {
  for (const name of ['writeRemoteFileToDisk', 'resolveDeferredDelete']) {
    const real = (service as any)[name].bind(service);
    (service as any)[name] = (...args: unknown[]) => { const p = real(...args); pending.push(p); return p; };
  }
}

/**
 * Run a save of `abs` and hold its end, so the save stays in progress until the returned function ends it (then
 * waits for the work its redos start). Copied from the adversary's round 1 N1 repro.
 */
async function saveHeldInProgress(abs: string) {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let ended: Promise<void> = Promise.resolve();
  const realEnd = (service as any).endSave.bind(service);
  (service as any).endSave = (...a: unknown[]) => { ended = gate.then(() => realEnd(...a)); };
  await service.handleFileSaved(abs, ws, 'proj');
  return async () => { open(); await ended; await settle(); };
}
const saveRedos = (rel: string) => (service as any).pendingSaves.get(`proj\0${idOf(rel)}`)?.redo.length;

beforeEach(async () => {
  ws = await mkdtemp(path.join(os.tmpdir(), 'decrypt-skip-'));
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.all = [];
  FakeSocket.log = [];
  dbQuery.mockClear();
  key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  wrongKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  syncConfig.current = { serverUrl: 'https://sync.test', orgId: 'org', personalMemberId: 'member', encryptionKeyRaw: key };

  lines = [];
  const consoleLevels = { log: 'info', info: 'info', warn: 'warn', error: 'error', debug: 'debug' } as const;
  for (const [name, level] of Object.entries(consoleLevels)) {
    vi.spyOn(console, name as keyof typeof consoleLevels).mockImplementation((...args: unknown[]) => { lines.push({ level, text: fmt(args) }); });
  }
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(logger.main, level).mockImplementation((...args: unknown[]) => { lines.push({ level, text: fmt(args) }); });
  }

  service = new ProjectFileSyncService();
  // Collect the promises of the service work the provider's callbacks start (the wiring itself does not return them).
  pending = [];
  for (const name of ['handleSyncResponse', 'handleRemoteFileUpdate', 'handleRemoteFileDelete', 'flushDeferredWrite', 'flushDeferredDelete']) {
    const real = (service as any)[name].bind(service);
    (service as any)[name] = (...args: unknown[]) => {
      const p = real(...args);
      pending.push(p);
      return p;
    };
  }
  (service as any).waitBeforeLocalDelete = async () => {};
  await service.initialize();
  provider = (service as any).provider;
  expect(provider).toBeTruthy();
});

afterEach(async () => {
  vi.useRealTimers();
  fsMock.readFile.mockImplementation(fsMock.real);
  await settle();
  service.shutdown();
  dirtyEditorRegistry.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setAesGcmImplementation(webCryptoAesGcm);
  syncConfig.current = null;
  await rm(ws, { recursive: true, force: true });
});

describe('a sync response entry that fails to decrypt', () => {
  it('PM-D1: content that fails leaves a synced doc, its baseline and the server alone, and the readable re-offer of that version is written', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const id = idOf('docs/a.md');
    const before = await serviceState();
    const mark = marks();

    await respond({ updatedFiles: [await entry('docs/a.md', 'v2 from phone\n', T0 + 60_000, ['content'])] });
    expect(await readFile(path.join(ws, 'docs/a.md'), 'utf-8')).toBe('v1 local\n');
    await expectUntouched(before, mark, [id]);

    // The same version again, now readable (the fault was transient, or the key fixed).
    await respond({ updatedFiles: [await entry('docs/a.md', 'v2 from phone\n', T0 + 60_000)] });
    expect(await readFile(path.join(ws, 'docs/a.md'), 'utf-8')).toBe('v2 from phone\n');
    expect((await pushesSince(mark.sent)).filter((p) => p.content === '')).toEqual([]);
  });

  it('PM-D3: a path that fails writes nothing for a doc new here: no unknown.md, no file at its path, no file-map entry or baseline', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const id = idOf('notes/b.md');
    const before = await serviceState();
    const mark = marks();

    await respond({ newFiles: [await entry('notes/b.md', 'b from phone\n', T0 + 60_000, ['path'])] });
    expect(await readdir(ws)).not.toContain('unknown.md');
    await expect(stat(path.join(ws, 'notes/b.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((service as any).fileMapFor('proj').fileMap.has(id)).toBe(false);
    expect((service as any).projectStates.get('proj').has(id)).toBe(false);
    await expectUntouched(before, mark, [id]);
  });

  it('PM-D5: two newer docs whose paths fail push nothing of any kind, and make no unknown or conflict copy', async () => {
    await connectWith({ 'docs/c.md': 'c v1\n', 'docs/d.md': 'd v1\n' });
    const ids = [idOf('docs/c.md'), idOf('docs/d.md')];
    const before = await serviceState();
    const mark = marks();

    await respond({ updatedFiles: [
      await entry('docs/c.md', 'c v2 from phone\n', T0 + 120_000, ['path']),
      await entry('docs/d.md', 'd v2 from phone\n', T0 + 60_000, ['path']),
    ] });
    expect(sentSince(mark.sent)).toEqual([]);
    expect((await tree(ws)).map(([rel]) => rel)).toEqual(['docs/c.md', 'docs/d.md']);
    await expectUntouched(before, mark, ids);
  });

  it('PM-D6: with a real synced unknown.md at the root, a doc whose path fails neither overwrites it nor pushes it under the doc\'s id', async () => {
    await connectWith({ 'unknown.md': 'a real note named unknown\n', 'docs/d.md': 'd v1\n' });
    const id = idOf('docs/d.md');
    const before = await serviceState();
    const mark = marks();

    await respond({ updatedFiles: [await entry('docs/d.md', 'd v2 from phone\n', T0 + 60_000, ['path'])] });
    expect(await readFile(path.join(ws, 'unknown.md'), 'utf-8')).toBe('a real note named unknown\n');
    expect((await pushesSince(mark.sent)).filter((p) => p.syncId === id)).toEqual([]);
    expect((await readdir(ws)).filter((n) => n.includes('conflict'))).toEqual([]);
    await expectUntouched(before, mark, [id]);
  });

  it('PM-D7: a path that fails, for a doc synced here at exactly the offered version, sends no fileDelete', async () => {
    await connectWith({ 'docs/e.md': 'e v1\n' });
    const id = idOf('docs/e.md');
    const before = await serviceState();
    const mark = marks();

    // The server re-offers a doc this desktop holds at that version (out of its manifest: unreadable, or oversized).
    await respond({ newFiles: [await entry('docs/e.md', 'e v1\n', T0, ['path'])] });
    expect(sentSince(mark.sent, ['fileDelete'])).toEqual([]);
    expect(await readFile(path.join(ws, 'docs/e.md'), 'utf-8')).toBe('e v1\n');
    await expectUntouched(before, mark, [id]);
  });

  it('PM-D8: content that fails, for a doc new here, creates no file at its path', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const id = idOf('docs/n.md');
    const before = await serviceState();
    const mark = marks();

    await respond({ newFiles: [await entry('docs/n.md', 'n from phone\n', T0 + 60_000, ['content'])] });
    await expect(stat(path.join(ws, 'docs/n.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expectUntouched(before, mark, [id]);
  });

  it('PM-D9 (Q2): a doc whose title alone fails is written as offered, and the title failure is logged once', async () => {
    await connectWith({ 'docs/t.md': 't v1\n' });
    const id = idOf('docs/t.md');

    await respond({ updatedFiles: [await entry('docs/t.md', 't v2 from phone\n', T0 + 60_000, ['title'])] });
    expect(await readFile(path.join(ws, 'docs/t.md'), 'utf-8')).toBe('t v2 from phone\n');
    await respond({ updatedFiles: [await entry('docs/t.md', 't v3 from phone\n', T0 + 120_000, ['title'])] });
    expect(await readFile(path.join(ws, 'docs/t.md'), 'utf-8')).toBe('t v3 from phone\n');

    const logged = titleLines(id);
    expect(logged).toHaveLength(1);
    expect(logged[0].text).toContain('title (OperationError)');
    expect(logged[0].level).not.toBe('debug');
    expect(skipLines()).toEqual([]);
  });

  it('PM-D10: the rest of the response is applied as before around a failing entry', async () => {
    await connectWith({
      'docs/bad.md': 'bad v1\n', 'docs/good.md': 'good v1\n', 'docs/need.md': 'need v1\n', 'docs/gone.md': 'gone v1\n', 'docs/conf.md': 'conf v1\n',
    });
    const id = (rel: string) => idOf(rel);
    // Edited here with no save event yet; the server asks for it.
    await writeDocs(ws, { 'docs/need.md': 'need v2 here\n' }, T0 + 30_000);
    // A push of conf whose ack was lost; this response settles it.
    provider.unconfirmedPushes.add('proj', [{ syncId: id('docs/conf.md'), contentHash: sha256('conf v2\n'), lastModifiedAt: T0 + 5_000 }]);
    const badBaseline = (service as any).projectStates.get('proj').get(id('docs/bad.md'));
    const mark = marks();

    await respond({
      updatedFiles: [
        await entry('docs/bad.md', 'bad v2 from phone\n', T0 + 60_000, ['content']),
        await entry('docs/good.md', 'good v2 from phone\n', T0 + 60_000),
      ],
      needFromClient: [id('docs/need.md')],
      deletedSyncIds: [id('docs/gone.md')],
    });

    const states = (service as any).projectStates.get('proj');
    expect(await readFile(path.join(ws, 'docs/good.md'), 'utf-8')).toBe('good v2 from phone\n');
    expect(states.get(id('docs/good.md')).contentHash).toBe(sha256('good v2 from phone\n'));
    expect(await pushesSince(mark.sent)).toEqual([{ syncId: id('docs/need.md'), relativePath: 'docs/need.md', content: 'need v2 here\n' }]);
    expect(sentSince(mark.sent).map((m) => m.type)).toEqual(['fileContentBatchPush']);
    expect(states.get(id('docs/need.md')).contentHash).toBe(sha256('need v2 here\n'));
    expect(await readFile(path.join(ws, 'docs/gone.md'), 'utf-8')).toBe('gone v1\n');
    expect(lines.some((l) => l.text.includes('Ignoring remote delete') && l.text.includes('gone.md'))).toBe(true);
    expect(states.get(id('docs/conf.md')).contentHash).toBe(sha256('conf v2\n'));
    // The failing doc is untouched.
    expect(await readFile(path.join(ws, 'docs/bad.md'), 'utf-8')).toBe('bad v1\n');
    expect(states.get(id('docs/bad.md'))).toEqual(badBaseline);
    expect(skipLines(id('docs/bad.md'))).toHaveLength(1);
  });

  it('PM-D11: with the wrong key, nothing is written or deleted, a few docs are logged and one line says it is likely the wrong key; needFromClient still runs', async () => {
    const synced: Record<string, string> = { 'docs/mine.md': 'mine v1\n' };
    for (let i = 0; i < 6; i++) synced[`docs/k${i}.md`] = `k${i} v1\n`;
    await connectWith(synced);
    await writeDocs(ws, { 'docs/mine.md': 'mine v2 here\n' }, T0 + 30_000);
    const treeBefore = await tree(ws);
    const mark = marks();
    const all: Field[] = ['path', 'title', 'content'];
    const updatedFiles = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => entry(`docs/k${i}.md`, `k${i} v2 from phone\n`, T0 + 60_000, all)));
    const newFiles = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => entry(`docs/n${i}.md`, `n${i} from phone\n`, T0 + 60_000, all)));

    await respond({ updatedFiles, newFiles, needFromClient: [idOf('docs/mine.md')] });

    expect(await tree(ws)).toEqual(treeBefore);
    expect(sentSince(mark.sent, ['fileDelete', 'fileContentPush'])).toEqual([]);
    expect(await pushesSince(mark.sent)).toEqual([{ syncId: idOf('docs/mine.md'), relativePath: 'docs/mine.md', content: 'mine v2 here\n' }]);
    const summary = wrongKeyLines();
    expect(summary).toHaveLength(1);
    expect(summary[0].text).toContain('12');
    expect(summary[0].level).not.toBe('debug');
    expect(skipLines()).toHaveLength(3);
  });

  it('PM-D12: a response with no entries, or whose entries all decrypt, logs no skip and no wrong-key line', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    await respond({});
    await respond({ updatedFiles: [await entry('docs/a.md', 'a v2\n', T0 + 60_000)], newFiles: [await entry('docs/b.md', 'b\n', T0 + 60_000)] });
    expect(await readFile(path.join(ws, 'docs/b.md'), 'utf-8')).toBe('b\n');
    expect(skipLines()).toEqual([]);
    expect(titleLines()).toEqual([]);
    expect(wrongKeyLines()).toEqual([]);
  });

  it('PM-D16: readable entries that look like the old stand-ins (path unknown.md, empty content, title unknown) are written as before', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    await respond({ newFiles: [
      await entry('unknown.md', 'a note really named unknown\n', T0 + 60_000, [], { title: 'unknown' }),
      await entry('docs/empty.md', '', T0 + 60_000),
    ] });
    expect(await readFile(path.join(ws, 'unknown.md'), 'utf-8')).toBe('a note really named unknown\n');
    expect(await readFile(path.join(ws, 'docs/empty.md'), 'utf-8')).toBe('');
    expect(skipLines()).toEqual([]);
  });

  it('PM-D17: a readable entry is written whatever its syncId hashes from (the other platform\'s separator, other ids)', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    await respond({ newFiles: [
      await entry('docs/w.md', 'w\n', T0 + 60_000, [], { syncId: foreignIdOf('docs/w.md') }),
      await entry('docs/r.md', 'r\n', T0 + 60_000, [], { syncId: 'f'.repeat(64) }),
      await entry('docs\\v.md', 'v\n', T0 + 60_000, [], { syncId: sha256('docs/v.md') }),
    ] });
    expect(await readFile(path.join(ws, 'docs/w.md'), 'utf-8')).toBe('w\n');
    expect(await readFile(path.join(ws, 'docs/r.md'), 'utf-8')).toBe('r\n');
    expect(await readFile(path.join(ws, 'docs\\v.md'), 'utf-8')).toBe('v\n');
    expect(skipLines()).toEqual([]);
  });

  it('PM-D18: malformed entries (missing title IV, empty IV, empty ciphertext) are handled per field and the good entry is written', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const noTitleIv: Record<string, unknown> = await entry('docs/m1.md', 'm1\n', T0 + 60_000);
      delete noTitleIv.titleIv;
      const emptyPathIv = { ...(await entry('docs/m2.md', 'm2\n', T0 + 60_000)), pathIv: '' };
      const emptyContent = { ...(await entry('docs/m3.md', 'm3\n', T0 + 60_000)), encryptedContent: '' };
      await respond({ newFiles: [noTitleIv, emptyPathIv, emptyContent, await entry('docs/good.md', 'good\n', T0 + 60_000)] });
      await new Promise((r) => setImmediate(r));

      expect(await readFile(path.join(ws, 'docs/good.md'), 'utf-8')).toBe('good\n');
      // Only the title failed (Q2): written.
      expect(await readFile(path.join(ws, 'docs/m1.md'), 'utf-8')).toBe('m1\n');
      expect(await readdir(ws)).not.toContain('unknown.md');
      await expect(stat(path.join(ws, 'docs/m2.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(path.join(ws, 'docs/m3.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(titleLines(idOf('docs/m1.md')).map((l) => l.text)).toEqual([expect.stringContaining('title (TypeError)')]);
      expect(skipLines(idOf('docs/m2.md')).map((l) => l.text)).toEqual([expect.stringContaining('path (OperationError)')]);
      expect(skipLines(idOf('docs/m3.md')).map((l) => l.text)).toEqual([expect.stringContaining('content (OperationError)')]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('PM-D21: the next sync request announces a skipped doc exactly as before, so the server offers it again', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const id = idOf('docs/a.md');
    const newId = idOf('docs/n.md');
    await provider.resync('proj');
    const announced = (req: any) => ({ a: req.files.find((f: any) => f.syncId === id), n: req.files.find((f: any) => f.syncId === newId) });
    const before = announced(requests().at(-1));
    expect(before.a).toBeDefined();

    await respond({
      updatedFiles: [await entry('docs/a.md', 'v2 from phone\n', T0 + 60_000, ['content'])],
      newFiles: [await entry('docs/n.md', 'n from phone\n', T0 + 60_000, ['path'])],
    });
    const count = requests().length;
    await provider.resync('proj');
    expect(requests()).toHaveLength(count + 1);
    expect(announced(requests().at(-1))).toEqual(before);
    expect(before.n).toBeUndefined();
  });
});

describe('a live broadcast that fails to decrypt', () => {
  it('PM-D2: content that fails leaves a synced doc, its baseline and the server alone', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const id = idOf('docs/a.md');
    const before = await serviceState();
    const mark = marks();

    await broadcast(await entry('docs/a.md', 'v2 from phone\n', T0 + 60_000, ['content']));
    expect(await readFile(path.join(ws, 'docs/a.md'), 'utf-8')).toBe('v1 local\n');
    await expectUntouched(before, mark, [id]);
    expect(skipLines(id)).toHaveLength(1);
  });

  it('PM-D4: a path that fails writes no unknown.md for a doc new here', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const id = idOf('notes/b.md');
    const before = await serviceState();
    const mark = marks();

    await broadcast(await entry('notes/b.md', 'b from phone\n', T0 + 60_000, ['path']));
    expect(await readdir(ws)).not.toContain('unknown.md');
    await expectUntouched(before, mark, [id]);
  });

  it('PM-D23: for a doc open with unsaved edits, nothing is deferred, and nothing is written when the editor becomes clean', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n' });
    const filePath = path.join(ws, 'docs/a.md');
    dirtyEditorRegistry.setDirty(filePath, true);
    await broadcast(await entry('docs/a.md', 'v2 from phone\n', T0 + 60_000, ['content']));
    expect([...(service as any).deferredRemoteWrites.keys()]).toEqual([]);
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    expect(await readFile(filePath, 'utf-8')).toBe('v1 local\n');
  });
});

describe('the log of a doc that fails to decrypt', () => {
  it('PM-D14: names the syncId, the failing fields and the error name, at info or above, and holds no ciphertext, IV, key or plaintext', async () => {
    await connectWith({ 'docs/p.md': 'p v1\n', 'docs/c.md': 'c v1\n', 'docs/m.md': 'm v1\n' });
    const pathFails = await entry('docs/p.md', 'secret content of p\n', T0 + 60_000, ['path']);
    const contentFails = await entry('docs/c.md', 'secret content of c\n', T0 + 60_000, ['content']);
    const missing: Record<string, unknown> = await entry('docs/m.md', 'secret content of m\n', T0 + 60_000);
    delete missing.encryptedContent;
    await respond({ updatedFiles: [pathFails, contentFails, missing] });

    const p = skipLines(pathFails.syncId);
    const c = skipLines(contentFails.syncId);
    const m = skipLines(idOf('docs/m.md'));
    expect([p.length, c.length, m.length]).toEqual([1, 1, 1]);
    expect(p[0].text).toContain('path (OperationError)');
    expect(p[0].text).not.toContain('content (');
    expect(c[0].text).toContain('content (OperationError)');
    expect(c[0].text).not.toContain('path (');
    expect(m[0].text).toContain('content (TypeError)');
    for (const l of [p[0], c[0], m[0]]) expect(l.level).not.toBe('debug');

    const raw = [Buffer.from(await crypto.subtle.exportKey('raw', key)), Buffer.from(await crypto.subtle.exportKey('raw', wrongKey))];
    const secrets = [
      ...raw.flatMap((b) => [b.toString('base64'), b.toString('hex')]),
      ...[pathFails, contentFails].flatMap((e) => [e.encryptedPath, e.pathIv, e.encryptedContent, e.contentIv, e.encryptedTitle, e.titleIv]),
      'secret content of', 'docs/p.md', 'docs/c.md', 'docs/m.md',
    ];
    const everything = lines.map((l) => l.text).join('\n');
    for (const s of secrets) expect(everything).not.toContain(s);
  });

  it('PM-D13: a doc is logged once per run per project, across responses, reconnects and a broadcast; another project with the same path gets its own line', async () => {
    const first = await connectWith({ 'docs/x.md': 'x v1\n' });
    const id = idOf('docs/x.md');
    const bad = () => entry('docs/x.md', 'x v2 from phone\n', T0 + 60_000, ['content']);
    await respond({ updatedFiles: [await bad()] });

    // The socket drops; the provider reconnects after its backoff.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    first.onclose!();
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(FakeSocket.all.length).toBe(2), { timeout: 10_000 });
    const second = FakeSocket.last;
    second.onopen!();
    await vi.waitFor(() => expect(second.sent.some((m) => m.type === 'projectSyncRequest')).toBe(true), { timeout: 10_000 });
    await respond({ updatedFiles: [await bad()] });

    // The project is disconnected and synced again.
    service.disconnectProject('proj');
    await connectWith({}, 'proj');
    await respond({ updatedFiles: [await bad()] });
    await broadcast(await bad());

    expect(skipLines(id).filter((l) => l.text.includes(' in proj:'))).toHaveLength(1);
    expect(await readFile(path.join(ws, 'docs/x.md'), 'utf-8')).toBe('x v1\n');

    const other = await mkdtemp(path.join(os.tmpdir(), 'decrypt-skip-q-'));
    try {
      await connectWith({ 'docs/x.md': 'x v1 in Q\n' }, 'projQ', other);
      await respond({ updatedFiles: [await bad()] }, 'projQ');
      expect(skipLines(id).filter((l) => l.text.includes(' in projQ:'))).toHaveLength(1);
      expect(await readFile(path.join(other, 'docs/x.md'), 'utf-8')).toBe('x v1 in Q\n');
    } finally {
      service.disconnectProject('projQ');
      await rm(other, { recursive: true, force: true });
    }
  });

  it('PM-D29: one failing entry, or one failing broadcast, is not called the wrong key; batches of an all-fail transfer each sum up in one line', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n', 'docs/b.md': 'b v1\n' });
    await respond({ updatedFiles: [await entry('docs/a.md', 'a v2\n', T0 + 60_000, ['content'])] });
    await broadcast(await entry('docs/b.md', 'b v2\n', T0 + 60_000, ['content']));
    expect(skipLines()).toHaveLength(2);
    expect(wrongKeyLines()).toEqual([]);

    const all: Field[] = ['path', 'title', 'content'];
    for (let batch = 0; batch < 5; batch++) {
      const files = await Promise.all([0, 1].map((i) => entry(`docs/t${batch}-${i}.md`, 'x\n', T0 + 60_000, all)));
      await respond({ transferId: 't1', batchIndex: batch, isLastBatch: batch === 4, newFiles: files });
    }
    expect(wrongKeyLines()).toHaveLength(5);
    expect(skipLines().length).toBeLessThanOrEqual(2 + 5 * 3);
  });
});

describe('a skipped doc is offered again', () => {
  it('PM-D15: after a logged skip, the readable re-offer of that version and a later readable broadcast are both written', async () => {
    await connectWith({ 'docs/x.md': 'x v1\n' });
    const id = idOf('docs/x.md');
    await respond({ updatedFiles: [await entry('docs/x.md', 'x v2 from phone\n', T0 + 60_000, ['content'])] });

    await respond({ updatedFiles: [await entry('docs/x.md', 'x v2 from phone\n', T0 + 60_000)] });
    expect(await readFile(path.join(ws, 'docs/x.md'), 'utf-8')).toBe('x v2 from phone\n');
    await broadcast(await entry('docs/x.md', 'x v3 from phone\n', T0 + 120_000));
    expect(await readFile(path.join(ws, 'docs/x.md'), 'utf-8')).toBe('x v3 from phone\n');
    // The skip was logged, and the log gated nothing.
    expect(skipLines(id)).toHaveLength(1);
  });

  it('PM-D19: the wrong key does not pause or loop sync: no extra request or reconnect, and later readable messages and local saves still flow', async () => {
    await connectWith({ 'docs/a.md': 'v1 local\n', 'docs/b.md': 'b v1\n', 'docs/s.md': 's v1\n' });
    const socket = FakeSocket.last;
    const all: Field[] = ['path', 'title', 'content'];
    const requestCount = requests().length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await respond({ updatedFiles: [await entry('docs/a.md', 'a v2\n', T0 + 60_000, all), await entry('docs/s.md', 's v2\n', T0 + 60_000, all)] });
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();

    expect(requests()).toHaveLength(requestCount);
    expect(FakeSocket.all).toHaveLength(1);
    expect(provider.isConnected('proj')).toBe(true);
    await broadcast(await entry('docs/b.md', 'b v2 readable\n', T0 + 120_000));
    expect(await readFile(path.join(ws, 'docs/b.md'), 'utf-8')).toBe('b v2 readable\n');
    const mark = marks();
    await writeFile(path.join(ws, 'docs/s.md'), 's v2 saved here\n');
    await service.handleFileSaved(path.join(ws, 'docs/s.md'), ws, 'proj');
    expect(await pushesSince(mark.sent)).toEqual([{ syncId: idOf('docs/s.md'), relativePath: 'docs/s.md', content: 's v2 saved here\n' }]);
    expect(socket.sent.at(-1).type).toBe('fileContentPush');
  });
});

describe('an unreadable message still supersedes a held delete (Q1)', () => {
  const x = 'docs/x.md';

  /** A local delete of docs/x.md held for its re-check; `during` runs while it is held. */
  async function heldLocalDelete(during: () => Promise<void>) {
    await connectWith({ [x]: 'x v1\n' });
    const gate = gateDeleteRecheck();
    await unlink(path.join(ws, x));
    const del = service.handleFileDeletedByPath(path.join(ws, x), ws, 'proj');
    await gate.entered;
    await during();
    gate.release();
    await del;
    await settle();
  }

  /** A delete decided by a readable offer of the version synced here, with docs/x.md gone, held for its re-check. */
  async function heldOfferDelete(during: () => Promise<void>) {
    await connectWith({ [x]: 'x v1\n' });
    await unlink(path.join(ws, x));
    const gate = gateDeleteRecheck();
    const from = pending.length;
    await provider.handleMessage('proj', JSON.stringify(syncResponse({ newFiles: [await entry(x, 'x v1\n', T0)] })));
    await gate.entered;
    await during();
    gate.release();
    await settle(from);
  }
  const deletes = () => FakeSocket.log.filter((m) => m.type === 'fileDelete').map((m) => m.syncId);

  it('PM-D20 control: with no message during the hold, each delete goes out', async () => {
    await heldLocalDelete(async () => {});
    expect(deletes()).toEqual([idOf(x)]);
  });

  it('PM-D20 control: a delete held by an offer goes out with no message during the hold', async () => {
    await heldOfferDelete(async () => {});
    expect(deletes()).toEqual([idOf(x)]);
  });

  it('PM-D20: an unreadable broadcast of the doc during a held local delete supersedes it (no fileDelete)', async () => {
    await heldLocalDelete(async () => { await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['content'])); });
    expect(deletes()).toEqual([]);
  });

  it('PM-D20: an unreadable sync response entry of the doc during a held local delete supersedes it (no fileDelete)', async () => {
    await heldLocalDelete(async () => { await respond({ updatedFiles: [await entry(x, 'x v2 from phone\n', T0 + 60_000, ['path'])] }); });
    expect(deletes()).toEqual([]);
  });

  it('PM-D20: an unreadable broadcast of the doc during a delete held by an offer supersedes it (no fileDelete)', async () => {
    await heldOfferDelete(async () => { await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['path', 'content'])); });
    expect(deletes()).toEqual([]);
  });

  it('PM-D20: an unreadable broadcast during an offer\'s first look, before it holds the delete, overtakes the look (no fileDelete)', async () => {
    await connectWith({ [x]: 'x v1\n' });
    await unlink(path.join(ws, x));
    // The first look's last await before it decides on the delete.
    const wiki = (service as any).wikiRules;
    const realMovedAway = wiki.isMovedAwayLocally.bind(wiki);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const gate = new Promise<void>((r) => { release = r; });
    wiki.isMovedAwayLocally = async (...args: unknown[]) => { enter(); await gate; return realMovedAway(...args); };
    const from = pending.length;
    await provider.handleMessage('proj', JSON.stringify(syncResponse({ newFiles: [await entry(x, 'x v1\n', T0)] })));
    await entered;
    wiki.isMovedAwayLocally = realMovedAway;
    await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['content']));
    release();
    await settle(from);
    expect(deletes()).toEqual([]);
  });

  const noChmod = process.getuid?.() === 0 || process.platform === 'win32';
  for (const [how, skip] of [['injected', false], ['chmod', noChmod]] as const) {
    it.skipIf(skip)(`PM-D20 (${how}): an unreadable broadcast drops a scheduled retry of an unknown local copy and schedules no retry of its own`, async () => {
      await connectWith({ [x]: 'x v1\n' });
      const filePath = path.join(ws, x);
      const release = await cannotRead(filePath, how);
      try {
        await respond({ updatedFiles: [await entry(x, 'x v2 from phone\n', T0 + 60_000)] });
        const retries = () => [...(service as any).unknownRetries.keys()];
        expect(retries()).toHaveLength(1);
        // A readable message would drop the retry too, then decide for itself; this one has nothing to decide on.
        await broadcast(await entry(x, 'x v3 from phone\n', T0 + 120_000, ['content']));
        expect(retries()).toEqual([]);
      } finally {
        await release();
      }
    });
  }
});

describe('an unreadable message drops a remote write deferred for a dirty editor at the baseline (Q1, adversary r1 B1)', () => {
  const x = 'docs/x.md';
  const deletes = () => FakeSocket.log.filter((m) => m.type === 'fileDelete').map((m) => m.syncId);
  const deferredWrites = () => [...(service as any).deferredRemoteWrites.keys()];

  /**
   * docs/x.md synced at v1 and open with unsaved edits. A readable offer of the version this desktop holds
   * (the phone re-saved it unchanged, or a re-offer) is deferred for the dirty editor. The file is then
   * removed from disk while the editor stays dirty.
   */
  async function staleDeferredThenGone() {
    await connectWith({ [x]: 'x v1\n' });
    const filePath = path.join(ws, x);
    dirtyEditorRegistry.setDirty(filePath, true);
    await broadcast(await entry(x, 'x v1\n', T0 + 30_000));
    expect(deferredWrites()).toEqual([filePath]);
    await unlink(filePath);
    return filePath;
  }

  /** The editor closes without saving; what was deleted on the server and what is on disk after. */
  async function closeEditor(filePath: string) {
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    return { deletes: deletes(), onDisk: await readFile(filePath, 'utf-8').catch(() => null) };
  }

  /** The watcher's delete of x is held for its re-check while the phone's v2 (`newer`) arrives; then the editor closes. */
  async function withHeldWatcherDelete(newer: object) {
    const filePath = await staleDeferredThenGone();
    const gate = gateDeleteRecheck();
    const del = service.handleFileDeletedByPath(filePath, ws, 'proj');
    await gate.entered;
    await broadcast(newer);
    gate.release();
    await del;
    // The held watcher delete was superseded by the newer message.
    expect(deletes()).toEqual([]);
    return closeEditor(filePath);
  }

  /** No watcher delete is held (the unlink was never reported, or the file went while the app was closed). */
  async function withNoHold(newer: object) {
    const filePath = await staleDeferredThenGone();
    await broadcast(newer);
    return closeEditor(filePath);
  }

  it('B1 control (adversary A6 control): with a held watcher delete, a readable v2 replaces the deferred offer and is written when the editor closes; nothing deleted', async () => {
    expect(await withHeldWatcherDelete(await entry(x, 'x v2 from phone\n', T0 + 60_000))).toEqual({ deletes: [], onDisk: 'x v2 from phone\n' });
  });

  it('B1 (adversary A6): with a held watcher delete, an unreadable v2 (content fails) drops the stale deferred offer, so closing the editor sends no fileDelete', async () => {
    expect(await withHeldWatcherDelete(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['content']))).toEqual({ deletes: [], onDisk: null });
  });

  it('B1 (adversary A6b): with a held watcher delete, an unreadable v2 (path fails) drops the stale deferred offer, so closing the editor sends no fileDelete', async () => {
    expect(await withHeldWatcherDelete(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['path']))).toEqual({ deletes: [], onDisk: null });
  });

  it('B1 control (adversary A6d control): with no watcher delete held, a readable v2 replaces the deferred offer and is written when the editor closes; nothing deleted', async () => {
    expect(await withNoHold(await entry(x, 'x v2 from phone\n', T0 + 60_000))).toEqual({ deletes: [], onDisk: 'x v2 from phone\n' });
  });

  it('B1 (adversary A6d): with no watcher delete held, an unreadable v2 drops the stale deferred offer, so closing the editor sends no fileDelete', async () => {
    expect(await withNoHold(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['content']))).toEqual({ deletes: [], onDisk: null });
  });

  it('B1 next attempt: after an unreadable sync response entry drops the deferred offer, closing the editor writes, deletes and pushes nothing, and the next readable offer of v2 is written', async () => {
    const filePath = await staleDeferredThenGone();
    const mark = marks();
    await respond({ updatedFiles: [await entry(x, 'x v2 from phone\n', T0 + 60_000, ['content'])] });
    expect(deferredWrites()).toEqual([]);
    expect(await closeEditor(filePath)).toEqual({ deletes: [], onDisk: null });
    expect(sentSince(mark.sent)).toEqual([]);
    // The next sync offers the doc again, readable this time.
    await respond({ newFiles: [await entry(x, 'x v2 from phone\n', T0 + 60_000)] });
    expect(await readFile(filePath, 'utf-8')).toBe('x v2 from phone\n');
    expect(deletes()).toEqual([]);
  });

  it('B1 guard: an unreadable message about another doc, or about x in another project, leaves x\'s deferred write, which is written when the editor closes', async () => {
    await connectWith({ [x]: 'x v1\n', 'docs/y.md': 'y v1\n' });
    const other = await mkdtemp(path.join(os.tmpdir(), 'decrypt-skip-q-'));
    try {
      await connectWith({ [x]: 'x v1 in Q\n' }, 'projQ', other);
      const filePath = path.join(ws, x);
      dirtyEditorRegistry.setDirty(filePath, true);
      await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000));
      expect(deferredWrites()).toEqual([filePath]);
      await broadcast(await entry('docs/y.md', 'y v2 from phone\n', T0 + 60_000, ['content']));
      await broadcast(await entry(x, 'x v2 in Q from phone\n', T0 + 60_000, ['content']), 'projQ');
      expect(deferredWrites()).toEqual([filePath]);
      expect(await closeEditor(filePath)).toEqual({ deletes: [], onDisk: 'x v2 from phone\n' });
    } finally {
      service.disconnectProject('projQ');
      await rm(other, { recursive: true, force: true });
    }
  });

  it('B1 guard (at the baseline): an unreadable message about another doc with the same text, or about x in another project at the same version, leaves x\'s stale deferred write', async () => {
    // y holds x's text and Q holds x at the same version, so their baselines equal the deferred offer's hash:
    // only the project and doc checks keep it.
    await connectWith({ [x]: 'x v1\n', 'docs/y.md': 'x v1\n' });
    const other = await mkdtemp(path.join(os.tmpdir(), 'decrypt-skip-q-'));
    try {
      await connectWith({ [x]: 'x v1\n' }, 'projQ', other);
      const filePath = path.join(ws, x);
      dirtyEditorRegistry.setDirty(filePath, true);
      await broadcast(await entry(x, 'x v1\n', T0 + 30_000));
      expect(deferredWrites()).toEqual([filePath]);
      const mark = marks();
      await broadcast(await entry('docs/y.md', 'y v2 from phone\n', T0 + 60_000, ['content']));
      await broadcast(await entry(x, 'x v2 in Q from phone\n', T0 + 60_000, ['content']), 'projQ');
      expect(deferredWrites()).toEqual([filePath]);
      // The editor closes: the offer is the version on disk, so nothing is written or sent.
      expect(await closeEditor(filePath)).toEqual({ deletes: [], onDisk: 'x v1\n' });
      expect(sentSince(mark.sent)).toEqual([]);
    } finally {
      service.disconnectProject('projQ');
      await rm(other, { recursive: true, force: true });
    }
  });

  it('B1 race: an unreadable v2 that arrives after the editor closed, while the stale deferred offer\'s replay is still looking, overtakes the replay (no fileDelete)', async () => {
    const filePath = await staleDeferredThenGone();
    // The replay's last await before it decides on the delete.
    const wiki = (service as any).wikiRules;
    const realMovedAway = wiki.isMovedAwayLocally.bind(wiki);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const gate = new Promise<void>((r) => { release = r; });
    wiki.isMovedAwayLocally = async (...args: unknown[]) => { enter(); await gate; return realMovedAway(...args); };
    const from = pending.length;
    dirtyEditorRegistry.setDirty(filePath, false);
    await entered;
    wiki.isMovedAwayLocally = realMovedAway;
    await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['content']));
    release();
    await settle(from);
    expect(deletes()).toEqual([]);
    await expect(stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('an unreadable message keeps a deferred remote write newer than the baseline (adversary r2 N4)', () => {
  const x = 'docs/x.md';
  const deletes = () => FakeSocket.log.filter((m) => m.type === 'fileDelete').map((m) => m.syncId);
  const deferredContents = () => [...(service as any).deferredRemoteWrites.values()].map((w: any) => w.file.content);
  /** Conflict copies next to x, and any other file the test did not create, with their text. */
  async function extras() {
    return (await tree(ws)).filter(([rel]) => rel !== x).map(([rel, text]) => [rel.replace(/\(conflict [^)]*\)/, '(conflict)'), text]);
  }

  /**
   * docs/x.md synced at v1 and open here with unsaved edits. The phone's readable v2 arrives and is deferred
   * for the dirty editor. Then `then` arrives (a message about x). Then the user saves: the editor writes its
   * text, reports clean (the deferred write, if any, is flushed), and the watcher reports the save.
   */
  async function deferredThenSave(then: () => Promise<void>) {
    await connectWith({ [x]: 'x v1\n' });
    const filePath = path.join(ws, x);
    dirtyEditorRegistry.setDirty(filePath, true);
    await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000));
    expect(deferredContents()).toEqual(['x v2 from phone\n']);
    await then();
    const mark = marks();
    const deferredBeforeSave = deferredContents();
    await writeFile(filePath, 'x edited here\n');
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    await service.handleFileSaved(filePath, ws, 'proj');
    await settle();
    return {
      deferredBeforeSave,
      onDisk: await readFile(filePath, 'utf-8'),
      extras: await extras(),
      pushed: (await pushesSince(mark.sent)).map((p) => [p.relativePath, p.content]),
      deletes: deletes(),
    };
  }

  /** v2 was kept: the save keeps it as a conflict copy, pushes the edit once, and deletes nothing. */
  const v2KeptOnSave = {
    deferredBeforeSave: ['x v2 from phone\n'],
    onDisk: 'x edited here\n',
    extras: [['docs/x (conflict).md', 'x v2 from phone\n']],
    pushed: [['docs/x.md', 'x edited here\n']],
    deletes: [],
  };

  it('R2-1 control (readable newer v3): v3 replaces the deferred v2; the save keeps v3 as a conflict copy and pushes the edit', async () => {
    const out = await deferredThenSave(async () => {
      await broadcast(await entry(x, 'x v3 from tablet\n', T0 + 120_000));
    });
    expect(out).toEqual({
      deferredBeforeSave: ['x v3 from tablet\n'],
      onDisk: 'x edited here\n',
      extras: [['docs/x (conflict).md', 'x v3 from tablet\n']],
      pushed: [['docs/x.md', 'x edited here\n']],
      deletes: [],
    });
  });

  it('R2-1 control delete (a remote delete of x after v2): the delete drops the deferred v2; the save re-pushes the edit', async () => {
    const out = await deferredThenSave(async () => {
      await deliver({ type: 'fileDeleteBroadcast', syncId: idOf(x), fromConnectionId: 'tablet' });
    });
    expect(out.deferredBeforeSave).toEqual([]);
    expect(out.extras).toEqual([]);
    expect(out.onDisk).toBe('x edited here\n');
    expect(out.pushed.every(([rel, text]) => rel === 'docs/x.md' && text === 'x edited here\n')).toBe(true);
    expect(out.deletes).toEqual([]);
  });

  it('R2-1 (all fields fail, as from a device with another key): the phone\'s readable v2 stays deferred and is kept as a conflict copy when the user saves over it', async () => {
    const out = await deferredThenSave(async () => {
      await broadcast(await entry(x, 'x v3 from a device with another key\n', T0 + 120_000, ['path', 'title', 'content']));
    });
    expect(out).toEqual(v2KeptOnSave);
  });

  it('R2-1b (content fails only): the phone\'s readable v2 stays deferred and is kept as a conflict copy when the user saves over it', async () => {
    const out = await deferredThenSave(async () => {
      await broadcast(await entry(x, 'x v3 corrupt\n', T0 + 120_000, ['content']));
    });
    expect(out).toEqual(v2KeptOnSave);
  });

  it('R2-2 (an unreadable older row in a sync response handled after the broadcast of v2): v2 stays deferred and is kept as a conflict copy when the user saves', async () => {
    const out = await deferredThenSave(async () => {
      await respond({ updatedFiles: [await entry(x, 'x v1.5 older row\n', T0 + 30_000, ['path', 'title', 'content'])] });
    });
    expect(out).toEqual(v2KeptOnSave);
  });

  it('R2-2 control (the same order with a readable older row): the older row replaces the deferred v2', async () => {
    const out = await deferredThenSave(async () => {
      await respond({ updatedFiles: [await entry(x, 'x v1.5 older row\n', T0 + 30_000)] });
    });
    expect(out).toEqual({
      deferredBeforeSave: ['x v1.5 older row\n'],
      onDisk: 'x edited here\n',
      extras: [['docs/x (conflict).md', 'x v1.5 older row\n']],
      pushed: [['docs/x.md', 'x edited here\n']],
      deletes: [],
    });
  });

  it('R2-3 (the editor closes instead): the deferred v2 is written when the editor closes, nothing goes to the server, and the next readable offer finds x in sync', async () => {
    await connectWith({ [x]: 'x v1\n' });
    const filePath = path.join(ws, x);
    dirtyEditorRegistry.setDirty(filePath, true);
    await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000));
    await respond({ updatedFiles: [await entry(x, 'x v1.5 older row\n', T0 + 30_000, ['content'])] });
    expect(deferredContents()).toEqual(['x v2 from phone\n']);
    const mark = marks();
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    expect(await readFile(filePath, 'utf-8')).toBe('x v2 from phone\n');
    expect(deferredContents()).toEqual([]);
    await respond({ updatedFiles: [await entry(x, 'x v2 from phone\n', T0 + 60_000)] });
    expect(await readFile(filePath, 'utf-8')).toBe('x v2 from phone\n');
    expect(sentSince(mark.sent)).toEqual([]);
  });
});

describe('an unreadable message keeps a deferred remote write for a doc with no baseline (adversary r3 R3-1, R3-2)', () => {
  const x = 'docs/x.md';
  const deletes = () => FakeSocket.log.filter((m) => m.type === 'fileDelete').map((m) => m.syncId);
  const deferredContents = () => [...(service as any).deferredRemoteWrites.values()].map((w: any) => w.file.content);
  const baselineOf = (syncId: string) => (service as any).projectStates.get('proj')?.get(syncId)?.contentHash;
  async function closeEditor(filePath: string) {
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    return { deletes: deletes(), onDisk: await readFile(filePath, 'utf-8').catch(() => null) };
  }

  it('R3-1 (doc new here, no baseline): an unreadable newer message keeps the deferred first offer, which is written when the editor closes; nothing is sent', async () => {
    await connectWith({ 'docs/a.md': 'a\n' });
    const n = 'docs/n.md';
    const filePath = path.join(ws, n);
    dirtyEditorRegistry.setDirty(filePath, true);
    await broadcast(await entry(n, 'n v1 from phone\n', T0 + 60_000));
    expect(deferredContents()).toEqual(['n v1 from phone\n']);
    expect(baselineOf(idOf(n))).toBeUndefined();
    await broadcast(await entry(n, 'n v2 corrupt\n', T0 + 120_000, ['content']));
    expect(deferredContents()).toEqual(['n v1 from phone\n']);
    const mark = marks();
    expect(await closeEditor(filePath)).toEqual({ deletes: [], onDisk: 'n v1 from phone\n' });
    expect(sentSince(mark.sent)).toEqual([]);
  });

  for (const unreadable of [true, false]) {
    it(`R3-2${unreadable ? '' : ' control'} (baseline removed by a local delete that went out${unreadable ? ', then an unreadable v2' : ', no later message'}): the stale deferred offer is kept and restores x when the editor closes; no second delete`, async () => {
      await connectWith({ [x]: 'x v1\n' });
      const filePath = path.join(ws, x);
      dirtyEditorRegistry.setDirty(filePath, true);
      await broadcast(await entry(x, 'x v1\n', T0 + 30_000));
      await unlink(filePath);
      await service.handleFileDeletedByPath(filePath, ws, 'proj');
      await settle();
      expect(deletes()).toEqual([idOf(x)]);
      expect(baselineOf(idOf(x))).toBeUndefined();
      if (unreadable) await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000, ['content']));
      expect(deferredContents()).toEqual(['x v1\n']);
      const mark = marks();
      expect(await closeEditor(filePath)).toEqual({ deletes: [idOf(x)], onDisk: 'x v1\n' });
      expect(sentSince(mark.sent)).toEqual([]);
    });
  }
});

describe('a deferred remote write an unreadable message overtook neither re-pushes nor deletes when replayed (review P1-1)', () => {
  const x = 'docs/x.md';
  const deferredContents = () => [...(service as any).deferredRemoteWrites.values()].map((w: any) => w.file.content);
  const deletes = () => FakeSocket.log.filter((m) => m.type === 'fileDelete').map((m) => m.syncId);
  const touch = (filePath: string, at: number) => utimes(filePath, new Date(at), new Date(at));
  /** Track looks started by a retry timer or a save's redo too, so settle() waits for them. */
  const trackLooks = () => {
    const real = (service as any).writeRemoteFileToDisk.bind(service);
    (service as any).writeRemoteFileToDisk = (...args: unknown[]) => { const p = real(...args); pending.push(p); return p; };
  };

  /** docs/x.md synced at v1 and open with unsaved edits; the phone's readable v2 is deferred; then, if asked, an unreadable v3 arrives. */
  async function v2Deferred(unreadableV3: boolean) {
    await connectWith({ [x]: 'x v1\n' });
    const filePath = path.join(ws, x);
    dirtyEditorRegistry.setDirty(filePath, true);
    await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000));
    if (unreadableV3) await broadcast(await entry(x, 'x v3 from tablet\n', T0 + 120_000, ['content']));
    expect(deferredContents()).toEqual(['x v2 from phone\n']);
    return filePath;
  }
  /** The editor closes without saving; what went to the server since `mark`, and what is on disk. */
  async function closeEditor(filePath: string, mark: ReturnType<typeof marks>) {
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    return { sent: (await pushesSince(mark.sent)).map((p) => [p.relativePath, p.content]), deletes: deletes(), onDisk: await readFile(filePath, 'utf-8').catch(() => null) };
  }

  it('control: with no unreadable message, an mtime-only touch of unchanged v1 then closing re-pushes v1 (mtime last-writer-wins)', async () => {
    const filePath = await v2Deferred(false);
    await touch(filePath, T0 + 90_000);
    const mark = marks();
    expect(await closeEditor(filePath, mark)).toEqual({ sent: [[x, 'x v1\n']], deletes: [], onDisk: 'x v1\n' });
  });

  it('after an unreadable v3, an mtime-only touch of unchanged v1 then closing pushes nothing over v3', async () => {
    const filePath = await v2Deferred(true);
    await touch(filePath, T0 + 90_000);
    const mark = marks();
    expect(await closeEditor(filePath, mark)).toEqual({ sent: [], deletes: [], onDisk: 'x v1\n' });
    expect(sentSince(mark.sent)).toEqual([]);
  });

  /**
   * On a fresh connection, before the server's first sync response: x (synced at v1) is open with unsaved
   * edits and the phone's readable v2 is deferred; another tool writes v2 to x and its save is pushed; then, if
   * asked, an unreadable v3 arrives. The response (from a server without push acks) settles the push as stored,
   * so the baseline reaches v2 after v3. Then x is removed with no unlink event.
   */
  async function baselineReachesV2ThenGone(unreadableV3: boolean) {
    await writeDocs(ws, { [x]: 'x v1\n' });
    await service.syncProject(ws, 'proj');
    const socket = FakeSocket.last;
    socket.onopen!();
    await vi.waitFor(() => expect(socket.sent.some((m) => m.type === 'projectSyncRequest')).toBe(true), { timeout: 10_000 });
    const filePath = path.join(ws, x);
    dirtyEditorRegistry.setDirty(filePath, true);
    await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000));
    await writeFile(filePath, 'x v2 from phone\n');
    const saving = service.handleFileSaved(filePath, ws, 'proj');
    await vi.waitFor(() => expect(socket.sent.some((m) => m.type === 'fileContentPush')).toBe(true));
    if (unreadableV3) await broadcast(await entry(x, 'x v3 from tablet\n', T0 + 120_000, ['content']));
    expect(deferredContents()).toEqual(['x v2 from phone\n']);
    await respond({});
    await saving;
    expect((service as any).projectStates.get('proj').get(idOf(x)).contentHash).toBe(sha256('x v2 from phone\n'));
    await unlink(filePath);
    return filePath;
  }

  it('control: with no unreadable message, closing over a removed x synced at v2 sends its delete', async () => {
    const filePath = await baselineReachesV2ThenGone(false);
    expect((await closeEditor(filePath, marks())).deletes).toEqual([idOf(x)]);
  });

  it('after an unreadable v3, a baseline that reached v2 and x removed with no unlink event: closing sends no fileDelete', async () => {
    const filePath = await baselineReachesV2ThenGone(true);
    const mark = marks();
    expect(await closeEditor(filePath, mark)).toEqual({ sent: [], deletes: [], onDisk: null });
    expect(sentSince(mark.sent)).toEqual([]);
  });

  it('an unreadable v3 that arrives while the replay of v2 reads x stops its re-push', async () => {
    const filePath = await v2Deferred(false);
    await touch(filePath, T0 + 90_000);
    const read = holdNextRead(filePath);
    const mark = marks();
    dirtyEditorRegistry.setDirty(filePath, false);
    await read.entered;
    await broadcast(await entry(x, 'x v3 from tablet\n', T0 + 120_000, ['content']));
    read.release();
    await settle();
    expect(sentSince(mark.sent)).toEqual([]);
    expect(await readFile(filePath, 'utf-8')).toBe('x v1\n');
  });

  it('a retry of the replay, scheduled for an unreadable local copy after the unreadable v3, neither re-pushes nor deletes', async () => {
    const filePath = await v2Deferred(true);
    const release = await cannotRead(filePath, 'injected');
    trackLooks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    expect([...(service as any).unknownRetries.keys()]).toHaveLength(1);
    await release();
    await touch(filePath, T0 + 90_000);
    const mark = marks();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    await settle();
    expect(sentSince(mark.sent)).toEqual([]);
    expect(await readFile(filePath, 'utf-8')).toBe('x v1\n');
  });

  it('a replay paused for a local save in progress, run again when the save proves unchanged, does not re-push', async () => {
    const filePath = await v2Deferred(true);
    await touch(filePath, T0 + 90_000);
    trackLooks();
    const save = holdNextRead(filePath);
    const saving = service.handleFileSaved(filePath, ws, 'proj');
    await save.entered;
    const mark = marks();
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    save.release();
    await saving;
    await settle();
    expect(sentSince(mark.sent)).toEqual([]);
    expect(await readFile(filePath, 'utf-8')).toBe('x v1\n');
  });
});

describe('an unreadable message during an unchanged save in progress keeps the paused newer offer, as it keeps a deferred write (adversary N1)', () => {
  const x = 'docs/x.md';
  const conflictCopies = async () => (await tree(ws)).filter(([rel]) => rel.includes('(conflict'));

  /**
   * docs/x.md synced at v1 (its mtime moved to `mtime` first, as a re-save does). An unchanged save of x is in
   * progress when the phone's readable v2 arrives, so v2 is paused for the save. Then `during` runs, then the
   * save ends. Returns x on disk and the content pushes since v2 arrived.
   */
  async function v2PausedBySave(during: () => Promise<void>, mtime = T0) {
    await connectWith({ [x]: 'x v1\n' });
    const filePath = path.join(ws, x);
    await utimes(filePath, new Date(mtime), new Date(mtime));
    trackReplays();
    const endSave = await saveHeldInProgress(filePath);
    await broadcast(await entry(x, 'x v2 from phone\n', T0 + 60_000));
    expect(saveRedos(x)).toBe(1);
    const mark = marks();
    await during();
    await endSave();
    return { onDisk: await readFile(filePath, 'utf-8'), pushed: (await pushesSince(mark.sent)).map((p) => [p.relativePath, p.content]), sent: sentSince(mark.sent, ['fileDelete']) };
  }
  const unreadableV3 = async () => { await broadcast(await entry(x, 'x v3 from tablet\n', T0 + 120_000, ['content'])); };

  it('N1-open control: with no later message, the readable v2 paused by the save is written when the save ends', async () => {
    expect(await v2PausedBySave(async () => {})).toEqual({ onDisk: 'x v2 from phone\n', pushed: [], sent: [] });
  });

  it('N1-open: after an unreadable v3 during the save, the readable v2 is still written when the save ends (as a kept deferred write is), and nothing is sent', async () => {
    expect(await v2PausedBySave(unreadableV3)).toEqual({ onDisk: 'x v2 from phone\n', pushed: [], sent: [] });
  });

  it('N1 next attempt: the v2 written at the save\'s end is the agreed version, so a later readable v3 is written over it with no conflict copy, and nothing is sent', async () => {
    await v2PausedBySave(unreadableV3);
    const mark = marks();
    await broadcast(await entry(x, 'x v3 from tablet\n', T0 + 120_000));
    expect(await readFile(path.join(ws, x), 'utf-8')).toBe('x v3 from tablet\n');
    expect(await conflictCopies()).toEqual([]);
    expect(sentSince(mark.sent)).toEqual([]);
  });

  it('N1 (mtime) control: an unchanged save that left x newer than v2 keeps x and re-pushes v1 when the save ends (mtime last-writer-wins)', async () => {
    expect(await v2PausedBySave(async () => {}, T0 + 90_000)).toEqual({ onDisk: 'x v1\n', pushed: [[x, 'x v1\n']], sent: [] });
  });

  it('N1 (mtime): after an unreadable v3 during the save, the kept v2 keeps x when the save ends and pushes nothing over v3', async () => {
    expect(await v2PausedBySave(unreadableV3, T0 + 90_000)).toEqual({ onDisk: 'x v1\n', pushed: [], sent: [] });
  });
});

describe('an unreadable message cancels a remote delete deferred for a dirty editor (review P1-2)', () => {
  const x = 'docs/x.md';
  const deferredDeletes = () => [...(service as any).deferredRemoteDeletes.keys()];
  const tombstone = (rel: string, projectId = 'proj') => deliver({ type: 'fileDeleteBroadcast', syncId: idOf(rel), fromConnectionId: 'tablet' }, projectId);
  const pushed = async (mark: ReturnType<typeof marks>) => (await pushesSince(mark.sent)).map((p) => [p.relativePath, p.content]);

  /** docs/x.md synced at v1, open with unsaved edits, deleted elsewhere (deferred here), and edited on disk here with no save event yet. */
  async function tombstoneOverEditedX() {
    await connectWith({ [x]: 'x v1\n', 'docs/y.md': 'y v1\n' });
    const filePath = path.join(ws, x);
    dirtyEditorRegistry.setDirty(filePath, true);
    await tombstone(x);
    expect(deferredDeletes()).toEqual([filePath]);
    await writeDocs(ws, { [x]: 'x edited here\n' }, T0 + 30_000);
    return filePath;
  }

  it('control: closing the editor over the diverged copy re-pushes it (a local edit wins over the delete)', async () => {
    const filePath = await tombstoneOverEditedX();
    const mark = marks();
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    expect(await pushed(mark)).toEqual([[x, 'x edited here\n']]);
  });

  it('after an unreadable update of x, closing the editor sends nothing and leaves the edit on disk', async () => {
    const filePath = await tombstoneOverEditedX();
    await broadcast(await entry(x, 'x v3 from phone\n', T0 + 120_000, ['content']));
    expect(deferredDeletes()).toEqual([]);
    const mark = marks();
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    expect(sentSince(mark.sent)).toEqual([]);
    expect(await readFile(filePath, 'utf-8')).toBe('x edited here\n');
  });

  it('guard: an unreadable message about another doc, or about x in another project, leaves the deferred delete', async () => {
    const filePath = await tombstoneOverEditedX();
    const other = await mkdtemp(path.join(os.tmpdir(), 'decrypt-skip-q-'));
    try {
      await connectWith({ [x]: 'x v1\n' }, 'projQ', other);
      await broadcast(await entry('docs/y.md', 'y v2 from phone\n', T0 + 60_000, ['content']));
      await broadcast(await entry(x, 'x v2 in Q\n', T0 + 60_000, ['content']), 'projQ');
      expect(deferredDeletes()).toEqual([filePath]);
      const mark = marks();
      dirtyEditorRegistry.setDirty(filePath, false);
      await settle();
      expect(await pushed(mark)).toEqual([[x, 'x edited here\n']]);
    } finally {
      service.disconnectProject('projQ');
      await rm(other, { recursive: true, force: true });
    }
  });

  describe('inside the Local wiki', () => {
    const wiki = 'nimbalyst-local/wiki';
    const zebra = `${wiki}/Zebra.md`;
    const apple = `${wiki}/Apple.md`;
    const page = '---\nid: 01J9Z3K6V4C2W8N5QX7R1T0BHM\n---\n# Zebra\n\nNotes.\n';

    /** Zebra.md and Apple.md carry one page id (the phone moved Zebra to Apple); Zebra is open with unsaved edits when its delete arrives. */
    async function movedPageTombstoneDeferred() {
      await connectWith({ [`${wiki}/.nimbalyst-wiki.yaml`]: 'formatVersion: 1\n', [zebra]: page, [apple]: page });
      const filePath = path.join(ws, zebra);
      dirtyEditorRegistry.setDirty(filePath, true);
      await tombstone(zebra);
      expect(deferredDeletes()).toEqual([filePath]);
      return filePath;
    }
    const trashed = async () => readdir(path.join(ws, wiki, '.trash')).catch(() => []);

    it('control: closing the editor moves the unchanged stale copy to the wiki trash', async () => {
      const filePath = await movedPageTombstoneDeferred();
      dirtyEditorRegistry.setDirty(filePath, false);
      await settle();
      expect(await trashed()).toHaveLength(1);
      await expect(stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('after an unreadable update of Zebra, closing the editor leaves Zebra in place and trashes nothing', async () => {
      const filePath = await movedPageTombstoneDeferred();
      await broadcast(await entry(zebra, page.replace('Notes.', 'Newer notes.'), T0 + 120_000, ['content']));
      const mark = marks();
      dirtyEditorRegistry.setDirty(filePath, false);
      await settle();
      expect(await trashed()).toEqual([]);
      expect(await readFile(filePath, 'utf-8')).toBe(page);
      expect(sentSince(mark.sent)).toEqual([]);
    });

    /** Zebra's deferred delete is resolved while an unchanged save of Zebra is in progress, so the save pauses it; then `during` runs and the save ends. */
    async function deleteResolvePausedBySave(during: () => Promise<void>) {
      const filePath = await movedPageTombstoneDeferred();
      trackReplays();
      const endSave = await saveHeldInProgress(filePath);
      dirtyEditorRegistry.setDirty(filePath, false);
      await settle();
      expect(saveRedos(zebra)).toBe(1);
      await during();
      const mark = marks();
      await endSave();
      return { filePath, mark };
    }

    it('N1 control (a delete paused by a save): the deferred delete of Zebra, paused by an unchanged save, moves Zebra to the wiki trash when the save ends', async () => {
      await deleteResolvePausedBySave(async () => {});
      expect(await trashed()).toHaveLength(1);
    });

    it('N1 (a delete paused by a save): an unreadable update of Zebra during the save still cancels the paused delete, so the save\'s end trashes nothing and sends nothing', async () => {
      const { filePath, mark } = await deleteResolvePausedBySave(async () => {
        await broadcast(await entry(zebra, page.replace('Notes.', 'Newer notes.'), T0 + 120_000, ['content']));
      });
      expect(await trashed()).toEqual([]);
      expect(await readFile(filePath, 'utf-8')).toBe(page);
      expect(sentSince(mark.sent)).toEqual([]);
    });
  });
});

describe('a stale sync response or a re-push does not publish over a newer unreadable message (review R1-R3)', () => {
  const a = 'docs/a.md';
  const x = 'docs/x.md';
  const y = 'docs/y.md';
  const deletes = () => FakeSocket.log.filter((m) => m.type === 'fileDelete').map((m) => m.syncId);
  const pushed = async (mark: ReturnType<typeof marks>) => (await pushesSince(mark.sent)).map((p) => [p.relativePath, p.content]);
  const unreadableX = async () => broadcast(await entry(x, 'x v3 from tablet\n', T0 + 120_000, ['content']));

  /** Deliver a sync response whose first offer (docs/a.md) holds its local read; `during` runs while it is held. */
  async function heldResponse(response: object, during: () => Promise<void>) {
    const read = holdNextRead(path.join(ws, a));
    const from = pending.length;
    await provider.handleMessage('proj', JSON.stringify(syncResponse(response)));
    await read.entered;
    await during();
    read.release();
    await settle(from);
  }
  const aV2 = () => entry(a, 'a v2 from phone\n', T0 + 60_000);

  /** x synced at v1 and removed here with no unlink event; the response offers a's v2, then x at v1. */
  async function offerOfRemovedX(during: () => Promise<void>) {
    await connectWith({ [a]: 'a v1\n', [x]: 'x v1\n' });
    await unlink(path.join(ws, x));
    await heldResponse({ updatedFiles: [await aV2(), await entry(x, 'x v1\n', T0)] }, during);
  }
  it('R1 control: a later offer of x at the synced version, x removed here, sends its delete', async () => {
    await offerOfRemovedX(async () => {});
    expect(deletes()).toEqual([idOf(x)]);
  });
  it('R1: an unreadable v3 of x that arrives while the response handles an earlier offer stops x\'s delete', async () => {
    await offerOfRemovedX(unreadableX);
    expect(deletes()).toEqual([]);
  });

  /** x synced at v1 and edited here with no save event; the response offers a's v2, then the phone's v2 of x. */
  async function offerOverEditedX(during: () => Promise<void>) {
    await connectWith({ [a]: 'a v1\n', [x]: 'x v1\n' });
    await writeDocs(ws, { [x]: 'x edited here\n' }, T0 + 30_000);
    const mark = marks();
    await heldResponse({ updatedFiles: [await aV2(), await entry(x, 'x v2 from phone\n', T0 + 60_000)] }, during);
    return pushed(mark);
  }
  it('R1 control: a later offer of x over a diverged copy re-pushes the local edit', async () => {
    expect(await offerOverEditedX(async () => {})).toEqual([[x, 'x edited here\n']]);
  });
  it('R1: an unreadable v3 of x that arrives while the response handles an earlier offer stops the re-push', async () => {
    expect(await offerOverEditedX(unreadableX)).toEqual([]);
  });

  /** x open with unsaved edits and edited on disk; the response offers a's v2 and deletes x; then the editor closes. */
  async function tombstoneOfDirtyX(during: () => Promise<void>) {
    await connectWith({ [a]: 'a v1\n', [x]: 'x v1\n' });
    const filePath = path.join(ws, x);
    dirtyEditorRegistry.setDirty(filePath, true);
    await writeDocs(ws, { [x]: 'x edited here\n' }, T0 + 30_000);
    const mark = marks();
    await heldResponse({ updatedFiles: [await aV2()], deletedSyncIds: [idOf(x)] }, during);
    dirtyEditorRegistry.setDirty(filePath, false);
    await settle();
    return pushed(mark);
  }
  it('R1 control: the response\'s delete of x is deferred for the editor and re-pushes the edit when it closes', async () => {
    expect(await tombstoneOfDirtyX(async () => {})).toEqual([[x, 'x edited here\n']]);
  });
  it('R1: an unreadable v3 of x that arrives while the response handles an earlier offer stops the response\'s delete of x', async () => {
    expect(await tombstoneOfDirtyX(unreadableX)).toEqual([]);
  });

  /** x and y edited here with no save event; the response offers a's v2 and asks for x and y. */
  async function needFromClientXY(during: () => Promise<void>) {
    await connectWith({ [a]: 'a v1\n', [x]: 'x v1\n', [y]: 'y v1\n' });
    await writeDocs(ws, { [x]: 'x edited here\n', [y]: 'y edited here\n' }, T0 + 30_000);
    const mark = marks();
    await heldResponse({ updatedFiles: [await aV2()], needFromClient: [idOf(x), idOf(y)] }, during);
    return pushed(mark);
  }
  it('R2 control: needFromClient pushes both docs', async () => {
    expect(await needFromClientXY(async () => {})).toEqual([[x, 'x edited here\n'], [y, 'y edited here\n']]);
  });
  it('R2: an unreadable v3 of x that arrives while the response handles an earlier offer keeps x out of the push; y is still pushed', async () => {
    expect(await needFromClientXY(unreadableX)).toEqual([[y, 'y edited here\n']]);
    expect((service as any).projectStates.get('proj').get(idOf(x)).contentHash).toBe(sha256('x v1\n'));
  });

  /** Hold the first AES-GCM encryption (a push's) until the test releases it; decryption is not held. */
  function holdEncryption() {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let held = false;
    setAesGcmImplementation({
      decrypt: webCryptoAesGcm.decrypt,
      encrypt: async (k, iv, data) => {
        if (!held) { held = true; enter(); await gate; }
        return webCryptoAesGcm.encrypt(k, iv, data);
      },
    });
    return { entered, release };
  }

  /** x edited here; the phone's readable v2 is refused as diverged and the edit re-pushed; `during` runs while the push encrypts. */
  async function repushWhileEncrypting(during: () => Promise<void>) {
    await connectWith({ [x]: 'x v1\n' });
    await writeDocs(ws, { [x]: 'x edited here\n' }, T0 + 30_000);
    const mark = marks();
    const crypt = holdEncryption();
    const from = pending.length;
    await provider.handleMessage('proj', JSON.stringify({ type: 'fileContentBroadcast', fromConnectionId: 'phone', ...(await entry(x, 'x v2 from phone\n', T0 + 60_000)) }));
    await crypt.entered;
    await during();
    crypt.release();
    await settle(from);
    return { pushed: await pushed(mark), baseline: (service as any).projectStates.get('proj').get(idOf(x)).contentHash };
  }
  it('R3 control: the re-push of a diverged copy is sent once encrypted, and the baseline moves to it', async () => {
    expect(await repushWhileEncrypting(async () => {})).toEqual({ pushed: [[x, 'x edited here\n']], baseline: sha256('x edited here\n') });
  });
  it('R3: an unreadable v3 of x handled while the re-push encrypts cancels the send, and the baseline stays', async () => {
    expect(await repushWhileEncrypting(unreadableX)).toEqual({ pushed: [], baseline: sha256('x v1\n') });
  });

  /** x and y edited here; the response asks for both; `during` runs while the batch encrypts. */
  async function needFromClientWhileEncrypting(during: () => Promise<void>) {
    await connectWith({ [x]: 'x v1\n', [y]: 'y v1\n' });
    await writeDocs(ws, { [x]: 'x edited here\n', [y]: 'y edited here\n' }, T0 + 30_000);
    const mark = marks();
    const crypt = holdEncryption();
    const from = pending.length;
    await provider.handleMessage('proj', JSON.stringify(syncResponse({ needFromClient: [idOf(x), idOf(y)] })));
    await crypt.entered;
    await during();
    crypt.release();
    await settle(from);
    return pushed(mark);
  }
  it('R3 control (batch): needFromClient sends both docs once encrypted', async () => {
    expect(await needFromClientWhileEncrypting(async () => {})).toEqual([[x, 'x edited here\n'], [y, 'y edited here\n']]);
  });
  it('R3 (batch): an unreadable v3 of x handled while the batch encrypts drops x from the frame; y is still sent', async () => {
    expect(await needFromClientWhileEncrypting(unreadableX)).toEqual([[y, 'y edited here\n']]);
    expect((service as any).projectStates.get('proj').get(idOf(x)).contentHash).toBe(sha256('x v1\n'));
  });
});

describe('under the main process AES-GCM (node:crypto)', () => {
  it('PM-D25: an entry whose path or content fails is skipped and logged with the same error name', async () => {
    const { nodeAesGcm } = await import('../nodeAesGcm');
    setAesGcmImplementation(nodeAesGcm);
    await connectWith({ 'docs/a.md': 'v1 local\n', 'docs/e.md': 'e v1\n' });
    const before = await serviceState();
    const mark = marks();
    await respond({ updatedFiles: [await entry('docs/a.md', 'v2 from phone\n', T0 + 60_000, ['content'])], newFiles: [await entry('docs/e.md', 'e v1\n', T0, ['path'])] });
    await expectUntouched(before, mark, [idOf('docs/a.md'), idOf('docs/e.md')]);
    expect(skipLines(idOf('docs/a.md')).map((l) => l.text)).toEqual([expect.stringContaining('content (OperationError)')]);
    expect(skipLines(idOf('docs/e.md')).map((l) => l.text)).toEqual([expect.stringContaining('path (OperationError)')]);
  });
});
