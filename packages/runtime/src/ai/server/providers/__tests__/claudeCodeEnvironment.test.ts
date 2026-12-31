import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockApp = {
  isPackaged: false,
  getAppPath: vi.fn(() => '/repo/packages/electron'),
  installedAgentDir: undefined as string | undefined,
};

// Mocked rather than injected via setHostEnvironment: this suite calls
// vi.resetModules() before each test, so a dynamically-imported module gets a
// fresh copy of the host singleton that no earlier setter call reached. A
// vi.mock is re-applied to every module graph and survives the reset.
vi.mock('../../../../host/hostEnvironment', () => ({
  getHostEnvironment: () => ({
    isPackaged: () => mockApp.isPackaged,
    getAppPath: () => mockApp.getAppPath(),
    installedAgentDir: () => mockApp.installedAgentDir,
  }),
}));

describe('claudeCodeEnvironment', () => {
  const originalNodePath = process.env.NODE_PATH;

  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    mockApp.isPackaged = false;
    mockApp.installedAgentDir = undefined;
    mockApp.getAppPath.mockReturnValue('/repo/packages/electron');
    process.env.NODE_PATH = '/custom/modules';
  });

  afterEach(() => {
    if (originalNodePath === undefined) {
      delete process.env.NODE_PATH;
    } else {
      process.env.NODE_PATH = originalNodePath;
    }
  });

  it('adds hoisted workspace node_modules paths in development mode', async () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => {
      return [
        '/custom/modules',
        '/repo/node_modules',
        '/repo/packages/runtime/node_modules',
      ].includes(String(candidate));
    });

    const { setupClaudeCodeEnvironment } = await import('../../../../electron/claudeCodeEnvironment');
    const env = setupClaudeCodeEnvironment();
    const nodePaths = env.NODE_PATH?.split(path.delimiter) ?? [];

    expect(nodePaths).toEqual([
      '/custom/modules',
      '/repo/node_modules',
      '/repo/packages/runtime/node_modules',
    ]);
  });

  it('uses only the downloaded binary when the build does not bundle Claude', async () => {
    mockApp.isPackaged = true;
    mockApp.installedAgentDir = '/data/agents/claude-code/1.0.0';
    const binary = path.join(mockApp.installedAgentDir, process.platform === 'win32' ? 'claude.exe' : 'claude');
    const existsSync = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const { resolveClaudeCodeExecutablePath, describeMissingClaudeRuntime } = await import('../../../../electron/claudeCodeEnvironment');
    expect(resolveClaudeCodeExecutablePath()).toBeUndefined();
    expect(describeMissingClaudeRuntime()).toMatch(/not installed/);

    existsSync.mockImplementation((candidate) => candidate === binary);
    expect(resolveClaudeCodeExecutablePath()).toBe(binary);
  });

  it('uses unpacked node_modules in packaged mode', async () => {
    mockApp.isPackaged = true;
    mockApp.getAppPath.mockReturnValue('/Applications/Nimbalyst.app/Contents/Resources/app.asar');

    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => (
      String(candidate) === '/Applications/Nimbalyst.app/Contents/Resources/app.asar.unpacked/node_modules'
    ));

    const { setupClaudeCodeEnvironment } = await import('../../../../electron/claudeCodeEnvironment');
    const env = setupClaudeCodeEnvironment();

    expect(env.NODE_PATH).toBe('/Applications/Nimbalyst.app/Contents/Resources/app.asar.unpacked/node_modules');
  });
});
