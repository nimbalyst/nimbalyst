// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { clearFileMentionSearchAtom, documentsLoadingAtom, fileMentionOptionsAtom, searchFileMentionAtom } from '../fileMention';

vi.mock('@nimbalyst/runtime/ui/icons/fileIcons', () => ({ getFileIcon: () => 'file' }));
afterEach(() => vi.unstubAllGlobals());

it.each(['clear', 'unmount', 'empty query'])('ignores a late file result after %s', async action => {
  const store = createStore();
  const workspacePath = '/mention-cancel';
  const controller = new AbortController();
  let finish!: (results: unknown[]) => void;
  vi.stubGlobal('window', { electronAPI: {
    searchWorkspaceFileNames: () => new Promise(resolve => { finish = resolve; }),
    getRecentWorkspaceFiles: async () => [workspacePath + '/recent.md'],
  } });
  const pending = store.set(searchFileMentionAtom, { workspacePath, query: 'old', signal: controller.signal });
  if (action === 'clear') store.set(clearFileMentionSearchAtom, workspacePath);
  if (action === 'unmount') controller.abort();
  if (action === 'empty query') await store.set(searchFileMentionAtom, { workspacePath, query: '' });
  expect(store.get(documentsLoadingAtom(workspacePath))).toBe(false);
  finish([{ path: workspacePath + '/old.md', type: 'file' }]);
  await pending;
  expect(store.get(fileMentionOptionsAtom(workspacePath)).map(option => option.id))
    .toEqual(action === 'empty query' ? ['recent.md'] : []);
});

it('drops pending recents on unmount without starting a fallback search', async () => {
  const store = createStore();
  const workspacePath = '/mention-recents';
  const controller = new AbortController();
  const searchWorkspaceFileNames = vi.fn(async () => []);
  vi.stubGlobal('window', { electronAPI: { searchWorkspaceFileNames, getRecentWorkspaceFiles: async () => [] } });
  const pending = store.set(searchFileMentionAtom, { workspacePath, query: '', signal: controller.signal });
  controller.abort();
  await pending;
  expect(searchWorkspaceFileNames).not.toHaveBeenCalled();
});

it('delegates freshness to each main-process search instead of building a renderer-owned snapshot', async () => {
  const store = createStore();
  const workspacePath = '/mention-refresh';
  const buildQuickOpenCache = vi.fn().mockResolvedValue({ success: false });
  const searchWorkspaceFileNames = vi.fn().mockResolvedValue([]);
  vi.stubGlobal('window', { electronAPI: { buildQuickOpenCache, searchWorkspaceFileNames } });

  await store.set(searchFileMentionAtom, { workspacePath, query: 'new' });
  searchWorkspaceFileNames.mockResolvedValue([{ path: `${workspacePath}/new.md`, type: 'file' }]);
  await store.set(searchFileMentionAtom, { workspacePath, query: 'new' });

  expect(store.get(fileMentionOptionsAtom(workspacePath)).map(option => option.id)).toEqual(['new.md']);
  expect(searchWorkspaceFileNames).toHaveBeenCalledTimes(2);
  expect(buildQuickOpenCache).not.toHaveBeenCalled();
});

it('keeps the newest search when an older one answers last', async () => {
  const store = createStore();
  const workspacePath = '/mention-order';
  const answers = new Map<string, (results: unknown[]) => void>();
  const searchWorkspaceFileNames = vi.fn((_ws: string, query: string) =>
    new Promise<unknown[]>((resolve) => { answers.set(query, resolve); }));
  vi.stubGlobal('window', { electronAPI: { searchWorkspaceFileNames } });

  const older = store.set(searchFileMentionAtom, { workspacePath, query: 'no' });
  const newer = store.set(searchFileMentionAtom, { workspacePath, query: 'notes' });
  answers.get('notes')!([{ path: `${workspacePath}/notes.md`, type: 'file' }]);
  await newer;
  answers.get('no')!([{ path: `${workspacePath}/node.md`, type: 'file' }, { path: `${workspacePath}/notes.md`, type: 'file' }]);
  await older;

  expect(store.get(fileMentionOptionsAtom(workspacePath)).map(option => option.id)).toEqual(['notes.md']);
});

it('keeps showing loading while a newer search runs after an older one finishes', async () => {
  const store = createStore();
  const workspacePath = '/mention-loading';
  const answers = new Map<string, (results: unknown[]) => void>();
  const searchWorkspaceFileNames = vi.fn((_ws: string, query: string) =>
    new Promise<unknown[]>((resolve) => { answers.set(query, resolve); }));
  vi.stubGlobal('window', { electronAPI: { searchWorkspaceFileNames } });

  const older = store.set(searchFileMentionAtom, { workspacePath, query: 'no' });
  const newer = store.set(searchFileMentionAtom, { workspacePath, query: 'notes' });
  answers.get('no')!([]);
  await older;
  expect(store.get(documentsLoadingAtom(workspacePath))).toBe(true);

  answers.get('notes')!([{ path: `${workspacePath}/notes.md`, type: 'file' }]);
  await newer;
  expect(store.get(documentsLoadingAtom(workspacePath))).toBe(false);
});
