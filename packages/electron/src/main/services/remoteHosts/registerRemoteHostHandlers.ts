/**
 * IPC for remote hosts. One channel per operation:
 *
 * - Operations the sandbox route already has a channel for (watch, unwatch,
 *   queue a prompt, cancel) are reached through those channels: their
 *   handlers in `registerRemoteSessionHandlers.ts` branch to the functions
 *   below at the top for a `host:` session key and leave the sandbox path as
 *   it was.
 * - Everything else is a `remote-hosts:*` channel here.
 *
 * The host service is created on the first call, not at registration (the
 * module is imported statically; `getHostConnections` builds the singleton).
 */

import { app, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { safeHandle } from '../../utils/ipcRegistry';
import { getHostConnections, getHostSetup, getHostSync, hostListProblem } from './service';
import { setDevSetupPackage, setDevSshProgram } from './devSshProgram';
import { hostListExists } from './lifecycle';
import type { HostPromptOptions } from '@nimbalyst/collab-protocol';
import { answerFailure, HostConnectionsError, requestFailure, type AddHostInput, type HostSessionSnapshot, type HostView } from './HostConnections';
import type { AddHostField } from './addHostInput';
import type { HostSetupAction, HostSetupReply } from '../../../shared/remoteHostSetup';

/** What the add form gets back: the saved host, or main's reason and the field it is about (nothing saved). */
export type AddHostReply = { ok: true; view: HostView } | { ok: false; field?: AddHostField; message: string };

/** Main's reason for the form, when it is about what was typed; any other error is thrown again. */
function addRefusal(error: unknown): AddHostReply {
  if (error instanceof HostConnectionsError && (error.code === 'invalidInput' || error.code === 'shutDown')) {
    return { ok: false, ...(error.field ? { field: error.field } : {}), message: error.message };
  }
  throw error;
}

const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

const SETUP_CHANNELS: ReadonlyArray<readonly [string, Exclude<HostSetupAction, 'start'>]> = [
  ['remote-hosts:setup-look', 'look'],
  ['remote-hosts:setup', 'setup'],
  ['remote-hosts:setup-update', 'update'],
  ['remote-hosts:setup-uninstall', 'uninstall'],
];

const connections = () => getHostConnections();

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4_096) throw new Error(`${name} is required.`);
  return value;
}

function requireWatchId(watchId: unknown): string {
  if (typeof watchId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(watchId)) throw new Error('Invalid remote transcript subscription.');
  return watchId;
}

// ---------------------------------------------------------------------------
// The host branch of the existing remote-session channels
// ---------------------------------------------------------------------------

/**
 * Watches of host sessions, keyed `sender.id:watchId` like the sandbox's own
 * registry. A watch id names one subscription for its window, whichever route
 * it is on: `registerRemoteSessionHandlers.ts` ends the other route's watch
 * under the same id before starting one, and `unwatch` ends both. Nothing in
 * a watch is awaited (the service is created synchronously), so a watch is
 * registered within its own handler call: an unwatch, a newer watch or the
 * window closing that arrives later always finds it.
 */
const hostWatches = new Map<string, () => void>();

/** `ai:watchRemoteSession` for a `host:` key: snapshots go to this window only, on `ai:remoteSessionSnapshot`. */
export async function watchHostSession(event: IpcMainInvokeEvent, sessionKey: string, watchIdInput: unknown): Promise<{ success: true }> {
  const watchId = requireWatchId(watchIdInput);
  const sender: WebContents = event.sender;
  const key = `${sender.id}:${watchId}`;
  // A watch with this id replaces the earlier one.
  hostWatches.get(key)?.();
  // A window already gone gets nothing.
  if (sender.isDestroyed()) return { success: true };
  let ended = false;
  let unwatch: (() => void) | null = null;
  const cleanup = () => {
    if (ended) return;
    ended = true;
    unwatch?.();
    if (hostWatches.get(key) === cleanup) hostWatches.delete(key);
    sender.removeListener('destroyed', cleanup);
  };
  // Main ends the watch itself when its route is removed, right after its last publication: the entry goes now.
  unwatch = connections().watch(sessionKey, key, (snapshot: HostSessionSnapshot) => {
    if (!ended && !sender.isDestroyed()) sender.send('ai:remoteSessionSnapshot', { watchId, snapshot });
  }, cleanup);
  hostWatches.set(key, cleanup);
  sender.once('destroyed', cleanup);
  return { success: true };
}

/** Windows that have shown some host's session list group, each with its three page-is-gone listeners on until it closes. */
const listWindows = new Set<number>();

/**
 * `remote-hosts:show-list`: whether this window shows a folder's group in the
 * session list. While one does, main keeps the list fresh and sends it on
 * `remote-hosts:sessions-changed`. A window says it once per folder however
 * many groups it draws for it.
 */
export function showHostList(event: IpcMainInvokeEvent, routeId: string, folderId: string, shown: boolean): void {
  const sender: WebContents = event.sender;
  const watcher = String(sender.id);
  if (!shown) { connections().hideList(routeId, watcher, folderId); return; }
  if (sender.isDestroyed()) return;
  connections().showList(routeId, watcher, folderId);
  if (listWindows.has(sender.id)) return;
  listWindows.add(sender.id);
  // A page that crashed or was left for another one draws no group any more, and cannot say so itself.
  const pageGone = () => connections().hideList(null, watcher);
  sender.on('render-process-gone', pageGone);
  sender.on('did-navigate', pageGone);
  sender.once('destroyed', () => {
    sender.removeListener('render-process-gone', pageGone);
    sender.removeListener('did-navigate', pageGone);
    listWindows.delete(sender.id);
    pageGone();
  });
}

/** A window asks for the host list once, when its page starts: what an earlier page in it showed is no longer shown. */
function resetShownLists(sender: WebContents | undefined): void {
  if (sender && listWindows.has(sender.id)) connections().hideList(null, String(sender.id));
}

/** Ends this window's host watch with this id, if there is one (pending or running). Never loads the service. */
export function unwatchHostSession(event: IpcMainInvokeEvent, watchId: unknown): void {
  if (typeof watchId !== 'string') return;
  hostWatches.get(`${event.sender.id}:${watchId}`)?.();
}

/**
 * `ai:queueRemotePrompt` for a `host:` key. The prompt goes to the route's
 * outbox and is on disk before it is sent. Every answer is an outcome the
 * view reads (`HostRequestOutcome`): a refusal before anything was saved
 * (attachments, empty text, an unknown session) is `notSaved`; a call that
 * fails in a way that says nothing about what was saved still rejects, and
 * the view treats it as unknown. `options.promptId` lets the view name the
 * prompt before the answer arrives, so it can find it in the outbox.
 */
export async function queueHostPrompt(sessionKey: string, prompt: unknown, attachments: unknown, options: unknown) {
  const picked = options && typeof options === 'object' ? options as { model?: unknown; mode?: unknown; effortLevel?: unknown; promptId?: unknown } : {};
  const promptId = typeof picked.promptId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(picked.promptId) ? picked.promptId : undefined;
  const refuse = (message: string) => ({ ok: false as const, id: promptId ?? '', promptId: promptId ?? '', state: 'notSaved' as const, message });
  if (Array.isArray(attachments) && attachments.length > 0) return refuse('Attachments cannot be sent to a remote host yet.');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100_000) return refuse('Enter a prompt of at most 100,000 characters.');
  const hostOptions: HostPromptOptions = {
    ...(typeof picked.model === 'string' ? { model: picked.model } : {}),
    ...(picked.mode === 'planning' || picked.mode === 'agent' ? { mode: picked.mode as 'planning' | 'agent' } : {}),
    ...(typeof picked.effortLevel === 'string' && EFFORT_LEVELS.has(picked.effortLevel) ? { effortLevel: picked.effortLevel as NonNullable<HostPromptOptions['effortLevel']> } : {}),
  };
  try {
    const outcome = await connections().submitPrompt(sessionKey, { text: prompt, ...(promptId ? { promptId } : {}), ...(Object.keys(hostOptions).length > 0 ? { options: hostOptions } : {}) });
    return { promptId: outcome.id, ...outcome };
  } catch (error) {
    const failure = requestFailure(promptId ?? '', error);
    if (failure) return { promptId: failure.id, ...failure };
    throw error;
  }
}

/** `ai:cancelRemoteSession` for a `host:` key: stop the running turn. */
export async function cancelHostSession(sessionKey: string) {
  return connections().stop(sessionKey);
}

// ---------------------------------------------------------------------------
// remote-hosts:* channels
// ---------------------------------------------------------------------------

export function registerRemoteHostHandlers(isPackaged: boolean = app.isPackaged): void {
  // Available in every build: the settings page adds hosts through it. Main checks every field (`addHostInput.ts`).
  safeHandle('remote-hosts:add', async (_event, input: AddHostInput): Promise<AddHostReply> => {
    if (!input || typeof input !== 'object') return { ok: false, message: 'Host details are required.' };
    const field = (value: unknown) => (typeof value === 'string' ? value : undefined);
    try {
      const view = await connections().add({
        sshAlias: field(input.sshAlias) ?? '',
        remoteFolder: field(input.remoteFolder) ?? '',
        ...(field(input.label) !== undefined ? { label: field(input.label) } : {}),
        ...(Array.isArray(input.remoteCommand) ? { remoteCommand: input.remoteCommand } : {}),
        ...(field(input.remoteCommandText) !== undefined ? { remoteCommandText: field(input.remoteCommandText) } : {}),
        ...(field(input.remoteStateDir) !== undefined ? { remoteStateDir: field(input.remoteStateDir) } : {}),
        // Only what the person saw: the row is drawn while it is offered. Not known yet counts as not offered, and nothing waits for it.
        ...(input.throughSync === true && getHostSync().offered() ? { throughSync: true } : {}),
      });
      return { ok: true, view };
    } catch (error) {
      return addRefusal(error);
    }
  });
  safeHandle('remote-hosts:add-folder', async (_event, routeId: string, input?: { path?: unknown }): Promise<AddHostReply> => {
    try {
      return { ok: true, view: await connections().addFolder(requireString(routeId, 'routeId'), { path: input?.path }) };
    } catch (error) {
      return addRefusal(error);
    }
  });
  safeHandle('remote-hosts:remove-folder', async (_event, routeId: string, folderId: string) => connections().removeFolder(requireString(routeId, 'routeId'), requireString(folderId, 'folderId')));
  safeHandle('remote-hosts:list-problem', async () => (hostListExists() ? hostListProblem() : null));
  // Every window's session list asks this once at start. With no host list
  // file it answers without creating the service, a store or a client.
  safeHandle('remote-hosts:list', async (event) => {
    resetShownLists(event?.sender);
    return hostListExists() ? connections().list() : [];
  });
  safeHandle('remote-hosts:show-list', async (event, routeId: string, folderId: string, shown: unknown) => showHostList(event, requireString(routeId, 'routeId'), requireString(folderId, 'folderId'), shown === true));
  safeHandle('remote-hosts:status', async (_event, routeId: string) => connections().status(requireString(routeId, 'routeId')));
  // `uninstall`: the program setup put on that machine goes first, and the host stays in the list when that does not work.
  safeHandle('remote-hosts:remove', async (_event, routeId: string, input?: { uninstall?: unknown; node?: unknown }) => {
    const id = requireString(routeId, 'routeId');
    if (input?.uninstall === true) {
      const kept = await getHostSetup().uninstallFirst(id, input.node === undefined ? {} : { node: requireString(input.node, 'node') });
      if (kept) return kept;
    }
    return connections().remove(id);
  });
  safeHandle('remote-hosts:retry', async (_event, routeId: string) => {
    const id = requireString(routeId, 'routeId');
    // Asking to connect also asks for an installed host to be started, if the next attempt finds none running.
    getHostSetup().onRetry(id);
    return connections().retry(id);
  });
  // Setting up the machine a route names (hostSetup.ts). Each answers as soon as the action has started
  // (`HostSetupReply`); progress and outcome come on `remote-hosts:setup-changed` and from `setup-state`.
  safeHandle('remote-hosts:setup-state', async (_event, routeId: string) => getHostSetup().state(requireString(routeId, 'routeId')));
  for (const [channel, action] of SETUP_CHANNELS) {
    safeHandle(channel, async (_event, routeId: string, input?: { node?: unknown }): Promise<HostSetupReply> => {
      const node = input?.node === undefined ? undefined : requireString(input.node, 'node');
      return getHostSetup().act(requireString(routeId, 'routeId'), action, node === undefined ? {} : { node });
    });
  }
  // The page's own look, which nobody pressed for: main says whether one is due.
  safeHandle('remote-hosts:setup-look-by-itself', async (_event, routeId: string): Promise<boolean> => getHostSetup().lookByItself(requireString(routeId, 'routeId')));
  // Reaching hosts through Nimbalyst sync (hostSync.ts, hostJoin.ts). What is not answered here comes on
  // `remote-hosts:status-changed` (the host's line), `sync-changed` (the account), `devices-changed` and `device-notice`.
  // `look`: the settings page is open. Without it nothing is asked of anybody.
  safeHandle('remote-hosts:sync', async (_event, input?: { look?: unknown }) => (input?.look === true ? getHostSync().look() : getHostSync().account()));
  safeHandle('remote-hosts:set-sync', async (_event, routeId: string, input?: { on?: unknown; confirmed?: unknown }) => {
    if (typeof input?.on !== 'boolean') throw new Error('on is required.');
    return getHostSync().setSwitch(requireString(routeId, 'routeId'), input.on, input.confirmed === true);
  });
  safeHandle('remote-hosts:devices', async (_event, routeId: string) => getHostSync().devices(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:remove-device', async (_event, routeId: string, input?: { key?: unknown; addedAt?: unknown; confirmed?: unknown }) => {
    if (typeof input?.addedAt !== 'number') throw new Error('addedAt is required.');
    return getHostSync().removeDevice(requireString(routeId, 'routeId'), { key: requireString(input.key, 'key'), addedAt: input.addedAt }, input.confirmed === true);
  });
  safeHandle('remote-hosts:create-code', async (_event, routeId: string) => getHostSync().createCode(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:cancel-code', async (_event, routeId: string) => getHostSync().cancelCode(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:answer-join', async (_event, routeId: string, input?: { requestId?: unknown; allow?: unknown }) => {
    if (typeof input?.allow !== 'boolean') throw new Error('allow is required.');
    return getHostSync().answerJoin(requireString(routeId, 'routeId'), requireString(input.requestId, 'requestId'), input.allow);
  });
  safeHandle('remote-hosts:read-code', async (_event, code: string) => getHostSync().join.readCode(requireString(code, 'code')));
  safeHandle('remote-hosts:link', async (_event, code: string) => getHostSync().join.link(requireString(code, 'code')));
  safeHandle('remote-hosts:cancel-link', async () => getHostSync().join.cancelLink());
  safeHandle('remote-hosts:ask-to-join', async (_event, keyId: string) => getHostSync().join.askToJoin(requireString(keyId, 'keyId')));
  safeHandle('remote-hosts:confirm-join', async (_event, same: unknown) => getHostSync().join.confirmJoin(same === true));
  safeHandle('remote-hosts:cancel-join', async () => getHostSync().join.cancelJoin());
  // The confirmation names the host the card showed; main refuses (a typed reply) if the route reaches another now.
  safeHandle('remote-hosts:confirm-replaced-host', async (_event, routeId: string, hostId: string) => connections().confirmReplacedHost(requireString(routeId, 'routeId'), requireString(hostId, 'hostId')));
  safeHandle('remote-hosts:list-sessions', async (_event, routeId: string, folderId: string) => connections().listSessions(requireString(routeId, 'routeId'), requireString(folderId, 'folderId')));
  safeHandle('remote-hosts:list-providers', async (_event, routeId: string) => connections().listProviders(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:create-session', async (_event, routeId: string, input: { folderId?: unknown; provider?: unknown; model?: unknown; mode?: unknown; initialPrompt?: unknown; requestId?: unknown }) => {
    const prompt = input?.initialPrompt as { text?: unknown } | undefined;
    const requestId = typeof input?.requestId === 'string' ? input.requestId : '';
    // Failures arrive as outcomes, like a prompt's, so a later screen can tell not saved from queued.
    return connections().createSession(requireString(routeId, 'routeId'), {
      folderId: requireString(input?.folderId, 'folderId'),
      provider: requireString(input?.provider, 'provider'),
      ...(typeof input?.model === 'string' ? { model: input.model } : {}),
      ...(input?.mode === 'planning' || input?.mode === 'agent' || input?.mode === 'auto' ? { mode: input.mode } : {}),
      ...(prompt && typeof prompt.text === 'string' && prompt.text.trim() ? { initialPrompt: { text: prompt.text } } : {}),
      ...(typeof input?.requestId === 'string' ? { requestId: input.requestId } : {}),
    }).then((result) => ({ ok: true as const, ...result }), (error: unknown) => {
      const failure = requestFailure(requestId, error);
      if (failure) return failure;
      throw error;
    });
  });
  safeHandle('remote-hosts:answer-decision', async (_event, sessionKey: string, input: { decisionId?: unknown; answerId?: unknown; answer?: unknown; card?: unknown }) => {
    const answer = input?.answer as { type?: unknown; value?: unknown } | undefined;
    if (!answer || (answer.type !== 'answer' && answer.type !== 'decline')) throw new Error('An answer or a decline is required.');
    const decisionId = requireString(input.decisionId, 'decisionId');
    const answerId = typeof input.answerId === 'string' ? input.answerId : '';
    // A window answers from a drawn card; the service checks the card still raised this decision.
    const card = input.card as { toolCallId?: unknown; epoch?: unknown } | undefined;
    if (!card || typeof card !== 'object') throw new Error('The card the answer came from is required.');
    try {
      return await connections().answerDecision(requireString(sessionKey, 'sessionKey'), {
        decisionId,
        answer: answer.type === 'decline' ? { type: 'decline' } : { type: 'answer', value: answer.value },
        ...(answerId ? { answerId } : {}),
        card: { toolCallId: requireString(card.toolCallId, 'card.toolCallId'), epoch: requireString(card.epoch, 'card.epoch') },
      });
    } catch (error) {
      // What became of the answer's outbox entry, as an outcome the widget shows.
      const failure = answerFailure({ decisionId, answerId }, error);
      if (failure) return failure;
      throw error;
    }
  });
  safeHandle('remote-hosts:load-older', async (_event, sessionKey: string, beforeSeq: number) => connections().loadOlder(requireString(sessionKey, 'sessionKey'), beforeSeq));
  safeHandle('remote-hosts:send-again', async (_event, routeId: string, id: string) => connections().sendAgain(requireString(routeId, 'routeId'), requireString(id, 'id')));
  safeHandle('remote-hosts:check-status', async (_event, routeId: string, id: string) => connections().checkStatus(requireString(routeId, 'routeId'), requireString(id, 'id')));
  safeHandle('remote-hosts:outbox', async (_event, routeId: string) => connections().outbox(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:refresh-view', async (_event, sessionKey: string) => connections().refreshView(requireString(sessionKey, 'sessionKey')));
  // Development builds only, never registered in a packaged app: an in-memory
  // stand-in for ssh, for checking the route on one machine. Not persisted.
  if (!isPackaged) {
    safeHandle('remote-hosts:dev-set-ssh-program', async (_event, file: unknown) => {
      setDevSshProgram(file === null ? null : requireString(file, 'file'), app.isPackaged);
      return { ok: true };
    });
    // Another package for setup to install, such as a tarball already on the remote machine. Null: the published one.
    safeHandle('remote-hosts:dev-set-setup-package', async (_event, spec: unknown) => {
      setDevSetupPackage(spec === null ? null : requireString(spec, 'spec'), app.isPackaged);
      return { ok: true };
    });
  }
}
