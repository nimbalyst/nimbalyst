// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { resolveBusySendAction } from '../busySendRouting';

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
