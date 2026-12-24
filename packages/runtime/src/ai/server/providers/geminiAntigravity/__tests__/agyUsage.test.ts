// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAgyLoginStatus, parseAgyUsageJson } from '../agyUsage';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: execFileMock,
}));

const { GeminiCodingAgentProvider } = await import('../../GeminiCodingAgentProvider');

// Trimmed from `agy usage --json` on agy 1.5.31.
const USAGE = JSON.stringify({
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models', description: 'Gemini 4 Neon, Gemini 4 Argon',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.77, reset_time: '2026-12-19T22:13:27Z' },
            { id: 'gemini-5h', name: '5 hour', window: '5h', remaining_fraction: 1, description: 'Rolling window' },
          ],
        },
        { name: 'Claude and GPT models', description: 'Partner models', buckets: [{ id: 'partner-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0 }] },
        { name: 'Empty', buckets: [{ id: 'no-fraction', name: 'Broken', window: 'weekly' }] },
      ],
    },
  },
});

describe('agy usage and login parsers', () => {
  it('reads quota groups and buckets from agy usage --json, dropping unreadable buckets', () => {
    expect(parseAgyUsageJson(`agy 1.5.31\n${USAGE}`, 42)).toEqual({
      fetchedAt: 42,
      groups: [
        {
          name: 'Gemini Models', description: 'Gemini 4 Neon, Gemini 4 Argon',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.77, resetTime: '2026-12-19T22:13:27Z' },
            { id: 'gemini-5h', name: '5 hour', window: '5h', remainingFraction: 1, description: 'Rolling window' },
          ],
        },
        { name: 'Claude and GPT models', description: 'Partner models', buckets: [{ id: 'partner-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0 }] },
      ],
    });
  });

  it('returns null for output that is not the usage shape', () => {
    expect(parseAgyUsageJson('')).toBeNull();
    expect(parseAgyUsageJson('{not json')).toBeNull();
    expect(parseAgyUsageJson(JSON.stringify({ command: { data: {} } }))).toBeNull();
  });

  it('reads the signed-in email from agy login --status and treats a nonzero exit as signed out', () => {
    expect(parseAgyLoginStatus('Signed in as someone@example.com (Google OAuth).\n', 0)).toEqual({ signedIn: true, email: 'someone@example.com' });
    expect(parseAgyLoginStatus('Signed in.', 0)).toEqual({ signedIn: true });
    expect(parseAgyLoginStatus('Not signed in.', 1)).toEqual({ signedIn: false });
  });
});

describe('agy probes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    execFileMock.mockReset();
  });

  // The probes spawn agy like the catalog and ACP paths do, so a provider key
  // in the shell or the loaded environment must not reach them.
  it('scrubs provider API keys from the environment the usage and login probes run with', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'fake-shell-key');
    vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue('/usr/local/bin/agy');
    GeminiCodingAgentProvider.configureCli(async () => ({}), () => ({ GOOGLE_API_KEY: 'fake-loaded-key', KEEP_ME: '1' }), () => '/usr/bin');
    execFileMock.mockImplementation((_cli, args: string[], _options, callback) => {
      callback(null, args[0] === 'usage' ? USAGE : 'Signed in as someone@example.com (Google OAuth).', '');
    });

    expect((await GeminiCodingAgentProvider.readUsage())?.groups).toHaveLength(2);
    expect(await GeminiCodingAgentProvider.readLoginStatus()).toEqual({ signedIn: true, email: 'someone@example.com' });

    expect(execFileMock).toHaveBeenCalledTimes(2);
    for (const [, , options] of execFileMock.mock.calls) {
      expect(options.env).not.toHaveProperty('GEMINI_API_KEY');
      expect(options.env).not.toHaveProperty('GOOGLE_API_KEY');
      expect(options.env).toMatchObject({ KEEP_ME: '1', PATH: '/usr/bin' });
    }
  });
});
