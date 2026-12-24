import {
  RELAY_BUDGET_BYTES,
  RELAY_BUDGET_MESSAGES,
  RELAY_BUDGET_WINDOW_MS,
  RELAY_CLOSE_SUPERSEDED,
  RELAY_CLOSE_TOKEN_EXPIRED,
  RELAY_DEVICE_ID_PATTERN,
  RELAY_DEVICE_KINDS,
  RELAY_HEADER_BYTES,
  RELAY_ID_PATTERN,
  RELAY_KEEPALIVE_PING,
  RELAY_KEEPALIVE_PONG,
  RELAY_LIMITS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_SOCKETS,
  RELAY_MIN_FRAME_BYTES,
  RELAY_NAME_MAX_BYTES,
  RELAY_OFFSET_ENDPOINT,
  RELAY_OFFSET_PIPE,
  RELAY_TOKEN_LIFETIME_MS,
  cleanDeviceName,
  type RelayDeviceKind,
  type RelayErrorCode,
  type RelayPeer,
  type RelayRoomMessage,
} from '@nimbalyst/collab-protocol';

import { decodeRelayPublicKey } from '../keys';
import type { RelaySocketEvents, RelaySocketFactory } from '../link';
import type { FakeClock } from './fakeClock';

/**
 * The relay room as sections 1 to 4 of the specification state it, and what the
 * service checks before a socket reaches it, in this process and on a test's
 * clock, with every way a network and a room can
 * misbehave added: a frame dropped, repeated, held back behind the next one,
 * delayed, altered or refused, and a socket cut with or without the room
 * noticing.
 *
 * Everything between a socket and the room takes `delay` in each direction, in
 * order, so nothing is ever delivered inside the call that sent it.
 */

/** What becomes of one frame on its way through. */
export type Fate = 'deliver' | 'drop' | 'repeat' | 'swap' | 'refuse' | 'alter' | { delay: number };

export interface ForwardedFrame {
  from: string;
  to: string;
  pipe: string;
  kind: number;
  /** As sent, header included. */
  bytes: Buffer;
  at: number;
}

/** One frame reaching a device. A repeated frame arrives twice. */
export interface ArrivedFrame { frame: ForwardedFrame; altered: boolean; at: number }

export interface ForwarderSocket {
  readonly endpoint: string;
  readonly peer: RelayPeer;
  readonly url: string;
  readonly headers: Record<string, string>;
  /** The room closes it. */
  close(code: number): void;
  /** The device's network is gone and the room has not noticed: it stays listed, and nothing crosses. */
  strand(): void;
  /** The device learns its socket ended; the room keeps listing it. */
  cutDeviceSide(): void;
  /** The host's token ends now. The room acts on it when it next handles anything. */
  expire(): void;
  sent: { ping: number; text: string[] };
}

const KIND: Record<number, string> = { 1: 'message1', 2: 'message2', 3: 'record', 4: 'reset' };
export const frameKind = (kind: number): string => KIND[kind] ?? String(kind);

/** What the service knows from the credential. A host's `device` in the address is ignored: the room lists the `hostId` it enrolled with. */
export type Credential = { auth: 'user' } | { auth: 'host'; hostId: string; keyId: string; noiseKey: string };

export function createForwarder(clock: FakeClock, options: { delay?: number; bytesPerSecond?: number } = {}) {
  interface Socket extends ForwarderSocket {
    events: RelaySocketEvents;
    open: boolean;
    stranded: boolean;
    window: { from: number; messages: number; bytes: number };
    /** A host's: when its token ends. */
    deadline: number;
    /** When the last thing on its way to the device arrives, so nothing overtakes. */
    arrives: number;
    leaves: number;
  }
  const sockets = new Map<string, Socket>();
  const all: Socket[] = [];
  const log: ForwardedFrame[] = [];
  const arrivals: ArrivedFrame[] = [];
  const refusals: Array<{ code: RelayErrorCode; at: number }> = [];
  let fate: (frame: ForwardedFrame) => Fate = () => 'deliver';
  let delay = options.delay ?? 0;
  let refuseConnect: ((url: URL) => { status: number; refusal?: string; retryAfterMs?: number } | null) | null = null;
  const heldBack = new Map<string, () => void>();
  let connects = 0;

  function later(socket: Socket, way: 'arrives' | 'leaves', extra: number, run: () => void): void {
    const at = Math.max(socket[way], clock.now() + delay + extra);
    socket[way] = at;
    clock.setTimer(run, at - clock.now());
  }

  function toDevice(socket: Socket, run: (events: RelaySocketEvents) => void, extra = 0, bytes = 0): void {
    // A slow line carries one thing after the other: each arrives its own length after the one before.
    if (options.bytesPerSecond) socket.arrives = Math.max(socket.arrives, clock.now() + delay) + (bytes * 1_000) / options.bytesPerSecond;
    later(socket, 'arrives', extra, () => { if (socket.open && !socket.stranded) run(socket.events); });
  }

  const text = (socket: Socket, message: RelayRoomMessage) => toDevice(socket, (events) => events.text(JSON.stringify(message)));

  function drop(socket: Socket, code: number, tellDevice: boolean): void {
    if (!sockets.delete(socket.endpoint)) return;
    for (const other of sockets.values()) text(other, { type: 'relayPeerLeft', endpoint: socket.endpoint });
    if (tellDevice) later(socket, 'arrives', 0, () => { if (socket.open) { socket.open = false; socket.events.close({ code }); } });
  }

  function refuse(socket: Socket, bytes: Buffer, code: RelayErrorCode): void {
    refusals.push({ code, at: clock.now() });
    text(socket, {
      type: 'relayError', code,
      ...(bytes.length >= RELAY_HEADER_BYTES ? { endpoint: bytes.subarray(RELAY_OFFSET_ENDPOINT, 20).toString('hex'), pipe: bytes.subarray(RELAY_OFFSET_PIPE, 36).toString('hex') } : {}),
    });
  }

  /** Every message counts, whatever becomes of it. False when it is over. */
  function spend(socket: Socket, bytes: number): boolean {
    if (clock.now() - socket.window.from >= RELAY_BUDGET_WINDOW_MS) socket.window = { from: clock.now(), messages: 0, bytes: 0 };
    socket.window.messages += 1;
    socket.window.bytes += bytes;
    return socket.window.messages <= RELAY_BUDGET_MESSAGES && socket.window.bytes <= RELAY_BUDGET_BYTES;
  }

  /** The room has no timer for a host's deadline: this runs after whatever else it handles. */
  function closeExpired(): void {
    for (const socket of [...sockets.values()]) if (clock.now() >= socket.deadline) drop(socket, RELAY_CLOSE_TOKEN_EXPIRED, true);
  }

  function onBinary(socket: Socket, bytes: Buffer): void {
    const within = spend(socket, bytes.length);
    if (bytes.length < RELAY_MIN_FRAME_BYTES) { refuse(socket, bytes, 'badFrame'); return; }
    if (bytes.length > RELAY_MAX_FRAME_BYTES) { refuse(socket, bytes, 'tooLarge'); return; }
    if (bytes[0] !== 1 || bytes[1] < 1 || bytes[1] > 4 || bytes[2] !== 0 || bytes[3] !== 0) { refuse(socket, bytes, 'badFrame'); return; }
    if (!within) { refuse(socket, bytes, 'rateLimited'); return; }
    const frame: ForwardedFrame = { from: socket.endpoint, to: bytes.subarray(4, 20).toString('hex'), pipe: bytes.subarray(20, 36).toString('hex'), kind: bytes[1], bytes, at: clock.now() };
    log.push(frame);
    const target = sockets.get(frame.to);
    if (!target || target === socket || clock.now() >= target.deadline) { refuse(socket, bytes, 'targetUnavailable'); return; }
    const out = Buffer.from(bytes);
    Buffer.from(socket.endpoint, 'hex').copy(out, RELAY_OFFSET_ENDPOINT);
    const decided = fate(frame);
    const deliver = (data: Buffer, extra = 0) => toDevice(target, (events) => { arrivals.push({ frame, altered: decided === 'alter', at: clock.now() }); events.binary(data); }, extra, data.length);
    const pair = `${frame.from}>${frame.to}`;
    if (decided === 'refuse') { refuse(socket, bytes, 'targetUnavailable'); return; }
    if (decided === 'drop') return;
    if (decided === 'swap') {
      // Behind the next frame of the same pair, or after a second when none comes.
      const release = () => deliver(out);
      heldBack.get(pair)?.();
      heldBack.set(pair, release);
      clock.setTimer(() => { if (heldBack.get(pair) === release) { heldBack.delete(pair); release(); } }, 1_000);
      return;
    }
    if (decided === 'alter') out[out.length - 1] ^= 1;
    deliver(out, typeof decided === 'object' ? decided.delay : 0);
    if (decided === 'repeat') deliver(Buffer.from(out));
    const held = heldBack.get(pair);
    if (held) { heldBack.delete(pair); held(); }
  }

  /** The refusals of 2.3 in their order, with the codes the service puts in the body. */
  function refusal(who: Credential, url: URL, headers: Record<string, string>): { status: number; refusal: string } | null {
    const param = (name: string) => url.searchParams.get(name);
    const kind = param('kind') as RelayDeviceKind;
    const noiseKey = param('noiseKey');
    const supersedes = param('supersedes');
    const bad = param('v') !== '1' || !RELAY_ID_PATTERN.test(param('endpoint') ?? '') || Buffer.byteLength(param('name') ?? '') > RELAY_NAME_MAX_BYTES
      || (supersedes !== null && !RELAY_ID_PATTERN.test(supersedes))
      // A host's come from its token, so what its address says of them is not looked at.
      || (who.auth === 'user' && (!RELAY_DEVICE_ID_PATTERN.test(param('device') ?? '') || !RELAY_DEVICE_KINDS.includes(kind) || (noiseKey !== null && !decodeRelayPublicKey(noiseKey))));
    if (bad) return { status: 400, refusal: 'badRequest' };
    if (!/^Bearer \S+$/.test(headers.Authorization ?? '')) return { status: 401, refusal: 'unauthorized' };
    if (who.auth === 'user' && supersedes !== null) return { status: 400, refusal: 'badRequest' };
    if (sockets.has(param('endpoint')!)) return { status: 409, refusal: 'endpointInUse' };
    if (sockets.size - (replacedBy(who, supersedes) ? 1 : 0) >= RELAY_MAX_SOCKETS) return { status: 503, refusal: 'roomFull' };
    return null;
  }

  /** The socket a host's connect replaces: only one of its own key. */
  function replacedBy(who: Credential, supersedes: string | null): Socket | undefined {
    const named = sockets.get(supersedes ?? '');
    return who.auth === 'host' && named?.peer.keyId === who.keyId ? named : undefined;
  }

  /** What `openRelayLink` is given. */
  function socketFor(who: Credential): RelaySocketFactory {
    return ({ url: text_, headers }, events) => {
      connects += 1;
      const url = new URL(text_);
      const param = (name: string) => url.searchParams.get(name) ?? '';
      const endpoint = param('endpoint');
      const sent = { ping: 0, text: [] as string[] };
      const peer: RelayPeer = {
        endpoint, name: cleanDeviceName(param('name')), auth: who.auth, connectedAt: clock.now(),
        ...(who.auth === 'host' 
          ? { device: who.hostId, kind: 'host', keyId: who.keyId, noiseKey: who.noiseKey }
          : { device: param('device'), kind: param('kind') as RelayDeviceKind, ...(url.searchParams.has('noiseKey') ? { noiseKey: param('noiseKey') } : {}) }),
      };
      const socket: Socket = {
        endpoint, peer, url: text_, headers, events, sent, open: true, stranded: false, arrives: 0, leaves: 0,
        window: { from: -Infinity, messages: 0, bytes: 0 },
        deadline: Infinity,
        close: (code) => drop(socket, code, true),
        expire() { socket.deadline = clock.now(); },
        strand() { socket.stranded = true; },
        cutDeviceSide() { if (socket.open) { socket.open = false; events.close({ code: 1006 }); } },
      };
      all.push(socket);
      clock.setTimer(() => {
        if (!socket.open) return;
        closeExpired();
        const refused = refuseConnect?.(url) ?? refusal(who, url, headers);
        if (refused) { socket.open = false; events.close({ code: 1006, ...refused }); return; }
        const stale = replacedBy(who, url.searchParams.get('supersedes'));
        if (stale) drop(stale, RELAY_CLOSE_SUPERSEDED, true);
        const peers = [...sockets.values()].map((other) => other.peer);
        sockets.set(endpoint, socket);
        if (who.auth === 'host') socket.deadline = clock.now() + RELAY_TOKEN_LIFETIME_MS;
        text(socket, { type: 'relayReady', v: 1, endpoint, peers, limits: { ...RELAY_LIMITS } });
        for (const other of sockets.values()) if (other !== socket) text(other, { type: 'relayPeerJoined', peer });
      }, delay);
      return {
        send(data) {
          if (typeof data === 'string') sent.text.push(data);
          if (!socket.open || socket.stranded) return;
          const copy = typeof data === 'string' ? data : Buffer.from(data);
          later(socket, 'leaves', 0, () => {
            if (sockets.get(endpoint) !== socket || socket.stranded) return;
            // The platform answers this one; the room never sees it.
            if (copy === RELAY_KEEPALIVE_PING) { toDevice(socket, () => events.text(RELAY_KEEPALIVE_PONG)); return; }
            if (typeof copy !== 'string') onBinary(socket, copy);
            else { spend(socket, Buffer.byteLength(copy)); refuse(socket, Buffer.alloc(0), 'badFrame'); }
            closeExpired();
          });
        },
        ping() {
          sent.ping += 1;
          if (socket.open && !socket.stranded) later(socket, 'leaves', 0, () => toDevice(socket, () => events.pong()));
        },
        reportsPong: true,
        close(code) {
          if (!socket.open) return;
          socket.open = false;
          // What it sent before closing still arrives.
          if (!socket.stranded) later(socket, 'leaves', 0, () => { drop(socket, code ?? 1000, false); closeExpired(); });
        },
      };
    };
  }

  return {
    socketFor,
    /** Listed now, oldest first. */
    sockets: (): ForwarderSocket[] => [...sockets.values()],
    /** Every socket that was ever asked for. */
    all: (): ForwarderSocket[] => all,
    connects: () => connects,
    log,
    arrivals,
    refusals,
    setFate(next: (frame: ForwardedFrame) => Fate) { fate = next; },
    /** Deliver bytes to a device as if they came from `from`, whether or not that endpoint exists: the room is not trusted. */
    inject(to: string, from: string, bytes: Buffer) {
      const out = Buffer.from(bytes);
      Buffer.from(from, 'hex').copy(out, RELAY_OFFSET_ENDPOINT);
      toDevice(sockets.get(to)!, (events) => events.binary(out));
    },
    setDelay(ms: number) { delay = ms; },
    refuseConnects(next: typeof refuseConnect) { refuseConnect = next; },
    count: (kind: number, to?: string) => log.filter((frame) => frame.kind === kind && (to === undefined || frame.to === to)).length,
  };
}

export type Forwarder = ReturnType<typeof createForwarder>;
