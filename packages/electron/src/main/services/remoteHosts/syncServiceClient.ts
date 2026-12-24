/**
 * The service's part of reaching hosts through Nimbalyst sync: which hosts the
 * account has enrolled. A person's sign-in goes to the one origin this is made
 * with and nowhere else: no redirects.
 *
 * No request is made again by itself here.
 */

import {
  RELAY_HOST_ENROLL_PATH,
  RELAY_HOST_LIST_PATH,
  RELAY_HOST_REMOVE_PATH,
  RELAY_ID_PATTERN,
  cleanDeviceName,
  type RelayEnrolledHost,
  type RelayHostEnrollRequest,
} from '@nimbalyst/collab-protocol';
import { decodeRelayPublicKey } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import type { HostSyncProblem } from '../../../shared/remoteHostSync';

const REQUEST_TIMEOUT_MS = 15_000;

/** Why the service did not do it. `notServed`: it is an earlier one, which has none of these routes. */
export class SyncServiceError extends Error {
  constructor(readonly why: Extract<HostSyncProblem, 'notSignedIn' | 'notServed' | 'serviceUnreachable' | 'serviceRefused' | 'otherAccount' | 'tooManyHosts'>, readonly status?: number, readonly code?: string) {
    super(`Nimbalyst sync: ${why}${status ? ` (${status}${code ? ` ${code}` : ''})` : ''}`);
    this.name = 'SyncServiceError';
  }
}

export interface SyncServiceClient {
  list(): Promise<RelayEnrolledHost[]>;
  enroll(host: RelayHostEnrollRequest): Promise<{ keyId: string; roomPath: string }>;
  /** Resolves too when the host was not enrolled. */
  remove(keyId: string): Promise<void>;
}

export function createSyncServiceClient(options: { origin: string; token(): Promise<string>; fetch: typeof fetch; timeoutMs?: number }): SyncServiceClient {
  const { origin } = options;

  async function call(path: string, body?: object): Promise<{ status: number; json: Record<string, unknown> }> {
    let token: string;
    try { token = await options.token(); } catch (error) { throw error instanceof SyncServiceError ? error : new SyncServiceError('serviceUnreachable'); }
    let status: number;
    let json: Record<string, unknown> | null = null;
    try {
      const response = await options.fetch(`${origin}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      ({ status } = response);
      const parsed: unknown = await response.json().catch(() => null);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
    } catch {
      throw new SyncServiceError('serviceUnreachable');
    }
    const code = typeof json?.code === 'string' ? json.code : undefined;
    if (status === 200 && json) return { status, json };
    // A 404 with one of the relay's codes is an answer; without one, nobody there knows the route.
    if (status === 404 && code === undefined) throw new SyncServiceError('notServed', status);
    if (status === 401) throw new SyncServiceError('notSignedIn', status, code);
    if (code === 'enrolledElsewhere') throw new SyncServiceError('otherAccount', status, code);
    if (code === 'tooManyHosts') throw new SyncServiceError('tooManyHosts', status, code);
    throw new SyncServiceError(status >= 500 || status === 429 ? 'serviceUnreachable' : 'serviceRefused', status, code);
  }

  return {
    async list() {
      const { json } = await call(RELAY_HOST_LIST_PATH);
      const hosts = Array.isArray(json.hosts) ? json.hosts as Array<Partial<RelayEnrolledHost> | null> : [];
      return hosts.filter((host): host is RelayEnrolledHost => typeof host?.keyId === 'string' && RELAY_ID_PATTERN.test(host.keyId)
        && typeof host.hostId === 'string' && typeof host.name === 'string' && decodeRelayPublicKey(host.noisePublicKey) !== null)
        .map((host) => ({ ...host, name: cleanDeviceName(host.name) }));
    },
    async enroll(host) {
      const { json } = await call(RELAY_HOST_ENROLL_PATH, host);
      if (typeof json.keyId !== 'string' || typeof json.roomPath !== 'string') throw new SyncServiceError('serviceRefused', 200);
      return { keyId: json.keyId, roomPath: json.roomPath };
    },
    async remove(keyId) {
      try { await call(RELAY_HOST_REMOVE_PATH, { keyId }); } catch (error) {
        if (!(error instanceof SyncServiceError && error.status === 404 && error.why !== 'notServed')) throw error;
      }
    },
  };
}
