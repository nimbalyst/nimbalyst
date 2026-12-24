// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

import { RELAY_CODE_PREFIX, RELAY_FRAME_MESSAGE_1, RELAY_HANDSHAKE_WAIT_MS } from '@nimbalyst/collab-protocol';

import type { AdmissionPolicy } from '../acceptor';
import { RelayCodeError, decodeRelayCode, encodeRelayCode, isLoopbackOrigin, isRelayOriginAllowed, type RelayInviteCode } from '../code';
import { createRelayDevice } from '../device';
import { askToJoin, joinCode, joinCodeOf, joinCommitment } from '../join';
import { RelayKeyPair } from '../keys';
import { createFakeClock } from './fakeClock';
import { createForwarder } from './forwarder';
import { ACCESS, createDisk, startHost } from './relayLab';

/** The device's side of being let in: the code it is given, and asking without one. */

const golden = JSON.parse(readFileSync(new URL('../../../../../../collab-protocol/fixtures/relayPipe/admission.json', import.meta.url), 'utf8')) as {
  join: Record<'hostKey' | 'requesterKey' | 'requesterNonce' | 'hostNonce' | 'commit' | 'code', string>;
  codes: Array<{ name: string; code: string; fields: Record<string, string> }>;
};
const BYTES = ['noiseKey', 'token', 'signingKey', 'bindingSignature'];
const allowedOrigin = 'https://relay.example.test';

it.each(golden.codes)('writes and reads $name as the fixture has it', ({ code, fields }) => {
  const typed = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, BYTES.includes(name) ? Buffer.from(value, 'hex') : value]));
  expect(encodeRelayCode(typed as never)).toBe(code);
  const read = Object.entries(decodeRelayCode(`  ${code.slice(0, 60)}\n${code.slice(60)}\n`, { allowedOrigin })).map(([name, value]) => [name, typeof value === 'string' ? value : Buffer.from(value).toString('hex')]);
  expect(Object.fromEntries(read)).toEqual(fields);
});

it('refuses every code that is not exactly right', () => {
  const [invite, , terminal] = golden.codes.map(({ code }) => Buffer.from(code.slice(RELAY_CODE_PREFIX.length), 'base64url').subarray(0, -4)) as [Buffer, Buffer, Buffer];
  const seal = (body: Uint8Array) => RELAY_CODE_PREFIX + Buffer.concat([body, createHash('sha256').update(body).digest().subarray(0, 4)]).toString('base64url');
  const changed = (body: Buffer, change: (copy: Buffer) => void) => { const copy = Buffer.from(body); change(copy); return seal(copy); };
  const problem = (code: string, origin = allowedOrigin) => {
    try { decodeRelayCode(code, { allowedOrigin: origin }); } catch (error) { return (error as RelayCodeError).problem; }
    return 'accepted';
  };
  /** The code with its last character's unused bits set, or null when it has none. */
  const respelled = (code: string) => {
    const encoded = code.slice(RELAY_CODE_PREFIX.length);
    const same = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'].map((last) => encoded.slice(0, -1) + last)
      .find((other) => other !== encoded && Buffer.from(other, 'base64url').equals(Buffer.from(encoded, 'base64url')));
    return same ? RELAY_CODE_PREFIX + same : null;
  };
  /** A body with other text in its first four fields. */
  const withText = (kind: 1 | 2, texts: string[], rest: Buffer) => seal(Buffer.concat([Buffer.of(kind), ...texts.flatMap((one) => { const length = Buffer.alloc(2); length.writeUInt16BE(Buffer.byteLength(one)); return [length, Buffer.from(one)]; }), rest]));
  const inviteRest = invite.subarray(-(32 + 16 + 16));
  const terminalRest = terminal.subarray(-(32 + 16 + 32 + 64 + 16));
  const keyIdAt = terminal.length - (16 + 32 + 64 + 16);
  const whole = seal(invite);
  expect(problem(whole)).toBe('accepted');
  expect(problem(withText(1, [allowedOrigin, '/sync/x', 'host_1', 'x'.repeat(64)], inviteRest))).toBe('accepted');
  expect(problem(withText(2, [allowedOrigin, '', 'host_1', 'devbox'], terminalRest))).toBe('accepted');

  expect({
    notOurs: problem('https://example.test/'),
    laterVersion: problem(whole.replace(':1:', ':2:')),
    wrongChecksum: problem(whole.slice(0, -1) + (whole.endsWith('A') ? 'B' : 'A')),
    cutShort: problem(whole.slice(0, -8)),
    unknownKind: problem(changed(invite, (copy) => { copy[0] = 3; })),
    lengthPastTheEnd: problem(changed(invite, (copy) => { copy.writeUInt16BE(250, 1); })),
    lengthPastItsLimit: problem(withText(1, [allowedOrigin, `/sync/${'x'.repeat(251)}`, 'host_1', 'devbox'], inviteRest)),
    trailingByte: problem(seal(Buffer.concat([invite, Buffer.of(0)]))),
    // Each byte of the slot, since a check of only some would pass a test of one.
    keyIdInATerminalCode: [...new Set(Array.from({ length: 16 }, (_, n) => problem(changed(terminal, (copy) => { copy[keyIdAt + n] = 1; }))))],
    badHostId: problem(withText(1, [allowedOrigin, '/sync/x', 'host 1', 'devbox'], inviteRest)),
    otherPath: problem(withText(1, [allowedOrigin, '/admin', 'host_1', 'devbox'], inviteRest)),
    otherRelay: problem(whole, 'https://sync.example.test'),
    // Decodes to the same bytes, so only the spelling gives it away.
    spareBits: [...new Set(golden.codes.map(({ code }) => problem(respelled(code)!)))],
    longName: problem(withText(1, [allowedOrigin, '/sync/x', 'host_1', 'x'.repeat(65)], inviteRest)),
    notUtf8: problem(changed(invite, (copy) => { copy[copy.indexOf('devbox')] = 0xff; })),
    roomPathInATerminalCode: problem(withText(2, [allowedOrigin, '/sync/x', 'host_1', 'devbox'], terminalRest)),
    noTls: problem(withText(1, ['http://relay.example.test', '/sync/x', 'host_1', 'devbox'], inviteRest)),
    notCanonical: problem(withText(1, [`${allowedOrigin}:443`, '/sync/x', 'host_1', 'devbox'], inviteRest)),
  }).toEqual({
    notOurs: 'notACode', laterVersion: 'unsupported', wrongChecksum: 'damaged', cutShort: 'damaged', unknownKind: 'unsupported', lengthPastTheEnd: 'damaged',
    lengthPastItsLimit: 'damaged', trailingByte: 'damaged', keyIdInATerminalCode: ['damaged'], badHostId: 'damaged', otherPath: 'damaged',
    spareBits: ['damaged'], longName: 'damaged', notUtf8: 'damaged', roomPathInATerminalCode: 'damaged',
    otherRelay: 'otherRelay', noTls: 'otherRelay', notCanonical: 'otherRelay',
  });
});

it('takes a relay without TLS only on this machine and only when it is the one named', () => {
  const local = 'http://127.0.0.1:8787';
  expect([isRelayOriginAllowed(local), isRelayOriginAllowed(local, local), isRelayOriginAllowed('http://localhost:1', local)]).toEqual([false, true, false]);
  for (const elsewhere of ['http://192.168.1.4:8787', 'http://relay.example.test', 'http://127.0.0.1.example.test']) expect(isRelayOriginAllowed(elsewhere, elsewhere)).toBe(false);
  expect(isRelayOriginAllowed('http://[::1]:8787', 'http://[::1]:8787')).toBe(true);
  // And only over `http`: no other scheme is one a relay is reached by.
  const { kind: _kind, ...invite } = decodeRelayCode(golden.codes[0]!.code, { allowedOrigin }) as RelayInviteCode;
  for (const origin of ['ws://127.0.0.1:8787', 'wss://127.0.0.1:8787', 'ftp://127.0.0.1:8787']) {
    expect([isLoopbackOrigin(origin), isRelayOriginAllowed(origin, origin)], origin).toEqual([false, false]);
    expect(() => encodeRelayCode({ kind: 'invite', ...invite, origin }, { developerOrigin: origin })).toThrow('https');
    const body = Buffer.from(encodeRelayCode({ kind: 'invite', ...invite, origin: local }, { developerOrigin: local }).slice(RELAY_CODE_PREFIX.length), 'base64url').subarray(0, -4);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(origin.length);
    const forged = Buffer.concat([body.subarray(0, 1), length, Buffer.from(origin), body.subarray(3 + local.length)]);
    const code = RELAY_CODE_PREFIX + Buffer.concat([forged, createHash('sha256').update(forged).digest().subarray(0, 4)]).toString('base64url');
    expect(() => decodeRelayCode(code, { allowedOrigin: origin }), origin).toThrow(RelayCodeError);
  }
});

it('computes the commitment and the code of the specification', () => {
  const { join } = golden;
  const hostKey = Buffer.from(join.hostKey, 'hex');
  const requester = Buffer.from(join.requesterKey, 'hex');
  const nr = Buffer.from(join.requesterNonce, 'base64url');
  expect(joinCommitment(hostKey, requester, nr).toString('base64url')).toBe(join.commit);
  expect(joinCode(hostKey, requester, nr, Buffer.from(join.hostNonce, 'base64url'))).toBe(join.code);
  expect(joinCodeOf(hostKey, { key: requester.toString('base64url'), requesterNonce: join.requesterNonce, hostNonce: join.hostNonce })).toBe(join.code);
  expect(joinCodeOf(hostKey, { key: 'x', requesterNonce: join.requesterNonce, hostNonce: join.hostNonce })).toBeNull();
});

/** A new device beside a host that answers a request to join as the test says. */
async function askHost(onHello: AdmissionPolicy['onHello'], onOpen: AdmissionPolicy['onOpen'] = () => 'wait') {
  const clock = createFakeClock();
  const room = createForwarder(clock);
  const identity = RelayKeyPair.fromPrivate(Buffer.alloc(32, 7));
  const host = startHost({ clock, room, disk: createDisk(), identity, allowed: [], bootId: 'b', policy: (base) => ({ ...base, onHello, onOpen }) });
  const device = createRelayDevice({ access: async () => ACCESS, device: 'desktop-1', kind: 'desktop', name: () => 'Desk', clock, random: () => 0, socket: room.socketFor({ auth: 'user' }) });
  device.start();
  await clock.run(0);
  const link = device.link()!;
  const asked = askToJoin({ link, device: device.device, clock, identity: RelayKeyPair.fromPrivate(Buffer.alloc(32, 8)), peer: link.peers()[0]!, name: 'Desk', kind: 'desktop' });
  await clock.run(RELAY_HANDSHAKE_WAIT_MS);
  return { clock, room, host, asked: await asked };
}

it('stops waiting after five minutes whatever the host said, and never asks again by itself', async () => {
  const { clock, room, host, asked } = await askHost(() => ({ reply: { result: 'pending', requestId: 'r', expiresInMs: 3_600_000, nonce: Buffer.alloc(16, 9).toString('base64url') } }));
  if (asked.result !== 'waiting') throw new Error(JSON.stringify(asked));
  expect(asked.expiresInMs).toBe(300_000);
  let ended: string | null = null;
  void asked.outcome.then((outcome) => { ended = outcome; });
  await clock.run(300_000 - RELAY_HANDSHAKE_WAIT_MS - 1);
  expect(ended).toBeNull();
  await clock.run(1);
  expect(ended).toBe('expired');
  expect(host.acceptor.counts().waiting).toBe(0);
  await clock.run(3_600_000);
  expect(room.count(RELAY_FRAME_MESSAGE_1)).toBe(1);
});

it('does not believe a host that lets it in without a code to compare', async () => {
  expect((await askHost(() => ({ reply: { result: 'ok' } }), () => 'attach')).asked).toEqual({ result: 'failed', why: 'notVerified' });
  // Nor one that leaves out the value the code is made with.
  expect((await askHost(() => ({ reply: { result: 'pending', requestId: 'r', expiresInMs: 1_000 } }))).asked).toEqual({ result: 'failed', why: 'notVerified' });
});
