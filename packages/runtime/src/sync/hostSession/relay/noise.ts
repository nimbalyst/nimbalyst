/**
 * The handshake two devices run before they exchange anything, and the ciphers
 * it leaves: the Noise Protocol Framework, revision 34, pattern IK, as
 * `Noise_IK_25519_AESGCM_SHA256`. Section numbers in the comments are that
 * specification's. Checked against the published vector for this exact suite.
 *
 *   IK:  <- s
 *        ...
 *        -> e, es, s, ss
 *        <- e, ee, se
 *
 * Rules this file keeps, which no caller can get around:
 *
 * - An object that has failed is finished. Every later call on a failed
 *   handshake or cipher throws, and its secrets are dropped at the failure.
 * - Decrypted bytes leave `RelayCipher.decrypt` only after the tag verified.
 *   What the platform hands out before that is wiped, never returned.
 * - No handshake or cipher can be copied, saved or restored. The two ciphers
 *   are handed out once (`RelayTransportKeys.take`), so no two pipes can share
 *   one and no nonce can be used twice.
 * - An error says which step failed and nothing about any value.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, createSecretKey, type KeyObject } from 'node:crypto';

import {
  RELAY_AEAD_TAG_BYTES,
  RELAY_MAX_HANDSHAKE_PAYLOAD_BYTES,
  RELAY_MESSAGE_1_MAX_BYTES,
  RELAY_MESSAGE_1_MIN_BYTES,
  RELAY_MESSAGE_2_MAX_BYTES,
  RELAY_MESSAGE_2_MIN_BYTES,
  RELAY_NOISE_PROTOCOL_NAME,
  RELAY_PUBLIC_KEY_BYTES,
} from '@nimbalyst/collab-protocol';

import { RelayKeyPair } from './keys';

const HASH_BYTES = 32;
const EMPTY = Buffer.alloc(0);
/** Reserved by the framework: never used as a nonce (5.1). */
const MAX_NONCE = 2n ** 64n - 1n;

export class RelayCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayCryptoError';
  }
}

/** 12.4: four zero bytes, then the counter as 64 bits. A bigint, since a number is inexact past 2^53. */
export function relayNonce(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

/** AES-256-GCM under one key with its own counter (5.1). `counter` is how many messages it has handled. */
export class RelayCipher {
  #key: KeyObject | null;
  #counter: bigint;

  /** Takes a copy of `key`. `counter` other than 0 is for tests of what happens far into a pipe's life. */
  constructor(key: Uint8Array, counter = 0n) {
    this.#key = createSecretKey(key);
    this.#counter = counter;
  }

  get counter(): bigint { return this.#counter; }

  encrypt(plaintext: Uint8Array, associated: Uint8Array = EMPTY): Buffer {
    return this.#use((key, nonce) => {
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(associated);
      return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    });
  }

  decrypt(ciphertext: Uint8Array, associated: Uint8Array = EMPTY): Buffer {
    return this.#use((key, nonce) => {
      const split = ciphertext.length - RELAY_AEAD_TAG_BYTES;
      if (split < 0) throw new RelayCryptoError('Too short to hold a tag.');
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: RELAY_AEAD_TAG_BYTES });
      decipher.setAAD(associated);
      decipher.setAuthTag(ciphertext.subarray(split));
      // Not yet authentic. The platform compares the tag, in constant time, in `final`.
      const unverified = decipher.update(ciphertext.subarray(0, split));
      try {
        decipher.final();
      } catch {
        unverified.fill(0);
        throw new RelayCryptoError('A message did not verify.');
      }
      return unverified;
    });
  }

  /** Drop the key. Every later call throws. */
  destroy(): void { this.#key = null; }

  #use(run: (key: KeyObject, nonce: Buffer) => Buffer): Buffer {
    const key = this.#key;
    if (!key) throw new RelayCryptoError('This cipher is finished.');
    try {
      if (this.#counter >= MAX_NONCE) throw new RelayCryptoError('This cipher has no nonces left.');
      const out = run(key, relayNonce(this.#counter));
      this.#counter += 1n;
      return out;
    } catch (error) {
      this.#key = null;
      throw error instanceof RelayCryptoError ? error : new RelayCryptoError('A cipher operation failed.');
    }
  }
}

/** The two ciphers of a finished handshake, seen from one side. */
export class RelayTransportKeys {
  #pair: { send: RelayCipher; receive: RelayCipher } | null;
  /** Public. Names this handshake: both sides hold the same value. */
  readonly handshakeHash: Buffer;

  constructor(pair: { send: RelayCipher; receive: RelayCipher }, handshakeHash: Buffer) {
    this.#pair = pair;
    this.handshakeHash = handshakeHash;
  }

  /** Once: the pipe that takes them owns them. */
  take(): { send: RelayCipher; receive: RelayCipher } {
    const pair = this.#pair;
    if (!pair) throw new RelayCryptoError('These keys were already taken.');
    this.#pair = null;
    return pair;
  }

  /** For keys nobody will take. */
  destroy(): void {
    this.#pair?.send.destroy();
    this.#pair?.receive.destroy();
    this.#pair = null;
  }
}

/** 4.3: HMAC-based, two outputs. */
function hkdf(chainingKey: Uint8Array, input: Uint8Array): [Buffer, Buffer] {
  const temp = createHmac('sha256', chainingKey).update(input).digest();
  const first = createHmac('sha256', temp).update(Buffer.of(1)).digest();
  const second = createHmac('sha256', temp).update(first).update(Buffer.of(2)).digest();
  temp.fill(0);
  return [first, second];
}

/** 5.2: the chaining key, the running hash and the handshake's cipher. */
class SymmetricState {
  #chainingKey: Buffer;
  #hash: Buffer;
  #cipher: RelayCipher | null = null;

  constructor(prologue: Uint8Array, responderStatic: Uint8Array) {
    // The name is shorter than a hash, so it is padded with zeros, not hashed.
    this.#hash = Buffer.alloc(HASH_BYTES);
    this.#hash.write(RELAY_NOISE_PROTOCOL_NAME, 'ascii');
    this.#chainingKey = Buffer.from(this.#hash);
    // Into the hash and nothing else: it is authenticated as associated data.
    this.mixHash(prologue);
    this.mixHash(responderStatic);
  }

  mixHash(data: Uint8Array): void {
    this.#hash = createHash('sha256').update(this.#hash).update(data).digest();
  }

  mixKey(secret: Buffer): void {
    const [chainingKey, key] = hkdf(this.#chainingKey, secret);
    secret.fill(0);
    this.#chainingKey.fill(0);
    this.#chainingKey = chainingKey;
    this.#cipher?.destroy();
    this.#cipher = new RelayCipher(key);
    key.fill(0);
  }

  encryptAndHash(plaintext: Uint8Array): Buffer {
    const ciphertext = this.#requireCipher().encrypt(plaintext, this.#hash);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Buffer {
    const plaintext = this.#requireCipher().decrypt(ciphertext, this.#hash);
    this.mixHash(ciphertext);
    return plaintext;
  }

  /** The first cipher is the initiator's to send with. */
  split(role: 'initiator' | 'responder'): RelayTransportKeys {
    const [k1, k2] = hkdf(this.#chainingKey, EMPTY);
    const fromInitiator = new RelayCipher(k1);
    const fromResponder = new RelayCipher(k2);
    k1.fill(0);
    k2.fill(0);
    const pair = role === 'initiator' ? { send: fromInitiator, receive: fromResponder } : { send: fromResponder, receive: fromInitiator };
    return new RelayTransportKeys(pair, this.#hash);
  }

  wipe(): void {
    this.#chainingKey.fill(0);
    this.#cipher?.destroy();
    this.#cipher = null;
  }

  #requireCipher(): RelayCipher {
    if (!this.#cipher) throw new RelayCryptoError('No key has been agreed yet.');
    return this.#cipher;
  }
}

type Step = 'write1' | 'read1' | 'write2' | 'read2' | 'finished' | 'failed';

/**
 * One handshake attempt. Each side calls its two methods once, in order.
 * Anything else, and any failure, ends the object.
 */
export class RelayHandshake {
  readonly #local: RelayKeyPair;
  readonly #symmetric: SymmetricState;
  #ephemeral: RelayKeyPair | null = null;
  #remoteStatic: Buffer | null;
  #remoteEphemeral: Buffer | null = null;
  #step: Step;

  private constructor(local: RelayKeyPair, remoteStatic: Buffer | null, prologue: Uint8Array, step: Step) {
    this.#local = local;
    this.#remoteStatic = remoteStatic;
    this.#symmetric = new SymmetricState(prologue, remoteStatic ?? local.publicKey);
    this.#step = step;
  }

  /** The client, which knows the host's public key before it starts. */
  static initiator(options: { local: RelayKeyPair; remotePublic: Uint8Array; prologue: Uint8Array }): RelayHandshake {
    if (options.remotePublic.length !== RELAY_PUBLIC_KEY_BYTES) throw new RelayCryptoError('A public key is 32 bytes.');
    return new RelayHandshake(options.local, Buffer.from(options.remotePublic), options.prologue, 'write1');
  }

  /** The host, which learns the client's key from message 1. */
  static responder(options: { local: RelayKeyPair; prologue: Uint8Array }): RelayHandshake {
    return new RelayHandshake(options.local, null, options.prologue, 'read1');
  }

  /** Initiator: -> e, es, s, ss, payload. */
  writeMessage1(payload: Uint8Array): Buffer {
    return this.#run('write1', 'read2', () => {
      assertPayload(payload);
      const ephemeral = this.#newEphemeral();
      const remoteStatic = this.#remoteStatic!;
      this.#symmetric.mixHash(ephemeral.publicKey);
      this.#symmetric.mixKey(ephemeral.dh(remoteStatic));
      const encryptedStatic = this.#symmetric.encryptAndHash(this.#local.publicKey);
      this.#symmetric.mixKey(this.#local.dh(remoteStatic));
      return Buffer.concat([ephemeral.publicKey, encryptedStatic, this.#symmetric.encryptAndHash(payload)]);
    });
  }

  /** Responder. Nothing in it proves it is fresh: act on it only after the initiator's first record. */
  readMessage1(message: Uint8Array): { payload: Buffer; remotePublic: Buffer } {
    return this.#run('read1', 'write2', () => {
      assertLength(message, RELAY_MESSAGE_1_MIN_BYTES, RELAY_MESSAGE_1_MAX_BYTES);
      const staticEnd = RELAY_PUBLIC_KEY_BYTES * 2 + RELAY_AEAD_TAG_BYTES;
      const remoteEphemeral = Buffer.from(message.subarray(0, RELAY_PUBLIC_KEY_BYTES));
      this.#remoteEphemeral = remoteEphemeral;
      this.#symmetric.mixHash(remoteEphemeral);
      this.#symmetric.mixKey(this.#local.dh(remoteEphemeral));
      const remoteStatic = this.#symmetric.decryptAndHash(message.subarray(RELAY_PUBLIC_KEY_BYTES, staticEnd));
      this.#remoteStatic = remoteStatic;
      this.#symmetric.mixKey(this.#local.dh(remoteStatic));
      const payload = this.#symmetric.decryptAndHash(message.subarray(staticEnd));
      return { payload, remotePublic: Buffer.from(remoteStatic) };
    });
  }

  /** Responder: <- e, ee, se, payload. */
  writeMessage2(payload: Uint8Array): { message: Buffer; keys: RelayTransportKeys } {
    return this.#run('write2', 'finished', () => {
      assertPayload(payload);
      const ephemeral = this.#newEphemeral();
      this.#symmetric.mixHash(ephemeral.publicKey);
      this.#symmetric.mixKey(ephemeral.dh(this.#remoteEphemeral!));
      this.#symmetric.mixKey(ephemeral.dh(this.#remoteStatic!));
      const message = Buffer.concat([ephemeral.publicKey, this.#symmetric.encryptAndHash(payload)]);
      return { message, keys: this.#symmetric.split('responder') };
    });
  }

  /** Initiator. */
  readMessage2(message: Uint8Array): { payload: Buffer; keys: RelayTransportKeys } {
    return this.#run('read2', 'finished', () => {
      assertLength(message, RELAY_MESSAGE_2_MIN_BYTES, RELAY_MESSAGE_2_MAX_BYTES);
      const remoteEphemeral = Buffer.from(message.subarray(0, RELAY_PUBLIC_KEY_BYTES));
      this.#symmetric.mixHash(remoteEphemeral);
      this.#symmetric.mixKey(this.#ephemeral!.dh(remoteEphemeral));
      this.#symmetric.mixKey(this.#local.dh(remoteEphemeral));
      const payload = this.#symmetric.decryptAndHash(message.subarray(RELAY_PUBLIC_KEY_BYTES));
      return { payload, keys: this.#symmetric.split('initiator') };
    });
  }

  /** Give the attempt up. */
  destroy(): void { this.#end('failed'); }

  #newEphemeral(): RelayKeyPair {
    this.#ephemeral = RelayKeyPair.generate();
    return this.#ephemeral;
  }

  #end(step: 'finished' | 'failed'): void {
    this.#step = step;
    this.#ephemeral = null;
    this.#symmetric.wipe();
  }

  #run<T>(expected: Step, next: Step, step: () => T): T {
    if (this.#step === 'failed') throw new RelayCryptoError('This handshake has failed.');
    if (this.#step === 'finished') throw new RelayCryptoError('This handshake is finished.');
    try {
      if (this.#step !== expected) throw new RelayCryptoError('A handshake message is out of order.');
      const out = step();
      if (next === 'finished') this.#end('finished'); else this.#step = next;
      return out;
    } catch (error) {
      this.#end('failed');
      // The platform's own error could describe a key; only ours are passed on.
      throw error instanceof RelayCryptoError ? error : new RelayCryptoError('The handshake failed.');
    }
  }
}

function assertPayload(payload: Uint8Array): void {
  if (payload.length > RELAY_MAX_HANDSHAKE_PAYLOAD_BYTES) throw new RelayCryptoError('The handshake payload is too long.');
}

function assertLength(message: Uint8Array, min: number, max: number): void {
  if (message.length < min || message.length > max) throw new RelayCryptoError('A handshake message has an impossible length.');
}
