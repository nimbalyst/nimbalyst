import React from 'react';
import { AGENT_READINESS_CHANNELS, type AgentReadiness } from '../../../shared/agentReadiness';

/** Downloads an agent this build does not bundle. Progress arrives with the readiness snapshot. */
export function AgentInstallButton({ agent, className }: { agent: AgentReadiness; className: string }): React.ReactElement {
  const { phase, percent } = agent.install ?? {};
  return (
    <button
      type="button"
      className={className}
      disabled={phase === 'installing'}
      onClick={() => { void window.electronAPI.invoke(AGENT_READINESS_CHANNELS.install, agent.id); }}
      data-testid={`agent-install-${agent.id}`}
    >
      {phase === 'installing' ? `Installing ${percent ?? 0}%` : phase === 'failed' ? 'Try again' : 'Install'}
    </button>
  );
}
