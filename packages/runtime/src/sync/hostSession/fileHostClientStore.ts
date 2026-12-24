/**
 * A `HostClientStore` on disk, for the desktop (and anything else with a file
 * system). Node only; no Electron import. One directory holds one host's data:
 *
 *   <dir>/client.json        binding, outbox, cached session list
 *   <dir>/ranges/<id>.json   the cached transcript tail of one session
 *   <dir>/recovered/         files this store kept instead of using
 *
 * Two rules a reader can check from the interface (see `HostClientStore`):
 * there is no setter for the binding or the outbox, only `update(fn)`, which
 * verifies what is on disk first and hands `fn` a fresh copy of it; and
 * `read()`, `readFile()` and `update()` never answer from memory when the
 * store is closed, has seen another writer, or lost track of a write and
 * cannot read the file again. They throw the typed error instead. Memory is a
 * verified cache: it equals `client.json` whenever the store is open, has
 * seen no other writer, and knows the outcome of its last write.
 *
 * Precondition: one process per directory, guaranteed by the caller (on the
 * desktop, Electron's single-instance lock on `userData`). Within the process
 * a directory has at most one live store or removal; a second is refused with
 * `HostStoreLockedError`. There is no lock on disk, so no hard links or other
 * file system features are needed beyond an exclusive create and a rename.
 * An accidental second process is caught after the fact, not prevented:
 * before every `client.json` write the store compares the file on disk with
 * the exact bytes it last read or wrote; on any difference (a write, a
 * delete, a corrupt overwrite) it reports `externalWriter`, refuses that write
 * and every later one on this handle, and leaves the other writer's file
 * alone. This cannot close the window between that check and the rename, and
 * it does not guard a second process's preservation or removal.
 *
 * What it promises:
 *
 * - Every `client.json` write (binding, outbox, session list) is complete
 *   before the call returns, or the call throws. A write goes to a new temp
 *   file, all of its bytes (a short write is continued), is fsynced, has its
 *   length checked against what was meant, and only then is renamed over the
 *   old file; the directory is fsynced after the rename where the platform
 *   allows it. A failure before the rename leaves the old file, and memory,
 *   as they were. After a failed rename the temp decides: still there, the
 *   rename did not take effect (the error is thrown, the temp removed); gone,
 *   one read of `client.json` must find the new bytes for it to count as
 *   landed (the call returns). Anything else throws
 *   `HostStoreUnverifiedWriteError`, and any temp stays for the next open to
 *   preserve. From then on the store does not know what is on disk:
 *   before its next read or write it reads `client.json` again and, if it
 *   reads and parses, adopts it as the truth; until it can, every read and
 *   every write throws `HostStoreUnverifiedWriteError`. The client writes an
 *   entry before its first send, so an entry that was sent is on disk.
 * - Absence is `ENOENT` from reading the file with the directory listing
 *   agreeing, never a boolean existence check: any other failure to read it,
 *   or the two disagreeing, fails that read or write and is not taken for
 *   another writer or for an empty store. The same holds for `client.json`,
 *   `recovered/` and the directory itself when removing a host: membership in
 *   a directory listing, or a `stat` that fails with `ENOENT`, never
 *   `existsSync`.
 * - A `client.json` whose `format` is a whole number above this version's was
 *   written by a newer Nimbalyst. It is not damage: opening it throws
 *   `HostStoreNewerFormatError` before anything in the directory is touched,
 *   so the newer version finds its file as it left it. Removing the host still
 *   works and keeps that file.
 * - The whole file is validated before any of it is used: its four fields,
 *   its format number, the binding, the outbox being a list, the session list.
 *   A file that fails is kept whole in `recovered/` and reported, and the store
 *   starts empty; a file whose envelope is good but has outbox entries this
 *   version cannot read is kept the same way, and the readable entries are
 *   used. The copy is of the very bytes that failed, written and verified
 *   before the first write can replace the original.
 * - A temp file left by a write that never reached its rename (a crash) is
 *   copied to `recovered/`, verified, and only then removed, and reported. It
 *   is not put back in the outbox: its request was never confirmed to anyone
 *   as saved. The launch check counts such a file as work to do.
 * - Nothing in `recovered/` is ever replaced: every copy is an exclusive
 *   create, on a new name when the first is taken. Every report names the
 *   path it reserved and goes to `onReport` before any byte is written there
 *   or any source is removed.
 * - Cached transcript tails are bounded (newest `maxRows` rows and `maxBytes`
 *   bytes per session, `maxSessions` sessions) and trimmed from the front,
 *   which moves `tailSeq` up and never moves `cursor` or `anchor`. They are a
 *   cache of what the host holds: written after a short delay, flushed on
 *   `flush()` and `close()`, replaced or removed without a copy, and pulled
 *   from the host again when missing.
 * - `setAsideHostOutbox`, the first step of removing a host, empties the
 *   outbox after the file that held it is in `recovered/`, byte for byte and
 *   read back. The binding and the session list stay. With no request in it
 *   that can be read, `client.json` is not written, damaged or not. Nothing
 *   ever sends from `recovered/` or from an entry that cannot be read, so
 *   afterwards no build has anything to send from here.
 * - `removeHostStore` runs the same opening (preservation, reports) before it
 *   deletes anything, and never deletes a directory that still holds
 *   something the person typed.
 */

import * as nodeFs from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import type { HostSessionSummary, HostTranscriptEntry } from '@nimbalyst/collab-protocol';
import type { CachedRange, HostClientState, HostClientStore, HostClientUpdate, OutboxEntry, RouteBinding } from './hostClient';

/** Newest rows kept per cached session. */
export const HOST_CACHE_MAX_ROWS = 20_000;
/** Bytes of rows kept per cached session (the rows' JSON). */
export const HOST_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** Sessions with a cached tail, per host; the least recently written goes first. */
export const HOST_CACHE_MAX_SESSIONS = 20;
/** How long range writes are coalesced before they go to disk. */
export const HOST_CACHE_FLUSH_MS = 1_000;

const CLIENT_FILE = 'client.json';
const TEMP_MARK = '.tmp-';
const FORMAT = 1;
const ENVELOPE_KEYS = 'binding,format,outbox,sessions';
/** The last part of the name of a copy in `recovered/` whose requests a removal took out of the outbox. */
const SET_ASIDE = 'set-aside';
/** Tries at emptying the outbox while the outcome of a write is not known. */
const SET_ASIDE_ATTEMPTS = 3;
/** Names tried in `recovered/` before a copy gives up. */
const RECOVERED_NAME_ATTEMPTS = 100;

export interface CachedSessionList {
  sessions: HostSessionSummary[];
  fetchedAt: number;
}

/** Something the store found or could not do, for the log and, later, the person. */
export interface FileStoreReport {
  kind: 'unreadable' | 'invalidEnvelope' | 'leftoverTemp' | 'invalidEntries' | 'externalWriter' | 'rangeUnreadable' | 'rangeWriteFailed' | 'setAside';
  file: string;
  detail: string;
  /** Where the file is kept. Set once the name is reserved, before any byte is written there. */
  preservedAt?: string;
  /** Outbox entries in the kept file that the store is not using, when that can be counted. */
  unsentRequests?: number;
}

/** The directory is in use: open in this process (`open`), or written by something else since this store last saw it (`externalWriter`). */
export class HostStoreLockedError extends Error {
  constructor(readonly dir: string, readonly reason: 'open' | 'externalWriter') {
    super(reason === 'open'
      ? `${dir} is already open in this process.`
      : `client.json in ${dir} was changed by something other than this store, so it writes nothing more there.`);
    this.name = 'HostStoreLockedError';
  }
}

/** A rename failed and reading the file back could not tell whether the new state landed. */
export class HostStoreUnverifiedWriteError extends Error {
  readonly unverified = true;
  constructor(readonly file: string, readonly cause: unknown) {
    super(`Could not tell whether ${path.basename(file)} was written (${cause instanceof Error ? cause.message : String(cause)}).`);
    this.name = 'HostStoreUnverifiedWriteError';
  }
}

/**
 * `client.json` was written by a newer Nimbalyst. This version cannot use it
 * and does not replace it. The message is a cause a card can show after
 * "could not be opened:".
 */
export class HostStoreNewerFormatError extends Error {
  constructor(readonly dir: string, readonly format: number, /** Outbox entries in it, when they can be counted. */ readonly unsentRequests: number | undefined) {
    super('It was saved by a newer version of Nimbalyst.');
    this.name = 'HostStoreNewerFormatError';
  }
}

/** The store was closed; it answers nothing more about `client.json`. */
export class HostStoreClosedError extends Error {
  constructor(readonly dir: string) {
    super(`The host store at ${dir} is closed.`);
    this.name = 'HostStoreClosedError';
  }
}

export interface FileHostClientState extends HostClientState {
  sessions: CachedSessionList | null;
}

export interface FileHostClientStore extends HostClientStore {
  readonly dir: string;
  /** What opening the directory found. */
  readonly reports: readonly FileStoreReport[];
  /**
   * Verified state with the cached session list, cloned. The same contract as
   * `read()`: reconciles first after an unverified write, and throws when the
   * store is closed, has seen another writer, or cannot read the file again.
   */
  readFile(): FileHostClientState;
  /**
   * Replace the cached session list through the same verified write as
   * `update()`. It touches only `sessions`: the list is a cache fetched from
   * the host, replaced whole, never read, changed and written back.
   */
  setSessionList(list: CachedSessionList): void;
  /** Ids of sessions with a cached tail, most recently written first. */
  cachedSessionIds(): string[];
  /** Write pending range files now. */
  flush(): void;
  /** Flush ranges and release the directory. Later reads and writes throw `HostStoreClosedError`. */
  close(): void;
}

/**
 * Every file system call the store makes goes through this, so a test can fail
 * or interleave any one of them. Production passes nothing and gets `node:fs`.
 */
export type FileStoreFs = Pick<typeof nodeFs,
  'closeSync' | 'existsSync' | 'fsyncSync' | 'fstatSync' | 'mkdirSync' | 'openSync' | 'readdirSync'
  | 'readFileSync' | 'renameSync' | 'rmSync' | 'statSync' | 'unlinkSync' | 'writeSync'>;

export interface FileHostClientStoreOptions {
  maxRows?: number;
  maxBytes?: number;
  maxSessions?: number;
  flushDelayMs?: number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  fs?: Partial<FileStoreFs>;
  /** Called with each report, with the path the file is kept at, before the store writes the copy or removes the source. */
  onReport?: (report: FileStoreReport) => void;
}

interface ClientFile {
  format: number;
  binding: RouteBinding | null;
  outbox: OutboxEntry[];
  sessions: CachedSessionList | null;
}

type ParsedClientFile =
  | { ok: true; file: ClientFile; invalidEntries: number }
  | { ok: false; kind: 'unreadable' | 'invalidEnvelope'; reason: string; unsent?: number };

/** Directories with a live store or removal in this process, each with the claim that holds it. */
const openDirs = new Map<string, object>();

function stamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  return a === null ? b === null : b !== null && a.equals(b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validBinding(value: unknown): value is RouteBinding {
  return isRecord(value) && typeof value.hostId === 'string' && typeof value.hostName === 'string' && typeof value.epoch === 'string'
    && typeof value.bootId === 'string' && typeof value.protocol === 'number';
}

const OPS = new Set(['createSession', 'submitPrompt', 'answerDecision']);
const STATES = new Set(['pending', 'needsUser', 'notConfirmed', 'refused']);

function validEntry(value: unknown): value is OutboxEntry {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0 && OPS.has(value.op as string) && isRecord(value.request)
    && (value.sentOnBootId === null || typeof value.sentOnBootId === 'string') && typeof value.sends === 'number'
    && STATES.has(value.state as string) && typeof value.createdAt === 'number';
}

function validSessionList(value: unknown): value is CachedSessionList {
  return isRecord(value) && Array.isArray(value.sessions) && typeof value.fetchedAt === 'number';
}

function validRange(value: unknown): value is CachedRange & { sessionId: string } {
  return isRecord(value) && typeof value.sessionId === 'string' && typeof value.epoch === 'string' && Array.isArray(value.rows)
    && typeof value.cursor === 'number' && typeof value.tailSeq === 'number';
}

/** Outbox entries in a file's text, if it parses that far. */
function countEntries(raw: string): number | undefined {
  try {
    const parsed = JSON.parse(raw) as { outbox?: unknown };
    if (Array.isArray(parsed.outbox)) return parsed.outbox.length;
    if (isRecord(parsed.outbox)) return Object.keys(parsed.outbox).length;
    return undefined;
  } catch {
    return undefined;
  }
}

/** The format of a file a newer Nimbalyst wrote; null for any other file, whatever is wrong with it. */
function newerFormat(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) && Number.isInteger(parsed.format) && (parsed.format as number) > FORMAT ? parsed.format as number : null;
  } catch {
    return null;
  }
}

/** The whole envelope is checked before any of it is used. */
function parseClientFile(raw: string): ParsedClientFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, kind: 'unreadable', reason: raw.trim() === '' ? 'is empty' : `does not parse (${(error as Error).message})` };
  }
  const invalid = (reason: string): ParsedClientFile => ({ ok: false, kind: 'invalidEnvelope', reason, ...(countEntries(raw) !== undefined ? { unsent: countEntries(raw) } : {}) });
  if (!isRecord(parsed)) return invalid('is not an object');
  const keys = Object.keys(parsed).sort().join(',');
  if (keys !== ENVELOPE_KEYS) return invalid(`has the fields ${keys || 'none'}, not ${ENVELOPE_KEYS}`);
  if (parsed.format !== FORMAT) return invalid(`is format ${String(parsed.format)}, not ${FORMAT}`);
  if (parsed.binding !== null && !validBinding(parsed.binding)) return invalid('has a binding this version cannot read');
  if (!Array.isArray(parsed.outbox)) return invalid('has an outbox that is not a list');
  if (parsed.sessions !== null && !validSessionList(parsed.sessions)) return invalid('has a session list this version cannot read');
  const seen = new Set<string>();
  const outbox = parsed.outbox.filter((entry): entry is OutboxEntry => {
    if (!validEntry(entry) || seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
  return {
    ok: true,
    file: { format: FORMAT, binding: parsed.binding as RouteBinding | null, outbox, sessions: parsed.sessions as CachedSessionList | null },
    invalidEntries: parsed.outbox.length - outbox.length,
  };
}

/** Range file names: the session id, base64url, so any id is a safe file name. */
function rangeFileName(sessionId: string): string | null {
  const encoded = Buffer.from(sessionId, 'utf8').toString('base64url');
  return encoded.length > 0 && encoded.length <= 200 ? `${encoded}.json` : null;
}

function sessionIdOf(fileName: string): string | null {
  if (!fileName.endsWith('.json')) return null;
  try {
    const id = Buffer.from(fileName.slice(0, -5), 'base64url').toString('utf8');
    return rangeFileName(id) === fileName ? id : null;
  } catch {
    return null;
  }
}

/** Bytes per row, computed once per row object. Rows are never mutated after delivery. */
const rowBytes = new WeakMap<HostTranscriptEntry, number>();
function sizeOf(row: HostTranscriptEntry): number {
  let size = rowBytes.get(row);
  if (size === undefined) {
    size = Buffer.byteLength(JSON.stringify(row), 'utf8');
    rowBytes.set(row, size);
  }
  return size;
}

/**
 * Whether opening `dir` has work to do at app start: an outbox entry, a temp
 * file an interrupted write left, or a `client.json` that opening would keep
 * and report. A read only: nothing is claimed or created. A read error says yes.
 */
export function hostStoreHasOutbox(dir: string): boolean {
  const file = path.join(dir, CLIENT_FILE);
  try {
    let names: string[];
    try {
      names = nodeFs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    if (names.some((name) => name.startsWith(`${CLIENT_FILE}${TEMP_MARK}`))) return true;
    if (!names.includes(CLIENT_FILE)) return false;
    const parsed = parseClientFile(nodeFs.readFileSync(file, 'utf8'));
    return !parsed.ok || parsed.file.outbox.length > 0 || parsed.invalidEntries > 0;
  } catch {
    return true;
  }
}

/** What the person typed that a host directory holds. */
export interface HostStoreKept {
  /**
   * Unsent requests, each counted once: those in `client.json` and those a
   * removal set aside. For a file a newer version wrote, those that can be counted.
   */
  keptUnsent: number;
  /** The other files in `recovered/`: copies of damaged or interrupted files. */
  keptRecovered: number;
}

/**
 * `known`: requests already known to be here, by id, and `knownCopy` the file
 * in `recovered/` that holds them, if one does. The rest comes from the
 * listing. A copy set aside that is there and cannot be read now counts as one
 * request: it is not damage, and is not nothing.
 */
function keptIn(fs: FileStoreFs, root: string, known: ReadonlyArray<{ id: string }>, knownCopy?: string): HostStoreKept {
  const ids = new Set(known.map(({ id }) => id));
  let keptRecovered = 0;
  const recovered = path.join(root, 'recovered');
  for (const name of fs.readdirSync(root).includes('recovered') ? fs.readdirSync(recovered) : []) {
    const file = path.join(recovered, name);
    if (file === knownCopy) continue;
    if (!name.endsWith(`.${SET_ASIDE}`)) { keptRecovered += 1; continue; }
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch { ids.add(file); continue; }
    const copy = parseClientFile(text);
    // One a crash cut short holds nothing that is not still in the outbox, or in the copy made after it.
    if (copy.ok) for (const { id } of copy.file.outbox) ids.add(id); else keptRecovered += 1;
  }
  return { keptUnsent: ids.size, keptRecovered };
}

/**
 * Whether `dir` holds anything the person typed or a file a newer version
 * wrote, or cannot be read to tell. A read only, like `hostStoreHasOutbox`.
 */
export function hostStoreHoldsAnything(dir: string): boolean {
  if (hostStoreHasOutbox(dir)) return true;
  try {
    const { keptUnsent, keptRecovered } = keptIn(nodeFs as FileStoreFs, dir, []);
    return keptUnsent + keptRecovered > 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** What setting a directory's requests aside did. */
export interface HostStoreSetAside extends HostStoreKept {
  /** Requests this call took out of the outbox. */
  setAside: number;
  /** Nothing the person typed is in it. A file only a newer version reads counts as something. */
  empty: boolean;
}

/**
 * Take every request of a host that is being removed out of its outbox, so
 * nothing sends it, and keep it in `recovered/`. A `client.json` with no
 * request that can be read stays as it is: one with nothing typed, a damaged
 * one (beside the copy opening it makes), one only a newer version can read.
 * A launch of a version that still lists the host connects for a damaged one,
 * and finds nothing in it to send.
 *
 * Returns only when nothing is left to send. It throws
 * `HostStoreUnverifiedWriteError` when it cannot tell whether that is so; after
 * any other error the outbox is as it was. Nothing is deleted either way.
 */
export function setAsideHostOutbox(dir: string, options: FileHostClientStoreOptions = {}): HostStoreSetAside {
  let opened: ReturnType<typeof openStore>;
  try {
    opened = openStore(dir, options);
  } catch (error) {
    if (!(error instanceof HostStoreNewerFormatError)) throw error;
    return { setAside: 0, empty: false, ...keptInNewer(dir, options, error) };
  }
  return opened.setAside();
}

/** What removing a host directory did. */
export interface HostStoreRemoval extends HostStoreKept {
  /** The directory is gone: nothing the person typed was in it. */
  removedDir: boolean;
  reports: readonly FileStoreReport[];
}

/** For a directory whose `client.json` a newer version wrote. */
function keptInNewer(dir: string, options: FileHostClientStoreOptions, { unsentRequests = 0 }: HostStoreNewerFormatError): HostStoreKept {
  const { keptUnsent, keptRecovered } = keptIn({ ...nodeFs, ...options.fs } as FileStoreFs, path.resolve(dir), []);
  return { keptUnsent: keptUnsent + unsentRequests, keptRecovered };
}

/**
 * Remove a host directory. Opens it first, so it is claimed and the same
 * preservation an open does (interrupted writes, unreadable or invalid files)
 * runs and is reported before anything is deleted. Cached tails always go.
 * The directory goes only when its outbox is empty and `recovered/` holds
 * nothing; otherwise `client.json` and `recovered/` stay. A `client.json` a
 * newer version wrote cannot be read for what was typed, so it always stays.
 */
export function removeHostStore(dir: string, options: FileHostClientStoreOptions = {}): HostStoreRemoval {
  const fs: FileStoreFs = { ...nodeFs, ...options.fs } as FileStoreFs;
  const root = path.resolve(dir);
  try {
    fs.statSync(root);
  } catch (error) {
    // Only a directory that is certainly not there is already removed.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { removedDir: true, keptUnsent: 0, keptRecovered: 0, reports: [] };
    throw error;
  }
  let opened: ReturnType<typeof openStore>;
  try {
    opened = openStore(root, options);
  } catch (error) {
    if (!(error instanceof HostStoreNewerFormatError)) throw error;
    removeCachedTails(root, options);
    return { removedDir: false, ...keptInNewer(root, options, error), reports: [] };
  }
  return opened.removeContents();
}

/** Remove only the cached tails of a directory no store has open. Nothing else in it is read or written. */
export function removeCachedTails(dir: string, options: FileHostClientStoreOptions = {}): void {
  ({ ...nodeFs, ...options.fs } as FileStoreFs).rmSync(path.join(path.resolve(dir), 'ranges'), { recursive: true, force: true });
}

export function createFileHostClientStore(dir: string, options: FileHostClientStoreOptions = {}): FileHostClientStore {
  return openStore(dir, options).store;
}

function openStore(dir: string, options: FileHostClientStoreOptions): { store: FileHostClientStore; setAside(): HostStoreSetAside; removeContents(): HostStoreRemoval } {
  const maxRows = options.maxRows ?? HOST_CACHE_MAX_ROWS;
  const maxBytes = options.maxBytes ?? HOST_CACHE_MAX_BYTES;
  const maxSessions = options.maxSessions ?? HOST_CACHE_MAX_SESSIONS;
  const flushDelayMs = options.flushDelayMs ?? HOST_CACHE_FLUSH_MS;
  const setTimer = options.setTimer ?? ((cb, ms) => { const handle = setTimeout(cb, ms); (handle as { unref?: () => void }).unref?.(); return handle; });
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const now = options.now ?? Date.now;
  const fs: FileStoreFs = { ...nodeFs, ...options.fs } as FileStoreFs;
  const root = path.resolve(dir);
  const clientFile = path.join(root, CLIENT_FILE);
  const rangesDir = path.join(root, 'ranges');
  const recoveredDir = path.join(root, 'recovered');
  const reports: FileStoreReport[] = [];
  const token = randomBytes(8).toString('hex');
  let tempSeq = 0;

  const report = (entry: FileStoreReport) => {
    reports.push(entry);
    try { options.onReport?.({ ...entry }); } catch { /* reporting only */ }
  };

  // ---- claiming the directory in this process ----

  if (openDirs.has(root)) throw new HostStoreLockedError(root, 'open');
  const claim = {};
  openDirs.set(root, claim);
  const release = () => { if (openDirs.get(root) === claim) openDirs.delete(root); };

  // ---- writing files ----

  /** Write all of `data` to `fd` (opened on `file`), fsync, check the length, close; on any failure `file` is removed. */
  function writeFd(fd: number, file: string, data: Buffer): void {
    let open: number | null = fd;
    try {
      let offset = 0;
      let stalls = 0;
      while (offset < data.length) {
        const written = fs.writeSync(open, data, offset, data.length - offset);
        if (typeof written !== 'number' || !Number.isInteger(written) || written < 0 || written > data.length - offset) {
          throw new Error(`Writing ${path.basename(file)} returned ${String(written)}.`);
        }
        if (written === 0) {
          if (++stalls >= 3) throw new Error(`The disk took none of the remaining bytes of ${path.basename(file)}.`);
          continue;
        }
        stalls = 0;
        offset += written;
      }
      fs.fsyncSync(open);
      // A file system that reports bytes it did not keep is caught here, before the rename.
      const size = fs.fstatSync(open).size;
      if (size !== data.length) throw new Error(`${path.basename(file)} holds ${size} of its ${data.length} bytes.`);
      const done = open;
      open = null;
      fs.closeSync(done);
    } catch (error) {
      if (open !== null) { try { fs.closeSync(open); } catch { /* the error below says what happened */ } }
      try { fs.unlinkSync(file); } catch { /* gone already */ }
      throw error;
    }
  }

  function syncDir(target: string): void {
    let fd: number | null = null;
    try {
      fd = fs.openSync(target, 'r');
      fs.fsyncSync(fd);
    } catch {
      // Windows cannot open a directory for this, and some file systems refuse
      // to fsync one. The rename is done and visible either way; only whether
      // it survives a power cut is less certain.
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* nothing to undo */ } }
    }
  }

  /** A complete, fsynced temp file next to `file`, ready to be renamed over it. */
  function writeTemp(file: string, data: Buffer): string {
    const temp = `${file}${TEMP_MARK}${token}-${++tempSeq}`;
    writeFd(fs.openSync(temp, 'wx', 0o600), temp, data);
    return temp;
  }

  /** Replace a cache file with `text`: all of it, or nothing and the old file intact. */
  function writeCacheFile(file: string, text: string): void {
    if (closed) throw new HostStoreClosedError(root);
    const temp = writeTemp(file, Buffer.from(text, 'utf8'));
    try {
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* gone already */ }
      throw error;
    }
    syncDir(path.dirname(file));
  }

  /**
   * Keep `data` (the bytes read from `source`) in `recovered/` under a name
   * nothing has: an exclusive create, on a new name while one is taken. The
   * report, with that name, goes out before any byte is written to it.
   */
  function keepCopy(source: string, data: Buffer, label: string, entry: Omit<FileStoreReport, 'preservedAt'>): string {
    fs.mkdirSync(recoveredDir, { recursive: true, mode: 0o700 });
    syncDir(root);
    const base = `${path.basename(source).slice(0, 120)}.${stamp(now())}.${randomBytes(3).toString('hex')}`;
    for (let attempt = 0; ; attempt++) {
      const target = path.join(recoveredDir, `${base}${attempt > 0 ? `-${attempt}` : ''}.${label}`);
      let fd: number;
      try {
        fd = fs.openSync(target, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt + 1 < RECOVERED_NAME_ATTEMPTS) continue;
        throw error;
      }
      report({ ...entry, preservedAt: target });
      writeFd(fd, target, data);
      syncDir(recoveredDir);
      return target;
    }
  }

  // Cached ranges: memory first, files behind.
  const ranges = new Map<string, CachedRange>();
  /** Last write per cached session, for the session bound. Seeded from file times. */
  const recency = new Map<string, number>();
  const dirty = new Set<string>();
  const removed = new Set<string>();
  let flushTimer: unknown = null;
  let closed = false;
  /** `client.json` as this store last read or wrote it; null when there was none. */
  let lastBytes: Buffer | null = null;
  /** Another writer changed `client.json`; nothing more is written to it. */
  let conflicted = false;
  /** A write ended unverified: memory may not be what is on disk until `ensureVerified` reads it. */
  let unknown = false;
  /** Inside `fn` of an update: a nested update would act on state the outer one is about to replace. */
  let inUpdate = false;

  /**
   * `client.json` as it is now; null only when reading it says ENOENT and the
   * directory listing agrees. Any other failure, or the two disagreeing,
   * throws: absence that cannot be confirmed is a failed read, never "no file".
   */
  function readClientBytes(): Buffer | null {
    try {
      return fs.readFileSync(clientFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (fs.readdirSync(root).includes(CLIENT_FILE)) throw Object.assign(new Error(`${CLIENT_FILE} is listed but reading it said it does not exist.`), { code: 'EIO' });
      return null;
    }
  }

  // ---- open: directory, leftovers, client.json ----

  let state: ClientFile;
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    refuseNewerFormat();
    preserveLeftovers();
    state = readClientFile();
    cleanRangeTemps();
  } catch (error) {
    closed = true;
    release();
    throw error;
  }

  /** Before anything here is kept, replaced or removed. Reading fails as `readClientFile` does. */
  function refuseNewerFormat(): void {
    const raw = readClientBytes()?.toString('utf8');
    const format = raw === undefined ? null : newerFormat(raw);
    if (format !== null) throw new HostStoreNewerFormatError(root, format, countEntries(raw!));
  }

  function preserveLeftovers(): void {
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith(`${CLIENT_FILE}${TEMP_MARK}`)) continue;
      // A write that never reached its rename. Its call never returned, so no
      // one was told it was saved; it may hold what the person typed. Removed
      // only once its copy is written and verified; one that cannot be read
      // stays, and the open fails.
      const file = path.join(root, name);
      const data = fs.readFileSync(file);
      const unsent = countEntries(data.toString('utf8'));
      keepCopy(file, data, 'interrupted', { kind: 'leftoverTemp', file, detail: 'A write was interrupted before it finished.', ...(unsent !== undefined ? { unsentRequests: unsent } : {}) });
      fs.unlinkSync(file);
      syncDir(root);
    }
  }

  function readClientFile(): ClientFile {
    const empty: ClientFile = { format: FORMAT, binding: null, outbox: [], sessions: null };
    let bytes = readClientBytes();
    if (bytes === null) return empty;
    // A file that fails is read once more before anything is decided; the bytes kept are the ones that failed.
    let parsed = parseClientFile(bytes.toString('utf8'));
    if (!parsed.ok) {
      bytes = readClientBytes();
      if (bytes === null) return empty;
      parsed = parseClientFile(bytes.toString('utf8'));
    }
    // The original stays on disk until the first write replaces it.
    lastBytes = bytes;
    if (!parsed.ok) {
      keepCopy(clientFile, bytes, parsed.kind === 'unreadable' ? 'unreadable' : 'invalid', {
        kind: parsed.kind,
        file: clientFile,
        detail: `client.json ${parsed.reason}; starting without it.`,
        ...(parsed.unsent !== undefined ? { unsentRequests: parsed.unsent } : {}),
      });
      return empty;
    }
    if (parsed.invalidEntries > 0) {
      keepCopy(clientFile, bytes, 'invalid', {
        kind: 'invalidEntries',
        file: clientFile,
        detail: `${parsed.invalidEntries} outbox entries could not be read and are not used.`,
        unsentRequests: parsed.invalidEntries,
      });
    }
    return parsed.file;
  }

  // ---- ranges ----

  function cleanRangeTemps(): void {
    if (!fs.existsSync(rangesDir)) return;
    for (const name of fs.readdirSync(rangesDir)) {
      const file = path.join(rangesDir, name);
      // Cache only: an interrupted range write is pulled from the host again.
      if (name.includes(TEMP_MARK)) { try { fs.unlinkSync(file); } catch { /* gone */ } continue; }
      const id = sessionIdOf(name);
      if (id === null) continue;
      try { recency.set(id, fs.statSync(file).mtimeMs); } catch { /* gone */ }
    }
  }

  function loadRange(sessionId: string): CachedRange | null {
    if (removed.has(sessionId)) return null;
    const name = rangeFileName(sessionId);
    if (!name) return null;
    const file = path.join(rangesDir, name);
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (!validRange(parsed) || parsed.sessionId !== sessionId) throw new Error('not a range for this session');
      const { sessionId: _id, ...range } = parsed;
      ranges.set(sessionId, range);
      return range;
    } catch (error) {
      report({ kind: 'rangeUnreadable', file, detail: `A cached transcript could not be read (${(error as Error).message}); it is pulled from the host again.` });
      return null;
    }
  }

  function trim(range: CachedRange): CachedRange {
    let rows = range.rows;
    if (rows.length > maxRows) rows = rows.slice(rows.length - maxRows);
    let bytes = 0;
    let keepFrom = rows.length;
    for (let i = rows.length - 1; i >= 0; i--) {
      const size = sizeOf(rows[i]);
      // The newest row is always kept, whatever its size.
      if (i < rows.length - 1 && bytes + size > maxBytes) break;
      bytes += size;
      keepFrom = i;
    }
    if (keepFrom > 0) rows = rows.slice(keepFrom);
    if (rows === range.rows) return { ...range, rows: rows.slice() };
    return { ...range, rows, tailSeq: rows[0]?.seq ?? range.tailSeq };
  }

  function scheduleFlush(): void {
    if (flushTimer !== null || closed) return;
    flushTimer = setTimer(() => { flushTimer = null; flushRanges(); }, flushDelayMs);
  }

  function flushRanges(): void {
    if (dirty.size === 0 && removed.size === 0) return;
    try {
      fs.mkdirSync(rangesDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      // Everything stays dirty in memory for the next flush.
      report({ kind: 'rangeWriteFailed', file: rangesDir, detail: (error as Error).message });
      return;
    }
    for (const sessionId of [...removed]) {
      const name = rangeFileName(sessionId);
      if (name) { try { fs.unlinkSync(path.join(rangesDir, name)); } catch { /* never written */ } }
      removed.delete(sessionId);
    }
    for (const sessionId of [...dirty]) {
      const range = ranges.get(sessionId);
      const name = rangeFileName(sessionId);
      dirty.delete(sessionId);
      if (!range || !name) continue;
      const file = path.join(rangesDir, name);
      try {
        writeCacheFile(file, JSON.stringify({ sessionId, ...range }));
      } catch (error) {
        // Kept in memory and tried again with the next write.
        dirty.add(sessionId);
        report({ kind: 'rangeWriteFailed', file, detail: (error as Error).message });
      }
    }
  }

  function evictBeyondBound(keep: string): void {
    if (recency.size <= maxSessions) return;
    const oldest = [...recency.entries()].filter(([id]) => id !== keep).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
    while (recency.size > maxSessions && oldest.length > 0) {
      const [id] = oldest.shift()!;
      recency.delete(id);
      ranges.delete(id);
      dirty.delete(id);
      removed.add(id);
    }
  }

  // ---- client.json: all or nothing ----

  /**
   * Whether memory may be used as `client.json`, and the one place that says
   * so. Throws when the store is closed or has seen another writer. After an
   * unverified write it reads the file and, if it parses whole, adopts it
   * (true: it read the file just now); while it cannot, it throws
   * `HostStoreUnverifiedWriteError` and stays unknown. Otherwise memory is
   * the verified cache (false).
   */
  function ensureVerified(): boolean {
    if (closed) throw new HostStoreClosedError(root);
    if (conflicted) throw new HostStoreLockedError(root, 'externalWriter');
    if (!unknown) return false;
    let bytes: Buffer | null;
    try {
      bytes = readClientBytes();
    } catch (error) {
      throw new HostStoreUnverifiedWriteError(clientFile, error);
    }
    let adopted: ClientFile = { format: FORMAT, binding: null, outbox: [], sessions: null };
    if (bytes !== null) {
      const parsed = parseClientFile(bytes.toString('utf8'));
      // A file this store cannot use whole is not adopted; the next open keeps it.
      if (!parsed.ok || parsed.invalidEntries > 0) {
        throw new HostStoreUnverifiedWriteError(clientFile, new Error(parsed.ok ? `${parsed.invalidEntries} outbox entries cannot be read` : `it ${parsed.reason}`));
      }
      adopted = parsed.file;
    }
    state = adopted;
    lastBytes = bytes;
    unknown = false;
    return true;
  }

  /**
   * The one write of `client.json`: verify, decide on a copy of the verified
   * state, write. `fn` decides with no side effects and returns the next state
   * (or none) and a result. Nothing is written when `fn` returns no next
   * state; the check for another writer runs before `fn` either way, so no
   * decision is made on state another writer replaced.
   */
  function commitFile<R>(fn: (current: FileHostClientState) => { next?: FileHostClientState; result: R }): R {
    if (inUpdate) throw new Error('Host store update cannot be re-entered.');
    const readNow = ensureVerified();
    if (!readNow) {
      // A read error here throws as it is: nothing was written, and it is not another writer.
      if (!sameBytes(readClientBytes(), lastBytes)) {
        conflicted = true;
        report({ kind: 'externalWriter', file: clientFile, detail: 'client.json changed on disk outside this store; this store writes nothing more to it.' });
        throw new HostStoreLockedError(root, 'externalWriter');
      }
    }
    let decision: { next?: FileHostClientState; result: R };
    inUpdate = true;
    try {
      decision = fn(clone({ binding: state.binding, outbox: state.outbox, sessions: state.sessions }));
    } finally {
      inUpdate = false;
    }
    if (decision.next === undefined) return decision.result;
    const ids = new Set<string>();
    for (const entry of decision.next.outbox) {
      if (ids.has(entry.id)) throw new Error(`An update would put two outbox entries under ${entry.id}.`);
      ids.add(entry.id);
    }
    const next: ClientFile = { format: FORMAT, binding: clone(decision.next.binding), outbox: clone(decision.next.outbox), sessions: clone(decision.next.sessions) };
    const bytes = Buffer.from(JSON.stringify(next), 'utf8');
    // A failure up to here touched nothing but the temp: disk and memory are as they were.
    const temp = writeTemp(clientFile, bytes);
    try {
      fs.renameSync(temp, clientFile);
    } catch (error) {
      // A rename that did not take effect leaves the temp where it was.
      let tempThere: boolean | null;
      try {
        fs.statSync(temp);
        tempThere = true;
      } catch (statError) {
        tempThere = (statError as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
      }
      if (tempThere === true) {
        try { fs.unlinkSync(temp); } catch { /* gone already */ }
        throw error;
      }
      // It moved, or that cannot be told: only the new bytes in client.json say it landed.
      let landed = false;
      if (tempThere === false) {
        try { landed = sameBytes(readClientBytes(), bytes); } catch { /* unverified below */ }
      }
      if (!landed) {
        // Any temp stays for the next open to keep.
        unknown = true;
        throw new HostStoreUnverifiedWriteError(clientFile, error);
      }
    }
    syncDir(root);
    lastBytes = bytes;
    state = next;
    return decision.result;
  }

  function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
  const copyRange = (range: CachedRange): CachedRange => ({ ...range, rows: range.rows.slice(), ...(range.anchor ? { anchor: { ...range.anchor } } : {}) });

  function stopFlushing(): void {
    if (flushTimer !== null) { clearTimer(flushTimer); flushTimer = null; }
  }

  const store: FileHostClientStore = {
    dir: root,
    reports,
    read() {
      ensureVerified();
      return clone({ binding: state.binding, outbox: state.outbox });
    },
    readFile() {
      ensureVerified();
      return clone({ binding: state.binding, outbox: state.outbox, sessions: state.sessions });
    },
    update<R>(fn: (state: HostClientState) => HostClientUpdate<R>): R {
      return commitFile((current) => {
        const decision = fn({ binding: current.binding, outbox: current.outbox });
        if (decision.next === undefined) return { result: decision.result };
        return { next: { binding: decision.next.binding, outbox: decision.next.outbox, sessions: current.sessions }, result: decision.result };
      });
    },
    getRange(sessionId) {
      const range = ranges.get(sessionId) ?? loadRange(sessionId);
      return range ? copyRange(range) : null;
    },
    setRange(sessionId, range) {
      if (closed) throw new HostStoreClosedError(root);
      ranges.set(sessionId, trim(range));
      removed.delete(sessionId);
      recency.set(sessionId, now());
      dirty.add(sessionId);
      evictBeyondBound(sessionId);
      scheduleFlush();
    },
    setSessionList(list) { commitFile((now) => ({ next: { ...now, sessions: clone(list) }, result: undefined })); },
    cachedSessionIds: () => [...recency.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id),
    flush() {
      stopFlushing();
      flushRanges();
    },
    close() {
      if (closed) return;
      stopFlushing();
      try { flushRanges(); } finally {
        closed = true;
        release();
      }
    },
  };

  function setAside(): HostStoreSetAside {
    try {
      const done = { setAside: 0, keptUnsent: 0, keptRecovered: 0 };
      for (let attempt = 1; ; attempt++) {
        try {
          // After a write whose outcome was not known, this reads the file again.
          const { outbox } = store.read();
          if (outbox.length > 0) {
            const bytes = lastBytes!;
            const copy = keepCopy(clientFile, bytes, SET_ASIDE, { kind: 'setAside', file: clientFile, detail: 'The host was being removed; its requests were taken out of the outbox.', unsentRequests: outbox.length });
            if (!sameBytes(fs.readFileSync(copy), bytes)) throw new Error('The copy of the saved requests does not read back as written.');
            // Before the write, so that nothing after it can fail.
            Object.assign(done, { setAside: outbox.length }, keptIn(fs, root, outbox, copy));
            store.update(({ binding }) => ({ next: { binding, outbox: [] }, result: undefined }));
          } else if (attempt === 1) Object.assign(done, keptIn(fs, root, outbox));
          break;
        } catch (error) {
          if (!(error instanceof HostStoreUnverifiedWriteError) || attempt >= SET_ASIDE_ATTEMPTS) throw error;
        }
      }
      // An uncertain write can leave its temp file, with an empty outbox. Kept too, so that a launch does not take it for work.
      try { preserveLeftovers(); } catch { /* there is nothing to send in it */ }
      return { ...done, empty: done.keptUnsent === 0 && done.keptRecovered === 0 };
    } finally {
      closed = true;
      release();
    }
  }

  function removeContents(): HostStoreRemoval {
    try {
      // Cache: the host holds these.
      stopFlushing();
      ranges.clear();
      dirty.clear();
      removed.clear();
      recency.clear();
      fs.rmSync(rangesDir, { recursive: true, force: true });
      // What is here comes from the listing: an existence check that hides an
      // access failure as "not there" must not let `recovered/` be deleted.
      const names = fs.readdirSync(root);
      const { keptUnsent, keptRecovered } = keptIn(fs, root, state.outbox);
      const interrupted = names.some((name) => name.includes(TEMP_MARK));
      if (keptUnsent > 0 || keptRecovered > 0 || interrupted) return { removedDir: false, keptUnsent, keptRecovered, reports };
      // Nothing the person typed is here.
      if (names.includes(CLIENT_FILE)) fs.unlinkSync(clientFile);
      fs.rmSync(recoveredDir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
      return { removedDir: true, keptUnsent: 0, keptRecovered: 0, reports };
    } finally {
      // Whatever is left stays for a later removal or open.
      closed = true;
      release();
    }
  }

  return { store, setAside, removeContents };
}
