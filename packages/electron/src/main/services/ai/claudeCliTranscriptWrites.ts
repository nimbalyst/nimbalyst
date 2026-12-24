/** Order proxy transcript writes and whole-turn boundaries within each CLI session. */
const pending = new Map<string, Promise<unknown>>();

export function enqueueClaudeCliTranscriptWrite<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
  const previous = pending.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(write);
  pending.set(sessionId, next);
  const clean = () => { if (pending.get(sessionId) === next) pending.delete(sessionId); };
  void next.then(clean, clean);
  return next;
}
