// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  existsSyncMock,
  readdirSyncMock,
  getAppPathMock,
} = vi.hoisted(() => ({
  existsSyncMock: vi.fn<(candidate: string) => boolean>(),
  readdirSyncMock: vi.fn<(dir: string) => string[]>(() => []),
  getAppPathMock: vi.fn(() => '/Applications/Nimbalyst.app/Contents/Resources/app.asar'),
}));

vi.mock('../../host/hostEnvironment', () => ({
  getHostEnvironment: () => ({
    isPackaged: () => true,
    getAppPath: getAppPathMock,
  }),
}));

vi.mock('fs', () => ({
  default: {
    existsSync: existsSyncMock,
    readdirSync: readdirSyncMock,
    lstatSync: vi.fn(() => ({ isFile: () => true })),
  },
}));

// The unpacked native package dir that resolveNativeBinaryPath targets for
// darwin/arm64, given the mocked app path above.
const UNPACKED_SDK_DIR =
  '/Applications/Nimbalyst.app/Contents/Resources/app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64';

describe('resolveClaudeCodeExecutablePath', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');
  const originalPath = process.env.PATH;
  const originalHome = process.env.HOME;

  beforeEach(() => {
    vi.resetModules();
    existsSyncMock.mockReset();
    readdirSyncMock.mockReset();
    readdirSyncMock.mockReturnValue([]);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    Object.defineProperty(process, 'arch', { value: 'arm64' });
    process.env.HOME = '/Users/test';
    process.env.PATH = '/usr/bin:/bin';
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    if (originalArch) Object.defineProperty(process, 'arch', originalArch);
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  it('ignores a packaged asar fallback path and uses a system-installed CLI only when explicitly allowed', async () => {
    existsSyncMock.mockImplementation((candidate: string) => candidate === '/opt/homebrew/bin/claude');

    const environment = await import('../claudeCodeEnvironment');
    expect(environment.resolveNativeBinaryPath()).toBeUndefined();
    expect(
      environment.resolveClaudeCodeExecutablePath({
        pathValue: '/opt/homebrew/bin:/usr/bin:/bin',
      })
    ).toBeUndefined();
    expect(
      environment.resolveClaudeCodeExecutablePath({
        pathValue: '/opt/homebrew/bin:/usr/bin:/bin',
        allowSystemFallback: true,
      })
    ).toBe('/opt/homebrew/bin/claude');
  });
});

describe('setupClaudeCodeEnvironment updater pin (NIM-1573)', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalDisableAutoupdater = process.env.DISABLE_AUTOUPDATER;

  beforeEach(() => {
    vi.resetModules();
    existsSyncMock.mockReset();
    // Node-module resolution must succeed so setup doesn't throw in packaged mode.
    existsSyncMock.mockReturnValue(true);
    readdirSyncMock.mockReset();
    readdirSyncMock.mockReturnValue([]);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    delete process.env.DISABLE_AUTOUPDATER;
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    if (originalDisableAutoupdater === undefined) delete process.env.DISABLE_AUTOUPDATER;
    else process.env.DISABLE_AUTOUPDATER = originalDisableAutoupdater;
  });

  it('pins DISABLE_AUTOUPDATER for the login/check-login spawn env by default', async () => {
    const environment = await import('../claudeCodeEnvironment');
    const env = environment.setupClaudeCodeEnvironment();
    expect(env.DISABLE_AUTOUPDATER).toBe('1');
    expect(env.DISABLE_UPDATES).toBe('1');
  });

  it('#1476: overrides a user-set DISABLE_AUTOUPDATER', async () => {
    process.env.DISABLE_AUTOUPDATER = '0';
    const environment = await import('../claudeCodeEnvironment');
    const env = environment.setupClaudeCodeEnvironment();
    expect(env.DISABLE_AUTOUPDATER).toBe('1');
  });
});

describe('interrupted self-update detection (NIM-1573)', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');

  beforeEach(() => {
    vi.resetModules();
    existsSyncMock.mockReset();
    readdirSyncMock.mockReset();
    readdirSyncMock.mockReturnValue([]);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    Object.defineProperty(process, 'arch', { value: 'arm64' });
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    if (originalArch) Object.defineProperty(process, 'arch', originalArch);
  });

  it('resolveNativeBinaryPath returns undefined (never a dead path) when only an orphaned .old file remains', async () => {
    // claude(.exe) missing; a claude.old.<ts> orphan is present -- the exact
    // interrupted-self-update state. Resolution must NOT hand back a dead path.
    existsSyncMock.mockReturnValue(false);
    readdirSyncMock.mockReturnValue(['claude.old.1783585579626']);

    const environment = await import('../claudeCodeEnvironment');
    expect(environment.resolveNativeBinaryPath()).toBeUndefined();
  });

  it('findOrphanedClaudeUpdateFiles lists claude.old.* orphans in the unpacked SDK dir', async () => {
    existsSyncMock.mockImplementation((candidate: string) => candidate === UNPACKED_SDK_DIR);
    readdirSyncMock.mockReturnValue([
      'claude.old.1783585579626',
      'claude.old.1783585999999',
      'package.json',
      'README.md',
    ]);

    const environment = await import('../claudeCodeEnvironment');
    const orphans = environment.findOrphanedClaudeUpdateFiles();
    expect(orphans).toEqual([
      `${UNPACKED_SDK_DIR}/claude.old.1783585999999`,
      `${UNPACKED_SDK_DIR}/claude.old.1783585579626`,
    ]);
  });

  it('#1476: missing-runtime diagnostics do not claim an interrupted update', async () => {
    const environment = await import('../claudeCodeEnvironment');

    // No orphans -> base "repair" message, no orphan/self-update note.
    existsSyncMock.mockReturnValue(false);
    readdirSyncMock.mockReturnValue([]);
    const base = environment.describeMissingClaudeRuntime();
    expect(base).toMatch(/repair Nimbalyst/i);
    expect(base).not.toMatch(/orphan/i);

    // Orphan present -> message additionally names the interrupted self-update.
    existsSyncMock.mockImplementation((candidate: string) => candidate === UNPACKED_SDK_DIR);
    readdirSyncMock.mockReturnValue(['claude.old.1783585579626']);
    const withOrphan = environment.describeMissingClaudeRuntime();
    expect(withOrphan).toMatch(/repair Nimbalyst/i);
    expect(withOrphan).not.toMatch(/interrupted/i);
    expect(withOrphan).toMatch(/preserved self-update/i);
  });
});

describe('buildClaudeCliAuxiliaryEnvironment', () => {
  it('layers process, shell and settings env like a turn, scrubbing API keys and pinning the updater off', async () => {
    const { buildClaudeCliAuxiliaryEnvironment } = await import('../claudeCodeEnvironment');
    const env = buildClaudeCliAuxiliaryEnvironment({
      processEnv: { HOME: '/home/u', ANTHROPIC_API_KEY: 'proc-key', CLAUDE_CONFIG_DIR: '/proc/cfg', PATH: '/usr/bin' },
      shellEnv: { CLAUDE_CONFIG_DIR: '/shell/cfg', OPENAI_API_KEY: 'shell-key', AWS_PROFILE: 'dev' },
      settingsEnv: { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_API_KEY: 'settings-key' },
      enhancedPath: '/opt/homebrew/bin:/usr/bin',
      platform: 'darwin',
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    // Later layers win, exactly as in sdkOptionsBuilder.
    expect(env.CLAUDE_CONFIG_DIR).toBe('/shell/cfg');
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    expect(env.AWS_PROFILE).toBe('dev');
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin');
    expect(env.DISABLE_AUTOUPDATER).toBe('1');
  });

  it('mirrors HOME from USERPROFILE on Windows so sign-in writes where sessions read', async () => {
    const { buildClaudeCliAuxiliaryEnvironment } = await import('../claudeCodeEnvironment');
    const env = buildClaudeCliAuxiliaryEnvironment({
      processEnv: { USERPROFILE: 'C:\\Users\\u', HOME: 'C:\\msys\\home\\u' },
      platform: 'win32',
    });
    expect(env.HOME).toBe('C:\\Users\\u');
    expect(env.USERPROFILE).toBe('C:\\Users\\u');
  });
});
