/**
 * The session view for a session that lives on a remote host
 * (`host:<routeId>:<sessionId>`). The host is the only home of its
 * transcript: main keeps a bounded cache and sends snapshots over the
 * existing remote-session channels (`ai:watchRemoteSession`,
 * `ai:queueRemotePrompt`, `ai:cancelRemoteSession`); the few operations
 * those have no channel for use `remote-hosts:*`.
 *
 * - Transcript: the same `RichTranscriptView` as a local session, with
 *   "Load earlier messages" paging older rows from the host into the view.
 * - Composer: the shared composer. A prompt is named here before it is sent,
 *   so its outbox entry can be shown while the reply is out; what is shown
 *   is decided by `hostSessionOutbox.ts`.
 * - Stop: the running turn, through the host.
 * - Questions and plan approvals: the same widgets, answered through
 *   `hostWidgetHost.ts`.
 * - Status: `hostSessionStatus.ts`; a host that is not ready says why.
 *
 * Nothing about the session is written to the sessions database or the
 * workspace state; the draft is held in memory only.
 */

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { RichTranscriptView } from '@nimbalyst/runtime/ui/AgentTranscript/components/RichTranscriptView';
import { interactiveWidgetHostAtom, registerInteractiveWidgetHost, unregisterInteractiveWidgetHost } from '@nimbalyst/runtime/store/atoms/interactiveWidgetHost';
import type { RemoteTurnOptions } from '@nimbalyst/runtime/sync/types';
import { hostRouteToken } from '../../store/listeners/remoteHostListeners';
import { acquireRemoteSession, remoteSessionErrorAtom, remoteSessionSnapshotAtom } from '../../store/listeners/remoteSessionViews';
import { sessionDraftHydratedAtom, sessionDraftInputAtom } from '../../store/atoms/sessions';
import { hostIntentsAtom, hostRouteAtom } from '../../store/atoms/hostSessions';
import { dispatchHostCards, hostCardsAtom } from '../../store/atoms/hostCardsStore';
import { SessionAIInput } from './SessionAIInput';
import type { AIInputRef } from './AIInput';
import type { SessionTranscriptProps, SessionTranscriptRef } from './SessionTranscript';
import type { RemoteSessionSnapshot } from '../../../shared/remoteSessions';
import { parseHostSessionKey } from '../../../shared/hostSessionKey';
import { deriveHostOutbox, hostActionOutcomeText, hostOutboxPart, reduceHostIntents, type HostIntentEvent, type HostOutboxAction, type HostOutboxEntryView, type HostQueueOutcome } from './hostSessionOutbox';
import { hostSessionStatus, loadOlderDrawn, openWithoutCardText, type HostConnectionView } from './hostSessionStatus';
import { hostFailureSentence } from './hostRequestWords';
import { HOST_CONTROLS, reasonGiven } from '../../../shared/remoteHostSentences';
import { createHostWidgetHost } from './hostWidgetHost';
import { isHostAnswerOutcome, stripActionsOf, type HostDecisionCardView } from './hostCards';

/** The host part of a snapshot (main's `HostSessionSnapshot['host']`), as far as this view reads it. */
interface HostSnapshotPart {
  routeId: string;
  hostId: string;
  sessionId: string;
  label: string;
  connection: HostConnectionView;
  epoch: string | null;
  state: { status: string; turn: { promptId: string } | null; queue: Array<{ promptId: string }>; lastTurn: { promptId: string } | null } | null;
  cached: boolean;
  paused?: 'evicted' | 'catchUp';
  unavailable?: string;
  outbox: HostOutboxEntryView[] | null;
  outboxError?: string;
  decisionCards: HostDecisionCardView[];
  openWithoutCard: Array<{ decisionId: string; kind: string; title: string }>;
  older: { loaded: number; oldestSeq: number; hasOlder: boolean | null; limitReached: boolean };
  resolvedIds: string[];
  failedIds?: string[];
  pubSeq?: number;
}

/** The strip's buttons, in the order they are drawn: one that is running keeps its place. */
const STRIP_BUTTONS: ReadonlyArray<{ action: HostOutboxAction; label: string }> = [
  { action: 'sendAgain', label: HOST_CONTROLS.sendAgain },
  { action: 'checkStatus', label: HOST_CONTROLS.checkStatus },
  { action: 'dismiss', label: HOST_CONTROLS.dismiss },
];

const thrown = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The token this window knows a session's route under now. */
function routeTokenOf(sessionKey: string): number | undefined {
  try { return hostRouteToken(parseHostSessionKey(sessionKey).routeId); } catch { return undefined; }
}

/** Whether a call made now is still about the same host when it ends: not after the route was removed or bound to another one. */
function routeUnchanged(sessionKey: string): () => boolean {
  const token = routeTokenOf(sessionKey);
  return () => routeTokenOf(sessionKey) === token;
}

type HostSnapshot = RemoteSessionSnapshot & { host?: HostSnapshotPart };

/** An action that is running, in place of its button. */
function StripBusy({ label }: { label: string }) {
  return (
    <button type="button" disabled className="host-session-outbox-busy rounded border border-[var(--nim-border)] px-2 py-0.5 text-[var(--nim-text-muted)] opacity-60">
      {label}
    </button>
  );
}

export const HostSessionTranscript = forwardRef<SessionTranscriptRef, SessionTranscriptProps>(({ sessionId, workspacePath }, ref) => {
  const store = useStore();
  const snapshot = useAtomValue(remoteSessionSnapshotAtom(sessionId)) as HostSnapshot | null;
  const watchError = useAtomValue(remoteSessionErrorAtom(sessionId));
  const intents = useAtomValue(hostIntentsAtom(sessionId));
  const setHydrated = useSetAtom(sessionDraftHydratedAtom(sessionId));
  const host = snapshot?.host;
  const label = host?.label ?? 'the host';
  const labelRef = useRef(label);
  labelRef.current = label;
  const [error, setError] = useState<string | null>(null);
  const [olderMessage, setOlderMessage] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // Only what the person chose here is sent with a prompt: with no effort or model the host uses its own.
  const [turnOptions, setTurnOptions] = useState<RemoteTurnOptions>({ mode: 'agent' });
  const input = useRef<AIInputRef>(null);

  useImperativeHandle(ref, () => ({
    focusInput: () => input.current?.focus(),
    insertPrompt: (text) => {
      store.set(sessionDraftInputAtom(sessionId), text);
      input.current?.focus();
    },
  }));

  // The draft is memory only; nothing to load.
  useEffect(() => { setHydrated(true); }, [setHydrated]);

  useEffect(() => acquireRemoteSession(sessionId, workspacePath ?? ''), [sessionId, workspacePath]);

  /** One event through the outbox model; clears the composer when the prompt it holds was saved. */
  const dispatch = useCallback((event: HostIntentEvent) => {
    const before = store.get(hostIntentsAtom(sessionId));
    const result = reduceHostIntents(before, event);
    store.set(hostIntentsAtom(sessionId), result.state);
    for (const id of result.clearComposer) {
      const intent = before.intents.find((i) => i.id === id);
      if (intent && store.get(sessionDraftInputAtom(sessionId)) === intent.text) store.set(sessionDraftInputAtom(sessionId), '');
    }
    if (result.composerFailure) setError(hostFailureSentence(result.composerFailure, 'This prompt', labelRef.current));
  }, [sessionId, store]);

  useEffect(() => {
    if (host) dispatch({ type: 'snapshot', view: hostOutboxPart(host) });
  }, [host, dispatch]);

  // The strip's action handoffs end when this view lets go of the session (unmount, or another session).
  useEffect(() => () => {
    // Nothing is kept for a session of a host that was removed: its state is gone, and is not made again here.
    if ([...hostIntentsAtom.getParams()].includes(sessionId)) dispatch({ type: 'unwatch' });
  }, [dispatch, sessionId]);

  const stop = useCallback(async () => {
    setError(null);
    const same = routeUnchanged(sessionId);
    try {
      const result = await window.electronAPI.invoke('ai:cancelRemoteSession', sessionId, workspacePath ?? '') as { stopped?: boolean; reason?: string } | undefined;
      if (same() && result && result.stopped === false) setError('That turn had already finished.');
    } catch (err) {
      if (same()) setError(`Nimbalyst could not tell whether the stop request went through.${reasonGiven(thrown(err))}`);
    }
  }, [sessionId, workspacePath]);

  // Question and plan cards answer through the host and show what the host
  // says of them (`hostCardsAtom`, fed by the session's watch). The adapter
  // holds no state, so any view's registration serves every view.
  const widgetHost = useMemo(() => createHostWidgetHost({
    sessionKey: sessionId,
    workspacePath: workspacePath ?? '',
    store,
    invoke: (channel, ...args) => window.electronAPI.invoke(channel, ...args),
    stop,
    newId: () => crypto.randomUUID(),
  }), [sessionId, workspacePath, store, stop]);
  useEffect(() => {
    registerInteractiveWidgetHost(sessionId, widgetHost);
    return () => unregisterInteractiveWidgetHost(sessionId, widgetHost);
  }, [sessionId, widgetHost]);
  // The transcript waits for a host-session widget host, so a card never renders as a local card first.
  const registeredHost = useAtomValue(interactiveWidgetHostAtom(sessionId));
  const cardsReady = !!registeredHost?.decisionStatusAtom;

  // The route this view's key names: every action on it goes there.
  const routeId = useMemo(() => { try { return parseHostSessionKey(sessionId).routeId; } catch { return null; } }, [sessionId]);
  const installed = !!useAtomValue(hostRouteAtom(routeId ?? ''))?.installed;
  const status = hostSessionStatus({
    connection: host?.connection ?? null,
    label,
    sessionStatus: host?.state?.status ?? null,
    ...(host?.unavailable ? { unavailable: host.unavailable } : {}),
    ...(host?.paused ? { paused: host.paused } : {}),
    watchError,
    installed,
  });
  const outbox = useMemo(() => deriveHostOutbox(intents, host ? hostOutboxPart(host) : null, label), [intents, host, label]);
  // What a strip action came to is the model's to keep or drop, with the publications.
  const shownError = error ?? hostActionOutcomeText(intents, label);
  // Only a ready connection that is still sending this session's updates is loading.
  const live = host?.connection.state === 'ready' && !host.paused && !host.unavailable;
  // A card whose answer waits in the strip says what the strip says is running on it.
  useEffect(() => {
    dispatchHostCards(sessionId, { type: 'stripActions', actions: stripActionsOf(outbox.items) }, store);
  }, [outbox, sessionId, store]);

  const send = async (text: string) => {
    if (!text.trim() || outbox.sending || !status.canSend) return;
    setError(null);
    const id = crypto.randomUUID();
    dispatch({ type: 'submit', id, text });
    // What became of a prompt belongs to its session, replaced host or not; a removed host's is kept nowhere.
    const token = routeTokenOf(sessionId);
    const removed = () => token !== undefined && routeTokenOf(sessionId) === undefined;
    try {
      const outcome = await window.electronAPI.invoke('ai:queueRemotePrompt', sessionId, workspacePath ?? '', text, [], { ...turnOptions, promptId: id }) as HostQueueOutcome;
      if (!removed()) dispatch({ type: 'outcome', via: 'send', outcome: { ...outcome, id } });
    } catch (err) {
      if (!removed()) dispatch({ type: 'rejected', id, via: 'send', message: thrown(err) });
    }
  };

  const act = async (action: 'sendAgain' | 'checkStatus' | 'dismiss', id: string) => {
    if (action === 'dismiss') { dispatch({ type: 'dismiss', id }); return; }
    if (!host || !routeId) return;
    // The watch and epoch this was started under; an outcome after a remount or an epoch change is dropped by the card state.
    const { watchId, epoch } = store.get(hostCardsAtom(sessionId));
    setError(null);
    dispatch({ type: 'act', id, action });
    const same = routeUnchanged(sessionId);
    try {
      const outcome = await window.electronAPI.invoke(action === 'sendAgain' ? 'remote-hosts:send-again' : 'remote-hosts:check-status', routeId, id) as HostQueueOutcome;
      if (!same()) return;
      const result = outcome.ok ? (outcome as { result?: unknown }).result : undefined;
      // A retry-class outcome leaves the decision open with a note; anything else is main's to publish (settling, the outbox).
      if (watchId && isHostAnswerOutcome(result)) dispatchHostCards(sessionId, { type: 'retryNote', watchId, epoch, result }, store);
      dispatch({ type: 'outcome', via: 'action', action, outcome: { ...outcome, id } });
    } catch (err) {
      if (same()) dispatch({ type: 'rejected', id, via: 'action', action, message: thrown(err) });
    }
  };

  const loadOlder = async () => {
    if (!host || loadingOlder) return;
    setLoadingOlder(true);
    setOlderMessage(null);
    try {
      const page = await window.electronAPI.invoke('remote-hosts:load-older', sessionId, host.older.oldestSeq) as { added: number; hasOlder: boolean; limitReached: boolean };
      if (page.limitReached) setOlderMessage(null);
      else if (page.added === 0 && !page.hasOlder) setOlderMessage('This is the start of the session.');
    } catch (err) {
      setOlderMessage(`Earlier messages could not be loaded.${reasonGiven(thrown(err))}`);
    } finally {
      setLoadingOlder(false);
    }
  };

  const messages = snapshot?.session.messages ?? [];
  const older = host?.older;
  const showLoadOlder = messages.length > 0 && loadOlderDrawn(older);
  const toneClass = status.tone === 'problem' ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text-muted)]';

  return (
    <div className="host-session-transcript flex h-full min-h-0 flex-col text-[var(--nim-text)]" data-testid="host-session-transcript">
      <div className="host-session-status flex items-center gap-3 border-b border-[var(--nim-border)] px-4 py-2 text-[12px]" data-testid="host-session-status" data-tone={status.tone}>
        <span className={toneClass}>{status.text}</span>
        {host?.cached && live && <span className="text-[var(--nim-text-muted)]">Showing saved messages while loading</span>}
      </div>
      {shownError && (
        <p role="alert" className="host-session-error px-4 py-2 text-[13px] text-[var(--nim-error)]">{shownError}</p>
      )}
      {host && host.openWithoutCard.length > 0 && (
        <p role="status" className="host-session-older-decision px-4 py-2 text-[13px] text-[var(--nim-text-muted)]">
          {openWithoutCardText(host.openWithoutCard.map((d) => d.title))}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-hidden flex flex-col">
        {(showLoadOlder || older?.limitReached || olderMessage) && (
          <div className="host-session-older flex items-center gap-3 px-4 py-1 text-[12px] text-[var(--nim-text-muted)]">
            {showLoadOlder && (
              <button
                type="button"
                className="host-session-load-older text-[var(--nim-link)] hover:underline disabled:opacity-50"
                onClick={() => void loadOlder()}
                disabled={loadingOlder || !status.canLoadOlder}
                data-testid="host-session-load-older"
              >
                {loadingOlder ? 'Loading earlier messages…' : HOST_CONTROLS.loadOlder}
              </button>
            )}
            {older?.limitReached && <span>This window holds as much of the transcript as it can; earlier messages stay on {label}.</span>}
            {olderMessage && <span>{olderMessage}</span>}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-hidden">
          {cardsReady && (
            <RichTranscriptView
              sessionId={sessionId}
              messages={messages}
              provider={snapshot?.session.provider}
              // Main publishes a state only while it is a current observation: none, nothing is running here.
              isProcessing={host?.state?.status === 'running'}
              hideEmptyHelp
            />
          )}
        </div>
      </div>
      {(outbox.cannotTell || outbox.items.length > 0) && (
        <div className="host-session-outbox border-t border-[var(--nim-border)] px-4 py-2 text-[12px]" data-testid="host-session-outbox">
          {outbox.cannotTell && (
            <div className="flex items-center gap-2">
              <p role="status" className="text-[var(--nim-error)]">{outbox.cannotTell}</p>
              <button
                type="button"
                className="host-session-outbox-recheck rounded border border-[var(--nim-border)] px-2 py-0.5 text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
                data-testid="host-session-outbox-recheck"
                onClick={() => { void window.electronAPI.invoke('remote-hosts:refresh-view', sessionId).catch(() => {}); }}
              >
                {HOST_CONTROLS.checkAgain}
              </button>
            </div>
          )}
          {outbox.items.map((item) => (
            <div key={item.id} className="host-session-outbox-item flex flex-col gap-1 py-1" data-status={item.status}>
              <div className="flex items-center gap-2">
                <span className="text-[var(--nim-text-muted)]">{item.label}</span>
                {item.busy?.filter((b) => !b.action).map((b) => <StripBusy key={b.label} label={b.label} />)}
                {STRIP_BUTTONS.map(({ action, label: name }) => {
                  const running = item.busy?.find((b) => b.action === action);
                  if (running) return <StripBusy key={action} label={running.label} />;
                  return item.actions.includes(action) && (
                  <button
                    key={action}
                    type="button"
                    className="host-session-outbox-action rounded border border-[var(--nim-border)] px-2 py-0.5 text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
                    onClick={() => void act(action, item.id)}
                  >
                    {name}
                  </button>
                  );
                })}
              </div>
              {item.message && <span className="text-[var(--nim-text-muted)]">{item.message}</span>}
              {item.text && <span className="select-text whitespace-pre-wrap text-[var(--nim-text)]">{item.text}</span>}
            </div>
          ))}
        </div>
      )}
      <SessionAIInput
        ref={input}
        sessionId={sessionId}
        workspacePath={workspacePath ?? ''}
        persistDraft={async () => {}}
        enableAttachments={false}
        remoteSession
        onSend={(text) => void send(text ?? '')}
        onQueue={(text) => void send(text)}
        onCancel={() => void stop()}
        // Stop shows only while connected with a turn to stop; a last-known running turn on a dropped connection offers none.
        isLoading={status.canStop}
        disabled={!status.canSend || outbox.sending}
        sessionHasMessages
        currentProvider={snapshot?.session.provider ?? 'claude-code'}
        currentModel={turnOptions.model ?? snapshot?.session.model ?? ''}
        // The mode tag is drawn for an agent that has modes.
        provider={snapshot?.session.provider}
        mode={turnOptions.mode}
        onModeChange={(mode) => setTurnOptions((previous) => ({ ...previous, mode }))}
        onModelChange={(model) => {
          const provider = snapshot?.session.provider ?? 'claude-code';
          if (!model.startsWith(`${provider}:`)) {
            setError(`This session runs ${provider} on ${label}; pick one of its models.`);
            return;
          }
          setTurnOptions((previous) => ({ ...previous, model }));
        }}
        showEffortLevel
        effortLevel={turnOptions.effortLevel ?? null}
        onEffortLevelChange={(effortLevel) => setTurnOptions((previous) => ({ ...previous, effortLevel }))}
        queueCount={host?.state?.queue.length}
      />
    </div>
  );
});
HostSessionTranscript.displayName = 'HostSessionTranscript';
