/**
 * What a launch does with the host lists it finds. Pure: facts in, a plan
 * out; `hostListFile.ts` carries it out.
 *
 * The list is `remote-hosts-v2.json`. Earlier versions kept one record per
 * SSH alias and folder in `remote-hosts.json`; that file is read and never
 * written, moved or deleted, so going back to such a version finds the hosts
 * it had. Each of its records becomes one host with one folder and the same
 * key. Two records for one machine stay two hosts.
 *
 * A record is taken in once: `takenIn` names every one that was, so a host
 * removed here does not return from the old file, and one an earlier version
 * added since (after going back to it) is taken in by the next launch here.
 * Where that record was lost with the list and its copy, `removalsUnknownBefore`
 * is the boundary instead: old records made before it stay out.
 */

import { isDeepStrictEqual } from 'node:util';
import { asHostRecord, foldersOf, hostOfRecord, sshOf, type HostRecord, type RemoteHostRecord } from './hostList';

export const HOST_LIST_FORMAT = 2;

export interface HostListFile {
  format: typeof HOST_LIST_FORMAT;
  /** Goes up by one with every save, so that of a list and its copy the older can be told. */
  saves?: number;
  /** The old file's records that were turned into hosts, whether or not those are still listed. */
  takenIn: string[];
  /** When a list was begun because the one before could not be read: which hosts had been removed by then is not known. */
  removalsUnknownBefore?: number;
  /** As read: entries this version cannot show stay in the file. */
  hosts: unknown[];
}

export type HostListRead =
  | { kind: 'absent' }
  /** Reading it failed on every try. What it holds is not known: it may be a good list. */
  | { kind: 'unread' }
  /** It was read, and is not a host list, on every try. */
  | { kind: 'invalid' }
  | { kind: 'newer'; format: number }
  | { kind: 'list'; file: HostListFile };

export type PreviousListRead =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  /** `namedIds`: every record id the file's text names, those of records that cannot be read included. */
  | { kind: 'records'; records: RemoteHostRecord[]; namedIds: string[] };

export interface HostListFacts {
  current: HostListRead;
  /** The copy written after each change of the list. */
  backup: HostListRead;
  previous: PreviousListRead;
}

export type HostListPlan =
  /** Written by a newer version: nothing is read from it, and nothing is written. */
  | { do: 'refuse'; format: number }
  | { do: 'use'; file: HostListFile; from: 'current' | 'backup' }
  /** Write `file`, check it, use it. */
  | { do: 'takeIn'; file: HostListFile; records: RemoteHostRecord[] }
  /** No host is known. `unreadable`: because a list that is there cannot be read. */
  | { do: 'none'; unreadable: boolean };

export function emptyHostList(): HostListFile {
  return { format: HOST_LIST_FORMAT, takenIn: [], hosts: [] };
}

/** A list file's text. */
export function parseHostList(text: string): HostListRead {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { kind: 'invalid' }; }
  if (!value || typeof value !== 'object') return { kind: 'invalid' };
  const { format, takenIn, hosts } = value as Record<string, unknown>;
  if (typeof format === 'number' && Number.isInteger(format) && format > HOST_LIST_FORMAT) return { kind: 'newer', format };
  if (format !== HOST_LIST_FORMAT || !Array.isArray(hosts)) return { kind: 'invalid' };
  if (!Array.isArray(takenIn) || !takenIn.every((id) => typeof id === 'string')) return { kind: 'invalid' };
  return { kind: 'list', file: value as HostListFile };
}

export function hostsIn(file: HostListFile): HostRecord[] {
  return file.hosts.map(asHostRecord).filter((host): host is HostRecord => host !== null);
}

export function planHostList({ current, backup, previous }: HostListFacts): HostListPlan {
  if (current.kind === 'newer') return { do: 'refuse', format: current.format };
  // The copy speaks only when the list itself does not.
  if (current.kind !== 'list' && backup.kind === 'newer') return { do: 'refuse', format: backup.format };
  const from = current.kind === 'list' ? 'current' : 'backup';
  const base = current.kind === 'list' ? current.file : backup.kind === 'list' ? backup.file : null;
  // Neither the list nor its copy can be read. The old file is not used in its place: it still names hosts removed
  // since, and a removed host's kept prompts would be sent.
  if (!base && (current.kind !== 'absent' || backup.kind !== 'absent')) return { do: 'none', unreadable: true };
  const known = new Set([...(base?.takenIn ?? []), ...(base ? hostsIn(base).map((host) => host.hostKey) : [])]);
  const records = previous.kind === 'records' ? previous.records.filter((record, i, all) => !known.has(record.routeId) && !(record.createdAt <= (base?.removalsUnknownBefore ?? -Infinity)) && all.findIndex((r) => r.routeId === record.routeId) === i) : [];
  if (records.length > 0) {
    const start = base ?? emptyHostList();
    return { do: 'takeIn', records, file: { ...start, takenIn: [...start.takenIn, ...records.map((r) => r.routeId)], hosts: [...start.hosts, ...records.map(hostOfRecord)] } };
  }
  return base ? { do: 'use', file: base, from } : { do: 'none', unreadable: previous.kind === 'unreadable' };
}

/**
 * The list a change starts when neither the old list nor its copy says
 * anything: no host of the earlier version's returns by itself, whether its
 * file can be read now or only later.
 */
export function listAfterLoss(previous: PreviousListRead, at: number): HostListFile {
  return { ...emptyHostList(), takenIn: previous.kind === 'records' ? [...new Set(previous.namedIds)] : [], removalsUnknownBefore: at };
}

/**
 * The signal from outside the lists: the hosts an earlier version's list
 * names, and that hold saved requests on disk (`storeIds`; null when those
 * directories could not be listed, which counts as holding some), but that
 * the list here neither shows nor has ever taken in. A directory neither file
 * names was left on purpose by a removal.
 */
export function notTakenIn(list: HostListFile, previous: PreviousListRead, storeIds: readonly string[] | null): string[] {
  if (previous.kind !== 'records') return [];
  const known = new Set([...list.takenIn, ...hostsIn(list).map((host) => host.hostKey)]);
  const past = new Set(previous.records.filter((record) => record.createdAt <= (list.removalsUnknownBefore ?? -Infinity)).map((record) => record.routeId));
  return [...new Set(previous.namedIds)].filter((id) => !known.has(id) && !past.has(id) && (storeIds === null || storeIds.includes(id)));
}

/**
 * Whether a list just written and read back holds what was taken in; the
 * reason when it does not. Two signals: the old records, field by field, and
 * the saved requests on disk (`notTakenIn`).
 */
export function checkTakenIn(readBack: HostListRead, plan: Extract<HostListPlan, { do: 'takeIn' }>, previous: PreviousListRead, storeIds: readonly string[] | null): string | null {
  if (readBack.kind !== 'list') return 'the new list does not read back';
  const hosts = new Map(hostsIn(readBack.file).map((host) => [host.hostKey, host]));
  for (const record of plan.records) {
    const host = hosts.get(record.routeId);
    const folder = host && foldersOf(host)[0];
    if (!host || !folder || sshOf(host)?.alias !== record.sshAlias || folder.path !== record.remoteFolder || folder.projectId !== record.projectId) return 'a host is missing from the new list or differs';
  }
  if (storeIds === null) return 'the folders of saved requests could not be listed';
  return notTakenIn(readBack.file, previous, storeIds).length > 0 ? 'a host with saved requests is missing from the new list' : null;
}

const isPlain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const folderKey = (value: unknown) => (isPlain(value) && typeof value.folderId === 'string' ? value.folderId : null);

/**
 * A change made to a host as it was held (`held` to `wanted`), made to the
 * host as the list turns out to have it (`found`): members and folders the
 * change did not touch are the list's.
 */
export function rebaseChange(held: unknown, wanted: unknown, found: unknown): unknown {
  if (isDeepStrictEqual(held, wanted)) return found;
  if (isDeepStrictEqual(held, found)) return wanted;
  if (isPlain(held) && isPlain(wanted) && isPlain(found)) {
    const next: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(found), ...Object.keys(wanted)])) {
      const value = rebaseChange(held[key], wanted[key], found[key]);
      if (value !== undefined) next[key] = value;
    }
    return next;
  }
  if (Array.isArray(held) && Array.isArray(wanted) && Array.isArray(found) && [...held, ...wanted, ...found].some((item) => folderKey(item) !== null)) {
    const by = (list: unknown[], key: string | null) => (key === null ? undefined : list.find((item) => folderKey(item) === key));
    return [
      ...found.filter((item) => !by(held, folderKey(item)) || by(wanted, folderKey(item))).map((item) => (by(held, folderKey(item)) ? rebaseChange(by(held, folderKey(item)), by(wanted, folderKey(item)), item) : item)),
      ...wanted.filter((item) => folderKey(item) !== null && !by(held, folderKey(item)) && !by(found, folderKey(item))),
    ];
  }
  return wanted;
}
