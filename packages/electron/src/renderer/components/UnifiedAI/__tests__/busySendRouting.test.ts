// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { resolveBusySendAction, submitWhileBusy } from '../busySendRouting';

// #1978: what Enter does while a turn is running.
describe('resolveBusySendAction', () => {
  it('queues by default, so nothing changes for anyone who has not opted in', () => {
    expect(resolveBusySendAction(undefined, { midTurnInput: true, hasAttachments: false })).toBe('queue');
    expect(resolveBusySendAction('queue', { midTurnInput: true, hasAttachments: false })).toBe('queue');
  });

  it('steers only when the provider takes mid-turn input and the draft is text only, and queues otherwise', () => {
    expect(resolveBusySendAction('steer', { midTurnInput: true, hasAttachments: false })).toBe('steer');
    expect(resolveBusySendAction('steer', { midTurnInput: false, hasAttachments: false })).toBe('queue');
    expect(resolveBusySendAction('steer', { midTurnInput: undefined, hasAttachments: false })).toBe('queue');
    expect(resolveBusySendAction('steer', { midTurnInput: true, hasAttachments: true })).toBe('queue');
  });

  it('interrupts for any provider when chosen', () => {
    expect(resolveBusySendAction('interrupt', { midTurnInput: false, hasAttachments: true })).toBe('interrupt');
  });
});

// Review V2-07: Enter pressed twice before the first steer resolved sent the
// same draft twice. The busy path now takes the same submission lock as the
// idle send path.
describe('submitWhileBusy', () => {
  it('submits a draft once when Enter is pressed again before the steer resolves', async () => {
    const waiting: Array<(delivered: boolean) => void> = [];
    const deliver = (delivered: boolean) => waiting.splice(0).forEach((resolve) => resolve(delivered));
    const steer = vi.fn(() => new Promise<boolean>((resolve) => { waiting.push(resolve); }));
    const blocked = vi.fn();
    const deps = {
      action: 'steer' as const,
      submitting: { current: false },
      steer,
      queue: vi.fn(async () => true),
      sendQueuedNow: vi.fn(async () => {}),
      onSteered: vi.fn(),
      blocked,
    };

    const first = submitWhileBusy(deps);
    const second = submitWhileBusy(deps);
    deliver(true);
    await Promise.all([first, second]);

    expect(steer).toHaveBeenCalledTimes(1);
    expect(deps.queue).not.toHaveBeenCalled();
    expect(deps.onSteered).toHaveBeenCalledTimes(1);
    expect(blocked.mock.calls).toEqual([['duplicate_prompt'], ['steered_mid_turn']]);
    // The lock is released for the next draft.
    expect(deps.submitting.current).toBe(false);
  });
});
