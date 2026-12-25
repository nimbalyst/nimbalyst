// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { link, lstat, mkdtemp, mkdir, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { isBlockedByExistingPath } from '../destinationConflict';

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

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

  it('blocks a move onto another hard link of the same file, which would move nothing', async () => {
    await link(join(root, 'a', 'notes.md'), join(root, 'b', 'notes.md'));
    expect(await isBlockedByExistingPath(join(root, 'a', 'notes.md'), join(root, 'b', 'notes.md'))).toBe(true);
  });

  describe('a rename that only changes case', () => {
    afterEach(() => { vi.mocked(lstat).mockReset(); });

    // Two inode numbers that become equal when read as JavaScript numbers.
    const stubInodes = (first: bigint, second: bigint) => {
      const inodes = [first, second]; // destination, then source
      vi.mocked(lstat).mockImplementation((async (_path: string, options?: { bigint?: boolean }) => {
        const ino = inodes.shift()!;
        return options?.bigint ? { dev: 1n, ino } : { dev: 1, ino: Number(ino) };
      }) as unknown as typeof lstat);
    };

    it('is allowed when both names are the same file', async () => {
      stubInodes(1152921500312624262n, 1152921500312624262n);
      expect(await isBlockedByExistingPath(join(root, 'a', 'notes.md'), join(root, 'a', 'Notes.md'))).toBe(false);
    });

    it('is blocked when the other name is a different file with a close inode number', async () => {
      stubInodes(1152921500312624262n, 1152921500312624264n);
      expect(await isBlockedByExistingPath(join(root, 'a', 'notes.md'), join(root, 'a', 'Notes.md'))).toBe(true);
    });
  });

  it.skipIf(process.platform === 'win32')('looks up a path through a linked folder as the disk does', async () => {
    // `link/..` is the parent of the link's target, not the folder holding the link.
    await mkdir(join(root, 'b', 'sub'));
    await writeFile(join(root, 'b', 'notes.md'), 'from b');
    await symlink(join(root, 'b', 'sub'), join(root, 'a', 'link'));
    expect(await isBlockedByExistingPath(`${root}/a/link/../notes.md`, join(root, 'a', 'notes.md'))).toBe(true);
  });

  it('allows a move to a free name', async () => {
    expect(await isBlockedByExistingPath(join(root, 'a', 'notes.md'), join(root, 'b', 'notes.md'))).toBe(false);
  });

  it('allows a move onto the same file, such as a drop back into its own folder', async () => {
    const same = join(root, 'a', 'notes.md');
    expect(await isBlockedByExistingPath(same, same)).toBe(false);
  });
});
