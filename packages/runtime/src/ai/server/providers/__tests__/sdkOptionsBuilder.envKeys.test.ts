// @vitest-environment node
/**
 * Env-key hardening tests for sdkOptionsBuilder.
 *
 * Regression coverage for the $100 shell-env-key incident — see CLAUDE.md
 * "Never Use Environment Variables as Implicit API Key Sources".
 *
 * As of claude-agent-sdk 0.2.111, `options.env` overlays `process.env`
 * instead of replacing it, so defense-in-depth requires both:
 *   1. Stripping the keys from process.env at main-process bootstrap, AND
 *   2. Stripping those keys from every shell/settings overlay we compose.
 *
 * These tests cover step 2. Login-based Claude Agent sessions must leave the
 * keys absent entirely; setting ANTHROPIC_API_KEY='' shadows OAuth login in
 * the native binary and breaks prompt execution.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../host/hostEnvironment', () => ({
  getHostEnvironment: () => ({ isPackaged: () => true }),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
  },
}));

vi.mock('../claudeCode/cliPathResolver', () => ({
  resolveClaudeAgentCliPath: async () => '/fake/claude',
}));

vi.mock('../../../../electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: () => ({}),
  resolveNativeBinaryPath: () => undefined,
}));

import { buildSdkOptions } from '../claudeCode/sdkOptionsBuilder';

function makeDeps(overrides: Partial<Parameters<typeof buildSdkOptions>[0]> = {}) {
  return {
    resolveModelVariant: () => 'opus',
    getMcpServersSnapshot: async () => ({}),
    createCanUseToolHandler: () => () => true,
    toolHooksService: {
      createPreToolUseHook: () => () => ({}),
      createPostToolUseHook: () => () => ({}),
      createPermissionDeniedHook: () => () => ({}),
    },
    teammateManager: {
      resolveTeamContext: async () => undefined,
      packagedBuildOptions: undefined as any,
    },
    sessions: { getSessionId: () => null },
    config: {},
    abortController: new AbortController(),
    ...overrides,
  } as Parameters<typeof buildSdkOptions>[0];
}

function makeParams(overrides: Partial<Parameters<typeof buildSdkOptions>[1]> = {}) {
  return {
    message: 'hello',
    workspacePath: '/tmp/workspace',
    settingsEnv: {},
    shellEnv: {},
    systemPrompt: '',
    currentMode: undefined,
    imageContentBlocks: [],
    documentContentBlocks: [],
    ...overrides,
  } as Parameters<typeof buildSdkOptions>[1];
}

describe('buildSdkOptions env-key hardening', () => {
  let originalAnthropic: string | undefined;
  let originalOpenAI: string | undefined;
  let originalEntrypoint: string | undefined;
  let originalToolSearch: string | undefined;
  let originalDisableAutoupdater: string | undefined;
  let originalDisableUpdates: string | undefined;
  let originalDisableGitInstructions: string | undefined;

  beforeEach(() => {
    originalDisableGitInstructions = process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS;
    originalAnthropic = process.env.ANTHROPIC_API_KEY;
    originalOpenAI = process.env.OPENAI_API_KEY;
    originalEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
    originalToolSearch = process.env.ENABLE_TOOL_SEARCH;
    originalDisableAutoupdater = process.env.DISABLE_AUTOUPDATER;
    originalDisableUpdates = process.env.DISABLE_UPDATES;
  });

  afterEach(() => {
    if (originalAnthropic === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalAnthropic;
    }
    if (originalOpenAI === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalOpenAI;
    }
    if (originalEntrypoint === undefined) {
      delete process.env.CLAUDE_CODE_ENTRYPOINT;
    } else {
      process.env.CLAUDE_CODE_ENTRYPOINT = originalEntrypoint;
    }
    if (originalToolSearch === undefined) {
      delete process.env.ENABLE_TOOL_SEARCH;
    } else {
      process.env.ENABLE_TOOL_SEARCH = originalToolSearch;
    }
    if (originalDisableAutoupdater === undefined) {
      delete process.env.DISABLE_AUTOUPDATER;
    } else {
      process.env.DISABLE_AUTOUPDATER = originalDisableAutoupdater;
    }
    if (originalDisableUpdates === undefined) {
      delete process.env.DISABLE_UPDATES;
    } else {
      process.env.DISABLE_UPDATES = originalDisableUpdates;
    }
    if (originalDisableGitInstructions === undefined) {
      delete process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS;
    } else {
      process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = originalDisableGitInstructions;
    }
  });

  it('registers the PreToolUse hook with a timeout long enough for a human to answer a dialog', async () => {
    const { options } = await buildSdkOptions(makeDeps(), makeParams());

    // The plan/question dialogs run inside this hook; the CLI default of 600s
    // kills the hook while the user is away.
    expect(options.hooks!.PreToolUse![0].timeout).toBeGreaterThanOrEqual(86400);
  });

  it('removes ANTHROPIC_API_KEY when no configured key is provided', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-leaked-from-shell';
    process.env.OPENAI_API_KEY = 'sk-leaked-from-shell';

    const { options } = await buildSdkOptions(
      makeDeps({ config: {} }),
      makeParams({ shellEnv: { ANTHROPIC_API_KEY: 'sk-ant-leaked-shellenv' } })
    );

    expect(options.env!.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env!.OPENAI_API_KEY).toBeUndefined();
  });

  it('ignores ANTHROPIC_API_KEY that settingsEnv might carry', async () => {
    const { options } = await buildSdkOptions(
      makeDeps({ config: {} }),
      makeParams({
        settingsEnv: {
          ANTHROPIC_API_KEY: 'sk-ant-sneaked-via-settings',
          SOME_OTHER_FLAG: '1',
        },
      })
    );

    expect(options.env!.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env!.SOME_OTHER_FLAG).toBe('1');
  });

  it('uses the configured API key from provider config when present', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-leaked-from-shell';

    const { options } = await buildSdkOptions(
      makeDeps({ config: { apiKey: 'sk-ant-user-configured' } }),
      makeParams()
    );

    expect(options.env!.ANTHROPIC_API_KEY).toBe('sk-ant-user-configured');
  });

  it('sets the base env flags buildSdkOptions applies to every spawn', async () => {
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
    delete process.env.ENABLE_TOOL_SEARCH;

    const { options } = await buildSdkOptions(makeDeps(), makeParams());

    // Flags buildSdkOptions always composes onto the spawned session env.
    // 'true' = unconditional tool-search deferral: every MCP server except the
    // alwaysLoad core defers regardless of the model's context window. The old
    // 'auto:2' default meant a 20K-token eager floor on 1M-context models.
    expect(options.env!.ENABLE_TOOL_SEARCH).toBe('true');
    expect(options.env!.CLAUDE_CODE_ENTRYPOINT).toBe('cli');
  });

  it('forwards an explicit high effort selection instead of using the CLI default', async () => {
    const { options } = await buildSdkOptions(
      makeDeps({ config: { effortLevel: 'high' } }),
      makeParams()
    );

    expect(options.env!.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
  });

  it.each(['claude-opus-5', 'claude-sonnet-5'])('disables SDK extended thinking for %s', async (model) => {
    const { options } = await buildSdkOptions(
      makeDeps({ resolveModelVariant: () => model, config: { thinkingMode: 'disabled' } }),
      makeParams()
    );

    expect(options.thinking).toEqual({ type: 'disabled' });
  });

  it.each(['opus', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'sonnet', 'claude-sonnet-5-5', 'claude-sonnet-5-5[1m]'])('ignores persisted thinking Off for %s while preserving effort', async (model) => {
    const { options } = await buildSdkOptions(
      makeDeps({ resolveModelVariant: () => model, config: { thinkingMode: 'disabled', effortLevel: 'high' } }),
      makeParams(),
    );
    expect(options.thinking).toBeUndefined();
    expect(options.env!.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
  });

  it('omits the SDK thinking option when extended thinking is enabled', async () => {
    const { options } = await buildSdkOptions(
      makeDeps({ config: { thinkingMode: 'enabled' } }),
      makeParams()
    );

    expect(options.thinking).toBeUndefined();
  });

  it('omits the SDK thinking option for unsupported Claude Agent models', async () => {
    const { options } = await buildSdkOptions(
      makeDeps({
        resolveModelVariant: () => 'claude-fable-4-6-20260615',
        config: { thinkingMode: 'disabled' },
      }),
      makeParams()
    );

    expect(options.thinking).toBeUndefined();
  });

  it('disables the CLI self-updater by default on every spawn (NIM-1573)', async () => {
    // The bundled native CLI is version-pinned to the SDK JS we ship. Its
    // built-in AutoUpdater does a non-atomic in-place `rename claude.exe ->
    // claude.exe.old.<ts>` + re-download on version drift; an interrupted
    // update leaves an orphan and no binary, permanently breaking Claude Code.
    // Pin the updater off so nothing mutates the in-place binary.
    delete process.env.DISABLE_AUTOUPDATER;
    delete process.env.DISABLE_UPDATES;

    const { options } = await buildSdkOptions(makeDeps(), makeParams());

    expect(options.env!.DISABLE_AUTOUPDATER).toBe('1');
    expect(options.env!.DISABLE_UPDATES).toBe('1');
  });

  it.each(['process', 'shellEnv', 'settingsEnv'] as const)('#1476: prevents updater overrides from %s', async (source) => {
    const overrides = { DISABLE_AUTOUPDATER: '0', DISABLE_UPDATES: '0' };
    if (source === 'process') Object.assign(process.env, overrides);
    const deps = makeDeps();
    const { options } = await buildSdkOptions(deps, makeParams(source === 'process' ? {} : { [source]: overrides }));
    expect(options.env).toMatchObject({ DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1' });
    expect(deps.teammateManager.packagedBuildOptions.env).toMatchObject({ DISABLE_AUTOUPDATER: '1', DISABLE_UPDATES: '1' });
  });

  it('disables the CLI git-status snapshot by default on every spawn (#1177)', async () => {
    // Every resumed turn spawns a fresh CLI process, and each one rebuilds the
    // "git status at the start of the conversation" block from the LIVE working
    // tree. An agentic session edits files, so that block differs on most turns
    // and invalidates the whole message prefix behind it: measured 62.8% full
    // rewrite on resume turns vs 0.4% in-process. Nimbalyst supplies its own
    // frozen snapshot instead (see buildClaudeCodeSystemPrompt gitContext).
    delete process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS;

    const { options } = await buildSdkOptions(makeDeps(), makeParams());

    expect(options.env!.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS).toBe('1');
  });

  it.each(['settingsEnv', 'shellEnv'] as const)(
    'lets a user-configured CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS in %s override the default (#1177)',
    async (source) => {
      delete process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS;

      const { options } = await buildSdkOptions(
        makeDeps(),
        makeParams({ [source]: { CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '0' } })
      );

      expect(options.env!.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS).toBe('0');
    }
  );

  it('lets a user-configured CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS in process env override the default (#1177)', async () => {
    process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '0';

    const { options } = await buildSdkOptions(makeDeps(), makeParams());

    expect(options.env!.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS).toBe('0');
  });

  it('lets a user-configured ENABLE_TOOL_SEARCH override the default', async () => {
    // NIM-1475: the hardcoded default used to be spread after settingsEnv,
    // silently clobbering the ENABLE_TOOL_SEARCH=false remediation our own
    // Bedrock error guidance tells users to apply.
    delete process.env.ENABLE_TOOL_SEARCH;

    const { options } = await buildSdkOptions(
      makeDeps(),
      makeParams({ settingsEnv: { ENABLE_TOOL_SEARCH: 'false' } })
    );

    expect(options.env!.ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('pre-allows Nimbalyst session-read tools so forked skills that cannot prompt still get them', async () => {
    // A forked command (e.g. /review) cannot show a permission prompt, so the
    // CLI denies any "ask" tool without calling canUseTool. Our auto-allow list
    // must therefore also be CLI allow rules.
    const { options } = await buildSdkOptions(makeDeps(), makeParams());

    expect(options.allowedTools).toEqual(expect.arrayContaining([
      'TaskCreate',
      'mcp__nimbalyst-host__get_session_summary',
      'mcp__nimbalyst-host__get_session_result',
    ]));
  });
});

describe('buildSdkOptions resume for forks (#2117)', () => {
  const sessions = (ids: Record<string, string>) => ({ getSessionId: (id: string) => ids[id] ?? null });

  it('resumes the provider session a fork from a message stored at click time, with no fork flag to drift', async () => {
    const { options } = await buildSdkOptions(
      makeDeps({ sessions: sessions({ fork: 'forked-at-click', parent: 'parent-now' }) }),
      makeParams({
        sessionId: 'fork',
        documentContext: { branchedFromSessionId: 'parent', branchedFromProviderSessionId: 'parent-now', branchPointMessageId: 41 },
      }),
    );
    expect(options.resume).toBe('forked-at-click');
    expect(options.forkSession).toBeUndefined();
  });

  it('starts a fork from the first message fresh instead of resuming the parent from its end', async () => {
    const { options } = await buildSdkOptions(
      makeDeps({ sessions: sessions({ parent: 'parent-now' }) }),
      makeParams({
        sessionId: 'fork',
        documentContext: { branchedFromSessionId: 'parent', branchedFromProviderSessionId: 'parent-now', branchPointMessageId: 7 },
      }),
    );
    expect(options.resume).toBeUndefined();
    expect(options.forkSession).toBeUndefined();
  });

  it('keeps Branch conversation forking the parent at the first send', async () => {
    const { options } = await buildSdkOptions(
      makeDeps({ sessions: sessions({ parent: 'parent-now' }) }),
      makeParams({
        sessionId: 'branch',
        documentContext: { branchedFromSessionId: 'parent', branchedFromProviderSessionId: 'parent-now' },
      }),
    );
    expect(options.resume).toBe('parent-now');
    expect(options.forkSession).toBe(true);
  });
});
