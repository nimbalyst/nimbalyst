// @vitest-environment node
/**
 * The provider-usage channels route by provider id to each service and return
 * the provider-neutral snapshot. Gemini's first read goes through its service,
 * which skips agy when it is not installed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, claude, codex, gemini, activeProject, ollama } = vi.hoisted(() => {
  const service = () => ({ getCachedUsage: vi.fn(), refresh: vi.fn(), recordActivity: vi.fn() });
  return {
    handlers: new Map<string, (event: unknown, ...args: any[]) => any>(),
    claude: service(),
    codex: service(),
    gemini: service(),
    activeProject: vi.fn(),
    ollama: vi.fn(),
  };
});

vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (event: unknown, ...args: any[]) => any) => handlers.set(channel, handler),
}));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

vi.mock('../../services/ClaudeUsageService', () => ({ claudeUsageService: claude }));
vi.mock('../../services/CodexUsageService', () => ({ codexUsageService: codex }));
vi.mock('../../services/GeminiUsageService', () => ({ geminiUsageService: gemini }));
vi.mock('../OllamaUsageHandlers', () => ({
  activeOllamaWorkspace: activeProject,
  ollamaUsage: { get: ollama },
  registerOllamaUsageSettingsHandlers: vi.fn(),
}));

import { registerProviderUsageHandlers } from '../ProviderUsageHandlers';

const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args);

describe('provider-usage IPC', () => {
  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
    registerProviderUsageHandlers();
  });

  it('returns the cached snapshot, and reads once when nothing is cached', async () => {
    claude.getCachedUsage.mockReturnValue({ fiveHour: null, sevenDay: { utilization: 40, resetsAt: null }, lastUpdated: 3 });
    const cached = await invoke('provider-usage:get', 'claude');
    expect(cached).toMatchObject({ provider: 'claude', ringMeterId: 'claude:weekly', lastUpdated: 3 });
    expect(claude.refresh).not.toHaveBeenCalled();

    gemini.getCachedUsage.mockReturnValue(null);
    gemini.refresh.mockResolvedValue({ groups: [], available: false, lastUpdated: 0, notInstalled: true, error: 'Install' });
    expect(await invoke('provider-usage:get', 'gemini')).toMatchObject({ provider: 'gemini', meters: [], notInstalled: true });
    expect(gemini.refresh).toHaveBeenCalledTimes(1);
  });

  it('routes refresh and activity to the named provider only', async () => {
    codex.refresh.mockResolvedValue({ limits: [], lastUpdated: 1, error: 'No Codex usage data found.' });
    expect(await invoke('provider-usage:refresh', 'codex')).toMatchObject({ provider: 'codex', error: 'No Codex usage data found.' });
    await invoke('provider-usage:activity', 'claude');
    expect(claude.recordActivity).toHaveBeenCalledTimes(1);
    expect(codex.recordActivity).not.toHaveBeenCalled();
    expect(gemini.refresh).not.toHaveBeenCalled();
  });

  it('rejects an unknown provider', async () => {
    await expect(invoke('provider-usage:refresh', 'unknown')).rejects.toThrow('Unknown usage provider: unknown');
  });

  it('reads Ollama only for the current project and discards a late result after a switch', async () => {
    activeProject.mockReturnValue('/alpha');
    expect(await invoke('provider-usage:get', 'ollama', '/beta')).toBeNull();
    expect(ollama).not.toHaveBeenCalled();

    const pending = Promise.withResolvers<unknown>();
    ollama.mockReturnValueOnce(pending.promise);
    const stale = invoke('provider-usage:get', 'ollama', '/alpha');
    expect(ollama).toHaveBeenCalledWith('/alpha');
    activeProject.mockReturnValue('/beta');
    pending.resolve({ provider: 'ollama', meters: [] });
    expect(await stale).toBeNull();
  });
});
