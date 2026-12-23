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
 * Setting up a machine runs in main and is published to every window
 * (`hostSetupAtom`): its progress and failures are on the card, and the window
 * that asked says when it is done. Where the view says a look is wanted the
 * card asks main, which runs one only if it is due, and for the host's agents whenever
 * the page has the person's attention again.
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
import { hostProvidersAtom, hostRouteActionAtom, hostRouteAtom, hostRouteIdsAtom, hostSetupAtom } from '../../../store/atoms/hostSessions';
import { refreshHostProviders, refreshHostSetup } from '../../../store/listeners/remoteHostListeners';
import { HOST_CONTROLS } from '../../../../shared/remoteHostSentences';
import type { HostNotRemovedReply, HostSetupReply } from '../../../../shared/remoteHostSetup';
import { setupDoneNoticeText, setupNotStartedNoticeText, type RemoteHostSetupView } from './remoteHostSetupView';
import { actionFailedNoticeText, dismissRemoteHostNotice, notRemovedNoticeText, pushRemoteHostNotice, removedNoticeText, remoteHostCardView, switchedNoticeText, switchRefusedNoticeText, type RemoteHostButtonId, type RemoteHostInFlight, type RemoteHostIntent, type RemoteHostLine, type RemoteHostNotice, type RemoteHostNoticeTone } from './remoteHostCardView';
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
        The machine must accept ssh from this computer without a password prompt (a key in your SSH agent). If it does not run <code>nimbalyst-node host</code> yet, add it and Nimbalyst offers to set it up.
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
        <button type="submit" className={primaryButtonClass} disabled={adding}>{adding ? 'Adding…' : HOST_CONTROLS.addHost}</button>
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
      <button type="button" className={buttonClass} onClick={copy} aria-label={`Copy ${command}`}>{copies > 0 ? 'Copied' : HOST_CONTROLS.copy}</button>
    </div>
  );
}

/** Setting up the machine: what is happening, how it ended, what pressing the button does, and what is left for the person. */
function RemoteHostSetup({ view, node, nodeRefusal, onNode }: { view: RemoteHostSetupView; node: string; nodeRefusal: string | null; onNode: (value: string) => void }): React.ReactElement {
  const { progress, outcome, offer } = view;
  return (
    <div className="remote-host-setup">
      {progress && <p className={`remote-host-setup-progress ${hintClass} mt-2`} role="status">{progress.text}</p>}
      {progress?.line && <pre className="remote-host-detail select-text">{progress.line}</pre>}
      {outcome && (
        <div className="remote-host-setup-outcome mt-2">
          <p className={`text-[12px] leading-relaxed select-text ${TONE_CLASS[outcome.tone]}`} role="status">{outcome.text}</p>
          {outcome.action && <p className={`${hintClass} mt-1 select-text`}>{outcome.action}</p>}
          {outcome.commands.map((command) => <CopyCommand key={command} command={command} />)}
          {outcome.lines && <pre className="remote-host-detail select-text">{outcome.lines}</pre>}
        </div>
      )}
      {view.node && (
        <div className="remote-host-node mt-2">
          {view.node.text && <p className="text-[12px] leading-relaxed text-[var(--nim-text)] select-text">{view.node.text}</p>}
          {view.node.action && <p className={`${hintClass} mt-1 select-text`}>{view.node.action}</p>}
          {view.node.commands.map((command) => <CopyCommand key={command} command={command} />)}
          <label className="remote-host-field mt-2">
            <span className="remote-host-field-label">Full path to node on that machine</span>
            <input className={inputClass} value={node} onChange={(event) => onNode(event.target.value)} placeholder="/full/path/to/node" spellCheck={false} autoCapitalize="off" />
            {nodeRefusal && <p className="remote-host-field-error text-[12px] text-[var(--nim-error)] mt-1 select-text" role="alert">{nodeRefusal}</p>}
          </label>
        </div>
      )}
      {offer?.text && <p className={`remote-host-setup-offer ${hintClass} mt-2 select-text`}>{offer.text}</p>}
      {view.notes.map((note) => <p key={note} className={`${hintClass} mt-2 select-text`}>{note}</p>)}
      {view.lookAgain && <p className={`remote-host-look-again ${hintClass} mt-2 select-text`}>{view.lookAgain}</p>}
      {view.signIn.map(({ text, command }) => (
        <div key={command} className="remote-host-sign-in mt-2">
          <p className={`${hintClass} select-text`}>{text}</p>
          <CopyCommand command={command} />
        </div>
      ))}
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

  const setupState = useAtomValue(hostSetupAtom(routeId));
  const providers = useAtomValue(hostProvidersAtom(routeId));
  /** The full path to `node` the person typed, and main's word on it. */
  const [node, setNode] = useState('');
  const [nodeRefusal, setNodeRefusal] = useState<string | null>(null);
  /** The setup run this window asked for and has not said the end of. */
  const [asked, setAsked] = useState<{ runId: number; action: 'setup' | 'update'; label: string } | null>(null);

  const run = useCallback(async (kind: RemoteHostInFlight, label: string, target?: { hostId: string; hostName?: string }, uninstall?: { alias: string; node?: string }) => {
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
        const result = await (uninstall
          ? window.electronAPI.invoke('remote-hosts:remove', routeId, { uninstall: true, ...(uninstall.node ? { node: uninstall.node } : {}) })
          : window.electronAPI.invoke('remote-hosts:remove', routeId)) as { removed: true; keptUnconfirmed: number; keptRecovered: number } | HostNotRemovedReply;
        if (result.removed === false) onNotice(notRemovedNoticeText(label, result), 'problem');
        else onNotice(removedNoticeText(label, result, uninstall?.alias), 'muted');
      }
    } catch (error) {
      onNotice(actionFailedNoticeText(kind, label, errorText(error)), 'problem');
    } finally {
      // Only this call's own state; a later call's stays.
      setAction((current) => (current?.id === id ? null : current));
    }
  }, [routeId, setAction, onNotice]);

  const setUp = async (kind: 'setup' | 'update', label: string, path: string) => {
    setNodeRefusal(null);
    try {
      const reply = await window.electronAPI.invoke(kind === 'setup' ? 'remote-hosts:setup' : 'remote-hosts:setup-update', routeId, path ? { node: path } : {}) as HostSetupReply;
      if (reply.ok) setAsked({ runId: reply.state.run!.id, action: kind, label });
      else if (reply.reason === 'invalidInput') setNodeRefusal(reply.message);
      else onNotice(setupNotStartedNoticeText(kind, label, reply.message), 'problem');
    } catch (error) {
      onNotice(setupNotStartedNoticeText(kind, label, errorText(error)), 'problem');
    }
  };

  // Pressed, so main runs it whatever it has looked at by itself. Its result, or its failure, is published.
  const lookAgain = async (label: string) => {
    try {
      const reply = await window.electronAPI.invoke('remote-hosts:setup-look', routeId) as HostSetupReply;
      if (!reply.ok) onNotice(setupNotStartedNoticeText('look', label, reply.message), 'problem');
    } catch (error) {
      onNotice(setupNotStartedNoticeText('look', label, errorText(error)), 'problem');
    }
  };

  // What was published before this page opened.
  useEffect(() => { void refreshHostSetup(routeId); }, [routeId]);
  const lastRun = setupState?.run;
  useEffect(() => {
    if (!asked || !lastRun || lastRun.id < asked.runId || (lastRun.id === asked.runId && lastRun.state === 'running')) return;
    if (lastRun.id === asked.runId && lastRun.state === 'done') onNotice(setupDoneNoticeText(asked.action, asked.label, lastRun.program), 'muted');
    setAsked(null);
  }, [asked, lastRun, onNotice]);

  // The person signs an agent in from a terminal and comes back: the host is asked again then.
  const asksProviders = route?.status.state === 'ready' && !!route.installed;
  useEffect(() => {
    if (!asksProviders) return undefined;
    const ask = () => { void refreshHostProviders(routeId); };
    ask();
    window.addEventListener('focus', ask);
    return () => window.removeEventListener('focus', ask);
  }, [asksProviders, routeId]);

  const view = route ? remoteHostCardView(route, action?.kind ?? null, intent, { state: setupState, providers }) : null;
  // Asking is not looking: main runs one look for all pages and windows, and none over a failure that is shown. The result is published.
  const lookFor = view?.setup?.lookFor ?? null;
  useEffect(() => {
    if (!lookFor) return;
    window.electronAPI.invoke('remote-hosts:setup-look-by-itself', routeId).catch((error: unknown) => console.warn('[RemoteHosts] Could not look at a remote host.', error));
  }, [lookFor, routeId]);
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
      case 'remove':
        // Which entries share this host may have changed since: adding or removing another one publishes nothing for this one.
        void refreshHostSetup(routeId);
        setIntent({ kind: 'remove' });
        return;
      case 'cancel': setIntent(null); return;
      case 'retry': void run('retry', route.label); return;
      case 'confirmRemove': {
        const uninstall = view.confirm?.uninstall?.checked ? { alias: route.sshAlias ?? route.label, ...(node.trim() ? { node: node.trim() } : {}) } : undefined;
        void run('remove', route.label, undefined, uninstall);
        return;
      }
      case 'setup':
      case 'update': void setUp(id, route.label, view.setup?.node ? node.trim() : ''); return;
      case 'lookAgain': void lookAgain(route.label); return;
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

  const advice = (
    <>
      {view.action && <p className={`${hintClass} mt-1 select-text`}>{view.action}</p>}
      {view.hint && <p className={`remote-host-hint ${hintClass} mt-1`}>{view.hint}</p>}
      {/* The commands come from the view; each Copy button's own label and "Copied" feedback are local to it. */}
      {view.commands.map((command) => <CopyCommand key={command} command={command} />)}
    </>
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
      {!view.adviceLast && advice}
      {view.detail && <pre className="remote-host-detail select-text">{view.detail}</pre>}
      {view.outboxLine && <p className={`text-[12px] mt-1 ${TONE_CLASS[view.outboxLine.tone]}`}>{view.outboxLine.text}</p>}
      {view.setup && <RemoteHostSetup view={view.setup} node={node} nodeRefusal={nodeRefusal} onNode={(value) => { setNode(value); setNodeRefusal(null); }} />}
      {view.adviceLast && advice}
      {view.busy && <p className={`${hintClass} mt-1`} role="status">{view.busy}</p>}
      {view.confirm ? (
        <div className="remote-host-confirm" role="group" aria-label={view.confirm.intent.kind === 'remove' ? `Remove ${route.label}` : `Use the new host for ${route.label}`}>
          <p className="text-[12px] leading-relaxed text-[var(--nim-text)]">{view.confirm.text}</p>
          {view.confirm.uninstall && (
            <label className="remote-host-uninstall flex items-start gap-2 mt-2">
              <input type="checkbox" className="mt-0.5" aria-label={view.confirm.uninstall.label} checked={view.confirm.uninstall.checked} onChange={(event) => setIntent({ kind: 'remove', uninstall: event.target.checked })} />
              <span className="text-[12px] leading-relaxed text-[var(--nim-text)]">
                {view.confirm.uninstall.label}
                <span className={`block ${hintClass}`}>{view.confirm.uninstall.text}</span>
              </span>
            </label>
          )}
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
                <button type="button" className="text-[12px] text-[var(--nim-link)] hover:text-[var(--nim-link-hover)] shrink-0" aria-label={`Dismiss notice: ${notice.text}`} onClick={() => setNotices((list) => dismissRemoteHostNotice(list, notice.id))}>{HOST_CONTROLS.dismiss}</button>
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
