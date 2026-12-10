import { afterEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import {
  AGENT_BROWSER_CLOSE_EVENT,
  AGENT_BROWSER_OPEN_EVENT,
  closeEndedBrowserSessionTab,
  isSameVirtualBrowserTab,
  openAgentBrowserTabInWorkstream,
  parseAgentBrowserTabPath,
  routeAgentBrowserTab,
} from '../agentBrowserTab';
import { fileResource, initWorkstreamState, workstreamStateAtom } from '../../store/atoms/workstreamState';

describe('agentBrowserTab helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses agent browser tab URIs and ignores non-agent virtual tabs', () => {
    const uri =
      'virtual://com.nimbalyst.browser/agent-123?url=https%3A%2F%2Fpaypal.com&title=PayPal&agent=1&session=sess-a&foreground=1';
    expect(parseAgentBrowserTabPath(uri)).toEqual({
      tabId: 'agent-123',
      baseUri: 'virtual://com.nimbalyst.browser/agent-123',
      agentSessionId: 'sess-a',
      foreground: true,
    });
    expect(
      parseAgentBrowserTabPath('virtual://com.nimbalyst.browser/user-1?title=New+Tab'),
    ).toBeNull();
  });

  it('matches virtual browser tabs by tabId regardless of query params', () => {
    expect(
      isSameVirtualBrowserTab(
        'virtual://com.nimbalyst.browser/agent-1?url=https%3A%2F%2Fa.com&agent=1',
        'virtual://com.nimbalyst.browser/agent-1?url=https%3A%2F%2Fb.com&agent=1&foreground=1',
      ),
    ).toBe(true);
    expect(
      isSameVirtualBrowserTab(
        'virtual://com.nimbalyst.browser/agent-1?agent=1',
        'virtual://com.nimbalyst.browser/agent-2?agent=1',
      ),
    ).toBe(false);
  });

  it('seeds unmounted workstream state in background without stealing active tab or revealing, and reveals on foreground', () => {
    initWorkstreamState('/project');
    const wsId = 'unmounted-ws-browser-test';
    store.set(workstreamStateAtom(wsId), {
      openResources: [{ resource: fileResource('/existing.md') }],
      activeResourceId: '/existing.md',
    });
    const bgUri =
      'virtual://com.nimbalyst.browser/agent-77?url=https%3A%2F%2Fexample.com&title=Test&agent=1&session=unmounted-ws-browser-test';
    const fgUri = `${bgUri}&foreground=1`;

    openAgentBrowserTabInWorkstream({ workstreamId: wsId, filePath: bgUri, foreground: false });
    const afterBg = store.get(workstreamStateAtom(wsId));
    expect(afterBg.openResources.map((r) => r.resource.resourceId)).toEqual(['/existing.md', bgUri]);
    expect(afterBg.activeResourceId).toBe('/existing.md');
    expect(afterBg.layoutMode).toBe('transcript');

    // Foreground re-open focuses the existing tab (no duplicate) and reveals split view.
    openAgentBrowserTabInWorkstream({ workstreamId: wsId, filePath: fgUri, foreground: true });
    const afterFg = store.get(workstreamStateAtom(wsId));
    expect(afterFg.openResources).toHaveLength(2);
    expect(afterFg.activeResourceId).toBe(bgUri);
    expect(afterFg.layoutMode).toBe('split');
  });

  it('dispatches to a mounted workstream via AGENT_BROWSER_OPEN_EVENT without mutating state twice', () => {
    initWorkstreamState('/project');
    const wsId = 'mounted-ws-browser-test';
    const received: unknown[] = [];
    const listener = (e: Event) => {
      e.preventDefault();
      received.push((e as CustomEvent).detail);
    };
    window.addEventListener(AGENT_BROWSER_OPEN_EVENT, listener);
    try {
      const uri = 'virtual://com.nimbalyst.browser/agent-88?url=https%3A%2F%2Fexample.com&agent=1';
      openAgentBrowserTabInWorkstream({ workstreamId: wsId, filePath: uri, foreground: false });
      expect(received).toEqual([{ workstreamId: wsId, filePath: uri, foreground: false }]);
      expect(store.get(workstreamStateAtom(wsId)).openResources).toEqual([]);
    } finally {
      window.removeEventListener(AGENT_BROWSER_OPEN_EVENT, listener);
    }
  });

  it('removes the tab of an ended browser session from a workstream whose strip is not mounted', () => {
    initWorkstreamState('/project');
    const wsId = 'ended-ws-browser-test';
    const uri = 'virtual://com.nimbalyst.browser/agent-ended?url=https%3A%2F%2Fexample.com&agent=1&session=x';
    store.set(workstreamStateAtom(wsId), {
      openResources: [{ resource: fileResource('/a.md') }, { resource: fileResource(uri) }],
      activeResourceId: uri,
    });

    closeEndedBrowserSessionTab('browser-virtual:agent-ended');

    const after = store.get(workstreamStateAtom(wsId));
    expect(after.openResources.map((r) => r.resource.resourceId)).toEqual(['/a.md']);
    expect(after.activeResourceId).toBe('/a.md');
  });

  it('leaves state to a mounted strip that closes the tab itself, and ignores non-tab sessions', () => {
    initWorkstreamState('/project');
    const wsId = 'ended-mounted-ws-browser-test';
    const uri = 'virtual://com.nimbalyst.browser/agent-mounted?agent=1';
    store.set(workstreamStateAtom(wsId), { openResources: [{ resource: fileResource(uri) }] });
    const received: unknown[] = [];
    const listener = (e: Event) => {
      e.preventDefault();
      received.push((e as CustomEvent).detail);
    };
    window.addEventListener(AGENT_BROWSER_CLOSE_EVENT, listener);
    try {
      closeEndedBrowserSessionTab('browser-virtual:agent-mounted');
      closeEndedBrowserSessionTab('headless-123');
    } finally {
      window.removeEventListener(AGENT_BROWSER_CLOSE_EVENT, listener);
    }
    expect(received).toEqual([{ baseUri: 'virtual://com.nimbalyst.browser/agent-mounted' }]);
    expect(store.get(workstreamStateAtom(wsId)).openResources).toHaveLength(1);
  });

  it("records a tab for another project's agent in that project's saved state, not the project on screen", async () => {
    initWorkstreamState('/Users/me/project-b');
    const saved: Record<string, unknown> = {
      root: { openResources: [{ resource: { kind: 'file', resourceId: '/a.md', filePath: '/a.md' } }], activeResourceId: '/a.md' },
    };
    const invoke = vi.fn(async (channel: string, arg: any) => {
      if (channel === 'workspace:get-state') return { workstreamStates: saved };
      if (channel === 'workspace:set-workstream-state') saved[arg.workstreamId] = arg.state;
      return { success: true };
    });
    (window as any).electronAPI = { invoke };
    const uri =
      'virtual://com.nimbalyst.browser/agent-a?url=https%3A%2F%2Fexample.com&agent=1&session=child&ws=root&project=%2FUsers%2Fme%2Fproject-a';

    await routeAgentBrowserTab(uri, 'child');

    expect(invoke).toHaveBeenCalledWith('workspace:get-state', '/Users/me/project-a');
    const setCall = invoke.mock.calls.find((c) => c[0] === 'workspace:set-workstream-state');
    expect(setCall?.[1]).toMatchObject({ workspacePath: '/Users/me/project-a', workstreamId: 'root' });
    expect((saved.root as any).openResources.map((r: any) => r.resource.resourceId)).toEqual(['/a.md', uri]);
    expect((saved.root as any).activeResourceId).toBe('/a.md');
    expect(store.get(workstreamStateAtom('root')).openResources).toEqual([]);
  });

  it('opens the tab in the on-screen workstream state when its project is the one shown', async () => {
    initWorkstreamState('/Users/me/project-a');
    const uri =
      'virtual://com.nimbalyst.browser/agent-same?url=https%3A%2F%2Fexample.com&agent=1&session=c2&ws=root-same&project=%2FUsers%2Fme%2Fproject-a';
    await routeAgentBrowserTab(uri, 'c2');
    expect(store.get(workstreamStateAtom('root-same')).openResources.map((r) => r.resource.resourceId)).toEqual([uri]);
  });
});
