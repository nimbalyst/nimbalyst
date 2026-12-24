// @vitest-environment node
import * as crypto from 'node:crypto';
import { inspect } from 'node:util';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import publishedVector from '../../../../../../collab-protocol/fixtures/relayPipe/noiseIkVector.json';
import pinned from '../../../../../../collab-protocol/fixtures/relayPipe/handshake.json';
import { RelayKeyPair, decodeRelayPublicKey, relayFingerprint, relayKeyId } from '../keys';
import { RelayCipher, RelayCryptoError, RelayHandshake, relayNonce } from '../noise';
import { encodeHandshakePayload, parseReplyPayload, relayPrologue, type RelayPrologueFields } from '../wire';

/**
 * The handshake takes no key from a caller for its ephemerals, so the tests
 * supply them where the module gets them: the platform's random bytes. The
 * other two are spied on to make a primitive misbehave and to count calls.
 */
const nextRandom32 = vi.hoisted(() => [] as Buffer[]);
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const randomBytes = vi.fn((size: number) => (size === 32 && nextRandom32.length > 0 ? Buffer.from(nextRandom32.shift()!) : actual.randomBytes(size)));
  const overrides = { randomBytes, diffieHellman: vi.fn(actual.diffieHellman), createDecipheriv: vi.fn(actual.createDecipheriv) };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const hex = (text: string) => Buffer.from(text, 'hex');

beforeEach(() => { nextRandom32.length = 0; vi.clearAllMocks(); });

describe('the published vector (T5.1)', () => {
  const { vector } = publishedVector;

  it('is reproduced byte for byte from both sides', () => {
    const responderStatic = RelayKeyPair.fromPrivate(hex(vector.resp_static));
    expect(responderStatic.publicKey.toString('hex')).toBe(vector.init_remote_static);
    const initiator = RelayHandshake.initiator({ local: RelayKeyPair.fromPrivate(hex(vector.init_static)), remotePublic: hex(vector.init_remote_static), prologue: hex(vector.init_prologue) });
    const responder = RelayHandshake.responder({ local: responderStatic, prologue: hex(vector.resp_prologue) });
    const [m1, m2, ...transport] = vector.messages;

    nextRandom32.push(hex(vector.init_ephemeral));
    const message1 = initiator.writeMessage1(hex(m1.payload));
    expect(message1.toString('hex')).toBe(m1.ciphertext);
    const read1 = responder.readMessage1(message1);
    expect(read1.payload.toString('hex')).toBe(m1.payload);
    expect(read1.remotePublic.toString('hex')).toBe(RelayKeyPair.fromPrivate(hex(vector.init_static)).publicKey.toString('hex'));

    nextRandom32.push(hex(vector.resp_ephemeral));
    const { message: message2, keys: responderKeys } = responder.writeMessage2(hex(m2.payload));
    expect(message2.toString('hex')).toBe(m2.ciphertext);
    const { payload, keys: initiatorKeys } = initiator.readMessage2(message2);
    expect(payload.toString('hex')).toBe(m2.payload);

    expect(initiatorKeys.handshakeHash.toString('hex')).toBe(vector.handshake_hash);
    expect(responderKeys.handshakeHash.toString('hex')).toBe(vector.handshake_hash);

    const client = initiatorKeys.take();
    const host = responderKeys.take();
    expect(transport).toHaveLength(4);
    transport.forEach((message, index) => {
      const [from, to] = index % 2 === 0 ? [client, host] : [host, client];
      const ciphertext = from.send.encrypt(hex(message.payload));
      expect(ciphertext.toString('hex')).toBe(message.ciphertext);
      expect(to.receive.decrypt(ciphertext).toString('hex')).toBe(message.payload);
    });
  });
});

// ---------------------------------------------------------------------------
// This protocol's own handshake
// ---------------------------------------------------------------------------

/** Public test values: `clientSeed` and the rest are byte runs, not keys anything uses. */
const run = (from: number, length = 32) => Buffer.from(Array.from({ length }, (_, i) => (from + i) & 0xff));
const CLIENT = RelayKeyPair.fromPrivate(run(0x01));
const HOST = RelayKeyPair.fromPrivate(run(0x41));
const CLIENT_EPHEMERAL = run(0x81);
const HOST_EPHEMERAL = run(0xc1);
const FIELDS: RelayPrologueFields = {
  initiatorEndpoint: 'a0a1a2a3a4a5a6a7a8a9aaabacadaeaf',
  responderEndpoint: 'b0b1b2b3b4b5b6b7b8b9babbbcbdbebf',
  pipe: 'c0c1c2c3c4c5c6c7c8c9cacbcccdcecf',
  initiatorDevice: 'desktop-1',
  responderDevice: 'host_1',
};
const HELLO = encodeHandshakePayload({ v: 1, name: 'Desk', kind: 'desktop' });
const REPLY = encodeHandshakePayload({ v: 1, result: 'ok', hostName: 'devbox' });

function sides(initiatorFields = FIELDS, responderFields = FIELDS) {
  return {
    initiator: RelayHandshake.initiator({ local: CLIENT, remotePublic: HOST.publicKey, prologue: relayPrologue(initiatorFields) }),
    responder: RelayHandshake.responder({ local: HOST, prologue: relayPrologue(responderFields) }),
  };
}

/** Both messages, with fixed ephemerals, and the keys each side ends with. */
function complete() {
  const { initiator, responder } = sides();
  nextRandom32.push(CLIENT_EPHEMERAL, HOST_EPHEMERAL);
  const message1 = initiator.writeMessage1(HELLO);
  responder.readMessage1(message1);
  const { message: message2, keys: hostKeys } = responder.writeMessage2(REPLY);
  const { keys: clientKeys } = initiator.readMessage2(message2);
  return { message1, message2, client: clientKeys, host: hostKeys };
}

/** Every method of a handshake that has ended refuses (T5.7). */
function expectUnusable(handshake: RelayHandshake) {
  expect(() => handshake.writeMessage1(HELLO)).toThrow('failed');
  expect(() => handshake.readMessage1(Buffer.alloc(200))).toThrow('failed');
  expect(() => handshake.writeMessage2(REPLY)).toThrow('failed');
  expect(() => handshake.readMessage2(Buffer.alloc(200))).toThrow('failed');
}

describe('a handshake with this protocol\'s prologue', () => {
  it('equals the pinned bytes (T5.2)', () => {
    const { message1, message2, client, host } = complete();
    const hash = client.handshakeHash.toString('hex');
    const c = client.take();
    const h = host.take();
    expect({
      prologue: relayPrologue(FIELDS).toString('hex'),
      message1: message1.toString('hex'),
      message2: message2.toString('hex'),
      handshakeHash: hash,
      clientToHost0: c.send.encrypt(Buffer.from('first')).toString('hex'),
      hostToClient0: h.send.encrypt(Buffer.from('second')).toString('hex'),
    }).toEqual(pinned.expected);
  });

  it('the prologue is the bytes the specification lists', () => {
    const expected = Buffer.concat([
      Buffer.from('nimbalyst-relay-pipe-v1'), hex('00'), hex('01'),
      hex(FIELDS.initiatorEndpoint), hex(FIELDS.responderEndpoint), hex(FIELDS.pipe),
      hex('0009'), Buffer.from('desktop-1'), hex('0006'), Buffer.from('host_1'),
    ]);
    expect(relayPrologue(FIELDS).equals(expected)).toBe(true);
    expect(expected.length).toBe(23 + 1 + 1 + 48 + 2 + 9 + 2 + 6);
  });

  it.each(Object.keys(FIELDS) as Array<keyof RelayPrologueFields>)('fails at the first decryption when %s differs (T5.2, T5.7)', (field) => {
    const changed = field.endsWith('Device') ? `${FIELDS[field]}x` : `${FIELDS[field].slice(0, -1)}0`;
    const { initiator, responder } = sides(FIELDS, { ...FIELDS, [field]: changed });
    const message1 = initiator.writeMessage1(HELLO);
    expect(() => responder.readMessage1(message1)).toThrow();
    // One exchange of keys and one attempt to decrypt: it went no further.
    expect(vi.mocked(crypto.createDecipheriv)).toHaveBeenCalledTimes(1);
    expectUnusable(responder);
  });

  it('fails for a flipped bit in each ciphertext and in each tag (T5.2, T5.7)', () => {
    // Message 1: ephemeral 0-31, static 32-63 and its tag 64-79, payload 80- and its tag at the end.
    for (const at of [0, 32, 64, 80, -1]) {
      const { initiator, responder } = sides();
      const message1 = initiator.writeMessage1(HELLO);
      message1[at < 0 ? message1.length + at : at] ^= 1;
      expect(() => responder.readMessage1(message1), `message 1 at ${at}`).toThrow();
      expectUnusable(responder);
    }
    for (const at of [0, 32, -1]) {
      const { initiator, responder } = sides();
      responder.readMessage1(initiator.writeMessage1(HELLO));
      const { message } = responder.writeMessage2(REPLY);
      message[at < 0 ? message.length + at : at] ^= 1;
      expect(() => initiator.readMessage2(message), `message 2 at ${at}`).toThrow();
      expectUnusable(initiator);
    }
    for (const at of [0, 5]) {
      const { client, host } = complete();
      const ciphertext = client.take().send.encrypt(Buffer.from('hello'));
      ciphertext[at] ^= 1;
      const { receive } = host.take();
      expect(() => receive.decrypt(ciphertext)).toThrow();
      expect(() => receive.decrypt(ciphertext)).toThrow('finished');
    }
  });

  it('a message out of order ends the object, and keys are handed out once (T5.7)', () => {
    const { initiator, responder } = sides();
    expect(() => initiator.readMessage2(Buffer.alloc(64))).toThrow('out of order');
    expectUnusable(initiator);
    expect(() => responder.writeMessage2(REPLY)).toThrow('out of order');
    expectUnusable(responder);
    const { client } = complete();
    client.take();
    expect(() => client.take()).toThrow('already taken');
  });

  it('aborts on a key exchange that gives no secret, in each of the eight places (T5.5, T5.7)', () => {
    const misbehave = [
      () => Buffer.alloc(32),
      () => { throw new Error('platform refused: private key 0101'); },
    ];
    const actual = vi.mocked(crypto.diffieHellman).getMockImplementation()!;
    for (const bad of misbehave) {
      for (const [who, call] of [['initiator', 0], ['initiator', 1], ['responder', 0], ['responder', 1], ['responder', 2], ['responder', 3], ['initiator', 2], ['initiator', 3]] as const) {
        const { initiator, responder } = sides();
        const steps: { message1: Buffer; message2: Buffer } = { message1: Buffer.alloc(0), message2: Buffer.alloc(0) };
        const order: Array<[string, number, () => void]> = [
          ['initiator', 2, () => { steps.message1 = initiator.writeMessage1(HELLO); }],
          ['responder', 2, () => { responder.readMessage1(steps.message1); }],
          ['responder', 2, () => { steps.message2 = responder.writeMessage2(REPLY).message; }],
          ['initiator', 2, () => { initiator.readMessage2(steps.message2); }],
        ];
        const seen = { initiator: 0, responder: 0 };
        let failed: unknown = null;
        for (const [side, count, step] of order) {
          const first = seen[side as 'initiator'];
          seen[side as 'initiator'] += count;
          const bites = side === who && call >= first && call < first + count;
          if (!bites) { step(); continue; }
          let index = first;
          vi.mocked(crypto.diffieHellman).mockImplementation(((options: never) => (index++ === call ? bad() : actual(options))) as never);
          try { step(); } catch (error) { failed = error; } finally { vi.mocked(crypto.diffieHellman).mockImplementation(actual); }
          break;
        }
        expect(failed, `${who} ${call}`).toBeInstanceOf(RelayCryptoError);
        // The platform's words never travel.
        expect((failed as Error).message).toBe('The handshake failed.');
        expectUnusable(who === 'initiator' ? initiator : responder);
      }
    }
  });

  it('aborts for the low-order public keys themselves', () => {
    const lowOrder = ['00'.repeat(32), `01${'00'.repeat(31)}`, 'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157', `ecffffff${'ff'.repeat(27)}7f`];
    for (const key of lowOrder) {
      const handshake = RelayHandshake.initiator({ local: CLIENT, remotePublic: hex(key), prologue: relayPrologue(FIELDS) });
      expect(() => handshake.writeMessage1(HELLO), key).toThrow();
      expectUnusable(handshake);
    }
  });

  it('returns no bytes when the tag fails after the platform gave plaintext (T5.6)', () => {
    const { client, host } = complete();
    const ciphertext = client.take().send.encrypt(Buffer.from('secret words'));
    const handedOut = Buffer.from('secret words');
    vi.mocked(crypto.createDecipheriv).mockReturnValueOnce({
      setAAD: () => undefined, setAuthTag: () => undefined,
      update: () => handedOut,
      final: () => { throw new Error('bad tag'); },
    } as never);
    let returned: unknown = 'nothing';
    let thrown: unknown = null;
    try { returned = host.take().receive.decrypt(ciphertext); } catch (error) { thrown = error; }
    expect(returned).toBe('nothing');
    expect(String(thrown)).not.toContain('secret');
    // Not left behind either.
    expect(handedOut.equals(Buffer.alloc(handedOut.length))).toBe(true);
  });

  it('refuses an impossible length before any key exchange (T5.8)', () => {
    for (const length of [95, 1_121]) {
      const { responder } = sides();
      expect(() => responder.readMessage1(Buffer.alloc(length))).toThrow('length');
      expect(vi.mocked(crypto.diffieHellman)).not.toHaveBeenCalled();
      expectUnusable(responder);
    }
    for (const length of [47, 1_073]) {
      const { initiator } = sides();
      initiator.writeMessage1(HELLO);
      vi.mocked(crypto.diffieHellman).mockClear();
      expect(() => initiator.readMessage2(Buffer.alloc(length))).toThrow('length');
      expect(vi.mocked(crypto.diffieHellman)).not.toHaveBeenCalled();
      expectUnusable(initiator);
    }
  });

  it('messages at each end of their range are read', () => {
    for (const size of [0, 1_024]) {
      const { initiator, responder } = sides();
      const message1 = initiator.writeMessage1(Buffer.alloc(size, 7));
      expect(message1.length).toBe(96 + size);
      expect(responder.readMessage1(message1).payload.length).toBe(size);
      const { message } = responder.writeMessage2(Buffer.alloc(size, 7));
      expect(message.length).toBe(48 + size);
      expect(initiator.readMessage2(message).payload.length).toBe(size);
    }
  });
});

describe('ciphers and keys', () => {
  it('writes a counter as 64 bits, past 2^32 and past 2^53 (T5.3)', () => {
    expect(relayNonce(1n).toString('hex')).toBe('000000000000000000000001');
    expect(relayNonce(2n ** 32n + 1n).toString('hex')).toBe('000000000000000100000001');
    expect(relayNonce(2n ** 53n + 1n).toString('hex')).toBe('000000000020000000000001');
  });

  it('refuses the last counter, to encrypt and to decrypt (T5.4)', () => {
    const last = 2n ** 64n - 1n;
    const before = new RelayCipher(run(1), last - 1n);
    before.encrypt(Buffer.from('x'));
    expect(before.counter).toBe(last);
    expect(() => before.encrypt(Buffer.from('x'))).toThrow('no nonces');
    expect(() => new RelayCipher(run(1), last).decrypt(Buffer.alloc(32))).toThrow('no nonces');
  });

  it('names a key by the golden values, bits most significant first (T5.11)', () => {
    const key = hex('31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62');
    expect(relayKeyId(key)).toBe('f52ebb737bfd213dfe8f379af59e0856');
    expect(relayFingerprint(key)).toBe('YMQB-PWVV-ZMGK-VZMF');
  });

  it('accepts a public key and a reply nonce in one spelling only (T5.17)', () => {
    // 32 bytes leave 2 spare bits in the last character, and 16 bytes leave 4.
    const respell = (text: string) => { const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'; return text.slice(0, -1) + abc[abc.indexOf(text.at(-1)!) + 1]; };
    const key = Buffer.alloc(32, 0x5a).toString('base64url');
    expect(Buffer.from(respell(key), 'base64url')).toEqual(Buffer.alloc(32, 0x5a));
    expect(decodeRelayPublicKey(key)).toEqual(Buffer.alloc(32, 0x5a));
    for (const other of [respell(key), `${key}=`, Buffer.alloc(32, 0xff).toString('base64'), ` ${key}`]) expect(decodeRelayPublicKey(other), other).toBeNull();

    const nonce = Buffer.alloc(16, 0x5a).toString('base64url');
    const reply = (value: string) => parseReplyPayload(Buffer.from(JSON.stringify({ v: 1, result: 'pending', requestId: 'r', expiresInMs: 1, nonce: value })), true);
    expect(reply(nonce)).toMatchObject({ nonce: Buffer.alloc(16, 0x5a) });
    for (const other of [respell(nonce), `${nonce}==`]) expect(reply(other), other).toBeNull();
  });

  it('accepts a public key only as 32 bytes (T5.9)', () => {
    const key = CLIENT.publicKey;
    expect(decodeRelayPublicKey(key.toString('base64url'))?.equals(key)).toBe(true);
    // 44 bytes is what the same key takes in the form other tools export.
    const spki = Buffer.concat([hex('302a300506032b656e032100'), key]);
    expect(spki.length).toBe(44);
    for (const bad of [key.subarray(1).toString('base64url'), spki.toString('base64url'), `${key.toString('base64url')}=`, '', 5, null]) {
      expect(decodeRelayPublicKey(bad), String(bad)).toBeNull();
    }
    for (const bad of [key.subarray(1), spki]) {
      expect(() => CLIENT.dh(bad)).toThrow('32 bytes');
      expect(() => relayKeyId(bad)).toThrow('32 bytes');
      expect(() => RelayHandshake.initiator({ local: CLIENT, remotePublic: bad, prologue: Buffer.alloc(0) })).toThrow('32 bytes');
    }
  });

  it('shows no secret when a key, a cipher or a handshake is printed or serialized', () => {
    const { client } = complete();
    const { send } = client.take();
    const { initiator } = sides();
    initiator.writeMessage1(HELLO);
    const secret = run(0x01).toString('hex').slice(0, 16);
    for (const value of [CLIENT, send, initiator, client]) {
      const text = `${inspect(value, { depth: 10, showHidden: true })}${JSON.stringify(value)}`;
      expect(text).not.toContain(secret);
      expect(text).not.toMatch(/chainingKey|privateKey|ephemeral/i);
    }
  });
});
