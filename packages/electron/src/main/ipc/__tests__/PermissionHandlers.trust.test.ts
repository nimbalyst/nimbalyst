// @vitest-environment node
/**
 * Granting workspace trust must retry backend modules parked in
 * `awaiting-trust` (#1767). Without the retry their tools stay unavailable
 * until the workspace is reopened.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
const retryBackendModulesAwaitingTrust = vi.fn(async () => {});
const getPermissionMode = vi.fn();

vi.mock('electron', () => ({
  dialog: {},
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ClaudeCodeProvider: { applyPermissionChange: async () => {} },
}));
vi.mock('../../services/PermissionService', () => ({
  getPermissionService: () => ({
    trustWorkspace: vi.fn(),
    setPermissionMode: vi.fn(),
    getPermissionMode,
  }),
  resolveWorkspacePathForPermissions: async (p: string) => p,
}));
vi.mock('../../services/ClaudeSettingsManager', () => ({
  ClaudeSettingsManager: { getInstance: () => ({ getEffectiveSettings: async () => ({ permissions: { allow: [] } }) }) },
}));
vi.mock('../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } },
}));
vi.mock('../../extensions/backendModuleLifecycle', () => ({
  getDefaultBackendModuleLifecycleDeps: () => ({}),
  retryBackendModulesAwaitingTrust: (...args: unknown[]) => retryBackendModulesAwaitingTrust(...(args as [])),
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, handler: (...args: any[]) => Promise<unknown>) => handlers.set(channel, handler),
  safeOn: vi.fn(),
}));
vi.mock('../../utils/workspaceDetection', () => ({
  resolveProjectPath: (p: string) => p,
  isWorktreePath: () => false,
}));
vi.mock('../../utils/dialogPaths', () => ({
  getDialogDefaultPath: vi.fn(),
  rememberDialogSelection: vi.fn(),
}));

const inbound = vi.hoisted(() => ({
  getProjectOrchestration: vi.fn(() => ({ project: '/ws/asking', targets: [] })),
  setOrchestrationProject: vi.fn(async () => {}),
  getInboundProjects: vi.fn(async () => ['/ws/asking']),
  addInboundProject: vi.fn(async () => {}),
  removeInboundProject: vi.fn(async () => {}),
  clearInboundProjects: vi.fn(async () => {}),
}));
vi.mock('../../services/agentInboundProjects', () => inbound);

import { registerPermissionHandlers } from '../PermissionHandlers';

describe('PermissionHandlers trust retries backend modules', () => {
  it('lets the settings UI select or disable the central project', async () => {
    await handlers.get('permissions:setOrchestrationProject')!({}, '/ws/central');
    expect(inbound.setOrchestrationProject).toHaveBeenCalledWith('/ws/central');
    await handlers.get('permissions:setOrchestrationProject')!({}, null);
    expect(inbound.setOrchestrationProject).toHaveBeenCalledWith(null);
  });
  beforeEach(() => {
    handlers.clear();
    retryBackendModulesAwaitingTrust.mockClear();
    registerPermissionHandlers();
  });

  it('permissions:trustWorkspace retries modules awaiting trust', async () => {
    await handlers.get('permissions:trustWorkspace')!({}, '/ws/a');
    expect(retryBackendModulesAwaitingTrust).toHaveBeenCalledTimes(1);
  });

  it('permissions:setPermissionMode retries only when the workspace ends up trusted', async () => {
    getPermissionMode.mockReturnValueOnce(null);
    await handlers.get('permissions:setPermissionMode')!({}, '/ws/a', 'ask');
    expect(retryBackendModulesAwaitingTrust).not.toHaveBeenCalled();

    getPermissionMode.mockReturnValueOnce('bypass-all');
    await handlers.get('permissions:setPermissionMode')!({}, '/ws/a', 'bypass-all');
    expect(retryBackendModulesAwaitingTrust).toHaveBeenCalledTimes(1);
  });

  it('changes which projects may ask this one, and clears them on a reset', async () => {
    await handlers.get('permissions:addInboundProject')!({}, '/ws/a', '/ws/asking');
    expect(inbound.addInboundProject).toHaveBeenCalledWith('/ws/a', '/ws/asking');
    await handlers.get('permissions:removeInboundProject')!({}, '/ws/a', '/ws/asking');
    expect(inbound.removeInboundProject).toHaveBeenCalledWith('/ws/a', '/ws/asking');
    await expect(handlers.get('permissions:addInboundProject')!({}, '', '/ws/asking')).rejects.toThrow('workspacePath');
    await expect(handlers.get('permissions:addInboundProject')!({}, '/ws/a', '')).rejects.toThrow('projectPath');
    await handlers.get('permissions:resetToDefaults')!({}, '/ws/a');
    expect(inbound.clearInboundProjects).toHaveBeenCalledWith('/ws/a');
  });
});
