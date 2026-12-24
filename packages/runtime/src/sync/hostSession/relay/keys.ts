/**
 * X25519 keys for encrypted pipes. A public key is its raw 32 bytes
 * everywhere outside this file, and 43 base64url characters in JSON.
 *
 * A private key goes in as raw bytes and never comes out: it lives in a
 * private field, so it is absent from JSON, from `util.inspect` and from every
 * error, and the only thing that can be done with it is `dh`. Whoever stores a
 * device's key on disk makes the 32 random bytes itself and passes them in.
 */

import { createHash, createPrivateKey, createPublicKey, diffieHellman, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';

import {
  RELAY_BASE32_ALPHABET,
  RELAY_FINGERPRINT_BYTES,
  RELAY_ID_BYTES,
  RELAY_KEY_ID_BYTES,
  RELAY_KEY_LABEL,
  RELAY_PUBLIC_KEY_BYTES,
} from '@nimbalyst/collab-protocol';

const PRIVATE_KEY_BYTES = 32;
/**
 * What the platform's importer needs in front of a raw X25519 private key
 * (RFC 8410 section 7). Only ever handed to the importer; no key is written,
 * sent or accepted in this form.
 */
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const ALL_ZERO = Buffer.alloc(32);

export class RelayKeyPair {
  readonly #privateKey: KeyObject;
  /** The raw public key. */
  readonly publicKey: Buffer;

  private constructor(privateKey: KeyObject) {
    this.#privateKey = privateKey;
    this.publicKey = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x as string, 'base64url');
  }

  static generate(): RelayKeyPair {
    const raw = randomBytes(PRIVATE_KEY_BYTES);
    try { return RelayKeyPair.fromPrivate(raw); } finally { raw.fill(0); }
  }

  /** The caller's bytes are copied and left as they are. */
  static fromPrivate(raw: Uint8Array): RelayKeyPair {
    if (raw.length !== PRIVATE_KEY_BYTES) throw new Error('A private key is 32 bytes.');
    const der = Buffer.concat([PKCS8_PREFIX, raw]);
    try {
      return new RelayKeyPair(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
    } finally {
      der.fill(0);
    }
  }

  /**
   * The shared secret with a peer's public key. Throws for a peer key that
   * gives all zeros (a low-order point), whether the platform refuses it or
   * returns the zeros.
   */
  dh(peerPublic: Uint8Array): Buffer {
    const peer = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(assertPublicKey(peerPublic)).toString('base64url') }, format: 'jwk' });
    const secret = diffieHellman({ privateKey: this.#privateKey, publicKey: peer });
    if (secret.length !== ALL_ZERO.length || timingSafeEqual(secret, ALL_ZERO)) throw new Error('The key exchange gave no secret.');
    return secret;
  }
}

function assertPublicKey(raw: Uint8Array): Uint8Array {
  if (raw.length !== RELAY_PUBLIC_KEY_BYTES) throw new Error('A public key is 32 bytes.');
  return raw;
}

/**
 * Base64url of exactly `length` bytes, or null. Only the one spelling an
 * encoder gives: the platform's decoder also takes padding, the other alphabet
 * and any value of the spare bits at the end, and two texts for one key would
 * compare as two keys.
 */
export function decodeBase64Url(value: unknown, length: number): Buffer | null {
  if (typeof value !== 'string') return null;
  const raw = Buffer.from(value, 'base64url');
  return raw.length === length && raw.toString('base64url') === value ? raw : null;
}

/** A public key as JSON carries it, or null for anything that is not exactly 32 bytes. */
export function decodeRelayPublicKey(value: unknown): Buffer | null {
  return decodeBase64Url(value, RELAY_PUBLIC_KEY_BYTES);
}

export function encodeRelayPublicKey(raw: Uint8Array): string {
  return Buffer.from(assertPublicKey(raw)).toString('base64url');
}

function keyHash(publicKey: Uint8Array): Buffer {
  return createHash('sha256').update(RELAY_KEY_LABEL, 'ascii').update(Buffer.alloc(1)).update(assertPublicKey(publicKey)).digest();
}

/** Names a key, X25519 or Ed25519, in 32 hex characters. */
export function relayKeyId(publicKey: Uint8Array): string {
  return keyHash(publicKey).subarray(0, RELAY_KEY_ID_BYTES).toString('hex');
}

/** What a person compares: 16 characters in four groups. */
export function relayFingerprint(publicKey: Uint8Array): string {
  const text = crockfordBase32(keyHash(publicKey).subarray(0, RELAY_FINGERPRINT_BYTES));
  return text.match(/.{4}/g)!.join('-');
}

/** Most significant bits first, five at a time; the length must be a multiple of 5 bytes. */
function crockfordBase32(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let held = 0;
  for (const byte of bytes) {
    held = (held << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RELAY_BASE32_ALPHABET[(held >> bits) & 31];
    }
    held &= (1 << bits) - 1;
  }
  return out;
}

/** A fresh endpoint id or pipe id. */
export function newRelayId(): string {
  return randomBytes(RELAY_ID_BYTES).toString('hex');
}
