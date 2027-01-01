// @vitest-environment node
/**
 * Agent readiness rules that a reader of the UI cannot see: when probes are
 * allowed to run, what counts as signed in, and that a failed or slow probe
 * is 'unknown' rather than signed out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentReadinessService,
  parseClaudeAuthStatus,
  parseCodexAuthFile,
  resolveCodexHome,
  type AgentReadinessDeps,
  type ClaudeAuthStatusRun,
} from '../agentReadiness';
import { __resetHeadlessAgentAvailabilityForTests } from '../headlessAgentAvailability';

vi.mock('fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('fs')>(), existsSync: vi.fn(() => false),
}));

afterEach(() => {
  __resetHeadlessAgentAvailabilityForTests();
});

const SIGNED_OUT_JSON = JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' });

function makeDeps(overrides: Partial<AgentReadinessDeps> = {}): AgentReadinessDeps & {
  events: Array<{ name: string; props: Record<string, unknown> }>;
  broadcasts: unknown[];
  openWindow: () => void;
  timers: Array<() => void>;
} {
  let openWindow!: () => void;
  const windowShown = new Promise<void>((resolve) => { openWindow = resolve; });
  const events: Array<{ name: string; props: Record<string, unknown> }> = [];
  const broadcasts: unknown[] = [];
  const timers: Array<() => void> = [];
  let reported = false;
  return {
    platform: 'darwin',
    home: () => '/Users/u',
    processEnv: () => ({ PATH: '/usr/bin' }),
    getEnhancedPath: () => '/usr/bin',
    getShellEnv: () => null,
    buildClaudeEnv: async () => ({ PATH: '/usr/bin' }),
    getProviderSettings: () => ({}),
    hasClaudeApiKey: () => false,
    resolveClaudeBinary: () => '/bundled/claude',
    resolveCodexBinary: () => '/bundled/codex',
    getInstallState: () => undefined,
    runClaudeAuthStatus: vi.fn(async (): Promise<ClaudeAuthStatusRun> => ({ stdout: SIGNED_OUT_JSON, exitCode: 1, timedOut: false })),
    readFile: () => null,
    exists: () => false,
    refreshHeadless: vi.fn(async () => {}),
    whenFirstWindowShown: () => windowShown,
    broadcast: (_channel, payload) => { broadcasts.push(payload); },
    sendEvent: (name, props) => { events.push({ name, props }); },
    hasReportedReadiness: () => reported,
    markReadinessReported: () => { reported = true; },
    now: () => 1_000_000,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    log: () => {},
    events,
    broadcasts,
    openWindow,
    timers,
    ...overrides,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function claudeOf(service: AgentReadinessService) {
  return service.getSnapshot().agents.find((agent) => agent.id === 'claude-code')!;
}

describe('parseClaudeAuthStatus', () => {
  it('reads stdout whatever the exit code: signed out is a real answer', () => {
    expect(parseClaudeAuthStatus(SIGNED_OUT_JSON).signedIn).toBe(false);
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: true, apiProvider: 'firstParty' })).signedIn).toBe(true);
  });

  it('counts a cloud provider (Bedrock, Vertex, Foundry) as ready without a Claude login', () => {
    expect(parseClaudeAuthStatus(JSON.stringify({ loggedIn: false, apiProvider: 'bedrock' }))).toMatchObject({ signedIn: true, apiProvider: 'bedrock' });
  });

  it('is unknown, never signed out, for output it does not understand', () => {
    expect(parseClaudeAuthStatus('').signedIn).toBe('unknown');
    expect(parseClaudeAuthStatus('error: unknown command auth').signedIn).toBe('unknown');
    expect(parseClaudeAuthStatus('{"apiProvider":"firstParty"}').signedIn).toBe('unknown');
  });
});

describe('parseCodexAuthFile', () => {
  it('needs real credential fields, not just a file', () => {
    expect(parseCodexAuthFile(null)).toBe(false);
    expect(parseCodexAuthFile('{"OPENAI_API_KEY":null,"tokens":null}')).toBe(false);
    expect(parseCodexAuthFile('{"OPENAI_API_KEY":"sk-x"}')).toBe(true);
    expect(parseCodexAuthFile('{"tokens":{"access_token":"a","refresh_token":"r"}}')).toBe(true);
  });

  it('treats an empty or unreadable file as unknown', () => {
    expect(parseCodexAuthFile('')).toBe('unknown');
    expect(parseCodexAuthFile('{not json')).toBe('unknown');
  });

  it('honours CODEX_HOME from the process or the login shell', () => {
    expect(resolveCodexHome({ CODEX_HOME: '/custom' }, null, '/Users/u')).toBe('/custom');
    expect(resolveCodexHome({}, { CODEX_HOME: '/shell' }, '/Users/u')).toBe('/shell');
    expect(resolveCodexHome({}, null, '/Users/u')).toBe('/Users/u/.codex');
  });
});

describe('AgentReadinessService', () => {
  it('runs only file checks at startup and waits for the first window before spawning a probe', async () => {
    const deps = makeDeps();
    const service = new AgentReadinessService(deps);
    service.start();
    await flush();
    expect(deps.runClaudeAuthStatus).not.toHaveBeenCalled();
    expect(deps.refreshHeadless).not.toHaveBeenCalled();
    // Answerable immediately, without waiting on anything.
    expect(claudeOf(service)).toMatchObject({ installed: true, signedIn: 'unknown' });

    deps.openWindow();
    await flush();
    expect(deps.runClaudeAuthStatus).toHaveBeenCalledTimes(1);
    expect(claudeOf(service)).toMatchObject({ signedIn: false, settled: true });
  });

  it('marks an API-key user Ready without spawning the CLI', async () => {
    const deps = makeDeps({ hasClaudeApiKey: () => true });
    const service = new AgentReadinessService(deps);
    service.start();
    deps.openWindow();
    await flush();
    expect(deps.runClaudeAuthStatus).not.toHaveBeenCalled();
    expect(claudeOf(service)).toMatchObject({ signedIn: true, detail: 'Uses your Anthropic API key' });
  });

  it('reports a timed-out probe as unknown, never signed out', async () => {
    const deps = makeDeps({
      runClaudeAuthStatus: vi.fn(async () => ({ stdout: '', exitCode: null, timedOut: true })),
    });
    const service = new AgentReadinessService(deps);
    service.start();
    deps.openWindow();
    await flush();
    expect(claudeOf(service).signedIn).toBe('unknown');
  });

  it('builds the probe environment with the layered Claude env', async () => {
    const buildClaudeEnv = vi.fn(async () => ({ PATH: '/enhanced', CLAUDE_CONFIG_DIR: '/cfg' }));
    const deps = makeDeps({ buildClaudeEnv });
    const service = new AgentReadinessService(deps);
    service.start();
    deps.openWindow();
    await flush();
    expect(deps.runClaudeAuthStatus).toHaveBeenCalledWith('/bundled/claude', { PATH: '/enhanced', CLAUDE_CONFIG_DIR: '/cfg' });
  });

  it('reads Codex sign-in from auth.json at startup', () => {
    const deps = makeDeps({
      readFile: (file) => (file === '/Users/u/.codex/auth.json' ? '{"tokens":{"access_token":"a"}}' : null),
    });
    const service = new AgentReadinessService(deps);
    service.start();
    expect(service.getSnapshot().agents.find((agent) => agent.id === 'openai-codex')).toMatchObject({ installed: true, signedIn: true });
  });

  it('lists OpenCode and Copilot by presence, with sign-in unknown', () => {
    const deps = makeDeps({ exists: (candidate) => candidate === '/usr/bin/opencode' });
    const service = new AgentReadinessService(deps);
    service.start();
    const opencode = service.getSnapshot().agents.find((agent) => agent.id === 'opencode');
    expect(opencode).toMatchObject({ installed: true, signedIn: 'unknown', enabled: false });
  });

  it('reports readiness once per install, after probes settle', async () => {
    const deps = makeDeps();
    const service = new AgentReadinessService(deps);
    service.start();
    deps.openWindow();
    await flush();
    const reports = deps.events.filter((event) => event.name === 'agent_readiness_reported');
    expect(reports).toHaveLength(1);
    expect(reports[0].props).toMatchObject({ claude_code_installed: true, claude_code_signed_in: 'false', readyCount: 0 });

    const second = new AgentReadinessService(deps);
    second.start();
    await flush();
    await second.refresh({ force: true });
    deps.timers.forEach((fn) => fn());
    expect(deps.events.filter((event) => event.name === 'agent_readiness_reported')).toHaveLength(1);
  });

  it('fires agent_sign_in_completed when a noted sign-in flips to signed in', async () => {
    let auth: string | null = null;
    const deps = makeDeps({ readFile: () => auth });
    const service = new AgentReadinessService(deps);
    service.start();
    service.noteSignInStarted('openai-codex', 'start_page');
    auth = '{"OPENAI_API_KEY":"sk-x"}';
    await service.refresh();
    expect(deps.events).toContainEqual({ name: 'agent_sign_in_completed', props: { provider: 'openai-codex', surface: 'start_page' } });
  });

  it('offers a download only while the agent is not installed', () => {
    let binary: string | undefined;
    const service = new AgentReadinessService(makeDeps({
      resolveClaudeBinary: () => binary,
      getInstallState: () => ({ phase: 'available' }),
    }));
    service.start();
    expect(claudeOf(service)).toMatchObject({ installed: false, install: { phase: 'available' }, detail: 'Not installed' });

    binary = '/data/claude';
    void service.refresh();
    expect(claudeOf(service)).toMatchObject({ installed: true, install: undefined });
  });

  it('shows a changed binary at once, without waiting for the process probes', async () => {
    let binary: string | undefined = '/custom/claude';
    const deps = makeDeps({
      resolveClaudeBinary: () => binary,
      refreshHeadless: () => new Promise<void>(() => {}),
    });
    const service = new AgentReadinessService(deps);
    service.start();
    deps.openWindow();
    await flush();

    binary = undefined;
    service.recheck();
    const last = deps.broadcasts.at(-1) as ReturnType<AgentReadinessService['getSnapshot']>;
    expect(last.agents.find((agent) => agent.id === 'claude-code')).toMatchObject({ installed: false });
  });
});
