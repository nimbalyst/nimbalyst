// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { resolveBusySendAction, steerDelivery, submitWhileBusy } from '../busySendRouting';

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
  it('preserves Codex text on IPC loss or a malformed response and keeps the Claude fallback', () => {
    expect(steerDelivery(null, 'openai-codex')).toBeNull();
    expect(steerDelivery({}, 'openai-codex')).toBeNull();
    expect(steerDelivery({ delivered: null }, 'openai-codex')).toBeNull();
    expect(steerDelivery({ delivered: false }, 'openai-codex')).toBe(false);
    expect(steerDelivery({ delivered: true }, 'openai-codex')).toBe(true);
    expect(steerDelivery(null, 'claude-code')).toBe(false);
  });

  it.each([true, false, null])('only queues a definite refusal (delivered: %s)', async delivered => {
    const deps = {
      action: 'steer' as const,
      submitting: { current: false },
      steer: vi.fn(async () => delivered),
      queue: vi.fn(async () => true),
      sendQueuedNow: vi.fn(),
      onSteered: vi.fn(),
      onUnconfirmed: vi.fn(),
      blocked: vi.fn(),
    };
    await submitWhileBusy(deps);
    expect(deps.queue).toHaveBeenCalledTimes(delivered === false ? 1 : 0);
    expect(deps.onSteered).toHaveBeenCalledTimes(delivered === true ? 1 : 0);
    expect(deps.onUnconfirmed).toHaveBeenCalledTimes(delivered === null ? 1 : 0);
    expect(deps.sendQueuedNow).not.toHaveBeenCalled();
    expect(deps.submitting.current).toBe(false);
  });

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
      onUnconfirmed: vi.fn(),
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

  // Review V2-07 follow-up: in interrupt mode the lock was held through the
  // interrupt IPCs after draft A had been queued and cleared, so a different
  // draft B entered then was rejected as a duplicate and left in the composer.
  it('queues a different draft entered while the first draft\'s interrupt is in flight, and still drops a repeat of it', async () => {
    const gates: Array<() => void> = [];
    const next = () => new Promise<void>((resolve) => { gates.push(resolve); });
    const open = async () => { gates.shift()!(); await new Promise((resolve) => setTimeout(resolve, 0)); };
    const queued: string[] = [];
    const blocked = vi.fn();
    const submitting = { current: false };
    const submit = (draft: string, queueGate?: () => Promise<void>) => submitWhileBusy({
      action: 'interrupt',
      submitting,
      steer: vi.fn(async () => false),
      queue: async () => { await queueGate?.(); queued.push(draft); return true; },
      sendQueuedNow: next,
      onSteered: vi.fn(),
      onUnconfirmed: vi.fn(),
      blocked,
    });

    // A is queued (and cleared from the composer); its interrupt is in flight.
    const a = submit('A');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queued).toEqual(['A']);

    // B is entered now and is still being queued when A's interrupt settles.
    const b = submit('B', next);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(blocked.mock.calls).toEqual([]);
    await open(); // A's interrupt settles; it must not release B's lock.
    await a;
    // A second Enter on B before B is queued is the one input dropped.
    await submit('B');
    await open(); // B is queued
    await open(); // B's interrupt settles
    await b;

    expect(queued).toEqual(['A', 'B']);
    expect(blocked.mock.calls).toEqual([['queued_while_loading'], ['duplicate_prompt'], ['queued_while_loading']]);
    expect(submitting.current).toBe(false);
  });
});
