// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOllamaUsageService } from '../OllamaUsageService';
import type { readOllamaAccount } from '../OllamaAccountClient';

const noData = { balance: null, history: null };
const reading = (purchasedBalance: number) => ({
  balance: { purchasedBalance, meters: [] },
  history: { requestCount: 3, models: [] },
});

function setup() {
  const alpha = crypto.randomUUID();
  const beta = crypto.randomUUID();
  const keys = new Map([['a', alpha], ['b', beta]]);
  const selections = new Map([
    ['/alpha', { enabled: true, endpointId: 'a' }],
    ['/beta', { enabled: true, endpointId: 'b' }],
  ]);
  const resolveKey = vi.fn((id: string) => keys.get(id));
  const read = vi.fn<typeof readOllamaAccount>(async key => reading(key === alpha ? 14 : 28));
  const service = createOllamaUsageService(path => selections.get(path), resolveKey, read);
  return { read, service, selections, keys, resolveKey };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('project Ollama usage', () => {
  it('is off by default, and uses only the enabled project selection', async () => {
    const { read, service, selections, resolveKey } = setup();
    expect(await service.get('/unconfigured')).toBeNull();
    selections.set('/disabled', { enabled: false, endpointId: 'a' });
    expect(await service.get('/disabled')).toBeNull();
    expect(resolveKey).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();

    expect((await service.get('/alpha'))?.extras?.ollama?.purchasedBalance).toBe(14);
    expect((await service.get('/beta'))?.extras?.ollama?.purchasedBalance).toBe(28);
    selections.set('/missing', { enabled: true, endpointId: 'missing' });
    expect(await service.get('/missing')).toMatchObject({ meters: [], error: expect.stringMatching(/unavailable/i) });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('coalesces polls, clears failed readings, and waits for Retry-After', async () => {
    const { read, service } = setup();
    await Promise.all([service.get('/alpha'), service.get('/alpha')]);
    expect(read).toHaveBeenCalledOnce();
    const fresh = await service.get('/alpha');
    expect(fresh?.extras?.ollama?.purchasedBalance).toBe(14);
    expect(read).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_000);
    read.mockResolvedValueOnce({ ...noData, retryAfterMs: 180_000 });
    const failed = await service.get('/alpha');
    expect(failed).toMatchObject({ lastUpdated: 0, error: expect.stringMatching(/unavailable/i) });
    expect(failed?.extras?.ollama?.purchasedBalance).toBeUndefined();
    vi.advanceTimersByTime(179_999);
    await service.get('/alpha');
    expect(read).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect((await service.get('/alpha'))?.extras?.ollama?.purchasedBalance).toBe(14);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('drops an in-flight result when the selected key changes', async () => {
    const { read, service, keys } = setup();
    const deferred = Promise.withResolvers<Awaited<ReturnType<typeof readOllamaAccount>>>();
    read.mockReturnValueOnce(deferred.promise);
    const pending = service.get('/alpha');
    keys.set('a', crypto.randomUUID());
    deferred.resolve(reading(14));
    expect(await pending).toMatchObject({ lastUpdated: 0, meters: [] });
    expect((await service.get('/alpha'))?.extras?.ollama?.purchasedBalance).toBe(28);
  });
});
