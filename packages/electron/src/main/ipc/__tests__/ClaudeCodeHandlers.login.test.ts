// @vitest-environment node
import { EventEmitter } from 'events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Verifies that `claude-code:login` opens the terminal in the project folder
 * passed by the caller, so the CLI's /login lands in the same directory the
 * user is working in (not the terminal's default home dir).
 */
const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (event: any, ...args: any[]) => Promise<any>>();
  return {
    handlers,
    spawn: vi.fn(),
    existsSync: vi.fn(() => true),
    statSync: vi.fn(() => ({ isDirectory: () => true })),
    resolveClaudeCodeExecutablePath: vi.fn(() => '/bundled/claude'),
    setupClaudeCodeEnvironment: vi.fn(() => ({ PATH: '/fake/path', DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1' })),
    buildLayeredClaudeCliEnvironment: vi.fn(async (): Promise<NodeJS.ProcessEnv> => ({
      PATH: '/fake/path',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_UPDATES: '1',
      CLAUDE_CONFIG_DIR: '/Users/me/.claude-work',
      ANTHROPIC_AUTH_TOKEN: 'secret-token',
    })),
    sendEvent: vi.fn(),
  };
});

vi.mock('child_process', () => ({ spawn: mocks.spawn }));

vi.mock('fs', () => ({
  default: { existsSync: mocks.existsSync, statSync: mocks.statSync },
  existsSync: mocks.existsSync,
  statSync: mocks.statSync,
}));

vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, fn: (event: any, ...args: any[]) => Promise<any>) => {
    mocks.handlers.set(channel, fn);
  },
  safeOn: () => {},
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

vi.mock('@nimbalyst/runtime/electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: mocks.setupClaudeCodeEnvironment,
  resolveClaudeCodeExecutablePath: mocks.resolveClaudeCodeExecutablePath,
}));

vi.mock('../../services/ai/claudeCliEnvironment', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/ai/claudeCliEnvironment')>(),
  buildLayeredClaudeCliEnvironment: mocks.buildLayeredClaudeCliEnvironment,
}));
vi.mock('../../services/ClaudeSettingsManager', () => ({ ClaudeSettingsManager: { getInstance: () => ({}) } }));
vi.mock('../../services/shellEnvironment', () => ({ getEnhancedPath: () => '', getShellEnvironment: () => null }));

vi.mock('../../utils/logger', () => ({
  logger: { ipc: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } },
}));

vi.mock('../../services/analytics/AnalyticsService.ts', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: mocks.sendEvent }) },
}));

import { registerClaudeCodeHandlers } from '../ClaudeCodeHandlers';

/** Like the real spawn: a program that is not installed fails with a later 'error' event, not a throw. */
function installPrograms(isInstalled: (program: string) => boolean) {
  mocks.spawn.mockImplementation((program: string) => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    process.nextTick(() => isInstalled(program)
      ? child.emit('spawn')
      : child.emit('error', Object.assign(new Error(`spawn ${program} ENOENT`), { code: 'ENOENT' })));
    return child;
  });
}

const originalPlatform = process.platform;
function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

async function invokeLogin(workspacePath?: string) {
  const handler = mocks.handlers.get('claude-code:login');
  if (!handler) throw new Error('login handler not registered');
  return handler({}, workspacePath);
}

/** First spawn() call args, untyped for convenient tuple indexing in assertions. */
function firstSpawnCall(): any[] {
  return mocks.spawn.mock.calls[0] as any[];
}

describe('claude-code:login opens the terminal in the project folder', () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.spawn.mockClear();
    installPrograms(() => true);
    mocks.existsSync.mockReturnValue(true);
    mocks.statSync.mockReturnValue({ isDirectory: () => true } as any);
    mocks.resolveClaudeCodeExecutablePath.mockReturnValue('/bundled/claude');
    registerClaudeCodeHandlers();
  });

  afterEach(() => {
    setPlatform(originalPlatform);
  });

  it.each(['login', 'logout'])('linux: %s prefers the XDG launcher and falls through to an installed terminal', async (action) => {
    setPlatform('linux');
    await mocks.handlers.get(`claude-code:${action}`)!({}, '/project');
    expect(mocks.spawn.mock.calls.map(([program]) => program)).toEqual(['xdg-terminal-exec']);

    mocks.spawn.mockClear();
    installPrograms((program) => program === 'konsole');
    await mocks.handlers.get(`claude-code:${action}`)!({}, '/project');
    const [program, args] = mocks.spawn.mock.calls.at(-1)!;
    expect(program).toBe('konsole');
    expect(args.slice(0, 3)).toEqual(['-e', 'bash', '-c']);
  });

  it('linux: without a terminal, the error gives the command to run by hand', async () => {
    setPlatform('linux');
    installPrograms(() => false);
    await expect(invokeLogin('/project')).rejects.toThrow("type /login: '/bundled/claude'");
  });

  it.each(['win32', 'linux', 'darwin'] as const)('#1476: login and logout protect the managed executable on %s', async (platform) => {
    setPlatform(platform);
    for (const action of ['login', 'logout']) {
      mocks.spawn.mockClear();
      await mocks.handlers.get(`claude-code:${action}`)!({}, '/project');
      const [, args, options] = firstSpawnCall();
      expect(options.env).toMatchObject({ PATH: '/fake/path', DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1' });
      if (platform === 'darwin') {
        expect(args[1]).toContain("env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY");
        expect(args[1]).toContain("DISABLE_AUTOUPDATER='1'");
      }
    }
  });

  it('uses only the bundled binary and the layered environment a turn uses', async () => {
    setPlatform('darwin');
    await invokeLogin('/project');
    expect(mocks.resolveClaudeCodeExecutablePath).toHaveBeenCalledWith(expect.objectContaining({ allowSystemFallback: false }));
    const script = firstSpawnCall()[1][1];
    // Terminal.app does not inherit our env, so where the credential goes is
    // written into the command...
    expect(script).toContain("CLAUDE_CONFIG_DIR='/Users/me/.claude-work'");
    // ...but secrets never are: the command is echoed into the window.
    expect(script).not.toContain('secret-token');
  });

  it.each(['darwin', 'linux'] as const)('V1-1: no proxy credential reaches the terminal command or arguments on %s', async (platform) => {
    setPlatform(platform);
    mocks.buildLayeredClaudeCliEnvironment.mockResolvedValue({
      PATH: '/fake/path',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_UPDATES: '1',
      CLAUDE_CONFIG_DIR: '/Users/me/.claude-work',
      HTTPS_PROXY: 'http://alice:hunter2@proxy.corp:8080',
      HTTP_PROXY: 'http://alice:hunter2@proxy.corp:8080',
      ANTHROPIC_BASE_URL: 'https://carol:s3cret@gateway.corp',
      AWS_PROFILE: 'work',
    });
    try {
      for (const action of ['login', 'logout']) {
        mocks.spawn.mockClear();
        await mocks.handlers.get(`claude-code:${action}`)!({}, '/project');
        const [cmd, args] = firstSpawnCall();
        const serialized = JSON.stringify([cmd, args]);
        for (const fragment of ['hunter2', 'alice', 's3cret', 'carol', 'proxy.corp', 'gateway.corp']) {
          expect(serialized).not.toContain(fragment);
        }
        // The config dir is a path the CLI needs to find its credential; it is
        // on the allow-list and carries no secret.
        expect(serialized).toContain("CLAUDE_CONFIG_DIR='/Users/me/.claude-work'");
      }
    } finally {
      mocks.buildLayeredClaudeCliEnvironment.mockReset();
      mocks.buildLayeredClaudeCliEnvironment.mockImplementation(async () => ({
        PATH: '/fake/path',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_UPDATES: '1',
        CLAUDE_CONFIG_DIR: '/Users/me/.claude-work',
        ANTHROPIC_AUTH_TOKEN: 'secret-token',
      }));
    }
  });

  it('V1-1: drops an allow-listed value that carries URL credentials', async () => {
    setPlatform('darwin');
    mocks.buildLayeredClaudeCliEnvironment.mockResolvedValueOnce({
      PATH: '/fake/path',
      CLAUDE_CONFIG_DIR: 'https://dave:pw123@host/dir',
    });
    await invokeLogin('/project');
    const script = firstSpawnCall()[1][1];
    expect(script).not.toContain('pw123');
    expect(script).not.toContain('CLAUDE_CONFIG_DIR');
  });

  it('fails rather than falling back to a system claude when the bundled runtime is missing', async () => {
    setPlatform('darwin');
    mocks.resolveClaudeCodeExecutablePath.mockReturnValue(undefined as unknown as string);
    await expect(invokeLogin('/project')).rejects.toThrow(/native binary not found/);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('darwin: injects a cd into the project folder before launching the CLI', async () => {
    setPlatform('darwin');
    await invokeLogin('/Users/me/My Project');

    const [cmd, cmdArgs] = firstSpawnCall();
    expect(cmd).toBe('osascript');
    const script = cmdArgs[1];
    expect(script).toContain(`cd '/Users/me/My Project' && `);
  });

  it('linux: passes cwd to spawn and cds into the project folder', async () => {
    setPlatform('linux');
    await invokeLogin('/home/me/proj');

    const [, cmdArgs, opts] = firstSpawnCall();
    expect(opts).toMatchObject({ cwd: '/home/me/proj' });
    expect(cmdArgs.at(-1)).toContain(`cd '/home/me/proj'; `);
  });

  it('does not cd when no workspace path is supplied (preserves prior behavior)', async () => {
    setPlatform('darwin');
    await invokeLogin(undefined);

    const script = firstSpawnCall()[1][1];
    expect(script).not.toContain('cd ');
  });

  it('ignores a workspace path that is not an existing directory', async () => {
    setPlatform('darwin');
    mocks.existsSync.mockReturnValue(false);
    await invokeLogin('/does/not/exist');

    const script = firstSpawnCall()[1][1];
    expect(script).not.toContain('cd ');
  });
});
