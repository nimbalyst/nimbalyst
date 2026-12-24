import React from 'react';
import { createStore, Provider } from 'jotai';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteHostsPanel } from '../RemoteHostsPanel';
import { accountSyncAtom, hostDeviceNoticesAtom, hostDevicesAtom, hostProvidersAtom, hostRouteActionAtom, hostRouteAtom, hostRouteIdsAtom, hostSetupAtom } from '../../../../store/atoms/hostSessions';
import type { HostRouteView } from '../../../AgenticCoding/hostGroupView';
import type { AccountSyncView, HostDevicesView, HostSyncView } from '../../../../../shared/remoteHostSync';
import { STORE_IN_USE } from '../../../../../shared/remoteHostSentences';
import { HOST_SETUP_INTERRUPTS_TURNS, type HostSetupRun, type HostSetupState } from '../../../../../shared/remoteHostSetup';

/**
 * The real panel, with routes delivered through the atoms the way main's
 * broadcasts reach a window. Another window's action shows here only as a
 * new published route.
 */

const invoke = vi.fn();
let store: ReturnType<typeof createStore>;

function publish(route: Partial<HostRouteView> & Pick<HostRouteView, 'status'>): void {
  act(() => {
    store.set(hostRouteAtom('rh_1'), { routeId: 'rh_1', label: 'devbox', sshAlias: 'devbox', folders: [{ folderId: 'rh_1', path: '/srv/app', projectId: 'prj_1', registering: false }], outbox: 0, outboxPending: 0, outboxNoSession: 0, earlierHostsUnsent: false, retryActs: false, ...route });
  });
}

const replaced = (hostId: string, hostName?: string) => ({ status: { state: 'replacedHost', previousHostId: 'host_a', hostId, ...(hostName ? { hostName } : {}) } as HostRouteView['status'] });
const card = () => screen.getByTestId('remote-host-card');
const buttonNames = () => within(card()).queryAllByRole('button').filter((b) => !b.closest('.remote-host-folders')).map((b) => b.textContent);
/** The page's notices, newest first, with the role each is announced with. */
const noticeList = () => {
  const list = screen.queryByRole('list', { name: 'Notices' });
  return list ? within(list).queryAllByRole('listitem').map((li) => ({ text: li.querySelector('.remote-host-notice-text')!.textContent, role: li.querySelector('.remote-host-notice-text')!.getAttribute('role') })) : [];
};
const panel = () => <Provider store={store}><RemoteHostsPanel /></Provider>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const clickIn = (root: HTMLElement, name: string) => fireEvent.click(within(root).getByRole('button', { name }));

beforeEach(() => {
  store = createStore();
  invoke.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = { invoke, on: () => () => {} };
  store.set(hostRouteIdsAtom, ['rh_1']);
});
afterEach(() => cleanup());

describe('Remote hosts panel, two windows', () => {
  it('a confirmation open here goes when another window confirms, and the card keeps Remove, Retry after a later failure, and no stale confirmation', () => {
    publish(replaced('host_b'));
    render(<Provider store={store}><RemoteHostsPanel /></Provider>);
    fireEvent.click(within(card()).getByRole('button', { name: 'Use the new host' }));
    expect(within(card()).getByRole('group', { name: 'Use the new host for devbox' })).toBeDefined();
    // The other window confirmed: this window learns it as a ready route.
    publish({ status: { state: 'ready', binding: {} } as HostRouteView['status'] });
    expect(within(card()).queryByRole('group')).toBeNull();
    expect(buttonNames()).toEqual(['Remove']);
    // Later the route fails; main says Retry acts.
    publish({ status: { state: 'unreachable', since: 1 } as HostRouteView['status'], retryActs: true });
    expect(buttonNames()).toEqual(['Retry', 'Remove']);
    // And if it reaches a different host again, nothing is pre-confirmed: the person is asked afresh.
    publish(replaced('host_c'));
    expect(within(card()).queryByRole('group')).toBeNull();
    expect(buttonNames()).toEqual(['Use the new host', 'Remove']);
  });

  it('a replacement, a refusal and leaving the page: the card says only what is true now, outcomes are past-tense page notices, and none outlives the page', async () => {
    publish(replaced('host_b', 'build-b'));
    const first = render(panel());
    clickIn(card(), 'Use the new host');
    expect(within(card()).getByRole('group').textContent).toContain('it calls itself build-b');
    // C arrives while the confirmation for B is open: it closes, so C cannot be confirmed through B's confirmation.
    publish(replaced('host_c', 'build-c'));
    expect(within(card()).queryByRole('group')).toBeNull();
    expect(buttonNames()).toEqual(['Use the new host', 'Remove']);
    clickIn(card(), 'Use the new host');
    expect(within(card()).getByRole('group').textContent).toContain('it calls itself build-c');
    invoke.mockImplementationOnce(async () => {
      publish({ status: { state: 'ready', binding: {} } as HostRouteView['status'] });
      return { ok: true, hostId: 'host_c', keptUnconfirmed: 0 };
    });
    clickIn(within(card()).getByRole('group'), 'Use the new host');
    expect(invoke).toHaveBeenCalledWith('remote-hosts:confirm-replaced-host', 'rh_1', 'host_c');
    await waitFor(() => expect(noticeList()).toEqual([{ text: 'Switched devbox to the host that called itself build-c. The earlier host had confirmed every request.', role: 'status' }]));
    expect(card().textContent).not.toMatch(/Switched|Now using/);
    // D arrives: the card describes the replacement and offers its choice; nothing on it claims C or D is in use.
    publish(replaced('host_d', 'build-d'));
    expect(card().textContent).not.toMatch(/Switched|Now using|build-c/);
    expect(buttonNames()).toEqual(['Use the new host', 'Remove']);
    // Confirm D; meanwhile another window confirmed, and main refuses.
    clickIn(card(), 'Use the new host');
    invoke.mockImplementationOnce(async () => {
      publish({ status: { state: 'ready', binding: {} } as HostRouteView['status'] });
      return { ok: false, reason: 'differentHost', hostId: 'host_e', message: 'devbox had reached another host than the one confirmed.' };
    });
    clickIn(within(card()).getByRole('group'), 'Use the new host');
    await waitFor(() => expect(noticeList()[0]).toEqual({ text: 'Did not switch devbox: by then it had reached another host than the one you confirmed.', role: 'alert' }));
    expect(within(card()).queryByRole('alert')).toBeNull();
    expect(buttonNames()).toEqual(['Remove']);
    expect(screen.queryByText(/had reached another host than the one confirmed\./)).toBeNull();
    // Dismissing one leaves the other.
    clickIn(screen.getByRole('list', { name: 'Notices' }), 'Dismiss notice: Did not switch devbox: by then it had reached another host than the one you confirmed.');
    expect(noticeList().map((n) => n.text)).toEqual(['Switched devbox to the host that called itself build-c. The earlier host had confirmed every request.']);
    // Leaving the page and coming back: the notices were the page's own.
    first.unmount();
    render(panel());
    expect(noticeList()).toEqual([]);
  });

  it('a Retry that fails or finishes while a Remove runs leaves the Remove busy until it settles, and a finished Remove leaves nothing stuck', async () => {
    publish({ status: { state: 'unreachable', since: 1 } as HostRouteView['status'], retryActs: true });
    render(panel());
    invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'remote-hosts:retry': Error: That remote host is not configured."));
    clickIn(card(), 'Retry');
    await waitFor(() => expect(noticeList()[0]).toEqual({ text: 'Retrying devbox failed. The reason given was: “That remote host is not configured.”', role: 'alert' }));
    expect(buttonNames()).toEqual(['Retry', 'Remove']);
    const retry = deferred<unknown>();
    const removal = deferred<unknown>();
    invoke.mockImplementation((channel: string) => (channel === 'remote-hosts:retry' ? retry.promise : removal.promise));
    clickIn(card(), 'Retry');
    expect(buttonNames()).toEqual(['Retrying…', 'Remove']);
    clickIn(card(), 'Remove');
    clickIn(card(), 'Remove host');
    expect(buttonNames()).toEqual([]);
    await act(async () => { retry.resolve({}); });
    expect(buttonNames()).toEqual([]);
    expect(within(card()).getByText('Removing devbox…')).toBeDefined();
    await act(async () => { removal.resolve({ removed: true, keptUnconfirmed: 0, keptRecovered: 0 }); });
    // Main's removal normally takes the card away; until it arrives, nothing is stuck.
    expect(store.get(hostRouteActionAtom('rh_1'))).toBeNull();
    expect(buttonNames()).toEqual(['Retry', 'Remove']);
    expect(noticeList()[0]).toEqual({ text: 'Removed devbox.', role: 'status' });
  });

  it('S14: a switch in flight is described by what it is, not by the host the route reaches after it was asked', async () => {
    publish(replaced('host_b', 'build-b'));
    render(panel());
    clickIn(card(), 'Use the new host');
    const reply = deferred<unknown>();
    invoke.mockReturnValueOnce(reply.promise);
    clickIn(within(card()).getByRole('group'), 'Use the new host');
    expect(invoke).toHaveBeenCalledWith('remote-hosts:confirm-replaced-host', 'rh_1', 'host_b');
    // The route reaches C before the reply comes back.
    publish(replaced('host_c', 'build-c'));
    const busy = within(card()).getAllByRole('status').map((el) => el.textContent);
    expect(busy).toContain('Switching devbox…');
    expect(card().textContent).not.toMatch(/reaches now|build-c/);
    await act(async () => { reply.resolve({ ok: false, reason: 'differentHost', hostId: 'host_c', message: 'x' }); });
    expect(noticeList()[0].text).toBe('Did not switch devbox: by then it had reached another host than the one you confirmed.');
    expect(buttonNames()).toEqual(['Use the new host', 'Remove']);
  });

  it('S15: the store-in-use card says to retry only while Retry is on it (not while the Remove confirmation is open or a removal runs)', async () => {
    publish({ status: { state: 'storeUnavailable', message: STORE_IN_USE } as HostRouteView['status'], retryActs: true });
    render(panel());
    const line = () => card().querySelector('.remote-host-line')!.textContent;
    expect(line()).toBe(`${STORE_IN_USE} Quit it, then retry.`);
    expect(buttonNames()).toEqual(['Retry', 'Remove']);
    clickIn(card(), 'Remove');
    expect(buttonNames()).toEqual(['Remove host', 'Cancel']);
    expect(line()).toBe(`${STORE_IN_USE} Quit it.`);
    expect(card().textContent).not.toMatch(/retry/i);
    const removal = deferred<unknown>();
    invoke.mockReturnValueOnce(removal.promise);
    clickIn(card(), 'Remove host');
    expect(line()).toBe(`${STORE_IN_USE} Quit it.`);
    await act(async () => { removal.resolve({ removed: false, setAside: 1, cause: STORE_IN_USE }); });
    expect(line()).toBe(`${STORE_IN_USE} Quit it, then retry.`);
    expect(noticeList()[0]).toEqual({ text: expect.stringMatching(/^Removing devbox failed\. 1 request .* set aside .*Another Nimbalyst window or process/), role: 'alert' });
  });

  it('Copy says Copied under StrictMode and goes back after 1.5 s; a copy and a removal that finish after the page was left show nothing later', async () => {
    vi.useFakeTimers();
    try {
      const writeText = vi.fn();
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      publish({ status: { state: 'unreachable', since: 1, lastFailure: { code: 'authRefused', message: 'devbox refused the login.', action: 'Run "ssh devbox" in a terminal.', transient: false } } as HostRouteView['status'], retryActs: true });
      const strict = () => <React.StrictMode>{panel()}</React.StrictMode>;
      const first = render(strict());
      writeText.mockResolvedValueOnce(undefined);
      fireEvent.click(screen.getByRole('button', { name: 'Copy ssh devbox' }));
      await act(async () => {});
      expect(screen.getByRole('button', { name: 'Copy ssh devbox' }).textContent).toBe('Copied');
      act(() => { vi.advanceTimersByTime(1_500); });
      expect(screen.getByRole('button', { name: 'Copy ssh devbox' }).textContent).toBe('Copy');
      // A copy and a removal still running when the page is left.
      const copy = deferred<void>();
      writeText.mockReturnValueOnce(copy.promise);
      fireEvent.click(screen.getByRole('button', { name: 'Copy ssh devbox' }));
      const removal = deferred<unknown>();
      invoke.mockReturnValueOnce(removal.promise);
      clickIn(card(), 'Remove');
      clickIn(card(), 'Remove host');
      first.unmount();
      await act(async () => { copy.resolve(); removal.resolve({ removed: true, keptUnconfirmed: 1, keptRecovered: 0 }); });
      expect(vi.getTimerCount()).toBe(0);
      render(strict());
      expect(noticeList()).toEqual([]);
      // The removal released its running-call state when it finished; the card is not busy.
      expect(buttonNames()).toEqual(['Copy', 'Retry', 'Remove']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Remote hosts panel, setting up a machine', () => {
  const NO_COMMAND = { state: 'unreachable', since: 1, lastFailure: { code: 'commandNotFound', message: 'devbox has no command nimbalyst-node.' } } as HostRouteView['status'];
  const LOOK = { user: 'me', stateDir: '/home/me/.nimbalyst-node', installedVersion: null, missingAgents: [], programs: { claude: null, codex: null }, host: 'notServing', working: false, problem: { code: 'noNode', message: 'There is no Node on the PATH ssh commands get on devbox.' } } as unknown as HostSetupState['look'];
  const setupRun = (id: number, action: HostSetupRun['action'], state: HostSetupRun['state'], extra: Partial<HostSetupRun> = {}): HostSetupRun => ({ id, action, startedBy: 'person', state, steps: [{ step: 'look', state: 'done' }], lines: [], startedAt: 1, ...extra });
  const publishSetup = (state: Partial<HostSetupState>): void => {
    act(() => { store.set(hostSetupAtom('rh_1'), { routeId: 'rh_1', installed: null, expectedVersion: '0.1.0', run: null, look: null, lookStale: false, lookFailed: null, typedCommand: false, sharedWith: [], interruptsTurns: { ...HOST_SETUP_INTERRUPTS_TURNS }, ...state }); });
  };
  const calls = (channel: string) => invoke.mock.calls.filter(([c]) => c === channel);

  it('looks once by itself where there is no host command, hands the typed path to node to Set up, and says when it is done', async () => {
    invoke.mockImplementation(async (channel: string) => (channel === 'remote-hosts:setup' ? { ok: true, state: { run: setupRun(2, 'setup', 'running') } } : { ok: true }));
    publish({ status: NO_COMMAND, retryActs: true });
    render(<React.StrictMode>{panel()}</React.StrictMode>);
    expect(calls('remote-hosts:setup-look-by-itself')).toEqual([]);
    publishSetup({});
    expect(calls('remote-hosts:setup-look-by-itself')[0]).toEqual(['remote-hosts:setup-look-by-itself', 'rh_1']);
    publishSetup({ run: setupRun(1, 'look', 'running') });
    publishSetup({ run: setupRun(1, 'look', 'done'), look: LOOK });
    // Only main says whether it runs; the page never asks as the person.
    expect(calls('remote-hosts:setup-look')).toEqual([]);
    const said = card().textContent!;
    expect(said.indexOf('Set up installs the host')).toBeGreaterThan(said.indexOf('has no command nimbalyst-node'));
    expect(said.indexOf('Set up installs the host')).toBeLessThan(said.indexOf('remove this host and add it again'));
    fireEvent.change(within(card()).getByLabelText('Full path to node on that machine'), { target: { value: ' /opt/node ' } });
    clickIn(card(), 'Set up this host');
    expect(calls('remote-hosts:setup')).toEqual([['remote-hosts:setup', 'rh_1', { node: '/opt/node' }]]);
    await act(async () => {});
    publishSetup({ run: setupRun(2, 'setup', 'running'), look: LOOK });
    expect(noticeList()).toEqual([]);
    publishSetup({ run: setupRun(2, 'setup', 'done', { program: 'installed' }), look: LOOK, lookStale: true });
    expect(noticeList()).toEqual([{ text: 'Set up devbox: the host on that machine was installed and is running.', role: 'status' }]);
    // A later look or run is not announced again.
    publishSetup({ run: setupRun(3, 'update', 'done') });
    expect(noticeList()).toHaveLength(1);
  });

  it('looks again only when it is pressed, as the person, and says so when main does not begin', async () => {
    invoke.mockResolvedValue({ ok: false, reason: 'busy', message: 'Nimbalyst is already working on devbox for this entry.' });
    store.set(hostProvidersAtom('rh_1'), [{ provider: 'claude-code', installed: true, signIn: 'unknown' }]);
    publish({ status: { state: 'ready', binding: {} } as HostRouteView['status'], installed: { version: '0.1.0', at: 1 } });
    render(panel());
    const lookFailed = 'Could not connect to devbox.';
    publishSetup({ run: setupRun(1, 'look', 'failed'), lookFailed });
    expect(calls('remote-hosts:setup-look')).toEqual([]);
    clickIn(card(), 'Look again');
    expect(calls('remote-hosts:setup-look')).toEqual([['remote-hosts:setup-look', 'rh_1']]);
    await waitFor(() => expect(noticeList()).toEqual([{ text: 'Did not look at devbox: Nimbalyst is already working on devbox for this entry.', role: 'alert' }]));
    publishSetup({ run: setupRun(2, 'look', 'running'), lookFailed });
    publishSetup({ run: setupRun(2, 'look', 'failed'), lookFailed });
    expect(card().textContent).toContain('for the sign-in commands: Could not connect to devbox.');
    expect(calls('remote-hosts:setup-look')).toHaveLength(1);
  });

  it('removes without a word about uninstalling unless it was ticked, and keeps the host when the uninstall failed', async () => {
    publish({ status: { state: 'ready', binding: {} } as HostRouteView['status'], installed: { version: '0.1.0', at: 1 } });
    render(panel());
    invoke.mockResolvedValue({ removed: true, keptUnconfirmed: 0, keptRecovered: 0 });
    clickIn(card(), 'Remove');
    clickIn(card(), 'Remove host');
    await waitFor(() => expect(noticeList()[0].text).toBe('Removed devbox.'));
    expect(calls('remote-hosts:remove')).toEqual([['remote-hosts:remove', 'rh_1']]);
    invoke.mockResolvedValue({ removed: false, uninstall: 'failed', message: 'The host there is not ours.' });
    clickIn(card(), 'Remove');
    fireEvent.click(within(card()).getByRole('checkbox', { name: 'Also uninstall from devbox' }));
    clickIn(card(), 'Remove host');
    expect(calls('remote-hosts:remove').at(-1)).toEqual(['remote-hosts:remove', 'rh_1', { uninstall: true }]);
    await waitFor(() => expect(noticeList()[0]).toEqual({ text: 'Did not remove devbox, because uninstalling its host failed: The host there is not ours.', role: 'alert' }));
    // Ticked once is not ticked the next time.
    clickIn(card(), 'Remove');
    expect((within(card()).getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
  });
});

describe('Remote hosts panel, adding a host', () => {
  it('sends the single-line fields without the spaces around them, and the host command line as typed', async () => {
    store.set(hostRouteIdsAtom, []);
    invoke.mockResolvedValue({ ok: true, view: {} });
    render(<Provider store={store}><RemoteHostsPanel /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type(/^Name/, '  Dev box ');
    type(/^SSH destination/, 'me@devbox.example.com \n');
    type(/^Folder on the host/, '\t/srv/my app  ');
    type(/^Host command/, ' /opt/node  "/opt/my tools/n.js" ');
    type(/^State directory/, ' state ');
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith('remote-hosts:add', {
      label: 'Dev box',
      sshAlias: 'me@devbox.example.com',
      remoteFolder: '/srv/my app',
      remoteCommandText: ' /opt/node  "/opt/my tools/n.js" ',
      remoteStateDir: 'state',
    });
  });

  it('a refusal under a field goes when that field is edited, and one about no field goes on any edit', async () => {
    store.set(hostRouteIdsAtom, []);
    render(panel());
    const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    invoke.mockResolvedValueOnce({ ok: false, field: 'remoteFolder', message: 'Enter the folder as a full path on that machine, starting with / or ~/.' });
    type(/^SSH destination/, 'devbox');
    type(/^Folder on the host/, 'srv');
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/full path/));
    type(/^Name/, 'Dev');
    expect(screen.getByRole('alert').textContent).toMatch(/full path/);
    type(/^Folder on the host/, '/srv');
    expect(screen.queryByRole('alert')).toBeNull();
    invoke.mockResolvedValueOnce({ ok: false, message: 'Nimbalyst is quitting.' });
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Nimbalyst is quitting.'));
    type(/^Name/, 'Dev box');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the folders of a host', () => {
  it('adds one with main\'s reason under the field when it is refused, and removes one with a notice', async () => {
    publish({ status: { state: 'ready' } });
    render(panel());
    fireEvent.click(within(card()).getByText('Add a folder'));
    const field = () => within(card()).queryByLabelText('Folder on devbox') as HTMLInputElement | null;
    fireEvent.change(field()!, { target: { value: ' docs ' } });
    invoke.mockImplementation(async (channel: string) => (channel === 'remote-hosts:add-folder' ? { ok: false, field: 'remoteFolder', message: 'Enter the folder as a full path.' } : undefined));
    await act(async () => { fireEvent.click(within(card()).getByText('Add this folder')); });
    expect(within(card()).getByRole('alert').textContent).toBe('Enter the folder as a full path.');
    expect(field()!.value).toBe(' docs ');
    fireEvent.change(field()!, { target: { value: '/srv/docs' } });
    expect(within(card()).queryByRole('alert')).toBeNull();
    invoke.mockImplementation(async (channel: string) => (channel === 'remote-hosts:add-folder' ? { ok: true } : undefined));
    await act(async () => { fireEvent.click(within(card()).getByText('Add this folder')); });
    expect(invoke.mock.calls.filter(([channel]) => channel === 'remote-hosts:add-folder')).toEqual([['remote-hosts:add-folder', 'rh_1', { path: 'docs' }], ['remote-hosts:add-folder', 'rh_1', { path: '/srv/docs' }]]);
    expect(field()).toBeNull();

    await act(async () => { fireEvent.click(within(card()).getByLabelText('Remove folder /srv/app')); });
    expect(invoke).toHaveBeenCalledWith('remote-hosts:remove-folder', 'rh_1', 'rh_1');
    expect(document.body.textContent).toContain('Removed the folder /srv/app of devbox from this list.');
    expect(store.get(hostRouteActionAtom('rh_1'))).toBeNull();
  });
});

describe('Remote hosts panel, through Nimbalyst sync', () => {
  const sync = (more: Partial<HostSyncView>): HostSyncView => ({ state: 'ready', on: true, asksBeforeOff: false, devices: true, canAskToJoin: false, keyId: 'k1', ...more });
  const ready = { status: { state: 'ready', binding: {} } as HostRouteView['status'] };
  const account = (more: Partial<AccountSyncView> = {}) => act(() => { store.set(accountSyncAtom, { available: true, thisComputer: null, hosts: [], join: null, link: null, ...more }); });
  const mac = { key: 'key-mac', fingerprint: 'fp-mac', name: 'Mac', kind: 'desktop' as const, addedAt: 7, how: 'ssh' as const, connected: false, thisComputer: true };
  const devices = (more: Partial<HostDevicesView> = {}) => act(() => { store.set(hostDevicesAtom('rh_1'), { routeId: 'rh_1', devices: [mac], requests: [], code: null, asksBeforeRemoving: false, ...more }); });
  /** What was asked of main on one channel. */
  const asked = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(([, ...args]) => args);
  const reply = (replies: Record<string, unknown>) => invoke.mockImplementation(async (channel: string) => replies[channel]);
  /** Until main was asked that many times on the channel, and the page has what it answered. */
  const answered = (channel: string, times: number) => waitFor(() => { expect(asked(channel)).toHaveLength(times); expect(screen.queryAllByRole('button').filter((b) => b.closest('.remote-host-card') && (b as HTMLButtonElement).disabled)).toEqual([]); });

  it('Add sends the answer to the question only when it was drawn, and does not wait for the sign-in to be known', async () => {
    reply({ 'remote-hosts:add': { ok: true } });
    render(panel());
    // Not known yet: the form is the one there always was.
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    await waitFor(() => expect(asked('remote-hosts:add')).toHaveLength(1));
    expect(asked('remote-hosts:add')[0][0]).not.toHaveProperty('throughSync');
    account();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add host' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    await waitFor(() => expect(asked('remote-hosts:add')).toHaveLength(2));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add host' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('switch', { name: 'Also reach this host through Nimbalyst sync' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    await waitFor(() => expect(asked('remote-hosts:add')).toHaveLength(3));
    expect(asked('remote-hosts:add').slice(1).map(([input]) => input.throughSync)).toEqual([true, false]);
  });

  it('the switch goes off at once, except where main asks for a yes; then it is sent again with it, and who was not told is said', async () => {
    publish({ ...ready, sync: sync({}) });
    render(panel());
    const flip = () => fireEvent.click(within(card()).getByRole('switch'));
    reply({ 'remote-hosts:set-sync': { ok: true, hostTold: true, serviceTold: true } });
    flip();
    await answered('remote-hosts:set-sync', 1);
    expect(asked('remote-hosts:set-sync')).toEqual([['rh_1', { on: false }]]);
    expect([within(card()).queryByRole('group'), noticeList()]).toEqual([null, []]);

    publish({ ...ready, sync: sync({ state: 'inUse', asksBeforeOff: true }) });
    reply({ 'remote-hosts:set-sync': { ok: false, why: 'confirm' } });
    flip();
    await waitFor(() => expect(within(card()).queryByRole('group')).not.toBeNull());
    expect(noticeList()).toEqual([]);
    expect(buttonNames()).toEqual(expect.arrayContaining(['Turn off', 'Cancel']));
    reply({ 'remote-hosts:set-sync': { ok: true, hostTold: false, serviceTold: false } });
    clickIn(card(), 'Turn off');
    await waitFor(() => expect(noticeList()).toHaveLength(1));
    expect(asked('remote-hosts:set-sync').at(-1)).toEqual(['rh_1', { on: false, confirmed: true }]);
    expect(within(card()).queryByRole('group')).toBeNull();
    expect(noticeList()[0].text).toContain('on this computer only');
  });

  it('a device goes with one click, and the last one after a yes; a code that was used is said once and let go', async () => {
    publish({ ...ready, sync: sync({}) });
    devices();
    render(panel());
    clickIn(card(), 'Devices (1)');
    const remove = () => clickIn(card(), 'Remove Mac, fp-mac');
    reply({ 'remote-hosts:remove-device': { ok: true, removed: true, device: 'Mac' } });
    remove();
    await waitFor(() => expect(noticeList()).toHaveLength(1));
    expect(asked('remote-hosts:remove-device')).toEqual([['rh_1', { key: 'key-mac', addedAt: 7 }]]);
    expect(noticeList()[0].text).toBe('Removed this computer from devbox. Sessions over SSH are not affected.');
    devices({ asksBeforeRemoving: true });
    reply({ 'remote-hosts:remove-device': { ok: false, why: 'confirm' } });
    remove();
    await waitFor(() => expect(within(card()).queryByRole('group')).not.toBeNull());
    reply({ 'remote-hosts:remove-device': { ok: true, removed: true, device: 'Mac' } });
    clickIn(within(card()).getByRole('group'), 'Remove');
    await waitFor(() => expect(noticeList()).toHaveLength(2));
    expect(asked('remote-hosts:remove-device').at(-1)).toEqual(['rh_1', { key: 'key-mac', addedAt: 7, confirmed: true }]);

    const before = noticeList().length;
    // One with nothing to show for a name was let in all the same.
    devices({ code: { state: 'used', device: '', fingerprint: 'fp-new' } });
    devices({ code: { state: 'used', device: '', fingerprint: 'fp-new' } });
    await waitFor(() => expect(asked('remote-hosts:cancel-code')).toHaveLength(1));
    expect(noticeList().slice(0, noticeList().length - before).map((n) => n.text)).toEqual(['Added a computer (fp-new) to devbox with the code.']);
    expect(asked('remote-hosts:cancel-code')).toEqual([['rh_1']]);
  });

  it('a request is answered from the card, and an answer that came too late is said', async () => {
    publish({ ...ready, sync: sync({}) });
    devices({ requests: [{ requestId: 'r1', name: 'Laptop', fingerprint: 'fp', kind: 'desktop', code: 'K7M-2QX', endsAt: Date.now() + 60_000 }] });
    render(panel());
    reply({ 'remote-hosts:answer-join': { ok: true, outcome: 'approved' } });
    clickIn(card(), 'Allow');
    await answered('remote-hosts:answer-join', 1);
    expect([asked('remote-hosts:answer-join'), noticeList()]).toEqual([[['rh_1', { requestId: 'r1', allow: true }]], []]);
    clickIn(card(), 'Deny');
    await waitFor(() => expect(noticeList()).toHaveLength(1));
    expect(noticeList()[0].text).toBe('Laptop (fp) had already been let in to devbox from another device.');
  });

  it('a code is sent only once it was read as one, and what is said of a code is about the one in the field', async () => {
    account();
    render(panel());
    const field = screen.getByRole('textbox', { name: 'Code' });
    const first = deferred<unknown>();
    invoke.mockImplementation((channel: string, text: string) => (channel !== 'remote-hosts:read-code' ? Promise.resolve({ ok: true }) : text === 'half' ? first.promise : Promise.resolve({ ok: true, kind: 'terminal', name: 'lab-mini', fingerprint: 'fp-lab' })));
    fireEvent.change(field, { target: { value: 'half' } });
    clickIn(screen.getByRole('form', { name: 'Link a host with a code' }), 'Link this host');
    fireEvent.change(field, { target: { value: ' whole ' } });
    await screen.findByText('fp-lab');
    // The answer about the earlier text lands last.
    await act(async () => { first.resolve({ ok: false, why: 'incomplete' }); });
    expect(asked('remote-hosts:link')).toEqual([]);
    expect(screen.queryByText(/not a complete code/)).toBeNull();
    fireEvent.change(field, { target: { value: 'whole' } });
    await screen.findByText('fp-lab');
    clickIn(screen.getByRole('form', { name: 'Link a host with a code' }), 'Link this host');
    await waitFor(() => expect(asked('remote-hosts:link')).toEqual([['whole']]));
    account({ link: { kind: 'terminal', name: 'lab-mini', fingerprint: 'fp-lab', state: 'linked', routeId: 'rh_2' } });
    await waitFor(() => expect(noticeList()).toHaveLength(1));
    expect(noticeList()[0].text).toBe('Linked lab-mini.');
    expect((screen.getByRole('textbox', { name: 'Code' }) as HTMLInputElement).value).toBe('');
  });

  it('a removed host is asked from its own card, and one on the account from its short card', async () => {
    publish({ status: { state: 'unreachable', since: 1 } as HostRouteView['status'], sshAlias: null, retryActs: true, sync: sync({ state: 'removed', on: null, devices: false, canAskToJoin: true }) });
    account({ hosts: [{ keyId: 'k2', name: 'gpu-box', fingerprint: 'fp' }] });
    render(panel());
    reply({ 'remote-hosts:ask-to-join': { ok: true }, 'remote-hosts:confirm-join': { ok: true } });
    expect(buttonNames()).toEqual(['Ask to join', 'Remove']);
    clickIn(card(), 'Ask to join');
    await answered('remote-hosts:ask-to-join', 1);
    clickIn(screen.getByTestId('remote-host-account-card'), 'Ask to join');
    await answered('remote-hosts:ask-to-join', 2);
    expect(asked('remote-hosts:ask-to-join')).toEqual([['k1'], ['k2']]);
    account({ hosts: [{ keyId: 'k2', name: 'gpu-box', fingerprint: 'fp' }], join: { keyId: 'k2', name: 'gpu-box', state: 'allowed', code: 'K7M-2QX' } });
    clickIn(screen.getByTestId('remote-host-account-card'), 'No');
    await waitFor(() => expect(asked('remote-hosts:confirm-join')).toEqual([[false]]));
  });

  it('tells of devices others changed only while the page is open', () => {
    const notice = (id: number, device: string) => ({ id, routeId: 'rh_1', label: 'devbox', what: 'added' as const, device, fingerprint: `fp-${device}` });
    store.set(hostDeviceNoticesAtom, [notice(1, 'Before')]);
    render(panel());
    act(() => { store.set(hostDeviceNoticesAtom, [notice(1, 'Before'), notice(2, 'One'), notice(3, 'Two')]); });
    expect(noticeList().map((n) => n.text)).toEqual(['Two (fp-Two) was added to devbox.', 'One (fp-One) was added to devbox.']);
  });
});
