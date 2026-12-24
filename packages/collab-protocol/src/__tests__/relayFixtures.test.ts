// @vitest-environment node
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

import {
  RELAY_HEADER_BYTES,
  RELAY_LIMITS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MIN_FRAME_BYTES,
  RELAY_OFFSET_ENDPOINT,
  RELAY_OFFSET_PIPE,
  cleanDeviceName,
  relayBindingMessage,
  relayHostAnswerMessage,
  type RelayErrorMessage,
  type RelayPeer,
  type RelayPeerJoinedMessage,
  type RelayPeerLeftMessage,
  type RelayReadyMessage,
} from '../relay.js';

/**
 * Golden fixtures for the relay (`fixtures/relay/`). The room in
 * `packages/personal-sync`, the runtime's pipe and later the phones all read
 * the same files. A witness spells out every optional member, so a member
 * added to a type without its fixture fails tsc.
 */

type Exhaustive<T> = { [K in keyof T]-?: Exclude<T[K], undefined> };

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../fixtures/relay');
const read = (name: string) => JSON.parse(readFileSync(resolve(dir, name), 'utf8'));

const A = 'a0a1a2a3a4a5a6a7a8a9aaabacadaeaf';
const B = 'b0b1b2b3b4b5b6b7b8b9babbbcbdbebf';
const PIPE = 'c0c1c2c3c4c5c6c7c8c9cacbcccdcecf';

const hostPeer: Exhaustive<RelayPeer> = {
  endpoint: B, device: 'host_1', kind: 'host', name: 'devbox', auth: 'host',
  keyId: 'f52ebb737bfd213dfe8f379af59e0856', noiseKey: 'MeAwP9ZBjS-MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2I', connectedAt: 1797800000000,
};
const phonePeer = {
  endpoint: 'd0d1d2d3d4d5d6d7d8d9dadbdcdddedf', device: 'phone-1', kind: 'mobile', name: '', auth: 'user', connectedAt: 1797800000500,
} satisfies RelayPeer;

const messages: Record<string, unknown> = {
  'relayReady.json': {
    type: 'relayReady', v: 1, endpoint: A, peers: [hostPeer, phonePeer],
    limits: { maxFrameBytes: 65571, messagesPerMinute: 6000, bytesPerMinute: 419430400 },
  } satisfies Exhaustive<RelayReadyMessage>,
  'relayPeerJoined.json': { type: 'relayPeerJoined', peer: hostPeer } satisfies Exhaustive<RelayPeerJoinedMessage>,
  'relayPeerLeft.json': { type: 'relayPeerLeft', endpoint: B } satisfies Exhaustive<RelayPeerLeftMessage>,
  'relayError.json': { type: 'relayError', code: 'targetUnavailable', endpoint: B, pipe: PIPE } satisfies Exhaustive<RelayErrorMessage>,
  'relayErrorNoFrame.json': { type: 'relayError', code: 'badFrame' } satisfies RelayErrorMessage,
};

it('pins the four messages of the room', () => {
  for (const [name, witness] of Object.entries(messages)) expect(read(name), name).toEqual(witness);
  expect(read('relayReady.json').limits).toEqual(RELAY_LIMITS);
});

interface EnvelopeFixture {
  sender: string;
  frames: Array<{ name: string; kind: number; destination: string; pipe: string; sentHeader: string; deliveredHeader: string; payload?: string; payloadPattern?: { modulus: number; length: number; sha256: string } }>;
  refused: Array<{ name: string; frame?: string; length?: number; prefix?: string; code: string; endpoint?: string; pipe?: string }>;
}

it('pins the envelope as sent and as delivered', () => {
  const fixture: EnvelopeFixture = read('envelope.json');
  expect(fixture.frames.map(frame => frame.kind)).toEqual([1, 2, 3, 4, 3]);
  for (const frame of fixture.frames) {
    const sent = Buffer.from(frame.sentHeader, 'hex');
    expect(sent.length).toBe(RELAY_HEADER_BYTES);
    expect(sent.subarray(0, RELAY_OFFSET_ENDPOINT).toString('hex')).toBe(`010${frame.kind}0000`);
    expect(sent.subarray(RELAY_OFFSET_ENDPOINT, RELAY_OFFSET_PIPE).toString('hex')).toBe(frame.destination);
    expect(sent.subarray(RELAY_OFFSET_PIPE).toString('hex')).toBe(frame.pipe);
    expect(frame.deliveredHeader).toBe(`010${frame.kind}0000${fixture.sender}${frame.pipe}`);
    if (frame.payloadPattern) {
      const { modulus, length, sha256 } = frame.payloadPattern;
      const payload = Uint8Array.from({ length }, (_, index) => index % modulus);
      expect(createHash('sha256').update(payload).digest('hex')).toBe(sha256);
      expect(RELAY_HEADER_BYTES + length).toBe(RELAY_MAX_FRAME_BYTES);
    }
  }
  for (const refused of fixture.refused) {
    const length = refused.length ?? Buffer.from(refused.frame!, 'hex').length;
    expect(refused.endpoint !== undefined, refused.name).toBe(length >= RELAY_HEADER_BYTES);
    if (refused.code === 'tooLarge') expect(length).toBeGreaterThan(RELAY_MAX_FRAME_BYTES);
    if (length < RELAY_MIN_FRAME_BYTES) expect(refused.code).toBe('badFrame');
  }
});

it('cleans every name in the table', () => {
  const { names } = read('names.json') as { names: Array<{ why: string; sent: string; cleaned: string }> };
  for (const { why, sent, cleaned } of names) {
    expect(cleanDeviceName(sent), why).toBe(cleaned);
    expect(cleanDeviceName(cleaned), `${why}, cleaned twice`).toBe(cleaned);
  }
});

// Made by a script over Node's own crypto, so the worker's code is checked against bytes it did not produce.
it('builds the bytes a host signs', () => {
  const fixture = read('hostAuth.json');
  const signing = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: fixture.signingPublicKey }, format: 'jwk' });
  const signed = (message: Uint8Array, expected: { message: string; signature: string }) => {
    expect(Buffer.from(message).toString('hex')).toBe(expected.message);
    expect(verify(null, message, signing, Buffer.from(expected.signature, 'base64url'))).toBe(true);
  };
  signed(relayBindingMessage(fixture.hostId, Buffer.from(fixture.noisePublicKey, 'base64url')), fixture.binding);
  signed(relayHostAnswerMessage('token', fixture.origin, fixture.challenge.text), fixture.answers.token);
  signed(relayHostAnswerMessage('unenroll', fixture.origin, fixture.challenge.text), fixture.answers.unenroll);
  expect([fixture.noiseKeyId, fixture.noiseFingerprint]).toEqual(['f52ebb737bfd213dfe8f379af59e0856', 'YMQB-PWVV-ZMGK-VZMF']);
});

it('has no fixture nobody checks', () => {
  expect(readdirSync(dir).sort()).toEqual([...Object.keys(messages), 'envelope.json', 'hostAuth.json', 'names.json'].sort());
});
