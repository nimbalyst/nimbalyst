/**
 * Bytes and JSON of the relay as a device writes and reads them: the frame
 * header, the prologue both sides hash, the handshake payloads and the room's
 * text messages. Pure functions. Everything read here came through a service
 * that is not trusted, so a reader answers null for what it cannot accept and
 * never throws.
 */

import {
  RELAY_DEVICE_ID_PATTERN,
  RELAY_DEVICE_KINDS,
  RELAY_ENVELOPE_VERSION,
  RELAY_FRAME_MESSAGE_1,
  RELAY_FRAME_RESET,
  RELAY_HEADER_BYTES,
  RELAY_ID_BYTES,
  RELAY_ID_PATTERN,
  RELAY_JOIN_NONCE_BYTES,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_HANDSHAKE_PAYLOAD_BYTES,
  RELAY_MIN_FRAME_BYTES,
  RELAY_OFFSET_ENDPOINT,
  RELAY_OFFSET_KIND,
  RELAY_OFFSET_PIPE,
  RELAY_OFFSET_RESERVED,
  RELAY_OFFSET_VERSION,
  RELAY_PROLOGUE_LABEL,
  cleanDeviceName,
  type RelayDeviceKind,
  type RelayErrorCode,
  type RelayFrameKind,
  type RelayHelloPayload,
  type RelayPeer,
  type RelayRoomMessage,
} from '@nimbalyst/collab-protocol';

import { decodeBase64Url, decodeRelayPublicKey } from './keys';

export interface RelayFrame {
  kind: RelayFrameKind;
  /** The destination when written, the source when read. Lowercase hex. */
  endpoint: string;
  pipe: string;
  payload: Uint8Array;
}

function idBytes(id: string): Buffer {
  if (!RELAY_ID_PATTERN.test(id)) throw new Error('An endpoint or pipe id is 32 hex characters.');
  return Buffer.from(id, 'hex');
}

export function encodeRelayFrame(frame: RelayFrame): Buffer {
  const length = RELAY_HEADER_BYTES + frame.payload.length;
  if (length < RELAY_MIN_FRAME_BYTES || length > RELAY_MAX_FRAME_BYTES) throw new Error('A relay frame has an impossible length.');
  // Zeroed, so the reserved bytes are zero.
  const out = Buffer.alloc(length);
  out[RELAY_OFFSET_VERSION] = RELAY_ENVELOPE_VERSION;
  out[RELAY_OFFSET_KIND] = frame.kind;
  idBytes(frame.endpoint).copy(out, RELAY_OFFSET_ENDPOINT);
  idBytes(frame.pipe).copy(out, RELAY_OFFSET_PIPE);
  out.set(frame.payload, RELAY_HEADER_BYTES);
  return out;
}

/** A delivered frame, or null for one a device drops without a word. The payload is a view of `bytes`. */
export function decodeRelayFrame(bytes: Uint8Array): RelayFrame | null {
  if (bytes.length < RELAY_MIN_FRAME_BYTES || bytes.length > RELAY_MAX_FRAME_BYTES) return null;
  if (bytes[RELAY_OFFSET_VERSION] !== RELAY_ENVELOPE_VERSION) return null;
  if (bytes[RELAY_OFFSET_RESERVED] !== 0 || bytes[RELAY_OFFSET_RESERVED + 1] !== 0) return null;
  const kind = bytes[RELAY_OFFSET_KIND];
  if (kind < RELAY_FRAME_MESSAGE_1 || kind > RELAY_FRAME_RESET) return null;
  const id = (offset: number) => Buffer.from(bytes.subarray(offset, offset + RELAY_ID_BYTES)).toString('hex');
  return { kind: kind as RelayFrameKind, endpoint: id(RELAY_OFFSET_ENDPOINT), pipe: id(RELAY_OFFSET_PIPE), payload: bytes.subarray(RELAY_HEADER_BYTES) };
}

export interface RelayPrologueFields {
  initiatorEndpoint: string;
  responderEndpoint: string;
  pipe: string;
  initiatorDevice: string;
  responderDevice: string;
}

/** What both sides must agree on without sending it: who, to whom, over which sockets, as which pipe. */
export function relayPrologue(fields: RelayPrologueFields): Buffer {
  const withLength = (text: string) => {
    const bytes = Buffer.from(text, 'utf8');
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  return Buffer.concat([
    Buffer.from(RELAY_PROLOGUE_LABEL, 'ascii'),
    Buffer.of(0, RELAY_ENVELOPE_VERSION),
    idBytes(fields.initiatorEndpoint),
    idBytes(fields.responderEndpoint),
    idBytes(fields.pipe),
    withLength(fields.initiatorDevice),
    withLength(fields.responderDevice),
  ]);
}

// ---------------------------------------------------------------------------
// Handshake payloads
// ---------------------------------------------------------------------------

export function encodeHandshakePayload(payload: object): Buffer {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  if (bytes.length > RELAY_MAX_HANDSHAKE_PAYLOAD_BYTES) throw new Error('The handshake payload is too long.');
  return bytes;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** UTF-8 JSON whose top level is an object, or null. */
export function parseJsonObject(bytes: Uint8Array): JsonObject | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Message 1's payload once its `v` is known to be 1. Null when a member this
 * version defines has a shape it cannot have; a client that sends one speaks
 * something else.
 */
export function parseHelloPayload(value: JsonObject): RelayHelloPayload | null {
  const { kind, name, admit, join } = value;
  if (kind !== 'desktop' && kind !== 'mobile') return null;
  if (name !== undefined && typeof name !== 'string') return null;
  if (admit !== undefined && join !== undefined) return null;
  const payload: RelayHelloPayload = { v: 1, name: cleanDeviceName(name ?? ''), kind };
  if (admit !== undefined) {
    if (!isObject(admit) || typeof admit.token !== 'string') return null;
    payload.admit = { token: admit.token };
  }
  if (join !== undefined) {
    if (!isObject(join) || typeof join.commit !== 'string') return null;
    payload.join = { commit: join.commit };
  }
  return payload;
}

/** Message 2's payload as a client uses it. `reason` is open: a newer host may give one this client does not know. */
export type RelayReplyPayload =
  | { result: 'ok'; hostName: string }
  | { result: 'refused'; hostName: string; reason: string }
  | { result: 'pending'; hostName: string; requestId: string; expiresInMs: number; nonce?: Buffer };

export function parseReplyPayload(bytes: Uint8Array, joining: boolean): RelayReplyPayload | null {
  const value = parseJsonObject(bytes);
  if (!value || value.v !== 1) return null;
  const hostName = typeof value.hostName === 'string' ? cleanDeviceName(value.hostName) : '';
  switch (value.result) {
    case 'ok':
      return { result: 'ok', hostName };
    case 'refused':
      return { result: 'refused', hostName, reason: typeof value.reason === 'string' ? value.reason : 'unsupported' };
    case 'pending': {
      const { requestId, expiresInMs, nonce } = value;
      if (typeof requestId !== 'string' || typeof expiresInMs !== 'number' || !(expiresInMs > 0)) return null;
      if (!joining) return { result: 'pending', hostName, requestId, expiresInMs };
      // The code a person compares is computed from this; without it there is nothing to compare.
      const decoded = decodeBase64Url(nonce, RELAY_JOIN_NONCE_BYTES);
      if (!decoded) return null;
      return { result: 'pending', hostName, requestId, expiresInMs, nonce: decoded };
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// The room's text messages
// ---------------------------------------------------------------------------

const ERROR_CODES: readonly RelayErrorCode[] = ['targetUnavailable', 'tooLarge', 'rateLimited', 'badFrame'];

function isId(value: unknown): value is string {
  return typeof value === 'string' && RELAY_ID_PATTERN.test(value);
}

/**
 * One roster entry, or null when it does not say who it is. A stated key that
 * is not a key is left out: that device cannot be reached as a host, and the
 * rest of the roster is unaffected by what one device chose to state.
 */
function parsePeer(value: unknown): RelayPeer | null {
  if (!isObject(value)) return null;
  const { endpoint, device, kind, name, auth, keyId, noiseKey, connectedAt } = value;
  if (!isId(endpoint) || typeof device !== 'string' || !RELAY_DEVICE_ID_PATTERN.test(device)) return null;
  if (auth !== 'user' && auth !== 'host') return null;
  if (typeof connectedAt !== 'number' || !(RELAY_DEVICE_KINDS as readonly unknown[]).includes(kind)) return null;
  return {
    endpoint, device, kind: kind as RelayDeviceKind, auth, connectedAt,
    name: typeof name === 'string' ? cleanDeviceName(name) : '',
    ...(isId(keyId) ? { keyId } : {}),
    ...(decodeRelayPublicKey(noiseKey) ? { noiseKey: noiseKey as string } : {}),
  };
}

/** A room message a device acts on; null for a keepalive's answer and for anything it does not know. */
export function parseRoomMessage(text: string): RelayRoomMessage | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!isObject(value)) return null;
  switch (value.type) {
    case 'relayReady': {
      if (value.v !== 1 || !isId(value.endpoint) || !Array.isArray(value.peers)) return null;
      const peers = value.peers.map(parsePeer).filter((peer): peer is RelayPeer => peer !== null);
      return { type: 'relayReady', v: 1, endpoint: value.endpoint, peers, limits: value.limits as never };
    }
    case 'relayPeerJoined': {
      const peer = parsePeer(value.peer);
      return peer ? { type: 'relayPeerJoined', peer } : null;
    }
    case 'relayPeerLeft':
      return isId(value.endpoint) ? { type: 'relayPeerLeft', endpoint: value.endpoint } : null;
    case 'relayError': {
      if (!ERROR_CODES.includes(value.code as RelayErrorCode)) return null;
      return { type: 'relayError', code: value.code as RelayErrorCode, ...(isId(value.endpoint) ? { endpoint: value.endpoint } : {}), ...(isId(value.pipe) ? { pipe: value.pipe } : {}) };
    }
    default:
      return null;
  }
}
