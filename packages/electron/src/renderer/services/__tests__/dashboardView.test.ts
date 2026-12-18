// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { mountDashboardView } from '../dashboardView';

const scope = { workspacePath: '/project', filePath: '/project/queue.dashboard.html' };
const CHANNEL = 'nimbalyst-dashboard';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function bridge(displays: Array<{ handle: string; url: string } | null>, reads: Record<string, unknown> = {}) {
  const calls: unknown[][] = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  let next = 0;
  return {
    calls,
    emit: (channel: string, payload: unknown) => listeners.get(channel)?.(payload),
    on: (channel: string, listener: (payload: unknown) => void) => { listeners.set(channel, listener); return () => undefined; },
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      calls.push([channel, ...args]);
      if (channel === 'dashboard:open') return displays[next++];
      if (channel === 'dashboard:read') return reads[args[1] as string] ?? { status: 'unavailable' };
      if (channel === 'dashboard:connect') return { handle: args[0], aliases: [] };
      return undefined;
    }),
  };
}

afterEach(() => { document.body.replaceChildren(); });

it('reviews prepared sources together without granting until confirmation, respecting source and field exclusions', async () => {
  const container = document.createElement('div');
  const ipc = bridge([{ handle: 'set', url: 'nim-preview://dashboard/shell?handle=set' }]);
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  const aliases = ['reviews', 'work', 'news'].map(alias => ({ alias, connectionLabel: alias.toUpperCase(), mode: 'none' }));
  const publish = async () => act(async () => ipc.emit('dashboard:access-state', { handle: 'set', aliases }));
  await publish();
  ipc.invoke.mockImplementation(async (channel, ...args) => {
    ipc.calls.push([channel, ...args]);
    if (channel === 'dashboard:choose-report') return {
      id: String(args[1]), fields: ['title', 'author'], path: '/local/' + args[1], target: null, intervalMs: 60000,
    };
    return undefined;
  });
  const click = async (selector: string) => act(async () => { container.querySelector<HTMLElement>(selector)!.click(); });
  await click('[data-testid="dashboard-connect"]');
  expect(ipc.calls.filter(([c]) => c === 'dashboard:choose-report')).toEqual(
    aliases.map(({ alias }) => ['dashboard:choose-report', 'set', alias, true]));
  expect(ipc.calls.some(([c]) => c === 'dashboard:grant')).toBe(false);
  await click('[data-connection="news"]');
  await click('[data-connection-fields="reviews"] [data-field="author"]');
  await publish();
  await click('[data-testid="dashboard-allow-selected"]');
  expect(ipc.calls.filter(([c]) => c === 'dashboard:grant')).toEqual([
    ['dashboard:grant', 'set', 'reviews', { mode: 'refresh', fields: ['title'], reviewId: 'reviews' }],
    ['dashboard:grant', 'set', 'work', { mode: 'refresh', fields: ['title', 'author'], reviewId: 'work' }],
  ]);
  expect(ipc.calls).toContainEqual(['dashboard:cancel-review', 'set', 'news']);
  await act(async () => view.dispose());
});

it('refreshes only recurring sources from the host toolbar and respects blocked or busy states', async () => {
  const container = document.createElement('div');
  const ipc = bridge([{ handle: 'live', url: 'nim-preview://dashboard/shell?handle=live' }]);
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  const publish = async (blocked = '', reading = false) => act(async () => {
    ipc.emit('dashboard:access-state', { handle: 'live', blocked, aliases:
      ['reviews', 'work', 'adoption', 'news'].map((alias, i) => ({
        alias, mode: ['refresh', 'once', 'refresh', 'none'][i], intervalMs: 60000, reading: !i && reading,
      })),
    });
  });
  const control = () => container.querySelector<HTMLButtonElement>('[data-testid="dashboard-refresh-all"]');
  await publish();
  expect(control()?.textContent).toBe('Refresh all');
  await act(async () => { control()!.click(); });
  expect(ipc.calls.filter(([channel]) => channel === 'dashboard:refresh')).toEqual([
    ['dashboard:refresh', 'live', 'reviews'], ['dashboard:refresh', 'live', 'adoption'],
  ]);
  await publish('', true);
  expect(control()?.disabled).toBe(true);
  await publish('Untrusted');
  expect(control()).toBeNull();
  await act(async () => view.dispose());
});

it('frames the bound shell URL with scripts only, under a host toolbar, and replaces the previous generation', async () => {
  const container = document.createElement('div');
  const ipc = bridge([
    { handle: 'one', url: 'nim-preview://dashboard/shell?handle=one' },
    { handle: 'two', url: 'nim-preview://dashboard/shell?handle=two' },
  ]);
  const first = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => first.ready);
  const frame = container.querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame.getAttribute('src')).toBe('nim-preview://dashboard/shell?handle=one');
  expect(frame.hasAttribute('srcdoc')).toBe(false);
  // The renderer names the file; main reads the bytes.
  expect(ipc.calls[0]).toEqual(['dashboard:open', scope]);
  expect(container.querySelector('[data-testid="dashboard-access-badge"]')?.textContent).toBe('Preview only');
  // The toolbar is outside the frame.
  expect(frame.contains(container.querySelector('[data-testid="dashboard-access-bar"]'))).toBe(false);

  const second = mountDashboardView(container, scope, {}, { bridge: ipc });
  expect(container.querySelectorAll('iframe')).toHaveLength(0);
  expect(ipc.calls).toContainEqual(['dashboard:close', 'one']);
  await act(() => second.ready);
  expect([...container.querySelectorAll('iframe')].map(node => node.getAttribute('src')))
    .toEqual(['nim-preview://dashboard/shell?handle=two']);
  second.dispose();
  expect(container.querySelector('iframe')).toBeNull();
  expect(ipc.calls).toContainEqual(['dashboard:close', 'two']);
});

it('closes a grant that arrives after dispose and reports a refused document', async () => {
  const container = document.createElement('div');
  const ipc = bridge([{ handle: 'late', url: 'nim-preview://dashboard/shell?handle=late' }, null]);
  const late = mountDashboardView(container, scope, {}, { bridge: ipc });
  late.dispose();
  await vi.waitFor(() => expect(ipc.calls).toContainEqual(['dashboard:close', 'late']));
  expect(container.querySelector('iframe')).toBeNull();

  const refused = mountDashboardView(container, scope, {}, { bridge: ipc });
  await expect(refused.ready).rejects.toThrow('cannot be previewed');
  expect(container.querySelector('iframe')).toBeNull();
});

it('relays only this frame\'s own page messages and forwards updates only for subscribed aliases', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const ok = { status: 'ok', sourceTime: '2026-12-18T08:00:00Z', complete: true, rows: [{ number: 42 }] };
  const ipc = bridge([{ handle: 'h', url: 'about:blank' }], { reviews: ok });
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  const frame = container.querySelector('iframe')!;
  const page = frame.contentWindow!;
  const posted = vi.spyOn(page, 'postMessage');
  const fromPage = (data: unknown, source: MessageEventSource | null = page, origin = 'null') =>
    window.dispatchEvent(new MessageEvent('message', { data, source, origin }));

  // Forged: another window, a non-opaque origin, the wrong channel, a bad alias.
  const sibling = document.createElement('iframe');
  document.body.appendChild(sibling);
  fromPage({ channel: CHANNEL, type: 'read', id: 1, alias: 'reviews' }, sibling.contentWindow);
  fromPage({ channel: CHANNEL, type: 'read', id: 2, alias: 'reviews' }, page, 'nim-preview://dashboard');
  fromPage({ channel: 'other', type: 'read', id: 3, alias: 'reviews' });
  expect(ipc.calls.filter(([channel]) => channel === 'dashboard:read')).toEqual([]);
  fromPage({ channel: CHANNEL, type: 'read', id: 4, alias: '../reviews' });
  await vi.waitFor(() => expect(posted).toHaveBeenCalledWith({ channel: CHANNEL, type: 'result', id: 4, snapshot: { status: 'unavailable' } }, '*'));

  fromPage({ channel: CHANNEL, type: 'read', id: 5, alias: 'reviews' });
  await vi.waitFor(() => expect(posted).toHaveBeenCalledWith({ channel: CHANNEL, type: 'result', id: 5, snapshot: ok }, '*'));
  expect(ipc.calls).toContainEqual(['dashboard:read', 'h', 'reviews']);

  ipc.emit('dashboard:snapshot', { handle: 'h', alias: 'reviews', snapshot: ok });
  expect(posted).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'update' }), '*');
  fromPage({ channel: CHANNEL, type: 'subscribe', alias: 'reviews' });
  ipc.emit('dashboard:snapshot', { handle: 'other-view', alias: 'reviews', snapshot: { status: 'ok', rows: [{ leaked: true }] } });
  ipc.emit('dashboard:snapshot', { handle: 'h', alias: 'reviews', snapshot: ok });
  expect(posted).toHaveBeenCalledWith({ channel: CHANNEL, type: 'update', alias: 'reviews', snapshot: ok }, '*');
  expect(JSON.stringify(posted.mock.calls)).not.toContain('leaked');
  view.dispose();
});

it('retires the frame and remounts without data when main tears down a changed source', async () => {
  const container = document.createElement('div');
  const ipc = bridge([
    { handle: 'old', url: 'nim-preview://dashboard/shell?handle=old' },
    { handle: 'new', url: 'nim-preview://dashboard/shell?handle=new' },
  ]);
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  // Another view's teardown is not this one's.
  ipc.emit('dashboard:access-changed', { handle: 'elsewhere', alias: 'reviews', notice: 'x' });
  expect(ipc.calls).not.toContainEqual(['dashboard:close', 'old']);

  await act(async () => { ipc.emit('dashboard:access-changed', { handle: 'old', alias: 'reviews', notice: 'The report now declares "b".' }); });
  await vi.waitFor(() => expect(container.querySelector('iframe')?.getAttribute('data-dashboard-handle')).toBe('new'));
  expect(ipc.calls).toContainEqual(['dashboard:close', 'old']);
  expect(container.querySelectorAll('iframe')).toHaveLength(1);
  expect(container.querySelector('[data-testid="dashboard-access-view-notice"]')?.textContent).toContain('The report now declares "b".');
  // A late event for the retired handle does nothing.
  ipc.emit('dashboard:access-changed', { handle: 'old', alias: 'reviews', notice: 'again' });
  expect(ipc.calls.filter(call => call[0] === 'dashboard:open')).toHaveLength(2);
  view.dispose();
});

it('destroys the frame and clears access state when main revokes the view, and reloads on request', async () => {
  const container = document.createElement('div');
  const ipc = bridge([
    { handle: 'live', url: 'nim-preview://dashboard/shell?handle=live' },
    null, // still turned off
    { handle: 'back', url: 'nim-preview://dashboard/shell?handle=back' },
  ]);
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  await act(async () => {
    ipc.emit('dashboard:access-state', { handle: 'live', aliases: [{ alias: 'reviews', mode: 'refresh', intervalMs: 1, stale: false, reading: false, fields: ['title'], report: { name: 'r.json', path: '/r.json' } }] });
  });
  expect(container.querySelector('[data-testid="dashboard-access-badge"]')?.textContent).toBe('Connected');

  await act(async () => { ipc.emit('dashboard:revoked', { handle: 'live', notice: 'The Dashboards extension was turned off.' }); });
  expect(container.querySelector('iframe')).toBeNull();
  expect(ipc.calls).toContainEqual(['dashboard:close', 'live']);
  expect(container.querySelector('[data-testid="dashboard-access-view-notice"]')?.textContent).toContain('turned off');
  expect(container.querySelector('[data-testid="dashboard-access-badge"]')?.textContent).toBe('Preview only');
  expect(container.querySelector('[data-testid="dashboard-access-source"]')).toBeNull();
  // A late event for the revoked handle does nothing.
  ipc.emit('dashboard:snapshot', { handle: 'live', alias: 'reviews', snapshot: { status: 'ok', rows: [] } });

  const reload = () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Reload dashboard')!;
  await act(async () => { reload().click(); });
  expect(container.querySelector('iframe')).toBeNull();
  await act(async () => { reload().click(); });
  await vi.waitFor(() => expect(container.querySelector('iframe')?.getAttribute('data-dashboard-handle')).toBe('back'));
  expect(reload()).toBeUndefined();
  view.dispose();
});

it('remounts a disconnected preview when main revokes a view for lost trust, and never shows Connected while blocked', async () => {
  const container = document.createElement('div');
  const ipc = bridge([
    { handle: 'trusted', url: 'nim-preview://dashboard/shell?handle=trusted' },
    { handle: 'preview', url: 'nim-preview://dashboard/shell?handle=preview' },
  ]);
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  await act(async () => {
    ipc.emit('dashboard:revoked', { handle: 'trusted', notice: 'Project trust was revoked.', remount: true });
  });
  await vi.waitFor(() => expect(container.querySelector('iframe')?.getAttribute('data-dashboard-handle')).toBe('preview'));
  expect(ipc.calls).toContainEqual(['dashboard:close', 'trusted']);
  expect(container.querySelector('[data-testid="dashboard-access-view-notice"]')?.textContent).toContain('trust was revoked');
  expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Reload dashboard')).toBe(false);

  // A saved grant that cannot be used while untrusted is not presented as connected.
  await act(async () => {
    ipc.emit('dashboard:access-state', { handle: 'preview', blocked: 'This project is not trusted.', aliases: [{ alias: 'reviews', mode: 'refresh', intervalMs: 1, stale: false, reading: false }] });
  });
  expect(container.querySelector('[data-testid="dashboard-access-badge"]')?.textContent).toBe('Preview only');
  expect(container.querySelector('[data-testid="dashboard-access-blocked"]')?.textContent).toContain('not trusted');
  view.dispose();
});

it('keeps an unchecked field unchecked when main republishes the same review, and resets only for a new review', async () => {
  const container = document.createElement('div');
  const ipc = bridge([{ handle: 'h', url: 'nim-preview://dashboard/shell?handle=h' }]);
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  const review = (id: string) => ({ id, name: 'r.json', path: '/r.json', fields: ['title', 'privateToken'], rowCount: 1, sourceTime: '2026-12-18T08:00:00Z', complete: true, intervalMs: 900000, target: null });
  const state = (reviewId: string, extra: unknown[] = []) => ({ handle: 'h', aliases: [
    { alias: 'reviews', mode: 'none', intervalMs: 900000, stale: false, reading: false, review: review(reviewId) }, ...extra] });
  const box = (field: string) => container.querySelector<HTMLInputElement>(`input[data-field="${field}"]`)!;

  await act(async () => { ipc.emit('dashboard:access-state', state('r1')); });
  await act(async () => { box('privateToken').click(); });
  expect(box('privateToken').checked).toBe(false);
  // The page asks for another alias: main republishes everything, with an equal but new review object.
  await act(async () => {
    ipc.emit('dashboard:access-state', state('r1', [{ alias: 'work', mode: 'none', intervalMs: 300000, stale: false, reading: false }]));
  });
  expect(box('privateToken').checked).toBe(false);
  const allowOnce = [...container.querySelectorAll('button')].find(button => button.textContent === 'Allow once')!;
  await act(async () => { allowOnce.click(); });
  expect(ipc.calls.find(call => call[0] === 'dashboard:grant')).toEqual(['dashboard:grant', 'h', 'reviews', { mode: 'once', fields: ['title'], reviewId: 'r1' }]);

  // A genuinely new review starts from every field again.
  await act(async () => { ipc.emit('dashboard:access-state', state('r2')); });
  expect(box('privateToken').checked).toBe(true);
  view.dispose();
});

it('dedupes page subscriptions, caps their aliases and counts their dispatch against the pending-read bound', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let releaseReads!: () => void;
  const held = new Promise<void>(resolve => { releaseReads = resolve; });
  const ipc = bridge([{ handle: 'h', url: 'about:blank' }]);
  const invoke = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
    if (channel === 'dashboard:read') { ipc.calls.push([channel, ...args]); await held; return { status: 'unavailable' }; }
    return invoke(channel, ...args);
  });
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  const page = container.querySelector('iframe')!.contentWindow!;
  const posted = vi.spyOn(page, 'postMessage');
  const fromPage = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data, source: page, origin: 'null' }));
  const reads = () => ipc.calls.filter(([channel]) => channel === 'dashboard:read');

  for (let index = 0; index < 50; index++) fromPage({ channel: CHANNEL, type: 'subscribe', alias: 'reviews' });
  await vi.waitFor(() => expect(reads()).toHaveLength(1));
  for (let index = 0; index < 40; index++) fromPage({ channel: CHANNEL, type: 'subscribe', alias: `a${index}` });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(reads().length).toBeLessThanOrEqual(16);
  // Subscriptions and reads share the bound: once it is full, a read is answered unavailable without dispatch.
  for (let index = 0; index < 40; index++) fromPage({ channel: CHANNEL, type: 'read', id: 100 + index, alias: 'reviews' });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(reads().length).toBeLessThanOrEqual(32);
  expect(posted).toHaveBeenCalledWith({ channel: CHANNEL, type: 'result', id: 139, snapshot: { status: 'unavailable' } }, '*');
  releaseReads();
  view.dispose();
});

it('clears an obsolete disconnect notice on reconnection, keeps other problems, labels unshared fields and lets the user close details', async () => {
  const container = document.createElement('div');
  const ipc = bridge([
    { handle: 'one', url: 'nim-preview://dashboard/shell?handle=one' },
    { handle: 'two', url: 'nim-preview://dashboard/shell?handle=two' },
  ]);
  const connectedState = {
    handle: 'two', blocked: undefined, aliases: [
      { alias: 'reviews', mode: 'refresh', intervalMs: 900000, stale: false, reading: false, fields: ['title'], report: { name: 'r.json', path: '/r.json' },
        excludedFields: ['login'], newFields: ['reviewState'] },
      { alias: 'work', mode: 'none', intervalMs: 300000, stale: false, reading: false, notice: 'The report path now points to a different file.' },
    ] };
  const invoke = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
    if (channel === 'dashboard:grant') { ipc.calls.push([channel, ...args]); return connectedState; }
    return invoke(channel, ...args);
  });
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  const text = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
  const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name);

  // Disconnect, which remounts with a notice.
  await act(async () => {
    ipc.emit('dashboard:access-state', { handle: 'one', aliases: [{ alias: 'reviews', mode: 'refresh', intervalMs: 900000, stale: false, reading: false, fields: ['title'], report: { name: 'r.json', path: '/r.json' } }] });
  });
  await act(async () => { (container.querySelector('[data-alias="reviews"]') as HTMLElement).click(); });
  await act(async () => { button('Disconnect')!.click(); });
  await vi.waitFor(() => expect(container.querySelector('iframe')?.getAttribute('data-dashboard-handle')).toBe('two'));
  expect(text('dashboard-access-view-notice')).toContain('Disconnected reviews');

  // Review and reconnect.
  await act(async () => {
    ipc.emit('dashboard:access-state', { handle: 'two', aliases: [{ alias: 'reviews', mode: 'none', intervalMs: 900000, stale: false, reading: false,
      review: { id: 'r9', name: 'r.json', path: '/r.json', fields: ['title', 'login'], rowCount: 1, sourceTime: '2026-12-18T08:00:00Z', complete: true, intervalMs: 900000, target: null } }] });
  });
  await act(async () => { container.querySelector<HTMLInputElement>('input[data-field="login"]')!.click(); });
  await act(async () => { button('Allow refresh')!.click(); });
  await vi.waitFor(() => expect(text('dashboard-access-badge')).toBe('Connected'));
  expect(text('dashboard-access-view-notice')).toBeNull();
  // The other source's own problem is still shown when opened.
  await act(async () => { (container.querySelector('[data-alias="work"]') as HTMLElement).click(); });
  expect(text('dashboard-access-notice')).toContain('different file');
  await act(async () => { (container.querySelector('[data-alias="reviews"]') as HTMLElement).click(); });
  expect(text('dashboard-access-excluded-fields')).toContain('login');
  expect(text('dashboard-access-excluded-fields')).not.toMatch(/new/i);
  expect(text('dashboard-access-new-fields')).toContain('reviewState');
  expect(text('dashboard-access-new-fields')).not.toContain('login');

  // Back to the page: the details close.
  await act(async () => { button('Hide details')!.click(); });
  expect(container.querySelector('[data-testid="dashboard-access-detail"]')).toBeNull();
  view.dispose();
});

it('labels unshared fields of a restored grant without claiming they are new', async () => {
  const container = document.createElement('div');
  const ipc = bridge([{ handle: 'h', url: 'nim-preview://dashboard/shell?handle=h' }]);
  const view = mountDashboardView(container, scope, {}, { bridge: ipc });
  await act(() => view.ready);
  await act(async () => {
    ipc.emit('dashboard:access-state', { handle: 'h', aliases: [{ alias: 'reviews', mode: 'refresh', intervalMs: 900000, stale: false, reading: false,
      fields: ['title'], report: { name: 'r.json', path: '/r.json' }, unsharedFields: ['login', 'reviewState'] }] });
  });
  await act(async () => { (container.querySelector('[data-alias="reviews"]') as HTMLElement).click(); });
  expect(container.querySelector('[data-testid="dashboard-access-unshared-fields"]')?.textContent).toContain('login, reviewState');
  expect(container.querySelector('[data-testid="dashboard-access-new-fields"]')).toBeNull();
  view.dispose();
});
