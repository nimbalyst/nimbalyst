// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { activeWorkspacePathAtom } from '../../atoms/openProjects';
import {
  selectedWorkstreamAtom,
  sessionListLoadedWorkspaceAtom,
  sessionListWorkspaceAtom,
  sessionRegistryAtom,
} from '../../atoms/sessions';
import { initWorkstreamState } from '../../atoms/workstreamState';
import { openFirstSessionInEmptyProjectActionAtom } from '../sessionHistoryActions';

vi.mock('../../../services/ErrorNotificationService', () => ({
  errorNotificationService: { showError: vi.fn() },
}));

// The action opens a first session once per project per window, so each test
// uses its own project path.
let project = 0;
function emptyProject(options: { listLoaded: boolean }) {
  const workspacePath = `/projects/first-session-${++project}`;
  const invoke = vi.fn(async (channel: string, payload?: any) =>
    channel === 'sessions:create' ? { success: true, id: payload.session.id } : null
  );
  vi.stubGlobal('window', { electronAPI: { invoke }, dispatchEvent: vi.fn() });
  // Selecting a session persists the selection for its project.
  initWorkstreamState(workspacePath);
  const store = createStore();
  store.set(activeWorkspacePathAtom, workspacePath);
  store.set(sessionListWorkspaceAtom, workspacePath);
  if (options.listLoaded) store.set(sessionListLoadedWorkspaceAtom, workspacePath);
  const created = () => invoke.mock.calls.filter(([channel]) => channel === 'sessions:create');
  return { workspacePath, store, created };
}

describe('opening the first session in a project with none', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('creates one session the app started, selects it, and does not make another', async () => {
    const { workspacePath, store, created } = emptyProject({ listLoaded: true });

    const sessionId = await store.set(openFirstSessionInEmptyProjectActionAtom, workspacePath);

    expect(created()).toHaveLength(1);
    expect(created()[0][1]).toMatchObject({ workspaceId: workspacePath, launchSource: 'app_startup', hadPrefilledPrompt: false });
    expect(store.get(selectedWorkstreamAtom(workspacePath))).toMatchObject({ type: 'session', id: sessionId });

    // The user archives it: the project is empty again, but it is not replaced.
    store.set(sessionRegistryAtom, new Map());
    await expect(store.set(openFirstSessionInEmptyProjectActionAtom, workspacePath)).resolves.toBeUndefined();
    expect(created()).toHaveLength(1);
  });

  it('waits for the project list to load, so a project whose sessions have not arrived gets none', async () => {
    const { workspacePath, store, created } = emptyProject({ listLoaded: false });

    await expect(store.set(openFirstSessionInEmptyProjectActionAtom, workspacePath)).resolves.toBeUndefined();
    expect(created()).toHaveLength(0);

    // The list arrives with a session in it.
    store.set(sessionRegistryAtom, new Map([['existing', { id: 'existing', workspaceId: workspacePath }]]) as any);
    store.set(sessionListLoadedWorkspaceAtom, workspacePath);
    await expect(store.set(openFirstSessionInEmptyProjectActionAtom, workspacePath)).resolves.toBeUndefined();
    expect(created()).toHaveLength(0);
  });
});
