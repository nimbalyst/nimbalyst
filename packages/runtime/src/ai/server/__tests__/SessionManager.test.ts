import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SessionManager } from '../SessionManager';
import type {
  SessionStore,
  CreateSessionPayload,
  SessionMeta,
  UpdateSessionMetadataPayload,
} from '../../adapters/sessionStore';
import { shouldBlockStartedSessionProviderSwitch, type SessionData, type TranscriptViewMessage } from '../types';

class InMemorySessionStore implements SessionStore {
  private sessions = new Map<string, SessionData>();

  async ensureReady(): Promise<void> {}

  async create(payload: CreateSessionPayload): Promise<void> {
    const now = Date.now();
    this.sessions.set(payload.id, {
      id: payload.id,
      provider: payload.provider,
      model: payload.model,
      title: payload.title,
      draftInput: undefined,
      messages: [],
      createdAt: now,
      updatedAt: now,
      metadata: {
        workspaceId: payload.workspaceId,
        filePath: payload.filePath,
        documentContext: payload.documentContext,
        providerConfig: payload.providerConfig,
        providerSessionId: payload.providerSessionId,
      },
    });
  }

  async appendMessage(sessionId: string, message: TranscriptViewMessage): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found');
    session.messages.push(message);
    session.updatedAt = Date.now();
  }

  async replaceMessages(sessionId: string, messages: TranscriptViewMessage[]): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found');
    session.messages = [...messages];
    session.updatedAt = Date.now();
  }

  async updateMetadata(sessionId: string, metadata: UpdateSessionMetadataPayload): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Session not found');
    session.metadata = {
      ...(session.metadata ?? {}),
      ...metadata,
    } as SessionData['metadata'];
    if (metadata.draftInput !== undefined) {
      session.draftInput = metadata.draftInput;
    }
    session.updatedAt = Date.now();
  }

  async get(sessionId: string): Promise<SessionData | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  private toMeta(session: SessionData): SessionMeta {
    return {
      id: session.id,
      provider: session.provider,
      model: session.model,
      title: session.title || 'Untitled Session',
      sessionType: session.sessionType || 'session',
      workspaceId: (session.metadata as any)?.workspaceId || '',
      worktreeId: session.worktreeId || null,
      parentSessionId: session.parentSessionId || null,
      childCount: 0,
      uncommittedCount: 0,
      createdAt: session.createdAt || 0,
      updatedAt: session.updatedAt || 0,
      messageCount: session.messages.length,
      isArchived: session.isArchived || false,
      isPinned: session.isPinned || false,
    };
  }

  async list(workspaceId: string): Promise<SessionMeta[]> {
    return [...this.sessions.values()]
      .filter(session => (session.metadata as any)?.workspaceId === workspaceId)
      .map(session => this.toMeta(session))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async search(workspaceId: string, query: string): Promise<SessionMeta[]> {
    // Simple in-memory search for testing
    if (!query || query.trim().length === 0) {
      return this.list(workspaceId);
    }

    const lowerQuery = query.toLowerCase();
    return [...this.sessions.values()]
      .filter(session => {
        if ((session.metadata as any)?.workspaceId !== workspaceId) {
          return false;
        }
        // Search in title
        if (session.title?.toLowerCase().includes(lowerQuery)) {
          return true;
        }
        // Search in messages
        return session.messages.some(msg => {
          const content = msg.text ?? '';
          return content.toLowerCase().includes(lowerQuery);
        });
      })
      .map(session => this.toMeta(session))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async delete(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }
}

describe('SessionManager (runtime server)', () => {
  let store: InMemorySessionStore;
  let manager: SessionManager;

  beforeEach(async () => {
    store = new InMemorySessionStore();
    manager = new SessionManager(store);
    await manager.initialize();
  });

  it('persists inherited worktree, parent and manager together when creating a phone child', async () => {
    const insert = vi.spyOn(store, 'create');
    const session = await manager.createSession('claude-code', undefined, 'ws', undefined, 'claude-code:opus', 'session', 'agent', 'wt', '/ws/wt', 'ws', 'standard', 'parent', undefined, 'parent');
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ parentSessionId: 'parent', createdBySessionId: 'parent', worktreeId: 'wt', workspaceId: 'ws' }));
    expect(session).toMatchObject({ parentSessionId: 'parent', createdBySessionId: 'parent', worktreeId: 'wt' });
  });

  it('returns persisted tool messages when listing sessions', async () => {
    const session = await manager.createSession('claude-code', { content: 'text' }, 'ws');

    await manager.addMessage({ role: 'user', content: 'hello', timestamp: Date.now() }, session.id);
    await manager.addMessage({
      role: 'tool',
      content: '',
      timestamp: Date.now(),
      toolCall: {
        name: 'applyDiff',
        arguments: { replacements: [{ oldText: 'a', newText: 'b' }] },
        result: { success: true },
      },
    }, session.id);

    const sessions = await manager.getSessions('ws');
    expect(sessions).toHaveLength(1);
    expect(Array.isArray(sessions[0].messages)).toBe(true);
  });

  it('carries a caller-assigned name through loadSession, including the SQLite 0/1 flag', async () => {
    // The streaming handler decides the provisional title and the agent's
    // naming prompt from the loaded session, so a dropped flag re-titles a
    // session that was named at creation (spawn_session, extension-owned).
    // The transcript store is not under test; the row mapping is.
    vi.spyOn(manager as unknown as { loadCanonicalTranscript: () => Promise<unknown[]> }, 'loadCanonicalTranscript')
      .mockResolvedValue([]);
    const named = await manager.createSession('openai-codex', { content: 'text' }, 'ws');
    (await store.get(named.id))!.hasBeenNamed = 1 as unknown as boolean;
    expect((await manager.loadSession(named.id, 'ws'))?.hasBeenNamed).toBe(true);

    const unnamed = await manager.createSession('openai-codex', { content: 'text' }, 'ws');
    (await store.get(unnamed.id))!.hasBeenNamed = 0 as unknown as boolean;
    expect((await manager.loadSession(unnamed.id, 'ws'))?.hasBeenNamed).toBe(false);
  });

  it('stores the provider session forked at click on a fork from a message and never forks the parent at send (#2117)', async () => {
    vi.spyOn(manager as unknown as { loadCanonicalTranscript: () => Promise<unknown[]> }, 'loadCanonicalTranscript')
      .mockResolvedValue([]);
    const parent = await manager.createSession('claude-code', { content: 'text' }, 'ws');
    await manager.updateProviderSessionData(parent.id, 'sdk-parent');
    const insert = vi.spyOn(store, 'create');

    const fork = await manager.branchSession(parent.id, 41, 'ws', { providerSessionId: 'sdk-forked-at-click' });
    expect(insert).toHaveBeenLastCalledWith(expect.objectContaining({
      branchedFromSessionId: parent.id, branchPointMessageId: 41, providerSessionId: 'sdk-forked-at-click',
    }));
    expect(fork).toMatchObject({ providerSessionId: 'sdk-forked-at-click', branchedFromProviderSessionId: undefined });

    // Branch conversation keeps today's behaviour: no point, fork the parent at the first send.
    const branch = await manager.branchSession(parent.id, undefined, 'ws', { providerSessionId: 'ignored' });
    expect(insert.mock.calls.at(-1)?.[0]).not.toHaveProperty('providerSessionId');
    expect(branch).toMatchObject({ branchedFromProviderSessionId: 'sdk-parent' });
    expect(branch.providerSessionId).toBeUndefined();
  });

  it('blocks switching a started Claude Agent session to OpenAI Codex', async () => {
    const session = await manager.createSession('claude-code', { content: 'text' }, 'ws');
    await manager.addMessage({ role: 'user', content: 'hello', timestamp: Date.now() }, session.id);

    await expect(
      manager.updateSessionProviderAndModel(session.id, 'openai-codex', 'openai-codex:openai-codex-cli')
    ).rejects.toThrow('Start a new session instead');
  });

  it('blocks switching a started Claude Agent session via model-only update', async () => {
    const session = await manager.createSession('claude-code', { content: 'text' }, 'ws');
    await manager.addMessage({ role: 'user', content: 'hello', timestamp: Date.now() }, session.id);

    await expect(
      manager.updateSessionModel(session.id, 'openai-codex:openai-codex-cli')
    ).rejects.toThrow('Start a new session instead');
  });

  it('allows switching models within the same provider after a session has started', async () => {
    const session = await manager.createSession('claude-code', { content: 'text' }, 'ws');
    await manager.addMessage({ role: 'user', content: 'hello', timestamp: Date.now() }, session.id);

    await expect(
      manager.updateSessionProviderAndModel(session.id, 'claude-code', 'claude-code:opus')
    ).resolves.toBeUndefined();
  });

  it('only blocks started provider switches when an agent provider is involved', () => {
    expect(shouldBlockStartedSessionProviderSwitch('claude-code', 'openai-codex', true)).toBe(true);
    expect(shouldBlockStartedSessionProviderSwitch('openai-codex', 'claude-code', true)).toBe(true);
    expect(shouldBlockStartedSessionProviderSwitch('claude-code', 'claude', true)).toBe(true);
    expect(shouldBlockStartedSessionProviderSwitch('claude', 'openai', true)).toBe(false);
    expect(shouldBlockStartedSessionProviderSwitch('claude-code', 'openai-codex', false)).toBe(false);
  });

});

// NIM-2308 / GH #1098: when a provider reports its session expired, the dead
// provider session id must actually leave the database. The real store guards
// every column with `!== undefined`, so a clear expressed as `undefined` is
// dropped on the floor -- and the next prompt resumes the dead id again,
// looping the "conversation session has expired" error forever.
describe('SessionManager.updateProviderSessionData clears', () => {
  /** Mirrors PGLiteSessionStore.updateMetadata's `!== undefined` column guard. */
  class GuardedSessionStore extends InMemorySessionStore {
    readonly payloads: UpdateSessionMetadataPayload[] = [];

    async updateMetadata(sessionId: string, metadata: UpdateSessionMetadataPayload): Promise<void> {
      this.payloads.push(metadata);
      const applied = { ...metadata };
      for (const key of Object.keys(applied) as Array<keyof UpdateSessionMetadataPayload>) {
        if (applied[key] === undefined) delete applied[key];
      }
      await super.updateMetadata(sessionId, applied);
    }
  }

  let store: GuardedSessionStore;
  let manager: SessionManager;

  beforeEach(async () => {
    store = new GuardedSessionStore();
    manager = new SessionManager(store);
    await manager.initialize();
  });

  it('sends an explicit null so the column is actually written', async () => {
    const session = await manager.createSession('claude-code', { content: 'text' }, 'ws');
    await manager.updateProviderSessionData(session.id, 'claude-session-abc');

    await manager.updateProviderSessionData(session.id, undefined);

    const clearPayload = store.payloads.at(-1);
    expect(clearPayload).toEqual({ providerSessionId: null });
  });

  it('leaves no provider session id behind for the next turn to resume', async () => {
    const session = await manager.createSession('claude-code', { content: 'text' }, 'ws');
    await manager.updateProviderSessionData(session.id, 'claude-session-abc');

    await manager.updateProviderSessionData(session.id, undefined);

    const persisted = await store.get(session.id);
    expect(persisted?.metadata?.providerSessionId ?? null).toBeNull();
  });
});
