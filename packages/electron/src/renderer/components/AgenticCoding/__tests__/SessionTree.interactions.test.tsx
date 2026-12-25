// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} /> }));
vi.mock('../SessionProviderIcon', () => ({ SessionProviderIcon: () => null }));
vi.mock('../SessionSpawnerLink', () => ({ SessionSpawnerLink: () => null }));
vi.mock('../../../services/ErrorNotificationService', () => ({
  errorNotificationService: { showInfo: vi.fn(), showError: vi.fn() },
}));
import { store } from '@nimbalyst/runtime/store';
import { SessionTree, sessionTreeSearchExpandAtom, useVisibleSessionTreeRows } from '../SessionTree.tsx';
import { SessionMovePicker } from '../SessionMovePicker';
import { WorkstreamSessionTabs } from '../../AgentMode/WorkstreamSessionTabs';
vi.mock('../../AgentMode/AgentSessionPanel', () => ({ AgentSessionPanel: () => null }));
import { WorkstreamEmptyState } from '../WorkstreamEmptyState';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { useSessionTreeMove } from '../useSessionTreeMove';
import {
  sessionRegistryAtom,
  sessionStoreAtom,
  sessionUnreadAtom,
  sessionProcessingAtom,
  pendingSessionRenameAtom,
  selectedWorkstreamAtom,
  setSelectedWorkstreamAtom,
  type SessionMeta,
} from '../../../store/atoms/sessions';
import {
  initWorkstreamState,
  workstreamStateAtom,
  setTreeExpandedForAtom,
  loadWorkstreamStates,
} from '../../../store/atoms/workstreamState';
import { errorNotificationService } from '../../../services/ErrorNotificationService';
import { agentModeLayoutAtomFamily, manualSessionOrderAtom, mergeWithDefaults } from '../../../store/atoms/agentMode';
const row = (
  id: string,
  parentSessionId: string | null = null,
  extra: Partial<SessionMeta> = {}
): SessionMeta => ({
  id,
  title: id,
  provider: 'claude-code',
  worktreeId: null,
  uncommittedCount: 0,
  createdAt: 1,
  updatedAt: 1,
  workspaceId: '/project',
  sessionType: 'session',
  messageCount: 0,
  childCount: 0,
  isArchived: false,
  isPinned: false,
  parentSessionId,
  ...extra,
});
let rows: SessionMeta[];
let invoke: ReturnType<typeof vi.fn>;
beforeEach(() => {
  initWorkstreamState('/project');
  rows = [
    row('root', null, { childCount: 1 }),
    row('middle', 'root', { childCount: 1 }),
    row('leaf', 'middle'),
    row('target'),
    row('foreign', null, { worktreeId: 'elsewhere' }),
  ];
  store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
  for (const r of rows) {
    store.set(workstreamStateAtom(r.id), { treeExpanded: null });
    store.set(sessionUnreadAtom(r.id), false);
    store.set(sessionProcessingAtom(r.id), false);
  }
  invoke = vi.fn(async (channel: string, ...args: any[]) => {
    if (channel === 'sessions:set-parent') {
      const payload = args[0];
      const old = store.get(sessionRegistryAtom).get(payload.sessionId)!;
      rows = rows.map((r) =>
        r.id === old.id
          ? {
              ...r,
              parentSessionId: payload.newParentId,
              createdBySessionId: payload.restoreManagerId !== undefined ? payload.restoreManagerId : r.createdBySessionId,
            }
          : r
      );
      return {
        success: true,
        previousParentId: old.parentSessionId,
        previousManagerId: old.createdBySessionId,
      };
    }
    if (channel === 'sessions:list') return { success: true, sessions: rows };
    return { success: true };
  });
  window.electronAPI = { invoke } as any;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function tree() {
  return render(
    <Provider store={store}>
      <SessionTree
        root={rows[0]}
        sessions={rows.slice(1, 3)}
        activeSessionId={null}
        onSessionSelect={vi.fn()}
      />
    </Provider>
  );
}
describe('tree interactions', () => {
  it.each(['sidebar', 'tab'] as const)('removes a workstream member from the %s menu', async surface => {
    const workstream = row('workstream', null, { sessionType: 'workstream', userWorkstream: true });
    const child = row('child', workstream.id);
    const descendant = row('descendant', child.id);
    rows = [workstream, child, descendant];
    store.set(sessionRegistryAtom, new Map(rows.map(session => [session.id, session])));
    store.set(sessionStoreAtom(child.id), {
      id: child.id, title: child.title, provider: child.provider ?? 'claude-code',
      createdAt: child.createdAt, updatedAt: child.updatedAt, messages: [],
    });
    render(<Provider store={store}>{surface === 'tab'
      ? <WorkstreamSessionTabs workspacePath="/project" workstreamId={workstream.id} sessions={[child.id]}
          activeSessionId={child.id} onSessionSelect={vi.fn()} />
      : <SessionTree root={workstream} sessions={[child, descendant]} activeSessionId={child.id}
          onSessionSelect={vi.fn()} />}</Provider>);
    fireEvent.contextMenu(screen.getByText('child'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove from workstream' }));
    await waitFor(() => expect(store.get(sessionRegistryAtom).get(child.id)?.parentSessionId).toBeNull());
    expect(invoke).toHaveBeenCalledWith('sessions:set-parent', {
      sessionId: child.id, newParentId: null, workspacePath: '/project',
    });
    expect(store.get(sessionRegistryAtom).get(descendant.id)?.parentSessionId).toBe(child.id);
  });

  it('offers the generic move action only on a nested ordinary session', () => {
    tree();
    fireEvent.contextMenu(screen.getByText('root'));
    expect(screen.queryByText('Move to top level')).toBeNull();
    expect(screen.queryByText('Remove from workstream')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    fireEvent.contextMenu(screen.getByText('middle'));
    expect(screen.getByText('Move to top level')).toBeDefined();
    expect(screen.queryByText('Remove from workstream')).toBeNull();
  });
  it('opens the ancestors of a title match during search without saving it, and its chevron still collapses', () => {
    store.set(workstreamStateAtom('root'), { treeExpanded: false });
    tree();
    expect(screen.queryByText('leaf')).toBeNull();
    act(() => store.set(sessionTreeSearchExpandAtom, new Map([['root', true], ['middle', true]])));
    expect(screen.queryByText('leaf')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse root' }));
    expect(screen.queryByText('middle')).toBeNull();
    expect(store.get(workstreamStateAtom('root')).treeExpanded).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    expect(screen.queryByText('leaf')).not.toBeNull();
    act(() => store.set(sessionTreeSearchExpandAtom, new Map()));
    expect(screen.queryByText('middle')).toBeNull();
    expect(store.get(workstreamStateAtom('root')).treeExpanded).toBe(false);
  });
  it('keeps an empty workstream distinct from an ordinary session when its children disappear', () => {
    const wrapper = row('workstream', null, { sessionType: 'workstream' });
    const child = row('child', 'workstream');
    const sibling = row('sibling', 'workstream');
    const onSelect = vi.fn();
    const onArchive = vi.fn();
    store.set(sessionRegistryAtom, new Map([wrapper, child, sibling].map(r => [r.id, r])));
    const view = render(<Provider store={store}><SessionTree root={wrapper} sessions={[child, sibling]}
      activeSessionId={null} onSessionSelect={onSelect} onSessionArchive={onArchive} /></Provider>);
    view.rerender(<Provider store={store}><SessionTree root={wrapper} sessions={[]}
      activeSessionId={null} onSessionSelect={onSelect} onSessionArchive={onArchive} /></Provider>);
    const header = screen.getByText('workstream').closest('.session-list-item')!;
    expect(header.getAttribute('data-session-type')).toBe('workstream');
    expect(header.querySelector('.session-list-item-icon [data-icon="folder"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Expand workstream' })).toBeNull();
    fireEvent.click(header);
    expect(onSelect).toHaveBeenCalledWith('workstream', expect.anything());
    fireEvent.contextMenu(header);
    fireEvent.click(screen.getByRole('button', { name: 'Archive Workstream' }));
    expect(onArchive).toHaveBeenCalledWith('workstream');
    expect(store.get(sessionRegistryAtom).get('workstream')?.sessionType).toBe('workstream');
    view.unmount();
    render(<Provider store={store}><SessionTree root={row('ordinary')} sessions={[]}
      activeSessionId={null} onSessionSelect={onSelect} /></Provider>);
    const ordinary = screen.getByText('ordinary').closest('.session-list-item')!;
    expect(ordinary.getAttribute('data-session-type')).toBe('session');
    expect(ordinary.querySelector('.workstream-icon')).toBeNull();
  });

  it('names a session with children a Session and keeps its provider icon; only the container is a Workstream', () => {
    const onArchive = vi.fn();
    tree();
    cleanup();
    render(<Provider store={store}><SessionTree root={rows[0]} sessions={rows.slice(1, 3)}
      activeSessionId={null} onSessionSelect={vi.fn()} onSessionArchive={onArchive} /></Provider>);
    const parent = screen.getByText('root').closest('.session-list-item')!;
    expect(parent.querySelector('[data-icon="folder"], [data-icon="folder_open"]')).toBeNull();
    fireEvent.contextMenu(parent);
    fireEvent.click(screen.getByRole('button', { name: 'Archive Session' }));
    expect(onArchive).toHaveBeenCalledWith('root');
  });

  it('moves a multi-selection into a workstream picked from the context menu, or into a new one', async () => {
    rows = [
      row('a'), row('b'),
      row('ws', null, { sessionType: 'workstream', userWorkstream: true }),
      row('plain'),
      row('tree-only', null, { worktreeId: 'wt' }),
    ];
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    invoke.mockImplementation(async (channel: string, payload?: any) => {
      if (channel === 'sessions:create') {
        rows = [...rows, row(payload.session.id, null, { sessionType: payload.session.sessionType, title: payload.session.title, userWorkstream: payload.session.metadata?.userWorkstream })];
        return { success: true, id: payload.session.id };
      }
      if (channel === 'sessions:set-parent') {
        rows = rows.map((r) => (r.id === payload.sessionId ? { ...r, parentSessionId: payload.newParentId } : r));
        return { success: true, previousParentId: null, previousManagerId: null };
      }
      if (channel === 'sessions:list') return { success: true, sessions: rows };
      return { success: true };
    });
    const view = render(<Provider store={store}><SessionTree root={rows[0]} sessions={[]} activeSessionId={null}
      onSessionSelect={vi.fn()} selectedSessionIds={new Set(['a', 'b'])} /></Provider>);
    fireEvent.contextMenu(screen.getByText('a').closest('.session-list-item')!);
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 sessions to workstream...' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['New workstream...', 'ws']);
    fireEvent.click(screen.getByRole('option', { name: 'ws' }));
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('b')?.parentSessionId).toBe('ws'));
    expect(store.get(sessionRegistryAtom).get('a')?.parentSessionId).toBe('ws');
    expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:set-parent').map(([, p]) => p.restoreManagerId)).toEqual([undefined, undefined]);

    view.unmount();
    render(<Provider store={store}><SessionTree root={store.get(sessionRegistryAtom).get('plain')} sessions={[]}
      activeSessionId={null} onSessionSelect={vi.fn()} /></Provider>);
    fireEvent.contextMenu(screen.getByText('plain').closest('.session-list-item')!);
    fireEvent.click(screen.getByRole('button', { name: 'Move to workstream...' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search workstreams' }), { target: { value: 'Release' } });
    fireEvent.click(screen.getByRole('option', { name: 'New workstream "Release"' }));
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('plain')?.parentSessionId).toBeTruthy());
    const created = store.get(sessionRegistryAtom).get(store.get(sessionRegistryAtom).get('plain')!.parentSessionId!)!;
    expect(created).toMatchObject({ title: 'Release', sessionType: 'workstream', userWorkstream: true });
  });

  it('says so when a new workstream is created but the sessions could not move into it', async () => {
    rows = [row('a'), row('b')];
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    invoke.mockImplementation(async (channel: string, payload?: any) =>
      channel === 'sessions:create' ? { success: true, id: payload.session.id }
        : channel === 'sessions:set-parent' ? (payload.sessionId === 'a' ? { success: true, previousParentId: null, previousManagerId: null } : { success: false, error: 'rejected' })
        : { success: true });
    render(<Provider store={store}><SessionTree root={rows[0]} sessions={[]} activeSessionId={null}
      onSessionSelect={vi.fn()} selectedSessionIds={new Set(['a', 'b'])} /></Provider>);
    fireEvent.contextMenu(screen.getByText('a').closest('.session-list-item')!);
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 sessions to workstream...' }));
    fireEvent.click(screen.getByRole('option', { name: 'New workstream...' }));
    await waitFor(() => expect(errorNotificationService.showError).toHaveBeenCalledWith(
      'Some sessions were not moved', expect.stringContaining('1 of 2')));
    expect([...store.get(sessionRegistryAtom).values()].some((r) => r.sessionType === 'workstream')).toBe(true);

    vi.mocked(errorNotificationService.showError).mockClear();
    invoke.mockImplementation(async (channel: string, payload?: any) =>
      channel === 'sessions:create' ? { success: true, id: payload.session.id }
        : channel === 'sessions:set-parent' ? { success: false, error: 'rejected' } : { success: true });
    fireEvent.contextMenu(screen.getByText('a').closest('.session-list-item')!);
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 sessions to workstream...' }));
    fireEvent.click(screen.getByRole('option', { name: 'New workstream...' }));
    await waitFor(() => expect(errorNotificationService.showError).toHaveBeenCalledWith(
      'Sessions not moved', expect.stringContaining('is empty')));
  });

  it('highlights the selected empty workstream although it is never the active session', () => {
    const ws = row('ws', null, { sessionType: 'workstream', userWorkstream: true });
    store.set(sessionRegistryAtom, new Map([[ws.id, ws]]));
    store.set(setSelectedWorkstreamAtom, { workspacePath: '/project', selection: { type: 'workstream', id: 'ws' } });
    render(<Provider store={store}><SessionTree root={ws} sessions={[]} activeSessionId={null}
      projectPath="/project" onSessionSelect={vi.fn()} /></Provider>);
    const header = screen.getByText('ws').closest('.session-list-item')!;
    expect(header.getAttribute('data-session-type')).toBe('workstream');
    expect(header.classList.contains('active')).toBe(true);
  });

  it('opens the title editor on a newly created workstream and saves the typed name', () => {
    const ws = row('ws', null, { sessionType: 'workstream', userWorkstream: true, title: 'New Workstream' });
    store.set(sessionRegistryAtom, new Map([[ws.id, ws]]));
    const onRename = vi.fn();
    act(() => store.set(pendingSessionRenameAtom, 'ws'));
    render(<Provider store={store}><SessionTree root={ws} sessions={[]} activeSessionId={null}
      onSessionSelect={vi.fn()} onSessionRename={onRename} /></Provider>);
    const input = screen.getByDisplayValue('New Workstream');
    expect(store.get(pendingSessionRenameAtom)).toBeNull();
    fireEvent.change(input, { target: { value: 'Release' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('ws', 'Release');
  });

  it('starts a session inside the empty workstream from its empty state', async () => {
    const ws = row('ws', null, { sessionType: 'workstream', userWorkstream: true });
    store.set(sessionRegistryAtom, new Map([[ws.id, ws]]));
    store.set(activeWorkspacePathAtom, '/project');
    store.set(setSelectedWorkstreamAtom, { workspacePath: '/project', selection: { type: 'workstream', id: 'ws' } });
    invoke.mockImplementation(async (channel: string, payload?: any) =>
      channel === 'sessions:create' ? { success: true, id: payload.session.id }
        : channel === 'sessions:list-children' ? { success: true, children: [] } : { success: true });
    render(<Provider store={store}><WorkstreamEmptyState workstreamId="ws" /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'New session in this workstream' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create',
      expect.objectContaining({ session: expect.objectContaining({ parentSessionId: 'ws' }) })));
    expect(store.get(selectedWorkstreamAtom('/project'))).toEqual({ type: 'workstream', id: 'ws' });
  });

  it('accepts a session dropped onto an empty workstream row', async () => {
    rows = [row('ws', null, { sessionType: 'workstream', userWorkstream: true }), row('loose')];
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    render(<Provider store={store}>
      <SessionTree root={rows[0]} sessions={[]} activeSessionId={null} onSessionSelect={vi.fn()} />
      <SessionTree root={rows[1]} sessions={[]} activeSessionId={null} onSessionSelect={vi.fn()} />
    </Provider>);
    const payload = new Map<string, string>();
    const dataTransfer = { types: ['application/x-nimbalyst-session'], setData: (k: string, v: string) => payload.set(k, v),
      getData: (k: string) => payload.get(k), dropEffect: 'move', effectAllowed: 'move' };
    const fire = (title: string, name: string) => {
      const element = screen.getByText(title).closest('.session-list-item')! as HTMLElement;
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 40 } as DOMRect);
      const event = new MouseEvent(name, { bubbles: true, cancelable: true, clientY: 20 });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(element, event);
    };
    fire('loose', 'dragstart');
    fire('ws', 'dragover');
    expect(dataTransfer.dropEffect).toBe('move');
    screen.getByText('into ws');
    fire('ws', 'drop');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:set-parent',
      expect.objectContaining({ sessionId: 'loose', newParentId: 'ws' })));
  });

  it('flattens each tree to one entry per visible row so a virtual list never holds a whole tree', () => {
    const trees = [{ key: 'root', rows: rows.slice(0, 3) }];
    const { result } = renderHook(() => useVisibleSessionTreeRows(trees, null, '/project'), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    const visible = () => result.current.get('root')!.map((r) => [r.node.session.id, r.node.depth - r.baseDepth]);
    expect(visible()).toEqual([['root', 0]]);
    act(() => store.set(sessionProcessingAtom('leaf'), true));
    expect(visible()).toEqual([['root', 0], ['middle', 1], ['leaf', 2]]);
    act(() => store.set(workstreamStateAtom('middle'), { treeExpanded: false }));
    expect(visible()).toEqual([['root', 0], ['middle', 1]]);
  });

  it('collapse all and expand all set every parent, overriding auto-expand from unread children', () => {
    const trees = [{ key: 'root', rows: rows.slice(0, 3) }];
    const parents = ['root', 'middle'];
    act(() => store.set(sessionUnreadAtom('leaf'), true));
    const { result } = renderHook(() => useVisibleSessionTreeRows(trees, null, '/project'), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    const ids = () => result.current.get('root')!.map((r) => r.node.session.id);
    expect(ids()).toEqual(['root', 'middle', 'leaf']);
    act(() => store.set(setTreeExpandedForAtom, { ids: parents, expanded: false }));
    expect(ids()).toEqual(['root']);
    act(() => store.set(setTreeExpandedForAtom, { ids: [...parents, 'root'], expanded: true }));
    expect(ids()).toEqual(['root', 'middle', 'leaf']);
    expect(store.get(workstreamStateAtom('middle')).treeExpanded).toBe(true);
    expect(store.get(workstreamStateAtom('target')).treeExpanded).toBeNull();
  });

  it.each([false, true])('pins and unpins a merged header using the wrapper placement identity (pinned=%s)', (isPinned) => {
    const wrapper = row('wrapper', null, {sessionType: 'workstream', childCount: 1, isPinned});
    const child = row('child', 'wrapper', {isPinned: !isPinned});
    store.set(sessionRegistryAtom, new Map([wrapper, child].map(r => [r.id, r])));
    const onPin = vi.fn((id: string, pinned: boolean) => {
      const registry = new Map(store.get(sessionRegistryAtom));
      registry.set(id, {...registry.get(id)!, isPinned: pinned});
      store.set(sessionRegistryAtom, registry);
    });
    render(<Provider store={store}><SessionTree root={wrapper} sessions={[child]}
      activeSessionId={null} onSessionSelect={vi.fn()} onSessionPinToggle={onPin} /></Provider>);
    const header = screen.getByText('child').closest('.session-list-item')!;
    expect(header.classList.contains('pinned')).toBe(isPinned);
    fireEvent.contextMenu(header);
    fireEvent.click(screen.getByRole('button', {name: isPinned ? 'Unpin' : 'Pin'}));
    expect(onPin).toHaveBeenCalledWith('wrapper', !isPinned);
    expect(store.get(sessionRegistryAtom).get('wrapper')?.isPinned).toBe(!isPinned);
    expect(header.classList.contains('pinned')).toBe(!isPinned);
    expect(store.get(sessionRegistryAtom).get('child')?.isPinned).toBe(!isPinned);
  });

  it('opens running or unread ancestor paths, honors explicit collapse and restores per-row preferences', async () => {
    act(() => store.set(sessionUnreadAtom('leaf'), true));
    const view = tree();
    screen.getByText('leaf');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse middle' }));
    expect(screen.queryByText('leaf')).toBeNull();
    act(() => store.set(sessionProcessingAtom('leaf'), true));
    expect(screen.queryByText('leaf')).toBeNull();
    view.unmount();
    const saved = { workstreamStates: { middle: { treeExpanded: false }, root: { treeExpanded: true } } };
    // The load first writes out the collapse still waiting to be saved.
    invoke.mockImplementation(async (channel: string) =>
      channel === 'workspace:get-state' ? saved : { success: true });
    await act(() => loadWorkstreamStates('/project'));
    tree();
    expect(screen.queryByText('leaf')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand middle' }));
    screen.getByText('leaf');
  });
  it('filters invalid parents and accepts a searched parent with the keyboard', async () => {
    const move = vi.fn().mockResolvedValue(true);
    const close = vi.fn();
    render(
      <Provider store={store}>
        <SessionMovePicker sessionId="root" onMove={move} onClose={close} />
      </Provider>
    );
    const input = screen.getByRole('textbox', { name: 'Search parent sessions' });
    fireEvent.change(input, { target: { value: 'leaf' } });
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.change(input, { target: { value: 'target' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(move).toHaveBeenCalledWith('target'));
    expect(close).toHaveBeenCalledOnce();
  });
  it('moves a subtree without converting the target and Undo restores its former manager', async () => {
    rows = rows.map((r) => (r.id === 'middle' ? { ...r, createdBySessionId: 'root' } : r));
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    function Move() {
      const { move } = useSessionTreeMove('middle', '/project');
      return <button onClick={() => void move('middle', 'target')}>Move</button>;
    }
    render(
      <Provider store={store}>
        <Move />
      </Provider>
    );
    fireEvent.click(screen.getByText('Move'));
    await waitFor(() => expect(errorNotificationService.showInfo).toHaveBeenCalledOnce());
    expect(store.get(sessionRegistryAtom).get('middle')?.parentSessionId).toBe('target');
    expect(store.get(sessionRegistryAtom).get('leaf')?.parentSessionId).toBe('middle');
    // A move never makes the new parent a manager; the old one is no longer an ancestor.
    expect(store.get(sessionRegistryAtom).get('middle')?.createdBySessionId).toBeNull();
    const options = vi.mocked(errorNotificationService.showInfo).mock.calls[0][2];
    await act(async () => options?.action?.onClick());
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('middle')?.parentSessionId).toBe('root'));
    expect(invoke).toHaveBeenCalledWith(
      'sessions:set-parent',
      expect.objectContaining({ newParentId: 'root', restoreManagerId: 'root' })
    );
    expect(invoke.mock.calls.some(([channel]) => channel === 'sessions:create')).toBe(false);
  });
  it('a bulk move invalidates an earlier single-move Undo', async () => {
    function Move() {
      const { move, moveMany } = useSessionTreeMove('target', '/project');
      return <>
        <button onClick={() => void move('target', 'root')}>Single</button>
        <button onClick={() => void moveMany(['target', 'leaf'], 'middle')}>Bulk</button>
      </>;
    }
    render(<Provider store={store}><Move /></Provider>);
    fireEvent.click(screen.getByText('Single'));
    await waitFor(() => expect(errorNotificationService.showInfo).toHaveBeenCalledOnce());
    const undo = vi.mocked(errorNotificationService.showInfo).mock.calls[0][2]!.action!.onClick;
    fireEvent.click(screen.getByText('Bulk'));
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('target')?.parentSessionId).toBe('middle'));
    const moves = () => invoke.mock.calls.filter(([channel]) => channel === 'sessions:set-parent').length;
    const before = moves();
    await act(async () => undo());
    expect(moves()).toBe(before);
    expect(store.get(sessionRegistryAtom).get('target')?.parentSessionId).toBe('middle');
  });
  it('rejects descendant and foreign-worktree drops, and dropping between rows adopts their parent', async () => {
    function DragRow({ id }: { id: string }) {
      const drag = useSessionTreeMove(id, '/project');
      return (
        <div
          data-testid={`drag-${id}`}
          draggable
          onDragStart={drag.onDragStart}
          onDragOver={drag.onDragOver}
          onDrop={drag.onDrop}
        >
          {id}
        </div>
      );
    }
    render(
      <Provider store={store}>
        <DragRow id="middle" />
        <DragRow id="leaf" />
        <DragRow id="target" />
        <DragRow id="foreign" />
      </Provider>
    );
    const payload = new Map<string, string>();
    const dataTransfer = {
      types: ['application/x-nimbalyst-session'],
      setData: (key: string, value: string) => payload.set(key, value),
      getData: (key: string) => payload.get(key),
      dropEffect: 'move',
      effectAllowed: 'move',
    };
    const dragEvent = (id: string, name: string, y = 20) => {
      const element = screen.getByTestId(`drag-${id}`);
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 40 } as DOMRect);
      const event = new MouseEvent(name, { bubbles: true, cancelable: true, clientY: y });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(element, event);
    };
    dragEvent('middle', 'dragstart');
    dragEvent('leaf', 'dragover');
    expect(dataTransfer.dropEffect).toBe('none');
    dragEvent('foreign', 'dragover');
    expect(dataTransfer.dropEffect).toBe('none');
    expect(invoke.mock.calls.some(([channel]) => channel === 'sessions:set-parent')).toBe(false);
    dragEvent('target', 'dragstart');
    dragEvent('leaf', 'dragover', 1);
    expect(dataTransfer.dropEffect).toBe('move');
    dragEvent('leaf', 'drop', 1);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        'sessions:set-parent',
        expect.objectContaining({ sessionId: 'target', newParentId: 'middle' })
      )
    );
  });

  it('sorted by Manual, an edge drop places the session there without moving it; sorted by date it does nothing (#2028)', async () => {
    store.set(activeWorkspacePathAtom, '/project');
    function DragRow({ id }: { id: string }) {
      const drag = useSessionTreeMove(id, '/project');
      return <div data-testid={`drag-${id}`} draggable onDragStart={drag.onDragStart} onDragOver={drag.onDragOver} onDrop={drag.onDrop}>{id}{drag.hint?.label}</div>;
    }
    render(
      <Provider store={store}>
        <DragRow id="root" />
        <DragRow id="target" />
      </Provider>
    );
    const payload = new Map<string, string>();
    const dataTransfer = { types: ['application/x-nimbalyst-session'], setData: (k: string, v: string) => payload.set(k, v), getData: (k: string) => payload.get(k), dropEffect: 'move', effectAllowed: 'move' };
    const dragEvent = (id: string, name: string, y: number) => {
      const element = screen.getByTestId(`drag-${id}`);
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 40 } as DOMRect);
      const event = new MouseEvent(name, { bubbles: true, cancelable: true, clientY: y });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(element, event);
    };
    const layout = (sortOrder: string) => store.set(agentModeLayoutAtomFamily('/project'), mergeWithDefaults({ sessionHistoryLayout: { sortOrder, manualOrder: ['target', 'root'] } as never }));

    layout('updated');
    dragEvent('target', 'dragstart', 20);
    dragEvent('root', 'drop', 39);
    await act(async () => {});
    expect(store.get(manualSessionOrderAtom)).toEqual(['target', 'root']);

    layout('manual');
    dragEvent('target', 'dragstart', 20);
    dragEvent('root', 'dragover', 39);
    expect(screen.getByTestId('drag-root').textContent).toContain('move here');
    dragEvent('root', 'drop', 39);
    // 'foreign' was never placed, so it is fixed at the top where it was shown.
    await waitFor(() => expect(store.get(manualSessionOrderAtom)).toEqual(['foreign', 'root', 'target']));
    expect(invoke.mock.calls.some(([channel]) => channel === 'sessions:set-parent')).toBe(false);
  });
});
