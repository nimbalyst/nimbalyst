// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readOllamaAccount } from '../OllamaAccountClient';

const fixture = (): string => crypto.randomUUID();
const balance = () => Response.json({ purchased: { balance_usd: 14 } });
const history = () => Response.json({ range: '7d', scope: 'self', totals: { request_count: 4 } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Ollama Cloud account client', () => {
  it('uses only fixed HTTPS endpoints and never follows redirects', async () => {
    const key = fixture();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(balance()).mockResolvedValueOnce(history());
    vi.stubGlobal('fetch', fetcher);
    await expect(readOllamaAccount(key)).resolves.toMatchObject({
      balance: { purchasedBalance: 14 }, history: { requestCount: 4 },
    });
    expect(fetcher.mock.calls.map(([url, options]) => [
      url, options?.redirect, new Headers(options?.headers).get('authorization') === 'Bearer ' + key,
    ])).toEqual([
      ['https://ollama.com/api/balance', 'error', true],
      ['https://ollama.com/api/usage?range=7d&scope=self&group_by=model', 'error', true],
    ]);
  });

  it('honors rate limits and does not fetch history after balance auth fails', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '180' } }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(readOllamaAccount(fixture())).resolves.toMatchObject({ balance: null, history: null, retryAfterMs: 180_000 });
    await expect(readOllamaAccount(fixture())).resolves.toMatchObject({ balance: null, history: null });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('discards oversized streamed JSON without reading the rest', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ start: stream => stream.enqueue(new Uint8Array(300_000)), cancel });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body, {
      headers: { 'content-type': 'application/json' },
    })).mockResolvedValueOnce(history()));
    await expect(readOllamaAccount(fixture())).resolves.toMatchObject({ balance: null, history: { requestCount: 4 } });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('times out a stalled body and reports unavailable', async () => {
    vi.useFakeTimers();
    const cancelled = vi.fn();
    const body = new ReadableStream({ cancel: cancelled });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body, {
      headers: { 'content-type': 'application/json' },
    })).mockResolvedValueOnce(history()));
    const pending = readOllamaAccount(fixture());
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).resolves.toMatchObject({ balance: null });
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('discards a request credential reflected in a model label', async () => {
    const key = fixture();
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(balance()).mockResolvedValueOnce(Response.json({
      range: '7d', scope: 'self',
      totals: { request_count: 2, groups: [{ model: key, request_count: 1 }, { model: 'fixture', request_count: 1 }] },
    })));
    const result = await readOllamaAccount(key);
    expect(result.history?.models).toEqual([{ name: 'fixture', requestCount: 1 }]);
    expect(JSON.stringify(result).includes(key)).toBe(false);
  });
});
