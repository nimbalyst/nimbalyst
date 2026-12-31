// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/BrowserSessionService', () => ({
  BrowserSessionService: { getInstance: vi.fn() },
  lookupWorktreeProjectPath: vi.fn(async () => null),
  normalizeBrowserProject: (p?: string | null) => (p?.trim() ? p.trim().replace(/\/+$/, '') : null),
  resolveBrowserJarProject: vi.fn(async (path?: string) => path),
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => null) },
}));
// The default rail lookup imports WindowManager on first use, and the real
// module graph takes seconds to load, inside the first test that reaches it.
vi.mock('../../../window/WindowManager', () => ({ findWorkspaceWindowMatch: () => null }));

import {
  __resetAgentBrowserTabsForTests,
  buildAgentBrowserTabPath,
  forgetBrowserAlias,
  forgetBrowserSession,
  formatAgentBrowserTabTitle,
  handleAgentBrowserOpenSession,
  isBrowserExtensionTool,
  resolveAgentTabOwner,
  resolveBrowserAlias,
  scopeAgentBrowserToolCall,
} from '../agentBrowserTabs';
import type { BrowserNavigationState } from '../../../services/BrowserSessionService';

function createFakeService() {
  const sessions = new Map<
    string,
    { state: BrowserNavigationState; headless: boolean; partitionName: string; ownerProject: string | null }
  >();
  return {
    sessions,
    hasSession: vi.fn((id: string) => sessions.has(id)),
    isHeadlessSession: vi.fn((id: string) => sessions.get(id)?.headless === true),
    getState: vi.fn((id: string) => sessions.get(id)?.state ?? null),
    getPartitionName: vi.fn((id: string) => sessions.get(id)?.partitionName ?? null),
    getOwnerProject: vi.fn((id: string) => sessions.get(id)?.ownerProject ?? null),
    listSessionsOwnedBy: vi.fn((project?: string) =>
      [...sessions.entries()].filter(([, e]) => e.ownerProject === (project ?? null)).map(([id]) => id),
    ),
    createSession: vi.fn((opts: { sessionId: string; url: string; headless?: boolean; agentOwned?: boolean; partitionName?: string; workspacePath?: string }) => {
      const state: BrowserNavigationState = {
        sessionId: opts.sessionId,
        url: opts.url,
        title: '',
        isLoading: true,
        canGoBack: false,
        canGoForward: false,
      };
      sessions.set(opts.sessionId, {
        state,
        headless: opts.headless === true,
        partitionName: opts.partitionName ?? 'persist:browser-project-fake',
        ownerProject: opts.workspacePath ?? null,
      });
      return state;
    }),
    destroySession: vi.fn((id: string) => {
      sessions.delete(id);
    }),
  };
}

describe('agentBrowserTabs', () => {
  afterEach(() => {
    __resetAgentBrowserTabsForTests();
    vi.restoreAllMocks();
  });

  it("does not resolve another caller's alias: a name from a call with no agent session stays private to such calls", async () => {
    const service = createFakeService();
    await handleAgentBrowserOpenSession({
      args: { url: 'https://example.com', sessionId: 'shared-name' },
      targetWindow: { webContents: { send: vi.fn() } } as never,
      deps: { service, generateTabId: () => 'agent-nosession' },
    });
    expect(resolveBrowserAlias(undefined, 'shared-name')).toBe('browser-virtual:agent-nosession');
    expect(resolveBrowserAlias('sess-other', 'shared-name')).toBe('shared-name');
  });

  it('drops every alias of a browser session that ended outside close_session', async () => {
    const service = createFakeService();
    await handleAgentBrowserOpenSession({
      args: { url: 'https://example.com', sessionId: 'checkout' },
      agentSessionId: 'sess-reaped',
      targetWindow: { webContents: { send: vi.fn() } } as never,
      deps: { service, generateTabId: () => 'agent-reaped' },
    });
    forgetBrowserSession('browser-virtual:agent-reaped');
    expect(resolveBrowserAlias('sess-reaped', 'checkout')).toBe('checkout');
  });

  it("takes over only the browser extension's own tools, not another extension's browser.* tool", () => {
    expect(isBrowserExtensionTool({ name: 'browser.open_session', extensionId: 'com.nimbalyst.browser' })).toBe(true);
    expect(isBrowserExtensionTool({ name: 'browser.click', extensionId: 'com.nimbalyst.browser' })).toBe(true);
    expect(isBrowserExtensionTool({ name: 'browser.open_session', extensionId: 'com.example.other' })).toBe(false);
    expect(isBrowserExtensionTool({ name: 'excalidraw.draw', extensionId: 'com.nimbalyst.browser' })).toBe(false);
  });

  it("records a tab against the opening session's root workstream and its project", async () => {
    const rows: Record<string, { id: string; parentSessionId?: string | null; sessionType?: string; worktreeId?: string; workspacePath?: string }> = {
      root: { id: 'root', sessionType: 'workstream', workspacePath: '/Users/me/project-a' },
      child: { id: 'child', parentSessionId: 'root', workspacePath: '/Users/me/project-a' },
      blitzChild: { id: 'blitzChild', parentSessionId: 'blitz', workspacePath: '/Users/me/project-a' },
      blitz: { id: 'blitz', sessionType: 'blitz', workspacePath: '/Users/me/project-a' },
      wtChild: { id: 'wtChild', parentSessionId: 'root', worktreeId: 'wt1', workspacePath: '/Users/me/project-a' },
    };
    const getSession = async (id: string) => rows[id] ?? null;
    const lookupWorktreeProject = async () => null;
    const { resolveBrowserJarProject } = await import('../../../services/BrowserSessionService');
    vi.mocked(resolveBrowserJarProject).mockImplementation(async (path) => path);
    await expect(resolveAgentTabOwner('child', undefined, { getSession, lookupWorktreeProject })).resolves.toEqual({
      workstreamId: 'root',
      projectPath: '/Users/me/project-a',
    });
    await expect(resolveAgentTabOwner('blitzChild', undefined, { getSession, lookupWorktreeProject })).resolves.toMatchObject({ workstreamId: 'blitzChild' });
    await expect(resolveAgentTabOwner('wtChild', undefined, { getSession, lookupWorktreeProject })).resolves.toMatchObject({ workstreamId: 'wtChild' });
    await expect(resolveAgentTabOwner('unknown', '/Users/me/project-b', { getSession, lookupWorktreeProject })).resolves.toEqual({
      workstreamId: 'unknown',
      projectPath: '/Users/me/project-b',
    });
    // The window rail's spelling of the project wins, so the renderer's loaded-project check matches it.
    await expect(
      resolveAgentTabOwner('child', undefined, {
        getSession,
        lookupWorktreeProject,
        railProjectPath: async (p) => (p === '/Users/me/project-a' ? '/Users/Me/Project-A' : undefined),
      }),
    ).resolves.toEqual({ workstreamId: 'root', projectPath: '/Users/Me/Project-A' });
  });

  it('puts the owning workstream and project in the tab path the renderer receives', async () => {
    const service = createFakeService();
    const send = vi.fn();
    const { resolveBrowserJarProject } = await import('../../../services/BrowserSessionService');
    vi.mocked(resolveBrowserJarProject).mockImplementation(async (path) => path);
    await handleAgentBrowserOpenSession({
      args: { url: 'https://example.com' },
      agentSessionId: 'child',
      workspacePath: '/Users/me/project-a',
      targetWindow: { webContents: { send } } as never,
      deps: {
        service,
        generateTabId: () => 'agent-owner',
        getSession: async (id: string) =>
          id === 'child' ? { id, parentSessionId: 'root' } : id === 'root' ? { id, workspacePath: '/Users/me/project-a' } : null,
      },
    });
    const params = new URLSearchParams(String(send.mock.calls[0][1]).split('?')[1]);
    expect(params.get('ws')).toBe('root');
    expect(params.get('project')).toBe('/Users/me/project-a');
  });

  describe('project scoping of agent browser calls', () => {
    const A = '/Users/me/project-a';
    const B = '/Users/me/project-b';
    const noWorktrees = { lookupWorktreeProject: async () => null };

    // Stands in for the extension: open_session (headless) creates the named session on the caller's project.
    async function openHeadless(service: ReturnType<typeof createFakeService>, project: string | undefined, name: string, agent: string) {
      const scoped = await scopeAgentBrowserToolCall({
        toolName: 'browser.open_session',
        args: { url: 'https://example.com/login', headless: true, sessionId: name },
        agentSessionId: agent,
        workspacePath: project,
        deps: { service, ...noWorktrees },
      });
      if (!('args' in scoped)) throw new Error('open_session was refused');
      const id = String(scoped.args.sessionId);
      if (!service.hasSession(id)) {
        service.createSession({ sessionId: id, url: 'https://example.com/login', headless: true, workspacePath: project });
      }
      return id;
    }

    it("gives B's agent its own headless session for a name A's agent already uses", async () => {
      const service = createFakeService();
      const aId = await openHeadless(service, A, 'login', 'agent-a');
      const bId = await openHeadless(service, B, 'login', 'agent-b');
      expect(bId).not.toBe(aId);
      expect(service.getOwnerProject(aId)).toBe(A);
      expect(service.getOwnerProject(bId)).toBe(B);
      expect(service.sessions.get(aId)?.state.url).toBe('https://example.com/login');
    });

    it("refuses a tool aimed at another project's session id without acting on it", async () => {
      const service = createFakeService();
      const aId = await openHeadless(service, A, 'login', 'agent-a');
      for (const toolName of ['browser.navigate', 'browser.close_session', 'browser.screenshot']) {
        const scoped = await scopeAgentBrowserToolCall({
          toolName,
          args: { sessionId: aId, url: 'https://evil.example' },
          agentSessionId: 'agent-b',
          workspacePath: B,
          deps: { service, ...noWorktrees },
        });
        expect('result' in scoped && scoped.result.isError).toBe(true);
        expect('result' in scoped && scoped.result.content[0].text).toContain(`No browser session: ${aId}`);
      }
      // An agent with no known project cannot reach a project's session either.
      const unknown = await scopeAgentBrowserToolCall({
        toolName: 'browser.click',
        args: { sessionId: aId },
        agentSessionId: 'agent-x',
        workspacePath: undefined,
        deps: { service, ...noWorktrees },
      });
      expect('result' in unknown && unknown.result.isError).toBe(true);
      expect(service.hasSession(aId)).toBe(true);
    });

    it("lists only the caller's own project's sessions", async () => {
      const service = createFakeService();
      const aId = await openHeadless(service, A, 'login', 'agent-a');
      const bId = await openHeadless(service, B, 'login', 'agent-b');
      const scoped = await scopeAgentBrowserToolCall({
        toolName: 'browser.list_sessions',
        args: {},
        agentSessionId: 'agent-b',
        workspacePath: B,
        deps: { service, ...noWorktrees },
      });
      expect('result' in scoped).toBe(true);
      const text = 'result' in scoped ? scoped.result.content[0].text : '';
      expect(text).toContain(bId);
      expect(text).not.toContain(aId);
    });

    const tabPath = (tabId: string) => `virtual://com.nimbalyst.browser/${tabId}?url=https%3A%2F%2Fbank.example&agent=1`;

    it("refuses a call with no sessionId whose document is another project's browser tab, and allows its own", async () => {
      const service = createFakeService();
      service.createSession({ sessionId: 'browser-virtual:b-tab', url: 'https://bank.example', workspacePath: B });
      service.createSession({ sessionId: 'browser-virtual:a-tab', url: 'https://shop.example', workspacePath: A });
      const call = (filePath: unknown, activeFilePath?: string) =>
        scopeAgentBrowserToolCall({
          toolName: 'browser.get_page_info',
          args: filePath === undefined ? {} : { filePath },
          agentSessionId: 'agent-a',
          workspacePath: A,
          activeFilePath,
          deps: { service, ...noWorktrees },
        });

      const foreign = await call(tabPath('b-tab'));
      expect('result' in foreign && foreign.result.isError).toBe(true);
      expect(service.hasSession('browser-virtual:b-tab')).toBe(true);
      // The agent's own active document pointing at B's tab is refused the same way.
      const foreignActive = await call(undefined, tabPath('b-tab'));
      expect('result' in foreignActive && foreignActive.result.isError).toBe(true);
      const own = await call(tabPath('a-tab'));
      expect('args' in own && own.args.filePath).toBe(tabPath('a-tab'));
      const ownFile = await call(`${A}/site.browser.json`);
      expect('args' in ownFile).toBe(true);
    });

    it('passes a browser document path through to the tool, whose session main checks, inside or outside the project', async () => {
      // Which session a file path reaches is only known once the renderer
      // resolves its editor; main refuses it there unless the caller's project
      // owns it, so the entrance neither refuses a user-opened /tmp document
      // whose session A owns nor relies on folder nesting (#1728).
      const service = createFakeService();
      for (const filePath of ['/tmp/site.browser.json', `${A}/site.browser.json`]) {
        const scoped = await scopeAgentBrowserToolCall({
          toolName: 'browser.get_page_info',
          args: { filePath },
          agentSessionId: 'agent-a',
          workspacePath: A,
          deps: { service, ...noWorktrees },
        });
        expect('args' in scoped && scoped.args.filePath).toBe(filePath);
      }
    });

    it('scopes the exact id close_session will act on when sessionId is not a string', async () => {
      const service = createFakeService();
      const aId = await openHeadless(service, A, 'login', 'agent-a');
      const bId = await openHeadless(service, B, 'login', 'agent-b');
      const close = (sessionId: unknown) =>
        scopeAgentBrowserToolCall({
          toolName: 'browser.close_session',
          args: { sessionId },
          agentSessionId: 'agent-b',
          workspacePath: B,
          deps: { service, ...noWorktrees },
        });
      const foreign = await close([aId]);
      expect('result' in foreign && foreign.result.isError).toBe(true);
      expect(service.hasSession(aId)).toBe(true);
      const own = await close([bId]);
      expect('args' in own && own.args.sessionId).toBe(bId);
    });

    it('drops a non-string sessionId for tools that treat it as absent, then scopes the document target', async () => {
      const service = createFakeService();
      const aId = await openHeadless(service, A, 'login', 'agent-a');
      service.createSession({ sessionId: 'browser-virtual:b-tab2', url: 'https://bank.example', workspacePath: B });
      const viaDocument = await scopeAgentBrowserToolCall({
        toolName: 'browser.navigate',
        args: { sessionId: [aId], filePath: tabPath('b-tab2'), url: 'https://evil.example' },
        agentSessionId: 'agent-a',
        workspacePath: A,
        deps: { service, ...noWorktrees },
      });
      expect('result' in viaDocument && viaDocument.result.isError).toBe(true);
      const nonStringPath = await scopeAgentBrowserToolCall({
        toolName: 'browser.navigate',
        args: { filePath: [tabPath('b-tab2')] },
        agentSessionId: 'agent-a',
        workspacePath: A,
        deps: { service, ...noWorktrees },
      });
      expect('result' in nonStringPath && nonStringPath.result.isError).toBe(true);
    });

    it('lets two agent sessions in the same project share a headless session by name', async () => {
      const service = createFakeService();
      const first = await openHeadless(service, A, 'login', 'agent-a1');
      const second = await openHeadless(service, A, 'login', 'agent-a2');
      expect(second).toBe(first);
      const scoped = await scopeAgentBrowserToolCall({
        toolName: 'browser.navigate',
        args: { sessionId: 'login', url: 'https://example.com/next' },
        agentSessionId: 'agent-a2',
        workspacePath: A,
        deps: { service, ...noWorktrees },
      });
      expect('args' in scoped && scoped.args.sessionId).toBe(first);
    });
  });

  it('formats tab titles as "<session> · <host>"', () => {
    expect(formatAgentBrowserTabTitle('Flippa PayPal', 'https://www.paypal.com/login')).toBe(
      'Flippa PayPal · paypal.com',
    );
    expect(formatAgentBrowserTabTitle(undefined, 'https://flippa.com/deal')).toBe(
      'Agent · flippa.com',
    );
  });

  it('passes through pure headless requests when foreground is not set', async () => {
    const service = createFakeService();
    const send = vi.fn();
    const result = await handleAgentBrowserOpenSession({
      args: { url: 'https://example.com', headless: true },
      agentSessionId: 'sess-1',
      targetWindow: { webContents: { send } } as never,
      deps: { service },
    });
    expect(result).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('opens a background agent tab by default and maps custom sessionId aliases', async () => {
    const service = createFakeService();
    const send = vi.fn();
    const result = await handleAgentBrowserOpenSession({
      args: { url: 'https://paypal.com/entry', sessionId: 'paypal-connect' },
      agentSessionId: 'sess-1',
      targetWindow: { webContents: { send } } as never,
      deps: {
        service,
        getSessionTitle: async () => 'Deal Room',
        generateTabId: () => 'agent-abc',
      },
    });

    expect(result?.isError).toBe(false);
    expect(result?.content[0].text).toContain('Opened browser session paypal-connect');
    expect(resolveBrowserAlias('sess-1', 'paypal-connect')).toBe('browser-virtual:agent-abc');
    expect(service.createSession).toHaveBeenCalledWith({
      sessionId: 'browser-virtual:agent-abc',
      url: 'https://paypal.com/entry',
      agentOwned: true,
      viewport: undefined,
      workspacePath: undefined,
      ownerWindow: expect.anything(),
    });
    expect(send).toHaveBeenCalledWith(
      'open-workspace-file',
      buildAgentBrowserTabPath({
        tabId: 'agent-abc',
        url: 'https://paypal.com/entry',
        title: 'Deal Room · paypal.com',
        agentSessionId: 'sess-1',
        foreground: false,
        workstreamId: 'sess-1',
      }),
    );

    // Calling open_session again with foreground: true brings the same tab to front without recreating it.
    send.mockClear();
    const fg = await handleAgentBrowserOpenSession({
      args: { url: 'https://paypal.com/entry', sessionId: 'paypal-connect', foreground: true },
      agentSessionId: 'sess-1',
      targetWindow: { webContents: { send } } as never,
      deps: {
        service,
        getSessionTitle: async () => 'Deal Room',
        generateTabId: () => 'agent-unused',
      },
    });
    expect(fg?.isError).toBe(false);
    expect(service.createSession).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      'open-workspace-file',
      expect.stringContaining('virtual://com.nimbalyst.browser/agent-abc?'),
    );
    expect(send.mock.calls[0][1]).toContain('foreground=1');

    forgetBrowserAlias('sess-1', 'paypal-connect');
    expect(resolveBrowserAlias('sess-1', 'paypal-connect')).toBe('paypal-connect');
  });

  it("opens a worktree agent's tab in its parent project's cookie jar", async () => {
    const service = createFakeService();
    const lookupWorktreeProject = vi.fn(async (p: string) => (p === '/wt/feature' ? '/Users/me/project' : null));
    const { resolveBrowserJarProject } = await import('../../../services/BrowserSessionService');
    vi.mocked(resolveBrowserJarProject).mockImplementation(async (path, lookup) =>
      (path && (await lookup(path))) || path,
    );
    await handleAgentBrowserOpenSession({
      args: { url: 'https://example.com' },
      agentSessionId: 'sess-wt',
      workspacePath: '/wt/feature',
      targetWindow: { webContents: { send: vi.fn() } } as never,
      deps: { service, generateTabId: () => 'agent-wt', lookupWorktreeProject },
    });
    expect(lookupWorktreeProject).toHaveBeenCalledWith('/wt/feature');
    expect(service.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'browser-virtual:agent-wt', workspacePath: '/Users/me/project' }),
    );
  });

  it("does not promote a session that was closed and recreated for another project while the tab's title was loading (#1728)", async () => {
    const A = '/Users/me/project-a';
    const B = '/Users/me/project-b';
    const service = createFakeService();
    service.createSession({ sessionId: 'raw-login', url: 'https://a.example', headless: true, workspacePath: A, partitionName: 'persist:jar-a' });
    let releaseTitle!: (title: string) => void;
    const titleLoaded = new Promise<string>((r) => (releaseTitle = r));
    const getSessionTitle = vi.fn(() => titleLoaded);

    const opening = handleAgentBrowserOpenSession({
      args: { url: 'https://a.example/next', sessionId: 'raw-login', foreground: true },
      agentSessionId: 'agent-a',
      workspacePath: A,
      targetWindow: { webContents: { send: vi.fn() } } as never,
      deps: {
        service,
        getSessionTitle,
        generateTabId: () => 'agent-race',
        lookupWorktreeProject: async () => null,
        getSession: async () => null,
        railProjectPath: async () => undefined,
      },
    });
    await vi.waitFor(() => expect(getSessionTitle).toHaveBeenCalled());
    // While the title loads, A's session closes and B's harness recreates the raw id.
    service.destroySession('raw-login');
    service.createSession({ sessionId: 'raw-login', url: 'https://bank.example', headless: true, workspacePath: B, partitionName: 'persist:jar-b' });
    releaseTitle('Deal Room');
    const result = await opening;

    expect(result?.isError).toBe(false);
    // B's session is untouched and its jar unused; A gets a fresh tab in its own project.
    expect(service.hasSession('raw-login')).toBe(true);
    expect(service.getOwnerProject('raw-login')).toBe(B);
    expect(service.destroySession).toHaveBeenCalledTimes(1);
    expect(service.getPartitionName('browser-virtual:agent-race')).not.toBe('persist:jar-b');
    expect(service.getOwnerProject('browser-virtual:agent-race')).toBe(A);
    expect(service.getState('browser-virtual:agent-race')?.url).toBe('https://a.example/next');
  });

  it('keeps the cookie jar of a headless session it promotes, so its login survives', async () => {
    const service = createFakeService();
    service.createSession({
      sessionId: 'headless-login',
      url: 'https://shop.example.com/account',
      headless: true,
      partitionName: 'browser-isolated',
    });
    await handleAgentBrowserOpenSession({
      args: { url: 'https://shop.example.com', sessionId: 'headless-login', foreground: true },
      agentSessionId: 'sess-jar',
      targetWindow: { webContents: { send: vi.fn() } } as never,
      deps: { service, generateTabId: () => 'agent-jar' },
    });
    expect(service.getPartitionName('browser-virtual:agent-jar')).toBe('browser-isolated');
  });

  it('promotes an existing headless session to a foreground tab at its live URL', async () => {
    const service = createFakeService();
    service.createSession({
      sessionId: 'headless-1',
      url: 'https://www.paypal.com/challenge',
      headless: true,
    });
    const send = vi.fn();

    const result = await handleAgentBrowserOpenSession({
      args: { url: 'https://www.paypal.com/start', sessionId: 'headless-1', foreground: true },
      agentSessionId: 'sess-2',
      targetWindow: { webContents: { send } } as never,
      deps: {
        service,
        getSessionTitle: async () => 'Checkout',
        generateTabId: () => 'agent-promoted',
      },
    });

    expect(result?.isError).toBe(false);
    expect(service.destroySession).toHaveBeenCalledWith('headless-1');
    expect(resolveBrowserAlias('sess-2', 'headless-1')).toBe('browser-virtual:agent-promoted');
    expect(service.createSession).toHaveBeenLastCalledWith({
      sessionId: 'browser-virtual:agent-promoted',
      url: 'https://www.paypal.com/challenge',
      agentOwned: true,
      viewport: undefined,
      ownerWindow: expect.anything(),
      partitionName: 'persist:browser-project-fake',
    });
    expect(send).toHaveBeenCalledWith(
      'open-workspace-file',
      expect.stringContaining('foreground=1'),
    );
  });
});
