// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { configureMcpServers } from '@nimbalyst/runtime/ai/server/services/mcpServerConfig';
import { buildClaudeCodeSystemPrompt } from '@nimbalyst/runtime/ai/prompt';
import { buildClaudeCliSpawnConfig, withClaudeCliSessionNaming } from '../../services/ai/claudeCliSpawnConfig';
import { registerMCPConfigHandlers } from '../MCPConfigHandlers';

const { handlers, settings } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  settings: new Map<string, unknown>(),
}));
vi.mock('electron', () => ({ BrowserWindow: {} }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (key: string, handler: (...args: any[]) => any) => handlers.set(key, handler) }));
vi.mock('../../services/MCPConfigService', () => ({ MCPConfigService: class {} }));
vi.mock('../../services/MCPRemoteOAuth', () => ({}));
vi.mock('../../mcp/toolBudgetService', () => ({}));
vi.mock('../../utils/logger', () => ({ logger: {} }));
vi.mock('../../window/windowState', () => ({}));
vi.mock('../../utils/store', () => ({
  getAppSetting: (key: string) => settings.get(key),
  setAppSetting: (key: string, value: unknown) => settings.set(key, value),
}));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/enterpriseMcpConfig', () => ({ hasEnterpriseManagedMcpConfig: () => false }));

afterEach(() => {
  configureMcpServers({ mcpServerPort: null, trackersAgentToolsDisabledLoader: null });
  settings.clear();
});

it('serves the same defaults as each provider and reads back a saved override through the settings channels', () => {
  configureMcpServers({ mcpServerPort: 1234, trackersAgentToolsDisabledLoader: () => true });
  registerMCPConfigHandlers();
  const read = handlers.get('mcp-config:get-claude-instructions')!;
  const write = handlers.get('mcp-config:set-claude-instructions')!;
  const agent = read({}, 'claude-code', '/project');
  // Saving the shown default unchanged must send exactly what each provider sends by default.
  const sdkOptions = { hasSessionNaming: true, trackersEnabled: false };
  expect(buildClaudeCodeSystemPrompt(sdkOptions, { enabled: true, customText: agent.defaultText }))
    .toBe(buildClaudeCodeSystemPrompt(sdkOptions));
  const cli = buildClaudeCliSpawnConfig({ cwd: '/project', baseEnv: {} });
  expect(withClaudeCliSessionNaming(read({}, 'claude-code-cli', '/project').defaultText))
    .toBe(cli.args[cli.args.indexOf('--append-system-prompt') + 1]);
  const replacement = { enabled: true, customText: 'Use paragraphs.' };
  write({}, 'claude-code', replacement, agent.preference, '/project');
  expect(read({}, 'claude-code', '/project')).toEqual({ defaultText: agent.defaultText, preference: replacement });
  expect(read({}, 'claude-code-cli', '/project').preference).toEqual({ enabled: true });
});
