// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { CanvasRenderer, Terminal } from 'ghostty-web';
import { toGhosttyThemeColor, readTerminalFont, applyTerminalFont, DEFAULT_TERMINAL_FONT } from '../terminalTheme';

/**
 * #2078: ghostty-web packs each theme color as 0xRRGGBB and its engine reads 0
 * as "not set", so a theme's pure black foreground fell back to the engine's
 * default light gray. Checked with ghostty-web's own parser so a library
 * upgrade that changes it shows up here.
 */
const parse = (color: string): number =>
  (Terminal.prototype as unknown as { parseColorToHex(c: string): number }).parseColorToHex.call({}, color);

describe('toGhosttyThemeColor', () => {
  it.each(['#000000', '#000', 'rgb(0, 0, 0)', 'rgb(0,0,0)', ' #000000 '])(
    'keeps pure black %s set in the engine config',
    (black) => {
      expect(parse(black.trim())).toBe(0);
      const value = toGhosttyThemeColor(black);
      expect(parse(value)).not.toBe(0);
      expect(parse(value)).toBe(0x010101);
    }
  );

  it('passes other colors through unchanged', () => {
    for (const color of ['#111111', '#1f2937', 'rgb(1, 0, 0)', 'rgba(255, 255, 255, 0.3)']) {
      expect(toGhosttyThemeColor(color)).toBe(color);
    }
  });
});

describe('readTerminalFont', () => {
  const vars = (values: Record<string, string>) => (name: string) => values[name] ?? '';

  it('keeps the default font when the theme sets nothing', () => {
    expect(readTerminalFont(vars({}))).toEqual(DEFAULT_TERMINAL_FONT);
  });

  it('reads a theme font, turning em letter spacing into pixels', () => {
    const font = readTerminalFont(vars({
      '--terminal-font-family': ' "SF Mono", monospace ',
      '--terminal-font-size': '12px',
      '--terminal-font-weight': '500',
      '--terminal-line-height': '1.25',
      '--terminal-letter-spacing': '-0.05em',
    }), null);
    expect(font.letterSpacing).toBeCloseTo(-0.6);
    expect(font).toMatchObject({
      fontFamily: '"SF Mono", monospace',
      fontSize: 12,
      fontWeight: '500',
      fontWeightBold: 'bold',
      lineHeight: 1.25,
    });
  });

  it('rejects invalid weights and canvas font families independently', () => {
    let current = '';
    const context = {
      get font() { return current; },
      set font(value: string) { if (!value.includes('12px Foo')) current = value; },
    };
    expect(readTerminalFont(vars({
      '--terminal-font-weight': 'medium',
      '--terminal-font-weight-bold': '500 italic',
      '--terminal-font-family': '12px Foo',
    }), context)).toEqual(DEFAULT_TERMINAL_FONT);
  });

  it.each(['1rem', '12%', '3pt'])('rejects unsupported spacing %s', raw => {
    expect(readTerminalFont(vars({ '--terminal-letter-spacing': raw })).letterSpacing).toBe(0);
  });

  it('batches six font changes into one measurement, fit and PTY resize', () => {
    const terminal = new Terminal({ ghostty: {} as never });
    const measure = vi.fn();
    const redraw = vi.fn();
    const renderer = Object.create(CanvasRenderer.prototype);
    renderer.measureFont = measure;
    Object.assign(terminal, { isOpen: true, renderer, handleFontChange: redraw });
    const fit = vi.fn(() => { terminal.cols = 65; terminal.rows = 20; });
    const resize = vi.fn();
    const font = { fontFamily: 'Mono', fontSize: 16, fontWeight: '500', fontWeightBold: '800', lineHeight: 1.2, letterSpacing: 1 };
    applyTerminalFont(terminal, font, fit, resize);
    applyTerminalFont(terminal, font, fit, resize);
    expect(terminal.options).toMatchObject(font);
    expect(renderer).toMatchObject(font);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(redraw).toHaveBeenCalledTimes(1);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(resize).toHaveBeenCalledTimes(1);
    expect(resize).toHaveBeenCalledWith(65, 20);
  });

  it.each([
    ['2px', '0.5', 6, 1],
    ['400', '10', 72, 3],
  ] as const)('clamps font size %s and line height %s before resolving em spacing', (size, height, fontSize, lineHeight) => {
    const font = readTerminalFont(vars({
      '--terminal-font-size': size,
      '--terminal-line-height': height,
      '--terminal-letter-spacing': '0.1em',
    }));
    expect(font).toMatchObject({ fontSize, lineHeight });
    expect(font.letterSpacing).toBeCloseTo(fontSize * 0.1);
  });

  it('ignores a size or line height that is not a positive number', () => {
    const font = readTerminalFont(vars({ '--terminal-font-size': 'large', '--terminal-line-height': '0' }));
    expect(font.fontSize).toBe(DEFAULT_TERMINAL_FONT.fontSize);
    expect(font.lineHeight).toBe(DEFAULT_TERMINAL_FONT.lineHeight);
  });
});

/**
 * The patch on ghostty-web (patches/ghostty-web@*.patch) adds fontWeight,
 * lineHeight and letterSpacing to its canvas renderer. A library upgrade that
 * drops the patch fails here instead of silently ignoring a theme's font.
 */
describe('ghostty-web cell metrics with a theme font', () => {
  async function measure(options: Record<string, unknown>) {
    const fonts: string[] = [];
    const ctx = {
      set font(value: string) { fonts.push(value); },
      measureText: () => ({ width: 7.2, actualBoundingBoxAscent: 9, actualBoundingBoxDescent: 3 }),
    };
    const original = globalThis.document;
    (globalThis as { document?: unknown }).document = { createElement: () => ({ getContext: () => ctx }) };
    try {
      const { CanvasRenderer } = await import('ghostty-web');
      const fake = { fontSize: 12, fontFamily: 'SF Mono', fontWeight: 'normal', lineHeight: 1, letterSpacing: 0, ...options };
      const metrics = (CanvasRenderer.prototype as unknown as { measureFont(): { width: number; height: number; baseline: number } })
        .measureFont.call(fake);
      return { metrics, font: fonts.at(-1) };
    } finally {
      (globalThis as { document?: unknown }).document = original;
    }
  }

  it('measures the plain font like the library does', async () => {
    const { metrics } = await measure({});
    expect(metrics).toEqual({ width: 8, height: 14, baseline: 10 });
  });

  it('applies weight, line height and letter spacing', async () => {
    const { metrics, font } = await measure({ fontWeight: '500', lineHeight: 1.25, letterSpacing: -0.6 });
    expect(font).toBe('500 12px SF Mono');
    // 14px natural height x 1.25 = 18 (rounded up), text centred: baseline moves down 2.
    expect(metrics).toEqual({ width: 7, height: 18, baseline: 12 });
  });
});
