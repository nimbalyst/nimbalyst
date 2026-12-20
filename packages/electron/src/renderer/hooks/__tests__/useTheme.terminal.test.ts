// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { applyThemeToDOM } from '../useTheme';

vi.mock('@nimbalyst/runtime/store', () => ({}));
vi.mock('@nimbalyst/runtime', () => ({
  getBaseThemeColors: () => ({}),
  getTheme: () => undefined,
}));
vi.mock('../../utils/windowChrome', () => ({ reportResolvedTitleBarColors: vi.fn() }));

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
    await applyThemeToDOM('light');
    for (const key of Object.keys(colors)) expect(style.getPropertyValue('--' + key)).toBe('');
  } finally {
    vi.unstubAllGlobals();
  }
});
