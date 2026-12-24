// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { authorizedPendingProjectPrompts, setProjectPromptPermission, PROJECT_TASK_REVOKED } from '../projectPromptPermission';
import { flushNextClaudeCliQueuedPrompt } from '../../ai/claudeCliQueueFlush';
import { SessionProcessingGuard, tryClaimAndDispatchNextQueuedPrompt } from '../../ai/queuedPromptDispatcher';
import { runQueueDriveAttempt } from '../../ai/queueDriveAttempt';

const task = { id: 'task', prompt: 'follow up', documentContext: { promptProvenance: { actor: 'agent', origin: 'project-question', originSessionId: 'hub' } } } as const;
const store = () => ({ listPending: vi.fn(async () => [task]), claim: vi.fn(async () => task), fail: vi.fn(async () => {}), complete: vi.fn(async () => {}) });

it('keeps boot tasks pending until the permission policy is installed', async () => {
  const queue = store();
  await expect(authorizedPendingProjectPrompts('target', queue)).rejects.toThrow('not ready');
  expect(queue.fail).not.toHaveBeenCalled();
  expect(queue.claim).not.toHaveBeenCalled();
  setProjectPromptPermission(async () => () => true, async () => {});
  expect(await authorizedPendingProjectPrompts('target', queue)).toEqual([task]);
});

it('fails revoked pending tasks before opening the target, leaving ordinary prompts and reports alone', async () => {
  const rejected = vi.fn(async () => {});
  setProjectPromptPermission(async () => () => false, rejected);
  const queue = store();
  const resolveWindow = vi.fn(async () => ({ kind: 'window' as const, window: {}, opened: true }));
  expect(await runQueueDriveAttempt({
    listPendingIds: async id => (await authorizedPendingProjectPrompts(id, queue)).map(row => row.id),
    isChainActive: () => false, isSessionBusy: () => false, resolveWindow,
    failAllPending: async () => 0, dispatch: vi.fn(async () => true), logWarn: vi.fn(),
  }, { sessionId: 'target', workspacePath: '/target', reason: 'project-ask' })).toEqual({ kind: 'nothing-pending' });
  expect(resolveWindow).not.toHaveBeenCalled();
  expect(queue.fail).toHaveBeenCalledWith('task', PROJECT_TASK_REVOKED);
  expect(rejected).toHaveBeenCalledWith('target');
  const ordinary = { id: 'user' };
  const report = { id: 'report', documentContext: { promptProvenance: { origin: 'project-answer' } } };
  expect(await authorizedPendingProjectPrompts('target', { ...queue, listPending: async () => [ordinary, report] })).toEqual([ordinary, report]);
});

it('refuses a revoked follow-up in the normal dispatcher before claiming or sending', async () => {
  setProjectPromptPermission(async () => () => false, async () => {});
  const queue = store();
  const send = vi.fn(async () => ({ content: '' }));
  expect(await tryClaimAndDispatchNextQueuedPrompt({
    queueStore: queue, startSession: vi.fn(async () => {}), sendMessageHandler: send,
    continueQueuedPromptChain: vi.fn(async () => {}), logError: vi.fn(), logInfo: vi.fn(), onPromptClaimed: vi.fn(),
    processingSet: new SessionProcessingGuard(), sessionId: 'target', workspacePath: '/target', source: 'test',
    targetWindow: { isDestroyed: () => false } as any,
  })).toBe(false);
  expect(queue.claim).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(queue.fail).toHaveBeenCalledWith('task', PROJECT_TASK_REVOKED);
});

it.each(['before claim', 'before first byte'])('refuses a revoked CLI follow-up %s', async phase => {
  let allowed = phase !== 'before claim';
  setProjectPromptPermission(async () => () => allowed, async () => {});
  const queue = store();
  const submit = vi.fn(async (input: any) => {
    allowed = false;
    expect(input.beforeFirstByte()).toBe('stopped');
    return { submitted: false, stopped: true };
  });
  expect(await flushNextClaudeCliQueuedPrompt({ sessionId: 'target', workspacePath: '/target' }, { ...queue, submit })).toBe(false);
  expect(queue.fail).toHaveBeenCalledWith('task', PROJECT_TASK_REVOKED);
  expect(queue.complete).not.toHaveBeenCalled();
  expect(submit).toHaveBeenCalledTimes(phase === 'before claim' ? 0 : 1);
});

it('continues a CLI queue to the ordinary prompt behind a revoked task', async () => {
  setProjectPromptPermission(async () => () => false, async () => {});
  const user = { id: 'user', prompt: 'My prompt' };
  const queue = { ...store(), listPending: async () => [task, user], claim: vi.fn(async (id: string) => id === 'user' ? user : task) };
  const submit = vi.fn(async () => ({ submitted: true }));
  expect(await flushNextClaudeCliQueuedPrompt({ sessionId: 'target', workspacePath: '/target' }, { ...queue, submit })).toBe(true);
  expect(queue.fail).toHaveBeenCalledWith('task', PROJECT_TASK_REVOKED);
  expect(queue.complete).toHaveBeenCalledWith('user');
  expect(submit).toHaveBeenCalledOnce();
});
