// @vitest-environment node
import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseAgentProvider } from '../../BaseAgentProvider';
import { GeminiCodingAgentProvider, agyScopeDenies } from '../../GeminiCodingAgentProvider';
import { McpConfigService } from '../../../services/McpConfigService';
import { configureMcpServers } from '../../../services/mcpServerConfig';
import type { StreamChunk } from '../../../types';
import { agyInlineEffortLevel, parseAgyModels } from '../agyModels';
import { agyEffortFamilyModelId } from '../../../agentCapabilities';
import { ModelRegistry } from '../../../ModelRegistry';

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

  let spawnFixture: typeof spawn;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'gemini-native-'));
    launches = [];
    spawnFixture = ((command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
      launches.push([path.basename(command), ...args]);
      return spawn(process.execPath, [fixture], {
        ...options, env: { ...options.env, AGY_ACP_TEST_AUDIT_PATH: path.join(workspace, 'audit') },
      });
    }) as typeof spawn;
    provider = new GeminiCodingAgentProvider(spawnFixture);
    // The fixture stands in for agy; the path only has to resolve.
    vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue('/usr/local/bin/agy');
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
    expect(rows.find(r => r.method === 'session/new').params.mcpPaths).toEqual(['/mcp/proxy']);
    expect(rows.find(r => r.method === 'session/new').params.proxyServers.sort()).toEqual([
      'nimbalyst', 'nimbalyst-host', 'nimbalyst-situational', 'nimbalyst-trackers',
    ]);
    expect(rows.find(r => r.method === 'session/prompt').params.blocks).toEqual(['text', 'resource']);
    expect(rows.find(r => r.method === 'permission').params.optionId).toBe('no');
  });

  it.each([
    ['send_prompt', 'mcp__nimbalyst-host__send_prompt', 'deny'],
    ['tracker_ready', 'mcp__nimbalyst-trackers__tracker_ready', 'allow'],
    ['mcp__nimbalyst-developer__developer_git_log', 'mcp__nimbalyst-developer__developer_git_log', 'deny'],
    ['mcp__nimbalyst-extension-dev__get_environment_info', 'mcp__nimbalyst-extension-dev__get_environment_info', 'allow'],
  ] as const)('uses the identity of %s for permission and display', async (name, expectedName, decision) => {
    const requested = vi.fn(event => provider.resolveToolPermission(event.requestId, { decision, scope: 'once' }, 'host'));
    provider.on('toolPermission:pending', requested);
    await collect(provider.sendMessage('hello', undefined, 'host', [], workspace));
    // Settings for the next connection change while this ACP conversation stays open.
    configureMcpServers({ mcpServerPort: null });
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' }));
    const chunks = await collect(provider.sendMessage(`request proxy permission for ${name}`, undefined, 'host', [], workspace));
    expect(requested.mock.calls[0]?.[0].request.toolName).toBe(expectedName);
    expect(chunks.map(chunk => chunk.toolCall)).toContainEqual(expect.objectContaining({
      name: expectedName, arguments: { sessionId: 'sibling', prompt: 'test' },
    }));
    expect((await auditRows()).find(row => row.method === 'permission').params.optionId).toBe(decision === 'allow' ? 'yes' : 'no');
  });

  it('uses the managed proxy alias for instructions and approvals alongside a user core override', async () => {
    const alias = 'nimbalyst-compact-2';
    vi.spyOn(McpConfigService.prototype, 'getMcpServersConfig').mockResolvedValue({
      nimbalyst: { type: 'http', url: 'http://example.invalid/custom' },
      [alias]: { type: 'http', url: 'http://127.0.0.1:12345/mcp/proxy?server=nimbalyst-host' },
    });
    const requested = vi.fn(event => provider.resolveToolPermission(event.requestId, { decision: 'deny', scope: 'once' }, 'host'));
    provider.on('toolPermission:pending', requested);
    const chunks = await collect(provider.sendMessage('request proxy permission for send_prompt', undefined, 'host', [], workspace));
    const rows = await auditRows();
    expect(rows.find(row => row.method === 'session/new').params.systemPromptAppend).toContain(alias);
    expect(requested.mock.calls[0]?.[0].request.toolName).toBe('mcp__nimbalyst-host__send_prompt');
    expect(chunks.map(chunk => chunk.toolCall?.name)).toContain('mcp__nimbalyst-host__send_prompt');
    expect(rows.find(row => row.method === 'permission').params.optionId).toBe('no');
  });

  it('denies a bare developer-server tool name before presenting an approval', async () => {
    const requested = vi.fn(event => provider.resolveToolPermission(event.requestId, { decision: 'allow', scope: 'once' }, 'host'));
    provider.on('toolPermission:pending', requested);
    const chunks = await collect(provider.sendMessage('request proxy permission for get_environment_info', undefined, 'host', [], workspace));
    expect(requested).not.toHaveBeenCalled();
    expect((await auditRows()).find(row => row.method === 'permission').params.optionId).toBe('no');
    expect(chunks.at(-1)?.type).toBe('complete');
  });

  it('routes native questions to the host session and returns the chosen wire value', async () => {
    const present = vi.fn(async () => ({ outcome: 'accepted' as const, answers: { 'Which color?': 'Green' }, partial_answers: false }));
    GeminiCodingAgentProvider.setAskUserQuestionHandler(present);
    provider.destroy();
    provider = new GeminiCodingAgentProvider(spawnFixture);
    await provider.initialize({ model: 'antigravity-gemini-agent:agy/default' });
    try {
      const chunks = await collect(provider.sendMessage('native question', undefined, 'host', [], workspace));
      expect(present).toHaveBeenCalledWith(expect.objectContaining({
        nimbalystSessionId: 'host', toolCallId: 'question-1',
        questions: [{ question: 'Which color?', options: [{ label: 'Blue' }, { label: 'Green' }], multiSelect: false }],
      }));
      expect((await auditRows()).find(row => row.method === 'elicitation/answer').params).toEqual({ action: 'accept', content: { q1: '2' } });
      expect(chunks.some(chunk => chunk.toolCall)).toBe(false);
      expect(chunks.at(-1)?.type).toBe('complete');
    } finally {
      GeminiCodingAgentProvider.setAskUserQuestionHandler(undefined);
    }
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

  // Gemini runs only on agy: without it a turn asks for the install and
  // starts nothing, whatever model id the session saved.
  it('asks for the Antigravity CLI install when a turn runs without agy', async () => {
    vi.spyOn(GeminiCodingAgentProvider, 'cliPath').mockReturnValue(null);
    await provider.initialize({ model: 'antigravity-gemini-agent:gemini-3-pro' });
    const turn = await collect(provider.sendMessage('hello', undefined, 'host', [], workspace));
    expect(turn).toEqual([{ type: 'error', isAgyInstallRequired: true, error: expect.stringMatching(/Antigravity CLI/) }]);
    expect(launches).toEqual([]);
    expect(await GeminiCodingAgentProvider.getModels()).toEqual([]);
    expect(GeminiCodingAgentProvider.getDefaultModel()).toBe('antigravity-gemini-agent:agy/default');
  });

  it('flags a signed-out agy and names agy login', async () => {
    const turn = await collect(provider.sendMessage('TRIGGER_AUTH_ERROR', undefined, 'host', [], workspace));
    expect(turn.at(-1)).toEqual({
      type: 'error', isAuthError: false, isAgyLoginRequired: true, error: expect.stringContaining('agy login'),
    });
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

  // A session saved or spawned with a desktop language-server id (no agy/)
  // runs on agy at the effort the id names.
  it('runs a saved desktop id on agy at the effort it names', async () => {
    vi.spyOn(ModelRegistry, 'getCachedModels').mockReturnValue([
      { id: 'antigravity-gemini-agent:agy/gemini-4-argon', name: 'Gemini 4 Argon', provider: 'antigravity-gemini-agent' },
    ]);
    await provider.initialize({ model: 'antigravity-gemini-agent:gemini-4-argon-high' });
    const turn = await collect(provider.sendMessage('hello', undefined, 'host', [], workspace));
    expect(turn.at(-1)?.type).toBe('complete');
    const prompt = (await auditRows()).find(r => r.method === 'session/prompt').params;
    expect([prompt.model, prompt.thoughtLevel]).toEqual(['gemini-4-argon', 'high']);
    expect(provider.getProviderSessionData('host')?.providerSessionId).toBeTruthy();
    expect(provider.getAgentCapabilities().slashCommands).toBe(true);
  });

  // The host passes session.messages as projected transcript rows
  // (type/text), not role/content.
  it('carries earlier desktop messages in the transcript-row shape the host sends', async () => {
    const history = [
      { id: 1, sequence: 1, createdAt: new Date(1), type: 'user_message', text: 'scan the floor plan', subagentId: null },
      { id: 2, sequence: 2, createdAt: new Date(2), type: 'assistant_message', text: 'read three files so far', subagentId: null },
      { id: 3, sequence: 3, createdAt: new Date(3), type: 'user_message', text: 'do it', subagentId: null },
    ];
    await collect(provider.sendMessage('do it', undefined, 'host', history as any, workspace));
    const prompt = (await auditRows()).find(r => r.method === 'session/prompt').params.prompt;
    expect(prompt).toContain('scan the floor plan');
    expect(prompt).toContain('read three files so far');
    expect(prompt.match(/do it/g)).toHaveLength(1);
  });

  it('keeps a persisted conversation ID when the CLI cannot load it', async () => {
    provider.setProviderSessionData('host', { providerSessionId: 'unavailable' });
    const turn = await collect(provider.sendMessage('hello', undefined, 'host', [], workspace));
    expect(turn).toEqual([expect.objectContaining({ type: 'error', error: expect.stringContaining('Could not reopen') })]);
    expect(provider.getProviderSessionData('host')?.providerSessionId).toBe('unavailable');
  });

  it('keeps untrusted turns from starting the native agent', async () => {
    BaseAgentProvider.setTrustChecker(() => ({ trusted: false, mode: 'ask' }));
    expect((await collect(provider.sendMessage('hello', undefined, 'host', [], workspace)))[0].error).toMatch(/trust/i);
    expect(launches).toEqual([]);
  });

  // A read-scoped child must not edit even when the workspace bypasses
  // approvals: agy runs in its asking mode and the scope refuses the edit
  // without presenting it.
  it('runs a read-scoped turn on agy and refuses an edit without asking, even under bypass-all', async () => {
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }));
    const requested = vi.fn();
    provider.on('toolPermission:pending', requested);
    const turn = await collect(provider.sendMessage('request permission', { agentToolScope: 'read' }, 'host', [], workspace));
    expect(turn.at(-1)?.type).toBe('complete');
    expect(requested).not.toHaveBeenCalled();
    const rows = await auditRows();
    expect(rows.find(r => r.method === 'permission').params.optionId).toBe('no');
    expect(rows.find(r => r.method === 'session/new').params.systemPromptAppend).toContain('Tool scope: read');
    expect(rows.filter(r => r.method === 'session/set_mode' || (r.method === 'session/set_config_option' && r.params.configId === 'mode'))
      .map(r => r.params.modeId ?? r.params.value)).not.toContain('auto');
  });

  it('runs a coordinator on agy with the orchestration prompt, letting its session tools through and refusing edits', async () => {
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }));
    await provider.initialize({ model: 'antigravity-gemini-agent:agy/gemini-4-argon', agentRole: 'meta-agent' } as any);
    await collect(provider.sendMessage('request proxy permission for create_session', undefined, 'host', [], workspace));
    await collect(provider.sendMessage('request permission', undefined, 'host', [], workspace));
    const rows = await auditRows();
    expect(rows.find(r => r.method === 'session/new').params.systemPromptAppend).toContain('create_session');
    expect(rows.filter(r => r.method === 'permission').map(r => r.params.optionId)).toEqual(['yes', 'no']);
  });

  it('scopes agy tools by what they do, never refusing Nimbalyst MCP calls', () => {
    expect(agyScopeDenies(undefined, 'Bash', 'execute')).toBe(false);
    expect(agyScopeDenies('write', 'Write', 'edit')).toBe(false);
    expect(agyScopeDenies('write', 'Bash', 'execute')).toBe(true);
    expect(agyScopeDenies('read', 'Edit', 'edit')).toBe(true);
    expect(agyScopeDenies('read', 'Read', 'read')).toBe(false);
    expect(agyScopeDenies('coordinator', 'Run mcp_nimbalyst-host_call_tool', 'edit')).toBe(false);
    expect(agyScopeDenies('coordinator', 'Write', 'edit')).toBe(true);
  });

  it('does not prompt when the user cancels as the conversation ID is assigned', async () => {
    provider.on('session:providerSessionReceived', () => provider.abort());
    const turn = await collect(provider.sendMessage('cancel', undefined, 'host', [], workspace));
    expect(turn).toEqual([]);
    expect(await readFile(path.join(workspace, 'audit'), 'utf8')).not.toContain('"session/prompt"');
  });

  it('collapses each effort family into one model with its levels, across tab, space, and ANSI output', () => {
    const models = parseAgyModels('Fetching models\n\x1b[32mgemini-a-high\x1b[0m  Gemini A (High)\ngemini-a-low\tGemini A (Low)\nclaude-a\tClaude');
    expect(models).toEqual([{
      id: 'antigravity-gemini-agent:agy/gemini-a', name: 'Gemini A (Antigravity CLI)', provider: 'antigravity-gemini-agent', effortLevels: ['low', 'high'],
    }]);
  });

  it('lists the live agy catalog as one row per family and keeps ids that carry no effort', () => {
    const output = [
      'gemini-4-neon-high  Gemini 4 Neon (High)', 'gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)',
      'gemini-4-neon-medium  Gemini 4 Neon (Medium)', 'gemini-4-neon-low  Gemini 4 Neon (Low)',
      'gemini-4-carbon-medium  Gemini 4 Carbon (Medium)', 'gemini-4-carbon-high  Gemini 4 Carbon (High)', 'gemini-4-carbon-low  Gemini 4 Carbon (Low)',
      'gemini-4-hydrogen-high  Gemini 4 Hydrogen (High)', 'gemini-4-hydrogen-xhigh  Gemini 4 Hydrogen (XHigh)',
      'gemini-4-hydrogen-medium  Gemini 4 Hydrogen (Medium)', 'gemini-4-hydrogen-low  Gemini 4 Hydrogen (Low)',
      'gemini-pro-orchestrator-neon  Orchestrator (Neon)', 'gemini-pro-orchestrator  Orchestrator (Carbon)', 'gemini-pro-orchestrator-argon  Orchestrator (Argon)',
      'claude-opus-5-5-low  Claude Opus 5.5 (Low)',
      // A single effort-suffixed id is not a family: it stays as listed.
      'gemini-solo-high  Gemini Solo (High)',
    ].join('\n');
    expect(parseAgyModels(output).map(m => [m.id.replace('antigravity-gemini-agent:agy/', ''), m.name, m.effortLevels])).toEqual([
      ['gemini-4-neon', 'Gemini 4 Neon (Antigravity CLI)', ['low', 'medium', 'high', 'xhigh']],
      ['gemini-4-carbon', 'Gemini 4 Carbon (Antigravity CLI)', ['low', 'medium', 'high']],
      ['gemini-4-hydrogen', 'Gemini 4 Hydrogen (Antigravity CLI)', ['low', 'medium', 'high', 'xhigh']],
      ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon) (Antigravity CLI)', undefined],
      ['gemini-pro-orchestrator', 'Orchestrator (Carbon) (Antigravity CLI)', undefined],
      ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon) (Antigravity CLI)', undefined],
      ['gemini-solo-high', 'Gemini Solo (High) (Antigravity CLI)', undefined],
    ]);
  });

  it('reads the effort out of a saved combined agy id and nothing else', () => {
    expect(agyInlineEffortLevel('antigravity-gemini-agent:agy/gemini-4-neon-xhigh')).toBe('xhigh');
    expect(agyInlineEffortLevel('agy/gemini-4-carbon-low')).toBe('low');
    expect(agyInlineEffortLevel('antigravity-gemini-agent:agy/gemini-4-neon')).toBeUndefined();
    expect(agyInlineEffortLevel('antigravity-gemini-agent:agy/gemini-pro-orchestrator-argon')).toBeUndefined();
    expect(agyInlineEffortLevel('antigravity-gemini-agent:gemini-3.7-flash-high')).toBeUndefined();
    expect(agyInlineEffortLevel('openai-codex:gpt-5.4-high')).toBeUndefined();
  });

  it('maps a saved combined agy id to the family id an explicit effort change saves', () => {
    expect(agyEffortFamilyModelId('antigravity-gemini-agent:agy/gemini-4-neon-low')).toBe('antigravity-gemini-agent:agy/gemini-4-neon');
    expect(agyEffortFamilyModelId('antigravity-gemini-agent:agy/gemini-4-neon')).toBeUndefined();
    expect(agyEffortFamilyModelId('antigravity-gemini-agent:agy/gemini-pro-orchestrator-argon')).toBeUndefined();
    expect(agyEffortFamilyModelId('antigravity-gemini-agent:gemini-3.7-flash-high')).toBeUndefined();
  });

  it('sends the separate effort selection to agy and applies a change on the next turn', async () => {
    await provider.initialize({ model: 'antigravity-gemini-agent:agy/gemini-4-argon', effortLevel: 'low' });
    await collect(provider.sendMessage('first', undefined, 'host', [], workspace));
    await provider.initialize({ model: 'antigravity-gemini-agent:agy/gemini-4-argon', effortLevel: 'medium' });
    await collect(provider.sendMessage('second', undefined, 'host', [], workspace));
    const prompts = (await auditRows()).filter(r => r.method === 'session/prompt').map(r => [r.params.model, r.params.thoughtLevel]);
    expect(prompts).toEqual([['gemini-4-argon', 'low'], ['gemini-4-argon', 'medium']]);
  });

  it('applies the effort the host resolved over the suffix of a legacy combined model id', async () => {
    await provider.initialize({ model: 'antigravity-gemini-agent:agy/gemini-4-argon-high', effortLevel: 'low' });
    await collect(provider.sendMessage('legacy', undefined, 'host', [], workspace));
    const prompt = (await auditRows()).find(r => r.method === 'session/prompt').params;
    expect([prompt.model, prompt.thoughtLevel]).toEqual(['gemini-4-argon', 'low']);
  });
});
