/**
 * McpConfigService - Manages MCP server configuration for AI providers
 *
 * This service handles:
 * - Loading MCP servers from user config (~/.config/claude/mcp.json)
 * - Loading workspace-specific MCP servers (.mcp.json)
 * - Merging built-in Nimbalyst MCP servers with user configs
 * - Expanding environment variables in server configurations
 * - Processing server configs for different transport types (stdio, sse)
 *
 * The service is designed to be reusable across different AI providers
 * (ClaudeCodeProvider, CodexProvider, etc.)
 */

import {
  MCP_CORE,
  MCP_HOST,
  MCP_TRACKERS,
  MCP_SITUATIONAL,
  MCP_PROXY_ENDPOINT_PATH,
  FIRST_PARTY_TOOL_TO_SERVER,
  extensionServerConfigKey,
  extensionServerEndpointPath,
} from './mcpTopology';
import { getHostEnvironment } from '../../../host/hostEnvironment';

function requireLiteralConfig(serverName: string, value: unknown, key = ''): void {
  if (typeof value === 'string' && /\$\{[^}]+\}/.test(value)) {
    // Report the field, never its potentially sensitive contents.
    throw new Error(`MCP server "${serverName}" field "${key}" contains an unexpanded environment reference; provision a literal value`);
  }
  if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      requireLiteralConfig(serverName, childValue, key ? `${key}.${childKey}` : childKey);
    }
  }
}

/**
 * How long a `nimbalyst` core tool call may sit without a response before the
 * harness is entitled to give up on it. A week, because the interactive prompts
 * block on a human and there is no honest smaller number.
 */
export const INTERACTIVE_TOOL_TIMEOUT_SEC = 604800;

export interface ExtensionMcpServerRegistration {
  shortName: string;
  interactive: boolean;
}

export interface McpConfigServiceDeps {
  /** Port for the unified internal Nimbalyst MCP HTTP server (all endpoints). */
  mcpServerPort: number | null;

  /** Port for the extension development MCP server (profile-gated, separate server). */
  extensionDevServerPort: number | null;

  /**
   * Kill-switch loader for the settings tools. Returns true to omit the settings
   * tools from `nimbalyst-host`. Read on every config build so flipping the
   * toggle in Settings takes effect on the next session start without a restart.
   */
  settingsAgentToolsDisabledLoader?: (() => boolean) | null;

  /**
   * Per-project opt-out for the tracker feature. Returns true to omit the
   * entire `nimbalyst-trackers` server (see mcpTopology). Read on every config
   * build, mirroring `settingsAgentToolsDisabledLoader`.
   *
   * Takes the workspace path because `trackers.enabled` is a per-project
   * workspace setting (unlike the global settings kill-switch). When the loader
   * is absent the tracker server registers by default (opt-out, default on).
   */
  trackersAgentToolsDisabledLoader?: ((workspacePath?: string) => boolean) | null;

  /**
   * Returns the active extension MCP servers for the workspace. A plain short
   * name declares a server with the ordinary timeout. Each becomes a deferred
   * `nimbalyst-<ext>` server. Read on session config build so newly loaded
   * extensions get their server and timeout at the next session start.
   */
  extensionMcpServerNamesLoader?: ((workspacePath?: string) => readonly (string | ExtensionMcpServerRegistration)[]) | null;

  /**
   * Makes the bearer token the internal Nimbalyst MCP HTTP servers identify
   * this caller by, sent as `Authorization: Bearer <token>` on each
   * `nimbalyst-*` server config. A function, so the secret the tokens are
   * signed with never reaches a provider. When null, or when it returns null,
   * no auth header is sent (test/legacy compatibility).
   */
  mintMcpToken?: ((scope: { sessionId?: string; workspacePath?: string; sharedRegistration?: boolean }) => string | null) | null;

  /** Loader for user and workspace MCP server configs */
  mcpConfigLoader: ((workspacePath?: string) => Promise<Record<string, any>>) | null;

  /** Loader for Claude settings environment variables */
  claudeSettingsEnvLoader: (() => Promise<Record<string, string>>) | null;

  /** Loader for shell environment variables */
  shellEnvironmentLoader: (() => Record<string, string> | null) | null;
}

/**
 * Service for loading and processing MCP server configurations
 */
export class McpConfigService {
  private deps: McpConfigServiceDeps;

  constructor(deps: McpConfigServiceDeps) {
    this.deps = deps;
  }

  /**
   * Get merged MCP server configuration from all sources:
   * 1. Built-in Nimbalyst MCP servers (nimbalyst core/host/trackers/situational, per-extension, extension-dev)
   * 2. User-level MCP servers (~/.config/claude/mcp.json)
   * 3. Workspace-level MCP servers (.mcp.json)
   *
   * Priority order: built-in < user < workspace
   *
   * @param options.sessionId - Session ID for session-specific servers
   * @param options.workspacePath - Workspace path for workspace-specific servers
   * @returns Merged MCP server configuration object
   */
  async getMcpServersConfig(
    options: {
      sessionId?: string;
      workspacePath?: string;
      profile?: 'standard' | 'meta-agent';
      internalTransport?: 'http' | 'sse';
      /**
       * Per-server tool allowlist (key = config key, e.g. `nimbalyst-host`).
       * When set, only the listed Nimbalyst servers are passed, each with
       * `&tools=a,b,c` so the server lists/serves just those tools. Servers
       * not listed (other first-party ones, extensions) are omitted. User and
       * workspace MCP servers are untouched.
       */
      toolAllowlist?: Record<string, readonly string[]>;
      /** Compact discovery over the enabled internal servers, optionally restricted to named tools. */
      toolProxy?: true | Record<string, readonly string[]>;
      /**
       * The agent keeps one registration for every session of a project, so a
       * later session's config replaces an earlier one's. The token then names
       * the project only; a session token would identify the wrong session.
       */
      sharedRegistration?: boolean;
    }
  ): Promise<Record<string, any>> {
    const { sessionId, workspacePath, profile = 'standard' } = options;
    const toolAllowlist = typeof options.toolProxy === 'object' ? options.toolProxy : options.toolAllowlist;
    let proxyUrl: URL | undefined;
    const config: any = {};
    const isMetaAgent = profile === 'meta-agent';

    // Authorization header for the internal Nimbalyst MCP HTTP servers.
    // Issue #146: localhost MCP servers require a bearer token.
    // Both the Claude Agent SDK and Codex SDK accept `headers` on remote MCP
    // server configs and forward them on every request.
    const token = this.deps.mintMcpToken?.({ sessionId, workspacePath, sharedRegistration: options.sharedRegistration });
    const authHeaders: Record<string, string> | undefined = token
      ? { Authorization: `Bearer ${token}` }
      : undefined;

    // The internal Nimbalyst MCP surface is served by the unified HTTP server on
    // `this.deps.mcpServerPort`, split across endpoint paths (one `config[name]`
    // per server below). The legacy monolithic `nimbalyst-mcp` (`/mcp`) is fully
    // retired — every tool now lives on a split server (core / host / trackers /
    // situational / per-extension). `applyDiff` and `streamContent` are NOT
    // exposed via MCP — they're chat-provider IPC only.
    if (this.deps.mcpServerPort !== null && workspacePath) {
      const port = this.deps.mcpServerPort;
      const transport = options.internalTransport ?? 'sse';
      const wsParam = `workspacePath=${encodeURIComponent(workspacePath)}`;
      const sessParam = sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : '';
      const query = `?${wsParam}${sessParam}`;
      const endpointUrl = (endpointPath: string, key?: string) => {
        const tools = key ? toolAllowlist?.[key] : undefined;
        return (
          `http://127.0.0.1:${port}${endpointPath}${query}` +
          (tools ? `&tools=${encodeURIComponent(tools.join(','))}` : '')
        );
      };
      // With an allowlist, only servers named in it are passed.
      const allowed = (key: string) => !toolAllowlist || key in toolAllowlist;

      // nimbalyst (core) — universal agent↔host glue. Eagerness is per-TOOL,
      // not server-level: /mcp/core ListTools marks CORE_ALWAYS_LOAD_TOOLS with
      // `_meta['anthropic/alwaysLoad']` (applyCoreAlwaysLoadMeta). Other core
      // tools stay registered but defer through ToolSearch. Carries the long
      // tool timeout because developer_git_commit_proposal / AskUserQuestion /
      // PromptForUserInput block indefinitely on user input.
      //
      // Two keys, because the two harnesses read different ones (#1341):
      // `tool_timeout_sec` is Codex's, `timeout` (ms) is Claude Code's, which
      // silently ignored the seconds key and aborted a pending question after
      // its 300s non-stdio idle default. The keepalive in
      // interactivePromptKeepalive.ts is the primary defence; this is the belt
      // for clients that don't honour progress notifications.
      if (allowed(MCP_CORE)) {
        config[MCP_CORE] = {
          type: transport,
          transport,
          url: endpointUrl('/mcp/core', MCP_CORE),
          tool_timeout_sec: INTERACTIVE_TOOL_TIMEOUT_SEC,
          timeout: INTERACTIVE_TOOL_TIMEOUT_SEC * 1000,
          ...(authHeaders ? { headers: { ...authHeaders } } : {}),
        };
      }

      // nimbalyst-trackers (deferred) — tracker CRUD on `/mcp/trackers`. Per-
      // project opt-out: when the workspace's `trackers.enabled` is off the
      // loader returns true and the whole server (all tracker_* tools) is
      // omitted from ToolSearch. Deferred, so it never touches the eager budget;
      // legacy `/mcp` stops listing tracker tools automatically via the
      // migration-state check in mcpTopology. No long tool_timeout_sec — tracker
      // operations don't block on user input.
      const trackersKilled = (() => {
        try {
          return !!this.deps.trackersAgentToolsDisabledLoader?.(workspacePath);
        } catch {
          return false;
        }
      })();
      if (!trackersKilled && allowed(MCP_TRACKERS)) {
        config[MCP_TRACKERS] = {
          type: transport,
          transport,
          url: endpointUrl('/mcp/trackers', MCP_TRACKERS),
          ...(authHeaders ? { headers: { ...authHeaders } } : {}),
        };
      }

      // nimbalyst-host (deferred) — app-config (settings) + session-context +
      // child-session orchestration (meta-agent) on `/mcp/host` (MCP
      // consolidation Phase 5). Never eager. The settings tools within host are
      // excluded for the meta-agent profile (so it can't twiddle user prefs
      // while orchestrating) and when the settings kill-switch is on; the
      // unified server reads `hostExcludeSettings` to drop just those tools
      // while keeping session-context + meta-agent. (`update_session_meta` folds
      // into the eager core above, not host.)
      const settingsKilled = (() => {
        try {
          return !!this.deps.settingsAgentToolsDisabledLoader?.();
        } catch {
          return false;
        }
      })();
      const excludeSettings = isMetaAgent || settingsKilled;
      if (allowed(MCP_HOST)) {
        config[MCP_HOST] = {
          type: transport,
          transport,
          url:
            endpointUrl('/mcp/host', MCP_HOST) +
            (excludeSettings ? '&hostExcludeSettings=1' : ''),
          // workspace_set_trust waits for the user when it targets another project.
          tool_timeout_sec: INTERACTIVE_TOOL_TIMEOUT_SEC,
          timeout: INTERACTIVE_TOOL_TIMEOUT_SEC * 1000,
          ...(authHeaders ? { headers: { ...authHeaders } } : {}),
        };
      }

      // nimbalyst-situational (deferred) — voice + collab-doc + feedback tools on
      // `/mcp/situational` (MCP consolidation Phase 6). Deferred, so it never
      // touches the eager budget; the agent only reaches for these when its mode
      // calls for them (voice mode, an open collab doc, filing feedback) and
      // ToolSearch surfaces them on intent. Replaces the situational slice of the
      // retired legacy monolith.
      if (allowed(MCP_SITUATIONAL)) {
        config[MCP_SITUATIONAL] = {
          type: transport,
          transport,
          url: endpointUrl('/mcp/situational', MCP_SITUATIONAL),
          ...(authHeaders ? { headers: { ...authHeaders } } : {}),
        };
      }

      // Extension servers have no allowlist key, so an allowlist drops them.
      if (!toolAllowlist && this.deps.extensionMcpServerNamesLoader) {
        let extensionServers: readonly (string | ExtensionMcpServerRegistration)[] = [];
        try {
          extensionServers =
            this.deps.extensionMcpServerNamesLoader(workspacePath) ?? [];
        } catch {
          extensionServers = [];
        }
        for (const server of extensionServers) {
          const shortName = typeof server === 'string' ? server : server.shortName;
          if (!shortName) continue;
          const interactive = typeof server !== 'string' && server.interactive;
          config[extensionServerConfigKey(shortName)] = {
            type: 'sse',
            transport: 'sse',
            url: endpointUrl(extensionServerEndpointPath(shortName)),
            ...(interactive ? {
              tool_timeout_sec: INTERACTIVE_TOOL_TIMEOUT_SEC,
              timeout: INTERACTIVE_TOOL_TIMEOUT_SEC * 1000,
            } : {}),
            ...(authHeaders ? { headers: { ...authHeaders } } : {}),
          };
        }
      }
      if (options.toolProxy) {
        proxyUrl = new URL(endpointUrl(MCP_PROXY_ENDPOINT_PATH));
        if (excludeSettings) proxyUrl.searchParams.set('hostExcludeSettings', '1');
      }
    }

    // MCP consolidation Phase 5: the standalone session-naming, session-context,
    // meta-agent, and settings HTTP servers are no longer registered as separate
    // SDK config entries — their tools fold onto the unified server's `/mcp/core`
    // (update_session_meta) and `/mcp/host` endpoints above. The standalone HTTP
    // servers keep running until Phase 7 retires their ports, but the agent only
    // connects to the unified endpoints now.

    // Include extension dev MCP server if it's started (provides build, install, reload tools)
    if (!isMetaAgent && !toolAllowlist && this.deps.extensionDevServerPort !== null) {
      // SSE reserves sessionId for its transport, separate from the agent calling /restart.
      const params = new URLSearchParams();
      if (workspacePath) params.set('workspacePath', workspacePath);
      if (sessionId) params.set('callerSessionId', sessionId);
      config['nimbalyst-extension-dev'] = {
        type: 'sse',
        transport: 'sse',
        url: `http://127.0.0.1:${this.deps.extensionDevServerPort}/mcp${params.size ? `?${params}` : ''}`,
        ...(authHeaders ? { headers: { ...authHeaders } } : {}),
      };
    }

    // Remember internal registrations by identity so a workspace override stays
    // direct and the original server is omitted from compact discovery.
    const internalRegistrations = proxyUrl ? new Map(Object.entries(config)) : undefined;

    // Load user and workspace MCP servers using the injected loader (if available)
    // This merges user-level (global) servers with workspace-level servers
    if (this.deps.mcpConfigLoader) {
      try {
        const mergedServers = await this.deps.mcpConfigLoader(workspacePath);

        // Process each server config
        for (const [serverName, serverConfig] of Object.entries(mergedServers)) {
          const processedConfig = await this.processServerConfig(serverName, serverConfig as any);
          config[serverName] = processedConfig;
        }
      } catch (error) {
        if (options.toolProxy || toolAllowlist || getHostEnvironment().agentConfiguration === 'explicit-only') throw error;
        console.error('[MCP-CONFIG] Failed to load MCP servers from config loader:', error);
        // Fall back to workspace-only loading
        await this.loadWorkspaceMcpServers(workspacePath, config);
      }
    } else if (!toolAllowlist && !options.toolProxy) {
      // Fallback: Load from workspace .mcp.json only (legacy behavior)
      await this.loadWorkspaceMcpServers(workspacePath, config);
    }

    if (proxyUrl && internalRegistrations) {
      const enabledServers = [...internalRegistrations].filter(([key, server]) => config[key] === server);
      for (const [key] of enabledServers) {
        if (!toolAllowlist) proxyUrl.searchParams.append('server', key);
        delete config[key];
      }
      if (toolAllowlist) {
        const names = enabledServers.flatMap(([key]) =>
          (toolAllowlist[key] ?? []).filter(name => FIRST_PARTY_TOOL_TO_SERVER.get(name) === key));
        proxyUrl.searchParams.set('tools', names.join(','));
      }
      const transport = options.internalTransport ?? 'sse';
      let proxyKey = MCP_CORE;
      for (let suffix = 1; Object.hasOwn(config, proxyKey); suffix++) {
        proxyKey = suffix === 1 ? 'nimbalyst-compact' : `nimbalyst-compact-${suffix}`;
      }
      config[proxyKey] = {
        type: transport, transport, url: proxyUrl.toString(),
        tool_timeout_sec: INTERACTIVE_TOOL_TIMEOUT_SEC, timeout: INTERACTIVE_TOOL_TIMEOUT_SEC * 1000,
        ...(authHeaders ? { headers: { ...authHeaders } } : {}),
      };
    }
    return config;
  }

  /**
   * Process a single MCP server config, expanding env vars and converting to headers where needed
   *
   * For stdio transport:
   * - Expands environment variables in args array
   * - Expands env object values
   *
   * For SSE transport:
   * - Converts API key env vars to Authorization headers
   * - Removes env object (not used for SSE)
   *
   * @param serverName - Name of the MCP server
   * @param serverConfig - Raw server configuration
   * @returns Processed server configuration
   */
  private async processServerConfig(serverName: string, serverConfig: any): Promise<any> {
    if (getHostEnvironment().agentConfiguration === 'explicit-only') {
      requireLiteralConfig(serverName, serverConfig);
    }
    const processedConfig = { ...serverConfig };
    const transportType = processedConfig.type === 'sse' || processedConfig.type === 'http'
      ? processedConfig.type
      : 'stdio';

    // Normalize transport-specific fields so stale config data does not leak
    // into downstream providers. Codex flattens config overrides into
    // repeated `--config a.b.c=value` flags and rejects mixed stdio/remote
    // fields like `command` + `url` on the same server.
    processedConfig.type = transportType;
    if (transportType === 'stdio') {
      delete processedConfig.url;
      delete processedConfig.headers;
    } else {
      delete processedConfig.command;
      delete processedConfig.args;
    }

    // Load environment for variable expansion
    const env = await this.loadEnvironmentForExpansion();

    // Build combined env: loaded env + config.env (config.env takes precedence)
    const combinedEnv: Record<string, string | undefined> = { ...env };
    if (processedConfig.env) {
      for (const [key, value] of Object.entries(processedConfig.env)) {
        combinedEnv[key] = this.expandEnvVar(value as string, combinedEnv);
      }
    }

    // For stdio transport, expand env vars in args
    // This is critical for Windows where shell doesn't expand ${VAR} syntax
    if (transportType === 'stdio' && processedConfig.args && Array.isArray(processedConfig.args)) {
      processedConfig.args = processedConfig.args.map((arg: string) =>
        typeof arg === 'string' ? this.expandEnvVar(arg, combinedEnv) : arg
      );
    }

    // For SSE transport, convert env vars to headers (SDK requirement)
    if (transportType === 'sse' && processedConfig.env) {
      processedConfig.headers = processedConfig.headers || {};

      // Convert API keys from env to Authorization headers
      for (const [key, value] of Object.entries(processedConfig.env)) {
        if (key.endsWith('_API_KEY')) {
          // Expand environment variable if needed
          const expandedValue = this.expandEnvVar(value as string, env);
          if (expandedValue && !expandedValue.startsWith('${')) {
            processedConfig.headers['Authorization'] = `Bearer ${expandedValue}`;
          }
        }
      }

      // Remove env from SSE config (not used for SSE transport)
      delete processedConfig.env;
    }

    return processedConfig;
  }

  /**
   * Load MCP servers from workspace .mcp.json only (legacy fallback)
   *
   * This method is called when the mcpConfigLoader is not available
   * or when it fails to load configs.
   *
   * @param workspacePath - Path to the workspace
   * @param config - Existing config object to merge into
   */
  private async loadWorkspaceMcpServers(workspacePath: string | undefined, config: any): Promise<void> {
    if (getHostEnvironment().agentConfiguration === 'explicit-only') return;
    if (!workspacePath) return;

    try {
      // Dynamic import, not `require`: this file is emitted as plain ESM for
      // the Node target, where `require` is not defined. The failure was
      // invisible -- the ReferenceError landed in the catch below, so workspace
      // .mcp.json servers silently never loaded. Kept dynamic (rather than a
      // top-level import) for the original reason `require` was used: it keeps
      // `fs` out of the browser bundle's static graph.
      const [fs, path] = await Promise.all([import('node:fs'), import('node:path')]);
      const mcpJsonPath = path.join(workspacePath, '.mcp.json');

      if (fs.existsSync(mcpJsonPath)) {
        const mcpJsonContent = fs.readFileSync(mcpJsonPath, 'utf8');
        const mcpConfig = JSON.parse(mcpJsonContent);

        if (mcpConfig.mcpServers && typeof mcpConfig.mcpServers === 'object') {
          // Process and merge workspace MCP servers with built-in servers
          for (const [serverName, serverConfig] of Object.entries(mcpConfig.mcpServers)) {
            const processedConfig = await this.processServerConfig(serverName, serverConfig as any);
            config[serverName] = processedConfig;
          }
        }
      }
    } catch (error) {
      console.error('[MCP-CONFIG] Failed to load .mcp.json:', error);
    }
  }

  /**
   * Expand environment variable syntax: ${VAR} and ${VAR:-default}
   *
   * Supports:
   * - Simple replacement: ${HOME} -> /Users/username
   * - Default values: ${MISSING:-fallback} -> fallback
   *
   * Note: Nested defaults like ${FOO:-${HOME}} are not fully supported.
   * The outer variable will be replaced with the literal default value,
   * which may still contain unexpanded variables.
   *
   * @param value - String potentially containing env var references
   * @param env - Environment variable map
   * @returns String with env vars expanded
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
   * Load environment variables for expansion from all available sources
   *
   * Priority order:
   * 1. process.env (always available)
   * 2. Shell environment (from login shell, includes AWS_*, etc.)
   * 3. Claude settings env (from ~/.claude/settings.json)
   *
   * @returns Merged environment variable map
   */
  private async loadEnvironmentForExpansion(): Promise<Record<string, string | undefined>> {
    if (getHostEnvironment().agentConfiguration === 'explicit-only') return {};
    const env: Record<string, string | undefined> = {
      ...(process.env as Record<string, string | undefined>)
    };

    // Load shell environment if available
    if (this.deps.shellEnvironmentLoader) {
      try {
        const shellEnv = this.deps.shellEnvironmentLoader();
        if (shellEnv) {
          Object.assign(env, shellEnv);
        }
      } catch (error) {
        console.warn('[MCP-CONFIG] Failed to load shell environment:', error);
      }
    }

    // Load Claude settings env if available
    if (this.deps.claudeSettingsEnvLoader) {
      try {
        const settingsEnv = await this.deps.claudeSettingsEnvLoader();
        if (settingsEnv) {
          Object.assign(env, settingsEnv);
        }
      } catch (error) {
        console.warn('[MCP-CONFIG] Failed to load Claude settings environment:', error);
      }
    }

    return env;
  }
}
