// @vitest-environment node
/**
 * A settings file that exists but cannot be parsed (a trailing comma, a hand
 * edit in progress) must never be replaced by Nimbalyst's next write. The old
 * code read it as "missing" and wrote back only the one new key, which dropped
 * every hook, permission and env var the user had in the file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const paths = vi.hoisted(() => ({ configDir: '' }));

vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir', () => ({
  resolveClaudeConfigDir: () => paths.configDir,
}));
vi.mock('../PermissionService', () => ({
  resolveWorkspacePathForPermissions: async (p: string) => p,
}));
vi.mock('../../utils/workspaceDetection', () => ({
  resolveProjectPath: (p: string) => p,
}));
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));

import { ClaudeSettingsManager } from '../ClaudeSettingsManager';

const BROKEN = '{\n  "hooks": { "Stop": [] },\n  "permissions": { "allow": ["Bash(git:*)"] },\n}\n';

describe('ClaudeSettingsManager with a settings file it cannot parse', () => {
  let root: string;
  let workspace: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nim-claude-settings-'));
    paths.configDir = join(root, 'claude-home');
    workspace = join(root, 'project');
    await mkdir(paths.configDir, { recursive: true });
    await mkdir(join(workspace, '.claude'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('refuses to replace the user-level file when saving env vars', async () => {
    const file = join(paths.configDir, 'settings.json');
    await writeFile(file, BROKEN);

    await expect(ClaudeSettingsManager.getInstance().setUserLevelEnv({ A: '1' })).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(BROKEN);
  });

  it('refuses to replace the project file when an "always allow" pattern is saved', async () => {
    const file = join(workspace, '.claude', 'settings.local.json');
    await writeFile(file, BROKEN);

    await expect(ClaudeSettingsManager.getInstance().addAllowedTool(workspace, 'Bash(ls:*)')).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(BROKEN);
  });

  it('refuses to replace a file that holds JSON but not an object', async () => {
    const file = join(paths.configDir, 'settings.json');
    await writeFile(file, '[]\n');

    await expect(ClaudeSettingsManager.getInstance().setUserLevelEnv({ A: '1' })).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('[]\n');
  });

  it('fills an empty file, which holds nothing to lose', async () => {
    const file = join(paths.configDir, 'settings.json');
    await writeFile(file, '  \n');

    await ClaudeSettingsManager.getInstance().setUserLevelEnv({ A: '1' });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ env: { A: '1' } });
  });

  it('still creates the file when it does not exist yet', async () => {
    await ClaudeSettingsManager.getInstance().addAllowedTool(workspace, 'Bash(ls:*)');
    const saved = JSON.parse(await readFile(join(workspace, '.claude', 'settings.local.json'), 'utf8'));
    expect(saved.permissions.allow).toContain('Bash(ls:*)');
  });
});
