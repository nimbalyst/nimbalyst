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
