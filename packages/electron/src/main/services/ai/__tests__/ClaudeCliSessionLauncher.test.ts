// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { ClaudeCliSessionLauncher, type ClaudeCliSessionLauncherDeps } from '../ClaudeCliSessionLauncher';

type CreateClaudeCliTerminal = ClaudeCliSessionLauncherDeps['terminalManager']['createClaudeCliTerminal'];
type CreateClaudeCliTerminalArgs = Parameters<CreateClaudeCliTerminal>;

/**
 * Launcher orchestration for the genuine `claude` CLI session (NIM-806, Phase 1).
 * Dependencies are injected so this verifies the wiring without node-pty,
 * electron, or a live MCP server.
 */
describe('ClaudeCliSessionLauncher', () => {
  function makeHarness(opts: {
    removeFile?: (file: string) => Promise<void>;
    startObservation?: ClaudeCliSessionLauncherDeps['startObservation'];
    createClaudeCliTerminal?: ReturnType<typeof vi.fn<CreateClaudeCliTerminal>>;
    pathExists?: (p: string) => boolean;
    homedir?: () => string;
    hasEnterpriseMcpLockdown?: () => boolean;
  } = {}) {
    const writes: Array<{ file: string; data: string }> = [];
    const createClaudeCliTerminal =
      opts.createClaudeCliTerminal ??
      vi.fn<CreateClaudeCliTerminal>(async (..._args: CreateClaudeCliTerminalArgs): Promise<void> => {});
    const getMcpServersConfig = vi.fn(async (_opts: { sessionId: string; workspacePath: string }) => ({
      // The eager core `nimbalyst` server is what the launcher lifts the
      // /permission host+token from (the legacy `nimbalyst-mcp` is retired).
      'nimbalyst': {
        type: 'sse',
        url: `http://127.0.0.1:5123/mcp/core?workspacePath=%2Fwork&sessionId=${_opts.sessionId}`,
      },
    }));

    const launcher = new ClaudeCliSessionLauncher({
      getMcpServersConfig,
      resolveClaudeExecutable: () => '/usr/local/bin/claude',
      getEnhancedPath: () => '/opt/bin:/usr/bin',
      terminalManager: { createClaudeCliTerminal },
      baseEnv: { ANTHROPIC_API_KEY: 'sk-ant-leak', HOME: '/Users/me' },
      tempDir: '/tmp/claude-cli-test',
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async (file: string, data: string) => {
        writes.push({ file, data });
      }),
      removeFile: opts.removeFile,
      startObservation: opts.startObservation,
      // Default: jsonl absent → fresh `--session-id`. Tests override to simulate a relaunch.
      pathExists: opts.pathExists ?? (() => false),
      homedir: opts.homedir ?? (() => '/Users/me'),
      // Pinned so the suite never reads the host machine's managed-settings dir.
      hasEnterpriseMcpLockdown: opts.hasEnterpriseMcpLockdown ?? (() => false),
    });

    return { launcher, writes, createClaudeCliTerminal, getMcpServersConfig };
  }

  const baseInput = {
    sessionId: 'sess-01HABC',
    workspacePath: '/work',
    model: 'opus',
  };

  it('builds the sessionId-bearing MCP config and writes it as { mcpServers: ... }', async () => {
    const { launcher, writes, getMcpServersConfig } = makeHarness();
    const result = await launcher.launch(baseInput);

    expect(getMcpServersConfig).toHaveBeenCalledWith({ sessionId: 'sess-01HABC', workspacePath: '/work' });
    expect(writes).toHaveLength(1);
    expect(result.mcpConfigPath).toBe('/tmp/claude-cli-test/sess-01HABC.mcp.json');

    const parsed = JSON.parse(writes[0].data);
    expect(parsed).toHaveProperty('mcpServers');
    expect(parsed.mcpServers['nimbalyst'].url).toContain('sessionId=sess-01HABC');
  });

  it('spawns the CLI terminal with the temp mcp-config path and the session id', async () => {
    const { launcher, createClaudeCliTerminal, writes } = makeHarness();
    await launcher.launch(baseInput);

    expect(createClaudeCliTerminal).toHaveBeenCalledTimes(1);
    const [terminalId, opts] = createClaudeCliTerminal.mock.calls[0];
    expect(terminalId).toBe('sess-01HABC');
    expect(opts.workspacePath).toBe('/work');
    expect(opts.cwd).toBe('/work');

    // The spawn config must reference the same temp file we wrote.
    expect(opts.spawnConfig.args).toContain('--mcp-config');
    const mcpArg = opts.spawnConfig.args[opts.spawnConfig.args.indexOf('--mcp-config') + 1];
    expect(mcpArg).toBe(writes[0].file);
    expect(opts.spawnConfig.args).toContain('--model');
    expect(opts.spawnConfig.executable).toBe('/usr/local/bin/claude');
  });

  /**
   * #844: the effort selector had no effect on a CLI session because the
   * resolved level never reached the spawned process. The SDK path sets the
   * same variable via sdkOptionsBuilder.
   */
  it('forwards the resolved effort level to the spawned CLI as CLAUDE_CODE_EFFORT_LEVEL', async () => {
    const { launcher, createClaudeCliTerminal } = makeHarness();
    await launcher.launch({ ...baseInput, effortLevel: 'max' });

    const [, opts] = createClaudeCliTerminal.mock.calls[0];
    expect(opts.spawnConfig.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');
  });

  it('leaves CLAUDE_CODE_EFFORT_LEVEL unset when no effort is resolved', async () => {
    const { launcher, createClaudeCliTerminal } = makeHarness();
    await launcher.launch(baseInput);

    const [, opts] = createClaudeCliTerminal.mock.calls[0];
    expect(opts.spawnConfig.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  });

  // NIM-2372: on a machine with an enterprise managed-mcp.json the binary exits 1
  // on ANY --mcp-config we pass, so the launcher must not build one at all. The
  // session then runs on the enterprise's own servers, without Nimbalyst's tools.
  it('launches with no MCP config at all under an enterprise MCP lockdown', async () => {
    const { launcher, writes, createClaudeCliTerminal, getMcpServersConfig } = makeHarness({
      hasEnterpriseMcpLockdown: () => true,
    });

    const result = await launcher.launch(baseInput);

    expect(getMcpServersConfig).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
    expect(result.mcpConfigPath).toBeUndefined();

    const args = createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args;
    expect(args).not.toContain('--mcp-config');
    expect(args).not.toContain('--allowedTools');
    // The built-in question tool is the only one left — do not deny it.
    expect(args).not.toContain('--disallowedTools');
  });

  it('keeps the custom text out of argv and preserves it across a CLI resume', async () => {
    const removeFile = vi.fn(async () => {});
    const { launcher, writes, createClaudeCliTerminal } = makeHarness({ removeFile });
    const customText = 'Please use "natural language".\r\n' + 'Text & punctuation | % ^ '.repeat(1000);
    await launcher.launch({
      ...baseInput, resumeSessionId: 'previous-cli-id', instructions: { enabled: true, customText },
    });
    const [, { spawnConfig: { args }, onExit }] = createClaudeCliTerminal.mock.calls[0];
    expect(args).toContain('--append-system-prompt-file');
    const promptFile = args[args.indexOf('--append-system-prompt-file') + 1];
    // Session naming (name, tags, phase) is appended outside the editable text.
    const written = writes.find(w => w.file === promptFile)?.data ?? '';
    expect(written.startsWith(`${customText}\n\n`)).toBe(true);
    expect(written).toContain('mcp__nimbalyst__update_session_meta');
    expect(args).not.toContain('--append-system-prompt');
    expect(args).not.toContain(customText);
    expect(args[args.indexOf('--resume') + 1]).toBe('previous-cli-id');
    onExit?.(0);
    expect(removeFile).toHaveBeenCalledWith(promptFile);
  });

  it.each([false, true])('turns off the guidance but keeps session naming unless MCP is locked down (%s)', async (lockdown) => {
    const { launcher, writes, createClaudeCliTerminal } = makeHarness({ hasEnterpriseMcpLockdown: () => lockdown });
    await launcher.launch({ ...baseInput, instructions: { enabled: false, customText: 'Saved text' } });
    const args = createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args;
    expect(args).not.toContain('--append-system-prompt-file');
    expect(writes.some(w => w.file.endsWith('.instructions.txt'))).toBe(false);
    const append = args.includes('--append-system-prompt') ? args[args.indexOf('--append-system-prompt') + 1] : undefined;
    if (lockdown) {
      expect(append).toBeUndefined();
    } else {
      expect(append).toContain('mcp__nimbalyst__update_session_meta');
      expect(append).not.toContain('AskUserQuestion');
    }
    expect(args.includes('--mcp-config')).toBe(!lockdown);
    expect(args.includes('--disallowedTools')).toBe(!lockdown);
    expect(args).toContain('--permission-mode');
  });

  it('passes the default instructions inline on Windows without writing a file', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const createClaudeCliTerminal = vi.fn<CreateClaudeCliTerminal>(async (..._args: CreateClaudeCliTerminalArgs): Promise<void> => {});
      const writeFile = vi.fn(async (_file: string, _data: string) => undefined);
      const launcher = new ClaudeCliSessionLauncher({
        getMcpServersConfig: vi.fn(async () => ({})),
        resolveClaudeExecutable: () => 'C:\\npm\\claude.cmd',
        getEnhancedPath: () => 'C:\\npm',
        terminalManager: { createClaudeCliTerminal },
        baseEnv: {},
        tempDir: '/tmp/claude-cli-test',
        mkdir: vi.fn(async () => undefined),
        writeFile,
        pathExists: () => false,
        homedir: () => 'C:\\Users\\me',
        hasEnterpriseMcpLockdown: () => false,
      });
      await launcher.launch(baseInput);
      const args = createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args;
      expect(args).not.toContain('--append-system-prompt-file');
      expect(writeFile.mock.calls.some(([file]) => String(file).endsWith('.instructions.txt'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('pre-allows the injected MCP servers by name (--allowedTools mcp__<server>) — NIM-806 BUG 2', async () => {
    // The MCP config map's keys ARE the trusted server names; the launcher derives
    // the allow-list from them so the CLI never double-prompts for our own widgets.
    const getMcpServersConfig = vi.fn(async (_opts: { sessionId: string; workspacePath: string }) => ({
      'nimbalyst-mcp': { type: 'sse', url: 'http://127.0.0.1:5123/mcp' },
      'nimbalyst-session-context': { type: 'sse', url: 'http://127.0.0.1:5124/mcp' },
    }));
    const createClaudeCliTerminal = vi.fn(async (..._args: CreateClaudeCliTerminalArgs): Promise<void> => {});
    const launcher = new ClaudeCliSessionLauncher({
      getMcpServersConfig,
      resolveClaudeExecutable: () => '/usr/local/bin/claude',
      getEnhancedPath: () => '/opt/bin:/usr/bin',
      terminalManager: { createClaudeCliTerminal },
      baseEnv: {},
      tempDir: '/tmp/claude-cli-test',
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
    });

    await launcher.launch(baseInput);

    const opts = createClaudeCliTerminal.mock.calls[0][1];
    const args = opts.spawnConfig.args;
    const i = args.indexOf('--allowedTools');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args.slice(i + 1, args.indexOf('--disallowedTools'))).toEqual([
      'mcp__nimbalyst-mcp',
      'mcp__nimbalyst-session-context',
    ]);
  });

  it('registers the PreToolUse permission hook (--settings + env) when a hook script + the core server are present — NIM-806 Phase 4', async () => {
    const getMcpServersConfig = vi.fn(async (_opts: { sessionId: string; workspacePath: string }) => ({
      'nimbalyst': {
        type: 'sse',
        url: 'http://127.0.0.1:5123/mcp/core?sessionId=sess-01HABC',
        headers: { Authorization: 'Bearer secret-token-xyz' },
      },
    }));
    const written = new Map<string, string>();
    const createClaudeCliTerminal = vi.fn(async (..._args: CreateClaudeCliTerminalArgs): Promise<void> => {});
    const launcher = new ClaudeCliSessionLauncher({
      getMcpServersConfig,
      resolveClaudeExecutable: () => '/usr/local/bin/claude',
      getEnhancedPath: () => '/opt/bin:/usr/bin',
      terminalManager: { createClaudeCliTerminal },
      baseEnv: {},
      tempDir: '/tmp/claude-cli-test',
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async (file: string, data: string) => {
        written.set(file, data);
      }),
      permissionHookScriptPath: '/app/resources/claudeCliPermissionHook.cjs',
      electronExecPath: '/app/electron',
    });
    await launcher.launch(baseInput);

    const cfg = createClaudeCliTerminal.mock.calls[0][1].spawnConfig;
    // --settings registers a PreToolUse hook running the script under Electron-as-Node.
    const i = cfg.args.indexOf('--settings');
    expect(i).toBeGreaterThanOrEqual(0);
    const settings = JSON.parse(written.get(cfg.args[i + 1]) ?? 'null');
    expect(settings.hooks.PreToolUse[0].hooks[0].type).toBe('command');
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain('/app/resources/claudeCliPermissionHook.cjs');
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain('ELECTRON_RUN_AS_NODE=1');
    // The endpoint URL + bearer are injected into the CLI env (lifted from the MCP config).
    expect(cfg.env.NIMBALYST_PERMISSION_URL).toBe('http://127.0.0.1:5123/permission');
    expect(cfg.env.NIMBALYST_PERMISSION_TOKEN).toBe('secret-token-xyz');
  });

  // #1905: on Windows `claude` is the npm shim `claude.cmd`, run through cmd.exe.
  // node-pty only quotes args with whitespace, so an inline settings JSON exposed
  // the `|` in the hook matcher to cmd.exe as a pipe and the launch exited 255.
  // The settings now go to a per-launch file and `--settings` gets its path.
  function makeSettingsFileHarness(opts: {
    createClaudeCliTerminal?: ReturnType<typeof vi.fn<CreateClaudeCliTerminal>>;
    failSettingsWrite?: boolean;
    resolveClaudeExecutable?: () => string;
  } = {}) {
    const files = new Map<string, string>();
    const removeFile = vi.fn(async (file: string) => {
      files.delete(file);
    });
    const createClaudeCliTerminal =
      opts.createClaudeCliTerminal ??
      vi.fn<CreateClaudeCliTerminal>(async (..._args: CreateClaudeCliTerminalArgs): Promise<void> => {});
    const launcher = new ClaudeCliSessionLauncher({
      getMcpServersConfig: async () => ({
        'nimbalyst': {
          type: 'sse',
          url: 'http://127.0.0.1:5123/mcp/core?sessionId=sess-01HABC',
          headers: { Authorization: 'Bearer secret-token-xyz' },
        },
      }),
      resolveClaudeExecutable:
        opts.resolveClaudeExecutable ?? (() => 'C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\claude.cmd'),
      getEnhancedPath: () => 'C:\\Windows',
      terminalManager: { createClaudeCliTerminal },
      baseEnv: {},
      tempDir: 'C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\nimbalyst-claude-cli',
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async (file: string, data: string) => {
        if (opts.failSettingsWrite && file.endsWith('.settings.json')) throw new Error('EACCES');
        files.set(file, data);
      }),
      removeFile,
      permissionHookScriptPath: '/app/resources/claudeCliPermissionHook.cjs',
      electronExecPath: '/app/electron',
      getPermissionMode: () => 'ask',
    });
    return { launcher, files, removeFile, createClaudeCliTerminal };
  }

  it('passes the permission hook settings as a file path, never inline JSON (#1905)', async () => {
    const { launcher, files, createClaudeCliTerminal } = makeSettingsFileHarness();
    await launcher.launch(baseInput);
    const cfg = createClaudeCliTerminal.mock.calls[0][1].spawnConfig;

    const i = cfg.args.indexOf('--settings');
    expect(i).toBeGreaterThanOrEqual(0);
    const settingsPath = cfg.args[i + 1];
    expect(settingsPath.startsWith('C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\nimbalyst-claude-cli')).toBe(true);
    expect(settingsPath.endsWith('.settings.json')).toBe(true);
    // No arg may carry the matcher's pipe (or any JSON) to cmd.exe.
    for (const arg of cfg.args) {
      expect(arg).not.toContain('|');
      expect(arg.trimStart().startsWith('{')).toBe(false);
    }

    const settings = JSON.parse(files.get(settingsPath) ?? 'null');
    expect(settings.hooks.PreToolUse[0].matcher).toBe('Bash|Edit|Write|MultiEdit|NotebookEdit|WebFetch');
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(
      'ELECTRON_RUN_AS_NODE=1 "/app/electron" "/app/resources/claudeCliPermissionHook.cjs"',
    );
  });

  it('deletes the settings file when the CLI exits (#1905)', async () => {
    const { launcher, files, removeFile, createClaudeCliTerminal } = makeSettingsFileHarness();
    const onExit = vi.fn();
    await launcher.launch({ ...baseInput, onExit });
    const opts = createClaudeCliTerminal.mock.calls[0][1];
    const settingsPath = opts.spawnConfig.args[opts.spawnConfig.args.indexOf('--settings') + 1];
    expect(files.has(settingsPath)).toBe(true);

    opts.onExit?.(0);
    await vi.waitFor(() => expect(removeFile).toHaveBeenCalledWith(settingsPath));
    expect(files.has(settingsPath)).toBe(false);
    expect(onExit).toHaveBeenCalledWith(0);
  });

  it('deletes both per-launch files if the terminal spawn throws', async () => {
    const createClaudeCliTerminal = vi.fn<CreateClaudeCliTerminal>(async () => {
      throw new Error('spawn failed');
    });
    const { launcher, files, removeFile } = makeSettingsFileHarness({ createClaudeCliTerminal });
    await expect(launcher.launch({ ...baseInput, instructions: { enabled: true, customText: 'Custom' } }))
      .rejects.toThrow(/spawn failed/);
    expect(removeFile).toHaveBeenCalledTimes(2);
    expect([...files.keys()].some(f => f.endsWith('.settings.json') || f.endsWith('.instructions.txt'))).toBe(false);
  });

  it('deletes the settings file if launch preparation throws after it was written (#1905)', async () => {
    const { launcher, files, removeFile } = makeSettingsFileHarness({
      resolveClaudeExecutable: () => {
        throw new Error('resolve failed');
      },
    });
    await expect(launcher.launch(baseInput)).rejects.toThrow(/resolve failed/);
    expect(removeFile).toHaveBeenCalledTimes(1);
    expect([...files.keys()].some((f) => f.endsWith('.settings.json'))).toBe(false);
  });

  // An Ask workspace that loses the hook must still prompt: without an explicit
  // mode the CLI would inherit the user's own defaultMode (auto, acceptEdits,
  // bypassPermissions) and run tools with no prompt at all.
  it('forces the CLI prompting mode when the settings file cannot be written', async () => {
    const { launcher, createClaudeCliTerminal } = makeSettingsFileHarness({ failSettingsWrite: true });
    await launcher.launch(baseInput);
    const { args } = createClaudeCliTerminal.mock.calls[0][1].spawnConfig;
    expect(args).not.toContain('--settings');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
  });

  it('sweeps stale settings and instruction files while retaining recent launch files', async () => {
    const now = Date.parse('2026-11-03T12:00:00Z');
    const dir = '/tmp/claude-cli-sweep';
    const mtimes: Record<string, number> = {
      'old.abcd1234.settings.json': now - 2 * 86_400_000,
      'fresh.abcd1234.settings.json': now - 60_000,
      'old.abcd1234.instructions.txt': now - 2 * 86_400_000,
      'fresh.abcd1234.instructions.txt': now - 60_000,
      'old.mcp.json': now - 5 * 86_400_000,
    };
    const removeFile = vi.fn(async (_file: string) => undefined);
    const launcher = new ClaudeCliSessionLauncher({
      getMcpServersConfig: async () => ({}),
      resolveClaudeExecutable: () => 'claude',
      getEnhancedPath: () => '',
      terminalManager: { createClaudeCliTerminal: vi.fn(async () => undefined) },
      tempDir: dir,
      readDir: async () => Object.keys(mtimes),
      statFile: async (file: string) => ({ mtimeMs: mtimes[file.slice(dir.length + 1)] }),
      removeFile,
      now: () => now,
    });
    await launcher.sweepStaleSettingsFiles();
    expect(removeFile.mock.calls.map(([f]) => f)).toEqual([
      `${dir}/old.abcd1234.settings.json`, `${dir}/old.abcd1234.instructions.txt`,
    ]);
  });

  it('omits the permission hook when no hook script path is provided (keeps native gate)', async () => {
    const { launcher, createClaudeCliTerminal } = makeHarness();
    await launcher.launch(baseInput);
    const cfg = createClaudeCliTerminal.mock.calls[0][1].spawnConfig;
    expect(cfg.args).not.toContain('--settings');
    expect(cfg.env.NIMBALYST_PERMISSION_URL).toBeUndefined();
  });

  // NIM-806 Phase 4: an "allow-all"/"bypass-all" workspace skips the gate entirely
  // — spawn the genuine CLI with --dangerously-skip-permissions and DROP the
  // PreToolUse hook (the hook would otherwise still prompt for Bash/Edit/Write).
  function makeHookHarness(getPermissionMode?: (workspacePath: string) => 'ask' | 'allow-all' | 'bypass-all' | null) {
    const getMcpServersConfig = vi.fn(async (_opts: { sessionId: string; workspacePath: string }) => ({
      'nimbalyst': {
        type: 'sse',
        url: 'http://127.0.0.1:5123/mcp/core?sessionId=sess-01HABC',
        headers: { Authorization: 'Bearer secret-token-xyz' },
      },
    }));
    const createClaudeCliTerminal = vi.fn(async (..._args: CreateClaudeCliTerminalArgs): Promise<void> => {});
    const launcher = new ClaudeCliSessionLauncher({
      getMcpServersConfig,
      resolveClaudeExecutable: () => '/usr/local/bin/claude',
      getEnhancedPath: () => '/opt/bin:/usr/bin',
      terminalManager: { createClaudeCliTerminal },
      baseEnv: {},
      tempDir: '/tmp/claude-cli-test',
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
      permissionHookScriptPath: '/app/resources/claudeCliPermissionHook.cjs',
      electronExecPath: '/app/electron',
      getPermissionMode,
    });
    return { launcher, createClaudeCliTerminal };
  }

  it.each(['allow-all', 'bypass-all'] as const)(
    'skips the gate (--dangerously-skip-permissions, no hook) when the workspace is %s',
    async (mode) => {
      const { launcher, createClaudeCliTerminal } = makeHookHarness(() => mode);
      await launcher.launch(baseInput);
      const cfg = createClaudeCliTerminal.mock.calls[0][1].spawnConfig;
      expect(cfg.args).toContain('--dangerously-skip-permissions');
      // The hook must NOT also be registered (it would prompt on top of the skip).
      expect(cfg.args).not.toContain('--settings');
      expect(cfg.env.NIMBALYST_PERMISSION_URL).toBeUndefined();
    }
  );

  it('keeps the PreToolUse hook and does NOT skip permissions when the workspace is ask', async () => {
    const { launcher, createClaudeCliTerminal } = makeHookHarness(() => 'ask');
    await launcher.launch(baseInput);
    const cfg = createClaudeCliTerminal.mock.calls[0][1].spawnConfig;
    expect(cfg.args).not.toContain('--dangerously-skip-permissions');
    expect(cfg.args).toContain('--settings');
  });

  it('keeps the gate when no permission mode is resolvable (untrusted default)', async () => {
    const { launcher, createClaudeCliTerminal } = makeHookHarness(() => null);
    await launcher.launch(baseInput);
    const cfg = createClaudeCliTerminal.mock.calls[0][1].spawnConfig;
    expect(cfg.args).not.toContain('--dangerously-skip-permissions');
    expect(cfg.args).toContain('--settings');
  });

  // NIM-845: extension Claude-plugins (namespaced slash commands) load via
  // `--plugin-dir <dir>`. The launcher resolves the dirs from the injected loader
  // and passes them through — but ONLY when the resolved CLI supports the flag
  // (cliSupportsPluginDir). On an old CLI the flag would be rejected as unknown
  // and crash the launch, so they're omitted (silent skip, namespaced commands
  // simply won't resolve, as before the fix).
  function makePluginHarness(opts: {
    loadPluginDirs?: ClaudeCliSessionLauncherDeps['loadPluginDirs'];
    cliSupportsPluginDir?: ClaudeCliSessionLauncherDeps['cliSupportsPluginDir'];
  }) {
    const createClaudeCliTerminal = vi.fn(async (..._args: CreateClaudeCliTerminalArgs): Promise<void> => {});
    const launcher = new ClaudeCliSessionLauncher({
      getMcpServersConfig: vi.fn(async (_opts: { sessionId: string; workspacePath: string }) => ({
        'nimbalyst': { type: 'sse', url: 'http://127.0.0.1:5123/mcp/core' },
      })),
      resolveClaudeExecutable: () => '/usr/local/bin/claude',
      getEnhancedPath: () => '/opt/bin:/usr/bin',
      terminalManager: { createClaudeCliTerminal },
      baseEnv: {},
      tempDir: '/tmp/claude-cli-test',
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
      loadPluginDirs: opts.loadPluginDirs,
      cliSupportsPluginDir: opts.cliSupportsPluginDir,
    });
    return { launcher, createClaudeCliTerminal };
  }

  it('passes loader-returned plugin dirs as --plugin-dir when the CLI supports the flag', async () => {
    const loadPluginDirs = vi.fn(async () => ['/ext/a/plugin', '/ext/b/plugin']);
    const cliSupportsPluginDir = vi.fn(() => true);
    const { launcher, createClaudeCliTerminal } = makePluginHarness({ loadPluginDirs, cliSupportsPluginDir });
    await launcher.launch(baseInput);

    expect(loadPluginDirs).toHaveBeenCalledWith('/work');
    expect(cliSupportsPluginDir).toHaveBeenCalledWith('/usr/local/bin/claude');
    const args = createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args;
    const i = args.indexOf('--plugin-dir');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('/ext/a/plugin');
    expect(args.filter((a) => a === '--plugin-dir')).toHaveLength(2);
  });

  it('omits --plugin-dir (and does NOT load dirs) when the resolved CLI lacks support', async () => {
    const loadPluginDirs = vi.fn(async () => ['/ext/a/plugin']);
    const cliSupportsPluginDir = vi.fn(() => false);
    const { launcher, createClaudeCliTerminal } = makePluginHarness({ loadPluginDirs, cliSupportsPluginDir });
    await launcher.launch(baseInput);

    expect(cliSupportsPluginDir).toHaveBeenCalledWith('/usr/local/bin/claude');
    // No point loading dirs we can't pass — the loader must not run.
    expect(loadPluginDirs).not.toHaveBeenCalled();
    expect(createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args).not.toContain('--plugin-dir');
  });

  it('still launches when the plugin-dir loader throws (best-effort; namespaced commands just stay unresolved)', async () => {
    const loadPluginDirs = vi.fn(async () => {
      throw new Error('plugin scan boom');
    });
    const { launcher, createClaudeCliTerminal } = makePluginHarness({
      loadPluginDirs,
      cliSupportsPluginDir: () => true,
    });
    await launcher.launch(baseInput);
    expect(createClaudeCliTerminal).toHaveBeenCalledTimes(1);
    expect(createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args).not.toContain('--plugin-dir');
  });

  it('omits --plugin-dir when no loader is wired (default deps)', async () => {
    const { launcher, createClaudeCliTerminal } = makeHarness();
    await launcher.launch(baseInput);
    expect(createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args).not.toContain('--plugin-dir');
  });

  it('never lets ANTHROPIC_API_KEY cross into the CLI env (CLAUDE.md implicit-key rule)', async () => {
    const { launcher, createClaudeCliTerminal } = makeHarness();
    await launcher.launch(baseInput);

    const opts = createClaudeCliTerminal.mock.calls[0][1];
    expect(opts.spawnConfig.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(opts.spawnConfig.env.HOME).toBe('/Users/me');
    expect(opts.spawnConfig.env.PATH).toBe('/opt/bin:/usr/bin');
  });

  it('never runs headless (-p / --print)', async () => {
    const { launcher, createClaudeCliTerminal } = makeHarness();
    await launcher.launch(baseInput);
    const opts = createClaudeCliTerminal.mock.calls[0][1];
    expect(opts.spawnConfig.args).not.toContain('-p');
    expect(opts.spawnConfig.args).not.toContain('--print');
  });

  it('requires a sessionId and workspacePath', async () => {
    const { launcher } = makeHarness();
    await expect(launcher.launch({ ...baseInput, sessionId: '' })).rejects.toThrow(/sessionId is required/);
    await expect(launcher.launch({ ...baseInput, workspacePath: '' })).rejects.toThrow(/workspacePath is required/);
  });

  it('starts proxy observation, injects ANTHROPIC_BASE_URL, and wires teardown on exit', async () => {
    const stop = vi.fn();
    const startObservation = vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:51234', stop }));
    const { launcher, createClaudeCliTerminal } = makeHarness({ startObservation });

    await launcher.launch(baseInput);

    expect(startObservation).toHaveBeenCalledWith({ sessionId: 'sess-01HABC', workspacePath: '/work' });
    const opts = createClaudeCliTerminal.mock.calls[0][1];
    expect(opts.spawnConfig.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:51234');
    // Teardown wired but not yet fired (PTY still alive).
    expect(typeof opts.onExit).toBe('function');
    expect(stop).not.toHaveBeenCalled();
    opts.onExit?.(0);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('forwards the observation env so the proxy is declared first-party', async () => {
    // The proxy owns the "are we a faithful passthrough to Anthropic?" answer
    // (it knows the configured upstream); the launcher only merges what it
    // returns alongside ANTHROPIC_BASE_URL.
    const startObservation = vi.fn(async () => ({
      baseUrl: 'http://127.0.0.1:51234',
      env: { _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1' },
      stop: vi.fn(),
    }));
    const { launcher, createClaudeCliTerminal } = makeHarness({ startObservation });

    await launcher.launch(baseInput);

    const opts = createClaudeCliTerminal.mock.calls[0][1];
    expect(opts.spawnConfig.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:51234');
    expect(opts.spawnConfig.env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBe('1');
  });

  it('omits the first-party declaration when the proxy does not supply one', async () => {
    // Custom upstream configured → the observation layer returns no env, and the
    // CLI must keep treating the base URL as a gateway.
    const startObservation = vi.fn(async () => ({
      baseUrl: 'http://127.0.0.1:51234',
      env: {},
      stop: vi.fn(),
    }));
    const { launcher, createClaudeCliTerminal } = makeHarness({ startObservation });

    await launcher.launch(baseInput);

    const opts = createClaudeCliTerminal.mock.calls[0][1];
    expect(opts.spawnConfig.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:51234');
    expect(opts.spawnConfig.env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBeUndefined();
  });

  it('composes proxy teardown with the caller onExit callback', async () => {
    const stop = vi.fn();
    const onExit = vi.fn();
    const startObservation = vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:51234', stop }));
    const { launcher, createClaudeCliTerminal } = makeHarness({ startObservation });

    await launcher.launch({ ...baseInput, onExit });

    const opts = createClaudeCliTerminal.mock.calls[0][1];
    opts.onExit?.(7);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(7);
  });

  it('launches without a base URL when observation is disabled (returns null)', async () => {
    const startObservation = vi.fn(async () => null);
    const { launcher, createClaudeCliTerminal } = makeHarness({ startObservation });
    await launcher.launch(baseInput);
    const opts = createClaudeCliTerminal.mock.calls[0][1];
    expect(opts.spawnConfig.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(opts.onExit).toBeUndefined();
  });

  it('still launches the CLI if startObservation throws (observation is best-effort)', async () => {
    const startObservation = vi.fn(async () => {
      throw new Error('proxy boom');
    });
    const { launcher, createClaudeCliTerminal } = makeHarness({ startObservation });
    await launcher.launch(baseInput);
    expect(createClaudeCliTerminal).toHaveBeenCalledTimes(1);
    const opts = createClaudeCliTerminal.mock.calls[0][1];
    expect(opts.spawnConfig.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  // NIM-806 BUG 3: `--session-id <uuid>` is rejected once the CLI's jsonl for
  // that id exists ("Session ID … is already in use" → exit 1). On a relaunch we
  // must switch to `--resume <uuid>`; on a first launch we keep `--session-id`.
  const uuidInput = {
    sessionId: 'c261169b-d681-43e7-9c59-de4035b65cef',
    workspacePath: '/work',
    model: 'opus',
  };

  it('spawns FRESH with --session-id when the CLI jsonl does not exist', async () => {
    const { launcher, createClaudeCliTerminal } = makeHarness({ pathExists: () => false });
    await launcher.launch(uuidInput);
    const args = createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args;
    expect(args).toContain('--session-id');
    expect(args[args.indexOf('--session-id') + 1]).toBe(uuidInput.sessionId);
    expect(args).not.toContain('--resume');
  });

  it('RESUMES with --resume (not --session-id) when the CLI jsonl already exists', async () => {
    // The probed path is the deterministic ~/.claude/projects/<enc-cwd>/<id>.jsonl.
    const expectedJsonl =
      '/Users/me/.claude/projects/-work/c261169b-d681-43e7-9c59-de4035b65cef.jsonl';
    const pathExists = vi.fn((p: string) => p === expectedJsonl);
    const { launcher, createClaudeCliTerminal } = makeHarness({ pathExists });
    await launcher.launch(uuidInput);

    expect(pathExists).toHaveBeenCalledWith(expectedJsonl);
    const args = createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args;
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe(uuidInput.sessionId);
    expect(args).not.toContain('--session-id');
  });

  it('honors an explicit resumeSessionId without probing the filesystem', async () => {
    const pathExists = vi.fn(() => false);
    const { launcher, createClaudeCliTerminal } = makeHarness({ pathExists });
    await launcher.launch({ ...uuidInput, resumeSessionId: 'prior-cli-id' });

    expect(pathExists).not.toHaveBeenCalled();
    const args = createClaudeCliTerminal.mock.calls[0][1].spawnConfig.args;
    expect(args[args.indexOf('--resume') + 1]).toBe('prior-cli-id');
    expect(args).not.toContain('--session-id');
  });

  it('stops the proxy if the terminal spawn throws (no leak)', async () => {
    const stop = vi.fn();
    const startObservation = vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:51234', stop }));
    const createClaudeCliTerminal = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const { launcher } = makeHarness({ startObservation, createClaudeCliTerminal });
    await expect(launcher.launch(baseInput)).rejects.toThrow(/spawn failed/);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
