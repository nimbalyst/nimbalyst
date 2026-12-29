import * as fs from 'fs';
import * as path from 'path';

/**
 * Save a CPU profile of the SQLite worker and return its path. The name must
 * match the pattern `utils/cpuProfileRetention.ts` prunes.
 */
export async function writeWorkerCpuProfile(logsDir: string, profile: object, now = new Date()): Promise<string> {
  await fs.promises.mkdir(logsDir, { recursive: true });
  const fullPath = path.join(logsDir, `cpu-sqlite-worker-${now.toISOString().replace(/[:.]/g, '-')}.cpuprofile`);
  await fs.promises.writeFile(fullPath, JSON.stringify(profile));
  return fullPath;
}
