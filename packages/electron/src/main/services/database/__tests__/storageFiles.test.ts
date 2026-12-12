import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readStorageFiles } from '../storageFiles';

describe('local database footprint', () => {
  let profile: string;
  let live: string;

  async function put(name: string, size: number) {
    const file = join(profile, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.alloc(size));
    return file;
  }

  beforeEach(async () => {
    profile = await mkdtemp(join(tmpdir(), 'nim-sizes-'));
    live = await put('sqlite-db/nimbalyst.sqlite', 110);
  });
  afterEach(async () => { await rm(profile, { recursive: true, force: true }); });

  it('counts files once, including journals, with actual backup sizes and dates independent of metadata', async () => {
    await put('sqlite-db/nimbalyst.sqlite-wal', 12);
    await put('sqlite-db/nimbalyst.sqlite-shm', 3);
    const latest = await put('sqlite-db.backups/nimbalyst.backup-current.sqlite', 97);
    await put('sqlite-db.backups/nimbalyst.backup-previous.sqlite', 85);
    await put('sqlite-db.backups/nimbalyst.backup-oldest.sqlite-wal', 6);
    await put('sqlite-db.backups/backup-metadata.json', 7);
    await put('sqlite-db.backups/temp-backup-pending.sqlite', 50);
    const result = await readStorageFiles(live);
    expect(result).toMatchObject({ success: true, partial: false, totalBytes: 370 });
    expect(result.files.filter(f => f.kind === 'backup').sort((a, b) => b.bytes - a.bytes)).toMatchObject([
      { bytes: 97, modifiedAt: (await stat(latest)).mtime.toISOString() }, { bytes: 85 },
    ]);
    expect(result.files.find(f => f.kind === 'database')?.bytes).toBe(110);
    expect(result.files.filter(f => f.kind === 'journal').reduce((n, f) => n + f.bytes, 0)).toBe(15);
    expect(result.files.reduce((n, f) => n + f.bytes, 0)).toBe(result.totalBytes);
  });

  it('separates old databases, generations and recovery copies, without returning private filenames', async () => {
    await put('db-backups/pglite-db.backup-current/global/private', 51);
    await put('db-backups/pglite-db.backup-oldest/base/data', 32);
    await put('pglite-db.migrated-2026/base/data', 49);
    await put('pglite-db/base/private', 6);
    await put('pglite-data/base/private', 8);
    await put('pglite-db-backups/old', 9);
    await put('pglite-db.corrupted-2026/old', 31);
    await put('sqlite-db.rolledback-2026/nimbalyst.sqlite', 37);
    await put('sqlite-db/nimbalyst.displaced-2026.sqlite', 63);
    await put('other/huge.sqlite', 1024);
    const result = await readStorageFiles(live);
    expect(result).toMatchObject({ totalBytes: 396, partial: false });
    expect(result.files.filter(f => f.kind === 'legacy').map(f => f.bytes).sort((a, b) => a - b)).toEqual([6, 8, 9, 32, 49, 51]);
    expect(result.files.filter(f => f.kind === 'recovery').map(f => f.bytes).sort((a, b) => a - b)).toEqual([31, 37, 63]);
    expect(result.files.some(f => f.kind === 'backup')).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/private|nim-sizes/);
  });

  it('allows missing optional files and flags incomplete totals instead of following links', async () => {
    expect(await readStorageFiles(live)).toMatchObject({ partial: false, totalBytes: 110 });
    await put('elsewhere/file', 600);
    await symlink(join(profile, 'elsewhere'), join(profile, 'sqlite-db.backups'), 'junction');
    await put('pglite-db/data', 40);
    await symlink(profile, join(profile, 'pglite-db/loop'), 'junction');
    expect(await readStorageFiles(live)).toMatchObject({ partial: true, totalBytes: 150 });
  });
});
