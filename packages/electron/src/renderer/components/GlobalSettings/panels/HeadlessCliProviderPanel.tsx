import React, { useCallback, useEffect, useState } from 'react';
import { CLI_AGENTS } from '../../../../shared/cliAgents';
import { ProviderConfig } from '../../Settings/SettingsView';
import { AgentInstallation } from './agentCli/AgentInstallation';
import { AgentPanel } from './agentCli/AgentPanel';
import { InlineCode, PanelSection, PanelText, StatusRow } from './agentCli/PanelSection';
import { BUILTIN_FILE_CHANGE_FIDELITY, type FileChangeFidelity } from '@nimbalyst/runtime/ai/server/providerFileTracking';

type HeadlessAgentId = 'grok-build' | 'cursor-agent';

const FIDELITY_COPY: Record<FileChangeFidelity, string> = {
  structured:
    'Reports every file it changes directly, including the file\'s contents before the '
    + 'edit. Diff review and the Files Edited list are exact.',
  'tool-args':
    'Reports the files it edits, but not the ones it deletes or renames — those go '
    + 'through shell commands. Nimbalyst watches the project folder to catch them, so '
    + 'a diff can occasionally be attributed to the wrong turn.',
  none:
    'Does not report the files it changes. Nimbalyst infers them by watching the '
    + 'project folder, so diff review is approximate.',
};

function SignInStatus({ agentId }: { agentId: HeadlessAgentId }) {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const check = useCallback(async () => {
    const availability = await window.electronAPI.aiGetHeadlessAgentAvailability?.().catch(() => null);
    setSignedIn(availability?.[agentId]?.signedIn ?? false);
  }, [agentId]);
  useEffect(() => { void check(); }, [check]);

  if (signedIn === null) return <StatusRow>Checking sign-in...</StatusRow>;
  if (signedIn) return <StatusRow ok>Signed in</StatusRow>;
  return (
    <>
      <StatusRow ok={false}>Not signed in</StatusRow>
      <div className="my-2">
        <PanelText>
          Run <InlineCode>{CLI_AGENTS[agentId].cli.loginCommand}</InlineCode> in your terminal, then check again. No API key is required, and Nimbalyst never reads one from your environment.
        </PanelText>
      </div>
      <button type="button" className="nim-btn-secondary" onClick={() => void check()}>Check again</button>
    </>
  );
}

/**
 * Settings page for an agent that runs only through its own CLI and has to be signed in there.
 *
 * It states the provider's file-change fidelity plainly. A provider whose
 * edits are inferred by a filesystem watcher gives a diff review that can be
 * wrong at the margins, and the user is entitled to know that rather than
 * assume every panel means the same thing by "file tracking".
 */
export function HeadlessCliProviderPanel({ agentId, config, onToggle }: {
  agentId: HeadlessAgentId;
  config: ProviderConfig;
  onToggle: (enabled: boolean) => void;
}) {
  return (
    <AgentPanel agentId={agentId} enabled={config.enabled} onToggle={onToggle}>
      <AgentInstallation agentId={agentId} signIn={<SignInStatus agentId={agentId} />}>
        <PanelSection title="File tracking">
          <PanelText>{FIDELITY_COPY[BUILTIN_FILE_CHANGE_FIDELITY[agentId]]}</PanelText>
          <PanelText>
            This agent cannot pause a turn to ask permission for an individual tool, so a
            session requires the &ldquo;Allow Edits&rdquo; workspace permission mode.
          </PanelText>
        </PanelSection>
      </AgentInstallation>
    </AgentPanel>
  );
}
