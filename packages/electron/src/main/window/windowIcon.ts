import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Use the same app root as electron-builder's files list, including in an ASAR. */
export function resolveWindowIconPath(
  appPath: string,
  platform: NodeJS.Platform,
  packaged: boolean,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const names = ['icon.png', 'nimbalyst-logo.png'];
  if (platform === 'win32' && packaged) names.unshift('icon.ico');
  return names.map(name => join(appPath, name)).find(path => exists(path));
}
