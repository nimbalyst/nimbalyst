import { app } from 'electron';
import * as path from 'path';

/**
 * The folder automatic CPU profiles are written to and pruned from.
 *
 * Always Electron's userData, not the database root: `NIMBALYST_USER_DATA_PATH`
 * can put the database elsewhere, and retention only scans this folder.
 */
export function getCpuProfileLogsDir(): string {
  return path.join(app.getPath('userData'), 'logs');
}
