// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { INTERACTIVE_TOOL_TIMEOUT_SEC, McpConfigService, McpConfigServiceDeps } from '../McpConfigService';
import {
  MCP_FIRST_PARTY_TOPOLOGY,
  MCP_CORE,
  MCP_HOST,
  MCP_TRACKERS,
  MCP_SITUATIONAL,
  MCP_EXTENSION_DEV,
  MCP_EAGER_CONFIG_KEYS,
  MCP_RETIRED_SERVER_CONFIG_KEYS,
  CORE_ALWAYS_LOAD_TOOLS,
  FIRST_PARTY_TOOL_TO_SERVER,
  extensionServerConfigKey,
  extensionServerEndpointPath,
  isExtensionServerConfigKey,
  isEagerServer,
} from '../mcpTopology';

/**
 * Phase 0 of the MCP server consolidation (nimbalyst-local/plans/mcp-server-consolidation.md).
 *
 * The `describe('Topology descriptor', ...)` block validates the descriptor and
 * PASSES today. The `describe('getMcpServersConfig target topology', ...)` block
 * is written RED-FIRST: it asserts the post-consolidation server set and stays
 * red until Phases 1-7 reshape `getMcpServersConfig`.
 */
describe('Topology descriptor', () => {
  it('marks only nimbalyst-core as eager (alwaysLoad)', () => {
    expect(MCP_EAGER_CONFIG_KEYS).toEqual([MCP_CORE]);
    expect(isEagerServer(MCP_CORE)).toBe(true);
    expect(isEagerServer(MCP_HOST)).toBe(false);
    expect(isEagerServer(MCP_TRACKERS)).toBe(false);
    expect(isEagerServer(MCP_SITUATIONAL)).toBe(false);
  });

  it('keeps interaction-critical tools eager and defers low-frequency core tools', () => {
    expect(CORE_ALWAYS_LOAD_TOOLS).toEqual([
      'AskUserQuestion',
      'PromptForUserInput',
      'display_to_user',
      'update_session_meta',
    ]);

    expect(CORE_ALWAYS_LOAD_TOOLS).not.toContain('developer_git_commit_proposal');
    expect(CORE_ALWAYS_LOAD_TOOLS).not.toContain('capture_editor_screenshot');
    expect(CORE_ALWAYS_LOAD_TOOLS).not.toContain('get_session_edited_files');
  });

  it('exposes consume_session_inbox on the host endpoint only', () => {
    // #1941: the meta-agent prompt tells agents to call it, so the host endpoint must advertise it.
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('consume_session_inbox')).toBe(MCP_HOST);
    const owners = MCP_FIRST_PARTY_TOPOLOGY.filter((e) => e.tools.includes('consume_session_inbox'));
    expect(owners.map((e) => e.configKey)).toEqual([MCP_HOST]);
  });

  it('gives every first-party server a unique config-key and endpoint path', () => {
    const keys = MCP_FIRST_PARTY_TOPOLOGY.map((e) => e.configKey);
    const paths = MCP_FIRST_PARTY_TOPOLOGY.map((e) => e.endpointPath);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('assigns each first-party tool to exactly one server', () => {
    const seen = new Map<string, string>();
    for (const entry of MCP_FIRST_PARTY_TOPOLOGY) {
      for (const tool of entry.tools) {
        expect(seen.has(tool)).toBe(false);
        seen.set(tool, entry.configKey);
      }
    }
    // Spot-check the reverse index matches the forward declaration.
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('update_session_meta')).toBe(MCP_CORE);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('display_to_user')).toBe(MCP_CORE);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('settings_get_overview')).toBe(MCP_HOST);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('spawn_session')).toBe(MCP_HOST);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('list_queued_prompts')).toBe(MCP_HOST);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('notify_user')).toBe(MCP_HOST);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('tracker_create')).toBe(MCP_TRACKERS);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('work_radar')).toBe(MCP_TRACKERS);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('voice_agent_speak')).toBe(MCP_SITUATIONAL);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('renderer_eval')).toBe(MCP_EXTENSION_DEV);
  });

  it('moves tracker config tools onto the tracker server, not the host', () => {
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('tracker_set_sync_policy')).toBe(MCP_TRACKERS);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('tracker_set_issue_key_prefix')).toBe(MCP_TRACKERS);
  });

  it('keeps workspace_open (not open_workspace) to resolve the collision', () => {
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('workspace_open')).toBe(MCP_HOST);
    expect(FIRST_PARTY_TOOL_TO_SERVER.has('open_workspace')).toBe(false);
  });

  it('derives per-extension server identities', () => {
    expect(extensionServerConfigKey('excalidraw')).toBe('nimbalyst-excalidraw');
    expect(extensionServerEndpointPath('excalidraw')).toBe('/mcp/ext/excalidraw');
    expect(isExtensionServerConfigKey('nimbalyst-excalidraw')).toBe(true);
    expect(isExtensionServerConfigKey(MCP_CORE)).toBe(false);
    expect(isExtensionServerConfigKey('some-third-party')).toBe(false);
  });

  it('maps every first-party tool to a split server (no legacy monolith left)', () => {
    // The consolidation is complete: each first-party tool resolves to its split
    // server via the reverse index. `open_workspace` is retired (no mapping).
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('display_to_user')).toBe(MCP_CORE);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('tracker_create')).toBe(MCP_TRACKERS);
    expect(FIRST_PARTY_TOOL_TO_SERVER.get('voice_agent_speak')).toBe(MCP_SITUATIONAL);
    expect(FIRST_PARTY_TOOL_TO_SERVER.has('open_workspace')).toBe(false);
  });

  it('lists the retired servers that this refactor removes', () => {
    expect(MCP_RETIRED_SERVER_CONFIG_KEYS).toContain('nimbalyst-mcp');
    expect(MCP_RETIRED_SERVER_CONFIG_KEYS).toContain('nimbalyst-session-naming');
    expect(MCP_RETIRED_SERVER_CONFIG_KEYS).toContain('nimbalyst-settings');
    expect(MCP_RETIRED_SERVER_CONFIG_KEYS).toContain('nimbalyst-session-context');
    expect(MCP_RETIRED_SERVER_CONFIG_KEYS).toContain('nimbalyst-meta-agent');
  });
});

describe('getMcpServersConfig consolidated topology', () => {
  function baseDeps(): McpConfigServiceDeps {
    return {
      // The unified internal HTTP server lives on the single mcpServerPort;
      // endpoints are paths, not ports.
      mcpServerPort: 3000,
      extensionDevServerPort: 3002,
      mcpConfigLoader: null,
      claudeSettingsEnvLoader: null,
      shellEnvironmentLoader: null,
    };
  }

  // ---- Landed (Phases 2-3) ----

  it('registers the core server as `nimbalyst` WITHOUT server-level alwaysLoad', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    expect(MCP_CORE).toBe('nimbalyst');
    expect(config[MCP_CORE]).toBeDefined();
    // Eagerness is per-tool (`_meta['anthropic/alwaysLoad']` on the core
    // ListTools subset — applyCoreAlwaysLoadMeta), not server-level, so the
    // CORE_ALWAYS_LOAD_TOOLS subset (not every core tool) is charged eagerly.
    expect(config[MCP_CORE].alwaysLoad).toBeUndefined();
    expect(config[MCP_CORE].url).toContain('/mcp/core');
    // Carries the long timeout (git_commit_proposal / AskUserQuestion block on input).
    // #1341: in BOTH dialects -- Codex reads `tool_timeout_sec`, Claude Code reads
    // `timeout` in ms and ignored the seconds key, so a pending question hit its
    // 300s idle default and aborted.
    expect(config[MCP_CORE].tool_timeout_sec).toBeGreaterThan(60);
    expect(config[MCP_CORE].timeout).toBe(config[MCP_CORE].tool_timeout_sec * 1000);
    // The host server blocks too: workspace_set_trust on another project.
    expect(config[MCP_HOST]).toMatchObject({ tool_timeout_sec: INTERACTIVE_TOOL_TIMEOUT_SEC, timeout: INTERACTIVE_TOOL_TIMEOUT_SEC * 1000 });
  });

  it('registers each active extension as its own deferred nimbalyst-<ext> server', async () => {
    const service = new McpConfigService({
      ...baseDeps(),
      extensionMcpServerNamesLoader: () => ['excalidraw', 'slides'],
    });
    const config = await service.getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    expect(config['nimbalyst-excalidraw']).toBeDefined();
    expect(config['nimbalyst-excalidraw'].alwaysLoad).toBeFalsy();
    expect(config['nimbalyst-excalidraw'].url).toContain('/mcp/ext/excalidraw');
    expect(config['nimbalyst-slides']).toBeDefined();
    expect(config['nimbalyst-slides'].alwaysLoad).toBeFalsy();
  });

  it('registers no extension servers when no loader is provided', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });
    expect(config['nimbalyst-excalidraw']).toBeUndefined();
  });

  it('sets the long client timeout only on extension servers with interactive tools', async () => {
    const config = await new McpConfigService({
      ...baseDeps(),
      extensionMcpServerNamesLoader: () => ['slides', { shortName: 'forms', interactive: true }],
    }).getMcpServersConfig({ sessionId: 'session123', workspacePath: '/test/workspace' });

    expect(config['nimbalyst-slides'].timeout).toBeUndefined();
    expect(config['nimbalyst-slides'].tool_timeout_sec).toBeUndefined();
    expect(config['nimbalyst-forms']).toMatchObject({
      tool_timeout_sec: INTERACTIVE_TOOL_TIMEOUT_SEC,
      timeout: INTERACTIVE_TOOL_TIMEOUT_SEC * 1000,
    });
  });

  it('does not register the retired legacy nimbalyst-mcp monolith', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });
    expect(config['nimbalyst-mcp']).toBeUndefined();
    // The genuine-CLI /permission URL is lifted from the eager core instead.
    expect(config['nimbalyst']).toBeDefined();
  });

  // ---- Phase 4: nimbalyst-trackers (deferred + per-project opt-out) ----

  it('registers nimbalyst-trackers (deferred) by default', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    expect(config[MCP_TRACKERS]).toBeDefined();
    // Deferred: never alwaysLoad (it must not touch the eager budget).
    expect(config[MCP_TRACKERS].alwaysLoad).toBeFalsy();
    expect(config[MCP_TRACKERS].url).toContain('/mcp/trackers');
  });

  it('omits nimbalyst-trackers when the per-project opt-out is set', async () => {
    const service = new McpConfigService({
      ...baseDeps(),
      trackersAgentToolsDisabledLoader: (workspacePath?: string) =>
        workspacePath === '/test/workspace',
    });
    const config = await service.getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    expect(config[MCP_TRACKERS]).toBeUndefined();
  });

  it('passes the workspace path to the tracker opt-out loader', async () => {
    const seen: Array<string | undefined> = [];
    const service = new McpConfigService({
      ...baseDeps(),
      trackersAgentToolsDisabledLoader: (workspacePath?: string) => {
        seen.push(workspacePath);
        return false;
      },
    });
    await service.getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    expect(seen).toContain('/test/workspace');
  });

  // ---- Phase 5: nimbalyst-host + fold update_session_meta into core ----

  it('registers nimbalyst-host (deferred) on /mcp/host', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    expect(config[MCP_HOST]).toBeDefined();
    expect(config[MCP_HOST].alwaysLoad).toBeFalsy();
    expect(config[MCP_HOST].url).toContain('/mcp/host');
    // No settings-exclusion flag for the standard, kill-switch-off profile.
    expect(config[MCP_HOST].url).not.toContain('hostExcludeSettings');
  });

  it('excludes host settings tools for the meta-agent profile', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
      profile: 'meta-agent',
    });

    // Host still registers (meta-agent needs session-context + orchestration),
    // but the URL flags the settings tools for exclusion.
    expect(config[MCP_HOST]).toBeDefined();
    expect(config[MCP_HOST].url).toContain('hostExcludeSettings=1');
  });

  it('excludes host settings tools when the settings kill-switch is on', async () => {
    const config = await new McpConfigService({
      ...baseDeps(),
      settingsAgentToolsDisabledLoader: () => true,
    }).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    expect(config[MCP_HOST].url).toContain('hostExcludeSettings=1');
  });

  it('toolAllowlist appends tools= to listed servers and drops the rest', async () => {
    const service = new McpConfigService({
      ...baseDeps(),
      extensionMcpServerNamesLoader: () => ['excalidraw'],
      extensionDevServerPort: 4567,
      mcpConfigLoader: async () => ({ mine: { type: 'sse', url: 'http://x/mcp' } }),
    });
    const config = await service.getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
      toolAllowlist: { [MCP_CORE]: ['AskUserQuestion'], [MCP_HOST]: ['spawn_session', 'send_prompt'] },
    });

    expect(config[MCP_CORE].url).toContain('&tools=AskUserQuestion');
    expect(new URL(config[MCP_HOST].url).searchParams.get('tools')).toBe('spawn_session,send_prompt');
    expect(config[MCP_TRACKERS]).toBeUndefined();
    expect(config[MCP_SITUATIONAL]).toBeUndefined();
    expect(config['nimbalyst-excalidraw']).toBeUndefined();
    expect(config['nimbalyst-extension-dev']).toBeUndefined();
    expect(config.mine).toBeDefined();
  });

  it('proxies only enabled first-party tools and preserves the workspace, bearer and external servers', async () => {
    const config = await new McpConfigService({
      ...baseDeps(), mintMcpToken: () => 'fixture-token', trackersAgentToolsDisabledLoader: () => true,
      mcpConfigLoader: async () => ({ external: { type: 'http', url: 'http://fixture/mcp' } }),
    }).getMcpServersConfig({
      sessionId: 'origin', workspacePath: '/test/a & b', internalTransport: 'http',
      toolProxy: { [MCP_HOST]: ['send_prompt', 'tracker_list'], [MCP_TRACKERS]: ['tracker_get'] },
    });
    expect(Object.keys(config).sort()).toEqual(['external', MCP_CORE].sort());
    const proxy = config[MCP_CORE];
    expect(proxy.headers).toEqual({ Authorization: 'Bearer fixture-token' });
    const url = new URL(proxy.url);
    expect(url.pathname).toBe('/mcp/proxy');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      workspacePath: '/test/a & b', sessionId: 'origin', tools: 'send_prompt',
    });
    expect(config.external.url).toBe('http://fixture/mcp');
  });

  it.each([true, false])('gives Gemini the same internal servers as direct discovery, feature gates enabled=%s', async enabled => {
    const service = new McpConfigService({
      ...baseDeps(),
      trackersAgentToolsDisabledLoader: () => !enabled,
      settingsAgentToolsDisabledLoader: () => !enabled,
      extensionDevServerPort: enabled ? 4567 : null,
      extensionMcpServerNamesLoader: () => enabled ? ['slides'] : [],
      mcpConfigLoader: async () => ({ external: { type: 'http', url: 'http://external/mcp' } }),
    });
    const options = { sessionId: 'origin', workspacePath: '/test/workspace' };
    const direct = await service.getMcpServersConfig(options);
    const compact = await service.getMcpServersConfig({ ...options, internalTransport: 'http', toolProxy: true });
    const url = new URL(compact[MCP_CORE].url);
    expect(url.searchParams.getAll('server').sort()).toEqual(Object.keys(direct).filter(key => key !== 'external').sort());
    expect(url.searchParams.has('tools')).toBe(false);
    expect(url.searchParams.has('hostExcludeSettings')).toBe(!enabled);
    expect(Object.keys(compact).sort()).toEqual([MCP_CORE, 'external'].sort());
    expect(compact.external).toEqual(direct.external);
  });

  it('keeps a workspace override of an internal endpoint out of the proxy', async () => {
    const service = new McpConfigService({
      ...baseDeps(), mcpConfigLoader: async () => ({ [MCP_HOST]: { type: 'http', url: 'http://override/mcp' } }),
    });
    const config = await service.getMcpServersConfig({ sessionId: 'origin', workspacePath: '/w', toolProxy: true });
    expect(new URL(config[MCP_CORE].url).searchParams.getAll('server')).not.toContain(MCP_HOST);
    expect(config[MCP_HOST].url).toBe('http://override/mcp');
  });

  it('retains custom core and compact names and compacts the remaining internal servers', async () => {
    const custom = { type: 'http' as const, url: 'http://external/mcp' };
    const service = new McpConfigService({
      ...baseDeps(), mcpConfigLoader: async () => ({ [MCP_CORE]: custom, 'nimbalyst-compact': custom }),
    });
    const config = await service.getMcpServersConfig({ workspacePath: '/w', toolProxy: true });
    expect(Object.keys(config).sort()).toEqual([MCP_CORE, 'nimbalyst-compact', 'nimbalyst-compact-2']);
    const servers = new URL(config['nimbalyst-compact-2'].url).searchParams.getAll('server');
    expect(servers).not.toContain(MCP_CORE);
    expect(servers).toContain(MCP_HOST);
    expect(config[MCP_CORE].url).toBe(custom.url);
  });

  it('leaves URLs without tools= when no allowlist is given', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });
    expect(config[MCP_HOST].url).not.toContain('tools=');
  });

  it('retires the ad-hoc per-feature servers (settings / session-context / meta-agent / session-naming)', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });

    // Folded onto the unified server; no longer registered as standalone configs.
    expect(config['nimbalyst-settings']).toBeUndefined();
    expect(config['nimbalyst-session-context']).toBeUndefined();
    expect(config['nimbalyst-meta-agent']).toBeUndefined();
    expect(config['nimbalyst-session-naming']).toBeUndefined();
    // The legacy `nimbalyst-mcp` monolith is fully retired.
    expect(config['nimbalyst-mcp']).toBeUndefined();
  });

  it('registers nimbalyst-situational (deferred) on /mcp/situational', async () => {
    const config = await new McpConfigService(baseDeps()).getMcpServersConfig({
      sessionId: 'session123',
      workspacePath: '/test/workspace',
    });
    expect(config[MCP_SITUATIONAL]).toBeDefined();
    expect(config[MCP_SITUATIONAL].alwaysLoad).toBeFalsy();
    expect(config[MCP_SITUATIONAL].url).toContain('/mcp/situational');
  });
});
