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
import { getHostConnections } from './service';
import { setDevSshProgram } from './devSshProgram';
import type { HostPromptOptions } from '@nimbalyst/collab-protocol';
import type { AddHostInput, HostSessionSnapshot } from './HostConnections';

const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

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
  const unwatch = connections().watch(sessionKey, key, (snapshot: HostSessionSnapshot) => {
    if (!ended && !sender.isDestroyed()) sender.send('ai:remoteSessionSnapshot', { watchId, snapshot });
  });
  const cleanup = () => {
    if (ended) return;
    ended = true;
    unwatch();
    if (hostWatches.get(key) === cleanup) hostWatches.delete(key);
    sender.removeListener('destroyed', cleanup);
  };
  hostWatches.set(key, cleanup);
  sender.once('destroyed', cleanup);
  return { success: true };
}

/** Ends this window's host watch with this id, if there is one (pending or running). Never loads the service. */
export function unwatchHostSession(event: IpcMainInvokeEvent, watchId: unknown): void {
  if (typeof watchId !== 'string') return;
  hostWatches.get(`${event.sender.id}:${watchId}`)?.();
}

/** `ai:queueRemotePrompt` for a `host:` key. The prompt goes to the route's outbox and is on disk before it is sent. */
export async function queueHostPrompt(sessionKey: string, prompt: unknown, attachments: unknown, options: unknown) {
  if (Array.isArray(attachments) && attachments.length > 0) throw new Error('Attachments cannot be sent to a remote host yet.');
  const picked = options && typeof options === 'object' ? options as { model?: unknown; mode?: unknown; effortLevel?: unknown } : {};
  const hostOptions: HostPromptOptions = {
    ...(typeof picked.model === 'string' ? { model: picked.model } : {}),
    ...(picked.mode === 'planning' || picked.mode === 'agent' ? { mode: picked.mode as 'planning' | 'agent' } : {}),
    ...(typeof picked.effortLevel === 'string' && EFFORT_LEVELS.has(picked.effortLevel) ? { effortLevel: picked.effortLevel as NonNullable<HostPromptOptions['effortLevel']> } : {}),
  };
  const outcome = await connections().submitPrompt(sessionKey, { text: requireString(prompt, 'prompt'), ...(Object.keys(hostOptions).length > 0 ? { options: hostOptions } : {}) });
  return { promptId: outcome.id, ...outcome };
}

/** `ai:cancelRemoteSession` for a `host:` key: stop the running turn. */
export async function cancelHostSession(sessionKey: string) {
  return connections().stop(sessionKey);
}

// ---------------------------------------------------------------------------
// remote-hosts:* channels
// ---------------------------------------------------------------------------

export function registerRemoteHostHandlers(isPackaged: boolean = app.isPackaged): void {
  safeHandle('remote-hosts:add', async (_event, input: AddHostInput) => {
    if (!input || typeof input !== 'object') throw new Error('Host details are required.');
    return connections().add({
      sshAlias: requireString(input.sshAlias, 'sshAlias'),
      remoteFolder: requireString(input.remoteFolder, 'remoteFolder'),
      ...(typeof input.label === 'string' ? { label: input.label } : {}),
      ...(Array.isArray(input.remoteCommand) && input.remoteCommand.every((word) => typeof word === 'string') ? { remoteCommand: input.remoteCommand } : {}),
      ...(typeof input.remoteStateDir === 'string' ? { remoteStateDir: input.remoteStateDir } : {}),
    });
  });
  safeHandle('remote-hosts:list', async () => connections().list());
  safeHandle('remote-hosts:status', async (_event, routeId: string) => connections().status(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:remove', async (_event, routeId: string) => connections().remove(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:retry', async (_event, routeId: string) => connections().retry(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:list-sessions', async (_event, routeId: string) => connections().listSessions(requireString(routeId, 'routeId')));
  safeHandle('remote-hosts:create-session', async (_event, routeId: string, input: { provider?: unknown; model?: unknown; mode?: unknown; initialPrompt?: unknown; requestId?: unknown }) => {
    const prompt = input?.initialPrompt as { text?: unknown } | undefined;
    return connections().createSession(requireString(routeId, 'routeId'), {
      provider: requireString(input?.provider, 'provider'),
      ...(typeof input?.model === 'string' ? { model: input.model } : {}),
      ...(input?.mode === 'planning' || input?.mode === 'agent' || input?.mode === 'auto' ? { mode: input.mode } : {}),
      ...(prompt && typeof prompt.text === 'string' && prompt.text.trim() ? { initialPrompt: { text: prompt.text } } : {}),
      ...(typeof input?.requestId === 'string' ? { requestId: input.requestId } : {}),
    });
  });
  safeHandle('remote-hosts:answer-decision', async (_event, sessionKey: string, input: { decisionId?: unknown; answerId?: unknown; answer?: unknown }) => {
    const answer = input?.answer as { type?: unknown; value?: unknown } | undefined;
    if (!answer || (answer.type !== 'answer' && answer.type !== 'decline')) throw new Error('An answer or a decline is required.');
    return connections().answerDecision(requireString(sessionKey, 'sessionKey'), {
      decisionId: requireString(input.decisionId, 'decisionId'),
      answer: answer.type === 'decline' ? { type: 'decline' } : { type: 'answer', value: answer.value },
      ...(typeof input.answerId === 'string' ? { answerId: input.answerId } : {}),
    });
  });
  safeHandle('remote-hosts:load-older', async (_event, sessionKey: string, beforeSeq: number) => connections().loadOlder(requireString(sessionKey, 'sessionKey'), beforeSeq));
  safeHandle('remote-hosts:send-again', async (_event, routeId: string, id: string) => connections().sendAgain(requireString(routeId, 'routeId'), requireString(id, 'id')));
  safeHandle('remote-hosts:check-status', async (_event, routeId: string, id: string) => connections().checkStatus(requireString(routeId, 'routeId'), requireString(id, 'id')));
  safeHandle('remote-hosts:outbox', async (_event, routeId: string) => connections().outbox(requireString(routeId, 'routeId')));
  // Development builds only, never registered in a packaged app: an in-memory
  // stand-in for ssh, for checking the route on one machine. Not persisted.
  if (!isPackaged) {
    safeHandle('remote-hosts:dev-set-ssh-program', async (_event, file: unknown) => {
      setDevSshProgram(file === null ? null : requireString(file, 'file'), app.isPackaged);
      return { ok: true };
    });
  }
}
