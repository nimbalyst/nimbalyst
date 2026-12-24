import { lstat } from 'fs/promises';

/**
 * True when a rename or move would replace a different existing file, folder
 * or link. `fs.rename` replaces the destination silently, so callers must
 * refuse the operation when this returns true.
 *
 * Compares the directory entries themselves: a link and the file it points to
 * are different entries, and moving one onto the other would lose the file.
 *
 * A destination that is the same entry as the source (same path, or a
 * case-only rename on a case-insensitive disk) is not a conflict.
 */
export async function isBlockedByExistingPath(sourcePath: string, destinationPath: string): Promise<boolean> {
  if (destinationPath === sourcePath) return false;
  try {
    const destination = await lstat(destinationPath);
    const source = await lstat(sourcePath);
    return !(source.dev === destination.dev && source.ino === destination.ino);
  } catch (error) {
    // Only a missing destination is free. A missing source fails in rename().
    const { code, path } = error as NodeJS.ErrnoException;
    return !(code === 'ENOENT' && path === destinationPath);
  }
}
