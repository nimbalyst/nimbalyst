/**
 * The production `HostConnections`: the settings-file host list, the system
 * ssh with the desktop's SSH policy, `main.log`, and a status broadcast to
 * every window. Loaded only when a host is configured or a remote-hosts
 * channel is used (see `lifecycle.ts`).
 */

import { app, BrowserWindow, net, safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSshConnect, DEFAULT_SSH_POLICY, validateSshAlias, type SshPolicy } from '@nimbalyst/runtime/sync/hostSession/sshTransport';
import { createWsRelaySocketFactory, type WsConstructor } from '@nimbalyst/runtime/sync/hostSession/relay/nodeSocket';
import WebSocket from 'ws';
import { asPersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import { logger } from '../../utils/logger';
import { createHostConnections, type HostConnections } from './HostConnections';
import { hostNotReachableHere, type HostListProblem } from '../../../shared/remoteHostSentences';
import { sshHostOf, sshOf, type HostListStore, type HostRecord, type SshHost } from './hostList';
import { createSettingsHostList } from './hostListSettings';
import { createHostSetup, type HostSetup } from './hostSetup';
import { runSetupAction } from './hostSetupStep';
import { devSetupPackage, devSshProgram } from './devSshProgram';
import { REMOTE_HOSTS_SETUP_CHANNEL } from '../../../shared/remoteHostSetup';
import { onNetworkAvailable } from '../NetworkAvailability';
import { notificationService } from '../NotificationService';
import { directoryDeviceId } from '../sync/directoryDeviceIdentity';
import { createDeviceKeyFile } from './deviceKeyFile';
import { createHostSync, type HostSync } from './hostSync';
import { onSyncAccountChange, syncAccount, syncOrigin, syncToken } from './syncSignIn';
import { REMOTE_HOSTS_DEVICE_NOTICE_CHANNEL, REMOTE_HOSTS_DEVICES_CHANNEL, REMOTE_HOSTS_SYNC_CHANNEL } from '../../../shared/remoteHostSync';
import { joinRequestNotification } from '../../../shared/remoteHostSentences';

/**
 * The SSH choices the desktop makes, as one object. Today's behavior until
 * the open product questions (`ssh-stop-retrying` and the connection-sharing
 * and Kerberos ones) are answered; changing a default is changing this line.
 */
export const DESKTOP_SSH_POLICY: SshPolicy = DEFAULT_SSH_POLICY;

export const REMOTE_HOSTS_STATUS_CHANNEL = 'remote-hosts:status-changed';
export const REMOTE_HOSTS_REMOVED_CHANNEL = 'remote-hosts:removed';
export const REMOTE_HOSTS_REPLACED_CHANNEL = 'remote-hosts:host-replaced';
export const REMOTE_HOSTS_LIST_PROBLEM_CHANNEL = 'remote-hosts:list-problem-changed';
export const REMOTE_HOSTS_SESSIONS_CHANNEL = 'remote-hosts:sessions-changed';

let instance: HostConnections | null = null;
let hostList: HostListStore | null = null;
let setup: HostSetup | null = null;
let sync: HostSync | null = null;

export function remoteHostsRoot(): string {
  return path.join(app.getPath('userData'), 'remote-hosts');
}

function broadcastToAllWindows(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      try { win.webContents.send(channel, payload); } catch { /* a window going away */ }
    }
  }
}

const theHostList = () => (hostList ??= createSettingsHostList((problem) => broadcastToAllWindows(REMOTE_HOSTS_LIST_PROBLEM_CHANNEL, { problem })));

/** Why the hosts shown are not simply the saved list; null when they are. */
export function hostListProblem(): HostListProblem | null {
  return theHostList().problem?.() ?? null;
}

/** What ssh and setup need of a host. Throws for one this version cannot reach over ssh. */
function sshHost(record: HostRecord): SshHost {
  const host = sshHostOf(record);
  if (!host) throw new Error(hostNotReachableHere(record.label));
  return host;
}

/** Linux without a secret service has a keychain that keeps nothing secret (`basic_text`): treated as none. */
function hasKeychain(): boolean {
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
    return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text';
  } catch {
    return false;
  }
}

/** Reaching hosts through Nimbalyst sync. Made with the connections; contacts nothing and writes no file until something needs it. */
export function getHostSync(): HostSync {
  getHostConnections();
  return sync!;
}

function makeHostSync(): HostSync {
  return createHostSync({
    account: syncAccount,
    onAccountChange: onSyncAccountChange,
    token: syncToken,
    origin: syncOrigin,
    key: createDeviceKeyFile(app.getPath('userData'), { secure: hasKeychain, encrypt: (text) => safeStorage.encryptString(text), decrypt: (data) => safeStorage.decryptString(data) }),
    deviceId: ({ userId }) => directoryDeviceId(app.getPath('userData'), asPersonalMemberId(userId)),
    deviceName: () => os.hostname(),
    fetch: ((url: string, init?: RequestInit) => net.fetch(url, init)) as typeof fetch,
    socket: createWsRelaySocketFactory(WebSocket as unknown as WsConstructor),
    publishAccount: (view) => broadcastToAllWindows(REMOTE_HOSTS_SYNC_CHANNEL, view),
    publishDevices: (view) => broadcastToAllWindows(REMOTE_HOSTS_DEVICES_CHANNEL, view),
    publishNotice: (notice) => broadcastToAllWindows(REMOTE_HOSTS_DEVICE_NOTICE_CHANNEL, notice),
    notifyJoin: ({ label, device, fingerprint }) => {
      void notificationService.showNotification({
        ...joinRequestNotification(device, label, fingerprint), kind: 'needs-input', workspacePath: '', openSettings: { category: 'remote-hosts' },
        // The other person waits five minutes at most, and nothing else in the app says so.
        bypassFocusCheck: true,
      });
    },
    log: (event, data) => logger.main.info(`[RemoteHosts] ${event}`, data ?? {}),
  });
}

export function getHostConnections(): HostConnections {
  if (instance) return instance;
  sync = makeHostSync();
  instance = createHostConnections({
    sync: sync.port,
    root: remoteHostsRoot(),
    hostList: theHostList(),
    connectFor: (host) => {
      const record = sshHost(host);
      const connectWith = (program: string | null) => createSshConnect({
        alias: record.sshAlias,
        ...(record.remoteCommand ? { remoteCommand: record.remoteCommand } : {}),
        ...(record.remoteStateDir ? { remoteStateDir: record.remoteStateDir } : {}),
        ...(program ? { sshPath: program } : {}),
        policy: DESKTOP_SSH_POLICY,
        onSpawn: ({ pid }) => logger.main.info(`[RemoteHosts] remote-hosts:ssh-spawned`, { alias: record.sshAlias, supervisorPid: pid, ...(program ? { standIn: true } : {}) }),
        onSshStarted: ({ pid }) => logger.main.info(`[RemoteHosts] remote-hosts:ssh-started`, { alias: record.sshAlias, sshPid: pid }),
      });
      // Development builds only: an in-memory stand-in for ssh (devSshProgram.ts),
      // read on every attempt so one set after a restart applies to the next.
      // In a packaged app it is always null, so this is one connect function, as before.
      let current = { program: devSshProgram(app.isPackaged), connect: connectWith(devSshProgram(app.isPackaged)) };
      return (signal) => {
        const program = devSshProgram(app.isPackaged);
        if (program !== current.program) current = { program, connect: connectWith(program) };
        return current.connect(signal);
      };
    },
    client: { name: 'nimbalyst-desktop', version: app.getVersion(), instanceId: randomUUID() },
    log: (event, data) => logger.main.info(`[RemoteHosts] ${event}`, data ?? {}),
    broadcastStatus: (view) => {
      broadcastToAllWindows(REMOTE_HOSTS_STATUS_CHANNEL, view);
      // An installed host that is not running is started from here (hostSetup.ts).
      getHostSetup().onRouteView(view);
    },
    broadcastRemoved: (routeId) => {
      broadcastToAllWindows(REMOTE_HOSTS_REMOVED_CHANNEL, { routeId });
      setup?.onRouteRemoved(routeId);
    },
    broadcastSessions: (routeId, sessions, folderId) => broadcastToAllWindows(REMOTE_HOSTS_SESSIONS_CHANNEL, { routeId, folderId, sessions }),
    broadcastHostReplaced: (routeId) => broadcastToAllWindows(REMOTE_HOSTS_REPLACED_CHANNEL, { routeId }),
    // Wake, unlock and an online edge: a waiting route attempts now, a ready one checks it is still connected.
    onNetworkAvailable,
    validateAlias: validateSshAlias,
  });
  sync.attach(instance);
  return instance;
}

/** Setting up hosts, over the same routes. Built on first use, like the connections. */
export function getHostSetup(): HostSetup {
  setup ??= createHostSetup({
    record: (routeId) => sshHost(getHostConnections().record(routeId)),
    records: () => getHostConnections().records().filter((host) => sshOf(host) !== null).map(sshHost),
    setInstall: (routeId, change) => getHostConnections().setInstall(routeId, change),
    reconnect: (routeId) => { getHostConnections().retry(routeId); },
    run: (record, request) => {
      const program = devSshProgram(app.isPackaged);
      return runSetupAction({
        ...request,
        alias: record.sshAlias,
        ...(record.remoteStateDir ? { stateDir: record.remoteStateDir } : {}),
        ...(program ? { sshPath: program } : {}),
        policy: DESKTOP_SSH_POLICY,
        onSpawn: ({ pid }) => logger.main.info(`[RemoteHosts] remote-hosts:setup-ssh-spawned`, { alias: record.sshAlias, action: request.action, supervisorPid: pid, ...(program ? { standIn: true } : {}) }),
      });
    },
    // Development builds only; null in a packaged app.
    packageSpec: () => devSetupPackage(app.isPackaged),
    publish: (state) => broadcastToAllWindows(REMOTE_HOSTS_SETUP_CHANNEL, state),
    log: (event, data) => logger.main.info(`[RemoteHosts] ${event}`, data ?? {}),
  });
  return setup;
}

/** Only if something started it. */
export async function shutdownHostConnections(): Promise<void> {
  // First: a run ended here changes no route and starts no connection.
  setup?.close();
  const current = instance;
  if (!current) return;
  sync?.close();
  await current.shutdown();
}
