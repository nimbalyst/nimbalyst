// @vitest-environment node

import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { CodexACPProtocol, appendBoundedTail } from '../CodexACPProtocol';

function fixturePath(): string {
  return fileURLToPath(new URL('./fixtures/mockCodexAcpAgent.mjs', import.meta.url));
}

function agyFixturePath(): string {
  return fileURLToPath(new URL('./fixtures/mockAgyAcpAgent.mjs', import.meta.url));
}

function auditRows(auditPath: string): Array<{ method: string; params: Record<string, string | null> }> {
  return fs.readFileSync(auditPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('CodexACPProtocol', () => {
  it('streams ACP updates, permission previews, and completion data', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acp-protocol-'));
    const protocol = new CodexACPProtocol('test-key', {
      command: process.execPath,
      args: [fixturePath()],
      onPermissionRequest: async () => ({
        decision: 'allow',
        scope: 'session',
      }),
    });

    try {
      const session = await protocol.createSession({
        workspacePath,
        permissionMode: 'ask',
      });

      const events: any[] = [];
      for await (const event of protocol.sendMessage(session, {
        content: 'Apply the ACP edit',
      })) {
        events.push(event);
      }

      expect(events.some((event) => event.type === 'raw_event' && event.metadata?.rawEvent?.type === 'session/request_permission')).toBe(true);
      expect(events.some((event) => event.type === 'text' && event.content === 'Starting ACP turn')).toBe(true);
      expect(events.some((event) => event.type === 'text' && event.content === 'ACP edit applied')).toBe(true);
      expect(events.some((event) => event.type === 'tool_call' && event.toolCall?.name === 'Write')).toBe(true);

      const completeEvent = events.find((event) => event.type === 'complete');
      expect(completeEvent).toBeDefined();
      expect(completeEvent?.contextFillTokens).toBe(42);
      expect(completeEvent?.contextWindow).toBe(100);

      expect(fs.readFileSync(path.join(workspacePath, 'acp-target.txt'), 'utf-8')).toBe('after from acp\n');
    } finally {
      protocol.destroy();
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15000);

  it('maps denied ACP permission requests to failed tool results', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acp-protocol-deny-'));
    const protocol = new CodexACPProtocol('test-key', {
      command: process.execPath,
      args: [fixturePath()],
      onPermissionRequest: async () => ({
        decision: 'deny',
        scope: 'once',
      }),
    });

    try {
      const session = await protocol.createSession({
        workspacePath,
        permissionMode: 'ask',
      });

      const events: any[] = [];
      for await (const event of protocol.sendMessage(session, {
        content: 'Reject the ACP edit',
      })) {
        events.push(event);
      }

      expect(events.some((event) => event.type === 'tool_call' && event.toolCall?.result?.success === false)).toBe(true);
      expect(fs.existsSync(path.join(workspacePath, 'acp-target.txt'))).toBe(false);
    } finally {
      protocol.destroy();
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15000);

  it('delivers the configured OPENAI_API_KEY and no other key the shell happens to hold', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-acp-env-'));
    const configuredAudit = path.join(workspacePath, 'configured.ndjson');
    const unconfiguredAudit = path.join(workspacePath, 'unconfigured.ndjson');
    const saved = { openai: process.env.OPENAI_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY };
    // The exact CLAUDE.md incident: unrelated keys sitting in the user's shell.
    // They must never authenticate or bill the Codex child.
    process.env.OPENAI_API_KEY = 'sentinel-from-user-shell';
    process.env.ANTHROPIC_API_KEY = 'sentinel-from-user-shell';

    const withKey = new CodexACPProtocol('configured-key', {
      command: process.execPath,
      args: [fixturePath()],
      env: {
        CODEX_ACP_TEST_AUDIT_PATH: configuredAudit,
        CODEX_ACP_TEST_PASSTHROUGH: 'delivered',
        // Scrubbing must be the LAST step, so even a key handed in explicitly
        // is dropped rather than merged back over a sanitized map.
        XAI_API_KEY: 'sentinel-from-extra-env',
      },
    });
    const withoutKey = new CodexACPProtocol('', {
      command: process.execPath,
      args: [fixturePath()],
      env: { CODEX_ACP_TEST_AUDIT_PATH: unconfiguredAudit },
    });

    try {
      await withKey.createSession({ workspacePath });
      await withoutKey.createSession({ workspacePath });

      // Observed inside the child, not in what the protocol assembled: the bug
      // was the spawn site merging process.env back over the sanitized map, and
      // a test on that map passes while the shell key still ships.
      expect(auditRows(configuredAudit).find((row) => row.method === 'process:env')?.params).toEqual({
        // The key the user configured in Nimbalyst settings -- not the shell's.
        OPENAI_API_KEY: 'configured-key',
        ANTHROPIC_API_KEY: null,
        XAI_API_KEY: null,
        CODEX_ACP_TEST_PASSTHROUGH: 'delivered',
      });
      // No configured key means no key at all; the shell's does not stand in.
      expect(auditRows(unconfiguredAudit).find((row) => row.method === 'process:env')?.params)
        .toMatchObject({ OPENAI_API_KEY: null, ANTHROPIC_API_KEY: null });
    } finally {
      withKey.destroy();
      withoutKey.destroy();
      process.env.OPENAI_API_KEY = saved.openai;
      process.env.ANTHROPIC_API_KEY = saved.anthropic;
      if (saved.openai === undefined) delete process.env.OPENAI_API_KEY;
      if (saved.anthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15000);

  it('inlines document attachments as additional text prompt blocks', async () => {
    const protocol = new CodexACPProtocol('test-key', {
      command: process.execPath,
      args: [fixturePath()],
    });
    const attachmentPath = path.join(os.tmpdir(), `codex-acp-doc-${Date.now()}.txt`);
    fs.writeFileSync(attachmentPath, 'prompt attachment body', 'utf-8');

    try {
      const blocks = await (protocol as any).buildPromptBlocks({
        content: 'Review @notes.txt',
        attachments: [
          {
            id: 'doc-1',
            filename: 'notes.txt',
            filepath: attachmentPath,
            mimeType: 'text/plain',
            size: 22,
            type: 'document',
            addedAt: Date.now(),
          },
        ],
      });

      expect(blocks).toEqual([
        { type: 'text', text: 'Review @notes.txt' },
        { type: 'text', text: '<file name="notes.txt">\nprompt attachment body\n</file>' },
      ]);
    } finally {
      fs.rmSync(attachmentPath, { force: true });
      protocol.destroy();
    }
  });

  it('supports generalized platform, custom permission modes, apiKeyEnvVar: null, and model/effort configOptions', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-protocol-'));
    const auditPath = path.join(workspacePath, 'audit.ndjson');
    const protocol = new CodexACPProtocol('should-not-be-injected', {
      platform: 'antigravity-gemini-acp',
      agentLabel: 'Antigravity ACP',
      logPrefix: 'GeminiACPProtocol',
      apiKeyEnvVar: null,
      command: process.execPath,
      args: [agyFixturePath()],
      env: { AGY_ACP_TEST_AUDIT_PATH: auditPath },
      mapPermissionMode: (mode) => (mode === 'bypass-all' ? 'auto' : mode === 'allow-all' ? 'accept-edits' : 'default'),
      applyModel: true,
    });

    try {
      expect(protocol.platform).toBe('antigravity-gemini-acp');

      // Request gemini-4-argon with effort 'xhigh' -- argon only offers low/medium/high,
      // so the protocol must clamp to 'high' without failing on -32602.
      const session = await protocol.createSession({
        workspacePath,
        model: 'gemini-4-argon',
        permissionMode: 'allow-all',
        raw: { effortLevel: 'xhigh' },
      });

      expect(session.platform).toBe('antigravity-gemini-acp');
      expect(session.appliedModel).toBe('gemini-4-argon-high');

      const events: any[] = [];
      for await (const event of protocol.sendMessage(session, { content: 'check lts' })) {
        events.push(event);
      }

      expect(events.some((e) => e.type === 'reasoning' && e.content === 'First I will search ')).toBe(true);
      expect(events.some((e) => e.type === 'tool_call' && e.toolCall?.name === 'WebSearch')).toBe(true);
      const text = events.filter((e) => e.type === 'text').map((e) => e.content).join('');
      expect(text).toBe('Answer from gemini-4-argon (high): Node.js 24 LTS.');

      const complete = events.find((e) => e.type === 'complete');
      expect(complete?.contextFillTokens).toBe(12500);
      expect(complete?.contextWindow).toBe(1048576);
      expect(complete?.usage).toMatchObject({
        input_tokens: 12000,
        output_tokens: 500,
        cache_read_input_tokens: 1000,
      });

      const rows = auditRows(auditPath);
      expect(rows.find((r) => r.method === 'process:env')?.params).toEqual({
        OPENAI_API_KEY: false,
        ANTHROPIC_API_KEY: false,
        GEMINI_API_KEY: false,
      });
      expect(rows.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'mode' && r.params.value === 'accept-edits')).toBe(true);
      expect(rows.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'model' && r.params.value === 'gemini-4-argon')).toBe(true);
    } finally {
      protocol.destroy();
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15000);

  it('applies an explicit effort over the suffix of a legacy combined model id', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-effort-'));
    const auditPath = path.join(workspacePath, 'audit');
    const protocol = new CodexACPProtocol('', {
      platform: 'antigravity-gemini-acp', apiKeyEnvVar: null, command: process.execPath, args: [agyFixturePath()],
      env: { AGY_ACP_TEST_AUDIT_PATH: auditPath }, applyModel: true,
    });
    try {
      const session = await protocol.createSession({ workspacePath, model: 'gemini-4-argon-high', raw: { effortLevel: 'low' } });
      expect(session.appliedModel).toBe('gemini-4-argon-low');
      const legacyOnly = await protocol.createSession({ workspacePath, model: 'gemini-4-argon-medium' });
      expect(legacyOnly.appliedModel).toBe('gemini-4-argon-medium');
    } finally {
      protocol.destroy();
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15000);

  function agyProtocol(auditPath: string, env: Record<string, string> = {}, onAvailableCommands?: (sessionId: string, names: string[]) => void) {
    return new CodexACPProtocol('', {
      platform: 'antigravity-gemini-acp',
      apiKeyEnvVar: null,
      command: process.execPath,
      args: [agyFixturePath()],
      env: { AGY_ACP_TEST_AUDIT_PATH: auditPath, ...env },
      onAvailableCommands: onAvailableCommands
        ? (sessionId, commands) => onAvailableCommands(sessionId, commands.map(c => c.name))
        : undefined,
    });
  }

  it('keeps each session\'s command catalog, including updates sent outside a turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-commands-'));
    const a = path.join(root, 'alpha');
    const b = path.join(root, 'beta');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const announced: Array<[string, string[]]> = [];
    const protocol = agyProtocol(path.join(root, 'audit'), {}, (id, names) => announced.push([id, names]));
    try {
      const first = await protocol.createSession({ workspacePath: a });
      const second = await protocol.createSession({ workspacePath: b });
      // No prompt has been sent: the catalog arrives after session/new returns.
      expect((await protocol.waitForAvailableCommands(first.id, 2000))?.map(c => c.name)).toEqual(['goal', 'compact', 'cwd-alpha']);
      expect((await protocol.waitForAvailableCommands(second.id, 2000))?.map(c => c.name)).toEqual(['goal', 'compact', 'cwd-beta']);
      expect(protocol.getAvailableCommands(first.id)[0]).toMatchObject({ name: 'goal', description: expect.stringContaining('goal') });
      expect(announced.map(([id]) => id).sort()).toEqual([first.id, second.id].sort());
      protocol.cleanupSession(first);
      expect(protocol.getAvailableCommands(first.id)).toEqual([]);
      expect(protocol.getAvailableCommands(second.id).map(c => c.name)).toContain('cwd-beta');
    } finally {
      protocol.destroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it('sends system instructions through the advertised append field so the prompt text stays first', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-append-'));
    const auditPath = path.join(workspacePath, 'audit');
    const protocol = agyProtocol(auditPath);
    try {
      const session = await protocol.createSession({ workspacePath, systemPrompt: 'SYSTEM RULES' });
      for await (const _event of protocol.sendMessage(session, { content: '/goal ship it', systemPrompt: 'SYSTEM RULES' } as never)) { /* drain */ }
      const rows = auditRows(auditPath);
      expect(rows.find(r => r.method === 'session/new')?.params.systemPromptAppend).toBe('SYSTEM RULES');
      const prompt = rows.find(r => r.method === 'session/prompt')!.params as unknown as { blocks: string[]; prompt: string };
      expect(prompt.blocks).toEqual(['text']);
      expect(prompt.prompt).toBe('/goal ship it');
    } finally {
      protocol.destroy();
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15000);

  it('keeps the inline instructions block for an agent that does not advertise the append field', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-noappend-'));
    const auditPath = path.join(workspacePath, 'audit');
    const protocol = agyProtocol(auditPath, { AGY_ACP_TEST_NO_SYSTEM_PROMPT_APPEND: '1' });
    try {
      const session = await protocol.createSession({ workspacePath, systemPrompt: 'SYSTEM RULES' });
      for await (const _event of protocol.sendMessage(session, { content: 'hello', systemPrompt: 'SYSTEM RULES' } as never)) { /* drain */ }
      const rows = auditRows(auditPath);
      expect(rows.find(r => r.method === 'session/new')?.params.systemPromptAppend).toBeNull();
      expect((rows.find(r => r.method === 'session/prompt')!.params as unknown as { blocks: string[] }).blocks).toEqual(['resource', 'text']);
    } finally {
      protocol.destroy();
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15000);
});

describe('appendBoundedTail', () => {
  it('returns the combined buffer when under the limit', () => {
    const result = appendBoundedTail(Buffer.from('abc'), Buffer.from('def'), 16);
    expect(result.toString('utf-8')).toBe('abcdef');
  });

  it('caps the buffer to maxBytes when the combined size exceeds it', () => {
    const result = appendBoundedTail(Buffer.from('abcdef'), Buffer.from('ghij'), 4);
    expect(result.length).toBe(4);
    expect(result.toString('utf-8')).toBe('ghij');
  });

  it('drops only the oldest bytes when exceeding maxBytes', () => {
    const result = appendBoundedTail(Buffer.from('abcdefgh'), Buffer.from('ij'), 6);
    expect(result.toString('utf-8')).toBe('efghij');
  });

  it('takes the tail of a single chunk that is itself larger than maxBytes', () => {
    const result = appendBoundedTail(Buffer.from('xy'), Buffer.from('abcdefghij'), 4);
    expect(result.toString('utf-8')).toBe('ghij');
  });

  it('stays bounded across many appends, simulating long-running stderr', () => {
    const limit = 1024;
    let tail: Buffer = Buffer.alloc(0);
    const line = Buffer.from('codex stderr line that is forty bytes!\n');
    // 100k iterations * 39 bytes ~= 3.9 MB of input, retained must stay <= limit.
    for (let i = 0; i < 100_000; i++) {
      tail = appendBoundedTail(tail, line, limit);
    }
    expect(tail.length).toBeLessThanOrEqual(limit);
    // The retained tail must contain only data from the recent appends.
    expect(tail.toString('utf-8').endsWith('codex stderr line that is forty bytes!\n')).toBe(true);
  });
});
