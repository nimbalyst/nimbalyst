// @vitest-environment node
/**
 * "Start Fresh" after a failed database start must remove the database the
 * worker opened, which lives under `resolveDatabaseUserDataPath()`, not
 * Electron's userData when an override points elsewhere.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const dirs = vi.hoisted(() => ({ electronUserData: '' }));

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? dirs.electronUserData : os.tmpdir()), quit: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
}));
vi.mock('../../services/analytics/AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) },
}));

import { PGLiteDatabaseWorker } from '../PGLiteDatabaseWorker';

describe('Start Fresh database removal', () => {
  let electronUserData: string;
  let overrideRoot: string;
  const savedOverride = process.env.NIMBALYST_USER_DATA_PATH;

  beforeEach(() => {
    electronUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-userdata-'));
    overrideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-override-'));
    dirs.electronUserData = electronUserData;
    fs.mkdirSync(path.join(electronUserData, 'pglite-db'));
    fs.mkdirSync(path.join(overrideRoot, 'pglite-db'));
    process.env.NIMBALYST_USER_DATA_PATH = overrideRoot;
  });

  afterEach(() => {
    if (savedOverride === undefined) delete process.env.NIMBALYST_USER_DATA_PATH;
    else process.env.NIMBALYST_USER_DATA_PATH = savedOverride;
    fs.rmSync(electronUserData, { recursive: true, force: true });
    fs.rmSync(overrideRoot, { recursive: true, force: true });
  });

  it('removes the database under the override root and leaves Electron userData alone', async () => {
    const worker = new PGLiteDatabaseWorker() as unknown as { deleteDatabaseDirectory(): Promise<void> };

    await worker.deleteDatabaseDirectory();

    expect(fs.existsSync(path.join(overrideRoot, 'pglite-db'))).toBe(false);
    expect(fs.existsSync(path.join(electronUserData, 'pglite-db'))).toBe(true);
  });
});
