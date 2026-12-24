// @vitest-environment node
import { expect, it, vi } from 'vitest';

vi.mock('../../RepositoryManager', () => ({ getQueuedPromptsStore: vi.fn() }));
vi.mock('../../PermissionService', () => ({ getPermissionService: vi.fn(), resolveWorkspacePathForPermissions: vi.fn() }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: {} }));

import { selectAskModel } from '../startProjectAskService';

it('runs on the asking session\'s model, unless the asked project has that provider turned off', () => {
  const source = { provider: 'openai-codex', model: 'openai-codex:gpt-5.5' };
  expect(selectAskModel(source, 'claude-code:sonnet', () => true)).toEqual(source);
  expect(selectAskModel(source, 'claude-code:sonnet', (p) => p !== 'openai-codex')).toEqual({ provider: 'claude-code', model: 'claude-code:sonnet' });
  expect(() => selectAskModel(source, undefined, () => false)).toThrow('turned on');
});
