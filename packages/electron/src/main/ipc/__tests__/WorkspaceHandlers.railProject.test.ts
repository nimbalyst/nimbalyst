// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import * as nodeFs from 'node:fs';

const mocks = vi.hoisted(() => {
  const send = vi.fn();
  const fakeWindow = { isDestroyed: () => false, webContents: { send } };
  return {
    worktrees: vi.fn(() => [] as { path: string }[]),
    attached: vi.fn(() => [] as string[]),
    handlers: new Map<string, (...args: any[]) => any>(),
    windowStates: new Map<number, Record<string, any>>(),
    fakeWindow,
    send,
    openPath: vi.fn(async (_path: string) => ''),
    openFile: vi.fn(async ({ filePath }: { filePath: string }) => ({ filePath, content: '' })),
    addWorkspaceRecentFile: vi.fn(),
    getWorkspaceRecentFiles: vi.fn(() => [] as string[]),
    getSyncId: vi.fn(() => 'sync-id'),
    trashItem: vi.fn(async () => {}),
  };
});

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => mocks.fakeWindow, getAllWindows: () => [] },
  shell: { trashItem: mocks.trashItem },
  clipboard: {},
  nativeImage: {},
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: any) => mocks.handlers.set(name, fn),
  safeOn: (name: string, fn: any) => mocks.handlers.set(name, fn),
}));
vi.mock('../../window/WindowManager', () => ({
  windowStates: mocks.windowStates,
  getWindowId: () => 1,
  createWindow: vi.fn(),
  markRecentlyDeleted: vi.fn(),
  clearRecentlyDeleted: vi.fn(),
}));
vi.mock('../../window/windowState', async () => {
  const actual = await vi.importActual<typeof import('../../window/windowState')>('../../window/windowState');
  return { ...actual, windowStates: mocks.windowStates, syncRepresentedFilename: vi.fn() };
});
vi.mock('../../utils/store', () => ({
  getWorkspaceRecentFiles: mocks.getWorkspaceRecentFiles,
  addWorkspaceRecentFile: mocks.addWorkspaceRecentFile,
  store: {},
  getWorkspaceState: vi.fn(() => ({})),
  getWorkspaceRoots: mocks.attached,
  updateWorkspaceState: vi.fn(),
  getAppSetting: vi.fn(),
  getAttachedFolders: () => [],
}));
vi.mock('../../file/FileOpener', () => ({ openWorkspaceFile: vi.fn(), openFile: mocks.openFile }));
vi.mock('../../services/DocSyncService', () => ({ getSyncId: mocks.getSyncId, removeFileFromIndex: vi.fn() }));
vi.mock('../../services/analytics/AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) },
}));
vi.mock('../../utils/systemShell', () => ({ systemShell: { openPath: mocks.openPath } }));
vi.mock('../../utils/windowsClipboard', () => ({}));
vi.mock('@nimbalyst/runtime/utils/fuzzyMatch', () => ({ fuzzyMatchPath: vi.fn() }));
vi.mock('../../file/FileWatcher', () => ({ startFileWatcher: vi.fn(), stopFileWatcher: vi.fn() }));
vi.mock('../../utils/FileTree', () => ({}));
vi.mock('../../file/FileOperations', () => ({ loadFileIntoWindow: vi.fn() }));
vi.mock('../../services/tracker/localKeyAllocator', () => ({}));
vi.mock('../../services/tracker/workspaceLocalKeyStore', () => ({ workspaceLocalKeyStore: {} }));
vi.mock('../../services/WorktreeStore', () => ({ createWorktreeStore: () => ({ list: mocks.worktrees }) }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: {} }));
vi.mock('../../file/QuickOpenFileScanner', () => ({}));
vi.mock('../../file/QuickOpenFileNameCache', () => ({ quickOpenFileNameCache: {} }));

import { registerWorkspaceHandlers } from '../WorkspaceHandlers';
import { clearRegisteredExtensions, registerFileExtension } from '../../extensions/RegisteredFileTypes';

describe('workspace handlers in a project-rail window', () => {
  let projectA: string;
  let projectB: string;

  beforeEach(() => {
    projectA = mkdtempSync(join(tmpdir(), 'nim-rail-a-'));
    projectB = mkdtempSync(join(tmpdir(), 'nim-rail-b-'));
    // Opened on A, user switched the rail to B.
    mocks.windowStates.set(1, {
      mode: 'workspace',
      workspacePath: projectA,
      additionalWorkspacePaths: [projectB],
      activeWorkspacePath: projectB,
    });
    mocks.handlers.clear();
    mocks.openPath.mockClear();
    for (const fn of [mocks.send, mocks.openFile, mocks.addWorkspaceRecentFile, mocks.getWorkspaceRecentFiles, mocks.getSyncId]) {
      fn.mockClear();
    }
    registerWorkspaceHandlers();
  });

  afterEach(() => {
    clearRegisteredExtensions();
    mocks.windowStates.clear();
    rmSync(projectA, { recursive: true, force: true });
    rmSync(projectB, { recursive: true, force: true });
  });

  describe('Markdown links across project roots', () => {
    let outside: string;
    const link = (href: string, action = 'open', source = join(outside, 'notes.md')) =>
      mocks.handlers.get('markdown:file-link')!({ sender: mocks.fakeWindow.webContents }, href, source, action);

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), 'nim-outside-'));
      mocks.worktrees.mockReset();
      mocks.attached.mockReset();
    });

    afterEach(() => rmSync(outside, { recursive: true, force: true }));

    it('resolves an encoded absolute path for the menu and opens it in the active project', async () => {
      const file = join(projectB, 'my report.md');
      writeFileSync(file, 'report');
      const href = file.split(' ').join('%20');
      expect(await link(href, 'resolve')).toBe(file);
      expect(mocks.send).not.toHaveBeenCalled();
      const path = await link(href);
      expect(path).toBe(file);
      expect(mocks.send.mock.calls).toEqual([['open-document', { path: file, workspacePath: projectB }]]);
      expect(mocks.openPath).not.toHaveBeenCalled();
    });

    it('activates the deepest matching rail project before opening the file', async () => {
      const nested = join(projectB, 'nested');
      nodeFs.mkdirSync(nested);
      mocks.windowStates.get(1)!.additionalWorkspacePaths.push(nested);
      const file = join(nested, 'report.md');
      writeFileSync(file, 'report');
      const path = await link(file);
      expect(path).toBe(file);
      expect(mocks.send.mock.calls).toEqual([
        ['workspace:activate-project', { workspacePath: nested }],
        ['open-document', { path: file, workspacePath: nested }],
      ]);
    });

    it('resolves a relative href from the document directory and switches to the owning project', async () => {
      const file = join(projectA, 'report.md');
      writeFileSync(file, 'report');
      const path = await link(relative(outside, file));
      expect(path).toBe(file);
      expect(mocks.send.mock.calls).toEqual([
        ['workspace:activate-project', { workspacePath: projectA }],
        ['open-document', { path: file, workspacePath: projectA }],
      ]);
    });

    it.each(['attached folder', 'worktree'])('opens a file in an extra root (%s) without naming a rail project', async kind => {
      const root = join(outside, 'extra');
      nodeFs.mkdirSync(root);
      if (kind === 'worktree') mocks.worktrees.mockReturnValueOnce([{ path: root }]);
      else mocks.attached.mockReturnValueOnce([root]);
      const file = join(root, 'report.md');
      writeFileSync(file, 'report');
      const path = await link('extra/report.md');
      expect(path).toBe(file);
      expect(mocks.send.mock.calls).toEqual([['open-document', { path: file }]]);
    });

    it('does not guess a project for a bare name or accept a sibling with the same prefix', async () => {
      writeFileSync(join(projectB, 'README.md'), 'wrong');
      const root = join(outside, 'app');
      nodeFs.mkdirSync(root);
      nodeFs.mkdirSync(root + '-old');
      writeFileSync(join(root + '-old', 'other.md'), 'outside');
      mocks.attached.mockReturnValue([root]);
      await expect(link('README.md')).rejects.toThrow('README.md');
      await expect(link('app-old/other.md', 'resolve')).rejects.toThrow('app-old/other.md');
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.openPath).not.toHaveBeenCalled();
    });

    it.runIf(process.platform === 'win32')('rejects a path that depends on the current drive', async () => {
      const file = join(projectB, 'report.md');
      writeFileSync(file, 'report');
      await expect(link(file.slice(2))).rejects.toThrow('not in a project');
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it('requires an existing regular file inside the selected root', async () => {
      await expect(link(join(projectB, 'missing.md'))).rejects.toThrow('File not found in project');
      await expect(link(projectB)).rejects.toThrow('File not found in project');
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it('rejects a junction leading outside the selected project', async () => {
      writeFileSync(join(outside, 'other.md'), 'outside');
      nodeFs.symlinkSync(outside, join(projectA, 'shortcut'), 'junction');
      await expect(link(join(projectA, 'shortcut', 'other.md'))).rejects.toThrow('outside the project');
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it('allows menu actions for audio but never starts the system player', async () => {
      const file = join(projectB, 'clip.wav');
      writeFileSync(file, 'fixture');
      const path = await link(file, 'resolve');
      expect(path).toBe(file);
      await expect(link(file)).rejects.toThrow('not played automatically');
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.openPath).not.toHaveBeenCalled();
    });

    it('opens linked audio in a registered editor', async () => {
      const file = join(projectB, 'clip.wav');
      writeFileSync(file, 'fixture');
      registerFileExtension('wav');
      const path = await link(file);
      expect(path).toBe(file);
      expect(mocks.send.mock.calls).toEqual([['open-document', { path: file, workspacePath: projectB }]]);
      expect(mocks.openPath).not.toHaveBeenCalled();
    });

    it('keeps transcript audio scoped to the session even with another project open', async () => {
      const file = join(projectB, 'clip.wav');
      writeFileSync(file, 'fixture');
      await expect(link(file, 'open-transcript-audio')).rejects.toThrow('Cannot identify project');
      await expect(link(file, 'open-transcript-audio', projectA)).rejects.toThrow('File not found in project');
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.openPath).not.toHaveBeenCalled();
    });

    it('opens an absolute link in another project before and after adding the source project', async () => {
      const file = join(projectB, 'report.md');
      writeFileSync(file, 'report');
      const href = file.split(sep).join('/');
      await link(href);
      mocks.windowStates.get(1)!.additionalWorkspacePaths.push(outside);
      await link(href);
      expect(mocks.send.mock.calls).toEqual([
        ['open-document', { path: file, workspacePath: projectB }],
        ['open-document', { path: file, workspacePath: projectB }],
      ]);
    });

    it.each(['worktree', 'attached folder'])('resolves a relative link from an extra root (%s) into its main project', async kind => {
      if (kind === 'worktree') mocks.worktrees.mockReturnValueOnce([{ path: outside }]);
      else mocks.attached.mockReturnValueOnce([outside]);
      const file = join(projectA, 'report.md');
      writeFileSync(file, 'report');
      await link(relative(outside, file));
      expect(mocks.send.mock.calls).toEqual([
        ['workspace:activate-project', { workspacePath: projectA }],
        ['open-document', { path: file, workspacePath: projectA }],
      ]);
    });

    it('keeps local fallback ahead of another project and never guesses a bare name there', async () => {
      const source = join(projectA, 'docs', 'notes.md');
      const file = join(projectA, 'other.md');
      writeFileSync(file, 'right');
      writeFileSync(join(projectB, 'other.md'), 'wrong');
      writeFileSync(join(projectB, 'missing.md'), 'wrong');
      expect(await link('other.md', 'resolve', source)).toBe(file);
      await expect(link('missing.md', 'open', source)).rejects.toThrow('File not found in project');
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it('does not retry a junction escape under another open root', async () => {
      writeFileSync(join(projectB, 'report.md'), 'report');
      nodeFs.symlinkSync(projectB, join(projectA, 'shortcut'), 'junction');
      await expect(link('shortcut/report.md', 'open', join(projectA, 'notes.md'))).rejects.toThrow('outside the project');
      await expect(link(join(projectA, 'shortcut', 'report.md'), 'resolve', join(projectB, 'notes.md')))
        .rejects.toThrow('outside the project');
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it('lets a cross-project audio link use the menu or a registered editor only', async () => {
      const file = join(projectB, 'clip.wav');
      const source = join(projectA, 'notes.md');
      writeFileSync(file, 'fixture');
      expect(await link(file, 'resolve', source)).toBe(file);
      await expect(link(file, 'open', source)).rejects.toThrow('not played automatically');
      expect(mocks.send).not.toHaveBeenCalled();
      registerFileExtension('wav');
      await link(file, 'open', source);
      expect(mocks.send.mock.calls).toEqual([['open-document', { path: file, workspacePath: projectB }]]);
      expect(mocks.openPath).not.toHaveBeenCalled();
    });

    it('keeps system playback for links within the source root', async () => {
      const file = join(projectA, 'clip.wav');
      writeFileSync(file, 'fixture');
      await link('clip.wav', 'open', join(projectA, 'notes.md'));
      expect(mocks.openPath).toHaveBeenCalledExactlyOnceWith(file);
    });

    it('passes the exact path from the transcript to the player', async () => {
      const file = join(projectA, 'clip #1.wav');
      writeFileSync(file, 'fixture');
      const href = file.split(sep).join('/');
      expect(await link(href, 'open-transcript-audio', projectA)).toBe(true);
      expect(mocks.openPath).toHaveBeenCalledExactlyOnceWith(href);
      expect(mocks.send).not.toHaveBeenCalled();
    });
  });

  it('records a recent file under the rail project that contains it', async () => {
    await mocks.handlers.get('add-to-workspace-recent-files')!({ sender: {} }, join(projectB, 'a.md'));
    expect(mocks.addWorkspaceRecentFile).toHaveBeenCalledWith(projectB, join(projectB, 'a.md'));
  });

  it('resolves a WAV for the menu without opening it, then reports a failed system open', async () => {
    const target = join(projectA, 'recording.wav');
    writeFileSync(target, 'fixture');
    const link = mocks.handlers.get('markdown:file-link')!;
    const args = [{ sender: {} }, 'recording.wav', join(projectA, 'notes.md')];
    const resolved = await link(...args, 'resolve');
    expect(mocks.openPath).not.toHaveBeenCalled();
    mocks.openPath.mockResolvedValueOnce('No associated application');
    await expect(link(...args, 'open')).rejects.toThrow('No associated application');
    expect(mocks.openPath).toHaveBeenCalledWith(resolved);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(['wav', 'MP3', 'flac', 'm4a', 'aac', 'ogg'])(
    'opens .%s in the system player unless a custom editor handles the format',
    async extension => {
      const name = 'recording.' + extension;
      writeFileSync(join(projectA, name), 'fixture');
      const open = () => mocks.handlers.get('markdown:file-link')!(
        { sender: {} }, name, join(projectA, 'README.md'), 'open',
      );
      const target = await open();
      expect(mocks.openPath).toHaveBeenCalledExactlyOnceWith(target);
      expect(mocks.send).not.toHaveBeenCalled();

      registerFileExtension(extension);
      await open();
      expect(mocks.openPath).toHaveBeenCalledTimes(1);
      expect(mocks.send).toHaveBeenCalledWith('open-document', { path: target, workspacePath: projectA });
    },
  );

  it.each(['wav', 'MP3', 'flac', 'm4a', 'aac', 'ogg'])(
    'routes the exact transcript .%s path to the player and defers registered editors to the session',
    async extension => {
      const file = join(projectA, 'piece #1 (50%).' + extension);
      writeFileSync(file, 'fixture');
      const open = () => mocks.handlers.get('markdown:file-link')!(
        { sender: {} }, file, projectA, 'open-transcript-audio',
      );
      expect(await open()).toBe(true);
      expect(mocks.openPath).toHaveBeenCalledExactlyOnceWith(expect.any(String));
      expect(mocks.openPath.mock.calls[0][0]).toBe(file);
      registerFileExtension(extension);
      expect(await open()).toBe(false);
      expect(mocks.openPath).toHaveBeenCalledTimes(1);
      expect(mocks.send).not.toHaveBeenCalled();
    },
  );

  it('opens a linked Markdown document in the project that owns its source', async () => {
    writeFileSync(join(projectA, 'other.md'), '# Other');
    const opened = await mocks.handlers.get('markdown:file-link')!(
      { sender: {} }, 'other.md', join(projectA, 'notes.md'), 'open',
    );
    expect(opened).toBe(join(projectA, 'other.md'));
    expect(mocks.send.mock.calls).toEqual([
      ['workspace:activate-project', { workspacePath: projectA }],
      ['open-document', { path: join(projectA, 'other.md'), workspacePath: projectA }],
    ]);
  });

  it('lists recent files for the project on screen when the renderer names none', async () => {
    await mocks.handlers.get('get-recent-workspace-files')!({ sender: {} });
    expect(mocks.getWorkspaceRecentFiles).toHaveBeenCalledWith(projectB);
  });

  it('switch-workspace-file opens the file under its own rail project', async () => {
    await mocks.handlers.get('switch-workspace-file')!({ sender: {} }, join(projectB, 'b.md'));
    expect(mocks.openFile).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: projectB }));
  });

  it('delete-file computes the sync id against the project that owns the file', async () => {
    const file = join(projectB, 'gone.md');
    writeFileSync(file, 'x');
    await mocks.handlers.get('delete-file')!({ sender: {} }, file);
    expect(mocks.getSyncId).toHaveBeenCalledWith(file, projectB);
  });

  it('move-file refuses to replace a different file with the same name', async () => {
    mkdirSync(join(projectB, 'a'));
    mkdirSync(join(projectB, 'b'));
    const source = join(projectB, 'a', 'notes.md');
    const existing = join(projectB, 'b', 'notes.md');
    writeFileSync(source, 'from a');
    writeFileSync(existing, 'from b');

    const result = await mocks.handlers.get('move-file')!({ sender: {} }, source, join(projectB, 'b'));

    expect(result.success).toBe(false);
    expect(readFileSync(existing, 'utf8')).toBe('from b');
    expect(readFileSync(source, 'utf8')).toBe('from a');
  });

  it.skipIf(process.platform === 'win32')('move-file refuses to replace a file with a link that points to it', async () => {
    mkdirSync(join(projectB, 'a'));
    mkdirSync(join(projectB, 'b'));
    const existing = join(projectB, 'b', 'notes.md');
    const link = join(projectB, 'a', 'notes.md');
    writeFileSync(existing, 'from b');
    symlinkSync(existing, link);

    const result = await mocks.handlers.get('move-file')!({ sender: {} }, link, join(projectB, 'b'));

    expect(result.success).toBe(false);
    expect(lstatSync(existing).isFile()).toBe(true);
    expect(readFileSync(existing, 'utf8')).toBe('from b');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('move-file still moves into a folder with a free name', async () => {
    mkdirSync(join(projectB, 'b'));
    const source = join(projectB, 'notes.md');
    writeFileSync(source, 'moved');

    const result = await mocks.handlers.get('move-file')!({ sender: {} }, source, join(projectB, 'b'));

    expect(result.success).toBe(true);
    expect(readFileSync(join(projectB, 'b', 'notes.md'), 'utf8')).toBe('moved');
  });

  it('workspace:open-file tells the renderer which rail project the file belongs to', async () => {
    await mocks.handlers.get('workspace:open-file')!({ sender: {} }, { workspacePath: projectA, filePath: 'docs/x.md' });
    expect(mocks.send).toHaveBeenCalledWith('open-document', { path: join(projectA, 'docs/x.md'), workspacePath: projectA });
    // A is not on screen, so the window is switched to it first.
    expect(mocks.send.mock.calls.map(call => call[0])).toEqual(['workspace:activate-project', 'open-document']);
    expect(mocks.send).toHaveBeenCalledWith('workspace:activate-project', { workspacePath: projectA });
  });

  it('workspace:open-file does not re-activate the project already on screen', async () => {
    await mocks.handlers.get('workspace:open-file')!({ sender: {} }, { workspacePath: projectB, filePath: 'y.md' });
    expect(mocks.send.mock.calls.map(call => call[0])).toEqual(['open-document']);
  });

  it('workspace:open-file names no project for a root outside the rail', async () => {
    const attached = join(tmpdir(), 'attached-folder');
    await mocks.handlers.get('workspace:open-file')!({ sender: {} }, { workspacePath: attached, filePath: 'x.md' });
    expect(mocks.send).toHaveBeenCalledWith('open-document', { path: join(attached, 'x.md') });
  });
});
