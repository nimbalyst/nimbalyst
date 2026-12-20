import type { VoiceEngineUsage } from './engine/voiceEngine';

/**
 * Whether an engine's `disconnected` event ends the active voice session.
 *
 * The voice session is identified by its engine, not by its linked coding
 * session id: switching the linked coding session mid-call changes that id,
 * and a timeout or error after the switch still has to clear the session.
 *
 * Pure (no electron imports) so it is unit-testable.
 *
 * Args:
 *     active ({ poc: unknown } | null): The active voice session, if any.
 *     engine (unknown): The engine that reported the disconnect.
 *     reason (string): The disconnect reason; `user_stopped` is handled by
 *         the stop path itself.
 *
 * Returns:
 *     boolean: True when the caller should send the ended event and clear
 *         the active session.
 */
export function disconnectEndsVoiceSession(
  active: { poc: unknown } | null,
  engine: unknown,
  reason: string,
): boolean {
  return active !== null && active.poc === engine && reason !== 'user_stopped';
}

/** Finish the session that owned a terminal disconnect. */
export function finishDisconnectedVoiceSession(
  session: {
    sessionId: string;
    generation: number;
    cleanupCompletionListener: () => void;
    bargeIn: { reset(): void } | null;
  },
  tokenUsage: VoiceEngineUsage & { engine: 'live' | 'realtime' },
  send: (channel: string, payload: Record<string, unknown>) => void,
): void {
  session.cleanupCompletionListener();
  session.bargeIn?.reset();
  send('voice-mode:stopped', {
    sessionId: session.sessionId,
    generation: session.generation,
    tokenUsage,
  });
}
