import React from 'react';
import { ProviderConfig } from '../../Settings/SettingsView';
import { AgentInstallation } from './agentCli/AgentInstallation';
import { AgentPanel } from './agentCli/AgentPanel';
import { InlineCode, PanelText } from './agentCli/PanelSection';

interface CopilotCLIPanelProps {
  config: ProviderConfig;
  onToggle: (enabled: boolean) => void;
}

export function CopilotCLIPanel({ config, onToggle }: CopilotCLIPanelProps) {
  return (
    <AgentPanel agentId="copilot-cli" enabled={config.enabled} onToggle={onToggle}>
      <AgentInstallation
        agentId="copilot-cli"
        signIn={
          <PanelText>
            To sign in, run <InlineCode>copilot</InlineCode> in your terminal and use its <InlineCode>/login</InlineCode> command.
            No API key is required. Copilot manages the model selection.
          </PanelText>
        }
      />
    </AgentPanel>
  );
}
