// @vitest-environment node
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
// `fs` is mocked below; the files the binary checks sniff are real.
import { mkdir, mkdtemp, open as openHandle, rm, truncate, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const { read, window, states } = vi.hoisted(() => ({
  read: vi.fn((_path: string, encoding?: string): string | Buffer =>
    encoding ? 'text content' : Buffer.from('text content')),
  window: { isDestroyed: () => false, setRepresentedFilename: vi.fn() },
  states: new Map(),
}));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});
vi.mock('electron', () => ({ BrowserWindow: {}, dialog: {} }));
vi.mock('fs', () => ({ existsSync: () => true, readFileSync: read }));
vi.mock('../../window/WindowManager', () => ({
  windowStates: states,
  getWindowId: () => 1,
}));
vi.mock('../FileWatcher', () => ({ startFileWatcher: vi.fn() }));
vi.mock('../../utils/store', () => ({ addWorkspaceRecentFile: vi.fn() }));
vi.mock('../../services/analytics/AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) },
}));
vi.mock('../../utils/dialogPaths', () => ({}));

import { openFile } from '../FileOpener';
import {
  MAX_TEXT_FILE_BYTES,
  detectNonTextFile,
  getTextOpenRefusal,
  hasNonTextViewer,
  textOpenRefusalMessage,
} from '../textFileGuard';
import { clearRegisteredExtensions, registerFileExtension } from '../../extensions/RegisteredFileTypes';
import { clearNimAssetFiles } from '../../protocols/nimAssetProtocol';

const dirPromise = mkdtemp(join(tmpdir(), 'file-opener-binary-'));
afterAll(async () => rm(await dirPromise, { recursive: true, force: true }));

async function file(name: string, content: string | Buffer): Promise<string> {
  const filePath = join(await dirPromise, name);
  await writeFile(filePath, content);
  return filePath;
}

/** A sparse file: it reads back as NULs without taking the disk space. */
async function sparse(name: string, size: number): Promise<string> {
  const filePath = await file(name, '');
  await truncate(filePath, size);
  return filePath;
}

/** The bytes of the reviewer's 4 KB `.bin`: 16 NULs spread through it. */
function patternedBinary(length = 4096): Buffer {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 37 + 11) % 256;
  return bytes;
}

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('opening streamed video files', () => {
  beforeEach(() => {
    read.mockClear();
    states.clear();
    clearNimAssetFiles();
    clearRegisteredExtensions();
    for (const ext of ['.mp4', '.webm', '.mov', '.m4v', '.ogv']) {
      registerFileExtension(ext);
    }
  });

  const open = (filePath: string) => openFile({
    filePath,
    targetWindow: window as any,
    skipFileWatcher: true,
    skipAnalytics: true,
  });

  it.each(['video.mp4', 'VIDEO.MP4', 'clip.webm', 'screen.mov', 'demo.m4v', 'talk.ogv'])(
    'opens %s without reading or sending the file bytes',
    async (file) => {
      expect(await open(file)).toMatchObject({ filePath: file, content: '' });
      expect(read).not.toHaveBeenCalled();
      expect(states.get(1).filePath).toBe(file);
    },
  );

  it('still loads text content', async () => {
    expect(await open('note.md')).toMatchObject({ content: 'text content' });
    expect(read).toHaveBeenCalledExactlyOnceWith('note.md');
  });

  it('rejects an MP4 without a registered editor', async () => {
    clearRegisteredExtensions();
    await expect(open('video.mp4')).rejects.toThrow('does not support that file type');
    expect(read).not.toHaveBeenCalled();
  });
});

describe('detectNonTextFile', () => {
  it('calls a file with a NUL byte in its first 8 KB binary', async () => {
    expect(await detectNonTextFile(await file('blob.bin', patternedBinary()))).toBe('binary');
    const debHead = Buffer.concat([
      Buffer.from('!<arch>\ndebian-binary   1700000000  0     0     100644  4         `\n2.0\n'),
      Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
    ]);
    expect(await detectNonTextFile(await file('app.deb', debHead))).toBe('binary');
  });

  it('reads only the head: a NUL after the first 8 KB leaves a text file as text', async () => {
    const text = Buffer.alloc(1024 * 1024, 'a');
    text[100 * 1024] = 0;
    expect(await detectNonTextFile(await file('late-nul.log', text))).toBeNull();
  });

  it('keeps UTF-8 with non-ASCII, Latin-1, UTF-16 with a BOM and empty files as text', async () => {
    const be = Buffer.from('hello world\n', 'utf16le');
    be.swap16();
    for (const [name, content] of [
      ['notes.md', '# Café — naïve résumé 日本語\n'],
      ['latin1.txt', Buffer.from('caf\xe9 cr\xe8me\n', 'latin1')],
      ['utf16le.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello world\n', 'utf16le')])],
      ['utf16be.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), be])],
      ['empty.txt', ''],
    ] as const) {
      expect(await detectNonTextFile(await file(name, content)), name).toBeNull();
    }
  });

  it('calls a file over the size cap too large without reading it, and judges one at the cap by its bytes', async () => {
    expect(await detectNonTextFile(await sparse('huge.log', MAX_TEXT_FILE_BYTES + 1))).toBe('too-large');
    expect(await detectNonTextFile(await sparse('at-cap.log', MAX_TEXT_FILE_BYTES))).toBe('binary');
  });

  it('leaves a missing path or a folder to the caller', async () => {
    const dir = await dirPromise;
    expect(await detectNonTextFile(join(dir, 'missing.bin'))).toBeNull();
    await mkdir(join(dir, 'folder'));
    expect(await detectNonTextFile(join(dir, 'folder'))).toBeNull();
  });

  it('does not call a file text when the check itself fails, then judges it once it can be read', async () => {
    const bin = await file('busy.bin', patternedBinary());
    const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const close = vi.fn(async () => {});

    vi.mocked(openHandle).mockRejectedValueOnce(busy);
    expect(await detectNonTextFile(bin)).toBe('unreadable');
    vi.mocked(openHandle).mockResolvedValueOnce({ stat: vi.fn().mockRejectedValue(busy), close } as any);
    expect(await detectNonTextFile(bin)).toBe('unreadable');
    expect(close).toHaveBeenCalledOnce();

    expect(await detectNonTextFile(bin)).toBe('binary');
  });
});

describe('getTextOpenRefusal', () => {
  beforeEach(() => clearRegisteredExtensions());

  it('refuses a binary or oversized file that has no viewer, naming the file', async () => {
    expect(await getTextOpenRefusal(await file('blob2.bin', patternedBinary())))
      .toBe('Cannot open blob2.bin. It is a binary file, which Nimbalyst cannot show as text.');
    expect(await getTextOpenRefusal(await sparse('huge2.log', MAX_TEXT_FILE_BYTES + 1)))
      .toBe('Cannot open huge2.log. It is larger than 256 MB, too large to show as text.');
  });

  it('lets binary files with a viewer keep it: images and registered custom editors', async () => {
    expect(await getTextOpenRefusal(await file('shot.PNG', PNG_HEAD))).toBeNull();
    const db = await file('data.sqlite', Buffer.from('SQLite format 3\0'));
    expect(await getTextOpenRefusal(db)).toMatch(/^Cannot open data\.sqlite\. It is a binary file/);
    registerFileExtension('.sqlite');
    expect(await getTextOpenRefusal(db)).toBeNull();
  });

  it('names the file and finds its viewer from a Windows path', () => {
    expect(textOpenRefusalMessage('C:\\Users\\me\\Downloads\\app.v2\\nimbalyst.deb', 'binary'))
      .toBe('Cannot open nimbalyst.deb. It is a binary file, which Nimbalyst cannot show as text.');
    expect(hasNonTextViewer('C:\\Users\\me\\Pictures.v2\\photo.JPG')).toBe(true);
    expect(hasNonTextViewer('C:\\Users\\me\\shots.png\\blob.bin')).toBe(false);
    registerFileExtension('pdf');
    expect(hasNonTextViewer('C:\\Users\\me\\Docs\\paper.PDF')).toBe(true);
  });
});

describe('opening binary and oversized files', () => {
  beforeEach(() => {
    read.mockClear();
    states.clear();
    clearRegisteredExtensions();
  });

  const open = (filePath: string) => openFile({
    filePath,
    targetWindow: window as any,
    skipFileWatcher: true,
    skipAnalytics: true,
  });

  it('refuses a binary file with no viewer before reading it or touching the window', async () => {
    const bin = await file('open-blob.bin', patternedBinary());
    await expect(open(bin)).rejects.toThrow('Cannot open open-blob.bin. It is a binary file');
    expect(read).not.toHaveBeenCalled();
    expect(states.size).toBe(0);
  });

  it('refuses a file over the size cap before reading it', async () => {
    const huge = await sparse('open-huge.log', MAX_TEXT_FILE_BYTES + 1);
    await expect(open(huge)).rejects.toThrow('too large to show as text');
    expect(read).not.toHaveBeenCalled();
  });

  it('decodes UTF-16 by its byte-order mark instead of opening it as garbage', async () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('héllo\n', 'utf16le')]);
    const utf16 = await file('open-utf16.txt', bytes);
    read.mockReturnValueOnce(bytes);
    expect(await open(utf16)).toMatchObject({ content: 'héllo\n' });
  });

  it('still opens UTF-8 text with non-ASCII, images and binary files with a custom editor', async () => {
    const notes = await file('open-notes.md', '# Café — 日本語\n');
    expect(await open(notes)).toMatchObject({ filePath: notes, content: 'text content' });
    expect(read).toHaveBeenCalledExactlyOnceWith(notes);
    const png = await file('open-shot.png', PNG_HEAD);
    await expect(open(png)).resolves.toMatchObject({ filePath: png });
    registerFileExtension('.sqlite');
    const db = await file('open-data.sqlite', Buffer.from('SQLite format 3\0'));
    await expect(open(db)).resolves.toMatchObject({ filePath: db });
  });
});
