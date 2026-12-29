import * as path from 'path';

/**
 * The folder the SQLite worker writes its CPU profiles to.
 *
 * Args:
 *     dbDir (string): The SQLite data folder, `<userData>/sqlite-db`.
 *
 * Returns:
 *     string: `<userData>/logs`, the folder the main process prunes
 *         (`utils/performanceMonitor.ts`) and the PGLite worker writes to.
 */
export function workerLogsDirFor(dbDir: string): string {
  return path.join(path.dirname(dbDir), 'logs');
}
