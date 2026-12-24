/**
 * The host's relay: whether it is on, who may use it, and every request about
 * either. One of these lives as long as the host process.
 *
 * Off is the state a host starts in and most stay in. Nothing here contacts
 * anything, makes a key or writes a file until someone on the host's own
 * socket, or a device already let in, asks for it.
 *
 * The three files are `relay.json` (the setting), `relay-key.json` and
 * `relay-devices.json`. If any of them cannot be trusted the relay is not
 * used at all, and the rest of the host is unaffected: whatever is wrong here,
 * the host starts and serves its own socket, which is how it is repaired. The
 * same goes for a file that is found wrong later, just before it would be
 * written over, and for a socket library that is not there.
 */

import { randomBytes, createHash } from 'node:crypto';
import {
  RELAY_CAPABILITY,
  RELAY_CODE_TOKEN_BYTES,
  RELAY_CODE_TOKEN_LIFETIME_MS,
  RELAY_DEVICES_CAPABILITY,
  RELAY_DEVICE_ID_PATTERN,
  RELAY_LINK_MAX_TIMEOUT_S,
  RELAY_RESULT_APPROVED,
  RELAY_RESULT_DENIED,
  RELAY_RESULT_EXPIRED,
  cleanDeviceName,
  type HostDeviceRequest,
  type HostDevicesChangedFrame,
  type HostFrame,
  type HostRelayIdentity,
  type HostRelayStatus,
} from '@nimbalyst/collab-protocol';
import { HostOperationError, type HostDeviceConnection, type HostDeviceRequests, type HostPipeOrigin } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createDeadline, systemClock, type Deadline, type RelayClock } from '@nimbalyst/runtime/sync/hostSession/relay/clock';
import { canonicalOrigin, encodeRelayCode, isLoopbackOrigin, isRelayOriginAllowed } from '@nimbalyst/runtime/sync/hostSession/relay/code';
import { encodeRelayPublicKey, relayFingerprint } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { Logger } from '../log.js';
import { createAdmission, parseDeviceFile, requireLocal, type LinkGate } from './admission.js';
import { createChangeGuard } from './change.js';
import { createHostEnrollment, type ChallengeHolder } from './enrollment.js';
import { HostKeys, newHostKeyFile, parseHostKeyFile } from './hostKeys.js';
import { startRelaySession, type RelaySession } from './session.js';
import { loadRelaySockets, type RelaySockets } from './sockets.js';
import { RelayFileError, openStateFile, type StateFile } from './stateFile.js';
import type { LinkOutcome, LinkStarted, RelayResetDone, RelayStatusReport, StartLinkRequest, TerminalFrame, TerminalRequest } from './terminal.js';

/** The relay `link` uses when it is not told another. */
export const DEFAULT_RELAY_ORIGIN = 'https://sync.nimbalyst.com';

/** How long telling the service that an enrollment is over may hold up a command or a stop. Room for one wait of 10 seconds that the service asks for. */
const UNENROLL_LIMIT_MS = 15_000;

const KEY_MISSING = 'relay-key.json is missing. Restore it, or run nimbalyst-node relay reset and add this host again.';
const NOT_ALLOWED = 'relay.json names a relay that is not an https address. Turn the relay on again with the right one, or run nimbalyst-node relay reset.';
const REMOVED = 'This host was removed from the account, so the relay was turned off.';

/** `relay.json`. */
interface RelaySetting {
  format: 1;
  on: boolean;
  origin?: string;
  /** From `link --name`. */
  name?: string;
  /** Why it is off when nobody turned it off. */
  turnedOff?: 'removed';
}

function parseSetting(json: unknown): RelaySetting | null {
  const value = json as Partial<RelaySetting> | null;
  if (typeof value !== 'object' || value === null || value.format !== 1 || typeof value.on !== 'boolean') return null;
  if (value.origin !== undefined && (typeof value.origin !== 'string' || canonicalOrigin(value.origin) !== value.origin)) return null;
  if (value.on && value.origin === undefined) return null;
  if (value.name !== undefined && typeof value.name !== 'string') return null;
  return value as RelaySetting;
}

export interface HostRelayOptions {
  stateDir: string;
  hostId: string;
  hostName: string;
  log: Logger;
  /** One origin on this machine that is allowed besides `https` ones, from the host's config file and checked here. For developing the relay. */
  developerOrigin?: string;
  clock?: RelayClock;
  fetch?: typeof fetch;
  loadSockets?: () => Promise<RelaySockets>;
  random?: () => number;
}

export interface HostRelay extends HostDeviceRequests {
  /** Connects if the setting is on. Only after recovery: a device may ask for anything from then on. */
  start(attach: (pipe: HostPipe, origin: HostPipeOrigin) => void): void;
  close(): Promise<void>;
}

/** One run of `nimbalyst-node link`. */
interface LinkRun {
  connection: HostDeviceConnection;
  /** Aborted when the run ends. */
  starting: AbortController;
  origin: string;
  by: HostKeys;
  /** What the host is called from now on, if this comes to something. */
  name: string;
  limit: Deadline | null;
  /** The device whose request the terminal is showing. */
  requestId: string | null;
  /** The code has been given out, so there may be an enrollment to take back. */
  issued: boolean;
  finished: Promise<void> | null;
}

const DEVICE_REQUESTS = ['getRelayIdentity', 'setRelay', 'listDevices', 'addDevice', 'createInvite', 'cancelInvite', 'resolveJoin', 'removeDevice'] satisfies Array<HostDeviceRequest['type']>;
const TERMINAL_REQUESTS = ['startLink', 'answerLink', 'cancelLink', 'resetRelay', 'relayStatus'] satisfies Array<TerminalRequest['type']>;
const HANDLED: ReadonlySet<string> = new Set([...DEVICE_REQUESTS, ...TERMINAL_REQUESTS]);

export function createHostRelay(options: HostRelayOptions): HostRelay {
  const { stateDir, hostId, log } = options;
  const clock = options.clock ?? systemClock;
  const listeners = new Set<(frame: HostDevicesChangedFrame) => void>();
  /** Pipes attached now, by key. */
  const attached = new Map<string, number>();

  const change = createChangeGuard((error) => log('relay-listener-failed', { error: error instanceof Error ? error.message : String(error) }));

  /** Why the relay is not used. Once set it stays: what is wrong is outside this process, and so is its repair. */
  let problem: string | null = configProblem();
  const files = {
    setting: openFile('relay.json', parseSetting),
    keys: openFile('relay-key.json', parseHostKeyFile),
    devices: openFile('relay-devices.json', parseDeviceFile),
  };
  if (problem) log('relay-unusable', { error: problem });
  /** A moment later, so that whoever asked for what failed has its answer before the pipe it asked on ends. */
  const stopSoon = createDeadline(clock, () => {
    if (link) endLink(link, 'failed', problem!);
    shut();
  });

  let sockets: RelaySockets | null = null;
  let loading: Promise<void> | null = null;
  let keys: HostKeys | null = null;
  let session: RelaySession | null = null;
  let attach: ((pipe: HostPipe, origin: HostPipeOrigin) => void) | null = null;
  let link: LinkRun | null = null;
  let resetting = false;
  const challenge: ChallengeHolder = { held: null };
  let closed = false;
  /** Why it could not be started, when that is nothing `status` can see for itself. */
  let notStarted: string | null = null;

  function configProblem(): string | null {
    const { developerOrigin } = options;
    if (developerOrigin !== undefined && (typeof developerOrigin !== 'string' || !isLoopbackOrigin(developerOrigin))) {
      return 'The relay is not used: relay.developerOrigin in the host\'s config file must be an http origin on this machine, such as http://127.0.0.1:8787. Remove it or correct it, then restart the host.';
    }
    // It names the host in the room and inside every handshake.
    if (!RELAY_DEVICE_ID_PATTERN.test(hostId)) return 'The relay is not used: this host\'s id has characters the relay does not take. Change sync.deviceId in its config file.';
    return null;
  }

  /** Null when it cannot be used, which means that none of them is. The others are read all the same, for `relay status`. */
  function openFile<T>(name: string, parse: (json: unknown) => T | null): StateFile<T> | null {
    const wrong = (error: unknown) => `The relay is not used: ${(error as Error).message}`;
    try {
      return openStateFile(stateDir, name, parse, (error) => breakOff(wrong(error)));
    } catch (error) {
      problem ??= wrong(error);
      return null;
    }
  }

  /** No relay for the rest of this run. */
  function breakOff(why: string): void {
    if (problem) return;
    problem = why;
    log('relay-unusable', { error: why });
    stopSoon.set(clock.now());
  }

  const usable = !problem && files.setting && files.keys && files.devices ? { setting: files.setting, keys: files.keys, devices: files.devices, admission: createAdmission({
    file: files.devices,
    hostKey: () => identity().noise.publicKey,
    clock,
    change,
    pipes: {
      resolve: (pipe, status) => session?.acceptor.resolve(pipe, status) ?? false,
      closeKey: (key, reason) => session?.acceptor.closeKey(key, reason),
      isConnected: (key) => attached.has(key),
    },
    emit(frame) { for (const listener of [...listeners]) listener(frame); },
  }) } : null;

  function requireUsable(): NonNullable<typeof usable> {
    if (problem || !usable) throw new HostOperationError('relayUnusable', problem ?? 'The relay is not used.');
    return usable;
  }

  const setting = (): RelaySetting => files.setting?.value ?? { format: 1, on: false };
  const hostName = () => link?.name || setting().name || options.hostName;

  /** A host that others know has keys. New ones would be a host nobody knows, under this one's name. */
  const keysLost = () => files.keys?.value === null && (setting().on || (files.devices?.value?.devices.length ?? 0) > 0);

  /** Made the first time something needs them. */
  function identity(): HostKeys {
    const { keys: file } = requireUsable();
    if (!keys) {
      if (keysLost()) throw new HostOperationError('relayUnusable', KEY_MISSING);
      if (!file.value) file.write(newHostKeyFile());
      keys = new HostKeys(file.value!);
    }
    return keys;
  }

  // -------------------------------------------------------------------------
  // On and off
  // -------------------------------------------------------------------------

  /** Loads the socket library, once. */
  function prepare(): Promise<void> {
    loading ??= (options.loadSockets ?? loadRelaySockets)().then((loaded) => { sockets = loaded; }, (error: NodeJS.ErrnoException) => {
      breakOff(`The relay is not used: the ws package could not be loaded (${error.code ?? error.message}). Install the host again, then restart it.`);
      throw new HostOperationError('relayUnusable', problem!);
    });
    return loading;
  }

  function open(origin: string): void {
    session = startRelaySession({
      origin, keys: identity(), hostId, hostName, policy: usable!.admission.policy, clock, log,
      prepare,
      socket: (request, events) => sockets!.factory(request, events),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.random ? { random: options.random } : {}),
      challenge,
      awaitingEnrollment: () => link !== null,
      onRemoved,
      onPipe(pipe, peer) {
        const key = encodeRelayPublicKey(peer.key);
        attached.set(key, (attached.get(key) ?? 0) + 1);
        pipe.onClose(() => {
          const left = attached.get(key)! - 1;
          if (left > 0) attached.set(key, left); else attached.delete(key);
        });
        attach!(pipe, { route: 'relay', key: peer.key });
      },
    });
  }

  function shut(): void {
    session?.stop();
    session = null;
  }

  /** Makes what runs match the setting. Never throws: it runs where only the host itself would be hurt by that. */
  function follow(): void {
    notStarted = null;
    try {
      matchSetting();
    } catch (error) {
      notStarted = `The relay could not be started: ${(error as Error).message}`;
      log('relay-not-started', { error: (error as Error).message });
    }
  }

  function matchSetting(): void {
    if (closed || !attach || link || !usable || problem) return;
    const { on, origin } = setting();
    if (!on) { shut(); return; }
    if (session?.origin === origin && session!.status().state !== 'stopped') return;
    shut();
    if (!isAllowed(origin!)) { log('relay-origin-not-allowed', { origin }); return; }
    if (!usable.keys.value) { log('relay-key-missing'); return; }
    open(origin!);
  }

  function onRemoved(): void {
    if (link) { endLink(link, 'failed', 'The host was removed from the account while it waited.'); return; }
    log('relay-removed');
    session = null;
    try {
      change.run(() => usable!.setting.write({ ...setting(), on: false, turnedOff: 'removed' }));
    } catch (error) {
      // Off for this process all the same.
      log('relay-setting-not-written', { error: (error as Error).message });
    }
  }

  function status(): HostRelayStatus {
    const { on, origin, turnedOff } = setting();
    if (link) return { on, origin: link.origin, state: 'linking' };
    const where = origin ? { origin } : {};
    if (problem) return { on, ...where, state: on ? 'stopped' : 'off', detail: problem };
    if (!on) return { on, ...where, state: 'off', ...(turnedOff ? { detail: REMOVED } : {}) };
    if (session) return { on, ...where, ...session.status() };
    return { on, ...where, state: 'stopped', detail: notStarted ?? (!isAllowed(origin!) ? NOT_ALLOWED : usable?.keys.value ? REMOVED : KEY_MISSING) };
  }

  /** What a person sees who looks. It has to work when nothing else here does, and it writes nothing. */
  function report(): RelayStatusReport {
    const why = problem ?? (keysLost() ? KEY_MISSING : null);
    const { setting: settingFile, keys: keyFile, devices: deviceFile } = files;
    const listed = usable?.admission.listDevices() ?? (deviceFile && { devices: (deviceFile.value?.devices ?? []).map((one) => ({ ...one, connected: false })), requests: [] });
    return {
      untouched: !why && !settingFile?.value && !keyFile?.value && !deviceFile?.value,
      ...(why ? { problem: why } : {}),
      ...(settingFile ? { relay: status() } : {}),
      ...(keyFile?.value ? { fingerprint: relayFingerprint((keys ?? new HostKeys(keyFile.value)).noise.publicKey) } : {}),
      ...(listed ? { devices: listed.devices, requests: listed.requests } : {}),
    };
  }

  /** Asked also of the stored one: a file can be edited, and whatever is there would be signed for and told who is here. */
  const isAllowed = (origin: string) => isRelayOriginAllowed(origin, options.developerOrigin);

  /** An origin this host may be pointed at. */
  function requireOrigin(value: unknown): string {
    const origin = typeof value === 'string' ? canonicalOrigin(value) : null;
    if (!origin || !isAllowed(origin)) throw new HostOperationError('invalidRequest', 'A relay is given by its https address, such as https://relay.example.com.');
    return origin;
  }

  /** One thing at a time has the relay to itself. */
  function requireFree(): void {
    if (link) throw new HostOperationError('linkInProgress', 'nimbalyst-node link is running on this host. Finish it or stop it first.');
    if (resetting) throw new HostOperationError('linkInProgress', 'The relay is being reset on this host. Try again in a moment.');
  }

  const setRelay = (origin: HostPipeOrigin | undefined, request: { on: unknown; origin?: unknown }) => change.run(() => {
    const { admission, setting: file } = requireUsable();
    admission.requireMember(origin);
    requireFree();
    const { name, origin: stored } = setting();
    const kept = name ? { name } : {};
    if (request.on === true) {
      const next = requireOrigin(request.origin ?? stored);
      identity();
      if (!setting().on || stored !== next) file.write({ format: 1, on: true, origin: next, ...kept });
      const relay = session?.origin === next && session.status().state !== 'stopped' ? status() : { on: true, origin: next, state: 'connecting' as const };
      // After the reply, which may go out over the connection to another relay that this ends.
      return { result: { relay }, afterReply: follow };
    }
    if (request.on !== false) throw new HostOperationError('invalidRequest', 'setRelay needs to be told on or off.');
    if (setting().on) file.write({ format: 1, on: false, ...(stored ? { origin: stored } : {}), ...kept });
    return { result: { relay: { on: false, ...(stored ? { origin: stored } : {}), state: 'off' as const } }, afterReply: follow };
  });

  /** Ends an enrollment at the service. False when it could not be told in time. */
  async function unenroll(origin: string, by: HostKeys, signal?: AbortSignal): Promise<boolean> {
    const limit = new AbortController();
    signal?.addEventListener('abort', () => limit.abort(signal.reason), { once: true });
    const deadline = createDeadline(clock, () => limit.abort(new Error('The relay did not answer in time.')));
    deadline.set(clock.now() + UNENROLL_LIMIT_MS);
    try {
      await createHostEnrollment({ origin, keys: by, clock, signal: limit.signal, challenge, ...(options.fetch ? { fetch: options.fetch } : {}) }).unenroll();
      return true;
    } catch (error) {
      log('relay-unenroll-failed', { error: (error as Error).message });
      return false;
    } finally {
      deadline.clear();
    }
  }

  // -------------------------------------------------------------------------
  // `nimbalyst-node link`
  // -------------------------------------------------------------------------

  const tell = (run: LinkRun, frame: TerminalFrame) => run.connection.send(frame as unknown as HostFrame);

  /** The checks, and the relay is this command's. */
  const beginLink = (request: StartLinkRequest, connection: HostDeviceConnection): LinkRun => change.run(() => {
    requireUsable();
    requireLocal(connection.origin);
    requireFree();
    if (setting().on) {
      throw new HostOperationError('alreadyLinked', 'This host is already linked. Add a device from one that already has access, or run nimbalyst-node relay reset first.');
    }
    const origin = requireOrigin(request.origin ?? DEFAULT_RELAY_ORIGIN);
    if (typeof request.admitWithoutAsking !== 'boolean' || typeof request.timeoutMs !== 'number' || !(request.timeoutMs > 0) || request.timeoutMs > RELAY_LINK_MAX_TIMEOUT_S * 1_000) {
      throw new HostOperationError('invalidRequest', `link waits for 1 to ${RELAY_LINK_MAX_TIMEOUT_S} seconds.`);
    }
    const name = typeof request.name === 'string' ? cleanDeviceName(request.name) : '';
    link = { connection, starting: new AbortController(), origin, by: identity(), name, limit: null, requestId: null, issued: false, finished: null };
    return link;
  });

  const releaseLink = (run: LinkRun) => change.run(() => { if (link === run) link = null; });

  async function startLink(request: StartLinkRequest, connection: HostDeviceConnection): Promise<LinkStarted> {
    const run = beginLink(request, connection);
    const { origin, by } = run;
    connection.onClose(() => endLink(run, 'cancelled'));
    const requireRunning = () => { if (run.finished) throw new HostOperationError('cancelled', 'link was stopped.'); };
    try {
      await prepare();
      requireRunning();
      // Whoever saw an earlier code can have enrolled this host in their own account since. The code about to be
      // printed would then fail for the person it is for. It also shows, before anything is printed, that the relay answers.
      const cleared = await unenroll(origin, by, run.starting.signal);
      requireRunning();
      const { admission } = requireUsable();
      if (!cleared) throw new HostOperationError('relayUnreachable', `The relay at ${origin} cannot be reached. Check this machine's connection and try again.`);

      const token = randomBytes(RELAY_CODE_TOKEN_BYTES);
      const { fingerprint, bindingSignature } = by.publicIdentity(hostId);
      const code = encodeRelayCode({
        kind: 'terminal', origin, hostId, hostName: hostName(), noiseKey: by.noise.publicKey, signingKey: by.signingPublicKey,
        bindingSignature: Buffer.from(bindingSignature, 'base64url'), token,
      }, { developerOrigin: options.developerOrigin });
      const expiresInMs = Math.min(request.timeoutMs, RELAY_CODE_TOKEN_LIFETIME_MS);
      const until = clock.now() + expiresInMs;
      change.run(() => {
        run.issued = true;
        run.limit = createDeadline(clock, () => endLink(run, 'expired'));
        run.limit.set(until);
        admission.openLink(gateOf(run, createHash('sha256').update(token).digest(), until, !request.admitWithoutAsking));
      });
      open(origin);
      return { code, hostName: hostName(), fingerprint, expiresInMs };
    } catch (error) {
      if (run.issued) endLink(run, 'failed', (error as Error).message); else releaseLink(run);
      throw error;
    }
  }

  const gateOf = (run: LinkRun, digest: Buffer, until: number, ask: boolean): LinkGate => ({
    digest, until, ask,
    onRequest({ requestId, name, fingerprint, kind }) {
      run.requestId = requestId;
      change.later(() => tell(run, { type: 'linkRequest', requestId, name, fingerprint, kind }));
    },
    onRequestGone(requestId) {
      run.requestId = null;
      change.later(() => tell(run, { type: 'linkRequestGone', requestId }));
    },
    // From here the relay stays on. Written before the device is, so that a device on the list always finds the host.
    onAdmitting() { usable!.setting.write({ format: 1, on: true, origin: run.origin, ...(hostName() === options.hostName ? {} : { name: hostName() }) }); },
    // Which also puts the setting back.
    onNotAdmitted: (error) => change.later(() => endLink(run, 'failed', error.message)),
    onAdmitted({ name, fingerprint }) {
      run.limit?.clear();
      run.finished = Promise.resolve();
      link = null;
      change.later(() => {
        log('relay-linked');
        tell(run, { type: 'linkEnded', outcome: 'linked', device: { name, fingerprint } });
      });
    },
  });

  /**
   * The end of a link in which nobody was let in, however it came. It leaves
   * the host as it was: no token, no enrollment, no relay. That includes an
   * enrollment somebody else made with the code.
   */
  function finishLink(run: LinkRun, outcome: Exclude<LinkOutcome, 'linked'>, detail?: string): Promise<void> {
    run.finished ??= (async () => {
      // Nothing was given out yet. `startLink` is still on its way back, and clears up behind itself.
      if (!run.issued) { run.starting.abort(new Error('link was stopped.')); return; }
      run.limit?.clear();
      change.run(() => {
        usable!.admission.closeLink(outcome === 'expired' ? RELAY_RESULT_EXPIRED : RELAY_RESULT_DENIED);
        change.later(shut);
        try {
          if (setting().on) usable!.setting.write({ ...setting(), on: false });
        } catch (error) {
          log('relay-setting-not-written', { error: (error as Error).message });
        }
      });
      const unenrolled = await unenroll(run.origin, run.by);
      releaseLink(run);
      log('relay-link-ended', { outcome, unenrolled });
      tell(run, { type: 'linkEnded', outcome, unenrolled, ...(detail ? { detail } : {}) });
    })();
    return run.finished;
  }

  /** For an end nobody waits for. A failure here must not become the process's. */
  function endLink(run: LinkRun, ...how: [outcome: Exclude<LinkOutcome, 'linked'>, detail?: string]): void {
    finishLink(run, ...how).catch((error: unknown) => {
      releaseLink(run);
      log('relay-link-not-ended', { error: (error as Error).message });
    });
  }

  async function answerLink(connection: HostDeviceConnection, requestId: unknown, allow: unknown): Promise<{ accepted: boolean }> {
    const { admission } = requireUsable();
    requireLocal(connection.origin);
    const run = link;
    // The answer is to one device's request, and nobody else's.
    if (!run || run.finished || run.requestId === null || run.requestId !== requestId || typeof allow !== 'boolean') return { accepted: false };
    if (!allow) { await finishLink(run, 'denied'); return { accepted: true }; }
    try {
      return { accepted: admission.admitLinked(run.requestId) };
    } catch (error) {
      await finishLink(run, 'failed', (error as Error).message);
      return { accepted: true };
    }
  }

  // -------------------------------------------------------------------------
  // `nimbalyst-node relay reset`
  // -------------------------------------------------------------------------

  async function resetRelay(connection: HostDeviceConnection): Promise<RelayResetDone> {
    const { admission, setting: file, keys: keyFile, devices } = requireUsable();
    requireLocal(connection.origin);
    requireFree();
    // Before the account is told anything: a reset that has to be refused halfway would leave a host in pieces.
    for (const one of [file, devices, keyFile]) one.check();
    const { origin } = setting();
    resetting = true;
    try {
      let unenrolled: RelayResetDone['unenrolled'] = 'none';
      if (origin && keyFile.value) unenrolled = isAllowed(origin) && await unenroll(origin, identity()) ? 'done' : 'failed';
      // Off, then nobody on the list, then new keys: stopping after any of them leaves a host that lets nobody in.
      change.run(() => {
        file.write({ format: 1, on: false });
        try {
          admission.clear();
          keyFile.write(newHostKeyFile());
          keys = null;
        } finally {
          change.later(shut);
        }
      });
      log('relay-reset', { unenrolled });
      return { fingerprint: relayFingerprint(identity().noise.publicKey), unenrolled };
    } finally {
      resetting = false;
    }
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  async function run(request: HostDeviceRequest | TerminalRequest, connection: HostDeviceConnection): Promise<{ result: unknown; afterReply?(): void }> {
    const { origin } = connection;
    switch (request.type) {
      case 'getRelayIdentity': {
        const result: HostRelayIdentity = { ...identity().publicIdentity(hostId), hostName: cleanDeviceName(hostName()), relay: status() };
        return { result };
      }
      case 'setRelay': return setRelay(origin, request);
      case 'listDevices': return { result: requireUsable().admission.listDevices() };
      case 'addDevice':
        requireLocal(origin);
        // A list always has keys beside it, so that a list without them means they were lost.
        identity();
        return { result: requireUsable().admission.addDevice(origin, request) };
      case 'createInvite': return { result: requireUsable().admission.createInvite(origin, request.requestId) };
      case 'cancelInvite': return { result: requireUsable().admission.cancelInvite(origin, request.requestId) };
      case 'resolveJoin': return { result: requireUsable().admission.resolveJoin(origin, request) };
      case 'removeDevice': {
        const { result, closePipes } = requireUsable().admission.removeDevice(origin, request);
        return { result, afterReply: closePipes };
      }
      case 'startLink': return { result: await startLink(request, connection) };
      case 'answerLink': return { result: await answerLink(connection, request.requestId, request.allow) };
      case 'cancelLink':
        requireLocal(origin);
        if (link) await finishLink(link, 'cancelled');
        return { result: {} };
      case 'resetRelay': return { result: await resetRelay(connection) };
      case 'relayStatus':
        requireLocal(origin);
        return { result: report() };
      default: throw new HostOperationError('unknownType', 'Unknown request type.');
    }
  }

  return {
    get capabilities() { return problem ? [] : [RELAY_CAPABILITY, RELAY_DEVICES_CAPABILITY]; },
    handles: (type) => HANDLED.has(type),
    async run(request, connection) {
      try {
        return await run(request, connection);
      } catch (error) {
        // Found wrong only now, when it was about to be written over.
        if (error instanceof RelayFileError) throw new HostOperationError('relayUnusable', problem ?? error.message);
        throw error;
      }
    },
    onChanged(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    start(to) {
      attach = to;
      follow();
    },
    async close() {
      if (closed) return;
      closed = true;
      if (link) await finishLink(link, 'cancelled');
      shut();
      stopSoon.clear();
      await sockets?.close();
    },
  };
}
