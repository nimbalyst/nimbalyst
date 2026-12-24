/**
 * Asking a host to be let in without a code. A person compares six characters
 * on the new device and on one that has access.
 *
 * The new device commits to its random value before it sees the host's, so
 * neither end, nor anyone between them, can search for keys that make two
 * different codes agree. What is left is guessing, which the host bounds.
 *
 * Each side computes the code from the host key it knows itself: the new
 * device from the key it did the handshake with, the approving one from its
 * own record of the host. Nothing that arrives over the wire says what the
 * host's key is.
 */

import { createHash, randomBytes } from 'node:crypto';

import {
  RELAY_BASE32_ALPHABET,
  RELAY_CLOSE_REASON_NORMAL,
  RELAY_JOIN_CODE_CHARS,
  RELAY_JOIN_CODE_LABEL,
  RELAY_JOIN_COMMIT_LABEL,
  RELAY_JOIN_MAX_WAIT_MS,
  RELAY_JOIN_NONCE_BYTES,
  type HostJoinRequest,
} from '@nimbalyst/collab-protocol';

import { createDeadline } from './clock';
import { attemptRelayPipe, type RelayAttemptOptions, type RelayAttemptResult, type RelayWaitOutcome } from './connect';
import { decodeBase64Url, decodeRelayPublicKey } from './keys';

function labelled(label: string, parts: Uint8Array[]): Buffer {
  const hash = createHash('sha256').update(label, 'ascii').update(Buffer.alloc(1));
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** What message 1 carries. Both keys are raw X25519 public keys. */
export function joinCommitment(hostKey: Uint8Array, requesterKey: Uint8Array, requesterNonce: Uint8Array): Buffer {
  return labelled(RELAY_JOIN_COMMIT_LABEL, [hostKey, requesterKey, requesterNonce]);
}

/** The code a person compares, as `ABC-DEF`. */
export function joinCode(hostKey: Uint8Array, requesterKey: Uint8Array, requesterNonce: Uint8Array, hostNonce: Uint8Array): string {
  // The top 30 of the first 32 bits, five at a time.
  const bits = labelled(RELAY_JOIN_CODE_LABEL, [hostKey, requesterKey, requesterNonce, hostNonce]).readUInt32BE(0) >>> 2;
  let code = '';
  for (let group = RELAY_JOIN_CODE_CHARS - 1; group >= 0; group -= 1) code += RELAY_BASE32_ALPHABET[(bits >>> (group * 5)) & 31];
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/** The code for a request a host told this device of. `hostKey` is the one in this device's own record. Null when the request makes no sense. */
export function joinCodeOf(hostKey: Uint8Array, request: Pick<HostJoinRequest, 'key' | 'requesterNonce' | 'hostNonce'>): string | null {
  const key = decodeRelayPublicKey(request.key);
  const requesterNonce = decodeBase64Url(request.requesterNonce, RELAY_JOIN_NONCE_BYTES);
  const hostNonce = decodeBase64Url(request.hostNonce, RELAY_JOIN_NONCE_BYTES);
  return key && requesterNonce && hostNonce ? joinCode(hostKey, key, requesterNonce, hostNonce) : null;
}

export type JoinAttempt =
  | {
      result: 'waiting';
      hostName: string;
      /**
       * The key the host used. Kept only after `approved` AND after the person
       * has said the other computer showed the same code: anyone in the
       * account can run a host that approves by itself.
       */
      hostKey: Buffer;
      code: string;
      /** The code may be shown for this long, whatever the host said. */
      expiresInMs: number;
      /** Settles by then. */
      outcome: Promise<RelayWaitOutcome>;
      cancel(): void;
    }
  | Extract<RelayAttemptResult, { result: 'refused' | 'failed' }>;

/**
 * Ask once. Called only because a person asked for it, and never again by
 * itself: each request is a guess for someone who poses as the host.
 */
export async function askToJoin(options: Omit<RelayAttemptOptions, 'hostKey' | 'admit' | 'join' | 'failureFor' | 'onRekeyDue' | 'limits'>): Promise<JoinAttempt> {
  // The one handshake that starts from a key the roster states.
  const hostKey = decodeRelayPublicKey(options.peer.noiseKey);
  if (!hostKey) return { result: 'failed', why: 'notVerified' };
  const opening = randomBytes(RELAY_JOIN_NONCE_BYTES);
  const commit = joinCommitment(hostKey, options.identity.publicKey, opening).toString('base64url');
  const attempt = await attemptRelayPipe({ ...options, hostKey, join: { commit, opening } });
  if (attempt.result === 'ok') {
    // Let in with no code to compare. A real host never does that, and nothing has shown that this is one.
    attempt.pipe.close(RELAY_CLOSE_REASON_NORMAL);
    return { result: 'failed', why: 'notVerified' };
  }
  if (attempt.result !== 'pending') return attempt;
  const { waiting, hostName, nonce } = attempt;
  if (!nonce) { waiting.close(RELAY_CLOSE_REASON_NORMAL); return { result: 'failed', why: 'notVerified' }; }

  const expiresInMs = Math.min(attempt.expiresInMs, RELAY_JOIN_MAX_WAIT_MS);
  let late = false;
  const limit = createDeadline(options.clock, () => { late = true; waiting.close(RELAY_CLOSE_REASON_NORMAL); });
  limit.set(options.clock.now() + expiresInMs);
  const outcome = waiting.outcome.then((ended) => {
    limit.clear();
    return ended === 'closed' && late ? 'expired' as const : ended;
  });
  return {
    result: 'waiting', hostName, hostKey, expiresInMs, outcome,
    code: joinCode(hostKey, options.identity.publicKey, opening, nonce),
    cancel: () => waiting.close(RELAY_CLOSE_REASON_NORMAL),
  };
}
