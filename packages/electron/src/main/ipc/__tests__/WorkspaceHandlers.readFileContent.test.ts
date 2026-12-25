// @vitest-environment node
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, truncate, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const { handlers, read } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  read: vi.fn(),
}));
vi.mock('fs', async () => ({
  ...await vi.importActual<typeof import('fs')>('fs'),
  existsSync: (path: string) => path !== '/test/missing.mp4',
  readFileSync: read,
}));
vi.mock('electron', () => ({ BrowserWindow: {}, shell: {}, clipboard: {}, nativeImage: {} }));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, handler: any) => handlers.set(name, handler),
  safeOn: vi.fn(),
}));
vi.mock('../../services/analytics/AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) },
}));
vi.mock('../../file/FileOpener', () => ({}));
vi.mock('../../window/WindowManager', () => ({}));
vi.mock('../../window/windowState', () => ({}));
vi.mock('../../file/FileWatcher', () => ({}));
vi.mock('../../utils/FileTree', () => ({}));
vi.mock('../../utils/store', () => ({}));
vi.mock('../../file/FileOperations', () => ({}));
vi.mock('../../services/DocSyncService', () => ({}));
vi.mock('../../services/tracker/localKeyAllocator', () => ({}));
vi.mock('../../services/tracker/workspaceLocalKeyStore', () => ({}));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({}));
vi.mock('../../services/ripgrepPath', () => ({}));
vi.mock('../../file/QuickOpenFileScanner', () => ({}));
vi.mock('../../file/QuickOpenFileNameCache', () => ({}));

import { registerWorkspaceHandlers } from '../WorkspaceHandlers';
import { MAX_TEXT_FILE_BYTES } from '../../file/textFileGuard';

describe('read-file-content for binary tab bookkeeping', () => {
  beforeEach(() => {
    read.mockReset().mockReturnValue(Buffer.from('file bytes'));
    registerWorkspaceHandlers();
  });
  const load = (path: string, options?: object) =>
    handlers.get('read-file-content')!({}, path, options);

  it.each(['mp4', 'MP4'])(
    'does not read or base64-encode %s for the document model',
    async (extension) => {
      expect(await load(`/test/file.${extension}`, { skipVideoContent: true }))
        .toEqual({ success: true, content: '', isBinary: true });
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('keeps explicit binary loads and default binary reads intact', async () => {
    for (const options of [undefined, { binary: true }, { binary: true, skipVideoContent: true }]) {
      expect(await load('/test/file.mp4', options)).toEqual({
        success: true,
        content: Buffer.from('file bytes').toString('base64'),
        isBinary: true,
      });
    }
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('still decodes externally changed text when binary content is skipped', async () => {
    const text = 'External edit — café';
    read.mockReturnValue(Buffer.from(text));
    expect(await load('/test/note.md', { skipVideoContent: true }))
      .toMatchObject({ success: true, content: text, isBinary: false });
    expect(read).toHaveBeenCalledExactlyOnceWith('/test/note.md');
  });

  it('does not turn a missing binary file into a successful empty read', async () => {
    expect(await load('/test/missing.mp4', { skipVideoContent: true })).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('binary and oversized files read as text', () => {
  const dirPromise = mkdtemp(join(tmpdir(), 'read-file-content-binary-'));
  afterAll(async () => rm(await dirPromise, { recursive: true, force: true }));
  const file = async (name: string, content: string | Buffer) => {
    const filePath = join(await dirPromise, name);
    await writeFile(filePath, content);
    return filePath;
  };
  const binary = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00]);

  beforeEach(() => {
    read.mockReset().mockReturnValue(Buffer.from('file bytes'));
    registerWorkspaceHandlers();
  });
  const load = (path: string, options?: object) =>
    handlers.get('read-file-content')!({}, path, options);
  const check = (path: string) => handlers.get('check-file-opens-in-editor')!({}, path);

  it('refuses a text read of a binary file without reading it', async () => {
    const bin = await file('tool.bin', binary);
    for (const options of [undefined, { skipVideoContent: true }, { encoding: 'utf-8' }]) {
      expect(await load(bin, options)).toEqual({
        success: false,
        error: 'Cannot open tool.bin. It is a binary file, which Nimbalyst cannot show as text.',
      });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a text read of a file over the size cap without reading it', async () => {
    const huge = await file('huge.log', '');
    await truncate(huge, MAX_TEXT_FILE_BYTES + 1);
    expect(await load(huge)).toMatchObject({ success: false, error: expect.stringContaining('too large') });
    expect(read).not.toHaveBeenCalled();
  });

  it('still reads the same binary file when asked for its bytes', async () => {
    const bin = await file('tool2.bin', binary);
    expect(await load(bin, { binary: true })).toEqual({
      success: true,
      content: Buffer.from('file bytes').toString('base64'),
      isBinary: true,
    });
  });

  it('answers the open check: binary refused, text, images and missing paths allowed', async () => {
    expect(await check(await file('tool3.bin', binary))).toEqual({
      success: false,
      error: 'Cannot open tool3.bin. It is a binary file, which Nimbalyst cannot show as text.',
    });
    expect(await check(await file('notes.md', '# Café\n'))).toEqual({ success: true });
    expect(await check(await file('shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00])))).toEqual({ success: true });
    expect(await check(join(await dirPromise, 'missing.bin'))).toEqual({ success: true });
    expect(read).not.toHaveBeenCalled();
  });
});
