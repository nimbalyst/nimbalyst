/**
 * The send gate for trust (plan section 4). There is no trust modal on open;
 * instead a send is held, with the draft kept, in exactly two cases:
 *
 * - `needs_click`: the folder has never been configured and was not given the
 *   automatic default (it has its own MCP servers or Claude settings). Today
 *   that send would run with every tool call denied.
 * - `unchecked_agent`: the project's trust came from the automatic default
 *   and the session's agent has no checker of its own, so Agent-verified
 *   would let it run actions without checks.
 *
 * A choice the user made (trustSource 'user'), including revoking trust,
 * behaves exactly as before on every agent: the gate sends.
 */

import { atom } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { AGENTS_WITH_PERMISSION_CHECKER } from '../../../shared/agentReadiness';

export type TrustNoticeKind = 'default_applied' | 'needs_click' | 'unchecked_agent';
export type TrustSendGate = 'send' | 'needs_click' | 'unchecked_agent';

export interface RendererTrustState {
  permissionMode: 'ask' | 'allow-all' | 'bypass-all' | null;
  allowAllUsesClassifier: boolean;
  trustSource: 'default' | 'user';
  neverConfigured: boolean;
  hasOwnConfiguration: boolean;
  /** Default-sourced trust whose notice was not yet dismissed nor a message sent. Absent from older mains. */
  defaultNoticePending?: boolean;
}

/**
 * The ambient notice for a folder, derived from its trust record so that any
 * mount (StrictMode's double effect, a remount, a reload, another window)
 * shows the same thing. Never derived from applyDefaultTrust's one-shot
 * outcome, which answers 'configured' after its first call (P1).
 */
export function ambientTrustNoticeKind(state: RendererTrustState | null | undefined): TrustNoticeKind | null {
  if (!state) return null;
  if (state.permissionMode !== null && state.trustSource === 'default' && state.defaultNoticePending === true) {
    return 'default_applied';
  }
  if (state.permissionMode === null && state.neverConfigured && state.hasOwnConfiguration) return 'needs_click';
  return null;
}

/** Chat providers run no tools in the project; trust does not apply to them. */
const CHAT_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'openai', 'lmstudio', 'openai-compatible', 'openai-realtime']);

export function decideSendGate(state: RendererTrustState, provider: string | null | undefined): TrustSendGate {
  if (!provider || CHAT_PROVIDERS.has(provider)) return 'send';
  if (state.permissionMode === null) {
    return state.neverConfigured ? 'needs_click' : 'send';
  }
  if (state.trustSource === 'default' && !AGENTS_WITH_PERMISSION_CHECKER.has(provider)) {
    return 'unchecked_agent';
  }
  return 'send';
}

export interface TrustGateRequest {
  workspacePath: string;
  kind: Exclude<TrustSendGate, 'send'>;
  provider: string;
  resolve: (proceed: boolean) => void;
}

/** The held send, if any. The notice renders it and resolves it on click. */
export const trustGateRequestAtom = atom<TrustGateRequest | null>(null);

/** Bumped whenever a send goes through, so the "default applied" notice can step aside. */
export const trustSendSignalAtom = atom(0);

type TrustInvoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

function defaultInvoke(): TrustInvoke | null {
  if (typeof window === 'undefined' || !window.electronAPI?.invoke) return null;
  return window.electronAPI.invoke.bind(window.electronAPI) as TrustInvoke;
}

/**
 * Resolve true when the send may go now (immediately, or after the user's
 * click in the notice), false when the user dismissed the notice instead.
 * A failed trust read sends, which is what happened before this gate existed.
 */
export async function ensureTrustBeforeSend(
  workspacePath: string,
  provider: string | null | undefined,
  invoke: TrustInvoke | null = defaultInvoke(),
): Promise<boolean> {
  let state: RendererTrustState | null = null;
  if (invoke) {
    try {
      state = await invoke('permissions:getTrustState', workspacePath) as RendererTrustState;
    } catch (error) {
      console.warn('[trustGate] Trust state unavailable; sending as before:', error);
    }
  }
  const gate = state ? decideSendGate(state, provider) : 'send';
  if (gate === 'send') {
    // The first message retires the "default applied" notice for good.
    if (state?.defaultNoticePending && invoke) {
      void Promise.resolve(invoke('permissions:markDefaultTrustNoticeHandled', workspacePath)).catch((error) => {
        console.warn('[trustGate] Could not record the trust notice as handled:', error);
      });
    }
    store.set(trustSendSignalAtom, (count) => count + 1);
    return true;
  }
  // A second held send replaces the first; the first stays a draft.
  store.get(trustGateRequestAtom)?.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const request: TrustGateRequest = {
      workspacePath,
      kind: gate,
      provider: provider ?? '',
      resolve: (proceed) => {
        // The notice click and a permission broadcast can both release it.
        if (settled) return;
        settled = true;
        if (store.get(trustGateRequestAtom) === request) store.set(trustGateRequestAtom, null);
        if (proceed) store.set(trustSendSignalAtom, (count) => count + 1);
        resolve(proceed);
      },
    };
    store.set(trustGateRequestAtom, request);
  });
}

/**
 * A permission record was written while a send is held (the choices dialog,
 * including "Don't trust", Settings, the trust indicator, another window).
 * Re-read the trust state; when the gate no longer applies, release the held
 * send under that choice. An explicit "Don't trust" therefore sends into an
 * untrusted project, which behaves as an untrusted project always has for
 * that agent. Review V1-4.
 */
export async function reevaluateHeldTrustRequest(invoke: TrustInvoke | null = defaultInvoke()): Promise<void> {
  const request = store.get(trustGateRequestAtom);
  if (!request || !invoke) return;
  let state: RendererTrustState | null = null;
  try {
    state = await invoke('permissions:getTrustState', request.workspacePath) as RendererTrustState;
  } catch (error) {
    console.warn('[trustGate] Could not re-read trust state for a held send:', error);
    return;
  }
  if (!state || store.get(trustGateRequestAtom) !== request) return;
  if (decideSendGate(state, request.provider) === 'send') request.resolve(true);
}

export type HeldSendOutcome = 'sent' | 'empty' | 'blocked' | 'busy';

/**
 * Run a composer send through the trust gate without trusting what the
 * composer held at the press. While the notice waits the user can keep
 * editing, so after the gate releases the current draft, attachments, model
 * and mode are read again and that is what is sent (or nothing, when the
 * draft is now empty). If the agent changed while held, the gate runs again
 * for the new agent. A press while a send is already held or in flight is
 * ignored, so a message never goes twice. Review V1-2.
 *
 * `read` returns null when there is nothing to send. `send` receives the
 * snapshot it must send and is responsible for clearing only that content.
 */
export async function sendThroughTrustGate<T extends { provider: string | null | undefined }>(options: {
  workspacePath: string;
  inFlight: { current: boolean };
  read: () => T | null;
  send: (snapshot: T) => Promise<void>;
  invoke?: TrustInvoke | null;
}): Promise<HeldSendOutcome> {
  const { workspacePath, inFlight, read, send } = options;
  const invoke = options.invoke === undefined ? defaultInvoke() : options.invoke;
  if (inFlight.current) return 'busy';
  inFlight.current = true;
  try {
    let snapshot = read();
    if (!snapshot) return 'empty';
    for (;;) {
      const gatedProvider = snapshot.provider;
      if (!(await ensureTrustBeforeSend(workspacePath, gatedProvider, invoke))) return 'blocked';
      snapshot = read();
      if (!snapshot) return 'empty';
      if (snapshot.provider === gatedProvider) break;
    }
    await send(snapshot);
    return 'sent';
  } finally {
    inFlight.current = false;
  }
}
