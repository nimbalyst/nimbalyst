/**
 * Nimbalyst sync as a desktop and its hosts see it, in this process: the
 * service that keeps which hosts an account enrolled, the room of the runtime's
 * own tests (`forwarder.ts`), and hosts whose relay is the production one.
 *
 * Every request to the service is on record, so a test can say that there was
 * none. Test-only: `packages/node` is imported by path, as in `localHostLab.ts`.
 */

import { createHash } from 'node:crypto';
import { RELAY_TOKEN_LIFETIME_MS, type HostDeviceRequest, type HostRelayIdentity, type RelayEnrolledHost } from '@nimbalyst/collab-protocol';
import { asPersonalMemberId } from '@nimbalyst/runtime/auth/jwtScopes';
import { systemClock, type RelayClock } from '@nimbalyst/runtime/sync/hostSession/relay/clock';
import type { RelaySocketFactory } from '@nimbalyst/runtime/sync/hostSession/relay/link';
import { createHostRelay, type HostRelay } from '../../../../../../node/src/serve/relay/hostRelay';
import { createForwarder } from '../../../../../../runtime/src/sync/hostSession/relay/__tests__/forwarder';
import type { FakeClock } from '../../../../../../runtime/src/sync/hostSession/relay/__tests__/fakeClock';

export const SYNC_ORIGIN = 'https://sync.example.test';
export const ACCOUNT = { orgId: 'o', userId: asPersonalMemberId('u') };
export const ROOM_PATH = '/sync/org:o:user:u:relay';

export interface ServiceRequest { name: string; bearer: string | null; body: Record<string, unknown> | null }

export function createSyncLab(options: { clock?: RelayClock } = {}) {
  const clock = options.clock ?? systemClock;
  // The room needs only the time and timers of its clock.
  const room = createForwarder(clock as FakeClock);
  const requests: ServiceRequest[] = [];
  const enrolled = new Map<string, RelayEnrolledHost>();
  const service = {
    /** `absent`: an earlier service, which has none of these routes. */
    mode: 'serves' as 'serves' | 'absent' | 'down',
    requests,
    enrolled,
    /** Said to the next request of that name in place of the usual answer. */
    instead: [] as Array<{ name: string; status: number; body: object }>,
    /** Requests a desktop made, by name. */
    asked: () => requests.filter((one) => one.bearer !== null).map((one) => one.name),
  };

  const answer = (status: number, body: object | null) => new Response(body === null ? 'Not Found' : JSON.stringify(body), { status });

  const serviceFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const { origin, pathname } = new URL(String(url));
    if (origin !== SYNC_ORIGIN) throw new Error(`a request to ${origin}`);
    const name = pathname.replace('/auth/relay-host/', '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    const bearer = new Headers(init.headers).get('Authorization');
    requests.push({ name, bearer, body });
    if (service.mode === 'down') throw new TypeError('fetch failed');
    if (service.mode === 'absent') return answer(404, null);
    if (service.instead[0]?.name === name) { const { status, body: said } = service.instead.shift()!; return answer(status, said); }
    switch (name) {
      case 'list': return answer(200, { hosts: [...enrolled.values()] });
      case 'enroll': {
        const { hostId, name: hostName, signingPublicKey, noisePublicKey, enrolledByDevice } = body as Record<string, string>;
        const keyId = keyIdOf(signingPublicKey);
        enrolled.set(keyId, { keyId, hostId, name: hostName, noisePublicKey, enrolledAt: Date.now(), enrolledByDevice: enrolledByDevice ?? '' });
        return answer(200, { keyId, roomPath: ROOM_PATH });
      }
      case 'remove': {
        const { keyId } = body as { keyId: string };
        if (!enrolled.delete(keyId)) return answer(404, { code: 'notEnrolled' });
        for (const socket of room.sockets()) if (socket.peer.keyId === keyId) socket.close(4003);
        return answer(200, {});
      }
      // A host's own requests. What it signs is not checked: the service's tests do that. The challenge names its key.
      case 'challenge': return answer(200, { challenge: `c:${(body as { keyId: string }).keyId}`, expiresInMs: 120_000 });
      case 'token':
      case 'unenroll': {
        const keyId = (body as { challenge: string }).challenge.slice(2);
        const host = enrolled.get(keyId);
        if (!host) return answer(404, { code: 'notEnrolled' });
        if (name === 'unenroll') { enrolled.delete(keyId); return answer(200, {}); }
        return answer(200, { token: 'host-token', expiresInMs: RELAY_TOKEN_LIFETIME_MS, roomPath: ROOM_PATH, hostId: host.hostId });
      }
      default: return answer(404, null);
    }
  }) as typeof fetch;

  /** The relay of a host with its files in `stateDir`, for `startLocalHostLab`. */
  function relayOf(stateDir: string, host: { hostId: string; hostName: string }): HostRelay {
    let identity: HostRelayIdentity | null = null;
    const socket: RelaySocketFactory = (open, events) => room.socketFor({ auth: 'host', hostId: host.hostId, keyId: identity!.keyId, noiseKey: identity!.noisePublicKey })(open, events);
    const relay: HostRelay = createHostRelay({
      stateDir, ...host, clock, fetch: serviceFetch, random: () => 0, log: () => {},
      async loadSockets() {
        identity = await askRelay<HostRelayIdentity>(relay, { type: 'getRelayIdentity' });
        return { factory: socket, close: async () => {} };
      },
    });
    return relay;
  }

  return { clock, room, service, fetch: serviceFetch, relayOf, socket: room.socketFor({ auth: 'user' }) };
}
export type SyncLab = ReturnType<typeof createSyncLab>;

/** A request as made on the host itself. */
export async function askRelay<T>(relay: HostRelay, request: Record<string, unknown> & { type: string }): Promise<T> {
  const { result, afterReply } = await relay.run({ reqId: 'lab', ...request } as unknown as HostDeviceRequest, { origin: { route: 'local' }, send: () => {}, onClose: () => {} });
  afterReply?.();
  return result as T;
}

function keyIdOf(signingPublicKey: string): string {
  return createHash('sha256').update('nimbalyst-relay-key-v1\0').update(Buffer.from(signingPublicKey, 'base64url')).digest('hex').slice(0, 32);
}
