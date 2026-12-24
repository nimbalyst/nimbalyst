/**
 * The host's place in the relay while it has one: its token, its socket, and
 * the pipes other devices open to it. It lasts from the relay being turned on
 * to it being turned off, through any number of sockets.
 *
 * What the service says decides what happens next. Removed, or never enrolled:
 * stop asking, and say so to the owner, who turns the setting off. A token
 * that ran out: get another. Anything else: try again, more and more rarely.
 */

import {
  RELAY_CLOSE_HOST_REMOVED,
  RELAY_CLOSE_SUPERSEDED,
  RELAY_CLOSE_TOKEN_EXPIRED,
  RELAY_LINK_POLL_MS,
  RELAY_TOKEN_RENEW_AFTER_MS,
  RELAY_TOKEN_REUSE_MIN_LEFT_MS,
  type HostRelayStopCode,
} from '@nimbalyst/collab-protocol';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createRelayAcceptor, type AdmissionPolicy, type RelayAcceptor, type RelayClientPeer } from '@nimbalyst/runtime/sync/hostSession/relay/acceptor';
import { createDeadline, type RelayClock } from '@nimbalyst/runtime/sync/hostSession/relay/clock';
import { createRelayDevice, type RelayAccess } from '@nimbalyst/runtime/sync/hostSession/relay/device';
import type { RelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/link';
import type { Logger } from '../log.js';
import { NotEnrolledError, RelayServiceError, createHostEnrollment, waitFor, type ChallengeHolder } from './enrollment.js';
import type { HostKeys } from './hostKeys.js';

/** Between two attempts to renew a token that still has about an hour left. */
const RENEW_RETRY_MIN_MS = 30_000;
const RENEW_RETRY_MAX_MS = 10 * 60_000;

export interface RelaySessionOptions {
  origin: string;
  keys: HostKeys;
  hostId: string;
  hostName(): string;
  policy: AdmissionPolicy;
  onPipe(pipe: HostPipe, peer: RelayClientPeer): void;
  /** Not enrolled means "not yet": ask again every 5 seconds. */
  awaitingEnrollment(): boolean;
  /** The service says this host is not enrolled. Nothing more is asked after this. */
  onRemoved(): void;
  clock: RelayClock;
  /** Loads what `socket` needs. Waited for before anything is asked of the service, and only then. */
  prepare(): Promise<void>;
  socket: RelaySocketFactory;
  challenge: ChallengeHolder;
  fetch?: typeof fetch;
  random?: () => number;
  log: Logger;
}

export interface RelaySession {
  readonly origin: string;
  readonly acceptor: Pick<RelayAcceptor, 'resolve' | 'closeKey'>;
  status(): { state: 'connecting' | 'connected' | 'stopped'; code?: HostRelayStopCode; detail?: string };
  stop(): void;
}

/** The enrollment is for another host id, which no device could complete a handshake with. */
class OtherHostError extends Error {}

export function startRelaySession(options: RelaySessionOptions): RelaySession {
  const { origin, hostId, clock, log } = options;
  const random = options.random ?? Math.random;
  const ended = new AbortController();
  const enrollment = createHostEnrollment({ origin, keys: options.keys, clock, signal: ended.signal, challenge: options.challenge, ...(options.fetch ? { fetch: options.fetch } : {}) });

  let held: { access: RelayAccess; until: number } | null = null;
  let renewFailures = 0;
  /** Why the last attempt did not work, until one does. */
  let trouble: string | undefined;
  /** Set when it gave up for good. */
  let stoppedFor: { detail: string; code?: HostRelayStopCode } | null = null;

  async function newToken(extendEndpoint?: string): Promise<RelayAccess> {
    const askedAt = clock.now();
    const reply = await enrollment.token(extendEndpoint);
    // Turned off while the answer was on its way: nothing may be set going again.
    ended.signal.throwIfAborted();
    if (reply.hostId !== hostId) throw new OtherHostError('This host is enrolled under another id. Run nimbalyst-node relay reset, then add it again.');
    const access = { origin, roomPath: reply.roomPath, token: reply.token };
    held = { access, until: askedAt + reply.expiresInMs };
    renewFailures = 0;
    renewal.set(askedAt + Math.min(RELAY_TOKEN_RENEW_AFTER_MS, reply.expiresInMs * (5 / 6)));
    return access;
  }

  const renewal = createDeadline(clock, () => {
    newToken(device.link()?.endpoint).catch((error: unknown) => {
      if (ended.signal.aborted) return;
      if (error instanceof NotEnrolledError && !options.awaitingEnrollment()) { removed(); return; }
      log('relay-token-not-renewed', { error: (error as Error).message });
      const base = Math.min(RENEW_RETRY_MAX_MS, RENEW_RETRY_MIN_MS * 2 ** renewFailures);
      renewFailures += 1;
      renewal.set(clock.now() + Math.round(base * (0.5 + random() * 0.5)));
    });
  });

  async function access(): Promise<RelayAccess> {
    await options.prepare();
    // Turned off meanwhile.
    ended.signal.throwIfAborted();
    if (held && held.until - clock.now() > RELAY_TOKEN_REUSE_MIN_LEFT_MS) return held.access;
    for (;;) {
      try {
        return await newToken();
      } catch (error) {
        if (!(error instanceof NotEnrolledError && options.awaitingEnrollment())) throw error;
        await waitFor(clock, RELAY_LINK_POLL_MS, ended.signal);
      }
    }
  }

  function giveUp(why: string, code?: HostRelayStopCode): 'stop' {
    stoppedFor = { detail: why, ...(code ? { code } : {}) };
    log('relay-stopped', { reason: why });
    end();
    return 'stop';
  }

  function removed(): 'stop' {
    giveUp('This host is not enrolled with the relay.');
    options.onRemoved();
    return 'stop';
  }

  const device = createRelayDevice({
    access, kind: 'host', device: hostId, name: options.hostName, socket: options.socket, clock, random, log,
    onDown(info) {
      if ('error' in info) {
        if (info.error instanceof NotEnrolledError) return removed();
        if (info.error instanceof OtherHostError) return giveUp(info.error.message);
        trouble = info.error instanceof RelayServiceError ? info.error.message : 'The relay cannot be reached.';
        return 'retry';
      }
      if (info.code === RELAY_CLOSE_HOST_REMOVED) return removed();
      if (info.refusal === 'notEnrolled') {
        held = null;
        return options.awaitingEnrollment() ? 'retry' : removed();
      }
      // This process names only its own dead sockets, and hears nothing more of those. So this was somebody else with the same key.
      if (info.code === RELAY_CLOSE_SUPERSEDED) return giveUp('Another computer that has a copy of this host\'s files took its place. Stop that one, then restart this host.', 'replacedByCopy');
      if (info.code === RELAY_CLOSE_TOKEN_EXPIRED || info.status === 401) held = null;
      trouble = info.status ? `The relay answered ${info.status}${info.refusal ? ` (${info.refusal})` : ''}.` : 'The connection to the relay ended.';
      return 'retry';
    },
  });
  device.onLink(() => { trouble = undefined; });
  const acceptor = createRelayAcceptor({ relay: device, identity: options.keys.noise, hostName: options.hostName, policy: options.policy, onPipe: options.onPipe, log });

  function end(): void {
    if (ended.signal.aborted) return;
    ended.abort(new Error('The relay was turned off.'));
    renewal.clear();
    // Pipes first, while there is a socket for what they have to say.
    acceptor.close();
    device.stop();
  }

  device.start();
  return {
    origin,
    acceptor,
    status() {
      if (stoppedFor !== null) return { state: 'stopped', ...stoppedFor };
      if (device.link()) return { state: 'connected' };
      return { state: 'connecting', ...(trouble ? { detail: trouble } : {}) };
    },
    stop: end,
  };
}
