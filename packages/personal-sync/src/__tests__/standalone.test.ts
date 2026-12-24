import { readFileSync } from 'node:fs';
import { afterAll, expect, it } from 'vitest';
import {
  RELAY_HOST_IP_LIMIT, RELAY_HOST_IP_WINDOW_MS, RELAY_HOST_KEY_LIMIT, RELAY_HOST_KEY_WINDOW_MS,
  RELAY_HOST_USER_LIMIT, RELAY_HOST_USER_WINDOW_MS, relayRoomPath,
} from '@nimbalyst/collab-protocol';
import { Api, TestHost } from './hostKeys';
import { Lab, TEST_INTERNAL_SECRET } from './lab';

/** Test-only values. A deployed worker's come from its own configuration. */
const BEARER = 'bearer-secret-test-only';
const SECRETS = { WORKER_INTERNAL_SECRET: TEST_INTERNAL_SECRET, RELAY_BEARER_SECRET: BEARER, RELAY_SIGNING_SECRET_A: 'signing-secret-a-test-only' };
const ROOM = relayRoomPath('standalone', 'owner');

const labs: Lab[] = [];
afterAll(async () => { await Promise.all(labs.map(lab => lab.stop())); });
async function start(bindings: Record<string, string>) {
  const lab = await Lab.standalone(bindings);
  labs.push(lab);
  const connect = (bearer: string, endpoint: string, path: string = ROOM) =>
    lab.connect(`${path}?v=1&endpoint=${endpoint}&device=d1&kind=desktop&name=n`, endpoint, { Authorization: `Bearer ${bearer}` });
  return { api: new Api(lab), connect };
}

it('carries a frame from a person to a host they enrolled, on a real clock', async () => {
  const { api, connect } = await start(SECRETS);
  const host = new TestHost(1);
  const enrolled = await api.call('enroll', { bearer: BEARER, body: host.enrollBody() });
  expect(enrolled).toMatchObject({ status: 200, body: { roomPath: ROOM } });
  const { token } = (await api.token(host, enrolled.body.keyId)).body;
  const hostSocket = (await connect(token, 'b'.repeat(32))).open!;
  const person = (await connect(BEARER, 'a'.repeat(32))).open!;
  person.send(Buffer.from(`01030000${'b'.repeat(32)}${'c'.repeat(32)}77`, 'hex'));
  expect((await hostSocket.frameCount(1))[0]!.toString('hex')).toBe(`01030000${'a'.repeat(32)}${'c'.repeat(32)}77`);

  // T9.3: a host token, like any credential, opens no other kind of room.
  expect((await connect(token, 'd'.repeat(32), '/sync/org:standalone:user:owner:index')).status).toBe(403);
  expect((await connect('wrong', 'd'.repeat(32))).status).toBe(401);
  expect((await connect(BEARER, 'd'.repeat(32), relayRoomPath('standalone', 'someone'))).status).toBe(403);
});

it('T9.8 answers 503 with no bearer secret, and with no signing or internal secret', async () => {
  const host = new TestHost(2).enrollBody();
  const without = async (name: keyof typeof SECRETS) => start(Object.fromEntries(Object.entries(SECRETS).filter(([key]) => key !== name)));
  const [bearer, signing, internal] = await Promise.all([without('RELAY_BEARER_SECRET'), without('RELAY_SIGNING_SECRET_A'), without('WORKER_INTERNAL_SECRET')]);
  for (const { api, connect } of [bearer, signing, internal]) {
    expect((await api.call('enroll', { bearer: BEARER, body: host })).status).toBe(503);
    expect((await api.call('remove', { bearer: BEARER, body: { keyId: 'ab'.repeat(16) } })).status).toBe(503);
    expect((await api.call('list', { bearer: BEARER, method: 'GET' })).status).toBe(503);
    if (api !== signing.api) expect((await connect(BEARER, 'a'.repeat(32))).status).toBe(503);
  }
  expect((await signing.api.call('challenge', { body: { keyId: 'ab'.repeat(16) } })).status).toBe(503);
  // What does not need the bearer secret still works without it.
  expect((await bearer.api.call('challenge', { body: { keyId: 'ab'.repeat(16) } })).status).toBe(200);
});

it('T9.11 serves only the hosts its configuration lists, and changes none of them', async () => {
  const host = new TestHost(3);
  const { hostId, signingPublicKey, noisePublicKey } = host;
  const { api, connect } = await start({ ...SECRETS, RELAY_FIXED_HOSTS: JSON.stringify([{ hostId, name: 'Fixed', signingPublicKey, noisePublicKey }]) });
  const { hosts } = (await api.call('list', { bearer: BEARER, method: 'GET' })).body;
  expect(hosts).toEqual([{ keyId: expect.stringMatching(/^[0-9a-f]{32}$/), hostId, name: 'Fixed', noisePublicKey, enrolledAt: 0, enrolledByDevice: '' }]);
  const { keyId } = hosts[0];
  const reply = await api.token(host, keyId);
  expect(reply).toMatchObject({ status: 200, body: { hostId, roomPath: ROOM } });
  expect((await connect(reply.body.token, 'b'.repeat(32))).status).toBe(101);
  expect((await api.call('enroll', { bearer: BEARER, body: new TestHost(4).enrollBody() })).status).toBe(405);
  expect((await api.call('remove', { bearer: BEARER, body: { keyId } })).status).toBe(405);
  expect((await api.call('unenroll', { body: host.answer('unenroll', api.lab.url, await api.challenge(keyId)) })).status).toBe(405);
  expect((await api.token(new TestHost(4), 'ab'.repeat(16))).status).toBe(404);
});

it('T9.11 answers 503 when the listed hosts cannot be read, and does not fall back to stored ones', async () => {
  const { api } = await start({ ...SECRETS, RELAY_FIXED_HOSTS: '[{"hostId":"h"}]' });
  expect((await api.call('enroll', { bearer: BEARER, body: new TestHost(5).enrollBody() })).status).toBe(503);
});

it('T9.10 declares limiters with the limits of the protocol', () => {
  const text = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
  const { ratelimits } = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
  expect(Object.fromEntries(ratelimits.map(({ name, simple }: any) => [name, [simple.limit, simple.period * 1000]]))).toEqual({
    RELAY_HOST_ADDRESS_LIMITER: [RELAY_HOST_IP_LIMIT, RELAY_HOST_IP_WINDOW_MS],
    RELAY_HOST_KEY_LIMITER: [RELAY_HOST_KEY_LIMIT, RELAY_HOST_KEY_WINDOW_MS],
    RELAY_HOST_USER_LIMITER: [RELAY_HOST_USER_LIMIT, RELAY_HOST_USER_WINDOW_MS],
  });
});
