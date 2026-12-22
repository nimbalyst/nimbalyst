import React, { useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { workstreamStateAtom } from '../../../store/atoms/workstreamState';
import { AgentMode } from '../AgentMode';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { selectedHostSessionAtom } from '../../../store/atoms/hostSessions';
import type { AgentModeRef } from '../AgentMode';

vi.mock('../../../store', async () => {
  const { atom } = await import('jotai');
  const { store } = await import('@nimbalyst/runtime/store');
  const selected = atom({ id: 'restored-session', type: 'session' });
  const role = atom('standard');
  const { activeWorkspacePathAtom } = await import('../../../store/atoms/openProjects');
  const { selectedHostSessionAtom } = await import('../../../store/atoms/hostSessions');
  const viewed = new Map<string, import('jotai').Atom<{ id: string; type: string } | null>>();
  return {
    store,
    selectedWorkstreamAtom: () => selected,
    // The real rule over the mocked selection: none while a host session is shown.
    viewedWorkstreamAtom: (path: string) => {
      if (!viewed.has(path)) viewed.set(path, atom((get) => (get(selectedHostSessionAtom(path)) ? null : get(selected))));
      return viewed.get(path)!;
    },
    sessionHistoryWidthAtom: atom(260), sessionHistoryCollapsedAtom: atom(false),
    sessionAgentRoleAtom: () => role, isRestoringNavigationAtom: atom(false),
    activeSessionIdAtom: atom(null), viewModeAtom: atom('list'),
    initSessionList: vi.fn(), initSessionEditors: vi.fn(),
    initAgentModeLayout: (path: string, options?: { setActive?: boolean }) => {
      if (options?.setActive !== false) store.set(activeWorkspacePathAtom, path);
    },
    registerWorkstreamSelectedHook: () => () => {},
    ...Object.fromEntries(['setSelectedWorkstreamAtom', 'setSessionHistoryWidthAtom',
      'addSessionFullAtom', 'refreshSessionListAtom', 'pushNavigationEntryAtom',
      'setViewModeAtom', 'fetchSessionSharesAtom'].map(name => [name, atom(null, () => {})])),
  };
});
vi.mock('../../../store/atoms/agentFileViewer', async () => { const { atom } = await import('jotai'); return { selectAgentRightPanelModeAtom: atom(null, () => {}), moveWorkstreamEditorAtom: atom(null, () => {}) }; });
vi.mock('../../../store/atoms/blitz', async () => { const { atom } = await import('jotai'); return { blitzAnalysisCreatedAtom: atom(null, () => {}) }; });
vi.mock('../../../store/atoms/agentMode', async () => { const { atom } = await import('jotai'); return { requestOpenSessionAtom: atom(null, () => {}), toggleSessionHistoryCollapsedAtom: atom(null, () => {}) }; });
vi.mock('../../../tips/atoms', async () => { const { atom } = await import('jotai'); return { tipCreateWorktreeSessionRequestAtom: atom(null, () => {}) }; });
vi.mock('../../../store/atoms/appSettings', async () => { const { atom } = await import('jotai'); return { defaultAgentModelAtom: atom(null, () => {}) }; });
vi.mock('../../../store/actions/sessionHistoryActions', async () => { const { atom } = await import('jotai'); return { blitzDialogOpenAtom: atom(null, () => {}), sessionQuickOpenRequestedAtom: atom(null, () => {}), selectSessionActionAtom: atom(null, () => {}), openSessionInTabActionAtom: atom(null, () => {}), createNewSessionActionAtom: atom(null, () => {}), openFirstSessionInEmptyProjectActionAtom: atom(null, () => {}), createNewWorktreeSessionActionAtom: atom(null, () => {}), createWorktreeSessionCoreActionAtom: atom(null, () => {}), addSessionToWorktreeActionAtom: atom(null, () => {}) }; });
vi.mock('../../../hooks/useGitRepoProbe', () => ({ useGitRepoProbe: () => true }));
vi.mock('../../../hooks/useSuperLoop', () => ({ useSuperLoopInit: () => {} }));
vi.mock('../../../store/sessionStateListeners', () => ({ initSessionStateListeners: () => () => {}, updateSessionStateListenerWorkspace: () => {} }));
vi.mock('../../../store/listeners/fileStateListeners', () => ({ initFileStateListeners: () => () => {} }));
vi.mock('../../../store/listeners/fileTreeListeners', () => ({ initFileTreeListeners: () => () => {} }));
vi.mock('../../../store/listeners/sessionListListeners', () => ({ initSessionListListeners: () => () => {} }));
vi.mock('../../../store/listeners/sessionTranscriptListeners', () => ({ initSessionTranscriptListeners: () => () => {} }));
vi.mock('../../../store/listeners/deepLinkListeners', () => ({ initDeepLinkListeners: () => () => {} }));
vi.mock('../../../store/listeners/trayListeners', async () => ({
  initTrayListeners: () => () => {}, trayNewSessionRequestAtom: (await import('jotai')).atom(null),
}));
vi.mock('../../AgenticCoding/SessionHistory', () => ({ SessionHistory: () => null }));
vi.mock('../../AgenticCoding/HostSessionPanel', () => ({ HostSessionPanel: () => null }));
vi.mock('../../TrackerMode/SessionKanbanBoard', () => ({ SessionKanbanBoard: () => null }));
vi.mock('../../BlitzDialog/BlitzDialog', () => ({ BlitzDialog: () => null }));
vi.mock('../../MetaAgentMode/MetaAgentMode', () => ({ MetaAgentMode: () => null }));
vi.mock('../../AgenticCoding/ResizablePanel', () => ({ ResizablePanel: ({ rightPanel }: { rightPanel: React.ReactNode }) => rightPanel }));
vi.mock('../AgentWorkstreamPanel', () => ({
  AgentWorkstreamPanel: ({ workspacePath, workstreamId }: { workspacePath: string; workstreamId: string }) => {
    // GitOperationsPanel clears saved staging in a passive effect when restored
    // Git status is already clean. Exercise the real persistence path here.
    useEffect(() => { store.set(workstreamStateAtom(workstreamId), { commitMessage: workspacePath }); }, [workspacePath, workstreamId]);
    return null;
  },
}));

afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('initializes persistence before restored child effects and routes writes after a project switch', async () => {
  vi.useFakeTimers();
  const invoke = vi.fn(async (channel: string) => channel === 'workspace:get-state' ? {} : true);
  vi.stubGlobal('window', Object.assign(window, { electronAPI: { invoke } }));
  // A late primary-workspace render must not steal the restored rail selection.
  store.set(activeWorkspacePathAtom, '/restored-project');
  const view = render(<AgentMode workspacePath="/project-32" workspaceName="project-32" />);
  expect(store.get(activeWorkspacePathAtom)).toBe('/restored-project');
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(invoke).toHaveBeenCalledWith('workspace:set-workstream-state', expect.objectContaining({ workspacePath: '/project-32', workstreamId: 'restored-session' }));
  invoke.mockClear();
  view.rerender(<AgentMode workspacePath="/project-01" workspaceName="project-01" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(invoke).toHaveBeenCalledWith('workspace:set-workstream-state', expect.objectContaining({ workspacePath: '/project-01', workstreamId: 'restored-session' }));
  expect(invoke).not.toHaveBeenCalledWith('workspace:set-workstream-state', expect.objectContaining({ workspacePath: '/project-32' }));
});

it('while a remote host session is shown, the workstream panel actions change nothing of the hidden workstream, in memory or saved', async () => {
  vi.useFakeTimers();
  const invoke = vi.fn(async (channel: string) => channel === 'workspace:get-state' ? {} : true);
  vi.stubGlobal('window', Object.assign(window, { electronAPI: { invoke } }));
  store.set(activeWorkspacePathAtom, '/project-44');
  const ref = React.createRef<AgentModeRef>();
  const panelStates: Array<{ available: boolean }> = [];
  // The app's provider, so the component reads the store this test writes.
  render(<Provider store={store}><AgentMode ref={ref} workspacePath="/project-44" workspaceName="project-44" onPanelStateChange={(state) => panelStates.push(state)} /></Provider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(panelStates.at(-1)?.available).toBe(true);

  act(() => { store.set(selectedHostSessionAtom('/project-44'), 'host:h:s1'); });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  const before = JSON.stringify(store.get(workstreamStateAtom('restored-session')));
  // The window offers no right panel for the hidden workstream (the pane control and its menu read this).
  expect(panelStates.at(-1)?.available).toBe(false);
  invoke.mockClear();
  act(() => {
    ref.current!.toggleRightPanel();
    ref.current!.showRightPanel('edited-files');
    ref.current!.nextTab();
    ref.current!.previousTab();
    ref.current!.closeActiveTab();
    ref.current!.toggleEditorMaximized();
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(JSON.stringify(store.get(workstreamStateAtom('restored-session')))).toBe(before);
  expect(invoke.mock.calls.filter(([channel]) => channel === 'workspace:set-workstream-state' || channel === 'app-settings:set')).toEqual([]);
  act(() => { store.set(selectedHostSessionAtom('/project-44'), null); });
});
