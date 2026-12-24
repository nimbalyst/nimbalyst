/**
 * The two key pairs a host has for the relay: X25519 for the encrypted pipes,
 * Ed25519 to prove to the service which host it is. They are made once, kept
 * in `relay-key.json`, and replaced only by `nimbalyst-node relay reset`.
 *
 * Neither private key can be got back out of the object: it signs, it does key
 * exchanges, and it has no other method.
 */

import { createPrivateKey, createPublicKey, randomBytes, sign, type KeyObject } from 'node:crypto';
import { relayBindingMessage } from '@nimbalyst/collab-protocol';
import { RelayKeyPair, decodeBase64Url, encodeRelayPublicKey, relayFingerprint, relayKeyId } from '@nimbalyst/runtime/sync/hostSession/relay/keys';

const PRIVATE_KEY_BYTES = 32;
/** What the platform's importer needs in front of a raw Ed25519 private key (RFC 8410 section 7). */
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** `relay-key.json`. */
export interface HostKeyFile {
  format: 1;
  noisePrivateKey: string;
  signingPrivateKey: string;
}

export function parseHostKeyFile(json: unknown): HostKeyFile | null {
  const value = json as Partial<HostKeyFile> | null;
  if (typeof value !== 'object' || value === null || value.format !== 1) return null;
  const { noisePrivateKey, signingPrivateKey } = value;
  if (!decodeBase64Url(noisePrivateKey, PRIVATE_KEY_BYTES) || !decodeBase64Url(signingPrivateKey, PRIVATE_KEY_BYTES)) return null;
  return { format: 1, noisePrivateKey: noisePrivateKey!, signingPrivateKey: signingPrivateKey! };
}

export function newHostKeyFile(): HostKeyFile {
  const key = () => randomBytes(PRIVATE_KEY_BYTES).toString('base64url');
  return { format: 1, noisePrivateKey: key(), signingPrivateKey: key() };
}

export class HostKeys {
  readonly #signing: KeyObject;
  readonly noise: RelayKeyPair;
  readonly signingPublicKey: Buffer;
  /** Names this host at the service and in the room's list. */
  readonly keyId: string;

  constructor(file: HostKeyFile) {
    this.noise = RelayKeyPair.fromPrivate(Buffer.from(file.noisePrivateKey, 'base64url'));
    this.#signing = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(file.signingPrivateKey, 'base64url')]), format: 'der', type: 'pkcs8' });
    this.signingPublicKey = Buffer.from(createPublicKey(this.#signing).export({ format: 'jwk' }).x as string, 'base64url');
    this.keyId = relayKeyId(this.signingPublicKey);
  }

  sign(message: Uint8Array): Buffer {
    return sign(null, message, this.#signing);
  }

  /** The signing key's word for this host id and this pipe key. */
  binding(hostId: string): Buffer {
    return this.sign(relayBindingMessage(hostId, this.noise.publicKey));
  }

  /** What a device needs to enroll this host and to recognise it afterwards. */
  publicIdentity(hostId: string) {
    return {
      hostId,
      noisePublicKey: encodeRelayPublicKey(this.noise.publicKey),
      fingerprint: relayFingerprint(this.noise.publicKey),
      signingPublicKey: encodeRelayPublicKey(this.signingPublicKey),
      signingFingerprint: relayFingerprint(this.signingPublicKey),
      keyId: this.keyId,
      bindingSignature: this.binding(hostId).toString('base64url'),
    };
  }
}
