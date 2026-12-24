import React from 'react';
import { Provider } from 'jotai';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} /> }));
import { store } from '@nimbalyst/runtime/store';
import { HostSessionGroups } from '../HostSessionGroups';
import { refreshAccountSync, refreshHostListProblem, initRemoteHostListeners } from '../../../store/listeners/remoteHostListeners';
import { accountSyncAtom, hostDeviceNoticesAtom, hostDevicesAtom, NO_ACCOUNT_SYNC, hostListProblemAtom, hostGroupExpandedAtom, hostIntentsAtom, hostRouteActionAtom, hostRouteIdsAtom, hostSessionItemAtom, hostSessionListAtom, selectedHostSessionAtom } from '../../../store/atoms/hostSessions';
import { acquireRemoteSession } from '../../../store/listeners/remoteSessionViews';
import { dispatchHostCards, hostCardsAtom } from '../../../store/atoms/hostCardsStore';
import { EMPTY_HOST_CARDS } from '../../UnifiedAI/hostCards';
import { EMPTY_HOST_INTENTS } from '../../UnifiedAI/hostSessionOutbox';
import { windowModeAtom } from '../../../store/atoms/windowMode';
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
import { refreshHostProviders, refreshHostSessions, refreshHostSetup, showHostList } from '../../../store/listeners/remoteHostListeners';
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
        if (channelListeners.get(channel) === listener) channelListeners.delete(channel);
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
  store.set(windowModeAtom, 'files');
});

/** The folder a host was added with: it has the host's id. */
const folderOf = (folderId: string, over: Record<string, unknown> = {}) => ({ folderId, path: '/srv/app', projectId: null, registering: false, ...over });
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
  const route = { routeId: 'rh_1', folders: [folderOf('rh_1')], label: 'lab', status: { state: 'ready' } };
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
    act(() => statusListener!({ routeId: 'rh_2', folders: [folderOf('rh_2')], label: 'box', status: { state: 'connecting', attempt: 1 } }));
    expect(store.get(hostRouteIdsAtom)).toEqual(['rh_2']);
    await waitFor(() => expect(screen.getAllByTestId('host-session-group').length).toBe(1));
  });

  it('a removed host leaves no state of its own behind: its group, rows of sessions no longer listed, and prompts sent to its sessions', async () => {
    handlers['remote-hosts:list'] = () => [route, { ...route, routeId: 'rh_2', folders: [folderOf('rh_2')], label: 'box' }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    const own = (routeId: string) => {
      store.set(hostGroupExpandedAtom(routeId), false);
      store.set(hostSessionItemAtom(`host:${routeId}:gone`), { ...row(`host:${routeId}:gone`), routeId });
      store.set(hostIntentsAtom(`host:${routeId}:gone`), { ...EMPTY_HOST_INTENTS, done: ['p1'] });
    };
    const held = () => [hostGroupExpandedAtom, hostSessionItemAtom, hostIntentsAtom].map((family) => known(family as never).filter((key) => key.includes('rh_')));
    stopListeners = initRemoteHostListeners();
    await waitFor(() => expect(store.get(hostRouteIdsAtom)).toEqual(['rh_1', 'rh_2']));
    own('rh_1');
    own('rh_2');
    removedListener!({ routeId: 'rh_1' });
    expect(held()).toEqual([['rh_2'], ['host:rh_2:gone'], ['host:rh_2:gone']]);
    stopListeners();
    stopListeners = () => {};
    expect(held()).toEqual([[], [], []]);
  });

  it('asks main to keep a host\'s list fresh only while its group is on screen, once however many groups show it, and shows what main then sends', async () => {
    handlers['remote-hosts:list'] = () => [{ ...route, folders: [folderOf('rh_1', { projectId: 'prj_1' })] }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [row('host:rh_1:a'), row('host:rh_1:b')], cached: false });
    const shows = () => calls.filter(([channel]) => channel === 'remote-hosts:show-list').map(([, routeId, , on]) => [routeId, on]);
    const lists = () => channels().filter((c) => c === 'remote-hosts:list-sessions').length;
    act(() => store.set(windowModeAtom, 'agent'));
    stopListeners = initRemoteHostListeners();
    const first = renderGroups();
    const second = renderGroups();
    await waitFor(() => expect(screen.getAllByTestId('host-session-row')).toHaveLength(4));
    expect(shows()).toEqual([['rh_1', true]]);

    // Main's own fetch: the changed row changes, the other keeps its object, and nothing is asked for.
    const [asked, rowA, rowB, list] = [lists(), store.get(hostSessionItemAtom('host:rh_1:a')), store.get(hostSessionItemAtom('host:rh_1:b')), store.get(hostSessionListAtom('rh_1'))];
    const publish = (sessions: unknown[], routeId = 'rh_1') => act(() => channelListeners.get('remote-hosts:sessions-changed')!({ routeId, folderId: routeId, sessions }));
    publish([{ ...row('host:rh_1:a'), status: 'running' }, row('host:rh_1:b')]);
    expect(screen.getAllByTestId('host-session-row')[0].textContent).toBe('Fix the parserWorking');
    expect(store.get(hostSessionItemAtom('host:rh_1:a'))).not.toBe(rowA);
    expect(store.get(hostSessionItemAtom('host:rh_1:b'))).toBe(rowB);
    expect(store.get(hostSessionListAtom('rh_1'))).toBe(list);
    publish([row('host:rh_1:new')]);
    expect(screen.getAllByTestId('host-session-row').map((r) => r.getAttribute('data-session-key'))).toEqual(['host:rh_1:new', 'host:rh_1:new']);
    expect(known(hostSessionItemAtom)).not.toContain('host:rh_1:a');
    // For a host this window does not know, nothing is written.
    publish([{ ...row('host:rh_9:a'), routeId: 'rh_9' }], 'rh_9');
    expect(known(hostSessionItemAtom)).not.toContain('host:rh_9:a');
    expect(lists()).toBe(asked);

    // One of two groups goes: still shown. Collapsed, or another mode on screen: not shown.
    second.unmount();
    expect(shows()).toHaveLength(1);
    const toggle = () => fireEvent.click(screen.getByLabelText(/^lab group/));
    toggle();
    expect(shows().slice(1)).toEqual([['rh_1', false]]);
    // Shown again: what changed meanwhile is asked for once.
    toggle();
    expect(shows().slice(2)).toEqual([['rh_1', true]]);
    await waitFor(() => expect(lists()).toBe(asked + 1));
    act(() => store.set(windowModeAtom, 'files'));
    expect(shows().slice(3)).toEqual([['rh_1', false]]);
    act(() => store.set(windowModeAtom, 'agent'));
    first.unmount();
    expect(shows().slice(4)).toEqual([['rh_1', true], ['rh_1', false]]);
  });

  it('lists a new session the host has not taken, and Send again re-sends that one', async () => {
    const reply = deferred<unknown>();
    const waiting = (extra: Record<string, unknown> = {}) => ({ ...route, folders: [folderOf('rh_1', { projectId: 'prj_1' })], pendingCreates: [{ id: 'c-1', folderId: 'rh_1', provider: 'claude-code', text: 'Fix the parser', createdAt: 1, state: 'needsUser', active: false, ...extra }] });
    handlers['remote-hosts:list'] = () => [waiting()];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    handlers['remote-hosts:send-again'] = () => reply.promise;
    stopListeners = initRemoteHostListeners();
    renderGroups();
    const again = () => screen.queryByTestId('host-pending-session-send-again') as HTMLButtonElement | null;
    await waitFor(() => expect(again()).not.toBeNull());
    expect(screen.getByTestId('host-pending-session').textContent).toContain('Fix the parser');
    fireEvent.click(again()!);
    expect(calls.filter(([channel]) => channel === 'remote-hosts:send-again')).toEqual([['remote-hosts:send-again', 'rh_1', 'c-1']]);
    expect(again()!.disabled).toBe(true);
    // The call comes back without the session made: main's words for the entry stand, and it can be sent again.
    await act(async () => { reply.resolve({ ok: false, id: 'c-1', state: 'notConfirmed', message: 'x' }); await reply.promise; });
    expect(again()!.disabled).toBe(false);
    // Sent again, and the call threw: whether it went through is not known, until main says the entry is something else.
    handlers['remote-hosts:send-again'] = () => { throw new Error('the window lost main'); };
    await act(async () => { fireEvent.click(again()!); });
    const line = () => screen.getByTestId('host-pending-session').textContent;
    await waitFor(() => expect(line()).toMatch(/could not tell whether that went through/));
    act(() => statusListener!(waiting({ state: 'pending', active: true })));
    expect(line()).not.toMatch(/could not tell/);
    // Made: main's next status does not list it, and nothing is selected for the person.
    act(() => statusListener!({ ...waiting(), pendingCreates: [] }));
    expect(screen.queryByTestId('host-pending-session')).toBeNull();
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
    expect(channels()).not.toContain('remote-hosts:create-session');
  });

  it.each([['its reply', false], ['main\'s next status', true]])('a new session refused for good keeps why after main stops listing it (%s first), until it is dismissed', async (_first, statusFirst) => {
    const create = { id: 'c-1', folderId: 'rh_1', provider: 'claude-code', text: 'Fix the parser', createdAt: 1, state: 'needsUser', active: false };
    const reply = deferred<unknown>();
    handlers['remote-hosts:list'] = () => [{ ...route, pendingCreates: [create] }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    handlers['remote-hosts:send-again'] = () => reply.promise;
    stopListeners = initRemoteHostListeners();
    renderGroups();
    fireEvent.click(await screen.findByTestId('host-pending-session-send-again'));
    const steps = [
      async () => { await act(async () => { reply.resolve({ ok: false, id: 'c-1', state: 'failed', message: 'x', refusal: { code: 'unknownProject', message: 'x' } }); await reply.promise; }); },
      async () => { act(() => statusListener!({ ...route, pendingCreates: [] })); },
    ];
    for (const step of statusFirst ? steps.reverse() : steps) await step();
    const line = () => screen.queryByTestId('host-pending-session');
    expect(line()!.textContent).toMatch(/Fix the parser.*lab did not have this folder open/);
    expect(screen.queryByTestId('host-pending-session-send-again')).toBeNull();
    // It is not the line's to lose: the group closed and opened, and another status.
    const toggle = () => fireEvent.click(screen.getByLabelText(/^lab group/));
    toggle(); toggle();
    act(() => statusListener!({ ...route, pendingCreates: [] }));
    expect(line()!.textContent).toMatch(/did not have this folder open/);
    fireEvent.click(screen.getByText('Dismiss'));
    expect(line()).toBeNull();
  });

  it('what became of a new session on the earlier host goes with a confirmed replacement, and a call still out then is never shown for the new one', async () => {
    const create = (id: string) => ({ id, folderId: 'rh_1', provider: 'claude-code', text: `ask ${id}`, createdAt: 1, state: 'needsUser', active: false });
    let rejectAgain!: (error: Error) => void;
    let rejectCreate!: (error: Error) => void;
    handlers['remote-hosts:list'] = () => [{ ...route, pendingCreates: [create('c-1'), create('c-2')] }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    handlers['remote-hosts:list-providers'] = () => ({ providers: [{ provider: 'claude-code', installed: true, signIn: 'signedIn' }] });
    handlers['remote-hosts:send-again'] = (_routeId: string, id: string) => (id === 'c-1' ? { ok: false, id, state: 'failed', message: 'x', refusal: { code: 'unknownProject', message: 'x' } } : new Promise((_resolve, reject) => { rejectAgain = reject; }));
    handlers['remote-hosts:create-session'] = () => new Promise((_resolve, reject) => { rejectCreate = reject; });
    stopListeners = initRemoteHostListeners();
    renderGroups();
    const again = await screen.findAllByTestId('host-pending-session-send-again');
    await act(async () => { fireEvent.click(again[0]); fireEvent.click(again[1]); });
    act(() => statusListener!({ ...route, pendingCreates: [create('c-2')] }));
    expect(screen.getAllByTestId('host-pending-session')).toHaveLength(2);
    fireEvent.click(screen.getByTestId('host-session-group-new'));
    fireEvent.click(await screen.findByTestId('host-session-new-choice'));
    // Another window confirms the new host. Its saved requests are its own.
    act(() => { channelListeners.get('remote-hosts:host-replaced')!({ routeId: 'rh_1' }); statusListener!({ ...route, pendingCreates: [create('c-2')] }); });
    await act(async () => { rejectAgain(new Error('old host failed')); rejectCreate(new Error('old host failed')); await Promise.resolve(); });
    expect(document.body.textContent).not.toMatch(/old host failed|did not have this folder|could not tell/);
    expect(screen.getAllByTestId('host-pending-session')).toHaveLength(1);
    // Nor does the call that was out hold the new host's button.
    expect((screen.getByTestId('host-pending-session-send-again') as HTMLButtonElement).disabled).toBe(false);
  });

  it('Refresh asks for itself although a request is out, and the older reply never replaces what it brought; a group that only needs a list shares one', async () => {
    const asked: Array<ReturnType<typeof deferred<unknown>>> = [];
    const titled = (title: string) => ({ sessions: [{ ...row('host:rh_1:a'), title }], cached: false });
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:list-sessions'] = () => { const d = deferred<unknown>(); asked.push(d); return d.promise; };
    stopListeners = initRemoteHostListeners();
    renderGroups();
    renderGroups();
    await waitFor(() => expect(asked).toHaveLength(1));
    fireEvent.click(screen.getAllByTestId('host-session-group-refresh')[0]);
    expect(asked).toHaveLength(2);
    const shown = () => screen.queryAllByTestId('host-session-row').map((r) => r.textContent);
    await act(async () => { asked[1].resolve(titled('After the click')); await asked[1].promise; });
    expect(shown()).toEqual(['After the click', 'After the click']);
    await act(async () => { asked[0].resolve(titled('Before the click')); await asked[0].promise; });
    expect(shown()).toEqual(['After the click', 'After the click']);
    // In order, the older one shows until the newer one lands.
    fireEvent.click(screen.getAllByTestId('host-session-group-refresh')[0]);
    fireEvent.click(screen.getAllByTestId('host-session-group-refresh')[0]);
    expect(asked).toHaveLength(4);
    await act(async () => { asked[2].resolve(titled('Third')); await asked[2].promise; });
    expect(shown()[0]).toBe('Third');
    await act(async () => { asked[3].resolve(titled('Fourth')); await asked[3].promise; });
    expect(shown()[0]).toBe('Fourth');
  });

  it('a host with two folders has a group for each with its own list, and a folder that goes takes its rows but neither a shared one, the open session, nor a late reply', async () => {
    const two = { ...route, folders: [folderOf('rh_1', { projectId: 'p1' }), folderOf('fd_2', { path: '/srv/docs', projectId: 'p2' })] };
    const late = deferred<unknown>();
    let second = 0;
    handlers['remote-hosts:list'] = () => [two];
    handlers['remote-hosts:list-sessions'] = (_routeId: string, folderId: string) => {
      if (folderId === 'rh_1') return { sessions: [row('host:rh_1:a'), row('host:rh_1:both')], cached: false };
      return second++ === 0 ? { sessions: [row('host:rh_1:b'), row('host:rh_1:both')], cached: false } : late.promise;
    };
    stopListeners = initRemoteHostListeners();
    renderGroups();
    const rows = () => screen.getAllByTestId('host-session-group').map((group) => [...group.querySelectorAll('[data-session-key]')].map((r) => r.getAttribute('data-session-key')));
    await waitFor(() => expect(rows()).toEqual([['host:rh_1:a', 'host:rh_1:both'], ['host:rh_1:b', 'host:rh_1:both']]));
    expect(screen.getByLabelText('lab: docs group, expanded')).toBeDefined();
    store.set(selectedHostSessionAtom('/project'), 'host:rh_1:b');
    const reply = refreshHostSessions('rh_1', 'fd_2', true);
    act(() => statusListener!({ ...route, folders: [two.folders[0]] }));
    expect(rows()).toEqual([['host:rh_1:a', 'host:rh_1:both']]);
    expect(screen.getByLabelText('lab group, expanded')).toBeDefined();
    await act(async () => { late.resolve({ sessions: [row('host:rh_1:b')], cached: false }); await reply; });
    expect(known(hostSessionItemAtom).filter((key) => store.get(hostSessionItemAtom(key)))).toEqual(['host:rh_1:a', 'host:rh_1:both']);
    expect(known(hostSessionListAtom)).not.toContain('fd_2');
    // It is still the host's session: what the person reads stays.
    expect(store.get(selectedHostSessionAtom('/project'))).toBe('host:rh_1:b');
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
    handlers['remote-hosts:list'] = () => [{ ...route, folders: [folderOf('rh_1', { error: '/srv/missing does not exist on this host.' })] }];
    handlers['remote-hosts:list-sessions'] = () => reply;
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(screen.getByTestId('host-session-group-note').textContent).toBe('Cannot tell which sessions lab has. The reason given was: “/srv/missing does not exist on this host.”'));
    const asked = channels().filter((c) => c === 'remote-hosts:list-sessions').length;
    // Retry on the settings page registered the folder: main's next status says so, with the host still ready.
    reply = { sessions: [row('host:rh_1:a')], cached: false };
    act(() => statusListener!({ ...route, folders: [folderOf('rh_1', { projectId: 'prj_1' })] }));
    await waitFor(() => expect(channels().filter((c) => c === 'remote-hosts:list-sessions').length).toBe(asked + 1));
    await waitFor(() => expect(screen.getAllByTestId('host-session-row')).toHaveLength(1));
    // A status that changes nothing about the folder asks for nothing.
    act(() => statusListener!({ ...route, folders: [folderOf('rh_1', { projectId: 'prj_1' })] }));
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
    handlers['remote-hosts:list'] = () => [route, { routeId: 'rh_2', folders: [folderOf('rh_2')], label: 'box', status: { state: 'ready' } }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(store.get(hostRouteIdsAtom)).toEqual(['rh_1', 'rh_2']));
    act(() => store.set(selectedHostSessionAtom('/project'), 'host:rh_2:x'));
    act(() => removedListener!({ routeId: 'rh_1' }));
    expect(store.get(selectedHostSessionAtom('/project'))).toBe('host:rh_2:x');
  });

  it('a host with no folder has no group, and nothing is asked for it', async () => {
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', folders: [], label: 'lab', status: { state: 'ready', binding: {} } }];
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(store.get(hostRouteAtom('rh_1'))).toBeTruthy());
    expect(screen.queryByTestId('host-session-group')).toBeNull();
    expect(calls.map(([channel]) => channel).filter((c) => c === 'remote-hosts:show-list' || c === 'remote-hosts:list-sessions')).toEqual([]);
  });

  it('what main says of the host list after a save stands over an older answer that arrives later', async () => {
    const reply = deferred<unknown>();
    handlers['remote-hosts:list'] = () => [];
    handlers['remote-hosts:list-problem'] = () => reply.promise;
    stopListeners = initRemoteHostListeners();
    store.set(hostListProblemAtom, 'notSaved');
    const asked = refreshHostListProblem();
    channelListeners.get('remote-hosts:list-problem-changed')!({ problem: null });
    expect(store.get(hostListProblemAtom)).toBeNull();
    reply.resolve('notSaved');
    await asked;
    expect(store.get(hostListProblemAtom)).toBeNull();
  });

  it('about Nimbalyst sync: an older answer never replaces what main said since, an outcome from an earlier visit is put away, and nothing outlives its host or the listeners', async () => {
    const view = { ...NO_ACCOUNT_SYNC, unknown: undefined, available: true };
    const asking = deferred<unknown>();
    const ended = { ...view, join: { keyId: 'k', name: 'box', state: 'ended', why: 'denied' } };
    handlers['remote-hosts:list'] = () => [route];
    handlers['remote-hosts:sync'] = ((input: { look?: boolean }) => (input.look ? asking.promise : ended)) as never;
    stopListeners = initRemoteHostListeners();
    await waitFor(() => expect(store.get(hostRouteIdsAtom)).toEqual(['rh_1']));
    const asked = refreshAccountSync();
    // Put away first; then the service and the hosts are asked, and that answer is still out.
    await waitFor(() => expect(calls.at(-1)).toEqual(['remote-hosts:sync', { look: true }]));
    expect(channels()).toContain('remote-hosts:cancel-join');
    const newer = { ...view, hosts: [{ keyId: 'k2', name: 'gpu-box', fingerprint: 'fp' }] };
    channelListeners.get('remote-hosts:sync-changed')!(newer);
    asking.resolve({ ...view, available: false });
    await asked;
    expect(store.get(accountSyncAtom)).toEqual(newer);

    const devices = (routeId: string) => ({ routeId, devices: [], requests: [], code: null, asksBeforeRemoving: false });
    channelListeners.get('remote-hosts:devices-changed')!(devices('rh_1'));
    channelListeners.get('remote-hosts:devices-changed')!(devices('rh_gone'));
    expect(known(hostDevicesAtom as never)).toEqual(['rh_1']);
    removedListener!({ routeId: 'rh_1' });
    expect(known(hostDevicesAtom as never)).toEqual([]);
    channelListeners.get('remote-hosts:device-notice')!({ routeId: 'rh_1', label: 'lab', what: 'added', device: 'Laptop', fingerprint: 'fp' });
    expect(store.get(hostDeviceNoticesAtom)).toHaveLength(1);
    stopListeners();
    stopListeners = () => {};
    expect(store.get(accountSyncAtom)).toEqual(NO_ACCOUNT_SYNC);
    expect(store.get(hostDeviceNoticesAtom)).toEqual([]);
    // Nobody is left on any channel to put something back.
    expect([...channelListeners.keys()].filter((channel) => channel.startsWith('remote-hosts:'))).toEqual([]);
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
    const route = { routeId: 'rh_1', folders: [folderOf('rh_1')], label: 'lab', status: { state: 'stopped' } };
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
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', folders: [folderOf('rh_1')], label: 'lab', status: { state: 'ready' } }];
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

  it('a title main sends changes what a search shows, both ways, and a group the search hides is not said to be on screen', async () => {
    const shows = () => calls.filter(([channel]) => channel === 'remote-hosts:show-list').map(([, , , on]) => on);
    const publish = (title: string) => act(() => channelListeners.get('remote-hosts:sessions-changed')!({ routeId: 'rh_1', folderId: 'rh_1', sessions: [{ ...row('host:rh_1:a'), title }] }));
    const shown = () => screen.queryAllByTestId('host-session-row').map((r) => r.textContent);
    handlers['remote-hosts:list'] = () => [{ ...route, folders: [folderOf('rh_1', { projectId: 'prj_1' })] }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [row('host:rh_1:a')], cached: false });
    act(() => store.set(windowModeAtom, 'agent'));
    stopListeners = initRemoteHostListeners();
    renderGroups('parser');
    await waitFor(() => expect(shown()).toEqual(['Fix the parser']));
    expect(shows()).toEqual([true]);
    publish('Write docs');
    expect(shown()).toEqual([]);
    expect(screen.queryByTestId('host-session-group')).toBeNull();
    expect(shows()).toEqual([true, false]);
    publish('Parser again');
    expect(shown()).toEqual(['Parser again']);
    expect(shows()).toEqual([true, false, true]);
  });

  it('stopping the listeners says of every list it had said is on screen that it is not', async () => {
    const shows = () => calls.filter(([channel]) => channel === 'remote-hosts:show-list').map(([, routeId, , on]) => [routeId, on]);
    handlers['remote-hosts:list'] = () => [route, { ...route, routeId: 'rh_2', folders: [folderOf('rh_2')], label: 'box' }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    act(() => store.set(windowModeAtom, 'agent'));
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => expect(shows()).toHaveLength(2));
    act(() => { stopListeners(); });
    stopListeners = () => {};
    expect(shows().slice(2).sort()).toEqual([['rh_1', false], ['rh_2', false]]);
  });

  it('creates a session with a provider the host offers, shows the reason for one it does not, and opens the new session', async () => {
    let sessions: unknown[] = [];
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', folders: [folderOf('rh_1')], label: 'lab', status: { state: 'ready' } }];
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
    expect(codex.textContent).toContain('lab said: “Run `codex login` on lab.”');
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
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', folders: [folderOf('rh_1')], label: 'lab', status: { state: 'ready' } }];
    handlers['remote-hosts:list-sessions'] = () => ({ sessions: [], cached: false });
    handlers['remote-hosts:list-providers'] = () => ({ providers: [{ provider: 'claude-code', installed: true, signIn: 'signedIn', checkedAt: 1 }] });
    handlers['remote-hosts:create-session'] = () => ({ ok: false, id: 'r', state: 'queued', message: 'disk full' });
    stopListeners = initRemoteHostListeners();
    renderGroups();
    await waitFor(() => screen.getByTestId('host-session-group-new'));
    fireEvent.click(screen.getByTestId('host-session-group-new'));
    await waitFor(() => screen.getByTestId('host-session-new-choice'));
    fireEvent.click(screen.getByTestId('host-session-new-choice'));
    await waitFor(() => expect(screen.getByTestId('host-session-new-message').textContent).toMatch(/was not sent then/));
    expect(store.get(selectedHostSessionAtom('/project'))).toBeNull();
    // Main lists the request, then says it is being sent: the group's line speaks for it, and the menu says nothing old.
    const id = (calls.find(([channel]) => channel === 'remote-hosts:create-session')![2] as { requestId: string }).requestId;
    const publish = (active: boolean) => act(() => statusListener!({ ...route, pendingCreates: [{ id, folderId: 'rh_1', provider: 'claude-code', createdAt: 1, state: 'pending', active }] }));
    publish(false);
    expect(screen.queryByTestId('host-session-new-message')).not.toBeNull();
    publish(true);
    expect(screen.queryByTestId('host-session-new-message')).toBeNull();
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
    handlers['remote-hosts:list'] = () => [{ routeId: 'rh_1', folders: [folderOf('rh_1')], label: 'box', status: { state: 'ready', binding: {} }, installed: { version: '0.1.0', at: 1 } }];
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
      connectFor: (record) => (record.transports.ssh?.alias === 'lab-a' ? connectA : lab.connect),
      client: { name: 'desktop-test', version: '0', instanceId: 'test' }, log: () => {},
      broadcastStatus: (view) => channelListeners.get('remote-hosts:status-changed')?.(view),
      broadcastRemoved: (routeId: string) => channelListeners.get('remote-hosts:removed')?.({ routeId }),
      broadcastSessions: (routeId, sessions, folderId) => channelListeners.get('remote-hosts:sessions-changed')?.({ routeId, folderId, sessions }),
      snapshotDelayMs: 0, readyTimeoutMs: 4_000,
    } as HostConnectionsDeps);
    routeCleanups.push(() => s.shutdown());
    // Main's side of the channels, as `registerRemoteHostHandlers.ts` maps them.
    const watches = new Map<string, () => void>();
    handlers['remote-hosts:list'] = () => s.list();
    handlers['remote-hosts:list-sessions'] = (routeId: string, folderId: string) => s.listSessions(routeId, folderId);
    handlers['remote-hosts:show-list'] = (routeId: string, folderId: string, on: boolean) => (on ? s.showList(routeId, 'w', folderId) : s.hideList(routeId, 'w', folderId));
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
    await refreshHostSessions(a.routeId, a.routeId);
    await refreshHostSessions(b.routeId, b.routeId);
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

  it('a row follows its session while the group is on screen, with no list asked for by the window', async () => {
    const t = await twoRoutes();
    routeCleanups.push(showHostList(t.a.routeId, t.a.routeId), acquireRemoteSession(t.keyA, '/pa'));
    await until('A\'s view from the host', () => snap(t.keyA)?.host.cached === false);
    const before = store.get(hostSessionItemAtom(t.keyA))!;
    const other = store.get(hostSessionItemAtom(t.keyB));
    // Showing the group asks once, now; from here on main does.
    await refreshHostSessions(t.a.routeId, t.a.routeId);
    const asked = channels().filter((c) => c === 'remote-hosts:list-sessions').length;
    await t.s.submitPrompt(t.keyA, { text: 'work' });
    await until('the turn to run', () => t.lab.turns.some((turn) => turn.prompt === 'work' && turn.outcome === 'completed'));
    await until('the row to say the session changed', () => store.get(hostSessionItemAtom(t.keyA))!.updatedAt > before.updatedAt, 15_000);
    await until('the row to say the turn ended', () => store.get(hostSessionItemAtom(t.keyA))!.status === 'idle', 15_000);
    expect(channels().filter((c) => c === 'remote-hosts:list-sessions')).toHaveLength(asked);
    expect(store.get(hostSessionItemAtom(t.keyB))).toBe(other);
  }, 40_000);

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
