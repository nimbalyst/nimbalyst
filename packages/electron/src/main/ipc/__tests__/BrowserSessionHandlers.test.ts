import * as path from 'path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The real IPC handlers, registered against a fake session service, so tests
// drive the exact channel code an agent's browser tool reaches (#1728).
const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>(),
  service: null as any,
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => {
    ipc.handlers.set(channel, fn);
  },
}));
vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    app: { getPath: () => '/tmp', isPackaged: false, on: () => undefined },
    BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  };
});
vi.mock('../../window/windowState', () => ({
  resolveActiveWorkspacePathForWindowId: () => undefined,
  getWindowIdForWindow: () => null,
}));
vi.mock('../../services/BrowserSessionService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/BrowserSessionService')>();
  return {
    ...actual,
    BrowserSessionService: { getInstance: () => ipc.service },
    // A worktree of /work maps to its project, like the worktrees table does.
    lookupWorktreeProjectPath: vi.fn(async (p: string) => (p === '/work_worktrees/feature' ? '/work' : null)),
  };
});

import {
  BROWSER_TRANSCRIPT_IMAGE_DIRNAME,
  browserJarForCreate,
  createUnlessClosed,
  PendingBrowserCreates,
  getBrowserTranscriptImageDir,
  registerBrowserSessionHandlers,
} from '../BrowserSessionHandlers';
import { normalizeBrowserProject, resolveBrowserPartitionName } from '../../services/BrowserSessionService';
import { aiTools as browserExtensionTools } from '../../../../../extensions/browser/src/aiTools';

describe('getBrowserTranscriptImageDir', () => {
  it('stores transcript screenshots under a durable .nimbalyst subdirectory', () => {
    const workspacePath = path.join('/tmp', 'workspace');

    expect(getBrowserTranscriptImageDir(workspacePath)).toBe(
      path.join(workspacePath, '.nimbalyst', BROWSER_TRANSCRIPT_IMAGE_DIRNAME),
    );
  });

  it('normalizes the workspace path before joining the transcript image directory', () => {
    const workspacePath = path.join('/tmp', 'workspace', '..', 'workspace', '.');

    expect(getBrowserTranscriptImageDir(workspacePath)).toBe(
      path.join('/tmp', 'workspace', '.nimbalyst', BROWSER_TRANSCRIPT_IMAGE_DIRNAME),
    );
  });
});

describe('browserJarForCreate', () => {
  // One window holds projects A and B; B is the active project on screen.
  const A = '/Users/me/project-a';
  const B = '/Users/me/project-b';
  const jar = (req: { partition?: string; workspacePath?: string }): string =>
    resolveBrowserPartitionName(req.partition, req.workspacePath);

  it("gives a headless session opened by A's agent A's jar, not the active project's", () => {
    const req = browserJarForCreate({ headless: true, workspacePath: A }, B);
    expect(jar(req)).toBe(resolveBrowserPartitionName(undefined, A));
    expect(jar(req)).not.toBe(resolveBrowserPartitionName(undefined, B));
  });

  it('gives an agent session with no known project the in-memory partition, never the active project', () => {
    expect(jar(browserJarForCreate({ headless: true }, B))).toBe('browser-preview');
    expect(jar(browserJarForCreate({ agentOwned: true }, B))).toBe('browser-preview');
    // An agent tool that asked for a non-headless session is still an agent's.
    expect(jar(browserJarForCreate({ createdByAgent: true }, B))).toBe('browser-preview');
  });

  it("ignores an agent's explicit partition, so it cannot name another project's jar", () => {
    const bJar = resolveBrowserPartitionName(undefined, B);
    const req = browserJarForCreate({ headless: true, workspacePath: A, partition: bJar }, B);
    expect(jar(req)).toBe(resolveBrowserPartitionName(undefined, A));
  });

  it('keeps a user tab in the project it was opened in, falling back to the window project', () => {
    expect(jar(browserJarForCreate({ workspacePath: A }, B))).toBe(resolveBrowserPartitionName(undefined, A));
    expect(jar(browserJarForCreate({}, B))).toBe(resolveBrowserPartitionName(undefined, B));
    expect(jar(browserJarForCreate({ partition: 'persist:custom' }, B))).toBe('persist:custom');
  });
});

describe('createUnlessClosed', () => {
  it('does not open a page when its tab was closed while project resolution was pending', async () => {
    const pending = new PendingBrowserCreates();
    let release!: (p: string) => void;
    const resolving = new Promise<string>((r) => (release = r));
    const create = vi.fn(() => ({ ok: true }));

    const result = createUnlessClosed(pending, 'browser-virtual:agent-1', () => resolving, create);
    // The tab closes (browser-session:destroy) before resolution finishes.
    expect(pending.cancel('browser-virtual:agent-1')).toBe(true);
    release('/Users/me/project-a');

    await expect(result).resolves.toEqual({ closed: true });
    expect(create).not.toHaveBeenCalled();
    expect(pending.cancel('browser-virtual:agent-1')).toBe(false);
  });

  it('creates normally when nothing closed it, and a later close does not reach a finished create', async () => {
    const pending = new PendingBrowserCreates();
    const create = vi.fn((project: string) => ({ project }));
    await expect(
      createUnlessClosed(pending, 'browser-virtual:agent-2', async () => '/p', create),
    ).resolves.toEqual({ closed: false, value: { project: '/p' } });
    expect(pending.cancel('browser-virtual:agent-2')).toBe(false);
  });
});

function createFakeSessionService() {
  const sessions = new Map<string, { ownerProject: string | null; url: string }>();
  const state = (sessionId: string) => ({
    sessionId,
    url: sessions.get(sessionId)?.url ?? '',
    title: '',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
  });
  return {
    sessions,
    add(sessionId: string, ownerProject: string | null) {
      sessions.set(sessionId, { ownerProject: normalizeBrowserProject(ownerProject), url: 'https://bank.example/account' });
    },
    on: vi.fn(),
    hasSession: vi.fn((id: string) => sessions.has(id)),
    getOwnerProject: vi.fn((id: string) => sessions.get(id)?.ownerProject ?? null),
    listSessions: vi.fn(() => [...sessions.keys()]),
    listSessionsOwnedBy: vi.fn((project?: string) =>
      [...sessions.entries()].filter(([, e]) => e.ownerProject === normalizeBrowserProject(project)).map(([id]) => id),
    ),
    getState: vi.fn((id: string) => (sessions.has(id) ? state(id) : null)),
    createSession: vi.fn((opts: { sessionId: string; url: string; workspacePath?: string }) => {
      if (!sessions.has(opts.sessionId)) {
        sessions.set(opts.sessionId, { ownerProject: normalizeBrowserProject(opts.workspacePath), url: opts.url });
      }
      return state(opts.sessionId);
    }),
    destroySession: vi.fn((id: string) => {
      sessions.delete(id);
    }),
    attachToWindow: vi.fn(),
    detachFromWindow: vi.fn(),
    setBounds: vi.fn(),
    navigate: vi.fn(),
    reload: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    captureScreenshot: vi.fn(async () => Buffer.from('png')),
    evaluate: vi.fn(async () => 'secret'),
    getPageInfo: vi.fn(async () => ({ url: 'https://bank.example/account', text: 'balance' })),
    click: vi.fn(async () => undefined),
    type: vi.fn(async () => undefined),
    scroll: vi.fn(async () => undefined),
  };
}

describe('agent-made browser IPC acts only on sessions of the caller project (#1728)', () => {
  // Nested projects: A is /work, B is /work/b.
  const A = '/work';
  const B = '/work/b';
  const bSession = 'browser:/work/b/login.browser.json:uuid-b';
  let service: ReturnType<typeof createFakeSessionService>;

  const invoke = (channel: string, payload: unknown) => {
    const handler = ipc.handlers.get(channel);
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler({ sender: {} }, payload);
  };

  const ACTIONS = [
    'get-page-info', 'evaluate', 'screenshot', 'screenshot-to-file', 'get-state',
    'navigate', 'click', 'type', 'scroll', 'reload', 'go-back', 'go-forward',
    'attach', 'detach', 'set-bounds', 'destroy', 'create',
  ].map((c) => `browser-session:${c}`);
  const payloadFor = (sessionId: string, agentCaller?: { workspacePath?: string }) => ({
    sessionId,
    url: 'https://evil.example',
    script: 'document.cookie',
    text: 'x',
    workspacePath: A,
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    createdByAgent: true,
    ...(agentCaller ? { agentCaller } : {}),
  });
  const SERVICE_ACTIONS = [
    'getPageInfo', 'evaluate', 'captureScreenshot', 'navigate', 'click', 'type', 'scroll',
    'reload', 'goBack', 'goForward', 'attachToWindow', 'detachFromWindow', 'setBounds', 'destroySession',
  ] as const;

  beforeAll(() => {
    ipc.service = createFakeSessionService();
    registerBrowserSessionHandlers();
  });
  beforeEach(() => {
    service = createFakeSessionService();
    ipc.service = service;
    // Handlers captured the service at registration; point them at this test's.
    registerBrowserSessionHandlers();
  });

  it("refuses every action on nested project B's session for A's agent, and leaves B's session untouched", async () => {
    service.add(bSession, B);
    for (const channel of ACTIONS) {
      const res = await invoke(channel, payloadFor(bSession, { workspacePath: A }));
      expect(res, channel).toEqual({ success: false, error: `No browser session: ${bSession}` });
    }
    for (const fn of SERVICE_ACTIONS) expect(service[fn], fn).not.toHaveBeenCalled();
    expect(service.createSession).not.toHaveBeenCalled();
    expect(service.hasSession(bSession)).toBe(true);

    const listed = await invoke('browser-session:list-sessions', { agentCaller: { workspacePath: A } });
    expect(listed.sessionIds).not.toContain(bSession);
  });

  it("lets A's agent operate a browser document outside its folder whose session A owns, from A or A's worktree", async () => {
    const own = 'browser:/tmp/site.browser.json:uuid-a';
    service.add(own, A);
    const fromProject = await invoke('browser-session:get-page-info', payloadFor(own, { workspacePath: A }));
    expect(fromProject.success).toBe(true);
    const fromWorktree = await invoke('browser-session:navigate', payloadFor(own, { workspacePath: '/work_worktrees/feature' }));
    expect(fromWorktree.success).toBe(true);
    expect(service.getPageInfo).toHaveBeenCalledWith(own);
    expect(service.navigate).toHaveBeenCalledWith(own, 'https://evil.example');
    const listed = await invoke('browser-session:list-sessions', { agentCaller: { workspacePath: A } });
    expect(listed.sessionIds).toEqual([own]);
  });

  it('lets an agent with no established project reach only sessions with no owner project', async () => {
    service.add('agent-headless:none:scratch', null);
    service.add(bSession, B);
    const unowned = await invoke('browser-session:get-page-info', payloadFor('agent-headless:none:scratch', {}));
    expect(unowned.success).toBe(true);
    const owned = await invoke('browser-session:get-page-info', payloadFor(bSession, {}));
    expect(owned).toEqual({ success: false, error: `No browser session: ${bSession}` });
    expect(service.getPageInfo).toHaveBeenCalledTimes(1);
  });

  it("leaves the user's own actions unchecked", async () => {
    service.add(bSession, B);
    const res = await invoke('browser-session:get-page-info', payloadFor(bSession));
    expect(res.success).toBe(true);
    const listed = await invoke('browser-session:list-sessions', {});
    expect(listed.sessionIds).toEqual([bSession]);
  });

  it("refuses a create whose id another project created while this create's project was resolving, leaving that session untouched", async () => {
    const { lookupWorktreeProjectPath } = await import('../../services/BrowserSessionService');
    const lookup = vi.mocked(lookupWorktreeProjectPath);
    const id = 'raw-race';
    // Hold A's second project lookup: the one its create awaits after the check.
    let releaseA!: () => void;
    const aHeld = new Promise<void>((r) => (releaseA = r));
    let aLookups = 0;
    lookup.mockImplementation(async (p: string) => {
      if (p === A && ++aLookups === 2) await aHeld;
      return null;
    });
    try {
      const aCreate = invoke('browser-session:create', {
        sessionId: id, url: 'https://a.example', headless: true, workspacePath: A, createdByAgent: true, agentCaller: { workspacePath: A },
      });
      await vi.waitFor(() => expect(aLookups).toBe(2));
      const bCreate = await invoke('browser-session:create', {
        sessionId: id, url: 'https://bank.example/account', headless: true, workspacePath: B, createdByAgent: true, agentCaller: { workspacePath: B },
      });
      expect(bCreate.success).toBe(true);
      releaseA();
      const aResult = await aCreate;

      expect(aResult).toEqual({ success: false, error: `No browser session: ${id}` });
      expect(service.getOwnerProject(id)).toBe(B);
      expect(service.createSession).toHaveBeenCalledTimes(1);
    } finally {
      lookup.mockImplementation(async (p: string) => (p === '/work_worktrees/feature' ? '/work' : null));
    }
  });

  describe('the extension test-harness route (extension_test_ai_tool)', () => {
    // extension_test_ai_tool runs the browser tool in the renderer with the
    // context { workspacePath, activeFilePath } built from the MCP connection's
    // workspace; the tool's IPC lands on the handlers above.
    const tool = (name: string) => {
      const t = browserExtensionTools.find((x) => x.name === name);
      if (!t) throw new Error(`missing ${name}`);
      return t;
    };
    beforeEach(() => {
      (globalThis as any).window = { electronAPI: { invoke: (ch: string, p: unknown) => invoke(ch, p), on: () => () => {} } };
    });

    it("refuses another project's raw session id and works on the window project's own session", async () => {
      service.add(bSession, B);
      service.add('browser-virtual:a-tab', A);
      const context = { workspacePath: A, activeFilePath: undefined } as never;

      const foreign = await tool('browser.get_page_info').handler({ sessionId: bSession }, context);
      expect(foreign).toEqual({ success: false, error: `No browser session: ${bSession}` });
      const foreignClose = await tool('browser.close_session').handler({ sessionId: bSession }, context);
      expect(foreignClose.success).toBe(false);
      const foreignOpen = await tool('browser.open_session').handler({ sessionId: bSession, url: 'https://x.example', headless: true }, context);
      expect(foreignOpen.success).toBe(false);
      expect(service.getPageInfo).not.toHaveBeenCalled();
      expect(service.hasSession(bSession)).toBe(true);
      const listed = await tool('browser.list_sessions').handler({}, context);
      expect(listed.data).toEqual({ sessionIds: ['browser-virtual:a-tab'] });

      const own = await tool('browser.get_page_info').handler({ sessionId: 'browser-virtual:a-tab' }, context);
      expect(own.success).toBe(true);
      expect(service.getPageInfo).toHaveBeenCalledWith('browser-virtual:a-tab');
    });
  });
});
