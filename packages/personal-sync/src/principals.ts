/**
 * Who a request turned out to be. The two kinds are branded so one can never be
 * passed where the other is expected, and neither can be written by hand: a
 * user comes from the mounting service's own proof of sign-in, a host only from
 * `verifyRelayToken`.
 */
import type { VerifiedPersonalOrgId } from '@nimbalyst/collab-protocol';

declare const userBrand: unique symbol;
declare const hostBrand: unique symbol;

/** One person's personal account. It owns one relay room and a list of hosts. */
export interface RelayAccount {
  orgId: string;
  userId: string;
}

export interface RelayUserPrincipal extends RelayAccount {
  readonly [userBrand]: true;
  readonly orgId: VerifiedPersonalOrgId;
}

export interface RelayHostPrincipal extends RelayAccount {
  readonly [hostBrand]: true;
  readonly hostId: string;
  readonly keyId: string;
  readonly noiseKey: string;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
}

/** The org id must already carry the proof that it is the person's own. */
export function relayUserPrincipal(orgId: VerifiedPersonalOrgId, userId: string): RelayUserPrincipal {
  return { orgId, userId } as RelayUserPrincipal;
}

/** Called by `verifyRelayToken` and nothing else. */
export function relayHostPrincipal(fields: Omit<RelayHostPrincipal, typeof hostBrand>): RelayHostPrincipal {
  return fields as RelayHostPrincipal;
}

/**
 * - `user`: signed in, and the org is proven to be their personal one.
 * - `forbidden`: a good credential that may not be used here, such as one scoped to a team.
 * - `unauthenticated`: no good credential.
 * - `notConfigured`: the service cannot check credentials at all.
 */
export type RelayUserAuth =
  | { status: 'user'; principal: RelayUserPrincipal }
  | { status: 'forbidden' | 'unauthenticated' | 'notConfigured' };

/** Sign-in, supplied by whichever service mounts the relay. */
export interface RelayUserAuthenticator {
  /** `token` is what the request presented, wherever it carried it. */
  authenticate(token: string, request: Request): Promise<RelayUserAuth>;
}
