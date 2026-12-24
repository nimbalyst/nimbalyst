/**
 * A device's place in the relay: one socket at a time, opened again when it
 * drops. Every pipe a device has, to however many hosts or clients, shares it.
 *
 * What a drop means is the owner's to say (`onDown`): a host that was removed
 * stops, everything else is tried again on a schedule.
 */

import { RELAY_CLOSE_HOST_REMOVED, RELAY_CLOSE_SUPERSEDED, type RelayDeviceKind } from '@nimbalyst/collab-protocol';

import { createDeadline, systemClock, type RelayClock } from './clock';
import { RelayLinkError, openRelayLink, type RelayLink, type RelaySocketClose, type RelaySocketFactory } from './link';
import { RELAY_SOCKET_RETRY_MAX_MS, RELAY_SOCKET_RETRY_MIN_MS, RELAY_SOCKET_STABLE_MS } from './policy';

export interface RelayAccess {
  origin: string;
  roomPath: string;
  token: string;
}

export interface RelayDeviceOptions {
  /** Asked before every connect, so a token can be renewed. A rejection is a failed connect. */
  access(): Promise<RelayAccess>;
  device: string;
  kind: RelayDeviceKind;
  name(): string;
  /** Read at each connect: a user's device states it only while it can be reached as a host. */
  noiseKey?(): Uint8Array | undefined;
  socket: RelaySocketFactory;
  clock?: RelayClock;
  random?: () => number;
  /** The socket closed, or could not be opened. `stop` ends the schedule until `start()`. */
  onDown?(info: RelaySocketClose | { error: Error }): 'retry' | 'stop';
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export interface RelayDevice {
  readonly clock: RelayClock;
  readonly device: string;
  start(): void;
  stop(): void;
  link(): RelayLink | null;
  /** The current socket, or the next one. Rejects when `signal` aborts or the device stops. */
  ready(signal?: AbortSignal): Promise<RelayLink>;
  /** Called with every socket that becomes the current one, and at once with one that already is. */
  onLink(cb: (link: RelayLink) => void): () => void;
  /** Open another socket, under a new endpoint id, then close this one. Pipes on this one end with it. */
  replace(): void;
  /** Find out whether the socket still works, and try at once if there is none. */
  probe(): void;
}

/**
 * A replaced socket was replaced by this identity elsewhere, and a removed
 * host is not wanted back: neither is helped by connecting again.
 */
function defaultOnDown(info: RelaySocketClose | { error: Error }): 'retry' | 'stop' {
  return 'code' in info && (info.code === RELAY_CLOSE_SUPERSEDED || info.code === RELAY_CLOSE_HOST_REMOVED) ? 'stop' : 'retry';
}

export function createRelayDevice(options: RelayDeviceOptions): RelayDevice {
  const clock = options.clock ?? systemClock;
  const random = options.random ?? Math.random;
  const log = options.log ?? (() => {});
  const onDown = options.onDown ?? defaultOnDown;
  const linkListeners = new Set<(link: RelayLink) => void>();
  const waiters = new Set<{ resolve(link: RelayLink): void; reject(error: Error): void }>();

  let running = false;
  /** Changes when the device starts or stops, so an attempt from before is ignored. */
  let run = 0;
  let current: { link: RelayLink; since: number } | null = null;
  let connecting = false;
  /** The endpoint of the last socket that dropped: a host names it so the room does not list both. */
  let dropped: string | null = null;
  let failures = 0;
  const retry = createDeadline(clock, () => void connect());

  function schedule(atLeastMs = 0): void {
    failures += 1;
    const base = Math.min(RELAY_SOCKET_RETRY_MAX_MS, RELAY_SOCKET_RETRY_MIN_MS * 2 ** (failures - 1));
    retry.set(clock.now() + Math.max(atLeastMs, Math.round(base * (0.5 + random() * 0.5))));
  }

  function down(info: RelaySocketClose | { error: Error }): void {
    log('relay-down', 'error' in info ? { error: info.error.message } : { code: info.code, status: info.status, refusal: info.refusal });
    if (onDown(info) === 'stop') { stop(); return; }
    if (running) schedule('retryAfterMs' in info ? info.retryAfterMs : 0);
  }

  async function connect(): Promise<void> {
    if (!running || connecting) return;
    connecting = true;
    const mine = run;
    let failure: RelaySocketClose | { error: Error } | null = null;
    try {
      const access = await options.access();
      if (mine === run) {
        const noiseKey = options.noiseKey?.();
        await openRelayLink({
          ...access, device: options.device, kind: options.kind, name: options.name(), socket: options.socket, clock, log,
          ...(noiseKey ? { noiseKey } : {}),
          // Only a host's connect may name one; the room refuses it on a person's.
          ...(options.kind === 'host' && dropped ? { supersedes: dropped } : {}),
          onReady(link) {
            if (mine !== run) { link.close(); return; }
            connecting = false;
            adopt(link);
          },
        });
      }
    } catch (error) {
      failure = error instanceof RelayLinkError ? error.close : { error: error instanceof Error ? error : new Error(String(error)) };
    }
    if (mine !== run || !failure) return;
    connecting = false;
    down(failure);
  }

  function adopt(link: RelayLink): void {
    const previous = current;
    current = { link, since: clock.now() };
    dropped = null;
    retry.clear();
    link.onClose((info) => {
      if (current?.link !== link) return;
      if (clock.now() - current.since >= RELAY_SOCKET_STABLE_MS) failures = 0;
      current = null;
      dropped = link.endpoint;
      down(info);
    });
    if (current?.link !== link) return;
    log('relay-up', { endpoint: link.endpoint, peers: link.peers().length });
    for (const waiter of [...waiters]) waiter.resolve(link);
    for (const listener of [...linkListeners]) listener(link);
    // Only now: nobody is without a socket in between.
    previous?.link.close();
  }

  function stop(): void {
    if (!running) return;
    running = false;
    run += 1;
    connecting = false;
    retry.clear();
    const last = current;
    current = null;
    last?.link.close();
    for (const waiter of [...waiters]) waiter.reject(new Error('The relay is off on this device.'));
  }

  return {
    clock,
    device: options.device,
    start() {
      if (running) return;
      running = true;
      run += 1;
      failures = 0;
      void connect();
    },
    stop,
    link: () => current?.link ?? null,
    ready(signal) {
      if (current) return Promise.resolve(current.link);
      if (!running) return Promise.reject(new Error('The relay is off on this device.'));
      return new Promise<RelayLink>((resolve, reject) => {
        const settle = <T>(done: (value: T) => void) => (value: T) => {
          waiters.delete(waiter);
          signal?.removeEventListener('abort', aborted);
          done(value);
        };
        const waiter = { resolve: settle(resolve), reject: settle(reject) };
        const aborted = () => waiter.reject(new Error('Given up.'));
        waiters.add(waiter);
        if (signal?.aborted) aborted(); else signal?.addEventListener('abort', aborted);
      });
    },
    onLink(cb) {
      linkListeners.add(cb);
      if (current) cb(current.link);
      return () => { linkListeners.delete(cb); };
    },
    replace() { if (current) void connect(); },
    probe() {
      if (current) current.link.probe();
      else if (running && !connecting) { failures = 0; retry.clear(); void connect(); }
    },
  };
}
