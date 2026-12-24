// @vitest-environment node
/**
 * The installed-plugins registry (`<claude config>/plugins/installed_plugins.json`)
 * belongs to Claude Code as much as to Nimbalyst. An install must add its
 * entry to what is there, and must never replace a file it could not read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { readFile } from 'fs/promises';
import { writeFileAtomicSync } from '../../file/safeFileWrite';

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
vi.mock('../../file/safeFileWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../file/safeFileWrite')>();
  return { ...actual, writeFileAtomicSync: vi.fn(actual.writeFileAtomicSync) };
});

const { handlers, dirs } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  dirs: { config: '', onClone: undefined as ((args: string[]) => number | 'stall' | void) | undefined },
}));

vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (name: string, fn: any) => handlers.set(name, fn),
}));
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir', () => ({
  resolveClaudeConfigDir: () => dirs.config,
}));
// Every `git` call succeeds at once, so install reaches its registry write.
// 'stall' leaves the process open until it is killed.
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: (_command: string, args: string[]) => {
      const outcome = dirs.onClone?.(args) ?? 0;
      const proc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => {
          queueMicrotask(() => proc.emit('close', null));
          return true;
        },
      });
      if (outcome !== 'stall') queueMicrotask(() => proc.emit('close', outcome));
      return proc;
    },
  };
});

import { registerClaudeCodePluginHandlers } from '../ClaudeCodePluginHandlers';

const install = (name: string) =>
  handlers.get('claude-plugin:install')!({}, name, `https://github.com/acme/${name}`);
const registryPath = () => path.join(dirs.config, 'plugins', 'installed_plugins.json');

describe('the installed-plugins registry on install', () => {
  beforeEach(() => {
    dirs.config = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-claude-plugins-'));
    fs.mkdirSync(path.join(dirs.config, 'plugins'), { recursive: true });
    handlers.clear();
    registerClaudeCodePluginHandlers();
  });

  afterEach(() => {
    vi.mocked(readFile).mockReset();
    vi.mocked(writeFileAtomicSync).mockReset();
    dirs.onClone = undefined;
    fs.rmSync(dirs.config, { recursive: true, force: true });
  });

  it('leaves a registry it cannot parse untouched and reports the error', async () => {
    const damaged = '{ "version": 2, "plugins": { "keep@market": [ ';
    fs.writeFileSync(registryPath(), damaged);

    const result = await install('newplugin');

    expect(result).toMatchObject({ success: false });
    expect(fs.readFileSync(registryPath(), 'utf-8')).toBe(damaged);
  });

  it('keeps an existing install folder when the registry cannot be read', async () => {
    fs.writeFileSync(registryPath(), '{ broken');
    const installed = path.join(dirs.config, 'plugins', 'cache', 'acme-newplugin', 'newplugin', '1.0.0');
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, 'plugin.json'), '{}');

    expect(await install('newplugin')).toMatchObject({ success: false });
    expect(fs.existsSync(path.join(installed, 'plugin.json'))).toBe(true);
  });

  it.each([
    '{"version":2}', 'null', '{"version":2,"plugins":[]}', '{"version":3,"plugins":{}}',
    '{"version":2,"plugins":{"newplugin@acme-newplugin":[null]}}',
  ])(
    'refuses an unsupported registry before install cleanup: %s', async raw => {
      fs.writeFileSync(registryPath(), raw);
      const folder = path.join(dirs.config, 'plugins', 'cache', 'acme-newplugin', 'newplugin', '1.0.0');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'plugin.json'), 'existing');
      const result = await install('newplugin');
      expect(fs.existsSync(path.join(folder, 'plugin.json'))).toBe(true);
      expect(result.success).toBe(false);
      expect(fs.readFileSync(registryPath(), 'utf8')).toBe(raw);
    },
  );

  it('reports the registry path instead of an empty installed list on parse failure', async () => {
    fs.writeFileSync(registryPath(), '{ broken');
    const result = await handlers.get('claude-plugin:list-installed')!({});
    expect(result).toMatchObject({ success: false, error: expect.stringContaining(registryPath()) });
  });

  it('retries transient empty and whitespace reads before adding a plugin', async () => {
    fs.writeFileSync(registryPath(), '{"version":2,"plugins":{"keep@market":[]}}');
    vi.mocked(readFile).mockResolvedValueOnce('').mockResolvedValueOnce('  ');
    expect(await install('newplugin')).toEqual({ success: true });
    expect(JSON.parse(fs.readFileSync(registryPath(), 'utf8')).plugins['keep@market']).toEqual([]);
  });

  it('keeps the installed folder when uninstall cannot publish the registry', async () => {
    const installPath = path.join(dirs.config, 'existing');
    fs.mkdirSync(installPath);
    const raw = JSON.stringify({ version: 2, plugins: { 'keep@market': [{ scope: 'user', installPath }] } });
    fs.writeFileSync(registryPath(), raw);
    vi.mocked(writeFileAtomicSync).mockImplementationOnce(() => { throw new Error('write failed'); });
    const uninstall = handlers.get('claude-plugin:uninstall')!;
    expect(await uninstall({}, 'keep')).toMatchObject({ success: false });
    expect(fs.existsSync(installPath)).toBe(true);
    expect(fs.readFileSync(registryPath(), 'utf8')).toBe(raw);
    expect(await uninstall({}, 'keep')).toMatchObject({ success: true });
    expect(fs.existsSync(installPath)).toBe(false);
  });

  it('refuses a dangling registry symlink before touching an existing install', async () => {
    fs.symlinkSync('missing.json', registryPath(), 'file');
    const marker = path.join(dirs.config, 'plugins', 'cache', 'acme-newplugin', 'newplugin', '1.0.0', 'plugin.json');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, 'existing');

    const result = await install('newplugin');
    expect(fs.lstatSync(registryPath()).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(registryPath())).toBe('missing.json');
    expect(result.success).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('existing');
    expect(result.error).toContain('points to a missing file');
    expect(result.error).toContain('missing.json');
  });

  it('keeps a registry symlink whose target disappears during install', async () => {
    const target = path.join(dirs.config, 'registry.json');
    fs.writeFileSync(target, '{"version":2,"plugins":{}}');
    fs.symlinkSync(target, registryPath(), 'file');
    dirs.onClone = () => fs.rmSync(target, { force: true });

    const result = await install('newplugin');
    expect(fs.lstatSync(registryPath()).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(registryPath())).toBe(target);
    expect(result.success).toBe(false);
    expect(result.error).toContain('points to a missing file');
    expect(result.error).toContain(target);
  });

  it('writes through a live registry symlink and retains existing entries', async () => {
    const target = path.join(dirs.config, 'registry.json');
    fs.writeFileSync(target, '{"version":2,"plugins":{"keep@market":[]}}');
    fs.symlinkSync(target, registryPath(), 'file');

    expect(await install('newplugin')).toEqual({ success: true });
    expect(fs.readlinkSync(registryPath())).toBe(target);
    expect(Object.keys(JSON.parse(fs.readFileSync(target, 'utf8')).plugins).sort())
      .toEqual(['keep@market', 'newplugin@acme-newplugin']);
  });

  it('treats an empty registry file as no plugins', async () => {
    fs.writeFileSync(registryPath(), '');

    expect(await install('newplugin')).toEqual({ success: true });
    const written = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    expect(Object.keys(written.plugins)).toEqual(['newplugin@acme-newplugin']);
  });

  it('adds the new plugin next to the ones already recorded', async () => {
    const existing = { version: 2, plugins: { 'keep@market': [{ scope: 'user', installPath: '/x', version: '1.0.0' }] } };
    fs.writeFileSync(registryPath(), JSON.stringify(existing));

    expect(await install('newplugin')).toEqual({ success: true });

    const written = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    expect(Object.keys(written.plugins).sort()).toEqual(['keep@market', 'newplugin@acme-newplugin']);
  });

  it('keeps both records when two installs run at the same time', async () => {
    const results = await Promise.all([install('alpha'), install('beta')]);

    expect(results).toEqual([{ success: true }, { success: true }]);
    const written = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    expect(Object.keys(written.plugins).sort()).toEqual(['alpha@acme-alpha', 'beta@acme-beta']);
  });

  it('keeps an installed plugin when a second install of it would fail', async () => {
    const folder = path.join(dirs.config, 'plugins', 'cache', 'acme-same', 'same', '1.0.0');
    let clones = 0;
    dirs.onClone = args => {
      if (args[0] !== 'clone') return 0;
      if (++clones > 1) return 1;
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'plugin.json'), '{}');
      return 0;
    };

    const results = await Promise.all([install('same'), install('same')]);

    expect(results[0]).toEqual({ success: true });
    expect(results[1]).toMatchObject({ success: false, error: expect.stringContaining('already installed') });
    expect(fs.existsSync(path.join(folder, 'plugin.json'))).toBe(true);
  });

  it('stops a clone that never finishes, so the next install of that plugin can run', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let clones = 0;
      dirs.onClone = args => (args[0] === 'clone' && ++clones === 1 ? 'stall' : 0);

      const first = install('same');
      const second = install('same');
      await vi.waitFor(() => expect(clones).toBe(1));
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(await first).toMatchObject({ success: false, error: expect.stringContaining('did not finish') });
      expect(await second).toEqual({ success: true });
    } finally {
      vi.useRealTimers();
    }
  }, 3000);

  it('waits for an uninstall to delete its folder before installing the plugin again', async () => {
    const folder = path.join(dirs.config, 'plugins', 'cache', 'acme-same', 'same', '1.0.0');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(registryPath(), JSON.stringify({
      version: 2, plugins: { 'same@acme-same': [{ scope: 'user', installPath: folder, version: '1.0.0' }] },
    }));

    const [removed, installed] = await Promise.all([
      handlers.get('claude-plugin:uninstall')!({}, { name: 'same', source: 'acme-same' }),
      install('same'),
    ]);

    expect(removed).toEqual({ success: true });
    expect(installed).toEqual({ success: true });
  });

  it('keeps an uninstall that finishes while an install is still cloning', async () => {
    const existing = { version: 2, plugins: { 'keep@market': [{ scope: 'user', installPath: path.join(dirs.config, 'k'), version: '1.0.0' }] } };
    fs.writeFileSync(registryPath(), JSON.stringify(existing));

    const [installed, removed] = await Promise.all([
      install('newplugin'),
      handlers.get('claude-plugin:uninstall')!({}, { name: 'keep', source: 'market' }),
    ]);

    expect(installed).toEqual({ success: true });
    expect(removed).toEqual({ success: true });
    const written = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    expect(Object.keys(written.plugins)).toEqual(['newplugin@acme-newplugin']);
  });

  it('starts an empty registry when none exists yet', async () => {
    expect(await install('newplugin')).toEqual({ success: true });

    const written = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
    expect(Object.keys(written.plugins)).toEqual(['newplugin@acme-newplugin']);
  });
});
