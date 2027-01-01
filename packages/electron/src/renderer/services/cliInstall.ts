import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import { CLI_AGENTS, cliInstallCommand } from '../../shared/cliAgents';

/**
 * Opens a terminal with an agent's install command typed in; the user presses Enter. Nimbalyst never
 * runs a vendor's install script itself. Resolves false when no project is open: then there is no
 * terminal, and the command is on the clipboard instead.
 */
export async function openInstallTerminal(agentId: CliAgentId, workspacePath: string | null): Promise<boolean> {
  const result = (await window.electronAPI.invoke('terminal:create-with-pending-command', {
    workspacePath,
    command: cliInstallCommand(agentId),
    title: `Install ${CLI_AGENTS[agentId].cli.name}`,
  })) as { success: boolean; copiedToClipboard?: boolean; error?: string };
  if (!result.success) throw new Error(result.error ?? 'Could not open a terminal.');
  return !result.copiedToClipboard;
}
