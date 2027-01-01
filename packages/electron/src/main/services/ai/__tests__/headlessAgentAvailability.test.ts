// @vitest-environment node
/**
 * The default on/off state for these providers is decided by the machine.
 * The hazard that shape carries is well known here: persist the decision at
 * first boot and the app overrides a user who turned the provider off, with
 * the bug only appearing on launch two.
 *
 * These tests pin the property that makes that impossible — detection is a
 * *fallback*, never a write — plus the sign-in rules, which are the difference
 * between "usable agent" and "agent that fails on the first turn".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'child_process';
import { GeminiCodingAgentProvider } from '@nimbalyst/runtime/ai/server/providers/GeminiCodingAgentProvider';
import { setCustomCliPathLoader } from '@nimbalyst/runtime/ai/server/customCliPath';
import { decideAvailability, detectHeadlessAgentInstalled, __resetHeadlessAgentAvailabilityForTests, refreshHeadlessAgentAvailability, getCachedHeadlessAgentAvailability, findCliExecutable, setHeadlessAgentProcessProbeGate } from '../headlessAgentAvailability';
import { resolveProviderEnabled } from '../modelEnablementFilter';

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(), execFile: vi.fn(),
}));
vi.mock('fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('fs')>(), existsSync: vi.fn(() => true),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); __resetHeadlessAgentAvailabilityForTests(); });

it.each([undefined, '/fixture/bin'])('does not mistake inherited API keys for CLI login (PATH %s)', async (enhancedPath) => {
  vi.stubEnv('CURSOR_API_KEY', 'synthetic-cursor');
  vi.stubEnv('XAI_API_KEY', 'synthetic-xai');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'synthetic-anthropic');
  const environments: NodeJS.ProcessEnv[] = [];
  vi.mocked(execFile).mockImplementation(((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    const env = options.env;
    environments.push(env);
    callback(null, env.CURSOR_API_KEY || env.XAI_API_KEY ? 'Signed in' : 'Not logged in', '');
  }) as unknown as typeof execFile);
  await refreshHeadlessAgentAvailability(enhancedPath);
  expect(getCachedHeadlessAgentAvailability('cursor-agent').signedIn).toBe(false);
  expect(getCachedHeadlessAgentAvailability('grok-build').signedIn).toBe(false);
  expect(environments).toHaveLength(2);
  for (const env of environments) {
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.PATH).toBe(enhancedPath ?? process.env.PATH);
  }
  expect(process.env.CURSOR_API_KEY).toBe('synthetic-cursor');
});

const EXE = '/Users/fixture/.local/bin/grok';

describe('decideAvailability', () => {
  it('treats a missing binary as unavailable', () => {
    expect(decideAvailability('grok-build', {})).toEqual({ installed: false, signedIn: false, signInState: 'unknown' });
  });

  it('reads sign-out from output, not exit code', () => {
    // `grok models` exits 0 while printing "You are not authenticated", and
    // `cursor-agent status` exits 0 either way -- so the text is the only signal.
    expect(decideAvailability('grok-build', {
      executablePath: EXE,
      authOutput: 'You are not authenticated.\n\nDefault model: grok-4.6',
    })).toMatchObject({ installed: true, signedIn: false });

    expect(decideAvailability('cursor-agent', {
      executablePath: EXE,
      authOutput: ' Not logged in',
    })).toMatchObject({ installed: true, signedIn: false });
  });

  it('treats an unrecognized success message as signed in', () => {
    // Matched negatively on purpose: a vendor rewording their success string
    // must not silently disable the provider for everyone.
    expect(decideAvailability('grok-build', {
      executablePath: EXE,
      authOutput: 'You are logged in with grok.com.',
    })).toMatchObject({ installed: true, signedIn: true });

    expect(decideAvailability('cursor-agent', {
      executablePath: EXE,
      authOutput: 'Signed in as fixture@example.com (via some new phrasing)',
    })).toMatchObject({ installed: true, signedIn: true });
  });

  it('treats a CLI that would not run as unusable', () => {
    expect(decideAvailability('grok-build', { executablePath: EXE, authFailed: true }))
      .toMatchObject({ installed: true, signedIn: false });
  });

  it('reports sign-in as unknown, never signed out, when the probe failed or timed out', () => {
    // The enablement default stays off (signedIn false), but readiness must
    // not tell the user they are signed out on an offline machine.
    expect(decideAvailability('cursor-agent', { executablePath: EXE, authFailed: true }).signInState).toBe('unknown');
    expect(decideAvailability('cursor-agent', { executablePath: EXE, authOutput: 'Not logged in' }).signInState).toBe(false);
    expect(decideAvailability('cursor-agent', { executablePath: EXE, authOutput: 'Logged in' }).signInState).toBe(true);
  });
});

describe('findCliExecutable', () => {
  it('looks for .exe and .cmd on Windows, never the bare name', () => {
    const seen: string[] = [];
    const found = findCliExecutable('cursor-agent', 'C:\\tools;C:\\npm', {
      platform: 'win32',
      home: 'C:\\Users\\u',
      exists: (candidate) => { seen.push(candidate); return candidate === 'C:\\npm\\cursor-agent.cmd'; },
    });
    expect(found).toBe('C:\\npm\\cursor-agent.cmd');
    expect(seen).toContain('C:\\Users\\u\\.local\\bin\\cursor-agent.exe');
    expect(seen).toContain('C:\\tools\\cursor-agent.exe');
    expect(seen.some((candidate) => candidate.endsWith('cursor-agent'))).toBe(false);
  });

  it('uses the bare name on macOS and Linux', () => {
    const found = findCliExecutable('grok-build', '/opt/bin:/usr/bin', {
      platform: 'darwin',
      home: '/Users/u',
      exists: (candidate) => candidate === '/usr/bin/grok',
    });
    expect(found).toBe('/usr/bin/grok');
  });

  it('uses the custom path instead of an installed CLI, and nothing when it is wrong', () => {
    const find = () => findCliExecutable('grok-build', '/usr/bin', {
      platform: 'linux', home: '/home/u', exists: (candidate) => ['/usr/bin/grok', '/opt/grok'].includes(candidate),
    });
    try {
      setCustomCliPathLoader((agent) => (agent === 'grok-build' ? '/opt/grok' : ''));
      expect(find()).toBe('/opt/grok');
      setCustomCliPathLoader(() => '/opt/typo');
      expect(find()).toBeUndefined();
    } finally {
      setCustomCliPathLoader(null);
    }
  });
});

describe('process probe gate', () => {
  it('holds subprocess probes until the gate opens', async () => {
    vi.mocked(execFile).mockImplementation(((_c: string, _a: string[], _o: unknown, callback: (e: Error | null, out: string, err: string) => void) => {
      callback(null, 'Logged in', '');
    }) as unknown as typeof execFile);
    let open!: () => void;
    setHeadlessAgentProcessProbeGate(() => new Promise<void>((resolve) => { open = resolve; }));
    const run = refreshHeadlessAgentAvailability('/fixture/bin');
    await Promise.resolve();
    await Promise.resolve();
    expect(execFile).not.toHaveBeenCalled();
    open();
    await run;
    expect(execFile).toHaveBeenCalled();
  });
});

describe('resolveProviderEnabled for detected-default providers', () => {
  beforeEach(() => {
    __resetHeadlessAgentAvailabilityForTests();
  });

  it('is off before detection has run, so startup never blocks on a probe', () => {
    expect(resolveProviderEnabled('grok-build', undefined)).toBe(false);
  });

  it('turns on once the CLI is detected and signed in, with nothing stored', () => {
    __resetHeadlessAgentAvailabilityForTests({
      'grok-build': { installed: true, signedIn: true, executablePath: EXE },
    });
    expect(resolveProviderEnabled('grok-build', undefined)).toBe(true);
    // Installed but signed out is NOT enough: it would put an agent in the
    // picker that errors on the user's first turn.
    __resetHeadlessAgentAvailabilityForTests({
      'grok-build': { installed: true, signedIn: false, executablePath: EXE },
    });
    expect(resolveProviderEnabled('grok-build', undefined)).toBe(false);
  });

  it('never overrides an explicit choice, on either launch', () => {
    // The second-launch case. Detection says "available" every time, so if it
    // could win, a user who turned the provider off would find it back on
    // after every restart -- forever, and only ever visibly on launch two.
    __resetHeadlessAgentAvailabilityForTests({
      'cursor-agent': { installed: true, signedIn: true, executablePath: EXE },
    });
    for (const launch of [1, 2, 3]) {
      expect(resolveProviderEnabled('cursor-agent', { enabled: false }), `launch ${launch}`).toBe(false);
    }

    // And the converse: explicitly on stays on when the CLI goes away, so the
    // user sees the provider's own "not installed" message instead of it
    // silently vanishing from settings.
    __resetHeadlessAgentAvailabilityForTests();
    expect(resolveProviderEnabled('cursor-agent', { enabled: true })).toBe(true);
  });

  it('leaves every other provider on its static default', () => {
    __resetHeadlessAgentAvailabilityForTests({
      'grok-build': { installed: true, signedIn: true, executablePath: EXE },
    });
    expect(resolveProviderEnabled('claude-code', undefined)).toBe(true);
    expect(resolveProviderEnabled('claude-code-cli', undefined)).toBe(false);
    expect(resolveProviderEnabled('opencode', undefined)).toBe(false);
  });

  describe('gemini, detected on agy presence alone', () => {
    const APP = '/Users/me/.local/bin/agy';

    it('reports signed in on presence alone', () => {
      // A statement about the default-on rule, not a claim to have checked:
      // a signed-out user gets the sign-in action on their first turn.
      expect(decideAvailability('antigravity-gemini-agent', { executablePath: APP }))
        .toEqual({ installed: true, signedIn: true, signInState: 'unknown', executablePath: APP });
    });

    it('is unavailable when agy is not installed', () => {
      expect(decideAvailability('antigravity-gemini-agent', {}))
        .toEqual({ installed: false, signedIn: false, signInState: 'unknown' });
    });

    it('finds Gemini through the agy path only', () => {
      const cliPath = vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue(null);
      expect(detectHeadlessAgentInstalled('antigravity-gemini-agent')).toBeUndefined();
      cliPath.mockReturnValue(APP);
      expect(detectHeadlessAgentInstalled('antigravity-gemini-agent')).toBe(APP);
    });

    it('still lets an explicit choice win on every launch', () => {
      // The same second-launch property as the CLI agents. Detection here is
      // presence alone, so it matters more that it can never overwrite a user
      // who turned Gemini off.
      __resetHeadlessAgentAvailabilityForTests({
        'antigravity-gemini-agent': { installed: true, signedIn: true, executablePath: APP },
      });
      expect(resolveProviderEnabled('antigravity-gemini-agent', undefined)).toBe(true);
      for (const launch of [1, 2, 3]) {
        expect(
          resolveProviderEnabled('antigravity-gemini-agent', { enabled: false }),
          `launch ${launch}`,
        ).toBe(false);
      }
    });
  });
});

describe('V1-6: a probe that did not complete is unknown, whatever it printed', () => {
  function probeReturns(error: (Error & { killed?: boolean; signal?: string | null; code?: number | string | null }) | null, stdout: string) {
    vi.mocked(execFile).mockImplementation(((_c: string, _a: string[], _o: unknown, callback: (e: Error | null, out: string, err: string) => void) => {
      callback(error, stdout, '');
    }) as unknown as typeof execFile);
  }
  function killed(): Error & { killed: boolean; signal: string; code: null } {
    return Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM', code: null });
  }

  it('a killed probe with benign progress output is not Ready', async () => {
    probeReturns(killed(), 'Connecting to server...');
    await refreshHeadlessAgentAvailability('/fixture/bin');
    for (const agent of ['grok-build', 'cursor-agent'] as const) {
      const result = getCachedHeadlessAgentAvailability(agent);
      expect(result.installed).toBe(true);
      expect(result.signInState).toBe('unknown');
      expect(result.signedIn).toBe(false);
    }
  });

  it('a killed probe that printed a signed-out phrase is unknown, not signed out', async () => {
    probeReturns(killed(), 'Error: not logged in (retrying)');
    await refreshHeadlessAgentAvailability('/fixture/bin');
    for (const agent of ['grok-build', 'cursor-agent'] as const) {
      expect(getCachedHeadlessAgentAvailability(agent).signInState).toBe('unknown');
    }
  });

  it('a spawn error with output is unknown', async () => {
    probeReturns(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }), 'partial');
    await refreshHeadlessAgentAvailability('/fixture/bin');
    expect(getCachedHeadlessAgentAvailability('cursor-agent').signInState).toBe('unknown');
  });

  it('a completed probe that exits non-zero with a signed-out phrase is signed out', async () => {
    probeReturns(Object.assign(new Error('Command failed'), { code: 1, killed: false, signal: null }), 'Not logged in');
    await refreshHeadlessAgentAvailability('/fixture/bin');
    expect(getCachedHeadlessAgentAvailability('cursor-agent').signInState).toBe(false);
  });

  it('a completed probe that exits non-zero without a signed-out phrase is unknown, not Ready', async () => {
    probeReturns(Object.assign(new Error('Command failed'), { code: 2, killed: false, signal: null }), 'Something went wrong');
    await refreshHeadlessAgentAvailability('/fixture/bin');
    expect(getCachedHeadlessAgentAvailability('cursor-agent').signInState).toBe('unknown');
  });

  it('a completed probe that exits 0 without a signed-out phrase is signed in', async () => {
    probeReturns(null, 'Logged in as fixture');
    await refreshHeadlessAgentAvailability('/fixture/bin');
    expect(getCachedHeadlessAgentAvailability('cursor-agent').signInState).toBe(true);
  });
});
