import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { directorySizeBytes } from '../../database/sqlite/dirSize';
import {
  CORRUPTION_BACKUP_DIR_PREFIX, MIGRATED_DIR_PREFIX, RECOVERY_COPY_INFIXES,
  ROLLING_BACKUP_DIR, ROLLING_BACKUP_NAMES, SQLITE_ROLLING_BACKUP_DIR, SQLITE_ROLLING_BACKUP_NAMES,
} from '../../database/sqlite/recoveryArtifacts';

interface StorageFile {
  kind: 'database' | 'journal' | 'backup' | 'legacy' | 'recovery' | 'other';
  label: string;
  bytes: number;
  modifiedAt: string | null;
}

const generations = ['Latest backup', 'Previous backup', 'Oldest backup'];
const legacyFolders = new Map([
  ['pglite-db', 'PGLite database'],
  ['pglite-data', 'PGLite data'],
  ['pglite-db-backups', 'Older PGLite backups'],
]);
const recoveryCopy = (name: string) => RECOVERY_COPY_INFIXES.some(infix => name.includes(infix));

/**
 * Count apparent file sizes in the active profile. Never open databases or
 * trust backup metadata (a rotation can be interrupted). The renderer gets
 * labels and totals only, and cannot supply a path.
 */
export async function readStorageFiles(sqliteFilePath: string) {
  const profile = dirname(dirname(sqliteFilePath));
  const liveDir = basename(dirname(sqliteFilePath));
  const live = basename(sqliteFilePath);
  const journals = new Map([
    [live + '-wal', 'Write-ahead log'],
    [live + '-shm', 'Shared memory'],
    [live + '-journal', 'Rollback journal'],
  ]);
  const files: StorageFile[] = [];
  let partial = false;
  let other = 0;
  const skipped = () => { partial = true; };

  async function inspect(path: string) {
    const info = await lstat(path).catch(() => undefined);
    if (info && (info.isFile() || info.isDirectory())) return info;
    skipped();
    return undefined;
  }

  async function measure(path: string, kind: StorageFile['kind'], label: string) {
    const info = await inspect(path);
    if (!info) return;
    if (info.isDirectory() && (kind === 'database' || kind === 'backup' || kind === 'journal')) {
      return skipped();
    }
    const bytes = info.isDirectory() ? await directorySizeBytes(path, skipped) : info.size;
    if (kind === 'other') other += bytes;
    else files.push({ kind, label, bytes, modifiedAt: info.mtime.toISOString() });
  }

  // Only descend into database-owned directories. Check the directory itself
  // first so a symlink cannot direct the walk into a different tree.
  async function measureFolder(folder: string) {
    const root = join(profile, folder);
    if (!(await inspect(root))?.isDirectory()) return skipped();
    const names = await readdir(root).catch(skipped);
    if (!names) return;
    const slots = folder === SQLITE_ROLLING_BACKUP_DIR ? SQLITE_ROLLING_BACKUP_NAMES : ROLLING_BACKUP_NAMES;
    for (const name of names) {
      const path = join(root, name);
      const slot = slots.findIndex(s => s === name);
      const journal = journals.get(name);
      if (folder === liveDir && name === live) {
        await measure(path, 'database', 'Active database');
      } else if (folder === liveDir && journal) {
        await measure(path, 'journal', journal);
      } else if (slot >= 0 && folder === SQLITE_ROLLING_BACKUP_DIR) {
        await measure(path, 'backup', generations[slot]);
      } else if (slot >= 0 && folder === ROLLING_BACKUP_DIR) {
        await measure(path, 'legacy', 'PGLite · ' + generations[slot]);
      } else if (recoveryCopy(name)) {
        await measure(path, 'recovery', 'Database recovery copy');
      } else {
        await measure(path, 'other', '');
      }
    }
  }

  for (const name of await readdir(profile)) {
    const path = join(profile, name);
    const legacy = legacyFolders.get(name);
    if ([liveDir, SQLITE_ROLLING_BACKUP_DIR, ROLLING_BACKUP_DIR].includes(name)) {
      await measureFolder(name);
    } else if (name.startsWith(MIGRATED_DIR_PREFIX)) {
      await measure(path, 'legacy', 'PGLite before migration');
    } else if (legacy) {
      await measure(path, 'legacy', legacy);
    } else if (name.startsWith('sqlite-db.dry-run-')) {
      await measure(path, 'legacy', 'SQLite migration trial');
    } else if (name.startsWith(CORRUPTION_BACKUP_DIR_PREFIX)
      || /^(sqlite|pglite)-db\.(corrupted|rolledback|aborted)-/.test(name)
      || (/^(sqlite|pglite)-db\./.test(name) && recoveryCopy(name))) {
      await measure(path, 'recovery', name.startsWith('sqlite') ? 'SQLite recovery copy' : 'PGLite recovery copy');
    }
  }
  if (!files.some(f => f.kind === 'database')) skipped();
  if (other) files.push({ kind: 'other', label: 'Other database and backup files', bytes: other, modifiedAt: null });
  return { success: true, files, partial, totalBytes: files.reduce((n, f) => n + f.bytes, 0) };
}
