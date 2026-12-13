import { existsSync } from 'fs';
import { stat } from 'fs/promises';

/**
 * True when a rename or move would replace a different existing file or
 * folder. `fs.rename` replaces the destination silently, so callers must
 * refuse the operation when this returns true.
 *
 * A destination that is the same file as the source (same path, or a
 * case-only rename on a case-insensitive disk) is not a conflict.
 */
export async function isBlockedByExistingPath(sourcePath: string, destinationPath: string): Promise<boolean> {
  if (destinationPath === sourcePath || !existsSync(destinationPath)) return false;
  try {
    const [sourceStats, destinationStats] = await Promise.all([stat(sourcePath), stat(destinationPath)]);
    return !(sourceStats.dev === destinationStats.dev && sourceStats.ino === destinationStats.ino);
  } catch {
    return true;
  }
}
