import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import {
  initWindowMode,
  resetWindowMode,
  setWindowModeAtom,
  windowModeAtom,
  type ContentMode,
} from '../windowMode';
import { activeExtensionPanelAtom, activeExtensionBottomPanelAtom } from '../extensionPanels';
import { activeWorkspacePathAtom } from '../openProjects';

vi.mock('../../../services/document-model/DocumentModelRegistry', () => ({
  DocumentModelRegistry: { flushAll: vi.fn(async () => undefined) },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

describe('window mode hydration', () => {
  beforeEach(() => {
    resetWindowMode();
  });

  afterEach(() => {
    resetWindowMode();
    store.set(activeExtensionPanelAtom, null);
    store.set(activeExtensionBottomPanelAtom, null);
    store.set(activeWorkspacePathAtom, null);
    vi.unstubAllGlobals();
  });

  it.each(['before', 'during'])('keeps a deep-link mode selected %s workspace hydration', async (when) => {
    const state = deferred<{ activeMode: 'files' }>();
    vi.stubGlobal('window', { electronAPI: { invoke: vi.fn(() => state.promise) } });
    store.set(activeWorkspacePathAtom, '/workspace-link');
    if (when === 'before') store.set(setWindowModeAtom, 'agent');
    const loading = initWindowMode('/workspace-link');
    if (when === 'during') store.set(setWindowModeAtom, 'agent');
    state.resolve({ activeMode: 'files' });
    await loading;
    expect(store.get(windowModeAtom)).toBe('agent');
  });

  it('falls back to files for a saved mode that no longer exists and writes the fallback back once', async () => {
    // Wiki mode was removed; a workspace saved while it was open must still load,
    // and main (which reads the persisted mode for Cmd+N) must see the fallback.
    const invoke = vi.fn(async (channel: string) => (channel === 'workspace:get-state' ? { activeMode: 'wiki' } : undefined));
    vi.stubGlobal('window', { electronAPI: { invoke } });
    store.set(activeWorkspacePathAtom, '/workspace-removed-mode');
    await initWindowMode('/workspace-removed-mode');
    expect(store.get(windowModeAtom)).toBe('files');
    expect(invoke.mock.calls.filter(([channel]) => channel === 'workspace:update-state'))
      .toEqual([['workspace:update-state', '/workspace-removed-mode', { activeMode: 'files' }]]);

    // A valid saved mode is not rewritten.
    resetWindowMode();
    invoke.mockClear();
    invoke.mockImplementation(async (channel: string) => (channel === 'workspace:get-state' ? { activeMode: 'tracker' } : undefined));
    store.set(activeWorkspacePathAtom, '/workspace-valid-mode');
    await initWindowMode('/workspace-valid-mode');
    expect(store.get(windowModeAtom)).toBe('tracker');
    expect(invoke.mock.calls.some(([channel]) => channel === 'workspace:update-state')).toBe(false);
  });

  it.each([
    ['no file queued', [], 'agent'],
    ['a file queued for this window', [{ requestId: 1, path: '/new-project/notes.md', workspacePath: '/new-project' }], 'files'],
  ] as const)('opens a project with no saved mode in the right mode with %s', async (_label, pending, expected) => {
    // A first project opens in Agent mode; one opened to show a file from
    // Finder or the CLI lands in Files mode with that file.
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'workspace:get-state') return { activeMode: undefined };
      if (channel === 'file:pending-opens') return pending;
      return undefined;
    });
    vi.stubGlobal('window', { electronAPI: { invoke } });
    store.set(activeWorkspacePathAtom, '/new-project');
    await initWindowMode('/new-project');
    expect(store.get(windowModeAtom)).toBe(expected);
    // Persisted so main's Cmd+N reads the same mode.
    expect(invoke.mock.calls.filter(([channel]) => channel === 'workspace:update-state'))
      .toEqual([['workspace:update-state', '/new-project', { activeMode: expected }]]);
  });

  it.each<ContentMode>(['files', 'agent', 'tracker', 'collab', 'org', 'pr-review', 'settings'])(
    'reveals %s through fullscreen, sidebar, and bottom panels even when already selected',
    (mode) => {
      vi.stubGlobal('window', { electronAPI: { featureUsage: { record: vi.fn(async () => undefined) } } });
      for (const previousMode of ['files', mode] as ContentMode[]) {
        for (const panelId of ['com.nimbalyst.project-graph.graph', 'extension.sidebar']) {
          store.set(windowModeAtom, previousMode);
          store.set(activeExtensionPanelAtom, panelId);
          store.set(activeExtensionBottomPanelAtom, 'extension.bottom');
          store.set(setWindowModeAtom, mode);
          expect(store.get(windowModeAtom)).toBe(mode);
          expect(store.get(activeExtensionPanelAtom)).toBeNull();
          expect(store.get(activeExtensionBottomPanelAtom)).toBeNull();
        }
      }
    },
  );

  it('does not let a stale workspace response replace the active workspace mode', async () => {
    const workspaceA = deferred<{ activeMode: 'agent' }>();
    const workspaceB = deferred<{ activeMode: 'tracker' }>();
    const invoke = vi.fn((_channel: string, workspacePath: string) => (
      workspacePath === '/workspace-a' ? workspaceA.promise : workspaceB.promise
    ));
    vi.stubGlobal('window', { electronAPI: { invoke } });

    const loadA = initWindowMode('/workspace-a');
    const loadB = initWindowMode('/workspace-b');

    workspaceB.resolve({ activeMode: 'tracker' });
    await loadB;
    expect(store.get(windowModeAtom)).toBe('tracker');

    workspaceA.resolve({ activeMode: 'agent' });
    await loadA;
    expect(store.get(windowModeAtom)).toBe('tracker');

    await initWindowMode('/workspace-a');
    expect(store.get(windowModeAtom)).toBe('agent');
  });
});
