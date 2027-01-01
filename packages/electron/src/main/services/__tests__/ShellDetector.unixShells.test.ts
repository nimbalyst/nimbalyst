// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsMock = vi.hoisted(() => ({ existsSync: vi.fn(), readFileSync: vi.fn() }));
vi.mock('fs', () => fsMock);
vi.mock('../../utils/store', () => ({ getAppSetting: vi.fn() }));
vi.mock('../WindowsPathResolver', () => ({ findExecutableInWindowsPath: vi.fn(), getEnhancedWindowsPath: vi.fn(() => '') }));

import { ShellDetector } from '../ShellDetector';

describe('ShellDetector.getAvailableShells on Unix', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.stubEnv('SHELL', '/usr/bin/zsh');
    fsMock.existsSync.mockImplementation((p: string) => p !== '/usr/bin/fish');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('lists the default shell first, then installed /etc/shells entries once per name', () => {
    fsMock.readFileSync.mockReturnValue(
      '# shells\n/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/zsh\n/usr/bin/fish\n/usr/sbin/nologin\n'
    );
    const shells = ShellDetector.getAvailableShells();
    expect(shells.map((s) => s.path)).toEqual(['/usr/bin/zsh', '/bin/sh', '/bin/bash']);
  });

  it('keeps the default shell when /etc/shells cannot be read', () => {
    fsMock.readFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(ShellDetector.getAvailableShells().map((s) => s.name)).toEqual(['zsh']);
  });
});
