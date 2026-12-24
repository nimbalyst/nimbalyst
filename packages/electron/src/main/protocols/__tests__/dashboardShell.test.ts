// @vitest-environment node
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  request: undefined as undefined | ((details: Record<string, unknown>, callback: (reply: { cancel?: boolean }) => void) => void),
  urls: [] as string[],
  contentsCreated: undefined as undefined | ((event: unknown, contents: EventEmitter) => void),
}));
vi.mock('electron', async () => ({
  app: {
    ...(await import('../../../../test-stubs/privateUserData')).testApp,
    on: (name: string, listener: typeof mocks.contentsCreated) => {
      if (name === 'web-contents-created') mocks.contentsCreated = listener;
    },
  },
  net: { fetch: async (url: string) => new Response(await (await import('node:fs/promises')).readFile(new URL(url))) },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  session: {
    defaultSession: { webRequest: {
      onBeforeRequest: (filter: Electron.WebRequestFilter | null, callback: typeof mocks.request) => {
        mocks.urls = filter?.urls ?? [];
        mocks.request = callback ?? undefined;
      },
      onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn(),
    } },
  },
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => any) => { mocks.handlers.set(channel, handler); },
}));

import { installDashboardNavigationGuard, registerDashboardViews } from '../dashboardShell';
import { addNimPreviewWorkspaceRoot, encodeNimPreviewUrl, handleNimPreviewRequest } from '../nimPreviewProtocol';
import { createDashboardGrantStore } from '../../dashboards/dashboardGrantStore';
import { DASHBOARD_PAGE_BOOTSTRAP } from '../../dashboards/dashboardPageBootstrap';

type Child = { url: string; frameTreeNodeId: number; routingId: number; processId: number };
const top = { frames: [] as Child[], framesInSubtree: [] as Child[] };
const owner = Object.assign(new EventEmitter(), { id: 31, mainFrame: top, isDestroyed: () => false, send: vi.fn() });
const other = Object.assign(new EventEmitter(), { id: 32, mainFrame: { frames: [], framesInSubtree: [] }, isDestroyed: () => false, send: vi.fn() });
const event = { sender: owner, senderFrame: top };
let project = '';
const env = {
  enabled: true, chosen: '', reads: [] as string[], settingsChanged: () => undefined as void,
  /** Workspace path -> the project whose trust applies (a worktree resolves to its project). */
  trustRoot: new Map<string, string>(), untrusted: new Set<string>(), trustChanged: () => undefined as void,
  /** When set, report reads wait for it, to hold a read in flight. */
  gate: null as Promise<void> | null,
};
const worktree = { path: '', contents: Object.assign(new EventEmitter(), { id: 33, mainFrame: { frames: [] as Child[], framesInSubtree: [] as Child[] }, isDestroyed: () => false, send: vi.fn() }) };
const unrelated = { path: '', contents: Object.assign(new EventEmitter(), { id: 34, mainFrame: { frames: [] as Child[], framesInSubtree: [] as Child[] }, isDestroyed: () => false, send: vi.fn() }) };
const html = '<!DOCTYPE html><html><head><title>Queue</title></head><body><script>document.body.textContent = "ok"</script></body></html>';

beforeAll(async () => {
  project = await mkdtemp(join(tmpdir(), 'dashboard-shell-'));
  await mkdir(join(project, 'reports'));
  await writeFile(join(project, 'reports', 'queue.dashboard.html'), html);
  await writeFile(join(project, 'reports', 'Upper.DASHBOARD.HTML'), html);
  await writeFile(join(project, 'reports', 'plain.html'), '<p>plain</p>');
  await symlink(join(project, 'reports', 'queue.dashboard.html'), join(project, 'reports', 'alias.html'));
  addNimPreviewWorkspaceRoot(project);
  installDashboardNavigationGuard();
  await writeFile(join(project, 'reviews.json'), JSON.stringify({
    sourceTime: '2026-12-18T08:00:00Z', complete: true,
    rows: [{ kind: 'pr', number: 42, title: 'Review the update', url: 'https://github.com/example/demo/pull/42', waitingHours: 96 }],
  }));
  env.chosen = join(project, 'reviews.json');
  const store = createDashboardGrantStore(() => join(project, '.app-data', 'access.json'));
  worktree.path = await mkdtemp(join(tmpdir(), 'dashboard-worktree-'));
  unrelated.path = await mkdtemp(join(tmpdir(), 'dashboard-unrelated-'));
  for (const root of [worktree.path, unrelated.path]) await writeFile(join(root, 'queue.dashboard.html'), html);
  env.trustRoot.set(worktree.path, project);
  const owners = new Map<string, unknown>([[worktree.path, worktree.contents], [unrelated.path, unrelated.contents]]);
  registerDashboardViews(workspacePath => (workspacePath === project ? owner : owners.get(workspacePath)) as never, {
    store: () => store,
    chooseReport: async () => env.chosen,
    readReport: async (_workspace, path) => {
      env.reads.push(path);
      if (env.gate) await env.gate;
      return { ok: true, report: JSON.parse(await (await import('node:fs/promises')).readFile(path, 'utf8')) };
    },
    extensionEnabled: () => env.enabled,
    onExtensionSettingsChanged: listener => { env.settingsChanged = listener; },
    workspaceTrusted: async workspacePath => !env.untrusted.has(env.trustRoot.get(workspacePath) ?? workspacePath),
    onWorkspaceTrustChanged: listener => { env.trustChanged = listener; },
  });
});
afterAll(async () => {
  await rm(project, { recursive: true, force: true });
  for (const root of [worktree.path, unrelated.path]) await rm(root, { recursive: true, force: true });
});

async function open(filePath = join(project, 'reports', 'queue.dashboard.html'), sender = event, workspacePath = project) {
  return await mocks.handlers.get('dashboard:open')!(sender, { workspacePath, filePath }) as { handle: string; url: string } | null;
}

const call = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(event, ...args);


/** Grant `reviews` against its pending review, as the toolbar does. */
async function grantVia(send: (channel: string, handle: string, ...args: unknown[]) => Promise<any>, handle: string, request: Record<string, unknown>) {
  const state = await send('dashboard:access', handle) as { aliases: Array<{ alias: string; review?: { id: string } }> };
  const reviewId = state.aliases.find(item => item.alias === 'reviews')?.review?.id;
  return send('dashboard:grant', handle, 'reviews', { ...request, reviewId });
}

function admit(url: string, details: Record<string, unknown> = {}): boolean {
  let cancelled: boolean | undefined;
  mocks.request!({ id: 1, url, webContentsId: owner.id, resourceType: 'subFrame', ...details }, reply => {
    cancelled = reply.cancel === true;
  });
  return cancelled === false;
}

it('serves a dashboard once to its owner frame with a no-network sandbox policy', async () => {
  const view = await open();
  expect(view).not.toBeNull();
  expect(view!.url.startsWith('nim-preview://dashboard/shell?handle=')).toBe(true);

  // Only a subframe navigation from the owning window is admitted.
  expect(admit(view!.url, { resourceType: 'mainFrame' })).toBe(false);
  expect(admit(view!.url, { webContentsId: other.id })).toBe(false);
  expect(await (await handleNimPreviewRequest(new Request(view!.url))).status).toBe(404);
  expect(admit(view!.url)).toBe(true);

  const response = await handleNimPreviewRequest(new Request(view!.url));
  expect(response.status).toBe(200);
  // The authored bytes, with the host bootstrap at the start of <head>.
  const text = await response.text();
  expect(text.indexOf(DASHBOARD_PAGE_BOOTSTRAP)).toBe(html.indexOf('<head>') + '<head>'.length);
  expect(text.replace(DASHBOARD_PAGE_BOOTSTRAP, '')).toBe(html);
  const policy = response.headers.get('Content-Security-Policy')!;
  const directives = new Map(policy.split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const [name, ...values] = part.split(/\s+/);
    return [name, values] as const;
  }));
  expect(directives.get('sandbox')).toEqual(['allow-scripts']);
  expect(directives.get('default-src')).toEqual(["'none'"]);
  expect(directives.get('connect-src')).toEqual(["'none'"]);
  expect(directives.get('script-src')).toEqual(["'unsafe-inline'"]);
  for (const name of ['frame-src', 'worker-src', 'object-src', 'form-action', 'base-uri']) {
    expect(directives.get(name)).toEqual(["'none'"]);
  }
  expect(policy).not.toMatch(/https?:|unsafe-eval|allow-same-origin|allow-popups|allow-forms/);

  // A second load of the same handle, such as a reload, gets nothing.
  expect(admit(view!.url)).toBe(false);
  expect((await handleNimPreviewRequest(new Request(view!.url))).status).toBe(404);
  mocks.handlers.get('dashboard:close')!(event, view!.handle);
});

it('refuses non-dashboard paths, links out of the project, other projects, subframes and other windows', async () => {
  await symlink(join(tmpdir(), 'outside.dashboard.html'), join(project, 'reports', 'out.dashboard.html')).catch(() => undefined);
  await writeFile(join(tmpdir(), 'outside.dashboard.html'), html);
  await symlink(join(project, 'reports', 'plain.html'), join(project, 'reports', 'masked.dashboard.html')).catch(() => undefined);
  expect(await open(join(project, 'reports', 'plain.html'))).toBeNull();
  expect(await open(join(project, 'reports', 'out.dashboard.html'))).toBeNull();
  expect(await open(join(project, 'reports', 'masked.dashboard.html'))).toBeNull();
  expect(await open(join(tmpdir(), 'elsewhere.dashboard.html'))).toBeNull();
  expect(await open(join(project, '..', 'escape.dashboard.html'))).toBeNull();
  expect(await open(undefined, { sender: owner, senderFrame: {} } as never)).toBeNull();
  expect(await open(undefined, { sender: other, senderFrame: other.mainFrame } as never)).toBeNull();
  expect(await open(join(project, 'reports', 'Upper.DASHBOARD.HTML'))).not.toBeNull();
  await rm(join(tmpdir(), 'outside.dashboard.html'), { force: true });
});

it('does not admit a closed view', async () => {
  const view = (await open())!;
  mocks.handlers.get('dashboard:close')!(event, view.handle);
  expect(admit(view.url)).toBe(false);
});

/** Open, admit, serve and pin a view the way the renderer does. */
async function connected(filePath?: string) {
  const view = (await open(filePath))!;
  expect(admit(view.url)).toBe(true);
  expect((await handleNimPreviewRequest(new Request(view.url))).status).toBe(200);
  const child = { url: view.url, frameTreeNodeId: 70 + top.framesInSubtree.length, routingId: 5, processId: 9 };
  top.framesInSubtree.push(child);
  expect(await call('dashboard:connect', view.handle)).not.toBeNull();
  return { view, child };
}

it('delivers approved report rows only to the pinned live frame of the owner, and keeps access across an edit', async () => {
  const { view, child } = await connected();
  try {
    expect(await call('dashboard:read', view.handle, 'reviews')).toEqual({ status: 'unavailable' });
    expect(env.reads).toEqual([]);
    expect(await call('dashboard:choose-report', view.handle, 'reviews')).toMatchObject({ rowCount: 1 });
    await grantVia(call, view.handle, { mode: 'refresh', fields: ['number', 'title'] });
    expect(await call('dashboard:read', view.handle, 'reviews')).toEqual({
      status: 'ok', sourceTime: '2026-12-18T08:00:00Z', complete: true, rows: [{ number: 42, title: 'Review the update' }],
    });
    // Another window, a subframe sender, or a replaced document gets nothing.
    expect(await mocks.handlers.get('dashboard:read')!({ sender: other, senderFrame: other.mainFrame }, view.handle, 'reviews'))
      .toEqual({ status: 'unavailable' });
    expect(await mocks.handlers.get('dashboard:read')!({ sender: owner, senderFrame: child }, view.handle, 'reviews'))
      .toEqual({ status: 'unavailable' });
    child.frameTreeNodeId += 100;
    expect(await call('dashboard:read', view.handle, 'reviews')).toEqual({ status: 'unavailable' });
    child.frameTreeNodeId -= 100;
    env.enabled = false;
    expect(await call('dashboard:read', view.handle, 'reviews')).toEqual({ status: 'unavailable' });
    env.enabled = true;
    expect(await call('dashboard:read', view.handle, 'reviews')).toMatchObject({ status: 'ok' });

    // A reopened view reconnects, and so does one after an edit, flagged as changed.
    const again = await connected();
    expect(await call('dashboard:read', again.view.handle, 'reviews')).toMatchObject({ status: 'ok' });
    expect((await call('dashboard:access', again.view.handle) as { aliases: Array<{ changedSinceApproval?: boolean }> }).aliases[0].changedSinceApproval).toBeUndefined();
    await writeFile(join(project, 'reports', 'queue.dashboard.html'), html.replace('Queue', 'Queue edited'));
    const edited = await connected();
    expect(await call('dashboard:read', edited.view.handle, 'reviews')).toMatchObject({ status: 'ok' });
    expect(await call('dashboard:access', edited.view.handle)).toMatchObject({ aliases: [{ alias: 'reviews', mode: 'refresh', changedSinceApproval: true }] });
    await writeFile(join(project, 'reports', 'queue.dashboard.html'), html);
    for (const item of [again, edited]) mocks.handlers.get('dashboard:close')!(event, item.view.handle);
  } finally {
    mocks.handlers.get('dashboard:close')!(event, view.handle);
  }
  expect(await call('dashboard:read', view.handle, 'reviews')).toEqual({ status: 'unavailable' });
  // Snapshots bound for the page carry no local path; only the host toolbar's state does.
  const snapshots = owner.send.mock.calls.filter(([channel]) => channel === 'dashboard:snapshot');
  expect(snapshots.length).toBeGreaterThan(0);
  expect(JSON.stringify(snapshots)).not.toMatch(/reviews\.json|dashboard-shell-/);
});

it('blocks every navigation a dashboard frame starts or receives', () => {
  const contents = Object.assign(new EventEmitter(), { id: 40, mainFrame: { framesInSubtree: [] } });
  mocks.contentsCreated!({}, contents);
  const shell = 'nim-preview://dashboard/shell?handle=abc';
  const navigate = (frame: unknown, initiator?: unknown) => {
    const preventDefault = vi.fn();
    contents.emit('will-frame-navigate', { frame, initiator, preventDefault });
    return preventDefault.mock.calls.length > 0;
  };
  expect(navigate({ url: shell })).toBe(true);
  expect(navigate({ url: 'about:blank' }, { url: shell })).toBe(true);
  expect(navigate({ url: 'nim-preview://dashboard/shell' })).toBe(true);
  expect(navigate({ url: 'about:blank' }, { url: 'file:///app/index.html' })).toBe(false);
});

it('never serves a dashboard file through the general workspace preview', async () => {
  for (const name of ['queue.dashboard.html', 'Upper.DASHBOARD.HTML', 'alias.html']) {
    const response = await handleNimPreviewRequest(new Request(encodeNimPreviewUrl(project, `reports/${name}`)));
    expect(response.status, name).toBe(403);
    expect(await response.text()).not.toContain('<script>');
  }
  const plain = await handleNimPreviewRequest(new Request(encodeNimPreviewUrl(project, 'reports/plain.html')));
  expect(plain.status).toBe(200);
});

it('treats # and ? in a file name as part of the name, never as a URL fragment or query', async () => {
  const names = ['Queue#42.dashboard.html', ...(process.platform === 'win32' ? [] : ['Queue?42.dashboard.html'])];
  for (const name of names) {
    await writeFile(join(project, 'reports', name), html);
    // The general preview refuses it, like any other dashboard.
    const response = await handleNimPreviewRequest(new Request(encodeNimPreviewUrl(project, `reports/${name}`)));
    expect(response.status, name).toBe(403);
    expect(await response.text()).not.toContain('<script>');
    // The isolated viewer opens it.
    const view = await open(join(project, 'reports', name));
    expect(view, name).not.toBeNull();
    mocks.handlers.get('dashboard:close')!(event, view!.handle);
  }
  // Ordinary HTML with the same characters still previews.
  await writeFile(join(project, 'reports', 'Notes#1.html'), '<p>notes</p>');
  expect((await handleNimPreviewRequest(new Request(encodeNimPreviewUrl(project, 'reports/Notes#1.html')))).status).toBe(200);
});

it('retires every live view and clears its data when the extension is turned off', async () => {
  const { view } = await connected();
  await call('dashboard:choose-report', view.handle, 'reviews');
  await grantVia(call, view.handle, { mode: 'refresh', fields: ['number', 'title'] });
  expect(await call('dashboard:read', view.handle, 'reviews')).toMatchObject({ status: 'ok' });
  owner.send.mockClear();

  // Another setting changing while the extension stays on does nothing.
  env.settingsChanged();
  expect(owner.send).not.toHaveBeenCalledWith('dashboard:revoked', expect.anything());

  env.enabled = false;
  env.settingsChanged();
  expect(owner.send).toHaveBeenCalledWith('dashboard:revoked', { handle: view.handle, notice: expect.stringContaining('turned off') });
  // The view is gone in main: turning the extension back on does not revive it.
  env.enabled = true;
  env.settingsChanged();
  expect(await call('dashboard:read', view.handle, 'reviews')).toEqual({ status: 'unavailable' });
  expect(await call('dashboard:access', view.handle)).toBeNull();
  // A new view of the same bytes reconnects through the saved grant.
  const reopened = await connected();
  expect(await call('dashboard:read', reopened.view.handle, 'reviews')).toMatchObject({ status: 'ok' });
  mocks.handlers.get('dashboard:close')!(event, reopened.view.handle);
});

/** Open and pin a view in another window's workspace. */
async function connectedIn(target: typeof worktree) {
  const sender = { sender: target.contents, senderFrame: target.contents.mainFrame };
  const view = (await mocks.handlers.get('dashboard:open')!(sender, { workspacePath: target.path, filePath: join(target.path, 'queue.dashboard.html') }))!;
  expect(admit(view.url, { webContentsId: target.contents.id })).toBe(true);
  expect((await handleNimPreviewRequest(new Request(view.url))).status).toBe(200);
  target.contents.mainFrame.framesInSubtree.push({ url: view.url, frameTreeNodeId: 90 + target.contents.id, routingId: 5, processId: 9 });
  expect(await mocks.handlers.get('dashboard:connect')!(sender, view.handle)).not.toBeNull();
  const send = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(sender, view.handle, ...args);
  return { view, send };
}

it('clears views of a project and its worktree when trust is revoked, keeps an empty preview and other projects', async () => {
  const { view } = await connected();
  await call('dashboard:choose-report', view.handle, 'reviews');
  await grantVia(call, view.handle, { mode: 'refresh', fields: ['number', 'title'] });
  expect(await call('dashboard:read', view.handle, 'reviews')).toMatchObject({ status: 'ok' });
  const tree = await connectedIn(worktree);
  env.chosen = join(project, 'reviews.json');
  await tree.send('dashboard:choose-report', 'reviews');
  await grantVia((channel, _h, ...rest) => tree.send(channel, ...rest), tree.view.handle, { mode: 'once', fields: ['number'] });
  expect(await tree.send('dashboard:read', 'reviews')).toMatchObject({ status: 'ok' });
  const other = await connectedIn(unrelated);
  await other.send('dashboard:choose-report', 'reviews');
  await grantVia((channel, _h, ...rest) => other.send(channel, ...rest), other.view.handle, { mode: 'once', fields: ['number'] });
  // Another dashboard in the project with no grant: a disconnected preview.
  const preview = await connected(join(project, 'reports', 'Upper.DASHBOARD.HTML'));
  expect(await call('dashboard:read', preview.view.handle, 'work')).toEqual({ status: 'unavailable' });
  for (const contents of [owner, worktree.contents, unrelated.contents]) contents.send.mockClear();

  env.untrusted.add(project);
  env.trustChanged();
  await vi.waitFor(() => expect(owner.send).toHaveBeenCalledWith('dashboard:revoked', expect.objectContaining({ handle: view.handle, remount: true })));
  await vi.waitFor(() => expect(worktree.contents.send).toHaveBeenCalledWith('dashboard:revoked', expect.objectContaining({ handle: tree.view.handle, remount: true })));
  // Main dropped the data; the handles are gone.
  expect(await call('dashboard:read', view.handle, 'reviews')).toEqual({ status: 'unavailable' });
  expect(await tree.send('dashboard:read', 'reviews')).toEqual({ status: 'unavailable' });
  // The disconnected preview had nothing to clear and stays.
  expect(owner.send).not.toHaveBeenCalledWith('dashboard:revoked', expect.objectContaining({ handle: preview.view.handle }));
  expect(await call('dashboard:access', preview.view.handle)).toMatchObject({ blocked: expect.stringContaining('trust') });
  // Another project is untouched.
  expect(unrelated.contents.send).not.toHaveBeenCalledWith('dashboard:revoked', expect.anything());
  expect(await other.send('dashboard:read', 'reviews')).toMatchObject({ status: 'ok' });

  // A reopened view keeps the saved grant but reads nothing while untrusted.
  const reopened = await connected();
  const reads = env.reads.length;
  expect(await call('dashboard:read', reopened.view.handle, 'reviews')).toEqual({ status: 'unavailable' });
  await call('dashboard:refresh', reopened.view.handle, 'reviews');
  expect(env.reads.length).toBe(reads);
  env.untrusted.delete(project);
  env.trustChanged();
  await call('dashboard:refresh', reopened.view.handle, 'reviews');
  expect(await call('dashboard:read', reopened.view.handle, 'reviews')).toMatchObject({ status: 'ok' });
  for (const handle of [preview.view.handle, reopened.view.handle]) mocks.handlers.get('dashboard:close')!(event, handle);
  mocks.handlers.get('dashboard:close')!({ sender: unrelated.contents, senderFrame: unrelated.contents.mainFrame }, other.view.handle);
});

it('disconnecting in one view revokes the same source in every other live view of that document', async () => {
  const a = await connected();
  await call('dashboard:choose-report', a.view.handle, 'reviews');
  await grantVia(call, a.view.handle, { mode: 'refresh', fields: ['number', 'title'] });
  const b = await connected();
  expect(await call('dashboard:read', b.view.handle, 'reviews')).toMatchObject({ status: 'ok' });
  // A different dashboard with its own grant is not affected.
  const c = await connected(join(project, 'reports', 'Upper.DASHBOARD.HTML'));
  await call('dashboard:choose-report', c.view.handle, 'reviews');
  await grantVia(call, c.view.handle, { mode: 'once', fields: ['number'] });

  // B has a read in flight and is hidden when A disconnects.
  call('dashboard:visibility', b.view.handle, false);
  let release!: () => void;
  env.gate = new Promise(resolve => { release = resolve; });
  const reads = env.reads.length;
  const refreshing = call('dashboard:refresh', b.view.handle, 'reviews');
  await vi.waitFor(() => expect(env.reads.length).toBe(reads + 1));
  owner.send.mockClear();
  await call('dashboard:disconnect', a.view.handle, 'reviews');
  env.gate = null;
  release();
  await refreshing;

  expect(owner.send).toHaveBeenCalledWith('dashboard:access-changed', expect.objectContaining({ handle: b.view.handle, alias: 'reviews' }));
  const bSnapshots = owner.send.mock.calls.filter(([channel, payload]) => channel === 'dashboard:snapshot' && (payload as { handle: string }).handle === b.view.handle);
  expect(bSnapshots.every(([, payload]) => (payload as { snapshot: { status: string } }).snapshot.status === 'unavailable')).toBe(true);
  expect(await call('dashboard:read', b.view.handle, 'reviews')).toEqual({ status: 'unavailable' });
  // Becoming visible again reads nothing.
  call('dashboard:visibility', b.view.handle, true);
  await call('dashboard:refresh', b.view.handle, 'reviews');
  expect(env.reads.length).toBe(reads + 1);
  expect(owner.send).not.toHaveBeenCalledWith('dashboard:access-changed', expect.objectContaining({ handle: c.view.handle }));
  expect(await call('dashboard:read', c.view.handle, 'reviews')).toMatchObject({ status: 'ok' });
  for (const item of [a, b, c]) mocks.handlers.get('dashboard:close')!(event, item.view.handle);
});
