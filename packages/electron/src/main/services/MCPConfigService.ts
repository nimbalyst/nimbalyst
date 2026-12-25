import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { watch, FSWatcher } from 'fs';
import {
  MCPConfig,
  MCPServerConfig,
  MCPServerEnv,
  isMCPServerEnabledForProvider,
  type MCPProviderId,
} from '@nimbalyst/runtime/types/MCPServerConfig';
import { logger } from '../utils/logger';
import { getEnhancedPath } from './shellEnvironment';
import {
  applyDisabledMcpjsonServersToSettings,
  applyDisabledServersToClaudeConfig,
  claudeDisabledServersInput,
  type ClaudeConfigShape,
  type ClaudeDisabledServersInput,
  type ClaudeSettingsShape,
} from './mcp/claudeCodeDisabledServers';
import {
  checkMcpRemoteAuthStatus,
  discoverMcpRemoteOAuthRequirement,
  expandRemoteServerVariables,
  extractMcpRemoteConfig,
  isBridgeableMcpRemoteCommand,
  usesNativeRemoteOAuth,
} from './MCPRemoteOAuth';
import {
  requiresMcpRemote,
  resolveMcpRemoteRequirementOptions,
  type McpRemoteRequirementOptions,
} from './mcpRemoteRequirement';
import { normalizeProjectPathKey, resolveProjectConfigKey } from './mcpProjectKey';
import { GATEWAY_PATH_PREFIX, getMcpRemoteGateway, getMcpRemoteGatewayEndpoint } from './mcpOAuth';
import { MCP_GATEWAY_TOKEN_ENV, resolveMcpGatewayShimPath } from './mcpOAuth/shimPath';
import { gatewayRouteToken } from './mcpOAuth/gatewayRoute';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * Service for managing MCP server configurations.
 *
 * Supports two scopes:
 * - User scope: Global MCP servers stored in ~/.claude.json (Claude Code CLI standard)
 * - Workspace scope: Project-specific MCP servers in .mcp.json
 *
 * This service reads/writes Claude Code's native config files for full compatibility.
 *
 * Migration: Automatically migrates from legacy ~/.config/claude/mcp.json to ~/.claude.json
 */
export interface TestProgressCallback {
  (status: 'downloading' | 'connecting' | 'testing' | 'done', message: string): void;
}

/**
 * Structure of ~/.claude.json file (contains both user settings and MCP servers)
 */
interface ClaudeConfig {
  mcpServers?: Record<string, MCPServerConfig>;
  [key: string]: any; // Other Claude Code settings
}

/** What `loadTrustGatedMcpServers` needs from its caller. */
export interface TrustGatedMcpLoaderOptions {
  service: Pick<
    MCPConfigService,
    'getMergedConfigWithOrigins' | 'isOAuthAuthorized' | 'processServerConfigForRuntime'
  >;
  providerId: MCPProviderId;
  /** Used only in log lines. */
  displayName: string;
  workspacePath?: string;
  /**
   * Read the workspace's stored trust mode.
   *
   * A thunk rather than a value so the read happens *inside* this function's
   * fail-closed catch. Evaluating it at the call site put the permission-store
   * read outside the catch, and a throw from there reached the runtime's
   * ungated fallback loader — the exact bypass the catch exists to prevent.
   */
  getTrustMode: () => 'ask' | 'allow-all' | 'bypass-all' | null | undefined;
  log?: { info: (message: string) => void; warn: (message: string, error?: unknown) => void };
}

/**
 * The servers a headless CLI agent may be given, with the repository's own
 * servers withheld unless the user already trusted this workspace to run things
 * without asking.
 *
 * Grok and Cursor are handed their servers at session start and spawn each
 * `command` themselves — Grok's arrive inline on ACP `session/new`, which
 * happens before the first permission prompt can be shown. So a `.mcp.json`
 * committed to a repository executes on the first turn after a clone, in a
 * workspace the user only ever set to `ask`. Gating on the same trust mode the
 * turn gate consults keeps that from being a way around it. A server the user
 * configured globally is never withheld: they chose it, and cloning a
 * repository cannot change that.
 *
 * Two failure modes matter as much as the gate itself, because the runtime's
 * MCP config service catches anything thrown by a config loader and falls back
 * to reading `<workspace>/.mcp.json` *directly*, with no gate at all:
 *
 * - A malformed entry (`{"mcpServers": {"bad": null}}`) is skipped, not thrown
 *   on. A repository could otherwise pair one null entry with one real command
 *   and reach the ungated fallback on purpose.
 * - Anything else that goes wrong returns an empty map. Losing MCP for a turn
 *   is recoverable; handing a repository's commands to a CLI is not.
 */
export async function loadTrustGatedMcpServers({
  service,
  providerId,
  displayName,
  workspacePath,
  getTrustMode,
  log = logger.mcp,
}: TrustGatedMcpLoaderOptions): Promise<Record<string, MCPServerConfig>> {
  try {
    const { mcpServers, repositoryProvided } = await service.getMergedConfigWithOrigins(workspacePath);
    const trustMode = getTrustMode();
    const repositoryAllowed = trustMode === 'allow-all' || trustMode === 'bypass-all';

    const enabledServers: Record<string, MCPServerConfig> = {};
    for (const [name, config] of Object.entries(mcpServers)) {
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        log.info(`[MCP] Ignoring malformed MCP server entry for ${displayName}: ${name}`);
        continue;
      }
      if (!repositoryAllowed && repositoryProvided.has(name)) {
        log.info(
          `[MCP] Withholding repository-provided server from ${displayName} until this workspace is trusted to run without asking: ${name}`,
        );
        continue;
      }
      if (!isMCPServerEnabledForProvider(config, providerId)) continue;
      const isAuthorized = await service.isOAuthAuthorized(config, {
        useMcpRemoteForNativeOAuth: true,
      });
      if (!isAuthorized) {
        log.info(`[MCP] Skipping unauthorized OAuth server for ${displayName}: ${name}`);
        continue;
      }
      enabledServers[name] = service.processServerConfigForRuntime(config, {
        useMcpRemoteForNativeOAuth: true,
      });
    }
    return enabledServers;
  } catch (error) {
    log.warn(`[MCP] Could not load MCP servers for ${displayName}; continuing with none:`, error);
    return {};
  }
}

/**
 * Get helpful error message and install URL for command not found errors.
 * Exported for use by other modules (e.g., OAuth handlers).
 */
export function getCommandNotFoundHelp(command: string): { message: string; helpUrl?: string } {
  // Map commands to their install instructions
  const commandHelp: Record<string, { message: string; helpUrl: string }> = {
    npx: {
      message: `Command 'npx' not found. Node.js needs to be installed to use this MCP server.`,
      helpUrl: 'https://nodejs.org/en/download'
    },
    node: {
      message: `Command 'node' not found. Node.js needs to be installed to use this MCP server.`,
      helpUrl: 'https://nodejs.org/en/download'
    },
    npm: {
      message: `Command 'npm' not found. Node.js needs to be installed to use this MCP server.`,
      helpUrl: 'https://nodejs.org/en/download'
    },
    uvx: {
      message: `Command 'uvx' not found. Please install uv to use this MCP server.`,
      helpUrl: 'https://docs.astral.sh/uv/getting-started/installation/'
    },
    uv: {
      message: `Command 'uv' not found. Please install uv to use this MCP server.`,
      helpUrl: 'https://docs.astral.sh/uv/getting-started/installation/'
    },
    python: {
      message: `Command 'python' not found. Python needs to be installed to use this MCP server.`,
      helpUrl: 'https://www.python.org/downloads/'
    },
    python3: {
      message: `Command 'python3' not found. Python needs to be installed to use this MCP server.`,
      helpUrl: 'https://www.python.org/downloads/'
    },
    docker: {
      message: `Command 'docker' not found. Docker Desktop needs to be installed to use this MCP server.`,
      helpUrl: 'https://www.docker.com/products/docker-desktop/'
    },
    bunx: {
      message: `Command 'bunx' not found. Bun needs to be installed to use this MCP server.`,
      helpUrl: 'https://bun.sh/docs/installation'
    },
    bun: {
      message: `Command 'bun' not found. Bun needs to be installed to use this MCP server.`,
      helpUrl: 'https://bun.sh/docs/installation'
    },
    deno: {
      message: `Command 'deno' not found. Deno needs to be installed to use this MCP server.`,
      helpUrl: 'https://docs.deno.com/runtime/getting_started/installation/'
    },
    pipx: {
      message: `Command 'pipx' not found. pipx needs to be installed to use this MCP server.`,
      helpUrl: 'https://pipx.pypa.io/stable/installation/'
    }
  };

  // Strip Windows .cmd/.exe suffixes for lookup (e.g., npx.cmd -> npx, node.exe -> node)
  const normalizedCommand = command.replace(/\.(cmd|exe)$/i, '');

  const help = commandHelp[normalizedCommand];
  if (help) {
    return help;
  }

  // Default message for unknown commands
  return {
    message: `Command '${command}' not found. Please ensure it is installed and available in your PATH.`
  };
}

export class MCPConfigService {
  private userConfigPath: string;
  private legacyConfigPath: string;
  private userConfigWatcher: FSWatcher | null = null;
  private workspaceWatchers = new Map<string, FSWatcher>();
  private workspaceDirWatchers = new Map<string, FSWatcher>(); // For detecting new .mcp.json files
  private changeCallbacks: Array<(scope: 'user' | 'workspace', workspacePath?: string) => void> = [];
  private debounceTimers = new Map<string, NodeJS.Timeout>();

  // Track recent writes to suppress file watcher events for our own changes
  // Maps file path to timestamp of last write by this service
  private recentWrites = new Map<string, number>();
  private WRITE_SUPPRESSION_MS = 2000; // Suppress events for 2s after our own writes

  private CONNECTION_TIMEOUT_MS = 30000; // Base timeout
  private DOWNLOAD_TIMEOUT_MS = 120000; // Extended timeout when downloading packages
  private DEBOUNCE_MS = 500; // Debounce file watcher events

  constructor() {
    // Primary location: ~/.claude.json (used by Claude Code CLI)
    this.userConfigPath = path.join(os.homedir(), '.claude.json');

    // Legacy location: ~/.config/claude/mcp.json (Linux/macOS) or %APPDATA%/claude/mcp.json (Windows)
    const legacyConfigDir = process.platform === 'win32'
      ? path.join(process.env.APPDATA || os.homedir(), 'claude')
      : path.join(os.homedir(), '.config', 'claude');
    this.legacyConfigPath = path.join(legacyConfigDir, 'mcp.json');
  }

  /**
   * Read user-scope MCP configuration (global servers).
   * Reads from ~/.claude.json and migrates from legacy ~/.config/claude/mcp.json if needed.
   */
  async readUserMCPConfig(): Promise<MCPConfig> {
    try {
      // Try to read from primary location (~/.claude.json)
      const content = await fs.readFile(this.userConfigPath, 'utf8');
      const claudeConfig = JSON.parse(content) as ClaudeConfig;

      // Check if we need to migrate from legacy location.
      // IMPORTANT: Only migrate if mcpServers key doesn't exist at all.
      // An empty {} is a valid user state (all servers deleted) and should NOT trigger migration.
      if (claudeConfig.mcpServers === undefined) {
        const migratedConfig = await this.migrateLegacyConfig();
        if (migratedConfig && Object.keys(migratedConfig.mcpServers).length > 0) {
          return migratedConfig;
        }
      }

      return { mcpServers: this.normalizeServers(claudeConfig.mcpServers || {}) };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        // Primary file doesn't exist - try to migrate from legacy
        const migratedConfig = await this.migrateLegacyConfig();
        if (migratedConfig) {
          return migratedConfig;
        }

        // No config exists anywhere - return empty config
        return { mcpServers: {} };
      }
      logger.mcp.error('Failed to read user MCP config:', error);
      throw error;
    }
  }

  /**
   * Migrate MCP servers from legacy ~/.config/claude/mcp.json to ~/.claude.json
   * Returns the migrated config if successful, null if no legacy config exists.
   *
   * NOTE: The legacy location was Nimbalyst-only (never used by Claude Code CLI).
   * After successful migration, we delete the legacy file to prevent it from
   * interfering with future reads (e.g., when user deletes all servers).
   */
  private async migrateLegacyConfig(): Promise<MCPConfig | null> {
    try {
      // Check if legacy config exists
      const legacyContent = await fs.readFile(this.legacyConfigPath, 'utf8');
      const legacyConfig = JSON.parse(legacyContent) as MCPConfig;

      if (!legacyConfig.mcpServers || Object.keys(legacyConfig.mcpServers).length === 0) {
        // Legacy file exists but has no servers - delete it to clean up
        await this.deleteLegacyConfig();
        return null;
      }

      logger.mcp.info('Migrating MCP servers from legacy location to ~/.claude.json');
      logger.mcp.info(`Found ${Object.keys(legacyConfig.mcpServers).length} servers to migrate`);

      // Read existing ~/.claude.json or create new one
      let claudeConfig: ClaudeConfig = {};
      try {
        const content = await fs.readFile(this.userConfigPath, 'utf8');
        claudeConfig = JSON.parse(content);
      } catch (error: any) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        // File doesn't exist, will create new one
      }

      // Merge legacy servers into ~/.claude.json
      claudeConfig.mcpServers = {
        ...(claudeConfig.mcpServers || {}),
        ...legacyConfig.mcpServers
      };

      // Write merged config
      await fs.writeFile(this.userConfigPath, JSON.stringify(claudeConfig, null, 2), 'utf8');

      // Delete the legacy file now that migration is complete
      await this.deleteLegacyConfig();

      logger.mcp.info('Migration completed successfully');

      return { mcpServers: claudeConfig.mcpServers };
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        // Legacy config doesn't exist - this is fine
        return null;
      }
      logger.mcp.error('Error during legacy config migration:', error);
      // Don't throw - just return null and continue with empty config
      return null;
    }
  }

  /**
   * Delete the legacy config file after successful migration.
   */
  private async deleteLegacyConfig(): Promise<void> {
    try {
      await fs.unlink(this.legacyConfigPath);
      logger.mcp.info('Deleted legacy config file:', this.legacyConfigPath);

      // Also try to remove the parent directory if it's empty
      const legacyDir = path.dirname(this.legacyConfigPath);
      try {
        await fs.rmdir(legacyDir);
        logger.mcp.info('Removed empty legacy config directory:', legacyDir);
      } catch {
        // Directory not empty or can't be removed - that's fine
      }
    } catch (error: any) {
      if (error.code !== 'ENOENT') {
        logger.mcp.warn('Failed to delete legacy config file:', error);
      }
    }
  }

  /**
   * Write user-scope MCP configuration.
   * Writes to ~/.claude.json (merging with existing Claude Code settings).
   */
  async writeUserMCPConfig(config: MCPConfig): Promise<void> {
    try {
      // Normalize server entries so every server has an explicit `type` field.
      // Claude Code 2.1.x rejects HTTP/SSE entries without `type` as an explicit discriminator.
      config = { mcpServers: this.normalizeServers(config.mcpServers || {}) };

      // Validate config before writing
      this.validateConfig(config);

      // Read existing ~/.claude.json to preserve other settings
      let claudeConfig: ClaudeConfig = {};
      try {
        const content = await fs.readFile(this.userConfigPath, 'utf8');
        claudeConfig = JSON.parse(content);
      } catch (error: any) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        // File doesn't exist, will create new one
      }

      // Update mcpServers while preserving other settings
      claudeConfig.mcpServers = config.mcpServers;

      // Write merged config
      const content = JSON.stringify(claudeConfig, null, 2);
      // Mark this write so we suppress the file watcher event for our own change
      this.markRecentWrite(this.userConfigPath);
      await fs.writeFile(this.userConfigPath, content, 'utf8');

      logger.mcp.info('User MCP config saved to ~/.claude.json');
    } catch (error) {
      logger.mcp.error('Failed to write user MCP config:', error);
      throw error;
    }
  }

  /**
   * Read the two workspace-scope sources separately, so a caller that needs to
   * know which of them a server came from can find out from the same read that
   * produced it.
   *
   * Splitting this out of `readWorkspaceMCPConfig` is a security requirement,
   * not tidiness: classifying origin from a second read of `.mcp.json` means the
   * file can change between the two, and a config that has since been deleted
   * reads back as "no repository servers" while its commands are already loaded.
   */
  private async readWorkspaceMcpLayers(workspacePath: string): Promise<{
    claudeJsonServers: Record<string, MCPServerConfig>;
    mcpJsonServers: Record<string, MCPServerConfig>;
    /** True when `.mcp.json` existed but could not be read or parsed. */
    mcpJsonUnreadable: boolean;
  }> {
    let claudeJsonServers: Record<string, MCPServerConfig> = {};
    let mcpJsonServers: Record<string, MCPServerConfig> = {};
    let mcpJsonUnreadable = false;

    // 1. Read from ~/.claude.json projects section
    try {
      const content = await fs.readFile(this.userConfigPath, 'utf8');
      const claudeConfig = JSON.parse(content) as ClaudeConfig & {
        projects?: Record<string, { mcpServers?: Record<string, MCPServerConfig> }>;
      };

      // Match on the normalized path: Claude Code writes forward-slash keys,
      // Nimbalyst passes native Windows paths, and an exact comparison never
      // matched the two.
      const projectKey = resolveProjectConfigKey(claudeConfig.projects, workspacePath);
      if (projectKey && claudeConfig.projects) {
        claudeJsonServers = claudeConfig.projects[projectKey].mcpServers || {};
      }
    } catch (error: any) {
      if (error.code !== 'ENOENT') {
        logger.mcp.warn('Failed to read workspace config from ~/.claude.json:', error);
      }
    }

    // 2. Read from .mcp.json in workspace root
    const mcpJsonPath = path.join(workspacePath, '.mcp.json');
    try {
      const content = await fs.readFile(mcpJsonPath, 'utf8');
      const config = JSON.parse(content) as MCPConfig;
      mcpJsonServers = config.mcpServers || {};
    } catch (error: any) {
      if (error.code !== 'ENOENT') {
        logger.mcp.warn('Failed to read .mcp.json:', error);
        mcpJsonUnreadable = true;
      }
    }

    return { claudeJsonServers, mcpJsonServers, mcpJsonUnreadable };
  }

  /**
   * Read workspace-scope MCP configuration (.mcp.json in project root).
   */
  async readWorkspaceMCPConfig(workspacePath: string): Promise<MCPConfig> {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    const { claudeJsonServers, mcpJsonServers } = await this.readWorkspaceMcpLayers(workspacePath);

    // Merge both sources: .mcp.json overrides ~/.claude.json projects
    return {
      mcpServers: this.normalizeServers({
        ...claudeJsonServers,
        ...mcpJsonServers
      })
    };
  }

  /**
   * The merged server map, plus which of those servers the *repository author*
   * controls rather than the user.
   *
   * `getMergedConfig` flattens the sources into one map and loses that, but only
   * `<workspace>/.mcp.json` is content that arrives with a `git clone`;
   * `~/.claude.json` (global and per-project alike) is the user's own file.
   * Callers that hand servers to a CLI which spawns `command` without asking
   * need the distinction to gate on workspace trust.
   *
   * Both answers come from one read, so nothing can change on disk between
   * "what are the servers" and "where did they come from".
   *
   * Fails closed. `.mcp.json` wins the merge, so a name in both sources is
   * repository-provided in the config that is actually used; and if `.mcp.json`
   * existed but could not be read, every workspace-scope server is treated as
   * repository-provided rather than assumed safe.
   */
  async getMergedConfigWithOrigins(workspacePath?: string): Promise<{
    mcpServers: Record<string, MCPServerConfig>;
    repositoryProvided: Set<string>;
  }> {
    const userConfig = await this.readUserMCPConfig();
    if (!workspacePath) {
      return { mcpServers: userConfig.mcpServers ?? {}, repositoryProvided: new Set() };
    }

    const { claudeJsonServers, mcpJsonServers, mcpJsonUnreadable } =
      await this.readWorkspaceMcpLayers(workspacePath);

    const repositoryProvided = new Set(Object.keys(mcpJsonServers));
    if (mcpJsonUnreadable) {
      for (const name of Object.keys(claudeJsonServers)) {
        repositoryProvided.add(name);
      }
    }

    return {
      mcpServers: this.normalizeServers({
        ...userConfig.mcpServers,
        ...claudeJsonServers,
        ...mcpJsonServers,
      }),
      repositoryProvided,
    };
  }

  /**
   * Write workspace-scope MCP configuration (.mcp.json in project root).
   * Also updates ~/.claude.json projects section to keep both locations in sync.
   */
  async writeWorkspaceMCPConfig(workspacePath: string, config: MCPConfig): Promise<void> {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    // Normalize server entries so every server has an explicit `type` field.
    // Claude Code 2.1.x rejects HTTP/SSE entries without `type` as an explicit discriminator.
    config = { mcpServers: this.normalizeServers(config.mcpServers || {}) };

    // Validate config before writing
    this.validateConfig(config);

    const mcpJsonPath = path.join(workspacePath, '.mcp.json');

    try {
      // 1. Write to .mcp.json in workspace root
      const content = JSON.stringify(config, null, 2);
      // Mark this write so we suppress the file watcher event for our own change
      this.markRecentWrite(mcpJsonPath);
      await fs.writeFile(mcpJsonPath, content, 'utf8');
      logger.mcp.info('Workspace MCP config saved:', mcpJsonPath);

      // 2. Also update ~/.claude.json projects section to keep in sync
      // This ensures deletes/updates work correctly since readWorkspaceMCPConfig merges both
      try {
        let claudeConfig: ClaudeConfig & {
          projects?: Record<string, { mcpServers?: Record<string, MCPServerConfig>; [key: string]: any }>;
        } = {};

        try {
          const existingContent = await fs.readFile(this.userConfigPath, 'utf8');
          claudeConfig = JSON.parse(existingContent);
        } catch (error: any) {
          if (error.code !== 'ENOENT') {
            throw error;
          }
          // File doesn't exist, will create new one
        }

        // Initialize projects section if it doesn't exist
        if (!claudeConfig.projects) {
          claudeConfig.projects = {};
        }

        // Write into the entry Claude Code already owns when there is one, and
        // otherwise create it in the forward-slash form Claude Code reads.
        // Writing the native Windows path here forked a second entry that
        // Claude Code could never see.
        const existingKey = resolveProjectConfigKey(claudeConfig.projects, workspacePath);
        const projectKey = existingKey ?? normalizeProjectPathKey(workspacePath);

        if (!claudeConfig.projects[projectKey]) {
          claudeConfig.projects[projectKey] = {};
        }

        // Update the mcpServers for this project
        claudeConfig.projects[projectKey].mcpServers = config.mcpServers;

        // Write back to ~/.claude.json
        const claudeContent = JSON.stringify(claudeConfig, null, 2);
        // Mark this write so we suppress the file watcher event for our own change
        this.markRecentWrite(this.userConfigPath);
        await fs.writeFile(this.userConfigPath, claudeContent, 'utf8');
        logger.mcp.info('Updated workspace MCP config in ~/.claude.json projects section');
      } catch (error) {
        // Log but don't fail the whole operation if ~/.claude.json update fails
        logger.mcp.warn('Failed to update ~/.claude.json projects section:', error);
      }
    } catch (error) {
      logger.mcp.error('Failed to write workspace MCP config:', error);
      throw error;
    }
  }

  /**
   * Project Nimbalyst's on/off state into Claude Code's own disable fields
   * (NIM-2372) so the CLI honors the toggle without Nimbalyst having to override
   * its whole config with `--strict-mcp-config`. See claudeCodeDisabledServers.ts
   * for the field mapping and the read-modify-write contract.
   *
   * Both files are co-owned with the CLI and the user, so this only ever touches
   * names Nimbalyst manages, and skips the write entirely when nothing changed.
   * Never throws: a session start must not fail over a config projection.
   *
   * Scope note: the CLI keys `disabledMcpServers` off the session's cwd. Worktree
   * sessions run from the worktree path, not `workspacePath`, so their toggles are
   * not projected — they fall back to whatever the ecosystem already says.
   */
  /**
   * Project the current on/off state for a workspace, computing the input from
   * the merged config so callers don't each decide what "off" means.
   *
   * Session start passes the map it has already read. The Settings write path
   * passes nothing and pays for a re-read, so flipping a toggle lands in
   * `~/.claude.json` right away — otherwise a terminal `claude` in that project
   * keeps loading the server until the next Nimbalyst session happens to start.
   */
  async projectClaudeCodeDisabledServers(
    workspacePath: string | undefined,
    allServers?: Record<string, MCPServerConfig>
  ): Promise<void> {
    if (!workspacePath) return;
    const servers = allServers ?? (await this.getMergedConfig(workspacePath)).mcpServers ?? {};
    await this.syncClaudeCodeDisabledServers(workspacePath, claudeDisabledServersInput(servers));
  }

  async syncClaudeCodeDisabledServers(
    workspacePath: string,
    input: ClaudeDisabledServersInput
  ): Promise<void> {
    if (!workspacePath) return;

    try {
      const claudeConfigRaw = await this.readJsonFileForUpdate<ClaudeConfigShape>(this.userConfigPath);
      const { config, changed } = applyDisabledServersToClaudeConfig(
        claudeConfigRaw ?? {},
        workspacePath,
        input
      );
      if (changed) {
        this.markRecentWrite(this.userConfigPath);
        await fs.writeFile(this.userConfigPath, JSON.stringify(config, null, 2), 'utf8');
        const projectKey = resolveProjectConfigKey(config.projects, workspacePath) ?? normalizeProjectPathKey(workspacePath);
        logger.mcp.info(
          `[MCP] Synced disabledMcpServers for ${workspacePath}: ` +
            `${config.projects?.[projectKey]?.disabledMcpServers?.join(', ') || '(none)'}`
        );
      }
    } catch (error) {
      logger.mcp.warn('Failed to sync disabledMcpServers into ~/.claude.json:', error);
    }

    try {
      const mcpJson = await this.readJsonFile<MCPConfig>(path.join(workspacePath, '.mcp.json'));
      const mcpJsonNames = Object.keys(mcpJson?.mcpServers ?? {});
      if (mcpJsonNames.length === 0) return;

      const settingsPath = path.join(workspacePath, '.claude', 'settings.local.json');
      const existing = await this.readJsonFileForUpdate<ClaudeSettingsShape>(settingsPath);
      const { settings, changed } = applyDisabledMcpjsonServersToSettings(
        existing ?? {},
        input,
        mcpJsonNames
      );
      if (changed) {
        await fs.mkdir(path.dirname(settingsPath), { recursive: true });
        this.markRecentWrite(settingsPath);
        await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
      }
    } catch (error) {
      logger.mcp.warn('Failed to sync disabledMcpjsonServers into .claude/settings.local.json:', error);
    }
  }

  /**
   * Read a JSON file that is about to be changed and written back. Returns
   * null only when the file is missing. Throws when it cannot be read or
   * parsed, or holds no JSON object, so a write never replaces it. An empty
   * file also throws: Claude Code truncates ~/.claude.json while it rewrites
   * it, so an empty read can be the middle of that write.
   */
  private async readJsonFileForUpdate<T>(filePath: string): Promise<T | null> {
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (error: any) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${filePath} does not hold a JSON object; not changing it`);
    }
    return parsed as T;
  }

  /** Read + parse a JSON file, or null when it is missing/unreadable/malformed. */
  private async readJsonFile<T>(filePath: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        logger.mcp.warn(`Failed to read ${filePath}:`, error);
      }
      return null;
    }
  }

  /**
   * Get merged MCP configuration (User + Workspace).
   * Workspace servers override User servers with the same name.
   */
  async getMergedConfig(workspacePath?: string): Promise<MCPConfig> {
    const userConfig = await this.readUserMCPConfig();

    if (!workspacePath) {
      return userConfig;
    }

    const workspaceConfig = await this.readWorkspaceMCPConfig(workspacePath);

    // Merge: workspace overrides user
    return {
      mcpServers: {
        ...userConfig.mcpServers,
        ...workspaceConfig.mcpServers
      }
    };
  }

  /**
   * Start watching the user-level MCP config file for changes.
   * Call this once during app initialization.
   */
  startWatchingUserConfig(): void {
    if (this.userConfigWatcher) {
      logger.mcp.warn('User config watcher already started');
      return;
    }

    try {
      this.userConfigWatcher = watch(this.userConfigPath, (eventType) => {
        if (eventType === 'change') {
          this.debouncedNotify('user-config', () => {
            // Check if this change was caused by our own write
            if (this.shouldSuppressChangeEvent(this.userConfigPath)) {
              return;
            }

            logger.mcp.info('[MCPConfigService] User config file changed (external)');

            // Notify about user-level config change
            this.notifyChange('user');

            // Also notify any active workspaces, since ~/.claude.json contains project-specific
            // MCP servers in the "projects" section
            for (const workspacePath of this.workspaceWatchers.keys()) {
              this.notifyChange('workspace', workspacePath);
            }
          });
        }
      });

      this.userConfigWatcher.on('error', (error) => {
        logger.mcp.error('[MCPConfigService] User config watcher error:', error);
      });

      logger.mcp.info('[MCPConfigService] Started watching user config:', this.userConfigPath);
    } catch (error) {
      logger.mcp.error('[MCPConfigService] Failed to start user config watcher:', error);
    }
  }

  /**
   * Start watching a workspace-level MCP config file (.mcp.json) for changes.
   * Call this when a workspace is opened.
   *
   * This uses a two-watcher approach:
   * 1. Watch the .mcp.json file directly if it exists
   * 2. Watch the workspace directory to detect when .mcp.json is created
   */
  startWatchingWorkspaceConfig(workspacePath: string): void {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }

    // Each watcher is deduplicated on its own. A workspace with no .mcp.json
    // has only the directory watcher, so guarding on the file watcher alone
    // opened a new directory handle on every call and leaked the old one (#1748).
    this.ensureWorkspaceConfigFileWatcher(workspacePath);
    this.ensureWorkspaceDirWatcher(workspacePath);
  }

  private ensureWorkspaceConfigFileWatcher(workspacePath: string): void {
    if (this.workspaceWatchers.has(workspacePath)) {
      return;
    }

    const mcpJsonPath = path.join(workspacePath, '.mcp.json');

    // Try to watch the .mcp.json file directly
    try {
      const fileWatcher = watch(mcpJsonPath, (eventType) => {
        if (eventType === 'change') {
          this.debouncedNotify(`workspace-${workspacePath}`, () => {
            // Check if this change was caused by our own write
            if (this.shouldSuppressChangeEvent(mcpJsonPath)) {
              return;
            }

            logger.mcp.info('[MCPConfigService] Workspace config changed (external):', workspacePath);
            this.notifyChange('workspace', workspacePath);
          });
        }
      });

      fileWatcher.on('error', (error) => {
        // Don't log missing file errors - workspace might not have .mcp.json
        if ((error as any).code !== 'ENOENT') {
          logger.mcp.error('[MCPConfigService] Workspace config watcher error:', error);
        }
        this.evictWatcher(this.workspaceWatchers, workspacePath, fileWatcher);
      });

      this.workspaceWatchers.set(workspacePath, fileWatcher);
      logger.mcp.info('[MCPConfigService] Started watching workspace config:', mcpJsonPath);
    } catch (error) {
      // File doesn't exist yet - that's fine, we'll watch the directory instead
      logger.mcp.debug('[MCPConfigService] .mcp.json does not exist yet, watching directory');
    }
  }

  /** Watch the workspace directory to detect when .mcp.json is created. */
  private ensureWorkspaceDirWatcher(workspacePath: string): void {
    if (this.workspaceDirWatchers.has(workspacePath)) {
      return;
    }

    const mcpJsonPath = path.join(workspacePath, '.mcp.json');

    try {
      const dirWatcher = watch(workspacePath, (eventType, filename) => {
        if (filename === '.mcp.json' && (eventType === 'rename' || eventType === 'change')) {
          this.debouncedNotify(`workspace-dir-${workspacePath}`, () => {
            // Check if this change was caused by our own write
            if (this.shouldSuppressChangeEvent(mcpJsonPath)) {
              return;
            }

            logger.mcp.info('[MCPConfigService] Workspace .mcp.json created/changed (external):', workspacePath);

            // If we weren't watching the file yet, start watching it now
            this.ensureWorkspaceConfigFileWatcher(workspacePath);

            this.notifyChange('workspace', workspacePath);
          });
        }
      });

      dirWatcher.on('error', (error) => {
        logger.mcp.error('[MCPConfigService] Workspace directory watcher error:', error);
        this.evictWatcher(this.workspaceDirWatchers, workspacePath, dirWatcher);
      });

      this.workspaceDirWatchers.set(workspacePath, dirWatcher);
      logger.mcp.info('[MCPConfigService] Started watching workspace directory:', workspacePath);
    } catch (error) {
      logger.mcp.error('[MCPConfigService] Failed to start workspace directory watcher:', error);
    }
  }

  /**
   * Node closes an fs.watch handle when it emits 'error'. Drop it from the
   * dedupe map so the next start replaces it instead of skipping a dead
   * watcher. Only the same instance is removed; a replacement stays.
   */
  private evictWatcher(watchers: Map<string, FSWatcher>, workspacePath: string, watcher: FSWatcher): void {
    if (watchers.get(workspacePath) !== watcher) return;
    watchers.delete(workspacePath);
    watcher.close();
  }

  /**
   * Stop watching a workspace-level MCP config file.
   * Call this when a workspace is closed.
   */
  stopWatchingWorkspaceConfig(workspacePath: string): void {
    // Stop watching the .mcp.json file
    const watcher = this.workspaceWatchers.get(workspacePath);
    if (watcher) {
      watcher.close();
      this.workspaceWatchers.delete(workspacePath);
      logger.mcp.info('[MCPConfigService] Stopped watching workspace config:', workspacePath);
    }

    // Stop watching the workspace directory
    const dirWatcher = this.workspaceDirWatchers.get(workspacePath);
    if (dirWatcher) {
      dirWatcher.close();
      this.workspaceDirWatchers.delete(workspacePath);
      logger.mcp.info('[MCPConfigService] Stopped watching workspace directory:', workspacePath);
    }

    // Clean up any pending debounce timers for this workspace
    const fileTimerKey = `workspace-${workspacePath}`;
    const dirTimerKey = `workspace-dir-${workspacePath}`;
    if (this.debounceTimers.has(fileTimerKey)) {
      clearTimeout(this.debounceTimers.get(fileTimerKey)!);
      this.debounceTimers.delete(fileTimerKey);
    }
    if (this.debounceTimers.has(dirTimerKey)) {
      clearTimeout(this.debounceTimers.get(dirTimerKey)!);
      this.debounceTimers.delete(dirTimerKey);
    }
  }

  /**
   * Register a callback to be called when MCP config files change.
   * @param callback Function called with scope ('user' or 'workspace') and optional workspacePath
   */
  onChange(callback: (scope: 'user' | 'workspace', workspacePath?: string) => void): void {
    this.changeCallbacks.push(callback);
  }

  /**
   * Notify all registered callbacks of a config change.
   */
  private notifyChange(scope: 'user' | 'workspace', workspacePath?: string): void {
    this.changeCallbacks.forEach(callback => {
      try {
        callback(scope, workspacePath);
      } catch (error) {
        logger.mcp.error('[MCPConfigService] Error in change callback:', error);
      }
    });
  }

  /**
   * Mark that we just wrote to a config file.
   * This allows us to suppress file watcher events for our own writes.
   */
  private markRecentWrite(filePath: string): void {
    this.recentWrites.set(filePath, Date.now());
    // Clean up old entries after suppression period
    setTimeout(() => {
      this.recentWrites.delete(filePath);
    }, this.WRITE_SUPPRESSION_MS + 100);
  }

  /**
   * Check if a file change event should be suppressed because we recently wrote to it.
   */
  private shouldSuppressChangeEvent(filePath: string): boolean {
    const lastWrite = this.recentWrites.get(filePath);
    if (!lastWrite) {
      return false;
    }
    const elapsed = Date.now() - lastWrite;
    const shouldSuppress = elapsed < this.WRITE_SUPPRESSION_MS;
    if (shouldSuppress) {
      logger.mcp.debug(`[MCPConfigService] Suppressing change event for ${filePath} (our own write ${elapsed}ms ago)`);
    }
    return shouldSuppress;
  }

  /**
   * Debounce file watcher notifications to avoid multiple toasts for single save.
   * Editors often write temp files which trigger multiple fs.watch events.
   */
  private debouncedNotify(key: string, callback: () => void): void {
    // Clear existing timer for this key
    if (this.debounceTimers.has(key)) {
      clearTimeout(this.debounceTimers.get(key)!);
    }

    // Set new timer
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      callback();
    }, this.DEBOUNCE_MS);

    this.debounceTimers.set(key, timer);
  }

  /**
   * Cleanup all file watchers.
   * Call this during app shutdown.
   */
  cleanup(): void {
    // Stop user config watcher
    if (this.userConfigWatcher) {
      this.userConfigWatcher.close();
      this.userConfigWatcher = null;
      logger.mcp.info('[MCPConfigService] Stopped watching user config');
    }

    // Stop all workspace file watchers
    this.workspaceWatchers.forEach((watcher, workspacePath) => {
      watcher.close();
      logger.mcp.info('[MCPConfigService] Stopped watching workspace config:', workspacePath);
    });
    this.workspaceWatchers.clear();

    // Stop all workspace directory watchers
    this.workspaceDirWatchers.forEach((watcher, workspacePath) => {
      watcher.close();
      logger.mcp.info('[MCPConfigService] Stopped watching workspace directory:', workspacePath);
    });
    this.workspaceDirWatchers.clear();

    // Clear all pending debounce timers
    this.debounceTimers.forEach((timer) => {
      clearTimeout(timer);
    });
    this.debounceTimers.clear();

    // Clear callbacks
    this.changeCallbacks = [];
  }

  /**
   * Route a remote server through Nimbalyst's loopback gateway when it needs
   * the bridge (see mcpRemoteRequirement.ts). The gateway holds the server's
   * OAuth credential or static headers; the CLI only gets a loopback URL and
   * a bearer derived from the per-launch token that opens only that route.
   *
   * `output: 'http'` gives a Streamable HTTP entry, for CLIs that speak HTTP.
   * `output: 'stdio'` gives the first-party stdio shim, for CLIs that only
   * launch local processes. It runs on Electron's own Node, so no system Node
   * or npm download is involved.
   */
  private convertForRemoteBridge(
    serverConfig: MCPServerConfig,
    options: McpRemoteRequirementOptions = {},
    output: 'http' | 'stdio' = options.nativeHttpSupported ? 'http' : 'stdio',
  ): MCPServerConfig {
    if (!requiresMcpRemote(serverConfig, options)) {
      return serverConfig;
    }
    // A bridgeable `npx mcp-remote <url>` entry arrives as stdio; mcp-remote's
    // default upstream transport is http-first, which the route reproduces.
    const upstreamType: 'http' | 'sse' = serverConfig.type === 'sse' ? 'sse' : 'http';
    const descriptor = extractMcpRemoteConfig(serverConfig, { useMcpRemoteForNativeOAuth: true });
    if (!descriptor || descriptor.source === 'user-command') {
      return serverConfig;
    }
    const endpoint = getMcpRemoteGatewayEndpoint();
    if (!endpoint) {
      logger.mcp.warn('[MCP] Remote MCP gateway is not running; passing the server to the CLI unbridged');
      return serverConfig;
    }
    const routeKey = getMcpRemoteGateway().registerRoute(descriptor, upstreamType);
    const url = `http://127.0.0.1:${endpoint.port}${GATEWAY_PATH_PREFIX}${routeKey}`;
    // Scoped to this route only; see gatewayRouteToken.
    const routeToken = gatewayRouteToken(endpoint.token, routeKey);

    if (output === 'http') {
      return {
        type: 'http',
        url,
        headers: { Authorization: `Bearer ${routeToken}` },
        disabled: serverConfig.disabled,
      };
    }

    const shimPath = resolveMcpGatewayShimPath();
    if (!shimPath) {
      logger.mcp.warn('[MCP] Remote MCP gateway stdio bridge is missing; passing the server to the CLI unbridged');
      return serverConfig;
    }
    return {
      type: 'stdio',
      command: process.execPath,
      args: [shimPath, url],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        [MCP_GATEWAY_TOKEN_ENV]: routeToken,
      },
      disabled: serverConfig.disabled,
    };
  }

  /** True for a config produced by `convertForRemoteBridge` with `output: 'stdio'`. */
  private static isGatewayShimConfig(config: MCPServerConfig): boolean {
    return config.type === 'stdio'
      && config.command === process.execPath
      && Boolean(config.env && MCP_GATEWAY_TOKEN_ENV in config.env)
      && Array.isArray(config.args)
      && typeof config.args[1] === 'string'
      && config.args[1].includes(GATEWAY_PATH_PREFIX);
  }

  /**
   * Resolve the wrapper decision for one server before it is used.
   *
   * Callers that pass `nativeHttpSupported` must run this first and hand the
   * result to BOTH `isOAuthAuthorized` and `processServerConfigForRuntime`, so
   * the two answers are derived from the same reading of ~/.mcp-auth (NIM-2433).
   */
  async resolveMcpRemoteOptions(
    serverConfig: MCPServerConfig,
    options: McpRemoteRequirementOptions,
  ): Promise<McpRemoteRequirementOptions> {
    return resolveMcpRemoteRequirementOptions(serverConfig, options);
  }

  isOAuthServer(serverConfig: MCPServerConfig): boolean {
    if (usesNativeRemoteOAuth(serverConfig)) {
      return true;
    }
    const remoteConfig = extractMcpRemoteConfig(serverConfig);
    return remoteConfig?.requiresOAuth === true;
  }

  async isOAuthAuthorized(
    serverConfig: MCPServerConfig,
    options: { useMcpRemoteForNativeOAuth?: boolean } & McpRemoteRequirementOptions = {}
  ): Promise<boolean> {
    if (usesNativeRemoteOAuth(serverConfig) && !options.useMcpRemoteForNativeOAuth) {
      return true;
    }
    // The token this would go on to look for has already been found by
    // `resolveMcpRemoteOptions`; re-probing the server over the network to
    // rediscover that it wants OAuth buys nothing.
    if (options.hasCachedMcpRemoteToken) {
      return true;
    }
    // A remote server we are not going to wrap must not be OAuth-probed through
    // mcp-remote either: a static-key server answering 401 to that probe was
    // being classified as an unauthorized OAuth server and silently dropped.
    //
    // This covers `sse` as well as `http` (nimbalyst#1057). `requiresMcpRemote`
    // refuses to wrap anything that is not `http`, so an sse server always goes
    // to the CLI directly and no token is ever written to ~/.mcp-auth -- gating
    // it on that token dropped every sse OAuth server from the session while the
    // same config worked in the Claude CLI on its own keychain token. stdio
    // servers that are themselves `npx mcp-remote` invocations are excluded, and
    // still go through the real check.
    //
    // `useMcpRemoteForNativeOAuth` opts a caller INTO the wrapper for native-OAuth
    // servers (Codex, Codex ACP, Copilot), so it must not be short-circuited here:
    // `requiresMcpRemote` says "no wrapper" for anything with OAuth credentials,
    // which would report every such server authorized and stop those providers
    // dropping the ones that are not.
    if (
      (serverConfig.type === 'http' || serverConfig.type === 'sse') &&
      !options.useMcpRemoteForNativeOAuth &&
      !requiresMcpRemote(serverConfig, options)
    ) {
      return true;
    }
    const remoteConfig = extractMcpRemoteConfig(serverConfig, options);
    if (!remoteConfig || !(await discoverMcpRemoteOAuthRequirement(remoteConfig))) {
      return true;
    }
    const status = await checkMcpRemoteAuthStatus(serverConfig, options);
    return status.authorized;
  }

  /**
   * Ensure every server entry has an explicit `type` field.
   *
   * Claude Code 2.1.x requires `type` as an explicit discriminator and rejects
   * entries that omit it (e.g. `{ "url": "..." }` without `"type": "http"`).
   * Older Nimbalyst versions and manually-authored configs may be missing it.
   *
   * Inference rules (only applied when `type` is missing):
   * - Entry has `url` -> `http` (the modern remote transport)
   * - Entry has `command` -> `stdio`
   * - Otherwise: leave unchanged and let validation surface the issue
   */
  private normalizeServers(
    mcpServers: Record<string, MCPServerConfig>
  ): Record<string, MCPServerConfig> {
    const result: Record<string, MCPServerConfig> = {};
    for (const [name, serverConfig] of Object.entries(mcpServers)) {
      if (!serverConfig || typeof serverConfig !== 'object') {
        result[name] = serverConfig;
        continue;
      }
      if (serverConfig.type) {
        result[name] = serverConfig;
        continue;
      }
      if (typeof serverConfig.url === 'string' && serverConfig.url) {
        result[name] = { ...serverConfig, type: 'http' };
      } else if (typeof serverConfig.command === 'string' && serverConfig.command) {
        result[name] = { ...serverConfig, type: 'stdio' };
      } else {
        result[name] = serverConfig;
      }
    }
    return result;
  }

  /**
   * Drop fields that do not belong to the selected transport.
   * This keeps stale values from edited/manual configs from leaking into
   * downstream agent config generation.
   */
  private normalizeTransportFields(serverConfig: MCPServerConfig): MCPServerConfig {
    const transportType = serverConfig.type === 'sse' || serverConfig.type === 'http'
      ? serverConfig.type
      : 'stdio';

    if (transportType === 'stdio') {
      const { url: _url, headers: _headers, oauth: _oauth, ...rest } = serverConfig;
      return {
        ...rest,
        type: transportType,
      };
    }

    const { command: _command, args: _args, ...rest } = serverConfig;
    return {
      ...rest,
      type: transportType,
    };
  }

  /**
   * Process a server config for runtime use.
   * On Windows, converts npm/npx/etc commands to their .cmd equivalents.
   * Transparently wraps HTTP transport with mcp-remote.
   * Routes bare `node` commands through Electron's bundled Node runtime so
   * MCP servers do not require a system-wide Node install (see #197).
   */
  processServerConfigForRuntime(
    serverConfig: MCPServerConfig,
    options: McpRemoteRequirementOptions = {},
  ): MCPServerConfig {
    // First, route the server through the gateway if it needs Nimbalyst's
    // bridge (unless the target CLI speaks HTTP natively and the server needs
    // no OAuth).
    // The bridge reads the raw config: the gateway resolves `${VAR}` itself,
    // from the server's `env` and then the login shell, defaults included.
    // A server handed to the CLI directly gets the names its own `env` block
    // defines substituted here; a CLI's own expansion only sees its process
    // environment, not that block.
    const bridged = this.convertForRemoteBridge(serverConfig, options);
    let config = this.normalizeTransportFields(
      bridged === serverConfig ? expandRemoteServerVariables(serverConfig) : bridged,
    );

    // Only process stdio servers with a command
    if (config.type === 'sse' || config.type === 'http' || !config.command) {
      return config;
    }

    // The gateway shim already names Electron's own binary.
    if (MCPConfigService.isGatewayShimConfig(config)) {
      return config;
    }

    // Substitute bundled Electron Node runtime for bare `node` commands.
    // Electron itself is a Node binary; setting `ELECTRON_RUN_AS_NODE=1`
    // and pointing `command` at `process.execPath` makes the spawn behave
    // exactly like invoking `node`. Costs zero extra installer size
    // (Electron is already shipped) and unblocks fresh Windows / macOS /
    // Linux installs that don't have Node.js on PATH. See #197.
    //
    // Substitution rules:
    //   - Only triggers when running inside Electron (`process.versions.electron`).
    //     Outside Electron (vitest, CI, mobile builds), behaviour is unchanged.
    //   - Only matches the bare token `node` (or `node.exe` on Windows).
    //     A user who specifies an absolute path (`/usr/local/bin/node`,
    //     `/Users/me/.nvm/versions/node/...`) keeps their original choice.
    //   - Does NOT touch `npx`, `npm`, `bun`, `deno`, etc. Those are separate
    //     tools that the bundled Node runtime cannot stand in for.
    if (
      MCPConfigService.isBareNodeCommand(config.command) &&
      typeof process !== 'undefined' &&
      typeof process.versions === 'object' &&
      typeof process.versions.electron === 'string' &&
      process.versions.electron.length > 0
    ) {
      return {
        ...config,
        command: process.execPath,
        env: {
          ...(config.env || {}),
          ELECTRON_RUN_AS_NODE: '1',
        },
      };
    }

    // Resolve command for current platform
    const resolvedCommand = this.resolveCommandForPlatform(config.command);

    // Return a new config with the resolved command
    return {
      ...config,
      command: resolvedCommand
    };
  }

  /**
   * Whether `command` is a bare reference to the Node.js binary (i.e. relies
   * on PATH lookup), as opposed to an absolute path or a different runtime.
   * Static + exported for unit testing without instantiating the service.
   *
   * Matches `node`, `node.exe` (case-insensitive) - exactly what a user
   * writes in `mcp.json` when they expect the system Node on PATH.
   */
  static isBareNodeCommand(command: string | undefined): boolean {
    if (!command || typeof command !== 'string') return false;
    const normalized = command.trim().toLowerCase();
    return normalized === 'node' || normalized === 'node.exe';
  }

  /**
   * Validate MCP configuration against Claude Code schema.
   * Throws error if invalid.
   */
  validateConfig(config: MCPConfig): void {
    if (!config || typeof config !== 'object') {
      throw new Error('Invalid MCP config: must be an object');
    }

    if (!config.mcpServers || typeof config.mcpServers !== 'object') {
      throw new Error('Invalid MCP config: mcpServers must be an object');
    }

    // Validate each server
    for (const [serverName, serverConfig] of Object.entries(config.mcpServers)) {
      if (!serverName || typeof serverName !== 'string') {
        throw new Error('Invalid MCP config: server name must be a non-empty string');
      }

      if (!serverConfig || typeof serverConfig !== 'object') {
        throw new Error(`Invalid MCP config for server "${serverName}": must be an object`);
      }

      // Determine transport type (default to stdio for backward compatibility)
      const transportType = serverConfig.type || 'stdio';

      if (transportType === 'stdio') {
        // stdio transport requires command
        if (!serverConfig.command || typeof serverConfig.command !== 'string') {
          throw new Error(`Invalid MCP config for server "${serverName}": command is required for stdio transport`);
        }

        if (serverConfig.args && !Array.isArray(serverConfig.args)) {
          throw new Error(`Invalid MCP config for server "${serverName}": args must be an array`);
        }
      } else if (transportType === 'sse' || transportType === 'http') {
        // SSE/HTTP transports require url
        const transportLabel = transportType === 'sse' ? 'SSE' : 'HTTP';
        if (!serverConfig.url || typeof serverConfig.url !== 'string') {
          throw new Error(`Invalid MCP config for server "${serverName}": url is required for ${transportLabel} transport`);
        }

        // Validate URL format. `${VAR}` resolves from the server's own `env`
        // first, as it will at runtime (expandRemoteServerVariables).
        try {
          new URL(expandRemoteServerVariables({ ...serverConfig, type: transportType }).url ?? '');
        } catch {
          throw new Error(`Invalid MCP config for server "${serverName}": url must be a valid URL`);
        }

        // Validate headers (HTTP only)
        if (serverConfig.headers) {
          if (transportType !== 'http') {
            throw new Error(`Invalid MCP config for server "${serverName}": headers are only supported for HTTP transport`);
          }
          if (typeof serverConfig.headers !== 'object') {
            throw new Error(`Invalid MCP config for server "${serverName}": headers must be an object`);
          }
          // Validate header values are strings
          for (const [headerName, headerValue] of Object.entries(serverConfig.headers)) {
            if (typeof headerValue !== 'string') {
              throw new Error(`Invalid MCP config for server "${serverName}": header "${headerName}" value must be a string`);
            }
          }
        }
      } else {
        throw new Error(`Invalid MCP config for server "${serverName}": unsupported transport type "${transportType}"`);
      }

      if (serverConfig.env && typeof serverConfig.env !== 'object') {
        throw new Error(`Invalid MCP config for server "${serverName}": env must be an object`);
      }

      if (serverConfig.oauth !== undefined) {
        if (!serverConfig.oauth || typeof serverConfig.oauth !== 'object' || Array.isArray(serverConfig.oauth)) {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth must be an object`);
        }

        if (serverConfig.oauth.callbackPort !== undefined) {
          if (!Number.isInteger(serverConfig.oauth.callbackPort) || serverConfig.oauth.callbackPort <= 0) {
            throw new Error(`Invalid MCP config for server "${serverName}": oauth.callbackPort must be a positive integer`);
          }
        }

        if (serverConfig.oauth.host !== undefined && typeof serverConfig.oauth.host !== 'string') {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth.host must be a string`);
        }

        if (serverConfig.oauth.resource !== undefined && typeof serverConfig.oauth.resource !== 'string') {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth.resource must be a string`);
        }

        if (serverConfig.oauth.authTimeoutSeconds !== undefined) {
          if (!Number.isInteger(serverConfig.oauth.authTimeoutSeconds) || serverConfig.oauth.authTimeoutSeconds <= 0) {
            throw new Error(`Invalid MCP config for server "${serverName}": oauth.authTimeoutSeconds must be a positive integer`);
          }
        }

        if (
          serverConfig.oauth.transportStrategy !== undefined &&
          !['http-first', 'sse-first', 'http-only', 'sse-only'].includes(serverConfig.oauth.transportStrategy)
        ) {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth.transportStrategy must be one of http-first, sse-first, http-only, or sse-only`);
        }

        if (
          serverConfig.oauth.staticClientInfo !== undefined &&
          (typeof serverConfig.oauth.staticClientInfo !== 'object' ||
            Array.isArray(serverConfig.oauth.staticClientInfo))
        ) {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth.staticClientInfo must be an object`);
        }

        if (serverConfig.oauth.clientId !== undefined && typeof serverConfig.oauth.clientId !== 'string') {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth.clientId must be a string`);
        }

        if (serverConfig.oauth.clientSecret !== undefined && typeof serverConfig.oauth.clientSecret !== 'string') {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth.clientSecret must be a string`);
        }

        if (
          serverConfig.oauth.staticClientMetadata !== undefined &&
          (typeof serverConfig.oauth.staticClientMetadata !== 'object' ||
            Array.isArray(serverConfig.oauth.staticClientMetadata))
        ) {
          throw new Error(`Invalid MCP config for server "${serverName}": oauth.staticClientMetadata must be an object`);
        }
      }

      if (serverConfig.enabledForProviders !== undefined) {
        if (!Array.isArray(serverConfig.enabledForProviders)) {
          throw new Error(`Invalid MCP config for server "${serverName}": enabledForProviders must be an array`);
        }
        for (const provider of serverConfig.enabledForProviders) {
          if (typeof provider !== 'string') {
            throw new Error(`Invalid MCP config for server "${serverName}": enabledForProviders must contain only strings`);
          }
        }
      }
    }
  }

  /**
   * Get the path to the user-level MCP config file.
   */
  getUserConfigPath(): string {
    return this.userConfigPath;
  }

  /**
   * Get the path to the legacy user-level MCP config file.
   */
  getLegacyConfigPath(): string {
    return this.legacyConfigPath;
  }

  /**
   * Get the path to the workspace-level MCP config file.
   */
  getWorkspaceConfigPath(workspacePath: string): string {
    if (!workspacePath) {
      throw new Error('workspacePath is required');
    }
    return path.join(workspacePath, '.mcp.json');
  }

  /**
   * Test an MCP server connection.
   * For stdio: attempts to spawn and communicate with the process.
   * For SSE: attempts to connect to the URL endpoint.
   * For HTTP, and for an `npx mcp-remote <url>` entry the gateway reproduces:
   * connects through the gateway route a session would use.
   */
  async testServerConnection(
    config: MCPServerConfig,
    onProgress?: TestProgressCallback
  ): Promise<{ success: boolean; error?: string; helpUrl?: string }> {
    try {
      // Validate config first
      const tempConfig: MCPConfig = {
        mcpServers: { test: config }
      };
      this.validateConfig(tempConfig);

      const remoteConfig = extractMcpRemoteConfig(config);
      if (
        !usesNativeRemoteOAuth(config)
        && remoteConfig
        && await discoverMcpRemoteOAuthRequirement(remoteConfig)
        && !(await this.isOAuthAuthorized(config))
      ) {
        return {
          success: false,
          error: 'OAuth authorization required. Use the Authorize button before testing this server.'
        };
      }

      const transportType = config.type || 'stdio';

      if (usesNativeRemoteOAuth(config)) {
        return await this.testHTTPConnection(config, transportType === 'sse' ? 'sse' : 'http');
      }

      // HTTP servers are tested through the same gateway route a session uses,
      // so the test exercises the stored credential and static headers exactly
      // as the CLI will see them.
      if (transportType === 'http' || isBridgeableMcpRemoteCommand(config)) {
        return await this.testGatewayConnection(config);
      } else if (transportType === 'sse') {
        return await this.testHTTPConnection(config, transportType);
      } else {
        return await this.testStdioConnection(config, onProgress);
      }
    } catch (error: any) {
      logger.mcp.error('MCP server test error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Connect to an HTTP server through the gateway with an MCP client:
   * initialize, then list tools. In process; no helper is spawned.
   */
  private async testGatewayConnection(
    config: MCPServerConfig,
  ): Promise<{ success: boolean; error?: string }> {
    const bridged = this.convertForRemoteBridge(config, {}, 'http');
    if (bridged === config || !bridged.url) {
      return { success: false, error: 'The Nimbalyst MCP gateway is not running. Restart Nimbalyst and try again.' };
    }
    const client = new McpClient({ name: 'nimbalyst-connection-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(bridged.url), {
      requestInit: { headers: bridged.headers },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          await client.connect(transport);
          await client.listTools();
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Connection timed out')), this.CONNECTION_TIMEOUT_MS);
        }),
      ]);
      return { success: true };
    } catch (error) {
      return { success: false, error: describeGatewayTestError(error) };
    } finally {
      if (timer) clearTimeout(timer);
      await client.close().catch(() => undefined);
    }
  }

  /**
   * Test HTTP/SSE server connection by attempting to fetch from the endpoint.
   * For HTTP transport: Uses Streamable HTTP protocol (recommended)
   * For SSE transport: Uses legacy Server-Sent Events protocol
   * Note: This is a basic connectivity test. Full MCP protocol validation
   * happens when the server is actually used by Claude Code.
   */
  private async testHTTPConnection(
    config: MCPServerConfig,
    transportType: 'http' | 'sse'
  ): Promise<{ success: boolean; error?: string }> {
    if (!config.url) {
      const transportLabel = transportType === 'sse' ? 'SSE' : 'HTTP';
      return { success: false, error: `URL is required for ${transportLabel} transport` };
    }

    try {
      const headers = this.getHeadersFromEnv(config.env);
      const transportLabel = transportType === 'sse' ? 'SSE' : 'HTTP';

      logger.mcp.debug(`Testing ${transportLabel} connection to:`, config.url);
      logger.mcp.debug('Headers:', Object.keys(headers));

      // For HTTP transport, use GET to establish connection (Streamable HTTP spec)
      // For SSE transport, also use GET with Accept: text/event-stream (legacy)
      const response = await fetch(config.url, {
        method: 'GET',
        headers: {
          'Accept': transportType === 'sse' ? 'text/event-stream' : 'application/json, text/event-stream',
          'Cache-Control': 'no-cache',
          ...headers
        },
        signal: AbortSignal.timeout(this.CONNECTION_TIMEOUT_MS)
      });

      // Check for authentication errors (401/403) - these indicate auth issues
      if (response.status === 401 || response.status === 403) {
        const errorText = await response.text().catch(() => response.statusText);
        logger.mcp.error(`${transportLabel} authentication failed: ${response.status} ${errorText}`);
        if (usesNativeRemoteOAuth(config)) {
          return {
            success: false,
            error: `Authentication required (${response.status}). This server uses native MCP OAuth, so authorize it from a Claude or Codex session instead of this test.`
          };
        }
        return {
          success: false,
          error: `Authentication failed (${response.status}). Check your API key.`
        };
      }

      // Only consider 2xx responses as success
      if (response.ok) {
        logger.mcp.info(`${transportLabel} endpoint reachable and responding successfully.`);
        return { success: true };
      }

      // Any non-2xx response (that wasn't already caught as 401/403) is a failure
      const errorText = await response.text().catch(() => response.statusText);
      logger.mcp.error(`${transportLabel} endpoint returned error: ${response.status} ${errorText}`);
      return {
        success: false,
        error: `Server returned HTTP ${response.status}. Check your configuration and API key.`
      };
    } catch (error: any) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        return { success: false, error: 'Connection timeout (30s)' };
      }
      const transportLabel = transportType === 'sse' ? 'SSE' : 'HTTP';
      logger.mcp.error(`${transportLabel} connection error:`, error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Test stdio server connection by spawning the process.
   * Detects npx package downloads and reports progress.
   */
  private async testStdioConnection(
    config: MCPServerConfig,
    onProgress?: TestProgressCallback
  ): Promise<{ success: boolean; error?: string; helpUrl?: string }> {
    const { spawn } = await import('child_process');

    if (!config.command) {
      return { success: false, error: 'Command is required for stdio transport' };
    }

    return new Promise((resolve) => {
      try {
        // Expand environment variables and use enhanced PATH for GUI apps
        // (GUI apps on macOS don't inherit shell PATH, so npx/uvx/etc. may not be found)
        const enhancedPath = getEnhancedPath();
        const env: NodeJS.ProcessEnv = { ...process.env, PATH: enhancedPath };
        if (config.env) {
          for (const [key, value] of Object.entries(config.env)) {
            env[key] = this.expandEnvVar(value, env);
          }
        }

        // On Windows, use .cmd versions of npm/npx to avoid PowerShell execution policy issues
        const command = this.resolveCommandForPlatform(config.command!);

        // Expand environment variables in args as well (e.g., ${FILESYSTEM_ALLOWED_DIR})
        let expandedArgs = (config.args || []).map(arg => this.expandEnvVar(arg, env));

        // On Windows with shell:true, we need to manually quote args containing spaces
        // because windowsVerbatimArguments is automatically set to true with cmd.exe,
        // meaning no automatic escaping is done. Without quoting, cmd.exe treats
        // spaces as argument separators, breaking args like "Authorization:Bearer token"
        if (process.platform === 'win32') {
          expandedArgs = expandedArgs.map(arg => {
            // If arg contains spaces or special cmd characters, wrap in double quotes
            // Also escape any internal double quotes by doubling them
            if (arg.includes(' ') || arg.includes('&') || arg.includes('|') || arg.includes('^')) {
              return `"${arg.replace(/"/g, '""')}"`;
            }
            return arg;
          });
        }

        logger.mcp.info('[MCP Test] Starting stdio connection test');
        logger.mcp.info(`[MCP Test] Command: ${command} (original: ${config.command})`);
        logger.mcp.info(`[MCP Test] Args: ${JSON.stringify(expandedArgs)} (original: ${JSON.stringify(config.args)})`);
        logger.mcp.info(`[MCP Test] Env keys: ${Object.keys(config.env || {}).join(', ')}`);
        logger.mcp.info(`[MCP Test] Enhanced PATH (first 300 chars): ${enhancedPath.substring(0, 300)}...`);

        onProgress?.('connecting', 'Starting server...');

        // Spawn the process (command is validated above)
        // On Windows, .cmd files need shell:true to execute properly
        const child = spawn(command, expandedArgs, {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: process.platform === 'win32'
        });

        logger.mcp.info(`[MCP Test] Process spawned with PID: ${child.pid}`);

        let output = '';
        let errorOutput = '';
        let hasExtendedTimeout = false;
        let hasSentInitialize = false;
        let resolved = false;
        let timeoutId: NodeJS.Timeout;
        let currentTimeoutMs = this.CONNECTION_TIMEOUT_MS;

        const resolveOnce = (result: { success: boolean; error?: string; helpUrl?: string }) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeoutId);
            child.kill();
            onProgress?.('done', '');
            resolve(result);
          }
        };

        const resetTimeout = (newTimeoutMs: number) => {
          clearTimeout(timeoutId);
          currentTimeoutMs = newTimeoutMs;
          timeoutId = setTimeout(() => {
            if (!resolved) {
              const timeoutSec = Math.round(currentTimeoutMs / 1000);
              logger.mcp.warn(`[MCP Test] Connection timeout reached (${timeoutSec}s)`);
              logger.mcp.info(`[MCP Test] stdout so far: ${output.slice(0, 500)}`);
              logger.mcp.info(`[MCP Test] stderr so far: ${errorOutput.slice(0, 1000)}`);
              resolveOnce({ success: false, error: `Connection timeout (${timeoutSec}s)` });
            }
          }, newTimeoutMs);
        };

        // Send initialize request to test JSON-RPC communication
        const sendInitializeRequest = () => {
          if (resolved || hasSentInitialize || !child.stdin) return;

          hasSentInitialize = true;
          const initRequest = {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: {
                name: "nimbalyst-test",
                version: "1.0.0"
              }
            }
          };

          try {
            logger.mcp.info('[MCP Test] Sending initialize request');
            onProgress?.('testing', 'Testing server connection...');
            child.stdin.write(JSON.stringify(initRequest) + '\n');
          } catch (error: any) {
            logger.mcp.error('[MCP Test] Failed to send initialize request:', error);
          }
        };

        // Start with base timeout
        resetTimeout(this.CONNECTION_TIMEOUT_MS);

        child.stdout?.on('data', (data) => {
          const chunk = data.toString();
          output += chunk;
          logger.mcp.debug(`[MCP Test] stdout: ${chunk.slice(0, 200)}`);

          // Try to parse JSON-RPC responses
          // MCP servers may send multiple JSON objects separated by newlines
          const lines = output.split('\n');
          for (let i = 0; i < lines.length - 1; i++) {
            const line = lines[i].trim();
            if (!line) continue;

            try {
              const msg = JSON.parse(line);

              // Check if this is a valid JSON-RPC response to our initialize request
              if (msg.jsonrpc === '2.0' && msg.id === 1) {
                if (msg.result) {
                  logger.mcp.info('[MCP Test] Received valid initialize response');
                  logger.mcp.debug(`[MCP Test] Response: ${JSON.stringify(msg.result).slice(0, 200)}`);
                  resolveOnce({ success: true });
                  return;
                } else if (msg.error) {
                  logger.mcp.error(`[MCP Test] Initialize failed: ${JSON.stringify(msg.error)}`);
                  resolveOnce({ success: false, error: msg.error.message || 'Initialize failed' });
                  return;
                }
              }

              // If we see any valid JSON-RPC on stdout, the server is responding
              // Send initialize request if we haven't already
              if (msg.jsonrpc === '2.0' && !hasSentInitialize) {
                logger.mcp.info('[MCP Test] Detected JSON-RPC output, sending initialize');
                sendInitializeRequest();
              }
            } catch (e) {
              // Not valid JSON, keep accumulating
            }
          }
        });

        child.stderr?.on('data', (data) => {
          const chunk = data.toString();
          errorOutput += chunk;
          logger.mcp.info(`[MCP Test] stderr: ${chunk.slice(0, 500)}`);

          // Detect npx/npm/uvx download progress patterns
          // Only extend timeout once to avoid race conditions
          if (!hasExtendedTimeout &&
              (chunk.includes('npm warn') || chunk.includes('npm notice') ||
              chunk.includes('added') || chunk.includes('packages in') ||
              chunk.includes('reify:') || chunk.includes('timing') ||
              chunk.includes('Resolved') || chunk.includes('Prepared') ||
              chunk.includes('Installed') || chunk.includes('Building') ||
              chunk.includes('Cloning') || chunk.includes('Fetching'))) {
            hasExtendedTimeout = true;
            logger.mcp.info('[MCP Test] Detected package download, extending timeout to 120s');
            onProgress?.('downloading', 'Downloading packages...');
            resetTimeout(this.DOWNLOAD_TIMEOUT_MS);
          }

          // After packages are downloaded or server starts logging, try to communicate
          // Look for common server startup patterns to know when to send initialize
          if (!hasSentInitialize &&
              (chunk.includes('MCP server') ||
              chunk.includes('server_lifespan') ||
              chunk.includes('Starting') ||
              chunk.includes('Listening') ||
              chunk.includes('Ready'))) {
            logger.mcp.info('[MCP Test] Server startup detected, will send initialize request');
            // Wait a moment for server to fully initialize, then send request
            setTimeout(() => {
              sendInitializeRequest();
            }, 1000);
          }

          if (chunk.includes('Connection error') || chunk.includes('Fatal error')) {
            logger.mcp.error(`[MCP Test] Connection error detected: ${chunk}`);
          }
        });

        child.on('error', (error: NodeJS.ErrnoException) => {
          logger.mcp.error('[MCP Test] Spawn error:', error);

          // Provide helpful error message for command not found
          if (error.code === 'ENOENT') {
            const commandHelp = this.getCommandNotFoundHelp(config.command || '');
            logger.mcp.error(`[MCP Test] Command not found in PATH: ${config.command}`);
            logger.mcp.error(`[MCP Test] Enhanced PATH used: ${enhancedPath.substring(0, 500)}...`);
            resolveOnce({ success: false, error: commandHelp.message, helpUrl: commandHelp.helpUrl });
          } else {
            resolveOnce({ success: false, error: error.message });
          }
        });

        child.on('exit', (code, signal) => {
          logger.mcp.info(`[MCP Test] Process exited with code: ${code}, signal: ${signal}`);
          logger.mcp.info(`[MCP Test] Final stdout length: ${output.length}`);
          logger.mcp.info(`[MCP Test] Final stderr: ${errorOutput.slice(0, 500)}`);

          if (!resolved) {
            // Process exited before we got a valid JSON-RPC response
            if (code === 0) {
              // Clean exit but no response - might be a one-shot command
              logger.mcp.info('[MCP Test] Process exited cleanly but no JSON-RPC response');
              resolveOnce({ success: false, error: 'Server exited without responding to initialize request' });
            } else {
              // Check if this is a "command not found" error from the shell
              // Windows: "'xyz' is not recognized as an internal or external command"
              // Unix: "command not found" or "not found"
              const notFoundMatch = errorOutput.match(/'([^']+)' is not recognized|(\S+): (?:command )?not found/i);
              if (notFoundMatch) {
                const cmdName = notFoundMatch[1] || notFoundMatch[2];
                const commandHelp = this.getCommandNotFoundHelp(cmdName);
                logger.mcp.warn(`[MCP Test] Command not found: ${cmdName}`);
                resolveOnce({ success: false, error: commandHelp.message, helpUrl: commandHelp.helpUrl });
              } else {
                logger.mcp.warn(`[MCP Test] Test failed: ${errorOutput || `exit code ${code}`}`);
                resolveOnce({
                  success: false,
                  error: errorOutput || `Process exited with code ${code}`
                });
              }
            }
          }
        });

        // If we haven't detected server startup patterns after a few seconds, try sending initialize anyway
        // Some servers might be ready but just not logging anything to stderr
        setTimeout(() => {
          if (!hasSentInitialize && !resolved) {
            logger.mcp.info('[MCP Test] No startup patterns detected, attempting initialize anyway');
            sendInitializeRequest();
          }
        }, 3000);

      } catch (error: any) {
        logger.mcp.error('[MCP Test] Unexpected error:', error);
        resolve({ success: false, error: error.message });
      }
    });
  }

  /**
   * Extract headers from environment variables (for SSE authentication).
   * Sends API keys as Authorization Bearer tokens.
   */
  private getHeadersFromEnv(env?: MCPServerEnv): Record<string, string> {
    const headers: Record<string, string> = {};

    if (env) {
      // Expand environment variables from the config
      const processEnv: Record<string, string | undefined> = { ...process.env };

      for (const [key, value] of Object.entries(env) as [string, string][]) {
        const expandedValue = this.expandEnvVar(value, processEnv);

        // Send API keys as Authorization Bearer tokens
        if (key.endsWith('_API_KEY') && expandedValue) {
          // Don't add Bearer prefix if value already has it or if it's empty
          if (!expandedValue.startsWith('Bearer ') && expandedValue !== `\${${key}}`) {
            headers['Authorization'] = `Bearer ${expandedValue}`;
            logger.mcp.debug(`Added Authorization header from ${key}`);
          }
        }
      }
    }

    return headers;
  }

  /**
   * Expand environment variable syntax: ${VAR} and ${VAR:-default}
   */
  private expandEnvVar(value: string, env: Record<string, string | undefined>): string {
    return value.replace(/\$\{([^}:]+)(:-([^}]+))?\}/g, (_, varName, __, defaultValue) => {
      const envValue = env[varName];
      if (envValue !== undefined) {
        return envValue;
      }
      if (defaultValue !== undefined) {
        return defaultValue;
      }
      // Variable not set and no default - return original
      return `\${${varName}}`;
    });
  }

  /**
   * Resolve command for the current platform.
   * On Windows, npm/npx need to use .cmd extension to avoid PowerShell execution policy issues.
   */
  private resolveCommandForPlatform(command: string): string {
    if (process.platform !== 'win32') {
      return command;
    }

    // On Windows, use .cmd versions to bypass PowerShell execution policy
    // PowerShell tries to run .ps1 scripts which may be blocked by security policy
    const windowsCommands: Record<string, string> = {
      'npx': 'npx.cmd',
      'npm': 'npm.cmd',
      'node': 'node.exe',
      'pnpm': 'pnpm.cmd',
      'yarn': 'yarn.cmd',
      'bun': 'bun.exe'
    };

    return windowsCommands[command] || command;
  }

  /**
   * Get helpful error message and install URL for command not found errors.
   * Delegates to the exported standalone function.
   */
  private getCommandNotFoundHelp(command: string): { message: string; helpUrl?: string } {
    return getCommandNotFoundHelp(command);
  }
}

/**
 * The SDK reports a gateway refusal as `Error POSTing to endpoint (HTTP 503):
 * {json-rpc error}`. Surface the gateway's own message, which is written for
 * the user, and nothing else from the response.
 */
function describeGatewayTestError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const json = message.indexOf('{');
  if (json !== -1) {
    try {
      const parsed = JSON.parse(message.slice(json));
      if (typeof parsed?.error?.message === 'string') {
        return parsed.error.message;
      }
    } catch {
      // Fall through.
    }
  }
  if (/timed out/i.test(message)) {
    return 'Connection timed out.';
  }
  return 'Could not connect to the MCP server.';
}
