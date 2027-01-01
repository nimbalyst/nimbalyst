import React from 'react';
import { useAtomValue } from 'jotai';
import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import { cliAgent } from '../../../../../shared/cliAgents';
import { dialogRef } from '../../../../contexts/DialogContext';
import { DIALOG_IDS } from '../../../../dialogs/registry';
import { agentReadinessByIdAtom } from '../../../../store/atoms/agentReadiness';
import type { InstallAgentDialogData } from '../../../AgentReadiness/InstallAgentDialog';
import { PanelSection, PanelText, StatusRow } from './PanelSection';
import { useAgentCli, useCustomCliPath, type CustomCliPath } from './useAgentCli';

declare const __CLAUDE_AGENT_SDK_VERSION__: string | undefined;
const claudeSdkVersion = typeof __CLAUDE_AGENT_SDK_VERSION__ === 'undefined' ? undefined : __CLAUDE_AGENT_SDK_VERSION__;

/**
 * What runs the agent, the button that installs or changes it and, unless nothing is installed, the agent's
 * other settings. An agent runs the program at the custom path, else the built-in version, else the CLI found
 * on this computer.
 */
export function AgentInstallation({ agentId, customPath, inheritedPath, builtIn = !!cliAgent(agentId).builtIn, signIn, children }: {
  agentId: CliAgentId;
  /** The path set here. By default the agent's setting for all projects. */
  customPath?: CustomCliPath;
  /** For the settings of one project: the path of all projects, which applies while the project has none. */
  inheritedPath?: string;
  /** Whether the built-in version can be used. By default if the agent has one. */
  builtIn?: boolean;
  /** Sign-in state and actions of the CLI, shown in the same section. */
  signIn?: React.ReactNode;
  /** The settings that need an installed agent. */
  children?: React.ReactNode;
}): React.ReactElement {
  const globalPath = useCustomCliPath(agentId);
  const [ownPath, savePath] = customPath ?? globalPath;
  const path = ownPath || inheritedPath || '';
  const cli = useAgentCli(agentId, path);
  const builtInInstalled = useAtomValue(agentReadinessByIdAtom)[agentId]?.installed;
  const { enablesItself, cli: { name, docsUrl } } = cliAgent(agentId);
  const usesBuiltIn = builtIn && !path;
  const installed = usesBuiltIn ? builtInInstalled : cli.status === 'checking' ? undefined : cli.status === 'installed';
  const version = usesBuiltIn ? agentId === 'claude-code' && claudeSdkVersion && `Agent SDK ${claudeSdkVersion}` : cli.version;

  const openDialog = () => dialogRef.current?.open<InstallAgentDialogData>(DIALOG_IDS.INSTALL_AGENT, {
    agentId,
    customPath: ownPath,
    inheritedPath,
    builtIn,
    onChoose: (next) => { if (next === ownPath) void cli.check(); else savePath(next); },
  });

  return (
    <>
      <PanelSection title="Installation" settingId={`${agentId}.custom-path`} className="agent-installation">
        <StatusRow ok={installed}>
          {usesBuiltIn ? 'Built-in agent' : name}
          {installed === undefined ? ': checking...' : !installed ? (path ? ': nothing runs at this path' : ': not installed') : version ? ` (${version})` : ''}
        </StatusRow>
        {!usesBuiltIn && (path || cli.path) && (
          <code className="mt-2 block select-text break-all rounded bg-[var(--nim-code-bg)] px-3 py-2 text-[12px] text-[var(--nim-code-text)]">{path || cli.path}</code>
        )}
        {inheritedPath !== undefined && (
          <div className="mt-2"><PanelText>{ownPath ? 'Set for this project only.' : 'Same as all projects.'}</PanelText></div>
        )}
        <div className="mt-3 flex gap-2">
          <button type="button" className={installed === false ? 'nim-btn-primary' : 'nim-btn-secondary'} onClick={openDialog} data-testid={`agent-installation-${agentId}`}>
            {installed === false ? 'Install...' : 'Change...'}
          </button>
          {!usesBuiltIn && cli.status === 'missing' && <button type="button" className="nim-btn-secondary" onClick={() => void cli.check()}>Check again</button>}
        </div>
        {!usesBuiltIn && installed && signIn && <div key={cli.path} className="mt-3">{signIn}</div>}
        {enablesItself && (
          <div className="mt-3"><PanelText>Nimbalyst enables this agent by itself when its CLI is ready to use. If you turn it off, it stays off.</PanelText></div>
        )}
        <a href={docsUrl} target="_blank" rel="noopener noreferrer" className="mt-3 inline-block text-[13px] text-[var(--nim-primary)] hover:underline">
          {name} documentation
        </a>
      </PanelSection>
      {installed !== false && children}
    </>
  );
}
