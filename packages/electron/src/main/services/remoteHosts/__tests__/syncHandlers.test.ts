// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The channels of the sync part of the page: what each passes on, and what it takes from a window. */
const h = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const calls: Array<[string, ...unknown[]]> = [];
  const note = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); return `answer of ${name}`; };
  const state = { offered: true };
  const named = <T extends string>(...names: T[]) => Object.fromEntries(names.map((name) => [name, note(name)])) as Record<T, ReturnType<typeof note>>;
  return {
    handlers, calls, state,
    sync: { ...named('look', 'account', 'setSwitch', 'devices', 'removeDevice', 'createCode', 'cancelCode', 'answerJoin'), offered: () => state.offered, join: named('readCode', 'link', 'cancelLink', 'askToJoin', 'confirmJoin', 'cancelJoin') },
    connections: { add: async (input: unknown) => { calls.push(['add', input]); return { routeId: 'r' }; } },
  };
});
vi.mock('electron', () => ({ app: { isPackaged: true } }));
vi.mock('../../../utils/ipcRegistry', () => ({ safeHandle: (channel: string, handler: never) => { h.handlers.set(channel, handler); }, safeOn: () => {} }));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../service', () => ({ getHostSync: () => h.sync, getHostConnections: () => h.connections, getHostSetup: () => ({}), hostListProblem: () => null }));

import { registerRemoteHostHandlers } from '../registerRemoteHostHandlers';

registerRemoteHostHandlers(true);
const invoke = (channel: string, ...args: unknown[]) => h.handlers.get(`remote-hosts:${channel}`)!({ sender: { id: 1 } }, ...args);
beforeEach(() => { h.calls.length = 0; h.state.offered = true; });

describe('the sync channels', () => {
  it.each<[string, unknown[], [string, ...unknown[]]]>([
    ['sync', [], ['account']],
    ['sync', [{ look: true }], ['look']],
    ['set-sync', ['r', { on: true }], ['setSwitch', 'r', true, false]],
    ['set-sync', ['r', { on: false, confirmed: true }], ['setSwitch', 'r', false, true]],
    ['devices', ['r'], ['devices', 'r']],
    ['remove-device', ['r', { key: 'k', addedAt: 1 }], ['removeDevice', 'r', { key: 'k', addedAt: 1 }, false]],
    ['remove-device', ['r', { key: 'k', addedAt: 1, confirmed: true }], ['removeDevice', 'r', { key: 'k', addedAt: 1 }, true]],
    ['create-code', ['r'], ['createCode', 'r']],
    ['cancel-code', ['r'], ['cancelCode', 'r']],
    ['answer-join', ['r', { requestId: 'q', allow: false }], ['answerJoin', 'r', 'q', false]],
    ['read-code', ['c'], ['readCode', 'c']],
    ['link', ['c'], ['link', 'c']],
    ['cancel-link', [], ['cancelLink']],
    ['ask-to-join', ['k'], ['askToJoin', 'k']],
    ['confirm-join', [true], ['confirmJoin', true]],
    ['cancel-join', [], ['cancelJoin']],
  ])('%s %j', async (channel, args, call) => {
    expect(await invoke(channel, ...args)).toBe(`answer of ${call[0]}`);
    expect(h.calls).toEqual([call]);
  });

  it('take nothing for a yes but a yes, and refuse what is missing before anything is done', async () => {
    await invoke('confirm-join', 'yes');
    await invoke('set-sync', 'r', { on: false, confirmed: 'yes' });
    expect(h.calls).toEqual([['confirmJoin', false], ['setSwitch', 'r', false, false]]);
    h.calls.length = 0;
    for (const [channel, ...args] of [['set-sync', 'r', {}], ['set-sync', '', { on: true }], ['remove-device', 'r', { key: 'k' }], ['remove-device', 'r', { addedAt: 1 }], ['answer-join', 'r', { requestId: 'q' }], ['answer-join', 'r', { allow: true }], ['link'], ['ask-to-join']]) {
      await expect(invoke(channel as string, ...args), JSON.stringify([channel, ...args])).rejects.toThrow('is required');
    }
    expect(h.calls).toEqual([]);
  });

  it('a host is added with sync on only while it is offered, and is added all the same when it is not', async () => {
    const input = { sshAlias: 'devbox', remoteFolder: '/srv', throughSync: true };
    await invoke('add', input);
    h.state.offered = false;
    expect(await invoke('add', input)).toEqual({ ok: true, view: { routeId: 'r' } });
    h.state.offered = true;
    await invoke('add', { ...input, throughSync: 'on' });
    expect(h.calls.map(([, added]) => (added as { throughSync?: boolean }).throughSync)).toEqual([true, undefined, undefined]);
  });
});
