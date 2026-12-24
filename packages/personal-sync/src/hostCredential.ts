/**
 * Challenges and tokens. Both are claims under a MAC, so the service keeps no
 * record of what it has issued and checks either without touching an object.
 */
import {
  RELAY_CHALLENGE_LIFETIME_MS,
  RELAY_CHALLENGE_NONCE_BYTES,
  RELAY_CHALLENGE_PREFIX,
  RELAY_ID_PATTERN,
  RELAY_TOKEN_LIFETIME_MS,
  RELAY_TOKEN_PREFIX,
  type RelayChallengeClaims,
  type RelayTokenClaims,
} from '@nimbalyst/collab-protocol';
import { fromBase64Url, toBase64Url, utf8 } from './bytes';
import type { RelayHostRecord } from './hostDirectory';
import { relayHostPrincipal, type RelayHostPrincipal } from './principals';

/** Two slots, so a secret can be replaced while what the other one signed is still good. */
export interface RelaySigningKeys {
  /** The slot new challenges and tokens are signed with. It must be in `secrets`. */
  active: string;
  /** By `kid`. */
  secrets: ReadonlyMap<string, string>;
}

/** Tells a host's token from every other credential by its shape alone. Proves nothing. */
export const looksLikeRelayToken = (token: string) => token.startsWith(`${RELAY_TOKEN_PREFIX}~`);

export async function mintChallenge(keys: RelaySigningKeys, keyId: string, now: number): Promise<string> {
  const claims: RelayChallengeClaims = {
    kid: keys.active,
    keyId,
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(RELAY_CHALLENGE_NONCE_BYTES))),
    // Rounded up, so what the caller is told in milliseconds is never longer than what it gets.
    exp: Math.ceil((now + RELAY_CHALLENGE_LIFETIME_MS) / 1000),
  };
  return seal(keys, RELAY_CHALLENGE_PREFIX, claims);
}

export async function mintToken(keys: RelaySigningKeys, keyId: string, record: RelayHostRecord, now: number): Promise<{ token: string; expiresAt: number }> {
  const exp = Math.ceil((now + RELAY_TOKEN_LIFETIME_MS) / 1000);
  const claims: RelayTokenClaims = {
    v: 1,
    kid: keys.active,
    typ: 'relayHost',
    org: record.orgId,
    user: record.userId,
    room: 'relay',
    hostId: record.hostId,
    keyId,
    noiseKey: record.noisePublicKey,
    iat: Math.floor(now / 1000),
    exp,
  };
  return { token: await seal(keys, RELAY_TOKEN_PREFIX, claims), expiresAt: exp * 1000 };
}

/** The key id a challenge was issued for, or null. */
export async function verifyChallenge(keys: RelaySigningKeys, challenge: string, now: number): Promise<string | null> {
  const claims = await open(keys, RELAY_CHALLENGE_PREFIX, challenge, now);
  return typeof claims?.keyId === 'string' && RELAY_ID_PATTERN.test(claims.keyId) ? claims.keyId : null;
}

/** Says who the token was issued to. Whether that host is still enrolled is a separate read. */
export async function verifyRelayToken(keys: RelaySigningKeys, token: string, now: number): Promise<RelayHostPrincipal | null> {
  const claims = await open(keys, RELAY_TOKEN_PREFIX, token, now);
  if (!claims || claims.v !== 1 || claims.typ !== 'relayHost' || claims.room !== 'relay') return null;
  const { org, user, hostId, keyId, noiseKey, exp } = claims;
  if (typeof org !== 'string' || typeof user !== 'string' || typeof hostId !== 'string'
    || typeof keyId !== 'string' || typeof noiseKey !== 'string') return null;
  return relayHostPrincipal({ orgId: org, userId: user, hostId, keyId, noiseKey, expiresAt: Number(exp) * 1000 });
}

async function seal(keys: RelaySigningKeys, prefix: string, claims: object): Promise<string> {
  const secret = keys.secrets.get(keys.active);
  if (!secret) throw new Error('The active signing slot is empty');
  const signed = `${prefix}~${toBase64Url(utf8(JSON.stringify(claims)))}`;
  const mac = await crypto.subtle.sign('HMAC', await macKey(secret, 'sign'), utf8(signed));
  return `${signed}~${toBase64Url(new Uint8Array(mac))}`;
}

async function open(keys: RelaySigningKeys, prefix: string, sealed: string, now: number): Promise<Record<string, unknown> | null> {
  const [head, encoded, mac, ...rest] = sealed.split('~');
  if (head !== prefix || !encoded || !mac || rest.length > 0) return null;
  const macBytes = fromBase64Url(mac);
  const claimBytes = fromBase64Url(encoded);
  if (!macBytes || !claimBytes) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(claimBytes));
  } catch {
    return null;
  }
  if (typeof claims !== 'object' || claims === null) return null;
  // Read before the MAC is checked, and used only to choose which of our own secrets to check it with.
  const { kid, exp } = claims as Record<string, unknown>;
  const secret = typeof kid === 'string' ? keys.secrets.get(kid) : undefined;
  if (!secret) return null;
  // `verify` compares in constant time.
  if (!(await crypto.subtle.verify('HMAC', await macKey(secret, 'verify'), macBytes, utf8(`${prefix}~${encoded}`)))) return null;
  return typeof exp === 'number' && now < exp * 1000 ? (claims as Record<string, unknown>) : null;
}

function macKey(secret: string, use: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
}
