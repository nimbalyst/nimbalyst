// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());
const manager = vi.hoisted(() => ({ createTerminal: vi.fn(), getTerminalInfo: vi.fn() }));
const gitBash = vi.hoisted(() => ({ path: 'C:\\Git\\bin\\bash.exe', name: 'git-bash', args: [] }));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, clipboard: {} }));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler),
}));
vi.mock('../../services/ShellDetector', () => ({ ShellDetector: { getAvailableShells: () => [gitBash] } }));
vi.mock('../../services/TerminalSessionManager', () => ({ getTerminalSessionManager: () => manager }));
vi.mock('../../services/terminalPendingCommand', () => ({}));
vi.mock('../../services/shellEnvironment', () => ({ getEnhancedPath: () => '' }));
vi.mock('../../extensions/backendTerminals', () => ({ installBackendTerminalsHost: vi.fn() }));
vi.mock('../../services/ai/claudeCliLauncherSingleton', () => ({}));
vi.mock('../../services/ai/claudeCliSubmitSingleton', () => ({}));
vi.mock('../../services/ai/claudeCliModelSwitch', () => ({}));
vi.mock('../../services/ai/claudeCliTurnTracker', () => ({}));
vi.mock('../../services/analytics/AnalyticsService', () => ({
  AnalyticsService: { getInstance: () => ({ sendEvent: vi.fn() }) },
}));
vi.mock('../../utils/terminalStore', () => ({
  createTerminalInstance: vi.fn(),
  getWorkspaceTerminalState: vi.fn(),
  insertTerminalInstance: vi.fn(),
  updateTerminalInstance: vi.fn(),
  deleteTerminalInstance: vi.fn(),
  setActiveTerminal: vi.fn(),
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => null }));
vi.mock('../../services/WorktreeStore', () => ({}));

import { registerTerminalHandlers } from '../TerminalHandlers';

registerTerminalHandlers();
const create = (shellPath: string) =>
  handlers.get('terminal:create')!({}, { workspacePath: 'C:\\proj', shellPath });

describe('terminal:create with a picked shell', () => {
  beforeEach(() => manager.createTerminal.mockReset());

  it('starts the detected shell', async () => {
    expect((await create(gitBash.path)).success).toBe(true);
    expect(manager.createTerminal).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ shell: gitBash }));
  });

  it('refuses a path that was not detected', async () => {
    expect((await create('C:\\temp\\evil.exe')).success).toBe(false);
    expect(manager.createTerminal).not.toHaveBeenCalled();
  });
});
