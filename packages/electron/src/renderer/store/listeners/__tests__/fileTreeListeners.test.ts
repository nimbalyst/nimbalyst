// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import {
  expandedDirsAtom, fileTreeLoadedAtom, flattenTree, rawFileTreeAtom,
  workspaceRootPathsAtom, type RendererFileTreeItem,
} from '../../atoms/fileTree';
import { initFileTreeListeners } from '../fileTreeListeners';

vi.mock('../../actions/workspaceFolders', () => ({ attachWorkspaceFolderWithPicker: vi.fn() }));

type Tree = RendererFileTreeItem[];
const paths = Array.from({ length: 20 }, (_, i) => '/proj/' +
  Array.from({ length: i + 1 }, (_, j) => `d${j + 1}`).join('/'));
const leaf = (name: string): Tree => [{ name, path: `${paths[19]}/${name}`, type: 'file' }];

function chain(first: number, last: number, children: Tree = [], truncated = false): Tree {
  let nodes = children;
  for (let depth = last; depth >= first; depth--) {
    nodes = [{ name: `d${depth}`, path: paths[depth - 1], type: 'directory', children: nodes,
      ...(depth === last && truncated ? { childrenTruncated: true } : {}) }];
  }
  return nodes;
}

function deferred() {
  let resolve!: (tree: Tree) => void;
  const promise = new Promise<Tree>(done => { resolve = done; });
  return { promise, resolve };
}

let update: (data: { fileTree: Tree; rootPath?: string }) => void;
let cleanup: () => void;
const refresh = vi.fn<(path: string) => Promise<Tree>>();
const fullRead = vi.fn<(path: string) => Promise<Tree>>();
const listing = vi.fn<(path: string) => Promise<Tree | null>>();
const handlers: Record<string, (data: any) => void> = {};

beforeEach(async () => {
  refresh.mockReset();
  fullRead.mockReset().mockImplementation(async () => chain(1, 20, leaf('old.ts')));
  listing.mockReset();
  store.set(workspaceRootPathsAtom, []);
  store.set(fileTreeLoadedAtom, false);
  store.set(expandedDirsAtom, new Set(paths));
  vi.stubGlobal('window', { electronAPI: {
    invoke: async (channel: string, arg: unknown) =>
      channel === 'get-folder-listing' ? listing(arg as string) : { success: true, folders: ['/proj'] },
    getFolderContents: fullRead,
    refreshFolderContents: refresh,
    onWorkspaceFileTreeUpdated: (callback: typeof update) => { update = callback; return () => {}; },
    on: (channel: string, callback: (data: any) => void) => { handlers[channel] = callback; return () => {}; },
  } });
  cleanup = initFileTreeListeners('/proj');
  await vi.waitFor(() => expect(store.get(fileTreeLoadedAtom)).toBe(true));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function visibleFiles(): string[] {
  return flattenTree({ items: store.get(rawFileTreeAtom), expanded: store.get(expandedDirsAtom),
    activeFile: null, selectedFolder: null, selectedPaths: new Set(), dragState: null })
    .filter(node => node.type === 'file').map(node => node.name);
}

it('keeps the loaded leaf beyond d18 visible until recursive refresh replaces it', async () => {
  const d9 = deferred();
  const d18 = deferred();
  refresh.mockImplementation(folder => folder === paths[8] ? d9.promise : d18.promise);
  update({ fileTree: chain(1, 9, [], true) });
  expect(visibleFiles()).toEqual(['old.ts']);

  d9.resolve(chain(10, 18, [], true));
  await d9.promise;
  expect(visibleFiles()).toEqual(['old.ts']);
  expect(refresh.mock.calls.map(([folder]) => folder)).toEqual([paths[8], paths[17]]);

  d18.resolve(chain(19, 20, leaf('new.ts')));
  await vi.waitFor(() => expect(visibleFiles()).toEqual(['new.ts']));
});

it('ignores an older refresh that finishes after a newer watcher refresh', async () => {
  const older = deferred();
  const newer = deferred();
  refresh.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  update({ fileTree: chain(1, 9, [], true) });
  update({ fileTree: chain(1, 9, [], true) });

  newer.resolve(chain(10, 20, leaf('new.ts')));
  await vi.waitFor(() => expect(visibleFiles()).toEqual(['new.ts']));
  older.resolve(chain(10, 20, leaf('deleted.ts')));
  await older.promise;
  expect(visibleFiles()).toEqual(['new.ts']);
});

// A changed folder is re-listed one level deep and keeps the subtrees it
// already holds; only a new subfolder is read in full. A root rebuild instead
// re-walked the whole project (HomeScanner: 389,492 items, 68.1MB).
const dir = (path: string): RendererFileTreeItem => ({
  name: path.split('/').pop()!, path, type: 'directory', children: [], childrenTruncated: true,
});
const file = (path: string): RendererFileTreeItem => ({ name: path.split('/').pop()!, path, type: 'file' });

it('a file added in a folder relists that folder and keeps its loaded subfolders', async () => {
  fullRead.mockClear();
  listing.mockImplementation(async (folder) =>
    folder === paths[4] ? [dir(paths[5]), file(`${paths[4]}/new.md`)] : null);
  handlers['workspace-file-tree-folders-changed']({ rootPath: '/proj', folders: [paths[4]] });

  await vi.waitFor(() => expect(visibleFiles()).toEqual(['old.ts', 'new.md']));
  expect(fullRead).not.toHaveBeenCalled();
  expect(listing.mock.calls.map(([folder]) => folder)).toEqual([paths[4]]);
});

it('a new subfolder is read in full', async () => {
  fullRead.mockClear();
  const fresh = `${paths[4]}/fresh`;
  store.set(expandedDirsAtom, new Set([...paths, fresh]));
  listing.mockImplementation(async (folder) => folder === paths[4] ? [dir(paths[5]), dir(fresh)] : null);
  fullRead.mockImplementation(async (folder) => folder === fresh ? [file(`${fresh}/inside.md`)] : []);
  handlers['workspace-file-tree-folders-changed']({ rootPath: '/proj', folders: [paths[4]] });

  await vi.waitFor(() => expect(visibleFiles()).toEqual(['old.ts', 'inside.md']));
  expect(fullRead.mock.calls.map(([folder]) => folder)).toEqual([fresh]);
});

it('a folder that no longer exists is removed by relisting the nearest one that does', async () => {
  listing.mockImplementation(async (folder) => folder === paths[18] ? [] : null);
  handlers['workspace-file-tree-folders-changed']({ rootPath: '/proj', folders: [paths[19]] });

  await vi.waitFor(() => expect(visibleFiles()).toEqual([]));
  expect(listing.mock.calls.map(([folder]) => folder)).toEqual([paths[19], paths[18]]);
});

it('many changed folders below one that is not shown relist that one once', async () => {
  listing.mockImplementation(async folder => folder === paths[0] ? [dir(paths[1])] : null);
  handlers['workspace-file-tree-folders-changed']({
    rootPath: '/proj', folders: Array.from({ length: 500 }, (_, i) => `${paths[0]}/gone${i}/src`),
  });
  await vi.waitFor(() => expect(listing).toHaveBeenCalled());
  await new Promise(done => setTimeout(done, 20));
  expect(listing.mock.calls).toEqual([[paths[0]]]);
  expect(visibleFiles()).toEqual(['old.ts']);
});

it('changes that arrive during a relist are read together after it', async () => {
  let finishFirst!: (tree: Tree) => void;
  listing.mockImplementationOnce(() => new Promise<Tree>(done => { finishFirst = done; }));
  listing.mockImplementation(async () => [dir(paths[1]), file(`${paths[0]}/late.ts`)]);
  for (let i = 0; i < 50; i++) {
    handlers['workspace-file-tree-folders-changed']({ rootPath: '/proj', folders: [`${paths[0]}/gone${i}`] });
  }
  await vi.waitFor(() => expect(listing).toHaveBeenCalledTimes(1));
  finishFirst([dir(paths[1])]);
  await vi.waitFor(() => expect(visibleFiles()).toContain('late.ts'));
  await new Promise(done => setTimeout(done, 20));
  expect(listing).toHaveBeenCalledTimes(2);
});
