/**
 * This computer's sign-in as reaching hosts through sync needs it: who is
 * signed in, and a token that is good now. It is the app's own sync sign-in
 * (`StytchAuthService`), asked and never copied; no token is stored or logged.
 */

import { getPersonalOrgId, getPersonalSessionJwt, getPersonalUserId, isAuthenticated, onAuthStateChange, refreshPersonalSessionDetailed, resolveSyncServerUrl } from '../StytchAuthService';
import { getSessionSyncConfig } from '../../utils/store';
import type { SyncAccount } from './hostSync';
import { SyncServiceError } from './syncServiceClient';

/** A token with less than this left is renewed first. */
const RENEW_BEFORE_MS = 60_000;

/**
 * The one service a sign-in goes to. The built-in address; a development build
 * may use the built-in local one instead. Neither is read from what the app
 * saved, and no address ever comes from a code or a host.
 */
export function syncOrigin(): string {
  return new URL(resolveSyncServerUrl(getSessionSyncConfig(), process.env.NODE_ENV !== 'production')).origin;
}

export function syncAccount(): SyncAccount | null {
  if (!isAuthenticated()) return null;
  // The account the token is for, which the service compares with the room.
  const orgId = getPersonalOrgId();
  const userId = getPersonalUserId();
  return orgId && userId ? { orgId, userId } : null;
}

export const onSyncAccountChange = (cb: () => void) => onAuthStateChange(() => cb());

/** When a token ends, as it says itself; 0 when it does not. The service checks it, this only saves a refusal. */
export function tokenEndsAt(token: string): number {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof exp === 'number' ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

/** `renew`: the service refused the one held, whatever it says of itself. */
export async function syncToken(renew = false, now: () => number = Date.now): Promise<string> {
  const held = getPersonalSessionJwt();
  if (held && !renew && tokenEndsAt(held) - now() > RENEW_BEFORE_MS) return held;
  const renewed = await refreshPersonalSessionDetailed(syncOrigin());
  const token = getPersonalSessionJwt();
  if (!renewed.ok || !token) throw new SyncServiceError(!renewed.ok && renewed.reason === 'network' ? 'serviceUnreachable' : 'notSignedIn');
  return token;
}
