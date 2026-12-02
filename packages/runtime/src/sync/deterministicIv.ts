/**
 * Deterministic AES-GCM for personal-sync payloads that get sent more than once.
 *
 * The collab server cannot read these payloads, so byte equality is the only
 * way it can tell a resend from a change, and every resend it cannot recognise
 * is a billed row write. With a random IV, the same transcript row or the same
 * session title encrypts to different bytes each time: after a restart, in a
 * reconcile pass, in an outbox retry. Here the IV is derived from the content,
 * so the same plaintext in the same scope under the same seed always produces
 * the same ciphertext, on any launch.
 *
 * The IV is the first 12 bytes of HMAC-SHA256(ivKey, scope || 0x00 || plaintext).
 * `ivKey` is derived from the sync seed with its own salt, so it is independent
 * of the AES key and never leaves the device. Consequences:
 *
 *  - An IV repeats only for the same scope and plaintext, which is the case
 *    where reusing an AES-GCM nonce is harmless: the output is identical.
 *  - Different content gets an IV that is unpredictable without the seed, with
 *    the same collision odds as a random 96-bit IV.
 *  - The server learns that a resend is unchanged. It could already tell,
 *    because the resend arrives under the same message or session id.
 *  - A changed seed changes the IV key, so a republish under a new key still
 *    produces new bytes and still replaces the stored copy (#1545).
 *
 * A key with no registered seed (tests, hosts that import a raw key) has no IV
 * key; callers fall back to a random IV.
 *
 * HMAC is computed from two SHA-256 digests rather than `crypto.subtle.sign`:
 * the Electron main process must not start new kinds of WebCrypto key jobs
 * (see aesGcm.ts, GitHub #1979), and digest and PBKDF2 already run there.
 */

import { aesGcmEncrypt } from './aesGcm';
import { uint8ArrayToBase64 } from './collabV3Crypto';

const BLOCK_BYTES = 64;
const IV_BYTES = 12;

type IvKeySource = () => Promise<Uint8Array>;

const sources = new WeakMap<CryptoKey, { derive: IvKeySource; key?: Promise<Uint8Array> }>();

/** Called where the AES key is derived, with a derivation of its sibling IV key. */
export function registerIvKeySource(aesKey: CryptoKey, derive: IvKeySource): void {
  sources.set(aesKey, { derive });
}

function ivKeyFor(aesKey: CryptoKey): Promise<Uint8Array> | undefined {
  const source = sources.get(aesKey);
  if (!source) return undefined;
  // Derived once per key, on first use: PBKDF2 costs tens of milliseconds.
  source.key ??= source.derive();
  return source.key;
}

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  const data = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

async function hmacSha256(key: Uint8Array, ...message: Uint8Array[]): Promise<Uint8Array> {
  const block = new Uint8Array(BLOCK_BYTES);
  block.set(key.length > BLOCK_BYTES ? await sha256(key) : key);
  const inner = block.map(byte => byte ^ 0x36);
  const outer = block.map(byte => byte ^ 0x5c);
  return sha256(outer, await sha256(inner, ...message));
}

/**
 * Encrypt `content` so that the same scope and content always produce the same
 * bytes. Returns undefined when the key has no IV key; the caller then uses a
 * random IV.
 */
export async function encryptDeterministic(
  scope: string,
  content: string,
  key: CryptoKey,
): Promise<{ encrypted: string; iv: string } | undefined> {
  const pending = ivKeyFor(key);
  if (!pending) return undefined;
  const ivKey = await pending;
  const encoder = new TextEncoder();
  const data = encoder.encode(content);
  // The zero byte keeps ('ab', 'c') and ('a', 'bc') apart.
  const mac = await hmacSha256(ivKey, encoder.encode(`${scope}\0`), data);
  const iv = mac.slice(0, IV_BYTES);
  return {
    encrypted: uint8ArrayToBase64(await aesGcmEncrypt(key, iv, data)),
    iv: uint8ArrayToBase64(iv),
  };
}
