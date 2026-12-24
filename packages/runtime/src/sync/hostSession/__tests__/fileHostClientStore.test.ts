// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostError, HostFrame, HostTranscriptEntry } from '@nimbalyst/collab-protocol';
import { createHostClient, createMemoryHostClientStore, HOST_CLIENT_SEND_RETRY_MS, type HostClient, type HostClientStore, type OutboxEntry, type RouteBinding } from '../hostClient';
import { createMemoryPipePair, type HostPipe } from '../pipe';
import { createHostResponder, type HostBackend } from '../hostResponder';
import { createFileHostClientStore, hostStoreHasOutbox, HostStoreLockedError, HostStoreUnverifiedWriteError, removeHostStore, setAsideHostOutbox, type FileHostClientStore, type FileHostClientStoreOptions, type FileStoreFs, type FileStoreReport } from '../fileHostClientStore';
import { FAST_FS, faultFs, filesUnder, lostTexts, recoveredFiles, textsOnDisk, type FaultFs, type FaultSpec } from './storeFaults';

/**
 * The store names kept copies with a random suffix. The recovery collision
 * table turns this on so two copies get the same first-choice name; it is off
 * everywhere else.
 */
const fixedRandom = vi.hoisted(() => ({ on: false }));
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  const randomBytes = (size: number) => (fixedRandom.on ? Buffer.alloc(size, 0xaa) : real.randomBytes(size));
  return { ...real, randomBytes };
});

const dirs: string[] = [];
const open: FileHostClientStore[] = [];
afterEach(() => {
  for (const store of open.splice(0)) { try { store.close(); } catch { /* already closed */ } }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'nimbalyst-host-store-'));
  dirs.push(dir);
  return path.join(dir, 'host');
}

// Writes in these tables go through `update`, as the client's do; the store has no setter.
function seedBinding(store: HostClientStore, binding: RouteBinding): void {
  store.update((state) => ({ next: { ...state, binding }, result: undefined }));
}
function seedEntry(store: HostClientStore, entry: OutboxEntry): void {
  store.update((state) => ({ next: { ...state, outbox: state.outbox.some((e) => e.id === entry.id) ? state.outbox.map((e) => (e.id === entry.id ? entry : e)) : [...state.outbox, entry] }, result: undefined }));
}
function dropEntry(store: HostClientStore, id: string): void {
  store.update((state) => (state.outbox.some((e) => e.id === id) ? { next: { ...state, outbox: state.outbox.filter((e) => e.id !== id) }, result: undefined } : { result: undefined }));
}

function storeAt(dir: string, options: FileHostClientStoreOptions = {}): FileHostClientStore {
  const store = createFileHostClientStore(dir, { flushDelayMs: 60_000, fs: FAST_FS, ...options });
  open.push(store);
  return store;
}

function row(seq: number, content = `row ${seq}`): HostTranscriptEntry {
  return { seq, createdAt: 1_000 + seq, source: 'claude-code', direction: 'output', content, hidden: false };
}

function entry(id: string, extra: Partial<OutboxEntry> = {}): OutboxEntry {
  return { id, op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 's1', promptId: id, text: `prompt ${id}` }, sentOnBootId: null, sends: 0, state: 'pending', createdAt: 1, ...extra };
}

const binding = { hostId: 'host-1', hostName: 'lab', epoch: 'm:1', bootId: 'boot-1', protocol: 1 };
const onDisk = (dir: string) => JSON.parse(readFileSync(path.join(dir, 'client.json'), 'utf8')) as { binding: unknown; outbox: OutboxEntry[] };

describe('file host client store', () => {
  it('has an outbox entry on disk before putOutbox returns, and the next store reads it back', () => {
    const dir = scratch();
    const first = storeAt(dir);
    seedBinding(first, binding);
    seedEntry(first, entry('p1'));
    expect(onDisk(dir).outbox.map((e) => e.id)).toEqual(['p1']);
    seedEntry(first, entry('p1', { sentOnBootId: 'boot-1', sends: 1 }));
    expect(onDisk(dir).outbox).toEqual([expect.objectContaining({ id: 'p1', sentOnBootId: 'boot-1', sends: 1 })]);
    seedEntry(first, entry('p2'));
    dropEntry(first, 'p1');
    expect(onDisk(dir).outbox.map((e) => e.id)).toEqual(['p2']);
    first.close();
    expect(hostStoreHasOutbox(dir)).toBe(true);
    const second = storeAt(dir);
    expect(second.read().binding).toEqual(binding);
    expect(second.read().outbox.map((e) => e.id)).toEqual(['p2']);
    expect(second.reports).toEqual([]);
  });
});

describe('a client.json a newer Nimbalyst wrote', () => {
  /** A directory as a newer version left it: its format, a field this version does not know, a cached tail, and a temp of its own. */
  function newerDir(contents: Record<string, unknown> = { format: 2, binding, outbox: [entry('typed')], sessions: null, more: {} }): { dir: string; files: () => Record<string, string> } {
    const dir = scratch();
    mkdirSync(path.join(dir, 'ranges'), { recursive: true });
    writeFileSync(path.join(dir, 'client.json'), JSON.stringify(contents));
    writeFileSync(path.join(dir, 'client.json.tmp-999-1'), '{"format":2');
    writeFileSync(path.join(dir, 'ranges', 'czE.json'), '{}');
    return { dir, files: () => Object.fromEntries([...filesUnder(dir)].map(([file, text]) => [path.relative(dir, file), text])) };
  }

  it('is not opened, and nothing in its directory is written, moved or removed, however often it is tried', () => {
    const { dir, files } = newerDir();
    const before = files();
    const reports: FileStoreReport[] = [];
    for (let i = 0; i < 2; i++) {
      // Released each time: the refusal is about the file, not a directory left claimed.
      expect(() => storeAt(dir, { onReport: (report) => reports.push(report) })).toThrow(expect.objectContaining({ name: 'HostStoreNewerFormatError', format: 2, message: 'It was saved by a newer version of Nimbalyst.' }));
      expect(files()).toEqual(before);
    }
    expect(reports).toEqual([]);
    // The launch check counts it as work, so the route is opened at launch and says why it cannot be used.
    expect(hostStoreHasOutbox(dir)).toBe(true);
    // Upgraded again: the file is as the newer version left it, and one this version can read opens.
    writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ format: 1, binding, outbox: [entry('typed')], sessions: null }));
    expect(storeAt(dir).read().outbox.map((e) => e.id)).toEqual(['typed']);
  });

  it('can still be removed with its host: its cached tails go, and the file and what it holds stay', () => {
    const { dir, files } = newerDir();
    const { 'ranges/czE.json': _tail, ...rest } = files();
    expect(removeHostStore(dir, { fs: FAST_FS })).toEqual({ removedDir: false, keptUnsent: 1, keptRecovered: 0, reports: [] });
    expect(files()).toEqual(rest);
    // The claim is released.
    expect(removeHostStore(dir, { fs: FAST_FS })).toMatchObject({ removedDir: false });
  });

  it.each([
    ['an older format', { format: 0, binding, outbox: [entry('typed')], sessions: null }],
    ['a format that is not a whole number', { format: '2', binding, outbox: [entry('typed')], sessions: null }],
    ['an unknown key in this format', { format: 1, binding, outbox: [entry('typed')], sessions: null, more: 1 }],
  ])('changes nothing for %s: kept in recovered/ and started empty', (_name, contents) => {
    const { dir } = newerDir(contents);
    const store = storeAt(dir);
    expect(store.read()).toEqual({ binding: null, outbox: [] });
    expect(store.reports.map((r) => [r.kind, r.unsentRequests])).toContainEqual(['invalidEnvelope', 1]);
    expect(recoveredFiles(dir).map((file) => readFileSync(file, 'utf8'))).toContain(JSON.stringify(contents));
  });
});

describe('cached transcript tails', () => {
  it('keeps the newest rows within the row and byte bounds, moving tailSeq and never cursor or anchor', () => {
    const dir = scratch();
    const store = storeAt(dir, { maxRows: 4, maxBytes: 1_100 });
    const rows = [1, 2, 3, 4, 5, 6].map((seq) => row(seq));
    store.setRange('s1', { epoch: 'm:1', rows, cursor: 6, tailSeq: 1, anchor: { seq: 6, createdAt: row(6).createdAt } });
    expect(store.getRange('s1')).toEqual({ epoch: 'm:1', rows: rows.slice(2), cursor: 6, tailSeq: 3, anchor: { seq: 6, createdAt: row(6).createdAt } });
    // A row that alone takes most of the byte bound pushes the older ones out.
    const big = row(7, 'x'.repeat(800));
    store.setRange('s1', { ...store.getRange('s1')!, rows: [...store.getRange('s1')!.rows, big], cursor: 7, anchor: { seq: 7, createdAt: big.createdAt } });
    expect(store.getRange('s1')!.rows.map((r) => r.seq)).toEqual([6, 7]);
    expect(store.getRange('s1')).toMatchObject({ tailSeq: 6, cursor: 7, anchor: { seq: 7 } });
    // A caller appending to what it read does not change what is stored.
    store.getRange('s1')!.rows.push(row(99));
    expect(store.getRange('s1')!.rows.map((r) => r.seq)).toEqual([6, 7]);
    store.close();
    expect(storeAt(dir).getRange('s1')).toMatchObject({ tailSeq: 6, cursor: 7, rows: [expect.objectContaining({ seq: 6 }), expect.objectContaining({ seq: 7 })] });
  });

  it('coalesces range writes until the delay or flush, and keeps tails for the most recently written sessions only', () => {
    const dir = scratch();
    const timers: Array<() => void> = [];
    let clock = 1;
    const store = storeAt(dir, { maxSessions: 2, now: () => clock++, setTimer: (cb) => { timers.push(cb); return timers.length; }, clearTimer: () => {} });
    const range = (seq: number) => ({ epoch: 'm:1', rows: [row(seq)], cursor: seq, tailSeq: seq });
    store.setRange('a', range(1));
    store.setRange('a', range(2));
    expect(timers).toHaveLength(1);
    expect(existsSync(path.join(dir, 'ranges'))).toBe(false);
    timers[0]();
    expect(readdirSync(path.join(dir, 'ranges'))).toHaveLength(1);
    store.setRange('b', range(1));
    store.setRange('c', range(1));
    expect(store.cachedSessionIds()).toEqual(['c', 'b']);
    expect(store.getRange('a')).toBeNull();
    store.flush();
    expect(readdirSync(path.join(dir, 'ranges')).sort()).toHaveLength(2);
    store.close();
    const next = storeAt(dir);
    expect(next.getRange('a')).toBeNull();
    expect(next.getRange('b')).toMatchObject({ cursor: 1 });
    expect(next.cachedSessionIds().sort()).toEqual(['b', 'c']);
  });

  it('treats an unreadable tail as absent and says so', () => {
    const dir = scratch();
    const first = storeAt(dir);
    first.setRange('s1', { epoch: 'm:1', rows: [row(1)], cursor: 1, tailSeq: 1 });
    first.close();
    const [name] = readdirSync(path.join(dir, 'ranges'));
    writeFileSync(path.join(dir, 'ranges', name), '{"sessionId":"s1","rows":[');
    const second = storeAt(dir);
    expect(second.getRange('s1')).toBeNull();
    expect(second.reports.map((r) => r.kind)).toEqual(['rangeUnreadable']);
  });
});

describe('crash consistency', () => {
  it('refuses a write interrupted between the temp file and the rename, changing nothing', () => {
    const dir = scratch();
    let failRename = false;
    const store = storeAt(dir, { fs: { renameSync: (from, to) => { if (failRename) throw new Error('EIO'); renameSync(from, to); } } });
    seedEntry(store, entry('p1'));
    failRename = true;
    expect(() => seedEntry(store, entry('p2'))).toThrow('EIO');
    expect(() => dropEntry(store, 'p1')).toThrow('EIO');
    expect(store.read().outbox.map((e) => e.id)).toEqual(['p1']);
    expect(onDisk(dir).outbox.map((e) => e.id)).toEqual(['p1']);
    expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('keeps a temp file a crash left behind, with what the person typed, and reports it', () => {
    const dir = scratch();
    const first = storeAt(dir);
    seedEntry(first, entry('p1'));
    first.close();
    // The process died after writing the temp file and before the rename.
    writeFileSync(path.join(dir, 'client.json.tmp-123-9'), JSON.stringify({ format: 1, binding: null, outbox: [entry('p1'), entry('p2')], sessions: null }));
    const reports: string[] = [];
    const second = storeAt(dir, { onReport: (report) => reports.push(report.kind) });
    expect(reports).toEqual(['leftoverTemp']);
    expect(second.read().outbox.map((e) => e.id)).toEqual(['p1']);
    const [kept] = second.reports;
    expect(kept).toMatchObject({ kind: 'leftoverTemp', unsentRequests: 2 });
    expect(readFileSync(kept.preservedAt!, 'utf8')).toContain('prompt p2');
    expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('keeps a copy of a truncated client.json, reports it, and starts without it', () => {
    const dir = scratch();
    const first = storeAt(dir);
    seedBinding(first, binding);
    seedEntry(first, entry('p1'));
    first.close();
    const whole = readFileSync(path.join(dir, 'client.json'), 'utf8');
    writeFileSync(path.join(dir, 'client.json'), whole.slice(0, whole.length - 20));
    const second = storeAt(dir);
    expect(second.reports).toEqual([expect.objectContaining({ kind: 'unreadable', file: path.join(dir, 'client.json') })]);
    const copy = second.reports[0].preservedAt!;
    expect(readFileSync(copy, 'utf8')).toBe(whole.slice(0, whole.length - 20));
    expect(readFileSync(copy, 'utf8')).toContain('prompt p1');
    expect(second.read().binding).toBeNull();
    expect(second.read().outbox).toEqual([]);
    // The first write replaces the unreadable file; the copy stays.
    seedEntry(second, entry('p9'));
    expect(onDisk(dir).outbox.map((e) => e.id)).toEqual(['p9']);
    expect(existsSync(copy)).toBe(true);
  });

  it('keeps the readable entries of a file with unreadable ones, and a copy of the whole file', () => {
    const dir = scratch();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ format: 1, binding, outbox: [entry('p1'), { id: 'p2', op: 'mystery' }], sessions: null }));
    const store = storeAt(dir);
    expect(store.read().outbox.map((e) => e.id)).toEqual(['p1']);
    expect(store.read().binding).toEqual(binding);
    expect(store.reports).toEqual([expect.objectContaining({ kind: 'invalidEntries', unsentRequests: 1 })]);
    expect(readFileSync(store.reports[0].preservedAt!, 'utf8')).toContain('mystery');
  });
});

describe('one store per directory', () => {
  it('refuses a second store in this process until the first closes', () => {
    const dir = scratch();
    const first = storeAt(dir);
    expect(() => createFileHostClientStore(dir)).toThrow(HostStoreLockedError);
    seedEntry(first, entry('p1'));
    first.close();
    expect(storeAt(dir).read().outbox.map((e) => e.id)).toEqual(['p1']);
  });
});

// ---------------------------------------------------------------------------
// Durability tables
// ---------------------------------------------------------------------------

/**
 * Every store operation against every fault, with the same four checks in
 * every cell:
 *
 * 1. The call either returned with the new state fully on disk, or failed
 *    with the old state fully on disk (a simulated death may leave either).
 * 2. Nothing the person typed that reached the disk is lost: after a reopen it
 *    is in `client.json` or in a kept copy a report named.
 * 3. Nothing is sent that is not on disk (a returned `putOutbox` is on disk;
 *    the client's own sends are checked in the client row below).
 * 4. Reopening reports exactly what it preserved: the files it adds to
 *    `recovered/` are the ones its reports name, and no temp file is left.
 *
 * Faults go through the store's `fs` seam (`storeFaults.ts`), never by
 * mocking `node:fs`. A cell's failures are collected, so a red run lists
 * every failing cell at once.
 */

const OLD_TEXT = 'typed: the old prompt';
const NEW_TEXT = 'typed: the new prompt';
const typed = (id: string, text: string) => entry(id, { request: { type: 'submitPrompt', sessionId: 's1', promptId: id, text } });
const OLD_ENTRY = typed('old-1', OLD_TEXT);
const NEW_ENTRY = typed('new-1', NEW_TEXT);
const B2 = { ...binding, bootId: 'boot-2' };
const L1 = { sessions: [], fetchedAt: 1 };
const L2 = { sessions: [], fetchedAt: 2 };

interface DiskState { binding: unknown; outbox: unknown; sessions: unknown }
const OLD_STATE: DiskState = { binding, outbox: [OLD_ENTRY], sessions: L1 };

const WRITE_OPS: Record<string, { apply(store: FileHostClientStore): void; next: DiskState }> = {
  setBinding: { apply: (s) => seedBinding(s, B2), next: { ...OLD_STATE, binding: B2 } },
  putOutbox: { apply: (s) => seedEntry(s, NEW_ENTRY), next: { ...OLD_STATE, outbox: [OLD_ENTRY, NEW_ENTRY] } },
  removeOutbox: { apply: (s) => dropEntry(s, 'old-1'), next: { ...OLD_STATE, outbox: [] } },
  setSessionList: { apply: (s) => s.setSessionList(L2), next: { ...OLD_STATE, sessions: L2 } },
};

const isClientTemp = (file: string) => path.basename(file).startsWith('client.json.tmp-');

/** Faults on the steps of one `client.json` write. `optional`: a step an implementation may not have. */
const WRITE_FAULTS: Array<{ name: string; spec: (dir: string) => FaultSpec; optional?: boolean }> = [
  { name: 'short write', spec: () => ({ op: 'writeSync', kind: 'shortWrite', on: isClientTemp }) },
  { name: 'short write reported as complete', spec: () => ({ op: 'writeSync', kind: 'lyingShortWrite', on: isClientTemp }) },
  { name: 'throw at open', spec: () => ({ op: 'openSync', kind: 'throw', on: isClientTemp }) },
  { name: 'throw at write', spec: () => ({ op: 'writeSync', kind: 'throw', on: isClientTemp }) },
  { name: 'throw at fsync', spec: () => ({ op: 'fsyncSync', kind: 'throw', on: isClientTemp }) },
  { name: 'throw at close', spec: () => ({ op: 'closeSync', kind: 'throw', on: isClientTemp }) },
  { name: 'throw at rename', spec: () => ({ op: 'renameSync', kind: 'throw', on: isClientTemp }) },
  { name: 'a rename that lands and then reports a failure', spec: () => ({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp }) },
  { name: 'a failed rename whose re-read fails', spec: (dir) => ({ op: 'renameSync', kind: 'throw', on: isClientTemp, then: { op: 'readFileSync', kind: 'throw', on: (file) => file === path.join(dir, 'client.json') } }) },
  { name: 'throw at the directory sync', spec: (dir) => ({ op: 'fsyncSync', kind: 'throw', on: (file) => file === dir }), optional: true },
  { name: 'die after open', spec: () => ({ op: 'openSync', kind: 'dieAfter', on: isClientTemp }) },
  { name: 'die after write', spec: () => ({ op: 'writeSync', kind: 'dieAfter', on: isClientTemp }) },
  { name: 'die after fsync', spec: () => ({ op: 'fsyncSync', kind: 'dieAfter', on: isClientTemp }) },
  { name: 'die after close', spec: () => ({ op: 'closeSync', kind: 'dieAfter', on: isClientTemp }) },
  { name: 'die after rename', spec: () => ({ op: 'renameSync', kind: 'dieAfter', on: isClientTemp }) },
  { name: 'die after the directory sync', spec: (dir) => ({ op: 'fsyncSync', kind: 'dieAfter', on: (file) => file === dir }), optional: true },
];

function seedOld(dir: string): void {
  const store = createFileHostClientStore(dir, { flushDelayMs: 60_000, fs: FAST_FS });
  seedBinding(store, binding);
  seedEntry(store, OLD_ENTRY);
  store.setSessionList(L1);
  store.close();
}

function diskState(dir: string): DiskState | 'missing' | 'unparsable' {
  const file = path.join(dir, 'client.json');
  if (!existsSync(file)) return 'missing';
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as DiskState;
    return { binding: parsed.binding, outbox: parsed.outbox, sessions: parsed.sessions };
  } catch {
    return 'unparsable';
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const memoryState = (store: FileHostClientStore): DiskState => ({ binding: store.read().binding, outbox: store.read().outbox, sessions: store.readFile().sessions });

/** Reopen with the real file system; checks 2 and 4. */
function reopenChecks(dir: string, required: Iterable<string>, earlierReports: readonly FileStoreReport[], problems: string[]): FileHostClientStore | null {
  const before = new Set(recoveredFiles(dir));
  let again: FileHostClientStore;
  try {
    again = storeAt(dir);
  } catch (error) {
    problems.push(`reopen failed: ${(error as Error).message}`);
    return null;
  }
  const added = recoveredFiles(dir).filter((file) => !before.has(file));
  const named = again.reports.map((r) => r.preservedAt).filter((p): p is string => !!p).sort();
  if (!same(added, named)) problems.push(`reopen kept ${JSON.stringify(added.map((f) => path.basename(f)))} but its reports name ${JSON.stringify(named.map((f) => path.basename(f)))}`);
  const temps = readdirSync(dir).filter((name) => name.includes('.tmp-'));
  if (temps.length > 0) problems.push(`temp files left after reopen: ${temps.join(', ')}`);
  const lost = lostTexts(dir, required, [...earlierReports, ...again.reports]);
  if (lost.length > 0) problems.push(`lost what the person typed: ${lost.join(', ')}`);
  return again;
}

function writeCell(opName: string, fault: (typeof WRITE_FAULTS)[number]): string[] {
  const problems: string[] = [];
  const op = WRITE_OPS[opName];
  const dir = scratch();
  seedOld(dir);
  const shim = faultFs(fault.spec(path.resolve(dir)));
  const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
  let returned = false;
  try { op.apply(store); returned = true; } catch { /* checked below */ }
  const died = shim.dead;
  if (!shim.hit && !fault.optional) problems.push('the fault was never reached');
  const disk = diskState(dir);
  if (died) {
    if (!same(disk, OLD_STATE) && !same(disk, op.next)) problems.push(`after a death the disk holds neither state: ${JSON.stringify(disk).slice(0, 120)}`);
  } else if (returned) {
    if (!same(disk, op.next)) problems.push(`returned, but the disk does not hold the new state: ${typeof disk === 'string' ? disk : JSON.stringify(disk).slice(0, 120)}`);
    if (!same(memoryState(store), op.next)) problems.push('returned, but memory does not hold the new state');
  } else {
    if (!same(disk, OLD_STATE)) problems.push(`failed, but the disk does not hold the old state: ${typeof disk === 'string' ? disk : JSON.stringify(disk).slice(0, 120)}`);
    if (!same(memoryState(store), OLD_STATE)) problems.push('failed, but memory does not hold the old state');
  }
  // Check 3: a putOutbox that returned is a send the client may now make.
  if (!died && returned && opName === 'putOutbox' && !(typeof disk === 'object' && (disk.outbox as OutboxEntry[]).some((e) => e.id === 'new-1'))) problems.push('putOutbox returned with the entry not on disk');
  const required = textsOnDisk(dir, [OLD_TEXT, NEW_TEXT]);
  // A remove that took effect may drop the old prompt; nothing else may go.
  if (opName === 'removeOutbox' && same(disk, op.next)) required.delete(OLD_TEXT);
  // A store whose disk died is closed too (closing needs no disk), which frees the directory for the reopen.
  try { store.close(); } catch (error) { if (!died) problems.push(`close threw: ${(error as Error).message}`); }
  reopenChecks(dir, required, store.reports, problems);
  return problems;
}

/** Disk conditions an open must handle; each writes the directory as a crash or damage would leave it. */
const CONDITIONS: Record<string, (dir: string) => void> = {
  'a leftover temp file': (dir) => {
    seedOld(dir);
    writeFileSync(path.join(dir, 'client.json.tmp-999-1'), JSON.stringify({ format: 1, binding, outbox: [OLD_ENTRY, NEW_ENTRY], sessions: L1 }));
  },
  'a leftover temp file cut short': (dir) => {
    seedOld(dir);
    const whole = JSON.stringify({ format: 1, binding, outbox: [OLD_ENTRY, NEW_ENTRY], sessions: L1 });
    writeFileSync(path.join(dir, 'client.json.tmp-999-1'), whole.slice(0, whole.indexOf(NEW_TEXT) + NEW_TEXT.length + 3));
  },
  'an empty client.json': (dir) => { seedOld(dir); writeFileSync(path.join(dir, 'client.json'), ''); },
  'an unparsable client.json': (dir) => {
    seedOld(dir);
    const whole = readFileSync(path.join(dir, 'client.json'), 'utf8');
    writeFileSync(path.join(dir, 'client.json'), whole.slice(0, whole.length - 15));
  },
  'a parseable client.json with a wrong envelope': (dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ format: 1, binding, outbox: { 'new-1': NEW_ENTRY }, sessions: null }));
  },
  'a client.json of an older format': (dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ format: 0, binding, outbox: [OLD_ENTRY], sessions: L1, more: NEW_TEXT }));
  },
  'a valid client.json with one invalid entry': (dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ format: 1, binding, outbox: [OLD_ENTRY, { id: 'bad', op: 'mystery', request: { text: NEW_TEXT } }], sessions: L1 }));
  },
};

/** Open on a condition, then the first write (which replaces `client.json`), then a reopen. */
function openCell(condition: string, fault?: FaultSpec): string[] {
  const problems: string[] = [];
  const dir = scratch();
  CONDITIONS[condition](dir);
  const required = textsOnDisk(dir, [OLD_TEXT, NEW_TEXT]);
  const clientBefore = existsSync(path.join(dir, 'client.json')) ? readFileSync(path.join(dir, 'client.json')) : null;
  const shim = faultFs(fault);
  const recoveredBefore = new Set(recoveredFiles(dir));
  let store: FileHostClientStore | null = null;
  const logged: FileStoreReport[] = [];
  try {
    store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000, onReport: (report) => logged.push({ ...report }) });
  } catch { /* checked below */ }
  // The fault is for the open only.
  shim.arm(undefined);
  if (store && !shim.dead) {
    const added = recoveredFiles(dir).filter((file) => !recoveredBefore.has(file));
    const named = store.reports.map((r) => r.preservedAt).filter((p): p is string => !!p).sort();
    if (!same(added, named)) problems.push(`open kept ${JSON.stringify(added.map((f) => path.basename(f)))} but its reports name ${JSON.stringify(named.map((f) => path.basename(f)))}`);
    // What onReport saw (and logged) names the kept copy too.
    const loggedNamed = logged.map((r) => r.preservedAt).filter((p): p is string => !!p).sort();
    if (!same(loggedNamed, named)) problems.push('onReport was called without the path of the kept copy');
    try {
      seedBinding(store, B2);
    } catch (error) {
      problems.push(`the first write failed: ${(error as Error).message}`);
    }
    const lost = lostTexts(dir, required, store.reports);
    if (lost.length > 0) problems.push(`after the first write, lost: ${lost.join(', ')}`);
    store.close();
    const again = reopenChecks(dir, required, store.reports, problems);
    const preservedAgain = again?.reports.filter((r) => r.preservedAt) ?? [];
    if (preservedAgain.length > 0) problems.push(`a second open preserved again: ${preservedAgain.map((r) => r.kind).join(', ')}`);
  } else {
    // Open failed or died: nothing may have been replaced, and a later open finds everything.
    const clientNow = existsSync(path.join(dir, 'client.json')) ? readFileSync(path.join(dir, 'client.json')) : null;
    if (!same(clientNow?.toString('base64') ?? null, clientBefore?.toString('base64') ?? null)) problems.push('a failed open changed client.json');
    reopenChecks(dir, required, [...(store?.reports ?? []), ...logged], problems);
  }
  return problems;
}

function report(cells: Array<[string, string[]]>): string {
  return cells.filter(([, problems]) => problems.length > 0).map(([name, problems]) => `${name}:\n    ${problems.join('\n    ')}`).join('\n');
}

describe('durability table', () => {
  it('holds the four checks for every write operation under every fault', () => {
    const cells: Array<[string, string[]]> = [];
    for (const opName of Object.keys(WRITE_OPS)) {
      for (const fault of WRITE_FAULTS) cells.push([`${opName} / ${fault.name}`, writeCell(opName, fault)]);
    }
    expect(cells.length).toBe(Object.keys(WRITE_OPS).length * WRITE_FAULTS.length);
    expect(report(cells)).toBe('');
  });

  it('holds them for an open of every damaged directory, then its first write and a second open', () => {
    const cells: Array<[string, string[]]> = [];
    for (const condition of Object.keys(CONDITIONS)) cells.push([condition, openCell(condition)]);
    expect(report(cells)).toBe('');
  });

  it('holds them when an open of a damaged directory fails or dies at any one of its calls', () => {
    const cells: Array<[string, string[]]> = [];
    for (const condition of Object.keys(CONDITIONS)) {
      // How many calls this open makes, then a fault at each.
      const probe = scratch();
      CONDITIONS[condition](probe);
      const counting = faultFs();
      const probed = createFileHostClientStore(probe, { fs: counting.fs, flushDelayMs: 60_000 });
      const openCalls = counting.calls.length;
      probed.close();
      for (let at = 1; at <= openCalls; at++) {
        for (const kind of ['throw', 'dieBefore', 'dieAfter'] as const) {
          cells.push([`${condition} / ${kind} at call ${at} (${counting.calls[at - 1].op} ${path.basename(counting.calls[at - 1].path ?? '')})`, openCell(condition, { at, kind })]);
        }
      }
    }
    if (process.env.E15_COUNT) console.log(`open faults: ${cells.length} cells`);
    expect(cells.length).toBeGreaterThan(100);
    expect(report(cells)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// One store per directory in this process
// ---------------------------------------------------------------------------

/**
 * Within a process a directory has at most one live store or removal. A
 * second open and a removal are refused while a store is live; after any call
 * that failed, died or finished, a fresh open succeeds at once.
 */
describe('one store per directory in this process', () => {
  const SETUPS: Record<string, (dir: string) => void> = {
    'a valid client.json': seedOld,
    'a leftover temp file': CONDITIONS['a leftover temp file'],
    'an unparsable client.json': CONDITIONS['an unparsable client.json'],
  };
  type Call = 'open' | 'removal' | 'setting aside' | 'a write, then close';

  function run(call: Call, dir: string, fs: Partial<FileStoreFs>): void {
    if (call === 'removal') { removeHostStore(dir, { fs, flushDelayMs: 60_000 }); return; }
    if (call === 'setting aside') { setAsideHostOutbox(dir, { fs, flushDelayMs: 60_000 }); return; }
    const store = createFileHostClientStore(dir, { fs, flushDelayMs: 60_000 });
    try {
      if (call === 'a write, then close') seedEntry(store, NEW_ENTRY);
    } finally {
      // A store whose file system died is closed too: closing needs no disk.
      try { store.close(); } catch { /* the fault */ }
    }
  }

  function registryCell(setup: string, call: Call, fault?: FaultSpec): string[] {
    const problems: string[] = [];
    const dir = scratch();
    SETUPS[setup](dir);
    const shim = faultFs(fault);
    try { run(call, dir, shim.fs); } catch { /* the fault */ }
    let fresh: FileHostClientStore;
    try {
      fresh = storeAt(dir);
    } catch (error) {
      problems.push(`a fresh open after the call was refused: ${(error as Error).message}`);
      return problems;
    }
    try {
      open.push(createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 }));
      problems.push('a second open while a store is live succeeded');
    } catch (error) {
      if (!(error instanceof HostStoreLockedError)) problems.push(`a second open failed with ${(error as Error).message}`);
    }
    try {
      removeHostStore(dir, { fs: FAST_FS });
      problems.push('a removal while a store is live succeeded');
    } catch (error) {
      if (!(error instanceof HostStoreLockedError)) problems.push(`a removal failed with ${(error as Error).message}`);
    }
    fresh.close();
    try { storeAt(dir).close(); } catch (error) { problems.push(`an open after the close was refused: ${(error as Error).message}`); }
    return problems;
  }

  it('refuses a second open and a removal while a store is live, and frees the directory after every call that failed, died or finished', () => {
    const cells: Array<[string, string[]]> = [];
    for (const setup of Object.keys(SETUPS)) {
      for (const call of ['open', 'removal', 'setting aside', 'a write, then close'] as Call[]) {
        const probe = scratch();
        SETUPS[setup](probe);
        const counting = faultFs();
        run(call, probe, counting.fs);
        cells.push([`${setup} / ${call} / no fault`, registryCell(setup, call)]);
        for (let at = 1; at <= counting.calls.length; at++) {
          for (const kind of ['throw', 'dieBefore', 'dieAfter'] as const) {
            cells.push([`${setup} / ${call} / ${kind} at call ${at} (${counting.calls[at - 1].op} ${path.basename(counting.calls[at - 1].path ?? '')})`, registryCell(setup, call, { at, kind })]);
          }
        }
      }
    }
    if (process.env.E15_COUNT) console.log(`registry table: ${cells.length} cells`);
    expect(cells.length).toBeGreaterThan(100);
    expect(report(cells)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Another writer of client.json
// ---------------------------------------------------------------------------

/**
 * Detection, not prevention: a write first compares client.json on disk with
 * the bytes this store last read or wrote. On a mismatch it reports
 * `externalWriter`, refuses this and every later write, and leaves the other
 * writer's file alone. A read error there fails the write and is not a
 * foreign writer.
 */
describe('another writer of client.json', () => {
  const clientOf = (dir: string) => path.join(path.resolve(dir), 'client.json');
  const Q = JSON.stringify({ format: 1, binding, outbox: [typed('q-1', 'typed: a foreign prompt Q')], sessions: null });
  const R = JSON.stringify({ format: 1, binding, outbox: [typed('r-1', 'typed: a foreign prompt R')], sessions: null });
  const CORRUPT = '{"format":1,"binding":null,"outb';
  const STARTS_FW: Record<string, (dir: string) => void> = {
    'an empty directory': (dir) => { mkdirSync(dir, { recursive: true }); },
    'a valid client.json': seedOld,
    'a damaged client.json': CONDITIONS['an unparsable client.json'],
  };
  const MUTATIONS: Record<string, { apply(dir: string, shim: FaultFs): void; leaves(before: Buffer | null): Buffer | null; foreign: boolean }> = {
    'one foreign write': { apply: (dir) => writeFileSync(clientOf(dir), Q), leaves: () => Buffer.from(Q), foreign: true },
    'two foreign writes in a row': { apply: (dir) => { writeFileSync(clientOf(dir), Q); writeFileSync(clientOf(dir), R); }, leaves: () => Buffer.from(R), foreign: true },
    'a foreign delete': { apply: (dir) => unlinkSync(clientOf(dir)), leaves: () => null, foreign: true },
    'a foreign corrupt overwrite': { apply: (dir) => writeFileSync(clientOf(dir), CORRUPT), leaves: () => Buffer.from(CORRUPT), foreign: true },
    'a read error on the check': { apply: (dir, shim) => shim.arm({ op: 'readFileSync', kind: 'throw', on: (file) => file === clientOf(dir) }), leaves: (before) => before, foreign: false },
  };
  const bytesAt = (file: string) => (existsSync(file) ? readFileSync(file) : null);
  const sameBytes = (a: Buffer | null, b: Buffer | null) => (a === null ? b === null : b !== null && a.equals(b));

  function foreignCell(start: string, mutation: string, opName: string): string[] | null {
    const dir = scratch();
    STARTS_FW[start](dir);
    const file = clientOf(dir);
    const hasFile = existsSync(file);
    // Nothing to delete or to fail reading; a remove of an entry this store does not hold writes nothing.
    if (!hasFile && (mutation === 'a foreign delete' || mutation === 'a read error on the check')) return null;
    if (opName === 'removeOutbox' && start !== 'a valid client.json') return null;
    const problems: string[] = [];
    const shim = faultFs();
    const reports: FileStoreReport[] = [];
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000, onReport: (r) => reports.push({ ...r }) });
    open.push(store);
    const before = bytesAt(file);
    MUTATIONS[mutation].apply(dir, shim);
    const expected = MUTATIONS[mutation].leaves(before);
    const op = WRITE_OPS[opName];
    let error: unknown = null;
    try { op.apply(store); } catch (e) { error = e; }
    shim.arm(undefined);
    if (!sameBytes(bytesAt(file), expected)) problems.push(`client.json was changed: ${bytesAt(file)?.toString('utf8').slice(0, 80) ?? 'missing'}`);
    if (MUTATIONS[mutation].foreign) {
      if (!(error instanceof HostStoreLockedError)) problems.push(`the write was not refused as another writer's: ${error ? (error as Error).message : 'it returned'}`);
      if (!reports.some((r) => r.kind === 'externalWriter' && r.file === file)) problems.push('no externalWriter report');
      // Refused from then on, even with the disk no longer changing.
      try {
        seedEntry(store, typed('later-1', 'typed: later'));
        problems.push('a later write was accepted');
      } catch (e) {
        if (!(e instanceof HostStoreLockedError)) problems.push(`a later write failed with ${(e as Error).message}`);
      }
      if (!sameBytes(bytesAt(file), expected)) problems.push('a later write changed client.json');
    } else {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EIO') problems.push(`the write did not fail with the read error: ${error ? (error as Error).message : 'it returned'}`);
      if (reports.some((r) => r.kind === 'externalWriter')) problems.push('a read error was reported as another writer');
      try { op.apply(store); } catch (e) { problems.push(`the next write, with the disk readable, failed: ${(e as Error).message}`); }
      if (start === 'a valid client.json' && !same(diskState(dir), op.next)) problems.push('the next write did not land');
    }
    return problems;
  }

  it('N10: removing a host keeps recovered/ when an existence check hides it', () => {
    const dir = scratch();
    const store = storeAt(dir);
    seedBinding(store, binding);
    store.close();
    const kept = path.join(dir, 'recovered', 'client.json.earlier.invalid');
    mkdirSync(path.dirname(kept), { recursive: true });
    writeFileSync(kept, 'typed: a copy kept earlier');
    const shim = faultFs();
    shim.persist({ op: 'existsSync', kind: 'false', on: (f) => f.endsWith(`${path.sep}recovered`) });
    const removal = removeHostStore(dir, { fs: { ...shim.fs, fsyncSync: FAST_FS.fsyncSync! } });
    expect(removal).toMatchObject({ removedDir: false, keptRecovered: 1 });
    expect(readFileSync(kept, 'utf8')).toBe('typed: a copy kept earlier');
  });

  it('checks for another writer before the decision: a foreign change and a decision that writes nothing throws and never decides', () => {
    for (const mutation of ['one foreign write', 'a foreign delete', 'a foreign corrupt overwrite']) {
      const dir = scratch();
      seedOld(dir);
      const store = storeAt(dir);
      // A verified read first, so the next update does not read the file itself and must compare its bytes.
      store.read();
      MUTATIONS[mutation].apply(dir, faultFs());
      let decided = 0;
      expect(() => store.update((state) => { decided += 1; return { result: state.outbox.length }; }), mutation).toThrow(HostStoreLockedError);
      expect(decided, mutation).toBe(0);
      expect(() => store.read(), mutation).toThrow(HostStoreLockedError);
      store.close();
    }
  });

  it('F13: an existence check that hides an access failure is not another writer', () => {
    const dir = scratch();
    seedOld(dir);
    const shim = faultFs();
    const reports: FileStoreReport[] = [];
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000, onReport: (r) => reports.push({ ...r }) });
    open.push(store);
    shim.arm({ op: 'existsSync', kind: 'false', on: (file) => file === clientOf(dir) });
    seedBinding(store, B2);
    expect(reports.map((r) => r.kind)).toEqual([]);
    // An access error on the read itself fails that write only.
    shim.arm({ op: 'readFileSync', kind: 'throw', on: (file) => file === clientOf(dir) });
    expect(() => store.setSessionList(L2)).toThrow(/EIO/);
    store.setSessionList(L2);
    expect(diskState(dir)).toEqual({ ...OLD_STATE, binding: B2, sessions: L2 });
    expect(reports.map((r) => r.kind)).toEqual([]);
  });

  it('stops writing and reports it when client.json changed on disk, for every change and every write', () => {
    const cells: Array<[string, string[]]> = [];
    for (const start of Object.keys(STARTS_FW)) {
      for (const mutation of Object.keys(MUTATIONS)) {
        for (const opName of Object.keys(WRITE_OPS)) {
          const problems = foreignCell(start, mutation, opName);
          if (problems) cells.push([`${start} / ${mutation} / ${opName}`, problems]);
        }
      }
    }
    expect(cells.length).toBeGreaterThan(40);
    expect(report(cells)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Keeping files in recovered/
// ---------------------------------------------------------------------------

/**
 * Nothing in `recovered/` is ever replaced. With a fixed clock and a fixed
 * random suffix two copies want the same name: both must be kept, each report
 * must name the copy of its own run, and a copy already there is unchanged
 * byte for byte, also when the preservation fails or dies at any call.
 */
describe('keeping files in recovered/', () => {
  const NOW = 1_700_000_000_000;
  const TEXT_1 = 'typed: kept first';
  const TEXT_2 = 'typed: kept second';
  const EARLIER = 'an earlier kept copy, not to be replaced';
  const clientIn = (dir: string) => path.join(dir, 'client.json');
  const SOURCES: Record<string, (dir: string, text: string) => void> = {
    'a leftover temp file': (dir, text) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'client.json.tmp-999-1'), JSON.stringify({ format: 1, binding, outbox: [typed('t-1', text)], sessions: null }));
    },
    'an unreadable client.json': (dir, text) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(clientIn(dir), JSON.stringify({ format: 1, binding, outbox: [typed('t-1', text)], sessions: null }).slice(0, -10));
    },
    'a wrong envelope': (dir, text) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(clientIn(dir), JSON.stringify({ format: 1, binding, outbox: { 't-1': typed('t-1', text) }, sessions: null }));
    },
    'an invalid entry': (dir, text) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(clientIn(dir), JSON.stringify({ format: 1, binding, outbox: [{ id: 'bad', op: 'mystery', request: { text } }], sessions: null }));
    },
  };
  const VIA: Record<string, (dir: string, options: FileHostClientStoreOptions) => void> = {
    open: (dir, options) => { createFileHostClientStore(dir, options).close(); },
    removal: (dir, options) => { removeHostStore(dir, options); },
    'setting aside': (dir, options) => { setAsideHostOutbox(dir, options); },
  };
  const optionsFor = (reports: FileStoreReport[], fs: Partial<FileStoreFs> = FAST_FS): FileHostClientStoreOptions => ({ fs, now: () => NOW, flushDelayMs: 60_000, onReport: (r) => reports.push({ ...r }) });
  const recoveredIn = (dir: string) => path.join(dir, 'recovered');
  const holding = (dir: string, text: string) => [...filesUnder(recoveredIn(dir))].filter(([, content]) => content.includes(text)).map(([file]) => file);

  /** The name the first copy of `source` gets, learned from a probe directory. */
  function firstName(source: string, via: string): string {
    const probe = scratch();
    SOURCES[source](probe, TEXT_1);
    const reports: FileStoreReport[] = [];
    VIA[via](probe, optionsFor(reports));
    const named = reports.find((r) => r.preservedAt)?.preservedAt;
    if (!named) throw new Error(`the probe kept nothing for ${source}`);
    return path.basename(named);
  }

  function takeFirstName(dir: string, source: string, via: string): Map<string, string> {
    mkdirSync(recoveredIn(dir), { recursive: true });
    writeFileSync(path.join(recoveredIn(dir), firstName(source, via)), EARLIER);
    return filesUnder(recoveredIn(dir));
  }

  function unchanged(dir: string, earlier: Map<string, string>, problems: string[]): void {
    const now = filesUnder(recoveredIn(dir));
    for (const [file, content] of earlier) {
      if (now.get(file) !== content) problems.push(`an earlier copy in recovered/ was ${now.has(file) ? 'replaced' : 'removed'}: ${path.basename(file)}`);
    }
  }

  function collisionCell(source: string, via: string, arrangement: 'twice in a row' | 'the first name already taken'): string[] {
    const problems: string[] = [];
    const dir = scratch();
    const runs: Array<{ text: string; reports: FileStoreReport[] }> = [];
    const earlier = arrangement === 'the first name already taken' ? takeFirstName(dir, source, via) : new Map<string, string>();
    for (const text of arrangement === 'twice in a row' ? [TEXT_1, TEXT_2] : [TEXT_1]) {
      SOURCES[source](dir, text);
      const reports: FileStoreReport[] = [];
      try { VIA[via](dir, optionsFor(reports)); } catch (error) { problems.push(`the ${via} with ${text} failed: ${(error as Error).message}`); }
      runs.push({ text, reports });
    }
    for (const { text, reports } of runs) {
      const named = reports.map((r) => r.preservedAt).filter((p): p is string => !!p);
      if (named.length === 0) problems.push(`no report named a copy for ${text}`);
      for (const p of named) if (!existsSync(p) || !readFileSync(p, 'utf8').includes(text)) problems.push(`the report for ${text} names ${path.basename(p)}, which does not hold it`);
      if (holding(dir, text).length === 0) problems.push(`${text} is not kept in recovered/`);
    }
    if (runs.length === 2 && holding(dir, TEXT_1).some((file) => holding(dir, TEXT_2).includes(file))) problems.push('the two runs share a file');
    const lost = lostTexts(dir, runs.map((r) => r.text), runs.flatMap((r) => r.reports));
    if (lost.length > 0) problems.push(`lost: ${lost.join(', ')}`);
    unchanged(dir, earlier, problems);
    return problems;
  }

  /** The first name taken, then a fault at one call of the preservation; a reopen with a working disk keeps everything. */
  function preservationFaultCell(source: string, via: string, fault: FaultSpec): string[] {
    const problems: string[] = [];
    const dir = scratch();
    const earlier = takeFirstName(dir, source, via);
    SOURCES[source](dir, TEXT_1);
    const reports: FileStoreReport[] = [];
    const shim = faultFs(fault);
    try { VIA[via](dir, optionsFor(reports, shim.fs)); } catch { /* the fault */ }
    unchanged(dir, earlier, problems);
    try { VIA.open(dir, optionsFor(reports)); } catch (error) { problems.push(`the reopen failed: ${(error as Error).message}`); }
    unchanged(dir, earlier, problems);
    const lost = lostTexts(dir, [TEXT_1], reports);
    if (lost.length > 0) problems.push(`lost: ${lost.join(', ')}`);
    return problems;
  }

  it('keeps both copies when two want the same name, and never replaces one already there', () => {
    fixedRandom.on = true;
    try {
      const cells: Array<[string, string[]]> = [];
      for (const source of Object.keys(SOURCES)) {
        for (const via of Object.keys(VIA)) {
          for (const arrangement of ['twice in a row', 'the first name already taken'] as const) cells.push([`${source} / ${via} / ${arrangement}`, collisionCell(source, via, arrangement)]);
        }
      }
      expect(cells).toHaveLength(24);
      expect(report(cells)).toBe('');
    } finally {
      fixedRandom.on = false;
    }
  });

  it('leaves an earlier copy unchanged and loses nothing when the preservation fails or dies at any call', () => {
    fixedRandom.on = true;
    try {
      const cells: Array<[string, string[]]> = [];
      for (const source of Object.keys(SOURCES)) {
        for (const via of Object.keys(VIA)) {
          const probe = scratch();
          takeFirstName(probe, source, via);
          SOURCES[source](probe, TEXT_1);
          const counting = faultFs();
          try { VIA[via](probe, optionsFor([], counting.fs)); } catch { /* counted either way */ }
          for (let at = 1; at <= counting.calls.length; at++) {
            for (const kind of ['throw', 'dieBefore', 'dieAfter'] as const) {
              cells.push([`${source} / ${via} / ${kind} at call ${at} (${counting.calls[at - 1].op} ${path.basename(counting.calls[at - 1].path ?? '')})`, preservationFaultCell(source, via, { at, kind })]);
            }
          }
        }
      }
      expect(cells.length).toBeGreaterThan(100);
      expect(report(cells)).toBe('');
    } finally {
      fixedRandom.on = false;
    }
  });
});

// ---------------------------------------------------------------------------
// The launch check
// ---------------------------------------------------------------------------

describe('the launch check', () => {
  it('says yes for every directory an open would preserve from or drain, including a leftover temp file', () => {
    const temp = (dir: string) => writeFileSync(path.join(dir, 'client.json.tmp-999-1'), JSON.stringify({ format: 1, binding, outbox: [NEW_ENTRY], sessions: null }));
    const bindingOnly = (dir: string) => { const s = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 }); seedBinding(s, binding); s.close(); };
    const CASES: Record<string, { setup(dir: string): void; expected: boolean }> = {
      'no directory': { setup: () => {}, expected: false },
      'an empty directory': { setup: (dir) => { mkdirSync(dir, { recursive: true }); }, expected: false },
      'an empty outbox and no temp file': { setup: bindingOnly, expected: false },
      'an empty outbox and a leftover temp file': { setup: (dir) => { bindingOnly(dir); temp(dir); }, expected: true },
      'no client.json and a leftover temp file': { setup: (dir) => { mkdirSync(dir, { recursive: true }); temp(dir); }, expected: true },
      'an unparsable client.json': { setup: CONDITIONS['an unparsable client.json'], expected: true },
      'a wrong envelope': { setup: CONDITIONS['a parseable client.json with a wrong envelope'], expected: true },
      'an invalid entry': { setup: CONDITIONS['a valid client.json with one invalid entry'], expected: true },
      'an unsent entry': { setup: seedOld, expected: true },
    };
    const wrong = Object.entries(CASES).filter(([, c]) => { const dir = scratch(); c.setup(dir); return hostStoreHasOutbox(dir) !== c.expected; }).map(([name]) => name);
    expect(wrong).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Setting the requests aside when a host is removed
// ---------------------------------------------------------------------------

/**
 * The first step of removing a host. Afterwards an open, by this build or the
 * one before several folders (which reads `client.json` the same way), finds
 * nothing to send, and every request is in `recovered/` byte for byte. A
 * damaged file with no request that can be read is not written at all.
 */
describe('setting a store\'s requests aside', () => {
  const INVALID = 'a valid client.json with one invalid entry';
  const NOTHING = 'nothing typed';
  const REQUESTS = 'saved requests';
  const ALL_INVALID = 'a client.json with only invalid entries';
  /** Nothing in these can be read as a request, by any build. */
  const DAMAGED = ['an empty client.json', 'an unparsable client.json', 'a parseable client.json with a wrong envelope', 'a client.json of an older format', ALL_INVALID];
  const setups: Record<string, (dir: string) => void> = {
    ...CONDITIONS,
    [ALL_INVALID]: (dir) => { mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ format: 1, binding, outbox: [{ id: 'bad', op: 'mystery', request: { text: NEW_TEXT } }], sessions: L1 })); },
    [REQUESTS]: (dir) => { seedOld(dir); const s = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 }); seedEntry(s, NEW_ENTRY); s.close(); },
    [NOTHING]: (dir) => { seedOld(dir); const s = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 }); dropEntry(s, 'old-1'); s.close(); },
  };
  /** What setting aside finds in each: requests taken out of the outbox. The rest of what is kept was damaged or interrupted. */
  const TAKEN: Record<string, number> = { [REQUESTS]: 2, 'a leftover temp file': 1, 'a leftover temp file cut short': 1, [INVALID]: 1 };
  const typedFiles = (dir: string) => [...filesUnder(dir).values()].filter((text) => text.includes(OLD_TEXT) || text.includes(NEW_TEXT));
  const setAside = (dir: string, fs: Partial<FileStoreFs> = FAST_FS, reports: FileStoreReport[] = []) => setAsideHostOutbox(dir, { fs, onReport: (r) => reports.push(r) });

  it.each(Object.keys(setups).filter((name) => !DAMAGED.includes(name)))('%s: leaves nothing to send and everything else as it was, and does nothing the second time', (name) => {
    const dir = scratch();
    setups[name](dir);
    const [before, was] = [typedFiles(dir), diskState(dir)];
    const reports: FileStoreReport[] = [];
    const first = setAside(dir, FAST_FS, reports);
    expect(first.setAside).toBe(TAKEN[name] ?? 0);
    expect(first.keptUnsent).toBe(first.setAside);
    expect(hostStoreHasOutbox(dir)).toBe(false);
    expect([...filesUnder(dir).values()]).toEqual(expect.arrayContaining(before));
    expect(diskState(dir)).toEqual({ ...(was as DiskState), outbox: [] });
    // Every copy was said before it was written, and what a removal set aside is not called damage.
    expect(reports.filter((r) => r.kind === 'setAside').map((r) => r.unsentRequests)).toEqual(first.setAside > 0 ? [first.setAside] : []);
    expect(first.keptRecovered).toBe(recoveredFiles(dir).length - (first.setAside > 0 ? 1 : 0));
    const files = filesUnder(dir);
    const shim = faultFs();
    expect(setAside(dir, shim.fs)).toEqual({ ...first, setAside: 0 });
    expect(shim.calls.filter(({ op }) => op === 'writeSync' || op === 'renameSync' || op === 'unlinkSync')).toEqual([]);
    expect(filesUnder(dir)).toEqual(files);
    // What a removal reports and keeps afterwards.
    expect(removeHostStore(dir, { fs: FAST_FS })).toMatchObject({ removedDir: name === NOTHING, keptUnsent: first.keptUnsent, keptRecovered: first.keptRecovered });
  });

  const clientText = (dir: string) => readFileSync(path.join(dir, 'client.json'), 'utf8');

  it.each(DAMAGED)('%s stays as it is, beside the copy opening it makes, also when that copy is stored wrong or nothing may replace the file', (name) => {
    const fdPath = new Map<number, string>();
    // A disk that keeps other bytes than it was given, as many, and says nothing.
    const wrongCopy: Partial<FileStoreFs> = {
      ...FAST_FS,
      openSync: ((file: string, ...rest: [string, number?]) => { const fd = openSync(file, ...rest); fdPath.set(fd, file); return fd; }) as FileStoreFs['openSync'],
      writeSync: ((fd: number, data: Buffer, offset: number, length: number) => writeSync(fd, fdPath.get(fd)!.includes('recovered') ? Buffer.alloc(data.length, 120) : data, offset, length)) as FileStoreFs['writeSync'],
    };
    const denied: Partial<FileStoreFs> = { ...FAST_FS, renameSync: () => { throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' }); } };
    for (const fs of [FAST_FS, wrongCopy, denied]) {
      const dir = scratch();
      setups[name](dir);
      const before = clientText(dir);
      expect(setAside(dir, fs)).toEqual({ setAside: 0, keptUnsent: 0, keptRecovered: 1, empty: false });
      expect(clientText(dir)).toBe(before);
      expect(recoveredFiles(dir).map((file) => readFileSync(file, 'utf8') === before)).toEqual([fs !== wrongCopy || before === '']);
    }
  });

  it('leaves a client.json only a newer version can read, and everything beside it', () => {
    const dir = scratch();
    mkdirSync(path.join(dir, 'ranges'), { recursive: true });
    writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ format: 2, binding, outbox: [OLD_ENTRY], sessions: null, more: {} }));
    writeFileSync(path.join(dir, 'client.json.tmp-999-1'), '{"format":2');
    const files = filesUnder(dir);
    expect(setAside(dir)).toEqual({ setAside: 0, keptUnsent: 1, keptRecovered: 0, empty: false });
    expect(filesUnder(dir)).toEqual(files);
  });

  it('a rename that says it failed and cannot be checked at once is settled by reading again; one that never can be is not called done', () => {
    for (const lasting of [false, true]) {
      const dir = scratch();
      setups[REQUESTS](dir);
      const before = typedFiles(dir);
      const shim = faultFs();
      const client = path.join(path.resolve(dir), 'client.json');
      shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === client } });
      const renamed = () => shim.calls.some(({ op, path: at }) => op === 'renameSync' && isClientTemp(at!));
      if (lasting) shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === client, when: renamed });
      if (lasting) expect(() => setAside(dir, shim.fs)).toThrow(HostStoreUnverifiedWriteError);
      else expect(setAside(dir, shim.fs)).toEqual({ setAside: 2, keptUnsent: 2, keptRecovered: 0, empty: false });
      expect([...filesUnder(dir).values()]).toEqual(expect.arrayContaining(before));
      expect(setAside(dir)).toMatchObject({ keptUnsent: 2, keptRecovered: 0 });
    }
  });

  it('a copy that does not read back as written fails it, with the requests still in the outbox', () => {
    const dir = scratch();
    setups[REQUESTS](dir);
    const was = diskState(dir);
    const shim = faultFs();
    shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f.includes('recovered') });
    expect(() => setAside(dir, shim.fs)).toThrow(/EIO/);
    expect(diskState(dir)).toEqual(was);
  });

  function cell(name: string, fault: FaultSpec): string[] {
    const problems: string[] = [];
    const dir = scratch();
    setups[name](dir);
    const [before, was] = [typedFiles(dir), diskState(dir)];
    const damaged = DAMAGED.includes(name) ? clientText(dir) : null;
    const shim = faultFs(fault);
    let failure: unknown = null;
    try { setAside(dir, shim.fs); } catch (error) { failure = error; }
    const lost = () => before.filter((text) => ![...filesUnder(dir).values()].includes(text)).length;
    if (lost() > 0) problems.push('a file with what the person typed is nowhere byte for byte');
    const now = diskState(dir);
    const touched = (when: string) => { if (damaged !== null && clientText(dir) !== damaged) problems.push(`${when} changed a damaged client.json`); };
    touched('it');
    if (!failure && damaged === null && hostStoreHasOutbox(dir)) problems.push('returned with something left to send');
    if (typeof was === 'object' && damaged === null) {
      if (typeof now !== 'object') problems.push(`client.json is ${now}`);
      else if (!same(now, was) && !same(now, { ...was, outbox: [] })) problems.push('client.json holds neither the old state nor the old state with no requests');
      else if (failure && !shim.dead && !(failure instanceof HostStoreUnverifiedWriteError) && !same(now, was)) problems.push('failed plainly, but the requests are out of the outbox');
    }
    // With a disk that works again it is done, and counts each request once however many copies there are.
    try {
      const again = setAside(dir);
      if (again.keptUnsent !== (TAKEN[name] ?? 0)) problems.push(`counts ${again.keptUnsent} requests, not ${TAKEN[name] ?? 0}`);
    } catch (error) { problems.push(`a second try failed: ${(error as Error).message}`); }
    touched('a second try');
    if (damaged === null && hostStoreHasOutbox(dir)) problems.push('a second try left something to send');
    if (lost() > 0) problems.push('a second try lost a file with what the person typed');
    return problems;
  }

  it('loses nothing, and never returns with something left to send, when any one of its calls fails or is its last', () => {
    const cells: Array<[string, string[]]> = [];
    for (const name of Object.keys(setups)) {
      const probe = scratch();
      setups[name](probe);
      const counting = faultFs();
      setAside(probe, counting.fs);
      for (let at = 1; at <= counting.calls.length; at++) {
        for (const kind of ['throw', 'throwAfter', 'dieBefore', 'dieAfter'] as const) cells.push([`${name} / ${kind} at call ${at} (${counting.calls[at - 1].op} ${path.basename(counting.calls[at - 1].path ?? '')})`, cell(name, { at, kind })]);
      }
    }
    expect(cells.length).toBeGreaterThan(400);
    expect(report(cells)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// The client row: nothing is sent that is not on disk
// ---------------------------------------------------------------------------

describe('the client over a failing file store', () => {
  const settle = async (rounds = 6) => { for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

  /**
   * A prompt goes through two `client.json` writes before its frame leaves:
   * the new entry, then the record of which boot it is sent to. Each fault on
   * each of those writes; the host reads `client.json` from disk the moment a
   * frame arrives and checks the entry is there, recorded as sent to it.
   */
  let framesSent = 0;
  async function clientCell(writeIndex: 1 | 2, fault: (typeof WRITE_FAULTS)[number]): Promise<string[]> {
    const problems: string[] = [];
    const dir = scratch();
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    const pair = createMemoryPipePair();
    pair.host.onFrame((frame) => {
      const f = frame as unknown as Record<string, any>;
      if (f.type === 'hello') {
        pair.host.send({ type: 'reply', reqId: f.reqId, ok: true, result: { protocol: 1, host: { hostId: 'host-1', name: 'lab', version: '0', bootId: 'boot-1', platform: 'test' }, epoch: 'm:1', capabilities: [], decisionKinds: [], limits: { maxFrameBytes: 655360, maxOpenSessions: 8, maxPageMessages: 100, maxPageBytes: 524288 } } } as never);
        return;
      }
      if (f.type !== 'submitPrompt') return;
      framesSent += 1;
      const disk = diskState(dir);
      const saved = typeof disk === 'object' ? (disk.outbox as OutboxEntry[]).find((e) => e.id === f.promptId) : undefined;
      if (!saved || saved.sentOnBootId !== 'boot-1') problems.push(`${f.promptId} was sent without being on disk as sent to this boot (${typeof disk === 'string' ? disk : JSON.stringify(saved ?? null)})`);
      pair.host.send({ type: 'reply', reqId: f.reqId, ok: true, result: { promptId: f.promptId, status: 'queued', duplicate: false } } as never);
    });
    const client = createHostClient({ connect: async () => pair.client, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {} });
    try {
      client.start();
      await client.whenReady();
      // The binding is written; count client.json writes from here.
      const base = fault.spec(path.resolve(dir));
      shim.arm({ ...base, nth: writeIndex });
      const outcome = client.submitPrompt({ sessionId: 's1', text: NEW_TEXT, promptId: 'p1' }).then(() => 'resolved', (error: Error) => error.name);
      await settle();
      await Promise.race([outcome, settle(20)]);
      if (!shim.hit && !fault.optional) problems.push('the fault was never reached');
    } finally {
      client.close();
      try { store.close(); } catch { /* checked elsewhere */ }
    }
    return problems;
  }

  it('never sends a prompt whose entry is not on disk, for a fault at each step of both writes before the send', async () => {
    const cells: Array<[string, string[]]> = [];
    for (const writeIndex of [1, 2] as const) {
      for (const fault of WRITE_FAULTS) cells.push([`write ${writeIndex} / ${fault.name}`, await clientCell(writeIndex, fault)]);
    }
    expect(cells).toHaveLength(2 * WRITE_FAULTS.length);
    // Not vacuous: the cells whose write completed did send.
    expect(framesSent).toBeGreaterThanOrEqual(4);
    if (process.env.E15_COUNT) console.log(`client row: ${cells.length} cells, ${framesSent} frames sent`);
    expect(report(cells)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// What a caller is told after a failed write, and what the person does next
// ---------------------------------------------------------------------------

/**
 * The three writes before a send (a new request, Send again, the record of
 * which boot it goes to) tell the caller what is true of the request on disk:
 * absent is `notSaved`, pending is `queued`, waiting for the person is
 * `unchanged`, and a store that cannot tell is `unverified`, never `notSaved`.
 * Each cell then does what a person told that would do and counts how often
 * the host ran the text: `notSaved` retries under a new id (once in all),
 * `queued` waits (once), `unchanged` leaves it (never), `unverified` at most
 * once. Between, an in-process reconnect, a restart on the same boot and one
 * on a new boot. The host checks on every frame that the entry was on disk,
 * recorded as sent to it. Writes after the host answered keep the host's
 * outcome.
 */
describe('what a caller is told after a failed write', () => {
  const TEXT = 'typed: the contract prompt';
  const REFUSAL: HostError = { code: 'providerNotSignedIn', message: 'Sign in to the provider on the host.', retry: 'afterState' };
  const seeded = (extra: Partial<OutboxEntry>): OutboxEntry => ({ ...typed('c-1', TEXT), ...extra });
  const STARTS_C: Record<string, OutboxEntry | null> = {
    absent: null,
    'pending, never sent': seeded({}),
    'pending, sent once to this boot': seeded({ sentOnBootId: 'boot-1', sends: 1 }),
    'needs the person, sent to an earlier boot': seeded({ state: 'needsUser', sentOnBootId: 'boot-0', sends: 1, message: 'lab has no record of this.' }),
    'not confirmed by this boot': seeded({ state: 'notConfirmed', sentOnBootId: 'boot-1', sends: 5, message: 'Not confirmed by lab.' }),
    'refused until the person acts': seeded({ state: 'refused', sentOnBootId: 'boot-1', sends: 1, message: REFUSAL.message, refusal: REFUSAL }),
  };
  type Op = 'submitPrompt' | 'createSession' | 'answerDecision' | 'sendAgain';
  interface ContractFault { name: string; spec(dir: string): FaultSpec; unverifiable?: boolean }
  const reread = (dir: string): FaultSpec => ({ op: 'readFileSync', kind: 'throw', on: (file) => file === path.join(dir, 'client.json') });
  const CONTRACT_FAULTS: ContractFault[] = [
    { name: 'throw at write', spec: () => ({ op: 'writeSync', kind: 'throw', on: isClientTemp }) },
    { name: 'short write reported as complete', spec: () => ({ op: 'writeSync', kind: 'lyingShortWrite', on: isClientTemp }) },
    { name: 'throw at rename', spec: () => ({ op: 'renameSync', kind: 'throw', on: isClientTemp }) },
    { name: 'a rename that lands and then reports a failure', spec: () => ({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp }) },
    // The temp is still there, so the store can tell it did not land without reading client.json.
    { name: 'a failed rename whose re-read fails', spec: (dir) => ({ op: 'renameSync', kind: 'throw', on: isClientTemp, then: reread(dir) }) },
    { name: 'a landed rename whose re-read fails', spec: (dir) => ({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, then: reread(dir) }), unverifiable: true },
  ];

  const helloResult = (bootId: string, hostId = 'host-1') => ({ protocol: 1, host: { hostId, name: 'lab', version: '0', bootId, platform: 'test' }, epoch: 'm:1', capabilities: [], decisionKinds: [], limits: { maxFrameBytes: 655360, maxOpenSessions: 8, maxPageMessages: 100, maxPageBytes: 524288 } });

  /** A host that runs each operation key once, keeps what it ran across its own restarts, and answers status from that. */
  function contractHost(dir: string) {
    const recorded = new Set<string>();
    const runs: string[] = [];
    const problems: string[] = [];
    const state = { boot: 'boot-1', refuseNext: false, hostId: 'host-1' };
    const pipes: HostPipe[] = [];
    /** `<hostId>:<key>` of every operation a host received. */
    const sentTo: string[] = [];
    const keyOf = (f: Record<string, any>): string => (f.op ?? f.type) === 'submitPrompt' ? f.promptId : (f.op ?? f.type) === 'createSession' ? f.requestId : f.answerId;
    const textOf = (f: Record<string, any>): string => f.type === 'submitPrompt' ? f.text : f.type === 'createSession' ? f.initialPrompt?.text : f.answer?.value;
    const statusOf = (ref: Record<string, any>) => {
      const rec = recorded.has(keyOf(ref));
      if (ref.op === 'answerDecision') return { ...ref, ...(rec ? { outcome: 'applied', decisionState: 'answered' } : { outcome: 'notRecorded' }) };
      if (ref.op === 'createSession') return rec ? { op: 'createSession', requestId: ref.requestId, recorded: true, sessionId: `s-${ref.requestId}` } : { op: 'createSession', requestId: ref.requestId, recorded: false };
      return rec ? { ...ref, recorded: true, status: 'queued' } : { ...ref, recorded: false };
    };
    const connect = async () => {
      const pair = createMemoryPipePair();
      const boot = state.boot;
      const hostId = state.hostId;
      pair.host.onFrame((frame) => {
        const f = frame as unknown as Record<string, any>;
        const reply = (result: unknown) => pair.host.send({ type: 'reply', reqId: f.reqId, ok: true, result } as never);
        if (f.type === 'hello') { reply(helloResult(boot, hostId)); return; }
        if (f.type === 'getOperationStatus') { reply({ results: (f.ops as Array<Record<string, any>>).map(statusOf) }); return; }
        if (f.type !== 'submitPrompt' && f.type !== 'createSession' && f.type !== 'answerDecision') return;
        const key = keyOf(f);
        sentTo.push(`${hostId}:${key}`);
        const disk = diskState(dir);
        const saved = typeof disk === 'object' ? (disk.outbox as OutboxEntry[]).find((e) => e.id === key) : undefined;
        if (!saved || saved.sentOnBootId !== boot) problems.push(`${key} was sent without being on disk as sent to ${boot} (${JSON.stringify(saved ?? null)})`);
        // Nothing goes to a host unless client.json is bound to it.
        const boundTo = typeof disk === 'object' ? (disk.binding as RouteBinding | null)?.hostId ?? null : null;
        if (boundTo !== hostId) problems.push(`${key} was sent to ${hostId} with client.json bound to ${boundTo ?? 'no host'}`);
        if (state.refuseNext) {
          state.refuseNext = false;
          pair.host.send({ type: 'reply', reqId: f.reqId, ok: false, error: REFUSAL } as never);
          return;
        }
        const duplicate = recorded.has(key);
        if (!duplicate) { recorded.add(key); runs.push(textOf(f)); }
        reply(f.type === 'submitPrompt' ? { promptId: key, status: 'queued', duplicate }
          : f.type === 'createSession' ? { sessionId: `s-${key}`, created: !duplicate }
            : { outcome: 'applied', state: 'answered', decisionId: f.decisionId, answerId: key, ...(duplicate ? { duplicate: true } : {}) });
      });
      pipes.push(pair.host);
      return pair.client;
    };
    return { connect, runs, problems, state, sentTo, recorded, drop: () => pipes.at(-1)?.close({ code: 'closed' } as never), connects: () => pipes.length };
  }
  type ContractHost = ReturnType<typeof contractHost>;

  const clientFor = (store: FileHostClientStore, host: ContractHost) => createHostClient({ connect: host.connect, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {} });

  function call(client: HostClient, op: Op, id: string): Promise<unknown> {
    if (op === 'submitPrompt') return client.submitPrompt({ sessionId: 's1', text: TEXT, promptId: id });
    if (op === 'createSession') return client.createSession({ projectId: 'prj_1', provider: 'claude-code', initialPrompt: { text: TEXT }, requestId: id });
    if (op === 'answerDecision') return client.answerDecision({ sessionId: 's1', decisionId: 'd1', answer: { type: 'answer', value: TEXT }, answerId: id });
    return client.sendAgain(id);
  }

  type Settled = { ok: true; value: unknown } | { ok: false; error: unknown } | 'unsettled';
  /**
   * The waits below count event-loop turns, but a client connects on a zero-delay timer, which needs the clock to
   * move. On a fast machine every counted turn can pass first (the Linux CI runner did this). So a wait that has
   * not seen its result lets short timers come due once, in real time, and then counts its turns again.
   */
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const pastShortTimers = () => new Promise<void>((resolve) => setTimeout(resolve, 3));

  async function settled(promise: Promise<unknown>, turns = 40): Promise<Settled> {
    const holder: { result: Settled } = { result: 'unsettled' };
    promise.then((value) => { holder.result = { ok: true, value }; }, (error: unknown) => { holder.result = { ok: false, error }; });
    for (let round = 0; round < 2 && holder.result === 'unsettled'; round++) {
      if (round === 1) await pastShortTimers();
      for (let i = 0; i < turns && holder.result === 'unsettled'; i++) await turn();
    }
    return holder.result;
  }

  async function until(check: () => boolean, turns = 200): Promise<boolean> {
    for (let round = 0; round < 2; round++) {
      if (round === 1) await pastShortTimers();
      for (let i = 0; i < turns; i++) {
        if (check()) return true;
        await turn();
      }
    }
    return check();
  }

  /** What the caller was told, in the contract's words. */
  function told(result: Settled): string {
    if (result === 'unsettled') return 'unsettled';
    if (result.ok) return 'resolved';
    const error = result.error as { name?: string; disposition?: unknown; state?: string };
    if (typeof error.disposition === 'string') return error.disposition;
    return `${error.name ?? 'error'}${error.state ? `:${error.state}` : ''}`;
  }

  function diskEntry(dir: string, id: string): OutboxEntry | null {
    const disk = diskState(dir);
    return typeof disk === 'object' ? (disk.outbox as OutboxEntry[]).find((e) => e.id === id) ?? null : null;
  }

  function seedContract(dir: string, entry: OutboxEntry | null): void {
    const s = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
    seedBinding(s, binding);
    if (entry) seedEntry(s, entry);
    s.close();
  }

  const toldSeen = new Set<string>();

  /** Which recovery comes first: an in-process reconnect on the same boot, or a host restart before any reconnect. */
  type Order = 'reconnect first' | 'new boot first';

  async function contractCell(start: string, op: Op, writeIndex: 1 | 2, fault: ContractFault, order: Order = 'reconnect first'): Promise<string[]> {
    const problems: string[] = [];
    const dir = scratch();
    const host = contractHost(dir);
    const seed = STARTS_C[start];
    seedContract(dir, seed);
    const shim = faultFs();
    let store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    let client = clientFor(store, host);
    const closeAll = () => {
      try { client.close(); } catch { /* closing */ }
      try { store.close(); } catch { /* closing */ }
    };
    const restart = async (what: string) => {
      closeAll();
      store = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
      client = clientFor(store, host);
      client.start();
      if (told(await settled(client.whenReady(), 200)) !== 'resolved') problems.push(`not ready after ${what}`);
      await settled(new Promise(() => {}), 20);
    };
    try {
      // A pending entry stays pending, unsent, only when the connection's send record fails.
      if (seed?.state === 'pending') shim.arm({ op: 'renameSync', kind: 'throw', on: isClientTemp, nth: 2 });
      client.start();
      if (told(await settled(client.whenReady(), 200)) !== 'resolved') return ['never ready'];
      shim.arm(undefined);
      if (seed?.state === 'pending' && (host.runs.length > 0 || diskEntry(dir, 'c-1')?.state !== 'pending')) problems.push('arrange: the pending entry did not stay pending and unsent');
      shim.arm({ ...fault.spec(path.resolve(dir)), nth: writeIndex });
      const outcome = told(await settled(call(client, op, 'c-1')));
      const reached = shim.hit;
      shim.arm(undefined);
      toldSeen.add(outcome);
      const entry = diskEntry(dir, 'c-1');
      if (outcome === 'notSaved' && entry !== null) problems.push(`told notSaved, but on disk: ${JSON.stringify(entry)}`);
      if (outcome === 'queued' && entry?.state !== 'pending') problems.push(`told queued, but on disk: ${JSON.stringify(entry)}`);
      if (outcome === 'unchanged' && (!seed || entry?.state !== seed.state || entry?.sentOnBootId !== seed.sentOnBootId)) problems.push(`told unchanged, but on disk: ${JSON.stringify(entry)}`);
      if (fault.unverifiable && reached && outcome !== 'resolved' && outcome !== 'unverified') problems.push(`the store could not read back what it wrote, but the caller was told ${outcome}`);
      if (!['notSaved', 'queued', 'unchanged', 'unverified', 'resolved'].includes(outcome)) problems.push(`told ${outcome}`);
      // What the person does with it.
      if (outcome === 'notSaved') {
        const retry = told(await settled(call(client, op === 'sendAgain' ? 'submitPrompt' : op, 'c-2')));
        if (retry !== 'resolved') problems.push(`the retry under a new id was ${retry}`);
      }
      if (order === 'reconnect first') {
        const before = host.connects();
        host.drop();
        if (!(await until(() => host.connects() > before && client.status().state === 'ready'))) problems.push('no reconnect');
        await settled(new Promise(() => {}), 20);
        await restart('a restart on the same boot');
        host.state.boot = 'boot-2';
        await restart('a restart on a new boot');
      } else {
        // The host restarts before this desktop reaches it again.
        client.close();
        host.state.boot = 'boot-2';
        await restart('a restart on a new boot');
        await restart('a second restart on that boot');
      }
      const ran = host.runs.filter((text) => text === TEXT).length;
      if (!ranAsTold(outcome, ran, diskEntry(dir, 'c-1'), order)) problems.push(`told ${outcome}; the host ran it ${ran} times (on disk: ${JSON.stringify(diskEntry(dir, 'c-1'))})`);
      problems.push(...host.problems);
    } finally {
      closeAll();
    }
    return problems;
  }

  async function afterReplyCell(answer: 'resolved' | 'refused', fault: ContractFault): Promise<string[]> {
    const problems: string[] = [];
    const dir = scratch();
    const host = contractHost(dir);
    seedContract(dir, null);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    const client = clientFor(store, host);
    try {
      client.start();
      if (told(await settled(client.whenReady(), 200)) !== 'resolved') return ['never ready'];
      if (answer === 'refused') host.state.refuseNext = true;
      // Writes 1 and 2 are the entry and its send record; 3 follows the host's answer.
      shim.arm({ ...fault.spec(path.resolve(dir)), nth: 3 });
      const outcome = told(await settled(call(client, 'submitPrompt', 'c-1')));
      if (!shim.hit) problems.push('the fault was never reached');
      const expected = answer === 'resolved' ? 'resolved' : 'HostOutboxUnconfirmedError:refused';
      if (outcome !== expected) problems.push(`told ${outcome}, not the host's answer (${expected})`);
      problems.push(...host.problems);
    } finally {
      try { client.close(); } catch { /* closing */ }
      try { store.close(); } catch { /* closing */ }
    }
    return problems;
  }

  /**
   * How often the text may have run after an outcome. `queued` is saved: it is
   * sent when the host is reached again, or, if the host restarted first and
   * the entry had been sent to the earlier boot, it is shown as needing the
   * person's decision (never resent by itself across a boot).
   */
  function ranAsTold(outcome: string, ran: number, entry: OutboxEntry | null, order: Order): boolean {
    if (outcome === 'unchanged') return ran === 0;
    if (outcome === 'unverified') return ran <= 1;
    if (outcome === 'queued' && order === 'new boot first') return ran === 1 || (ran === 0 && !!entry && entry.state !== 'pending');
    return ran === 1;
  }

  it('tells the caller what is true on disk, and what the person then does runs the text the right number of times', async () => {
    const cells: Array<[string, string[]]> = [];
    for (const order of ['reconnect first', 'new boot first'] as const) {
      for (const start of Object.keys(STARTS_C)) {
        const ops: Op[] = STARTS_C[start] ? ['sendAgain'] : ['submitPrompt', 'createSession', 'answerDecision'];
        for (const op of ops) {
          for (const writeIndex of [1, 2] as const) {
            for (const fault of CONTRACT_FAULTS) cells.push([`${order} / ${start} / ${op} / write ${writeIndex} / ${fault.name}`, await contractCell(start, op, writeIndex, fault, order)]);
          }
        }
      }
    }
    for (const answer of ['resolved', 'refused'] as const) {
      for (const fault of CONTRACT_FAULTS.slice(0, 3)) cells.push([`after the host answered ${answer} / ${fault.name}`, await afterReplyCell(answer, fault)]);
    }
    if (process.env.E15_COUNT) console.log(`contract table: ${cells.length} cells, told ${[...toldSeen].join(', ')}`);
    expect(report(cells)).toBe('');
    // Not vacuous: every outcome of the rule happened somewhere.
    for (const outcome of ['notSaved', 'queued', 'unchanged', 'unverified', 'resolved']) expect(toldSeen).toContain(outcome);
  });

  it('F11: keeps a request whose save could not be confirmed unknown until the file is read again, never not saved', async () => {
    const dir = scratch();
    const host = contractHost(dir);
    seedContract(dir, null);
    const file = path.join(path.resolve(dir), 'client.json');
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, host);
    try {
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      // The rename lands and says it failed; reading the file back fails.
      shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === file } });
      expect(told(await settled(call(client, 'submitPrompt', 'c-1')))).toBe('unverified');
      // While the file cannot be read: the same id again, and another request, stay unknown.
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      expect(told(await settled(call(client, 'submitPrompt', 'c-1')))).toBe('unverified');
      expect(told(await settled(client.submitPrompt({ sessionId: 's1', text: 'typed: another', promptId: 'c-3' })))).toBe('unverified');
      unreadable();
      // Readable again: the same id finds the entry that was saved, and it runs once.
      expect(told(await settled(call(client, 'submitPrompt', 'c-1')))).toBe('resolved');
      expect(host.runs.filter((text) => text === TEXT)).toHaveLength(1);
      expect(host.problems).toEqual([]);
    } finally {
      client.close();
    }
  });

  // The neighbours of F11 and F15 (consult 2, section 3): each is a read the
  // store could not confirm, acted on. Client calls here need no connection:
  // the store refuses before anything is decided.
  const pendingEntry = (id: string, text = TEXT): OutboxEntry => ({ id, op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 's1', promptId: id, text }, sentOnBootId: null, sends: 0, state: 'pending', createdAt: 1 });
  const landedUnconfirmed = (shim: FaultFs, file: string) => shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === file } });
  const errorOf = (result: Settled): string => (result !== 'unsettled' && !result.ok ? (result.error as Error).message : String(result));

  it('N1: once another writer changed client.json, reads, status checks and Send again refuse instead of answering from memory', async () => {
    const dir = scratch();
    seedContract(dir, pendingEntry('p-1'));
    const file = path.join(path.resolve(dir), 'client.json');
    const store = storeAt(dir);
    const client = clientFor(store, contractHost(dir));
    try {
      const other = JSON.parse(readFileSync(file, 'utf8')) as { outbox: OutboxEntry[] };
      writeFileSync(file, JSON.stringify({ ...other, outbox: [] }));
      expect(told(await settled(client.submitPrompt({ sessionId: 's1', text: 'typed: next', promptId: 'p-2' })))).toBe('unverified');
      expect(() => store.read()).toThrow(HostStoreLockedError);
      expect(() => store.readFile()).toThrow(HostStoreLockedError);
      expect(told(await settled(client.checkStatus('p-1')))).toBe('unverified');
      expect(told(await settled(client.sendAgain('p-1')))).toBe('unverified');
    } finally {
      client.close();
    }
  });

  it('N5a, N5b: Send again on an id whose write could not be confirmed is unverified, never "no entry" and never brought back', async () => {
    const dir = scratch();
    seedContract(dir, pendingEntry('gone'));
    const file = path.join(path.resolve(dir), 'client.json');
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, contractHost(dir));
    try {
      // N5a: a prompt saved but unconfirmed, then Send again while the file cannot be read.
      landedUnconfirmed(shim, file);
      expect(told(await settled(client.submitPrompt({ sessionId: 's1', text: TEXT, promptId: 'saved' })))).toBe('unverified');
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      expect(told(await settled(client.sendAgain('saved')))).toBe('unverified');
      unreadable();
      // N5b: a removal that landed unconfirmed; Send again while unreadable, then once readable.
      landedUnconfirmed(shim, file);
      expect(() => dropEntry(store, 'gone')).toThrow(/Could not tell/);
      const unreadable2 = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      expect(told(await settled(client.sendAgain('gone')))).toBe('unverified');
      unreadable2();
      expect(errorOf(await settled(client.sendAgain('gone')))).toBe('No outbox entry gone');
      expect(diskEntry(dir, 'gone')).toBeNull();
      expect(diskEntry(dir, 'saved')?.request).toMatchObject({ text: TEXT });
    } finally {
      client.close();
    }
  });

  it('a request whose save failed cleanly under an id holding a different request is refused as that, never told queued', async () => {
    const dir = scratch();
    seedContract(dir, pendingEntry('same', 'typed: the request saved first'));
    const file = path.join(path.resolve(dir), 'client.json');
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, contractHost(dir));
    try {
      // The check before the write cannot read the file once: nothing is decided or written.
      shim.arm({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      const result = await settled(client.submitPrompt({ sessionId: 's1', text: 'typed: another request', promptId: 'same' }));
      expect(errorOf(result)).toContain('a new request needs a new id');
      expect(diskEntry(dir, 'same')?.request).toMatchObject({ text: 'typed: the request saved first' });
    } finally {
      client.close();
    }
  });

  it('N6: the outbox bound counts what is on disk, including an entry whose save could not be confirmed', async () => {
    const dir = scratch();
    const seedStore = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
    seedStore.update((state) => ({ next: { binding, outbox: [...state.outbox, ...Array.from({ length: 99 }, (_, i) => pendingEntry(`o-${i}`, `typed: ${i}`))] }, result: undefined }));
    seedStore.close();
    const file = path.join(path.resolve(dir), 'client.json');
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, contractHost(dir));
    try {
      landedUnconfirmed(shim, file);
      expect(told(await settled(client.submitPrompt({ sessionId: 's1', text: 'typed: the 100th', promptId: 'o-99' })))).toBe('unverified');
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      expect(told(await settled(client.submitPrompt({ sessionId: 's1', text: 'typed: the 101st', promptId: 'o-100' })))).toBe('unverified');
      unreadable();
      expect(told(await settled(client.submitPrompt({ sessionId: 's1', text: 'typed: the 101st', promptId: 'o-100' })))).toBe('HostOutboxFullError');
      expect((diskState(dir) as { outbox: OutboxEntry[] }).outbox).toHaveLength(100);
    } finally {
      client.close();
    }
  });

  it('N3: an entry whose removal landed unconfirmed is not sent again on the next connection', async () => {
    const dir = scratch();
    seedContract(dir, null);
    const file = path.join(path.resolve(dir), 'client.json');
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    // The reconnect schedule's timers are shortened; the waits are bounded in time.
    const client = createHostClient({ connect: host.connect, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {}, setTimer: (cb, ms) => setTimeout(cb, Math.min(ms, 2)), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
    const within = async (check: () => boolean, ms = 2_000): Promise<boolean> => {
      for (const end = Date.now() + ms; Date.now() < end;) {
        if (check()) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      }
      return check();
    };
    try {
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      // Writes for it: create, the send record, the removal. The removal lands and cannot be read back.
      shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, nth: 3, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === file } });
      expect(told(await settled(call(client, 'submitPrompt', 'p-done')))).toBe('resolved');
      expect(diskEntry(dir, 'p-done')).toBeNull();
      // Reconnect while the file cannot be read: not ready, nothing sent.
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      const before = host.connects();
      host.drop();
      expect(await within(() => host.connects() > before + 1)).toBe(true);
      expect(client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'storeUnreadable' } });
      unreadable();
      expect(await within(() => client.status().state === 'ready')).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(host.sentTo.filter((s) => s.endsWith(':p-done'))).toHaveLength(1);
      expect(diskEntry(dir, 'p-done')).toBeNull();
      expect(host.problems).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('N4, N7: a refused entry whose save landed unconfirmed is not sent again by a same-id repeat or a reconnect', async () => {
    const dir = scratch();
    seedContract(dir, null);
    const file = path.join(path.resolve(dir), 'client.json');
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, host);
    try {
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      // Refused with afterState; writing `refused` (the third write) lands and cannot be read back.
      host.state.refuseNext = true;
      shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, nth: 3, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === file } });
      expect(told(await settled(call(client, 'submitPrompt', 'p-refused')))).toBe('HostOutboxUnconfirmedError:refused');
      expect(diskEntry(dir, 'p-refused')?.state).toBe('refused');
      // N7: the same request again while the file cannot be read, then once it can.
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      expect(told(await settled(call(client, 'submitPrompt', 'p-refused')))).toBe('unverified');
      unreadable();
      expect(told(await settled(call(client, 'submitPrompt', 'p-refused')))).toBe('HostOutboxUnconfirmedError:refused');
      // N4: a reconnect on the same boot sends nothing for it.
      host.drop();
      expect(told(await settled(client.whenReady(), 400))).toBe('resolved');
      await settled(new Promise(() => {}), 20);
      expect(host.sentTo.filter((s) => s.endsWith(':p-refused'))).toHaveLength(1);
      expect(diskEntry(dir, 'p-refused')?.state).toBe('refused');
      expect(host.runs).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('a host whose saved state cannot be read stops at the reconnect bound with that reason, and Retry connects once it reads', async () => {
    const dir = scratch();
    seedContract(dir, pendingEntry('waiting'));
    const file = path.join(path.resolve(dir), 'client.json');
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    // The production schedule and bound, on a clock this test moves: a timer that fires does so at once and adds its delay.
    let clock = 0;
    const client = createHostClient({
      connect: host.connect, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {},
      now: () => clock,
      setTimer: (cb, ms) => setTimeout(() => { clock += ms; cb(); }, 0),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    const within = async (check: () => boolean, ms = 3_000): Promise<boolean> => {
      for (const end = Date.now() + ms; Date.now() < end;) {
        if (check()) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      return check();
    };
    try {
      // A write ended unconfirmed and the file cannot be read: the hello is answered, the connection is not used.
      shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === file } });
      expect(() => seedBinding(store, binding)).toThrow(/Could not tell/);
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file });
      client.start();
      expect(await within(() => client.status().state === 'unreachable')).toBe(true);
      expect(clock).toBeGreaterThanOrEqual(30 * 60_000);
      const stopped = client.status();
      expect(stopped).toMatchObject({ state: 'unreachable', lastFailure: { code: 'storeUnreadable' } });
      expect((stopped as { lastFailure: { message: string } }).lastFailure.message).not.toMatch(/tries again|connects once/);
      expect(host.sentTo).toEqual([]);
      // Readable again: Retry restarts the schedule and the saved prompt goes out once.
      unreadable();
      client.retry();
      expect(await within(() => client.status().state === 'ready')).toBe(true);
      expect(await within(() => host.sentTo.length > 0)).toBe(true);
      expect(host.sentTo).toEqual(['host-1:waiting']);
    } finally {
      client.close();
    }
  });

  it('N2: a route whose binding could not be confirmed is not used, says why, and once readable finds the host was replaced and sends it nothing', async () => {
    const dir = scratch();
    // A prompt waiting for this route's first host, and no binding yet.
    const seedStore = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
    seedEntry(seedStore, pendingEntry('for-a'));
    seedStore.close();
    const file = path.join(path.resolve(dir), 'client.json');
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const statuses: string[] = [];
    // The reconnect schedule runs on timers (shortened below), so these waits are bounded in time, not turns.
    const within = async (check: () => boolean, ms = 2_000): Promise<boolean> => {
      for (const end = Date.now() + ms; Date.now() < end;) {
        if (check()) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      }
      return check();
    };
    // Reconnects at once, so the schedule's steps are quick here; the schedule itself is the production one.
    const client = createHostClient({ connect: host.connect, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {}, setTimer: (cb, ms) => setTimeout(cb, Math.min(ms, 2)), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
    client.onEvent((event) => { if (event.type === 'status') statuses.push(`${event.status.state}${'lastFailure' in event.status && event.status.lastFailure ? `:${event.status.lastFailure.code}` : ''}`); });
    try {
      // Host A: the binding write lands but cannot be read back, and reads keep failing.
      landedUnconfirmed(shim, file);
      // From the rename on (the check before it reads the file once).
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file, when: () => shim.hit });
      client.start();
      expect(await within(() => statuses.includes('connecting:storeUnreadable'))).toBe(true);
      expect(client.status().state).not.toBe('ready');
      expect(JSON.parse(readFileSync(file, 'utf8')).binding?.hostId).toBe('host-1');
      // The route now reaches host B, still unreadable: never ready, nothing sent.
      host.state.hostId = 'host-b';
      host.drop();
      const before = host.connects();
      expect(await within(() => host.connects() > before + 1)).toBe(true);
      expect(client.status()).toMatchObject({ state: 'connecting', lastFailure: { code: 'storeUnreadable' } });
      // Readable again: the next hello compares against host A and stops.
      unreadable();
      expect(await within(() => client.status().state === 'replacedHost')).toBe(true);
      expect(client.status()).toMatchObject({ state: 'replacedHost', previousHostId: 'host-1', hostId: 'host-b' });
      expect(host.sentTo.filter((s) => s.startsWith('host-b:'))).toEqual([]);
      expect(diskEntry(dir, 'for-a')?.state).toBe('pending');
    } finally {
      client.close();
    }
  });

  it('F16: a prompt written while host A was live is never run by host B, though the binding write and the send record failed cleanly', async () => {
    const dir = scratch();
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, host);
    let second: HostClient | null = null;
    try {
      // Host A: the first binding write fails before the rename; the connection is served from the live binding.
      shim.arm({ op: 'renameSync', kind: 'throw', on: isClientTemp });
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      expect(shim.hit).toBe(true);
      // P is saved; its send record fails before the rename, so it is queued and nothing is sent.
      shim.arm({ op: 'renameSync', kind: 'throw', on: isClientTemp, nth: 2 });
      expect(told(await settled(client.submitPrompt({ sessionId: 's1', text: 'typed: intended only for host A', promptId: 'only-a' })))).toBe('queued');
      expect(shim.hit).toBe(true);
      expect(diskEntry(dir, 'only-a')?.state).toBe('pending');
      client.close();
      store.close();
      // The desktop restarts and the route now reaches host B.
      host.state.hostId = 'host-b';
      host.state.boot = 'boot-2';
      const reopened = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
      open.push(reopened);
      second = clientFor(reopened, host);
      second.start();
      expect(await until(() => second!.status().state === 'replacedHost' || second!.status().state === 'ready')).toBe(true);
      await settled(new Promise(() => {}), 20);
      expect({ sentTo: host.sentTo, runs: host.runs }).toEqual({ sentTo: [], runs: [] });
      expect(second.status()).toMatchObject({ state: 'replacedHost', previousHostId: 'host-1', hostId: 'host-b' });
      expect((diskState(dir) as { binding: RouteBinding | null }).binding?.hostId).toBe('host-1');
    } finally {
      client.close();
      second?.close();
    }
  });

  it('F16 cases: work saved before any host goes to the first host the file is bound to, a join writes the live binding, and the send record carries it', async () => {
    const dir = scratch();
    // Case 1: saved before any host was reached, no binding.
    const seedStore = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
    seedEntry(seedStore, pendingEntry('before-any'));
    seedStore.close();
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, host);
    let second: HostClient | null = null;
    try {
      // Case 2: host A is reached and its binding write fails cleanly; so does the entry's send record.
      let failed = 0;
      shim.persist({ op: 'renameSync', kind: 'throw', on: isClientTemp, when: () => failed < 2 && ++failed > 0 });
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      expect(failed).toBe(2);
      expect((diskState(dir) as { binding: RouteBinding | null }).binding).toBeNull();
      expect(host.sentTo).toEqual([]);
      // Case 3: a same-id repeat joins and writes nothing of its own; the live binding is written beside
      // it on its own, though the send record after it fails cleanly again.
      shim.arm({ op: 'renameSync', kind: 'throw', on: isClientTemp, nth: 2 });
      expect(told(await settled(call(client, 'submitPrompt', 'before-any'), 200))).toBe('queued');
      expect(shim.hit).toBe(true);
      expect((diskState(dir) as { binding: RouteBinding | null }).binding?.hostId).toBe('host-1');
      expect(host.sentTo).toEqual([]);
      // Once writes work, the send record carries it and it goes to host A.
      expect(told(await settled(call(client, 'submitPrompt', 'before-any'), 200))).toBe('resolved');
      expect(host.sentTo).toEqual(['host-1:before-any']);
      expect(host.problems).toEqual([]);
      client.close();
      store.close();
      // The route now reaches host B after a restart: replaced, nothing sent there.
      host.state.hostId = 'host-b';
      host.state.boot = 'boot-2';
      const reopened = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
      open.push(reopened);
      second = clientFor(reopened, host);
      expect(told(await settled(second.submitPrompt({ sessionId: 's1', text: 'typed: written before B answered', promptId: 'for-a-still' }), 5))).toBe('unsettled');
      second.start();
      expect(await until(() => second!.status().state === 'replacedHost')).toBe(true);
      expect(host.sentTo).toEqual(['host-1:before-any']);
    } finally {
      client.close();
      second?.close();
    }
  });

  it('F16: the route reaching host B in the same run after a failed binding write for host A stops at replacedHost', async () => {
    const dir = scratch();
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = createHostClient({ connect: host.connect, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {}, setTimer: (cb, ms) => setTimeout(cb, Math.min(ms, 2)), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
    try {
      // Nothing about host A reaches the file: every write fails cleanly.
      shim.persist({ op: 'renameSync', kind: 'throw', on: isClientTemp });
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      expect(told(await settled(call(client, 'submitPrompt', 'never-saved')))).toBe('notSaved');
      host.state.hostId = 'host-b';
      host.drop();
      expect(await until(() => client.status().state === 'replacedHost', 2_000)).toBe(true);
      expect(client.status()).toMatchObject({ previousHostId: 'host-1', hostId: 'host-b' });
      expect(host.sentTo).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('F16: a write while the store is bound to another host than the live one writes nothing and stops at replacedHost', async () => {
    const dir = scratch();
    const host = contractHost(dir);
    const store = createMemoryHostClientStore();
    const client = createHostClient({ connect: host.connect, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {} });
    try {
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      // Something else bound this store to host X (a caller bug: one store per host).
      store.update((state) => ({ next: { ...state, binding: { ...binding, hostId: 'host-x' } }, result: undefined }));
      expect(told(await settled(call(client, 'submitPrompt', 'refused-write')))).toBe('notSaved');
      expect(store.read().outbox).toEqual([]);
      expect(client.status()).toMatchObject({ state: 'replacedHost', previousHostId: 'host-x', hostId: 'host-1' });
      expect(host.sentTo).toEqual([]);
    } finally {
      client.close();
    }
  });

  /** A client on a clock this test moves: a timer that fires does so at once and adds its delay. */
  /** Every timer is due at once, except those of `holdMs`: they wait in `held` until the test runs them. */
  function clockedClient(store: FileHostClientStore, host: ContractHost, holdMs?: number) {
    const clock = { now: 0, live: 0, held: new Set<() => void>() };
    const client = createHostClient({
      connect: host.connect, store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', onStoreError: () => {},
      now: () => clock.now,
      setTimer: (cb, ms) => { if (ms === holdMs) { clock.held.add(cb); return cb; } clock.live += 1; return setTimeout(() => { clock.live -= 1; clock.now += ms; cb(); }, 0); },
      clearTimer: (h) => { if (typeof h === 'function') { clock.held.delete(h as () => void); return; } if (h) { clock.live -= 1; clearTimeout(h as ReturnType<typeof setTimeout>); } },
    });
    return { client, clock };
  }

  it('F17: Send again and a same-id repeat of a pending entry sent to an earlier boot settle on the current connection, by a status read and never a resend', async () => {
    const dir = scratch();
    // Sent once to boot-0; the host is now boot-1 and never recorded it.
    seedContract(dir, { ...pendingEntry('old-boot'), sentOnBootId: 'boot-0', sends: 1 });
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const { client, clock } = clockedClient(store, host);
    try {
      // Writes on connect: the binding, then the entry's needsUser after the status read, which fails cleanly.
      shim.arm({ op: 'renameSync', kind: 'throw', on: isClientTemp, nth: 2 });
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      expect(shim.hit).toBe(true);
      expect(diskEntry(dir, 'old-boot')).toMatchObject({ state: 'pending', sentOnBootId: 'boot-0' });
      const again = settled(client.sendAgain('old-boot'), 200);
      const repeat = settled(call(client, 'submitPrompt', 'old-boot'), 200);
      clock.now += 31 * 60_000;
      expect({ sendAgain: told(await again), repeat: told(await repeat), status: client.status().state, liveTimers: clock.live }).toEqual({
        sendAgain: 'HostOutboxUnconfirmedError:needsUser', repeat: 'HostOutboxUnconfirmedError:needsUser', status: 'ready', liveTimers: 0,
      });
      expect(host.sentTo).toEqual([]);
      expect(diskEntry(dir, 'old-boot')?.state).toBe('needsUser');
    } finally {
      client.close();
    }
  });

  it('F17: a same-id repeat of a pending entry sent to an earlier boot is resolved when the status read finds it recorded', async () => {
    const dir = scratch();
    seedContract(dir, { ...pendingEntry('recorded'), sentOnBootId: 'boot-0', sends: 1 });
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const client = clientFor(store, host);
    try {
      shim.arm({ op: 'renameSync', kind: 'throw', on: isClientTemp, nth: 2 });
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      expect(diskEntry(dir, 'recorded')).toMatchObject({ state: 'pending', sentOnBootId: 'boot-0' });
      // What decides is the read made for this call: the host has it on record now.
      host.recorded.add('recorded');
      expect(told(await settled(call(client, 'submitPrompt', 'recorded'), 200))).toBe('resolved');
      expect(host.sentTo).toEqual([]);
      expect(diskEntry(dir, 'recorded')).toBeNull();
    } finally {
      client.close();
    }
  });

  it('seed 1538: Check status on a pending entry that is not on its way settles on the current connection by a status read, never a send', async () => {
    const dir = scratch();
    seedContract(dir, null);
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    // The client tries a failed send record again after a second; until then nothing sends the entry.
    const { client, clock } = clockedClient(store, host, HOST_CLIENT_SEND_RETRY_MS);
    try {
      client.start();
      expect(told(await settled(client.whenReady(), 200))).toBe('resolved');
      // Saved, then its send record fails cleanly: queued, and nothing goes on this connection.
      shim.arm({ op: 'renameSync', kind: 'throw', on: isClientTemp, nth: 2 });
      expect(told(await settled(call(client, 'submitPrompt', 'not-on-its-way')))).toBe('queued');
      const checked = settled(client.checkStatus('not-on-its-way'), 200);
      clock.now += 31 * 60_000;
      expect({ checked: told(await checked), status: client.status().state, liveTimers: clock.live, retries: clock.held.size }).toEqual({ checked: 'HostOutboxUnconfirmedError:needsUser', status: 'ready', liveTimers: 0, retries: 1 });
      // That try comes due now: the entry waits for the person, so it sends nothing.
      for (const due of [...clock.held]) { clock.held.delete(due); clock.now += HOST_CLIENT_SEND_RETRY_MS; due(); }
      for (let i = 0; i < 20; i++) await turn();
      expect(host.sentTo).toEqual([]);
      expect(diskEntry(dir, 'not-on-its-way')?.state).toBe('needsUser');
    } finally {
      client.close();
    }
  });

  it('F18: an entry at the send bound whose needsUser write lands unconfirmed does not leave the client ready on a store it cannot read', async () => {
    const dir = scratch();
    seedContract(dir, { ...pendingEntry('at-bound'), sentOnBootId: 'boot-1', sends: 5 });
    const file = path.join(path.resolve(dir), 'client.json');
    const host = contractHost(dir);
    const shim = faultFs();
    const store = createFileHostClientStore(dir, { fs: shim.fs, flushDelayMs: 60_000 });
    open.push(store);
    const { client } = clockedClient(store, host);
    try {
      // Writes on connect: the binding, then notConfirmed for the entry at the bound, which lands and cannot be read back.
      shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, nth: 2, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === file } });
      const unreadable = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === file, when: () => shim.hit });
      client.start();
      const ready = settled(client.whenReady(), 200);
      expect(await until(() => shim.hit)).toBe(true);
      await settled(new Promise(() => {}), 40);
      expect(() => store.read()).toThrow();
      expect({ ready: await ready, failure: (client.status() as { lastFailure?: { code: string } }).lastFailure?.code }).toEqual({ ready: 'unsettled', failure: 'storeUnreadable' });
      expect(host.sentTo).toEqual([]);
      unreadable();
    } finally {
      client.close();
    }
  });
});

// ---------------------------------------------------------------------------
// The durability explorer
// ---------------------------------------------------------------------------

/**
 * A seeded explorer of the client over the file store, against the production
 * responder, with a modelled person and file system faults. Steps come in
 * random order and number: a new prompt or answer, the same id again, a new
 * id where the contract allows it (every earlier id of that intent was told
 * `notSaved`), a different request under an id already used (a caller bug the
 * store must refuse while the first is saved), Send again, Check status, a
 * direct read of the store compared with client.json, one or two faults on
 * for 1 to 6 steps, a connection accepted or dropped, a desktop restart
 * (close and reopen the directory), a host restart (new boot), the route
 * reaching the other host (its own database; with or without a desktop restart
 * first, often with faults on), held host
 * replies delivered once, twice or out of order, time passing (client and
 * store timers), opening a session and loading older rows into a 4-row cache.
 * The host refuses an id's first send with `afterState` one time in ten.
 *
 * After every step, and at rest (faults off, the host reached again each
 * round, everything delivered, the drain finished before the desktop closes,
 * then the directory reopened fresh):
 *   (a) the host runs each intended prompt and answer at most once, and never
 *       a different request sent under an id whose first request was saved;
 *   (b) an id whose latest claim is `notSaved` is not in client.json;
 *   (c) claims, never replaced by a call still out: `queued` is pending in
 *       client.json with the same text; `unchanged` and waiting (an outcome or
 *       an `outboxNeedsUser` event) are there in that state with that text (a
 *       waiting claim whose write failed in the same step may stand over a
 *       pending entry); `resolved` was run by the host with that text;
 *   (d) a text a landed rename of client.json carried stays, until the host
 *       ran it, as an entry in client.json, in a temp (until the reopen at
 *       rest), or in a copy the store reported;
 *   (e) `externalWriter` is never reported (this explorer has no other writer);
 *   (f) at most one `outboxResolved` per entry life per client;
 *   (g) nothing throws but the listed errors, every call settles with the
 *       host reachable (first on a healthy connection with no forced
 *       reconnect), and nothing is left pending at rest;
 *   (h) no request runs on a host other than the one it was written for (the
 *       host the desktop was ready on, else the one client.json was bound to,
 *       else the first host client.json is bound to afterwards), and nothing
 *       runs on a host unless client.json is bound to it;
 *   (i) an id this desktop resolved or failed is never sent or status-read
 *       again by it, unless the person submitted under that id since (a
 *       settled leftover whose removal failed is only ever removed);
 *   and a direct read of the store equals client.json or throws, and
 *   client.json is always well formed (envelope, binding, every entry).
 *
 * Env: DURABILITY_EXPLORE_SEEDS (default 40), _STEPS (200), _FIRST (1),
 * _PIN_SEEDS (10, for the pinned F11 and F15 openings), _TRACE=<seed> (print
 * that seed's trace), _ALL=1 (every violation, not the first per seed). With
 * the store and client of fix round 3, the default run finds F15 in seed 14
 * and a stale read in seed 27.
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface DViolation { kind: string; step: number; detail: string }
type DPin = 'F11' | 'F12' | 'F15' | null;
/** `done`: one of its ids was told resolved; the person acts on it no more. */
interface DIntent { text: string; kind: 'prompt' | 'answer'; decisionId?: string; base: string; ids: string[]; done?: boolean }

const DOCUMENTED_CALL_ERRORS = new Set(['HostStoreWriteError', 'HostOutboxUnconfirmedError', 'HostConnectionLostError', 'HostOutboxFullError', 'HostRequestError']);
const ALLOWED_ERRORS = new Set([...DOCUMENTED_CALL_ERRORS, 'HostStoreLockedError', 'HostStoreUnverifiedWriteError', 'HostStoreClosedError']);
/** What the person was told about an id. `failed`: the host refused it for good. */
interface DClaim { outcome: 'notSaved' | 'queued' | 'unchanged' | 'waiting' | 'unverified' | 'resolved' | 'failed'; text: string; entryState?: string; soft?: true }
type DResult = Omit<DClaim, 'text' | 'soft'>;
/** The text an entry carries: a prompt's text or an answer's value. */
function textOfEntry(entry: OutboxEntry): string {
  const request = entry.request as { text?: string; answer?: { value?: string } };
  return request.text ?? request.answer?.value ?? '';
}

async function durabilityExplore(seed: number, steps: number, pin: DPin, parents: string[]): Promise<{ violations: DViolation[]; trace: string[] }> {
  const rng = mulberry32(seed);
  const chance = (p: number) => rng() < p;
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
  const trace: string[] = [];
  const violations: DViolation[] = [];
  const seenViolations = new Set<string>();
  let step = 0;
  const note = (line: string) => { trace.push(`${step}: ${line}`); };
  const violate = (kind: string, detail: string) => {
    if (seenViolations.has(`${kind}|${detail}`)) return;
    seenViolations.add(`${kind}|${detail}`);
    violations.push({ kind, step, detail });
    trace.push(`${step}: !! ${kind}: ${detail}`);
  };
  const drain = async (rounds = 3) => { for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

  const parent = mkdtempSync(path.join(tmpdir(), 'nimbalyst-durability-'));
  parents.push(parent);
  let faultsOff: (all: boolean) => void = () => {};
  let closeDesktop: () => void = () => {};
  let responder: { close(reason: 'shutdown'): void; attach(pipe: HostPipe): void } = { close: () => {}, attach: () => {} };
  try {
  const dir = path.join(parent, 'host');
  const clientFile = path.join(dir, 'client.json');

  // One clock and manual timers for the client and the store.
  let clock = 1_000_000;
  let timerSeq = 0;
  const timers: Array<{ id: number; due: number; cb: () => void; live: boolean; client?: true }> = [];
  const setTimer = (cb: () => void, ms: number, client?: true) => {
    const t = { id: ++timerSeq, due: clock + ms, cb, live: true, ...(client ? { client } : {}) };
    timers.push(t);
    if (ms === 0) setImmediate(() => { if (t.live) { t.live = false; cb(); } });
    return t;
  };
  const clearTimer = (handle: unknown) => { if (handle) (handle as { live: boolean }).live = false; };
  const timePasses = () => {
    clock += 5_000;
    note('time passes');
    for (const t of timers.filter((x) => x.live && x.due <= clock).sort((a, b) => a.due - b.due || a.id - b.id)) {
      if (t.live) { t.live = false; t.cb(); }
    }
  };

  // The hosts: the route reaches one at a time, and what each ran survives its restarts.
  let hostNow = 'host-1';
  const executedOn = new Map<string, Map<string, string>>();
  const ranHere = () => { let here = executedOn.get(hostNow); if (!here) { here = new Map(); executedOn.set(hostNow, here); } return here; };
  /** Key to the text it first ran with, on any host. */
  const executed = new Map<string, string>();
  const runs = new Map<string, number>();
  const runOnce = (key: string, text: string): boolean => {
    const here = ranHere();
    if (here.has(key)) return true;
    here.set(key, text);
    if (!executed.has(key)) executed.set(key, text);
    runs.set(text, (runs.get(text) ?? 0) + 1);
    note(`  ${hostNow} runs ${key}`);
    hostCheck(text);
    return false;
  };
  // The first send of an id is refused with `afterState` one time in ten: the host stores nothing.
  const firstSeen = new Set<string>();
  const refuseFirst = (key: string) => {
    if (firstSeen.has(`${hostNow}:${key}`) || ranHere().has(key)) return;
    firstSeen.add(`${hostNow}:${key}`);
    if (chance(0.1)) { note(`  host refuses ${key} (afterState)`); throw new Error('The provider is not ready (test refusal).'); }
  };
  const rows = Array.from({ length: 8 }, (_, i) => row(i + 1));
  let boot = 1;
  const backend = {
    get hostId() { return hostNow; },
    hostName: 'lab', version: '0', platform: 'test', capabilities: ['transcript.v1'],
    epoch: () => 'm:1',
    transcript: {
      headSeq: () => rows.length,
      readAfter: (_s: string, after: number, limit: number) => rows.filter((r) => r.seq > after).slice(0, limit),
      readBefore: (_s: string, before: number, limit: number) => rows.filter((r) => r.seq < before).slice(-limit),
      hasRow: (_s: string, seq: number, createdAt: number) => rows.some((r) => r.seq === seq && r.createdAt === createdAt),
    },
    hasSession: (sessionId: string) => sessionId === 's1',
    getSessionState: (sessionId: string) => ({ sessionId, status: 'idle', turn: null, queue: [], queueTotal: 0, lastTurn: null, headSeq: rows.length }),
    listQueue: () => ({ queue: [] }),
    listProjects: async () => ({ projects: [] }),
    registerProject: async () => ({ projectId: 'prj_1', created: true }),
    listSessions: async () => ({ sessions: [] }),
    createSession: async () => ({ sessionId: 's1', created: true }),
    submitPrompt: async (request: { promptId: string; text: string }) => {
      refuseFirst(`prompt:${request.promptId}`);
      return { promptId: request.promptId, status: 'queued', duplicate: runOnce(`prompt:${request.promptId}`, request.text) };
    },
    cancelPrompt: async () => ({ status: 'cancelled' }),
    stop: async () => ({ stopped: false, status: 'completed' }),
    answerDecision: async (request: { decisionId: string; answerId: string; answer: { value: string } }) => {
      refuseFirst(`answer:${request.answerId}`);
      const duplicate = runOnce(`answer:${request.answerId}`, request.answer.value);
      return { outcome: 'applied', state: 'answered', decisionId: request.decisionId, answerId: request.answerId, ...(duplicate ? { duplicate: true } : {}) };
    },
    getOperationStatus: async (request: { ops: Array<Record<string, string>> }) => ({
      results: request.ops.map((op) => {
        if (op.op === 'answerDecision') return { ...op, ...(ranHere().has(`answer:${op.answerId}`) ? { outcome: 'applied', decisionState: 'answered' } : { outcome: 'notRecorded' }) };
        if (op.op === 'submitPrompt') return ranHere().has(`prompt:${op.promptId}`) ? { ...op, recorded: true, status: 'queued' } : { ...op, recorded: false };
        return { op: 'createSession', requestId: op.requestId, recorded: false };
      }),
    }),
    onSessionStateChanged: () => () => {},
    onTranscriptCommitted: () => () => {},
  } as unknown as HostBackend;
  const newResponder = () => createHostResponder({ backend, bootId: `boot-${boot}`, setTimer: () => ({}), clearTimer: () => {} });
  responder = newResponder();

  // Connections go through a relay that holds the replies to requests until a step delivers them.
  interface DConn { n: number; toClient: HostPipe; toHost: HostPipe }
  const conns: DConn[] = [];
  const held: Array<{ conn: DConn; frame: HostFrame; label: string }> = [];
  const HELD = new Set(['submitPrompt', 'createSession', 'answerDecision', 'getOperationStatus']);
  let pendingConnects: Array<{ owner: number; resolve(pipe: HostPipe): void }> = [];
  const acceptConnect = (): boolean => {
    const waiting = pendingConnects.shift();
    if (!waiting) return false;
    const clientPair = createMemoryPipePair();
    const hostPair = createMemoryPipePair();
    const conn: DConn = { n: conns.length + 1, toClient: clientPair.host, toHost: hostPair.client };
    conns.push(conn);
    const types = new Map<string, string>();
    clientPair.host.onFrame((frame) => {
      const f = frame as unknown as { reqId?: string; type: string; promptId?: string; answerId?: string; ops?: Array<{ promptId?: string; answerId?: string }> };
      if (f.reqId) types.set(f.reqId, f.type);
      // (i): what the desktop that owns this connection sends about an id it settled.
      const sender = currentDesktop();
      if (sender && sender.gen === waiting.owner) {
        const about = f.type === 'submitPrompt' ? [f.promptId] : f.type === 'answerDecision' ? [f.answerId] : f.type === 'getOperationStatus' ? (f.ops ?? []).map((op) => op.promptId ?? op.answerId) : [];
        for (const id of about) if (id && sender.settled.has(id)) violate('settledLeftoverResent', `${f.type} for ${id}, which desktop ${sender.gen} settled`);
      }
      conn.toHost.send(frame);
    });
    hostPair.client.onFrame((frame) => {
      const f = frame as unknown as { reqId?: string; type: string };
      const type = f.reqId ? types.get(f.reqId) : undefined;
      if (f.type === 'reply' && type && HELD.has(type)) { held.push({ conn, frame, label: `${type} reply on connection ${conn.n}` }); return; }
      conn.toClient.send(frame);
    });
    clientPair.host.onClose(() => conn.toHost.close({ code: 'closed' } as never));
    hostPair.client.onClose(() => conn.toClient.close({ code: 'closed' } as never));
    responder.attach(hostPair.host);
    note(`connect ${conn.n} accepted on boot-${boot}`);
    waiting.resolve(clientPair.client);
    return true;
  };
  const deliver = (again: boolean) => {
    if (held.length === 0) return;
    const index = Math.floor(rng() * held.length);
    const h = held[index];
    const twice = again && chance(0.3);
    if (!twice) held.splice(index, 1);
    note(`deliver ${h.label}${h.conn.toClient.closed ? ' (closed)' : ''}${twice ? ' (and again later)' : ''}`);
    h.conn.toClient.send(h.frame);
  };
  const dropConnection = () => {
    const conn = conns.at(-1);
    if (!conn || conn.toClient.closed) return;
    note(`connection ${conn.n} drops`);
    conn.toClient.close({ code: 'closed' } as never);
  };
  const hostRestart = () => {
    responder.close('shutdown');
    boot += 1;
    responder = newResponder();
    note(`host restarts as boot-${boot}`);
  };
  /** The route now reaches the other host (its own process and database), with or without a desktop restart first, often with faults on. */
  const switchHost = (to = hostNow === 'host-1' ? 'host-2' : 'host-1', restartFirst = chance(0.5), faults = chance(0.6)) => {
    if (restartFirst) closeDesktop();
    responder.close('shutdown');
    hostNow = to;
    boot += 1;
    responder = newResponder();
    dropConnection();
    note(`the route now reaches ${to} as boot-${boot}${restartFirst ? ', after a desktop restart' : ''}`);
    if (faults) faultOn();
    if (restartFirst) openDesktop();
  };

  // Faults: each on for a few steps. The shim counts calls since the last rename of a client.json temp.
  // Every rename of a client.json temp that lands: the texts it holds count as stored from then on
  // (d), and an id it adds that the file lacked is a new entry life (f). Whether it landed is read
  // at the next file system call (or the next check), before anything else can replace the file.
  let sinceRename = Infinity;
  const shim = faultFs(undefined, (call) => {
    settleRename();
    const renaming = call.op === 'renameSync' && call.path !== null && isClientTemp(call.path);
    sinceRename = renaming ? 0 : sinceRename + 1;
    if (renaming) noteRename(call.path!);
  });
  const FAULTS: Array<{ name: string; spec(): FaultSpec | FaultSpec[] }> = [
    { name: 'rename fails', spec: () => ({ op: 'renameSync', kind: 'throw', on: isClientTemp }) },
    { name: 'rename lands but reports failure', spec: () => ({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp }) },
    { name: 'reads of client.json fail at random', spec: () => ({ op: 'readFileSync', kind: 'throw', on: (f) => f === clientFile, when: () => chance(0.5) }) },
    // The read that checks a rename: within two calls of it (the store may look at the temp first).
    { name: 'the read-back after a rename fails', spec: () => ({ op: 'readFileSync', kind: 'throw', on: (f) => f === clientFile, when: () => sinceRename <= 2 }) },
    { name: 'fsync fails', spec: () => ({ op: 'fsyncSync', kind: 'throw', on: (f) => path.basename(f).includes('.tmp-') }) },
    { name: 'client.json is reported missing at random', spec: () => ({ op: 'readFileSync', kind: 'missing', on: (f) => f === clientFile, when: () => chance(0.3) }) },
    { name: 'writes into recovered/ fail', spec: () => ({ op: 'writeSync', kind: 'throw', on: (f) => f.includes(`${path.sep}recovered${path.sep}`) }) },
    // A flaky volume: a rename lands and reports failure, and reads of client.json fail now and then.
    { name: 'renames land but report failure, and reads fail at random', spec: () => [
      { op: 'renameSync', kind: 'throwAfter', on: isClientTemp },
      { op: 'readFileSync', kind: 'throw', on: (f) => f === clientFile, when: () => chance(0.5) },
    ] },
  ];
  const active: Array<{ name: string; off: () => void; until: number }> = [];
  const faultOn = (name?: string, length?: number) => {
    const fault = name ? FAULTS.find((f) => f.name === name)! : pick(FAULTS);
    const len = length ?? 1 + Math.floor(rng() * 6);
    const specs = fault.spec();
    const offs = (Array.isArray(specs) ? specs : [specs]).map((spec) => shim.persist(spec));
    active.push({ name: fault.name, off: () => { for (const off of offs) off(); }, until: step + len });
    note(`fault on: ${fault.name} (${len} steps)`);
  };
  faultsOff = (all: boolean) => {
    for (const a of [...active]) {
      if (all || a.until <= step) { a.off(); active.splice(active.indexOf(a), 1); note(`fault off: ${a.name}`); }
    }
  };

  // (g): the documented errors, the client's two plain messages, and (opening or closing a store
  // only) the file system errors this explorer injects.
  const documented = (error: unknown, fsErrors = false): boolean => {
    if (!(error instanceof Error)) return false;
    if (ALLOWED_ERRORS.has(error.name)) return true;
    if (error.message.startsWith('No outbox entry ') || error.message.includes('a new request needs a new id')) return true;
    const code = (error as NodeJS.ErrnoException).code;
    return fsErrors && (code === 'EIO' || code === 'ENOENT');
  };

  // The desktop: one store and client at a time over the same directory.
  let generation = 0;
  /** `reached`: the host this desktop's client last became ready on, in this run of it. */
  /** `settled`: ids this desktop resolved or failed, not submitted under since (i). */
  let desktop: { gen: number; store: FileHostClientStore; client: HostClient; resolved: Map<string, number>; settled: Set<string>; reached: string | null } | null = null;
  const currentDesktop = () => desktop;
  const openDesktop = () => {
    const gen = ++generation;
    let store: FileHostClientStore;
    try {
      store = createFileHostClientStore(dir, {
        fs: shim.fs, setTimer, clearTimer, now: () => clock, maxRows: 4, flushDelayMs: 1_000,
        onReport,
      });
    } catch (error) {
      if (!documented(error, true)) violate('undocumentedError', `open: ${(error as Error)?.name} ${(error as Error)?.message}`);
      note(`desktop ${gen} could not open the store: ${(error as Error).message}`);
      return;
    }
    const client = createHostClient({
      connect: () => new Promise<HostPipe>((resolve) => { pendingConnects.push({ owner: gen, resolve }); }),
      store, client: { name: 't', version: '0', instanceId: 't' }, hostLabel: 'lab', setTimer: (cb, ms) => setTimer(cb, ms, true), clearTimer, now: () => clock, random: rng,
      // A write after the host answered may fail; the caller is still told the host's outcome.
      onStoreError: (_error, write) => { if (write.id) storeErrorStep.set(write.id, step); },
    });
    const resolved = new Map<string, number>();
    const me = { gen, store, client, resolved, settled: new Set<string>(), reached: null as string | null };
    client.onEvent((event) => {
      if (event.type === 'status' && event.status.state === 'ready') me.reached = event.status.binding.hostId;
      if (event.type === 'outboxResolved' || event.type === 'outboxFailed') me.settled.add(event.entry.id);
      // The person sees an entry resolve or fail in the transcript and acts on it no more. An event
      // about an entry holding the intent's text is a claim about that id (c).
      if (event.type === 'outboxResolved' || event.type === 'outboxFailed' || event.type === 'outboxNeedsUser') {
        const intent = intentOf.get(event.entry.id);
        // An id resolved under any request is spent: the host ran that key, and the person does not
        // reuse it (reusing a resolved id is the accepted limit, not what this explorer checks).
        if (intent && event.type === 'outboxResolved' && textOfEntry(event.entry) !== intent.text) intent.done = true;
        if (intent && textOfEntry(event.entry) === intent.text) {
          if (event.type === 'outboxNeedsUser') claims.set(event.entry.id, { outcome: 'waiting', text: intent.text, entryState: event.entry.state, ...(soft(event.entry.id) ? { soft: true } : {}) });
          else { intent.done = true; claims.set(event.entry.id, { outcome: event.type === 'outboxResolved' ? 'resolved' : 'failed', text: intent.text }); }
        }
      }
      if (event.type === 'outboxResolved') {
        const n = (resolved.get(event.entry.id) ?? 0) + 1;
        resolved.set(event.entry.id, n);
        if (n > 1) violate('resolvedTwice', `${event.entry.id} in desktop ${gen}`);
      }
      if (event.type === 'outboxResolved' || event.type === 'outboxFailed' || event.type === 'outboxNeedsUser') note(`  event ${event.type} ${event.entry.id}${event.type === 'outboxNeedsUser' ? ` ${event.entry.state}` : ''}`);
    });
    client.start();
    desktop = me;
    note(`desktop ${gen} opens`);
  };
  closeDesktop = () => {
    if (!desktop) return;
    const d = desktop;
    desktop = null;
    pendingConnects = pendingConnects.filter((c) => c.owner !== d.gen);
    try { d.client.close(); } catch (error) { if (!documented(error)) violate('undocumentedError', `client close: ${(error as Error).message}`); }
    try { d.store.close(); } catch (error) { if (!documented(error, true)) violate('undocumentedError', `store close: ${(error as Error).message}`); }
    note(`desktop ${d.gen} closes`);
  };

  // The person.
  const intents: DIntent[] = [];
  const intentOf = new Map<string, DIntent>();
  /**
   * (c): what the person was last told about each id, with the text it was about. A call still
   * out for an id does not replace the claim; the claim is not checked while one is out.
   */
  const claims = new Map<string, DClaim>();
  const asking = new Map<string, number>();
  /** The step in which a store write for an id last failed. */
  const storeErrorStep = new Map<string, number>();
  /** A waiting claim made in the step its write failed may stand over a pending entry. */
  const soft = (id: string) => storeErrorStep.get(id) === step;
  let unsettled = 0;
  const keyOf = (id: string) => `${intentOf.get(id)!.kind === 'prompt' ? 'prompt' : 'answer'}:${id}`;
  const parseClient = (bytes: string): { binding: RouteBinding | null; outbox: OutboxEntry[] } | null => {
    try {
      const parsed = JSON.parse(bytes) as { binding?: unknown; outbox?: unknown };
      return Array.isArray(parsed.outbox) ? { binding: (parsed.binding ?? null) as RouteBinding | null, outbox: parsed.outbox as OutboxEntry[] } : null;
    } catch { return null; }
  };
  /** (d): what is wrong with a client.json the store wrote: its envelope, binding, or any entry. Null when it is well formed. */
  const ENTRY_STATES = new Set(['pending', 'needsUser', 'notConfirmed', 'refused']);
  const ENTRY_OPS = new Set(['submitPrompt', 'createSession', 'answerDecision']);
  const malformed = (bytes: string): string | null => {
    let parsed: Record<string, any>;
    try { parsed = JSON.parse(bytes) as Record<string, any>; } catch { return 'not JSON'; }
    if (parsed === null || typeof parsed !== 'object' || parsed.format !== 1) return 'no format 1 envelope';
    const b = parsed.binding;
    if (b !== null && (typeof b !== 'object' || typeof b.hostId !== 'string' || typeof b.bootId !== 'string' || typeof b.epoch !== 'string' || typeof b.hostName !== 'string')) return `binding ${JSON.stringify(b)}`;
    if (!Array.isArray(parsed.outbox)) return 'no outbox array';
    const ids = new Set<string>();
    for (const e of parsed.outbox as Array<Record<string, any>>) {
      const bad = !e || typeof e.id !== 'string' || ids.has(e.id) || !ENTRY_OPS.has(e.op) || !e.request || e.request.type !== e.op
        || !ENTRY_STATES.has(e.state) || !Number.isInteger(e.sends) || e.sends < 0 || (e.sentOnBootId !== null && typeof e.sentOnBootId !== 'string')
        || typeof e.createdAt !== 'number' || (e.state !== 'pending' && typeof e.message !== 'string') || (e.state === 'refused' && !e.refusal)
        || (e.op === 'submitPrompt' && (e.request.promptId !== e.id || typeof e.request.text !== 'string'))
        || (e.op === 'answerDecision' && (e.request.answerId !== e.id || typeof e.request.answer?.value !== 'string'));
      if (bad) return `entry ${JSON.stringify(e)}`;
      ids.add(e.id);
    }
    return null;
  };
  const fileOnDisk = () => { try { return parseClient(readFileSync(clientFile, 'utf8')); } catch { return null; } };
  /** The host client.json is bound to, read from the file itself. */
  const fileBinding = (): string | null => fileOnDisk()?.binding?.hostId ?? null;
  const outboxOnDisk = (): OutboxEntry[] => fileOnDisk()?.outbox ?? [];
  const outcomeOfValue = (value: unknown): DResult => {
    const outcome = (value as { outcome?: string } | null)?.outcome;
    if (outcome === 'notConfirmed') return { outcome: 'waiting', entryState: 'notConfirmed' };
    if (outcome === 'notRecorded') return { outcome: 'waiting', entryState: 'needsUser' };
    if (outcome === 'refused') return { outcome: 'waiting', entryState: 'refused' };
    return { outcome: 'resolved' };
  };
  const outcomeOfError = (error: unknown): DResult | 'noClaim' | null => {
    const e = error as { name?: string; disposition?: DClaim['outcome']; entryState?: string; state?: string; message?: string };
    if (e?.name === 'HostStoreWriteError') return e.disposition ? { outcome: e.disposition, ...(e.entryState ? { entryState: e.entryState } : {}) } : null;
    if (e?.name === 'HostOutboxUnconfirmedError') return e.state === 'hostReplaced' ? 'noClaim' : { outcome: 'waiting', entryState: e.state };
    if (e?.name && ALLOWED_ERRORS.has(e.name)) return 'noClaim';
    if (e?.message?.startsWith('No outbox entry') || e?.message?.includes('a new request needs a new id')) return 'noClaim';
    return null;
  };
  /**
   * (h) host identity: each request text, the hosts it was written for: the host the desktop was
   * ready on when it was written, else the host client.json was bound to then. A text written with
   * neither belongs to the first host client.json is bound to afterwards (nothing durable says which
   * host was reached before that, so after a restart nothing can). And nothing runs on a host unless
   * client.json is bound to that host when it runs.
   */
  const writtenFor = new Map<string, Set<string>>();
  const unboundWrites = new Set<string>();
  const allow = (text: string, host: string) => { const hosts = writtenFor.get(text) ?? new Set<string>(); hosts.add(host); writtenFor.set(text, hosts); };
  const settleUnbound = () => {
    const bound = fileBinding();
    if (!bound) return;
    for (const text of unboundWrites) allow(text, bound);
    unboundWrites.clear();
  };
  const noteWrite = (text: string) => {
    settleUnbound();
    const host = desktop?.reached ?? fileBinding();
    if (host) allow(text, host); else unboundWrites.add(text);
  };
  function hostCheck(text: string) {
    const bound = fileBinding();
    if (bound !== hostNow) violate('sentToUnboundHost', `"${text}" ran on ${hostNow} with client.json bound to ${bound ?? 'no host'}`);
    settleUnbound();
    const hosts = writtenFor.get(text);
    if (hosts && !hosts.has(hostNow)) violate('wrongHost', `"${text}" ran on ${hostNow}; written for ${[...hosts].join(', ')}`);
  }
  const readStore = (store: FileHostClientStore) => store.read();
  /** Ids the store says it holds; empty when it cannot say. */
  const outboxIds = (): string[] => { try { return desktop ? readStore(desktop.store).outbox.map((e) => e.id) : []; } catch { return []; } };
  const track = (id: string | null, label: string, call: () => Promise<unknown>, how: { mayChange: boolean; conflict?: DIntent; before?: () => void; noClaim?: boolean } = { mayChange: false }) => {
    how.before?.();
    // (f) counts per entry life; a rename that adds the id starts a new one (see settleRename).
    if (id) asking.set(id, (asking.get(id) ?? 0) + 1);
    const settle = () => { if (id) asking.set(id, asking.get(id)! - 1); };
    // Whether this call's own writes changed the id's entry in client.json (they happen before it returns).
    const entryNow = () => (id ? JSON.stringify(outboxOnDisk().find((e) => e.id === id) ?? null) : '');
    const before = entryNow();
    let wrote = false;
    let promise: Promise<unknown>;
    try {
      promise = call();
      wrote = entryNow() !== before;
    } catch (error) {
      settle();
      if (!documented(error)) violate('undocumentedError', `${label} threw: ${(error as Error)?.message}`);
      return;
    }
    unsettled += 1;
    const record = (result: DResult | 'noClaim') => {
      unsettled -= 1;
      settle();
      note(`  ${label} -> ${result === 'noClaim' ? 'noClaim' : `${result.outcome}${result.entryState ? ` (${result.entryState})` : ''}`}`);
      if (!id) return;
      if (how.conflict) {
        // The other request was taken under the id (saved, sent or run): the intent stops here. Not
        // saved, unknown or refused: it goes on. Claims are about the intent's text, so they stand.
        if (result !== 'noClaim' && result.outcome !== 'notSaved' && result.outcome !== 'unverified') how.conflict.done = true;
        return;
      }
      if (how.noClaim) return;
      // No outcome (a refusal, or the desktop closed first): the earlier claim stands, unless this
      // call's own write changed the entry, which leaves the person not knowing.
      if (result === 'noClaim') { if (wrote && how.mayChange) claims.delete(id); return; }
      claims.set(id, { ...result, text: intentOf.get(id)!.text, ...(result.outcome === 'waiting' && soft(id) ? { soft: true } : {}) });
      if (result.outcome === 'resolved') intentOf.get(id)!.done = true;
      if (result.outcome === 'notSaved' && outboxOnDisk().some((e) => e.id === id && textOfEntry(e) === intentOf.get(id)!.text)) violate('notSavedButOnDisk', `${id} (${label})`);
    };
    promise.then((value) => record(outcomeOfValue(value)), (error: unknown) => {
      const result = outcomeOfError(error);
      if (result === 'noClaim') note(`  ${label}: ${(error as Error)?.name}: ${(error as Error)?.message}`);
      if (result === null) { violate('undocumentedError', `${label}: ${(error as Error)?.name} ${(error as Error)?.message}`); record('noClaim'); } else record(result);
    });
  };
  const mayChange = (id: string) => { const claim = claims.get(id); return !claim || claim.outcome === 'notSaved' || claim.outcome === 'unverified'; };
  const send = (intent: DIntent, id: string, client: HostClient, text = intent.text) => {
    noteWrite(text);
    // A submission under the id: it may start a new life, which may be sent.
    desktop?.settled.delete(id);
    return intent.kind === 'prompt'
      ? client.submitPrompt({ sessionId: 's1', text, promptId: id })
      : client.answerDecision({ sessionId: 's1', decisionId: intent.decisionId!, answer: { type: 'answer', value: text }, answerId: id });
  };
  const newIntent = (kind: 'prompt' | 'answer'): DIntent => {
    const n = intents.length + 1;
    const intent: DIntent = { text: `typed: intent ${n} of seed ${seed}`, kind, base: kind === 'prompt' ? `p${n}` : `a${n}`, ids: [], ...(kind === 'answer' ? { decisionId: `d${n}` } : {}) };
    intents.push(intent);
    return intent;
  };
  const askNew = (kind: 'prompt' | 'answer') => {
    if (!desktop) return;
    const intent = newIntent(kind);
    const id = `${intent.base}-1`;
    intent.ids.push(id);
    intentOf.set(id, intent);
    const client = desktop.client;
    note(`${kind === 'prompt' ? 'submit' : 'answer'} new ${id}`);
    track(id, `${kind} ${id}`, () => send(intent, id, client), { mayChange: true });
  };
  const resubmit = (choice?: { intent: DIntent; id: string }) => {
    const open = intents.filter((i) => !i.done);
    if (!desktop || (open.length === 0 && !choice)) return;
    const intent = choice?.intent ?? pick(open);
    // Only the latest id: one the person replaced after `notSaved` is abandoned.
    const id = choice?.id ?? intent.ids[intent.ids.length - 1];
    const client = desktop.client;
    note(`the same id again: ${id}`);
    track(id, `again ${id}`, () => send(intent, id, client), { mayChange: mayChange(id) });
  };
  /** The person taps every request still shown in the outbox again: the same id, or Send again on one that waits. */
  const repeatAll = () => {
    if (!desktop) return;
    note('the person repeats every open request in the outbox');
    for (const entry of outboxOnDisk()) {
      const intent = intentOf.get(entry.id);
      if (!intent || intent.done || intent.ids[intent.ids.length - 1] !== entry.id || textOfEntry(entry) !== intent.text) continue;
      if (entry.state === 'pending' || chance(0.5)) resubmit({ intent, id: entry.id });
      else sendAgain(entry.id);
    }
  };
  const retryUnderNewId = () => {
    if (!desktop) return;
    const allowed = intents.filter((i) => !i.done && i.ids.length > 0 && i.ids.every((id) => claims.get(id)?.outcome === 'notSaved' && !asking.get(id)));
    if (allowed.length === 0) return;
    const intent = pick(allowed);
    const id = `${intent.base}-${intent.ids.length + 1}`;
    intent.ids.push(id);
    intentOf.set(id, intent);
    const client = desktop.client;
    note(`a new id after notSaved: ${id}`);
    track(id, `retry ${id}`, () => send(intent, id, client), { mayChange: true });
  };
  /**
   * A different request under an id the person already used (a caller bug the store must refuse
   * while the first request is saved). If the first request's text is in client.json under that id
   * right now, the other request must never run.
   */
  let conflicts = 0;
  const forbidden = new Map<string, string>();
  const conflictSameId = (choice?: DIntent, before?: () => void) => {
    if (!desktop) return;
    const open = intents.filter((i) => !i.done && i.ids.length > 0 && claims.get(i.ids[i.ids.length - 1])?.outcome !== 'notSaved');
    if (open.length === 0 && !choice) return;
    // Most often an id whose save was not confirmed: the case where reusing it is easiest to get wrong.
    const unconfirmed = open.filter((i) => claims.get(i.ids[i.ids.length - 1])?.outcome === 'unverified');
    const intent = choice ?? pick(unconfirmed.length > 0 && chance(0.7) ? unconfirmed : open);
    const id = intent.ids[intent.ids.length - 1];
    const text = `typed: conflict ${++conflicts} on ${id} of seed ${seed}`;
    const saved = outboxOnDisk().find((e) => e.id === id);
    if (saved && textOfEntry(saved) === intent.text) forbidden.set(text, `${id} held "${intent.text}" when it was sent`);
    const client = desktop.client;
    note(`a different request under ${id}${forbidden.has(text) ? ' (the first one is saved)' : ''}`);
    track(id, `conflict ${id}`, () => send(intent, id, client, text), { mayChange: true, conflict: intent, before });
  };
  const sendAgain = (target?: string) => {
    const ids = outboxIds().filter((id) => intentOf.has(id) && !intentOf.get(id)!.done);
    if (!desktop || (ids.length === 0 && !target)) return;
    const id = target ?? pick(ids);
    const client = desktop.client;
    // Send again acts on whatever request the id holds; about another request it says nothing of this intent.
    const held = outboxOnDisk().find((e) => e.id === id);
    const other = !!held && textOfEntry(held) !== intentOf.get(id)!.text;
    note(`Send again ${id}${other ? ' (it holds another request)' : ''}`);
    track(id, `sendAgain ${id}`, () => client.sendAgain(id), { mayChange: true, ...(other ? { noClaim: true } : {}) });
  };
  const checkStatus = () => {
    const ids = outboxIds().filter((id) => intentOf.has(id));
    if (!desktop || ids.length === 0) return;
    const id = pick(ids);
    const client = desktop.client;
    note(`Check status ${id}`);
    track(null, `checkStatus ${id}`, () => client.checkStatus(id));
  };
  /** Invariant 2 from outside: what the store answers is what client.json holds, or it throws. */
  const inspectStore = () => {
    if (!desktop) return;
    let seen: { binding: unknown; outbox: OutboxEntry[] };
    try {
      seen = readStore(desktop.store);
    } catch (error) {
      if (!documented(error)) violate('undocumentedError', `read: ${(error as Error)?.name} ${(error as Error)?.message}`);
      note(`inspect: the store cannot say (${(error as Error).name})`);
      return;
    }
    const disk = fileOnDisk();
    if (!disk) { note('inspect: no client.json to compare'); return; }
    const norm = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)) as unknown;
    const same = isDeepStrictEqual(norm(seen.binding), norm(disk.binding)) && isDeepStrictEqual(norm(seen.outbox), norm(disk.outbox));
    note(`inspect: the store holds ${seen.outbox.length}, client.json ${disk.outbox.length}${same ? '' : ' (different)'}`);
    if (!same) violate('staleRead', `the store answered ${seen.outbox.map((e) => `${e.id}:${e.state}`).join(',') || 'nothing'} with client.json holding ${disk.outbox.map((e) => `${e.id}:${e.state}`).join(',') || 'nothing'}`);
  };
  const openSession = () => {
    if (!desktop) return;
    note('open session s1');
    try { desktop.client.openSession('s1'); } catch (error) { if (!documented(error)) violate('undocumentedError', `openSession: ${(error as Error).message}`); }
  };
  const loadOlder = () => {
    if (!desktop) return;
    const range = desktop.client.range('s1');
    if (!range || range.rows.length === 0) return;
    const client = desktop.client;
    note(`load older before ${range.rows[0].seq}`);
    track(null, 'loadOlder', () => client.loadOlder('s1', range.rows[0].seq));
  };
  const desktopRestart = () => { closeDesktop(); openDesktop(); };

  // The invariants.
  /** (d): every text a rename of client.json carried, from the moment of the rename. */
  const everStored = new Set<string>();
  /** Copies the store reported making (only these count as kept in recovered/). */
  const reportedCopies = new Set<string>();
  let atRest = false;
  function onReport(r: FileStoreReport) {
    note(`  report ${r.kind}${r.preservedAt ? ` -> ${path.basename(r.preservedAt)}` : ''}`);
    if (r.preservedAt) reportedCopies.add(r.preservedAt);
    // (e): this explorer has no other writer, so any externalWriter is wrong.
    if (r.kind === 'externalWriter') violate('externalWriter', r.detail);
  }
  let renaming: { bytes: string; before: Set<string> } | null = null;
  function noteRename(temp: string) {
    try { renaming = { bytes: readFileSync(temp, 'utf8'), before: new Set(outboxOnDisk().map((e) => e.id)) }; } catch { renaming = null; }
  }
  function settleRename() {
    if (!renaming) return;
    const { bytes, before } = renaming;
    renaming = null;
    let now: string;
    try { now = readFileSync(clientFile, 'utf8'); } catch { return; }
    if (now !== bytes) return;
    for (const entry of parseClient(bytes)?.outbox ?? []) {
      const text = textOfEntry(entry);
      if (text) everStored.add(text);
      if (!before.has(entry.id)) desktop?.resolved.delete(entry.id);
    }
  }
  /**
   * (g) on a live connection: a call still out while the client is ready, no host reply is held and
   * no client timer is live has nothing left that could settle it. Seen at two checks in a row.
   */
  let stuckSince: number | null = null;
  const stuckCheck = () => {
    const quiet = !!desktop && desktop.client.status().state === 'ready' && held.length === 0 && !timers.some((t) => t.live && t.client) && unsettled > 0;
    if (!quiet) { stuckSince = null; return; }
    if (stuckSince === null) { stuckSince = step; return; }
    if (stuckSince < step) violate('stuckOnLiveConnection', `${unsettled} calls out on a ready connection with nothing held and no timer, since step ${stuckSince}`);
  };
  const check = () => {
    settleRename();
    stuckCheck();
    for (const [text, n] of runs) if (n > 1) violate('ranTwice', `${text} ran ${n} times`);
    for (const [text, why] of forbidden) if (runs.has(text)) violate('conflictingBodyRan', `"${text}" ran; ${why}`);
    settleUnbound();
    let bytes: string | null = null;
    try { bytes = readFileSync(clientFile, 'utf8'); } catch { /* none yet */ }
    const bad = bytes === null ? null : malformed(bytes);
    if (bad) violate('malformedClientFile', bad);
    const outbox = outboxOnDisk();
    for (const [id, claim] of claims) {
      if ((asking.get(id) ?? 0) > 0) continue;
      const entry = outbox.find((e) => e.id === id);
      const shown = entry ? `${entry.state} "${textOfEntry(entry)}"` : 'absent';
      if (claim.outcome === 'notSaved') { if (entry && textOfEntry(entry) === claim.text) violate('notSavedButOnDisk', id); continue; }
      if (claim.outcome === 'resolved') { if (executed.get(keyOf(id)) !== claim.text) violate('resolvedButNotRun', `${id}: ran ${executed.get(keyOf(id)) ?? 'nothing'}`); continue; }
      // Run with the text the claim is about: the host has it, whatever the entry shows now.
      if (executed.get(keyOf(id)) === claim.text) continue;
      if (claim.outcome === 'queued' && (!entry || entry.state !== 'pending' || textOfEntry(entry) !== claim.text)) violate('queuedButNotPending', `${id}: ${shown}`);
      if ((claim.outcome === 'unchanged' || claim.outcome === 'waiting')
        && (!entry || textOfEntry(entry) !== claim.text || (claim.soft && entry.state === 'pending' ? false : claim.entryState ? entry.state !== claim.entryState : entry.state === 'pending'))) {
        violate('waitingButNot', `${id} told ${claim.outcome}${claim.entryState ? ` (${claim.entryState})` : ''}: ${shown}`);
      }
    }
    // (d): a stored text not yet run is in client.json as an entry, in a temp (until the reopen at
    // rest preserves it), or in a copy the store reported.
    const files = [...filesUnder(dir).entries()];
    const kept = new Set(outbox.map(textOfEntry));
    for (const [file, content] of files) {
      if (isClientTemp(file) && !atRest) for (const e of parseClient(content)?.outbox ?? []) kept.add(textOfEntry(e));
    }
    const copies = files.filter(([file]) => reportedCopies.has(file)).map(([, content]) => content);
    for (const text of everStored) {
      if (runs.has(text) || kept.has(text) || copies.some((c) => c.includes(text))) continue;
      violate('storedTextGone', text);
    }
  };

  // Pinned openings.
  if (pin === 'F12') {
    // Sent to boot-1 once, its reply lost; then its resend record fails and the host restarts first.
    const intent = newIntent('prompt');
    const id = `${intent.base}-1`;
    intent.ids.push(id);
    intentOf.set(id, intent);
    const seedStore = createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000 });
    seedBinding(seedStore, { hostId: 'host-1', hostName: 'lab', epoch: 'm:1', bootId: 'boot-1', protocol: 1 });
    seedEntry(seedStore, { id, op: 'submitPrompt', request: { type: 'submitPrompt', sessionId: 's1', promptId: id, text: intent.text }, sentOnBootId: 'boot-1', sends: 1, state: 'pending', createdAt: 1 });
    seedStore.close();
    note(`-- pinned F12: ${id} pending, sent once to boot-1 --`);
    openDesktop();
    await drain();
    faultOn('rename fails', 3);
    if (!acceptConnect()) violate('pinnedOpening', 'no connect to accept');
    await drain();
    sendAgain(id);
    await drain();
    faultsOff(true);
    hostRestart();
    await drain();
    acceptConnect();
    await drain(6);
    check();
  } else if (pin === 'F15') {
    // Round 4's sequence: A's save lands but cannot be read back; a different B under the same id
    // while the next two reads of client.json fail.
    note('-- pinned F15: A lands unconfirmed, then a different request under the same id --');
    openDesktop();
    await drain();
    if (!acceptConnect()) violate('pinnedOpening', 'no connect to accept');
    await drain();
    shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === clientFile } });
    askNew('prompt');
    await drain();
    shim.arm(undefined);
    // Two failing reads, the client's repeat check and capacity check; the read inside the write succeeds.
    let off = () => {};
    let failing = 2;
    conflictSameId(intents[0], () => { off = shim.persist({ op: 'readFileSync', kind: 'throw', on: (f) => f === clientFile, when: () => failing-- > 0 }); });
    await drain();
    off();
    check();
  } else if (pin === 'F11') {
    note('-- pinned F11: the save lands but cannot be read back, then the same id again --');
    openDesktop();
    await drain();
    if (!acceptConnect()) violate('pinnedOpening', 'no connect to accept');
    await drain();
    shim.arm({ op: 'renameSync', kind: 'throwAfter', on: isClientTemp, then: { op: 'readFileSync', kind: 'throw', on: (f) => f === clientFile } });
    askNew('prompt');
    await drain();
    shim.arm(undefined);
    resubmit({ intent: intents[0], id: intents[0].ids[0] });
    await drain();
    check();
  } else {
    openDesktop();
  }

  for (step = 1; step <= steps; step++) {
    faultsOff(false);
    const options: Array<[number, () => void]> = [
      [desktop ? 2 : 0, () => askNew('prompt')],
      [desktop ? 1 : 0, () => askNew('answer')],
      [desktop && intents.length > 0 ? 2 : 0, () => resubmit()],
      [desktop ? 3 : 0, retryUnderNewId],
      [desktop ? 1 : 0, () => sendAgain()],
      [desktop ? 0.5 : 0, repeatAll],
      [desktop ? 0.5 : 0, checkStatus],
      [desktop && intents.length > 0 ? 3 : 0, () => conflictSameId()],
      [desktop ? 1 : 0, inspectStore],
      [pendingConnects.length > 0 ? 3 : 0, () => { acceptConnect(); }],
      [held.length > 0 ? 3 : 0, () => deliver(true)],
      // Faults often overlap: 40% of the time two come on together for the same steps.
      [3.5, () => { const len = 1 + Math.floor(rng() * 6); faultOn(undefined, len); if (chance(0.4)) faultOn(undefined, len); }],
      [1, dropConnection],
      [1, desktopRestart],
      [0.8, hostRestart],
      [1, () => switchHost()],
      [1, timePasses],
      [desktop ? 0.4 : 0, openSession],
      [desktop ? 0.4 : 0, loadOlder],
    ];
    const total = options.reduce((sum, [w]) => sum + w, 0);
    let r = rng() * total;
    const chosen = options.find(([w]) => (r -= w) < 0) ?? options[options.length - 1];
    try { chosen[1](); } catch (error) { if (!documented(error)) violate('undocumentedError', `step threw: ${(error as Error)?.message}`); }
    await drain();
    check();
  }

  // At rest: faults off, the host reached again each round, every held reply delivered. The
  // drain must finish before the desktop closes (closing would settle stalled calls), then a fresh
  // reopen.
  step += 1;
  note('-- at rest --');
  faultsOff(true);
  // The route reaches the host the work is for: the one client.json is bound to, else the one this
  // desktop was last ready on. A client stopped at replacedHost is restarted (the person would).
  // (Read through a function: only closures assign `desktop`, so a direct read here is narrowed away.)
  const clientState = () => currentDesktop()?.client.status().state;
  const home = fileBinding() ?? currentDesktop()?.reached ?? 'host-1';
  if (home !== hostNow) switchHost(home, false, false);
  if (clientState() === 'replacedHost') closeDesktop();
  if (!currentDesktop()) openDesktop();
  // First a healthy connection with no forced reconnect: every call settles on it.
  for (let i = 0; i < 40; i++) {
    timePasses();
    await drain();
    while (acceptConnect()) await drain();
    while (held.length > 0) { deliver(false); await drain(); }
    if (clientState() === 'ready' && unsettled === 0 && held.length === 0) break;
  }
  if (clientState() === 'ready' && unsettled > 0) violate('unsettledOnHealthyConnection', `${unsettled} calls never settled on a ready connection with the host answering`);
  for (let round = 0; round < 6; round++) {
    if (!desktop) openDesktop();
    else if (round > 0) dropConnection();
    await drain();
    timePasses();
    await drain();
    while (acceptConnect()) await drain();
    await drain();
    while (held.length > 0) { deliver(false); await drain(); }
    timePasses();
    await drain();
  }
  if (unsettled > 0) violate('unsettled', `${unsettled} calls never settled with the host reachable`);
  const stalled = outboxOnDisk().filter((e) => e.state === 'pending');
  if (stalled.length > 0) violate('stalled', `still pending at rest: ${stalled.map((e) => e.id).join(', ')}`);
  closeDesktop();
  await drain();
  atRest = true;
  try {
    createFileHostClientStore(dir, { fs: FAST_FS, flushDelayMs: 60_000, onReport }).close();
  } catch (error) {
    violate('reopenFailed', (error as Error).message);
  }
  check();
  return { violations, trace };
  } finally {
    faultsOff(true);
    closeDesktop();
    responder.close('shutdown');
  }
}

describe('durability explorer', () => {
  const parents: string[] = [];
  afterEach(() => { for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true }); });
  const env = (name: string, fallback: number) => Number(process.env[`DURABILITY_EXPLORE_${name}`] ?? fallback);

  async function runSeeds(pin: DPin, seeds: number, steps: number, first: number): Promise<string> {
    const failures: string[] = [];
    for (let seed = first; seed < first + seeds; seed++) {
      const { violations, trace } = await durabilityExplore(seed, steps, pin, parents);
      if (process.env.DURABILITY_EXPLORE_TRACE === String(seed)) console.log(trace.join('\n'));
      if (violations.length > 0) {
        const shown = process.env.DURABILITY_EXPLORE_ALL ? violations : violations.slice(0, 1);
        failures.push(`seed ${seed}${pin ? ` (${pin})` : ''}: ${shown.map((v) => `${v.kind} at step ${v.step}: ${v.detail}`).join('; ')}`);
        if (seeds > 50) console.log(`[durability] ${failures.at(-1)}`);
      }
    }
    return failures.join('\n');
  }

  it('holds the durability invariants on every seed', async () => {
    expect(await runSeeds(null, env('SEEDS', 40), env('STEPS', 200), env('FIRST', 1))).toBe('');
  }, 60_000 + env('SEEDS', 40) * env('STEPS', 200));

  it('holds them after the F11 opening: a save that landed but could not be read back, then the same id again', async () => {
    expect(await runSeeds('F11', env('PIN_SEEDS', 10), env('STEPS', 200), env('FIRST', 1))).toBe('');
  }, 15_000 + env('PIN_SEEDS', 10) * env('STEPS', 200));

  it('holds them after the F15 opening: a save that landed unconfirmed, then a different request under the same id', async () => {
    expect(await runSeeds('F15', env('PIN_SEEDS', 10), env('STEPS', 200), env('FIRST', 1))).toBe('');
  }, 15_000 + env('PIN_SEEDS', 10) * env('STEPS', 200));

  it('reaches the F12 sequence: queued, the host restarts first, and the entry is shown as needing the person, with nothing lost', async () => {
    const { violations, trace } = await durabilityExplore(1, 0, 'F12', parents);
    const text = trace.join('\n');
    expect(violations).toEqual([]);
    expect(text).toMatch(/sendAgain p1-1 -> queued/);
    expect(text).toMatch(/event outboxNeedsUser p1-1 needsUser/);
    expect(text).not.toMatch(/runs prompt:p1-1/);
  });
});
