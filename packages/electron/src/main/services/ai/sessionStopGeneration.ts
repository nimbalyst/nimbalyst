/**
 * Counts user Stops per session (#1744). Queue dispatch reads the count when it
 * claims a prompt and checks it again after every await before the prompt
 * reaches the provider: a Stop in between marked that prompt stopped, and a
 * dispatcher that resumed afterwards used to send its copy of it anyway.
 *
 * A Stop calls `noteSessionStop` before its own first await, so a dispatcher
 * resuming at any point during the Stop sees the change.
 */
const generations = new Map<string, number>();

export function noteSessionStop(sessionId: string): void {
  generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
}

export function sessionStopGeneration(sessionId: string): number {
  return generations.get(sessionId) ?? 0;
}
