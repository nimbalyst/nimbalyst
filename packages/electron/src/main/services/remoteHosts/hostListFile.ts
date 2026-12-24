/**
 * The host list on disk (`remote-hosts-v2.json` in the app's data folder),
 * and the reading of an earlier version's list, which it never writes (see
 * `hostListMigration.ts` for what is decided, and why). No Electron import.
 *
 * - Opened once, on first use, then held in memory. A read that fails is
 *   tried again before it counts.
 * - A write goes to a temp file, is fsynced, renamed over, and read back; up
 *   to `ATTEMPTS` times. It throws, with the list in memory as it was, when it
 *   never holds, and says so when the file may have it all the same
 *   (`HostListUnverifiedWriteError`). Then a copy is written beside it, for a launch that finds the
 *   list damaged or gone. A copy that cannot be brought up to date is moved
 *   aside, so it cannot speak for the list later; when that fails too, it is
 *   said (`copyNotSaved`), and the next save or launch tries again. A copy
 *   used in the list's place is said as well (`copyUsed`), unless the damaged
 *   list still shows that it was saved no later.
 * - Records taken in from the old list are checked in what was written. When
 *   that fails, the file just written is kept under a dated name, what was
 *   there before is put back, and this launch uses the same hosts from memory
 *   (`notSaved`); a later change, or the next launch, writes the list again.
 * - "Could not be read" and "was read and is no list" are different. A file
 *   that could not be read is never replaced or moved. Before a change is
 *   saved over anything that was not a good list, the files are read again,
 *   and the change is made to a good one if there is one now. A file that is
 *   no list stays in place until a change has to write: then its bytes are
 *   first kept under a dated name, and the new list is renamed over it, so
 *   there is no moment without a file.
 * - A list a newer version wrote is never touched, nor used: every change
 *   throws.
 * - Nothing here touches a host's store directory. Their names are read, as
 *   one of the checks.
 */

import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { HOST_LIST_NEWER, HOST_LIST_UNREAD, type HostListProblem } from '../../../shared/remoteHostSentences';
import { validRecords, withHost, asHostRecord, HostListUnverifiedWriteError, type HostListStore, type HostRecord } from './hostList';
import { checkTakenIn, emptyHostList, hostsIn, listAfterLoss, notTakenIn, parseHostList, planHostList, rebaseChange, type HostListFile, type HostListRead, type PreviousListRead } from './hostListMigration';
import { isDeepStrictEqual } from 'node:util';

export const HOST_LIST_NAME = 'remote-hosts-v2.json';
export const HOST_LIST_BACKUP_NAME = 'remote-hosts-v2.backup.json';
/** The list of versions before a host could have several folders. Read only. */
export const PREVIOUS_HOST_LIST_NAME = 'remote-hosts.json';

const ATTEMPTS = 3;

type Fs = Pick<typeof nodeFs, 'readFileSync' | 'readdirSync' | 'openSync' | 'writeFileSync' | 'fsyncSync' | 'closeSync' | 'renameSync' | 'rmSync'>;

/** What happened to the list, for the log and the app's own statistics: counts and names of cases, never a host. */
export type HostListReport = (event: 'migration-starting' | 'migration-ended' | 'opened' | 'set-aside' | 'backup-failed' | 'write-retried', data: Record<string, string | number | boolean>) => void;

export interface HostListFileOptions {
  /** The app's data folder. */
  dir: string;
  report: HostListReport;
  /** After a save that changed what `problem()` says. */
  problemChanged?: (problem: HostListProblem | null) => void;
  now?: () => number;
  /** Tests: fail a call. */
  fs?: Partial<Fs>;
}

/** Whether any host was ever added, by this version or an earlier one. Creates nothing. */
export function hostListFileExists(dir: string): boolean {
  return [HOST_LIST_NAME, HOST_LIST_BACKUP_NAME, PREVIOUS_HOST_LIST_NAME].some((name) => nodeFs.existsSync(path.join(dir, name)));
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** Members of the file this version writes. An empty list with any other is not simply empty. */
const KNOWN_MEMBERS = new Set(['format', 'saves', 'takenIn', 'removalsUnknownBefore', 'hosts']);

/** A list as read, with its bytes. */
type Seen = HostListRead & { bytes?: Buffer };

export function createHostListFile({ dir, report, problemChanged, now = Date.now, fs: overrides }: HostListFileOptions): HostListStore {
  const fs: Fs = { ...nodeFs, ...overrides };
  const file = path.join(dir, HOST_LIST_NAME);
  const backup = path.join(dir, HOST_LIST_BACKUP_NAME);
  const previousFile = path.join(dir, PREVIOUS_HOST_LIST_NAME);

  /** The old file's text; null when it is not there. Throws what the last try failed with. */
  function textOf(target: string): string | null {
    for (let attempt = 1; ; attempt++) {
      try { return fs.readFileSync(target, 'utf8'); } catch (error) {
        if (codeOf(error) === 'ENOENT') return null;
        if (attempt >= ATTEMPTS) throw error;
      }
    }
  }

  function readList(target: string): Seen {
    let read: Seen = { kind: 'unread' };
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let bytes: Buffer;
      try { bytes = fs.readFileSync(target) as Buffer; } catch (error) {
        if (codeOf(error) === 'ENOENT') return { kind: 'absent' };
        read = { kind: 'unread' };
        continue;
      }
      read = { ...parseHostList(bytes.toString('utf8')), bytes };
      if (read.kind !== 'invalid') return read;
    }
    return read;
  }

  function readPrevious(): PreviousListRead {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const text = textOf(previousFile);
        if (text === null) return { kind: 'absent' };
        const value = JSON.parse(text) as { hosts?: unknown } | null;
        if (!value || typeof value !== 'object') continue;
        return { kind: 'records', records: validRecords(value.hosts), namedIds: [...text.matchAll(/"routeId"\s*:\s*"([^"]+)"/g)].map((match) => match[1]) };
      } catch { /* tried again */ }
    }
    return { kind: 'unreadable' };
  }

  /** The hosts that have saved requests on disk, by directory name; null when the directories could not be listed. Opens none of them. */
  function storeIds(): string[] | null {
    const root = path.join(dir, 'remote-hosts');
    const names = (target: string): string[] => {
      for (let attempt = 1; ; attempt++) {
        try { return fs.readdirSync(target); } catch (error) {
          // Not there, or a file: it holds no store.
          if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR') return [];
          if (attempt >= ATTEMPTS) throw error;
        }
      }
    };
    try {
      return names(root).filter((id) => names(path.join(root, id)).some((name) => names(path.join(root, id, name)).includes('client.json')));
    } catch {
      return null;
    }
  }

  /** Set when a write failed after its rename: what the file holds then is not known. */
  let uncertain = false;

  function writeOnce(target: string, bytes: Buffer): void {
    const temp = `${target}.tmp`;
    const fd = fs.openSync(temp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
    if (target === file) uncertain = true;
    try {
      const folder = fs.openSync(dir, 'r');
      try { fs.fsyncSync(folder); } finally { fs.closeSync(folder); }
    } catch { /* not every platform opens a directory; the rename is visible either way */ }
    if (!bytes.equals(fs.readFileSync(target) as Buffer)) throw new Error(`${path.basename(target)} does not read back as written.`);
    if (target === file) uncertain = false;
  }

  function write(target: string, bytes: Buffer): void {
    for (let attempt = 1; ; attempt++) {
      try { writeOnce(target, bytes); return; } catch (error) {
        report('write-retried', { attempt, error: codeOf(error) ?? 'other' });
        if (attempt < ATTEMPTS) continue;
        try { fs.rmSync(`${target}.tmp`, { force: true }); } catch { /* replaced by the next write */ }
        throw target === file && uncertain ? new HostListUnverifiedWriteError(error) : error;
      }
    }
  }

  const datedName = (target: string) => `${target}.set-aside-${new Date(now()).toISOString().replace(/[:.]/g, '-')}`;

  /** The bytes last kept of each file, so a save tried again keeps them once. */
  const keptBytes = new Map<string, Buffer>();
  /** Keeps a file's bytes under a dated name. The file itself stays. */
  function keep(target: string, bytes: Buffer, why: 'check' | 'invalid'): void {
    if (keptBytes.get(target)?.equals(bytes)) return;
    report('set-aside', { why, copy: target === backup });
    write(datedName(target), bytes);
    keptBytes.set(target, bytes);
  }

  interface Open {
    list: HostListFile;
    problem: HostListProblem | null;
    current: Seen;
    copy: Seen;
    /** The old list names a host with saved requests that is not in this one. */
    incomplete: boolean;
  }
  let opened: Open | null = null;

  const bytesOf = ({ format, saves, ...rest }: HostListFile) => Buffer.from(`${JSON.stringify({ format, ...(saves !== undefined ? { saves } : {}), ...rest }, null, '\t')}\n`);

  /** Not to be replaced: a list is there, or may be, that this launch has not read. */
  const blocked = ({ current, copy }: Pick<Open, 'current' | 'copy'>) => current.kind === 'unread' || (current.kind !== 'list' && copy.kind === 'unread');

  /** Writes the list, over a current file that is a list, is none, or is not there. Throws with `opened` as it was. */
  function save(list: HostListFile, current: Seen): HostListFile {
    const next = { ...list, saves: (typeof list.saves === 'number' ? list.saves : 0) + 1 };
    if (current.kind === 'invalid') keep(file, current.bytes!, 'invalid');
    write(file, bytesOf(next));
    return next;
  }

  /** Brings the copy up to a list that is in place, and says when an older one stays. */
  function saveCopy(list: HostListFile): HostListProblem | null {
    const there = readList(backup);
    if (there.kind === 'newer') return null;
    try {
      if (there.kind === 'unread') throw new Error('The copy could not be read.');
      if (there.kind === 'invalid') keep(backup, there.bytes!, 'invalid');
      write(backup, bytesOf(list));
      return null;
    } catch (error) {
      report('backup-failed', { error: codeOf(error) ?? 'other' });
    }
    if (there.kind === 'absent' || there.kind === 'invalid') return null;
    if (there.kind === 'list') {
      try {
        report('set-aside', { why: 'older', copy: true });
        fs.renameSync(backup, datedName(backup));
        return null;
      } catch { /* said below */ }
    }
    return 'copyNotSaved';
  }

  /** Whether a copy used in place of a damaged list may be older than it was. */
  function mayBeOlder(current: Seen, copy: HostListFile): boolean {
    const saves = /^\s*\{\s*"format":\s*\d+,\s*"saves":\s*(\d+)/.exec(current.bytes?.toString('utf8') ?? '');
    return !saves || copy.saves === undefined || Number(saves[1]) > copy.saves;
  }

  function evaluate(): Open {
    const current = readList(file);
    const previous = readPrevious();
    const copy = readList(backup);
    const plan = planHostList({ current, backup: copy, previous });
    const stores = previous.kind === 'records' ? storeIds() : [];
    const next: Open = { list: emptyHostList(), problem: null, current, copy, incomplete: false };
    const fromCopy = (list: HostListFile) => (current.kind !== 'list' && copy.kind === 'list' && mayBeOlder(current, list) ? 'copyUsed' as const : null);
    switch (plan.do) {
      case 'refuse': next.problem = 'newer'; break;
      case 'none':
        if (current.kind !== 'absent' || copy.kind !== 'absent') next.list = listAfterLoss(previous, now());
        next.problem = plan.unreadable ? 'unreadable' : null;
        break;
      case 'use':
        next.list = plan.file;
        next.problem = fromCopy(plan.file);
        // A copy an earlier save did not reach.
        if (current.kind === 'list' && (copy.kind === 'absent' || (copy.kind === 'list' && !isDeepStrictEqual(copy.file, current.file)))) next.problem = saveCopy(current.file);
        break;
      case 'takeIn': {
        next.list = plan.file;
        report('migration-starting', { records: plan.records.length, hosts: plan.file.hosts.length, stores: stores?.length ?? -1, storesWithoutHost: stores?.filter((id) => previous.kind === 'records' && !previous.namedIds.includes(id)).length ?? -1 });
        let failed: string | null = null;
        try {
          if (blocked(next)) throw new Error('A list that is there could not be read.');
          const saved = save(plan.file, current);
          failed = checkTakenIn(readList(file), plan, previous, stores);
          if (failed) {
            keep(file, bytesOf(saved), 'check');
            if (current.kind === 'list' || current.kind === 'invalid') write(file, current.bytes!); else fs.rmSync(file, { force: true });
          } else {
            next.list = saved;
            next.current = { kind: 'list', file: saved };
            next.problem = saveCopy(saved);
          }
        } catch (error) {
          failed ??= `the new list could not be written (${codeOf(error) ?? 'other'})`;
        }
        if (failed) next.problem = fromCopy(plan.file) ?? 'notSaved';
        report('migration-ended', { ok: !failed, ...(failed ? { reason: failed } : {}) });
      }
    }
    if (plan.do !== 'refuse') next.incomplete = notTakenIn(next.list, previous, stores).length > 0;
    if (next.incomplete) next.problem ??= 'notTakenIn';
    const shown = hostsIn(next.list).length;
    report('opened', {
      plan: plan.do === 'use' ? plan.from : plan.do, problem: next.problem ?? 'none', hosts: shown, unreadHosts: next.list.hosts.length - shown,
      previousFile: previous.kind, newFile: current.kind,
    });
    return next;
  }

  const open = (): Open => (opened ??= evaluate());

  /** `hosts`: the list's own, and those held here when the change was asked for. */
  function change(hosts: (hosts: readonly unknown[], held: readonly unknown[]) => unknown[], removed?: string): void {
    const held = open();
    if (held.problem === 'newer') throw new Error(HOST_LIST_NEWER);
    let current = held;
    // What is on disk was not a good list, or is not known: it is read again before it is replaced.
    if (uncertain || (held.current.kind !== 'list' && (held.current.kind !== 'absent' || held.copy.kind !== 'absent'))) {
      current = evaluate();
      if (blocked(current)) throw new Error(HOST_LIST_UNREAD);
      uncertain = false;
      if (current.problem === 'newer') { settle(current); throw new Error(HOST_LIST_NEWER); }
    }
    const takenIn = removed === undefined || current.list.takenIn.includes(removed) ? current.list.takenIn : [...current.list.takenIn, removed];
    const list = save({ ...current.list, takenIn, hosts: hosts(current.list.hosts, held.list.hosts) }, current.current);
    settle({ list, current: { kind: 'list', file: list }, copy: current.copy, incomplete: current.incomplete, problem: saveCopy(list) ?? (current.incomplete ? 'notTakenIn' : null) });
  }

  function settle(next: Open): void {
    const before = opened?.problem ?? null;
    opened = next;
    if (next.problem !== before) problemChanged?.(next.problem);
  }

  const byKey = (hosts: readonly unknown[], hostKey: string) => hosts.find((host) => asHostRecord(host)?.hostKey === hostKey);

  return {
    list: () => structuredClone(hostsIn(open().list)),
    put(host) {
      change((hosts, held) => {
        const [was, found] = [byKey(held, host.hostKey), byKey(hosts, host.hostKey)];
        // The list that could be read after all does not have it any more.
        if (was && !found && hosts !== held) throw new Error('That remote host had already been removed.');
        return withHost(hosts, structuredClone(was && found && was !== found ? rebaseChange(was, host, found) as HostRecord : host));
      });
    },
    remove(hostKey) { change((hosts) => hosts.filter((existing) => asHostRecord(existing)?.hostKey !== hostKey), hostKey); },
    problem: () => open().problem,
    removeFile() {
      const { list, problem } = open();
      if (problem || list.hosts.length > 0 || Object.keys(list).some((member) => !KNOWN_MEMBERS.has(member))) return;
      // While the old file is there, the empty list is what says its hosts were removed.
      if (readPrevious().kind !== 'absent') return;
      // The copy first: alone, it would be read as the list.
      for (const target of [backup, file]) fs.rmSync(target, { force: true });
      opened = null;
    },
  };
}
