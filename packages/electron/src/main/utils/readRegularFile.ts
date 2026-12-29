import * as fs from 'fs';

/**
 * Reads a UTF-8 file, or returns null when the path is not a regular file.
 * Reading a FIFO blocks a libuv thread until a writer appears, and a few of
 * those stall every other fs call in the process, including shutdown.
 */
export async function readRegularFile(filePath: string): Promise<string | null> {
  if (!(await fs.promises.stat(filePath)).isFile()) return null;
  // Non-blocking open covers a path swapped for a FIFO after the stat.
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) return null;
    return await handle.readFile('utf-8');
  } finally {
    await handle.close();
  }
}
