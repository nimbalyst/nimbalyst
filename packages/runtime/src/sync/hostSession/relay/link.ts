/**
 * One open socket to the relay room: who else is connected, and which pipe
 * each delivered frame belongs to. Used the same way by a client and a host.
 *
 * The room is not trusted. A frame it delivers is given to a pipe only when
 * both the endpoint it came from and the pipe id match, never by pipe id
 * alone; a malformed one is dropped without a word; and nothing the room says
 * about a peer is believed beyond where to send a handshake.
 *
 * A link does not outlive its socket and never reconnects; `device.ts` does.
 */

import {
  RELAY_DEVICE_ID_PATTERN,
  RELAY_FRAME_MESSAGE_1,
  RELAY_FRAME_RECORD,
  RELAY_FRAME_RESET,
  RELAY_KEEPALIVE_INTERVAL_MS,
  RELAY_KEEPALIVE_PING,
  RELAY_PROTOCOL_VERSION,
  RELAY_RESET_UNKNOWN_INTERVAL_MS,
  RELAY_RESET_UNKNOWN_PIPE,
  cleanDeviceName,
  type RelayDeviceKind,
  type RelayFrameKind,
  type RelayPeer,
} from '@nimbalyst/collab-protocol';

import { createDeadline, type RelayClock } from './clock';
import { encodeRelayPublicKey, newRelayId } from './keys';
import { createPacer } from './pacer';
import { RELAY_KEEPALIVE_ANSWER_MS, RELAY_SOCKET_OPEN_TIMEOUT_MS, RELAY_SOCKET_PROBE_MS, RELAY_UNKNOWN_PAIRS } from './policy';
import type { RecordTransport } from './recordPipe';
import { decodeRelayFrame, encodeRelayFrame, parseRoomMessage } from './wire';

// ---------------------------------------------------------------------------
// The socket underneath
// ---------------------------------------------------------------------------

/** Why a socket ended, or could not be opened. */
export interface RelaySocketClose {
  /** A WebSocket close code; 1006 when there was none. */
  code: number;
  reason?: string;
  /** Set when the service refused the connect itself. */
  status?: number;
  /** `code` of the refusal's JSON body, such as `notEnrolled`. */
  refusal?: string;
  retryAfterMs?: number;
}

export interface RelaySocketEvents {
  text(data: string): void;
  binary(data: Uint8Array): void;
  /** A protocol pong arrived. */
  pong(): void;
  /**
   * Once, whether or not it ever opened. Called when the room's close frame
   * arrives, not when the connection ends after it, so that its code is the
   * reason and nothing is sent into a socket the room has left. A socket that
   * can tell only of the end calls it then, and until then the link looks open.
   *
   * An adapter that cannot report the frame when it arrives must at least say
   * that its socket has begun to close (`RelaySocket.closing`), and still call
   * this at the end, within a bound of its own. Without that, a link given up
   * for silence in between is reported as 1006 and the room's code is lost.
   */
  close(info: RelaySocketClose): void;
}

export interface RelaySocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  /** Present when the socket can send a protocol ping. */
  ping?(): void;
  /** Whether `events.pong` is ever called. Without it an answer to `ping` cannot be missed. */
  readonly reportsPong?: boolean;
  /** The other side has begun to close it. `events.close` follows, with the code. */
  closing?(): boolean;
}

/** Opens a socket. The desktop passes one that goes through its proxy settings. */
export type RelaySocketFactory = (request: { url: string; headers: Record<string, string> }, events: RelaySocketEvents) => RelaySocket;

// ---------------------------------------------------------------------------
// The link
// ---------------------------------------------------------------------------

export interface RelayLinkOptions {
  /** `https`, or `http` for a service on this machine. */
  origin: string;
  /** As the service gave it: `/sync/org:...:relay`. */
  roomPath: string;
  token: string;
  device: string;
  kind: RelayDeviceKind;
  name: string;
  /** Stated by a user's device that can be reached as a host. */
  noiseKey?: Uint8Array;
  /** A host's own stale socket. Refused by the room on a user's connect. */
  supersedes?: string;
  socket: RelaySocketFactory;
  clock: RelayClock;
  /**
   * Called with the link before anything after the room's first message is
   * read, so a host that listens here misses no handshake sent right behind it.
   */
  onReady?(link: RelayLink): void;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

/** One pipe's, or one handshake attempt's, place on a link. */
export interface RelayChannel extends RecordTransport {
  /** Frames for this pair are unknown from now on. */
  release(): void;
}

export interface RelayChannelReceiver {
  frame(kind: RelayFrameKind, payload: Uint8Array): void;
  writable?(): void;
  /** The peer's socket or this one ended, or the room refused a frame of this pair. The channel is released already. */
  gone(detail: string): void;
}

export interface RelayLink {
  /** This socket's own endpoint id. */
  readonly endpoint: string;
  readonly closed: boolean;
  peers(): RelayPeer[];
  peer(endpoint: string): RelayPeer | undefined;
  /** The roster changed. */
  onRoster(cb: (change: { joined?: RelayPeer; left?: string }) => void): () => void;
  onClose(cb: (info: RelaySocketClose) => void): void;
  /** A client's first handshake message. With no listener every one is dropped. */
  onMessage1(cb: (endpoint: string, pipe: string, payload: Uint8Array) => void): void;
  /** Claim a pair. Throws when it is claimed. */
  open(endpoint: string, pipe: string, receiver: RelayChannelReceiver): RelayChannel;
  /** A frame for a pair nobody has claimed. */
  sendUnclaimed(kind: RelayFrameKind, endpoint: string, pipe: string, payload: Uint8Array): void;
  /** Find out whether the socket still works: if nothing arrives in time it is closed. */
  probe(): void;
  close(code?: number, reason?: string): void;
}

export class RelayLinkError extends Error {
  constructor(message: string, readonly close: RelaySocketClose) {
    super(message);
    this.name = 'RelayLinkError';
  }
}

/** The address of the room. The token is not in it: an address ends up in logs. */
export function relaySocketUrl(options: Pick<RelayLinkOptions, 'origin' | 'roomPath' | 'device' | 'kind' | 'name' | 'noiseKey' | 'supersedes'>, endpoint: string): string {
  const base = new URL(options.origin);
  const local = base.hostname === 'localhost' || base.hostname === '127.0.0.1' || base.hostname === '[::1]';
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) throw new Error('A relay is reached over https.');
  if (!options.roomPath.startsWith('/sync/')) throw new Error('This is not the path of a relay room.');
  if (!RELAY_DEVICE_ID_PATTERN.test(options.device)) throw new Error('This device id cannot be used with the relay.');
  const url = new URL(`${base.origin}${options.roomPath}`);
  // A path that named another server or carried its own query would send the token somewhere else, or twice.
  if (url.origin !== base.origin || url.search || url.hash) throw new Error('This is not the path of a relay room.');
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('v', String(RELAY_PROTOCOL_VERSION));
  url.searchParams.set('endpoint', endpoint);
  url.searchParams.set('device', options.device);
  url.searchParams.set('kind', options.kind);
  url.searchParams.set('name', cleanDeviceName(options.name));
  if (options.noiseKey) url.searchParams.set('noiseKey', encodeRelayPublicKey(options.noiseKey));
  if (options.supersedes) url.searchParams.set('supersedes', options.supersedes);
  return url.toString();
}

/** Open a socket with a fresh endpoint id. Resolves with the room's first message, which carries the roster. */
export function openRelayLink(options: RelayLinkOptions): Promise<RelayLink> {
  const { clock } = options;
  const log = options.log ?? (() => {});
  const endpoint = newRelayId();

  return new Promise<RelayLink>((resolve, reject) => {
    const url = relaySocketUrl(options, endpoint);
    const roster = new Map<string, RelayPeer>();
    const channels = new Map<string, RelayChannelReceiver>();
    /** Channels whose data waits for the socket's budget, in the order they asked. */
    const wantRoom = new Set<RelayChannelReceiver>();
    /** When each unknown pair was last answered, oldest first. */
    const unknown = new Map<string, number>();
    const rosterListeners = new Set<(change: { joined?: RelayPeer; left?: string }) => void>();
    const closeListeners = new Set<(info: RelaySocketClose) => void>();
    let onMessage1: ((endpoint: string, pipe: string, payload: Uint8Array) => void) | null = null;
    let ready = false;
    let ended: RelaySocketClose | null = null;

    const openLimit = createDeadline(clock, () => { socket.close(1000); finish({ code: 1006, reason: 'The relay did not answer in time.' }); });
    const keepalive = createDeadline(clock, () => { sendKeepalive(RELAY_KEEPALIVE_ANSWER_MS); keepalive.set(clock.now() + RELAY_KEEPALIVE_INTERVAL_MS); });
    /** Something must arrive by then. */
    const answer = createDeadline(clock, () => {
      // Its silence is explained, and its end will say why.
      if (socket.closing?.()) return;
      log('relay-socket-dead'); socket.close(1000); finish({ code: 1006, reason: 'The connection to the relay stopped answering.' });
    });

    let answerDue = 0;

    const pacer = createPacer(clock, (frame) => socket.send(frame), () => {
      const waiting = [...wantRoom];
      wantRoom.clear();
      for (const receiver of waiting) receiver.writable?.();
    });

    const key = (from: string, pipe: string) => `${from}:${pipe}`;

    function sendKeepalive(answerWithin: number): void {
      // The room answers either one without waking. Text only for a socket that cannot send a protocol ping.
      if (socket.ping) socket.ping(); else socket.send(RELAY_KEEPALIVE_PING);
      if (!socket.ping || socket.reportsPong) answerBy(clock.now() + answerWithin);
    }

    /** An earlier bound already running stands. */
    function answerBy(at: number): void {
      if (answer.running && answerDue <= at) return;
      answerDue = at;
      answer.set(at);
    }

    function gone(match: (id: string) => boolean, detail: string): void {
      for (const [id, receiver] of [...channels]) {
        if (!match(id) || channels.get(id) !== receiver) continue;
        channels.delete(id);
        wantRoom.delete(receiver);
        receiver.gone(detail);
      }
    }

    function finish(info: RelaySocketClose): void {
      if (ended) return;
      ended = info;
      openLimit.clear();
      keepalive.clear();
      answer.clear();
      pacer.stop();
      roster.clear();
      gone(() => true, 'The connection to the relay ended.');
      if (!ready) { reject(new RelayLinkError(info.reason ?? 'The relay could not be reached.', info)); return; }
      for (const listener of [...closeListeners]) listener(info);
    }

    function push(kind: RelayFrameKind, to: string, pipe: string, payload: Uint8Array): void {
      if (!ended) pacer.push(encodeRelayFrame({ kind, endpoint: to, pipe, payload }));
    }

    function onBinary(bytes: Uint8Array): void {
      const frame = decodeRelayFrame(bytes);
      if (!frame || !ready) return;
      if (frame.kind === RELAY_FRAME_MESSAGE_1) { onMessage1?.(frame.endpoint, frame.pipe, frame.payload); return; }
      const id = key(frame.endpoint, frame.pipe);
      const receiver = channels.get(id);
      if (receiver) {
        if (frame.kind === RELAY_FRAME_RESET && frame.payload.length !== 1) return;
        receiver.frame(frame.kind, frame.payload);
        return;
      }
      // A reset or a second handshake message for a pair nobody has: about something already over.
      if (frame.kind !== RELAY_FRAME_RECORD) return;
      const last = unknown.get(id);
      if (last !== undefined && clock.now() - last < RELAY_RESET_UNKNOWN_INTERVAL_MS) return;
      unknown.delete(id);
      unknown.set(id, clock.now());
      if (unknown.size > RELAY_UNKNOWN_PAIRS) unknown.delete(unknown.keys().next().value!);
      push(RELAY_FRAME_RESET, frame.endpoint, frame.pipe, Uint8Array.of(RELAY_RESET_UNKNOWN_PIPE));
    }

    function onText(text: string): void {
      const message = parseRoomMessage(text);
      if (!message) return;
      switch (message.type) {
        case 'relayReady':
          if (ready || message.endpoint !== endpoint) return;
          ready = true;
          openLimit.clear();
          for (const peer of message.peers) roster.set(peer.endpoint, peer);
          keepalive.set(clock.now() + RELAY_KEEPALIVE_INTERVAL_MS);
          resolve(link);
          options.onReady?.(link);
          return;
        case 'relayPeerJoined':
          roster.set(message.peer.endpoint, message.peer);
          for (const listener of [...rosterListeners]) listener({ joined: message.peer });
          return;
        case 'relayPeerLeft':
          roster.delete(message.endpoint);
          gone((id) => id.startsWith(`${message.endpoint}:`), 'The other device left the relay.');
          for (const listener of [...rosterListeners]) listener({ left: message.endpoint });
          return;
        case 'relayError': {
          log('relay-frame-refused', { code: message.code });
          if (!message.endpoint || !message.pipe) return;
          const refused = key(message.endpoint, message.pipe);
          gone((id) => id === refused, `The relay refused a frame (${message.code}).`);
        }
      }
    }

    const link: RelayLink = {
      endpoint,
      get closed() { return ended !== null; },
      peers: () => [...roster.values()],
      peer: (id) => roster.get(id),
      onRoster(cb) {
        rosterListeners.add(cb);
        return () => { rosterListeners.delete(cb); };
      },
      onClose(cb) { if (ended) cb(ended); else closeListeners.add(cb); },
      onMessage1(cb) { onMessage1 = cb; },
      open(to, pipe, receiver) {
        const id = key(to, pipe);
        if (ended) throw new Error('The connection to the relay has ended.');
        if (channels.has(id)) throw new Error('This pipe is already open.');
        channels.set(id, receiver);
        const mine = () => channels.get(id) === receiver;
        return {
          send: (kind, payload) => push(kind, to, pipe, payload),
          hasRoomForData: (bytes) => mine() && pacer.hasRoomForData(bytes),
          wantRoom() { if (mine()) { wantRoom.add(receiver); pacer.wantRoom(); } },
          release() {
            if (mine()) channels.delete(id);
            wantRoom.delete(receiver);
          },
        };
      },
      sendUnclaimed: push,
      probe() { if (!ended) sendKeepalive(RELAY_SOCKET_PROBE_MS); },
      close(code = 1000, reason) {
        if (ended) return;
        socket.close(code, reason);
        finish({ code, ...(reason ? { reason } : {}) });
      },
    };

    const heard = () => answer.clear();
    const socket = options.socket({ url, headers: { Authorization: `Bearer ${options.token}` } }, {
      text(data) { if (!ended) { heard(); onText(data); } },
      binary(data) { if (!ended) { heard(); onBinary(data); } },
      pong() { if (!ended) heard(); },
      close: finish,
    });
    if (!ended && !ready) openLimit.set(clock.now() + RELAY_SOCKET_OPEN_TIMEOUT_MS);
  });
}
