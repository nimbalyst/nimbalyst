/**
 * Reaching hosts through Nimbalyst sync: who may be reached that way, setting
 * it up over ssh, the switch, and a host's devices. The connection itself is
 * `hostRoutes.ts` under the host's one client; letting this computer in with a
 * code or by asking is `hostJoin.ts`. No Electron import.
 *
 * What is contacted, and when:
 *
 * - Nobody signed in: nothing.
 * - The service: only for a host whose switch is on, when a person asks for
 *   something, or when the settings page is open. One that answers a plain 404
 *   does not have it, and is left alone (`SERVICE_ASK_AGAIN_MS`).
 * - The room's socket: open while some host needs it, which a host that ssh
 *   carries does not.
 * - A host whose switch is off is asked nothing. Its `hello` says whether it
 *   could be turned on.
 *
 * A host that took this computer off its list stays so here, whatever way it
 * can still be reached (`removed` on its record), until a person turns the
 * switch on. Nothing here turns one on, or joins, by itself.
 *
 * Requests about devices are sent once. They are never in the outbox and never
 * made again after a reconnect: the list is read again instead.
 */

import { randomUUID } from 'node:crypto';
import {
  RELAY_CAPABILITY,
  cleanDeviceName,
  relayRoomPath,
  type HostAddDeviceResult,
  type HostCancelInviteResult,
  type HostCreateInviteResult,
  type HostDevice,
  type HostDeviceName,
  type HostDevicesChangedFrame,
  type HostJoinRequest,
  type HostListDevicesResult,
  type HostRelayIdentity,
  type HostRemoveDeviceResult,
  type HostResolveJoinResult,
  type PersonalMemberId,
  type RelayEnrolledHost,
} from '@nimbalyst/collab-protocol';
import { HostConnectionLostError, HostRequestError } from '@nimbalyst/runtime/sync/hostSession/hostClient';
import { HostRouteError } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createRelayClientTransport, type RelayClientTransport } from '@nimbalyst/runtime/sync/hostSession/relay/clientTransport';
import { createDeadline, systemClock, type Deadline, type RelayClock } from '@nimbalyst/runtime/sync/hostSession/relay/clock';
import { encodeRelayCode, isLoopbackOrigin } from '@nimbalyst/runtime/sync/hostSession/relay/code';
import { createRelayDevice, type RelayDevice } from '@nimbalyst/runtime/sync/hostSession/relay/device';
import { joinCodeOf } from '@nimbalyst/runtime/sync/hostSession/relay/join';
import { decodeRelayPublicKey, encodeRelayPublicKey, relayFingerprint, type RelayKeyPair } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { RelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/link';
import { hostNotReachableHere, syncNoWay } from '../../../shared/remoteHostSentences';
import type { AccountHostView, AccountSyncView, HostCodeView, HostDeviceChange, HostDeviceNotice, HostDevicesView, HostJoinRequestView, HostSyncProblem, HostSyncReply, HostSyncView } from '../../../shared/remoteHostSync';
import type { HostConnectionFacts, HostConnections, HostSyncPort, SyncRouteClient } from './HostConnections';
import type { DeviceKeyFile } from './deviceKeyFile';
import { createHostJoin, type HostJoin } from './hostJoin';
import { relayOf, sshOf, type HostRecord, type HostSyncLink } from './hostList';
import type { SyncRoute } from './hostRoutes';
import { createSyncServiceClient, SyncServiceError, type SyncServiceClient } from './syncServiceClient';

/** A service that had none of it is asked again after this, and only when the page is opened. */
export const SERVICE_ASK_AGAIN_MS = 60 * 60_000;
/** The socket stays open this long after the last host that needed it, or that could come back through it. */
export const SOCKET_LINGER_MS = 30_000;
/** After a host was turned on, when it is asked how that went. */
export const TURNED_ON_LOOKS_MS: readonly number[] = [500, 1_500, 4_000, 10_000];

export interface SyncAccount { orgId: string; userId: PersonalMemberId }

export interface HostSyncDeps {
  /** Who is signed in for sync. Null: nobody. Undefined: not known yet. */
  account(): SyncAccount | null | undefined;
  /** Called when that may have changed. */
  onAccountChange(cb: () => void): () => void;
  /** A sign-in token good for now. `renew`: the last one was refused, whatever it says of itself. Rejects when there is none to be had. */
  token(renew?: boolean): Promise<string>;
  /** The one service this computer signs in to. */
  origin(): string;
  key: DeviceKeyFile;
  /** This computer's id for that account. */
  deviceId(account: SyncAccount): string;
  deviceName(): string;
  fetch: typeof fetch;
  socket: RelaySocketFactory;
  clock?: RelayClock;
  random?: () => number;
  /** The wall clock. */
  now?: () => number;
  publishAccount(view: AccountSyncView): void;
  publishDevices(view: HostDevicesView): void;
  publishNotice(notice: HostDeviceNotice): void;
  /** A device asks to be let in to a host this computer has access to. Once per request. */
  notifyJoin(request: { routeId: string; label: string; device: string; fingerprint: string }): void;
  log(event: string, data?: Record<string, unknown>): void;
}

/** What this needs of the hosts' connections. */
export type SyncHosts = Pick<HostConnections, 'request' | 'facts' | 'configured' | 'setSync' | 'addLinked' | 'syncChanged' | 'publish'>;

/**
 * `used`: a device came in with the code, so there was nothing left to cancel.
 * `ended`: it had run out. `stillGood`: it was made over the other way to the
 * host, which alone can end it, and is good until `endsAt`. `none`: no code is
 * shown.
 */
export interface CodeCancelled { outcome: 'cancelled' | 'used' | 'ended' | 'stillGood' | 'none'; device?: string; fingerprint?: string; endsAt?: number }

export interface HostSync {
  port: Required<Pick<HostSyncPort, 'routeFor' | 'closeRoute' | 'noWay' | 'viewOf' | 'onConnection' | 'onDevicesChanged' | 'onGone'>>;
  attach(hosts: SyncHosts): void;
  /** Whether a host added now may have the switch on. Never waits: false while that is not known. */
  offered(): boolean;
  account(): AccountSyncView;
  /** The settings page is open: what it shows of the account and of the connected hosts is read again. */
  look(): Promise<AccountSyncView>;
  setSwitch(routeId: string, on: boolean, confirmed: boolean): Promise<HostSyncReply<{ hostTold?: boolean; serviceTold?: boolean }>>;
  devices(routeId: string): Promise<HostSyncReply<{ devices: HostDevicesView }>>;
  removeDevice(routeId: string, device: { key: string; addedAt: number }, confirmed: boolean): Promise<HostSyncReply<{ removed: boolean; device?: string; fingerprint?: string }>>;
  createCode(routeId: string): Promise<HostSyncReply<{ devices: HostDevicesView }>>;
  cancelCode(routeId: string): Promise<HostSyncReply<CodeCancelled>>;
  answerJoin(routeId: string, requestId: string, allow: boolean): Promise<HostSyncReply<{ outcome: HostResolveJoinResult['outcome'] }>>;
  join: HostJoin;
  close(): void;
}

/** What joining and linking need (`hostJoin.ts`). */
export interface HostJoinContext {
  /** Everything needed to meet a host, or why not. The service is asked if it is not known to have it. */
  ready(): Promise<{ ok: true; device: RelayDevice; identity: RelayKeyPair; name: string; origin: string; roomPath: string; deviceId: string } | { ok: false; why: HostSyncProblem }>;
  /** Keeps the socket open until the returned function is called. */
  hold(): () => void;
  service: Pick<SyncServiceClient, 'enroll'>;
  enrolled(keyId: string): RelayEnrolledHost | undefined;
  /** Keeps the host: on the record it has here already, or as a new one. Throws when it cannot be saved. */
  save(link: HostSyncLink): string;
  problemOf(error: unknown): { why: HostSyncProblem; quote?: string };
  changed(): void;
  clock: RelayClock;
  now(): number;
  log: HostSyncDeps['log'];
}

/** What a host said of its own part. */
type HostSide = { kind: 'ok'; identity: HostRelayIdentity } | { kind: 'tooOld' } | { kind: 'unusable'; quote: string };

interface Code { requestId: string; way: 'ssh' | 'sync'; made: number; view: HostCodeView; limit: Deadline }

/** What is known of one host in this run. */
interface Known {
  /** Its last `hello` listed sync. */
  offers: boolean;
  side: HostSide | null;
  list: HostListDevicesResult | null;
  /** When `list` was read, on the relay's clock: its requests end counted from then. */
  listedAt: number;
  work: 'turningOn' | 'turningOff' | null;
  problem: { why: HostSyncProblem; quote?: string } | null;
  route: { id: string; client: SyncRouteClient; sync: SyncRoute; inner: RelayClientTransport } | null;
  duplicated: { kept: boolean } | null;
  /** The account no longer has this host. */
  notEnrolled: boolean;
  /** The account was asked about it in this absence: since it was last reached, or since launch. */
  absenceLookedUp: boolean;
  code: Code | null;
  /** Requests to join a person was told of. */
  told: Set<string>;
  /** Removals asked for from here, so they are not told as somebody else's. */
  removing: Set<string>;
  reading: Promise<void> | null;
  readAgain: boolean;
  look: Deadline;
  looks: number;
}

const OWN_PREFIX = /^The relay is not used: /;

export function createHostSync(deps: HostSyncDeps): HostSync {
  const clock = deps.clock ?? systemClock;
  const now = deps.now ?? Date.now;
  const { log } = deps;
  const known = new Map<string, Known>();
  let hosts!: SyncHosts;
  let closed = false;

  /** What belongs to one account at one service. Made again when either changes. */
  interface Scope {
    account: SyncAccount;
    origin: string;
    roomPath: string;
    service: SyncServiceClient;
    serves: 'unknown' | 'yes' | 'no';
    askedAt: number;
    asking: Promise<void> | null;
    enrolled: RelayEnrolledHost[];
    device: RelayDevice | null;
    /** The room refused the token: a new one is asked for, once until a connect works. */
    token: 'good' | 'refused' | 'renewed';
    holders: Set<unknown>;
    linger: Deadline;
  }
  let scope: Scope | null = null;

  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

  // -------------------------------------------------------------------------
  // The account, the service and the socket
  // -------------------------------------------------------------------------

  function current(): Scope | null {
    if (closed) return null;
    const account = deps.account();
    if (!account) { endScope(); return null; }
    const origin = deps.origin();
    const roomPath = relayRoomPath(account.orgId, account.userId);
    if (scope && scope.origin === origin && scope.roomPath === roomPath) return scope;
    endScope();
    const mine: Scope = {
      account, origin, roomPath, serves: 'unknown', askedAt: -Infinity, asking: null, enrolled: [], device: null, token: 'good', holders: new Set(),
      service: createSyncServiceClient({ origin, token: deps.token, fetch: deps.fetch }),
      linger: createDeadline(clock, () => { if (mine.holders.size === 0) mine.device?.stop(); }),
    };
    scope = mine;
    return mine;
  }

  function endScope(): void {
    const old = scope;
    if (!old) return;
    scope = null;
    for (const one of known.values()) { one.look.clear(); dropRoute(one); }
    // After the routes: letting go of the last one is what sets the timer.
    old.holders.clear();
    old.linger.clear();
    old.device?.stop();
  }

  function setServes(mine: Scope, serves: 'yes' | 'no'): void {
    // However it was learned: from the account's routes, or from the room.
    if (serves === 'no') mine.askedAt = clock.now();
    if (mine.serves === serves) return;
    mine.serves = serves;
    log('remote-hosts:sync-service', { serves });
    if (serves === 'no') { mine.enrolled = []; mine.device?.stop(); }
    everyHostChanged();
  }

  /** Whether the service has it, asked if that is not known. Throws when it cannot be told. */
  async function serves(mine: Scope, again = false): Promise<boolean> {
    if (mine.serves === 'no' && clock.now() - mine.askedAt < SERVICE_ASK_AGAIN_MS) return false;
    if (mine.serves === 'yes' && !again) return true;
    mine.asking ??= (async () => {
      mine.askedAt = clock.now();
      try {
        mine.enrolled = await mine.service.list();
        setServes(mine, 'yes');
      } catch (error) {
        if (error instanceof SyncServiceError && error.why === 'notServed') { setServes(mine, 'no'); return; }
        throw error;
      }
    })().finally(() => { mine.asking = null; });
    await mine.asking;
    return mine.serves === 'yes';
  }

  function deviceOf(mine: Scope): RelayDevice {
    mine.device ??= createRelayDevice({
      kind: 'desktop', device: deps.deviceId(mine.account), name: () => cleanDeviceName(deps.deviceName()), socket: deps.socket, clock,
      ...(deps.random ? { random: deps.random } : {}),
      access: async () => {
        const renew = mine.token === 'refused';
        if (renew) mine.token = 'renewed';
        return { origin: mine.origin, roomPath: mine.roomPath, token: await deps.token(renew) };
      },
      onDown(info) {
        if ('error' in info) return 'retry';
        // A plain 404: this service has no such room. Nothing else is asked of it.
        if (info.status === 404 && info.refusal === undefined) { setServes(mine, 'no'); return 'stop'; }
        if (info.status === 401 && mine.token === 'good') mine.token = 'refused';
        else if (info.status === undefined) mine.token = 'good';
        return 'retry';
      },
      log: (event, fields) => log(`remote-hosts:${event}`, fields),
    });
    return mine.device;
  }

  function hold(mine: Scope, holder: unknown): void {
    mine.linger.clear();
    mine.holders.add(holder);
    deviceOf(mine).start();
  }

  function release(mine: Scope, holder: unknown): void {
    if (!mine.holders.delete(holder) || mine.holders.size > 0) return;
    mine.linger.set(clock.now() + SOCKET_LINGER_MS);
  }

  let offAccount = () => {};
  let lastAccount: string | null = null;
  function onAccount(): void {
    if (closed) return;
    const account = deps.account();
    const key = account ? `${deps.origin()} ${relayRoomPath(account.orgId, account.userId)}` : String(account);
    // Told of every renewed token too.
    if (key === lastAccount) return;
    lastAccount = key;
    current();
    // Whatever was known of a host was learned for the other account.
    for (const one of known.values()) { one.problem = null; one.notEnrolled = false; one.absenceLookedUp = false; one.list = null; endCode(one); }
    join.end();
    everyHostChanged();
    for (const record of hosts.configured()) void read(record.hostKey);
  }

  function everyHostChanged(): void {
    if (!hosts || closed) return;
    for (const record of hosts.configured()) if (relayOf(record) || known.has(record.hostKey)) hosts.syncChanged(record.hostKey);
    publishAccount();
  }

  // -------------------------------------------------------------------------
  // A host's way through sync
  // -------------------------------------------------------------------------

  function knownOf(routeId: string): Known {
    let one = known.get(routeId);
    if (!one) {
      const made: Known = {
        offers: false, side: null, list: null, listedAt: 0, work: null, problem: null, route: null, duplicated: null, notEnrolled: false, absenceLookedUp: false, code: null,
        told: new Set(), removing: new Set(), reading: null, readAgain: false, looks: 0,
        look: createDeadline(clock, () => { void read(routeId); }),
      };
      known.set(routeId, one = made);
    }
    return one;
  }

  /** The link, while it may be used with the account and the service there are now. */
  function usableLink(record: HostRecord, mine: Scope | null): HostSyncLink | null {
    const relay = relayOf(record);
    if (!mine || mine.serves === 'no' || !relay?.wanted || relay.removed || !relay.link) return null;
    return relay.link.url === mine.origin && relay.link.roomPath === mine.roomPath ? relay.link : null;
  }

  /** The key, or null with the reason on record. */
  function identity(): { key: RelayKeyPair } | { error: string } {
    try { return { key: deps.key.key() }; } catch (error) {
      log('remote-hosts:device-key', { error: errorText(error) });
      return { error: errorText(error) };
    }
  }

  const ownKey = () => { try { const key = deps.key.existing(); return key ? encodeRelayPublicKey(key.publicKey) : null; } catch { return null; } };

  function dropRoute(one: Known): void {
    const { route } = one;
    one.route = null;
    if (!route) return;
    route.sync.idle?.();
    route.inner.close();
  }

  function routeFor(record: HostRecord, client: SyncRouteClient): SyncRoute | null {
    const mine = current();
    const link = usableLink(record, mine);
    const one = knownOf(record.hostKey);
    if (!mine || !link) { dropRoute(one); return null; }
    const id = `${mine.roomPath} ${link.keyId} ${link.noisePublicKey}`;
    if (one.route?.id === id && one.route.client === client) return one.route.sync;
    dropRoute(one);
    const own = identity();
    if ('error' in own) return null;
    const inner = createRelayClientTransport({
      relay: deviceOf(mine), identity: own.key, allowedOrigin: mine.origin, name: cleanDeviceName(deps.deviceName()), kind: 'desktop',
      host: { origin: link.url, noiseKey: link.noisePublicKey, find: { keyId: link.keyId }, label: record.label },
      ...client,
      onHostDuplicated({ kept }) { one.duplicated = { kept }; hosts.publish(record.hostKey); },
      log: (event, fields) => log(`remote-hosts:${event}`, { routeId: record.hostKey, ...fields }),
    });
    // The socket is held by an attempt and by the pipe it gives, and after either for as long as the room's roster could
    // bring the host back: while the last failure was one that passes, whether or not the client still tries by itself. An
    // open socket costs nothing and tells at once; opening one for each try is billed. Everything else lets go of it.
    // An attempt lets go of its own hold only, however late it ends.
    let held: object | null = null;
    const letGo = (attempt: object | null) => { if (held === attempt) held = null; if (attempt) release(mine, attempt); };
    const sync: SyncRoute = {
      ...inner,
      async connect(signal) {
        const attempt = {};
        const before = held;
        held = attempt;
        hold(mine, attempt);
        letGo(before);
        one.duplicated = null;
        try {
          const pipe = await inner.connect(signal);
          if (pipe.closed) letGo(attempt); else pipe.onClose((reason) => { if (!reason.failure?.transient) letGo(attempt); });
          one.notEnrolled = false;
          return pipe;
        } catch (error) {
          if (signal?.aborted || !(error instanceof HostRouteError) || !error.failure.transient) letGo(attempt);
          if (error instanceof HostRouteError) onRefused(record.hostKey, error);
          throw error;
        }
      },
      idle: () => letGo(held),
    };
    one.route = { id, client, sync, inner };
    return sync;
  }

  function onRefused(routeId: string, { failure }: HostRouteError): void {
    // It proved to be the host and says this key is not on its list: it was, or there would be no link.
    if (failure.code === 'hostRefused' && failure.refusal === 'notAllowed') queueMicrotask(() => markRemoved(routeId, {}));
    if (failure.code === 'hostOffline') void checkEnrollment(routeId);
  }

  /**
   * A host that is not in the room was taken out of the account, or is only
   * away. The account says which, asked once for an absence and never on a
   * timer: a request is billed, and the page asks again when it is opened (`look`).
   */
  async function checkEnrollment(routeId: string): Promise<void> {
    const one = knownOf(routeId);
    const mine = current();
    if (!mine || one.absenceLookedUp) return;
    one.absenceLookedUp = true;
    try { if (!(await serves(mine, true))) return; } catch { return; }
    if (mine !== scope || known.get(routeId) !== one) return;
    noteEnrollment(mine);
  }

  function noteEnrollment(mine: Scope): void {
    for (const record of hosts.configured()) {
      const one = known.get(record.hostKey);
      const link = usableLink(record, mine);
      if (!one || !link) continue;
      const gone = !mine.enrolled.some((host) => host.keyId === link.keyId);
      if (gone !== one.notEnrolled) { one.notEnrolled = gone; hosts.publish(record.hostKey); }
    }
  }

  // -------------------------------------------------------------------------
  // What a host says of its part
  // -------------------------------------------------------------------------

  function problemOf(error: unknown): { why: HostSyncProblem; quote?: string } {
    if (error instanceof SyncServiceError) return { why: error.why };
    if (error instanceof HostConnectionLostError) return { why: error.reason.code === 'notConnected' ? 'hostNotConnected' : 'connectionLost' };
    if (error instanceof HostRequestError) {
      switch (error.error.code as string) {
        case 'notPermitted': return { why: 'notOnList' };
        case 'tooManyInvites': return { why: 'tooManyCodes' };
        case 'unknownJoinRequest': return { why: 'requestGone' };
        default: return { why: 'hostRefused', quote: error.message.replace(OWN_PREFIX, '') };
      }
    }
    return { why: 'failed', quote: errorText(error) };
  }

  /** Reads how the host stands, and its devices, over the connection there is. One at a time for a host. */
  function read(routeId: string): Promise<void> {
    if (closed) return Promise.resolve();
    const one = knownOf(routeId);
    if (one.reading) { one.readAgain = true; return one.reading; }
    one.reading = readOnce(routeId, one).catch((error: unknown) => {
      log('remote-hosts:sync-read-failed', { routeId, error: errorText(error) });
    }).then(async () => {
      one.reading = null;
      if (one.readAgain && !closed && known.get(routeId) === one) { one.readAgain = false; await read(routeId); }
    });
    return one.reading;
  }

  async function readOnce(routeId: string, one: Known): Promise<void> {
    const facts = hosts.facts(routeId);
    const mine = current();
    if (!facts || facts.state !== 'ready' || !mine) return;
    const relay = relayOf(facts.record);
    if (!relay?.wanted) return;
    // It answered that on this connection, and an update means another one (`onConnection`).
    if (one.side?.kind === 'tooOld') return;
    try {
      one.side = { kind: 'ok', identity: await hosts.request<HostRelayIdentity>(routeId, { type: 'getRelayIdentity' }) };
    } catch (error) {
      if (!(error instanceof HostRequestError)) return;
      const code = error.error.code as string;
      if (code !== 'unknownType' && code !== 'relayUnusable') { log('remote-hosts:sync-read-failed', { routeId, code }); return; }
      one.side = code === 'unknownType' ? { kind: 'tooOld' } : { kind: 'unusable', quote: error.message.replace(OWN_PREFIX, '') };
    }
    if (closed || known.get(routeId) !== one) return;
    const { side } = one;
    const after = hosts.facts(routeId);
    if (!after) return;
    const link = usableLink(after.record, mine);
    if (side.kind === 'ok' && link) {
      if (side.identity.noisePublicKey !== link.noisePublicKey || side.identity.keyId !== link.keyId) {
        // The host was reset: it forgot everybody and has other keys. That was done on the host.
        markRemoved(routeId, {});
        return;
      }
      const list = await hosts.request<HostListDevicesResult>(routeId, { type: 'listDevices' });
      if (closed || known.get(routeId) !== one) return;
      const own = ownKey();
      if (own && !list.devices.some((device) => device.key === own)) {
        const last = [...(list.removed ?? [])].reverse().find((device) => device.key === own);
        markRemoved(routeId, { ...byOf(last?.removedBy), ...(last ? { at: last.removedAt } : {}) });
        return;
      }
      one.list = list;
      one.listedAt = clock.now();
      noteList(routeId, one);
      lookAgain(one, side.identity);
    } else if (side.kind === 'ok' && after.ways?.inUse === 'ssh') {
      const wants = relayOf(after.record);
      if (wants?.wanted && !wants.link && !wants.removed && !one.problem) { await turnOn(routeId); return; }
    }
    hosts.publish(routeId);
    publishDevices(routeId);
  }

  /** What went wrong for a reason that passes is tried again on the next occasion. */
  function forgetPassing(one: Known): void {
    if (one.problem && ['serviceUnreachable', 'connectionLost', 'hostNotConnected'].includes(one.problem.why)) one.problem = null;
  }

  /** A host that was just turned on is asked a few times how that went. */
  function lookAgain(one: Known, { relay }: HostRelayIdentity): void {
    if (relay.state !== 'connecting') { one.looks = 0; one.look.clear(); return; }
    if (one.looks >= TURNED_ON_LOOKS_MS.length) return;
    one.look.set(clock.now() + TURNED_ON_LOOKS_MS[one.looks]);
    one.looks += 1;
  }

  /** This computer is off the host's list, and stays off until a person says otherwise. */
  function markRemoved(routeId: string, how: { by?: string; byFingerprint?: string; at?: number; self?: true }): void {
    const facts = hosts.facts(routeId);
    const relay = facts && relayOf(facts.record);
    if (!relay || relay.removed || !relay.link) return;
    const one = knownOf(routeId);
    try {
      hosts.setSync(routeId, { ...relay, wanted: false, removed: { at: how.at ?? now(), ...(how.by === undefined ? {} : { by: how.by }), ...(how.byFingerprint ? { byFingerprint: how.byFingerprint } : {}), ...(how.self ? { self: true as const } : {}) } });
    } catch (error) {
      // Not used in this run either way: the host refuses it. The next launch finds out again.
      log('remote-hosts:sync-not-saved', { routeId, error: errorText(error) });
    }
    log('remote-hosts:sync-removed', { routeId, self: how.self ?? false });
    one.list = null;
    endCode(one);
    hosts.syncChanged(routeId);
    publishDevices(routeId);
    publishAccount();
  }

  // -------------------------------------------------------------------------
  // The switch
  // -------------------------------------------------------------------------

  /** Over ssh, in this order: a device on the list always finds the host enrolled, and nobody is told of a host that is not on yet. */
  async function turnOn(routeId: string): Promise<void> {
    const one = knownOf(routeId);
    const mine = current();
    if (one.work || !mine) return;
    one.work = 'turningOn';
    one.problem = null;
    hosts.publish(routeId);
    try {
      const own = identity();
      if ('error' in own) { one.problem = { why: 'keyProblem', quote: own.error }; return; }
      const host = await hosts.request<HostRelayIdentity>(routeId, { type: 'getRelayIdentity' });
      one.side = { kind: 'ok', identity: host };
      const { roomPath, keyId } = await mine.service.enroll({
        hostId: host.hostId, name: host.hostName, signingPublicKey: host.signingPublicKey, noisePublicKey: host.noisePublicKey,
        bindingSignature: host.bindingSignature, enrolledByDevice: deps.deviceId(mine.account),
      });
      if (keyId !== host.keyId || roomPath !== mine.roomPath) throw new Error('The service answered for another host.');
      setServes(mine, 'yes');
      await hosts.request<HostAddDeviceResult>(routeId, { type: 'addDevice', key: encodeRelayPublicKey(own.key.publicKey), name: cleanDeviceName(deps.deviceName()), kind: 'desktop' });
      await hosts.request(routeId, { type: 'setRelay', on: true, origin: mine.origin });
      const facts = hosts.facts(routeId);
      // Turned off, removed, or signed out while this ran: what the person did last stands.
      if (!facts || mine !== scope || !relayOf(facts.record)?.wanted) return;
      try {
        hosts.setSync(routeId, {
          wanted: true,
          link: { url: mine.origin, roomPath, hostId: host.hostId, hostName: host.hostName, noisePublicKey: host.noisePublicKey, keyId, linkedBy: 'ssh', linkedAt: now() },
        });
      } catch (error) {
        one.problem = { why: 'notSaved', quote: errorText(error) };
        return;
      }
      one.notEnrolled = false;
      one.looks = 0;
      mine.enrolled = [...mine.enrolled.filter((other) => other.keyId !== keyId), { keyId, hostId: host.hostId, name: host.hostName, noisePublicKey: host.noisePublicKey, enrolledAt: now(), enrolledByDevice: deps.deviceId(mine.account) }];
      log('remote-hosts:sync-on', { routeId });
      hosts.syncChanged(routeId);
    } catch (error) {
      if (error instanceof SyncServiceError && error.why === 'notServed') setServes(mine, 'no');
      one.problem = problemOf(error);
      log('remote-hosts:sync-on-failed', { routeId, why: one.problem.why });
    } finally {
      one.work = null;
      if (!closed) {
        hosts.publish(routeId);
        publishAccount();
        if (!one.problem) void read(routeId);
      }
    }
  }

  async function setSwitch(routeId: string, on: boolean, confirmed: boolean): Promise<HostSyncReply<{ hostTold?: boolean; serviceTold?: boolean }>> {
    const facts = hosts.facts(routeId);
    if (!facts) return { ok: false, why: 'failed' };
    const mine = current();
    if (!mine) return { ok: false, why: 'notSignedIn' };
    const one = knownOf(routeId);
    const relay = relayOf(facts.record);
    if (on) {
      try { if (!(await serves(mine))) return { ok: false, why: 'notServed' }; } catch (error) { return { ok: false, ...problemOf(error) }; }
      if (!sshOf(facts.record)) return { ok: false, why: 'needsSsh' };
      try { hosts.setSync(routeId, { wanted: true }); } catch (error) { return { ok: false, why: 'notSaved', quote: errorText(error) }; }
      one.problem = null;
      one.duplicated = null;
      hosts.syncChanged(routeId);
      const now_ = hosts.facts(routeId);
      if (now_?.state === 'ready' && now_.ways?.inUse === 'ssh') void turnOn(routeId);
      return { ok: true };
    }
    if (!relay) return { ok: true };
    if (asksBeforeOff(facts) && !confirmed) return { ok: false, why: 'confirm' };
    const link = usableLink(facts.record, mine);
    one.work = 'turningOff';
    try {
      // First: off here is what the person asked for, whoever else can be told.
      try { hosts.setSync(routeId, { wanted: false, ...(sshOf(facts.record) || !relay.link ? {} : { link: relay.link }) }); } catch (error) { return { ok: false, why: 'notSaved', quote: errorText(error) }; }
      one.problem = null;
      endCode(one);
      hosts.publish(routeId);
      if (!link) return { ok: true };
      let hostTold = false;
      if (facts.state === 'ready') {
        try { await hosts.request(routeId, { type: 'setRelay', on: false }); hostTold = true; } catch (error) { log('remote-hosts:sync-off-host', { routeId, error: errorText(error) }); }
      }
      let serviceTold = false;
      try {
        await mine.service.remove(link.keyId);
        serviceTold = true;
        mine.enrolled = mine.enrolled.filter((host) => host.keyId !== link.keyId);
      } catch (error) { log('remote-hosts:sync-off-service', { routeId, error: errorText(error) }); }
      log('remote-hosts:sync-off', { routeId, hostTold, serviceTold });
      return { ok: true, hostTold, serviceTold };
    } finally {
      one.work = null;
      one.list = null;
      if (!closed) {
        hosts.syncChanged(routeId);
        publishDevices(routeId);
        publishAccount();
        void read(routeId);
      }
    }
  }

  /** ssh is not carrying the host now, and sync is. */
  const asksBeforeOff = (facts: HostConnectionFacts) => facts.ways?.inUse === 'sync';

  // -------------------------------------------------------------------------
  // The line on the card
  // -------------------------------------------------------------------------

  function viewOf(record: HostRecord, facts: HostConnectionFacts): HostSyncView | null {
    const relay = relayOf(record);
    const ssh = sshOf(record) !== null;
    const one = known.get(record.hostKey);
    const account = deps.account();
    const view = (state: HostSyncView['state'], on: boolean | null, more: Partial<HostSyncView> = {}): HostSyncView => ({
      state, on, asksBeforeOff: on === true && asksBeforeOff(facts), devices: false, canAskToJoin: false, ...(relay?.link ? { keyId: relay.link.keyId } : {}), ...more,
    });
    if (account === undefined) return null;
    if (account === null) return relay && (relay.wanted || !ssh) ? view('signedOut', null) : null;
    const mine = current();
    if (!mine) return null;
    const offered = mine.serves === 'yes';
    if (relay?.removed) {
      if (!offered && ssh) return null;
      return view('removed', ssh ? false : null, { removed: relay.removed, canAskToJoin: offered && !ssh });
    }
    const side = one?.side;
    if (!relay?.wanted) {
      // A host with no ssh that was turned off here: its own terminal is the way back.
      if (relay?.link && !ssh) return view(one?.work === 'turningOff' ? 'connecting' : 'offOnHost', null);
      // Offered only for a host that said it has it.
      return offered && one?.offers ? view('off', false) : null;
    }
    if (mine.serves === 'no') return view('notServed', null);
    if (one?.problem) return one.problem.why === 'keyProblem' ? view('keyProblem', false, { quote: one.problem.quote }) : view('turnOnFailed', true, { reason: one.problem.why, ...(one.problem.quote ? { quote: one.problem.quote } : {}) });
    if (one?.work === 'turningOn') return view('turningOn', true);
    if (side?.kind === 'tooOld') return view('tooOld', true);
    if (side?.kind === 'unusable' && facts.state === 'ready') return view('cannotBeUsed', true, { quote: side.quote });
    if (!relay.link) return view(facts.state === 'ready' && side ? 'turningOn' : 'whenReached', true);
    if (!usableLink(record, mine)) return view('otherAccount', null);
    const devices = facts.state === 'ready' && one?.list != null;
    if (one?.duplicated) return view('duplicated', true, { kept: one.duplicated.kept, devices });
    if (facts.ways?.inUse === 'sync') return view('inUse', true, { devices });
    if (facts.state === 'ready' && side?.kind === 'ok') {
      const { on, state, code, detail } = side.identity.relay;
      if (!on) return view('offOnHost', false);
      if (state === 'stopped') return code === 'replacedByCopy' ? view('replacedByCopy', true, { devices }) : view('cannotBeUsed', true, { devices, ...(detail ? { quote: detail.replace(OWN_PREFIX, '') } : {}) });
      return view(state === 'connected' ? 'ready' : 'turningOn', true, { devices });
    }
    if (one?.notEnrolled) return view('offOnHost', ssh ? false : null);
    const way = facts.ways?.sync;
    if (way?.state === 'failed') return view('notAnswering', true, { ...(way.since !== undefined ? { since: way.since } : {}), failure: way.failure?.code });
    try { deps.key.existing(); } catch (error) { return view('keyProblem', ssh ? false : null, { quote: errorText(error) }); }
    return view(facts.state === 'ready' ? 'ready' : 'connecting', true);
  }

  function noWay(record: HostRecord): HostRouteError {
    const { label } = record;
    const relay = relayOf(record);
    const mine = current();
    const why = relay?.removed ? 'removed'
      : !relay?.wanted ? 'offOnHost'
      : !mine ? 'signedOut'
      : mine.serves === 'no' ? 'notServed'
      : relay.link && !usableLink(record, mine) ? 'otherAccount'
      : 'keyProblem';
    const words = relay?.link ? syncNoWay(why, label) : { message: hostNotReachableHere(label), action: '' };
    return new HostRouteError({ code: 'hostRefused', ...words, transient: false });
  }

  // -------------------------------------------------------------------------
  // Devices
  // -------------------------------------------------------------------------

  /** Who did it, when a device did: its name, which may be empty, and always its fingerprint. */
  const byOf = (by: HostDeviceName | undefined): { by?: string; byFingerprint?: string } => (by ? { by: by.name, byFingerprint: by.fingerprint } : {});

  const endsAt = (one: Known, inMs: number) => now() + Math.max(0, one.listedAt + inMs - clock.now());

  function requestView(link: HostSyncLink, request: HostJoinRequest, end: number): HostJoinRequestView | null {
    const hostKey = decodeRelayPublicKey(link.noisePublicKey);
    const code = hostKey && joinCodeOf(hostKey, request);
    // Shown by the key it came with, never by the fingerprint somebody says it has.
    const key = decodeRelayPublicKey(request.key);
    return code && key ? { requestId: request.requestId, name: cleanDeviceName(request.name), fingerprint: relayFingerprint(key), kind: request.kind, code, endsAt: end } : null;
  }

  function devicesView(routeId: string): HostDevicesView | null {
    const one = known.get(routeId);
    const facts = hosts.facts(routeId);
    const link = facts && usableLink(facts.record, current());
    if (!one || !facts || !link || !one.list || facts.state !== 'ready') return null;
    const own = ownKey();
    const { devices, removed, requests } = one.list;
    const added = (device: HostDevice): HostDeviceChange => ({ at: device.addedAt, what: 'added', device: device.name, fingerprint: device.fingerprint, how: device.how, ...byOf(device.addedBy) });
    const changes = removed && [
      ...devices.map(added),
      ...removed.flatMap((device): HostDeviceChange[] => [added(device), { at: device.removedAt, what: 'removed', device: device.name, fingerprint: device.fingerprint, how: device.how, ...byOf(device.removedBy) }]),
    ].sort((a, b) => b.at - a.at);
    return {
      routeId,
      devices: devices.map((device) => ({
        key: device.key, fingerprint: device.fingerprint, name: device.name, kind: device.kind, addedAt: device.addedAt, how: device.how,
        ...(device.addedBy ? { addedBy: device.addedBy.name, addedByFingerprint: device.addedBy.fingerprint } : {}), connected: device.connected, thisComputer: device.key === own,
      })),
      ...(changes ? { changes } : {}),
      requests: requests.flatMap((request) => requestView(link, request, endsAt(one, request.expiresInMs)) ?? []),
      code: one.code?.view ?? null,
      asksBeforeRemoving: devices.length <= 1 && facts.ways?.inUse !== 'ssh',
    };
  }

  function publishDevices(routeId: string): void {
    if (closed) return;
    const facts = hosts.facts(routeId);
    if (!facts) return;
    deps.publishDevices(devicesView(routeId) ?? { routeId, devices: [], requests: [], code: null, asksBeforeRemoving: false });
  }

  /** What a list that was just read brings: requests nobody was told of, and whether the code shown here was used. */
  function noteList(routeId: string, one: Known): void {
    const facts = hosts.facts(routeId);
    const link = facts && usableLink(facts.record, current());
    if (!facts || !link || !one.list) return;
    for (const request of one.list.requests) {
      const view = one.told.has(request.requestId) ? null : requestView(link, request, 0);
      if (!view) continue;
      one.told.add(request.requestId);
      log('remote-hosts:join-requested', { routeId });
      try { deps.notifyJoin({ routeId, label: facts.record.label, device: view.name, fingerprint: view.fingerprint }); } catch (error) { log('remote-hosts:notify-failed', { error: errorText(error) }); }
    }
    const used = usedBy(one);
    if (used && one.code) { one.code.limit.clear(); one.code.view = { state: 'used', device: used.name, fingerprint: used.fingerprint }; }
  }

  /** The device that came in with the code made here. A host names who made the code, but not one made over ssh. */
  function usedBy(one: Known): HostDevice | null {
    const { code, list } = one;
    if (!code || code.view.state !== 'shown' || !list) return null;
    const own = ownKey();
    return list.devices.find((device) => device.how === 'code' && device.addedAt >= code.made && (code.way === 'ssh' ? device.addedBy === undefined : device.addedBy?.key === own)) ?? null;
  }

  function endCode(one: Known): void {
    one.code?.limit.clear();
    one.code = null;
  }

  function onDevicesChanged(routeId: string, change: HostDevicesChangedFrame): void {
    const facts = hosts.facts(routeId);
    if (!facts || !usableLink(facts.record, current())) return;
    const one = knownOf(routeId);
    const own = ownKey();
    const { device, by } = change;
    if (device && change.reason === 'removed') {
      const mine = one.removing.has(`${device.key} ${device.addedAt}`);
      if (device.key === own) { if (!mine) markRemoved(routeId, byOf(by)); return; }
      if (!mine && by?.key !== own) deps.publishNotice({ routeId, label: facts.record.label, what: 'removed', device: device.name, fingerprint: device.fingerprint, ...byOf(by) });
    }
    if (device && change.reason === 'added' && device.key !== own && device.addedBy?.key !== own && !(one.code?.view.state === 'shown' && device.how === 'code' && !device.addedBy)) {
      deps.publishNotice({ routeId, label: facts.record.label, what: 'added', device: device.name, fingerprint: device.fingerprint, ...byOf(device.addedBy) });
    }
    void read(routeId);
  }

  async function onHost<T>(routeId: string, run: (one: Known, link: HostSyncLink) => Promise<HostSyncReply<T>>): Promise<HostSyncReply<T>> {
    const facts = hosts.facts(routeId);
    const link = facts && usableLink(facts.record, current());
    if (!facts || !link) return { ok: false, why: current() ? 'failed' : 'notSignedIn' };
    if (facts.state !== 'ready') return { ok: false, why: 'hostNotConnected' };
    try { return await run(knownOf(routeId), link); } catch (error) { return { ok: false, ...problemOf(error) }; }
  }

  async function listNow(routeId: string): Promise<HostDevicesView | null> {
    await read(routeId);
    return devicesView(routeId);
  }

  const devices = (routeId: string) => onHost<{ devices: HostDevicesView }>(routeId, async () => {
    const view = await listNow(routeId);
    return view ? { ok: true, devices: view } : { ok: false, why: 'hostNotConnected' };
  });

  const removeDevice = (routeId: string, { key, addedAt }: { key: string; addedAt: number }, confirmed: boolean) => onHost<{ removed: boolean; device?: string; fingerprint?: string }>(routeId, async (one) => {
    // By the list as it is, not as the page last saw it.
    const before = await listNow(routeId);
    const device = before?.devices.find((other) => other.key === key);
    if (before?.asksBeforeRemoving && !confirmed) return { ok: false, why: 'confirm' };
    const id = `${key} ${addedAt}`;
    one.removing.add(id);
    try {
      const { removed } = await hosts.request<HostRemoveDeviceResult>(routeId, { type: 'removeDevice', key, addedAt });
      if (removed && key === ownKey()) removedSelf(routeId); else await read(routeId);
      return { ok: true, removed, ...(device ? { device: device.name, fingerprint: device.fingerprint } : {}) };
    } finally {
      one.removing.delete(id);
    }
  });

  /** From here, so nobody has to be told. Over ssh the switch is simply off; without ssh the card says how to come back. */
  function removedSelf(routeId: string): void {
    const facts = hosts.facts(routeId);
    if (!facts) return;
    if (!sshOf(facts.record)) { markRemoved(routeId, { self: true }); return; }
    const one = knownOf(routeId);
    try { hosts.setSync(routeId, { wanted: false }); } catch (error) { log('remote-hosts:sync-not-saved', { routeId, error: errorText(error) }); }
    one.list = null;
    endCode(one);
    hosts.syncChanged(routeId);
    publishDevices(routeId);
    publishAccount();
  }

  const wayOf = (routeId: string) => hosts.facts(routeId)?.ways?.inUse ?? null;

  const createCode = (routeId: string) => onHost<{ devices: HostDevicesView }>(routeId, async (one, link) => {
    const way = wayOf(routeId);
    if (!way) return { ok: false, why: 'hostNotConnected' };
    // One at a time here: the last one is ended first, where that can still be done.
    if (one.code?.view.state === 'shown') await cancelCode(routeId);
    await read(routeId);
    const requestId = randomUUID();
    const { token, expiresInMs } = await hosts.request<HostCreateInviteResult>(routeId, { type: 'createInvite', requestId });
    const text = encodeRelayCode({
      kind: 'invite', origin: link.url, roomPath: link.roomPath, hostId: link.hostId, hostName: hosts.facts(routeId)?.record.label || link.hostName,
      noiseKey: decodeRelayPublicKey(link.noisePublicKey)!, keyId: link.keyId, token: Buffer.from(token, 'base64url'),
    }, isLoopbackOrigin(link.url) ? { developerOrigin: link.url } : {});
    const code: Code = {
      requestId, way, made: newestAddedAt(one) + 1, view: { state: 'shown', code: text, endsAt: now() + expiresInMs },
      limit: createDeadline(clock, () => { if (one.code !== code || code.view.state !== 'shown') return; code.view = { state: 'expired' }; publishDevices(routeId); }),
    };
    endCode(one);
    one.code = code;
    code.limit.set(clock.now() + expiresInMs);
    publishDevices(routeId);
    const view = devicesView(routeId);
    return view ? { ok: true, devices: view } : { ok: false, why: 'hostNotConnected' };
  });

  const shownNow = (code: Code): HostCodeView => code.view;

  /** On the host's own clock, which need not agree with this one. */
  const newestAddedAt = (one: Known) => Math.max(0, ...(one.list?.devices ?? []).map((device) => device.addedAt));

  async function cancelCode(routeId: string): Promise<HostSyncReply<CodeCancelled>> {
    const one = known.get(routeId);
    const code = one?.code;
    if (!one || !code) return { ok: true, outcome: 'none' };
    const gone = () => { if (one.code === code) endCode(one); publishDevices(routeId); };
    if (code.view.state !== 'shown') { gone(); return { ok: true, outcome: 'none' }; }
    const { endsAt: end } = code.view;
    // The host ends a code only for whoever made it, and over ssh this computer is not the device it is through sync.
    if (wayOf(routeId) !== code.way) return { ok: true, outcome: 'stillGood', endsAt: end };
    return onHost<CodeCancelled>(routeId, async () => {
      const { cancelled } = await hosts.request<HostCancelInviteResult>(routeId, { type: 'cancelInvite', requestId: code.requestId });
      if (cancelled) { gone(); return { ok: true, outcome: 'cancelled' }; }
      // Run out, or a device used it a moment ago: the list says which.
      await read(routeId);
      const used = shownNow(code);
      if (used.state === 'used') return { ok: true, outcome: 'used', device: used.device, fingerprint: used.fingerprint };
      gone();
      return { ok: true, outcome: 'ended' };
    });
  }

  const answerJoin = (routeId: string, requestId: string, allow: boolean) => onHost<{ outcome: HostResolveJoinResult['outcome'] }>(routeId, async () => {
    try {
      const { outcome } = await hosts.request<HostResolveJoinResult>(routeId, { type: 'resolveJoin', requestId, allow });
      return { ok: true, outcome };
    } finally {
      await read(routeId);
    }
  });

  // -------------------------------------------------------------------------
  // The account
  // -------------------------------------------------------------------------

  function accountView(): AccountSyncView {
    const account = deps.account();
    const mine = account ? current() : null;
    const available = mine?.serves === 'yes';
    let thisComputer: AccountSyncView['thisComputer'] = null;
    if (available) {
      try { const key = deps.key.existing(); if (key) thisComputer = { name: cleanDeviceName(deps.deviceName()), fingerprint: relayFingerprint(key.publicKey) }; } catch { /* a host's own line says it */ }
    }
    const listed = new Set(hosts ? hosts.configured().map((record) => relayOf(record)?.link?.keyId) : []);
    // One reached over ssh with its switch off has a card already.
    const byId = new Set(hosts ? hosts.configured().map((record) => hosts.facts(record.hostKey)?.hostId).filter((id) => typeof id === 'string') : []);
    return {
      available,
      ...(account === undefined || mine?.serves === 'unknown' ? { unknown: true as const } : {}),
      thisComputer,
      hosts: available ? mine!.enrolled.filter((host) => !listed.has(host.keyId) && !byId.has(host.hostId)).map((host): AccountHostView => ({ keyId: host.keyId, name: host.name, fingerprint: relayFingerprint(decodeRelayPublicKey(host.noisePublicKey)!) })) : [],
      join: join.joinView(),
      link: join.linkView(),
    };
  }

  function publishAccount(): void { if (!closed) deps.publishAccount(accountView()); }

  async function look(): Promise<AccountSyncView> {
    const mine = current();
    if (mine) {
      try {
        if (await serves(mine, true)) noteEnrollment(mine);
      } catch (error) { log('remote-hosts:sync-look-failed', { error: errorText(error) }); }
      if (mine === scope && mine.serves === 'yes') {
        for (const one of known.values()) forgetPassing(one);
        // What a host says comes with its own card.
        for (const record of hosts.configured()) void read(record.hostKey);
      }
      publishAccount();
    }
    return accountView();
  }

  function save(link: HostSyncLink): string {
    const records = hosts.configured();
    // A host that is in the list already keeps its place, its folders and its saved requests.
    const same = records.find((record) => relayOf(record)?.link?.keyId === link.keyId) ?? records.find((record) => hosts.facts(record.hostKey)?.hostId === link.hostId);
    const relay = { wanted: true, link };
    let routeId: string;
    if (same) {
      hosts.setSync(same.hostKey, relay);
      routeId = same.hostKey;
    } else {
      routeId = hosts.addLinked({ label: link.hostName || 'Remote host', relay }).routeId;
    }
    const one = knownOf(routeId);
    one.problem = null;
    one.notEnrolled = false;
    one.absenceLookedUp = false;
    hosts.syncChanged(routeId);
    void read(routeId);
    publishAccount();
    return routeId;
  }

  const join = createHostJoin({
    async ready() {
      const mine = current();
      if (!mine) return { ok: false, why: 'notSignedIn' };
      try { if (!(await serves(mine))) return { ok: false, why: 'notServed' }; } catch (error) { return { ok: false, why: problemOf(error).why }; }
      const own = identity();
      if ('error' in own) return { ok: false, why: 'keyProblem' };
      return { ok: true, device: deviceOf(mine), identity: own.key, name: cleanDeviceName(deps.deviceName()), origin: mine.origin, roomPath: mine.roomPath, deviceId: deps.deviceId(mine.account) };
    },
    hold() {
      const mine = current();
      if (!mine) return () => {};
      const holder = {};
      hold(mine, holder);
      return () => release(mine, holder);
    },
    service: { enroll: (host) => { const mine = current(); return mine ? mine.service.enroll(host) : Promise.reject(new SyncServiceError('notSignedIn')); } },
    enrolled: (keyId) => scope?.enrolled.find((host) => host.keyId === keyId),
    save, problemOf, changed: publishAccount, clock, now, log,
  }, () => deps.origin());

  return {
    port: {
      routeFor,
      closeRoute(routeId) { const one = known.get(routeId); if (one) dropRoute(one); },
      noWay, viewOf,
      onConnection(routeId, ready) {
        const one = knownOf(routeId);
        one.look.clear();
        if (ready) {
          one.absenceLookedUp = false;
          one.offers = hosts.facts(routeId)?.capabilities?.includes(RELAY_CAPABILITY) ?? false;
          one.side = null;
          forgetPassing(one);
          void read(routeId);
          return;
        }
        one.list = null;
        publishDevices(routeId);
      },
      onDevicesChanged,
      onGone(routeId) {
        const one = known.get(routeId);
        if (!one) return;
        known.delete(routeId);
        one.look.clear();
        endCode(one);
        dropRoute(one);
        publishAccount();
      },
    },
    attach(to) {
      hosts = to;
      offAccount = deps.onAccountChange(onAccount);
    },
    offered: () => !closed && current()?.serves === 'yes',
    account: accountView, look, setSwitch, devices, removeDevice, createCode, cancelCode, answerJoin, join,
    close() {
      if (closed) return;
      closed = true;
      offAccount();
      join.end();
      for (const one of known.values()) { one.look.clear(); one.code?.limit.clear(); }
      endScope();
    },
  };
}
