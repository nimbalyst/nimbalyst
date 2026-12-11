/**
 * `nimbalyst://session/<id>`: open an AI session in its own project's window.
 *
 * Pure: the parser is URL grammar and the plan takes the facts main looked up
 * (the local session record and the frontmost project window), so both are
 * tested without a window. main/index.ts runs them.
 */

export const SESSION_DEEP_LINK_HOST = 'session';

export interface SessionDeepLinkTarget {
  sessionId: string;
}

/** Session ids are UUIDs or short `prefix_suffix` ids; nothing else is a session. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Parse `nimbalyst://session/<id>` (or `nimbalyst:///session/<id>`), else null. */
export function parseSessionDeepLink(rawUrl: string): SessionDeepLinkTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'nimbalyst:' || parsed.hash) return null;

  let rest: string;
  if (parsed.host === SESSION_DEEP_LINK_HOST) {
    rest = parsed.pathname;
  } else if (parsed.host === '' && parsed.pathname.startsWith(`/${SESSION_DEEP_LINK_HOST}/`)) {
    rest = parsed.pathname.slice(SESSION_DEEP_LINK_HOST.length + 1);
  } else {
    return null;
  }

  const segments = rest.split('/').filter((segment, index, all) => !(segment === '' && (index === 0 || index === all.length - 1)));
  if (segments.length !== 1) return null;
  const sessionId = segments[0];
  return SESSION_ID_RE.test(sessionId) ? { sessionId } : null;
}

export type SessionDeepLinkPlan =
  /** Open the session in the window for its workspace, creating that window if needed. */
  | { action: 'open'; sessionId: string; workspacePath: string }
  /** No local session: let this project window show its "could not be found" warning. */
  | { action: 'not-found'; sessionId: string; workspacePath: string }
  /** No local session and no project window to say so in. */
  | { action: 'ignore' };

export function planSessionDeepLinkOpen(
  sessionId: string,
  session: { workspacePath?: string | null } | null,
  frontmostWorkspacePath: string | null,
): SessionDeepLinkPlan {
  const workspacePath = session?.workspacePath?.trim();
  if (workspacePath) return { action: 'open', sessionId, workspacePath };
  if (frontmostWorkspacePath) return { action: 'not-found', sessionId, workspacePath: frontmostWorkspacePath };
  return { action: 'ignore' };
}
