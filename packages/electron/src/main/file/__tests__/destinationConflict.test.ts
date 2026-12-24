// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { isBlockedByExistingPath } from '../destinationConflict';

describe('isBlockedByExistingPath', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nim-dest-conflict-'));
    await mkdir(join(root, 'a'));
    await mkdir(join(root, 'b'));
    await writeFile(join(root, 'a', 'notes.md'), 'from a');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('blocks a move onto a different file with the same name', async () => {
    await writeFile(join(root, 'b', 'notes.md'), 'from b');
    expect(await isBlockedByExistingPath(join(root, 'a', 'notes.md'), join(root, 'b', 'notes.md'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('blocks a move onto a link whose target is missing', async () => {
    await symlink(join(root, 'gone.md'), join(root, 'b', 'notes.md'));
    expect(await isBlockedByExistingPath(join(root, 'a', 'notes.md'), join(root, 'b', 'notes.md'))).toBe(true);
  });

  it('allows a move to a free name', async () => {
    expect(await isBlockedByExistingPath(join(root, 'a', 'notes.md'), join(root, 'b', 'notes.md'))).toBe(false);
  });

  it('allows a move onto the same file, such as a drop back into its own folder', async () => {
    const same = join(root, 'a', 'notes.md');
    expect(await isBlockedByExistingPath(same, same)).toBe(false);
  });
});
