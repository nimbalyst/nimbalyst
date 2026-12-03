// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Terminal } from 'ghostty-web';
import { toGhosttyThemeColor } from '../terminalTheme';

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
