// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ warn: vi.fn(), record: vi.fn(() => []) }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../utils/logger', () => ({ logger: { main: { debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn() } } }));
vi.mock('../shellEnvironment', () => ({ getShellEnvironment: () => ({}) }));
vi.mock('../ClaudeSettingsManager', () => ({ ClaudeSettingsManager: { getInstance: () => ({ getUserLevelEnv: async () => ({}) }) } }));
vi.mock('../UsageHistoryStore', () => ({ usageHistoryStore: { record: mocks.record } }));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir', () => ({
  resolveClaudeConfigDir: () => 'fixture/claude',
  resolveClaudeCredentialsPath: () => 'fixture/claude/.credentials.json',
}));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/claudeKeychain', () => ({
  describeClaudeCredentialSource: () => 'test credentials',
  resolveClaudeKeychainServiceNames: () => [],
}));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const isTestFile = (filePath: unknown) => filePath === 'fixture/claude/.credentials.json';
  return {
    ...actual,
    existsSync: (filePath: string) => isTestFile(filePath) || actual.existsSync(filePath),
    readFileSync: (filePath: string, encoding?: unknown) => isTestFile(filePath)
      ? JSON.stringify({ claudeAiOauth: { accessToken: 'test-token' } })
      : actual.readFileSync(filePath, encoding as never),
  };
});
import { claudeUsageService } from '../ClaudeUsageService';
import { claudeUsageSnapshot } from '../../../shared/claudeUsage';
import { usageWeekSamples } from '../../../shared/usageHistory';

const RESET = '2026-11-03T18:59:59Z';
const respond = (body: unknown) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));

describe('Claude usage read with a malformed scoped limit', () => {
  beforeEach(() => { mocks.warn.mockClear(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps the read, shows and records the good limits, and logs what it skipped', async () => {
    const fetchMock = respond({
      five_hour: null,
      seven_day: { utilization: 35, resets_at: RESET },
      limits: [
        { kind: 'weekly_scoped', percent: 40, resets_at: RESET, scope: { model: { display_name: 'Fable' } }, is_active: true },
        { kind: 'weekly_scoped', scope: { model: { display_name: 'Opus' } }, is_active: true },
        { kind: 'weekly_scoped', percent: 50, scope: { surface: { id: 'web' } } },
      ],
    });
    const result = await claudeUsageService.refresh();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.error).toBeUndefined();
    const snapshot = claudeUsageSnapshot(result);
    expect(snapshot.meters.map(meter => [meter.id, meter.utilization])).toEqual([['claude:weekly', 35], ['claude:model:fable', 40]]);
    expect(usageWeekSamples(snapshot).map(sample => sample.meter)).toEqual(['claude:weekly', 'claude:model:fable']);
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.warn.mock.calls[0][0]).toContain('2 scoped usage limit(s)');
  });

  it('logs nothing for a complete response', async () => {
    respond({
      five_hour: { utilization: 10, resets_at: RESET }, seven_day: { utilization: 35, resets_at: RESET },
      limits: [{ kind: 'session', percent: 10, scope: null }, { kind: 'weekly_scoped', percent: 40, resets_at: RESET, scope: { model: { display_name: 'Fable' } } }],
    });
    expect((await claudeUsageService.refresh()).error).toBeUndefined();
    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
