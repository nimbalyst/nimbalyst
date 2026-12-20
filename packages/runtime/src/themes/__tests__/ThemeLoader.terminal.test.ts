// @vitest-environment node
import { expect, it } from 'vitest';
import { ThemeLoader, type ThemePlatformService } from '../ThemeLoader';

it('accepts terminal font settings without treating them as colors or unknown keys', async () => {
  const loader = new ThemeLoader({ readDirectory: async () => [] } as unknown as ThemePlatformService);
  const result = await loader.validateTheme('custom', {
    id: 'custom', name: 'Custom', version: '1.0.0', isDark: false,
    colors: {
      'terminal-font-family': 'Mono', 'terminal-font-size': '14px',
      'terminal-font-weight': '500', 'terminal-font-weight-bold': '800',
      'terminal-line-height': '1.25', 'terminal-letter-spacing': '0.1em',
    },
  });
  expect(result.valid).toBe(true);
  expect(result.warnings).toEqual([]);
});
