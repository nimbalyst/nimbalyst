/**
 * The worker the tests run, bundled into a local workerd by `lab.ts`.
 *
 * Its room is the real one with every way to stay awake taken from it: storage,
 * alarms, `waitUntil` and timers throw for as long as the worker lives, in every
 * test and not only in the one that is about them.
 */
import {
  RELAY_HOST_IP_LIMIT, RELAY_HOST_IP_WINDOW_MS, RELAY_HOST_KEY_LIMIT, RELAY_HOST_KEY_WINDOW_MS,
  RELAY_HOST_USER_LIMIT, RELAY_HOST_USER_WINDOW_MS, asVerifiedPersonalOrgId, relayRoomPath,
} from '@nimbalyst/collab-protocol';
import { mintToken, type RelaySigningKeys } from '../hostCredential';
import { storedHostDirectory, type RelayHostRecord } from '../hostDirectory';
import { RelayHostEnrollment } from '../hostEnrollment';
import { relayUserPrincipal, type RelayAccount, type RelayUserAuthenticator } from '../principals';
import { RelayRoom, type RelayRoomEnv } from '../relayRoom';
import { handleRelayRequest, removeAccountHosts, type RelayLimiter, type RelayService } from '../service';


const refuse = (what: string) => (): never => {
  throw new Error(`The room used ${what}`);
};
for (const timer of ['setTimeout', 'setInterval', 'setImmediate'] as const) {
  Object.defineProperty(globalThis, timer, { value: refuse(timer) });
}

/** One clock for the worker and its objects, moved only by a test. */
const clock = { now: 1_797_800_000_000 };

interface Env extends RelayRoomEnv {
  RELAY_ROOM: DurableObjectNamespace<TestRelayRoom>;
  RELAY_HOST_ENROLLMENT: DurableObjectNamespace<TestEnrollment>;
}

export class TestRelayRoom extends RelayRoom {
  #messages = 0;
  #promises = 0;
  #errors: string[] = [];

  constructor(ctx: DurableObjectState, env: RelayRoomEnv) {
    Object.defineProperty(ctx, 'storage', { get: refuse('storage') });
    Object.defineProperty(ctx, 'waitUntil', { value: refuse('waitUntil') });
    Object.defineProperty(ctx, 'blockConcurrencyWhile', { value: refuse('blockConcurrencyWhile') });
    super(ctx, env);
  }

  protected override now(): number {
    return clock.now;
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    this.#messages += 1;
    try {
      // A handler that returned a promise has awaited, or could.
      if ((super.webSocketMessage(socket, message) as unknown) !== undefined) this.#promises += 1;
    } catch (error) {
      this.#errors.push(String(error));
      throw error;
    }
  }

  /**
   * The room handles this many messages from one socket, and its answers are
   * dropped: a loaded machine takes seconds to carry thousands of them.
   */
  repeat(endpoint: string, count: number, message: string | ArrayBuffer): void {
    const [socket] = this.ctx.getWebSockets(`e:${endpoint}`);
    const silent = { deserializeAttachment: () => socket!.deserializeAttachment(), send() {} } as unknown as WebSocket;
    for (let index = 0; index < count; index += 1) super.webSocketMessage(silent, message);
  }

  /** Who the room would list to a newcomer. */
  present(): Array<{ keyId?: string; device: string }> {
    return this.ctx.getWebSockets().flatMap(socket => {
      const state = socket.deserializeAttachment() as { left?: true; peer: { keyId?: string; device: string } };
      return state.left ? [] : [{ keyId: state.peer.keyId, device: state.peer.device }];
    });
  }

  stats() {
    let storage = 'usable';
    try {
      void this.ctx.storage.sql;
    } catch {
      storage = 'throws';
    }
    return { messages: this.#messages, promises: this.#promises, errors: this.#errors, storage };
  }
}

export class TestEnrollment extends RelayHostEnrollment {
  /** What the object holds, read without the class's own code. */
  stored() {
    return { tables: this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%'").toArray().map(row => row.name), bytes: this.ctx.storage.sql.databaseSize };
  }
}

/** What a test can change about the service it talks to. */
const config = { signing: true, internal: true, limited: false, guarded: false };

/** Test-only secrets. */
const KEYS: RelaySigningKeys = {
  active: 'a',
  secrets: new Map([['a', 'relay-fixture-secret-test-only-0001'], ['b', 'relay-fixture-secret-test-only-0002']]),
};

/** `user:<org>:<id>` is a signed-in person, `team:...` someone signed in to a team. */
const users: RelayUserAuthenticator = {
  async authenticate(token) {
    const [kind, org, id] = token.split(':');
    if (kind === 'team') return { status: 'forbidden' };
    if (kind !== 'user' || !org || !id) return { status: 'unauthenticated' };
    return { status: 'user', principal: relayUserPrincipal(asVerifiedPersonalOrgId(org), id) };
  },
};

function windowLimiter(limit: number, windowMs: number): RelayLimiter {
  const used = new Map<string, { start: number; count: number }>();
  return {
    async limit({ key }) {
      let entry = used.get(key);
      if (!entry || clock.now - entry.start >= windowMs) used.set(key, (entry = { start: clock.now, count: 0 }));
      entry.count += 1;
      return { success: !config.limited || entry.count <= limit };
    },
  };
}
const limits = {
  perAddress: windowLimiter(RELAY_HOST_IP_LIMIT, RELAY_HOST_IP_WINDOW_MS),
  perKey: windowLimiter(RELAY_HOST_KEY_LIMIT, RELAY_HOST_KEY_WINDOW_MS),
  perUser: windowLimiter(RELAY_HOST_USER_LIMIT, RELAY_HOST_USER_WINDOW_MS),
};

/** Every call the service makes to an object, by name. */
const calls: string[] = [];

/** A namespace whose every call is recorded, and first waits for `turn`. */
function watched<T>(namespace: T, turn: () => Promise<void>): T {
  return {
    idFromName: (name: string) => name,
    get: (name: string) => new Proxy({}, {
      get: (_target, method: string) => async (...args: unknown[]) => {
        calls.push(`${name} ${method}`);
        await turn();
        const real = namespace as any;
        const stub = real.get(real.idFromName(name));
        return stub[method](...args);
      },
    }),
  } as unknown as T;
}

function serviceOf(env: Env, origin: string, turn: () => Promise<void> = async () => {}): RelayService {
  return {
    users,
    hosts: storedHostDirectory(watched(env.RELAY_HOST_ENROLLMENT, turn)),
    signingKeys: config.signing ? KEYS : null,
    rooms: watched(env.RELAY_ROOM, turn) as unknown as DurableObjectNamespace<RelayRoom>,
    internalSecret: config.internal ? env.WORKER_INTERNAL_SECRET : undefined,
    origin,
    limits,
    guard: async () => (config.guarded ? Response.json({ code: 'guarded' }, { status: 429 }) : null),
    now: () => clock.now,
  };
}

interface RaceStep {
  act: 'enroll' | 'remove' | 'unenroll' | 'connect' | 'token' | 'list';
  account: RelayAccount;
  body?: object;
}
interface RaceInput {
  seed: number;
  keyId: string;
  record: Omit<RelayHostRecord, 'orgId' | 'userId'>;
  before: RaceStep[];
  together: RaceStep[];
  accounts: RelayAccount[];
}

/**
 * Runs requests at once and lets their calls to objects through one at a time,
 * in an order the seed picks. A call goes only when every request still running
 * is waiting on one, so a seed gives one order whatever the machine is doing.
 */
async function race(input: RaceInput, env: Env): Promise<unknown> {
  let state = input.seed;
  const pick = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
  let running = 0;
  let controlled = false;
  const waiting: Array<() => void> = [];
  let wake = () => {};
  const turn = () => (controlled ? new Promise<void>(go => { waiting.push(go); wake(); }) : Promise.resolve());
  const service = serviceOf(env, 'https://relay.test', turn);

  const run = async (step: RaceStep): Promise<string> => {
    const { orgId, userId } = step.account;
    const signedIn = { Authorization: `Bearer user:${orgId}:${userId}` };
    const post = (path: string, headers: Record<string, string> = {}) =>
      new Request(`https://relay.test/auth/relay-host/${path}`, { method: 'POST', headers, body: JSON.stringify(step.body) });
    let request: Request;
    if (step.act === 'connect') {
      const { token } = await mintToken(KEYS, input.keyId, { ...input.record, ...step.account }, clock.now);
      const endpoint = crypto.randomUUID().replaceAll('-', '');
      request = new Request(`https://relay.test${relayRoomPath(orgId, userId)}?v=1&endpoint=${endpoint}`, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${token}` } });
    } else if (step.act === 'list') request = new Request('https://relay.test/auth/relay-host/list', { headers: signedIn });
    else request = post(step.act, step.act === 'enroll' || step.act === 'remove' ? signedIn : {});
    const response = (await handleRelayRequest(request, service))!;
    response.webSocket?.accept();
    return `${step.act} ${response.status}`;
  };

  for (const step of input.before) await run(step);
  controlled = true;
  running = input.together.length;
  const outcomes = input.together.map(step => run(step).finally(() => { running -= 1; wake(); }));
  while (running > 0) {
    if (waiting.length >= running) waiting.splice(pick(waiting.length), 1)[0]!();
    await new Promise<void>(resolve => { wake = resolve; });
  }
  controlled = false;

  const key = env.RELAY_HOST_ENROLLMENT.get(env.RELAY_HOST_ENROLLMENT.idFromName(`key:${input.keyId}`));
  const accounts = await Promise.all(input.accounts.map(async account => ({
    ...account,
    entries: (await env.RELAY_HOST_ENROLLMENT.get(env.RELAY_HOST_ENROLLMENT.idFromName(`account:${account.orgId}:${account.userId}`)).listKeys()).map(entry => entry.keyId),
    present: await env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(`user:${account.userId}:relay`)).present(),
  })));
  return { outcomes: await Promise.all(outcomes), record: await key.readHost(), accounts };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const roomNamed = () => env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(url.searchParams.get('room') ?? 'none'));
    if (url.pathname === '/test/stats') return Response.json(await roomNamed().stats());
    if (url.pathname === '/test/repeat') {
      const { endpoint, count, text = 'again', times = 1, bytes } = Object.fromEntries(url.searchParams);
      await roomNamed().repeat(endpoint!, Number(count), bytes ? new ArrayBuffer(Number(bytes)) : text.repeat(Number(times)));
      return Response.json({});
    }
    if (url.pathname === '/test/clock') {
      clock.now += Number(url.searchParams.get('by') ?? 0);
      return Response.json(clock);
    }
    if (url.pathname === '/test/config') return Response.json(Object.assign(config, await request.json()));
    if (url.pathname === '/test/calls') return Response.json(calls.splice(0));
    if (url.pathname === '/test/race') return Response.json(await race(await request.json(), env));
    if (url.pathname === '/test/remove-account') {
      await removeAccountHosts(await request.json(), serviceOf(env, url.origin));
      return Response.json({});
    }
    if (url.pathname === '/test/stored') {
      return Response.json(await env.RELAY_HOST_ENROLLMENT.get(env.RELAY_HOST_ENROLLMENT.idFromName(url.searchParams.get('name')!)).stored());
    }
    if (url.pathname.startsWith('/test/room/')) {
      return roomNamed().fetch(new Request(`https://room${url.pathname.slice('/test/room'.length)}${url.search}`, request));
    }
    return (await handleRelayRequest(request, serviceOf(env, url.origin))) ?? new Response('not the relay', { status: 404 });
  },
};
