// @vitest-environment jsdom
/**
 * The GitHub panel's repository picker from the click to git: the real picker,
 * listener, list, hook, preload, IPC handlers and git, on real repositories.
 * Doubles stand in for Electron's transport, the database, GitHub and the panel
 * parts that play no role here. A pull request number is not an identity, so
 * what a switch must never do is offer one repository's number under another
 * one's remote.
 */
import React from 'react';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider as JotaiProvider } from 'jotai';

const m = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  exposed: {} as Record<string, any>,
  calls: [] as any[][],
  worktrees: [] as any[],
  workspaceState: {} as Record<string, any>,
  /** Holds back a channel's answers until its promise settles */
  held: {} as Record<string, Promise<void> | undefined>,
  listPullRequests: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: any) => { m.exposed[key] = api; } },
  webUtils: {},
  ipcRenderer: {
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
    getMaxListeners: () => 0,
    setMaxListeners: vi.fn(),
    invoke: async (channel: string, ...args: any[]) => {
      const sent = structuredClone(args);
      m.calls.push([channel, ...sent]);
      await m.held[channel];
      if (channel === 'workspace:get-state') return m.workspaceState;
      if (channel === 'workspace:update-state') return Object.assign(m.workspaceState, sent[1]);
      const handler = m.handlers.get(channel);
      return handler ? structuredClone(await handler({}, ...sent)) : { success: true, data: {} };
    },
  },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp', on: vi.fn() },
}));
vi.mock('electron-log/main', () => {
  const scope = () => ({ info() {}, warn() {}, error() {}, debug() {}, log() {} });
  return { default: { ...scope(), initialize() {}, scope, transports: { file: {}, console: {} }, hooks: [] } };
});
vi.mock('../../../../main/utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: (...args: any[]) => any) => m.handlers.set(name, fn),
  safeOn: vi.fn(),
}));
vi.mock('../../../../main/utils/store', () => ({
  getWorkspaceRoots: (workspacePath: string) => [workspacePath],
  getAttachedFolders: () => [],
  getWorktreeDefaultBaseSetting: () => undefined,
}));
vi.mock('../../../../main/HistoryManager', () => ({ historyManager: {} }));
vi.mock('../../../../main/services/GitOperationLogService', () => ({
  getGitOperationLogService: () => null,
  recordGitActivity: (_a: any, _b: any, _c: any, run: () => any) => run(),
}));
vi.mock('../../../../main/database/initialize', () => ({ getDatabase: () => ({ getEngine: () => 'sqlite' }) }));
vi.mock('../../../../main/file/GitRefWatcher', () => ({ gitRefWatcher: { start: async () => undefined } }));
vi.mock('../../../../main/services/WorktreeStore', () => ({
  createWorktreeStore: () => ({
    findByPullRequest: async () => null,
    getAllPaths: async () => new Set(m.worktrees.map((row) => row.path)),
    create: async (row: any) => { m.worktrees.push({ ...row }); },
    linkPullRequest: async (id: string, link: any) => { Object.assign(m.worktrees.find((row) => row.id === id), link); },
    get: async (id: string) => m.worktrees.find((row) => row.id === id) ?? null,
  }),
}));
vi.mock('../../../../main/services/GithubServices', () => ({
  getGithubApiService: () => ({ listPullRequests: m.listPullRequests }),
  getGithubPollScheduler: () => ({ start: vi.fn(), stop: vi.fn(), pollNow: vi.fn(), setFocus: vi.fn() }),
  getGithubPullRequestsStore: () => ({ getByNumber: async () => null }),
  stopGithubPollScheduler: vi.fn(),
}));
vi.mock('../../../../main/services/GhCliDetector', () => ({
  ghCliDetector: { getStatus: async () => ({ installed: true, authed: true }) },
}));
vi.mock('../../../../main/services/PrTrackerLifecycle', () => ({ applyPrMergeToTrackers: vi.fn() }));
vi.mock('../../../../main/services/GithubPrOverlayService', () => ({
  getGithubPrOverlayService: () => ({ getOrCreate: async () => ({ id: 'overlay' }) }),
}));
vi.mock('../../../../main/services/prReviewSessionRecovery', () => ({ findPrReviewSessionIds: async () => [] }));

vi.mock('../../../analytics/track', () => ({ track: vi.fn(), setTraits: vi.fn(), analyticsClient: { capture: vi.fn(), people: { set: vi.fn() } } }));
vi.mock('../../../store/actions/sessionHistoryActions', () => ({
  dispatchCreateNewSession: vi.fn(),
  dispatchOpenWorktreeSession: async () => null,
}));
vi.mock('../usePrTrackerContext', () => ({
  usePrTrackerReferences: () => new Map(),
  usePrTrackerContext: () => ({ items: [], primary: null, sessions: [] }),
  useSessionCountsByTrackerItem: () => new Map(),
}));
vi.mock('../../ChatSidebar', () => ({ ChatSidebar: React.forwardRef(() => null) }));
vi.mock('../../AgenticCoding/ResizablePanel', () => ({
  ResizablePanel: ({ leftPanel, rightPanel }: any) => <div>{leftPanel}{rightPanel}</div>,
}));
vi.mock('../GhOnboardingBanner', () => ({ GhOnboardingBanner: () => null }));
vi.mock('../PullRequestDetail', () => ({
  PullRequestDetail: ({ remote, onOpenInWorktree }: any) => (
    <button data-testid="open-pull-request" data-remote={remote} onClick={onOpenInWorktree}>Open in Worktree</button>
  ),
}));

import { store } from '@nimbalyst/runtime/store';
import { registerPullRequestHandlers } from '../../../../main/ipc/PullRequestHandlers';
import { clearWorkspaceRepoCache, listWorkspaceRepos } from '../../../../main/services/workspaceRepos';
import { useKeyboardShortcuts } from '../../../hooks/useKeyboardShortcuts';
import { developerFeatureSettingsAtom } from '../../../store/atoms/appSettings';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { initPrModeLayout, prListAtom, prListUpdatedAtom, prRemoteAtom, prSelectedRepoAtom } from '../../../store/atoms/pullRequests';
import { windowModeAtom } from '../../../store/atoms/windowMode';
import { workspaceRepoPathsAtom } from '../../../store/atoms/workspaceRepos';
import { initPullRequestListeners } from '../../../store/listeners/pullRequestListeners';
import { PullRequestMode } from '../PullRequestMode';

// A git hook's GIT_DIR would point every repository below at the outer one
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];

let base: string;
/** The project root, and a clone inside it that the root's .gitignore leaves out */
let work: string;
let api: string;
let dispose: (() => void) | undefined;

const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-C', cwd, '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args,
], { encoding: 'utf8' }).trim();

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
}

/** A GitHub remote whose ssh command serves pull request 7 from a local bare repository */
function addRemote(repo: string, name: string, slug: string): void {
  const bare = join(base, 'server', `${slug}.git`);
  const seed = join(base, 'seed', slug);
  mkdirSync(bare, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', bare]);
  initRepo(seed);
  git(seed, 'commit', '-q', '--allow-empty', '-m', `Pull request of ${slug}`);
  git(seed, 'push', '-q', bare, 'HEAD:refs/pull/7/head');
  git(repo, 'remote', 'add', name, `git@github.com:${slug}.git`);
  git(repo, 'config', 'core.sshCommand', join(base, 'ssh.sh'));
}

const pullRequest = (remote: string) => ({
  id: `pr:${remote}`, workspaceId: work, remote, number: 7, title: `Pull request of ${remote}`,
  state: 'open', isDraft: false, labels: [], reviewers: [], raw: {}, createdAt: 1, updatedAt: 1,
});

beforeEach(() => {
  m.calls.length = 0;
  m.worktrees.length = 0;
  m.workspaceState = {};
  m.held = {};
  m.listPullRequests.mockReset().mockImplementation(async (_workspace: string, remote: string) => [pullRequest(remote)]);
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pr-repo-switch-')));
  work = join(base, 'work');
  api = join(work, 'api');
  writeFileSync(join(base, 'ssh.sh'), `#!/bin/sh\nfor last; do :; done\ncd "${base}/server" && eval "exec $last"\n`);
  chmodSync(join(base, 'ssh.sh'), 0o755);
  initRepo(work);
  writeFileSync(join(work, '.gitignore'), 'api/\n');
  initRepo(api);
  addRemote(work, 'origin', 'acme/work');
  clearWorkspaceRepoCache();
  store.set(prSelectedRepoAtom, null);
  store.set(prRemoteAtom, null);
  store.set(prListAtom, []);
  store.set(prListUpdatedAtom, null);
});

afterEach(() => {
  dispose?.();
  cleanup();
  store.set(activeWorkspacePathAtom, null);
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

function App(): React.ReactElement {
  useKeyboardShortcuts({
    activeMode: 'files',
    workspaceMode: true,
    setActiveMode: (mode) => store.set(windowModeAtom, mode),
    activeModeStateRef: { current: 'files' },
    editorModeRef: { current: null },
    toggleAgentCollapsed: vi.fn(),
    toggleActiveLeftPane: vi.fn(),
    openHistoryForCurrentDocument: vi.fn(),
    isFullscreenPanelActive: false,
    exitFullscreenPanel: vi.fn(),
    orgModeAvailable: false,
  });
  return <PullRequestMode workspacePath={work} workspaceName="work" isActive />;
}

/** The panel in a project whose remembered repository is `chosen`, with `selected` open once it is listed. */
async function openPanel(chosen: string, selected: string | null = null): Promise<void> {
  registerPullRequestHandlers();
  if (!m.exposed.electronAPI) await import('../../../../preload/index');
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: m.exposed.electronAPI });
  m.workspaceState = { prRepoPath: chosen, prModeLayout: { selectedItemId: selected, activeGithubList: 'prs' } };
  await initPrModeLayout(work);
  store.set(developerFeatureSettingsAtom, (settings) => ({ ...settings, developerMode: true }));
  store.set(windowModeAtom, 'pr-review');
  store.set(workspaceRepoPathsAtom, await listWorkspaceRepos(work));
  store.set(activeWorkspacePathAtom, work);
  dispose = initPullRequestListeners();
  render(<JotaiProvider store={store}><App /></JotaiProvider>);
}

const choose = (repo: string) => fireEvent.change(screen.getByTestId('pr-repo-picker'), { target: { value: repo } });
const openRemote = () => screen.queryByTestId('open-pull-request')?.getAttribute('data-remote') ?? null;

describe('switching the GitHub panel to another repository of the project', () => {
  it.each([
    ['is slow', () => new Promise(() => {}), 'Loading pull requests…'],
    ['fails', () => Promise.reject(new Error('gh failed')), 'Retry'],
  ])('leaves no pull request of the previous repository open when the new list %s', async (_label, answer, shown) => {
    addRemote(api, 'origin', 'acme/api');
    await openPanel(api, 'pr:acme/api');
    await waitFor(() => expect(openRemote()).toBe('acme/api'));

    m.listPullRequests.mockImplementation(answer);
    choose(work);

    await waitFor(() => expect(store.get(prRemoteAtom)?.remote).toBe('acme/work'));
    await waitFor(() => expect(m.listPullRequests).toHaveBeenLastCalledWith(work, 'acme/work', expect.anything()));
    expect(openRemote()).toBeNull();
    await screen.findByText(shown);
    expect(openRemote()).toBeNull();
    expect(screen.queryByText('Pull request of acme/api')).toBeNull();
  }, 30_000);

  it('closes it at once, before the new repository\'s remote is known', async () => {
    addRemote(api, 'origin', 'acme/api');
    await openPanel(api, 'pr:acme/api');
    await waitFor(() => expect(openRemote()).toBe('acme/api'));

    let release!: () => void;
    m.held['pr:detect-remote'] = new Promise((resolve) => { release = resolve; });
    choose(work);

    expect(openRemote()).toBeNull();
    screen.getByText('Loading pull requests…');
    release();
    await screen.findByText('Pull request of acme/work');
    expect(openRemote()).toBeNull();
  }, 30_000);

  it('ignores what still arrives for the previous repository\'s list, before and after the new one answers', async () => {
    addRemote(api, 'origin', 'acme/api');
    const answers: Record<string, Array<{ resolve: (rows: unknown[]) => void; reject: (error: Error) => void }>> = {};
    m.listPullRequests.mockImplementation((_workspace: string, remote: string) =>
      new Promise((resolve, reject) => { (answers[remote] ??= []).push({ resolve, reject }); }));
    const settle = (run: () => void) => act(async () => {
      run();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await openPanel(api, 'pr:acme/api');
    await waitFor(() => expect(answers['acme/api']).toHaveLength(1));
    // Polls ask for the same list again while the first answer is still out
    for (const version of [1, 2]) {
      act(() => store.set(prListUpdatedAtom, { version, payload: { workspacePath: work, remote: 'acme/api' } }));
      await waitFor(() => expect(answers['acme/api']).toHaveLength(version + 1));
    }
    choose(work);
    await waitFor(() => expect(answers['acme/work']).toHaveLength(1));

    await settle(() => answers['acme/api'][0].resolve([pullRequest('acme/api')]));
    expect(openRemote()).toBeNull();
    screen.getByText('Loading pull requests…');

    await settle(() => answers['acme/work'][0].resolve([pullRequest('acme/work')]));
    screen.getByText('Pull request of acme/work');

    await settle(() => answers['acme/api'][1].resolve([pullRequest('acme/api')]));
    screen.getByText('Pull request of acme/work');
    await settle(() => answers['acme/api'][2].reject(new Error('gh failed')));
    screen.getByText('Pull request of acme/work');
    expect(openRemote()).toBeNull();
  }, 30_000);

  it('comes back from a repository without a GitHub remote through Cmd+U and the picker', async () => {
    await openPanel(work);
    await screen.findByText('Pull request of acme/work');
    choose(api);
    await screen.findByText(/No GitHub remote detected/);
    act(() => store.set(windowModeAtom, 'files'));

    const isMac = navigator.platform.startsWith('Mac');
    fireEvent.keyDown(window, { key: 'u', metaKey: isMac, ctrlKey: !isMac });

    expect(store.get(windowModeAtom)).toBe('pr-review');
    choose(work);
    await screen.findByText('Pull request of acme/work');
  }, 30_000);

  it('opens a worktree of the chosen repository\'s pull request, fetched from the remote the panel read', async () => {
    addRemote(api, 'origin', 'me/api');
    addRemote(api, 'upstream', 'acme/api');
    git(api, 'config', 'remote.upstream.gh-resolved', 'base');
    await openPanel(work, 'pr:acme/api');
    await screen.findByText('Pull request of acme/work');
    choose(api);
    await waitFor(() => expect(openRemote()).toBe('acme/api'));

    fireEvent.click(screen.getByTestId('open-pull-request'));

    await waitFor(() => expect(m.worktrees).toHaveLength(1), { timeout: 10_000 });
    expect(m.calls.find(([channel]) => channel === 'pr:open-worktree')).toEqual(
      ['pr:open-worktree', work, 'acme/api', 7, 'upstream', api],
    );
    expect(m.worktrees[0]).toMatchObject({ projectPath: work, sourceFolderPath: api });
    expect(git(m.worktrees[0].path, 'log', '-1', '--format=%s')).toBe('Pull request of acme/api');
    expect(git(work, 'branch', '--list', 'pr-*')).toBe('');
  }, 30_000);
});
