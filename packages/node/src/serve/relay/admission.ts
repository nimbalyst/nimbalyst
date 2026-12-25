/**
 * Who is let in: the host's list of devices, and the ways onto it.
 *
 * - On the host's own socket, which ssh also reaches (`addDevice`).
 * - By a token: an invite made by a device that has access, or the one
 *   `nimbalyst-node link` printed.
 * - By asking: a person allows it on a device that has access, after comparing
 *   a code with the new device.
 *
 * Everything here that changes something is one step of the `ChangeGuard`,
 * from its check of who asks to its last write, and tells of it only after.
 *
 * Tokens and requests live in memory. A restart ends all of them.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  RELAY_BAD_CODES_PER_KEY,
  RELAY_BAD_CODES_WINDOW_MS,
  RELAY_CLOSE_REASON_BUSY,
  RELAY_CLOSE_REASON_INVITE_INVALID,
  RELAY_CLOSE_REASON_NORMAL,
  RELAY_CLOSE_REASON_PROTOCOL_ERROR,
  RELAY_CLOSE_REASON_REMOVED,
  RELAY_CODE_TOKEN_BYTES,
  RELAY_CODE_TOKEN_LIFETIME_MS,
  RELAY_JOIN_BUDGET,
  RELAY_JOIN_BUDGET_WINDOW_MS,
  RELAY_JOIN_DENIED_MS,
  RELAY_JOIN_MAX_WAIT_MS,
  RELAY_JOIN_NONCE_BYTES,
  RELAY_MAX_LIVE_INVITES,
  RELAY_NOT_PERMITTED,
  RELAY_RESULT_APPROVED,
  RELAY_RESULT_DENIED,
  RELAY_RESULT_EXPIRED,
  cleanDeviceName,
  type HostAddDeviceResult,
  type HostCancelInviteResult,
  type HostCreateInviteResult,
  type HostDevice,
  type HostDeviceName,
  type HostDevicesChangedFrame,
  type HostJoinOutcome,
  type HostJoinRequest,
  type HostListDevicesResult,
  type HostRemoveDeviceResult,
  type HostRemovedDevice,
  type HostResolveJoinResult,
  type RelayDeviceAddedBy,
  type RelayRefusalReason,
  type RelayResultStatus,
} from '@nimbalyst/collab-protocol';
import { HostOperationError, type HostPipeOrigin } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import type { AdmissionPolicy, AdmissionReply, RelayClientPeer } from '@nimbalyst/runtime/sync/hostSession/relay/acceptor';
import { createDeadline, type Deadline, type RelayClock } from '@nimbalyst/runtime/sync/hostSession/relay/clock';
import { joinCommitment } from '@nimbalyst/runtime/sync/hostSession/relay/join';
import { decodeBase64Url, decodeRelayPublicKey, encodeRelayPublicKey, relayFingerprint } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { ChangeGuard } from './change.js';
import type { StateFile } from './stateFile.js';

/** `relay-devices.json`. */
export interface DeviceFile {
  format: 1;
  /** The newest `addedAt` ever given, removed devices included, so none is given twice. */
  lastAddedAt: number;
  devices: HostDevice[];
  /** Who was taken off the list and by whom, oldest first. Absent in a file from before there was a record. */
  removed?: HostRemovedDevice[];
}

/** What a waiting device is told. One that is gone is told nothing. */
const RESULTS: Record<Exclude<HostJoinOutcome, 'gone'>, RelayResultStatus> = { approved: RELAY_RESULT_APPROVED, denied: RELAY_RESULT_DENIED, expired: RELAY_RESULT_EXPIRED };
const HOW: readonly RelayDeviceAddedBy[] = ['ssh', 'code', 'approval', 'terminal'];
/** Client keys whose wrong tokens are counted, and requests whose outcome is remembered. */
const MAX_REMEMBERED = 256;
/** Removals on record. */
const MAX_REMOVED = 100;

export function parseDeviceFile(json: unknown): DeviceFile | null {
  const file = json as Partial<DeviceFile> | null;
  if (typeof file !== 'object' || file === null || file.format !== 1 || !Number.isSafeInteger(file.lastAddedAt) || !Array.isArray(file.devices)) return null;
  // The fingerprint is what a person goes by, so one that is not its key's is not shown to anybody.
  const isName = (one: Partial<HostDeviceName> | null | undefined) => {
    const key = decodeRelayPublicKey(one?.key);
    return key !== null && one!.fingerprint === relayFingerprint(key) && typeof one!.name === 'string';
  };
  const isDevice = (one: Partial<HostDevice> | null) => isName(one)
    && (one!.kind === 'desktop' || one!.kind === 'mobile') && Number.isSafeInteger(one!.addedAt) && HOW.includes(one!.how!)
    && (one!.addedBy === undefined || isName(one!.addedBy));
  const isRemoved = (one: Partial<HostRemovedDevice> | null) => isDevice(one) && Number.isSafeInteger(one!.removedAt) && (one!.removedBy === undefined || isName(one!.removedBy));
  if (file.removed !== undefined && !(Array.isArray(file.removed) && file.removed.every(isRemoved))) return null;
  if (!file.devices.every(isDevice) || new Set(file.devices.map((one) => one.key)).size !== file.devices.length) return null;
  return file as DeviceFile;
}

/**
 * What `nimbalyst-node link` puts in the way of the ordinary rules while it
 * runs. Its functions are called inside the change they are about, so they put
 * off with `later` whatever they tell anybody.
 */
export interface LinkGate {
  /** SHA-256 of the token in the printed code. */
  digest: Buffer;
  /** On the relay's clock. */
  until: number;
  /** Whether a person at the terminal decides. */
  ask: boolean;
  /** Somebody who has the code is there, and holds this key. */
  onRequest(request: HostDeviceName & { requestId: string; kind: 'desktop' | 'mobile' }): void;
  /** They left before the person answered. */
  onRequestGone(requestId: string): void;
  /** About to let a device in for good. A throw lets nobody in. */
  onAdmitting(): void;
  /** Instead of `onAdmitted`, when it could not be let in after all. */
  onNotAdmitted(error: Error): void;
  /** The gate is gone by then. */
  onAdmitted(device: HostDevice): void;
}

export interface AdmissionOptions {
  file: StateFile<DeviceFile>;
  /** The host's X25519 public key. */
  hostKey(): Uint8Array;
  clock: RelayClock;
  change: ChangeGuard;
  /** The pipes of the current socket. */
  pipes: {
    resolve(pipe: Pick<RelayClientPeer, 'endpoint' | 'pipe'>, status: RelayResultStatus): boolean;
    closeKey(key: Uint8Array, reason: number): void;
    isConnected(key: string): boolean;
  };
  emit(frame: HostDevicesChangedFrame): void;
  now?: () => number;
}

export interface Admission {
  readonly policy: AdmissionPolicy;
  listDevices(): HostListDevicesResult;
  addDevice(origin: HostPipeOrigin | undefined, input: { key: unknown; name: unknown; kind: unknown }): HostAddDeviceResult;
  createInvite(origin: HostPipeOrigin | undefined, requestId: unknown): HostCreateInviteResult;
  /** Only the caller's own: a `requestId` means nothing from anybody else. */
  cancelInvite(origin: HostPipeOrigin | undefined, requestId: unknown): HostCancelInviteResult;
  resolveJoin(origin: HostPipeOrigin | undefined, input: { requestId: unknown; allow: unknown }): HostResolveJoinResult;
  /** `closePipes` is given back so the reply can leave first when a device removes itself. */
  removeDevice(origin: HostPipeOrigin | undefined, input: { key: unknown; addedAt: unknown }): { result: HostRemoveDeviceResult; closePipes(): void };
  /** Throws `notPermitted` for a caller that may not change this host. */
  requireMember(origin: HostPipeOrigin | undefined): void;
  /** The person at the terminal said yes. False when that device is no longer waiting. */
  admitLinked(requestId: string): boolean;

  // Parts of a change that is under way.

  openLink(gate: LinkGate): void;
  /** The code is worth nothing any more, and a device that waits is told so. */
  closeLink(status: RelayResultStatus): void;
  /** Everybody out, for `relay reset`. */
  clear(): void;
}

/** Throws `notPermitted` for a pipe that is not on the host's own socket. */
export function requireLocal(origin: HostPipeOrigin | undefined): void {
  if (origin?.route !== 'local') throw new HostOperationError(RELAY_NOT_PERMITTED, 'This can only be done on the host itself or over SSH.');
}

interface Invite {
  requestId: string;
  /** Kept while the invite lives, only so that asking again gives the same one. */
  token: string;
  digest: Buffer;
  until: number;
  /** Absent: made on the host itself. */
  creator?: HostDeviceName;
}

interface Waiting {
  peer: RelayClientPeer;
  name: HostDeviceName;
  requesterNonce: string;
  hostNonce: string;
  until: number;
  limit: Deadline;
}

/** What `onHello` hands to `onOpen`. It names the request, which the key alone does not. */
type HelloState =
  | { kind: 'join'; requestId: string; nonce: Buffer; until: number }
  | { kind: 'link'; requestId: string }
  | { kind: 'direct' };

const invalid = (message: string) => new HostOperationError('invalidRequest', message);
const digestOf = (token: Uint8Array) => createHash('sha256').update(token).digest();

export function createAdmission(options: AdmissionOptions): Admission {
  const { file, clock, change, pipes } = options;
  const emit = (frame: HostDevicesChangedFrame) => change.later(() => options.emit(frame));
  const wallClock = options.now ?? Date.now;

  let invites: Invite[] = [];
  const waiting = new Map<string, Waiting>();
  /** How requests ended, oldest first, for a second answer. */
  const outcomes = new Map<string, HostJoinOutcome>();
  /** Keys a person said no to, and until when. */
  const denied = new Map<string, number>();
  /** When each of the host's nonces for a request to join was given out. */
  let joins: number[] = [];
  /** Wrong tokens by client key, least recent first. */
  const wrongTokens = new Map<string, number[]>();
  let link: LinkGate | null = null;
  /** At most one, whoever else has the code. */
  let linkRequest: { requestId: string; peer: RelayClientPeer } | null = null;

  const devices = () => file.value?.devices ?? [];
  const removals = () => file.value?.removed ?? [];
  const find = (key: string) => devices().find((one) => one.key === key);
  const listed = (key: Uint8Array) => find(encodeRelayPublicKey(key));
  const nameOf = (key: Uint8Array, name: string): HostDeviceName => ({ key: encodeRelayPublicKey(key), fingerprint: relayFingerprint(key), name: cleanDeviceName(name) });

  /** Read again for every request: the pipe may be older than the removal of its key. */
  function requireMember(origin: HostPipeOrigin | undefined): HostDeviceName | undefined {
    if (origin?.route === 'local') return undefined;
    const device = origin && listed(origin.key);
    if (!device) throw new HostOperationError(RELAY_NOT_PERMITTED, 'This device is not on the host\'s list of devices.');
    const { key, fingerprint, name } = device;
    return { key, fingerprint, name };
  }

  // -------------------------------------------------------------------------
  // The list
  // -------------------------------------------------------------------------

  /** The rest of the change this is part of follows before anybody hears of the device. */
  function add(who: HostDeviceName, kind: 'desktop' | 'mobile', how: RelayDeviceAddedBy, addedBy: HostDeviceName | undefined): { device: HostDevice; added: boolean } {
    const existing = find(who.key);
    if (existing) return { device: existing, added: false };
    // Never twice the same, also when the wall clock went back.
    const addedAt = Math.max(wallClock(), (file.value?.lastAddedAt ?? 0) + 1);
    const device: HostDevice = { ...who, kind, addedAt, how, ...(addedBy ? { addedBy } : {}) };
    file.write({ format: 1, lastAddedAt: addedAt, devices: [...devices(), device], removed: removals() });
    denied.delete(who.key);
    emit({ type: 'devicesChanged', reason: 'added', device });
    return { device, added: true };
  }

  /** Off the list and into the record, in one write. `by` is absent for what is done on the host itself. */
  function takeOff(gone: readonly HostDevice[], by: HostDeviceName | undefined): void {
    const entries = gone.map((one): HostRemovedDevice => ({ ...one, removedAt: wallClock(), ...(by ? { removedBy: by } : {}) }));
    file.write({ format: 1, lastAddedAt: file.value!.lastAddedAt, devices: devices().filter((one) => !gone.includes(one)), removed: [...removals(), ...entries].slice(-MAX_REMOVED) });
  }

  const tellRemoved = (device: HostDevice, by?: HostDeviceName) => emit({ type: 'devicesChanged', reason: 'removed', device, ...(by ? { by } : {}) });

  // -------------------------------------------------------------------------
  // Tokens
  // -------------------------------------------------------------------------

  const liveInvites = () => invites.filter((one) => clock.now() < one.until);

  const inviteOf = (creator: HostDeviceName | undefined, requestId: string) => liveInvites().find((one) => one.requestId === requestId && one.creator?.key === creator?.key);

  /** What a presented token is good for now. Every live one is compared, whether or not one has matched. */
  function tokenFor(presented: string | undefined): Invite | LinkGate | null {
    const token = decodeBase64Url(presented, RELAY_CODE_TOKEN_BYTES);
    if (!token) return null;
    const digest = digestOf(token);
    let found: Invite | LinkGate | null = null;
    for (const one of [...liveInvites(), ...(link && clock.now() < link.until ? [link] : [])]) {
      if (timingSafeEqual(one.digest, digest)) found = one;
    }
    return found;
  }

  const isLink = (one: Invite | LinkGate): one is LinkGate => one === link;

  function recentWrongTokens(key: string): number[] {
    return (wrongTokens.get(key) ?? []).filter((at) => clock.now() - at < RELAY_BAD_CODES_WINDOW_MS);
  }

  function countWrongToken(key: string): void {
    const times = [...recentWrongTokens(key), clock.now()];
    wrongTokens.delete(key);
    wrongTokens.set(key, times);
    if (wrongTokens.size > MAX_REMEMBERED) wrongTokens.delete(wrongTokens.keys().next().value!);
  }

  // -------------------------------------------------------------------------
  // Requests to join
  // -------------------------------------------------------------------------

  const requestOf = (requestId: string, one: Waiting): HostJoinRequest => ({
    requestId, ...one.name, kind: one.peer.kind, requesterNonce: one.requesterNonce, hostNonce: one.hostNonce, expiresInMs: Math.max(0, Math.ceil(one.until - clock.now())),
  });

  const isDenied = (key: string) => (denied.get(key) ?? -Infinity) > clock.now();

  function finishJoin(requestId: string, outcome: HostJoinOutcome): void {
    const one = waiting.get(requestId);
    if (!one) return;
    one.limit.clear();
    const request = requestOf(requestId, one);
    waiting.delete(requestId);
    outcomes.set(requestId, outcome);
    if (outcomes.size > MAX_REMEMBERED) outcomes.delete(outcomes.keys().next().value!);
    if (outcome !== 'gone') change.later(() => pipes.resolve(one.peer, RESULTS[outcome]));
    emit({ type: 'devicesChanged', reason: 'joinResolved', request, outcome });
  }

  /** A host nonce for one request, or null when this window's are gone. Spent here, whatever becomes of the handshake. */
  function takeJoin(): Buffer | null {
    joins = joins.filter((at) => clock.now() - at < RELAY_JOIN_BUDGET_WINDOW_MS);
    if (joins.length >= RELAY_JOIN_BUDGET) return null;
    joins.push(clock.now());
    return randomBytes(RELAY_JOIN_NONCE_BYTES);
  }

  function openJoin(peer: RelayClientPeer, commit: string, opening: Uint8Array, state: Extract<HelloState, { kind: 'join' }>): 'wait' | { close: number } {
    const expected = joinCommitment(options.hostKey(), peer.key, opening);
    const committed = decodeBase64Url(commit, expected.length);
    if (!committed || !timingSafeEqual(committed, expected)) return { close: RELAY_CLOSE_REASON_PROTOCOL_ERROR };
    // A person can have said no to this device since message 2, on another request of its.
    if (isDenied(encodeRelayPublicKey(peer.key))) return { close: RELAY_CLOSE_REASON_NORMAL };
    const { requestId, until, nonce } = state;
    const limit = createDeadline(clock, () => change.run(() => finishJoin(requestId, 'expired')));
    const one: Waiting = { peer, name: nameOf(peer.key, peer.name), requesterNonce: Buffer.from(opening).toString('base64url'), hostNonce: nonce.toString('base64url'), until, limit };
    waiting.set(requestId, one);
    limit.set(until);
    emit({ type: 'devicesChanged', reason: 'joinRequested', request: requestOf(requestId, one) });
    return 'wait';
  }

  // -------------------------------------------------------------------------
  // `nimbalyst-node link`
  // -------------------------------------------------------------------------

  /** By a yes at the terminal, by `--yes`, or because the device had access already. The link is over either way. */
  function admitByLink(gate: LinkGate, who: HostDeviceName, kind: 'desktop' | 'mobile'): void {
    let device: HostDevice;
    try {
      gate.onAdmitting();
      ({ device } = add(who, kind, 'terminal', undefined));
    } catch (error) {
      gate.onNotAdmitted(error as Error);
      throw error;
    }
    link = null;
    linkRequest = null;
    gate.onAdmitted(device);
  }

  // -------------------------------------------------------------------------
  // The acceptor's questions
  // -------------------------------------------------------------------------

  const policy: AdmissionPolicy = {
    isAdmitted: (key) => listed(key) !== undefined,

    // May be a replay: nothing here but the counters that limit how often it answers.
    onHello(peer, payload) {
      const key = encodeRelayPublicKey(peer.key);
      const refused = (reason: RelayRefusalReason) => ({ reply: { result: 'refused' as const, reason } });
      const answer = (reply: AdmissionReply, state: HelloState) => ({ reply, state });

      if (payload.join) {
        // A device on the list too: it asks because it does not know this host's key, and only the comparison shows it that.
        if (isDenied(key)) return refused('denied');
        const nonce = takeJoin();
        if (!nonce) return refused('busy');
        const requestId = randomUUID();
        return answer(
          { result: 'pending', requestId, expiresInMs: RELAY_JOIN_MAX_WAIT_MS, nonce: nonce.toString('base64url') },
          { kind: 'join', requestId, nonce, until: clock.now() + RELAY_JOIN_MAX_WAIT_MS },
        );
      }
      // Before the token: a device whose reply was lost comes back with one that is used up.
      if (find(key)) return answer({ result: 'ok' }, { kind: 'direct' });
      if (!payload.admit) return refused('notAllowed');
      if (recentWrongTokens(key).length >= RELAY_BAD_CODES_PER_KEY) return refused('busy');
      const token = tokenFor(payload.admit.token);
      if (!token) { countWrongToken(key); return refused('inviteInvalid'); }
      if (isLink(token) && token.ask) {
        if (linkRequest) return refused('busy');
        const requestId = randomUUID();
        return answer({ result: 'pending', requestId, expiresInMs: Math.max(1, Math.floor(token.until - clock.now())) }, { kind: 'link', requestId });
      }
      return answer({ result: 'ok' }, { kind: 'direct' });
    },

    onOpen: (peer, payload, openBody, state) => change.run(() => {
      const hello = state as HelloState;
      if (hello.kind === 'join') return openJoin(peer, payload.join!.commit, openBody, hello);
      const token = tokenFor(payload.admit?.token);
      if (hello.kind === 'link') {
        if (!token || !isLink(token)) return { close: RELAY_CLOSE_REASON_INVITE_INVALID };
        if (linkRequest) return { close: RELAY_CLOSE_REASON_BUSY };
        linkRequest = { requestId: hello.requestId, peer };
        token.onRequest({ requestId: hello.requestId, ...nameOf(peer.key, peer.name), kind: peer.kind });
        return 'wait';
      }
      const known = listed(peer.key);
      if (known) {
        // The device `link` was run for had access already. That is what the person wanted, and nothing has to be asked.
        if (token && isLink(token)) admitByLink(token, nameOf(peer.key, peer.name), peer.kind);
        return 'attach';
      }
      // Removed since message 2, or the token was used or ran out.
      if (!payload.admit) return { close: RELAY_CLOSE_REASON_REMOVED };
      if (!token) return { close: RELAY_CLOSE_REASON_INVITE_INVALID };
      const who = nameOf(peer.key, peer.name);
      if (isLink(token)) {
        admitByLink(token, who, peer.kind);
      } else {
        // Used up only once the device is on the list.
        add(who, peer.kind, 'code', token.creator);
        invites = invites.filter((one) => one !== token);
      }
      return 'attach';
    }),

    onWaitingEnd: (_peer, state) => change.run(() => {
      const { kind, requestId } = state as Extract<HelloState, { requestId: string }>;
      if (kind === 'join') { finishJoin(requestId, 'gone'); return; }
      if (linkRequest?.requestId !== requestId) return;
      linkRequest = null;
      link?.onRequestGone(requestId);
    }),
  };

  return {
    policy,
    requireMember(origin) { requireMember(origin); },

    listDevices: () => ({
      devices: devices().map((one) => ({ ...one, connected: pipes.isConnected(one.key) })),
      requests: [...waiting].map(([requestId, one]) => requestOf(requestId, one)),
      invites: liveInvites().length,
      removed: [...removals()],
    }),

    addDevice: (origin, { key, name, kind }) => change.run(() => {
      requireLocal(origin);
      const raw = decodeRelayPublicKey(key);
      if (!raw || typeof name !== 'string' || (kind !== 'desktop' && kind !== 'mobile')) throw invalid('addDevice needs a public key, a name and a kind.');
      return add(nameOf(raw, name), kind, 'ssh', undefined);
    }),

    createInvite: (origin, requestId) => change.run(() => {
      const creator = requireMember(origin);
      if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 128) throw invalid('createInvite needs a requestId.');
      const live = liveInvites();
      let invite = inviteOf(creator, requestId);
      if (!invite) {
        if (live.length >= RELAY_MAX_LIVE_INVITES) throw new HostOperationError('tooManyInvites', `${RELAY_MAX_LIVE_INVITES} codes for this host can be used now. Use one, or wait until one runs out.`);
        const token = randomBytes(RELAY_CODE_TOKEN_BYTES);
        invite = { requestId, token: token.toString('base64url'), digest: digestOf(token), until: clock.now() + RELAY_CODE_TOKEN_LIFETIME_MS, ...(creator ? { creator } : {}) };
        invites = [...live, invite];
      }
      return { token: invite.token, expiresInMs: Math.max(1, Math.floor(invite.until - clock.now())) };
    }),

    cancelInvite: (origin, requestId) => change.run(() => {
      const creator = requireMember(origin);
      if (typeof requestId !== 'string') throw invalid('cancelInvite needs a requestId.');
      const invite = inviteOf(creator, requestId);
      invites = invites.filter((one) => one !== invite);
      return { cancelled: invite !== undefined };
    }),

    resolveJoin: (origin, { requestId, allow }) => change.run(() => {
      const by = requireMember(origin);
      if (typeof requestId !== 'string' || typeof allow !== 'boolean') throw invalid('resolveJoin needs a requestId and whether to allow it.');
      const one = waiting.get(requestId);
      if (one) {
        if (allow) {
          // On the list before the device is told. If that cannot be written, the request goes on waiting.
          add(one.name, one.peer.kind, 'approval', by);
        } else {
          for (const [key, until] of denied) if (until <= clock.now()) denied.delete(key);
          denied.set(one.name.key, clock.now() + RELAY_JOIN_DENIED_MS);
        }
        finishJoin(requestId, allow ? 'approved' : 'denied');
      }
      const outcome = outcomes.get(requestId);
      if (!outcome) throw new HostOperationError('unknownJoinRequest', 'This host has no such request.');
      return { outcome };
    }),

    removeDevice: (origin, { key, addedAt }) => change.run(() => {
      const by = requireMember(origin);
      if (typeof key !== 'string' || typeof addedAt !== 'number') throw invalid('removeDevice needs the key and addedAt of an entry.');
      const device = find(key);
      if (!device || device.addedAt !== addedAt) return { result: { removed: false }, closePipes() {} };
      const closePipes = () => pipes.closeKey(decodeRelayPublicKey(key)!, RELAY_CLOSE_REASON_REMOVED);
      const gone = () => {
        invites = invites.filter((one) => one.creator?.key !== key);
        tellRemoved(device, by);
      };
      try {
        takeOff([device], by);
      } catch (error) {
        // Written, and only not certain to outlive a power loss: the device is off the list, so it is off the host.
        if (!find(key)) { gone(); change.later(closePipes); }
        throw error;
      }
      gone();
      return { result: { removed: true }, closePipes };
    }),

    admitLinked: (requestId) => change.run(() => {
      const request = linkRequest;
      if (!link || request?.requestId !== requestId) return false;
      const { peer } = request;
      admitByLink(link, nameOf(peer.key, peer.name), peer.kind);
      change.later(() => pipes.resolve(peer, RELAY_RESULT_APPROVED));
      return true;
    }),

    openLink(gate) {
      change.require();
      link = gate;
      linkRequest = null;
    },

    closeLink(status) {
      change.require();
      const request = linkRequest;
      link = null;
      linkRequest = null;
      if (request) change.later(() => pipes.resolve(request.peer, status));
    },

    clear() {
      change.require();
      const removed = devices();
      invites = [];
      for (const requestId of [...waiting.keys()]) finishJoin(requestId, 'denied');
      denied.clear();
      if (removed.length === 0) return;
      takeOff(removed, undefined);
      for (const device of removed) tellRemoved(device);
    },
  };
}
