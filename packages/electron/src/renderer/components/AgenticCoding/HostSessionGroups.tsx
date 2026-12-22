/**
 * Remote host sessions in the session list: one group per configured host,
 * under the host's name, after the local sessions. Renders nothing (and
 * subscribes to one empty id list) when no host is configured.
 *
 * The parent subscribes to the host ids, each group to its host and its
 * list, and each row to its own session and whether it is the one shown.
 * Clicking a row shows the session in Agent mode through
 * `selectedHostSessionAtom`; nothing about it is written to the database.
 */

import { useEffect, useMemo, useState } from 'react';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FloatingPortal, useFloatingMenu } from '../../hooks/useFloatingMenu';
import {
  hostGroupExpandedAtom,
  hostRouteAtom,
  hostRouteIdsAtom,
  hostSessionItemAtom,
  hostSessionListAtom,
  selectedHostSessionAtom,
} from '../../store/atoms/hostSessions';
import { hostRouteToken, refreshHostSessions } from '../../store/listeners/remoteHostListeners';
import {
  hostCreateMessage,
  hostGroupView,
  hostProviderChoices,
  type HostCreateOutcome,
  type HostGroupLine,
  type HostProviderChoice,
  type HostProviderStatusLike,
} from './hostGroupView';

interface HostSessionGroupsProps {
  workspacePath: string;
  /** The session list's search text; host sessions match on title only. */
  query: string;
  /** A tag, phase or unread filter is on. Host sessions have none of those, so no group is shown. */
  otherFilterActive: boolean;
  /** Scroll on its own (the empty list has no scroll container). */
  scrolls?: boolean;
}

export function HostSessionGroups({ workspacePath, query, otherFilterActive, scrolls }: HostSessionGroupsProps) {
  const routeIds = useAtomValue(hostRouteIdsAtom);
  if (routeIds.length === 0 || otherFilterActive) return null;
  return (
    <div className={scrolls ? 'host-session-groups nim-scrollbar min-h-0 flex-1 overflow-y-auto' : 'host-session-groups'} data-testid="host-session-groups">
      {routeIds.map((routeId) => (
        <HostSessionGroup key={routeId} routeId={routeId} workspacePath={workspacePath} query={query} />
      ))}
    </div>
  );
}

const LINE_TONE: Record<HostGroupLine['tone'], string> = {
  pending: 'text-[var(--nim-text-faint)]',
  muted: 'text-[var(--nim-text-faint)]',
  problem: 'text-[var(--nim-warning)]',
};

function GroupLine({ line, testId }: { line: HostGroupLine; testId: string }) {
  return (
    <div className={`host-session-group-line px-3 py-1 text-[11px] leading-snug [overflow-wrap:anywhere] ${LINE_TONE[line.tone]}`} data-testid={testId} data-tone={line.tone}>
      {line.text}
    </div>
  );
}

function HostSessionGroup({ routeId, workspacePath, query }: { routeId: string; workspacePath: string; query: string }) {
  const jotai = useStore();
  const route = useAtomValue(hostRouteAtom(routeId));
  const list = useAtomValue(hostSessionListAtom(routeId));
  const expanded = useAtomValue(hostGroupExpandedAtom(routeId));
  const setExpanded = useSetAtom(hostGroupExpandedAtom(routeId));

  useEffect(() => { void refreshHostSessions(routeId); }, [routeId]);

  const view = useMemo(
    () => (route ? hostGroupView(route, list, query, (key) => jotai.get(hostSessionItemAtom(key))?.title) : null),
    [route, list, query, jotai],
  );
  if (!route || !view || view.hidden) return null;

  return (
    <div className="host-session-group mb-1" data-testid="host-session-group" data-route-id={routeId}>
      <div className="host-session-group-header flex items-center gap-1 pr-2 hover:bg-[var(--nim-bg-hover)]">
        <button
          className="host-session-group-toggle flex min-w-0 flex-1 items-center gap-2 border-none bg-transparent py-2 pl-3 text-left text-xs font-semibold text-[var(--nim-text-muted)] cursor-pointer"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          aria-label={`${route.label} group, ${expanded ? 'expanded' : 'collapsed'}`}
        >
          <MaterialSymbol icon="chevron_right" size={12} className={`shrink-0 text-[var(--nim-text-faint)] transition-transform duration-200 ${expanded ? 'rotate-90' : ''}`} />
          <MaterialSymbol icon="dns" size={12} className="shrink-0 text-[var(--nim-text-faint)]" />
          <span className="host-session-group-title flex-1 overflow-hidden text-ellipsis whitespace-nowrap uppercase tracking-wide">{route.label}</span>
          {list.phase === 'loaded' && <span className="shrink-0 text-[0.625rem] font-normal text-[var(--nim-text-faint)]">{view.keys.length}</span>}
        </button>
        <button
          className="host-session-group-refresh flex items-center justify-center rounded border-none bg-transparent p-1 text-[var(--nim-text-faint)] cursor-pointer hover:text-[var(--nim-text)]"
          onClick={() => void refreshHostSessions(routeId)}
          title={`Ask ${route.label} for its sessions again`}
          aria-label={`Refresh sessions on ${route.label}`}
          data-testid="host-session-group-refresh"
        >
          <MaterialSymbol icon="refresh" size={14} />
        </button>
        {view.canCreate && <HostNewSessionButton routeId={routeId} label={route.label} workspacePath={workspacePath} />}
      </div>
      {expanded && (
        <div className="host-session-group-content">
          {view.connection && <GroupLine line={view.connection} testId="host-session-group-connection" />}
          {view.note && <GroupLine line={view.note} testId="host-session-group-note" />}
          {view.keys.map((key) => <HostSessionRow key={key} sessionKey={key} workspacePath={workspacePath} stale={view.stale} />)}
        </div>
      )}
    </div>
  );
}

function rowStatus(item: { status: string; openDecisions: number; queued: number }): string | null {
  if (item.openDecisions > 0 || item.status === 'waiting') return 'Needs answer';
  if (item.status === 'running') return 'Working';
  if (item.queued > 0) return `${item.queued} queued`;
  return null;
}

function HostSessionRow({ sessionKey, workspacePath, stale }: { sessionKey: string; workspacePath: string; stale: boolean }) {
  const item = useAtomValue(hostSessionItemAtom(sessionKey));
  const isSelected = useAtomValue(useMemo(() => atom((get) => get(selectedHostSessionAtom(workspacePath)) === sessionKey), [workspacePath, sessionKey]));
  const select = useSetAtom(selectedHostSessionAtom(workspacePath));
  if (!item) return null;
  const status = rowStatus(item);
  return (
    <button
      className={`host-session-row flex w-full items-center gap-2 border-none py-1.5 pl-8 pr-3 text-left text-[13px] cursor-pointer ${isSelected ? 'bg-[var(--nim-bg-selected)] text-[var(--nim-text)]' : 'bg-transparent text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]'}`}
      onClick={() => select(sessionKey)}
      aria-current={isSelected ? 'true' : undefined}
      data-testid="host-session-row"
      data-session-key={sessionKey}
    >
      <span className="host-session-row-title min-w-0 flex-1 truncate">{item.title || 'Untitled session'}</span>
      {/* Working, needs answer and queued say what the session is doing now: only from a list the host just gave. */}
      {status && !stale && <span className="shrink-0 text-[11px] text-[var(--nim-text-muted)]">{status}</span>}
    </button>
  );
}

type ProviderMenuState =
  | { phase: 'loading' }
  | { phase: 'loaded'; choices: HostProviderChoice[] }
  | { phase: 'failed'; message: string };

function HostNewSessionButton({ routeId, label, workspacePath }: { routeId: string; label: string; workspacePath: string }) {
  const menu = useFloatingMenu({ placement: 'bottom-end' });
  const select = useSetAtom(selectedHostSessionAtom(workspacePath));
  const [providers, setProviders] = useState<ProviderMenuState>({ phase: 'loading' });
  const [creating, setCreating] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const open = () => {
    if (menu.isOpen) { menu.setIsOpen(false); return; }
    menu.setIsOpen(true);
    setMessage(null);
    setProviders({ phase: 'loading' });
    window.electronAPI.invoke('remote-hosts:list-providers', routeId).then(
      (result: { providers: HostProviderStatusLike[] }) => setProviders({ phase: 'loaded', choices: hostProviderChoices(result.providers, label) }),
      (error: unknown) => setProviders({ phase: 'failed', message: error instanceof Error ? error.message : String(error) }),
    );
  };

  const create = async (provider: string) => {
    setCreating(provider);
    setMessage(null);
    // A host removed while this is out takes its reply with it: nothing is
    // refreshed or selected for a route this window no longer knows.
    const token = hostRouteToken(routeId);
    const current = () => token !== undefined && hostRouteToken(routeId) === token;
    try {
      const outcome = await window.electronAPI.invoke('remote-hosts:create-session', routeId, { provider, requestId: crypto.randomUUID() }) as HostCreateOutcome;
      if (!current()) return;
      const shown = hostCreateMessage(outcome, label);
      await refreshHostSessions(routeId);
      if (!current()) return;
      if (shown.created) {
        select(shown.created);
        menu.setIsOpen(false);
      } else {
        setMessage(shown.message);
      }
    } catch (error) {
      setMessage(`The session was not created: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setCreating(null);
    }
  };

  return (
    <>
      <button
        ref={menu.refs.setReference}
        {...menu.getReferenceProps()}
        className="host-session-group-new flex items-center justify-center rounded border-none bg-transparent p-1 text-[var(--nim-text-faint)] cursor-pointer hover:text-[var(--nim-text)]"
        onClick={open}
        title={`New session on ${label}`}
        aria-label={`New session on ${label}`}
        data-testid="host-session-group-new"
      >
        <MaterialSymbol icon="add" size={14} />
      </button>
      {menu.isOpen && (
        <FloatingPortal>
          <div
            ref={menu.refs.setFloating}
            style={menu.floatingStyles}
            {...menu.getFloatingProps()}
            className="host-session-new-menu z-50 w-64 rounded-md [overflow-wrap:anywhere] border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] py-1 shadow-lg"
            role="menu"
            data-testid="host-session-new-menu"
          >
            <div className="px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--nim-text-faint)]">New session on {label}</div>
            {providers.phase === 'loading' && <div className="px-3 py-1.5 text-xs text-[var(--nim-text-faint)]">Asking {label} which agents it has…</div>}
            {providers.phase === 'failed' && <div className="px-3 py-1.5 text-xs text-[var(--nim-warning)]">Could not ask {label} which agents it has: {providers.message}</div>}
            {providers.phase === 'loaded' && providers.choices.length === 0 && (
              <div className="px-3 py-1.5 text-xs text-[var(--nim-text-faint)]">{label} reports no agents it can run.</div>
            )}
            {providers.phase === 'loaded' && providers.choices.map((choice) => (
              <button
                key={choice.provider}
                role="menuitem"
                disabled={!choice.available || creating !== null}
                onClick={() => void create(choice.provider)}
                className={`host-session-new-choice flex w-full flex-col items-start gap-0.5 border-none bg-transparent px-3 py-1.5 text-left ${choice.available ? 'cursor-pointer hover:bg-[var(--nim-bg-hover)]' : 'cursor-default opacity-60'}`}
                data-testid="host-session-new-choice"
                data-provider={choice.provider}
              >
                <span className="text-[13px] text-[var(--nim-text)]">{creating === choice.provider ? `Creating ${choice.label} session…` : choice.label}</span>
                {choice.detail && <span className="text-[11px] text-[var(--nim-text-faint)]">{choice.detail}</span>}
              </button>
            ))}
            {message && <div className="px-3 py-1.5 text-xs text-[var(--nim-warning)]" data-testid="host-session-new-message">{message}</div>}
          </div>
        </FloatingPortal>
      )}
    </>
  );
}
