/**
 * ghostty-web packs each terminal theme color into 0xRRGGBB for its engine,
 * and the engine reads 0 as "not set", so pure black fell back to the
 * engine's default light gray (#2078). One step above black is visually the
 * same and survives the conversion.
 */
const PURE_BLACK = /^(?:#000(?:000)?|rgb\(\s*0\s*,\s*0\s*,\s*0\s*\))$/i;

export function toGhosttyThemeColor(color: string): string {
  return PURE_BLACK.test(color.trim()) ? '#010101' : color;
}

export interface TerminalFont {
  fontFamily: string;
  fontSize: number;
  fontWeight: string;
  fontWeightBold: string;
  lineHeight: number;
  letterSpacing: number;
}

export const DEFAULT_TERMINAL_FONT: TerminalFont = {
  fontFamily: '"SF Mono", Monaco, "Courier New", monospace',
  fontSize: 13,
  fontWeight: 'normal',
  fontWeightBold: 'bold',
  lineHeight: 1,
  letterSpacing: 0,
};

/**
 * The terminal font from a theme's CSS variables, beside the `--terminal-*`
 * colors: `--terminal-font-family`, `--terminal-font-size` (px),
 * `--terminal-font-weight`, `--terminal-font-weight-bold`,
 * `--terminal-line-height` (a multiple, like CSS `line-height: 1.25`) and
 * `--terminal-letter-spacing` (px or em). The terminal draws on a canvas, so
 * ordinary CSS cannot reach its text. Unset or unreadable values keep the default.
 */
export function readTerminalFont(getVar: (name: string) => string): TerminalFont {
  const value = (name: string) => getVar(name).trim();
  const fontSize = positiveNumber(value('--terminal-font-size')) ?? DEFAULT_TERMINAL_FONT.fontSize;
  return {
    fontFamily: value('--terminal-font-family') || DEFAULT_TERMINAL_FONT.fontFamily,
    fontSize,
    fontWeight: value('--terminal-font-weight') || DEFAULT_TERMINAL_FONT.fontWeight,
    fontWeightBold: value('--terminal-font-weight-bold') || DEFAULT_TERMINAL_FONT.fontWeightBold,
    lineHeight: positiveNumber(value('--terminal-line-height')) ?? DEFAULT_TERMINAL_FONT.lineHeight,
    letterSpacing: letterSpacingPx(value('--terminal-letter-spacing'), fontSize),
  };
}

function positiveNumber(raw: string): number | undefined {
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function letterSpacingPx(raw: string, fontSize: number): number {
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return DEFAULT_TERMINAL_FONT.letterSpacing;
  return /em$/i.test(raw) ? n * fontSize : n;
}
