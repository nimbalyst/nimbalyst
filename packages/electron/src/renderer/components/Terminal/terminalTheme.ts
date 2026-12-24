import type { Terminal } from 'ghostty-web';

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
export function readTerminalFont(
  getVar: (name: string) => string,
  context?: Pick<CanvasRenderingContext2D, 'font'> | null,
): TerminalFont {
  const value = (name: string) => getVar(name).trim();
  const size = positiveNumber(value('--terminal-font-size').replace(/px$/i, '')) ?? DEFAULT_TERMINAL_FONT.fontSize;
  const fontSize = Math.min(72, Math.max(6, size));
  const height = positiveNumber(value('--terminal-line-height')) ?? DEFAULT_TERMINAL_FONT.lineHeight;
  const family = value('--terminal-font-family');
  const validFont = (weight: string, name: string) => {
    if (context === undefined && typeof document !== 'undefined') {
      context = document.createElement('canvas').getContext('2d');
    }
    if (!context) return true;
    // Invalid canvas assignments leave the previous value untouched.
    context.font = fontSize === 1 ? '2px serif' : '1px serif';
    const sentinel = context.font;
    context.font = `${weight} ${fontSize}px ${name}`;
    return context.font !== sentinel;
  };
  const fontFamily = family && validFont('normal', family) ? family : DEFAULT_TERMINAL_FONT.fontFamily;
  const weight = (raw: string, fallback: string) => {
    const valid = /^(normal|bold|lighter|bolder)$/i.test(raw) ||
      (/^\d+(?:\.\d+)?$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 1000);
    return valid && validFont(raw, fontFamily) ? raw : fallback;
  };
  return {
    fontFamily,
    fontSize,
    fontWeight: weight(value('--terminal-font-weight'), DEFAULT_TERMINAL_FONT.fontWeight),
    fontWeightBold: weight(value('--terminal-font-weight-bold'), DEFAULT_TERMINAL_FONT.fontWeightBold),
    lineHeight: Math.min(3, Math.max(1, height)),
    letterSpacing: letterSpacingPx(value('--terminal-letter-spacing'), fontSize),
  };
}

function positiveNumber(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function letterSpacingPx(raw: string, fontSize: number): number {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|em)?$/i.exec(raw);
  if (!match) return DEFAULT_TERMINAL_FONT.letterSpacing;
  const px = Number(match[1]) * (match[2]?.toLowerCase() === 'em' ? fontSize : 1);
  return Number.isFinite(px) ? px : DEFAULT_TERMINAL_FONT.letterSpacing;
}

export function applyTerminalFont(
  terminal: Terminal,
  font: TerminalFont,
  fit: () => void,
  resize: (cols: number, rows: number) => void,
): void {
  if ((Object.keys(font) as (keyof TerminalFont)[]).every(key => terminal.options[key] === font[key])) return;
  const { cols, rows } = terminal;
  terminal.setFontOptions(font);
  fit();
  if (terminal.cols !== cols || terminal.rows !== rows) resize(terminal.cols, terminal.rows);
}
