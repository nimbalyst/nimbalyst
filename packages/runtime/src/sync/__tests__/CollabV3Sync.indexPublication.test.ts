// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asPersonalJwt, asPersonalMemberId } from '../../auth/jwtScopes';

import { createCollabV3Sync } from '../CollabV3Sync';
import { clearStableCiphertextCache } from '../stableCiphertext';
import { decrypt } from '../collabV3Crypto';
import type { PushChangeOutcome } from '../types';
import type { CachedSessionIndex } from '../sessionIndexMetadata';
import { createProjectConfigSync } from '../../../../electron/src/main/services/sync/projectConfigSync';

/**
 * The burst regression: `SyncedSessionStore` pushes `{ updatedAt }` to the index
 * on every persisted message. That routes to `indexClientMetadataPatch`, whose
 * wire payload carries no timestamp -- so a streaming turn used to emit one
 * server write + one iOS list re-sort per message with nothing new in it.
 *
 * Also pins the cache -> bulk route: the patch path must not advance the cached
 * `updatedAt` it never sent, or `resolveIndexSortTimestamp`'s mid-turn hold
 * leaks into the next bulk publish and the phone reorders mid-turn anyway.
 */

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
  });

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }
}

/**
 * Answer the provider's first bootstrap page with an empty, complete index.
 * The personal-sync write gate opens only after a complete read decrypts under
 * this key (GitHub #1117); every real consumer reads before it publishes.
 */
async function establishIndexCoverage(provider: ReturnType<typeof createCollabV3Sync>, indexSocket: FakeWebSocket): Promise<void> {
  const fetching = provider.fetchIndex!();
  await vi.waitFor(() => expect(indexSocket.send.mock.calls.some(([p]) => JSON.parse(p as string).type === 'indexPageRequest')).toBe(true));
  const req = indexSocket.send.mock.calls.map(([p]) => JSON.parse(p as string)).find((m) => m.type === 'indexPageRequest');
  indexSocket.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: req.requestId, mode: 'bootstrap', entries: [], complete: true, cursor: 0 });
  await fetching;
}

function jwtFor(subject: string): string {
  const payload = btoa(JSON.stringify({ sub: subject }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `header.${payload}.signature`;
}

const INDEX_PACKET_TYPES = new Set(['indexUpdate', 'indexBatchUpdate', 'indexClientMetadataPatch']);

function indexPackets(socket: FakeWebSocket): Array<Record<string, any>> {
  return socket.send.mock.calls
    .map(([payload]) => {
      try {
        return JSON.parse(payload as string);
      } catch {
        return { type: 'unparsable' };
      }
    })
    .filter((message) => INDEX_PACKET_TYPES.has(message.type));
}

async function createConnectedProvider(overrides: Partial<Parameters<typeof createCollabV3Sync>[0]> = {}) {
  const encryptionKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
  const provider = createCollabV3Sync({
    serverUrl: 'wss://sync.example.test',
    orgId: 'org-1',
    personalMemberId: asPersonalMemberId('user-1'),
    getJwt: async () => asPersonalJwt(jwtFor('user-1')),
    encryptionKey,
    ...overrides,
  });

  await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const indexSocket = FakeWebSocket.instances[0];
  indexSocket.open();
  await establishIndexCoverage(provider, indexSocket);
  return { provider, indexSocket, encryptionKey };
}

/** The real provider always reports an outcome; a `void` here is itself a failure. */
async function publishBatch(
  provider: ReturnType<typeof createCollabV3Sync>,
  sessions: Array<Record<string, any>>,
) {
  const outcome = await provider.syncSessionsToIndex!(sessions as never);
  if (!outcome) throw new Error('syncSessionsToIndex reported no publish outcome');
  return outcome;
}

function baseSession(overrides: Record<string, any> = {}) {
  return {
    id: 'session-1',
    title: 'Burst test',
    provider: 'claude-code',
    mode: 'agent',
    workspaceId: '/workspace',
    messageCount: 0,
    updatedAt: 1_000,
    createdAt: 1_000,
    ...overrides,
  };
}

describe('CollabV3 index publication gate', () => {
  it('omits unknown recovery message counts on the v2 wire without clearing the cached count', async () => {
    const { provider, indexSocket } = await createConnectedProvider();
    try {
      await publishBatch(provider, [baseSession({ messageCount: 9 })]);
      await publishBatch(provider, [baseSession({ messageCount: 0, messageCountKnown: false })]);
      expect(indexPackets(indexSocket).at(-1)?.session).not.toHaveProperty('messageCount');
      expect(provider.getCachedIndexEntry?.('session-1')?.messageCount).toBe(9);
    } finally { provider.disconnectAll(); }
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(10000);
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('publishes explicit parent and manager nulls through bulk and live detach paths', async () => {
    const { provider, indexSocket } = await createConnectedProvider();
    try {
      await publishBatch(provider, [baseSession({ parentSessionId: 'root', createdBySessionId: 'root' })]);
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { parentSessionId: null, createdBySessionId: null } });
      expect(indexPackets(indexSocket).at(-1)?.session).toMatchObject({ parentSessionId: null, createdBySessionId: null });
      await publishBatch(provider, [baseSession({ parentSessionId: null, createdBySessionId: null })]);
      expect(provider.getCachedIndexEntry?.('session-1')).toMatchObject({ parentSessionId: null, createdBySessionId: null });
    } finally { provider.disconnectAll(); }
  });

  it('exposes only authoritative incoming rows to hierarchy subscribers, including late subscribers', async () => {
    const { provider, indexSocket } = await createConnectedProvider();
    try {
      await publishBatch(provider, [baseSession({ parentSessionId: 'A', createdBySessionId: 'A' })]);
      const sent = indexPackets(indexSocket).at(-1)!;
      const row = sent.session ?? sent.sessions[0];
      const seen = vi.fn();
      provider.onHierarchySnapshot?.(seen);
      indexSocket.receive({type: 'indexBroadcast', session: row});
      await vi.waitFor(() => expect(seen.mock.calls.at(-1)?.[0]).toEqual([
        expect.objectContaining({sessionId: 'session-1', parentSessionId: 'A'}),
      ]));
      const count = seen.mock.calls.length;
      await provider.pushChange('session-1', {type: 'metadata_updated', metadata: {parentSessionId: 'B', createdBySessionId: 'B'}});
      expect(provider.getCachedIndexEntry?.('session-1')?.parentSessionId).toBe('B');
      expect(seen).toHaveBeenCalledTimes(count);
      const late = vi.fn();
      provider.onHierarchySnapshot?.(late);
      await vi.waitFor(() => expect(late.mock.calls[0]?.[0]).toEqual([
        expect.objectContaining({parentSessionId: 'A'}),
      ]));
    } finally { provider.disconnectAll(); }
  });

  it.each([1, 2])('does not let superseded canonical hierarchy overwrite a newer cache during encryption stage %s', async (heldCall) => {
    const { provider, indexSocket } = await createConnectedProvider();
    let release = () => {};
    let restoreEncrypt = () => {};
    try {
      await publishBatch(provider, [baseSession({parentSessionId: null})]);
      const sent = indexPackets(indexSocket).at(-1)!;
      const row = sent.session ?? sent.sessions[0];
      const held = new Promise<void>(resolve => { release = resolve; });
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      let calls = 0;
      const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: any[]) => {
        if (++calls === heldCall) await held;
        return encrypt(args[0], args[1], args[2]);
      });
      restoreEncrypt = () => { spy.mockRestore(); };
      let current = true;
      // Unchanged fields reuse ciphertext; miss so every encryption stage is a real await.
      clearStableCiphertextCache();
      const publishing = provider.pushChange('session-1', {type: 'metadata_updated', metadata: {parentSessionId: 'A', createdBySessionId: 'A'}}, {isCurrent: () => current});
      await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(heldCall));
      indexSocket.receive({type: 'indexBroadcast', session: {...row, parentSessionId: 'B', createdBySessionId: 'B'}});
      await vi.waitFor(() => expect(provider.getCachedIndexEntry?.('session-1')?.parentSessionId).toBe('B'));
      current = false;
      const before = indexPackets(indexSocket).length;
      release();
      expect(await publishing).toMatchObject({published: false, retryable: false});
      expect(indexPackets(indexSocket)).toHaveLength(before);
      expect(provider.getCachedIndexEntry?.('session-1')?.parentSessionId).toBe('B');
    } finally { release(); restoreEncrypt(); provider.disconnectAll(); }
  });

  it('publishes cold-start mobile commands through the encrypted index transport without a renderer', async () => {
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider();
    try {
      const sync = createProjectConfigSync({
        getProvider: () => provider,
        getEnabledProjects: () => ['/workspace'],
        isProjectEnabled: path => path === '/workspace',
        discoverCommands: async () => [{ name: 'investigate', source: 'project' }],
        discoverActions: async () => [],
        getGitRemoteHash: async () => undefined,
        warn: vi.fn(),
      });
      await sync.refresh();
      const packet = indexSocket.send.mock.calls.map(([data]) => JSON.parse(data as string))
        .find(message => message.type === 'projectConfigUpdate');
      expect(packet).toBeDefined();
      const bytes = await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: Buffer.from(packet.configIv, 'base64'),
      }, encryptionKey, Buffer.from(packet.encryptedConfig, 'base64'));
      expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
        commands: [{ name: 'investigate', source: 'project' }], lastCommandsUpdate: expect.any(Number),
      });
    } finally {
      provider.disconnectAll();
    }
  });

  it('never opens transcript rooms or sends expired bulk rows, and accepts fresh activity', async () => {
    const { provider, indexSocket } = await createConnectedProvider();
    vi.setSystemTime(1800000000000);
    const now = Date.now();
    const getMessagesForSync = vi.fn(async () => new Map());
    const expired = Array.from({ length: 2000 }, (_, i) => baseSession({ id: `old-${i}`, updatedAt: now - 31 * 86400000, isArchived: i % 2 === 0 }));
    for (let i = 0; i < 3; i++) {
      provider.syncSessionsToIndex?.(expired, {
        syncMessages: true, messageSyncRequests: expired.map(s => ({ sessionId: s.id, sinceTimestamp: 0 })), getMessagesForSync,
      });
    }
    await new Promise(r => setTimeout(r, 80));
    expect(indexPackets(indexSocket)).toHaveLength(0);
    expect(getMessagesForSync).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(expired).toHaveLength(2000);
    provider.syncSessionsToIndex?.([baseSession({ updatedAt: now })]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));
    provider.disconnect('session-1');
  });

  it('sends no index packet for a timestamp-only burst', async () => {
    const { provider, indexSocket } = await createConnectedProvider();

    provider.syncSessionsToIndex?.([baseSession()]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));

    for (let i = 1; i <= 6; i++) {
      await provider.pushChange('session-1', {
        type: 'metadata_updated',
        metadata: { updatedAt: 1_000 + i * 10 },
      });
    }

    expect(indexPackets(indexSocket)).toHaveLength(1);
    provider.disconnectAll();
  });

  it('stores no index row for live context during a turn, and stores the last value when the turn ends', async () => {
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider();
    const context = (tokens: number) => ({ tokens, contextWindow: 200_000 });
    const storedContext = async (packet: Record<string, any>) => {
      const row = packet.session ?? packet.patch;
      return JSON.parse(await decrypt(row.encryptedClientMetadata, row.clientMetadataIv, encryptionKey)).currentContext;
    };

    provider.syncSessionsToIndex?.([baseSession()]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));
    await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: true, updatedAt: 1_010 } });
    const atTurnStart = indexPackets(indexSocket).length;

    // Each assistant step relays a context value (no stored write), then every
    // message it persists pushes a timestamp. The relayed value sits in the
    // index cache, and the timestamp push used to see it as a changed row and
    // store it: one billed index write per step for a display-only number.
    for (let step = 1; step <= 5; step++) {
      await provider.publishLiveContext!('session-1', context(step * 1_000));
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { updatedAt: 1_010 + step * 10 } });
    }
    expect(indexPackets(indexSocket).slice(atTurnStart)).toEqual([]);

    // A real change during the turn still goes out, carrying the current value.
    await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { draftInput: 'next', draftUpdatedAt: 1_070 } });
    expect(indexPackets(indexSocket)).toHaveLength(atTurnStart + 1);
    expect(await storedContext(indexPackets(indexSocket).at(-1)!)).toEqual(context(5_000));

    await provider.publishLiveContext!('session-1', context(6_000));
    await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: false, updatedAt: 2_000 } });
    const turnEnd = indexPackets(indexSocket).at(-1)!;
    expect(turnEnd.type).toBe('indexUpdate');
    expect(await storedContext(turnEnd)).toEqual(context(6_000));

    // Outside a turn nothing else will store it, so the next push does.
    await provider.publishLiveContext!('session-1', context(7_000));
    await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { updatedAt: 2_010 } });
    expect(await storedContext(indexPackets(indexSocket).at(-1)!)).toEqual(context(7_000));
    provider.disconnectAll();
  });

  it('still publishes meaningful metadata, including an explicit clear', async () => {
    const { provider, indexSocket } = await createConnectedProvider();

    provider.syncSessionsToIndex?.([baseSession()]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));

    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'hello', draftUpdatedAt: 2_000 } as any,
    });
    expect(indexPackets(indexSocket)).toHaveLength(2);
    expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexClientMetadataPatch');

    // Re-sending the same draft changes nothing on the wire.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'hello', draftUpdatedAt: 2_000 } as any,
    });
    expect(indexPackets(indexSocket)).toHaveLength(2);

    // An explicit clear is a real change and must converge.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: '', draftUpdatedAt: 3_000 } as any,
    });
    expect(indexPackets(indexSocket)).toHaveLength(3);

    // A Group B field keeps taking the full indexUpdate path.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { isExecuting: true },
    });
    expect(indexPackets(indexSocket)).toHaveLength(4);
    expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexUpdate');

    provider.disconnectAll();
  });

  it('preserves read state and queued prompts through a suppressed burst', async () => {
    const { provider, indexSocket } = await createConnectedProvider();

    provider.syncSessionsToIndex?.([baseSession()]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));

    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { updatedAt: 1_010 },
    });
    expect(indexPackets(indexSocket)).toHaveLength(1);

    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { lastReadAt: 1_500 } as any,
    });
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { queuedPrompts: [{ id: 'p1', prompt: 'go', timestamp: 1_600, attachments: [{id: 'image', filename: 'screen.png', mimeType: 'image/png', size: 5, encryptedData: 'ciphertext', iv: 'nonce'}], options: {mode: 'planning', model: 'claude-code:sonnet'} }] },
    });

    const packets = indexPackets(indexSocket);
    expect(packets).toHaveLength(3);
    // Read state and queue changes are real changes: neither is swallowed by
    // the burst suppression that dropped the timestamp-only push above.
    expect(packets[1]?.session.lastReadAt).toBe(1_500);
    expect(packets.at(-1)?.session.queuedPromptCount).toBe(1);
    expect(packets.at(-1)?.session.encryptedQueuedPrompts[0]).toMatchObject({encryptedAttachments: [{encryptedData: 'ciphertext'}], options: {mode: 'planning', model: 'claude-code:sonnet'}});
    expect(provider.getCachedIndexEntry?.('session-1')?.queuedPrompts).toHaveLength(1);
    provider.disconnectAll();
  });

  it('retries after a failed send and after an index reconnect', async () => {
    const { provider, indexSocket } = await createConnectedProvider();

    provider.syncSessionsToIndex?.([baseSession()]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));

    indexSocket.send.mockImplementationOnce(() => {
      throw new Error('socket write failed');
    });
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'retry me', draftUpdatedAt: 2_000 } as any,
    });
    // The throwing call still landed in the mock; nothing reached the server.
    const attempted = indexSocket.send.mock.calls.length;

    // The same projection must go out again because the first attempt failed.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'retry me', draftUpdatedAt: 2_000 } as any,
    });
    expect(indexSocket.send.mock.calls.length).toBeGreaterThan(attempted);
    expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexClientMetadataPatch');

    // A fresh connection proves nothing about what survived on the server.
    await provider.reconnectIndex?.();
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
    const freshSocket = FakeWebSocket.instances.at(-1)!;
    freshSocket.open();

    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'retry me', draftUpdatedAt: 2_000 } as any,
    });
    expect(indexPackets(freshSocket)).toHaveLength(1);

    provider.disconnectAll();
  });

  it('drops a bulk entry whose encryption was overtaken by a live patch', async () => {
    const { provider, indexSocket } = await createConnectedProvider();

    provider.syncSessionsToIndex?.([baseSession()]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));

    // Hold the bulk path's first encryption open so a patch can overtake it.
    // The bulk path runs outside the per-session publish queue, so without a
    // staleness check it would send stale ciphertext AFTER the newer patch and
    // then record that stale projection as what the server holds.
    let releaseBulk: () => void = () => {};
    const held = new Promise<void>((resolve) => { releaseBulk = resolve; });
    const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let encryptCalls = 0;
    const encryptSpy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: any[]) => {
      encryptCalls++;
      if (encryptCalls === 1) await held;
      return realEncrypt(args[0], args[1], args[2]);
    });

    const bulk = provider.syncSessionsToIndex?.([baseSession({ updatedAt: 2_000 })]);
    await vi.waitFor(() => expect(encryptCalls).toBeGreaterThan(0));

    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'typed while the bulk was encrypting', draftUpdatedAt: 2_500 } as any,
    });
    const packetsAfterPatch = indexPackets(indexSocket).length;
    expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexClientMetadataPatch');

    releaseBulk();
    await bulk;
    // Let the released batch run to completion; it either sends or drops.
    await new Promise((resolve) => setTimeout(resolve, 50));
    encryptSpy.mockRestore();

    // The stale batch published nothing, so the patch remains the last word on
    // the wire and in the cache.
    expect(indexPackets(indexSocket)).toHaveLength(packetsAfterPatch);

    // The patch is still what the gate believes the server holds, so re-sending
    // it is a no-op. If the stale batch had overwritten the cache and the
    // recorded signature, this would go out again.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'typed while the bulk was encrypting', draftUpdatedAt: 2_500 } as any,
    });
    expect(indexPackets(indexSocket)).toHaveLength(packetsAfterPatch);

    // A later legitimate publication still goes through.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { isExecuting: true },
    });
    expect(indexPackets(indexSocket)).toHaveLength(packetsAfterPatch + 1);
    provider.disconnectAll();
  });

  it.each([1, 2])('does not publish a payload whose connection was replaced during encryption stage %s', async (heldCall) => {
    const { provider, indexSocket } = await createConnectedProvider();

    provider.syncSessionsToIndex?.([baseSession()]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));

    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let encryptCalls = 0;
    // Call 1 is pushChange's own metadata encryption; call 2 is the one inside
    // the index publish, i.e. after the socket has been captured. Holding that
    // one opens exactly the window a reconnect can land in.
    const encryptSpy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: any[]) => {
      encryptCalls++;
      if (encryptCalls === heldCall) await held;
      return realEncrypt(args[0], args[1], args[2]);
    });

    const publishing = provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { draftInput: 'mid-flight', draftUpdatedAt: 3_000 } as any,
    });
    await vi.waitFor(() => expect(encryptCalls).toBeGreaterThanOrEqual(heldCall));
    const waiting = provider.pushChange('session-1', {
      type: 'metadata_updated', metadata: { title: 'Queued before reconnect' },
    });

    const packetsBeforeReconnect = indexPackets(indexSocket).length;
    // The socket this payload was built against goes away mid-encryption.
    await provider.reconnectIndex?.();
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
    const freshSocket = FakeWebSocket.instances.at(-1)!;
    freshSocket.open();

    release();
    expect(await publishing).toMatchObject({ published: false, retryable: true });
    expect(await waiting).toMatchObject({ published: false, retryable: true });
    encryptSpy.mockRestore();

    // The payload must go nowhere: not onto the new socket (whose server never
    // saw it) and not onto the dead one (whose bytes go into the void while the
    // gate records them as delivered).
    expect(indexPackets(freshSocket)).toHaveLength(0);
    expect(indexPackets(indexSocket)).toHaveLength(packetsBeforeReconnect);
    provider.disconnectAll();
  });

  it('holds the mid-turn sort timestamp across the patch-cache -> bulk route', async () => {
    const { provider, indexSocket } = await createConnectedProvider();

    provider.syncSessionsToIndex?.([baseSession({ updatedAt: 1_000 })]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(1));

    // Turn starts: full indexUpdate, sort key still 1000.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { isExecuting: true },
    });
    expect(indexPackets(indexSocket).at(-1)?.session.updatedAt).toBe(1_000);

    // Messages stream in. Each one pushes a timestamp the patch never transmits.
    for (const ts of [1_100, 1_200, 1_300]) {
      await provider.pushChange('session-1', {
        type: 'metadata_updated',
        metadata: { updatedAt: ts },
      });
    }
    expect(indexPackets(indexSocket)).toHaveLength(2);

    // The next bulk reconciliation must still publish the held sort key, not the
    // drifted local one, or the phone reorders the list mid-turn.
    provider.syncSessionsToIndex?.([baseSession({ updatedAt: 1_300 })]);
    await vi.waitFor(() => expect(indexPackets(indexSocket)).toHaveLength(3));
    const bulk = indexPackets(indexSocket).at(-1)!;
    expect(bulk.session.updatedAt).toBe(1_000);
    // Unread state still advances -- only ordering is held.
    expect(bulk.session.lastMessageAt).toBe(1_300);

    // Turn boundary releases the hold.
    await provider.pushChange('session-1', {
      type: 'metadata_updated',
      metadata: { isExecuting: false, updatedAt: 1_400 },
    });
    expect(indexPackets(indexSocket).at(-1)?.session.updatedAt).toBe(1_400);

    provider.disconnectAll();
  });

  /**
   * R-C1-5: a one-shot send that never reached the wire must not fulfil. This
   * drives the real public sender with a key that cannot encrypt, so the build
   * inside the send channel throws exactly the way a project-id encryption
   * failure does.
   */
  it('rejects the public send when the payload cannot be built', async () => {
    const decryptOnlyKey = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 }, true, ['decrypt'],
    );
    const provider = createCollabV3Sync({
      serverUrl: 'wss://sync.example.test',
      orgId: 'org-1',
      personalMemberId: asPersonalMemberId('user-1'),
      getJwt: async () => asPersonalJwt(jwtFor('user-1')),
      encryptionKey: decryptOnlyKey,
    });
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const indexSocket = FakeWebSocket.instances[0];
    indexSocket.open();

    const sending = provider.sendCreateSessionRequest!({
      requestId: 'req-encrypt-fail',
      projectId: '/workspace',
      timestamp: 1_000,
    });

    await expect(sending).rejects.toThrow(/create session request/);
    await sending.catch((err: { reason?: string; retryable?: boolean }) => {
      expect(err.reason).toBe('failed to build create session request');
      // Deterministic: the same key would fail the same way on a retry.
      expect(err.retryable).toBe(false);
    });
    expect(indexPackets(indexSocket)).toHaveLength(0);
    provider.disconnectAll();
  });

  /**
   * The mobile create-session ack is only honest if the publish it waits on
   * reports what actually happened. A queued batch is NOT a published one.
   */
  it('reports whether a bulk publish reached the transport', async () => {
    const { provider, indexSocket } = await createConnectedProvider();

    const sent = await publishBatch(provider, [baseSession()]);
    expect(sent).toEqual({ published: true, publishedSessionIds: ['session-1'] });
    expect(indexPackets(indexSocket)).toHaveLength(1);

    // Nothing eligible for personal sync: refused, and not worth retrying.
    const ineligible = await publishBatch(provider, [
      baseSession({ id: 'tutorial-1', metadata: { tutorial: true } }),
    ]);
    expect(ineligible.published).toBe(false);
    expect(ineligible.publishedSessionIds).toEqual([]);

    provider.disconnectAll();

    // Disconnected: the batch is queued for reconnect, which the caller must be
    // able to tell apart from "on the wire".
    const queued = await publishBatch(provider, [baseSession({ id: 'session-2' })]);
    expect(queued.published).toBe(false);
    expect(queued.retryable).toBe(true);
    expect(queued.reason).toContain('queued');
  });

  /**
   * NIM-7545, NIM-7951: a session in a project the user did not enable stays
   * listed on the phone, but its transcript is withheld, so every index publish
   * has to say so -- bulk, full update, patch, and first-sight -- in the
   * top-level `transcriptSyncDisabled` field (its own server column), and stop
   * saying so once the project is enabled. The mark still rides in a blob that
   * is sent anyway, for phone builds that read only the blob, but it is never
   * the reason a blob is sent.
   */
  it('marks sessions of a project not enabled for sync on every publish path, and clears the mark once enabled', async () => {
    const enabled = new Set<string>();
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider({
      isTranscriptSyncDisabled: projectId => !enabled.has(projectId),
    });
    const clientMetaOf = async (packet: Record<string, any> | undefined) => {
      const body = packet?.session ?? packet?.patch;
      if (!body?.encryptedClientMetadata) return undefined;
      return JSON.parse(await decrypt(body.encryptedClientMetadata, body.clientMetadataIv, encryptionKey));
    };
    const markOf = (packet: Record<string, any> | undefined) => (packet?.session ?? packet?.patch)?.transcriptSyncDisabled;
    try {
      await publishBatch(provider, [baseSession({ workspaceId: '/opted-out' })]);
      expect(markOf(indexPackets(indexSocket).at(-1))).toBe(true);
      // Nothing else in the blob: the mark alone sends none.
      expect(await clientMetaOf(indexPackets(indexSocket).at(-1))).toBeUndefined();

      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: true } });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexUpdate');
      expect(markOf(indexPackets(indexSocket).at(-1))).toBe(true);

      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { draftInput: 'draft', draftUpdatedAt: 2_000 } as any });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexClientMetadataPatch');
      expect(markOf(indexPackets(indexSocket).at(-1))).toBe(true);
      // A blob sent for the draft keeps carrying the mark for older phones.
      expect(await clientMetaOf(indexPackets(indexSocket).at(-1))).toMatchObject({ draftInput: 'draft', transcriptSyncDisabled: true });

      await provider.pushChange('session-2', { type: 'metadata_updated', metadata: {
        title: 'Created while opted out', provider: 'claude-code', workspaceId: '/opted-out', updatedAt: 3_000,
      } });
      expect(indexPackets(indexSocket).at(-1)?.session.sessionId).toBe('session-2');
      expect(markOf(indexPackets(indexSocket).at(-1))).toBe(true);

      // The column survives the round trip, so reconciliation can see which rows lack a transcript.
      const flaggedRow = indexPackets(indexSocket).filter(p => p.session?.sessionId === 'session-1').at(-1)!.session;
      const fetching = provider.fetchIndex!();
      const pageRequests = () => indexSocket.send.mock.calls.map(([p]) => JSON.parse(p as string)).filter(m => m.type === 'indexPageRequest');
      await vi.waitFor(() => expect(pageRequests()).toHaveLength(2));
      indexSocket.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: pageRequests().at(-1)!.requestId, mode: 'delta',
        entries: [{ entity: 'session', id: 'session-1', revision: 1, deleted: false, session: flaggedRow }], complete: true, cursor: 1 });
      const index = await fetching;
      expect(index.sessions.find(s => s.sessionId === 'session-1')?.transcriptSyncDisabled).toBe(true);

      // Enabled in Settings > Sync: the next publish of either kind states the clear explicitly.
      enabled.add('/opted-out');
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: false } });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexUpdate');
      expect(markOf(indexPackets(indexSocket).at(-1))).toBe(false);
      expect((await clientMetaOf(indexPackets(indexSocket).at(-1)))?.transcriptSyncDisabled).toBeUndefined();
      await publishBatch(provider, [baseSession({ workspaceId: '/opted-out', updatedAt: 4_000 })]);
      expect(markOf(indexPackets(indexSocket).at(-1))).toBe(false);

      // Disabled again: a patch alone must carry the change, not be suppressed as a no-op.
      enabled.delete('/opted-out');
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { draftInput: 'draft', draftUpdatedAt: 2_000 } as any });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexClientMetadataPatch');
      expect(markOf(indexPackets(indexSocket).at(-1))).toBe(true);
    } finally {
      provider.disconnectAll();
    }
  });

  it('reports each requested transcript upload, including a failed load, so a backfill is never assumed delivered', async () => {
    const { provider } = await createConnectedProvider();
    const outcomes: Array<[string, PushChangeOutcome]> = [];
    let failLoad = true;
    try {
      const sync = (ids: string[]) => provider.syncSessionsToIndex!(ids.map(id => baseSession({ id })) as never, {
        syncMessages: true,
        messageSyncRequests: ids.map(sessionId => ({ sessionId, sinceTimestamp: 0 })),
        getMessagesForSync: async () => { if (failLoad) throw new Error('database busy'); return new Map(); },
        onTranscriptSynced: (sessionId, outcome) => { outcomes.push([sessionId, outcome]); },
      });
      await sync(['owed-1']);
      await vi.waitFor(() => expect(outcomes).toHaveLength(1));
      expect(outcomes[0]).toEqual(['owed-1', expect.objectContaining({ published: false, retryable: true, reason: 'transcript load failed' })]);

      failLoad = false;
      await sync(['owed-1']);
      // Nothing stored past the requested point: nothing left to deliver.
      await vi.waitFor(() => expect(outcomes).toHaveLength(2));
      expect(outcomes[1]).toEqual(['owed-1', { published: true }]);
    } finally {
      provider.disconnectAll();
    }
  });

  it('re-checks project coverage before each queued transcript batch, so an exclusion stops what is still queued', async () => {
    const excluded = new Set<string>();
    // The main-process predicate: an owed session is "withheld" by id, but asked with '' it answers for the project alone.
    const { provider } = await createConnectedProvider({ isTranscriptSyncDisabled: (projectId, sessionId) => excluded.has(projectId) || sessionId === 'owed-1' });
    const outcomes: Array<[string, PushChangeOutcome]> = [];
    const loaded: string[][] = [];
    try {
      const ids = ['owed-1', 'owed-2', 'owed-3', 'owed-4', 'owed-5'];
      await provider.syncSessionsToIndex!(ids.map(id => baseSession({ id, workspaceId: '/p', updatedAt: Date.now() })) as never, {
        syncMessages: true,
        messageSyncRequests: ids.map(sessionId => ({ sessionId, sinceTimestamp: 0 })),
        getMessagesForSync: async requests => {
          loaded.push(requests.map(r => r.sessionId));
          excluded.add('/p'); // The user excludes the project while the first batch uploads.
          return new Map();
        },
        onTranscriptSynced: (sessionId, outcome) => { outcomes.push([sessionId, outcome]); },
      });
      await vi.waitFor(() => expect(outcomes).toHaveLength(5), { timeout: 3_000 });
      // The first batch, including the session whose own transcript is owed, went; the rest never loaded.
      expect(loaded).toEqual([['owed-1', 'owed-2', 'owed-3']]);
      expect(outcomes.slice(3)).toEqual([
        ['owed-4', expect.objectContaining({ published: false, retryable: true, reason: 'project no longer synced' })],
        ['owed-5', expect.objectContaining({ published: false, retryable: true, reason: 'project no longer synced' })],
      ]);
    } finally {
      provider.disconnectAll();
    }
  });

  /**
   * NIM-7546: `isExecuting: false` pushed during an index 1006 drop came back
   * `index publication deferred` and was never sent again, so the phone showed
   * the session running for hours.
   */
  it('resends an execution-state change deferred while the index was down once the index is usable again', async () => {
    const { provider, indexSocket } = await createConnectedProvider();
    try {
      await publishBatch(provider, [baseSession({ createdBySessionId: 'manager-1' })]);
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: true, updatedAt: 2_000 } });
      expect(indexPackets(indexSocket).at(-1)?.session.isExecuting).toBe(true);

      indexSocket.readyState = 3;
      indexSocket.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
      const deferred = await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: false, updatedAt: 3_000 } });
      expect(deferred).toMatchObject({ published: false, retryable: true });
      // A model-only change and an explicit manager clear made offline must survive too.
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { model: 'claude-code:opus', createdBySessionId: null } });

      await provider.reconnectIndex!();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
      const freshSocket = FakeWebSocket.instances.at(-1)!;
      freshSocket.open();
      await vi.waitFor(() => expect(indexPackets(freshSocket).at(-1)?.session).toMatchObject({ sessionId: 'session-1', isExecuting: false }), { timeout: 2_000 });
      expect(indexPackets(freshSocket).at(-1)?.session).toMatchObject({ model: 'claude-code:opus', createdBySessionId: null });
      expect(provider.getCachedIndexEntry?.('session-1')?.isExecuting).toBe(false);
    } finally {
      provider.disconnectAll();
    }
  });

  /**
   * GitHub #1901: a deleted session came back after an app restart. After a
   * restart no session room is open, and the delete was dropped before it
   * reached the index. These tests pin that a delete always reaches the server,
   * or waits and is sent later, and is never reported as published when it was not.
   */
  describe('session delete (GitHub #1901)', () => {
    const indexDeletes = (socket: FakeWebSocket) => socket.send.mock.calls
      .map(([payload]) => JSON.parse(payload as string))
      .filter((message) => message.type === 'indexDelete');

    /** Close the index socket as a dropped connection, then bring up a fresh one. */
    async function reconnectIndexSocket(provider: ReturnType<typeof createCollabV3Sync>): Promise<FakeWebSocket> {
      const before = FakeWebSocket.instances.length;
      await provider.reconnectIndex!();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(before));
      const fresh = FakeWebSocket.instances.at(-1)!;
      fresh.open();
      return fresh;
    }

    function dropIndexSocket(socket: FakeWebSocket): void {
      socket.readyState = 3;
      socket.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
    }

    it('sends the index delete for a session whose room was never opened (the state after a restart)', async () => {
      const { provider, indexSocket } = await createConnectedProvider();
      try {
        const outcome = await provider.pushChange('old-session', { type: 'session_deleted' });
        expect(outcome).toMatchObject({ published: true });
        expect(indexDeletes(indexSocket)).toEqual([{ type: 'indexDelete', sessionId: 'old-session' }]);
      } finally { provider.disconnectAll(); }
    });

    it('does not call a delete published while the index is down, and sends it once the index is back', async () => {
      const { provider, indexSocket } = await createConnectedProvider();
      try {
        // An open session room, so the old code reached its silent drop.
        const connecting = provider.connect('session-1');
        await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
        FakeWebSocket.instances[1].open();
        await connecting;

        dropIndexSocket(indexSocket);
        const outcome = await provider.pushChange('session-1', { type: 'session_deleted' });
        expect(outcome).toMatchObject({ published: false, retryable: true });

        const fresh = await reconnectIndexSocket(provider);
        await vi.waitFor(() => expect(indexDeletes(fresh)).toEqual([{ type: 'indexDelete', sessionId: 'session-1' }]), { timeout: 2_000 });
      } finally { provider.disconnectAll(); }
    });

    it('keeps a delete made while the index was down across an app restart', async () => {
      let saved: Record<string, number> = {};
      const pendingSessionDeletes = { load: () => saved, save: (next: Record<string, number>) => { saved = { ...next }; } };

      const first = await createConnectedProvider({ pendingSessionDeletes });
      dropIndexSocket(first.indexSocket);
      const outcome = await first.provider.pushChange('old-session', { type: 'session_deleted' });
      expect(outcome).toMatchObject({ published: false, retryable: true });
      expect(Object.keys(saved)).toEqual(['old-session']);
      first.provider.disconnectAll();

      // "Restart": a new provider, a new socket, the same saved list.
      FakeWebSocket.instances = [];
      const second = await createConnectedProvider({ pendingSessionDeletes });
      try {
        await vi.waitFor(() => expect(indexDeletes(second.indexSocket)).toEqual([{ type: 'indexDelete', sessionId: 'old-session' }]), { timeout: 2_000 });
        await vi.waitFor(() => expect(saved).toEqual({}));
      } finally { second.provider.disconnectAll(); }
    });

    it('does not delete a session that was created again with the same id after the delete was queued', async () => {
      let saved: Record<string, number> = {};
      const pendingSessionDeletes = { load: () => saved, save: (next: Record<string, number>) => { saved = { ...next }; } };
      const { provider, indexSocket } = await createConnectedProvider({ pendingSessionDeletes });
      try {
        dropIndexSocket(indexSocket);
        await provider.pushChange('session-1', { type: 'session_deleted' });
        expect(Object.keys(saved)).toEqual(['session-1']);
        // The delete was queued at fake time 10000. A create-shaped update stamped later is a new session.
        await provider.pushChange('session-1', {
          type: 'metadata_updated',
          metadata: { title: 'Back again', provider: 'claude-code', updatedAt: 20_000 },
        });
        expect(saved).toEqual({});

        const fresh = await reconnectIndexSocket(provider);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(indexDeletes(fresh)).toEqual([]);
      } finally { provider.disconnectAll(); }
    });

    it('keeps a waiting delete when an upload built before the delete arrives later', async () => {
      let saved: Record<string, number> = {};
      const pendingSessionDeletes = { load: () => saved, save: (next: Record<string, number>) => { saved = { ...next }; } };
      const { provider, indexSocket } = await createConnectedProvider({ pendingSessionDeletes });
      try {
        dropIndexSocket(indexSocket);
        await provider.pushChange('session-1', { type: 'session_deleted' });
        // Delete queued at fake time 10000; this create-shaped update was stamped before it.
        await provider.pushChange('session-1', {
          type: 'metadata_updated',
          metadata: { title: 'Stale copy', provider: 'claude-code', updatedAt: 5_000 },
        });
        expect(Object.keys(saved)).toEqual(['session-1']);

        const fresh = await reconnectIndexSocket(provider);
        await vi.waitFor(() => expect(indexDeletes(fresh)).toEqual([{ type: 'indexDelete', sessionId: 'session-1' }]), { timeout: 2_000 });
        expect(indexPackets(fresh).filter((packet) => packet.session?.sessionId === 'session-1')).toEqual([]);
      } finally { provider.disconnectAll(); }
    });

    it('keeps a waiting delete when the socket refuses the send, and clears it once a send succeeds', async () => {
      let saved: Record<string, number> = {};
      const pendingSessionDeletes = { load: () => saved, save: (next: Record<string, number>) => { saved = { ...next }; } };
      const { provider, indexSocket } = await createConnectedProvider({ pendingSessionDeletes });
      try {
        dropIndexSocket(indexSocket);
        await provider.pushChange('session-1', { type: 'session_deleted' });
        expect(Object.keys(saved)).toEqual(['session-1']);

        // The reconnect drain hits a socket that throws on send.
        const before = FakeWebSocket.instances.length;
        await provider.reconnectIndex!();
        await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(before));
        const failing = FakeWebSocket.instances.at(-1)!;
        failing.send.mockImplementation((payload: string) => {
          if (JSON.parse(payload).type === 'indexDelete') throw new Error('socket is closing');
        });
        failing.open();
        await vi.waitFor(() => expect(failing.send.mock.calls.some(([p]) => JSON.parse(p as string).type === 'indexDelete')).toBe(true), { timeout: 2_000 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(Object.keys(saved)).toEqual(['session-1']);

        // A socket that has started closing must not count as a send either.
        failing.send.mockReset();
        failing.readyState = 2;
        const closing = await provider.pushChange('session-1', { type: 'session_deleted' });
        expect(closing).toMatchObject({ published: false, retryable: true });
        expect(indexDeletes(failing)).toEqual([]);
        expect(Object.keys(saved)).toEqual(['session-1']);

        dropIndexSocket(failing);
        const healthy = await reconnectIndexSocket(provider);
        await vi.waitFor(() => expect(indexDeletes(healthy)).toEqual([{ type: 'indexDelete', sessionId: 'session-1' }]), { timeout: 2_000 });
        await vi.waitFor(() => expect(saved).toEqual({}));
      } finally { provider.disconnectAll(); }
    });
  });

  // NIM-7951: the mark's own column and its acknowledged mark-only frame.
  const allSent = (socket: FakeWebSocket) => socket.send.mock.calls.map(([p]) => JSON.parse(p as string) as Record<string, any>);
  const markFrames = (socket: FakeWebSocket) => allSent(socket).filter(m => m.type === 'indexTranscriptSyncBatch');
  let cursor = 100;
  /** Answer the provider's next page request on `socket` with these rows and, unless told otherwise, the batch capability. */
  async function answerFetch(provider: ReturnType<typeof createCollabV3Sync>, socket: FakeWebSocket, entries: Array<Record<string, any>>, supports = true) {
    const before = allSent(socket).filter(m => m.type === 'indexPageRequest').length;
    const fetching = provider.fetchIndex!();
    await vi.waitFor(() => expect(allSent(socket).filter(m => m.type === 'indexPageRequest').length).toBeGreaterThan(before));
    const request = allSent(socket).filter(m => m.type === 'indexPageRequest').at(-1)!;
    socket.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: request.requestId, mode: request.mode, complete: true, cursor: ++cursor,
      entries: entries.map(session => ({ entity: 'session', id: session.sessionId, revision: ++cursor, deleted: false, session })),
      ...(supports ? { supportsTranscriptSyncBatch: true } : {}) });
    return fetching;
  }
  /** Wire rows as the server would return them, built by publishing through the provider itself. */
  async function serverRows(provider: ReturnType<typeof createCollabV3Sync>, socket: FakeWebSocket, sessions: Array<Record<string, any>>) {
    await publishBatch(provider, sessions);
    const last = indexPackets(socket).at(-1)!;
    return (last.sessions ?? [last.session]) as Array<Record<string, any>>;
  }

  it('on a connection that never advertises the capability a mark-only publish sends nothing, not even after another read', async () => {
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => true });
    try {
      await answerFetch(provider, indexSocket, [], false);
      const sentBefore = allSent(indexSocket).length;
      const outcome = await provider.syncSessionsToIndex!([baseSession()] as never, { syncMessages: false, markOnly: true });
      await answerFetch(provider, indexSocket, [], false);
      await Promise.resolve();
      expect(outcome).toMatchObject({ published: false });
      expect(markFrames(indexSocket)).toEqual([]);
      expect(indexPackets(indexSocket).slice(sentBefore)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { provider.disconnectAll(); }
  });

  it('sends mark-only publishes of one task as one frame with no blob, omitting rows another desktop hosts', async () => {
    let excluded = false;
    const { provider, indexSocket } = await createConnectedProvider({
      isTranscriptSyncDisabled: () => excluded,
      deviceInfo: { deviceId: 'desk-1', name: 'Desk', type: 'desktop', platform: 'macos', connectedAt: 1, lastActiveAt: 1 },
    });
    try {
      await answerFetch(provider, indexSocket, []);
      const rows = await serverRows(provider, indexSocket, ['a', 'b', 'c'].map(id => baseSession({ id, hostDeviceId: id === 'c' ? 'desk-2' : 'desk-1' })));
      await answerFetch(provider, indexSocket, rows);
      excluded = true;
      const writesBefore = indexPackets(indexSocket).length;
      // Settlements reported in one loop, each a separate call, as reconcile makes them.
      for (const id of ['a', 'b', 'c']) void provider.syncSessionsToIndex!([baseSession({ id, hostDeviceId: id === 'c' ? 'desk-2' : 'desk-1' })] as never, { syncMessages: false, markOnly: true });
      await vi.waitFor(() => expect(markFrames(indexSocket)).toHaveLength(1));
      expect(markFrames(indexSocket)[0].updates).toEqual([
        { sessionId: 'a', transcriptSyncDisabled: true }, { sessionId: 'b', transcriptSyncDisabled: true },
      ]);
      expect(indexPackets(indexSocket)).toHaveLength(writesBefore);
    } finally { provider.disconnectAll(); }
  });

  it('after a socket lost before the ack, re-sends only the rows the reconnect delta shows still divergent', async () => {
    let excluded = false;
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded });
    try {
      await answerFetch(provider, indexSocket, []);
      const [rowA, rowB] = await serverRows(provider, indexSocket, [baseSession({ id: 'a' }), baseSession({ id: 'b' })]);
      expect(rowA.transcriptSyncDisabled).toBe(false);
      await answerFetch(provider, indexSocket, [rowA, rowB]);

      excluded = true;
      await provider.syncSessionsToIndex!([baseSession({ id: 'a' }), baseSession({ id: 'b' })] as never, { syncMessages: false, markOnly: true });
      await vi.waitFor(() => expect(markFrames(indexSocket)).toHaveLength(1));

      // The socket goes before any ack. The reconnect delta shows 'a' landed and 'b' did not.
      await provider.reconnectIndex?.();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
      const fresh = FakeWebSocket.instances.at(-1)!;
      fresh.open();
      await answerFetch(provider, fresh, [{ ...rowA, transcriptSyncDisabled: true }]);
      await vi.waitFor(() => expect(markFrames(fresh)).toHaveLength(1));
      expect(markFrames(fresh)[0].updates).toEqual([{ sessionId: 'b', transcriptSyncDisabled: true }]);

      // Acknowledged: a further caught-up read sends nothing.
      fresh.receive({ type: 'indexTranscriptSyncAck', requestId: markFrames(fresh)[0].requestId, updatedCount: 1 });
      await answerFetch(provider, fresh, [{ ...rowB, transcriptSyncDisabled: true }]);
      await Promise.resolve();
      expect(markFrames(fresh)).toHaveLength(1);
    } finally { provider.disconnectAll(); }
  });

  it('treats an error carrying the frame id, or update_required, as the end of that request: nothing is handed back', async () => {
    let excluded = false;
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded });
    try {
      await answerFetch(provider, indexSocket, []);
      const [rowA, rowB] = await serverRows(provider, indexSocket, [baseSession({ id: 'a' }), baseSession({ id: 'b' })]);
      await answerFetch(provider, indexSocket, [rowA, rowB]);
      excluded = true;
      await provider.syncSessionsToIndex!([baseSession({ id: 'a' })] as never, { syncMessages: false, markOnly: true });
      await vi.waitFor(() => expect(markFrames(indexSocket)).toHaveLength(1));
      indexSocket.receive({ type: 'error', code: 'invalid_transcript_sync_batch', message: 'bad', requestId: markFrames(indexSocket)[0].requestId });
      await provider.syncSessionsToIndex!([baseSession({ id: 'b' })] as never, { syncMessages: false, markOnly: true });
      await vi.waitFor(() => expect(markFrames(indexSocket)).toHaveLength(2));
      indexSocket.receive({ type: 'error', code: 'update_required', message: 'update' });

      // Both rows are still divergent on the server, but a reconnect does not replay ended requests; the next sync pass decides.
      await provider.reconnectIndex?.();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
      const fresh = FakeWebSocket.instances.at(-1)!;
      fresh.open();
      await answerFetch(provider, fresh, []);
      await Promise.resolve();
      expect(markFrames(fresh)).toEqual([]);
    } finally { provider.disconnectAll(); }
  });

  it('suppresses a repeat after a settled flip, and treats a row from before the column as unmarked', async () => {
    let excluded = false;
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded });
    try {
      await answerFetch(provider, indexSocket, []);
      const [row] = await serverRows(provider, indexSocket, [baseSession()]);
      const { transcriptSyncDisabled: _omitted, ...legacy } = row;
      await answerFetch(provider, indexSocket, [legacy]);
      const before = indexPackets(indexSocket).length;
      // NULL on the server and false here are the same: an upgrade sends nothing.
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { updatedAt: 2_000 } });
      expect(indexPackets(indexSocket)).toHaveLength(before);

      excluded = true;
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { updatedAt: 3_000 } });
      expect(indexPackets(indexSocket).at(-1)).toMatchObject({ type: 'indexClientMetadataPatch', patch: { transcriptSyncDisabled: true } });
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { updatedAt: 4_000 } });
      expect(indexPackets(indexSocket)).toHaveLength(before + 1);
    } finally { provider.disconnectAll(); }
  });

  it('a multi-row publish keeps the cached phone draft and pending prompt the server still holds', async () => {
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider();
    try {
      await answerFetch(provider, indexSocket, []);
      const [row] = await serverRows(provider, indexSocket, [baseSession()]);
      const { encryptClientMetadata } = await import('../sessionClientMetadata');
      const phoneBlob = await encryptClientMetadata({ draftInput: 'typed on the phone', draftUpdatedAt: 5, hasPendingPrompt: true }, encryptionKey, 'session-1');
      await answerFetch(provider, indexSocket, [{ ...row, ...phoneBlob }]);

      // The database load reads no draft; a batch frame's blob is dropped by the server anyway.
      await publishBatch(provider, [baseSession({ updatedAt: 2_000 }), baseSession({ id: 'session-2' })]);
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexBatchUpdate');
      expect(provider.getCachedIndexEntry?.('session-1')).toMatchObject({ draftInput: 'typed on the phone', hasPendingPrompt: true });

      // The next full update builds its blob from the cache, so the phone's draft goes out intact.
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: true } });
      const sent = indexPackets(indexSocket).at(-1)!.session;
      expect(JSON.parse(await decrypt(sent.encryptedClientMetadata, sent.clientMetadataIv, encryptionKey)))
        .toMatchObject({ draftInput: 'typed on the phone', hasPendingPrompt: true });
    } finally { provider.disconnectAll(); }
  });

  // Review round 1 (NIM-7951).
  /** Holds every crypto.subtle.encrypt after the first `pass` calls until released, so a row can arrive mid-publish. */
  function holdEncryption(pass: number) {
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    let calls = 0;
    let held = 0;
    let release: () => void = () => {};
    let gate = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      if (++calls > pass) { held++; await gate; }
      return original(...args);
    });
    return {
      held: () => held,
      release() { const open = release; gate = new Promise<void>(resolve => { release = resolve; }); held = 0; open(); },
      restore() { release(); spy.mockRestore(); },
    };
  }
  const cachedRow = (provider: { getCachedIndexEntry?(id: string): unknown }) => provider.getCachedIndexEntry?.('session-1') as CachedSessionIndex | undefined;
  async function phoneRow(row: Record<string, any>, blob: Record<string, unknown>, key: CryptoKey, updatedAt: number) {
    const { encryptClientMetadata } = await import('../sessionClientMetadata');
    const { transcriptSyncDisabled: _t, ...rest } = row;
    return { ...rest, updatedAt, ...(await encryptClientMetadata(blob, key, row.sessionId)) };
  }

  it('R2: a mark requested while disconnected, or before the capability is read, never becomes a full-row publish', async () => {
    let excluded = false;
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded });
    try {
      await answerFetch(provider, indexSocket, []);
      const [rowA, rowB] = await serverRows(provider, indexSocket, [baseSession({ id: 'a', metadata: { phase: 'old' } }), baseSession({ id: 'b' })]);
      await answerFetch(provider, indexSocket, [rowA, rowB]);
      excluded = true;
      // The socket drops; a settlement or exclusion asks for marks meanwhile, including a row the server will no longer have.
      indexSocket.readyState = 3;
      indexSocket.onclose?.({ code: 1006 } as CloseEvent);
      await provider.syncSessionsToIndex!([baseSession({ id: 'a', metadata: { phase: 'old' } }), baseSession({ id: 'b' })] as never, { syncMessages: false, markOnly: true });
      await provider.reconnectIndex?.();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
      const fresh = FakeWebSocket.instances.at(-1)!;
      fresh.open();
      // Connected, capability not read yet: still no full-row publish.
      await provider.syncSessionsToIndex!([baseSession({ id: 'a', metadata: { phase: 'old' } })] as never, { syncMessages: false, markOnly: true });
      await Promise.resolve();
      expect(indexPackets(fresh)).toEqual([]);
      // Caught up: 'b' was deleted remotely (a tombstone in the delta), 'a' is still unmarked.
      const before = allSent(fresh).filter(m => m.type === 'indexPageRequest').length;
      const fetching = provider.fetchIndex!();
      await vi.waitFor(() => expect(allSent(fresh).filter(m => m.type === 'indexPageRequest').length).toBeGreaterThan(before));
      const request = allSent(fresh).filter(m => m.type === 'indexPageRequest').at(-1)!;
      fresh.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: request.requestId, mode: request.mode, complete: true, cursor: ++cursor,
        supportsTranscriptSyncBatch: true, entries: [{ entity: 'session', id: 'b', revision: ++cursor, deleted: true, removalReason: 'deleted' }] });
      await fetching;
      await vi.waitFor(() => expect(markFrames(fresh)).toHaveLength(1));
      expect(markFrames(fresh)[0].updates).toEqual([{ sessionId: 'a', transcriptSyncDisabled: true }]);
      expect(indexPackets(fresh)).toEqual([]);
    } finally { provider.disconnectAll(); }
  });

  it('R3: a phone row applied during a multi-row publish is not reverted in the cache', async () => {
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider();
    try {
      await answerFetch(provider, indexSocket, []);
      const [row] = await serverRows(provider, indexSocket, [baseSession()]);
      await answerFetch(provider, indexSocket, [await phoneRow(row, { draftInput: 'old', draftUpdatedAt: 1 }, encryptionKey, 1_000)]);
      const incoming = await phoneRow(row, { draftInput: 'new phone draft', draftUpdatedAt: 9, hasPendingPrompt: true }, encryptionKey, 1_500);
      const holding = holdEncryption(2);
      const publishing = publishBatch(provider, [baseSession({ updatedAt: 2_000 }), baseSession({ id: 'session-2' })]);
      await vi.waitFor(() => expect(holding.held()).toBeGreaterThan(0));
      indexSocket.receive({ type: 'indexBroadcast', session: incoming });
      await vi.waitFor(() => expect(cachedRow(provider)?.draftInput).toBe('new phone draft'));
      holding.restore();
      await publishing;
      expect(provider.getCachedIndexEntry?.('session-1')).toMatchObject({ draftInput: 'new phone draft', draftUpdatedAt: 9, hasPendingPrompt: true });
    } finally { provider.disconnectAll(); }
  });

  it('R3: a single-row blob built from a superseded cache entry is rebuilt once, and left for the next pass if superseded again', async () => {
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider();
    try {
      await answerFetch(provider, indexSocket, []);
      const [row] = await serverRows(provider, indexSocket, [baseSession()]);
      await answerFetch(provider, indexSocket, [await phoneRow(row, { draftInput: 'A', draftUpdatedAt: 1 }, encryptionKey, 1_000)]);
      const local = { ...baseSession({ updatedAt: 2_000 }), metadata: { phase: 'planning' } };
      const [rowB, rowC, rowD] = await Promise.all([['B', 2, 1_100], ['C', 3, 1_200], ['D', 4, 1_300]].map(([draftInput, draftUpdatedAt, at]) =>
        phoneRow(row, { draftInput, draftUpdatedAt }, encryptionKey, at as number)));

      // Superseded once: the rebuilt blob carries the phone's newer draft, never the stale one.
      let holding = holdEncryption(1);
      const sentBefore = indexPackets(indexSocket).length;
      let publishing = publishBatch(provider, [local]);
      await vi.waitFor(() => expect(holding.held()).toBeGreaterThan(0));
      indexSocket.receive({ type: 'indexBroadcast', session: rowB });
      await vi.waitFor(() => expect(cachedRow(provider)?.draftInput).toBe('B'));
      holding.restore();
      expect((await publishing).published).toBe(true);
      const sent = indexPackets(indexSocket).slice(sentBefore);
      expect(sent).toHaveLength(1);
      expect(JSON.parse(await decrypt(sent[0].session.encryptedClientMetadata, sent[0].session.clientMetadataIv, encryptionKey)))
        .toMatchObject({ draftInput: 'B', phase: 'planning' });

      // Superseded during the rebuild too: nothing is sent; the next ordinary pass picks the row up.
      holding = holdEncryption(1);
      const sentBefore2 = indexPackets(indexSocket).length;
      publishing = publishBatch(provider, [{ ...local, updatedAt: 3_000, metadata: { phase: 'validating' } }]);
      await vi.waitFor(() => expect(holding.held()).toBeGreaterThan(0));
      indexSocket.receive({ type: 'indexBroadcast', session: rowC });
      await vi.waitFor(() => expect(cachedRow(provider)?.draftInput).toBe('C'));
      holding.release();
      await vi.waitFor(() => expect(holding.held()).toBeGreaterThan(0));
      indexSocket.receive({ type: 'indexBroadcast', session: rowD });
      await vi.waitFor(() => expect(cachedRow(provider)?.draftInput).toBe('D'));
      holding.restore();
      const outcome = await publishing;
      expect(outcome).toMatchObject({ published: false, retryable: true });
      expect(indexPackets(indexSocket).slice(sentBefore2)).toEqual([]);
    } finally { provider.disconnectAll(); }
  });

  it('R1: a single-row publish whose only change is the mark sends no blob', async () => {
    let excluded = false;
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded });
    try {
      await answerFetch(provider, indexSocket, []);
      const [row] = await serverRows(provider, indexSocket, [baseSession({ metadata: { phase: 'planning' } })]);
      await answerFetch(provider, indexSocket, [await phoneRow(row, { phase: 'planning', draftInput: 'phone', draftUpdatedAt: 3, hasBeenNamed: true }, encryptionKey, 1_000)]);
      excluded = true;
      await publishBatch(provider, [baseSession({ metadata: { phase: 'planning' } })]);
      const sent = indexPackets(indexSocket).at(-1)!.session;
      expect(sent.transcriptSyncDisabled).toBe(true);
      expect(sent.encryptedClientMetadata).toBeUndefined();
    } finally { provider.disconnectAll(); }
  });

  it('R2 remainder: a mark-only call waits for this connection\'s caught-up read and is judged by it, not by the caller\'s host', async () => {
    let excluded = false;
    const desk = { deviceId: 'desk-1', name: 'Desk', type: 'desktop' as const, platform: 'macos', connectedAt: 1, lastActiveAt: 1 };
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded, deviceInfo: desk });
    try {
      await answerFetch(provider, indexSocket, []);
      const [mine] = await serverRows(provider, indexSocket, [baseSession({ id: 'a', hostDeviceId: 'desk-1' })]);
      const [theirs] = await serverRows(provider, indexSocket, [baseSession({ id: 'a', hostDeviceId: 'desk-2' })]);
      await answerFetch(provider, indexSocket, [mine]);
      excluded = true;
      indexSocket.readyState = 3;
      indexSocket.onclose?.({ code: 1006 } as CloseEvent);
      await provider.syncSessionsToIndex!([baseSession({ id: 'a', hostDeviceId: 'desk-1' })] as never, { syncMessages: false, markOnly: true });
      await provider.reconnectIndex?.();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
      const fresh = FakeWebSocket.instances.at(-1)!;
      fresh.open();
      const requests = () => allSent(fresh).filter(m => m.type === 'indexPageRequest');
      const before = requests().length;
      const fetching = provider.fetchIndex!();
      await vi.waitFor(() => expect(requests().length).toBeGreaterThan(before));
      const first = requests().at(-1)!;
      // First page: capable, but the read is not complete.
      fresh.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: first.requestId, mode: first.mode, complete: false, cursor: ++cursor,
        nextPageToken: 'next', supportsTranscriptSyncBatch: true, entries: [] });
      await vi.waitFor(() => expect(requests().length).toBeGreaterThan(before + 1));
      // Same id again, with the caller's stale host attribution, while the next page is pending.
      await provider.syncSessionsToIndex!([baseSession({ id: 'a', hostDeviceId: 'desk-1' })] as never, { syncMessages: false, markOnly: true });
      await Promise.resolve(); await Promise.resolve();
      expect(markFrames(fresh)).toEqual([]);
      // The last page shows another desktop hosts the row: nothing is sent at all.
      const last = requests().at(-1)!;
      fresh.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: last.requestId, mode: last.mode, complete: true, cursor: ++cursor,
        supportsTranscriptSyncBatch: true, entries: [{ entity: 'session', id: 'a', revision: ++cursor, deleted: false, session: theirs }] });
      await fetching;
      await Promise.resolve(); await Promise.resolve();
      expect(markFrames(fresh)).toEqual([]);
      expect(indexPackets(fresh)).toEqual([]);
    } finally { provider.disconnectAll(); }
  });

  it('R8: an explicit clear right after this desktop\'s own acked mark is sent, though the mirror still reads false', async () => {
    let excluded = false;
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded });
    try {
      await answerFetch(provider, indexSocket, []);
      const [row] = await serverRows(provider, indexSocket, [baseSession({ id: 'a' })]);
      await answerFetch(provider, indexSocket, [row]);
      excluded = true;
      await provider.syncSessionsToIndex!([baseSession({ id: 'a' })] as never, { syncMessages: false, markOnly: true });
      await vi.waitFor(() => expect(markFrames(indexSocket)).toHaveLength(1));
      indexSocket.receive({ type: 'indexTranscriptSyncAck', requestId: markFrames(indexSocket)[0].requestId, updatedCount: 1 });
      // Re-included before any further read: the mirror still says false, the server says true.
      excluded = false;
      await provider.syncSessionsToIndex!([baseSession({ id: 'a' })] as never, { syncMessages: false, markOnly: true });
      await vi.waitFor(() => expect(markFrames(indexSocket)).toHaveLength(2));
      expect(markFrames(indexSocket)[1].updates).toEqual([{ sessionId: 'a', transcriptSyncDisabled: false }]);
    } finally { provider.disconnectAll(); }
  });

  it('R7: a live patch whose only change is the mark carries the top-level field and no blob', async () => {
    let excluded = false;
    const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled: () => excluded });
    try {
      await publishBatch(provider, [baseSession({ metadata: { phase: 'planning', draftInput: 'phone draft', draftUpdatedAt: 5 } })]);
      expect(indexPackets(indexSocket).at(-1)?.session.encryptedClientMetadata).toBeDefined();
      const sent = indexPackets(indexSocket).length;
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { updatedAt: 1_010 } });
      expect(indexPackets(indexSocket)).toHaveLength(sent);
      excluded = true;
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { updatedAt: 1_020 } });
      const patch = indexPackets(indexSocket).at(-1)!;
      expect(patch.type).toBe('indexClientMetadataPatch');
      expect(patch.patch.transcriptSyncDisabled).toBe(true);
      expect(patch.patch.encryptedClientMetadata).toBeUndefined();
    } finally { provider.disconnectAll(); }
  });

  it('R4: a row arriving with no blob keeps the stored mark; a blob without the key clears it', async () => {
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider();
    try {
      await answerFetch(provider, indexSocket, []);
      const [row] = await serverRows(provider, indexSocket, [baseSession()]);
      await answerFetch(provider, indexSocket, [{ ...row, transcriptSyncDisabled: true }]);
      expect(cachedRow(provider)?.transcriptSyncDisabled).toBe(true);
      const { transcriptSyncDisabled: _t, encryptedClientMetadata: _b, clientMetadataIv: _i, ...bare } = row;
      indexSocket.receive({ type: 'indexBroadcast', session: { ...bare, updatedAt: 1_500 } });
      await vi.waitFor(() => expect(provider.getCachedIndexEntry?.('session-1')?.updatedAt).toBe(1_500));
      expect(cachedRow(provider)?.transcriptSyncDisabled).toBe(true);
      indexSocket.receive({ type: 'indexBroadcast', session: await phoneRow(row, { draftInput: 'x' }, encryptionKey, 1_600) });
      await vi.waitFor(() => expect(provider.getCachedIndexEntry?.('session-1')?.updatedAt).toBe(1_600));
      expect(cachedRow(provider)?.transcriptSyncDisabled).toBe(false);
    } finally { provider.disconnectAll(); }
  });
});
