import { BrowserWindow, type WebContents } from 'electron';
import { safeHandle } from '../utils/ipcRegistry';
import { MCPConfigService, TestProgressCallback } from '../services/MCPConfigService';
import { MCPConfig, MCPServerConfig } from '@nimbalyst/runtime/types/MCPServerConfig';
import { logger } from '../utils/logger';
import {
  checkMcpRemoteAuthStatus,
  discoverMcpRemoteOAuthRequirement,
  extractMcpRemoteConfig,
  revokeMcpRemoteOAuth,
  triggerMcpRemoteOAuth,
} from '../services/MCPRemoteOAuth';
import { buildClaudeAgentDefaultInstructions } from '@nimbalyst/runtime/ai/prompt';
import { isClaudeInstructionProvider, type ClaudeInstructionProvider, type ClaudeInstructionPreview } from '@nimbalyst/runtime/ai/claudeInstructions';
import { areTrackerToolsEnabled } from '@nimbalyst/runtime/ai/server/services/mcpServerConfig';
import { readClaudeInstructionPreferences, writeClaudeInstructionPreference } from '../services/ai/claudeInstructionSettings';
import { getDefaultClaudeCliInstructions } from '../services/ai/claudeCliSpawnConfig';
import { getToolBudgetSnapshot } from '../mcp/toolBudgetService';
import { hasEnterpriseManagedMcpConfig } from '@nimbalyst/runtime/ai/server/providers/claudeCode/enterpriseMcpConfig';
import { getWindowIdForWindow, resolveActiveWorkspacePathForWindowId } from '../window/windowState';
import { mcpAppRecords } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';

const mcpConfigService = new MCPConfigService();

/** Claude also writes non-MCP state to its config file between turns. */
export async function refreshMcpAppConfigs(workspacePath?: string): Promise<void> {
  const active = mcpAppRecords.activeWorkspaces().filter(path => !workspacePath || path === workspacePath);
  await Promise.all(active.map(async path => {
    try {
      const config = await mcpConfigService.getMergedConfig(path);
      mcpAppRecords.reconcileConfig(path, config.mcpServers ?? {});
    } catch {
      logger.mcp.warn('[MCP Apps] Could not compare server configuration for the workspace');
    }
  }));
}

/**
 * The project a Settings write should project its disable state into (NIM-2372).
 *
 * `disabledMcpServers` is keyed by the session's cwd, so the toggle has to name a
 * project even at user scope — the one the user is looking at. Other projects
 * pick the change up when a Claude session next starts there.
 */
function senderWorkspacePath(event: { sender: WebContents }): string | undefined {
  return resolveActiveWorkspacePathForWindowId(
    getWindowIdForWindow(BrowserWindow.fromWebContents(event.sender))
  );
}

function previewClaudeInstructions(provider: ClaudeInstructionProvider, workspacePath?: string): ClaudeInstructionPreview {
  if (!isClaudeInstructionProvider(provider)) throw new Error('Unknown Claude agent.');
  const defaultText = provider === 'claude-code-cli'
    ? getDefaultClaudeCliInstructions(hasEnterpriseManagedMcpConfig())
    : buildClaudeAgentDefaultInstructions({ trackersEnabled: areTrackerToolsEnabled(workspacePath) });
  return { defaultText, preference: readClaudeInstructionPreferences()[provider] ?? { enabled: true } };
}

export function registerMCPConfigHandlers() {
  safeHandle('mcp-config:read-user', async () => {
    try {
      return await mcpConfigService.readUserMCPConfig();
    } catch (error) {
      logger.main.error('[MCP] Failed to read user config:', error);
      throw error;
    }
  });

  safeHandle('mcp-config:write-user', async (event, config: MCPConfig) => {
    try {
      await mcpConfigService.writeUserMCPConfig(config);
      await mcpConfigService.projectClaudeCodeDisabledServers(senderWorkspacePath(event));
      await refreshMcpAppConfigs();
      return { success: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.main.error('[MCP] Failed to write user config:', error);
      return { success: false, error: message };
    }
  });

  safeHandle('mcp-config:read-workspace', async (_event, workspacePath: string) => {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    try {
      return await mcpConfigService.readWorkspaceMCPConfig(workspacePath);
    } catch (error) {
      logger.main.error('[MCP] Failed to read workspace config:', error);
      throw error;
    }
  });

  safeHandle('mcp-config:write-workspace', async (_event, workspacePath: string, config: MCPConfig) => {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    try {
      await mcpConfigService.writeWorkspaceMCPConfig(workspacePath, config);
      await mcpConfigService.projectClaudeCodeDisabledServers(workspacePath);
      await refreshMcpAppConfigs(workspacePath);
      return { success: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.main.error('[MCP] Failed to write workspace config:', error);
      return { success: false, error: message };
    }
  });

  safeHandle('mcp-config:get-merged', async (_event, workspacePath?: string) => {
    try {
      return await mcpConfigService.getMergedConfig(workspacePath);
    } catch (error) {
      logger.main.error('[MCP] Failed to get merged config:', error);
      throw error;
    }
  });

  safeHandle('mcp-config:validate', async (_event, config: MCPConfig) => {
    try {
      mcpConfigService.validateConfig(config);
      return { valid: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { valid: false, error: message };
    }
  });

  safeHandle('mcp-config:get-claude-instructions', (event, provider, workspacePath?: string) =>
    previewClaudeInstructions(provider, workspacePath ?? senderWorkspacePath(event)));
  safeHandle('mcp-config:set-claude-instructions', (event, provider, next, expected, workspacePath?: string) => {
    writeClaudeInstructionPreference(provider, next, expected);
    return previewClaudeInstructions(provider, workspacePath ?? senderWorkspacePath(event));
  });

  safeHandle('mcp-config:get-tool-budget', async (_event, workspacePath?: string) => {
    try {
      return await getToolBudgetSnapshot(workspacePath);
    } catch (error) {
      logger.main.error('[MCP] Failed to build tool budget snapshot:', error);
      throw error;
    }
  });

  safeHandle('mcp-config:get-user-path', () => mcpConfigService.getUserConfigPath());

  // NIM-2372: an enterprise `managed-mcp.json` makes the `claude` binary reject
  // every MCP server a host application passes, so Claude sessions run without
  // Nimbalyst's tools. The renderer shows a banner saying so.
  safeHandle('mcp-config:enterprise-lockdown', () => ({
    active: hasEnterpriseManagedMcpConfig(),
  }));

  safeHandle('mcp-config:get-workspace-path', (_event, workspacePath: string) => {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }
    return mcpConfigService.getWorkspaceConfigPath(workspacePath);
  });

  safeHandle('mcp-config:test-server', async (event, config: MCPServerConfig) => {
    try {
      const window = BrowserWindow.fromWebContents(event.sender);
      const onProgress: TestProgressCallback = (status, message) => {
        if (window && !window.isDestroyed()) {
          window.webContents.send('mcp-config:test-progress', { status, message });
        }
      };
      return await mcpConfigService.testServerConnection(config, onProgress);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.main.error('[MCP] Failed to test server:', error);
      return { success: false, error: message };
    }
  });

  safeHandle('mcp-config:check-oauth-status', async (_event, serverConfigOrUrl: MCPServerConfig | string) => {
    try {
      if (typeof serverConfigOrUrl !== 'string') {
        const remoteConfig = extractMcpRemoteConfig(serverConfigOrUrl);
        const requiresOAuth = remoteConfig
          ? await discoverMcpRemoteOAuthRequirement(remoteConfig)
          : false;

        if (!requiresOAuth) {
          return { authorized: true, requiresOAuth };
        }

        const status = await checkMcpRemoteAuthStatus(serverConfigOrUrl);
        return { ...status, requiresOAuth };
      }

      return await checkMcpRemoteAuthStatus(serverConfigOrUrl);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.main.error('[MCP] Failed to check OAuth status:', error);
      return { authorized: false, error: message };
    }
  });

  safeHandle('mcp-config:trigger-oauth', async (_event, serverConfigOrUrl: MCPServerConfig | string) => {
    try {
      return await triggerMcpRemoteOAuth(serverConfigOrUrl);
    } catch (error: unknown) {
      logger.main.error('[MCP] Failed to trigger OAuth:', error);
      return {
        success: false,
        outcome: 'failed',
        errorType: 'ipc_error',
        error: 'OAuth authorization could not be started.',
      };
    }
  });

  safeHandle('mcp-config:revoke-oauth', async (_event, serverConfigOrUrl: MCPServerConfig | string) => {
    try {
      return await revokeMcpRemoteOAuth(serverConfigOrUrl);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.main.error('[MCP] Failed to revoke OAuth:', error);
      return { success: false, error: message };
    }
  });
}
