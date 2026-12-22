/**
 * The desktop's key for a session that lives on a remote host, reached
 * through one configured route: `host:<routeId>:<sessionId>`. The route owns
 * everything made under the key (its row, a selection, a watch, card state,
 * prompt intents), so two routes to one host never share any of it, and
 * removing a route ends exactly what it owns. It is never written to
 * `ai_sessions`, so it cannot collide with a local or sandbox session id. No
 * imports, so the main process's remote-session handlers and the renderer's
 * session view can both branch on it without loading anything else.
 */

const PREFIX = 'host:';

export function isHostSessionKey(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

export function hostSessionKey(routeId: string, sessionId: string): string {
  return `${PREFIX}${routeId}:${sessionId}`;
}

/** Route ids (`rh_<uuid>`) hold no colon, so the first colon after the prefix splits them. */
export function parseHostSessionKey(key: string): { routeId: string; sessionId: string } {
  if (!isHostSessionKey(key)) throw new Error('Not a remote host session.');
  const rest = key.slice(PREFIX.length);
  const at = rest.indexOf(':');
  if (at <= 0 || at === rest.length - 1) throw new Error('Not a remote host session.');
  return { routeId: rest.slice(0, at), sessionId: rest.slice(at + 1) };
}
