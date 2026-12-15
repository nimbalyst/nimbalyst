// @vitest-environment node
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_LOGIN_KILL_GRACE_MS,
  AGY_LOGIN_STATUS_REUSE_MS,
  AGY_LOGIN_WAIT_MS,
  AgyAccount,
  buildAgyLoginEnv,
} from '../agyAccount';

class FakeChild extends EventEmitter {
  signals: string[] = [];
  constructor(private readonly diesOn: string[] = ['SIGTERM', 'SIGKILL']) {
    super();
  }
  kill(signal: string) {
    this.signals.push(signal);
    if (this.diesOn.includes(signal)) queueMicrotask(() => this.emit('exit', null, signal));
    return true;
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function makeAccount(opts: { children?: FakeChild[]; statuses?: Array<ReturnType<typeof deferred<any>>> } = {}) {
  const children = opts.children ?? [];
  const spawned: FakeChild[] = [];
  const statusCalls: number[] = [];
  const statuses = opts.statuses ?? [];
  const account = new AgyAccount({
    cliPath: () => '/bin/agy',
    spawnLogin: () => {
      const child = children.shift() ?? new FakeChild();
      spawned.push(child);
      return child as any;
    },
    killChild: (child, signal) => (child as unknown as FakeChild).kill(signal),
    readLoginStatus: () => {
      statusCalls.push(Date.now());
      const next = statuses.shift();
      return next ? next.promise : Promise.resolve({ signedIn: false });
    },
  });
  return { account, spawned, statusCalls };
}

describe('agy login lifecycle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('kills the child on timeout and allows a clean retry', async () => {
    const { account, spawned } = makeAccount();
    const first = account.login();
    await vi.advanceTimersByTimeAsync(AGY_LOGIN_WAIT_MS);
    await expect(first).resolves.toMatchObject({ success: false });
    expect(spawned[0].signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned[0].listenerCount('exit')).toBe(0);
    expect(spawned[0].listenerCount('error')).toBe(0);
    expect(account.isLoginActive()).toBe(false);

    const second = account.login();
    expect(spawned).toHaveLength(2);
    spawned[1].emit('exit', 0, null);
    await expect(second).resolves.toEqual({ success: true });
  });

  it('escalates to SIGKILL when SIGTERM is ignored, and holds the guard until then', async () => {
    const stubborn = new FakeChild(['SIGKILL']);
    const { account, spawned } = makeAccount({ children: [stubborn] });
    const first = account.login();
    await vi.advanceTimersByTimeAsync(AGY_LOGIN_WAIT_MS);
    await first;
    expect(account.isLoginActive()).toBe(true);
    // A retry while the old child is still dying waits instead of spawning a second one.
    const retry = account.login();
    expect(spawned).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(AGY_LOGIN_KILL_GRACE_MS);
    expect(stubborn.signals).toEqual(['SIGTERM', 'SIGKILL']);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(2);
    spawned[1].emit('exit', 0, null);
    await expect(retry).resolves.toEqual({ success: true });
  });

  it('removes listeners on exit and on error', async () => {
    const { account, spawned } = makeAccount();
    const a = account.login();
    spawned[0].emit('exit', 1, null);
    await expect(a).resolves.toMatchObject({ success: false });
    expect(spawned[0].listenerCount('exit') + spawned[0].listenerCount('error')).toBe(0);

    const b = account.login();
    spawned[1].emit('error', new Error('ENOENT'));
    await expect(b).resolves.toEqual({ success: false, error: 'ENOENT' });
    expect(spawned[1].listenerCount('exit') + spawned[1].listenerCount('error')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('kills a running login on stop (app quit)', async () => {
    const { account, spawned } = makeAccount();
    const a = account.login();
    account.stop();
    await expect(a).resolves.toMatchObject({ success: false });
    expect(spawned[0].signals).toEqual(['SIGTERM']);
  });
});

describe('agy login env', () => {
  it('scrubs provider API keys after the final merge', () => {
    const env = buildAgyLoginEnv({ GEMINI_API_KEY: 'synthetic', OPENAI_API_KEY: 'synthetic', HOME: '/h' }, '/enhanced/bin');
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env).toMatchObject({ HOME: '/h', PATH: '/enhanced/bin' });
  });
});

describe('agy login status sharing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs one probe for overlapping checks and reuses a fresh result', async () => {
    const probe = deferred<any>();
    const { account, statusCalls } = makeAccount({ statuses: [probe] });
    const a = account.loginStatus();
    const b = account.loginStatus();
    probe.resolve({ signedIn: true, email: 'me@example.com' });
    await expect(a).resolves.toMatchObject({ signedIn: true });
    await expect(b).resolves.toMatchObject({ signedIn: true });
    await account.loginStatus();
    expect(statusCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(AGY_LOGIN_STATUS_REUSE_MS);
    await account.loginStatus();
    expect(statusCalls).toHaveLength(2);
  });

  it('a completed sign-in forces a fresh read, even over an in-flight probe', async () => {
    const stale = deferred<any>();
    const fresh = deferred<any>();
    const { account, spawned, statusCalls } = makeAccount({ statuses: [stale, fresh] });
    const before = account.loginStatus();
    const login = account.login();
    spawned[0].emit('exit', 0, null);
    await login;
    const after = account.loginStatus();
    // One probe at a time: the fresh probe waits for the stale one.
    expect(statusCalls).toHaveLength(1);
    stale.resolve({ signedIn: false });
    await expect(before).resolves.toMatchObject({ signedIn: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls).toHaveLength(2);
    fresh.resolve({ signedIn: true, email: 'me@example.com' });
    await expect(after).resolves.toMatchObject({ signedIn: true });
  });
});
