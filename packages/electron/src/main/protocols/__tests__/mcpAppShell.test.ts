// @vitest-environment node
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { parse } from 'parse5';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeMcpAppCapture, mcpAppRecords } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import type { McpAppCall, McpAppDisplay } from '../../../shared/mcpAppDisplay';
import { MCP_APP_SESSIONS_ENDED, MCP_APP_THEME_UPDATE, MCP_APP_WHEEL } from '../../../shared/mcpAppDisplay';
import { applySessionArchivePin } from '../../mcp/sessionBoardArchivePin';
import { createPGLiteSessionStore } from '../../services/PGLiteSessionStore';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  getProvider: vi.fn(),
  openExternal: vi.fn(),
  on: vi.fn(),
  resolveHost: vi.fn<(host: string) => Promise<Electron.ResolvedHost>>(),
  request: undefined as undefined | ((details: Record<string, unknown>, callback: (reply: unknown) => void) => void),
  urls: [] as string[],
  sendUrls: [] as string[],
  beforeSend: undefined as undefined | ((details: { id: number }, reply: (result: unknown) => void) => void),
  headers: undefined as undefined | ((details: { id: number }, reply: (result: unknown) => void) => void),
  responseUrls: [] as string[],
  completed: undefined as undefined | ((details: { id: number }) => void),
  error: undefined as undefined | ((details: { id: number }) => void),
}));
vi.mock('electron', async () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: owner }] },
  app: {
    ...(await import('../../../../test-stubs/privateUserData')).testApp,
    on: mocks.on,
  },
  session: {
    defaultSession: { resolveHost: mocks.resolveHost, webRequest: {
      onBeforeRequest: (filter: Electron.WebRequestFilter | null, callback: typeof mocks.request) => {
        mocks.urls = filter?.urls ?? [];
        mocks.request = callback;
      },
      onBeforeSendHeaders: (filter: Electron.WebRequestFilter | null, callback: typeof mocks.beforeSend) => {
        mocks.sendUrls = filter?.urls ?? [];
        mocks.beforeSend = callback;
      },
      onHeadersReceived: (filter: Electron.WebRequestFilter | null, callback: typeof mocks.headers) => {
        mocks.responseUrls = filter?.urls ?? [];
        mocks.headers = callback;
      },
      onCompleted: (_filter: Electron.WebRequestFilter | null, callback: typeof mocks.completed) => { mocks.completed = callback; },
      onErrorOccurred: (_filter: Electron.WebRequestFilter | null, callback: typeof mocks.error) => { mocks.error = callback; },
    } },
  },
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => any) => { mocks.handlers.set(channel, handler); },
}));
vi.mock('@nimbalyst/runtime/ai/server/ProviderFactory', () => ({
  ProviderFactory: { getProvider: mocks.getProvider },
}));
vi.mock('../../utils/systemShell', () => ({
  systemShell: { openExternal: mocks.openExternal },
}));
vi.mock('parse5', async importOriginal => {
  const original = await importOriginal<typeof import('parse5')>();
  return { ...original, parse: vi.fn(original.parse) };
});

import { installMcpAppNavigationGuard, MCP_APP_WHEEL_FORWARDER, mcpAppShellResponse, registerMcpAppDisplay } from '../mcpAppShell';
import { NO_WEBRTC_SCRIPT } from '../noWebRtc';
import { defaultSessionRequestGuards } from '../defaultSessionRequestGuards';

const top = {
  frames: [] as Array<{ url: string; frameTreeNodeId: number }>,
  framesInSubtree: [] as Array<{ url: string; frameTreeNodeId: number; processId: number; routingId: number }>,
};
const owner = Object.assign(new EventEmitter(), { id: 12, mainFrame: top, isDestroyed: () => false, send: vi.fn() });
const event = { sender: owner, senderFrame: top };
const scope = (callId: string, sessionId = 's'): McpAppCall => ({
  workspacePath: '/project', sessionId, toolName: 'mcp__fixture__show', callId,
});
beforeAll(() => registerMcpAppDisplay(() => owner as never));
beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }));
afterEach(() => {
  vi.advanceTimersByTime(2_001);
  vi.useRealTimers();
});

function setupNetworkFrame(sessionId: string, transport: 'remote' | 'stdio') {
  const callId = transport;
  const call = scope(callId, sessionId);
  const entry = mcpAppRecords.begin(call, Symbol())!;
  mcpAppRecords.publish(entry, {
    ...call, serverName: 'fixture', serverIdentity: 'test-server', serverTransport: transport, resourceUri: 'ui://fixture/view',
    html: '<p>Test</p>', input: {}, result: { content: [] },
    csp: { connectDomains: ['https://resolved.example.test', 'wss://*.allowed.example.test'],
      resourceDomains: ['https://assets.example.test'] },
  });
  const display = mocks.handlers.get('mcp-app:open')!(event, call) as McpAppDisplay;
  mocks.request!({ url: display.url, webContentsId: owner.id, resourceType: 'subFrame' }, vi.fn());
  expect(mcpAppShellResponse(new URL(display.url))?.status).toBe(200);
  return display.url;
}

it('opens only HTTP(S) links through the system opener for the bound live frame', async () => {
  const sessionId = 'app-link';
  const call = scope('remote', sessionId);
  const url = setupNetworkFrame(sessionId, 'remote');
  const handle = new URL(url).searchParams.get('handle')!;
  const openLink = mocks.handlers.get('mcp-app:open-link');
  mocks.openExternal.mockReset().mockResolvedValue(undefined);
  try {
    expect(openLink).toBeTypeOf('function');
    const link = 'https://127.0.0.1:4130/guide';
    top.frames = [{ url, frameTreeNodeId: 74 }];
    await expect(openLink!(event, call, handle, link)).rejects.toThrow('revoked');
    expect(mocks.handlers.get('mcp-app:connect')!(event, call, handle)).not.toBeNull();
    await expect(openLink!(event, call, handle, link)).resolves.toBeUndefined();
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(link);
    for (const target of ['file:///tmp/secret', 'javascript:void(0)', 'nimbalyst://session', 'custom:destination', '/relative']) {
      await expect(openLink!(event, call, handle, target)).rejects.toThrow('HTTP');
    }
    await expect(openLink!({ ...event, senderFrame: {} }, call, handle, link)).rejects.toThrow('revoked');
    mocks.handlers.get('mcp-app:close')!(event, call, handle);
    await expect(openLink!(event, call, handle, link)).rejects.toThrow('revoked');
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
  } finally {
    mcpAppRecords.revokeSession(sessionId);
    top.frames = [];
  }
});

it('parses a record once when reopening its shell with a different theme', async () => {
  const call = scope('theme-reopen', 'theme-reopen-session');
  const html = '<!DOCTYPE html><p>Reopen this app</p>';
  const entry = mcpAppRecords.begin(call, Symbol())!;
  mcpAppRecords.publish(entry, {
    ...call, serverName: 'fixture', serverIdentity: 'test-server', serverTransport: 'stdio',
    resourceUri: 'ui://fixture/view', html, input: {}, result: { content: [] },
  });
  const open = mocks.handlers.get('mcp-app:open')!;
  const close = mocks.handlers.get('mcp-app:close')!;
  try {
    const handles: string[] = [];
    for (const theme of ['dark', 'light']) {
      const display = open(event, call, theme) as McpAppDisplay;
      handles.push(display.handle);
      mocks.request!({ url: display.url, webContentsId: owner.id, resourceType: 'subFrame' }, vi.fn());
      const response = mcpAppShellResponse(new URL(display.url))!;
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(`<meta name="color-scheme" content="${theme}">`);
      close(event, call, display.handle);
    }
    expect(new Set(handles).size).toBe(2);
    expect(vi.mocked(parse).mock.calls.filter(([source]) => source === html)).toHaveLength(1);
  } finally {
    mcpAppRecords.revokeSession(call.sessionId);
  }
});

it('returns only saved transcript text for an inert tab owned by this project', async () => {
  const get = vi.spyOn(AISessionsRepository, 'get').mockResolvedValue({
    workspacePath: '/project', provider: 'claude-code',
  } as NonNullable<Awaited<ReturnType<typeof AISessionsRepository.get>>>);
  const lookup = vi.fn().mockResolvedValue({
    payload: { mcpServer: 'fixture', result: 'Transcript text', arguments: { private: true } },
  });
  const getTranscript = vi.spyOn(TranscriptMigrationRepository, 'getService').mockReturnValue({
    findToolCallByProviderId: lookup,
  } as unknown as ReturnType<typeof TranscriptMigrationRepository.getService>);
  try {
    const reference = { sessionId: 'inert', callId: 'saved-call' };
    const result = mocks.handlers.get('mcp-app:tab-result')!;
    expect(mcpAppRecords.get(reference.sessionId, reference.callId)).toBeUndefined();
    expect(await result(event, '/other-project', reference)).toBeNull();
    expect(await result({ ...event, senderFrame: {} }, '/project', reference)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(await result(event, '/project', reference)).toEqual({ serverName: 'fixture', resultText: 'Transcript text' });
    expect(lookup).toHaveBeenCalledWith('inert', 'saved-call', 'claude-code');
  } finally {
    get.mockRestore();
    getTranscript.mockRestore();
  }
});

it('returns an app-visible tool result to the bound frame', async () => {
  const call = scope('action', 'action-session');
  const entry = mcpAppRecords.begin(call, Symbol())!;
  mcpAppRecords.publish(entry, {
    ...call, serverName: 'fixture', serverIdentity: 'test-server', serverTransport: 'stdio',
    resourceUri: 'ui://fixture/view', html: '<p>Test</p>', input: {}, result: { content: [] },
  });
  const result = { content: [{ type: 'text', text: 'Private result' }], structuredContent: { marker: true } };
  const callAppTool = vi.fn().mockResolvedValue(result);
  mocks.getProvider.mockReturnValue({ supportsMcpAppTools: () => true, callAppTool });
  try {
    const display = mocks.handlers.get('mcp-app:open')!(event, call) as McpAppDisplay;
    expect(display.serverTools).toBe(true);
    mocks.request!({ url: display.url, webContentsId: owner.id, resourceType: 'subFrame' }, vi.fn());
    expect(mcpAppShellResponse(new URL(display.url))?.status).toBe(200);
    top.frames = [{ url: display.url, frameTreeNodeId: 444 }];
    expect(mocks.handlers.get('mcp-app:connect')!(event, call, display.handle)).not.toBeNull();
    const invoke = mocks.handlers.get('mcp-app:call-tool');
    expect(invoke).toBeTypeOf('function');
    expect(await invoke!(event, call, display.handle, { name: 'app_only', arguments: {} })).toEqual(result);
    expect(callAppTool).toHaveBeenCalledOnce();
    await expect(invoke!(event, call, display.handle, { name: 'app_only', arguments: { text: 'x'.repeat(65_536) } }))
      .rejects.toThrow('oversized');
    await expect(invoke!({ ...event, senderFrame: {} }, call, display.handle, { name: 'app_only' })).rejects.toThrow('revoked');
    top.frames[0] = { url: display.url, frameTreeNodeId: 445 };
    await expect(invoke!(event, call, display.handle, { name: 'app_only' })).rejects.toThrow('revoked');
    top.frames[0] = { url: display.url, frameTreeNodeId: 444 };
    mcpAppRecords.revokeSession(call.sessionId);
    await expect(invoke!(event, call, display.handle, { name: 'app_only' })).rejects.toThrow('revoked');
    expect(callAppTool).toHaveBeenCalledOnce();
  } finally {
    mcpAppRecords.revokeSession(call.sessionId);
    mocks.getProvider.mockReset();
    top.frames = [];
  }
});

it('keeps records display-only without a capable provider and refuses historical calls', async () => {
  const call = scope('stdio', 'display-only');
  const url = setupNetworkFrame(call.sessionId, 'stdio');
  const open = mocks.handlers.get('mcp-app:open')!;
  const display = open(event, call) as McpAppDisplay;
  expect(display.serverTools).toBe(false);
  top.frames = [{ url, frameTreeNodeId: 460 }];
  try {
    expect(mocks.handlers.get('mcp-app:connect')!(event, call, display.handle)).not.toBeNull();
    const invoke = mocks.handlers.get('mcp-app:call-tool')!;
    await expect(invoke(event, call, display.handle, { name: 'app_only' })).rejects.toThrow('unavailable');
    await expect(invoke(event, scope('previous-call', call.sessionId), display.handle, { name: 'app_only' }))
      .rejects.toThrow('revoked');
    expect(open(event, scope('previous-call', call.sessionId))).toBeNull();
  } finally {
    mcpAppRecords.revokeSession(call.sessionId);
    top.frames = [];
  }
});

const addresses = (...ips: string[]): Electron.ResolvedHost => ({
  endpoints: ips.map(address => ({ address, family: address.includes(':') ? 'ipv6' : 'ipv4' })),
});

let nextId = 0;
function request(source: string | null, url = 'https://resolved.example.test/path', id = ++nextId) {
  return new Promise(resolve => mocks.request!({
    id, url, webContentsId: owner.id, initiatorOrigin: 'null', frame: source && { url: source },
  }, resolve));
}

function matchesFilter(url: string, patterns: string[]) {
  return patterns.some(pattern => pattern === '<all_urls>' || url.startsWith(pattern.split('*')[0]));
}

it('binds each shell response and private payload to its own app, window and first frame generation', async () => {
  const other = { ...owner, id: 13 };
  const open = mocks.handlers.get('mcp-app:open')!;
  const connect = mocks.handlers.get('mcp-app:connect')!;
  const shellRequest = (display: McpAppDisplay, webContentsId: number, resourceType = 'subFrame') => {
    const callback = vi.fn();
    mocks.request!({ url: display.url, webContentsId, resourceType }, callback);
    return callback.mock.calls[0][0];
  };

  for (const [callId, domain, serverTransport] of [
    ['first', 'https://first.test', 'remote'], ['second', 'https://second.test', 'stdio'],
  ] as const) {
    const call = scope(callId);
    const entry = mcpAppRecords.begin(call, Symbol())!;
    mcpAppRecords.publish(entry, {
      ...call, serverName: 'fixture', serverIdentity: 'test-server', serverTransport, resourceUri: 'ui://fixture/view',
      html: callId === 'first' ? '<!DOCTYPE html><html><head data-fixture><title>App</title></head><p>first</p>'
        : '\uFEFF<!DOCTYPE html><meta name="color-scheme" content="only light"><p>second</p>',
      csp: { connectDomains: [domain] }, input: { callId },
      result: { content: [{ type: 'text', text: 'Visible text' }] },
    });
  }

  const first = open(event, scope('first'), 'dark') as McpAppDisplay;
  const second = open(event, scope('second')) as McpAppDisplay;
  expect(first.handle).not.toBe(second.handle);
  expect(open({ ...event, sender: other }, scope('first'))).toBeNull();
  expect(open({ ...event, senderFrame: {} }, scope('first'))).toBeNull();
  expect(shellRequest(first, other.id)).toEqual({ cancel: true });
  expect(shellRequest(first, owner.id, 'mainFrame')).toEqual({ cancel: true });
  expect(mcpAppShellResponse(new URL(first.url))?.status).toBe(404);

  expect(shellRequest(first, owner.id)).toEqual({});
  expect(shellRequest(second, owner.id)).toEqual({});
  const firstPage = mcpAppShellResponse(new URL(first.url))!;
  const secondPage = mcpAppShellResponse(new URL(second.url))!;
  const html = await firstPage.text();
  const declaration = html.match(/<meta name="color-scheme" content="(light|dark)"><script>([\s\S]*?)<\/script>/);
  expect(declaration).not.toBeNull();
  const [injected, content, bootstrap] = declaration!;
  expect(html.replace(injected, '').replace(NO_WEBRTC_SCRIPT, '').replace(MCP_APP_WHEEL_FORWARDER, '')).toBe('<!DOCTYPE html><html><head data-fixture><title>App</title></head><p>first</p>');
  const scheme = { content };
  const guestWindow = Object.assign(new EventTarget(), { parent: {} });
  runInNewContext(bootstrap, {
    window: guestWindow,
    document: { currentScript: { previousElementSibling: scheme } },
  });
  const sendTheme = (theme: string, source: object | null) => guestWindow.dispatchEvent(
    Object.assign(new Event('message'), { data: { type: MCP_APP_THEME_UPDATE, theme }, source }),
  );
  expect(scheme.content).toBe('dark');
  sendTheme('light', null);
  expect(scheme.content).toBe('dark');
  sendTheme('auto', guestWindow.parent);
  expect(scheme.content).toBe('dark');
  sendTheme('light', guestWindow.parent);
  expect(scheme.content).toBe('light');
  // Response.text() strips the leading UTF-8 BOM.
  expect(await secondPage.text()).toBe(`<!DOCTYPE html>${NO_WEBRTC_SCRIPT}${MCP_APP_WHEEL_FORWARDER}<meta name="color-scheme" content="only light"><p>second</p>`);
  expect(firstPage.headers.get('Content-Security-Policy')).toContain('connect-src https://first.test;');
  expect(firstPage.headers.get('Content-Security-Policy')).not.toContain('second.test');
  expect(secondPage.headers.get('Content-Security-Policy')).toContain('connect-src https://second.test;');
  expect(secondPage.headers.get('Content-Security-Policy')).not.toContain('first.test');
  expect(mcpAppShellResponse(new URL(first.url))?.status).toBe(404);
  expect(shellRequest(first, owner.id)).toEqual({ cancel: true });

  top.frames = [{ url: first.url, frameTreeNodeId: 111 }, { url: second.url, frameTreeNodeId: 222 }];
  expect(connect(event, scope('second'), first.handle)).toBeNull();
  expect(connect(event, scope('first'), first.handle)).toMatchObject({ input: { callId: 'first' } });
  top.frames[0] = { url: first.url, frameTreeNodeId: 333 };
  expect(connect(event, scope('first'), first.handle)).toBeNull();

  mcpAppRecords.revokeSession('s');
  expect(connect(event, scope('second'), second.handle)).toBeNull();
  expect(owner.send).toHaveBeenCalledWith('mcp-app:changed', {
    sessionId: 's', callId: 'second', handle: second.handle,
  });
});

it('checks each remote request with the session resolver and leaves stdio and other frames alone', async () => {
  const remote = setupNetworkFrame('network', 'remote');
  const stdio = setupNetworkFrame('network', 'stdio');
  mocks.resolveHost.mockClear()
    .mockResolvedValueOnce(addresses('93.184.215.14'))
    .mockResolvedValueOnce(addresses('93.184.215.14', '::ffff:127.0.0.1'))
    .mockRejectedValueOnce(new Error('DNS error'));
  expect(await request(stdio)).toEqual({});
  expect(await request('https://renderer.example.test')).toEqual({});
  expect(mocks.resolveHost).not.toHaveBeenCalled();
  expect(await request(remote)).toEqual({});
  mocks.completed?.({ id: nextId });
  expect(await request(remote)).toEqual({ cancel: true });
  mocks.error?.({ id: nextId });
  expect(await request(remote, 'wss://child.example.test/socket')).toEqual({ cancel: true });
  mocks.error?.({ id: nextId });
  expect(await request(`${remote}#changed`)).toEqual({ cancel: true });
  expect(mocks.resolveHost.mock.calls).toEqual([
    ['resolved.example.test'], ['resolved.example.test'], ['child.example.test'],
  ]);
  mcpAppRecords.revokeSession('network');
  expect(await request(remote)).toEqual({ cancel: true });
});

it('delivers zero ordinary requests to main before a remote shell opens and after the last grace period', async () => {
  const deliverOrdinaryRequests = async () => {
    let delivered = 0;
    for (let index = 0; index < 20; index++) {
      const url = `https://renderer.example.test/image-${index}`;
      if (matchesFilter(url, mocks.urls)) {
        delivered++;
        expect(await request('https://renderer.example.test', url)).toEqual({});
      }
    }
    return delivered;
  };
  setupNetworkFrame('idle-stdio', 'stdio');
  expect(await deliverOrdinaryRequests()).toBe(0);
  expect(mocks.responseUrls).toEqual([]);
  setupNetworkFrame('active-one', 'remote');
  setupNetworkFrame('active-two', 'remote');
  expect(await deliverOrdinaryRequests()).toBe(20);
  mcpAppRecords.revokeSession('active-one');
  vi.advanceTimersByTime(2_001);
  expect(await deliverOrdinaryRequests()).toBe(20);
  mcpAppRecords.revokeSession('active-two');
  expect(await deliverOrdinaryRequests()).toBe(20);
  vi.advanceTimersByTime(2_001);
  expect(await deliverOrdinaryRequests()).toBe(0);
  expect(mocks.responseUrls).toEqual([]);
  mcpAppRecords.revokeSession('idle-stdio');
});

it('delivers zero ordinary requests to either blocking header hook while a remote app has a protected request', async () => {
  const remote = setupNetworkFrame('open-header-filters', 'remote');
  const protectedId = ++nextId;
  mocks.resolveHost.mockResolvedValueOnce(addresses('93.184.215.14'));
  expect(await request(remote, undefined, protectedId)).toEqual({});
  try {
    const beforeSend = vi.fn(mocks.beforeSend);
    const headers = vi.fn(mocks.headers);
    for (let index = 0; index < 20; index++) {
      const url = `https://renderer.example.test/image-${index}`;
      const id = ++nextId;
      if (matchesFilter(url, mocks.sendUrls)) beforeSend({ id }, vi.fn());
      if (matchesFilter(url, mocks.responseUrls)) headers({ id }, vi.fn());
    }
    expect(beforeSend).not.toHaveBeenCalled();
    expect(headers).not.toHaveBeenCalled();
    expect(mocks.sendUrls).toEqual(['https://resolved.example.test/*']);
    expect(mocks.responseUrls).toEqual(['https://resolved.example.test/*']);
  } finally {
    mocks.completed?.({ id: protectedId });
    mcpAppRecords.revokeSession('open-header-filters');
  }
});

it('cancels an approved redirect followed to another declared host after its shell grace expires', async () => {
  const remote = setupNetworkFrame('late-redirect', 'remote');
  const id = ++nextId;
  mocks.resolveHost.mockResolvedValueOnce(addresses('93.184.215.14'));
  expect(await request(remote, undefined, id)).toEqual({});
  const approved = vi.fn();
  mocks.headers?.({ id }, approved);
  expect(approved).toHaveBeenCalledExactlyOnceWith({});
  mcpAppRecords.revokeSession('late-redirect');
  vi.advanceTimersByTime(2_001);
  const redirect = 'https://assets.example.test/redirect-target';
  try {
    const decision = matchesFilter(redirect, mocks.urls) ? await request(null, redirect, id) : undefined;
    expect(decision).toEqual({ cancel: true });
  } finally {
    mocks.error?.({ id });
  }
  expect(matchesFilter(redirect, mocks.urls)).toBe(false);
});

it('cancels an unattributed DNS check before a public answer that arrives after retirement grace', async () => {
  setupNetworkFrame('pending-null-frame', 'remote');
  const id = ++nextId;
  const resolution = Promise.withResolvers<Electron.ResolvedHost>();
  mocks.resolveHost.mockClear().mockReturnValueOnce(resolution.promise);
  const reply = vi.fn();
  mocks.request!({
    id, url: 'https://resolved.example.test/path', frame: null, webContentsId: owner.id, initiatorOrigin: 'null',
  }, reply);
  expect(mocks.resolveHost).toHaveBeenCalledTimes(1);
  mcpAppRecords.revokeSession('pending-null-frame');
  await vi.advanceTimersByTimeAsync(2_001);
  const repliesBeforeAnswer = reply.mock.calls.slice();
  resolution.resolve(addresses('93.184.215.14'));
  await vi.advanceTimersByTimeAsync(0);
  mocks.error?.({ id });
  expect(reply).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  expect(repliesBeforeAnswer).toEqual([[{ cancel: true }]]);
});

it('lets a main-process request through while an app DNS check for the same host is pending', async () => {
  const sessionId = 'main-process-during-dns';
  setupNetworkFrame(sessionId, 'remote');
  const resolution = Promise.withResolvers<Electron.ResolvedHost>();
  mocks.resolveHost.mockClear().mockReturnValue(resolution.promise);
  const appRequest = request(null);
  const id = ++nextId;
  const reply = vi.fn();
  mocks.request!({ id, url: 'https://resolved.example.test/path', frame: null }, reply);
  const repliesBeforeRetirement = reply.mock.calls.slice();
  mcpAppRecords.revokeSession(sessionId);
  await expect(appRequest).resolves.toEqual({ cancel: true });
  resolution.resolve(addresses('93.184.215.14'));
  await resolution.promise;
  await vi.advanceTimersByTimeAsync(0);
  mocks.completed?.({ id });
  expect(repliesBeforeRetirement).toEqual([[{}]]);
  expect(reply).toHaveBeenCalledExactlyOnceWith({});
  expect(mocks.resolveHost).toHaveBeenCalledTimes(1);
});

it('allows main-process response headers after a remote app using the same host retires', async () => {
  const sessionId = 'main-process-before-headers';
  setupNetworkFrame(sessionId, 'remote');
  mocks.resolveHost.mockClear().mockResolvedValue(addresses('93.184.215.14'));
  const appId = ++nextId;
  const mainId = ++nextId;
  expect(await request(null, undefined, appId)).toEqual({});
  const mainRequest = await new Promise(resolve => mocks.request!({
    id: mainId, url: 'https://resolved.example.test/path', frame: null,
  }, resolve));
  expect(mainRequest).toEqual({});
  mcpAppRecords.revokeSession(sessionId);
  const mainReply = vi.fn();
  const appReply = vi.fn();
  mocks.headers?.({ id: mainId }, mainReply);
  mocks.completed?.({ id: mainId });
  mocks.headers?.({ id: appId }, appReply);
  expect(mainReply).toHaveBeenCalledExactlyOnceWith({});
  expect(appReply).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  expect(mocks.resolveHost).toHaveBeenCalledTimes(1);
});

it('skips frame-less requests with missing or non-opaque initiators or a foreign window', async () => {
  const sessionId = 'unrelated-window-or-origin';
  setupNetworkFrame(sessionId, 'remote');
  mocks.resolveHost.mockClear().mockResolvedValue(addresses('127.0.0.1'));
  const foreign = [
    { webContentsId: owner.id, initiatorOrigin: 'https://renderer.example.test' },
    { webContentsId: owner.id },
    { webContentsId: owner.id + 1, initiatorOrigin: 'null' },
  ];
  try {
    for (const attribution of foreign) {
      const id = ++nextId;
      const decision = await new Promise(resolve => mocks.request!({
        id, url: 'https://resolved.example.test/path', frame: null, ...attribution,
      }, resolve));
      expect(decision).toEqual({});
    }
    expect(mocks.resolveHost).not.toHaveBeenCalled();
  } finally {
    mcpAppRecords.revokeSession(sessionId);
  }
});

it.each([
  { outcome: 'allows a public destination', address: '93.184.215.14', decision: {} },
  { outcome: 'cancels a loopback destination', address: '127.0.0.1', decision: { cancel: true } },
])('checks an opaque request without a frame or window ID and $outcome', async ({ address, decision }) => {
  const sessionId = 'opaque-without-window';
  setupNetworkFrame(sessionId, 'remote');
  mocks.resolveHost.mockClear().mockResolvedValueOnce(addresses(address));
  const id = ++nextId;
  try {
    const reply = await new Promise(resolve => mocks.request!({
      id, url: 'https://resolved.example.test/path', frame: null, initiatorOrigin: 'null',
    }, resolve));
    expect(reply).toEqual(decision);
    expect(mocks.resolveHost).toHaveBeenCalledExactlyOnceWith('resolved.example.test');
  } finally {
    mocks.resolveHost.mockReset();
    mocks.completed?.({ id });
    mcpAppRecords.revokeSession(sessionId);
  }
});

it('keeps ownership across redirects without a frame and checks declared hosts when attribution is missing', async () => {
  const remote = setupNetworkFrame('attribution', 'remote');
  mocks.resolveHost.mockClear().mockResolvedValue(addresses('127.0.0.1'))
    .mockResolvedValueOnce(addresses('93.184.215.14'))
    .mockResolvedValueOnce(addresses('93.184.215.14'));
  const missingFrameId = ++nextId;
  const changedFrameId = ++nextId;
  expect(await request(remote, undefined, missingFrameId)).toEqual({});
  expect(await request(remote, undefined, changedFrameId)).toEqual({});
  expect(await request(null, 'https://redirect.example.test/path', missingFrameId)).toEqual({ cancel: true });
  expect(await request('https://unrelated.example.test', 'https://another.example.test/path', changedFrameId)).toEqual({ cancel: true });
  expect(await request(null, 'https://redirect.example.test/path', missingFrameId)).toEqual({});
  expect(await request(null)).toEqual({ cancel: true });
  expect(await request(null, 'wss://child.allowed.example.test/socket')).toEqual({ cancel: true });
  expect(await request(null, 'https://assets.example.test/image')).toEqual({ cancel: true });
  expect(await request(null, 'wss://notallowed.example.test/socket')).toEqual({});
  expect(await request(null, 'wss://allowed.example.test/socket')).toEqual({});
  expect(mocks.resolveHost.mock.calls.flat()).toEqual([
    'resolved.example.test', 'resolved.example.test', 'redirect.example.test', 'another.example.test', 'resolved.example.test',
    'child.allowed.example.test', 'assets.example.test',
  ]);
  mcpAppRecords.revokeSession('attribution');
  expect(await request(null)).toEqual({ cancel: true });
});

it('cancels held checks immediately on retirement and rejects headers from an already released request', async () => {
  const remote = setupNetworkFrame('retirement', 'remote');
  const unsentId = ++nextId;
  const releasedId = ++nextId;
  mocks.resolveHost.mockResolvedValueOnce(addresses('93.184.215.14'));
  expect(await request(remote, undefined, unsentId)).toEqual({});
  mocks.resolveHost.mockResolvedValueOnce(addresses('93.184.215.14'));
  expect(await request(remote, undefined, releasedId)).toEqual({});
  const resolution = Promise.withResolvers<Electron.ResolvedHost>();
  mocks.resolveHost.mockReturnValueOnce(resolution.promise);
  const waitingId = ++nextId;
  const waiting = request(remote, 'https://pending.example.test/path', waitingId);
  mcpAppRecords.revokeSession('retirement');
  await expect(waiting).resolves.toEqual({ cancel: true });
  const beforeSendReply = vi.fn();
  mocks.beforeSend?.({ id: unsentId }, beforeSendReply);
  expect(beforeSendReply).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  mocks.error?.({ id: waitingId });
  resolution.resolve(addresses('93.184.215.14'));
  vi.advanceTimersByTime(2_001);
  expect(matchesFilter('https://redirect.example.test/path', mocks.urls)).toBe(true);
  expect(mocks.responseUrls).toEqual(['https://resolved.example.test/*']);
  const reply = vi.fn();
  mocks.headers?.({ id: releasedId }, reply);
  expect(reply).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  mocks.error?.({ id: releasedId });
  expect(mocks.responseUrls).toEqual([]);
  expect(mocks.urls).toEqual(['nim-preview://mcp-app/*']);
});

it('moves both header filters to the protected redirect host and releases them on completion', async () => {
  const remote = setupNetworkFrame('redirect-filters', 'remote');
  const id = ++nextId;
  mocks.resolveHost.mockResolvedValueOnce(addresses('93.184.215.14'))
    .mockResolvedValueOnce(addresses('93.184.215.15'));
  expect(await request(remote, undefined, id)).toEqual({});
  const destination = 'https://assets.example.test/image';
  expect(await request(null, destination, id)).toEqual({});
  expect(mocks.sendUrls).toEqual(['https://assets.example.test/*']);
  expect(mocks.responseUrls).toEqual(['https://assets.example.test/*']);
  mocks.completed?.({ id });
  expect(mocks.sendUrls).toEqual([]);
  expect(mocks.responseUrls).toEqual([]);
  expect(mocks.completed).toBeUndefined();
  expect(mocks.error).toBeUndefined();
  mcpAppRecords.revokeSession('redirect-filters');
});

it('coalesces twenty concurrent hostname checks and resolves the next request again', async () => {
  const remote = setupNetworkFrame('coalescing', 'remote');
  const resolution = Promise.withResolvers<Electron.ResolvedHost>();
  mocks.resolveHost.mockClear().mockReturnValueOnce(resolution.promise)
    .mockRejectedValueOnce(new Error('DNS error'));
  const requests = Array.from({ length: 20 }, () => {
    const id = ++nextId;
    return { id, reply: request(remote, undefined, id) };
  });
  expect(mocks.resolveHost).toHaveBeenCalledTimes(1);
  resolution.resolve(addresses('93.184.215.14'));
  for (const { id, reply } of requests) {
    expect(await reply).toEqual({});
    mocks.completed?.({ id });
  }
  expect(await request(remote)).toEqual({ cancel: true });
  mocks.error?.({ id: nextId });
  expect(mocks.resolveHost).toHaveBeenCalledTimes(2);
  mcpAppRecords.revokeSession('coalescing');
});

it('rejects a second registration of the shell request guard', () => {
  const original = mocks.request;
  expect(() => registerMcpAppDisplay(() => owner as never)).toThrow('already registered: mcp-app-shell');
  expect(mocks.request).toBe(original);
});

it('rejects duplicate guard names at each network request stage', () => {
  const name = 'remote-mcp-app-network';
  for (const register of [
    defaultSessionRequestGuards.beforeRequest,
    defaultSessionRequestGuards.beforeSendHeaders,
    defaultSessionRequestGuards.headersReceived,
  ]) {
    expect(() => register(name, { urls: [], shouldCancel: () => false })).toThrow('already registered');
  }
  for (const register of [defaultSessionRequestGuards.completed, defaultSessionRequestGuards.errorOccurred]) {
    expect(() => register(name, { urls: [], observe: vi.fn() })).toThrow('already registered');
  }
});

it('revokes retained and pending apps on committed self-archive without destroying the provider', async () => {
  const sessionId = 'self-archiving';
  const uri = 'ui://fixture/app';
  const resource = { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>app</p>' }] };
  let resolveResource!: (reply: typeof resource) => void;
  const readMcpResource = vi.fn(async () => resource)
    .mockImplementationOnce(async () => resource)
    .mockImplementationOnce(() => new Promise(resolve => { resolveResource = resolve; }));
  const capture = new ClaudeMcpAppCapture(mcpAppRecords, scope('ready', sessionId), {
    mcpServerStatus: async () => [{ name: 'fixture', status: 'connected', tools: [{ name: 'show', _meta: { ui: { resourceUri: uri } } }] }],
    readMcpResource,
  });
  capture.observe({ type: 'system', subtype: 'init', capabilities: ['mcp_tool_ui_meta_v1', 'mcp_read_resource_v1'] });
  const observeCall = (id: string) => {
    capture.observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__fixture__show' }] } });
    capture.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'Visible text' }] } });
  };
  observeCall('ready');
  await capture.settle();
  const call = scope('ready', sessionId);
  const open = mocks.handlers.get('mcp-app:open')!;
  const connect = mocks.handlers.get('mcp-app:connect')!;
  const display = open(event, call) as McpAppDisplay;
  mocks.request!({ url: display.url, webContentsId: owner.id, resourceType: 'subFrame' }, vi.fn());
  expect(mcpAppShellResponse(new URL(display.url))?.status).toBe(200);
  top.frames = [{ url: display.url, frameTreeNodeId: 71 }];
  expect(connect(event, call, display.handle)).toBeDefined();
  observeCall('pending');
  await vi.waitFor(() => expect(readMcpResource).toHaveBeenCalledTimes(2));
  const childId = 'archived-descendant';
  const db = {
    query: vi.fn(async (sql: string) => ({
      rows: sql.includes('SELECT id FROM session_subtree') ? [{ id: sessionId }, { id: childId }] : [{ id: sessionId }],
    })),
    runTransaction: vi.fn(async () => {}),
  };
  const store = createPGLiteSessionStore(db as never);
  const destroyProvider = vi.fn();
  try {
    await applySessionArchivePin({
      getSession: async () => ({ workspacePath: '/project' }),
      updateMetadata: (id, update) => store.updateMetadata(id, update),
      readSubtreeIds: async () => [sessionId],
      destroyProvider,
      broadcast: vi.fn(),
    }, { archived: true, callerSessionId: sessionId, sessionId, workspaceId: '/project' });
    expect(db.runTransaction).toHaveBeenCalledOnce();
    expect(destroyProvider).not.toHaveBeenCalled();
    expect(connect(event, call, display.handle)).toBeNull();
    expect(owner.send).toHaveBeenCalledWith('mcp-app:changed', { sessionId, callId: 'ready', handle: display.handle });
    expect(owner.send).toHaveBeenCalledWith(MCP_APP_SESSIONS_ENDED, [sessionId, childId]);
    resolveResource(resource);
    observeCall('after-archive');
    await capture.settle();
    expect(mcpAppRecords.get(sessionId, 'pending')).toBeUndefined();
    expect(mcpAppRecords.get(sessionId, 'after-archive')).toBeUndefined();
    expect(readMcpResource).toHaveBeenCalledTimes(2);
  } finally {
    resolveResource(resource);
    mcpAppRecords.revokeSession(sessionId);
  }
});

it('publishes MCP App cleanup after a committed session deletion', async () => {
  const sessionId = 'deleted-app-origin';
  const db = {
    query: vi.fn(async (sql: string) => ({
      rows: sql.includes('SELECT id, workspace_id, parent_session_id')
        ? [{ id: sessionId, workspace_id: '/project', parent_session_id: null }] : [],
    })),
    runTransaction: vi.fn().mockRejectedValueOnce(new Error('transaction failed')).mockResolvedValueOnce(undefined),
  };
  const store = createPGLiteSessionStore(db as never);
  await expect(store.delete(sessionId)).rejects.toThrow('transaction failed');
  expect(owner.send).not.toHaveBeenCalledWith(MCP_APP_SESSIONS_ENDED, [sessionId]);
  await store.delete(sessionId);
  expect(owner.send).toHaveBeenCalledWith(MCP_APP_SESSIONS_ENDED, [sessionId]);
});

it('blocks a redirect by bound frame id and retires in-page navigations via Electron events', () => {
  installMcpAppNavigationGuard();
  mocks.on.mock.calls.at(-1)?.[1](null, owner);
  for (const method of ['will-redirect', 'did-navigate-in-page']) {
    const call = scope(method, 'navigation');
    const entry = mcpAppRecords.begin(call, Symbol())!;
    mcpAppRecords.publish(entry, {
      ...call, serverName: 'fixture', serverIdentity: 'server', serverTransport: 'remote', resourceUri: 'ui://fixture/app',
      html: '<p>app</p>', input: {}, result: { content: [] },
    });
    const display = mocks.handlers.get('mcp-app:open')!(event, call) as McpAppDisplay;
    mocks.request!({ url: display.url, webContentsId: owner.id, resourceType: 'subFrame' }, vi.fn());
    mcpAppShellResponse(new URL(display.url));
    const frame = { url: display.url, frameTreeNodeId: 30, processId: 2, routingId: 3 };
    top.frames = [frame];
    expect(mocks.handlers.get('mcp-app:connect')!(event, call, display.handle)).not.toBeNull();
    // After navigation starts, lookup must use the frame id after the URL changes.
    frame.url += '#new';
    if (method === 'will-redirect') {
      const redirect = { frame, preventDefault: vi.fn() };
      owner.emit(method, redirect);
      expect(redirect.preventDefault).toHaveBeenCalledOnce();
    } else {
      top.framesInSubtree = [frame];
      owner.emit(method, {}, frame.url, false, frame.processId, frame.routingId);
    }
    expect(mcpAppRecords.get(call.sessionId, call.callId)).toBeUndefined();
  }
});

it('forwards only the wheel the app cannot use to the host', () => {
  const bootstrap = MCP_APP_WHEEL_FORWARDER.replace(/^<script>|<\/script>$/g, '');
  const post = vi.fn();
  const root = { scrollTop: 0, clientHeight: 400, scrollHeight: 400 };
  const inner = { nodeType: 1, parentElement: null, scrollTop: 0, clientHeight: 100, scrollHeight: 300, overflowY: 'auto' };
  const guestWindow = Object.assign(new EventTarget(), { parent: { postMessage: post } });
  runInNewContext(bootstrap, {
    window: guestWindow, document: { scrollingElement: root },
    getComputedStyle: (el: { overflowY?: string }) => ({ overflowY: el.overflowY ?? 'visible' }),
  });
  const wheel = (deltaY: number, target: object | null = null, extra: object = {}) => {
    const event = Object.assign(new Event('wheel', { cancelable: true }), { deltaY, deltaMode: 0, ctrlKey: false, ...extra });
    Object.defineProperty(event, 'target', { value: target });
    guestWindow.dispatchEvent(event);
  };
  // A page that does not scroll hands the wheel to the transcript.
  wheel(120);
  expect(post).toHaveBeenLastCalledWith({ type: MCP_APP_WHEEL, deltaY: 120, deltaMode: 0 }, '*');
  // A scroll area inside the app keeps the wheel until it reaches its end.
  post.mockClear();
  wheel(120, inner);
  expect(post).not.toHaveBeenCalled();
  inner.scrollTop = 200;
  wheel(120, inner);
  expect(post).toHaveBeenCalledOnce();
  // Pinch zoom stays with the app.
  post.mockClear();
  wheel(120, null, { ctrlKey: true });
  expect(post).not.toHaveBeenCalled();
});
