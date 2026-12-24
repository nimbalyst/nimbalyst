/**
 * The code a person carries from one computer to another: an invite made by a
 * device that has access, or the one `nimbalyst-node link` prints.
 *
 * It says where the host is, which keys it has, and a token good once. Pasted
 * text is not trusted: everything is checked before the caller is given
 * anything to act on, and a code that names another relay is refused, since
 * using it would send this device's sign-in there.
 */

import { createHash } from 'node:crypto';

import {
  RELAY_CODE_CHECKSUM_BYTES,
  RELAY_CODE_KIND_INVITE,
  RELAY_CODE_KIND_TERMINAL,
  RELAY_CODE_MAX_HOST_ID_BYTES,
  RELAY_CODE_MAX_ORIGIN_BYTES,
  RELAY_CODE_MAX_ROOM_PATH_BYTES,
  RELAY_CODE_PREFIX,
  RELAY_CODE_TOKEN_BYTES,
  RELAY_DEVICE_ID_PATTERN,
  RELAY_ID_BYTES,
  RELAY_ID_PATTERN,
  RELAY_NAME_MAX_BYTES,
  RELAY_NAME_MAX_CODE_POINTS,
  RELAY_PUBLIC_KEY_BYTES,
  RELAY_SIGNATURE_BYTES,
  cleanDeviceName,
} from '@nimbalyst/collab-protocol';

import { relayKeyId } from './keys';

interface CodeHost {
  /** As `new URL(x).origin` gives it. */
  origin: string;
  hostId: string;
  hostName: string;
  /** The host's X25519 public key. */
  noiseKey: Uint8Array;
  token: Uint8Array;
}

export interface RelayInviteCode extends CodeHost {
  kind: 'invite';
  roomPath: string;
  /** Absent for a host that is a desktop, which has no signing key. */
  keyId?: string;
}

/** The device that is given it enrolls the host with what is in it. */
export interface RelayTerminalCode extends CodeHost {
  kind: 'terminal';
  signingKey: Uint8Array;
  bindingSignature: Uint8Array;
  /** Always the signing key's own. */
  keyId: string;
}

export type RelayCode = RelayInviteCode | RelayTerminalCode;

/**
 * `notACode`: something else was pasted. `damaged`: part of a code is missing
 * or changed. `unsupported`: made by a version this one cannot read.
 * `otherRelay`: it names a relay this device does not use.
 */
export type RelayCodeProblem = 'notACode' | 'damaged' | 'unsupported' | 'otherRelay';

const SENTENCES: Record<RelayCodeProblem, string> = {
  notACode: 'This is not a Nimbalyst host code.',
  damaged: 'This code is not complete. Copy all of it and try again.',
  unsupported: 'This code was made by a version this one cannot read. Update Nimbalyst on both computers.',
  otherRelay: 'This code is for a host on another relay server. This version of Nimbalyst connects only through its own relay.',
};

export class RelayCodeError extends Error {
  /** `origin`: with `otherRelay`, the one it names. */
  constructor(readonly problem: RelayCodeProblem, readonly origin?: string) {
    super(SENTENCES[problem]);
    this.name = 'RelayCodeError';
  }
}

const NO_KEY_ID = Buffer.alloc(RELAY_ID_BYTES);
const MAX_BYTES = 1 + 5 * 2 + RELAY_CODE_MAX_ORIGIN_BYTES + RELAY_CODE_MAX_ROOM_PATH_BYTES + RELAY_CODE_MAX_HOST_ID_BYTES + RELAY_NAME_MAX_BYTES
  + 2 * RELAY_PUBLIC_KEY_BYTES + RELAY_ID_BYTES + RELAY_SIGNATURE_BYTES + RELAY_CODE_TOKEN_BYTES + RELAY_CODE_CHECKSUM_BYTES;

const checksum = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest().subarray(0, RELAY_CODE_CHECKSUM_BYTES);

/** The origin an address names, when it is nothing but one. Null for a path, a query, a user name, or no address at all. */
export function canonicalOrigin(address: string): string | null {
  let url: URL;
  try { url = new URL(address); } catch { return null; }
  if (url.origin === 'null' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return null;
  return Buffer.byteLength(url.origin) <= RELAY_CODE_MAX_ORIGIN_BYTES ? url.origin : null;
}

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** An `http` origin on this machine, the only kind a developer may use without TLS. */
export const isLoopbackOrigin = (origin: string) => origin.startsWith('http://') && canonicalOrigin(origin) === origin && LOOPBACK.has(new URL(origin).hostname);

/** `https`, or exactly the one on this machine that a developer named outside the app's data. */
export function isRelayOriginAllowed(origin: string, developerOrigin?: string): boolean {
  return canonicalOrigin(origin) === origin && (origin.startsWith('https://') || (origin === developerOrigin && isLoopbackOrigin(origin)));
}

export function encodeRelayCode(code: RelayInviteCode | Omit<RelayTerminalCode, 'keyId'>, options: { developerOrigin?: string } = {}): string {
  if (!isRelayOriginAllowed(code.origin, options.developerOrigin)) throw new Error('A code names a relay by its https origin.');
  if (!RELAY_DEVICE_ID_PATTERN.test(code.hostId)) throw new Error('This host id cannot be put in a code.');
  const text = (value: string, max: number) => {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > max) throw new Error('A part of the code is too long.');
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const fixed = (value: Uint8Array, length: number) => {
    if (value.length !== length) throw new Error('A part of the code has the wrong length.');
    return value;
  };
  const terminal = code.kind === 'terminal';
  if (!terminal && !code.roomPath.startsWith('/sync/')) throw new Error('This is not the path of a relay room.');
  if (!terminal && code.keyId !== undefined && !RELAY_ID_PATTERN.test(code.keyId)) throw new Error('This is not a key id.');
  const body = Buffer.concat([
    Buffer.of(terminal ? RELAY_CODE_KIND_TERMINAL : RELAY_CODE_KIND_INVITE),
    text(code.origin, RELAY_CODE_MAX_ORIGIN_BYTES),
    text(terminal ? '' : code.roomPath, RELAY_CODE_MAX_ROOM_PATH_BYTES),
    text(code.hostId, RELAY_CODE_MAX_HOST_ID_BYTES),
    text(cleanDeviceName(code.hostName), RELAY_NAME_MAX_BYTES),
    fixed(code.noiseKey, RELAY_PUBLIC_KEY_BYTES),
    !terminal && code.keyId !== undefined ? Buffer.from(code.keyId, 'hex') : NO_KEY_ID,
    ...(terminal ? [fixed(code.signingKey, RELAY_PUBLIC_KEY_BYTES), fixed(code.bindingSignature, RELAY_SIGNATURE_BYTES)] : []),
    fixed(code.token, RELAY_CODE_TOKEN_BYTES),
  ]);
  return RELAY_CODE_PREFIX + Buffer.concat([body, checksum(body)]).toString('base64url');
}

/**
 * Read a pasted code. `allowedOrigin` is the one relay this device signs in
 * to: the built-in one, or a developer's override set outside the app's data.
 */
export function decodeRelayCode(pasted: string, options: { allowedOrigin: string }): RelayCode {
  const refuse = (problem: RelayCodeProblem) => new RelayCodeError(problem);
  // A terminal or a mail program may have broken the line.
  const code = pasted.replace(/\s+/g, '');
  if (!code.startsWith(RELAY_CODE_PREFIX)) throw refuse(/^nimbalyst-host:\d+:/.test(code) ? 'unsupported' : 'notACode');
  const encoded = code.slice(RELAY_CODE_PREFIX.length);
  if (encoded.length > Math.ceil(MAX_BYTES * 4 / 3)) throw refuse('damaged');
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.toString('base64url') !== encoded || bytes.length <= RELAY_CODE_CHECKSUM_BYTES) throw refuse('damaged');
  const body = bytes.subarray(0, -RELAY_CODE_CHECKSUM_BYTES);
  if (!checksum(body).equals(bytes.subarray(-RELAY_CODE_CHECKSUM_BYTES))) throw refuse('damaged');

  let offset = 0;
  const take = (length: number) => {
    if (offset + length > body.length) throw refuse('damaged');
    offset += length;
    return body.subarray(offset - length, offset);
  };
  const text = (max: number) => {
    const length = take(2).readUInt16BE();
    if (length > max) throw refuse('damaged');
    try { return new TextDecoder('utf-8', { fatal: true }).decode(take(length)); } catch { throw refuse('damaged'); }
  };
  const kind = take(1)[0];
  if (kind !== RELAY_CODE_KIND_INVITE && kind !== RELAY_CODE_KIND_TERMINAL) throw refuse('unsupported');
  const terminal = kind === RELAY_CODE_KIND_TERMINAL;
  const origin = text(RELAY_CODE_MAX_ORIGIN_BYTES);
  const roomPath = text(RELAY_CODE_MAX_ROOM_PATH_BYTES);
  const hostId = text(RELAY_CODE_MAX_HOST_ID_BYTES);
  const name = text(RELAY_NAME_MAX_BYTES);
  const noiseKey = take(RELAY_PUBLIC_KEY_BYTES);
  const keyId = take(RELAY_ID_BYTES);
  const signing = terminal ? { signingKey: take(RELAY_PUBLIC_KEY_BYTES), bindingSignature: take(RELAY_SIGNATURE_BYTES) } : null;
  const token = take(RELAY_CODE_TOKEN_BYTES);
  if (offset !== body.length) throw refuse('damaged');
  if (!RELAY_DEVICE_ID_PATTERN.test(hostId) || Array.from(name).length > RELAY_NAME_MAX_CODE_POINTS) throw refuse('damaged');
  // The key id of a terminal code is worked out from the key in it, never read, so the two cannot disagree.
  if (terminal ? roomPath !== '' || !keyId.equals(NO_KEY_ID) : !roomPath.startsWith('/sync/')) throw refuse('damaged');
  // Also when the caller's own is not one a relay may have.
  if (origin !== canonicalOrigin(options.allowedOrigin) || !isRelayOriginAllowed(origin, origin)) throw new RelayCodeError('otherRelay', origin);

  const host = { origin, hostId, hostName: cleanDeviceName(name), noiseKey, token };
  if (signing) return { kind: 'terminal', ...host, ...signing, keyId: relayKeyId(signing.signingKey) };
  return { kind: 'invite', ...host, roomPath, ...(keyId.equals(NO_KEY_ID) ? {} : { keyId: keyId.toString('hex') }) };
}
