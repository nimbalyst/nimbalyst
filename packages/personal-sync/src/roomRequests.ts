/**
 * What the worker says to a room. Both ends are in this package, so these names
 * are not part of the wire. A room trusts what is here because of the sentinel,
 * which only the worker knows, so the worker must build these requests itself
 * and never pass on a client's.
 */
import type { RelayDeviceKind, RelayPeerAuth } from '@nimbalyst/collab-protocol';
import { utf8 } from './bytes';

export const RELAY_ROOM_CONNECT_PATH = '/connect';
export const RELAY_ROOM_EXTEND_HOST_PATH = '/internal/extend-host';
export const RELAY_ROOM_CLOSE_HOST_PATH = '/internal/close-host';

const SENTINEL_HEADER = 'x-nimbalyst-worker-auth';
const CONNECT_HEADER = 'x-nimbalyst-relay-connect';

/** A connect the worker has authenticated and checked. */
export interface RelayRoomConnect {
  userId: string;
  endpoint: string;
  device: string;
  kind: RelayDeviceKind;
  /** As sent; the room cleans it. */
  name: string;
  auth: RelayPeerAuth;
  noiseKey?: string;
  /** The rest for a host only. */
  keyId?: string;
  expiresAt?: number;
  supersedes?: string;
}
export interface RelayRoomExtendHost {
  keyId: string;
  endpoint: string;
  expiresAt: number;
}
export interface RelayRoomCloseHost {
  keyId: string;
}

/** With no secret configured nothing is let in. */
export function carriesSentinel(request: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const expected = utf8(secret);
  const given = utf8(request.headers.get(SENTINEL_HEADER) ?? '');
  // The platform's comparison takes only equal lengths. The length is all that the time taken can tell.
  return given.length === expected.length && crypto.subtle.timingSafeEqual(given, expected);
}

/** Built from nothing, so no header a client sent can reach the room. */
export function roomConnectRequest(secret: string, connect: RelayRoomConnect): Request {
  return new Request(`https://relay-room${RELAY_ROOM_CONNECT_PATH}`, {
    headers: {
      Upgrade: 'websocket',
      [SENTINEL_HEADER]: secret,
      // A header holds only some characters, and a name can hold any.
      [CONNECT_HEADER]: encodeURIComponent(JSON.stringify(connect)),
    },
  });
}

export function roomInternalRequest(secret: string, path: string, body: RelayRoomExtendHost | RelayRoomCloseHost): Request {
  return new Request(`https://relay-room${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [SENTINEL_HEADER]: secret },
    body: JSON.stringify(body),
  });
}

export function readRoomConnect(request: Request): RelayRoomConnect | null {
  const header = request.headers.get(CONNECT_HEADER);
  return header ? (JSON.parse(decodeURIComponent(header)) as RelayRoomConnect) : null;
}
