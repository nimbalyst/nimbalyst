/**
 * The relay's HTTP surface: the socket route and the six endpoints of host
 * enrollment. A service mounts it by calling `handleRelayRequest` with its own
 * `RelayService`; everything that differs between services is in that object.
 */
import {
  RELAY_CHALLENGE_LIFETIME_MS,
  RELAY_DEVICE_ID_PATTERN,
  RELAY_DEVICE_KINDS,
  RELAY_HOST_CHALLENGE_PATH,
  RELAY_HOST_ENROLL_PATH,
  RELAY_HOST_IP_WINDOW_MS,
  RELAY_HOST_KEY_WINDOW_MS,
  RELAY_HOST_LIST_PATH,
  RELAY_HOST_REMOVE_PATH,
  RELAY_HOST_TOKEN_PATH,
  RELAY_HOST_UNENROLL_PATH,
  RELAY_HOST_USER_WINDOW_MS,
  RELAY_ID_PATTERN,
  RELAY_NAME_MAX_BYTES,
  RELAY_PROTOCOL_VERSION,
  RELAY_SIGNATURE_BYTES,
  RELAY_TOKEN_LIFETIME_MS,
  cleanDeviceName,
  relayBindingMessage,
  relayHostAnswerMessage,
  relayRoomPath,
  type RelayDeviceKind,
  type RelayHostChallengeResponse,
  type RelayHostEnrollResponse,
  type RelayHostListResponse,
  type RelayHostPurpose,
  type RelayHostTokenResponse,
} from '@nimbalyst/collab-protocol';
import { bytesOfLength, ed25519Verifies, publicKeyBytes, relayKeyId, utf8 } from './bytes';
import { looksLikeRelayToken, mintChallenge, mintToken, verifyChallenge, verifyRelayToken, type RelaySigningKeys } from './hostCredential';
import type { RelayHostDirectory, RelayHostRecord } from './hostDirectory';
import type { RelayAccount, RelayUserAuthenticator, RelayUserPrincipal } from './principals';
import type { RelayRoom } from './relayRoom';
import {
  RELAY_ROOM_CLOSE_HOST_PATH,
  RELAY_ROOM_EXTEND_HOST_PATH,
  roomConnectRequest,
  roomInternalRequest,
  type RelayRoomCloseHost,
  type RelayRoomConnect,
  type RelayRoomExtendHost,
} from './roomRequests';

/** The shape of the platform's rate limiting binding. */
export interface RelayLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RelayService {
  users: RelayUserAuthenticator;
  /** Null when the service cannot tell which hosts are enrolled; every endpoint then answers 503. */
  hosts: RelayHostDirectory | null;
  /** Null when no secret is configured; every endpoint then answers 503. */
  signingKeys: RelaySigningKeys | null;
  rooms: DurableObjectNamespace<RelayRoom>;
  /** The `WORKER_INTERNAL_SECRET` the room has. */
  internalSecret: string | undefined;
  /** The origin hosts sign into their answers, as `new URL(x).origin` gives it. */
  origin: string;
  /** A limiter that is missing or fails answers 503: the limits are never silently off. */
  limits: {
    /** 5 in 10 seconds. */
    perAddress?: RelayLimiter;
    /** 30 in a minute. */
    perKey?: RelayLimiter;
    /** 10 in a minute. */
    perUser?: RelayLimiter;
  };
  /**
   * A service's own guard, run before anything else on a connect and on the
   * endpoints a signed-in user calls. A response it gives is the answer.
   */
  guard?(request: Request): Promise<Response | null>;
  now?(): number;
}

const RELAY_ROOM_PATH = /^\/sync\/org:([^:/]+):user:([^:/]+):relay(\/.*)?$/;
/** The largest body any endpoint has a use for is well under this. */
const MAX_BODY_BYTES = 8 * 1024;
const NODE_CREDENTIAL_PREFIX = 'nimnode_v1~';

/** Null when the path is not one of the relay's, so the caller goes on routing. */
export async function handleRelayRequest(request: Request, service: RelayService): Promise<Response | null> {
  const url = new URL(request.url);
  const room = RELAY_ROOM_PATH.exec(url.pathname);
  if (room) {
    if (url.pathname.includes('/internal/')) return refuse(403, 'forbidden');
    if (room[3]) return refuse(404, 'notFound');
    return connect(request, url, { orgId: room[1]!, userId: room[2]! }, service);
  }
  const endpoint = ENDPOINTS[url.pathname];
  if (!endpoint) return null;
  if (request.method !== endpoint.method) return refuse(405, 'methodNotAllowed', { Allow: endpoint.method });
  const { hosts, signingKeys, internalSecret } = service;
  if (!hosts || !signingKeys?.secrets.get(signingKeys.active) || !internalSecret) return refuse(503, 'notConfigured');
  try {
    return await endpoint.handle(request, { ...service, hosts, signingKeys, internalSecret });
  } catch (error) {
    if (error instanceof Refusal) return error.response;
    throw error;
  }
}

/** Removes every host of an account: for a service that deletes accounts. */
export async function removeAccountHosts(account: RelayAccount, service: Pick<RelayService, 'hosts' | 'rooms' | 'internalSecret'>): Promise<void> {
  const { hosts, rooms, internalSecret } = service;
  if (!hosts || !internalSecret) throw new Error('The relay is not configured');
  for (const { keyId } of await hosts.list(account)) await removeHost(account, keyId, { hosts, rooms, internalSecret });
}

/** A service whose secrets and directory have been found present. */
interface Ready extends RelayService {
  hosts: RelayHostDirectory;
  signingKeys: RelaySigningKeys;
  internalSecret: string;
}

const clock = (service: RelayService) => service.now?.() ?? Date.now();

// ---------------------------------------------------------------------------
// The socket
// ---------------------------------------------------------------------------

async function connect(request: Request, url: URL, room: RelayAccount, service: RelayService): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return refuse(426, 'upgradeRequired', { Upgrade: 'websocket' });
  const guarded = await service.guard?.(request);
  if (guarded) return guarded;

  const token = presentedToken(request, url);
  // Which rules a parameter must meet depends on the kind of credential, so its shape is looked at first and its proof later.
  const asHost = token !== null && looksLikeRelayToken(token);
  const params = connectParams(url.searchParams, asHost);
  if (!params) return refuse(400, 'badRequest');
  if (!token) return refuse(401, 'unauthorized');
  if (token.startsWith(NODE_CREDENTIAL_PREFIX)) return refuse(403, 'forbidden');
  const { hosts, signingKeys, internalSecret } = service;
  if (!internalSecret) return refuse(503, 'notConfigured');
  const relayRoom = service.rooms.get(service.rooms.idFromName(roomName(room.userId)));

  if (!asHost) {
    const auth = await service.users.authenticate(token, request);
    if (auth.status !== 'user') return refuseUser(auth.status);
    if (auth.principal.orgId !== room.orgId || auth.principal.userId !== room.userId) return refuse(403, 'forbidden');
    if (params.supersedes !== undefined) return refuse(400, 'badRequest');
    return relayRoom.fetch(roomConnectRequest(internalSecret, {
      userId: room.userId,
      endpoint: params.endpoint,
      device: params.device,
      kind: params.kind,
      name: params.name,
      auth: 'user',
      ...(params.noiseKey !== undefined && { noiseKey: params.noiseKey }),
    } satisfies RelayRoomConnect));
  }

  if (!hosts || !signingKeys?.secrets.get(signingKeys.active)) return refuse(503, 'notConfigured');
  const host = await verifyRelayToken(signingKeys, token, clock(service));
  if (!host) return refuse(401, 'unauthorized');
  const enrolled = async () => {
    const record = await hosts.read(host.keyId);
    return record !== null && record.userId === host.userId && record.orgId === host.orgId && record.hostId === host.hostId
      // The room shows the token's key to everyone, so a token from before the host changed it would show the old one.
      && record.noisePublicKey === host.noiseKey;
  };
  if (!(await enrolled())) return refuse(401, 'notEnrolled');
  if (host.orgId !== room.orgId || host.userId !== room.userId) return refuse(403, 'forbidden');
  const response = await relayRoom.fetch(roomConnectRequest(internalSecret, {
    userId: room.userId,
    endpoint: params.endpoint,
    device: host.hostId,
    kind: 'host',
    name: params.name,
    auth: 'host',
    keyId: host.keyId,
    noiseKey: host.noiseKey,
    expiresAt: host.expiresAt,
    ...(params.supersedes !== undefined && { supersedes: params.supersedes }),
  } satisfies RelayRoomConnect));
  // A removal that ran between the read above and the accept closed the room's
  // sockets before this one was among them. Nothing else would close it until
  // its token ended, so the record is read once more now that it can be found.
  if (response.status === 101 && hosts.changes && !(await enrolled())) {
    await closeHostSockets(host, host.keyId, { rooms: service.rooms, internalSecret });
  }
  return response;
}

/** The header decides when there is one, and then the query is not looked at. */
function presentedToken(request: Request, url: URL): string | null {
  const header = request.headers.get('Authorization');
  if (header === null) return url.searchParams.get('token') || null;
  return /^Bearer (\S+)$/i.exec(header)?.[1] ?? null;
}

interface ConnectParams {
  endpoint: string;
  device: string;
  kind: RelayDeviceKind;
  name: string;
  noiseKey?: string;
  supersedes?: string;
}

/** Null when one breaks its rule. With a host token, what the token overrides is ignored whatever it holds. */
function connectParams(query: URLSearchParams, asHost: boolean): ConnectParams | null {
  const endpoint = query.get('endpoint') ?? '';
  const device = query.get('device') ?? '';
  const kind = RELAY_DEVICE_KINDS.find(known => known === query.get('kind'));
  const name = query.get('name') ?? '';
  const noiseKey = query.get('noiseKey');
  const supersedes = query.get('supersedes');
  if (query.get('v') !== String(RELAY_PROTOCOL_VERSION) || !RELAY_ID_PATTERN.test(endpoint)) return null;
  if (utf8(name).length > RELAY_NAME_MAX_BYTES) return null;
  if (supersedes !== null && !RELAY_ID_PATTERN.test(supersedes)) return null;
  const rest = { endpoint, name, ...(supersedes !== null && { supersedes }) };
  if (asHost) return { ...rest, device: '', kind: 'host' };
  if (!kind || !RELAY_DEVICE_ID_PATTERN.test(device)) return null;
  if (noiseKey !== null && !publicKeyBytes(noiseKey)) return null;
  return { ...rest, device, kind, ...(noiseKey !== null && { noiseKey }) };
}

const roomName = (userId: string) => `user:${userId}:relay`;

function callRoom(account: RelayAccount, path: string, body: RelayRoomExtendHost | RelayRoomCloseHost, { rooms, internalSecret }: Pick<Ready, 'rooms' | 'internalSecret'>): Promise<Response> {
  return rooms.get(rooms.idFromName(roomName(account.userId))).fetch(roomInternalRequest(internalSecret, path, body));
}

async function closeHostSockets(account: RelayAccount, keyId: string, service: Pick<Ready, 'rooms' | 'internalSecret'>): Promise<void> {
  const response = await callRoom(account, RELAY_ROOM_CLOSE_HOST_PATH, { keyId }, service);
  if (!response.ok) throw new Error(`The relay room answered ${response.status} to closing a host`);
}

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------

/** Thrown to give the answer from inside a helper. */
class Refusal extends Error {
  constructor(readonly response: Response) {
    super('refused');
  }
}

const ENDPOINTS: Record<string, { method: string; handle: (request: Request, service: Ready) => Promise<Response> }> = {
  [RELAY_HOST_ENROLL_PATH]: { method: 'POST', handle: enroll },
  [RELAY_HOST_CHALLENGE_PATH]: { method: 'POST', handle: challenge },
  [RELAY_HOST_TOKEN_PATH]: { method: 'POST', handle: token },
  [RELAY_HOST_UNENROLL_PATH]: { method: 'POST', handle: unenroll },
  [RELAY_HOST_REMOVE_PATH]: { method: 'POST', handle: remove },
  [RELAY_HOST_LIST_PATH]: { method: 'GET', handle: list },
};

async function enroll(request: Request, service: Ready): Promise<Response> {
  const changes = changesOf(service);
  const user = await signedInUser(request, service);
  const { hostId, name, signingPublicKey, noisePublicKey, bindingSignature, enrolledByDevice = '' } = await bodyOf(request);
  const signingKey = publicKeyBytes(signingPublicKey);
  const noiseKey = publicKeyBytes(noisePublicKey);
  const binding = bytesOfLength(bindingSignature, RELAY_SIGNATURE_BYTES);
  if (!signingKey || !noiseKey || !binding || typeof name !== 'string'
    || typeof hostId !== 'string' || !RELAY_DEVICE_ID_PATTERN.test(hostId)
    || typeof enrolledByDevice !== 'string' || (enrolledByDevice !== '' && !RELAY_DEVICE_ID_PATTERN.test(enrolledByDevice))) {
    return refuse(400, 'badRequest');
  }
  if (!(await ed25519Verifies(signingKey, binding, relayBindingMessage(hostId, noiseKey)))) return refuse(403, 'badBinding');

  const keyId = await relayKeyId(signingKey);
  const outcome = await changes.enroll(keyId, {
    orgId: user.orgId,
    userId: user.userId,
    hostId,
    name: cleanDeviceName(name),
    signingPublicKey: signingPublicKey as string,
    noisePublicKey: noisePublicKey as string,
    enrolledByDevice,
    enrolledAt: clock(service),
  });
  if (outcome !== 'enrolled') return refuse(409, outcome);
  return Response.json({ keyId, roomPath: relayRoomPath(user.orgId, user.userId) } satisfies RelayHostEnrollResponse);
}

/** The same answer for a key id nobody enrolled, so asking tells nothing. */
async function challenge(request: Request, service: Ready): Promise<Response> {
  await limitAddress(request, service);
  const { keyId } = await bodyOf(request);
  if (typeof keyId !== 'string' || !RELAY_ID_PATTERN.test(keyId)) return refuse(400, 'badRequest');
  return Response.json({
    challenge: await mintChallenge(service.signingKeys, keyId, clock(service)),
    expiresInMs: RELAY_CHALLENGE_LIFETIME_MS,
  } satisfies RelayHostChallengeResponse);
}

async function token(request: Request, service: Ready): Promise<Response> {
  await limitAddress(request, service);
  const body = await bodyOf(request);
  const { extendEndpoint } = body;
  if (extendEndpoint !== undefined && (typeof extendEndpoint !== 'string' || !RELAY_ID_PATTERN.test(extendEndpoint))) return refuse(400, 'badRequest');
  const { keyId, record } = await answeredHost(body, 'token', service);
  const { token: minted, expiresAt } = await mintToken(service.signingKeys, keyId, record, clock(service));
  if (extendEndpoint !== undefined) {
    try {
      await callRoom(record, RELAY_ROOM_EXTEND_HOST_PATH, { keyId, endpoint: extendEndpoint, expiresAt }, service);
    } catch (error) {
      // The token is good either way. Without the extension the host's socket ends with 4004 and it connects again with this one.
      console.error(JSON.stringify({ message: 'Could not extend a relay host socket', error: String(error) }));
    }
  }
  return Response.json({
    token: minted,
    expiresInMs: RELAY_TOKEN_LIFETIME_MS,
    roomPath: relayRoomPath(record.orgId, record.userId),
    hostId: record.hostId,
  } satisfies RelayHostTokenResponse);
}

async function unenroll(request: Request, service: Ready): Promise<Response> {
  changesOf(service);
  await limitAddress(request, service);
  const { keyId, record } = await answeredHost(await bodyOf(request), 'unenroll', service);
  await removeHost(record, keyId, service);
  return Response.json({});
}

async function remove(request: Request, service: Ready): Promise<Response> {
  changesOf(service);
  const user = await signedInUser(request, service);
  const { keyId } = await bodyOf(request);
  if (typeof keyId !== 'string' || !RELAY_ID_PATTERN.test(keyId)) return refuse(400, 'badRequest');
  await removeHost(user, keyId, service);
  return Response.json({});
}

async function list(request: Request, service: Ready): Promise<Response> {
  const user = await signedInUser(request, service);
  return Response.json({ hosts: await service.hosts.list(user) } satisfies RelayHostListResponse);
}

/** The record goes first, so no connect or token can succeed once the sockets have been closed. */
async function removeHost(account: RelayAccount, keyId: string, service: Pick<Ready, 'hosts' | 'rooms' | 'internalSecret'>): Promise<void> {
  await service.hosts.changes?.remove(account, keyId);
  await closeHostSockets(account, keyId, service);
}

function changesOf(service: Ready): NonNullable<RelayHostDirectory['changes']> {
  if (!service.hosts.changes) throw new Refusal(refuse(405, 'hostsAreFixed', { Allow: '' }));
  return service.hosts.changes;
}

/** The host a signed answer to a challenge proves. The challenge comes first because it costs no object. */
async function answeredHost(body: Record<string, unknown>, purpose: RelayHostPurpose, service: Ready): Promise<{ keyId: string; record: RelayHostRecord }> {
  if (typeof body.challenge !== 'string') throw new Refusal(refuse(400, 'badRequest'));
  const keyId = await verifyChallenge(service.signingKeys, body.challenge, clock(service));
  if (!keyId) throw new Refusal(refuse(401, 'badChallenge'));
  const record = await service.hosts.read(keyId);
  if (!record) throw new Refusal(refuse(404, 'notEnrolled'));
  const signature = bytesOfLength(body.signature, RELAY_SIGNATURE_BYTES);
  const signingKey = publicKeyBytes(record.signingPublicKey);
  if (!signature || !signingKey
    || !(await ed25519Verifies(signingKey, signature, relayHostAnswerMessage(purpose, service.origin, body.challenge)))) {
    throw new Refusal(refuse(401, 'badSignature'));
  }
  // Only now: every device in the account sees the key id, so a limit spent any
  // earlier would let one of them keep this host from renewing its token.
  await limit(service.limits.perKey, keyId, RELAY_HOST_KEY_WINDOW_MS);
  return { keyId, record };
}

async function signedInUser(request: Request, service: Ready): Promise<RelayUserPrincipal> {
  const guarded = await service.guard?.(request);
  if (guarded) throw new Refusal(guarded);
  const presented = /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!presented) throw new Refusal(refuse(401, 'unauthorized'));
  if (looksLikeRelayToken(presented) || presented.startsWith(NODE_CREDENTIAL_PREFIX)) throw new Refusal(refuse(403, 'forbidden'));
  const auth = await service.users.authenticate(presented, request);
  if (auth.status !== 'user') throw new Refusal(refuseUser(auth.status));
  await limit(service.limits.perUser, auth.principal.userId, RELAY_HOST_USER_WINDOW_MS);
  return auth.principal;
}

function refuseUser(status: 'forbidden' | 'unauthenticated' | 'notConfigured'): Response {
  if (status === 'forbidden') return refuse(403, 'forbidden');
  return status === 'notConfigured' ? refuse(503, 'notConfigured') : refuse(401, 'unauthorized');
}

/** One budget for `challenge`, `token` and `unenroll` together. It is what bounds record reads by someone who proves nothing. The platform sets this header itself and drops a client's. */
const limitAddress = (request: Request, service: Ready) =>
  limit(service.limits.perAddress, request.headers.get('CF-Connecting-IP') ?? 'unknown', RELAY_HOST_IP_WINDOW_MS);

async function limit(limiter: RelayLimiter | undefined, key: string, windowMs: number): Promise<void> {
  if (!limiter) throw new Refusal(refuse(503, 'notConfigured'));
  let allowed: boolean;
  try {
    allowed = (await limiter.limit({ key })).success;
  } catch (error) {
    console.error(JSON.stringify({ message: 'A relay rate limiter failed', error: String(error) }));
    throw new Refusal(refuse(503, 'unavailable'));
  }
  if (!allowed) throw new Refusal(refuse(429, 'rateLimited', { 'Retry-After': String(windowMs / 1000) }));
}

/** A JSON object within the size limit; anything else is refused. */
async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const bad = () => new Refusal(refuse(400, 'badRequest'));
  if (!request.body) throw bad();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw bad();
    }
    chunks.push(value);
  }
  try {
    const parsed: unknown = JSON.parse(await new Blob(chunks).text());
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* refused below */ }
  throw bad();
}

function refuse(status: number, code: string, headers: Record<string, string> = {}): Response {
  return Response.json({ code }, { status, headers });
}
