import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';
import { ProviderFactory } from '../../ProviderFactory';
import { configureMcpServers } from '../../services/mcpServerConfig';
import { ClaudeCodeDeps } from '../claudeCode/dependencyInjection';

/**
 * NIM-1988 — claude-code names sessions in-band via update_session_meta after
 * the SDK's paid generateSessionTitle side-request was removed. A fresh session
 * must be told to name itself; a session already named out-of-band (e.g. a
 * spawn_session child titled by its parent, hasBeenNamed=true) must be told NOT
 * to, so it doesn't clobber that title.
 */
describe('ClaudeCodeProvider in-band session naming (NIM-1988)', () => {
  beforeAll(() => {
    // hasSessionNaming is gated on the internal MCP server being up; simulate it
    // so the naming section is included in the built prompt.
    configureMcpServers({ mcpServerPort: 12345 });
  });

  afterAll(() => {
    configureMcpServers({ mcpServerPort: null });
  });

  function buildPrompt(sessionId: string, hasBeenNamed: boolean | undefined): string {
    const provider = ProviderFactory.createProvider('claude-code', sessionId) as unknown as {
      buildSystemPrompt(documentContext?: { hasBeenNamed?: boolean }): string;
    };
    try {
      return provider.buildSystemPrompt({ hasBeenNamed });
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  }

  it('tells an unnamed session to name itself in-band', () => {
    const prompt = buildPrompt('naming-unnamed', false);
    expect(prompt).toContain('### Name guidelines');
    expect(prompt).toContain('CRITICAL: You MUST call this tool');
    expect(prompt).not.toContain('do NOT set `name`');
  });

  it('defaults to in-band naming when hasBeenNamed is absent', () => {
    const prompt = buildPrompt('naming-absent', undefined);
    expect(prompt).toContain('CRITICAL: You MUST call this tool');
    expect(prompt).not.toContain('do NOT set `name`');
  });

  it('suppresses self-naming for a session already named out-of-band', () => {
    const prompt = buildPrompt('naming-preset', true);
    expect(prompt).toContain('do NOT set `name`');
    expect(prompt).not.toContain('### Name guidelines');
  });

  // Cache safety: the appended system prompt is re-sent every turn, so the
  // naming section must be byte-stable for the life of the session. If the
  // agent names itself in-band on turn 1 (hasBeenNamed flips false->true), the
  // decision must NOT flip on turn 2 or the whole prompt cache is invalidated.
  it('keeps the naming instruction stable after the session gets named mid-session', () => {
    const sessionId = 'naming-stable';
    const provider = ProviderFactory.createProvider('claude-code', sessionId) as unknown as {
      buildSystemPrompt(documentContext?: { hasBeenNamed?: boolean }): string;
    };
    try {
      const turn1 = provider.buildSystemPrompt({ hasBeenNamed: false });
      // Simulate the agent having named the session in-band during turn 1.
      const turn2 = provider.buildSystemPrompt({ hasBeenNamed: true });

      expect(turn1).toContain('CRITICAL: You MUST call this tool');
      // The appended system prompt is re-sent every turn and sits at the front
      // of the prompt-cache prefix. Byte-for-byte equality across turns is the
      // real cache invariant — any drift (naming flip, timestamps, ordering)
      // would force a system_changed miss on turn 2.
      expect(turn2).toBe(turn1);
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  });

  // The phase fallback reads the raw store row, where SQLite returns the
  // has_been_named column as 0/1. A named session must skip the fallback on
  // both backends.
  it('skips the default phase for a named session when the row flag is SQLite 1', async () => {
    const updateMetadata = vi.spyOn(AISessionsRepository, 'updateMetadata').mockResolvedValue(undefined as never);
    try {
      for (const [sessionId, hasBeenNamed] of [['phase-named', 1], ['phase-unnamed', 0]] as const) {
        vi.spyOn(AISessionsRepository, 'get').mockResolvedValueOnce({ id: sessionId, hasBeenNamed, metadata: {} } as never);
        const provider = ProviderFactory.createProvider('claude-code', sessionId) as unknown as {
          maybeApplyDefaultSessionPhase(id: string): Promise<void>;
        };
        try {
          await provider.maybeApplyDefaultSessionPhase(sessionId);
        } finally {
          ProviderFactory.destroyProvider(sessionId, 'claude-code');
        }
      }
      expect(updateMetadata.mock.calls).toEqual([['phase-unnamed', { metadata: { phase: 'planning' } }]]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

/**
 * #1177 — the git snapshot is the other mutable thing near the head of the
 * prompt. The CLI regenerated it from the live working tree on every resumed
 * turn, which invalidated the entire message prefix behind it (62.8% full
 * rewrite on resume turns vs 0.4% in-process). Nimbalyst now injects its own
 * snapshot, so it has to obey the same freeze invariant the naming decision
 * does: resolved once per session, then never re-read.
 */
describe('ClaudeCodeProvider frozen git context (#1177)', () => {
  beforeAll(() => {
    configureMcpServers({ mcpServerPort: 12345 });
  });

  afterAll(() => {
    configureMcpServers({ mcpServerPort: null });
  });

  afterEach(() => {
    ClaudeCodeDeps.gitContextLoader = null;
    AISessionsRepository.clearStore();
  });

  type GitProvider = {
    buildSystemPrompt(documentContext?: { hasBeenNamed?: boolean }): string;
    ensureGitContext(workspacePath?: string, sessionId?: string, documentContext?: { hasBeenNamed?: boolean }): Promise<void>;
  };

  function createProvider(sessionId: string): GitProvider {
    return ProviderFactory.createProvider('claude-code', sessionId) as unknown as GitProvider;
  }

  it('renders the resolved snapshot once and keeps it byte-identical when the tree moves', async () => {
    const sessionId = 'git-context-frozen';
    let call = 0;
    ClaudeCodeDeps.gitContextLoader = async () => `Current branch: branch-${++call}`;
    const provider = createProvider(sessionId);
    try {
      await provider.ensureGitContext('/tmp/workspace');
      const turn1 = provider.buildSystemPrompt({ hasBeenNamed: false });
      // Turn 2: the agent has edited files and switched branch, so a fresh
      // resolve would return different text. The frozen value must win.
      await provider.ensureGitContext('/tmp/workspace');
      const turn2 = provider.buildSystemPrompt({ hasBeenNamed: true });

      expect(turn1).toContain('Current branch: branch-1');
      expect(call).toBe(1);
      expect(turn2).toBe(turn1);
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  });

  it('freezes to no git context when the first resolve fails, and does not acquire one later', async () => {
    const sessionId = 'git-context-failed';
    let call = 0;
    ClaudeCodeDeps.gitContextLoader = async () => {
      if (++call === 1) throw new Error('git status timed out');
      return 'Current branch: main';
    };
    const provider = createProvider(sessionId);
    try {
      await provider.ensureGitContext('/tmp/workspace');
      const turn1 = provider.buildSystemPrompt({ hasBeenNamed: false });
      await provider.ensureGitContext('/tmp/workspace');
      const turn2 = provider.buildSystemPrompt({ hasBeenNamed: true });

      expect(turn1).not.toContain('Current branch');
      expect(turn2).toBe(turn1);
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  });

  function useStore(metadata: Record<string, unknown> = {}) {
    const store = {
      get: vi.fn(async () => ({ metadata: { ...metadata } })),
      updateMetadata: vi.fn(async (_id: string, update: { metadata: object }) => { Object.assign(metadata, update.metadata); }),
    };
    AISessionsRepository.setStore(store as never);
    return store;
  }

  /** The prompt one turn sends, optionally from a provider made after a restart. */
  async function turnPrompt(sessionId: string, hasBeenNamed: boolean, provider = createProvider(sessionId)): Promise<string> {
    await provider.ensureGitContext('/tmp/workspace', sessionId, { hasBeenNamed });
    return provider.buildSystemPrompt({ hasBeenNamed });
  }

  // #2343: an app restart gives a resumed session a new provider. By then the
  // agent has committed and named the session, so both live values have moved.
  it.each([
    ['a snapshot', 'Current branch: first'],
    ['no git context', null],
  ])('a new provider for the same session reuses the first turn: %s', async (_label, first) => {
    const sessionId = 'git-context-restart';
    useStore();
    const loader = vi.fn().mockResolvedValueOnce(first).mockResolvedValue('Current branch: moved');
    ClaudeCodeDeps.gitContextLoader = loader;
    try {
      const beforeRestart = await turnPrompt(sessionId, false);
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
      const afterRestart = await turnPrompt(sessionId, true);

      expect(beforeRestart).toContain('CRITICAL: You MUST call this tool');
      expect(afterRestart).toBe(beforeRestart);
      expect(loader).toHaveBeenCalledTimes(1);
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  });

  it('does not replace the saved values when they cannot be read, and uses them on the retry', async () => {
    const sessionId = 'git-context-read-failure';
    const store = useStore({ claudePromptContext: { gitContext: 'Current branch: saved', namedOutOfBand: false } });
    store.get.mockRejectedValueOnce(new Error('database busy'));
    ClaudeCodeDeps.gitContextLoader = async () => 'Current branch: moved';
    const provider = createProvider(sessionId);
    try {
      await expect(turnPrompt(sessionId, true, provider)).rejects.toThrow('Retry your message');
      expect(await turnPrompt(sessionId, true, provider)).toContain('Current branch: saved');
      expect(store.updateMetadata).not.toHaveBeenCalled();
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  });

  it('still sends the turn when the values cannot be saved', async () => {
    const sessionId = 'git-context-write-failure';
    useStore().updateMetadata.mockRejectedValueOnce(new Error('database busy'));
    ClaudeCodeDeps.gitContextLoader = async () => 'Current branch: main';
    try {
      expect(await turnPrompt(sessionId, false)).toContain('Current branch: main');
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  });

  it('makes an overlapping second turn wait for the snapshot instead of sending none', async () => {
    const sessionId = 'git-context-overlap';
    useStore();
    let release!: (context: string) => void;
    ClaudeCodeDeps.gitContextLoader = () => new Promise((resolve) => { release = resolve; });
    const provider = createProvider(sessionId);
    try {
      const turns = Promise.all([turnPrompt(sessionId, false, provider), turnPrompt(sessionId, false, provider)]);
      await vi.waitFor(() => expect(release).toBeDefined());
      release('Current branch: main');
      const [turn1, turn2] = await turns;
      expect(turn2).toContain('Current branch: main');
      expect(turn2).toBe(turn1);
    } finally {
      ProviderFactory.destroyProvider(sessionId, 'claude-code');
    }
  });
});
