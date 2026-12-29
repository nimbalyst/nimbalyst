// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from 'ghostty-web';
import { loadTerminalGhostty } from '../ghosttyInstance';

/**
 * At a fractional display scale (Windows 125%, browser zoom) ghostty-web
 * compared the canvas size, which is always a whole number, with an unrounded
 * size such as 356.25. They never matched, so every frame resized the canvas
 * and repainted every row, even for an idle or hidden terminal.
 * Upstream: coder/ghostty-web#198. The fix is the pnpm patch for ghostty-web in
 * patches/ghostty-web@0.4.0-next.20.g1858a59.patch.
 */

/** jsdom has no real canvas. Text measures 8x13, which ghostty-web turns into an 8x15 cell. */
function makeFakeCanvasContext(): CanvasRenderingContext2D {
  const noop = () => undefined;
  const context: Record<PropertyKey, unknown> = {
    measureText: () => ({ width: 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 }),
  };
  return new Proxy(context, {
    get: (target, key) => (key in target ? target[key] : noop),
  }) as unknown as CanvasRenderingContext2D;
}

type Renderer = {
  render: (buffer: unknown) => void;
  resize: (cols: number, rows: number) => void;
};

describe('ghostty-web at a fractional display scale', () => {
  let host: HTMLDivElement;
  let terminal: Terminal | undefined;

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      (() => makeFakeCanvasContext()) as never,
    );
    vi.stubGlobal('devicePixelRatio', 1.25);
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    terminal?.dispose();
    terminal = undefined;
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resizes the canvas only when the terminal size changes', async () => {
    const ghostty = await loadTerminalGhostty();
    // 19 rows * 15px * 1.25 = 356.25 device pixels.
    terminal = new Terminal({ ghostty, cols: 80, rows: 19 });
    terminal.open(host);
    const { renderer, wasmTerm } = terminal as unknown as { renderer: Renderer; wasmTerm: unknown };
    renderer.render(wasmTerm);
    expect(host.querySelector('canvas')?.height).toBe(356);

    const resize = vi.spyOn(renderer, 'resize');
    renderer.render(wasmTerm);
    renderer.render(wasmTerm);
    expect(resize).not.toHaveBeenCalled();

    terminal.resize(80, 21);
    expect(resize).toHaveBeenCalledWith(80, 21);
    // 21 rows * 15px * 1.25 = 393.75 device pixels.
    expect(host.querySelector('canvas')?.height).toBe(393);
  });
});
