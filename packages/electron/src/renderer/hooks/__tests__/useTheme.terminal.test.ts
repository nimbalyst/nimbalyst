// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { lightThemeColors, darkThemeColors } from '@nimbalyst/runtime/editor/themes/palette';
import { applyThemeToDOM } from '../useTheme';

vi.mock('@nimbalyst/runtime/editor/themes/registry', () => ({ getTheme: () => undefined }));

it('applies all terminal font keys from a file theme and clears them on a built-in theme', async () => {
  const colors = {
    'terminal-font-family': 'Mono', 'terminal-font-size': '15px',
    'terminal-font-weight': '500', 'terminal-font-weight-bold': '800',
    'terminal-line-height': '1.2', 'terminal-letter-spacing': '1px',
  };
  vi.stubGlobal('electronAPI', { invoke: async () => ({ colors, name: 'Custom', isDark: true }) });
  try {
    const style = document.documentElement.style;
    await applyThemeToDOM('custom');
    for (const [key, value] of Object.entries(colors)) expect(style.getPropertyValue('--' + key)).toBe(value);
    expect(style.getPropertyValue('--terminal-fg')).toBe(darkThemeColors['terminal-fg']);
    await applyThemeToDOM('light');
    expect(style.getPropertyValue('--terminal-fg')).toBe(lightThemeColors['terminal-fg']);
    expect(style.getPropertyValue('--nim-bg')).toBe(lightThemeColors.bg);
    for (const key of Object.keys(colors)) expect(style.getPropertyValue('--' + key)).toBe('');
  } finally {
    vi.unstubAllGlobals();
  }
});
