import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useCloseRequestOnce } from '../useCloseRequestOnce';

describe('useCloseRequestOnce', () => {
  it('answers each close request once, however often the window re-renders', async () => {
    const pending: Array<() => void> = [];
    let runs = 0;
    const run = () => {
      runs += 1;
      return new Promise<void>(resolve => { pending.push(resolve); });
    };
    const { rerender } = renderHook(({ version }) => useCloseRequestOnce(version, run), { initialProps: { version: 0 } });
    expect(runs).toBe(0);

    rerender({ version: 1 });
    rerender({ version: 1 });
    // A second close click while the prompt is up adds no prompt.
    rerender({ version: 2 });
    expect(runs).toBe(1);

    // The prompt settles; the re-renders that follow are not new requests.
    pending[0]();
    await Promise.resolve();
    await Promise.resolve();
    rerender({ version: 2 });
    expect(runs).toBe(1);

    rerender({ version: 3 });
    expect(runs).toBe(2);
  });
});
