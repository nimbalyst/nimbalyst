// @vitest-environment node
import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseAgentProvider } from '../../BaseAgentProvider';
import { GeminiCodingAgentProvider } from '../../GeminiCodingAgentProvider';
import { configureMcpServers } from '../../../services/mcpServerConfig';
import type { StreamChunk } from '../../../types';
import { parseAgyModels } from '../agyModels';

const fixture = fileURLToPath(new URL('../../../protocols/__tests__/fixtures/mockAgyAcpAgent.mjs', import.meta.url));

async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

describe('native Antigravity sessions', () => {
  let workspace: string;
  let provider: GeminiCodingAgentProvider;
  let launches: string[][];

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'gemini-native-'));
    launches = [];
    const spawnFixture = (command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
      launches.push([path.basename(command), ...args]);
      return spawn(process.execPath, [fixture], {
        ...options, env: { ...options.env, AGY_ACP_TEST_AUDIT_PATH: path.join(workspace, 'audit') },
      });
    };
    provider = new GeminiCodingAgentProvider(spawnFixture as typeof spawn);
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'ask' }));
    configureMcpServers({ mcpServerPort: 12345 });
    await provider.initialize({ model: 'antigravity-gemini-agent:agy/gemini-4-argon-medium' });
  });

  afterEach(async () => {
    provider.destroy();
    BaseAgentProvider.setTrustChecker(null);
    configureMcpServers({ mcpServerPort: null });
    vi.restoreAllMocks();
    await rm(workspace, { recursive: true, force: true });
  });

  it('runs two turns in the same conversation, sends attachments and HTTP MCP, and delivers a denial', async () => {
    const file = path.join(workspace, 'sample.pdf');
    await writeFile(file, '%PDF-1.7 fixture');
    const first = await collect(provider.sendMessage('hello', undefined, 'host', [], workspace, [{
      id: 'file', filename: 'sample.pdf', filepath: file, mimeType: 'application/pdf', size: 16, addedAt: 1, type: 'pdf',
    }]));
    expect(first.filter(c => c.type === 'text').map(c => c.content).join('')).toContain('gemini-4-argon (medium)');
    expect(first.find(c => c.toolCall?.result)?.toolCall?.name).toBe('WebSearch');
    expect(first.at(-1)).toMatchObject({ type: 'complete', contextWindow: 1048576 });
    const session = provider.getProviderSessionData('host')?.providerSessionId;
    expect(session).toBeTruthy();

    const requested = vi.fn((event) => {
      provider.resolveToolPermission(event.requestId, { decision: 'deny', scope: 'once' }, 'host');
    });
    provider.on('toolPermission:pending', requested);
    const second = await collect(provider.sendMessage('request permission', undefined, 'host', [], workspace));
    expect(second.at(-1)?.type).toBe('complete');
    expect(requested).toHaveBeenCalledOnce();
    expect(requested.mock.calls[0][0].sessionId).toBe('host');
    expect(provider.getProviderSessionData('host')?.providerSessionId).toBe(session);
    expect(launches).toEqual([['agy', 'acp', '--process-per-session']]);
    const rows = (await readFile(path.join(workspace, 'audit'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(rows.filter(r => r.method === 'session/new')).toHaveLength(1);
    expect(rows.find(r => r.method === 'session/new').params.mcpTypes).toContain('http');
    expect(rows.find(r => r.method === 'session/prompt').params.blocks).toEqual(['text', 'resource']);
    expect(rows.find(r => r.method === 'permission').params.optionId).toBe('no');
  });

  function auditRows() {
    return readFile(path.join(workspace, 'audit'), 'utf8').then(text => text.trim().split('\n').map(line => JSON.parse(line)));
  }

  it('sends instructions out of band so a native command reaches agy first, and learns its catalog outside a turn', async () => {
    await collect(provider.sendMessage('/goal ship it', undefined, 'host', [], workspace));
    const rows = await auditRows();
    expect(rows.find(r => r.method === 'session/new').params.systemPromptAppend).toEqual(expect.stringContaining('update_session_meta'));
    const prompt = rows.find(r => r.method === 'session/prompt').params;
    expect(prompt.blocks).toEqual(['text']);
    expect(prompt.prompt).toBe('/goal ship it');
    const expected = ['goal', 'compact', `cwd-${path.basename(workspace)}`];
    await vi.waitFor(() => expect(provider.getSlashCommands()).toEqual(expected));
    expect(GeminiCodingAgentProvider.getCachedSlashCommands(workspace)).toEqual(expected);
    expect(GeminiCodingAgentProvider.getCachedSlashCommands(path.join(workspace, 'other'))).toEqual([]);
    expect(provider.getAgentCapabilities().slashCommands).toBe(true);
  });

  it('marks its catalog pending until agy publishes one, and treats a published empty catalog as authoritative', async () => {
    // Initialized, no ACP session yet: the picker must fall back to the workspace cache.
    expect(provider.isSlashCommandCatalogPending()).toBe(true);
    expect(provider.getSlashCommands()).toEqual([]);

    vi.stubEnv('AGY_ACP_TEST_EMPTY_COMMANDS', '1');
    try {
      await collect(provider.sendMessage('hello', undefined, 'host', [], workspace));
      await vi.waitFor(() => expect(provider.isSlashCommandCatalogPending()).toBe(false));
      expect(provider.getSlashCommands()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('caches a worktree session\'s catalog under the worktree only, never its parent project', async () => {
    const parent = path.join(workspace, 'parent-project');
    await collect(provider.sendMessage('hello', { worktreeProjectPath: parent, worktreePath: workspace }, 'host', [], workspace));
    await vi.waitFor(() => expect(GeminiCodingAgentProvider.getCachedSlashCommands(workspace)).toContain(`cwd-${path.basename(workspace)}`));
    expect(GeminiCodingAgentProvider.getCachedSlashCommands(parent)).toEqual([]);
  });

  it('sends an expanded host workflow to agy and records what the user typed', async () => {
    const log = vi.spyOn(provider as never as { logAgentMessageBestEffort: (...args: unknown[]) => Promise<void> }, 'logAgentMessageBestEffort');
    await collect(provider.sendMessage('/review the parser', {
      workflowInvocation: { name: 'review', prompt: 'EXPANDED review body: the parser' },
    }, 'host', [], workspace));
    const prompt = (await auditRows()).find(r => r.method === 'session/prompt').params;
    expect(prompt.texts).toEqual(['EXPANDED review body: the parser']);
    expect(log.mock.calls.find(call => call[1] === 'input')?.[2]).toBe('/review the parser');
  });

  it('lets an agy-native command win over a host workflow with the same name on the first turn', async () => {
    await collect(provider.sendMessage('/goal finish', {
      workflowInvocation: { name: 'goal', prompt: 'HOST goal body' },
    }, 'host', [], workspace));
    expect((await auditRows()).find(r => r.method === 'session/prompt').params.texts).toEqual(['/goal finish']);
  });

  it('keeps a native command first when a desktop chat switches to agy, carrying its history out of band', async () => {
    const history = [
      { role: 'assistant' as const, content: 'saved context', timestamp: 1 },
      { role: 'user' as const, content: '/goal finish', timestamp: 2 },
    ];
    await collect(provider.sendMessage('/goal finish', undefined, 'host', history, workspace));
    const rows = await auditRows();
    expect(rows.find(r => r.method === 'session/prompt').params.texts).toEqual(['/goal finish']);
    expect(rows.find(r => r.method === 'session/new').params.systemPromptAppend).toContain('saved context');
  });

  it('reports no native commands for a desktop language-server model', async () => {
    await provider.initialize({ model: 'antigravity-gemini-agent:gemini-3-pro' });
    expect(provider.getAgentCapabilities().slashCommands).toBe(false);
    expect(provider.getSlashCommands()).toEqual([]);
  });

  it('carries earlier desktop messages into a new native conversation once', async () => {
    const history = [
      { role: 'assistant' as const, content: 'saved context', timestamp: 1 },
      { role: 'user' as const, content: 'continue', timestamp: 2 },
    ];
    await collect(provider.sendMessage('continue', undefined, 'host', history, workspace));
    await collect(provider.sendMessage('again', undefined, 'host', history, workspace));
    const rows = (await readFile(path.join(workspace, 'audit'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const prompts = rows.filter(r => r.method === 'session/prompt').map(r => r.params.prompt);
    expect(prompts[0]).toContain('saved context');
    expect(prompts[0].match(/continue/g)).toHaveLength(1);
    expect(prompts[1]).toBe('again');
  });

  it('keeps a persisted conversation ID when the CLI cannot load it', async () => {
    provider.setProviderSessionData('host', { providerSessionId: 'unavailable' });
    const turn = await collect(provider.sendMessage('hello', undefined, 'host', [], workspace));
    expect(turn).toEqual([expect.objectContaining({ type: 'error', error: expect.stringContaining('Could not reopen') })]);
    expect(provider.getProviderSessionData('host')?.providerSessionId).toBe('unavailable');
  });

  it('keeps scoped or untrusted turns from starting the native agent', async () => {
    expect((await collect(provider.sendMessage('hello', { agentToolScope: 'read' }, 'host', [], workspace)))[0].type).toBe('error');
    BaseAgentProvider.setTrustChecker(() => ({ trusted: false, mode: 'ask' }));
    expect((await collect(provider.sendMessage('hello', undefined, 'host', [], workspace)))[0].error).toMatch(/trust/i);
    expect(launches).toEqual([]);
  });

  it('does not prompt when the user cancels as the conversation ID is assigned', async () => {
    provider.on('session:providerSessionReceived', () => provider.abort());
    const turn = await collect(provider.sendMessage('cancel', undefined, 'host', [], workspace));
    expect(turn).toEqual([]);
    expect(await readFile(path.join(workspace, 'audit'), 'utf8')).not.toContain('"session/prompt"');
  });

  it('preserves CLI model variants across tab, space, and ANSI output', () => {
    const models = parseAgyModels('Fetching models\n\x1b[32mgemini-a-high\x1b[0m  Gemini A (High)\ngemini-a-low\tGemini A (Low)\nclaude-a\tClaude');
    expect(models.map(m => m.id)).toEqual(['antigravity-gemini-agent:agy/gemini-a-high', 'antigravity-gemini-agent:agy/gemini-a-low']);
  });
});
