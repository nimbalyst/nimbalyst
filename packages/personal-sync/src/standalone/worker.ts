/**
 * The relay on its own, for one person who runs it in their own account. Being
 * signed in means holding the worker's bearer secret.
 *
 * Every secret comes from the worker's configuration and none has a default:
 * with one missing, whatever needs it answers 503.
 */
import { asVerifiedPersonalOrgId } from '@nimbalyst/collab-protocol';
import { secretsEqual } from '../bytes';
import type { RelaySigningKeys } from '../hostCredential';
import { fixedHostDirectory, storedHostDirectory, type RelayFixedHost, type RelayHostDirectory } from '../hostDirectory';
import type { RelayHostEnrollment } from '../hostEnrollment';
import { relayUserPrincipal, type RelayAccount, type RelayUserAuthenticator } from '../principals';
import type { RelayRoom, RelayRoomEnv } from '../relayRoom';
import { handleRelayRequest, type RelayLimiter, type RelayService } from '../service';

export { RelayHostEnrollment } from '../hostEnrollment';
export { RelayRoom } from '../relayRoom';

export interface StandaloneEnv extends RelayRoomEnv {
  RELAY_ROOM: DurableObjectNamespace<RelayRoom>;
  RELAY_HOST_ENROLLMENT: DurableObjectNamespace<RelayHostEnrollment>;
  RELAY_HOST_ADDRESS_LIMITER?: RelayLimiter;
  RELAY_HOST_KEY_LIMITER?: RelayLimiter;
  RELAY_HOST_USER_LIMITER?: RelayLimiter;
  /** Secret: what the person's devices present to sign in. */
  RELAY_BEARER_SECRET?: string;
  /** Secrets: the two slots challenges and tokens are signed with. */
  RELAY_SIGNING_SECRET_A?: string;
  RELAY_SIGNING_SECRET_B?: string;
  /** `a` or `b`: the slot that signs. The other is still accepted while it is set. */
  RELAY_SIGNING_ACTIVE?: string;
  RELAY_ORG_ID?: string;
  RELAY_USER_ID?: string;
  /** When set, these hosts and no others are enrolled, and nothing is stored. */
  RELAY_FIXED_HOSTS?: string | RelayFixedHost[];
}

export default {
  async fetch(request: Request, env: StandaloneEnv): Promise<Response> {
    const response = await handleRelayRequest(request, await standaloneService(request, env));
    if (response) return response;
    // The relay is the only room here, and no credential opens another.
    const { pathname } = new URL(request.url);
    return pathname.startsWith('/sync/')
      ? Response.json({ code: 'forbidden' }, { status: 403 })
      : Response.json({ code: 'notFound' }, { status: 404 });
  },
};

export async function standaloneService(request: Request, env: StandaloneEnv): Promise<RelayService> {
  const tenant = { orgId: env.RELAY_ORG_ID || 'standalone', userId: env.RELAY_USER_ID || 'owner' };
  return {
    users: bearerSecretUsers(env.RELAY_BEARER_SECRET, tenant),
    hosts: await hostsOf(env, tenant),
    signingKeys: signingKeysOf(env),
    rooms: env.RELAY_ROOM,
    internalSecret: env.WORKER_INTERNAL_SECRET,
    origin: new URL(request.url).origin,
    limits: { perAddress: env.RELAY_HOST_ADDRESS_LIMITER, perKey: env.RELAY_HOST_KEY_LIMITER, perUser: env.RELAY_HOST_USER_LIMITER },
  };
}

export function bearerSecretUsers(secret: string | undefined, { orgId, userId }: RelayAccount): RelayUserAuthenticator {
  return {
    async authenticate(token) {
      if (!secret) return { status: 'notConfigured' };
      if (!(await secretsEqual(token, secret))) return { status: 'unauthenticated' };
      // The one tenant of this worker is, by its configuration, the person whose account it is.
      return { status: 'user', principal: relayUserPrincipal(asVerifiedPersonalOrgId(orgId), userId) };
    },
  };
}

function signingKeysOf(env: StandaloneEnv): RelaySigningKeys | null {
  const secrets = new Map<string, string>();
  if (env.RELAY_SIGNING_SECRET_A) secrets.set('a', env.RELAY_SIGNING_SECRET_A);
  if (env.RELAY_SIGNING_SECRET_B) secrets.set('b', env.RELAY_SIGNING_SECRET_B);
  const active = env.RELAY_SIGNING_ACTIVE || 'a';
  return secrets.has(active) ? { active, secrets } : null;
}

async function hostsOf(env: StandaloneEnv, tenant: RelayAccount): Promise<RelayHostDirectory | null> {
  const fixed = env.RELAY_FIXED_HOSTS;
  if (!fixed) return storedHostDirectory(env.RELAY_HOST_ENROLLMENT);
  try {
    const hosts: unknown = typeof fixed === 'string' ? JSON.parse(fixed) : fixed;
    if (!Array.isArray(hosts)) throw new Error('It is not a list');
    return await fixedHostDirectory(hosts, tenant);
  } catch (error) {
    // Falling back to stored hosts would let in hosts the person chose not to allow.
    console.error(JSON.stringify({ message: 'RELAY_FIXED_HOSTS cannot be used', error: String(error) }));
    return null;
  }
}
