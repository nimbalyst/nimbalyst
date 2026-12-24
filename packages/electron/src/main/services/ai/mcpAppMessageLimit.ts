const MAX_APP_MESSAGES = 5;
const bursts = new Map<string, { count: number; refused: boolean }>();
let notifyReset: ((sessionId: string) => void) | undefined;

export function onMcpAppMessagesReset(notify: typeof notifyReset): void {
  notifyReset = notify;
}

export function resetMcpAppMessages(sessionId: string): void {
  const refused = bursts.get(sessionId)?.refused;
  bursts.delete(sessionId);
  if (refused) notifyReset?.(sessionId);
}

/** Reserve one send synchronously across all the session's frames. */
export function reserveMcpAppMessage(sessionId: string): (() => void) | undefined {
  const burst = bursts.get(sessionId) ?? { count: 0, refused: false };
  if (burst.count >= MAX_APP_MESSAGES) {
    burst.refused = true;
    return;
  }
  bursts.set(sessionId, burst);
  burst.count++;
  return () => {
    if (bursts.get(sessionId) === burst && --burst.count === 0 && !burst.refused) bursts.delete(sessionId);
  };
}
