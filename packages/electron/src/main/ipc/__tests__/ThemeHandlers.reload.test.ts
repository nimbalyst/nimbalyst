// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const { handlers, dirs, trashItem } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  dirs: { userData: '', builtin: '' },
  trashItem: vi.fn(async (target: string) => {
    const { rmSync: rm } = await import('node:fs');
    rm(target, { recursive: true, force: true });
  }),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => dirs.userData,
    getAppPath: () => '/app',
    isPackaged: false,
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { trashItem },
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: any) => handlers.set(name, fn),
  safeOn: (name: string, fn: any) => handlers.set(name, fn),
}));
vi.mock('../../utils/store', () => ({
  getTheme: () => 'light',
  setTheme: vi.fn(),
  getThemeIsDark: () => false,
  getPendingThemeFallback: () => null,
  setPendingThemeFallback: vi.fn(),
  clearPendingThemeFallback: vi.fn(),
}));
vi.mock('../../theme/ThemeManager', () => ({
  updateNativeTheme: vi.fn(),
  updateWindowTitleBars: vi.fn(),
}));
vi.mock('../../theme/builtinThemesDirectory', () => ({
  resolveDevelopmentBuiltinThemesDirectory: async () => dirs.builtin,
}));

import { registerThemeHandlers } from '../ThemeHandlers';

const REAL_BUILTINS = resolve(__dirname, '../../../../../runtime/src/themes/builtin');

/** Ids of the themes `theme:list` reports right now. */
async function listedIds(): Promise<string[]> {
  const list = await handlers.get('theme:list')!({});
  return list.map((theme: { id: string }) => theme.id).sort();
}

describe('theme install and uninstall keep the built-in themes', () => {
  let root: string;
  let source: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'nim-themes-'));
    dirs.userData = join(root, 'userData');
    dirs.builtin = join(root, 'builtin');
    mkdirSync(dirs.userData, { recursive: true });
    cpSync(join(REAL_BUILTINS, 'light'), join(dirs.builtin, 'light'), { recursive: true });
    cpSync(join(REAL_BUILTINS, 'dark'), join(dirs.builtin, 'dark'), { recursive: true });

    // A user theme to install: a copy of a built-in under a new id.
    source = join(root, 'source', 'my-theme');
    cpSync(join(REAL_BUILTINS, 'dark'), source, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(source, 'theme.json'), 'utf-8'));
    writeFileSync(join(source, 'theme.json'), JSON.stringify({ ...manifest, id: 'my-theme', name: 'My Theme' }));

    await registerThemeHandlers();
  });

  afterEach(async () => {
    rmSync(join(dirs.userData, 'themes', 'my-theme'), { recursive: true, force: true });
    await handlers.get('theme:reload')!({});
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('lists the built-in themes after a user theme is installed', async () => {
    expect(await listedIds()).toEqual(['dark', 'light']);

    const result = await handlers.get('theme:install')!({}, source);
    expect(result).toMatchObject({ success: true });

    expect(await listedIds()).toEqual(['dark', 'light', 'my-theme']);
  });

  it('lists the built-in themes after a user theme is uninstalled', async () => {
    expect(await handlers.get('theme:install')!({}, source)).toMatchObject({ success: true });
    expect(await listedIds()).toEqual(['dark', 'light', 'my-theme']);

    const result = await handlers.get('theme:uninstall')!({}, 'my-theme');
    expect(result).toEqual({ success: true });

    expect(await listedIds()).toEqual(['dark', 'light']);
  });
});
