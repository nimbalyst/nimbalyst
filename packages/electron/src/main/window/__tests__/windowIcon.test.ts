// @vitest-environment node
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveWindowIconPath } from '../windowIcon';

describe('window icon lookup', () => {
  const root = join('resources', 'app.asar');
  const png = join(root, 'icon.png');
  const ico = join(root, 'icon.ico');
  const logo = join(root, 'nimbalyst-logo.png');

  it('prefers the Windows ICO only in packaged Windows builds', () => {
    const exists = (path: string) => path === ico || path === png;
    expect(resolveWindowIconPath(root, 'win32', true, exists)).toBe(ico);
    expect(resolveWindowIconPath(root, 'win32', false, exists)).toBe(png);
    expect(resolveWindowIconPath(root, 'darwin', true, exists)).toBe(png);
    expect(resolveWindowIconPath(root, 'linux', true, exists)).toBe(png);
  });

  it('falls back to the existing PNG, then the logo, then the system default', () => {
    expect(resolveWindowIconPath(root, 'win32', true, p => p === png || p === logo)).toBe(png);
    expect(resolveWindowIconPath(root, 'win32', true, p => p === logo)).toBe(logo);
    expect(resolveWindowIconPath(root, 'win32', true, () => false)).toBeUndefined();
  });
});
