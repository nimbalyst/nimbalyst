/**
 * Renderer view of agent readiness (see shared/agentReadiness.ts).
 *
 * Self-initialising: the first subscriber mounts the atom, which fetches the
 * cached snapshot from main and subscribes once to `agent-readiness:changed`.
 * Nothing in App.tsx has to start it, so every window that shows a readiness
 * surface gets it, and windows that never show one never ask.
 *
 * Readiness is advice. `signedIn: 'unknown'` is never treated as signed out.
 */

import { atom } from 'jotai';
import { DEFAULT_MODELS } from '@nimbalyst/runtime/ai/modelConstants';
import {
  AGENT_READINESS_CHANNELS,
  type AgentReadiness,
  type AgentReadinessId,
  type AgentReadinessSnapshot,
  type ClaudeSignInState,
  isAgentKnownReady,
  isAgentKnownSignedOut,
} from '../../../shared/agentReadiness';

type ElectronBridge = {
  invoke: (channel: string, ...args: unknown[]) => Promise<any>;
  on: (channel: string, listener: (...args: any[]) => void) => () => void;
};

function bridge(): ElectronBridge | null {
  if (typeof window === 'undefined') return null;
  const api = (window as unknown as { electronAPI?: Partial<ElectronBridge> }).electronAPI;
  if (!api?.invoke || !api.on) return null;
  return api as ElectronBridge;
}

/** Raw snapshot from main; null until the first answer arrives. */
export const agentReadinessSnapshotAtom = atom<AgentReadinessSnapshot | null>(null);

agentReadinessSnapshotAtom.onMount = (set) => {
  const api = bridge();
  if (!api) return;
  let disposed = false;
  const unsubscribe = api.on(AGENT_READINESS_CHANNELS.changed, (snapshot: AgentReadinessSnapshot) => {
    if (snapshot && Array.isArray(snapshot.agents)) set(snapshot);
  });
  api.invoke(AGENT_READINESS_CHANNELS.get)
    .then((snapshot: AgentReadinessSnapshot | null) => {
      if (!disposed && snapshot && Array.isArray(snapshot.agents)) set(snapshot);
    })
    .catch(() => {
      // Readiness is advisory; a missing handler leaves every surface hidden.
    });
  return () => {
    disposed = true;
    unsubscribe();
  };
};

/** Readiness keyed by agent id. */
export const agentReadinessByIdAtom = atom<Partial<Record<AgentReadinessId, AgentReadiness>>>((get) => {
  const snapshot = get(agentReadinessSnapshotAtom);
  const byId: Partial<Record<AgentReadinessId, AgentReadiness>> = {};
  for (const agent of snapshot?.agents ?? []) byId[agent.id] = agent;
  return byId;
});

/**
 * Map a model provider id to the agent whose sign-in it depends on.
 * `claude-code-cli` drives the same Claude login as the SDK agent, and the ACP
 * Codex transport reads the same `~/.codex/auth.json`.
 */
export function readinessIdForProvider(provider: string | null | undefined): AgentReadinessId | null {
  if (!provider) return null;
  switch (provider) {
    case 'claude-code':
    case 'claude-code-cli':
      return 'claude-code';
    case 'openai-codex':
    case 'openai-codex-acp':
      return 'openai-codex';
    case 'opencode':
    case 'copilot-cli':
    case 'grok-build':
    case 'cursor-agent':
    case 'antigravity-gemini-agent':
      return provider;
    default:
      return null;
  }
}

export function providerOfModel(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  const index = modelId.indexOf(':');
  return index > 0 ? modelId.slice(0, index) : modelId;
}

/** Default model to start a session on for each agent the first-session switch can pick. */
export const FIRST_SESSION_FALLBACK_MODELS: Readonly<Partial<Record<AgentReadinessId, string>>> = Object.freeze({
  'openai-codex': DEFAULT_MODELS['openai-codex'],
});

/** Agents considered, in order, when Claude is known signed out. */
const FIRST_SESSION_FALLBACK_ORDER: readonly AgentReadinessId[] = ['openai-codex'];

/**
 * Pure rule for the first-session switch, testable without atoms.
 *
 * Only applies with no stored default model, when Claude is known signed out
 * (never 'unknown'), and another enabled agent is known Ready (never
 * 'unknown'). Returns the agent to start on, or null to keep the default.
 */
export function chooseFirstSessionAgent(params: {
  hasStoredDefaultModel: boolean;
  defaultModel: string;
  readiness: Partial<Record<AgentReadinessId, AgentReadiness>>;
  fallbackModels?: Readonly<Partial<Record<AgentReadinessId, string>>>;
}): { from: AgentReadinessId; to: AgentReadinessId; model: string } | null {
  if (params.hasStoredDefaultModel) return null;
  const defaultAgent = readinessIdForProvider(providerOfModel(params.defaultModel));
  if (defaultAgent !== 'claude-code') return null;
  if (!isAgentKnownSignedOut(params.readiness['claude-code'])) return null;
  const models = params.fallbackModels ?? FIRST_SESSION_FALLBACK_MODELS;
  for (const candidate of FIRST_SESSION_FALLBACK_ORDER) {
    const model = models[candidate];
    if (model && isAgentKnownReady(params.readiness[candidate])) {
      return { from: 'claude-code', to: candidate, model };
    }
  }
  return null;
}

/** Other agents that are known Ready, for "Use Codex instead" offers. */
export function otherReadyAgents(
  readiness: Partial<Record<AgentReadinessId, AgentReadiness>>,
  exclude: AgentReadinessId | null,
): AgentReadiness[] {
  return Object.values(readiness).filter(
    (agent): agent is AgentReadiness => !!agent && agent.id !== exclude && isAgentKnownReady(agent),
  );
}

// ---------------------------------------------------------------------------
// Claude background sign-in
// ---------------------------------------------------------------------------

export const claudeSignInStateAtom = atom<ClaudeSignInState>({ phase: 'idle' });

claudeSignInStateAtom.onMount = (set) => {
  const api = bridge();
  if (!api) return;
  let disposed = false;
  const unsubscribe = api.on(AGENT_READINESS_CHANNELS.claudeSignInChanged, (state: ClaudeSignInState) => {
    if (state && typeof state.phase === 'string') set(state);
  });
  api.invoke(AGENT_READINESS_CHANNELS.claudeSignInGet)
    .then((state: ClaudeSignInState | null) => {
      if (!disposed && state && typeof state.phase === 'string') set(state);
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unsubscribe();
  };
};

/** Whether the sign-in dialog is open, and which surface opened it. */
export const claudeSignInDialogAtom = atom<{ open: boolean; surface: string }>({ open: false, surface: '' });

/**
 * Start the background Claude sign-in and open the dialog that shows the
 * authorize link and the paste-code field.
 */
export const startClaudeSignInAtom = atom(null, async (_get, set, surface: string) => {
  set(claudeSignInDialogAtom, { open: true, surface });
  const api = bridge();
  if (!api) return;
  try {
    const state = await api.invoke(AGENT_READINESS_CHANNELS.claudeSignInStart, { surface });
    if (state && typeof state.phase === 'string') set(claudeSignInStateAtom, state);
  } catch (error) {
    set(claudeSignInStateAtom, {
      phase: 'failed',
      surface,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

export async function submitClaudeSignInCode(code: string): Promise<void> {
  await bridge()?.invoke(AGENT_READINESS_CHANNELS.claudeSignInSubmitCode, code);
}

export async function cancelClaudeSignIn(): Promise<void> {
  await bridge()?.invoke(AGENT_READINESS_CHANNELS.claudeSignInCancel);
}

export async function refreshAgentReadiness(): Promise<void> {
  await bridge()?.invoke(AGENT_READINESS_CHANNELS.refresh).catch(() => {});
}
