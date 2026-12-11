// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setOpenCodeHeldTextRecord, setOpenCodeTextCoalescingSince } from '../openCodeTextCoalescer';
import { createMessageSyncHandler, createSyncedSessionStore } from '../SyncedSessionStore';
import { resetPushOutcomeWarnings } from '../pushOutcome';
import { buildClientMetadataFromRaw } from '../sessionClientMetadata';
import type { SessionStore } from '../../ai/adapters/sessionStore';
import type { SyncProvider, SessionChange
 } from '../types';

describe('SyncedSessionStore', () => {
  let mockBaseStore: SessionStore;
  let mockSyncProvider: SyncProvider;
  let capturedChanges: { sessionId: string; change: SessionChange }[];

  beforeEach(() => {
    resetPushOutcomeWarnings();
    capturedChanges = [];

    mockBaseStore = {
      ensureReady: vi.fn().mockResolvedValue(undefined),
      create: vi.fn().mockResolvedValue(undefined),
      updateMetadata: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(null),
      list: vi.fn().mockResolvedValue([]),
      search: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      updateTitleIfNotNamed: vi.fn().mockResolvedValue(true),
    };

    mockSyncProvider = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      disconnectAll: vi.fn(),
      isConnected: vi.fn().mockReturnValue(true),
      getStatus: vi.fn().mockReturnValue({ connected: true, syncing: false, lastSyncedAt: Date.now(), error: null }),
      onStatusChange: vi.fn().mockReturnValue(() => {}),
      onRemoteChange: vi.fn().mockReturnValue(() => {}),
      pushChange: vi.fn((sessionId: string, change: SessionChange) => {
        capturedChanges.push({ sessionId, change });
      }),
    };
  });

  it('forwards provider identity lookup with its receiver without connecting or publishing', async () => {
    const session = { id: 'local', provider: 'claude-code', workspacePath: '/workspace', messages: [] };
    mockBaseStore.findByProviderSessionId = vi.fn(function (this: SessionStore) {
      expect(this).toBe(mockBaseStore);
      return Promise.resolve(session as any);
    });
    const store = createSyncedSessionStore(mockBaseStore, mockSyncProvider);
    expect(await store.findByProviderSessionId!('claude-code', 'external', '/workspace')).toBe(session);
    expect(mockBaseStore.findByProviderSessionId).toHaveBeenCalledWith('claude-code', 'external', '/workspace');
    expect(mockSyncProvider.connect).not.toHaveBeenCalled();
    expect(mockSyncProvider.pushChange).not.toHaveBeenCalled();
    vi.mocked(mockBaseStore.findByProviderSessionId).mockRejectedValueOnce(new Error('Ambiguous identity'));
    await expect(store.findByProviderSessionId!('claude-code', 'external', '/workspace')).rejects.toThrow('Ambiguous identity');
  });

  it('preserves an unavailable provider lookup capability on stores without it', () => {
    const store = createSyncedSessionStore(mockBaseStore, mockSyncProvider);
    expect(store.findByProviderSessionId).toBeUndefined();
  });

  it('should pass title and provider when creating a session', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.create({
      id: 'test-session-123',
      title: 'My Test Session',
      provider: 'claude-code',
      model: 'claude-3-opus',
      mode: 'agent',
      workspaceId: 'workspace-1',
    });

    // Verify base store was called
    expect(mockBaseStore.create).toHaveBeenCalledWith({
      id: 'test-session-123',
      title: 'My Test Session',
      provider: 'claude-code',
      model: 'claude-3-opus',
      mode: 'agent',
      workspaceId: 'workspace-1',
    });

    // Verify sync provider received the metadata
    expect(capturedChanges).toHaveLength(1);
    expect(capturedChanges[0].sessionId).toBe('test-session-123');
    expect(capturedChanges[0].change.type).toBe('metadata_updated');

    if (capturedChanges[0].change.type === 'metadata_updated') {
      const metadata = capturedChanges[0].change.metadata;
      expect(metadata.title).toBe('My Test Session');
      expect(metadata.provider).toBe('claude-code');
      expect(metadata.model).toBe('claude-3-opus');
      expect(metadata.mode).toBe('agent');
    }
  });

  it('warns for an unsent message and holds its timestamp back, then warns separately for an unpublished timestamp', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const outcome = { published: false, reason: 'message disconnected' };
      mockSyncProvider.pushChange = vi.fn().mockResolvedValueOnce(outcome);
      const message = { sessionId: 's1', source: 'claude-code', direction: 'output' as const, content: 'hello' };
      const handler = createMessageSyncHandler(mockSyncProvider);
      await expect(handler.onMessageCreated(message, 123)).resolves.toEqual(outcome);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/s1.*message disconnected/));
      expect(mockSyncProvider.pushChange).toHaveBeenCalledTimes(1);

      mockSyncProvider.pushChange = vi.fn().mockResolvedValueOnce({ published: true })
        .mockResolvedValueOnce({ published: false, reason: 'index disconnected' });
      await handler.onMessageCreated({ ...message, sessionId: 's2' }, 124);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/s2.*index disconnected/));
    } finally {
      warn.mockRestore();
    }
  });

  describe('OpenCode text held until its part completes', () => {
    const at = Date.parse('2026-12-02T10:00:00Z');
    let n = 0;
    const row = (sessionId: string, eventType: string, properties: Record<string, unknown>) => ({
      id: 0, sessionId, createdAt: new Date(at + ++n * 10), source: 'opencode', direction: 'output' as const,
      content: JSON.stringify({ id: `evt_${n}`, type: eventType, properties }), metadata: { eventType }, hidden: true,
    });
    const start = (sessionId: string, partID: string) =>
      row(sessionId, 'message.part.updated', { sessionID: 'ses', part: { id: partID, sessionID: 'ses', messageID: 'msg', type: 'text', text: '', time: { start: 1 } } });
    const delta = (sessionId: string, partID: string, text: string) =>
      row(sessionId, 'message.part.delta', { sessionID: 'ses', messageID: 'msg', partID, field: 'text', delta: text });
    const textOf = (message: { content: string }) => JSON.parse(message.content).properties.delta as string | undefined;

    function harness(stored: Array<ReturnType<typeof row>> = []) {
      const sent: Array<{ content: string; providerMessageId?: string; sessionId: string }> = [];
      const marks = new Map<string, number>();
      let deliver = true;
      mockSyncProvider.isConnected = vi.fn().mockReturnValue(true);
      mockSyncProvider.pushChange = vi.fn(async (_sessionId: string, change: SessionChange) => {
        if (change.type !== 'message_added') return { published: true };
        if (!deliver) return { published: false, reason: 'offline', retryable: true };
        sent.push(change.message as (typeof sent)[number]);
        return { published: true };
      });
      setOpenCodeTextCoalescingSince(0);
      setOpenCodeHeldTextRecord({
        mark: (sessionId, since) => { marks.set(sessionId, Math.min(since, marks.get(sessionId) ?? Infinity)); },
        clear: sessionId => { marks.delete(sessionId); },
        pending: () => marks,
        loadSince: async (sessionId, since) => stored.filter(m => m.sessionId === sessionId && m.createdAt.getTime() > since),
      });
      return { sent, marks, setDeliver: (value: boolean) => { deliver = value; } };
    }
    afterEach(() => {
      setOpenCodeTextCoalescingSince(Number.POSITIVE_INFINITY);
      setOpenCodeHeldTextRecord(undefined);
    });

    it('sends the held text when the turn is stopped, and a delta still draining does not replace it', async () => {
      const h = harness();
      const handler = createMessageSyncHandler(mockSyncProvider);
      const opening = start('s1', 'prt_cut');
      for (const message of [opening, delta('s1', 'prt_cut', 'Next I'), delta('s1', 'prt_cut', ' will')]) await handler.onMessageCreated(message, 1);
      expect(h.sent.map(textOf)).toEqual([undefined]);
      // Remembered from just before the part began, so a restart can find it.
      expect([...h.marks]).toEqual([['s1', opening.createdAt.getTime() - 1]]);

      // Stop cancels the provider: no session.idle is ever logged.
      await handler.flushHeldText('s1');
      expect(h.sent.at(-1)).toMatchObject({ providerMessageId: 'opencode-part:prt_cut' });
      expect(textOf(h.sent.at(-1)!)).toBe('Next I will');
      expect(h.marks.size).toBe(0);

      await handler.onMessageCreated(delta('s1', 'prt_cut', ' never'), 1);
      await handler.flushHeldText('s1');
      expect(h.sent.map(textOf)).toEqual([undefined, 'Next I will']);
    });

    it('keeps the text remembered when it could not be sent, and sends it from the stored rows on the next start', async () => {
      const rows = [start('s2', 'prt_a'), delta('s2', 'prt_a', 'Half a'), delta('s2', 'prt_a', ' reply')];
      const h = harness(rows);
      const handler = createMessageSyncHandler(mockSyncProvider);
      for (const message of rows) await handler.onMessageCreated(message, 1);
      // Quit while offline: the flush on disposal reaches nobody.
      h.setDeliver(false);
      handler.dispose();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(h.marks.has('s2')).toBe(true);
      const before = h.sent.length;

      // The next launch has no memory of the part, only the remembered session.
      h.setDeliver(true);
      const restarted = createMessageSyncHandler(mockSyncProvider);
      await restarted.recoverHeldText();
      const recovered = h.sent.slice(before).filter(message => message.providerMessageId === 'opencode-part:prt_a');
      expect(recovered.map(textOf)).toEqual(['Half a reply']);
      expect(h.marks.size).toBe(0);
    });
  });

  it('publishes nothing, and queues nothing, for a session the filter excludes (NIM-7479)', async () => {
    mockSyncProvider.isConnected = vi.fn().mockReturnValue(false);
    mockSyncProvider.sendSessionMessages = vi.fn();
    const handler = createMessageSyncHandler(mockSyncProvider, {
      outbox: { coalesceMs: 1 },
      shouldSync: async (sessionId) => sessionId === 'enabled',
    });
    const message = { sessionId: 'not-enabled', source: 'claude-code', direction: 'output' as const, content: 'private' };
    await expect(handler.onMessageCreated(message, 1)).resolves.toMatchObject({ published: false, retryable: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mockSyncProvider.connect).not.toHaveBeenCalled();
    expect(mockSyncProvider.pushChange).not.toHaveBeenCalled();
    expect(mockSyncProvider.sendSessionMessages).not.toHaveBeenCalled();
    await handler.onMessageCreated({ ...message, sessionId: 'enabled' }, 2);
    expect(mockSyncProvider.pushChange).toHaveBeenCalledWith('enabled', expect.objectContaining({ type: 'message_added' }));
  });

  it('delivers messages refused at the session connection cap, then publishes their timestamp', async () => {
    const events: string[] = [];
    const capRefusal = Object.assign(new Error('at the session connection cap'), { code: 'SESSION_CONNECTION_CAP' });
    mockSyncProvider.isConnected = vi.fn().mockReturnValue(false);
    mockSyncProvider.connect = vi.fn().mockRejectedValue(capRefusal);
    mockSyncProvider.pushChange = vi.fn(async (sessionId: string, change: SessionChange) => {
      events.push(`${change.type}:${sessionId}`);
      return change.type === 'message_added'
        ? { published: false, reason: 'not connected', retryable: true }
        : { published: true };
    });
    mockSyncProvider.sendSessionMessages = vi.fn(async (sessionId: string, messages: { content: string }[]) => {
      events.push(`sent:${sessionId}:${messages.map(m => m.content).join(',')}`);
      return { published: true };
    });
    const handler = createMessageSyncHandler(mockSyncProvider, { outbox: { coalesceMs: 20 } });
    const prompt = { sessionId: 's11', source: 'claude-code', direction: 'input' as const, content: 'prompt', createdAt: new Date() };
    const reply = { ...prompt, direction: 'output' as const, content: 'reply' };
    try {
      await expect(handler.onMessageCreated(prompt, 100)).resolves.toMatchObject({ published: false, queued: true });
      await handler.onMessageCreated(reply, 200);
      // Until the rows are out, the index must not claim the session is current.
      expect(events).not.toContain('metadata_updated:s11');

      await vi.waitFor(() => expect(events).toContain('metadata_updated:s11'));
      expect(events).toEqual(['sent:s11:prompt,reply', 'metadata_updated:s11']);
      expect(mockSyncProvider.pushChange).toHaveBeenLastCalledWith('s11', { type: 'metadata_updated', metadata: { updatedAt: 200 } });
      // One refused connect per burst, not one per message.
      expect(mockSyncProvider.connect).toHaveBeenCalledTimes(1);
    } finally {
      handler.dispose();
    }
  });

  it('warns for unpublished metadata and catches rejected publication after local persistence', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = createSyncedSessionStore(mockBaseStore, mockSyncProvider);
      mockSyncProvider.pushChange = vi.fn().mockResolvedValueOnce({ published: false, reason: 'index disconnected' });
      await store.updateMetadata('s1', { title: 'Updated' });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/s1.*index disconnected/));
      const error = new Error('transport rejected');
      // Pre-attach a handler so the pre-fix regression run cannot leak a rejection.
      const rejection = Promise.reject(error);
      void rejection.catch(() => {});
      mockSyncProvider.pushChange = vi.fn().mockReturnValue(rejection);
      await expect(store.updateMetadata('s2', { title: 'Updated again' })).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('s2'), error);
    } finally {
      warn.mockRestore();
    }
  });

  it('create() returns after local persistence even when sync connect is slow', async () => {
    // Regression coverage for GitHub #705: creating a new empty session should
    // only wait for local persistence, not for the session-room WebSocket.
    let resolveConnect!: () => void;
    const connectPromise = new Promise<void>(resolve => {
      resolveConnect = resolve;
    });
    mockSyncProvider.connect = vi.fn().mockReturnValue(connectPromise);

    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    let createResolved = false;
    const createPromise = syncedStore.create({
      id: 'slow-sync-session',
      title: 'Slow Sync Session',
      provider: 'claude-code',
      workspaceId: 'workspace-1',
    } as any).then(() => {
      createResolved = true;
    });

    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mockBaseStore.create).toHaveBeenCalledWith(expect.objectContaining({
      id: 'slow-sync-session',
    }));
    expect(mockSyncProvider.connect).toHaveBeenCalledWith('slow-sync-session');
    expect(createResolved).toBe(true);
    expect(capturedChanges).toHaveLength(1);
    expect(capturedChanges[0].sessionId).toBe('slow-sync-session');

    resolveConnect();
    await connectPromise;
    await Promise.resolve();

    expect(capturedChanges).toHaveLength(1);

    await createPromise;
  });

  it('keeps create and draft writes independent of publication, but awaits deletion before disconnecting', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    mockSyncProvider.pushChange = vi.fn(() => pending);
    const store = createSyncedSessionStore(mockBaseStore, mockSyncProvider);
    let writesFinished = false;
    const writes = (async () => {
      await store.create({ id: 's1', provider: 'claude-code', workspaceId: '/ws' });
      await store.updateMetadata('s1', { draftInput: 'draft' });
      writesFinished = true;
    })();
    await vi.waitFor(() => expect(writesFinished).toBe(true));
    const deletion = store.delete('s1');
    expect(mockSyncProvider.disconnect).not.toHaveBeenCalled();
    release();
    await Promise.all([writes, deletion]);
    expect(mockSyncProvider.disconnect).toHaveBeenCalledWith('s1');
  });

  it('should pass title when updating metadata', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    // Pre-connect the session
    await mockSyncProvider.connect('test-session-456');

    await syncedStore.updateMetadata('test-session-456', {
      title: 'Updated Title',
      mode: 'planning',
    });

    // Find the metadata_updated change (skip the connect)
    const metadataChange = capturedChanges.find(c => c.change.type === 'metadata_updated');
    expect(metadataChange).toBeDefined();

    if (metadataChange?.change.type === 'metadata_updated') {
      expect(metadataChange.change.metadata.title).toBe('Updated Title');
      expect(metadataChange.change.metadata.mode).toBe('planning');
    }
  });

  it('pushes isPinned through updateMetadata without bumping updatedAt', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.updateMetadata('s-pin', { isPinned: true } as any);

    const change = capturedChanges.find(c => c.change.type === 'metadata_updated');
    expect(change?.change.type).toBe('metadata_updated');
    if (change?.change.type === 'metadata_updated') {
      expect((change.change.metadata as any).isPinned).toBe(true);
      // isPinned is not sort-relevant; updatedAt must NOT be bumped or the
      // session jumps to the top of the iOS list on every pin/unpin.
      expect(change.change.metadata.updatedAt).toBeUndefined();
    }
  });

  it('pushes parentSessionId reparent (value -> value) through updateMetadata', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.updateMetadata('s-reparent', { parentSessionId: 'new-parent' });

    const change = capturedChanges.find(c => c.change.type === 'metadata_updated');
    expect(change?.change.type).toBe('metadata_updated');
    if (change?.change.type === 'metadata_updated') {
      expect((change.change.metadata as any).parentSessionId).toBe('new-parent');
    }
  });

  it('pushes phase and tags from the metadata blob through updateMetadata', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.updateMetadata('s-mcp', {
      metadata: { phase: 'implementing', tags: ['foo', 'bar'] },
    });

    const change = capturedChanges.find(c => c.change.type === 'metadata_updated');
    expect(change?.change.type).toBe('metadata_updated');
    if (change?.change.type === 'metadata_updated') {
      expect((change.change.metadata as any).phase).toBe('implementing');
      expect((change.change.metadata as any).tags).toEqual(['foo', 'bar']);
    }
  });

  it('pushes top-level hasBeenNamed through updateMetadata', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.updateMetadata('s-named', {
      hasBeenNamed: true,
    } as any);

    const change = capturedChanges.find(c => c.change.type === 'metadata_updated');
    expect(change?.change.type).toBe('metadata_updated');
    if (change?.change.type === 'metadata_updated') {
      expect((change.change.metadata as any).hasBeenNamed).toBe(true);
    }
  });

  it('does NOT push when only local-only fields change', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.updateMetadata('s-local-only', {
      lastDocumentState: { filePath: '/foo.md', contentHash: 'abc' },
    });

    // No metadata_updated should have been pushed.
    const metadataChanges = capturedChanges.filter(c => c.change.type === 'metadata_updated');
    expect(metadataChanges).toHaveLength(0);
    // But the local DB write must still have happened.
    expect(mockBaseStore.updateMetadata).toHaveBeenCalled();
  });

  it('pushes only sync-relevant fields when mixed with local-only fields', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.updateMetadata('s-mixed', {
      isPinned: true,
      lastDocumentState: { filePath: '/foo.md', contentHash: 'abc' },
    } as any);

    const change = capturedChanges.find(c => c.change.type === 'metadata_updated');
    expect(change?.change.type).toBe('metadata_updated');
    if (change?.change.type === 'metadata_updated') {
      const m = change.change.metadata as any;
      expect(m.isPinned).toBe(true);
      // lastDocumentState must NOT leak onto the wire.
      expect(m.lastDocumentState).toBeUndefined();
    }
  });

  it('bumps updatedAt for sort-relevant changes (title) but not for pins', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.updateMetadata('s-title', { title: 'Renamed' });
    await syncedStore.updateMetadata('s-pin-only', { isPinned: false } as any);

    const titleChange = capturedChanges.find(c => c.sessionId === 's-title');
    const pinChange = capturedChanges.find(c => c.sessionId === 's-pin-only');
    expect(titleChange?.change.type).toBe('metadata_updated');
    expect(pinChange?.change.type).toBe('metadata_updated');
    if (titleChange?.change.type === 'metadata_updated') {
      expect(typeof titleChange.change.metadata.updatedAt).toBe('number');
    }
    if (pinChange?.change.type === 'metadata_updated') {
      expect(pinChange.change.metadata.updatedAt).toBeUndefined();
    }
  });

  it('create() pushes structural fields and naming metadata from the create payload', async () => {
    const syncedStore = createSyncedSessionStore(mockBaseStore, mockSyncProvider, {
      autoConnect: true,
    });

    await syncedStore.create({
      id: 's-workstream',
      title: 'Workstream Root',
      provider: 'claude-code',
      workspaceId: 'workspace-1',
      sessionType: 'workstream',
      parentSessionId: 'p-1',
      worktreeId: 'wt-1',
      hasBeenNamed: true,
    } as any);

    const change = capturedChanges.find(c => c.change.type === 'metadata_updated');
    expect(change?.change.type).toBe('metadata_updated');
    if (change?.change.type === 'metadata_updated') {
      const m = change.change.metadata as any;
      expect(m.sessionType).toBe('workstream');
      expect(m.parentSessionId).toBe('p-1');
      expect(m.worktreeId).toBe('wt-1');
      expect(m.hasBeenNamed).toBe(true);
      // create() always carries a fresh updatedAt so iOS sorts the new session.
      expect(typeof m.updatedAt).toBe('number');
    }
  });
});

describe('buildClientMetadataFromRaw', () => {
  it('publishes hasBeenNamed as a boolean when the row holds SQLite 0/1', () => {
    // iOS decodes client metadata strictly; a numeric flag made the phone skip the session.
    expect(buildClientMetadataFromRaw({}, { hasBeenNamed: 0 as unknown as boolean })).toEqual({ hasBeenNamed: false });
    expect(buildClientMetadataFromRaw({}, { hasBeenNamed: 1 as unknown as boolean })).toEqual({ hasBeenNamed: true });
    expect(buildClientMetadataFromRaw({}, {})).toBeUndefined();
  });
});
