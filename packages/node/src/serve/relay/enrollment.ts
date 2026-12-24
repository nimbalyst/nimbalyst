/**
 * The host's requests to the service: a challenge, a token for the room, and
 * taking its own enrollment away. Each is answered by signing, so nothing the
 * host holds is ever sent.
 *
 * A 429 is waited out here, so a caller sees either an answer or a failure.
 */

import {
  RELAY_HOST_CHALLENGE_PATH,
  RELAY_HOST_TOKEN_PATH,
  RELAY_HOST_UNENROLL_PATH,
  relayHostAnswerMessage,
  type RelayHostChallengeResponse,
  type RelayHostPurpose,
  type RelayHostTokenResponse,
} from '@nimbalyst/collab-protocol';
import { createDeadline, type RelayClock } from '@nimbalyst/runtime/sync/hostSession/relay/clock';
import type { HostKeys } from './hostKeys.js';

/** One request, from start to the end of its answer. */
const REQUEST_TIMEOUT_MS = 15_000;
/** A challenge is not used in the last of its two minutes' seconds: it has to arrive back in time. */
const CHALLENGE_MARGIN_MS = 10_000;
const RETRY_AFTER_DEFAULT_MS = 10_000;
const RETRY_AFTER_MAX_MS = 5 * 60_000;

/** Nobody has enrolled this host, or someone removed it. */
export class NotEnrolledError extends Error {
  constructor() {
    super('This host is not enrolled with the relay.');
    this.name = 'NotEnrolledError';
  }
}

export class RelayServiceError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = 'RelayServiceError';
  }
}

export interface HostEnrollment {
  /** With `extendEndpoint`, the room also moves that socket's deadline to the new token's. */
  token(extendEndpoint?: string): Promise<RelayHostTokenResponse>;
  /** Resolves too when there was no enrollment. */
  unenroll(): Promise<void>;
}

/**
 * The last challenge, kept by whoever makes more than one `HostEnrollment`: it
 * can be answered as often as needed until it ends, and every request counts
 * toward a limit shared by everyone at this address.
 */
export interface ChallengeHolder { held: { for: string; text: string; until: number } | null }

export interface HostEnrollmentOptions {
  origin: string;
  keys: HostKeys;
  clock: RelayClock;
  /** Ends whatever is under way, waiting included. */
  signal: AbortSignal;
  challenge?: ChallengeHolder;
  fetch?: typeof fetch;
}

/** Resolves after `ms` on the clock, or rejects as soon as the signal aborts. */
export function waitFor(clock: RelayClock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const aborted = () => { limit.clear(); reject(signal.reason); };
    const limit = createDeadline(clock, () => { signal.removeEventListener('abort', aborted); resolve(); });
    signal.addEventListener('abort', aborted, { once: true });
    limit.set(clock.now() + ms);
  });
}

export function createHostEnrollment(options: HostEnrollmentOptions): HostEnrollment {
  const { origin, keys, clock, signal } = options;
  const send = options.fetch ?? fetch;
  const challenge = options.challenge ?? { held: null };
  const mine = `${keys.keyId} ${origin}`;

  async function post(path: string, body: object): Promise<{ status: number; retryAfterMs: number; json: Record<string, unknown> }> {
    const bounded = new AbortController();
    const abort = () => bounded.abort(signal.reason);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    const limit = createDeadline(clock, () => bounded.abort(new RelayServiceError('The relay did not answer in time.')));
    limit.set(clock.now() + REQUEST_TIMEOUT_MS);
    try {
      const response = await send(`${origin}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        // What is signed names this origin; an answer from another one is not wanted.
        redirect: 'error', signal: bounded.signal,
      });
      const json: unknown = await response.json().catch((error: unknown) => {
        if (bounded.signal.aborted) throw error;
        return null;
      });
      const retryAfter = Number(response.headers.get('Retry-After'));
      return {
        status: response.status,
        retryAfterMs: retryAfter > 0 ? Math.min(retryAfter * 1_000, RETRY_AFTER_MAX_MS) : RETRY_AFTER_DEFAULT_MS,
        json: typeof json === 'object' && json !== null ? json as Record<string, unknown> : {},
      };
    } finally {
      limit.clear();
      signal.removeEventListener('abort', abort);
    }
  }

  async function call(path: string, body: object): Promise<Record<string, unknown>> {
    for (;;) {
      const { status, json, retryAfterMs } = await post(path, body);
      if (status === 200) return json;
      if (status === 429) { await waitFor(clock, retryAfterMs, signal); continue; }
      // Only the service's own word for it. A plain 404 is a server without this endpoint.
      if (status === 404 && json.code === 'notEnrolled') throw new NotEnrolledError();
      const code = typeof json.code === 'string' ? json.code : undefined;
      throw new RelayServiceError(`The relay answered ${status}${code ? ` (${code})` : ''}.`, status, code);
    }
  }

  async function currentChallenge(): Promise<string> {
    if (challenge.held?.for === mine && clock.now() < challenge.held.until) return challenge.held.text;
    const askedAt = clock.now();
    const { challenge: text, expiresInMs } = await call(RELAY_HOST_CHALLENGE_PATH, { keyId: keys.keyId }) as Partial<RelayHostChallengeResponse>;
    if (typeof text !== 'string' || typeof expiresInMs !== 'number') throw new RelayServiceError('The relay gave an answer this host cannot read.');
    challenge.held = { for: mine, text, until: askedAt + expiresInMs - CHALLENGE_MARGIN_MS };
    return text;
  }

  async function answered(path: string, purpose: RelayHostPurpose, extra: object = {}): Promise<Record<string, unknown>> {
    for (let attempt = 1; ; attempt += 1) {
      const text = await currentChallenge();
      const signature = keys.sign(relayHostAnswerMessage(purpose, origin, text)).toString('base64url');
      try {
        return await call(path, { challenge: text, signature, ...extra });
      } catch (error) {
        // Ran out on the way, or the service changed the secret it was made with.
        if (!(error instanceof RelayServiceError && error.code === 'badChallenge') || attempt > 1) throw error;
        challenge.held = null;
      }
    }
  }

  return {
    async token(extendEndpoint) {
      const reply = await answered(RELAY_HOST_TOKEN_PATH, 'token', extendEndpoint ? { extendEndpoint } : {}) as Partial<RelayHostTokenResponse>;
      const { token, expiresInMs, roomPath, hostId } = reply;
      if (typeof token !== 'string' || typeof expiresInMs !== 'number' || !(expiresInMs > 0) || typeof roomPath !== 'string' || typeof hostId !== 'string') {
        throw new RelayServiceError('The relay gave an answer this host cannot read.');
      }
      return { token, expiresInMs, roomPath, hostId };
    },
    async unenroll() {
      try {
        await answered(RELAY_HOST_UNENROLL_PATH, 'unenroll');
      } catch (error) {
        if (!(error instanceof NotEnrolledError)) throw error;
      }
    },
  };
}
