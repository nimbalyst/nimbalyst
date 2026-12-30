// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  allowsAutoOpen,
  runQueueDriveAttempt,
  type QueueDriveAttemptDeps,
} from '../queueDriveAttempt';
import type { DriveReason } from '../QueueDriveService';

type FakeWindow = { id: number };

function createDeps(overrides: Partial<QueueDriveAttemptDeps<FakeWindow>> = {}) {
  const deps: QueueDriveAttemptDeps<FakeWindow> = {
    listPendingIds: vi.fn(async () => ['p1', 'p2']),
    isChainActive: vi.fn(() => false),
    isSessionBusy: vi.fn(() => false),
    resolveWindow: vi.fn(async () => ({ kind: 'window', window: { id: 1 }, opened: false }) as const),
    failAllPending: vi.fn(async () => 0),
    dispatch: vi.fn(async () => true),
    logInfo: vi.fn(),
    logWarn: vi.fn(),
    ...overrides,
  };
  return deps;
}

const run = (deps: QueueDriveAttemptDeps<FakeWindow>, reason: DriveReason = 'mobile-control') =>
  runQueueDriveAttempt(deps, { sessionId: 's1', workspacePath: '/ws', reason });

describe('runQueueDriveAttempt', () => {
  it('does not let a removed delegation auto-open a window for unrelated pending prompts', async () => {
    const deps = createDeps({ hasPendingProjectAsk: async () => false });
    await run(deps, 'project-ask');
    expect(deps.resolveWindow).toHaveBeenCalledWith('/ws', false);
  });
  it('never resolves a window when nothing is pending', async () => {
    const deps = createDeps({ listPendingIds: vi.fn(async () => []) });

    expect(await run(deps)).toEqual({ kind: 'nothing-pending' });
    // Resolving would auto-open a project window for an empty queue.
    expect(deps.resolveWindow).not.toHaveBeenCalled();
  });

  it('dispatches the oldest pending prompt through the resolved window', async () => {
    const deps = createDeps();

    expect(await run(deps)).toEqual({ kind: 'dispatched', promptId: 'p1' });
    expect(deps.dispatch).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's1',
      workspacePath: '/ws',
      window: { id: 1 },
      reason: 'mobile-control',
    });
  });

  // A Claude Code turn that has answered but is draining a background shell
  // holds both the chain guard and the running state for up to 30 minutes.
  // Its live query can take the follow-up, so the prompt must not wait.
  it('dispatches into a turn that is only draining background tasks', async () => {
    const deps = createDeps({
      isChainActive: vi.fn(() => true),
      isSessionBusy: vi.fn(() => true),
      canDispatchIntoDrain: vi.fn(() => true),
    });

    expect(await run(deps, 'renderer-trigger')).toEqual({ kind: 'dispatched', promptId: 'p1' });
  });

  it.each([
    ['a queued chain is already running', { isChainActive: vi.fn(() => true) }],
    ['the session is mid-turn', { isSessionBusy: vi.fn(() => true) }],
  ])('defers as session-busy when %s, without touching a window', async (_label, override) => {
    const deps = createDeps(override);

    expect(await run(deps)).toEqual({ kind: 'deferred', reason: 'session-busy' });
    expect(deps.resolveWindow).not.toHaveBeenCalled();
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  // NIM-7512: a turn blocked on a question reports `waiting_for_input`, and if it
  // went straight to the tool call it never set `isStreaming`, so it looked idle.
  // Dispatching then started a human turn that superseded the question.
  it('holds the queue while the turn waits on an unanswered question, even into a drain', async () => {
    const deps = createDeps({
      isAwaitingUserInput: vi.fn(() => true),
      canDispatchIntoDrain: vi.fn(() => true),
    });

    expect(await run(deps, 'renderer-trigger')).toEqual({ kind: 'deferred', reason: 'session-busy' });
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it('lets an explicit send-now go out past an unanswered question', async () => {
    const deps = createDeps({ isAwaitingUserInput: vi.fn(() => true) });

    expect(await run(deps, 'send-now')).toEqual({ kind: 'dispatched', promptId: 'p1' });
  });

  // #1682: a prompt landing mid-commit makes the SDK report a rejection while the commit lands.
  it('holds even a send-now while a commit proposal call is in flight', async () => {
    const deps = createDeps({ isCommitProposalInFlight: vi.fn(() => true), canDispatchIntoDrain: vi.fn(() => true) });

    expect(await run(deps, 'send-now')).toEqual({ kind: 'deferred', reason: 'session-busy' });
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it('holds a report if the parent starts waiting for input during window resolution', async () => {
    let waiting = false;
    const deps = createDeps({
      isAwaitingUserInput: () => waiting,
      resolveWindow: async () => {
        waiting = true;
        return { kind: 'window', window: { id: 1 }, opened: false };
      },
    });
    expect(await run(deps, 'held-report')).toEqual({ kind: 'deferred', reason: 'session-busy' });
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  // #2341: a routine deferral is expected backpressure, not a warning. The
  // returned reason stays 'session-busy', and the info log names which check
  // held the queue.
  it.each<[string, Partial<QueueDriveAttemptDeps<FakeWindow>>]>([
    ['awaiting-user-input', { isAwaitingUserInput: () => true }],
    ['commit-in-flight', { isCommitProposalInFlight: () => true }],
    ['session-busy', { isChainActive: () => true }],
  ])('logs %s as info when it defers as session-busy', async (condition, override) => {
    const deps = createDeps(override);

    expect(await run(deps, 'renderer-trigger')).toEqual({ kind: 'deferred', reason: 'session-busy' });
    expect(deps.resolveWindow).not.toHaveBeenCalled();
    expect(deps.logInfo).toHaveBeenCalledWith(expect.stringContaining(condition));
    expect(deps.logWarn).not.toHaveBeenCalled();
  });

  it('test_edge_logs_the_held_report_deferral_as_info_not_warning', async () => {
    let waiting = false;
    const deps = createDeps({
      isAwaitingUserInput: () => waiting,
      resolveWindow: async () => {
        waiting = true;
        return { kind: 'window', window: { id: 1 }, opened: false };
      },
    });

    expect(await run(deps, 'held-report')).toEqual({ kind: 'deferred', reason: 'session-busy' });
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(deps.logInfo).toHaveBeenCalledWith(expect.stringContaining('awaiting-user-input'));
    expect(deps.logWarn).not.toHaveBeenCalled();
  });

  it('test_edge_defers_without_crashing_when_logInfo_is_not_supplied', async () => {
    const deps = createDeps({ isChainActive: () => true });
    delete deps.logInfo;

    expect(await run(deps)).toEqual({ kind: 'deferred', reason: 'session-busy' });
    expect(deps.logWarn).not.toHaveBeenCalled();
  });

  it('test_edge_keeps_warning_when_the_workspace_is_missing', async () => {
    const deps = createDeps({
      resolveWindow: vi.fn(async () => ({ kind: 'terminal', reason: 'workspace-missing' }) as const),
      failAllPending: vi.fn(async () => 1),
    });

    expect(await run(deps)).toEqual({ kind: 'failed', reason: 'workspace-missing' });
    expect(deps.logWarn).toHaveBeenCalledWith(expect.stringContaining('workspace missing'));
    expect(deps.logInfo).not.toHaveBeenCalled();
  });

  it('defers as no-window rather than dropping the prompt', async () => {
    const deps = createDeps({
      resolveWindow: vi.fn(async () => ({ kind: 'deferred', reason: 'no-window' }) as const),
    });

    expect(await run(deps)).toEqual({ kind: 'deferred', reason: 'no-window' });
    expect(deps.dispatch).not.toHaveBeenCalled();
    expect(deps.failAllPending).not.toHaveBeenCalled();
  });

  it('fails every pending row with an actionable message when the project folder is gone', async () => {
    const deps = createDeps({
      resolveWindow: vi.fn(async () => ({ kind: 'terminal', reason: 'workspace-missing' }) as const),
      failAllPending: vi.fn(async () => 2),
    });

    expect(await run(deps)).toEqual({ kind: 'failed', reason: 'workspace-missing' });
    expect(deps.failAllPending).toHaveBeenCalledExactlyOnceWith(
      's1',
      'Project folder is no longer available at /ws',
    );
  });

  it('defers when the dispatcher declines but rows are still pending', async () => {
    const deps = createDeps({ dispatch: vi.fn(async () => false) });

    expect(await run(deps)).toEqual({ kind: 'deferred', reason: 'session-busy' });
  });

  it('reports nothing-pending when the declined row was claimed by someone else', async () => {
    const listPendingIds = vi
      .fn<() => Promise<string[]>>()
      .mockResolvedValueOnce(['p1'])
      .mockResolvedValueOnce([]);
    const deps = createDeps({ listPendingIds, dispatch: vi.fn(async () => false) });

    expect(await run(deps)).toEqual({ kind: 'nothing-pending' });
  });

  it('only lets a remote-originated delivery open a window', () => {
    expect(allowsAutoOpen('mobile-control')).toBe(true);
    expect(allowsAutoOpen('mobile-index')).toBe(true);
    expect(allowsAutoOpen('project-ask')).toBe(true);
    expect(allowsAutoOpen('meta-agent')).toBe(false);
    // Boot recovery would race window restore; a wakeup keeps its existing
    // "wait for the user to open the project" contract.
    expect(allowsAutoOpen('boot-recovery')).toBe(false);
    expect(allowsAutoOpen('wakeup')).toBe(false);
    expect(allowsAutoOpen('safety-sweep')).toBe(false);
  });
});
