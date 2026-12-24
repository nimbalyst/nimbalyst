// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createMemoryPipePair, HostRouteError, type HostPipe, type HostRouteFailureCode } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createFakeClock } from '../../../../../../runtime/src/sync/hostSession/relay/__tests__/fakeClock';
import { createHostRoutes, SSH_HEAD_START_MS, SSH_RETRY_MIN_MS, SYNC_RETRY_MS, type SyncRoute } from '../hostRoutes';

/** The choice between the two ways, with each way in the test's hands. */
function lab(ways: { ssh?: boolean; sync?: boolean } = {}) {
  const clock = createFakeClock();
  const make = () => {
    const asked: Array<{ open(): HostPipe; host(): HostPipe; fail(code: HostRouteFailureCode, transient?: boolean): void; signal?: AbortSignal }> = [];
    const connect = (signal?: AbortSignal) => new Promise<HostPipe>((resolve, reject) => {
      const pair = createMemoryPipePair();
      asked.push({
        signal,
        open() { resolve(pair.client); return pair.client; },
        host: () => pair.host,
        fail: (code, transient = true) => reject(new HostRouteError({ code, message: `the relay says ${code}`, action: 'a', transient })),
      });
    });
    return { asked, connect };
  };
  const ssh = make();
  const sync = make();
  const syncRoute: SyncRoute = { connect: sync.connect, setActive: vi.fn(), close: vi.fn(), present: () => true, idle: vi.fn() };
  const state = { sync: ways.sync !== false };
  const wake = vi.fn();
  const onChange = vi.fn();
  const routes = createHostRoutes({
    label: 'devbox', ssh: ways.ssh === false ? null : ssh.connect, sync: () => (state.sync ? syncRoute : null),
    noWay: () => new HostRouteError({ code: 'hostRefused', message: 'none', action: '', transient: false }),
    wake, onChange, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {},
  });
  return { clock, ssh: ssh.asked, sync: sync.asked, syncRoute, state, wake, onChange, routes };
}

describe('the ways to a host', () => {
  it('with ssh alone is ssh: the same failure, no timer, and nobody told of ways', async () => {
    const l = lab({ sync: false });
    const connected = l.routes.connect();
    expect(l.clock.pending).toBe(0);
    l.ssh[0].fail('authRefused', false);
    await expect(connected).rejects.toMatchObject({ failure: { code: 'authRefused' } });
    const again = l.routes.connect();
    const pipe = l.ssh[1].open();
    // The very pipe, not one around it.
    expect(await again).toBe(pipe);
    expect(l.clock.pending).toBe(0);
    expect(l.onChange).not.toHaveBeenCalled();
  });

  it('gives ssh a head start, and takes whichever answers after it; a late ssh takes over once nothing is out', async () => {
    const l = lab();
    const connected = l.routes.connect();
    await l.clock.run(SSH_HEAD_START_MS - 1);
    expect(l.sync).toHaveLength(0);
    await l.clock.run(1);
    l.sync[0].open();
    const pipe = await connected;
    expect(l.routes.ways()).toMatchObject({ inUse: 'sync', ssh: { state: 'trying' } });
    pipe.send({ type: 'listSessions', reqId: '1' } as never);
    const ssh = l.ssh[0].open();
    await l.clock.run(1_000);
    // A request is out: not now.
    expect(pipe.closed).toBe(false);
    const closed = vi.fn();
    pipe.onClose(closed);
    pipe.onFrame(() => {});
    l.sync[0].host().send({ type: 'reply', reqId: '1', ok: true, result: {} } as never);
    await l.clock.run(1_000);
    expect(pipe.closed).toBe(true);
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ failure: expect.objectContaining({ transient: true }) }));
    expect(await l.routes.connect()).toBe(ssh);
    expect(l.routes.ways()).toMatchObject({ inUse: 'ssh', sync: { state: 'idle' } });
    expect(l.syncRoute.idle).toHaveBeenCalled();
  });

  it('ssh that answers after the head start and before sync is used, and a sync that still arrives is closed', async () => {
    const l = lab();
    const connected = l.routes.connect();
    await l.clock.run(SSH_HEAD_START_MS);
    expect(l.sync).toHaveLength(1);
    const ssh = l.ssh[0].open();
    expect(await connected).toBe(ssh);
    expect(l.sync[0].signal?.aborted).toBe(true);
    const late = l.sync[0].open();
    await l.clock.settle();
    expect([late.closed, ssh.closed]).toEqual([true, false]);
    expect(l.routes.ways()).toMatchObject({ inUse: 'ssh', sync: { state: 'idle' } });
  });

  it('a refused login is not tried again by itself while sync is used, and is when a person asks', async () => {
    const l = lab();
    const connected = l.routes.connect();
    l.ssh[0].fail('authRefused', false);
    await l.clock.settle();
    l.sync[0].open();
    await connected;
    expect(l.routes.ways().ssh).toMatchObject({ state: 'failed', waitsForPerson: true, failure: { code: 'authRefused' } });
    await l.clock.run(3 * 60 * 60_000);
    l.routes.nudge();
    expect(l.ssh).toHaveLength(1);
    l.routes.retry();
    expect(l.ssh).toHaveLength(2);
  });

  it('a failure that passes is tried again after a minute, then less and less often', async () => {
    const l = lab();
    const connected = l.routes.connect();
    l.ssh[0].fail('cannotConnect');
    await l.clock.settle();
    l.sync[0].open();
    await connected;
    const at: number[] = [];
    const from = l.clock.now();
    for (let i = 1; i <= 6; i += 1) {
      // An hour is longer than any wait between two attempts.
      const limit = l.clock.now() + 60 * 60_000;
      while (l.ssh.length === i && l.clock.now() < limit) await l.clock.run(1_000);
      expect(l.ssh).toHaveLength(i + 1);
      at.push(Math.round((l.clock.now() - from) / 60_000));
      l.ssh[i].fail('cannotConnect');
      await l.clock.settle();
    }
    expect(SSH_RETRY_MIN_MS).toBe(60_000);
    expect(at).toEqual([1, 3, 7, 15, 25, 35]);
  });

  it('when neither answers says what ssh said, and never a sentence of the transport\'s', async () => {
    const l = lab();
    const connected = l.routes.connect();
    const failure = connected.catch((error: unknown) => error);
    l.ssh[0].fail('cannotConnect');
    await l.clock.settle();
    l.sync[0].fail('hostOffline');
    expect(await failure).toMatchObject({ failure: { code: 'cannotConnect' } });
    expect(l.routes.ways().sync).toMatchObject({ state: 'failed', failure: { code: 'hostOffline', message: 'devbox is not connected to Nimbalyst sync.' } });
    expect(JSON.stringify(l.routes.ways().sync)).not.toContain('relay');
  });

  it('that ssh cannot log in to and sync does not reach now is tried through sync again by itself', async () => {
    const l = lab();
    const failure = l.routes.connect().catch((error: unknown) => error);
    l.ssh[0].fail('authRefused', false);
    await l.clock.settle();
    l.sync[0].fail('hostOffline');
    // The client stops for this one.
    expect(await failure).toMatchObject({ failure: { code: 'authRefused', transient: false } });
    await l.clock.run(SYNC_RETRY_MS);
    expect(l.wake).toHaveBeenCalledTimes(1);
    void l.routes.connect().catch(() => {});
    await l.clock.settle();
    expect(l.ssh).toHaveLength(1);
    expect(l.sync).toHaveLength(2);
  });

  it('on a machine where no host runs is not looked for through sync', async () => {
    const l = lab();
    const failure = l.routes.connect().catch((error: unknown) => error);
    l.ssh[0].fail('hostNotRunning');
    expect(await failure).toMatchObject({ failure: { code: 'hostNotRunning' } });
    expect(l.sync).toHaveLength(0);
  });

  it('that is given up while both are out closes whatever still arrives', async () => {
    const l = lab();
    const abort = new AbortController();
    const failure = l.routes.connect(abort.signal).catch((error: unknown) => error);
    await l.clock.run(SSH_HEAD_START_MS);
    abort.abort();
    expect(l.ssh[0].signal?.aborted).toBe(true);
    expect(l.sync[0].signal?.aborted).toBe(true);
    const pipes = [l.ssh[0].open(), l.sync[0].open()];
    expect(await failure).toBeInstanceOf(Error);
    await l.clock.settle();
    expect(pipes.map((pipe) => pipe.closed)).toEqual([true, true]);
  });

  it('through sync that may not be used any more ends, and a host with no ssh says why there is no way', async () => {
    const l = lab({ ssh: false });
    const connected = l.routes.connect();
    l.sync[0].open();
    const pipe = await connected;
    expect(l.routes.ways()).toEqual({ inUse: 'sync', ssh: null, sync: { state: 'inUse' } });
    l.state.sync = false;
    l.routes.syncChanged();
    expect(pipe.closed).toBe(true);
    await expect(l.routes.connect()).rejects.toMatchObject({ failure: { code: 'hostRefused', message: 'none' } });
  });
});
