// @vitest-environment node
/**
 * Syncing the "off for Claude Code" MCP servers writes into ~/.claude.json and
 * <workspace>/.claude/settings.local.json. A file that exists but cannot be
 * parsed must be left alone: the old code read it as empty and wrote back a
 * near-empty file, which lost every project entry and setting Claude Code kept
 * there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { MCPConfigService } from '../MCPConfigService';

const BROKEN = '{\n  "projects": { "/x": { "allowedTools": ["Bash"] } },\n  "userID": "abc",\n}\n';
const INPUT = { knownNames: ['srv'], disabledNames: ['srv'] };

describe('MCPConfigService disabled-server sync with a file it cannot parse', () => {
  let root: string;
  let workspace: string;
  let claudeJson: string;
  let service: MCPConfigService;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'nim-mcp-unreadable-'));
    workspace = path.join(root, 'project');
    await fs.mkdir(path.join(workspace, '.claude'), { recursive: true });
    claudeJson = path.join(root, '.claude.json');
    service = new MCPConfigService();
    // Point the service at a temp ~/.claude.json, never the developer's real one.
    (service as unknown as { userConfigPath: string }).userConfigPath = claudeJson;
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('leaves an unparsable ~/.claude.json unchanged', async () => {
    await fs.writeFile(claudeJson, BROKEN);

    await service.syncClaudeCodeDisabledServers(workspace, INPUT);

    expect(await fs.readFile(claudeJson, 'utf8')).toBe(BROKEN);
  });

  it('leaves an unparsable .claude/settings.local.json unchanged', async () => {
    await fs.writeFile(path.join(workspace, '.mcp.json'), JSON.stringify({ mcpServers: { srv: { command: 'x' } } }));
    const settings = path.join(workspace, '.claude', 'settings.local.json');
    await fs.writeFile(settings, BROKEN);

    await service.syncClaudeCodeDisabledServers(workspace, INPUT);

    expect(await fs.readFile(settings, 'utf8')).toBe(BROKEN);
  });

  it('leaves an empty ~/.claude.json alone, since it can be the middle of a Claude Code write', async () => {
    await fs.writeFile(claudeJson, '');

    await service.syncClaudeCodeDisabledServers(workspace, INPUT);

    expect(await fs.readFile(claudeJson, 'utf8')).toBe('');
  });

  it('still writes the disabled list into a readable ~/.claude.json and keeps its other keys', async () => {
    await fs.writeFile(claudeJson, JSON.stringify({ userID: 'abc' }));

    await service.syncClaudeCodeDisabledServers(workspace, INPUT);

    const saved = JSON.parse(await fs.readFile(claudeJson, 'utf8'));
    expect(saved.userID).toBe('abc');
    expect(JSON.stringify(saved.projects)).toContain('srv');
  });
});
