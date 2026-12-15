// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAppSetting = vi.hoisted(() => vi.fn());
vi.mock('../../utils/store', () => ({ getAppSetting }));
vi.mock('../WindowsPathResolver', () => ({ findExecutableInWindowsPath: vi.fn(), getEnhancedWindowsPath: vi.fn(() => '') }));

import { ShellDetector, type ShellInfo } from '../ShellDetector';

const shell = (provider: ShellInfo['provider']): ShellInfo => ({
  path: `C:\\${provider}.exe`, name: String(provider), args: [], provider, bootstrapMode: 'none', cwdMode: 'native',
});

// The Antigravity CLI install types PowerShell syntax (`irm ... | iex`), so its
// terminal must be PowerShell even when the user's default is Git Bash.
describe('ShellDetector.getWindowsPowerShell', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    getAppSetting.mockReturnValue('git-bash');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('prefers pwsh, while ordinary terminals keep the Git Bash preference', () => {
    vi.spyOn(ShellDetector as any, 'detectWindowsShells').mockReturnValue([shell('git-bash'), shell('powershell'), shell('pwsh')]);
    expect(ShellDetector.getDefaultShell().provider).toBe('git-bash');
    expect(ShellDetector.getWindowsPowerShell()?.provider).toBe('pwsh');
  });

  it('falls back to Windows PowerShell without pwsh', () => {
    vi.spyOn(ShellDetector as any, 'detectWindowsShells').mockReturnValue([shell('git-bash'), shell('powershell'), shell('cmd')]);
    expect(ShellDetector.getWindowsPowerShell()?.provider).toBe('powershell');
  });

  it('is null off Windows', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(ShellDetector.getWindowsPowerShell()).toBeNull();
  });
});
