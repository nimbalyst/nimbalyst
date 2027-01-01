/**
 * Agent readiness: one answer per coding agent about whether a first message
 * can work, shared by the main-process probe and every renderer surface that
 * shows it (start page "Your agents", the composer strip, the model picker,
 * the transcript login widget, the first-session agent choice).
 *
 * The one rule every consumer must keep: `signedIn: 'unknown'` is never shown
 * or acted on as signed out. A probe that timed out, ran offline, or has no
 * cheap way to ask reports unknown, and unknown never steers anyone away from
 * an agent that might work.
 */

export type AgentReadinessId =
  | 'claude-code'
  | 'openai-codex'
  | 'opencode'
  | 'copilot-cli'
  | 'grok-build'
  | 'cursor-agent'
  | 'antigravity-gemini-agent';

export type AgentSignedInState = true | false | 'unknown';

/** Download state of an agent this build does not bundle. */
export interface AgentInstallState {
  phase: 'available' | 'installing' | 'failed';
  percent?: number;
  error?: string;
}

export interface AgentReadiness {
  id: AgentReadinessId;
  /** Neutral display name ("Claude Agent", "OpenAI Codex"). */
  label: string;
  installed: boolean;
  /** Set when the agent is not installed and the app can download it. */
  install?: AgentInstallState;
  signedIn: AgentSignedInState;
  /** Effective enabled state, defaults applied. */
  enabled: boolean;
  /** One line for the "Your agents" row. */
  detail: string;
  /** True once this agent's slowest probe has answered (or was skipped). */
  settled: boolean;
}

export interface AgentReadinessSnapshot {
  agents: AgentReadiness[];
  /** True once every probe has answered. */
  settled: boolean;
  updatedAt: number;
}

export type ClaudeSignInPhase =
  | 'idle'
  | 'starting'
  | 'waiting-for-browser'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface ClaudeSignInState {
  phase: ClaudeSignInPhase;
  /** Authorize link printed by the CLI, once seen. */
  authUrl?: string;
  /** Short reason on failure. */
  error?: string;
  /** Surface that started the attempt, for analytics. */
  surface?: string;
}

export const AGENT_READINESS_CHANNELS = {
  /** invoke: () => AgentReadinessSnapshot (cached, never waits for a probe) */
  get: 'agent-readiness:get',
  /** invoke: () => AgentReadinessSnapshot (re-runs the probes, then answers) */
  refresh: 'agent-readiness:refresh',
  /** invoke: (id: AgentReadinessId) => void; progress arrives in the snapshot */
  install: 'agent-readiness:install',
  /** event: AgentReadinessSnapshot */
  changed: 'agent-readiness:changed',
  /** invoke: ({ surface }) => ClaudeSignInState */
  claudeSignInStart: 'agent-readiness:claude-sign-in-start',
  /** invoke: (code: string) => void */
  claudeSignInSubmitCode: 'agent-readiness:claude-sign-in-submit-code',
  /** invoke: () => void */
  claudeSignInCancel: 'agent-readiness:claude-sign-in-cancel',
  /** invoke: () => ClaudeSignInState */
  claudeSignInGet: 'agent-readiness:claude-sign-in-get',
  /** event: ClaudeSignInState */
  claudeSignInChanged: 'agent-readiness:claude-sign-in-changed',
  /** invoke: ({ provider, surface, outcome: 'started' | 'failed', reason? }) => void */
  signInEvent: 'agent-readiness:sign-in-event',
} as const;

export const AGENT_READINESS_LABELS: Readonly<Record<AgentReadinessId, string>> = Object.freeze({
  'claude-code': 'Claude Agent',
  'openai-codex': 'OpenAI Codex',
  opencode: 'OpenCode',
  'copilot-cli': 'GitHub Copilot',
  'grok-build': 'Grok Build',
  'cursor-agent': 'Cursor Agent',
  'antigravity-gemini-agent': 'Gemini',
});

/**
 * Agents whose "Agent-verified" permission mode actually checks each action
 * before it runs. Every other agent runs actions without a checker even when
 * the project is Agent-verified (NIM-7937 tracks changing that).
 */
export const AGENTS_WITH_PERMISSION_CHECKER: ReadonlySet<string> = new Set(['claude-code', 'openai-codex']);

export function isAgentKnownReady(agent: Pick<AgentReadiness, 'installed' | 'signedIn' | 'enabled'> | undefined): boolean {
  return !!agent && agent.enabled && agent.installed && agent.signedIn === true;
}

export function isAgentKnownSignedOut(agent: Pick<AgentReadiness, 'installed' | 'signedIn'> | undefined): boolean {
  return !!agent && agent.installed && agent.signedIn === false;
}
