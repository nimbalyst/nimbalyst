/**
 * The person's list of remote hosts. A host is a machine (or, later, another
 * desktop): its name, how it is reached (`transports`), and the folders on it
 * the person chose to show. No Electron import, so `HostConnections` and its
 * tests use it as is; the list on disk is `hostListFile.ts`, what a launch
 * does with it `hostListMigration.ts`, and the app's own `hostListSettings.ts`.
 *
 * Never stored: key material, host keys, passwords or an ssh config copy. ssh
 * and its agent keep those.
 *
 * A record is carried as it was read. A later version writes members this one
 * does not know (in a host, in `transports`, in a folder); every change here
 * is made to a copy that still has them, and what this version cannot use is
 * read as absent (`sshOf`, `foldersOf`), never dropped.
 *
 * `RemoteHostRecord` is the record of earlier versions, one per SSH alias and
 * folder, in `remote-hosts.json`. It is only read (`validRecords`) and turned
 * into a host (`hostOfRecord`).
 */

import type { HostInstall } from '../../../shared/remoteHostSetup';
import { HOST_LIST_UNCONFIRMED, type HostListProblem } from '../../../shared/remoteHostSentences';

/** A folder on a host whose sessions the person chose to show. */
export interface HostFolder {
  /** Unique across hosts. The folder a host was added with has the host's own key, so what is kept per folder keeps the key it had when a host was one folder. */
  folderId: string;
  /** A path on that machine, for display and registration only; never a local path. */
  path: string;
  label?: string;
  /** From `registerProject` on `path`, once it succeeded. */
  projectId?: string;
  addedAt: number;
}

export interface HostSshTransport {
  alias: string;
  command?: string[];
  stateDir?: string;
  /** From the last Set up or Update of this host: its command is that install's launcher. Absent for a host installed any other way. */
  installed?: HostInstall;
}

/** What this computer knows of a host it was let in to through Nimbalyst sync. */
export interface HostSyncLink {
  /** The service's origin. */
  url: string;
  /** The account's room there: a link of another account than the one signed in is not used. */
  roomPath: string;
  /** The id and name the host gave itself. */
  hostId: string;
  hostName: string;
  /** The host's X25519 public key, base64url. Only what holds it is taken for the host. */
  noisePublicKey: string;
  /** Finds it in the room and at the service. */
  keyId: string;
  linkedBy: 'ssh' | 'code' | 'approval' | 'terminal';
  linkedAt: number;
}

/** Nimbalyst sync as a way to this host. Absent for a host it was never turned on for. */
export interface HostRelayTransport {
  /** The switch. On without a link: set up the first time the host is connected over ssh. */
  wanted: boolean;
  link?: HostSyncLink;
  /**
   * This computer was taken off the host's list of devices. It stays so until a
   * person turns the switch on or joins again. `by`: the name of the device
   * that did it, with its fingerprint; absent when the host did not say. `self`: from here.
   */
  removed?: { at: number; by?: string; byFingerprint?: string; self?: true };
}

export interface HostRecord {
  /**
   * This computer's own id for the host, minted when it is added
   * (`rh_<uuid>`). It names the store directory and is in every session key.
   * Published to the windows as `routeId`.
   */
  hostKey: string;
  label: string;
  transports: { ssh?: HostSshTransport; relay?: HostRelayTransport };
  folders: HostFolder[];
  /** It has had a folder besides the one it was added with, so what is saved for it is not that folder's alone. */
  hadOtherFolders?: true;
  createdAt: number;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const optional = (value: unknown, type: 'string') => value === undefined || typeof value === type;
const words = (value: unknown): value is string[] => Array.isArray(value) && value.every((word) => typeof word === 'string');

/** A stored host this version can show, or null. The key is a directory's name and holds no colon (`hostSessionKey.ts`). */
export function asHostRecord(value: unknown): HostRecord | null {
  if (!isObject(value)) return null;
  return typeof value.hostKey === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value.hostKey)
    && typeof value.label === 'string' && isObject(value.transports) && Array.isArray(value.folders)
    ? value as unknown as HostRecord : null;
}

/** How ssh reaches this host, or null when this version cannot reach it that way. */
export function sshOf(host: HostRecord): HostSshTransport | null {
  const ssh = host.transports.ssh as unknown;
  if (!isObject(ssh) || typeof ssh.alias !== 'string' || !(ssh.command === undefined || words(ssh.command)) || !optional(ssh.stateDir, 'string')) return null;
  const installed = validInstall(ssh.installed);
  return {
    alias: ssh.alias,
    ...(ssh.command ? { command: [...ssh.command as string[]] } : {}),
    ...(ssh.stateDir !== undefined ? { stateDir: ssh.stateDir as string } : {}),
    ...(installed ? { installed } : {}),
  };
}

/** Nimbalyst sync as a way to this host, or null. A link this version cannot use is read as none. */
export function relayOf(host: HostRecord): HostRelayTransport | null {
  const relay = host.transports.relay as unknown;
  if (!isObject(relay) || typeof relay.wanted !== 'boolean') return null;
  const link = relay.link;
  const usable = isObject(link) && (['url', 'roomPath', 'hostId', 'hostName', 'noisePublicKey', 'keyId'] as const).every((name) => typeof link[name] === 'string')
    && typeof link.linkedAt === 'number' && typeof link.linkedBy === 'string';
  const removed = relay.removed;
  return {
    wanted: relay.wanted,
    ...(usable ? { link: { ...link } as unknown as HostSyncLink } : {}),
    ...(isObject(removed) && typeof removed.at === 'number' ? { removed: { at: removed.at, ...(typeof removed.by === 'string' ? { by: removed.by } : {}), ...(typeof removed.byFingerprint === 'string' ? { byFingerprint: removed.byFingerprint } : {}), ...(removed.self === true ? { self: true as const } : {}) } } : {}),
  };
}

/** The host with this as its way through sync, or with none. Members this version does not know stay. */
export function withRelay(host: HostRecord, relay: HostRelayTransport | null): HostRecord {
  const { relay: before, ...transports } = host.transports;
  if (!relay) return { ...host, transports };
  const { wanted: _wanted, link: _link, removed: _removed, ...unknown } = (isObject(before) ? before : {}) as Record<string, unknown>;
  return { ...host, transports: { ...transports, relay: { ...unknown, ...relay } } };
}

const isFolder = (value: unknown): value is HostFolder => isObject(value) && typeof value.folderId === 'string' && value.folderId !== ''
  && typeof value.path === 'string' && optional(value.label, 'string') && optional(value.projectId, 'string');

/** The folders this version can show, in order. */
export function foldersOf(host: HostRecord): HostFolder[] {
  return (host.folders as unknown[]).filter(isFolder);
}

/** The host with one folder changed; everything else, unknown members included, as it was. */
export function withFolder(host: HostRecord, folderId: string, change: (folder: HostFolder) => HostFolder): HostRecord {
  return { ...host, folders: host.folders.map((folder) => (isFolder(folder) && folder.folderId === folderId ? change(folder) : folder)) };
}

/** The host of a record of an earlier version: the same key, one ssh transport, one folder. The same for the same record, always. */
export function hostOfRecord(record: RemoteHostRecord): HostRecord {
  return {
    hostKey: record.routeId,
    label: record.label,
    transports: {
      ssh: {
        alias: record.sshAlias,
        ...(record.remoteCommand ? { command: [...record.remoteCommand] } : {}),
        ...(record.remoteStateDir !== undefined ? { stateDir: record.remoteStateDir } : {}),
        ...(record.installed ? { installed: { ...record.installed } } : {}),
      },
    },
    folders: [{ folderId: record.routeId, path: record.remoteFolder, ...(record.projectId !== undefined ? { projectId: record.projectId } : {}), addedAt: record.createdAt }],
    createdAt: record.createdAt,
  };
}

/** A host as ssh and its setup see it. */
export interface SshHost {
  /** The host's key. */
  routeId: string;
  label: string;
  sshAlias: string;
  remoteCommand?: string[];
  remoteStateDir?: string;
  installed?: HostInstall;
}

/** Null for a host this version cannot reach over ssh. */
export function sshHostOf(host: HostRecord): SshHost | null {
  const ssh = sshOf(host);
  return ssh && {
    routeId: host.hostKey,
    label: host.label,
    sshAlias: ssh.alias,
    ...(ssh.command ? { remoteCommand: ssh.command } : {}),
    ...(ssh.stateDir !== undefined ? { remoteStateDir: ssh.stateDir } : {}),
    ...(ssh.installed ? { installed: ssh.installed } : {}),
  };
}

/** A host as an earlier version kept it. */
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

/** A change reached the file, and the file could not be read back to check it. Any other error of a change means it was not saved. */
export class HostListUnverifiedWriteError extends Error {
  constructor(readonly cause: unknown) {
    super(HOST_LIST_UNCONFIRMED);
    this.name = 'HostListUnverifiedWriteError';
  }
}

export interface HostListStore {
  list(): HostRecord[];
  /**
   * Adds the host, or replaces the one with its key. Throws, with nothing
   * changed, when it cannot be saved, and `HostListUnverifiedWriteError` when
   * that cannot be told. `remove` throws the same way.
   */
  put(host: HostRecord): void;
  remove(hostKey: string): void;
  /** Called when the list is empty: delete its file, so a later launch finds no host list. A later `put` writes it again. */
  removeFile?(): void;
  problem?(): HostListProblem | null;
}

/** An earlier version's records, with anything malformed left out, as that version did. */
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

export function createMemoryHostList(initial: HostRecord[] = []): HostListStore {
  let hosts = structuredClone(initial);
  return {
    list: () => structuredClone(hosts),
    put(host) { hosts = withHost(hosts, structuredClone(host)) as HostRecord[]; },
    remove(hostKey) { hosts = hosts.filter((existing) => existing.hostKey !== hostKey); },
  };
}

/** The list with this host in place of the one with its key, or at the end. */
export function withHost(hosts: readonly unknown[], host: HostRecord): unknown[] {
  const at = hosts.findIndex((existing) => asHostRecord(existing)?.hostKey === host.hostKey);
  return at >= 0 ? hosts.map((existing, i) => (i === at ? host : existing)) : [...hosts, host];
}
