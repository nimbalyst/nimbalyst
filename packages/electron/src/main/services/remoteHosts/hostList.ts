/**
 * The person's list of remote hosts: one record per route (an SSH alias and
 * a folder on that machine). No Electron import, so `HostConnections` and its
 * tests use it as is; the settings-file version is in `hostListSettings.ts`.
 *
 * Stored per route: an id, a label, the alias, the remote folder, the optional
 * remote command and state directory, the host project id once the folder is
 * registered, and which host version Nimbalyst installed there, if it did.
 * Never key material, host keys, passwords or an ssh config copy: ssh and its
 * agent keep those.
 */

import type { HostInstall } from '../../../shared/remoteHostSetup';

export interface RemoteHostRecord {
  /** `rh_<uuid>`, minted when the host is added. */
  routeId: string;
  label: string;
  sshAlias: string;
  /** A path on the remote machine, for display and registration only; never a local path. */
  remoteFolder: string;
  remoteCommand?: string[];
  remoteStateDir?: string;
  /** From `registerProject` on `remoteFolder`, once it succeeded. */
  projectId?: string;
  /** From the last Set up or Update of this route: its command is that install's launcher. Absent for a host installed any other way. */
  installed?: HostInstall;
  createdAt: number;
}

export interface HostListStore {
  list(): RemoteHostRecord[];
  put(record: RemoteHostRecord): void;
  remove(routeId: string): void;
  /** Called when the list is empty: delete its file, so a later launch finds no host list. A later `put` writes it again. */
  removeFile?(): void;
}

/** Records read back from storage, with anything malformed left out. */
export function validRecords(value: unknown): RemoteHostRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is RemoteHostRecord => {
    if (!item || typeof item !== 'object') return false;
    const record = item as Record<string, unknown>;
    return typeof record.routeId === 'string' && /^rh_[0-9a-f-]{36}$/.test(record.routeId)
      && typeof record.label === 'string' && typeof record.sshAlias === 'string' && typeof record.remoteFolder === 'string'
      && typeof record.createdAt === 'number'
      && (record.remoteCommand === undefined || (Array.isArray(record.remoteCommand) && record.remoteCommand.every((word) => typeof word === 'string')))
      && (record.remoteStateDir === undefined || typeof record.remoteStateDir === 'string')
      && (record.projectId === undefined || typeof record.projectId === 'string');
  }).map(knownFields);
}

/** Read back leniently: a note that is malformed counts as no note, and the record stays. */
function validInstall(value: unknown): HostInstall | null {
  const install = value as Partial<HostInstall> | null | undefined;
  return install && typeof install === 'object' && typeof install.version === 'string' && typeof install.at === 'number' ? { version: install.version, at: install.at } : null;
}

/** Only the fields a record has; anything else read back (a field an earlier build wrote) is dropped, not carried forward. */
function knownFields(record: RemoteHostRecord): RemoteHostRecord {
  const installed = validInstall(record.installed);
  return {
    routeId: record.routeId,
    label: record.label,
    sshAlias: record.sshAlias,
    remoteFolder: record.remoteFolder,
    ...(record.remoteCommand ? { remoteCommand: [...record.remoteCommand] } : {}),
    ...(record.remoteStateDir !== undefined ? { remoteStateDir: record.remoteStateDir } : {}),
    ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
    ...(installed ? { installed } : {}),
    createdAt: record.createdAt,
  };
}

export function createMemoryHostList(initial: RemoteHostRecord[] = []): HostListStore {
  let records = initial.map((record) => ({ ...record }));
  return {
    list: () => records.map((record) => ({ ...record })),
    put(record) {
      const index = records.findIndex((existing) => existing.routeId === record.routeId);
      records = index >= 0 ? records.map((existing, i) => (i === index ? { ...record } : existing)) : [...records, { ...record }];
    },
    remove(routeId) {
      records = records.filter((existing) => existing.routeId !== routeId);
    },
  };
}
