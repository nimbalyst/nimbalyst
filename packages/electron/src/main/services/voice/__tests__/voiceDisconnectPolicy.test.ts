// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { disconnectEndsVoiceSession } from '../voiceDisconnectPolicy';

describe('disconnectEndsVoiceSession', () => {
  const engine = { name: 'engine-a' };

  it('ends the session after the linked coding session was switched', () => {
    const active = { poc: engine, sessionId: 'session-switched-to' };
    expect(disconnectEndsVoiceSession(active, engine, 'timeout')).toBe(true);
    expect(disconnectEndsVoiceSession(active, engine, 'error')).toBe(true);
  });

  it('leaves a newer voice session alone when an old engine disconnects late', () => {
    const active = { poc: { name: 'engine-b' }, sessionId: 'session-1' };
    expect(disconnectEndsVoiceSession(active, engine, 'timeout')).toBe(false);
  });

  it('leaves a user stop to the stop path', () => {
    expect(disconnectEndsVoiceSession({ poc: engine }, engine, 'user_stopped')).toBe(false);
  });

  it('does nothing when no voice session is active', () => {
    expect(disconnectEndsVoiceSession(null, engine, 'timeout')).toBe(false);
  });
});
