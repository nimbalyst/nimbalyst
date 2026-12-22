/**
 * Settings > Remote hosts (alpha). A person adds a machine they control that
 * runs `nimbalyst-node host`, reached over the system ssh, and from then on
 * finds its sessions in the session list of every window.
 *
 * State: the host list and each host's connection live in main and arrive in
 * `hostRouteAtom(routeId)` (see `remoteHostListeners.ts`), so every window
 * shows the same; each card subscribes to its own host's atoms. What this
 * window is running for a host is `hostRouteActionAtom(routeId)` (the call
 * only, never its result). The add form's fields are this window's own.
 * What each card says and offers is `remoteHostCardView` and nothing else;
 * what an action did is a past-tense page notice (the page's own state).
 *
 * Effects: setup and cleanup are symmetric or the effect owns its resource
 * (Copy's timer); no mounted flags; nothing resets shared state on unmount;
 * a call that finishes after the page was left only sets state of the page
 * that is gone and releases its own running-call token.
 *
 * Nimbalyst never asks for a password or passphrase here and never reads an
 * SSH key or configuration: ssh runs in batch mode, and when it needs the
 * person the card shows ssh's message and the command to run in a terminal.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { AlphaBadge } from '../../common/AlphaBadge';
import { hostRouteActionAtom, hostRouteAtom, hostRouteIdsAtom } from '../../../store/atoms/hostSessions';
import { actionFailedNoticeText, dismissRemoteHostNotice, pushRemoteHostNotice, removedNoticeText, remoteHostCardView, switchedNoticeText, switchRefusedNoticeText, type RemoteHostButtonId, type RemoteHostInFlight, type RemoteHostIntent, type RemoteHostLine, type RemoteHostNotice, type RemoteHostNoticeTone } from './remoteHostCardView';
import './RemoteHostsPanel.css';

const headingClass = 'text-[13px] font-semibold text-[var(--nim-text)] mb-1';
const hintClass = 'text-[12px] leading-relaxed text-[var(--nim-text-muted)]';
const buttonClass =
  'px-3 py-1.5 text-[13px] rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] hover:border-[var(--nim-primary)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors';
const primaryButtonClass =
  'px-3 py-1.5 text-[13px] rounded-md bg-[var(--nim-primary)] text-[var(--nim-on-primary)] hover:bg-[var(--nim-primary-hover)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors';
const inputClass =
  'w-full px-2.5 py-1.5 text-[13px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-border-focus)]';

const TONE_CLASS: Record<RemoteHostLine['tone'], string> = {
  ready: 'text-[var(--nim-success)]',
  pending: 'text-[var(--nim-text-muted)]',
  problem: 'text-[var(--nim-error)]',
  muted: 'text-[var(--nim-text-muted)]',
};

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // IPC prefixes a thrown error with the channel; the person needs main's own words.
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

type AddField = 'label' | 'sshAlias' | 'remoteFolder' | 'remoteCommand' | 'remoteStateDir';
type AddReply = { ok: true } | { ok: false; field?: AddField; message: string };

function RemoteHostAddForm(): React.ReactElement {
  const [label, setLabel] = useState('');
  const [sshAlias, setSshAlias] = useState('');
  const [remoteFolder, setRemoteFolder] = useState('');
  const [remoteCommandText, setRemoteCommandText] = useState('');
  const [remoteStateDir, setRemoteStateDir] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [adding, setAdding] = useState(false);
  const [refusal, setRefusal] = useState<{ field?: AddField; message: string } | null>(null);
  // A refusal is about what was submitted: editing the field it is about (any field, for one about none) ends it.
  const edit = (field: AddField, set: (value: string) => void) => (event: React.ChangeEvent<HTMLInputElement>) => {
    set(event.target.value);
    setRefusal((current) => (current && (!current.field || current.field === field) ? null : current));
  };
  const submit = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (adding) return;
    setAdding(true);
    setRefusal(null);
    try {
      // Spaces around a pasted destination or path are not part of it; the host command line is parsed as typed.
      const reply = await window.electronAPI.invoke('remote-hosts:add', { label: label.trim(), sshAlias: sshAlias.trim(), remoteFolder: remoteFolder.trim(), remoteCommandText, remoteStateDir: remoteStateDir.trim() }) as AddReply;
      if (!reply.ok) {
        setRefusal({ ...(reply.field ? { field: reply.field } : {}), message: reply.message });
        if (reply.field === 'remoteCommand' || reply.field === 'remoteStateDir') setAdvanced(true);
        return;
      }
      setLabel(''); setSshAlias(''); setRemoteFolder(''); setRemoteCommandText(''); setRemoteStateDir('');
    } catch (error) {
      setRefusal({ message: errorText(error) });
    } finally {
      setAdding(false);
    }
  }, [adding, label, sshAlias, remoteFolder, remoteCommandText, remoteStateDir]);

  const refusalFor = (field: AddField) => (refusal?.field === field ? (
    <p className="remote-host-field-error text-[12px] text-[var(--nim-error)] mt-1 select-text" role="alert">{refusal.message}</p>
  ) : null);

  return (
    <form className="remote-host-add-form" onSubmit={submit} aria-label="Add a remote host">
      <h4 className={headingClass}>Add a host</h4>
      <p className={hintClass}>
        The machine must run <code>nimbalyst-node host</code> and accept ssh from this computer without a password prompt (a key in your SSH agent).
      </p>
      <div className="remote-host-add-fields">
        <label className="remote-host-field">
          <span className="remote-host-field-label">Name</span>
          <input className={inputClass} value={label} onChange={edit('label', setLabel)} placeholder="Shown in the session list; the SSH destination if empty" disabled={adding} />
          {refusalFor('label')}
        </label>
        <label className="remote-host-field">
          <span className="remote-host-field-label">SSH destination</span>
          <input className={inputClass} value={sshAlias} onChange={edit('sshAlias', setSshAlias)} placeholder="devbox or me@devbox.example.com" disabled={adding} spellCheck={false} autoCapitalize="off" />
          {refusalFor('sshAlias')}
        </label>
        <label className="remote-host-field remote-host-field-wide">
          <span className="remote-host-field-label">Folder on the host</span>
          <input className={inputClass} value={remoteFolder} onChange={edit('remoteFolder', setRemoteFolder)} placeholder="/home/me/src/app or ~/src/app" disabled={adding} spellCheck={false} />
          {refusalFor('remoteFolder')}
        </label>
      </div>
      <button type="button" className="remote-host-advanced-toggle text-[12px] text-[var(--nim-link)] hover:text-[var(--nim-link-hover)] mt-2" aria-expanded={advanced} onClick={() => setAdvanced((open) => !open)}>
        {advanced ? 'Hide advanced' : 'Advanced'}
      </button>
      {advanced && (
        <div className="remote-host-add-fields remote-host-advanced">
          <label className="remote-host-field remote-host-field-wide">
            <span className="remote-host-field-label">Host command</span>
            <input className={inputClass} value={remoteCommandText} onChange={edit('remoteCommand', setRemoteCommandText)} placeholder="nimbalyst-node (found on the PATH ssh commands get)" disabled={adding} spellCheck={false} />
            <span className={hintClass}>The program that runs the host on that machine, with any arguments. Quote a path that has spaces.</span>
            {refusalFor('remoteCommand')}
          </label>
          <label className="remote-host-field remote-host-field-wide">
            <span className="remote-host-field-label">State directory</span>
            <input className={inputClass} value={remoteStateDir} onChange={edit('remoteStateDir', setRemoteStateDir)} placeholder="The host's default" disabled={adding} spellCheck={false} />
            <span className={hintClass}>Only if the host was started with its own --state-dir.</span>
            {refusalFor('remoteStateDir')}
          </label>
        </div>
      )}
      {refusal && !refusal.field && <p className="text-[12px] text-[var(--nim-error)] mt-2 select-text" role="alert">{refusal.message}</p>}
      <div className="flex items-center gap-2 mt-3">
        <button type="submit" className={primaryButtonClass} disabled={adding}>{adding ? 'Adding…' : 'Add host'}</button>
      </div>
    </form>
  );
}

function CopyCommand({ command }: { command: string }): React.ReactElement {
  // Each successful copy counts up; the effect owns the timer that resets it, so a later copy restarts it, leaving
  // cancels it, and nothing is scheduled by a copy that finishes after the card is gone.
  const [copies, setCopies] = useState(0);
  useEffect(() => {
    if (copies === 0) return undefined;
    const timer = setTimeout(() => setCopies(0), 1_500);
    return () => clearTimeout(timer);
  }, [copies]);
  const copy = useCallback(() => {
    void navigator.clipboard.writeText(command).then(() => setCopies((n) => n + 1), () => setCopies(0));
  }, [command]);
  return (
    <div className="remote-host-command flex items-center gap-2 mt-1">
      <code className="remote-host-command-text select-text">{command}</code>
      <button type="button" className={buttonClass} onClick={copy} aria-label={`Copy ${command}`}>{copies > 0 ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

type ReplacementReply =
  | { ok: true; hostId: string; keptUnconfirmed: number | null }
  | { ok: false; reason: 'notReplaced' | 'differentHost'; hostId?: string; message: string };

/** Ids for this window's calls, so a call clears only the running-call state it set. */
let callIds = 0;

type AddNotice = (text: string, tone: RemoteHostNoticeTone) => void;

function RemoteHostCard({ routeId, onNotice }: { routeId: string; onNotice: AddNotice }): React.ReactElement | null {
  const route = useAtomValue(hostRouteAtom(routeId));
  const [action, setAction] = useAtom(hostRouteActionAtom(routeId));
  // Only an intent: what shows is decided by `remoteHostCardView`, which renders one that no longer stands as none.
  const [intent, setIntent] = useState<RemoteHostIntent | null>(null);

  const run = useCallback(async (kind: RemoteHostInFlight, label: string, target?: { hostId: string; hostName?: string }) => {
    setIntent(null);
    const id = ++callIds;
    setAction({ kind, id });
    try {
      if (kind === 'retry') {
        await window.electronAPI.invoke('remote-hosts:retry', routeId);
      } else if (kind === 'useNewHost') {
        // The host the confirmation was opened for: main refuses if the route now reaches another.
        const reply = await window.electronAPI.invoke('remote-hosts:confirm-replaced-host', routeId, target?.hostId) as ReplacementReply;
        onNotice(reply.ok ? switchedNoticeText(label, target?.hostName, reply.keptUnconfirmed) : switchRefusedNoticeText(label, reply.reason), reply.ok ? 'muted' : 'problem');
      } else {
        const result = await window.electronAPI.invoke('remote-hosts:remove', routeId) as { keptUnconfirmed: number; keptRecovered: number };
        onNotice(removedNoticeText(label, result), 'muted');
      }
    } catch (error) {
      onNotice(actionFailedNoticeText(kind, label, errorText(error)), 'problem');
    } finally {
      // Only this call's own state; a later call's stays.
      setAction((current) => (current?.id === id ? null : current));
    }
  }, [routeId, setAction, onNotice]);

  const view = route ? remoteHostCardView(route, action?.kind ?? null, intent) : null;
  // An intent the card no longer shows is dropped, so it cannot come back if the action is offered again later.
  const shownIntent = view?.confirm?.intent ?? null;
  useEffect(() => { if (intent && !shownIntent) setIntent(null); }, [intent, shownIntent]);
  if (!route || !view) return null;
  const status = route.status as { state: string; hostId?: unknown; hostName?: unknown };

  const press = (id: RemoteHostButtonId) => {
    switch (id) {
      case 'useNewHost':
        if (status.state === 'replacedHost' && typeof status.hostId === 'string') setIntent({ kind: 'useNewHost', hostId: status.hostId });
        return;
      case 'remove': setIntent({ kind: 'remove' }); return;
      case 'cancel': setIntent(null); return;
      case 'retry': void run('retry', route.label); return;
      case 'confirmRemove': void run('remove', route.label); return;
      case 'confirmUseNewHost': {
        // Shown only while the route still shows the intent's host, so the name read here is that host's.
        const confirmed = view.confirm?.intent;
        if (confirmed?.kind !== 'useNewHost') return;
        void run('useNewHost', route.label, { hostId: confirmed.hostId, ...(typeof status.hostName === 'string' ? { hostName: status.hostName } : {}) });
        return;
      }
    }
  };
  const buttons = view.buttons.length > 0 && (
    <div className="remote-host-actions flex flex-wrap items-center gap-2 mt-2">
      {view.buttons.map((b) => (
        <button key={b.id} type="button" className={`${b.id === 'retry' ? 'remote-host-retry ' : ''}${b.primary ? primaryButtonClass : buttonClass}`} disabled={!b.enabled} onClick={() => press(b.id)}>
          {b.label}
        </button>
      ))}
    </div>
  );

  // Everything below the header comes from `view`: no stored result, error or reply is shown on a card.
  return (
    <li className="remote-host-card" data-testid="remote-host-card" data-route-id={routeId}>
      <div className="remote-host-card-header">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-[var(--nim-text)] truncate">{route.label}</div>
          <div className="text-[12px] text-[var(--nim-text-muted)] truncate select-text">
            {route.sshAlias ?? ''}{route.remoteFolder ? `:${route.remoteFolder}` : ''}
          </div>
        </div>
      </div>
      <p className={`remote-host-line text-[12px] leading-relaxed mt-2 select-text ${TONE_CLASS[view.line.tone]}`} role="status">{view.line.text}</p>
      {view.action && <p className={`${hintClass} mt-1 select-text`}>{view.action}</p>}
      {view.hint && <p className={`remote-host-hint ${hintClass} mt-1`}>{view.hint}</p>}
      {/* The commands come from the view; each Copy button's own label and "Copied" feedback are local to it. */}
      {view.commands.map((command) => <CopyCommand key={command} command={command} />)}
      {view.detail && <pre className="remote-host-detail select-text">{view.detail}</pre>}
      {view.outboxLine && <p className={`text-[12px] mt-1 ${TONE_CLASS[view.outboxLine.tone]}`}>{view.outboxLine.text}</p>}
      {view.busy && <p className={`${hintClass} mt-1`} role="status">{view.busy}</p>}
      {view.confirm ? (
        <div className="remote-host-confirm" role="group" aria-label={view.confirm.intent.kind === 'remove' ? `Remove ${route.label}` : `Use the new host for ${route.label}`}>
          <p className="text-[12px] leading-relaxed text-[var(--nim-text)]">{view.confirm.text}</p>
          {buttons}
        </div>
      ) : buttons}
    </li>
  );
}

export function RemoteHostsPanel(): React.ReactElement {
  const routeIds = useAtomValue(hostRouteIdsAtom);
  // The page's own: they stand until dismissed or the page is left. A call that finishes after the page was left
  // adds to the state of a page that is gone, so nothing shows on a later visit.
  const [notices, setNotices] = useState<RemoteHostNotice[]>([]);
  const addNotice = useCallback<AddNotice>((text, tone) => setNotices((list) => pushRemoteHostNotice(list, text, tone)), []);
  return (
    <div className="remote-hosts-panel provider-panel flex flex-col" data-testid="remote-hosts-panel">
      <div className="provider-panel-header mb-2 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-1.5 text-[var(--nim-text)] flex items-center gap-2">
          Remote hosts <AlphaBadge size="sm" />
        </h3>
        <p className="provider-panel-description text-[13px] leading-relaxed text-[var(--nim-text-muted)]">
          Run agents on a machine you control and reach it over SSH. Its sessions appear in the session list of every window, under the name you give it. On a remote host every tool is allowed, and the agent's questions and plan approvals come to you in its session. The host uses whatever sign-in you set up on that machine.
        </p>
      </div>

      <section className="remote-hosts-section py-4 border-b border-[var(--nim-border)]">
        <RemoteHostAddForm />
      </section>

      <section className="remote-hosts-section py-4">
        <h4 className={headingClass}>Hosts</h4>
        {notices.length > 0 && (
          <ul className="remote-host-notices flex flex-col gap-1 mb-2" aria-label="Notices">
            {notices.map((notice) => (
              <li key={notice.id} className="remote-host-notice flex items-start justify-between gap-2">
                <span className={`remote-host-notice-text text-[12px] leading-relaxed select-text ${TONE_CLASS[notice.tone]}`} role={notice.tone === 'problem' ? 'alert' : 'status'}>{notice.text}</span>
                <button type="button" className="text-[12px] text-[var(--nim-link)] hover:text-[var(--nim-link-hover)] shrink-0" aria-label={`Dismiss notice: ${notice.text}`} onClick={() => setNotices((list) => dismissRemoteHostNotice(list, notice.id))}>Dismiss</button>
              </li>
            ))}
          </ul>
        )}
        {routeIds.length === 0
          ? <p className={hintClass}>No remote hosts yet.</p>
          : <ul className="remote-host-list">{routeIds.map((routeId) => <RemoteHostCard key={routeId} routeId={routeId} onNotice={addNotice} />)}</ul>}
      </section>
    </div>
  );
}
