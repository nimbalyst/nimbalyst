import { lstat } from 'fs/promises';
import { basename, dirname, resolve } from 'path';

/** Whether two paths in one folder have names that differ only in case or Unicode form. */
function isSameNameInFolder(sourcePath: string, destinationPath: string): boolean {
  const fold = (path: string) => basename(path).normalize('NFC').toLowerCase();
  return resolve(dirname(sourcePath)) === resolve(dirname(destinationPath)) && fold(sourcePath) === fold(destinationPath);
}

/**
 * True when a rename or move would replace an existing file, folder or link.
 * `fs.rename` replaces the destination silently, so callers must refuse the
 * operation when this returns true.
 *
 * The only existing destination that is free is the source itself: the same
 * path, or a case-only rename on a case-insensitive disk. A link to the source
 * is a separate entry: renaming a symbolic link onto its target loses the
 * file, and renaming one hard link onto another moves nothing.
 */
export async function isBlockedByExistingPath(sourcePath: string, destinationPath: string): Promise<boolean> {
  if (sourcePath === destinationPath) return false;
  // bigint: inode numbers above 2^53 round to the same JavaScript number.
  let destination;
  try {
    destination = await lstat(destinationPath, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  if (!isSameNameInFolder(sourcePath, destinationPath)) return true;
  try {
    const source = await lstat(sourcePath, { bigint: true });
    return !(source.dev === destination.dev && source.ino === destination.ino);
  } catch {
    return true;
  }
}
