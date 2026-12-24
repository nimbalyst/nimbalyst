/**
 * Agent mode's right side for a session on a remote host: a header naming
 * the host and the session, over the normal session view (which routes a
 * `host:` key to `HostSessionTranscript`).
 */

import { useAtomValue } from 'jotai';
import { hostRouteAtom, hostSessionItemAtom } from '../../store/atoms/hostSessions';
import { parseHostSessionKey } from '../../../shared/hostSessionKey';
import { SessionTranscript } from '../UnifiedAI/SessionTranscript';

/** The route a key names: the header names it even when the session's row has left the list. */
function routeIdOf(sessionKey: string): string {
  try { return parseHostSessionKey(sessionKey).routeId; } catch { return ''; }
}

export function HostSessionPanel({ sessionKey, workspacePath }: { sessionKey: string; workspacePath: string }) {
  const item = useAtomValue(hostSessionItemAtom(sessionKey));
  const route = useAtomValue(hostRouteAtom(routeIdOf(sessionKey)));
  return (
    <div className="host-session-panel flex h-full flex-col overflow-hidden bg-[var(--nim-bg)]" data-testid="host-session-panel">
      <div className="host-session-panel-header flex items-center gap-2 border-b border-[var(--nim-border)] px-3 py-2 text-[13px] shrink-0">
        <span className="host-session-panel-host shrink-0 rounded bg-[var(--nim-bg-tertiary)] px-1.5 py-0.5 text-[11px] text-[var(--nim-text-muted)]">{route?.label ?? 'Remote host'}</span>
        <span className="host-session-panel-title min-w-0 flex-1 truncate text-[var(--nim-text)]">{item?.title || 'Untitled session'}</span>
      </div>
      <div className="host-session-panel-body min-h-0 flex-1">
        <SessionTranscript sessionId={sessionKey} workspacePath={workspacePath} mode="agent" hideSidebar />
      </div>
    </div>
  );
}
