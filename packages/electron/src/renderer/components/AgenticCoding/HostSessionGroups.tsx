/**
 * Remote host sessions in the session list: one group per folder of a
 * configured host, after the local sessions: under the host's name, and with
 * the folder's too when the host has several. Renders nothing (and
 * subscribes to one empty id list) when no host is configured.
 *
 * The parent subscribes to the host ids, each host to its folders' ids, each
 * group to its host and its list, and each row to its own session and whether it is the one shown.
 * A group on screen (open, in the mode that shows the list) has its list kept
 * fresh by main. New sessions the host has not made yet are listed above its
 * sessions. Clicking a row shows the session in Agent mode through
 * `selectedHostSessionAtom`; nothing about it is written to the database.
 */

import { useEffect, useMemo, useState } from 'react';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { FloatingPortal, useFloatingMenu } from '../../hooks/useFloatingMenu';
import {
  hostCreateOutcomesAtom,
  hostCreatesSendingAtom,
  hostGroupExpandedAtom,
  hostRouteAtom,
  hostRouteIdsAtom,
  hostSessionItemAtom,
  hostSessionListAtom,
  selectedHostSessionAtom,
  type HostCreateOutcome as KeptCreateOutcome,
} from '../../store/atoms/hostSessions';
import { dropHostCreateOutcome, hostRouteFence, hostRouteToken, keepHostCreateOutcome, refreshHostSessions, showHostList } from '../../store/listeners/remoteHostListeners';
import { windowModeAtom } from '../../store/atoms/windowMode';
import { hostFailureSentence, type HostRequestFailure } from '../UnifiedAI/hostRequestWords';
import { HOST_CONTROLS, reasonGiven, whyFailed } from '../../../shared/remoteHostSentences';
import {
  hostCreateMessage,
  hostGroupPlace,
  hostGroupView,
  hostPendingCreateLines,
  hostProviderChoices,
  matchingKeys,
  searchText,
  type HostCreateOutcome,
  type HostGroupLine,
  type HostPendingCreateLine,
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
        <HostFolderGroups key={routeId} routeId={routeId} workspacePath={workspacePath} query={query} />
      ))}
    </div>
  );
}

function HostFolderGroups({ routeId, workspacePath, query }: { routeId: string; workspacePath: string; query: string }) {
  // One value that changes only with the folders, not with every status of the host.
  const ids = useAtomValue(useMemo(() => atom((get) => JSON.stringify((get(hostRouteAtom(routeId))?.folders ?? []).map((folder) => folder.folderId))), [routeId]));
  return (JSON.parse(ids) as string[]).map((folderId) => <HostSessionGroup key={folderId} routeId={routeId} folderId={folderId} workspacePath={workspacePath} query={query} />);
}

/** The mode that shows the session list is the one on screen. */
const agentModeShownAtom = atom((get) => get(windowModeAtom) === 'agent');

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

function HostSessionGroup({ routeId, folderId, workspacePath, query }: { routeId: string; folderId: string; workspacePath: string; query: string }) {
  const jotai = useStore();
  const route = useAtomValue(hostRouteAtom(routeId));
  const folder = route?.folders.find((f) => f.folderId === folderId);
  const list = useAtomValue(hostSessionListAtom(folderId));
  const expanded = useAtomValue(hostGroupExpandedAtom(folderId));
  const setExpanded = useSetAtom(hostGroupExpandedAtom(folderId));
  const sending = useAtomValue(hostCreatesSendingAtom(routeId));
  // The session list stays mounted behind the other modes, where nobody sees it.
  const onScreen = useAtomValue(agentModeShownAtom);

  // Which titles match the search: one value that changes with a title only when the result does, and nothing is read
  // without a search. Every row reads its own title.
  const matches = useAtomValue(useMemo(() => atom((get) => {
    const q = searchText(query);
    const current = get(hostSessionListAtom(folderId));
    return q && current.phase === 'loaded' ? matchingKeys(current.keys, q, (key) => get(hostSessionItemAtom(key))?.title).join('\n') : '';
  }), [folderId, query]));

  const view = useMemo(
    () => (route && folder ? hostGroupView(route, folder, list, query, (key) => jotai.get(hostSessionItemAtom(key))?.title) : null),
    // `matches`: the titles are read from the store above.
    [route, folder, list, query, jotai, matches],
  );
  const pending = useMemo(() => (route && folder ? hostPendingCreateLines(route, sending, folder) : []), [route, folder, sending]);
  const outcomes = useAtomValue(hostCreateOutcomesAtom(folderId));
  // Why a request that main no longer lists went.
  const ended = outcomes.filter((o) => o.from === 'line' && !pending.some((line) => line.id === o.id));

  useEffect(() => { void refreshHostSessions(routeId, folderId); }, [routeId, folderId]);
  // Shown is drawn: a group the search hides shows nothing.
  const drawn = !!view && !view.hidden && expanded && onScreen;
  useEffect(() => (drawn ? showHostList(routeId, folderId) : undefined), [routeId, folderId, drawn]);
  if (!route || !folder || !view || view.hidden) return null;
  const place = hostGroupPlace(route, folder);

  return (
    <div className="host-session-group mb-1" data-testid="host-session-group" data-route-id={routeId} data-folder-id={folderId}>
      <div className="host-session-group-header flex items-center gap-1 pr-2 hover:bg-[var(--nim-bg-hover)]">
        <button
          className="host-session-group-toggle flex min-w-0 flex-1 items-center gap-2 border-none bg-transparent py-2 pl-3 text-left text-xs font-semibold text-[var(--nim-text-muted)] cursor-pointer"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={expanded}
          title={route.folders.length > 1 ? folder.path : undefined}
          aria-label={`${place.title} group, ${expanded ? 'expanded' : 'collapsed'}`}
        >
          <MaterialSymbol icon="chevron_right" size={12} className={`shrink-0 text-[var(--nim-text-faint)] transition-transform duration-200 ${expanded ? 'rotate-90' : ''}`} />
          <MaterialSymbol icon="dns" size={12} className="shrink-0 text-[var(--nim-text-faint)]" />
          <span className="host-session-group-title flex-1 overflow-hidden text-ellipsis whitespace-nowrap uppercase tracking-wide">{place.title}</span>
          {list.phase === 'loaded' && <span className="shrink-0 text-[0.625rem] font-normal text-[var(--nim-text-faint)]">{view.keys.length}</span>}
        </button>
        <button
          className="host-session-group-refresh flex items-center justify-center rounded border-none bg-transparent p-1 text-[var(--nim-text-faint)] cursor-pointer hover:text-[var(--nim-text)]"
          onClick={() => void refreshHostSessions(routeId, folderId, true)}
          title={`Ask ${route.label} for its sessions again`}
          aria-label={`Refresh sessions ${place.where}`}
          data-testid="host-session-group-refresh"
        >
          <MaterialSymbol icon="refresh" size={14} />
        </button>
        {view.canCreate && <HostNewSessionButton key={hostRouteToken(routeId)} routeId={routeId} folderId={folderId} label={route.label} where={place.where} workspacePath={workspacePath} />}
      </div>
      {expanded && (
        <div className="host-session-group-content">
          {view.connection && <GroupLine line={view.connection} testId="host-session-group-connection" />}
          {view.note && <GroupLine line={view.note} testId="host-session-group-note" />}
          {pending.map((line) => <HostPendingSession key={line.id} routeId={routeId} folderId={folderId} label={route.label} line={line} came={outcomes.find((o) => o.from === 'line' && o.id === line.id)?.text ?? null} />)}
          {ended.map((outcome) => <HostEndedCreate key={outcome.id} routeId={routeId} folderId={folderId} outcome={outcome} />)}
          {view.keys.map((key) => <HostSessionRow key={key} sessionKey={key} workspacePath={workspacePath} stale={view.stale} />)}
        </div>
      )}
    </div>
  );
}

/**
 * A new session the host has not made yet. Send again repeats the saved
 * request under its own id; the session shows as a row once the host made it,
 * and is not opened by itself (the person may be reading another by then).
 */
function HostPendingSession({ routeId, folderId, label, line, came }: { routeId: string; folderId: string; label: string; line: HostPendingCreateLine; /** What this window's last Send again came to, while that stands. */ came: string | null }) {
  const setSending = useSetAtom(hostCreatesSendingAtom(routeId));

  const sendAgain = async () => {
    const current = hostRouteFence(routeId);
    dropHostCreateOutcome(routeId, folderId, 'line', line.id);
    setSending((ids) => [...ids.filter((id) => id !== line.id), line.id]);
    let failure: HostRequestFailure | null = null;
    try {
      const outcome = await window.electronAPI.invoke('remote-hosts:send-again', routeId, line.id) as { ok: true } | ({ ok: false } & HostRequestFailure);
      // In these states the line itself says what became of it.
      if (!outcome.ok && !['needsUser', 'notConfirmed', 'refused'].includes(outcome.state)) failure = outcome;
    } catch (error) {
      failure = { state: 'threw', cause: error instanceof Error ? error.message : String(error) };
    }
    if (!current()) return;
    setSending((ids) => ids.filter((id) => id !== line.id));
    if (failure) keepHostCreateOutcome(routeId, folderId, { id: line.id, from: 'line', title: line.title, text: hostFailureSentence(failure, 'The request for this session', label) }, failure);
  };

  return (
    <div className="host-pending-session flex items-start gap-2 py-1.5 pl-8 pr-3" data-testid="host-pending-session" data-request-id={line.id}>
      <div className="min-w-0 flex-1">
        <div className="host-pending-session-title truncate text-[13px] text-[var(--nim-text-muted)]">{line.title}</div>
        <div className={`host-pending-session-text text-[11px] leading-snug [overflow-wrap:anywhere] ${LINE_TONE[line.tone]}`}>{line.text}</div>
        {came && <div role="status" className="host-pending-session-note text-[11px] leading-snug text-[var(--nim-warning)] [overflow-wrap:anywhere]">{came}</div>}
      </div>
      {line.sendAgain && (
        <button
          type="button"
          className="host-pending-session-send-again shrink-0 rounded border border-[var(--nim-border)] bg-transparent px-2 py-0.5 text-[11px] text-[var(--nim-text)] cursor-pointer hover:bg-[var(--nim-bg-hover)] disabled:cursor-default disabled:opacity-60"
          disabled={!line.sendAgain.enabled}
          onClick={() => void sendAgain()}
          data-testid="host-pending-session-send-again"
        >
          {line.sendAgain.label}
        </button>
      )}
    </div>
  );
}

/** Where a new session's line was, once main stopped listing it for a reason the person has not seen: what became of it, until dismissed. */
function HostEndedCreate({ routeId, folderId, outcome }: { routeId: string; folderId: string; outcome: KeptCreateOutcome }) {
  return (
    <div className="host-pending-session flex items-start gap-2 py-1.5 pl-8 pr-3" data-testid="host-pending-session" data-request-id={outcome.id}>
      <div className="min-w-0 flex-1">
        <div className="host-pending-session-title truncate text-[13px] text-[var(--nim-text-muted)]">{outcome.title}</div>
        <div role="status" className="host-pending-session-note text-[11px] leading-snug text-[var(--nim-warning)] [overflow-wrap:anywhere]">{outcome.text}</div>
      </div>
      <button
        type="button"
        className="host-pending-session-dismiss shrink-0 rounded border border-[var(--nim-border)] bg-transparent px-2 py-0.5 text-[11px] text-[var(--nim-text)] cursor-pointer hover:bg-[var(--nim-bg-hover)]"
        onClick={() => dropHostCreateOutcome(routeId, folderId, 'line', outcome.id)}
      >
        {HOST_CONTROLS.dismiss}
      </button>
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

/** Keyed by the route's token: nothing the menu held of one host (its agents, a call out) is there for the next. */
function HostNewSessionButton({ routeId, folderId, label, where, workspacePath }: { routeId: string; folderId: string; label: string; where: string; workspacePath: string }) {
  const menu = useFloatingMenu({ placement: 'bottom-end' });
  const select = useSetAtom(selectedHostSessionAtom(workspacePath));
  const [providers, setProviders] = useState<ProviderMenuState>({ phase: 'loading' });
  const [creating, setCreating] = useState<string | null>(null);
  // What the last request came to, for as long as that stands.
  const message = useAtomValue(hostCreateOutcomesAtom(folderId)).find((o) => o.from === 'menu')?.text;

  const open = () => {
    if (menu.isOpen) { menu.setIsOpen(false); return; }
    menu.setIsOpen(true);
    dropHostCreateOutcome(routeId, folderId, 'menu');
    setProviders({ phase: 'loading' });
    window.electronAPI.invoke('remote-hosts:list-providers', routeId).then(
      (result: { providers: HostProviderStatusLike[] }) => setProviders({ phase: 'loaded', choices: hostProviderChoices(result.providers, label) }),
      (error: unknown) => setProviders({ phase: 'failed', message: reasonGiven(error instanceof Error ? error.message : String(error)) }),
    );
  };

  const create = async (provider: string) => {
    setCreating(provider);
    dropHostCreateOutcome(routeId, folderId, 'menu');
    // A host removed or replaced while this is out takes its reply with it,
    // however it ends: nothing is refreshed, selected or said for another host.
    const current = hostRouteFence(routeId);
    const requestId = crypto.randomUUID();
    // The entry it is about as main lists it when the call ended, before anything else is waited for.
    const ended = (failure: HostRequestFailure, text: string | null) => { if (text) keepHostCreateOutcome(routeId, folderId, { id: requestId, from: 'menu', title: '', text }, failure); };
    try {
      const outcome = await window.electronAPI.invoke('remote-hosts:create-session', routeId, { folderId, provider, requestId }) as HostCreateOutcome;
      if (!current()) return;
      const shown = hostCreateMessage(outcome, label);
      if (!outcome.ok) ended({ state: outcome.state ?? 'notSaved' }, shown.message);
      await refreshHostSessions(routeId, folderId, true);
      if (!current()) return;
      if (shown.created) {
        select(shown.created);
        menu.setIsOpen(false);
      }
    } catch (error) {
      if (current()) ended({ state: 'threw' }, `This computer could not tell whether the session was created.${whyFailed(error instanceof Error ? error.message : String(error))}`);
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
        title={`New session ${where}`}
        aria-label={`New session ${where}`}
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
            <div className="px-3 py-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--nim-text-faint)]">New session {where}</div>
            {providers.phase === 'loading' && <div className="px-3 py-1.5 text-xs text-[var(--nim-text-faint)]">Asking {label} which agents it has…</div>}
            {providers.phase === 'failed' && <div className="px-3 py-1.5 text-xs text-[var(--nim-warning)]">Could not ask {label} which agents it has.{providers.message}</div>}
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
