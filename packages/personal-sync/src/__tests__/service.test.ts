import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { relayRoomPath } from '@nimbalyst/collab-protocol';
import { Api, TestHost, type Account } from './hostKeys';
import { Lab } from './lab';

let lab: Lab;
let api: Api;
beforeAll(async () => { lab = await Lab.start(); api = new Api(lab); });
afterAll(async () => { await lab?.stop(); });
beforeEach(async () => { await configure({ signing: true, internal: true, limited: false, guarded: false }); });

const configure = (change: object) => lab.json('/test/config', { method: 'POST', body: JSON.stringify(change) });
const tick = (ms: number) => lab.json(`/test/clock?by=${ms}`);
const objectCalls = (): Promise<string[]> => lab.json('/test/calls');

let accounts = 0;
let keys = 100;
/** A person nobody else in this file uses, and a host nobody else uses. */
const newAccount = (): Account => ({ orgId: `org-${++accounts}`, userId: `u-${accounts}` });
const newHost = () => new TestHost(++keys);
const endpoint = () => randomBytes(16).toString('hex');

interface ConnectOptions { bearer?: string; query?: Record<string, string>; room?: string }
function connect(account: Account, { bearer, query = {}, room = relayRoomPath(account.orgId, account.userId) }: ConnectOptions = {}) {
  const params = { v: '1', endpoint: endpoint(), device: 'd1', kind: 'desktop', name: 'Laptop', ...query };
  return lab.connect(`${room}?${new URLSearchParams(params)}`, params.endpoint, bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` });
}
const status = async (attempt: ReturnType<typeof connect>) => (await attempt).status;

/** An enrolled host with a token. */
async function enrolled(account: Account, host = newHost()) {
  const keyId = await api.enroll(host, account);
  const reply = await api.token(host, keyId);
  if (reply.status !== 200) throw new Error(JSON.stringify(reply));
  return { host, keyId, token: reply.body.token as string };
}

it('T1.3 refuses an internal path of a room without calling the room', async () => {
  const account = newAccount();
  await objectCalls();
  for (const path of ['/internal/close', '/internal/close-host', '/x/internal/y']) {
    const response = await fetch(`${lab.url}${relayRoomPath(account.orgId, account.userId)}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${Api.bearer(account)}` } });
    expect(response.status, path).toBe(403);
  }
  expect(await objectCalls()).toEqual([]);
});

it('T1.4 refuses with 403 everyone but the person and their own hosts', async () => {
  const mine = newAccount();
  const theirs = newAccount();
  const { token } = await enrolled(theirs);
  expect(await status(connect(mine, { bearer: Api.bearer(mine) }))).toBe(101);
  expect(await status(connect(theirs, { bearer: token }))).toBe(101);
  expect(await status(connect(mine, { bearer: `team:${mine.orgId}:${mine.userId}` }))).toBe(403);
  expect(await status(connect(mine, { bearer: 'nimnode_v1~a~b~c' }))).toBe(403);
  expect(await status(connect(mine, { bearer: Api.bearer(theirs) }))).toBe(403);
  expect(await status(connect(mine, { bearer: token }))).toBe(403);
  expect(await status(connect({ orgId: 'another-org', userId: theirs.userId }, { bearer: token }))).toBe(403);
  expect(await status(connect({ orgId: 'another-org', userId: mine.userId }, { bearer: Api.bearer(mine) }))).toBe(403);
});

it('T2.1 lets the header decide when there is one', async () => {
  const account = newAccount();
  const good = Api.bearer(account);
  expect(await status(connect(account, { bearer: good, query: { token: 'bad' } }))).toBe(101);
  expect(await status(connect(account, { bearer: 'bad', query: { token: good } }))).toBe(401);
  expect(await status(connect(account, { query: { token: good } }))).toBe(101);
  expect(await status(connect(account))).toBe(401);
});

it('T2.3 refuses a parameter that breaks its rule, and never a name for what it holds', async () => {
  const account = newAccount();
  const bearer = Api.bearer(account);
  const broken: Array<Record<string, string>> = [
    { v: '2' }, { v: '' }, { endpoint: 'a'.repeat(31) }, { endpoint: `A${'a'.repeat(31)}` },
    { device: '' }, { device: 'd'.repeat(129) }, { device: 'a b' }, { kind: 'tablet' }, { name: 'n'.repeat(257) }, { name: 'é'.repeat(129) },
    { noiseKey: 'short' }, { noiseKey: Buffer.alloc(31).toString('base64url') }, { noiseKey: Buffer.alloc(33).toString('base64url') },
  ];
  for (const query of broken) expect(await status(connect(account, { bearer, query })), JSON.stringify(query)).toBe(400);
  const watcher = (await connect(account, { bearer })).open!;
  const noiseKey = Buffer.alloc(32, 3).toString('base64url');
  const open = (await connect(account, { bearer, query: { name: '\u0000\u0007\n', noiseKey } })).open!;
  const { peer } = await watcher.message('relayPeerJoined');
  expect(peer).toMatchObject({ endpoint: open.endpoint, device: 'd1', kind: 'desktop', name: '', auth: 'user', noiseKey });
  expect(peer.keyId).toBeUndefined();
});

it('T2.4, T2.5 answers with the earlier of two failures, and refuses supersedes from a person', async () => {
  const account = newAccount();
  const supersedes = endpoint();
  expect(await status(connect(account, { query: { v: '2' } }))).toBe(400);
  expect(await status(connect(account, { bearer: 'bad', query: { supersedes } }))).toBe(401);
  expect(await status(connect(account, { bearer: Api.bearer(newAccount()), query: { supersedes } }))).toBe(403);
  expect(await status(connect(account, { bearer: Api.bearer(account), query: { supersedes } }))).toBe(400);
});

it('shows a host as its token says, whatever its query says', async () => {
  const account = newAccount();
  const watcher = (await connect(account, { bearer: Api.bearer(account) })).open!;
  const { host, keyId, token } = await enrolled(account);
  await connect(account, { bearer: token, query: { device: 'not it', kind: 'tablet', name: 'Build box', noiseKey: 'nonsense' } });
  expect((await watcher.message('relayPeerJoined')).peer).toMatchObject({
    device: host.hostId, kind: 'host', name: 'Build box', auth: 'host', keyId, noiseKey: host.noisePublicKey,
  });
});

it('T9.2 refuses a bad challenge, and answers one for an unknown key, with no object called', async () => {
  const host = newHost();
  await objectCalls();
  const unknown = await api.call('challenge', { body: { keyId: 'ab'.repeat(16) } });
  expect(unknown).toMatchObject({ status: 200, body: { expiresInMs: 120_000 } });
  const good: string = unknown.body.challenge;
  const bad = good.slice(0, -1) + (good.endsWith('A') ? 'E' : 'A');
  for (const path of ['token', 'unenroll'] as const) {
    expect(await api.call(path, { body: host.answer(path, lab.url, bad) })).toMatchObject({ status: 401, body: { code: 'badChallenge' } });
  }
  await tick(120_000);
  expect(await api.call('token', { body: host.answer('token', lab.url, good) })).toMatchObject({ status: 401, body: { code: 'badChallenge' } });
  expect(await objectCalls()).toEqual([]);
});

it('T9.3 opens only the relay room of its own account with a host token', async () => {
  const account = newAccount();
  const { keyId, token } = await enrolled(account);
  expect(await status(connect(account, { bearer: token }))).toBe(101);
  expect(await status(connect(newAccount(), { bearer: token }))).toBe(403);
  // Not a room the relay answers for at all: a mounting service's own routes decide, and the standalone worker's test covers its answer.
  expect(await status(connect(account, { bearer: token, room: `/sync/org:${account.orgId}:user:${account.userId}:index` }))).toBe(404);
  expect((await api.call('enroll', { bearer: token, body: newHost().enrollBody() })).status).toBe(403);
  expect((await api.call('remove', { bearer: token, body: { keyId } })).status).toBe(403);
  expect((await api.call('list', { bearer: token, method: 'GET' })).status).toBe(403);
});

it('T9.4 enrolls, repeats, and refuses a wrong binding, a conflict, another account and a 65th host', async () => {
  const account = newAccount();
  const bearer = Api.bearer(account);
  const host = newHost();
  const enroll = (body: unknown, as = bearer) => api.call('enroll', { bearer: as, body });
  const body = host.enrollBody();
  expect(await enroll({ ...body, hostId: 'someone-else' })).toMatchObject({ status: 403, body: { code: 'badBinding' } });
  expect(await enroll({ ...body, bindingSignature: 'x' })).toMatchObject({ status: 400, body: { code: 'badRequest' } });
  expect(await enroll('not json')).toMatchObject({ status: 400 });
  expect(await enroll({ ...body, name: 'n'.repeat(9_000) })).toMatchObject({ status: 400 });
  expect((await api.call('enroll', { body })).status).toBe(401);
  expect((await enroll(body, 'team:x:y')).status).toBe(403);

  const first = await enroll({ ...body, name: ' Build\u202e  box ', enrolledByDevice: 'laptop-1' });
  expect(first).toMatchObject({ status: 200, body: { roomPath: relayRoomPath(account.orgId, account.userId) } });
  expect(await enroll({ ...body, name: 'Build box' })).toEqual(first);
  expect(await enroll(new TestHost(host.number, host.hostId, 9_999).enrollBody())).toMatchObject({ status: 409, body: { code: 'conflict' } });
  expect(await enroll(new TestHost(host.number, 'renamed').enrollBody())).toMatchObject({ status: 409, body: { code: 'conflict' } });
  expect(await enroll(body, Api.bearer(newAccount()))).toMatchObject({ status: 409, body: { code: 'enrolledElsewhere' } });
  const listed = (await api.call('list', { bearer, method: 'GET' })).body.hosts;
  expect(listed).toEqual([{ keyId: first.body.keyId, hostId: host.hostId, name: 'Build box', noisePublicKey: host.noisePublicKey, enrolledAt: expect.any(Number), enrolledByDevice: 'laptop-1' }]);

  await Promise.all(Array.from({ length: 63 }, () => api.enroll(newHost(), account)));
  expect(await enroll(newHost().enrollBody())).toMatchObject({ status: 409, body: { code: 'tooManyHosts' } });
  expect((await enroll(body)).status).toBe(200);
  expect((await api.call('remove', { bearer, body: { keyId: first.body.keyId } })).status).toBe(200);
  expect((await enroll(newHost().enrollBody())).status).toBe(200);
});

it('T9.5 answers 404 for an unknown key and leaves nothing stored by asking', async () => {
  const account = newAccount();
  const host = newHost();
  const keyId = await api.enroll(host, account);
  expect((await api.call('remove', { bearer: Api.bearer(account), body: { keyId } })).status).toBe(200);
  const untouched = await lab.json('/test/stored?name=key:never-used');
  expect(await lab.json(`/test/stored?name=key:${keyId}`), 'after a removal').toEqual(untouched);

  const stranger = newHost();
  const unknown = 'cd'.repeat(16);
  expect(await api.token(stranger, unknown)).toMatchObject({ status: 404, body: { code: 'notEnrolled' } });
  expect(await lab.json(`/test/stored?name=key:${unknown}`)).toEqual({ tables: [], bytes: untouched.bytes });
  const reader = newAccount();
  expect((await api.call('list', { bearer: Api.bearer(reader), method: 'GET' })).body).toEqual({ hosts: [] });
  expect((await api.call('remove', { bearer: Api.bearer(reader), body: { keyId: unknown } })).status).toBe(200);
  expect(await lab.json(`/test/stored?name=account:${reader.orgId}:${reader.userId}`)).toEqual({ tables: [], bytes: untouched.bytes });
});

it('T9.6 closes a removed host with 4003 and refuses its token, by remove and by unenroll', async () => {
  const account = newAccount();
  for (const by of ['remove', 'unenroll'] as const) {
    const { host, keyId, token } = await enrolled(account);
    const other = await enrolled(account);
    const socket = (await connect(account, { bearer: token })).open!;
    const stays = (await connect(account, { bearer: other.token })).open!;
    const removed = by === 'remove'
      ? await api.call('remove', { bearer: Api.bearer(account), body: { keyId } })
      : await api.call('unenroll', { body: host.answer('unenroll', lab.url, await api.challenge(keyId)) });
    expect(removed.status).toBe(200);
    expect(await socket.closeCode()).toBe(4003);
    const again = await connect(account, { bearer: token });
    expect([again.status, JSON.parse(again.body!)]).toEqual([401, { code: 'notEnrolled' }]);
    expect(await api.token(host, keyId)).toMatchObject({ status: 404, body: { code: 'notEnrolled' } });
    await stays.settled();
    expect(stays.closed).toBeUndefined();

    // Enrolled again under another host id, the old token is still no good.
    await api.enroll(new TestHost(host.number, 'another-id'), account);
    expect((await connect(account, { bearer: token })).body).toBe(JSON.stringify({ code: 'notEnrolled' }));
  }
});

it('T9.6 leaves another account alone when it removes a key that is not its own', async () => {
  const account = newAccount();
  const { keyId, token } = await enrolled(account);
  const socket = (await connect(account, { bearer: token })).open!;
  expect((await api.call('remove', { bearer: Api.bearer(newAccount()), body: { keyId } })).status).toBe(200);
  await socket.settled();
  expect(socket.closed).toBeUndefined();
  expect((await api.call('list', { bearer: Api.bearer(account), method: 'GET' })).body.hosts.length).toBe(1);
});

it('T9.7 extends only the socket of the key that asks', async () => {
  const account = newAccount();
  const mine = await enrolled(account);
  const other = await enrolled(account);
  const person = (await connect(account, { bearer: Api.bearer(account) })).open!;
  const first = (await connect(account, { bearer: mine.token })).open!;
  const theirs = (await connect(account, { bearer: other.token })).open!;
  await tick(5 * 3_600_000);
  for (const target of [first, theirs, person]) {
    expect((await api.token(mine.host, mine.keyId, { extendEndpoint: target.endpoint })).status).toBe(200);
  }
  await tick(3_600_000 + 1_000);
  person.send('anything');
  expect(await theirs.closeCode()).toBe(4004);
  await first.settled();
  expect(first.closed).toBeUndefined();
  await person.settled();
  expect(person.closed).toBeUndefined();
  expect((await api.token(mine.host, mine.keyId, { extendEndpoint: 'x' })).status).toBe(400);
});

const EVERY_ENDPOINT = [['enroll', 'POST'], ['challenge', 'POST'], ['token', 'POST'], ['unenroll', 'POST'], ['remove', 'POST'], ['list', 'GET']] as const;

it('T9.8 answers 503 from every endpoint when a secret is missing', async () => {
  const account = newAccount();
  for (const missing of [{ signing: false }, { signing: true, internal: false }]) {
    await configure(missing);
    for (const [path, method] of EVERY_ENDPOINT) {
      const reply = await api.call(path, { method, bearer: Api.bearer(account), ...(method === 'POST' && { body: {} }) });
      expect(reply, path).toMatchObject({ status: 503, body: { code: 'notConfigured' } });
    }
  }
  expect(await status(connect(account, { bearer: Api.bearer(account) }))).toBe(503);
});

it('T9.9 refuses a signature over another purpose, another origin or another challenge', async () => {
  const { host, keyId } = await enrolled(newAccount());
  const challenge = await api.challenge(keyId);
  const attempts = [
    host.answer('unenroll', lab.url, challenge),
    host.answer('token', 'https://relay.example.test', challenge),
    { ...host.answer('token', lab.url, await api.challenge(keyId)), challenge },
    { challenge },
    newHost().answer('token', lab.url, challenge),
  ];
  for (const body of attempts) expect(await api.call('token', { body })).toMatchObject({ status: 401, body: { code: 'badSignature' } });
  // A challenge may be answered more than once.
  for (let count = 0; count < 2; count += 1) expect((await api.call('token', { body: host.answer('token', lab.url, challenge) })).status).toBe(200);
});

it('T9.10 limits by address, by key and by person, and says when to come back', async () => {
  const account = newAccount();
  const { host, keyId } = await enrolled(account);
  await configure({ limited: true });
  await tick(60_000);

  const ask = () => api.call('challenge', { address: '192.0.2.1', body: { keyId } });
  for (let count = 0; count < 5; count += 1) expect((await ask()).status).toBe(200);
  expect(await ask()).toMatchObject({ status: 429, retryAfter: '10' });
  expect((await api.call('challenge', { address: '192.0.2.2', body: { keyId } })).status).toBe(200);
  await tick(10_000);
  expect((await ask()).status).toBe(200);

  const body = host.answer('token', lab.url, await api.challenge(keyId));
  for (let count = 0; count < 30; count += 1) expect((await api.call('token', { body })).status).toBe(200);
  expect(await api.call('token', { body })).toMatchObject({ status: 429, retryAfter: '60' });

  const enroll = () => api.call('enroll', { bearer: Api.bearer(account), body: host.enrollBody() });
  for (let count = 0; count < 10; count += 1) expect((await enroll()).status).toBe(200);
  expect(await enroll()).toMatchObject({ status: 429, retryAfter: '60' });
  await tick(60_000);
  expect((await enroll()).status).toBe(200);
  expect((await api.call('token', { body: host.answer('token', lab.url, await api.challenge(keyId)) })).status).toBe(200);
});

it('T9.12 spends a key\'s limit only on a verified signature, and limits unenroll by address', async () => {
  const { host, keyId } = await enrolled(newAccount());
  await configure({ limited: true });
  await tick(60_000);
  const challenge = await api.challenge(keyId);
  // Anyone in the account can see the key id and get a challenge for it. Every call here has an address of its own.
  for (const path of ['token', 'unenroll'] as const) {
    const forged = newHost().answer(path, lab.url, challenge);
    for (let count = 0; count < 31; count += 1) expect(await api.call(path, { body: forged })).toMatchObject({ status: 401, body: { code: 'badSignature' } });
  }
  expect((await api.call('token', { body: host.answer('token', lab.url, challenge) })).status).toBe(200);

  const from = (path: string) => api.call(path, { address: '192.0.2.3', body: path === 'challenge' ? { keyId } : newHost().answer('unenroll', lab.url, challenge) });
  for (let count = 0; count < 5; count += 1) expect((await from('unenroll')).status).toBe(401);
  expect(await from('unenroll')).toMatchObject({ status: 429, retryAfter: '10' });
  // The same budget, not one of its own.
  expect((await from('challenge')).status).toBe(429);
});

it('T9.13 refuses a token from before the host was enrolled again with another static key', async () => {
  const account = newAccount();
  const { host, keyId, token } = await enrolled(account);
  await api.call('remove', { bearer: Api.bearer(account), body: { keyId } });
  await api.enroll(new TestHost(host.number, host.hostId, 9_999), account);
  const refused = await connect(account, { bearer: token });
  expect([refused.status, JSON.parse(refused.body!)]).toEqual([401, { code: 'notEnrolled' }]);
});

it('T9.13 keeps no socket with the old static key when the host is enrolled again during its connect', async () => {
  let reached = 0;
  const runSeed = async (seed: number) => {
    const host = newHost();
    const account = newAccount();
    const { keyId, hostId, signingPublicKey, noisePublicKey } = host;
    const again = new TestHost(host.number, hostId, 9_999);
    const result = await lab.json('/test/race', { method: 'POST', body: JSON.stringify({
      seed, keyId, accounts: [account],
      record: { hostId, signingPublicKey, noisePublicKey, name: '', enrolledByDevice: '', enrolledAt: 0 },
      before: [{ act: 'enroll', account, body: host.enrollBody() }],
      together: [{ act: 'connect', account }, { act: 'remove', account, body: { keyId } }, { act: 'enroll', account, body: again.enrollBody() }],
    }) });
    if (result.record?.noisePublicKey !== again.noisePublicKey) return;
    if (result.outcomes[0] === 'connect 101') reached += 1;
    expect(result.accounts[0].present, `seed ${seed}: ${JSON.stringify(result)}`).toEqual([]);
  };
  for (let first = 1; first <= 80; first += 10) await Promise.all(Array.from({ length: 10 }, (_, index) => runSeed(first + index)));
  expect(reached).toBeGreaterThan(2);
});

it('runs a service\'s own guard before anything else, and only where a person or a socket asks', async () => {
  const account = newAccount();
  await configure({ guarded: true });
  expect(await status(connect(account, { query: { v: '2' } }))).toBe(429);
  expect((await api.call('enroll', { body: {} })).status).toBe(429);
  expect((await api.call('challenge', { body: { keyId: 'ab'.repeat(16) } })).status).toBe(200);
});

it('removes every host of a deleted account, closes them, and touches no other account', async () => {
  const [account, other] = [newAccount(), newAccount()] as const;
  const mine = await Promise.all([enrolled(account), enrolled(account)]);
  const theirs = await enrolled(other);
  const sockets = await Promise.all(mine.map(async ({ token }) => (await connect(account, { bearer: token })).open!));
  await lab.json('/test/remove-account', { method: 'POST', body: JSON.stringify(account) });
  expect(await Promise.all(sockets.map(socket => socket.closeCode()))).toEqual([4003, 4003]);
  expect((await api.call('list', { bearer: Api.bearer(account), method: 'GET' })).body).toEqual({ hosts: [] });
  for (const { token } of mine) expect(await status(connect(account, { bearer: token }))).toBe(401);
  expect(await status(connect(other, { bearer: theirs.token }))).toBe(101);
});

/** Ten requests about one key at once. Each seed lets their calls to the objects through in one order. */
it.each([1, 41, 81])('leaves no host off its list and no removed host connected, whatever order the requests run in, 40 seeds from %i', async from => {
  const acts = ['enroll', 'enroll', 'remove', 'remove', 'unenroll', 'connect', 'connect', 'connect', 'token', 'list'] as const;
  const seen = { left: 0, gone: 0, connected: 0 };
  const runSeed = async (seed: number) => {
    const host = newHost();
    const [mine, theirs] = [newAccount(), newAccount()] as const;
    const { keyId } = host;
    const challenge = await api.challenge(keyId);
    let state = seed;
    const pick = (below: number) => {
      state = (Math.imul(state, 48_271) + 11) & 0x7fffffff;
      return (state >>> 7) % below;
    };
    const step = (act: (typeof acts)[number], account: Account) => ({
      act, account,
      ...(act === 'enroll' && { body: host.enrollBody() }),
      ...(act === 'remove' && { body: { keyId } }),
      ...((act === 'token' || act === 'unenroll') && { body: host.answer(act, 'https://relay.test', challenge) }),
    });
    const { hostId, signingPublicKey, noisePublicKey } = host;
    const input = {
      seed, keyId, accounts: [mine, theirs],
      record: { hostId, signingPublicKey, noisePublicKey, name: '', enrolledByDevice: '', enrolledAt: 0 },
      before: pick(2) ? [step('enroll', mine), step('connect', mine)] : [],
      together: Array.from({ length: 10 }, () => step(acts[pick(acts.length)]!, pick(5) ? mine : theirs)),
    };
    const result = await lab.json('/test/race', { method: 'POST', body: JSON.stringify(input) });
    const told = `seed ${seed}: ${JSON.stringify(result)}`;
    for (const account of result.accounts) {
      const owns = result.record?.orgId === account.orgId && result.record.userId === account.userId;
      if (owns) expect(account.entries, told).toContain(keyId);
      else expect(account.present, told).toEqual([]);
      seen.connected += owns ? account.present.length : 0;
    }
    seen[result.record ? 'left' : 'gone'] += 1;
    for (const outcome of result.outcomes) expect(outcome, told).toMatch(/ (101|200|401|404|409)$/);
  };
  for (let first = from; first < from + 40; first += 10) await Promise.all(Array.from({ length: 10 }, (_, index) => runSeed(first + index)));
  // The seeds reach both endings, and a connection that outlives the race.
  expect(Math.min(seen.left, seen.gone, seen.connected)).toBeGreaterThan(2);
});
