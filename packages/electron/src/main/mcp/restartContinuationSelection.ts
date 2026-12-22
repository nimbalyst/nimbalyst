/**
 * Resume at most one session to avoid launching a burst of provider requests.
 * Only older callers without a session ID need the focused-window lookup.
 * A stopped caller must never transfer its continuation to another session.
 */
export function selectRestartSessions(
  runningSessionIds: string[],
  viewingBySession: Record<string, boolean>,
  callerSessionId?: string,
): string[] {
  if (callerSessionId !== undefined) {
    return runningSessionIds.includes(callerSessionId) ? [callerSessionId] : [];
  }
  const viewed = runningSessionIds.find(id => viewingBySession[id] === true);
  return viewed ? [viewed] : [];
}
