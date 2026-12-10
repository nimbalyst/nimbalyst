// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/BrowserSessionService', () => ({
  BrowserSessionService: { getInstance: vi.fn() },
  lookupWorktreeProjectPath: vi.fn(async () => null),
  resolveBrowserJarProject: vi.fn(async (path?: string) => path),
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => null) },
}));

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
} from '../agentBrowserTabs';
import type { BrowserNavigationState } from '../../../services/BrowserSessionService';

function createFakeService() {
  const sessions = new Map<string, { state: BrowserNavigationState; headless: boolean; partitionName: string }>();
  return {
    sessions,
    hasSession: vi.fn((id: string) => sessions.has(id)),
    isHeadlessSession: vi.fn((id: string) => sessions.get(id)?.headless === true),
    getState: vi.fn((id: string) => sessions.get(id)?.state ?? null),
    getPartitionName: vi.fn((id: string) => sessions.get(id)?.partitionName ?? null),
    createSession: vi.fn((opts: { sessionId: string; url: string; headless?: boolean; agentOwned?: boolean; partitionName?: string }) => {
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
