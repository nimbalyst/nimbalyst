// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFile, execSync, setting } = vi.hoisted(() => ({
  execFile: vi.fn(),
  execSync: vi.fn(() => ''),
  setting: vi.fn(() => 'C:/custom'),
}));

vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('child_process')>(),
  execFile,
  execSync,
}));
vi.mock('../../utils/store', () => ({ getAppSetting: setting }));

const originalPlatform = process.platform;
const refreshInterval = 5 * 60_000;

describe('Windows registry PATH', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.stubEnv('PATH', 'C:/process');
    vi.stubEnv('TEST_ROOT', 'C:/expanded');
    setting.mockReturnValue('C:/custom');
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('shares the startup queries with synchronous callers and preserves order on out-of-order completion', async () => {
    const { initEnhancedPath } = await import('../shellEnvironment');
    const { getEnhancedWindowsPathEntries: read } = await import('../WindowsPathResolver');
    const ready = initEnhancedPath();
    expect(execFile).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 100; i++) expect(read().slice(0, 2)).toEqual(['C:/custom', 'C:/process']);
    expect(execSync).not.toHaveBeenCalled();
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFile.mock.calls[0][1][1]).toMatch(/^HKCU/);
    expect(execFile.mock.calls[1][1][1]).toMatch(/^HKLM/);
    execFile.mock.calls[1][3](null, '    Path    REG_SZ    C:/machine\r\n');
    execFile.mock.calls[0][3](null, '    Path    REG_EXPAND_SZ    %TEST_ROOT%;C:/PROCESS\r\n');
    await ready;
    expect(read().slice(0, 4)).toEqual(['C:/custom', 'C:/process', 'C:/expanded', 'C:/machine']);
    expect(read().filter(p => p.toLowerCase() === 'c:/process')).toHaveLength(1);
    setting.mockReturnValue('');
    vi.stubEnv('PATH', 'C:/changed');
    expect(read().slice(0, 4)).toEqual(['C:/changed', 'C:/expanded', 'C:/PROCESS', 'C:/machine']);
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('retries only a failed cold read on demand, then restores the normal cache interval', async () => {
    const { getEnhancedWindowsPathEntries: read, refreshWindowsRegistryPath: refresh } = await import('../WindowsPathResolver');
    const cold = refresh();
    execFile.mock.calls[0][3](new Error('timeout'), '');
    execFile.mock.calls[1][3](null, '    Path REG_SZ C:/machine');
    await cold;
    vi.advanceTimersByTime(9_999);
    expect(read()).toContain('C:/machine');
    expect(execFile).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(execFile).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 100; i++) expect(read()).toContain('C:/machine');
    expect(execFile).toHaveBeenCalledTimes(3);
    expect(execFile.mock.calls[2][1][1]).toMatch(/^HKCU/);
    execFile.mock.calls[2][3](null, '    Path REG_SZ C:/recovered');
    await refresh();
    vi.advanceTimersByTime(10_000);
    expect(read().slice(2, 4)).toEqual(['C:/recovered', 'C:/machine']);
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it('does not keep retrying an absent value or retry a successfully read empty Path', async () => {
    const { refreshWindowsRegistryPath: refresh } = await import('../WindowsPathResolver');
    const cold = refresh();
    execFile.mock.calls[0][3](null, '    Path REG_SZ    ');
    execFile.mock.calls[1][3]({ code: 1 }, '');
    await cold;
    vi.advanceTimersByTime(10_000);
    const retry = refresh();
    expect(execFile).toHaveBeenCalledTimes(3);
    expect(execFile.mock.calls[2][1][1]).toMatch(/^HKLM/);
    execFile.mock.calls[2][3]({ code: 1 }, '');
    await retry;
    vi.advanceTimersByTime(10_000);
    const cached = refresh();
    expect(execFile).toHaveBeenCalledTimes(3);
    await cached;
  });

  it('refreshes changed and empty values, retains a failed hive and forgets a deleted value', async () => {
    const { getEnhancedWindowsPathEntries: read, refreshWindowsRegistryPath: refresh } = await import('../WindowsPathResolver');
    read();
    execFile.mock.calls[0][3](null, '    Path REG_SZ C:/old');
    execFile.mock.calls[1][3](null, '    Path REG_SZ C:/machine');
    await refresh();

    vi.advanceTimersByTime(refreshInterval);
    for (let i = 0; i < 100; i++) expect(read()).toContain('C:/old');
    expect(execFile).toHaveBeenCalledTimes(4);
    execFile.mock.calls[2][3](null, '    Path REG_SZ C:/new');
    execFile.mock.calls[3][3](new Error('timeout'), '');
    await refresh();
    expect(read()).not.toContain('C:/old');
    expect(read()).toEqual(expect.arrayContaining(['C:/new', 'C:/machine']));

    vi.advanceTimersByTime(refreshInterval);
    const denied = refresh();
    execFile.mock.calls[4][3]({ code: 1 }, '');
    execFile.mock.calls[5][3](null, '    Path REG_SZ C:/machine');
    await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(7));
    execFile.mock.calls[6][3]({ code: 1 }, '');
    await denied;
    expect(read()).toContain('C:/new');

    vi.advanceTimersByTime(refreshInterval);
    const ready = refresh();
    execFile.mock.calls[7][3]({ code: 1 }, '');
    execFile.mock.calls[8][3](null, '    Path REG_SZ    \r\n');
    // A missing /v Path and a read error have the same exit code. Only
    // a successful key query confirms that the value really disappeared.
    await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(10));
    execFile.mock.calls[9][3](null, 'HKEY_CURRENT_USER\\Environment\r\n    OtherPath REG_SZ C:/other\r\n');
    await ready;
    expect(read()).not.toContain('C:/new');
    expect(read()).not.toContain('C:/machine');
    expect(read()).not.toContain('C:/other');
  });

  it('lets a CLI installation check see an external install before the normal deadline without polling', async () => {
    const { getEnhancedWindowsPathEntries: read, refreshWindowsRegistryPath: refresh } = await import('../WindowsPathResolver');
    const cold = refresh();
    execFile.mock.calls[0][3](null, '    Path REG_SZ C:/old');
    execFile.mock.calls[1][3](null, '    Path REG_SZ C:/machine');
    await cold;
    vi.advanceTimersByTime(30_000);
    expect(read()).toContain('C:/old');
    expect(execFile).toHaveBeenCalledTimes(2);
    const check = refresh('cli-check');
    expect(execFile).toHaveBeenCalledTimes(4);
    expect(refresh('cli-check')).toBe(check);
    execFile.mock.calls[2][3](null, '    Path REG_SZ C:/installed');
    execFile.mock.calls[3][3](null, '    Path REG_SZ C:/machine');
    await check;
    expect(read()).toContain('C:/installed');
    const cached = refresh('cli-check');
    expect(execFile).toHaveBeenCalledTimes(4);
    await cached;
  });

  it('does not query the registry on other platforms', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const { getEnhancedWindowsPathEntries } = await import('../WindowsPathResolver');
    expect(getEnhancedWindowsPathEntries()).toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });
});
