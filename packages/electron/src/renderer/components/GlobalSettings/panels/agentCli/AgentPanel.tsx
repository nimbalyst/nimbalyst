import React from 'react';
import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import { cliAgent } from '../../../../../shared/cliAgents';
import { AlphaBadge, SETTINGS_ALPHA_TOOLTIP } from '../../../common/AlphaBadge';
import { SettingsToggle } from '../../SettingsToggle';

/** An agent's settings page: what it is, the switch that enables it and, while it is on, its settings. */
export function AgentPanel({ agentId, enabled, onToggle, children }: {
  agentId: CliAgentId;
  enabled: boolean | undefined;
  onToggle: (enabled: boolean) => void;
  children: React.ReactNode;
}): React.ReactElement {
  const { title, description, alpha } = cliAgent(agentId);
  return (
    <div className="provider-panel flex flex-col">
      <div className="provider-panel-header mb-6 border-b border-[var(--nim-border)] pb-4">
        <h3 className="provider-panel-title mb-2 flex items-center gap-2 text-xl font-semibold leading-tight text-[var(--nim-text)]">
          {title}
          {alpha && <AlphaBadge size="sm" tooltip={SETTINGS_ALPHA_TOOLTIP} />}
        </h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">{description}</p>
      </div>
      <SettingsToggle variant="enable" settingId={`${agentId}.enabled`} checked={!!enabled} onChange={onToggle} />
      {enabled && children}
    </div>
  );
}
