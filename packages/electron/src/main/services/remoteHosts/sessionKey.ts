/**
 * The desktop's key for a session that lives on a remote host:
 * `host:<hostId>:<sessionId>`. It is never written to `ai_sessions`, so it
 * cannot collide with a local or sandbox session id. Kept in its own module
 * with no imports, so the existing remote-session handlers can branch on it
 * without loading the host service.
 */

const PREFIX = 'host:';

export function isHostSessionKey(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

export function hostSessionKey(hostId: string, sessionId: string): string {
  return `${PREFIX}${hostId}:${sessionId}`;
}

/** Host ids may hold a colon; session ids from a host do not, so the last colon splits them. */
export function parseHostSessionKey(key: string): { hostId: string; sessionId: string } {
  if (!isHostSessionKey(key)) throw new Error('Not a remote host session.');
  const rest = key.slice(PREFIX.length);
  const at = rest.lastIndexOf(':');
  if (at <= 0 || at === rest.length - 1) throw new Error('Not a remote host session.');
  return { hostId: rest.slice(0, at), sessionId: rest.slice(at + 1) };
}
