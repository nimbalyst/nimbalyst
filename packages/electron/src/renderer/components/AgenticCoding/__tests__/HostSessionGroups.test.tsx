import React from 'react';
import { Provider } from 'jotai';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} /> }));
import { store } from '@nimbalyst/runtime/store';
import { HostSessionGroups } from '../HostSessionGroups';
import { initRemoteHostListeners } from '../../../store/listeners/remoteHostListeners';
import { hostRouteActionAtom, hostRouteIdsAtom, hostSessionItemAtom, hostSessionListAtom, selectedHostSessionAtom } from '../../../store/atoms/hostSessions';
import { acquireRemoteSession } from '../../../store/listeners/remoteSessionViews';
import { dispatchHostCards, hostCardsAtom } from '../../../store/atoms/hostCardsStore';
import { EMPTY_HOST_CARDS } from '../../UnifiedAI/hostCards';
import { useAtomValue } from 'jotai';
import { setSelectedWorkstreamAtom } from '../../../store/atoms/sessions';
import { initWorkstreamState } from '../../../store/atoms/workstreamState';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { createHostConnections, type HostConnections, type HostConnectionsDeps, type HostSessionSnapshot } from '../../../../main/services/remoteHosts/HostConnections';
import { createMemoryHostList } from '../../../../main/services/remoteHosts/hostList';
import { startLocalHostLab, type LocalHostLab } from '../../../../main/services/remoteHosts/__tests__/localHostLab';
import { refreshHostProviders, refreshHostSessions, refreshHostSetup } from '../../../store/listeners/remoteHostListeners';
import { hostProvidersAtom, hostRouteAtom, hostSetupAtom } from '../../../store/atoms/hostSessions';
import { initRemoteSessionListeners, remoteSessionSnapshotAtom } from '../../../store/listeners/remoteSessionViews';

/**
 * Host groups in the session list against a scripted main process: what is
 * asked for with no host and with one, how a group moves from "cannot tell"
 * to its sessions when the host becomes ready, title search, opening a
 * session without touching the local selection, and creating one.
 */

type Handler = (...args: any[]) => unknown;
let handlers: Record<string, Handler>;
let calls: Array<[string, ...unknown[]]>;
let statusListener: ((view: unknown) => void) | null;
let removedListener: ((payload: unknown) => void) | null;
let stopListeners: () => void = () => {};
/** The listener the renderer last subscribed on each channel. */
const channelListeners = new Map<string, (payload: unknown) => void>();

beforeEach(() => {
  calls = [];
  statusListener = null;
  removedListener = null;
  handlers = {};
  (window as any).electronAPI = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      calls.push([channel, ...args]);
      const handler = handlers[channel];
      return handler ? handler(...args) : undefined;
    }),
    on: vi.fn((channel: string, listener: (view: unknown) => void) => {
      channelListeners.set(channel, listener);
      if (channel === 'remote-hosts:status-changed') statusListener = listener;
      if (channel === 'remote-hosts:removed') removedListener = listener;
      return () => {
        if (channel === 'remote-hosts:status-changed') statusListener = null;
        if (channel === 'remote-hosts:removed') removedListener = null;
      };
    }),
  };
});

afterEach(() => {
  cleanup();
  stopListeners();
  store.set(hostRouteIdsAtom, []);
  store.set(selectedHostSessionAtom('/project'), null);
});

const channels = () => calls.map(([channel]) => channel);
const renderGroups = (query = '') => render(
  <Provider store={store}><HostSessionGroups workspacePath="/project" query={query} otherFilterActive={false} /></Provider>,
);

describe('host groups in the session list', () => {
  /** What the session view does with a selected host session: watches it while it is shown (`HostSessionTranscript`'s acquire). */
  function ShownHostSession() {
    const key = useAtomValue(selectedHostSessionAtom('/project'));
    React.useEffect(() => (key ? acquireRemoteSession(key, '/project') : undefined), [key]);
    return null;
  }
  const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
  const route = { routeId: 'rh_1', label: 'lab', status: { state: 'ready' } };
  const row = (key: string) => ({ sessionKey: key, routeId: 'rh_1', title: 'Fix the parser', provider: 'claude-code', status: 'idle', openDecisions: 0, queued: 0, updatedAt: 2 });
  const known = (family: { getParams(): Iterable<string> }) => [...family.getParams()];

  it('drops a removed host\'s group, rows, selection, watch and card state in this window, and shows a host another window added, with no list call', async () => {
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [row('host:rh_1:a')], cached: false });
    stopListeners = initRemoteHostListeners();
    render(<Provider store={store}><HostSessionGroups workspacePath="/project" query="" otherFilterActive={false} /><ShownHostSession /></Provider>);
    await waitFor(() => expect(screen.getAllByTestId('host-session-row').map((r) => r.getAttribute('data-session-key'))).toEqual(['host:rh_1:a']));
    fireEvent.click(screen.getAllByTestId('host-session-row')[0]);
    const watch = calls.find(([channel]) => channel === 'ai:watchRemoteSession')!;
    expect(watch[1]).toBe('host:rh_1:a');
    dispatchHostCards('host:rh_1:a', { type: 'publication', pub: { watchId: 'w1', epoch: 'e1', label: 'lab', mainPubSeq: 1, connectionReady: true, connectionCanSend: true, cards: [], outbox: [], settling: [] } }, store);
    expect(store.get(hostCardsAtom('host:rh_1:a')).watchId).toBe('w1');

    const before = calls.length;
    act(() => removedListener!({ routeId: 'rh_1' }));
    expect(store.get(hostRouteIdsAtom)).toEqual([]);
    expect(screen.queryAllByTestId('host-session-row')).toEqual([]);
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
    // The view let go: its watch is released and its card state reset.
    expect(calls.slice(before).map(([channel]) => channel)).toEqual(['ai:unwatchRemoteSession']);
    expect(calls.at(-1)![1]).toBe(watch[3]);
    expect(store.get(hostCardsAtom('host:rh_1:a'))).toEqual(EMPTY_HOST_CARDS);
    expect(known(hostSessionItemAtom)).not.toContain('host:rh_1:a');

    // Another window adds a host: main's status broadcast for it shows its group here.
    act(() => statusListener!({ routeId: 'rh_2', label: 'box', status: { state: 'connecting', attempt: 1 } }));
    expect(store.get(hostRouteIdsAtom)).toEqual(['rh_2']);
    await waitFor(() => expect(screen.getAllByTestId('host-session-group').length).toBe(1));
  });

  it('stopping the listeners drops each host\'s running-call state too, as a removal does', async () => {
    handlers['remote-hosts:list'] = () => [route];
    stopListeners = initRemoteHostListeners();
    await waitFor(() => expect(store.get(hostRouteIdsAtom)).toEqual(['rh_1']));
    store.set(hostRouteActionAtom('rh_1'), { kind: 'remove', id: 1 });
    stopListeners();
    stopListeners = () => {};
    expect(known(hostRouteActionAtom)).not.toContain('rh_1');
  });

  it('G30 (1): a session list reply that lands after the removal writes nothing', async () => {
    const reply = deferred<unknown>();
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:list-sessions'] = () => reply.promise;
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(channels()).toContain('remote-hosts:list-sessions'));
    act(() => removedListener!({ routeId: 'rh_1' }));
    await act(async () => { reply.resolve({ sessions: [row('host:rh_1:late')], cached: false }); await reply.promise; await Promise.resolve(); });
    expect(known(hostSessionItemAtom)).not.toContain('host:rh_1:late');
    expect(known(hostSessionListAtom)).not.toContain('rh_1');
    expect(store.get(hostRouteIdsAtom)).toEqual([]);
  });

  it('G30 (2): a new session created on a host removed while the call was out is neither refreshed nor selected', async () => {
    const created = deferred<unknown>();
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    handlers['remote-hosts:list-providers'] = () => ({ providers: [{ provider: 'claude-code', installed: true, signIn: 'unknown', checkedAt: 1 }] });
    handlers['remote-hosts:create-session'] = () => created.promise;
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(screen.getByTestId('host-session-group-note').textContent).toBe('No sessions on lab yet.'));
    fireEvent.click(screen.getByTestId('host-session-group-new'));
    await waitFor(() => expect(screen.getAllByTestId('host-session-new-choice')).toHaveLength(1));
    fireEvent.click(screen.getAllByTestId('host-session-new-choice')[0]);
    await waitFor(() => expect(channels()).toContain('remote-hosts:create-session'));
    act(() => removedListener!({ routeId: 'rh_1' }));
    const before = calls.length;
    await act(async () => { created.resolve({ ok: true, sessionId: 'new', sessionKey: 'host:rh_1:new' }); await created.promise; await Promise.resolve(); await Promise.resolve(); });
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
    expect(calls.slice(before)).toEqual([]);
  });

  it('a confirmed replaced host keeps the group, drops the old host\'s rows and selection, fences a reply already out, and lists the new host', async () => {
    const late = deferred<unknown>();
    let replyWith: () => unknown = () => ({ sessions: [row('host:rh_1:old')], cached: false });
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:list-sessions'] = () => replyWith();
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(screen.getAllByTestId('host-session-row')).toHaveLength(1));
    fireEvent.click(screen.getAllByTestId('host-session-row')[0]);
    expect(store.get(selectedHostSessionAtom('/project'))).toBe('host:rh_1:old');
    // A refresh is out when the switch is confirmed (its reply describes the old host).
    replyWith = () => late.promise;
    fireEvent.click(screen.getByTestId('host-session-group-refresh'));
    await waitFor(() => expect(channels().filter((c) => c === 'remote-hosts:list-sessions')).toHaveLength(2));
    replyWith = () => ({ sessions: [row('host:rh_1:new')], cached: false });
    act(() => channelListeners.get('remote-hosts:host-replaced')!({ routeId: 'rh_1' }));
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
    expect(known(hostSessionItemAtom)).not.toContain('host:rh_1:old');
    expect(store.get(hostRouteIdsAtom)).toEqual(['rh_1']);
    // The route was ready, so the new host is listed now, not after a ready that will not come.
    await waitFor(() => expect(screen.getAllByTestId('host-session-row').map((r) => r.getAttribute('data-session-key'))).toEqual(['host:rh_1:new']));
    // The old reply lands last and writes nothing.
    await act(async () => { late.resolve({ sessions: [row('host:rh_1:old')], cached: false }); await late.promise; await Promise.resolve(); });
    expect(known(hostSessionItemAtom)).not.toContain('host:rh_1:old');
    expect(screen.getAllByTestId('host-session-row').map((r) => r.getAttribute('data-session-key'))).toEqual(['host:rh_1:new']);
  });

  it('a host whose folder was refused reads one sentence, and its list is fetched again once the folder is registered (live check, 2026-12-22)', async () => {
    let reply: unknown = { sessions: [], cached: true, error: '/srv/missing does not exist on this host.' };
    handlers['remote-hosts:list'] = () => [{ ...route, projectId: null, projectError: '/srv/missing does not exist on this host.' }];
    handlers['remote-hosts:list-sessions'] = () => reply;
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(screen.getByTestId('host-session-group-note').textContent).toBe('Cannot tell which sessions lab has: /srv/missing does not exist on this host.'));
    const asked = channels().filter((c) => c === 'remote-hosts:list-sessions').length;
    // Retry on the settings page registered the folder: main's next status says so, with the host still ready.
    reply = { sessions: [row('host:rh_1:a')], cached: false };
    act(() => statusListener!({ ...route, projectId: 'prj_1' }));
    await waitFor(() => expect(channels().filter((c) => c === 'remote-hosts:list-sessions').length).toBe(asked + 1));
    await waitFor(() => expect(screen.getAllByTestId('host-session-row')).toHaveLength(1));
    // A status that changes nothing about the folder asks for nothing.
    act(() => statusListener!({ ...route, projectId: 'prj_1' }));
    await Promise.resolve();
    expect(channels().filter((c) => c === 'remote-hosts:list-sessions').length).toBe(asked + 1);
  });

  it('G30 (3): removal clears a selected session of the host even after a list refresh dropped its row', async () => {
    let sessions = [row('host:rh_1:gone')];
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions, cached: false });
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(screen.getAllByTestId('host-session-row')).toHaveLength(1));
    fireEvent.click(screen.getAllByTestId('host-session-row')[0]);
    sessions = [];
    fireEvent.click(screen.getByTestId('host-session-group-refresh'));
    await waitFor(() => expect(screen.queryAllByTestId('host-session-row')).toEqual([]));
    expect(store.get(selectedHostSessionAtom('/project'))).toBe('host:rh_1:gone');
    act(() => removedListener!({ routeId: 'rh_1' }));
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
  });

  it('removal leaves a selected session of another host that is still configured', async () => {
    handlers['remote-hosts:list'] = () => [route, { routeId: 'rh_2', label: 'box', status: { state: 'ready' } }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(store.get(hostRouteIdsAtom)).toEqual(['rh_1', 'rh_2']));
    act(() => store.set(selectedHostSessionAtom('/project'), 'host:rh_2:x'));
    act(() => removedListener!({ routeId: 'rh_1' }));
    expect(store.get(selectedHostSessionAtom('/project'))).toBe('host:rh_2:x');
  });

  it('with no host configured, asks main once, subscribes to status, and renders nothing', async () => {
    handlers['remote-hosts:list'] = () => [];
    stopListeners = initRemoteHostListeners();
    const { container } = renderGroups();
    await act(async () => {});
    expect(container.innerHTML).toBe('');
    expect(channels()).toEqual(['remote-hosts:list']);
  });

  it('shows "cannot tell" from an empty cached list, then the sessions once the host is ready, and opens one without the local selection path', async () => {
    const route = { routeId: 'rh_1', label: 'lab', status: { state: 'stopped' } };
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: true, error: 'lab has not been reached yet.' });
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(screen.getByTestId('host-session-group-note').textContent).toBe('Cannot tell which sessions lab has.'));
    // The reason is on the connection line, once.
    expect(screen.getByTestId('host-session-group-connection').textContent).toBe('Not connected to lab.');
    expect(screen.queryByTestId('host-session-group-new')).toBeNull();

    // The host becomes ready: the list is asked for again, by the listener, and the rows replace the note.
    handlers['remote-hosts:list-sessions'] = () => ({
      sessions: [
        { sessionKey: 'host:rh_1:a', routeId: 'rh_1', title: 'Fix the parser', provider: 'claude-code', status: 'running', openDecisions: 0, queued: 0, updatedAt: 2 },
        { sessionKey: 'host:rh_1:b', routeId: 'rh_1', title: 'Write docs', provider: 'claude-code', status: 'idle', openDecisions: 1, queued: 0, updatedAt: 1 },
      ],
      cached: false,
    });
    act(() => statusListener!({ ...route, status: { state: 'ready' } }));
    await waitFor(() => expect(screen.getAllByTestId('host-session-row').map((row) => row.getAttribute('data-session-key'))).toEqual(['host:rh_1:a', 'host:rh_1:b']));
    expect(screen.queryByTestId('host-session-group-note')).toBeNull();
    expect(screen.getAllByTestId('host-session-row').map((row) => row.textContent)).toEqual(['Fix the parserWorking', 'Write docsNeeds answer']);
    expect(channels().filter((c) => c === 'remote-hosts:list-sessions')).toHaveLength(2);

    // Opening a host session sets only the host selection: nothing goes to main.
    const before = calls.length;
    fireEvent.click(screen.getAllByTestId('host-session-row')[1]);
    expect(store.get(selectedHostSessionAtom('/project'))).toBe('host:rh_1:b');
    expect(screen.getAllByTestId('host-session-row')[1].getAttribute('aria-current')).toBe('true');
    expect(calls.length).toBe(before);

    // Selecting a local session takes its place.
    initWorkstreamState('/project');
    act(() => store.set(setSelectedWorkstreamAtom, { workspacePath: '/project', selection: { type: 'session', id: 'local-1' } }));
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
  });

  it('filters host sessions by title, and hides a group whose fresh list has no match', async () => {
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', label: 'lab', status: { state: 'ready' } }];
    handlers['remote-hosts:list-sessions'] = () => ({
      sessions: [
        { sessionKey: 'host:rh_1:a', routeId: 'rh_1', title: 'Fix the parser', provider: 'claude-code', status: 'idle', updatedAt: 2 },
        { sessionKey: 'host:rh_1:b', routeId: 'rh_1', title: 'Write docs', provider: 'claude-code', status: 'idle', updatedAt: 1 },
      ],
      cached: false,
    });
    stopListeners = initRemoteHostListeners();
    const { rerender } = renderGroups('docs');
    await waitFor(() => expect(screen.getAllByTestId('host-session-row').map((row) => row.getAttribute('data-session-key'))).toEqual(['host:rh_1:b']));
    rerender(<Provider store={store}><HostSessionGroups workspacePath="/project" query="nothing like it" otherFilterActive={false} /></Provider>);
    expect(screen.queryByTestId('host-session-group')).toBeNull();
    // A tag, phase or unread filter: host sessions have none, so no group.
    rerender(<Provider store={store}><HostSessionGroups workspacePath="/project" query="" otherFilterActive /></Provider>);
    expect(screen.queryByTestId('host-session-groups')).toBeNull();
  });

  it('creates a session with a provider the host offers, shows the reason for one it does not, and opens the new session', async () => {
    let sessions: unknown[] = [];
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', label: 'lab', status: { state: 'ready' } }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions, cached: false });
    handlers['remote-hosts:list-providers'] = () => ({ providers: [
      { provider: 'claude-code', installed: true, signIn: 'unknown', checkedAt: 1 },
      { provider: 'openai-codex', installed: true, signIn: 'notSignedIn', detail: 'Run `codex login` on lab.', checkedAt: 1 },
    ] });
    handlers['remote-hosts:create-session'] = () => {
      sessions = [{ sessionKey: 'host:rh_1:new', routeId: 'rh_1', title: '', provider: 'claude-code', status: 'idle', updatedAt: 3 }];
      return { ok: true, sessionId: 'new', sessionKey: 'host:rh_1:new' };
    };
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(screen.getByTestId('host-session-group-note').textContent).toBe('No sessions on lab yet.'));

    fireEvent.click(screen.getByTestId('host-session-group-new'));
    await waitFor(() => expect(screen.getAllByTestId('host-session-new-choice')).toHaveLength(2));
    const [claude, codex] = screen.getAllByTestId('host-session-new-choice') as HTMLButtonElement[];
    expect(codex.disabled).toBe(true);
    expect(codex.textContent).toContain('Run `codex login` on lab.');
    expect(claude.disabled).toBe(false);

    fireEvent.click(claude);
    await waitFor(() => expect(store.get(selectedHostSessionAtom('/project'))).toBe('host:rh_1:new'));
    const create = calls.find(([channel]) => channel === 'remote-hosts:create-session')!;
    expect(create[1]).toBe('rh_1');
    expect(create[2]).toMatchObject({ provider: 'claude-code', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(screen.getAllByTestId('host-session-row').map((row) => row.textContent)).toEqual(['Untitled session']);
    expect(screen.queryByTestId('host-session-new-menu')).toBeNull();
  });

  it('keeps the menu open with what is true when the new session was not created', async () => {
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', label: 'lab', status: { state: 'ready' } }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    handlers['remote-hosts:list-providers'] = () => ({ providers: [{ provider: 'claude-code', installed: true, signIn: 'signedIn', checkedAt: 1 }] });
    handlers['remote-hosts:create-session'] = () => ({ ok: false, id: 'r', state: 'queued', message: 'disk full' });
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => screen.getByTestId('host-session-group-new'));
    fireEvent.click(screen.getByTestId('host-session-group-new'));
    await waitFor(() => screen.getByTestId('host-session-new-choice'));
    fireEvent.click(screen.getByTestId('host-session-new-choice'));
    await waitFor(() => expect(screen.getByTestId('host-session-new-message').textContent).toBe('Saved on this computer; it may not have reached lab yet.'));
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
  });
});

/**
 * T3: two routes to one host (two SSH aliases to the same machine and
 * folder), through the real main service, the real route listener and the
 * real session-view listener, against the production local host over
 * memory pipes. Each route owns its rows, selections and watches; removing
 * one ends what it owns and nothing of the other's.
 */
describe('what main publishes about setting up a machine', () => {
  it('reaches the route\'s card, a reply asked for earlier never replaces it, and nothing is written for a route that is gone', async () => {
    let answer!: (state: unknown) => void;
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', label: 'box', status: { state: 'ready', binding: {} }, installed: { version: '0.1.0', at: 1 } }];
    handlers['remote-hosts:setup-state'] = () => new Promise((resolve) => { answer = resolve; });
    stopListeners = initRemoteHostListeners();
    await act(async () => {});
    expect(store.get(hostRouteAtom('rh_1'))).toMatchObject({ installed: { version: '0.1.0' } });
    const publish = (routeId: string, id: number) => channelListeners.get('remote-hosts:setup-changed')!({ routeId, run: { id } });
    const late = refreshHostSetup('rh_1');
    publish('rh_1', 2);
    answer({ routeId: 'rh_1', run: { id: 1 } });
    await late;
    expect(store.get(hostSetupAtom('rh_1'))).toMatchObject({ run: { id: 2 } });
    publish('rh_9', 1);
    expect(store.get(hostSetupAtom('rh_9'))).toBeNull();

    let providers!: (reply: unknown) => void;
    handlers['remote-hosts:list-providers'] = () => new Promise((resolve) => { providers = resolve; });
    const asked = refreshHostProviders('rh_1');
    removedListener!({ routeId: 'rh_1' });
    providers({ providers: [{ provider: 'openai-codex', installed: true, signIn: 'notSignedIn' }] });
    await asked;
    publish('rh_1', 3);
    expect([store.get(hostSetupAtom('rh_1')), store.get(hostProvidersAtom('rh_1'))]).toEqual([null, null]);
  });
});

describe('two routes to one host, through the real main service (G34)', () => {
  const routeCleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of routeCleanups.splice(0).reverse()) await cleanup();
    for (const workspacePath of ['/pa', '/pb']) store.set(selectedHostSessionAtom(workspacePath), null);
  });
  async function until<T>(what: string, check: () => T | null | undefined | false, ms = 4_000): Promise<T> {
    const started = Date.now();
    for (;;) {
      const value = check();
      if (value) return value;
      if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  const snap = (key: string) => store.get(remoteSessionSnapshotAtom(key)) as HostSessionSnapshot | null;
  const rowsOfRoute = (routeId: string) => [...hostSessionItemAtom.getParams()].filter((key) => store.get(hostSessionItemAtom(key))?.routeId === routeId);

  async function twoRoutes() {
    const scratchDir = () => { const dir = mkdtempSync(join(tmpdir(), 'nimbalyst-two-routes-')); routeCleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
    const holder: { lab: LocalHostLab | null } = { lab: null };
    routeCleanups.push(() => holder.lab?.stop());
    const lab = holder.lab = await startLocalHostLab({ directory: scratchDir() });
    let aDown = false;
    const aPipes: HostPipe[] = [];
    const connectA = async (signal?: AbortSignal): Promise<HostPipe> => {
      if (aDown) return new Promise<HostPipe>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      const pipe = await lab.connect(signal);
      aPipes.push(pipe);
      return pipe;
    };
    const s: HostConnections = createHostConnections({
      root: scratchDir(), hostList: createMemoryHostList(),
      connectFor: (record) => (record.sshAlias === 'lab-a' ? connectA : lab.connect),
      client: { name: 'desktop-test', version: '0', instanceId: 'test' }, log: () => {},
      broadcastStatus: (view) => channelListeners.get('remote-hosts:status-changed')?.(view),
      broadcastRemoved: (routeId: string) => channelListeners.get('remote-hosts:removed')?.({ routeId }),
      snapshotDelayMs: 0, readyTimeoutMs: 4_000,
    } as HostConnectionsDeps);
    routeCleanups.push(() => s.shutdown());
    // Main's side of the channels, as `registerRemoteHostHandlers.ts` maps them.
    const watches = new Map<string, () => void>();
    handlers['remote-hosts:list'] = () => s.list();
    handlers['remote-hosts:list-sessions'] = (routeId: string) => s.listSessions(routeId);
    handlers['ai:watchRemoteSession'] = (key: string, _workspacePath: string, watchId: string) => {
      const watch = s.watch as unknown as (key: string, watcherKey: string, listener: (snapshot: HostSessionSnapshot) => void, onClosed: () => void) => () => void;
      watches.set(watchId, watch(key, watchId, (snapshot) => channelListeners.get('ai:remoteSessionSnapshot')?.({ watchId, snapshot }), () => watches.delete(watchId)));
      return { success: true };
    };
    handlers['ai:unwatchRemoteSession'] = (watchId: string) => { watches.get(watchId)?.(); watches.delete(watchId); };
    const a = await s.add({ label: 'lab', sshAlias: 'lab-a', remoteFolder: lab.projectDir });
    const b = await s.add({ label: 'lab', sshAlias: 'lab-b', remoteFolder: lab.projectDir });
    const created = await s.createSession(a.routeId, { provider: 'claude-code' });
    const stopRoutes = initRemoteHostListeners();
    const stopViews = initRemoteSessionListeners();
    stopListeners = () => { stopViews(); stopRoutes(); };
    await until('both routes in this window', () => store.get(hostRouteIdsAtom).length === 2);
    await refreshHostSessions(a.routeId);
    await refreshHostSessions(b.routeId);
    const keyOf = (routeId: string) => { const list = store.get(hostSessionListAtom(routeId)); return list.phase === 'loaded' ? list.keys.find((key) => key.endsWith(`:${created.sessionId}`)) : undefined; };
    const keyA = keyOf(a.routeId)!;
    const keyB = keyOf(b.routeId)!;
    expect(keyA).toBeDefined();
    expect(keyB).toBeDefined();
    /** Route A's connection drops and does not come back. */
    const dropA = async () => {
      aDown = true;
      const pipe = aPipes.at(-1);
      lab.pairs.find((pair) => pair.client === pipe)?.host.close({ code: 'closed', message: 'lab-a: dropped' });
      await until('route A to leave ready', () => s.status(a.routeId).status.state !== 'ready');
    };
    return { lab, s, a, b, keyA, keyB, sessionId: created.sessionId, watches, dropA };
  }

  it('R1 and R2: removing route A deletes only its rows and selections, ends its view with one last publication, and B\'s watch goes on', async () => {
    const t = await twoRoutes();
    store.set(selectedHostSessionAtom('/pa'), t.keyA);
    store.set(selectedHostSessionAtom('/pb'), t.keyB);
    const releaseA = acquireRemoteSession(t.keyA, '/pa');
    const releaseB = acquireRemoteSession(t.keyB, '/pb');
    routeCleanups.push(releaseA, releaseB);
    await until('B\'s view from the host', () => snap(t.keyB)?.host.cached === false);
    await until('A\'s view from the host', () => snap(t.keyA)?.host.cached === false);
    await act(async () => { await t.s.remove(t.a.routeId); });
    // R1: B's row stays; none of A's remains.
    expect(store.get(hostSessionItemAtom(t.keyB))).toMatchObject({ routeId: t.b.routeId });
    expect(rowsOfRoute(t.a.routeId)).toEqual([]);
    // R2: A's selection goes, B's stays; A's watcher got a last publication, closed, and main let go of it.
    expect(store.get(selectedHostSessionAtom('/pb'))).toBe(t.keyB);
    expect(store.get(selectedHostSessionAtom('/pa'))).toBeNull();
    expect(snap(t.keyA)?.host.connection.state).toBe('closed');
    expect(snap(t.keyA)?.host.state).toBeNull();
    expect([...t.watches.keys()]).toHaveLength(1);
    // B's watch still follows the host.
    await t.s.submitPrompt(t.keyB, { text: 'after removal' });
    await until('B\'s view to show the new turn', () => JSON.stringify(snap(t.keyB)?.session.messages ?? []).includes('done: after removal'));
  });

  it('R3: every action on B\'s session goes through route B, while route A is down', async () => {
    const t = await twoRoutes();
    const releaseB = acquireRemoteSession(t.keyB, '/pb');
    routeCleanups.push(releaseB);
    await until('B\'s view from the host', () => snap(t.keyB)?.host.cached === false);
    await t.dropA();
    expect(t.s.status(t.b.routeId).status.state).toBe('ready');
    expect(snap(t.keyB)?.host.routeId).toBe(t.b.routeId);
    const sent = await t.s.submitPrompt(t.keyB, { text: 'through b' });
    expect(sent.ok).toBe(true);
    await until('the turn to run on the host', () => t.lab.turns.some((turn) => turn.prompt === 'through b' && turn.outcome === 'completed'));
    await until('B\'s view to show it', () => JSON.stringify(snap(t.keyB)?.session.messages ?? []).includes('done: through b'));
    await expect(t.s.stop(t.keyB)).resolves.toEqual({ stopped: false, reason: 'noTurn' });
    const page = await t.s.loadOlder(t.keyB, Math.max(1, snap(t.keyB)!.host.older.oldestSeq));
    expect(page.messages).toEqual(expect.any(Array));
    expect(snap(t.keyB)?.host.routeId).toBe(t.b.routeId);
    expect(snap(t.keyB)?.host.connection.state).toBe('ready');
  });
});
