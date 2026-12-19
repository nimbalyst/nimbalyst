// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const track = vi.hoisted(() => vi.fn());
vi.mock('../../../analytics/track', () => ({ track, analyticsClient: { capture: track, people: { set: vi.fn() } } }));
vi.mock('../../AgentReadiness/AgentReadinessPanel', () => ({ AgentReadinessPanel: () => null }));
// Settings itself is large; these tests check what opens it and with which scope.
const settingsProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../Settings/SettingsView', () => ({
  SettingsView: (props: Record<string, unknown>) => {
    settingsProps.push(props);
    return <div data-testid="settings-view">{String(props.initialCategory)}</div>;
  },
}));
// The toast container imports the whole `@nimbalyst/runtime` barrel (editor,
// transcript) for one clipboard helper. That was most of this file's cold load
// time, and no test here looks at a toast.
vi.mock('../../ErrorToast/ErrorToast', () => ({ ErrorToastContainer: () => null }));

const ipc = vi.hoisted(() => ({ results: new Map<string, unknown>(), listeners: new Map<string, (...args: unknown[]) => void>() }));
const api = {
  invoke: vi.fn(async (channel: string) => ipc.results.get(channel) ?? null),
  on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
    ipc.listeners.set(channel, listener);
    return () => ipc.listeners.delete(channel);
  }),
  getInitialState: vi.fn(async () => ({ mode: 'empty', setupPending: false, safeMode: false })),
  setTitle: vi.fn(),
  getPathForFile: vi.fn(() => '/dropped/folder'),
  workspaceManager: {
    getRecentWorkspaces: vi.fn(),
    getWorkspaceStats: vi.fn(),
    openFolderDialog: vi.fn(),
    createWorkspaceDialog: vi.fn(),
    openWorkspace: vi.fn(),
    removeRecent: vi.fn(),
  },
  tutorial: { start: vi.fn(), getStatus: vi.fn() },
  projectMigration: { canMove: vi.fn(), move: vi.fn(), rename: vi.fn() },
};
(window as unknown as { electronAPI: unknown }).electronAPI = api;

const { StartPage } = await import('../StartPage');
const { ONBOARDING_SETUP_DRAFT_KEY } = await import('../../../utils/onboardingCompletion');
// Loaded with the file, not inside the first shell test: the shell's module
// graph takes seconds to load cold, which is not behaviour under test.
const { Provider } = await import('jotai');
const { store } = await import('@nimbalyst/runtime/store');
const { EmptyWindowApp } = await import('../EmptyWindowApp');
const { windowModeAtom } = await import('../../../store/atoms/windowMode');

const recent = [{ path: '/projects/alpha', name: 'alpha', lastOpened: Date.now(), exists: true }];

beforeEach(() => {
  vi.clearAllMocks();
  ipc.results.clear();
  settingsProps.length = 0;
  window.localStorage.clear();
  api.workspaceManager.getRecentWorkspaces.mockResolvedValue([]);
  api.workspaceManager.openWorkspace.mockResolvedValue({ success: true, action: 'adopted' });
});
afterEach(() => cleanup());

const events = (name: string) => track.mock.calls.filter(([event]) => event === name).map(([, props]) => props);

describe('StartPage on first launch', () => {
  it('opens the chosen folder in this window and reports the open', async () => {
    api.workspaceManager.openFolderDialog.mockResolvedValue({ success: true, path: '/projects/new' });
    render(<StartPage setupPending />);

    const openFolder = await screen.findByRole('button', { name: /open a folder/i });
    await waitFor(() => expect(events('start_page_shown')).toEqual([{ setupPending: true, recentCountBucket: '0' }]));
    fireEvent.click(openFolder);

    await waitFor(() => expect(api.workspaceManager.openWorkspace).toHaveBeenCalledWith('/projects/new', { method: 'open_folder' }));
    expect(events('project_open_started')).toEqual([{ method: 'open_folder' }]);
    expect(events('project_open_cancelled')).toEqual([]);
  });

  it('reports a dismissed folder picker as cancelled and opens nothing', async () => {
    api.workspaceManager.openFolderDialog.mockResolvedValue({ success: false });
    render(<StartPage setupPending />);

    fireEvent.click(await screen.findByRole('button', { name: /open a folder/i }));

    await waitFor(() => expect(events('project_open_cancelled')).toEqual([{ method: 'open_folder' }]));
    expect(api.workspaceManager.openWorkspace).not.toHaveBeenCalled();
  });

  it('preselects Developer and keeps the answers for when the first project opens', async () => {
    render(<StartPage setupPending />);

    const developer = await screen.findByRole('radio', { name: /developer/i });
    expect((developer as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: /standard/i }));
    fireEvent.change(screen.getByLabelText(/how did you hear about nimbalyst/i), { target: { value: 'friend' } });

    await waitFor(() => expect(JSON.parse(window.localStorage.getItem(ONBOARDING_SETUP_DRAFT_KEY)!)).toEqual({
      developerMode: false,
      referralSource: 'friend',
    }));
  });

  it('opens a dropped folder', async () => {
    const { container } = render(<StartPage setupPending />);
    await screen.findByRole('button', { name: /open a folder/i });
    const file = new File([], 'folder');
    fireEvent.drop(container.querySelector('.start-page')!, {
      dataTransfer: { types: ['Files'], files: [file], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] },
    });

    await waitFor(() => expect(api.workspaceManager.openWorkspace).toHaveBeenCalledWith('/dropped/folder', { method: 'drag_drop' }));
  });
});

describe('StartPage for a returning user', () => {
  beforeEach(() => {
    api.workspaceManager.getRecentWorkspaces.mockResolvedValue(recent);
  });

  it('shows no setup and opens a recent project from its row', async () => {
    render(<StartPage setupPending={false} />);

    fireEvent.click(await screen.findByRole('button', { name: /^alpha/ }));

    await waitFor(() => expect(api.workspaceManager.openWorkspace).toHaveBeenCalledWith('/projects/alpha', { method: 'recent' }));
    expect(screen.queryByRole('radio', { name: /developer/i })).toBeNull();
    expect(events('start_page_shown')).toEqual([{ setupPending: false, recentCountBucket: '1-3' }]);
  });

  it('reaches Remove from Recent from the row menu button, not only by right-click', async () => {
    api.workspaceManager.removeRecent.mockResolvedValue({ success: true });
    render(<StartPage setupPending={false} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for alpha' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /remove from recent/i }));

    await waitFor(() => expect(api.workspaceManager.removeRecent).toHaveBeenCalledWith('/projects/alpha'));
  });
});

describe('StartPage as a developer first-run preview', () => {
  it('looks like a new install on a machine with recent projects, and is not reported as a start page view', async () => {
    api.workspaceManager.getRecentWorkspaces.mockResolvedValue(recent);
    render(<StartPage setupPending firstRunPreview />);

    // The first-run setup is on the page, as it is for a new install.
    await screen.findByRole('radio', { name: /developer/i });
    expect(screen.queryByRole('button', { name: /^alpha/ })).toBeNull();
    expect(api.workspaceManager.getRecentWorkspaces).not.toHaveBeenCalled();
    expect(events('start_page_shown')).toEqual([]);
  });
});

describe('the empty window shell', () => {
  async function renderShell() {
    store.set(windowModeAtom, 'files');
    render(<Provider store={store}><EmptyWindowApp /></Provider>);
    return store;
  }

  it('opens app Settings from the menu with no project scope, and tells main not to adopt the window meanwhile', async () => {
    const store = await renderShell();
    const { setContentModeRequestAtom } = await import('../../../store/atoms/appCommands');
    await screen.findByRole('button', { name: /open a folder/i });

    act(() => store.set(setContentModeRequestAtom, { version: Date.now(), mode: 'settings' }));

    await screen.findByTestId('settings-view');
    expect(settingsProps.at(-1)).toMatchObject({ workspacePath: null });
    await waitFor(() => expect(api.invoke).toHaveBeenCalledWith('start-page:set-busy', true));

    fireEvent.click(screen.getByRole('button', { name: /back to projects/i }));
    await screen.findByRole('button', { name: /open a folder/i });
    await waitFor(() => expect(api.invoke).toHaveBeenLastCalledWith('start-page:set-busy', false));
  });

  it('opens the agent panel "More agents" and Sign in route to, never a project-scoped panel', async () => {
    const store = await renderShell();
    const { navigateToSettingsAtom } = await import('../../../store/atoms/settingsNavigation');
    const { setWindowModeAtom } = await import('../../../store/atoms/windowMode');
    await screen.findByRole('button', { name: /open a folder/i });

    act(() => {
      store.set(navigateToSettingsAtom, { category: 'grok' as never, scope: 'application' });
      store.set(setWindowModeAtom, 'settings');
    });
    expect((await screen.findByTestId('settings-view')).textContent).toBe('grok');

    const { openSettingsCommandAtom } = await import('../../../store/atoms/settingsNavigation');
    act(() => store.set(openSettingsCommandAtom, { category: 'project-agent-permissions' as never, scope: 'project', timestamp: Date.now() + 1 }));
    await waitFor(() => expect(settingsProps.at(-1)).toMatchObject({ initialScope: 'application' }));
  });

  it('applies a team invitation that needs sign-in by opening account sign-in here', async () => {
    ipc.results.set('deep-link:consume-pending-team-invite', { status: 'sign-in-required', orgId: 'org-1', email: 'new@example.com' });

    await renderShell();

    expect((await screen.findByTestId('settings-view')).textContent).toBe('account');
    expect(settingsProps.at(-1)).toMatchObject({ initialScope: 'account', workspacePath: null });
    await waitFor(() => expect(api.invoke).toHaveBeenCalledWith('start-page:set-busy', true));
  });

  it('applies an invitation that arrives while the start page is already open', async () => {
    await renderShell();
    await screen.findByRole('button', { name: /open a folder/i });

    ipc.results.set('deep-link:consume-pending-team-invite', { status: 'sign-in-required', orgId: 'org-1' });
    act(() => ipc.listeners.get('deep-link:team-invite-available')!());

    expect((await screen.findByTestId('settings-view')).textContent).toBe('account');
  });
});

describe('the agent panel on the start page', () => {
  it('offers More agents and Sign in for an agent that signs in through Settings', async () => {
    window.history.replaceState({}, '', '/?mode=empty');
    ipc.results.set('agent-readiness:get', {
      settled: true,
      updatedAt: 1,
      agents: [{ id: 'grok', label: 'Grok', installed: true, enabled: true, signedIn: false, detail: 'Signed out', settled: true }],
    });
    const { Provider } = await import('jotai');
    const { store } = await import('@nimbalyst/runtime/store');
    const { windowModeAtom } = await import('../../../store/atoms/windowMode');
    const { settingsNavigationAtom } = await import('../../../store/atoms/settingsNavigation');
    const { AgentReadinessPanel } = await vi.importActual<typeof import('../../AgentReadiness/AgentReadinessPanel')>('../../AgentReadiness/AgentReadinessPanel');
    store.set(windowModeAtom, 'files');
    render(<Provider store={store}><AgentReadinessPanel /></Provider>);

    fireEvent.click(await screen.findByRole('button', { name: /^sign in$/i }));
    expect(store.get(windowModeAtom)).toBe('settings');
    expect(store.get(settingsNavigationAtom).initialCategory).toBe('grok');

    store.set(windowModeAtom, 'files');
    fireEvent.click(screen.getByRole('button', { name: /more agents/i }));
    expect(store.get(windowModeAtom)).toBe('settings');
    window.history.replaceState({}, '', '/');
  });
});
