// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createInFlightCoalescer } from '../coalesceInFlight';

// Repeated Send now presses used to send one interrupt each; the second could
// land on the turn the first one's queued prompt had just started.
describe('createInFlightCoalescer', () => {
  it('joins a request made while one for the same key is in flight, and runs again once it settles', async () => {
    const coalesce = createInFlightCoalescer<string, string>();
    let release!: (value: string) => void;
    const run = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));

    const first = coalesce('s1', run);
    const second = coalesce('s1', run);
    expect(run).toHaveBeenCalledTimes(1);
    release('done');
    await expect(first).resolves.toBe('done');
    await expect(second).resolves.toBe('done');

    run.mockImplementation(async () => 'again');
    await expect(coalesce('s1', run)).resolves.toBe('again');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps keys apart and clears a key whose run rejected', async () => {
    const coalesce = createInFlightCoalescer<string, string>();
    const a = coalesce('a', () => new Promise(() => {}));
    void a;
    await expect(coalesce('b', async () => 'b')).resolves.toBe('b');
    await expect(coalesce('c', async () => { throw new Error('no provider'); })).rejects.toThrow('no provider');
    await expect(coalesce('c', async () => 'ok')).resolves.toBe('ok');
  });
});
