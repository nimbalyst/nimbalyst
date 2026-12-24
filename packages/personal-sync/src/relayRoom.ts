/**
 * The relay room: it forwards frames between the sockets of one person.
 *
 * The room is billed for the time it is awake, and a person's devices keep
 * their sockets open all day, so it has to sleep between frames. That is why
 * nothing that handles a frame awaits, reads storage, or sets a timer or an
 * alarm: any one of those would keep it awake or bill every frame. What it must
 * remember across a sleep is in each socket's tags and attachment. What it
 * forgets (the message counts) is safe to forget.
 *
 * It holds no secret but the worker's sentinel and verifies no credential: the
 * worker has done that before the room is reached.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  RELAY_BUDGET_BYTES,
  RELAY_BUDGET_MESSAGES,
  RELAY_BUDGET_WINDOW_MS,
  RELAY_CLOSE_HOST_REMOVED,
  RELAY_CLOSE_SUPERSEDED,
  RELAY_CLOSE_TOKEN_EXPIRED,
  RELAY_ENVELOPE_VERSION,
  RELAY_FRAME_MESSAGE_1,
  RELAY_FRAME_RESET,
  RELAY_HEADER_BYTES,
  RELAY_KEEPALIVE_PING,
  RELAY_KEEPALIVE_PONG,
  RELAY_LIMITS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_SOCKETS,
  RELAY_MIN_FRAME_BYTES,
  RELAY_OFFSET_ENDPOINT,
  RELAY_OFFSET_KIND,
  RELAY_OFFSET_PIPE,
  RELAY_OFFSET_RESERVED,
  RELAY_OFFSET_VERSION,
  cleanDeviceName,
  type RelayErrorCode,
  type RelayPeer,
  type RelayRoomMessage,
} from '@nimbalyst/collab-protocol';
import { fromHex, toHex, utf8 } from './bytes';
import {
  RELAY_ROOM_CLOSE_HOST_PATH,
  RELAY_ROOM_CONNECT_PATH,
  RELAY_ROOM_EXTEND_HOST_PATH,
  carriesSentinel,
  readRoomConnect,
  type RelayRoomCloseHost,
  type RelayRoomExtendHost,
} from './roomRequests';

export interface RelayRoomEnv {
  /** The value the worker stamps on every request it makes to a room. */
  WORKER_INTERNAL_SECRET?: string;
}

/** Kept by the platform with the socket, so it survives the room's sleep. */
interface Attachment {
  userId: string;
  peer: RelayPeer;
  /** Hosts only: when the token that opened the socket, or its extension, ends. */
  deadline?: number;
  /** The others have been told it left. The platform can still list a socket while it closes. */
  left?: true;
}

interface Budget {
  windowStart: number;
  messages: number;
  bytes: number;
}

export class RelayRoom extends DurableObject<RelayRoomEnv> {
  readonly #budgets = new Map<string, Budget>();
  /** The earliest host deadline, so a frame costs one comparison and not a walk. Unknown after a wake. */
  #nextDeadline: number | undefined;

  constructor(ctx: DurableObjectState, env: RelayRoomEnv) {
    super(ctx, env);
    // Answered by the platform without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(RELAY_KEEPALIVE_PING, RELAY_KEEPALIVE_PONG));
  }

  /** A seam for tests, which move the clock themselves. */
  protected now(): number {
    return Date.now();
  }

  override async fetch(request: Request): Promise<Response> {
    if (!carriesSentinel(request, this.env.WORKER_INTERNAL_SECRET)) return new Response('Forbidden', { status: 403 });
    const { pathname } = new URL(request.url);
    if (pathname === RELAY_ROOM_CONNECT_PATH) return this.#connect(request);
    if (pathname === RELAY_ROOM_EXTEND_HOST_PATH) {
      const { keyId, endpoint, expiresAt } = await request.json<RelayRoomExtendHost>();
      return Response.json({ extended: this.#extendHost(keyId, endpoint, expiresAt) });
    }
    if (pathname === RELAY_ROOM_CLOSE_HOST_PATH) {
      const { keyId } = await request.json<RelayRoomCloseHost>();
      return Response.json({ closed: this.#closeHost(keyId) });
    }
    return new Response('Not found', { status: 404 });
  }

  /** Synchronous from the first check to the last send, so no frame can cross before the others know the endpoint. */
  #connect(request: Request): Response {
    const connect = readRoomConnect(request);
    if (!connect || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Bad request', { status: 400 });
    }
    this.#closeExpired();

    const live = this.#live();
    if (live.some(({ state }) => state.peer.endpoint === connect.endpoint)) return Response.json({ code: 'endpointInUse' }, { status: 409 });
    const superseded = connect.auth === 'host'
      ? live.find(({ state }) => state.peer.endpoint === connect.supersedes && state.peer.keyId === connect.keyId)
      : undefined;
    if (live.length - (superseded ? 1 : 0) >= RELAY_MAX_SOCKETS) return Response.json({ code: 'roomFull' }, { status: 503 });
    if (superseded) this.#leave(superseded.socket, superseded.state, RELAY_CLOSE_SUPERSEDED, 'superseded');

    const peer: RelayPeer = {
      endpoint: connect.endpoint,
      device: connect.device,
      kind: connect.kind,
      name: cleanDeviceName(connect.name),
      auth: connect.auth,
      ...(connect.keyId !== undefined && { keyId: connect.keyId }),
      ...(connect.noiseKey !== undefined && { noiseKey: connect.noiseKey }),
      connectedAt: this.now(),
    };
    const state: Attachment = { userId: connect.userId, peer, ...(connect.expiresAt !== undefined && { deadline: connect.expiresAt }) };
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [endpointTag(peer.endpoint), peer.keyId === undefined ? 'a:user' : hostTag(peer.keyId)]);
    server.serializeAttachment(state);
    if (state.deadline !== undefined && this.#nextDeadline !== undefined) {
      this.#nextDeadline = Math.min(this.#nextDeadline, state.deadline);
    }

    const others = live.filter(other => other !== superseded);
    tell(server, { type: 'relayReady', v: 1, endpoint: peer.endpoint, peers: others.map(other => other.state.peer), limits: { ...RELAY_LIMITS } });
    for (const other of others) tell(other.socket, { type: 'relayPeerJoined', peer });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Must stay free of `await`, storage and timers: see the top of this file. */
  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    const state = attachmentOf(socket);
    // A socket the room has closed can still deliver what was on its way. Its peers were told it left.
    if (state && !state.left) this.#handle(socket, state, message);
    this.#closeExpired();
  }

  #handle(socket: WebSocket, state: Attachment, message: string | ArrayBuffer): void {
    const withinBudget = this.#spend(state.peer.endpoint, typeof message === 'string' ? utf8(message).length : message.byteLength);
    if (typeof message === 'string') return tell(socket, { type: 'relayError', code: 'badFrame' });

    const frame = new Uint8Array(message);
    const refuse = (code: RelayErrorCode) => tell(socket, {
      type: 'relayError', code,
      ...(frame.length >= RELAY_HEADER_BYTES && {
        endpoint: toHex(frame.subarray(RELAY_OFFSET_ENDPOINT, RELAY_OFFSET_PIPE)),
        pipe: toHex(frame.subarray(RELAY_OFFSET_PIPE, RELAY_HEADER_BYTES)),
      }),
    });
    if (frame.length < RELAY_MIN_FRAME_BYTES) return refuse('badFrame');
    if (frame.length > RELAY_MAX_FRAME_BYTES) return refuse('tooLarge');
    const kind = frame[RELAY_OFFSET_KIND]!;
    if (
      frame[RELAY_OFFSET_VERSION] !== RELAY_ENVELOPE_VERSION
      || kind < RELAY_FRAME_MESSAGE_1 || kind > RELAY_FRAME_RESET
      || frame[RELAY_OFFSET_RESERVED] !== 0 || frame[RELAY_OFFSET_RESERVED + 1] !== 0
    ) return refuse('badFrame');
    if (!withinBudget) return refuse('rateLimited');

    const target = this.#find(toHex(frame.subarray(RELAY_OFFSET_ENDPOINT, RELAY_OFFSET_PIPE)));
    if (!target || target.state.peer.endpoint === state.peer.endpoint || this.#expired(target.state)) return refuse('targetUnavailable');
    frame.set(fromHex(state.peer.endpoint), RELAY_OFFSET_ENDPOINT);
    try {
      target.socket.send(message);
    } catch {
      // It closed between the lookup and the send. The refused bytes must name the destination again.
      frame.set(fromHex(target.state.peer.endpoint), RELAY_OFFSET_ENDPOINT);
      refuse('targetUnavailable');
    }
  }

  override webSocketClose(socket: WebSocket): void {
    this.#gone(socket);
  }

  override webSocketError(socket: WebSocket): void {
    this.#gone(socket);
  }

  #gone(socket: WebSocket): void {
    const state = attachmentOf(socket);
    if (state && !state.left) this.#leave(socket, state, 1000, '');
    this.#closeExpired();
  }

  /** Closes a socket and tells every other one, once, whichever side ended it. */
  #leave(socket: WebSocket, state: Attachment, code: number, reason: string): void {
    state.left = true;
    try {
      socket.serializeAttachment(state);
    } catch { /* already gone, so nothing can list it again */ }
    try {
      socket.close(code, reason);
    } catch { /* already closed */ }
    this.#budgets.delete(state.peer.endpoint);
    for (const other of this.#live()) tell(other.socket, { type: 'relayPeerLeft', endpoint: state.peer.endpoint });
  }

  #live(tag?: string): Array<{ socket: WebSocket; state: Attachment }> {
    return this.ctx.getWebSockets(tag).flatMap(socket => {
      const state = attachmentOf(socket);
      return state && !state.left ? [{ socket, state }] : [];
    });
  }

  #find(endpoint: string): { socket: WebSocket; state: Attachment } | undefined {
    return this.#live(endpointTag(endpoint))[0];
  }

  /** False when this message is over the sender's budget. Refused messages count too. */
  #spend(endpoint: string, bytes: number): boolean {
    const now = this.now();
    let budget = this.#budgets.get(endpoint);
    if (!budget || now - budget.windowStart >= RELAY_BUDGET_WINDOW_MS) {
      budget = { windowStart: now, messages: 0, bytes: 0 };
      this.#budgets.set(endpoint, budget);
    }
    budget.messages += 1;
    budget.bytes += bytes;
    return budget.messages <= RELAY_BUDGET_MESSAGES && budget.bytes <= RELAY_BUDGET_BYTES;
  }

  #expired(state: Attachment): boolean {
    return state.deadline !== undefined && this.now() >= state.deadline;
  }

  /** There is no timer to close a host on time, so it happens the next time the room handles anything. */
  #closeExpired(): void {
    if (this.#nextDeadline !== undefined && this.now() < this.#nextDeadline) return;
    let next = Number.POSITIVE_INFINITY;
    for (const { socket, state } of this.#live()) {
      if (this.#expired(state)) this.#leave(socket, state, RELAY_CLOSE_TOKEN_EXPIRED, 'token expired');
      else if (state.deadline !== undefined) next = Math.min(next, state.deadline);
    }
    this.#nextDeadline = next;
  }

  /** Only a socket that authenticated with this key id: an endpoint alone proves nothing about who asks. */
  #extendHost(keyId: string, endpoint: string, expiresAt: number): boolean {
    this.#closeExpired();
    const target = this.#find(endpoint);
    if (!target || target.state.peer.keyId !== keyId || !this.ctx.getTags(target.socket).includes(hostTag(keyId))) return false;
    target.socket.serializeAttachment({ ...target.state, deadline: expiresAt } satisfies Attachment);
    this.#nextDeadline = undefined;
    return true;
  }

  #closeHost(keyId: string): number {
    this.#closeExpired();
    const sockets = this.#live(hostTag(keyId));
    for (const { socket, state } of sockets) this.#leave(socket, state, RELAY_CLOSE_HOST_REMOVED, 'host removed');
    return sockets.length;
  }
}

const endpointTag = (endpoint: string) => `e:${endpoint}`;
const hostTag = (keyId: string) => `a:host:${keyId}`;

function attachmentOf(socket: WebSocket): Attachment | null {
  return socket.deserializeAttachment() as Attachment | null;
}

function tell(socket: WebSocket, message: RelayRoomMessage): void {
  try {
    socket.send(JSON.stringify(message));
  } catch { /* closing; its own close is handled when it arrives */ }
}
