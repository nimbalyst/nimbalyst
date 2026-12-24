// @vitest-environment node
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../externalSessions/ExternalSessionService', () => ({
  claimExternalSessionForLocalExecution: vi.fn(async () => undefined),
}));

// Test singleton coordination without initializing the host's file, auth,
// extension, or auto-naming services through their runtime barrel imports.
vi.mock('../HooklessAgentFileWatcher', () => ({
  HooklessAgentFileWatcher: class {
    ensureForSession = vi.fn(async () => undefined);
    stopForSession = vi.fn(async () => undefined);
    scheduleStop = vi.fn();
  },
}));
vi.mock('../claudeCliSessionAutoNameSingleton', () => ({
  maybeAutoNameClaudeCliSessionProduction: vi.fn(async () => undefined),
}));
// #1465: the CLI's `--plugin-dir` inputs come from `getClaudeProviderPluginPaths`
// (extension + generated plugins), NOT from the picker's discovery aggregate.
const injectedPluginPaths: Array<{ type: 'local'; path: string }> = [];
vi.mock('../../AgentWorkflowService', () => ({
  getAgentWorkflowService: () => ({ getClaudeProviderPluginPaths: async () => injectedPluginPaths }),
}));
vi.mock('../../PermissionService', () => ({
  getPermissionService: () => ({ getPermissionMode: () => 'default' }),
}));
vi.mock('../../../utils/store', () => ({ getDefaultEffortLevel: () => undefined, getDefaultEffortLevelForModel: () => undefined }));
vi.mock('../../attachments/attachmentStagingRoot', () => ({
  resolveAttachmentStagingAllowDirectories: () => [],
}));

describe('claudeCliLauncherSingleton', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  async function loadHarness(opts?: {
    claudeInstalled?: boolean;
    metadata?: Record<string, unknown>;
    /** When set, the mocked session resolves to this worktree (id + on-disk path). */
    worktree?: { id: string; path: string } | null;
    /** The session row read rejects (database unavailable). */
    sessionLookupFails?: boolean;
    /** App-level instruction settings, used when the session row cannot be read. */
    savedPreferences?: Record<string, unknown>;
  }) {
    const claudeInstalled = opts?.claudeInstalled ?? true;
    const worktree = opts?.worktree ?? null;
    const manager = {
      isTerminalActive: vi.fn(() => false),
    };
    const stateManager = {
      startSession: vi.fn(async () => undefined),
      endSession: vi.fn(async () => undefined),
      updateActivity: vi.fn(async () => undefined),
    };
    const launch = vi.fn(async (_input?: any): Promise<void> => undefined);

    vi.doMock('../../TerminalSessionManager', () => ({
      getTerminalSessionManager: () => manager,
    }));
    vi.doMock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
      getSessionStateManager: () => stateManager,
    }));
    vi.doMock('@nimbalyst/runtime/ai/server', () => ({
      McpConfigService: class {
        getMcpServersConfig = vi.fn(async () => ({}));
      },
      getMcpConfigService: () => ({
        getMcpServersConfig: vi.fn(async () => ({})),
      }),
      configureMcpServers: vi.fn(),
    }));
    vi.doMock('../../shellEnvironment', () => ({
      getEnhancedPath: () => '/bin',
      getShellEnvironment: () => ({}),
    }));
    vi.doMock('../claudeExecutableResolver', () => ({
      resolveClaudeExecutablePath: () => '/usr/local/bin/claude',
      isClaudeExecutableInstalled: () => claudeInstalled,
    }));
    vi.doMock('../claudeCliPermissionHookPath', () => ({
      resolveClaudePermissionHookScriptPath: () => undefined,
    }));
    const recordBoundary = vi.fn(async () => {});
    vi.doMock('../claudeCliObservationSingleton', () => ({
      startClaudeCliProxyObservation: vi.fn(),
      fireClaudeCliTurnCompletion: vi.fn(),
      recordClaudeCliTurnBoundary: recordBoundary,
    }));
    vi.doMock('../claudeCliQueueFlushSingleton', () => ({
      flushNextClaudeCliQueuedPromptForSession: vi.fn(async () => false),
    }));
    const launcherOptions: { current?: { loadPluginDirs?: (workspacePath: string) => Promise<string[]> } } = {};
    vi.doMock('../ClaudeCliSessionLauncher', () => ({
      ClaudeCliSessionLauncher: class {
        constructor(options: any) {
          launcherOptions.current = options;
          (this as any).launch = launch;
        }
      },
    }));

    // Worktree resolution deps (#933 / NIM-2001). The session resolves to a
    // worktreeId iff `worktree` is set; the store maps it to the on-disk path.
    vi.doMock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
      AISessionsRepository: {
        get: vi.fn(async () => {
          if (opts?.sessionLookupFails) throw new Error('database unavailable');
          return { worktreeId: worktree?.id ?? null, metadata: opts?.metadata };
        }),
      },
    }));
    vi.doMock('../claudeInstructionSettings', () => ({
      readClaudeInstructionPreferences: () => opts?.savedPreferences ?? {},
    }));
    vi.doMock('../../WorktreeStore', () => ({
      createWorktreeStore: () => ({
        get: vi.fn(async (id: string) => (worktree && worktree.id === id ? { path: worktree.path } : null)),
      }),
    }));
    vi.doMock('../../../database/initialize', () => ({
      getDatabase: () => ({}),
    }));

    const mod = await import('../claudeCliLauncherSingleton');
    return { ...mod, manager, stateManager, launch, launcherOptions, recordBoundary };
  }

  it('coalesces concurrent ensure calls for the same session', async () => {
    const h = await loadHarness();
    let releaseLaunch: (() => void) | undefined;
    h.launch.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        releaseLaunch = resolve;
      }),
    );

    const input = { sessionId: 'session-1', workspacePath: '/work' };
    const first = h.ensureClaudeCliSession(input);
    const second = h.ensureClaudeCliSession(input);
    // Launch now runs after the async worktree-cwd resolution (dynamic imports),
    // so wait until it's invoked. A fixed count of event-loop turns ran out
    // under full-suite load, when those imports resolve slowly.
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalled(), { timeout: 10000 });

    // Coalescing: two concurrent ensure calls → exactly one startSession + launch.
    expect(h.stateManager.startSession).toHaveBeenCalledTimes(1);
    expect(h.launch).toHaveBeenCalledTimes(1);

    releaseLaunch?.();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { success: true },
      { success: true },
    ]);
  }, 20000);

  it('uses the instruction preference saved on the session when resuming', async () => {
    const preference = { enabled: false, customText: 'My preference' };
    const h = await loadHarness({ metadata: { claudeInstructionPreferences: { 'claude-code-cli': preference } } });
    await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/work', resumeSessionId: 'prior' });
    expect(h.launch).toHaveBeenCalledWith(expect.objectContaining({ instructions: preference, resumeSessionId: 'prior' }));
  });

  it('launches in the requested cwd with the current settings when the session row cannot be read', async () => {
    const h = await loadHarness({
      sessionLookupFails: true,
      savedPreferences: { 'claude-code-cli': { enabled: false } },
    });
    const result = await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/work', cwd: '/work/sub' });
    expect(result).toEqual({ success: true });
    expect(h.launch).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/work/sub', instructions: { enabled: false } }));
  });

  it('ends session state when the launched CLI terminal exits', async () => {
    const h = await loadHarness();
    let onExit: ((exitCode: number) => void) | undefined;
    h.launch.mockImplementationOnce(async (input: { onExit?: (exitCode: number) => void }) => {
      onExit = input.onExit;
    });

    await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/work' });
    onExit?.(7);

    await vi.waitFor(() => expect(h.stateManager.endSession).toHaveBeenCalledWith('session-1'));
  }, 20000);

  it('records an idle boundary before publishing completion and drops stale idle after a newer running event', async () => {
    const h = await loadHarness({ metadata: { projectAsk: { sourceSessionId: 'hub' } } });
    let onTurnState!: (state: 'idle' | 'running') => void;
    h.launch.mockImplementationOnce(async (input: any) => { onTurnState = input.onTurnState; });
    await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/work' });
    let complete!: () => void;
    h.recordBoundary.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    onTurnState('idle');
    expect(h.stateManager.updateActivity).not.toHaveBeenCalled();
    onTurnState('running');
    complete();
    await Promise.resolve();
    expect(h.stateManager.updateActivity).toHaveBeenCalledTimes(1);
    expect(h.stateManager.updateActivity).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'running' }));
    onTurnState('idle');
    await vi.waitFor(() => expect(h.stateManager.updateActivity).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'idle' })));
  });

  it('keeps ordinary CLI idle and exit handling synchronous and writes no delegation boundary', async () => {
    const h = await loadHarness();
    let callbacks: any;
    h.launch.mockImplementationOnce(async (input: any) => { callbacks = input; });
    await h.ensureClaudeCliSession({ sessionId: 'ordinary', workspacePath: '/work' });
    callbacks.onTurnState('idle');
    expect(h.stateManager.updateActivity).toHaveBeenCalledWith(expect.objectContaining({ status: 'idle' }));
    callbacks.onExit(0);
    expect(h.stateManager.endSession).toHaveBeenCalledWith('ordinary');
    expect(h.recordBoundary).not.toHaveBeenCalled();
  });

  it('publishes idle and exit even if the delegated boundary write fails', async () => {
    const h = await loadHarness({ metadata: { projectAsk: { sourceSessionId: 'hub' } } });
    let callbacks: any;
    h.launch.mockImplementationOnce(async (input: any) => { callbacks = input; });
    await h.ensureClaudeCliSession({ sessionId: 'failing-write', workspacePath: '/work' });
    h.recordBoundary.mockRejectedValue(new Error('database unavailable'));
    callbacks.onTurnState('idle');
    await vi.waitFor(() => expect(h.stateManager.updateActivity).toHaveBeenCalledWith(expect.objectContaining({ status: 'idle' })));
    callbacks.onExit(0);
    await vi.waitFor(() => expect(h.stateManager.endSession).toHaveBeenCalledWith('failing-write'));
  });

  it('does not erase a submitted Enter while the preceding idle boundary is being written', async () => {
    const h = await loadHarness({ metadata: { projectAsk: { sourceSessionId: 'hub' } } });
    const { beginClaudeCliTyping, isClaudeCliIdleNow } = await import('../claudeCliTurnTracker');
    let callbacks: any;
    h.launch.mockImplementationOnce(async (input: any) => { callbacks = input; });
    await h.ensureClaudeCliSession({ sessionId: 'enter-race', workspacePath: '/work' });
    callbacks.onTurnState('running');
    h.stateManager.updateActivity.mockClear();
    let finish!: () => void;
    h.recordBoundary.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    callbacks.onTurnState('idle');
    beginClaudeCliTyping('enter-race')(true);
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.stateManager.updateActivity).toHaveBeenCalledWith(expect.objectContaining({ status: 'idle' }));
    expect(isClaudeCliIdleNow('enter-race')).toBe(false);
    expect(isClaudeCliIdleNow('enter-race', Date.now() + 6000)).toBe(true);
  });

  it('short-circuits without launching when claude is not installed (NIM-852)', async () => {
    const h = await loadHarness({ claudeInstalled: false });

    const result = await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/work' });

    expect(result).toEqual({
      success: false,
      claudeNotInstalled: true,
      error: 'Claude Code CLI is not installed',
    });
    expect(h.stateManager.startSession).not.toHaveBeenCalled();
    expect(h.launch).not.toHaveBeenCalled();
  }, 20000);

  it('spawns a worktree session in its worktree, not the parent workspace (#933)', async () => {
    // A real dir so the existence guard in resolveClaudeCliWorktreeCwd passes.
    const worktreePath = mkdtempSync(join(tmpdir(), 'nim-wt-'));
    const h = await loadHarness({ worktree: { id: 'wt-1', path: worktreePath } });

    // The renderer only knows the parent path and passes it as `cwd`.
    await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/project', cwd: '/project' });

    expect(h.launch).toHaveBeenCalledTimes(1);
    expect(h.launch.mock.calls[0][0]).toMatchObject({
      sessionId: 'session-1',
      workspacePath: '/project',
      cwd: worktreePath,
    });
  }, 20000);

  // #1465: `--plugin-dir` carries the injection set (extension + generated
  // plugins) as bare directory paths. The user's own `/plugin`-installed plugins
  // are loaded by the CLI itself and must not appear here.
  it('adapts the injected plugin set to bare --plugin-dir paths', async () => {
    injectedPluginPaths.length = 0;
    injectedPluginPaths.push(
      { type: 'local', path: '/ext/feedback/claude-plugin' },
      { type: 'local', path: '/work/.claude/plugins/.nimbalyst-generated/repair-tools' },
    );

    const h = await loadHarness();
    await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/work' });

    const loadPluginDirs = h.launcherOptions.current?.loadPluginDirs;
    expect(loadPluginDirs).toBeInstanceOf(Function);
    await expect(loadPluginDirs!('/work')).resolves.toEqual([
      '/ext/feedback/claude-plugin',
      '/work/.claude/plugins/.nimbalyst-generated/repair-tools',
    ]);

    injectedPluginPaths.length = 0;
  }, 20000);

  it('leaves the requested cwd unchanged for a non-worktree session', async () => {
    const h = await loadHarness({ worktree: null });

    await h.ensureClaudeCliSession({ sessionId: 'session-1', workspacePath: '/project', cwd: '/project' });

    expect(h.launch).toHaveBeenCalledTimes(1);
    expect(h.launch.mock.calls[0][0]).toMatchObject({ cwd: '/project' });
  }, 20000);
});
