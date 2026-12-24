import { afterEach, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { store } from '../../index';
import { activeWorkspacePathAtom } from '../../atoms/openProjects';
import { providerUsageAtom } from '../../atoms/providerUsageAtoms';
import { initProviderUsageListeners } from '../providerUsageListeners';

vi.mock('../../index', () => ({ store: createStore() }));
vi.mock('../../atoms/openProjects', async () => {
  const { atom } = await import('jotai');
  return { activeWorkspacePathAtom: atom<string | null>(null) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('polls the selected project and ignores a late snapshot after a project switch', async () => {
  vi.useFakeTimers();
  const late = Promise.withResolvers<unknown>();
  const alpha = { provider: 'ollama', lastUpdated: 1, meters: [], error: 'Alpha message' };
  const beta = { provider: 'ollama', lastUpdated: 2, meters: [], error: 'Beta message' };
  const invoke = vi.fn(async (_channel: string, provider: string, path: string) => {
    if (provider !== 'ollama') return null;
    return path === '/alpha' ? late.promise : beta;
  });
  vi.stubGlobal('electronAPI', { invoke, on: vi.fn(() => vi.fn()) });
  store.set(activeWorkspacePathAtom, '/alpha');
  const cleanup = initProviderUsageListeners();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith('provider-usage:get', 'ollama', '/alpha');
    store.set(activeWorkspacePathAtom, '/beta');
    expect(store.get(providerUsageAtom('ollama'))).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    late.resolve(alpha);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(providerUsageAtom('ollama'))?.error).toBe('Beta message');
    invoke.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('provider-usage:get', 'ollama', '/beta');
  } finally {
    cleanup();
  }
  invoke.mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(invoke).not.toHaveBeenCalled();
});
