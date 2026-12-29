// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join, sep } from 'path';
import { getAttachmentStagingConfig } from '../../utils/store';
import { workspacePathToAttachmentDir } from '../../services/attachments/attachmentStagingRoot';
import { registerProjectAttachmentAssetRoots } from '../nimAssetAttachmentRoots';
import {
  addNimAssetFile, addNimAssetRoot, clearNimAssetFiles, clearNimAssetRoots,
  getNimAssetRoots, resolveAuthorizedNimAssetPath,
} from '../nimAssetProtocol';

vi.mock('../../utils/store', () => ({ getAttachmentStagingConfig: vi.fn() }));
vi.mock('fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('fs/promises')>();
  return { ...fs, realpath: vi.fn(fs.realpath) };
});

let root: string;
let workspace: string;
let temp: string;
let custom: string;

function projectDir(base: string, project = workspace) {
  return join(base, 'nimbalyst-attachments', workspacePathToAttachmentDir(project));
}

function image(...parts: string[]) {
  const file = join(...parts);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'image');
  return file;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'asset-roots-')));
  workspace = join(root, 'open');
  temp = join(root, 'temp');
  custom = join(root, 'custom');
  mkdirSync(workspace);
  mkdirSync(temp);
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, temp);
  vi.mocked(getAttachmentStagingConfig).mockReturnValue({ mode: 'temp' });
  vi.mocked(realpath).mockClear();
});

afterEach(() => {
  clearNimAssetFiles();
  clearNimAssetRoots();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('restores only saved images for this project, without granting a general asset root', async () => {
  const dir = projectDir(temp);
  const saved = image(dir, 'saved', 'session', 'picture.png');
  registerProjectAttachmentAssetRoots(workspace);
  expect(getNimAssetRoots()).toEqual([]);
  expect(await resolveAuthorizedNimAssetPath(saved)).toBe(saved);
  for (const outside of [
    image(projectDir(temp, workspace + '-other'), 'saved', 'session', 'picture.png'),
    image(dir, 'images', 'picture.png'),
    image(dir, 'large', 'picture.png'),
    image(dir, 'saved-other', 'picture.png'),
    image(dir, 'saved', 'picture.png'),
    image(dir, 'saved', 'session', 'nested', 'picture.png'),
    image(dir, 'saved', 'session', 'video.mp4'),
    image(dir, 'saved', 'session', 'notes.txt'),
    image(temp, 'picture.png'),
  ]) {
    expect(await resolveAuthorizedNimAssetPath(outside)).toBeNull();
  }
  expect(await resolveAuthorizedNimAssetPath(dirname(saved) + sep + '..' + sep + 'session' + sep + 'picture.png')).toBeNull();
});

it('restores the current external directory and the temporary fallback', async () => {
  vi.mocked(getAttachmentStagingConfig).mockReturnValue({ mode: 'custom', customPath: custom });
  registerProjectAttachmentAssetRoots(workspace);
  expect(existsSync(custom)).toBe(false);
  expect(existsSync(projectDir(temp))).toBe(false);
  for (const base of [custom, temp]) {
    const saved = image(projectDir(base), 'saved', 'session', 'picture.png');
    expect(await resolveAuthorizedNimAssetPath(saved)).toBe(saved);
  }
});

it('does not probe an unavailable custom root when serving a different project', async () => {
  // A file where a directory would be makes the path unusable without touching another drive.
  const unavailable = image(root, 'not-a-directory');
  vi.mocked(getAttachmentStagingConfig).mockReturnValue({ mode: 'custom', customPath: unavailable });
  registerProjectAttachmentAssetRoots(join(root, 'other'));
  vi.mocked(getAttachmentStagingConfig).mockReturnValue({ mode: 'temp' });
  registerProjectAttachmentAssetRoots(workspace);
  const saved = image(projectDir(temp), 'saved', 'session', 'picture.png');
  expect(await resolveAuthorizedNimAssetPath(saved)).toBe(saved);
  expect(vi.mocked(realpath).mock.calls.some(([file]) => String(file).startsWith(unavailable))).toBe(false);
});

it.each(['namespace', 'project', 'saved', 'session'] as const)('rejects a redirected %s directory', async level => {
  const project = projectDir(temp);
  const saved = join(project, 'saved');
  const session = join(saved, 'session');
  const link = { namespace: dirname(project), project, saved, session }[level];
  const target = join(root, 'outside');
  mkdirSync(dirname(link), { recursive: true });
  mkdirSync(target);
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const file = image(session, 'picture.png');
  registerProjectAttachmentAssetRoots(workspace);
  expect(await resolveAuthorizedNimAssetPath(file)).toBeNull();
});

it.each(['workspace', 'custom'] as const)('leaves in-project %s storage to the workspace grant', async mode => {
  const inside = join(workspace, 'custom');
  vi.mocked(getAttachmentStagingConfig).mockReturnValue(mode === 'workspace' ? { mode } : { mode, customPath: inside });
  const dir = mode === 'workspace' ? join(workspace, 'nimbalyst-local', 'attachments') : projectDir(inside);
  const file = image(dir, 'saved', 'session', 'picture.png');
  registerProjectAttachmentAssetRoots(workspace);
  expect(await resolveAuthorizedNimAssetPath(file)).toBeNull();
  addNimAssetRoot(workspace);
  expect(await resolveAuthorizedNimAssetPath(file)).toBe(file);
});

it('preserves explicit file grants and the staging grant made on first use', async () => {
  registerProjectAttachmentAssetRoots(workspace);
  const dir = projectDir(temp);
  const crop = image(dir, 'crops', 'crop.png');
  const other = image(dir, 'crops', 'other.png');
  addNimAssetFile(crop);
  expect(await resolveAuthorizedNimAssetPath(crop)).toBe(crop);
  expect(await resolveAuthorizedNimAssetPath(other)).toBeNull();
  addNimAssetRoot(dir);
  expect(await resolveAuthorizedNimAssetPath(other)).toBe(other);
});
