// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asPersonalJwt, asPersonalMemberId } from '../../auth/jwtScopes';

import { createCollabV3Sync } from '../CollabV3Sync';
import { clearStableCiphertextCache } from '../stableCiphertext';
import { decrypt } from '../collabV3Crypto';
import type { IndexPublishOutcome, PushChangeOutcome } from '../types';
import { createProjectConfigSync } from '../../../../electron/src/main/services/sync/projectConfigSync';
import { selectIndexOnlyRepublish } from '../../../../electron/src/main/services/sync/indexOnlyRepublish';
import { FakeWebSocket, baseSession, createConnectedProvider, createIndexServer, indexPackets, jwtFor, publishBatch } from './indexServerModel';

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


/** What the last `reconcileMarks` publish reported; the host schedules its rerun from `markRepair`. */
let lastPassOutcome: IndexPublishOutcome | undefined;

/** One reconcile pass as SyncManager runs it: a real fetch, the real selector, then a mark-only publish of what it selected. */
async function reconcileMarks(
  provider: ReturnType<typeof createCollabV3Sync>,
  local: Array<Record<string, any>>,
  enabled: ReadonlySet<string>,
): Promise<string[]> {
  const index = await provider.fetchIndex!();
  const { sessionIds } = selectIndexOnlyRepublish(index, path => enabled.has(path), Date.now());
  const selected = local.filter(row => sessionIds.has(row.id));
  lastPassOutcome = selected.length ? await provider.syncSessionsToIndex!(selected as never, { syncMessages: false, markOnly: true }) as IndexPublishOutcome : undefined;
  return [...sessionIds].sort();
}

/** A pass for marked rows of an enabled project: reconcile republishes them in full (selectSessionsForIndexSync, NIM-7545), after a read. */
async function republishAfterRead(provider: ReturnType<typeof createCollabV3Sync>, rows: Array<Record<string, any>>): Promise<IndexPublishOutcome> {
  await provider.fetchIndex!();
  return lastPassOutcome = await provider.syncSessionsToIndex!(rows as never, { syncMessages: false }) as IndexPublishOutcome;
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
   * NIM-7545: a session in a project the user did not enable stays listed on
   * the phone, but its transcript is withheld, so every index publish has to
   * say so -- bulk, full update, patch, and first-sight -- and stop saying so
   * once the project is enabled.
   */
  it('marks sessions of a project not enabled for sync on every publish path, and clears the mark once enabled', async () => {
    const enabled = new Set<string>();
    const { provider, indexSocket, encryptionKey } = await createConnectedProvider({
      isTranscriptSyncDisabled: projectId => !enabled.has(projectId),
    });
    const clientMetaOf = async (packet: Record<string, any> | undefined) => {
      const body = packet?.session ?? packet?.patch;
      if (!body?.encryptedClientMetadata) return {};
      return JSON.parse(await decrypt(body.encryptedClientMetadata, body.clientMetadataIv, encryptionKey));
    };
    try {
      await publishBatch(provider, [baseSession({ workspaceId: '/opted-out' })]);
      expect(await clientMetaOf(indexPackets(indexSocket).at(-1))).toMatchObject({ transcriptSyncDisabled: true });

      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: true } });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexUpdate');
      expect(await clientMetaOf(indexPackets(indexSocket).at(-1))).toMatchObject({ transcriptSyncDisabled: true });

      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { draftInput: 'draft', draftUpdatedAt: 2_000 } as any });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexClientMetadataPatch');
      expect(await clientMetaOf(indexPackets(indexSocket).at(-1))).toMatchObject({ transcriptSyncDisabled: true });

      await provider.pushChange('session-2', { type: 'metadata_updated', metadata: {
        title: 'Created while opted out', provider: 'claude-code', workspaceId: '/opted-out', updatedAt: 3_000,
      } });
      expect(indexPackets(indexSocket).at(-1)?.session.sessionId).toBe('session-2');
      expect(await clientMetaOf(indexPackets(indexSocket).at(-1))).toMatchObject({ transcriptSyncDisabled: true });

      // The flag survives the round trip, so reconciliation can see which rows lack a transcript.
      const flaggedRow = indexPackets(indexSocket).filter(p => p.session?.sessionId === 'session-1').at(-1)!.session;
      const fetching = provider.fetchIndex!();
      const pageRequests = () => indexSocket.send.mock.calls.map(([p]) => JSON.parse(p as string)).filter(m => m.type === 'indexPageRequest');
      await vi.waitFor(() => expect(pageRequests()).toHaveLength(2));
      indexSocket.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: pageRequests().at(-1)!.requestId, mode: 'delta',
        entries: [{ entity: 'session', id: 'session-1', revision: 1, deleted: false, session: flaggedRow }], complete: true, cursor: 1 });
      const index = await fetching;
      expect(index.sessions.find(s => s.sessionId === 'session-1')?.transcriptSyncDisabled).toBe(true);

      // Enabled in Settings > Sync: the next publish of either kind drops the mark.
      enabled.add('/opted-out');
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { isExecuting: false } });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexUpdate');
      expect((await clientMetaOf(indexPackets(indexSocket).at(-1))).transcriptSyncDisabled).toBeUndefined();
      await publishBatch(provider, [baseSession({ workspaceId: '/opted-out', updatedAt: 4_000 })]);
      expect((await clientMetaOf(indexPackets(indexSocket).at(-1))).transcriptSyncDisabled).toBeUndefined();

      // Disabled again: a patch alone must carry the change, not be suppressed as a no-op.
      enabled.delete('/opted-out');
      await provider.pushChange('session-1', { type: 'metadata_updated', metadata: { draftInput: 'draft', draftUpdatedAt: 2_000 } as any });
      expect(indexPackets(indexSocket).at(-1)?.type).toBe('indexClientMetadataPatch');
      expect(await clientMetaOf(indexPackets(indexSocket).at(-1))).toMatchObject({ transcriptSyncDisabled: true });
    } finally {
      provider.disconnectAll();
    }
  });

  describe('withheld mark against a server that refuses writes (NIM-7951 review 2)', () => {
    const marks = async (server: ReturnType<typeof createIndexServer>, ids: string[]) => Promise.all(ids.map(id => server.markOf(id)));

    it('repairs exactly the marks the write budget refused once the window resets, then selects nothing', async () => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      const rows = ['r1', 'r2', 'r3', 'r4'].map(id => baseSession({ id, workspaceId: '/p' }));
      try {
        await publishBatch(provider, rows);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);

        enabled.delete('/p');
        // Live traffic already spent most of this socket's minute.
        server.spendBudget(indexSocket, 1_198);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual(['r1', 'r2', 'r3', 'r4']);
        // The host learns it must come back: patches sent are unconfirmed until a later read.
        expect(lastPassOutcome?.markRepair).toMatchObject({ sent: 4, deferred: 0 });
        await vi.advanceTimersByTimeAsync(0);
        const first = await marks(server, rows.map(row => row.id));
        const refusedIds = rows.map(row => row.id).filter((_, i) => first[i] !== true);
        expect(refusedIds.length).toBeGreaterThanOrEqual(2);
        expect(server.refused.length).toBeGreaterThan(0);
        // After write_rate_limited, a pass inside the same window sends no mark change for the server to drop.
        const inWindow = indexPackets(indexSocket).length;
        await reconcileMarks(provider, rows, enabled);
        expect(indexPackets(indexSocket).slice(inWindow).filter(packet => packet.type === 'indexClientMetadataPatch')).toEqual([]);

        const reset = Date.now() + 60_000;
        await vi.advanceTimersByTimeAsync(61_000);
        await reconcileMarks(provider, rows, enabled);
        const repaired = server.stored.filter(write => write.at >= reset && write.blob).map(write => write.sessionId).sort();
        expect(repaired).toEqual(refusedIds);
        expect(await marks(server, rows.map(row => row.id))).toEqual([true, true, true, true]);
        const before = indexPackets(indexSocket).length;
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);
        expect(indexPackets(indexSocket).slice(before)).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it('retries a refused clearing of the mark with a blob, even an empty one, until the server holds no mark', async () => {
      const enabled = new Set<string>();
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      // No token usage, phase, tags or draft: clearing the mark leaves an empty blob.
      const row = baseSession({ id: 'empty', workspaceId: '/p' });
      try {
        await publishBatch(provider, [row]);
        await provider.fetchIndex!();
        expect(await server.markOf('empty')).toBe(true);

        enabled.add('/p');
        server.spendBudget(indexSocket, 1_200);
        // Reconcile's republish after the backfill settles: one row, index only. The row goes without a
        // blob; the clearing goes as a blob-only patch, and both are refused.
        await provider.syncSessionsToIndex!([{ ...row, updatedAt: 2_000 }] as never, { syncMessages: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(server.refused.map(write => write.type)).toEqual(['indexUpdate', 'indexClientMetadataPatch']);
        expect(await server.markOf('empty')).toBe(true);

        // The next pass, after the window: the server still lists the mark, so the clearing goes again, with a blob.
        const reset = Date.now() + 60_000;
        await vi.advanceTimersByTimeAsync(61_000);
        await republishAfterRead(provider, [{ ...row, updatedAt: 2_000 }]);
        expect(server.stored.filter(write => write.at >= reset && write.sessionId === 'empty' && write.blob)).toHaveLength(1);
        expect(await server.blobOf('empty')).toEqual({});
        expect((await republishAfterRead(provider, [{ ...row, updatedAt: 2_000 }])).markRepair).toBeUndefined();
      } finally {
        provider.disconnectAll();
      }
    });

    it('repairs marks whose packets were lost with the socket after send returned, once the index reconnects', async () => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      const rows = ['r1', 'r2'].map(id => baseSession({ id, workspaceId: '/p' }));
      try {
        await publishBatch(provider, rows);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);

        enabled.delete('/p');
        await provider.fetchIndex!();
        server.loseTraffic(true);
        expect((await publishBatch(provider, rows)).markRepair).toMatchObject({ sent: 2 });
        expect(await marks(server, ['r1', 'r2'])).toEqual([undefined, undefined]);

        indexSocket.readyState = 3;
        indexSocket.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent);
        server.loseTraffic(false);
        const count = FakeWebSocket.instances.length;
        await provider.reconnectIndex!();
        await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(count));
        const fresh = FakeWebSocket.instances.at(-1)!;
        server.attach(fresh);
        fresh.open();

        // The rerun the host scheduled from that outcome: a read shows both unmarked, so both are patched again.
        await vi.advanceTimersByTimeAsync(61_000);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual(['r1', 'r2']);
        expect(await marks(server, ['r1', 'r2'])).toEqual([true, true]);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it('keeps a live draft, phase, tags and context on the server through a multi-row mark change, including one racing the bulk build', async () => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      // The database snapshot a reconcile loads: no draft column, no live context.
      const rows = ['r1', 'r2', 'r3'].map(id => baseSession({ id, workspaceId: '/p' }));
      const live = { draftInput: 'typed on the desktop', draftUpdatedAt: 2_000, phase: 'validating', tags: ['ship'], currentContext: { tokens: 10, contextWindow: 100 } };
      try {
        await publishBatch(provider, rows);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);
        await provider.pushChange('r1', { type: 'metadata_updated', metadata: live as any });
        expect(await server.blobOf('r1')).toMatchObject(live);

        enabled.delete('/p');
        // Hold the bulk build's first encryption open so a live patch to r2 lands while it builds.
        let release: () => void = () => {};
        const held = new Promise<void>(resolve => { release = resolve; });
        const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
        let calls = 0;
        const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: any[]) => {
          if (++calls === 1) await held;
          return realEncrypt(args[0], args[1], args[2]);
        });
        clearStableCiphertextCache();
        const bulk = provider.syncSessionsToIndex!(rows.map(row => ({ ...row, updatedAt: 3_000 })) as never, { syncMessages: false });
        await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
        await provider.pushChange('r2', { type: 'metadata_updated', metadata: { draftInput: 'typed during the bulk build', draftUpdatedAt: 3_500 } as any });
        release();
        await bulk;
        spy.mockRestore();
        // r1's live patch went out after the last read, so the bulk left it for the next pass. r2's racing live
        // patch carried the mark itself (the live path asks the predicate).
        expect(await reconcileMarks(provider, rows, enabled)).toEqual(['r1']);

        expect(await server.blobOf('r1')).toEqual({ ...live, transcriptSyncDisabled: true });
        expect(await server.blobOf('r2')).toMatchObject({ draftInput: 'typed during the bulk build', transcriptSyncDisabled: true });
        expect(await server.markOf('r3')).toBe(true);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it('sends at most 300 mark changes a minute, leaves the rest of the budget to live writes, and finishes the remainder unprompted', async () => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      const rows = Array.from({ length: 305 }, (_, i) => baseSession({ id: `r${i}`, workspaceId: '/p' }));
      const ids = rows.map(row => row.id);
      try {
        await publishBatch(provider, rows);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);

        enabled.delete('/p');
        // Other traffic already spent 899 writes this minute; 300 marks leave one for the user.
        server.spendBudget(indexSocket, 899);
        const before = indexPackets(indexSocket).length;
        expect(await reconcileMarks(provider, rows, enabled)).toHaveLength(305);
        expect(indexPackets(indexSocket).slice(before).filter(packet => packet.type === 'indexClientMetadataPatch')).toHaveLength(300);
        expect(lastPassOutcome?.markRepair).toEqual({ sent: 300, deferred: 5, retryAt: Date.now() + 60_000 });
        // A mark-only publish that left changes unsent says so, so a queued one is kept for the next drain.
        expect(lastPassOutcome).toMatchObject({ published: false, retryable: true });
        expect(lastPassOutcome?.publishedSessionIds).toHaveLength(300);
        await provider.pushChange('r0', { type: 'metadata_updated', metadata: { draftInput: 'typed by the user', draftUpdatedAt: 4_000 } as any });
        await vi.advanceTimersByTimeAsync(0);
        expect(server.refused).toEqual([]);
        expect(await server.blobOf('r0')).toMatchObject({ draftInput: 'typed by the user', transcriptSyncDisabled: true });
        expect((await marks(server, ids)).filter(mark => mark !== true)).toHaveLength(5);

        // The host's rerun at the reported time sends the remaining five.
        await vi.advanceTimersByTimeAsync(61_000);
        await reconcileMarks(provider, rows, enabled);
        expect((await marks(server, ids)).every(mark => mark === true)).toBe(true);
        expect(server.refused).toEqual([]);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    const patchedIds = (socket: FakeWebSocket, from: number) => indexPackets(socket).slice(from)
      .filter(packet => packet.type === 'indexClientMetadataPatch').map(packet => packet.patch.sessionId);

    it('V1: a deferred mark change and the lone survivor of a two-row publish change only the mark, never restoring database values', async () => {
      const enabled = new Set(['/a', '/b', '/c']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      const filler = Array.from({ length: 300 }, (_, i) => baseSession({ id: `a${i}`, workspaceId: '/a' }));
      // The database snapshot still holds what the user has since cleared on the desktop.
      const stale = { metadata: { draftInput: 'old draft', tags: ['old'], phase: 'planning' } };
      const x = baseSession({ id: 'x', workspaceId: '/b', ...stale });
      const pair = [baseSession({ id: 'c1', workspaceId: '/c', ...stale }), baseSession({ id: 'c2', workspaceId: '/c', ...stale })];
      try {
        await publishBatch(provider, filler);
        for (const row of [x, ...pair]) {
          await publishBatch(provider, [row]);
          await provider.pushChange(row.id, { type: 'metadata_updated', metadata: { draftInput: '', draftUpdatedAt: 5_000, tags: [], phase: 'validating' } as any });
        }
        await reconcileMarks(provider, [...filler, x], enabled);
        const before = { x: await server.blobOf('x'), c1: await server.blobOf('c1') };
        expect(before.x).toMatchObject({ draftInput: '', tags: [], phase: 'validating' });

        // 300 mark changes fill the ledger; x's is deferred and its row goes without a blob.
        enabled.delete('/a');
        await reconcileMarks(provider, [...filler, x], enabled);
        enabled.delete('/b');
        const from = indexPackets(indexSocket).length;
        expect(await reconcileMarks(provider, [...filler, x], enabled)).toEqual(['x']);
        expect(lastPassOutcome?.markRepair).toMatchObject({ sent: 0, deferred: 1 });
        expect(indexPackets(indexSocket).slice(from).filter(packet => packet.session?.encryptedClientMetadata)).toEqual([]);
        expect(await server.blobOf('x')).toEqual(before.x);

        await vi.advanceTimersByTimeAsync(61_000);
        expect(await reconcileMarks(provider, [...filler, x], enabled)).toEqual(['x']);
        expect(await server.blobOf('x')).toEqual({ ...before.x, transcriptSyncDisabled: true });

        // Two rows built as a batch, one dropped by a racing live publish: the survivor goes alone, without the batch blob.
        let release: () => void = () => {};
        const held = new Promise<void>(resolve => { release = resolve; });
        const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
        let calls = 0;
        const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: any[]) => {
          if (++calls === 1) await held;
          return realEncrypt(args[0], args[1], args[2]);
        });
        clearStableCiphertextCache();
        await provider.fetchIndex!();
        const pairFrom = indexPackets(indexSocket).length;
        const bulk = provider.syncSessionsToIndex!(pair.map(row => ({ ...row, updatedAt: 6_000 })) as never, { syncMessages: false });
        await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
        await provider.pushChange('c2', { type: 'metadata_updated', metadata: { draftInput: 'typed during the build', draftUpdatedAt: 6_500 } as any });
        release();
        await bulk;
        spy.mockRestore();
        const survivor = indexPackets(indexSocket).slice(pairFrom).filter(packet => packet.type === 'indexUpdate');
        expect(survivor.map(packet => [packet.session.sessionId, packet.session.encryptedClientMetadata])).toEqual([['c1', undefined]]);
        expect(await server.blobOf('c1')).toEqual(before.c1);
      } finally {
        provider.disconnectAll();
      }
    });

    it('V2: settlement republishes change marks only through the ledger: at most 300 a minute and none during a rate-limit block', async () => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      // Inside the 30-day index window, outside the 7-day transcript window: settlement is immediate.
      const rows = Array.from({ length: 310 }, (_, i) => baseSession({ id: `s${i}`, workspaceId: '/p' }));
      try {
        await publishBatch(provider, rows);
        await reconcileMarks(provider, rows, enabled);
        enabled.delete('/p');
        await reconcileMarks(provider, rows, enabled);
        await vi.advanceTimersByTimeAsync(61_000);
        await reconcileMarks(provider, rows, enabled);
        expect((await Promise.all(rows.map(row => server.markOf(row.id)))).every(mark => mark === true)).toBe(true);

        // Re-included while the socket's minute is already spent: the first settlement single is refused.
        await vi.advanceTimersByTimeAsync(61_000);
        enabled.add('/p');
        await provider.fetchIndex!();
        server.spendBudget(indexSocket, 1_200);
        await provider.syncSessionsToIndex!([rows[0]] as never, { syncMessages: false });
        await vi.advanceTimersByTimeAsync(0);
        const blocked = indexPackets(indexSocket).length;
        for (const row of rows.slice(1, 11)) {
          expect((await provider.syncSessionsToIndex!([row] as never, { syncMessages: false }) as IndexPublishOutcome).markRepair).toMatchObject({ sent: 0, deferred: 1 });
        }
        expect(patchedIds(indexSocket, blocked)).toEqual([]);

        // After the block, one settlement single per row: no more than 300 mark changes inside the minute.
        await vi.advanceTimersByTimeAsync(61_000);
        await provider.fetchIndex!();
        const from = indexPackets(indexSocket).length;
        for (const row of rows) await provider.syncSessionsToIndex!([row] as never, { syncMessages: false });
        expect(patchedIds(indexSocket, from)).toHaveLength(300);
        expect(server.refused.filter(write => write.at > Date.now() - 60_000)).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it('V3: the provider keeps no repair timer: after a pass leaves changes and sync stops, nothing more is read or sent', async () => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
      const rows = Array.from({ length: 305 }, (_, i) => baseSession({ id: `r${i}`, workspaceId: '/p' }));
      try {
        await publishBatch(provider, rows);
        await reconcileMarks(provider, rows, enabled);
        enabled.delete('/p');
        await reconcileMarks(provider, rows, enabled);
        expect(lastPassOutcome?.markRepair).toMatchObject({ deferred: 5 });
      } finally {
        provider.disconnectAll();
      }
      const sent = indexSocket.send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(indexSocket.send.mock.calls.length).toBe(sent);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it('V4: a row another desktop hosts keeps the mark the server shows, whatever the cache says', async () => {
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({
        isTranscriptSyncDisabled: () => true,
        getDeviceInfo: () => ({ deviceId: 'desk-1' }) as never,
      });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      const foreign = baseSession({ id: 'foreign', hostDeviceId: 'desk-2' });
      const mine = baseSession({ id: 'mine', hostDeviceId: 'desk-1' });
      try {
        await publishBatch(provider, [foreign, mine]);
        await provider.fetchIndex!();
        expect(await server.markOf('foreign')).toBeUndefined();
        // Stands in for an optimistic publish the server refused: the cache says marked, the server does not.
        (provider.getCachedIndexEntry!('foreign') as { transcriptSyncDisabled?: boolean }).transcriptSyncDisabled = true;
        const from = indexPackets(indexSocket).length;
        await publishBatch(provider, [foreign, mine]);
        await publishBatch(provider, [foreign]);
        await provider.pushChange('foreign', { type: 'metadata_updated', metadata: { isExecuting: true } });
        expect(patchedIds(indexSocket, from)).toEqual(['mine']);
        expect(await server.markOf('foreign')).toBeUndefined();
        expect(await server.markOf('mine')).toBe(true);
      } finally {
        provider.disconnectAll();
      }
    });

    it('V5: a row gone after a replacement bootstrap, or unreadable, gets no mark patch and no rerun', async () => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      const rows = ['gone', 'unreadable', 'kept'].map(id => baseSession({ id, workspaceId: '/p' }));
      try {
        await publishBatch(provider, rows);
        await provider.fetchIndex!();
        server.dropWithoutTombstone('gone');
        server.makeUnreadable('unreadable');
        enabled.delete('/p');
        await provider.fetchIndex!();
        const from = indexPackets(indexSocket).length;
        const outcome = await publishBatch(provider, rows);
        expect(patchedIds(indexSocket, from)).toEqual(['kept']);
        expect(outcome.markRepair).toMatchObject({ sent: 1, deferred: 0 });
        expect(server.refused).toEqual([]);
        // The rerun for kept's confirmation finds nothing left to do. (The first pass's batch inserted `gone`
        // again, the ordinary publish's decision; once listed it is an ordinary row, so it is left out here.)
        await provider.fetchIndex!();
        const again = indexPackets(indexSocket).length;
        expect((await publishBatch(provider, rows.slice(1))).markRepair).toBeUndefined();
        expect(patchedIds(indexSocket, again)).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it.each([
      ['a single row whose mark change waits on the live blob', ['s1'], true],
      ['a batch whose blobs the server discards, with a mark change', ['s1', 's2'], true],
      ['a batch whose blobs the server discards, without a mark change', ['s1', 's2'], false],
    ])('S1: %s leaves the live draft and cleared tags in the cache, so the next live change keeps them on the server', async (_label, ids, exclude) => {
      const enabled = new Set(['/p']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      // Published with tags the user then clears live. The clear is written to the database before it is
      // published, so the later load sees `tags: []`; the load never selects the draft column (T1).
      const rows = ids.map(id => baseSession({ id, workspaceId: '/p', metadata: { tags: ['old'] } }));
      const loaded = rows.map(row => ({ ...row, metadata: { tags: [] }, updatedAt: 3_000 }));
      try {
        for (const row of rows) await publishBatch(provider, [row]);
        await provider.fetchIndex!();
        await provider.pushChange('s1', { type: 'metadata_updated', metadata: { draftInput: 'new', draftUpdatedAt: 2_000, tags: [] } as any });
        expect(await server.blobOf('s1')).toMatchObject({ draftInput: 'new', tags: [] });

        if (exclude) enabled.delete('/p');
        await provider.syncSessionsToIndex!(loaded as never, { syncMessages: false });
        await provider.pushChange('s1', { type: 'metadata_updated', metadata: { phase: 'validating' } as any });
        const blob = await server.blobOf('s1');
        expect(blob).toMatchObject({ draftInput: 'new', draftUpdatedAt: 2_000, phase: 'validating' });
        expect(blob?.tags ?? []).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it('T1: metadata changed in the database while no provider ran reaches the server through a batch and the next live change', async () => {
      const first = await createConnectedProvider();
      const server = createIndexServer(first.encryptionKey);
      server.attach(first.indexSocket);
      const before = ['s1', 's2'].map(id => baseSession({ id, workspaceId: '/p', metadata: { tags: ['old'], phase: 'planning' } }));
      for (const row of before) await publishBatch(first.provider, [row]);
      expect(await server.blobOf('s1')).toMatchObject({ tags: ['old'], phase: 'planning' });
      first.provider.disconnectAll();

      // Sync off: the user cleared the tags, moved the phase and renamed both. Only the database has it; no live intent survives.
      const after = before.map(row => ({ ...row, title: `${row.id} renamed`, metadata: { tags: [], phase: 'validating' } }));
      FakeWebSocket.instances = [];
      const { provider, indexSocket } = await createConnectedProvider({ encryptionKey: first.encryptionKey });
      server.attach(indexSocket);
      try {
        // The read seeds the cache with the server's old tags and phase; the batch's blob is discarded as always.
        await provider.fetchIndex!();
        await publishBatch(provider, after);
        await provider.pushChange('s1', { type: 'metadata_updated', metadata: { isPinned: true } });
        const blob = await server.blobOf('s1');
        expect(blob?.phase).toBe('validating');
        expect(blob?.tags ?? []).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it.each([
      ['a forced singleton whose mark goes as an admitted patch', ['s1'], true],
      ['a batch member, whose blob the server discards', ['s1', 's2'], false],
    ])('F1: after %s, the next gated live publish carries the database phase instead of being taken as already sent', async (_label, ids, exclude) => {
      const enabled = new Set(['/p']);
      const isTranscriptSyncDisabled = (projectId: string) => !enabled.has(projectId);
      const first = await createConnectedProvider({ isTranscriptSyncDisabled });
      const server = createIndexServer(first.encryptionKey);
      server.attach(first.indexSocket);
      const before = ids.map(id => baseSession({ id, workspaceId: '/p', metadata: { tags: ['old'], phase: 'planning' } }));
      for (const row of before) await publishBatch(first.provider, [row]);
      first.provider.disconnectAll();

      // Sync off: the database moved the phase, cleared the tags and renamed the rows. No live intent survives.
      const after = before.map(row => ({ ...row, title: `${row.id} renamed`, metadata: { tags: [], phase: 'validating' } }));
      if (exclude) enabled.delete('/p');
      FakeWebSocket.instances = [];
      const { provider, indexSocket } = await createConnectedProvider({ isTranscriptSyncDisabled, encryptionKey: first.encryptionKey });
      server.attach(indexSocket);
      try {
        await provider.fetchIndex!();
        await provider.syncSessionsToIndex!(after as never, { syncMessages: false });
        if (exclude) expect(await server.markOf('s1')).toBe(true);
        expect((await server.blobOf('s1'))?.phase).toBe('planning');

        // A persisted message's `{ updatedAt }` push takes the gated patch path (a phase change goes as a full,
        // ungated indexUpdate), so it is the publish a false gate signature suppresses.
        const from = indexPackets(indexSocket).length;
        await provider.pushChange('s1', { type: 'metadata_updated', metadata: { updatedAt: 9_000 } });
        expect(indexPackets(indexSocket).slice(from).length).toBeGreaterThan(0);
        const blob = await server.blobOf('s1');
        expect(blob?.phase).toBe('validating');
        expect(blob?.tags ?? []).toEqual([]);
      } finally {
        provider.disconnectAll();
      }
    });

    it('excluding a project with two listed sessions marks both with blob-only patches, the next reconcile selects neither, and re-including clears both', async () => {
      const enabled = new Set(['/house']);
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      const rows = [baseSession({ id: 'h1', workspaceId: '/house' }), baseSession({ id: 'h2', workspaceId: '/house' })];
      const sentTypes = async (publish: () => Promise<unknown>) => {
        const before = indexPackets(indexSocket).length;
        await publish();
        return indexPackets(indexSocket).slice(before).map(packet => packet.type);
      };
      try {
        expect(await sentTypes(() => publishBatch(provider, rows))).toEqual(['indexBatchUpdate']);
        expect(await reconcileMarks(provider, rows, enabled)).toEqual([]);

        enabled.delete('/house');
        // Selected only to be marked: no row message, one blob-only patch each.
        expect(await sentTypes(() => reconcileMarks(provider, rows, enabled))).toEqual(['indexClientMetadataPatch', 'indexClientMetadataPatch']);
        expect(indexPackets(indexSocket).slice(-2).map(packet => Object.keys(packet.patch).sort())).toEqual([
          ['clientMetadataIv', 'encryptedClientMetadata', 'sessionId'], ['clientMetadataIv', 'encryptedClientMetadata', 'sessionId']]);
        expect(await marks(server, ['h1', 'h2'])).toEqual([true, true]);
        expect(await sentTypes(() => reconcileMarks(provider, rows, enabled))).toEqual([]);

        // Re-included: reconcile republishes marked rows of an enabled project in full (selectSessionsForIndexSync, NIM-7545).
        enabled.add('/house');
        await provider.fetchIndex!();
        expect(await sentTypes(() => publishBatch(provider, rows))).toEqual(['indexBatchUpdate', 'indexClientMetadataPatch', 'indexClientMetadataPatch']);
        expect(await marks(server, ['h1', 'h2'])).toEqual([undefined, undefined]);
        await provider.fetchIndex!();
        expect(await sentTypes(() => publishBatch(provider, rows))).toEqual(['indexBatchUpdate']);
      } finally {
        provider.disconnectAll();
      }
    });

    it('clears the mark on the live update path for a session with no other client metadata', async () => {
      const enabled = new Set<string>();
      const { provider, indexSocket, encryptionKey } = await createConnectedProvider({ isTranscriptSyncDisabled: projectId => !enabled.has(projectId) });
      const server = createIndexServer(encryptionKey);
      server.attach(indexSocket);
      try {
        await publishBatch(provider, [baseSession({ id: 'live', workspaceId: '/p' })]);
        await provider.fetchIndex!();
        expect(await server.markOf('live')).toBe(true);
        enabled.add('/p');
        await provider.pushChange('live', { type: 'metadata_updated', metadata: { isExecuting: false } });
        expect(await server.blobOf('live')).toEqual({});
      } finally {
        provider.disconnectAll();
      }
    });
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
});
