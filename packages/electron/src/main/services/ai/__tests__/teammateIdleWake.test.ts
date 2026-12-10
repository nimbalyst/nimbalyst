// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTeammateIdleWakeListener, type TeammateIdleWakeDeps } from '../teammateIdleWake';
import { createHeldIdleWakeRelease, deferIdleWakeMessage, peekDeferredIdleWakeMessages, resetDeferredIdleWakes } from '../idleWakeGating';

const OWNER = '/repo';
const ADOPTED_WORKTREE = '/repo_worktrees/landing-pr';

function setup(overrides: Partial<TeammateIdleWakeDeps> = {}) {
  const window = { isDestroyed: () => false };
  const deps: TeammateIdleWakeDeps = {
    isSessionActive: () => true,
    startSession: vi.fn(async () => {}),
    endSession: vi.fn(async () => {}),
    isBlockedOnUser: () => false,
    holdForUser: vi.fn(),
    // The turn cd'd into a worktree Nimbalyst did not create, so its path was
    // adopted in memory only; the session row still belongs to OWNER.
    turnWorkspacePath: () => ADOPTED_WORKTREE,
    resolveOwnerWorkspacePath: async () => OWNER,
    findWindow: () => window,
    sendMessage: vi.fn(async () => {}),
    defer: (fn) => fn(),
    logInfo: () => {},
    logWarn: () => {},
    logError: () => {},
    ...overrides,
  };
  return { deps, wake: createTeammateIdleWakeListener(deps) };
}

describe('teammate idle wake', () => {
  it('wakes with the workspace that owns the session, not a worktree adopted mid-turn', async () => {
    const { deps, wake } = setup();
    await wake({ sessionId: 's1', message: 'background task finished' });
    await vi.waitFor(() => expect(deps.sendMessage).toHaveBeenCalled());

    expect(deps.sendMessage).toHaveBeenCalledWith(expect.anything(), 'background task finished', 's1', OWNER);
    expect(deps.startSession).toHaveBeenCalledWith({ sessionId: 's1', workspacePath: OWNER });
  });

  it('does not leave the session marked running when the wake cannot be delivered', async () => {
    const failed = setup({ sendMessage: vi.fn(async () => { throw new Error('Session s1 not found'); }) });
    await failed.wake({ sessionId: 's1', message: 'x' });
    await vi.waitFor(() => expect(failed.deps.endSession).toHaveBeenCalledWith('s1'));

    const noWindow = setup({ findWindow: () => null });
    await noWindow.wake({ sessionId: 's1', message: 'x' });
    expect(noWindow.deps.endSession).toHaveBeenCalledWith('s1');
    expect(noWindow.deps.sendMessage).not.toHaveBeenCalled();
  });

  it('holds the wake while the lead is waiting on the user, instead of starting a turn', async () => {
    const { deps, wake } = setup({ isBlockedOnUser: () => true });
    expect(await wake({ sessionId: 's1', message: 'background task finished' })).toBe('held');

    expect(deps.holdForUser).toHaveBeenCalledWith('s1', 'background task finished');
    expect(deps.startSession).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it('tells the provider when a wake is dropped for an ended session, so it stops waiting for that turn', async () => {
    const onDropped = vi.fn();
    const { deps, wake } = setup({ isSessionActive: () => false, onDropped });
    expect(await wake({ sessionId: 's1', message: 'background task finished' })).toBe('dropped');
    expect(onDropped).toHaveBeenCalledWith('s1');
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });
});

// #2079: a background task that settles while the lead is mid-turn used to
// start a second send beside that turn. The send replaced the running request,
// and its in-flight tool calls came back as "the user doesn't want to take
// this action". Exactly one turn may run; the result waits for it.
describe('a wake that arrives while a turn is running', () => {
  beforeEach(() => resetDeferredIdleWakes());

  it('holds the results until the turn completes, then starts one turn carrying all of them', async () => {
    let turnRunning = true;
    const onHeld = vi.fn();
    const { deps, wake } = setup({
      isTurnRunning: () => turnRunning,
      holdForUser: (id, message) => deferIdleWakeMessage(id, message),
      onHeld,
    });

    expect(await wake({ sessionId: 's1', message: 'result A' })).toBe('held');
    expect(await wake({ sessionId: 's1', message: 'result B' })).toBe('held');
    expect(onHeld).toHaveBeenCalledTimes(2);
    // No second send, so nothing replaced the running turn.
    expect(deps.startSession).not.toHaveBeenCalled();
    expect(deps.sendMessage).not.toHaveBeenCalled();

    const release = createHeldIdleWakeRelease({
      isBlockedOnUser: () => false,
      isTurnRunning: () => turnRunning,
      isSessionActive: () => true,
      deliver: async (id, message) => (await wake({ sessionId: id, message })) === 'started',
      logInfo: () => {},
      logWarn: () => {},
    });

    await release('s1');
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(peekDeferredIdleWakeMessages('s1')).toEqual(['result A', 'result B']);

    turnRunning = false;
    await release('s1');
    await vi.waitFor(() => expect(deps.sendMessage).toHaveBeenCalledTimes(1));
    expect(deps.sendMessage).toHaveBeenCalledWith(expect.anything(), 'result A\n\nresult B', 's1', OWNER);
    expect(peekDeferredIdleWakeMessages('s1')).toEqual([]);
  });
});
