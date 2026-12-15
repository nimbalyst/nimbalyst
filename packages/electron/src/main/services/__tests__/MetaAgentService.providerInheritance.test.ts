import { beforeEach, describe, expect, it, vi } from 'vitest';


// Mirrors the mock surface of MetaAgentService.workstreamSync.test.ts, with two
// additions needed to exercise the child-spawn path:
//   1. AISessionsRepository.get  - the parent-session lookup the fix relies on.
//   2. A working ModelIdentifier.tryParse / getDefaultModelId (the sibling test
//      stubs ModelIdentifier as {}, which throws once tryParse is reached).
vi.mock('../SettingsService', () => ({
  // Spawn limits at their defaults (#1931, #2102).
  getSettingsService: () => ({
    get(key: string) {
      if (key === 'ai.childReportingMode') return 'automatic';
      if (key === 'agent.maxConcurrentChildSessions') return 4;
      if (key === 'agent.maxLifetimeChildSessions') return 50;
      return undefined;
    },
  }),
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    create: vi.fn(),
    updateMetadata: vi.fn(),
    get: vi.fn(),
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: {},
}));
vi.mock('@nimbalyst/runtime/storage/repositories/SessionFilesRepository', () => ({
  SessionFilesRepository: {},
}));

vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ClaudeCodeProvider: { setMetaAgentServerPort: vi.fn() },
  OpenAICodexProvider: { setMetaAgentServerPort: vi.fn() },
  OpenAICodexACPProvider: { setMetaAgentServerPort: vi.fn() },
  SessionManager: class {
    async initialize() {}
  },
}));

vi.mock('@nimbalyst/runtime/ai/server/types', () => ({
  ModelIdentifier: {
    parse: (id: string) => {
      const i = typeof id === 'string' ? id.indexOf(':') : -1;
      if (i <= 0) {
        throw new Error(`invalid model: ${id}`);
      }
      const provider = id.slice(0, i);
      const model = id.slice(i + 1);
      if (provider === 'claude-code') {
        if (model === 'opus-4-8') return { provider, model: 'opus', combined: 'claude-code:opus' };
        if (model === 'opus-4-8-1m') return { provider, model: 'opus-1m', combined: 'claude-code:opus-1m' };
        if (model === 'unknown') throw new Error(`Unsupported Claude Agent model "${id}"`);
      }
      return { provider, model, combined: `${provider}:${model}` };
    },
    tryParse: (id: string) => {
      const i = typeof id === 'string' ? id.indexOf(':') : -1;
      return i > 0 ? { provider: id.slice(0, i), model: id.slice(i + 1) } : null;
    },
    getDefaultModelId: (provider: string) => `${provider}:default`,
  },
}));

vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ subscribe: vi.fn() }),
}));

// resolveExtensionAgentRef is the "parent is a chat-only extension agent"
// detector the fix keys on. The real impl reads the AgentProviderRegistry
// singleton, which is empty in this hermetic unit test (no extension would be
// registered), so it would return null for 'antigravity-gemini-agent' and the
// redirect would never fire. Mock it to mark only the gemini provider as an
// extension agent; built-ins (claude-code, openai-codex) stay null.
vi.mock('../ai/providerResolution', () => ({
  resolveExtensionAgentRef: (provider: string) =>
    provider === 'antigravity-gemini-agent'
      ? { extensionId: 'antigravity-gemini', contributionId: provider }
      : null,
  isExtensionAgentProvider: (provider: string) => provider === 'antigravity-gemini-agent',
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../SyncManager', () => ({ getSyncProvider: () => ({ pushChange: vi.fn() }) }));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: vi.fn() }));
vi.mock('../../utils/store', () => ({ getDefaultAIModel: () => null }));
vi.mock('../../utils/timestampUtils', () => ({ toMillis: (v: unknown) => v }));
vi.mock('../WorktreeStore', () => ({ createWorktreeStore: vi.fn() }));
vi.mock('../GitWorktreeService', () => ({ GitWorktreeService: class {} }));
// createChildSessionInternal runs a spawn-gate query that selects { in_flight,
// total }, so the worker mock must return a shape with rows (both '0' => under
// both the in-flight cap and the lifetime backstop, spawn proceeds).
vi.mock('../../database/PGLiteDatabaseWorker', () => ({
  database: { query: vi.fn().mockResolvedValue({ rows: [{ in_flight: '0', total: '0' }] }) },
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => null }));
vi.mock('../../file/GitRefWatcher', () => ({ gitRefWatcher: {} }));
vi.mock('./ai/AIService', () => ({ AIService: class {} }));
vi.mock('../../mcp/metaAgentServer', () => ({
  setMetaAgentToolFns: vi.fn(),
}));
vi.mock('../metaAgentNotificationSignature', () => ({ computeNotificationSignature: vi.fn() }));
vi.mock('../metaAgentMessageText', () => ({
  extractMessageText: vi.fn(),
  extractUserPrompts: vi.fn(),
}));
// NIM-828: MetaAgentService statically imports the CLI launcher singleton (to wire
// the meta-agent port); mock it so node-pty/electron-app don't enter the graph.
vi.mock('../ai/claudeCliLauncherSingleton', () => ({
  ClaudeCliLauncherConfig: { setMetaAgentServerPort: vi.fn() },
}));

// The offered-model catalog reads the settings store and asks every enabled
// provider for its models; the loose-name tests supply it directly.
vi.mock('../ai/agentModelCatalog', () => ({ loadAgentModelCatalog: vi.fn() }));

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { database as databaseWorker } from '../../database/PGLiteDatabaseWorker';
import { loadAgentModelCatalog } from '../ai/agentModelCatalog';
import { MetaAgentService } from '../MetaAgentService';

const GEMINI_PARENT = {
  id: 'parent-gemini-session',
  provider: 'antigravity-gemini-agent',
  model: 'antigravity-gemini-agent:gemini-flash-3.5',
};

const CLAUDE_PARENT = {
  id: 'parent-claude-session',
  provider: 'claude-code',
  model: 'claude-code:opus',
};

const CODEX_PARENT = {
  id: 'parent-codex-session',
  provider: 'openai-codex',
  model: 'openai-codex:gpt-5.4',
};


describe('MetaAgentService child-spawn provider inheritance', () => {
  beforeEach(() => {
    vi.mocked(AISessionsRepository.create).mockReset();
    vi.mocked(AISessionsRepository.get).mockReset();
  });

  it('inherits the gemini parent provider+model when the parent is a chat-only extension agent and no provider is given', async () => {
    const service = MetaAgentService.getInstance();
    // The child-spawn path guards on this.aiService being present.
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(GEMINI_PARENT as any);

    // No explicit model/provider - the default delegated-child case. A gemini
    // (antigravity-gemini-agent) meta-agent parent spawns a gemini child by
    // default, the same way a claude-code parent spawns claude-code children and
    // an openai-codex parent spawns openai-codex children. The child inherits the
    // parent provider+model verbatim.
    await (service as any).createChildSessionInternal('parent-gemini-session', '/workspace/path', {});

    expect(AISessionsRepository.create).toHaveBeenCalledTimes(1);

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('antigravity-gemini-agent');
    expect(created.model).toBe('antigravity-gemini-agent:gemini-flash-3.5');
    // The regression guard: the gemini parent must NOT be silently redirected to
    // claude-code anymore.
    expect(created.provider).not.toBe('claude-code');
  });

  it('honors an explicit args.provider so the model can deliberately spawn a gemini child from a claude-code parent', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    // Parent is dev-capable claude-code, but the caller explicitly asks for the
    // chat-only gemini provider. The explicit override must win.
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {
      provider: 'antigravity-gemini-agent',
    });

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('antigravity-gemini-agent');
  });

  it('still inherits a dev-capable built-in parent (claude-code) when no provider is given', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {});

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    // resolveExtensionAgentRef returns null for built-ins, so the redirect does
    // not fire and the child inherits the parent provider+model unchanged.
    expect(created.provider).toBe('claude-code');
    expect(created.model).toBe('claude-code:opus');
  });

  it('still inherits a dev-capable built-in parent (openai-codex) when no provider is given', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CODEX_PARENT as any);

    await (service as any).createChildSessionInternal('parent-codex-session', '/workspace/path', {});

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('openai-codex');
    expect(created.model).toBe('openai-codex:gpt-5.4');
  });

  it('marks a child initial prompt as agent-authored by the spawning session', async () => {
    const service = MetaAgentService.getInstance();
    const queuePromptForSession = vi.fn().mockResolvedValue({ id: 'queued-1' });
    const triggerQueuedPromptProcessingForSession = vi.fn().mockResolvedValue(true);
    (service as any).aiService = {
      queuePromptForSession,
      triggerQueuedPromptProcessingForSession,
    };
    const originalShouldBypass = (service as any).shouldBypassChildAgentExecutionForTests;
    (service as any).shouldBypassChildAgentExecutionForTests = () => false;
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    try {
      await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {
        prompt: 'Implement the delegated slice',
      });
    } finally {
      (service as any).shouldBypassChildAgentExecutionForTests = originalShouldBypass;
    }

    expect(queuePromptForSession).toHaveBeenCalledWith(
      expect.any(String),
      'Implement the delegated slice',
      undefined,
      {
        promptProvenance: {
          actor: 'agent',
          origin: 'session-orchestration',
          originSessionId: 'parent-claude-session',
        },
      },
    );
  });

  it('still lets an explicit model arg win over the inherited parent', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(GEMINI_PARENT as any);

    await (service as any).createChildSessionInternal('parent-gemini-session', '/workspace/path', {
      model: 'openai-codex:gpt-5.4',
    });

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('openai-codex');
    expect(created.model).toBe('openai-codex:gpt-5.4');
  });

  it('lets a claude-code parent launch an explicit openai-codex child without tripping the claude-code guard', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    // The "Implement in Codex" action: a claude-code originating session
    // launches a child with an explicit "openai-codex:gpt-5.5" model. The
    // model's own prefix must win over the parent's claude-code provider.
    await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {
      model: 'openai-codex:gpt-5.5',
    });

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('openai-codex');
    expect(created.model).toBe('openai-codex:gpt-5.5');
  });

  it('normalizes explicit claude-code opus-4-8 aliases before persisting the child session', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(GEMINI_PARENT as any);

    await (service as any).createChildSessionInternal('parent-gemini-session', '/workspace/path', {
      model: 'claude-code:opus-4-8-1m',
    });

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('claude-code');
    expect(created.model).toBe('claude-code:opus-1m');
  });

  it('rejects unsupported explicit claude-code variants instead of silently falling back', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(GEMINI_PARENT as any);

    await expect(
      (service as any).createChildSessionInternal('parent-gemini-session', '/workspace/path', {
        model: 'claude-code:unknown',
      })
    ).rejects.toThrow('Unsupported Claude Agent model');
  });

  it('falls back to the hardcoded default for a genuine orphan call (no parent session found)', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(null as any);

    await (service as any).createChildSessionInternal('orphan-session', '/workspace/path', {});

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    // With no parent and getDefaultAIModel() null, the child falls back to the
    // claude-code provider's default (stored as normalizedModel via
    // ModelIdentifier.getDefaultModelId('claude-code')). The invariant that
    // matters: an orphan call still resolves to claude-code, unchanged by the fix.
    expect(created.provider).toBe('claude-code');
    expect(created.model).toMatch(/^claude-code:/);
  });

  it('inherits the gemini MODEL via args.model from a gemini parent (spawn_session inheritModel path)', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(GEMINI_PARENT as any);

    // spawn_session with inheritModel passes the parent's gemini model verbatim as
    // args.model. The child keeps that model and tryParse recovers the gemini
    // provider, so the child stays gemini - the desired same-provider inheritance.
    await (service as any).createChildSessionInternal('parent-gemini-session', '/workspace/path', {
      model: 'antigravity-gemini-agent:gemini-flash-3.5',
    });

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('antigravity-gemini-agent');
    expect(created.model).toBe('antigravity-gemini-agent:gemini-flash-3.5');
    expect(created.provider).not.toBe('claude-code');
  });

  it('honors an explicit gemini provider on a gemini parent (explicit-copy path is no longer forced to claude-code)', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(GEMINI_PARENT as any);

    // A gemini parent that copies its own provider into args.provider must be
    // honored as gemini - the same-provider default. The old post-resolution force
    // wrongly rewrote this to claude-code; that override is reverted.
    await (service as any).createChildSessionInternal('parent-gemini-session', '/workspace/path', {
      provider: 'antigravity-gemini-agent',
    });

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('antigravity-gemini-agent');
    expect(created.provider).not.toBe('claude-code');
  });
});

describe('MetaAgentService loose model names', () => {
  const offered = (id: string, name: string) => {
    const provider = id.slice(0, id.indexOf(':'));
    return { id, name, provider, providerName: provider };
  };
  const NEON = offered('antigravity-gemini-agent:agy/gemini-4-neon', 'Gemini 4 Neon (Antigravity CLI)');
  const OPUS = offered('claude-code:opus', 'Claude Agent · Opus');

  beforeEach(() => {
    vi.mocked(AISessionsRepository.create).mockReset();
    vi.mocked(AISessionsRepository.get).mockReset();
    vi.mocked(loadAgentModelCatalog).mockReset();
  });

  it('runs the child on the one offered model a loose name matches and reports the id it chose', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    vi.mocked(loadAgentModelCatalog).mockResolvedValue([NEON, OPUS]);

    const result = JSON.parse(
      await (service as any).createChildSession('parent-claude-session', '/workspace/path', { model: 'neon' }),
    );

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('antigravity-gemini-agent');
    expect(created.model).toBe(NEON.id);
    expect(result.modelResolution).toEqual({ requested: 'neon', resolved: NEON.id });
  });

  it('names the candidates instead of choosing when a loose name matches several offered models', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    const NEON_HIGH = offered('antigravity-gemini-agent:gemini-4-neon-high', 'Gemini 4 Neon (High)');
    vi.mocked(loadAgentModelCatalog).mockResolvedValue([NEON, NEON_HIGH, OPUS]);

    const attempt = (service as any).createChildSession('parent-claude-session', '/workspace/path', { model: 'neon' });

    await expect(attempt).rejects.toThrow(NEON.id);
    await expect(attempt).rejects.toThrow(NEON_HIGH.id);
    expect(AISessionsRepository.create).not.toHaveBeenCalled();
  });

  it('uses a valid identifier as given without consulting the offered models', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    // Not in any catalog (a hidden or pinned model): still accepted, as before.
    const result = JSON.parse(
      await (service as any).createChildSession('parent-claude-session', '/workspace/path', {
        model: 'openai-codex:gpt-hidden',
      }),
    );

    expect(loadAgentModelCatalog).not.toHaveBeenCalled();
    expect(result.model).toBe('openai-codex:gpt-hidden');
    expect(result.modelResolution).toBeUndefined();
  });

  // A bare Gemini id is a retired desktop id. It must run on agy, at the
  // effort the id names.
  it('maps a bare Gemini id onto its agy model and effort when agy is offered', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    vi.mocked(loadAgentModelCatalog).mockResolvedValue([NEON, OPUS]);

    const result = JSON.parse(
      await (service as any).createChildSession('parent-claude-session', '/workspace/path', {
        model: 'antigravity-gemini-agent:gemini-4-neon-high',
      }),
    );

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('antigravity-gemini-agent');
    expect(created.model).toBe(NEON.id);
    expect(created.metadata?.effortLevel).toBe('high');
    expect(result.modelResolution).toEqual({
      requested: 'antigravity-gemini-agent:gemini-4-neon-high',
      resolved: NEON.id,
    });
  });

  it('rejects a bare Gemini id with no agy equivalent', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    vi.mocked(loadAgentModelCatalog).mockResolvedValue([NEON, OPUS]);

    const attempt = (service as any).createChildSession('parent-claude-session', '/workspace/path', {
      model: 'antigravity-gemini-agent:gemini-3-flash-agent',
    });

    await expect(attempt).rejects.toThrow(NEON.id);
    expect(AISessionsRepository.create).not.toHaveBeenCalled();
  });

  it('says to install the Antigravity CLI for a bare Gemini id when no agy model is offered', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    vi.mocked(loadAgentModelCatalog).mockResolvedValue([OPUS]);

    const attempt = (service as any).createChildSession('parent-claude-session', '/workspace/path', {
      model: 'antigravity-gemini-agent:gemini-4-neon-high',
    });

    await expect(attempt).rejects.toThrow(/Install the Antigravity CLI/);
    expect(AISessionsRepository.create).not.toHaveBeenCalled();
  });

  it('keeps accepting a raw model id from a non-Claude caller that no offered model matches', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CODEX_PARENT as any);
    vi.mocked(loadAgentModelCatalog).mockResolvedValue([NEON, OPUS]);

    const result = JSON.parse(
      await (service as any).createChildSession('parent-codex-session', '/workspace/path', { model: 'gpt-raw' }),
    );

    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('openai-codex');
    expect(created.model).toBe('gpt-raw');
    expect(result.modelResolution.note).toContain('ai_list_models');
  });
});

describe('MetaAgentService child-spawn effort level', () => {
  beforeEach(() => {
    vi.mocked(AISessionsRepository.create).mockReset();
    vi.mocked(AISessionsRepository.get).mockReset();
    vi.mocked(AISessionsRepository.updateMetadata).mockReset();
    vi.mocked(databaseWorker.query).mockResolvedValue({ rows: [{ in_flight: '0', total: '0' }] } as any);
  });

  // Effort is written with the row (create) so the first turn can never read it
  // missing; count follow-up writes too so a regression to either shows up.
  const effortWrites = () =>
    [
      ...vi.mocked(AISessionsRepository.create).mock.calls.map((call) => (call[0] as any)?.metadata?.effortLevel),
      ...vi.mocked(AISessionsRepository.updateMetadata).mock.calls.map((call) => (call[1] as any)?.metadata?.effortLevel),
    ].filter((level) => level !== undefined);

  it('persists a requested effort level so the child runs at it instead of the app default', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    // The motivating case: spawn astra at medium. Every turn reads effort back
    // out of session metadata, so the metadata write IS the feature.
    await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {
      model: 'openai-codex:gpt-6-astra',
      effortLevel: 'medium',
    });

    expect(effortWrites()).toEqual(['medium']);
  });

  it('clamps a requested level down to the model ceiling rather than storing one the transport would lower', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    // ultra is Codex-only; a claude-code child tops out at max. Storing the raw
    // 'ultra' would leave the child's effort selector showing a level the
    // provider never runs at.
    await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {
      model: 'claude-code:opus',
      effortLevel: 'ultra',
    });

    expect(effortWrites()).toEqual(['max']);
  });

  it('writes no effort level when none is requested, leaving the child on the app default', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    // Omitted means app default, NOT inherited from the caller — so nothing may
    // be written, or resolveEffortLevel would stop consulting the default.
    await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {});

    expect(effortWrites()).toEqual([]);
  });

  it('rejects an unrecognized effort level before creating the session instead of silently using the default', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);

    await expect(
      (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {
        effortLevel: 'mid',
      })
    ).rejects.toThrow(/Invalid effortLevel "mid"/);

    expect(AISessionsRepository.create).not.toHaveBeenCalled();
  });
});

describe('MetaAgentService spawn gates', () => {
  beforeEach(() => {
    vi.mocked(AISessionsRepository.create).mockReset();
    vi.mocked(AISessionsRepository.get).mockReset();
    // Reset the shared worker-query mock back to the under-cap default so other
    // tests in this file are unaffected by the over-cap overrides below.
    vi.mocked(databaseWorker.query).mockResolvedValue({ rows: [{ in_flight: '0', total: '0' }] } as any);
  });

  it('throws when the in-flight parallel cap is reached (controllable max-parallel limit)', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    // 4 children currently running/waiting (>= MAX_IN_FLIGHT). total is well
    // under the lifetime backstop, proving this gate fires on parallelism alone.
    vi.mocked(databaseWorker.query).mockResolvedValue({ rows: [{ in_flight: '4', total: '4' }] } as any);

    await expect(
      (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {})
    ).rejects.toThrow(/Too many child sessions running/);

    expect(AISessionsRepository.create).not.toHaveBeenCalled();
  });

  it('allows spawning past a low total when nothing is in flight (no lifetime cap on settled children)', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    // 10 children spawned over this parent's life, but all settled (0 in flight)
    // and under the lifetime backstop. The old behavior wrongly blocked this.
    vi.mocked(databaseWorker.query).mockResolvedValue({ rows: [{ in_flight: '0', total: '10' }] } as any);

    await (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {});

    expect(AISessionsRepository.create).toHaveBeenCalledTimes(1);
  });

  it('throws past the lifetime backstop (runaway protection on total children ever spawned)', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(CLAUDE_PARENT as any);
    // 50 total children (>= LIFETIME_BACKSTOP), 0 in flight. The backstop still
    // bounds a sequential re-spawn loop where the in-flight count stays ~0.
    vi.mocked(databaseWorker.query).mockResolvedValue({ rows: [{ in_flight: '0', total: '50' }] } as any);

    await expect(
      (service as any).createChildSessionInternal('parent-claude-session', '/workspace/path', {})
    ).rejects.toThrow(/lifetime spawn backstop reached/);

    expect(AISessionsRepository.create).not.toHaveBeenCalled();
  });

  it('never pairs an explicit claude-code provider with the inherited gemini model (consistency guard)', async () => {
    const service = MetaAgentService.getInstance();
    (service as any).aiService = { queuePromptForSession: vi.fn() };
    vi.mocked(AISessionsRepository.get).mockResolvedValue(GEMINI_PARENT as any);
    // A Gemini meta-agent explicitly picks claude-code but passes NO model.
    // The child must NOT be persisted as claude-code + the inherited gemini
    // model (which routes to Claude Code, is rejected, and dies with no output).
    await (service as any).createChildSessionInternal('parent-gemini-session', '/workspace/path', { provider: 'claude-code' });
    const created = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(created.provider).toBe('claude-code');
    expect(String(created.model)).not.toContain('antigravity-gemini-agent');
    expect(String(created.model).startsWith('claude-code:')).toBe(true);
  });
});
