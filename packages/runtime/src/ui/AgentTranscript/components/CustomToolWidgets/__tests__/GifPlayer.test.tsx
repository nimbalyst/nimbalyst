import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GifPlayer } from '../GifPlayer';

/** 1x1 GIF with one frame per delay, in the format's own 1/100s units; null omits the delay block. */
function gifWithDelays(...delays: (number | null)[]): string {
  const bytes = [
    ...[...'GIF89a'].map(c => c.charCodeAt(0)),
    1, 0, 1, 0, 0x80, 0, 0, // 1x1, two-colour global table
    0, 0, 0, 255, 255, 255,
    ...delays.flatMap(delay => [
      ...(delay === null ? [] : [0x21, 0xf9, 4, 4, delay & 0xff, delay >> 8, 0, 0]),
      0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0,
      2, 2, 0x44, 1, 0,
    ]),
    0x3b,
  ];
  return `data:image/gif;base64,${btoa(String.fromCharCode(...bytes))}`;
}

describe('GifPlayer', () => {
  let tick: FrameRequestCallback;

  beforeEach(() => {
    vi.stubGlobal('ImageData', class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      putImageData: () => {},
      drawImage: () => {},
      clearRect: () => {},
      getImageData: () => ({}),
    } as any);
    vi.spyOn(performance, 'now').mockReturnValue(0);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { tick = cb; return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('plays at the speed stored in the file', async () => {
    render(<GifPlayer src={gifWithDelays(5, 5, 5, 5)} />);
    await screen.findByText('0.0s / 0.2s');
    const position = () => (screen.getByRole('slider') as HTMLInputElement).value;

    act(() => tick(49));
    expect(position()).toBe('0');
    act(() => tick(50));
    expect(position()).toBe('1');
    act(() => tick(100));
    expect(position()).toBe('2');
  });

  it('plays missing and near-zero delays as 100ms, as the browser does in the enlarged view', async () => {
    render(<GifPlayer src={gifWithDelays(null, 0, 1, 2)} />);
    await screen.findByText('0.0s / 0.3s'); // 100 + 100 + 100 + 20
  });

  it('does not fast-forward after the window was hidden', async () => {
    render(<GifPlayer src={gifWithDelays(...Array(20).fill(5))} />);
    await screen.findByText('0.0s / 1.0s');
    const position = () => Number((screen.getByRole('slider') as HTMLInputElement).value);

    act(() => tick(60_000)); // first tick after a minute in the background
    const resumedAt = position();
    for (let now = 60_010; now <= 60_300; now += 10) act(() => tick(now));
    // 300ms is 6 frames; one more may still be owed from the pause.
    expect(position() - resumedAt).toBeLessThanOrEqual(7);
  });
});
