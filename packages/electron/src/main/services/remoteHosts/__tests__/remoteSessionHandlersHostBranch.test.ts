// @vitest-environment node
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The existing remote-session channels with the host branch at their top: a
 * `host:` key goes to the host service, and anything else reaches the
 * sandbox mirror with the same arguments as before.
 */

const { handlers, sandbox, host, load, electronApp } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  sandbox: {
    // Every call the mirror receives, in order, so a sandbox-only window's sequence can be compared whole.
    calls: [] as string[],
    watch: vi.fn(async (id: string, workspace: string, _listener: (snapshot: unknown) => void) => {
      sandbox.calls.push(`watch ${id} ${workspace}`);
      return () => { sandbox.unwatched += 1; sandbox.calls.push(`unsubscribe ${id}`); };
    }),
    queue: vi.fn(async () => ({ promptId: 'remote-1' })),
    cancel: vi.fn(async () => undefined),
    unwatched: 0,
  },
  // How many times the host service was asked for.
  load: { loads: 0 },
  electronApp: { isPackaged: false },
  host: {
    watch: vi.fn((_key: string, _watcher: string, listener: (snapshot: unknown) => void) => { host.listener = listener; return () => { host.unwatched += 1; }; }),
    submitPrompt: vi.fn(async (_key: string, input: { text: string }) => ({ ok: true, id: 'p-host', result: { promptId: 'p-host', status: 'queued', duplicate: false, text: input.text } })),
    stop: vi.fn(async () => ({ stopped: true, status: 'cancelled' })),
    listener: null as null | ((snapshot: unknown) => void),
    unwatched: 0,
  },
}));

vi.mock('electron', () => ({ app: electronApp }));
vi.mock('../../../utils/ipcRegistry', () => ({ safeHandle: (channel: string, handler: (...args: any[]) => any) => { handlers.set(channel, handler); } }));
vi.mock('../../ai/remoteSessions', () => ({ remoteSessions: sandbox }));
vi.mock('../../AgentWorkflowService', () => ({ getAgentWorkflowService: () => ({ listEntries: async () => [] }) }));
vi.mock('../../../utils/store', () => ({ getWorkspaceState: () => ({}), updateWorkspaceState: () => {} }));
vi.mock('../service', () => ({
  getHostConnections: () => { load.loads += 1; return host; },
}));

import { registerRemoteSessionHandlers } from '../../ai/ipc/registerRemoteSessionHandlers';
import { registerRemoteHostHandlers } from '../registerRemoteHostHandlers';
import { devSshProgram, setDevSshProgram } from '../devSshProgram';

class Sender extends EventEmitter {
  readonly id = 7;
  readonly sent: Array<[string, unknown]> = [];
  destroyed = false;
  isDestroyed() { return this.destroyed; }
  send(channel: string, payload: unknown) { this.sent.push([channel, payload]); }
}

const call = (channel: string, sender: Sender, ...args: unknown[]) => handlers.get(channel)!({ sender }, ...args);

beforeEach(() => {
  handlers.clear();
  vi.clearAllMocks();
  sandbox.unwatched = 0;
  sandbox.calls = [];
  host.unwatched = 0;
  load.loads = 0;
  registerRemoteSessionHandlers();
});

describe('remote-session channels with the host branch', () => {
  it('sends a sandbox session to the sandbox mirror exactly as before, and never to the host service', async () => {
    const sender = new Sender();
    await call('ai:watchRemoteSession', sender, 'sandbox-session', '/work', 'w-1');
    expect(sandbox.watch).toHaveBeenCalledWith('sandbox-session', '/work', expect.any(Function));
    await call('ai:queueRemotePrompt', sender, 'sandbox-session', '/work', 'hello', [], { model: 'm' });
    expect(sandbox.queue).toHaveBeenCalledWith('sandbox-session', '/work', 'hello', [], { model: 'm' });
    await call('ai:cancelRemoteSession', sender, 'sandbox-session', '/work');
    expect(sandbox.cancel).toHaveBeenCalledWith('sandbox-session', '/work');
    await call('ai:unwatchRemoteSession', sender, 'w-1');
    expect(sandbox.unwatched).toBe(1);
    expect(host.watch).not.toHaveBeenCalled();
    expect(host.submitPrompt).not.toHaveBeenCalled();
    expect(host.stop).not.toHaveBeenCalled();
  });

  it('sends a host session to the host service, with snapshots only to the watching window', async () => {
    const sender = new Sender();
    const key = 'host:host_abc:s-1';
    await expect(call('ai:watchRemoteSession', sender, key, '/ignored', 'w-2')).resolves.toEqual({ success: true });
    expect(host.watch).toHaveBeenCalledWith(key, '7:w-2', expect.any(Function));
    host.listener!({ session: { id: key } });
    expect(sender.sent).toEqual([['ai:remoteSessionSnapshot', { watchId: 'w-2', snapshot: { session: { id: key } } }]]);
    await expect(call('ai:queueRemotePrompt', sender, key, '/ignored', 'hello', [], { model: 'm', mode: 'agent', effortLevel: 'bogus' })).resolves.toMatchObject({ promptId: 'p-host', ok: true });
    expect(host.submitPrompt).toHaveBeenCalledWith(key, { text: 'hello', options: { model: 'm', mode: 'agent' } });
    await expect(call('ai:queueRemotePrompt', sender, key, '/ignored', 'with a file', [{ id: 'a' }])).rejects.toThrow(/Attachments/);
    await expect(call('ai:cancelRemoteSession', sender, key, '/ignored')).resolves.toEqual({ stopped: true, status: 'cancelled' });
    await call('ai:unwatchRemoteSession', sender, 'w-2');
    expect(host.unwatched).toBe(1);
    // The sandbox registry never saw it.
    expect(sandbox.watch).not.toHaveBeenCalled();
    expect(sandbox.queue).not.toHaveBeenCalled();
    expect(sandbox.cancel).not.toHaveBeenCalled();
    expect(sandbox.unwatched).toBe(0);
  });

  it('ends a host watch when its window is destroyed, once', async () => {
    const sender = new Sender();
    await call('ai:watchRemoteSession', sender, 'host:host_abc:s-2', '/ignored', 'w-3');
    sender.destroyed = true;
    sender.emit('destroyed');
    expect(host.unwatched).toBe(1);
    await call('ai:unwatchRemoteSession', sender, 'w-3');
    expect(host.unwatched).toBe(1);
  });

  it('gives a sandbox-only window exactly the mirror calls it had before, and never asks for the host service', async () => {
    const sender = new Sender();
    await call('ai:watchRemoteSession', sender, 'sandbox-a', '/work', 'w-1');
    // The same id again replaces the first watch; another id is separate.
    await call('ai:watchRemoteSession', sender, 'sandbox-b', '/work', 'w-1');
    await call('ai:watchRemoteSession', sender, 'sandbox-c', '/work', 'w-2');
    await call('ai:unwatchRemoteSession', sender, 'w-1');
    await call('ai:unwatchRemoteSession', sender, 'w-unknown');
    sender.destroyed = true;
    sender.emit('destroyed');
    // The sequence the baseline handlers (8facb612c) produce for this script.
    expect(sandbox.calls).toEqual(['watch sandbox-a /work', 'unsubscribe sandbox-a', 'watch sandbox-b /work', 'watch sandbox-c /work', 'unsubscribe sandbox-b', 'unsubscribe sandbox-c']);
    expect(load.loads).toBe(0);
    expect(host.watch).not.toHaveBeenCalled();
  });

  it('leaves nothing subscribed under a watch id reused from a host session for a sandbox session, and the reverse', async () => {
    // Host first, then the sandbox under the same id, then unwatch.
    const one = new Sender();
    await call('ai:watchRemoteSession', one, 'host:host_abc:s-1', '/ignored', 'w-1');
    await call('ai:watchRemoteSession', one, 'sandbox-session', '/work', 'w-1');
    expect(host.unwatched).toBe(1);
    await call('ai:unwatchRemoteSession', one, 'w-1');
    expect(sandbox.unwatched).toBe(1);
    expect(host.unwatched).toBe(1);
    // Sandbox first, then a host session under the same id, then unwatch.
    const two = new Sender();
    (two as { id: number }).id = 8;
    await call('ai:watchRemoteSession', two, 'sandbox-session', '/work', 'w-2');
    await call('ai:watchRemoteSession', two, 'host:host_abc:s-2', '/ignored', 'w-2');
    expect(sandbox.unwatched).toBe(2);
    await call('ai:unwatchRemoteSession', two, 'w-2');
    expect(host.unwatched).toBe(2);
    // Nothing left to end: destroying the windows ends nothing more.
    one.destroyed = true; one.emit('destroyed');
    two.destroyed = true; two.emit('destroyed');
    expect(sandbox.unwatched).toBe(2);
    expect(host.unwatched).toBe(2);
  });

  it('starts no host watch for a window already closed, and sends nothing after the unwatch', async () => {
    // Nothing in a host watch is awaited, so it is registered before its handler returns.
    const closed = new Sender();
    closed.destroyed = true;
    await expect(call('ai:watchRemoteSession', closed, 'host:host_abc:s-3', '/ignored', 'w-3')).resolves.toEqual({ success: true });
    expect(host.watch).not.toHaveBeenCalled();
    expect(closed.listenerCount('destroyed')).toBe(0);
    const sender = new Sender();
    const watching = call('ai:watchRemoteSession', sender, 'host:host_abc:s-4', '/ignored', 'w-4');
    // Registered synchronously: an unwatch sent right behind it, before the handler's promise settles, finds it.
    expect(host.watch).toHaveBeenCalledTimes(1);
    await call('ai:unwatchRemoteSession', sender, 'w-4');
    await watching;
    expect(host.unwatched).toBe(1);
    expect(sender.listenerCount('destroyed')).toBe(0);
    host.listener!({ session: { id: 'host:host_abc:s-4' } });
    expect(sender.sent).toEqual([]);
  });

  it('offers the in-memory ssh stand-in only in a development build, and never in a packaged one', async () => {
    const program = process.execPath;
    // Packaged: the channel does not exist, the setter refuses, and the getter answers null.
    electronApp.isPackaged = true;
    registerRemoteHostHandlers(true);
    expect(handlers.has('remote-hosts:dev-set-ssh-program')).toBe(false);
    expect(handlers.has('remote-hosts:add')).toBe(true);
    expect(() => setDevSshProgram(program, true)).toThrow(/development build/);
    // Development: settable through the channel, held in memory, cleared with null.
    electronApp.isPackaged = false;
    registerRemoteHostHandlers(false);
    const sender = new Sender();
    await expect(call('remote-hosts:dev-set-ssh-program', sender, 'relative/ssh')).rejects.toThrow(/absolute path/);
    await expect(call('remote-hosts:dev-set-ssh-program', sender, program)).resolves.toEqual({ ok: true });
    expect(devSshProgram(false)).toBe(program);
    // A packaged app never sees a value, even one set earlier in this process.
    expect(devSshProgram(true)).toBeNull();
    await call('remote-hosts:dev-set-ssh-program', sender, null);
    expect(devSshProgram(false)).toBeNull();
    // The host record and the add channel have no ssh path: one passed in is not stored or passed on.
    const add = vi.fn(async (input: unknown) => input);
    (host as unknown as { add: typeof add }).add = add;
    await call('remote-hosts:add', sender, { sshAlias: 'lab', remoteFolder: '/work', sshPath: '/tmp/evil' });
    expect(add).toHaveBeenCalledWith({ sshAlias: 'lab', remoteFolder: '/work' });
  });
});
