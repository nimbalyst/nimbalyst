// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTeammateIdleWakeListener, heldWakeReleaseOutcome, type TeammateIdleWakeDeps } from '../teammateIdleWake';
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

    expect(deps.holdForUser).toHaveBeenCalledWith('s1', 'background task finished', 'message');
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

// V1-02: the checks above ran before the listener's awaits and its deferred
// send. A Stop or a new turn landing in between must win: the wake is never
// sent beside a turn and never restarts a stopped session.
describe('a wake that loses a race with Stop or a new turn', () => {
  function raceSetup(overrides: Partial<TeammateIdleWakeDeps> = {}) {
    const state = { stopEpoch: 0, active: true, turnRunning: false, reservations: [] as Array<{ consumed: boolean; cancelled: boolean }> };
    let deferred: (() => void) | null = null;
    const held: string[] = [];
    const { deps, wake } = setup({
      isSessionActive: () => state.active,
      stopEpoch: () => state.stopEpoch,
      isTurnRunning: () => state.turnRunning || state.reservations.some((r) => !r.consumed && !r.cancelled),
      reserveTurn: () => {
        const r = { consumed: false, cancelled: false };
        state.reservations.push(r);
        return { superseded: () => r.consumed || state.turnRunning, cancel: () => { r.cancelled = true; } };
      },
      holdForUser: (_id, message) => { held.push(message); },
      defer: (fn) => { deferred = fn; },
      ...overrides,
    });
    const stop = () => { state.stopEpoch++; state.active = false; };
    return { deps, wake, state, held, stop, runDeferred: () => deferred?.() };
  }

  it('drops the wake when Stop lands while the workspace is being resolved, without restarting the session', async () => {
    let stopNow = () => {};
    const race = raceSetup({ resolveOwnerWorkspacePath: async () => { stopNow(); return OWNER; } });
    stopNow = race.stop;
    const onDropped = vi.fn();
    const { wake } = setup({ ...race.deps, onDropped });
    expect(await wake({ sessionId: 's1', message: 'result' })).toBe('dropped');
    expect(race.deps.startSession).not.toHaveBeenCalled();
    expect(race.deps.sendMessage).not.toHaveBeenCalled();
    expect(onDropped).toHaveBeenCalledWith('s1');
  });

  it('does not send when Stop lands before the deferred send, and leaves the session stopped', async () => {
    const race = raceSetup();
    expect(await race.wake({ sessionId: 's1', message: 'result' })).toBe('started');
    race.stop();
    race.runDeferred();
    expect(race.deps.sendMessage).not.toHaveBeenCalled();
    expect(race.deps.endSession).toHaveBeenCalledWith('s1');
    expect(race.state.reservations.every((r) => r.cancelled || r.consumed)).toBe(true);
  });

  it('holds the wake again when a new turn starts before the deferred send', async () => {
    const race = raceSetup();
    expect(await race.wake({ sessionId: 's1', message: 'result' })).toBe('started');
    race.state.turnRunning = true;
    race.runDeferred();
    expect(race.deps.sendMessage).not.toHaveBeenCalled();
    expect(race.held).toEqual(['result']);
    expect(race.deps.endSession).not.toHaveBeenCalled();
  });

  it('counts a started wake as a running turn, so a second wake is held instead of sent beside it', async () => {
    const race = raceSetup();
    expect(await race.wake({ sessionId: 's1', message: 'first' })).toBe('started');
    expect(await race.wake({ sessionId: 's1', message: 'second' })).toBe('held');
    expect(race.held).toEqual(['second']);
  });

  // V1-18: Send now's reset of a stuck session makes it inactive without a
  // Stop. Only Stop and provider destruction cancel a wake; a reset does not.
  it('still delivers a wake whose session was reset to idle by Send now while its workspace was resolved', async () => {
    let resetNow = () => {};
    const race = raceSetup({ resolveOwnerWorkspacePath: async () => { resetNow(); return OWNER; } });
    resetNow = () => { race.state.active = false; };
    const { wake } = setup({ ...race.deps, defer: (fn) => fn() });
    expect(await wake({ sessionId: 's1', message: 'result' })).toBe('started');
    expect(race.deps.sendMessage).toHaveBeenCalledWith(expect.anything(), 'result', 's1', OWNER);
  });

  it('never ends the state of a turn that started after a Stop, before the old send ran', async () => {
    const race = raceSetup();
    expect(await race.wake({ sessionId: 's1', message: 'result' })).toBe('started');
    race.stop();
    race.state.turnRunning = true;
    race.runDeferred();
    expect(race.deps.sendMessage).not.toHaveBeenCalled();
    expect(race.deps.endSession).not.toHaveBeenCalled();
  });
});

// V1-18: the release reads the stop count, then awaits the session's workspace
// before calling the listener. Send now resetting the session in that await
// left it inactive, and the listener's first gate dropped the result for good.
// Only a Stop (or a destroyed provider) may remove a held result undelivered.
describe('releasing a held wake across a Send now reset', () => {
  beforeEach(() => resetDeferredIdleWakes());

  function releaseRace(during: (state: { stopEpoch: number; active: boolean }) => void) {
    const state = { stopEpoch: 0, active: true };
    const { deps, wake } = setup({ isSessionActive: () => state.active, stopEpoch: () => state.stopEpoch });
    const release = createHeldIdleWakeRelease({
      isBlockedOnUser: () => false,
      isSessionActive: () => state.active,
      stopEpoch: () => state.stopEpoch,
      // As MessageStreamingHandler does: read the stop count, then resolve the workspace.
      deliver: async (id, message, kind) => {
        const stopEpochAtHold = state.stopEpoch;
        await Promise.resolve();
        during(state);
        return heldWakeReleaseOutcome(await wake({ sessionId: id, message, kind, stopEpochAtHold }));
      },
      logInfo: () => {},
      logWarn: () => {},
    });
    deferIdleWakeMessage('s1', 'result', 'message', state.stopEpoch);
    return { deps, release };
  }

  it('still delivers the held result when Send now resets the session during the release', async () => {
    const { deps, release } = releaseRace((state) => { state.active = false; });
    await release('s1');
    await vi.waitFor(() => expect(deps.sendMessage).toHaveBeenCalledWith(expect.anything(), 'result', 's1', OWNER));
    expect(peekDeferredIdleWakeMessages('s1')).toEqual([]);
  });

  it('drops the held result when a Stop lands during the release', async () => {
    const { deps, release } = releaseRace((state) => { state.stopEpoch++; state.active = false; });
    await release('s1');
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(peekDeferredIdleWakeMessages('s1')).toEqual([]);
  });
});

