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

const { handlers, dirs } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  dirs: { config: '' },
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
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: () => {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => proc.emit('close', 0));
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
