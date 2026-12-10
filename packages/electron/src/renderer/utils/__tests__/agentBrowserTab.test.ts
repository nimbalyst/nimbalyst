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
import {
  appendResourceToSavedWorkstream,
  applyAppendedWorkstreamResource,
  fileResource,
  initWorkstreamState,
  loadWorkstreamStates,
  workstreamStateAtom,
} from '../../store/atoms/workstreamState';
import { appendResourceToWorkstreamEntry } from '../../../shared/workstreamResourceAppend';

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
      if (channel === 'workspace:append-workstream-resource') {
        const { entry, appended } = appendResourceToWorkstreamEntry(
          saved[arg.workstreamId] as any, arg.workstreamId, arg.resourceId, arg.matchBaseUri,
        );
        saved[arg.workstreamId] = entry;
        return { success: true, appended };
      }
      return { success: true };
    });
    (window as any).electronAPI = { invoke };
    const uri =
      'virtual://com.nimbalyst.browser/agent-a?url=https%3A%2F%2Fexample.com&agent=1&session=child&ws=root&project=%2FUsers%2Fme%2Fproject-a';

    await routeAgentBrowserTab(uri, 'child');

    expect(invoke).toHaveBeenCalledWith('workspace:append-workstream-resource', {
      workspacePath: '/Users/me/project-a',
      workstreamId: 'root',
      resourceId: uri,
      matchBaseUri: 'virtual://com.nimbalyst.browser/agent-a',
    });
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

  it('keeps both tabs when two opens append to one off-screen workstream at the same time', async () => {
    // Stands in for main: reads see a snapshot, an append is applied in one step.
    const disk: Record<string, any> = {
      root: { openResources: [{ resource: { kind: 'file', resourceId: '/a.md', filePath: '/a.md' } }] },
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const invoke = vi.fn(async (channel: string, arg: any) => {
      if (channel === 'workspace:get-state') {
        const snapshot = JSON.parse(JSON.stringify({ workstreamStates: disk }));
        await tick();
        return snapshot;
      }
      if (channel === 'workspace:set-workstream-state') {
        await tick();
        disk[arg.workstreamId] = arg.state;
        return { success: true };
      }
      if (channel === 'workspace:append-workstream-resource') {
        await tick();
        const { entry, appended } = appendResourceToWorkstreamEntry(
          disk[arg.workstreamId], arg.workstreamId, arg.resourceId, arg.matchBaseUri,
        );
        disk[arg.workstreamId] = entry;
        return { success: true, appended };
      }
      return { success: true };
    });
    (window as any).electronAPI = { invoke };
    const tab1 = 'virtual://com.nimbalyst.browser/agent-c1?agent=1';
    const tab2 = 'virtual://com.nimbalyst.browser/agent-c2?agent=1';

    await Promise.all([
      appendResourceToSavedWorkstream('/Users/me/project-a', 'root', tab1, 'virtual://com.nimbalyst.browser/agent-c1'),
      appendResourceToSavedWorkstream('/Users/me/project-a', 'root', tab2, 'virtual://com.nimbalyst.browser/agent-c2'),
    ]);

    expect(disk.root.openResources.map((r: any) => r.resource.resourceId)).toEqual(['/a.md', tab1, tab2]);
  });

  it("merges a tab appended in main into a window that has that project loaded, also when it arrives mid-load", async () => {
    const tab = 'virtual://com.nimbalyst.browser/agent-live?agent=1';
    initWorkstreamState('/Users/me/project-a');
    applyAppendedWorkstreamResource('/Users/me/project-a', 'live-root', tab);
    applyAppendedWorkstreamResource('/Users/me/project-a', 'live-root', tab);
    expect(store.get(workstreamStateAtom('live-root')).openResources.map((r) => r.resource.resourceId)).toEqual([tab]);

    // Another project loaded here: nothing changes in memory.
    applyAppendedWorkstreamResource('/Users/me/project-b', 'other-root', tab);
    expect(store.get(workstreamStateAtom('other-root')).openResources).toEqual([]);

    // An append that lands while the project's states are being read is kept after the load.
    let release!: (v: unknown) => void;
    (window as any).electronAPI = {
      invoke: vi.fn((channel: string) =>
        channel === 'workspace:get-state' ? new Promise((r) => (release = r)) : Promise.resolve({ success: true }),
      ),
    };
    const loading = loadWorkstreamStates('/Users/me/project-c');
    const midTab = 'virtual://com.nimbalyst.browser/agent-mid?agent=1';
    applyAppendedWorkstreamResource('/Users/me/project-c', 'mid-root', midTab);
    release({ workstreamStates: { 'mid-root': { openResources: [] } } });
    await loading;
    expect(store.get(workstreamStateAtom('mid-root')).openResources.map((r) => r.resource.resourceId)).toEqual([midTab]);
  });

  it('keeps a tab opened by the ordinary route while its project is still loading', async () => {
    let release!: (v: unknown) => void;
    (window as any).electronAPI = {
      invoke: vi.fn((channel: string) =>
        channel === 'workspace:get-state' ? new Promise((r) => (release = r)) : Promise.resolve({ success: true }),
      ),
    };
    const loading = loadWorkstreamStates('/Users/me/project-d');
    const uri =
      'virtual://com.nimbalyst.browser/agent-during-load?url=https%3A%2F%2Fexample.com&agent=1&session=s&ws=load-root&project=%2FUsers%2Fme%2Fproject-d';
    await routeAgentBrowserTab(uri, 's');
    release({ workstreamStates: { 'load-root': { openResources: [] } } });
    await loading;
    expect(store.get(workstreamStateAtom('load-root')).openResources.map((r) => r.resource.resourceId)).toEqual([uri]);
  });
});
