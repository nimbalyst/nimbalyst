import { lstat } from 'fs/promises';
import { basename, dirname, resolve } from 'path';

/** Whether two paths in one folder have names that differ only in case or Unicode form. */
function isSameNameInFolder(sourcePath: string, destinationPath: string): boolean {
  const fold = (path: string) => basename(path).normalize('NFC').toLowerCase();
  return dirname(sourcePath) === dirname(destinationPath) && fold(sourcePath) === fold(destinationPath);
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
  const source = resolve(sourcePath);
  const destination = resolve(destinationPath);
  if (source === destination) return false;
  try {
    // bigint: inode numbers above 2^53 round to the same JavaScript number.
    const destinationStats = await lstat(destination, { bigint: true });
    if (!isSameNameInFolder(source, destination)) return true;
    const sourceStats = await lstat(source, { bigint: true });
    return !(sourceStats.dev === destinationStats.dev && sourceStats.ino === destinationStats.ino);
  } catch (error) {
    // Only a missing destination is free. A missing source fails in rename().
    const { code, path } = error as NodeJS.ErrnoException;
    return !(code === 'ENOENT' && path === destination);
  }
}
