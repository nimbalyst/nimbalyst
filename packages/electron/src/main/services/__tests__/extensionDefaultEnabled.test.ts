// @vitest-environment node
/**
 * An extension with no saved enabled-state must follow its manifest's
 * `defaultEnabled`, the same way the Settings screen does. These scanners used
 * to call `getExtensionEnabled(id)` without it, so an off-by-default extension
 * that was never toggled counted as enabled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

let extensionsDir = '';

vi.mock('../../ipc/ExtensionHandlers', () => ({
  getAllExtensionDirectories: vi.fn(async () => [extensionsDir]),
}));
vi.mock('../../ipc/ExtensionMarketplaceHandlers', () => ({ fetchRegistry: vi.fn() }));
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));
// Same rule as the real store: a saved setting wins, otherwise the manifest default.
vi.mock('../../utils/store', () => ({
  getReleaseChannel: vi.fn(() => 'stable'),
  getExtensionEnabled: vi.fn((_id: string, defaultEnabled?: boolean) => defaultEnabled !== false),
}));

import { scanInstalledExtensions } from '../extensionInventory';
import { clearImporterDiscoveryCache, discoverImporters } from '../tracker/trackerImporterDiscovery';

async function writeExtension(id: string, defaultEnabled: boolean): Promise<void> {
  const dir = path.join(extensionsDir, id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      version: '1.0.0',
      defaultEnabled,
      contributions: {
        trackerImporters: [
          { id: `${id}-importer`, displayName: id, icon: 'bug_report', urnScheme: id, backendModuleId: 'be', importsAs: ['bug'] },
        ],
        backendModules: [
          {
            id: 'be',
            entry: 'dist/backend.js',
            runtime: 'utility-process',
            permissions: [],
            enablement: { default: 'disabled', promptOn: 'firstUse', purpose: 'Test importer backend.' },
          },
        ],
      },
    }),
  );
}

describe('manifest defaultEnabled in extension scanners', () => {
  beforeEach(async () => {
    extensionsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ext-default-enabled-'));
    clearImporterDiscoveryCache();
    await writeExtension('off.by.default', false);
    await writeExtension('on.by.default', true);
  });

  afterEach(async () => {
    await fs.rm(extensionsDir, { recursive: true, force: true });
  });

  it('reports an off-by-default extension as disabled in the inventory', async () => {
    const installed = await scanInstalledExtensions();
    expect(Object.fromEntries(installed.map((e) => [e.id, e.enabled]))).toEqual({
      'off.by.default': false,
      'on.by.default': true,
    });
  });

  it('does not discover tracker importers of an off-by-default extension', async () => {
    const importers = await discoverImporters();
    expect(importers.map((i) => i.extensionId)).toEqual(['on.by.default']);
  });
});
