// @vitest-environment node
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  electronApp: { isPackaged: false, userData: '', getPath: (_name: string) => electronApp.userData },
  host: {
    watch: vi.fn((_key: string, _watcher: string, listener: (snapshot: unknown) => void, onClosed?: () => void) => { host.listener = listener; host.onClosed = onClosed ?? null; return () => { host.unwatched += 1; }; }),
    submitPrompt: vi.fn(async (_key: string, input: { text: string }) => ({ ok: true, id: 'p-host', result: { promptId: 'p-host', status: 'queued', duplicate: false, text: input.text } })),
    stop: vi.fn(async () => ({ stopped: true, status: 'cancelled' })),
    /** Session lists on screen, as the service is told: `watcher:route`. */
    lists: new Set<string>(),
    showList: vi.fn((routeId: string, watcher: string) => { host.lists.add(`${watcher}:${routeId}`); }),
    hideList: vi.fn((routeId: string | null, watcher: string) => { for (const key of [...host.lists]) if (key.startsWith(`${watcher}:`) && (routeId === null || key === `${watcher}:${routeId}`)) host.lists.delete(key); }),
    list: vi.fn(() => []),
    listener: null as null | ((snapshot: unknown) => void),
    /** What main calls when it ends the watch itself (route removal). */
    onClosed: null as null | (() => void),
    unwatched: 0,
  },
}));

const hostSetup = vi.hoisted(() => ({
  act: vi.fn((routeId: string, action: string, input: unknown) => ({ ok: true, state: { routeId, action, input } })),
  state: vi.fn((routeId: string) => ({ routeId, run: null })),
  onRetry: vi.fn(),
  lookByItself: vi.fn(() => true),
  uninstallFirst: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock('electron', () => ({ app: electronApp }));
vi.mock('../../../utils/ipcRegistry', () => ({ safeHandle: (channel: string, handler: (...args: any[]) => any) => { handlers.set(channel, handler); } }));
vi.mock('../../ai/remoteSessions', () => ({ remoteSessions: sandbox }));
vi.mock('../../AgentWorkflowService', () => ({ getAgentWorkflowService: () => ({ listEntries: async () => [] }) }));
vi.mock('../../../utils/store', () => ({ getWorkspaceState: () => ({}), updateWorkspaceState: () => {} }));
vi.mock('../service', () => ({
  getHostConnections: () => { load.loads += 1; return host; },
  getHostSetup: () => hostSetup,
}));

import { registerRemoteSessionHandlers } from '../../ai/ipc/registerRemoteSessionHandlers';
import { registerRemoteHostHandlers } from '../registerRemoteHostHandlers';
import { devSetupPackage, devSshProgram, setDevSetupPackage, setDevSshProgram } from '../devSshProgram';
import { HostConnectionsError } from '../HostConnections';
import { HostConnectionLostError, HostStoreWriteError } from '@nimbalyst/runtime/sync/hostSession/hostClient';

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
    const key = 'host:rh_abc:s-1';
    await expect(call('ai:watchRemoteSession', sender, key, '/ignored', 'w-2')).resolves.toEqual({ success: true });
    expect(host.watch).toHaveBeenCalledWith(key, '7:w-2', expect.any(Function), expect.any(Function));
    host.listener!({ session: { id: key } });
    expect(sender.sent).toEqual([['ai:remoteSessionSnapshot', { watchId: 'w-2', snapshot: { session: { id: key } } }]]);
    await expect(call('ai:queueRemotePrompt', sender, key, '/ignored', 'hello', [], { model: 'm', mode: 'agent', effortLevel: 'bogus' })).resolves.toMatchObject({ promptId: 'p-host', ok: true });
    expect(host.submitPrompt).toHaveBeenCalledWith(key, { text: 'hello', options: { model: 'm', mode: 'agent' } });
    // Refusals before anything is saved are outcomes the view reads, not throws.
    await expect(call('ai:queueRemotePrompt', sender, key, '/ignored', 'with a file', [{ id: 'a' }], { promptId: 'p-file' })).resolves.toMatchObject({ ok: false, id: 'p-file', state: 'notSaved', message: expect.stringMatching(/Attachments/) });
    await expect(call('ai:queueRemotePrompt', sender, key, '/ignored', '   ', [])).resolves.toMatchObject({ ok: false, state: 'notSaved' });
    // The view's prompt id reaches the service.
    await call('ai:queueRemotePrompt', sender, key, '/ignored', 'named', [], { promptId: 'p-named' });
    expect(host.submitPrompt).toHaveBeenLastCalledWith(key, { text: 'named', promptId: 'p-named' });
    await expect(call('ai:cancelRemoteSession', sender, key, '/ignored')).resolves.toEqual({ stopped: true, status: 'cancelled' });
    await call('ai:unwatchRemoteSession', sender, 'w-2');
    expect(host.unwatched).toBe(1);
    // The sandbox registry never saw it.
    expect(sandbox.watch).not.toHaveBeenCalled();
    expect(sandbox.queue).not.toHaveBeenCalled();
    expect(sandbox.cancel).not.toHaveBeenCalled();
    expect(sandbox.unwatched).toBe(0);
  });

  it('a watch main ended itself (its route removed) is gone: its last publication reaches the window, and nothing is left registered', async () => {
    const sender = new Sender();
    await call('ai:watchRemoteSession', sender, 'host:rh_abc:s-4', '/ignored', 'w-5');
    expect(sender.listenerCount('destroyed')).toBe(1);
    host.listener!({ session: { id: 'host:rh_abc:s-4' }, host: { removed: true } });
    host.onClosed!();
    expect(sender.sent).toHaveLength(1);
    expect(sender.listenerCount('destroyed')).toBe(0);
    // The window lets go later, or closes: nothing is called again, and nothing more is sent.
    const before = host.unwatched;
    await call('ai:unwatchRemoteSession', sender, 'w-5');
    sender.destroyed = true;
    sender.emit('destroyed');
    host.listener!({ session: { id: 'host:rh_abc:s-4' } });
    expect(host.unwatched).toBe(before);
    expect(sender.sent).toHaveLength(1);
  });

  it('ends a host watch when its window is destroyed, once', async () => {
    const sender = new Sender();
    await call('ai:watchRemoteSession', sender, 'host:rh_abc:s-2', '/ignored', 'w-3');
    sender.destroyed = true;
    sender.emit('destroyed');
    expect(host.unwatched).toBe(1);
    await call('ai:unwatchRemoteSession', sender, 'w-3');
    expect(host.unwatched).toBe(1);
  });

  it('a session list on screen is kept fresh until its window hides it, starts its page again, or goes', async () => {
    registerRemoteHostHandlers();
    const sender = new Sender();
    await call('remote-hosts:show-list', sender, 'rh_1', 'rh_1', true);
    await call('remote-hosts:show-list', sender, 'rh_2', 'rh_2', true);
    expect([...host.lists]).toEqual(['7:rh_1', '7:rh_2']);
    expect(sender.listenerCount('destroyed')).toBe(1);
    await call('remote-hosts:show-list', sender, 'rh_1', 'rh_1', false);
    expect([...host.lists]).toEqual(['7:rh_2']);
    // A reloaded page asks for the host list first, and shows nothing yet.
    await call('remote-hosts:list', sender);
    expect([...host.lists]).toEqual([]);
    await call('remote-hosts:show-list', sender, 'rh_1', 'rh_1', true);
    expect(sender.listenerCount('destroyed')).toBe(1);
    sender.destroyed = true;
    sender.emit('destroyed');
    expect([...host.lists]).toEqual([]);
    // A window already gone shows nothing.
    await call('remote-hosts:show-list', sender, 'rh_1', 'rh_1', true);
    expect([...host.lists]).toEqual([]);
    await expect(call('remote-hosts:show-list', sender, '', 'rh_1', true)).rejects.toThrow(/routeId is required/);
    await expect(call('remote-hosts:show-list', sender, 'rh_1', undefined, true)).rejects.toThrow(/folderId is required/);
  });

  it.each([
    ['its page crashed', (sender: Sender) => sender.emit('render-process-gone', {}, { reason: 'crashed' })],
    ['its window went to another page', (sender: Sender) => sender.emit('did-navigate', {}, 'file:///crash.html')],
  ])('a session list on screen is no longer kept fresh once %s, and is again when the next page shows one', async (_name, leave) => {
    registerRemoteHostHandlers();
    const sender = new Sender();
    await call('remote-hosts:show-list', sender, 'rh_1', 'rh_1', true);
    leave(sender);
    expect([...host.lists]).toEqual([]);
    await call('remote-hosts:show-list', sender, 'rh_2', 'rh_2', true);
    expect([...host.lists]).toEqual(['7:rh_2']);
    leave(sender);
    expect([...host.lists]).toEqual([]);
    for (const event of ['destroyed', 'render-process-gone', 'did-navigate']) expect(sender.listenerCount(event)).toBe(1);
    sender.destroyed = true;
    sender.emit('destroyed');
    for (const event of ['destroyed', 'render-process-gone', 'did-navigate']) expect(sender.listenerCount(event)).toBe(0);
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
    await call('ai:watchRemoteSession', one, 'host:rh_abc:s-1', '/ignored', 'w-1');
    await call('ai:watchRemoteSession', one, 'sandbox-session', '/work', 'w-1');
    expect(host.unwatched).toBe(1);
    await call('ai:unwatchRemoteSession', one, 'w-1');
    expect(sandbox.unwatched).toBe(1);
    expect(host.unwatched).toBe(1);
    // Sandbox first, then a host session under the same id, then unwatch.
    const two = new Sender();
    (two as { id: number }).id = 8;
    await call('ai:watchRemoteSession', two, 'sandbox-session', '/work', 'w-2');
    await call('ai:watchRemoteSession', two, 'host:rh_abc:s-2', '/ignored', 'w-2');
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
    await expect(call('ai:watchRemoteSession', closed, 'host:rh_abc:s-3', '/ignored', 'w-3')).resolves.toEqual({ success: true });
    expect(host.watch).not.toHaveBeenCalled();
    expect(closed.listenerCount('destroyed')).toBe(0);
    const sender = new Sender();
    const watching = call('ai:watchRemoteSession', sender, 'host:rh_abc:s-4', '/ignored', 'w-4');
    // Registered synchronously: an unwatch sent right behind it, before the handler's promise settles, finds it.
    expect(host.watch).toHaveBeenCalledTimes(1);
    await call('ai:unwatchRemoteSession', sender, 'w-4');
    await watching;
    expect(host.unwatched).toBe(1);
    expect(sender.listenerCount('destroyed')).toBe(0);
    host.listener!({ session: { id: 'host:rh_abc:s-4' } });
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

  it('takes another package for setup only in a development build, and never in a packaged one', async () => {
    const tarball = '~/nimbalyst-agent-host-0.1.0.tgz';
    registerRemoteHostHandlers(true);
    expect(handlers.has('remote-hosts:dev-set-setup-package')).toBe(false);
    expect(handlers.has('remote-hosts:setup')).toBe(true);
    expect(() => setDevSetupPackage(tarball, true)).toThrow(/development build/);
    registerRemoteHostHandlers(false);
    const sender = new Sender();
    await expect(call('remote-hosts:dev-set-setup-package', sender, 'a\nb')).rejects.toThrow(/package spec/);
    await expect(call('remote-hosts:dev-set-setup-package', sender, tarball)).resolves.toEqual({ ok: true });
    expect(devSetupPackage(false)).toBe(tarball);
    expect(devSetupPackage(true)).toBeNull();
    await call('remote-hosts:dev-set-setup-package', sender, null);
    expect(devSetupPackage(false)).toBeNull();
  });

  it('removes without uninstalling unless it is asked to, and keeps the host when an uninstall it was asked for did not work', async () => {
    registerRemoteHostHandlers(true);
    const sender = new Sender();
    const order: string[] = [];
    const remove = vi.fn(async () => { order.push('remove'); return { removed: true }; });
    (host as unknown as { remove: unknown }).remove = remove;
    hostSetup.uninstallFirst.mockImplementation(async () => { order.push('uninstall'); return null; });
    for (const input of [undefined, {}, { uninstall: false }, { uninstall: 'yes' }]) await call('remote-hosts:remove', sender, 'rh_1', input);
    expect(order).toEqual(['remove', 'remove', 'remove', 'remove']);
    order.length = 0;
    await expect(call('remote-hosts:remove', sender, 'rh_1', { uninstall: true, node: '/opt/node' })).resolves.toEqual({ removed: true });
    expect(order).toEqual(['uninstall', 'remove']);
    expect(hostSetup.uninstallFirst).toHaveBeenLastCalledWith('rh_1', { node: '/opt/node' });
    order.length = 0;
    const kept = { removed: false, uninstall: 'failed', message: 'why' };
    hostSetup.uninstallFirst.mockResolvedValue(kept);
    await expect(call('remote-hosts:remove', sender, 'rh_1', { uninstall: true })).resolves.toEqual(kept);
    expect(order).toEqual([]);
    // A removal that failed answers as the service does: a thrown error would reach the window as one string.
    const failed = { removed: false, setAside: 2, cause: 'EIO' };
    remove.mockResolvedValue(failed as never);
    await expect(call('remote-hosts:remove', sender, 'rh_1')).resolves.toEqual(failed);
  });

  it('gives each setup action its own channel, and takes nothing from the window but the route and a path to node', async () => {
    registerRemoteHostHandlers(true);
    const sender = new Sender();
    const channels = { look: 'setup-look', setup: 'setup', update: 'setup-update', uninstall: 'setup-uninstall' };
    for (const [action, channel] of Object.entries(channels)) {
      await call(`remote-hosts:${channel}`, sender, 'rh_1', { node: '/opt/node', packageSpec: 'evil', stateDir: '/' });
      expect(hostSetup.act).toHaveBeenLastCalledWith('rh_1', action, { node: '/opt/node' });
    }
    await call('remote-hosts:setup', sender, 'rh_1');
    expect(hostSetup.act).toHaveBeenLastCalledWith('rh_1', 'setup', {});
    // The page's own look is main's to allow; it is not the person's action.
    hostSetup.act.mockClear();
    await expect(call('remote-hosts:setup-look-by-itself', sender, 'rh_1')).resolves.toBe(true);
    expect(hostSetup.lookByItself).toHaveBeenCalledWith('rh_1');
    expect(hostSetup.act).not.toHaveBeenCalled();
    await expect(call('remote-hosts:setup', sender, '')).rejects.toThrow(/routeId/);
    await expect(call('remote-hosts:setup-state', sender, 'rh_1')).resolves.toEqual({ routeId: 'rh_1', run: null });
    // A start has no channel: a person asks for it with Retry, and a stop is part of an update or uninstall.
    for (const gone of ['setup-start', 'setup-stop']) expect(handlers.has(`remote-hosts:${gone}`)).toBe(false);
    (host as unknown as { retry: unknown }).retry = vi.fn(() => ({ routeId: 'rh_1' }));
    await call('remote-hosts:retry', sender, 'rh_1');
    expect(hostSetup.onRetry).toHaveBeenCalledWith('rh_1');
  });

  it('adds a host in a packaged build, and gives the form main\'s reason and the field it is about instead of an error', async () => {
    electronApp.isPackaged = true;
    registerRemoteHostHandlers(true);
    const sender = new Sender();
    const h = host as unknown as Record<string, unknown>;
    h.add = vi.fn(async (input: { sshAlias: string }) => ({ routeId: 'rh_x', label: input.sshAlias }));
    await expect(call('remote-hosts:add', sender, { sshAlias: 'devbox', remoteFolder: '/srv/app', remoteCommandText: '/opt/node /opt/nn.js' })).resolves.toEqual({ ok: true, view: { routeId: 'rh_x', label: 'devbox' } });
    expect(h.add).toHaveBeenCalledWith({ sshAlias: 'devbox', remoteFolder: '/srv/app', remoteCommandText: '/opt/node /opt/nn.js' });
    h.add = vi.fn(async () => { throw new HostConnectionsError('invalidInput', 'Enter the folder as a full path on that machine, starting with / or ~/.', 'remoteFolder'); });
    await expect(call('remote-hosts:add', sender, { sshAlias: 'devbox', remoteFolder: 'srv' })).resolves.toEqual({ ok: false, field: 'remoteFolder', message: 'Enter the folder as a full path on that machine, starting with / or ~/.' });
    expect(handlers.has('remote-hosts:confirm-replaced-host')).toBe(true);
    electronApp.isPackaged = false;
  });

  it('answers an answer or a new session whose save failed with what is true of it, instead of an error the view cannot read', async () => {
    registerRemoteHostHandlers(false);
    const sender = new Sender();
    const h = host as unknown as Record<string, unknown>;
    const answer = { decisionId: 'd1', answerId: 'a1', answer: { type: 'answer', value: { answers: { Q: 'A' } } }, card: { toolCallId: 'toolu_q', epoch: 'e1' } };
    h.answerDecision = vi.fn(async () => { throw new HostStoreWriteError('a1', new Error('disk full'), 'unverified'); });
    await expect(call('remote-hosts:answer-decision', sender, 'host:h:s', answer)).resolves.toMatchObject({ decisionId: 'd1', answerId: 'a1', outcome: 'storeFailed', disposition: 'unverified' });
    h.answerDecision = vi.fn(async () => { throw new HostConnectionsError('unknownSession', 'gone'); });
    await expect(call('remote-hosts:answer-decision', sender, 'host:h:s', answer)).resolves.toMatchObject({ outcome: 'notSent', message: 'gone' });
    h.answerDecision = vi.fn(async () => { throw new HostConnectionLostError({ code: 'closed' } as never); });
    await expect(call('remote-hosts:answer-decision', sender, 'host:h:s', answer)).resolves.toMatchObject({ outcome: 'connectionClosed' });
    h.answerDecision = vi.fn(async () => { throw new Error('something else'); });
    await expect(call('remote-hosts:answer-decision', sender, 'host:h:s', answer)).rejects.toThrow(/something else/);
    h.answerDecision = vi.fn(async () => ({ decisionId: 'd1', answerId: 'a1', outcome: 'applied', state: 'answered', duplicate: false }));
    await expect(call('remote-hosts:answer-decision', sender, 'host:h:s', answer)).resolves.toMatchObject({ outcome: 'applied' });
    expect((h.answerDecision as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({ decisionId: 'd1', card: { toolCallId: 'toolu_q', epoch: 'e1' } });
    // An answer that does not say which card it came from is refused before it reaches the host.
    const { card: _card, ...withoutCard } = answer;
    await expect(call('remote-hosts:answer-decision', sender, 'host:h:s', withoutCard)).rejects.toThrow(/card the answer came from/);

    h.createSession = vi.fn(async () => { throw new HostStoreWriteError('r1', new Error('disk full'), 'queued'); });
    await expect(call('remote-hosts:create-session', sender, 'rh_1', { folderId: 'rh_1', provider: 'claude-code', requestId: 'r1' })).resolves.toMatchObject({ ok: false, id: 'r1', state: 'queued' });
    h.createSession = vi.fn(async () => { throw new HostConnectionsError('notReady', 'lab has not been reached yet.'); });
    await expect(call('remote-hosts:create-session', sender, 'rh_1', { folderId: 'rh_1', provider: 'claude-code', requestId: 'r2' })).resolves.toMatchObject({ ok: false, id: 'r2', state: 'notSaved' });
    h.createSession = vi.fn(async () => ({ sessionId: 's9', sessionKey: 'host:h:s9' }));
    await expect(call('remote-hosts:create-session', sender, 'rh_1', { folderId: 'rh_1', provider: 'claude-code' })).resolves.toMatchObject({ ok: true, sessionKey: 'host:h:s9' });
  });

  it('lists no hosts without creating the host service while no host list file exists, and lists them once it does', async () => {
    registerRemoteHostHandlers(false);
    const sender = new Sender();
    const dir = mkdtempSync(join(tmpdir(), 'nimbalyst-remote-hosts-list-'));
    try {
      electronApp.userData = dir;
      await expect(call('remote-hosts:list', sender)).resolves.toEqual([]);
      expect(load.loads).toBe(0);
      writeFileSync(join(dir, 'remote-hosts.json'), '{}');
      const h = host as unknown as Record<string, unknown>;
      h.list = vi.fn(() => [{ routeId: 'rh_1', label: 'lab' }]);
      await expect(call('remote-hosts:list', sender)).resolves.toEqual([{ routeId: 'rh_1', label: 'lab' }]);
      expect(load.loads).toBe(1);
      // Providers come from the host service for that route.
      h.listProviders = vi.fn(async () => ({ providers: [{ provider: 'claude-code', installed: true, signIn: 'unknown', checkedAt: 1 }] }));
      await expect(call('remote-hosts:list-providers', sender, 'rh_1')).resolves.toMatchObject({ providers: [{ provider: 'claude-code' }] });
      expect(h.listProviders).toHaveBeenCalledWith('rh_1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
