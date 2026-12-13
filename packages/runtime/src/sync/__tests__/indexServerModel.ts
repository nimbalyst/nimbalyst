import { expect, vi } from 'vitest';
import { asPersonalJwt, asPersonalMemberId } from '../../auth/jwtScopes';
import { createCollabV3Sync } from '../CollabV3Sync';
import { decrypt } from '../collabV3Crypto';

/**
 * Test-only model of the personal IndexRoom and a connected provider, shared by
 * the runtime publication tests and the electron reconcile tests that drive the
 * real provider (NIM-7951). Callers stub the global WebSocket with FakeWebSocket.
 */

export class FakeWebSocket {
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
export async function establishIndexCoverage(provider: ReturnType<typeof createCollabV3Sync>, indexSocket: FakeWebSocket): Promise<void> {
  const fetching = provider.fetchIndex!();
  await vi.waitFor(() => expect(indexSocket.send.mock.calls.some(([p]) => JSON.parse(p as string).type === 'indexPageRequest')).toBe(true));
  const req = indexSocket.send.mock.calls.map(([p]) => JSON.parse(p as string)).find((m) => m.type === 'indexPageRequest');
  indexSocket.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: req.requestId, mode: 'bootstrap', entries: [], complete: true, cursor: 0 });
  await fetching;
}

export function jwtFor(subject: string): string {
  const payload = btoa(JSON.stringify({ sub: subject }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `header.${payload}.signature`;
}

export const INDEX_PACKET_TYPES = new Set(['indexUpdate', 'indexBatchUpdate', 'indexClientMetadataPatch']);

export function indexPackets(socket: FakeWebSocket): Array<Record<string, any>> {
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

export async function createConnectedProvider(overrides: Partial<Parameters<typeof createCollabV3Sync>[0]> = {}) {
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
export async function publishBatch(
  provider: ReturnType<typeof createCollabV3Sync>,
  sessions: Array<Record<string, any>>,
) {
  const outcome = await provider.syncSessionsToIndex!(sessions as never);
  if (!outcome) throw new Error('syncSessionsToIndex reported no publish outcome');
  return outcome;
}

export function baseSession(overrides: Record<string, any> = {}) {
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

/**
 * The personal IndexRoom as far as the withheld mark is concerned (collabv3
 * `IndexRoom.ts`, `sessionIndexUpsert.ts`, `socketWriteBudget.ts`): 1,200
 * counted writes per socket per 60 s, the first refusal answered with
 * `write_rate_limited`; a blob kept when a write carries none; no blob stored
 * from an `indexBatchUpdate`; a patch only for a row that exists; a revision
 * only for a row that changed. The client learns the server's rows only from
 * real v2 delta pages answered here, never from what it sent.
 */
export function createIndexServer(encryptionKey: CryptoKey) {
  const rows = new Map<string, { session: Record<string, any>; revision: number }>();
  const budgets = new Map<FakeWebSocket, { startedAt: number; used: number; refused: number }>();
  const COUNTED = new Set(['indexUpdate', 'indexClientMetadataPatch', 'indexBatchUpdate', 'fileIndexUpdate', 'readReceipt', 'trackerPersonalState']);
  const BLOB = ['encryptedClientMetadata', 'clientMetadataIv'];
  let revision = 0;
  let lost = false;
  let resetNext = false;
  const stored: Array<{ at: number; type: string; sessionId: string; blob: boolean }> = [];
  const refused: Array<{ at: number; type: string; sessionIds: string[] }> = [];
  /** Every counted write the server saw, accepted or refused. */
  const counted: Array<{ at: number; type: string }> = [];
  const budgetOf = (socket: FakeWebSocket) => {
    let window = budgets.get(socket);
    if (!window || Date.now() - window.startedAt >= 60_000) budgets.set(socket, window = { startedAt: Date.now(), used: 0, refused: 0 });
    return window;
  };
  const write = (type: string, sessionId: string, next: Record<string, any>) => {
    const before = rows.get(sessionId);
    if (before && JSON.stringify(before.session) === JSON.stringify(next)) return;
    rows.set(sessionId, { session: next, revision: ++revision });
    stored.push({ at: Date.now(), type, sessionId, blob: BLOB.some(k => next[k] !== before?.session[k]) });
  };
  const upsert = (type: string, incoming: Record<string, any>, keepBlobColumns: boolean) => {
    const next = { ...rows.get(incoming.sessionId)?.session };
    for (const [key, value] of Object.entries(incoming)) {
      if (value === undefined || value === null && BLOB.includes(key)) continue;
      if (!keepBlobColumns && BLOB.includes(key)) continue;
      next[key] = value;
    }
    write(type, incoming.sessionId, next);
  };
  const handle = (socket: FakeWebSocket, message: Record<string, any>) => {
    if (lost) return;
    if (COUNTED.has(message.type)) {
      counted.push({ at: Date.now(), type: message.type });
      const window = budgetOf(socket);
      if (window.used >= 1_200) {
        window.refused++;
        const sessionIds = message.type === 'indexBatchUpdate' ? message.sessions.map((s: any) => s.sessionId) : [message.session?.sessionId ?? message.patch?.sessionId];
        refused.push({ at: Date.now(), type: message.type, sessionIds });
        if (window.refused === 1) queueMicrotask(() => socket.receive({ type: 'error', code: 'write_rate_limited', message: 'Too many index writes', requestId: 'write-budget' }));
        return;
      }
      window.used++;
    }
    if (message.type === 'indexUpdate') upsert('indexUpdate', message.session, true);
    else if (message.type === 'indexBatchUpdate') for (const session of message.sessions) upsert('indexBatchUpdate', session, false);
    else if (message.type === 'indexClientMetadataPatch') {
      const existing = rows.get(message.patch.sessionId);
      if (!existing) {
        queueMicrotask(() => socket.receive({ type: 'error', code: 'session_not_found', message: 'not in the index' }));
        return;
      }
      const next = { ...existing.session };
      for (const key of BLOB) if (message.patch[key] != null) next[key] = message.patch[key];
      if (message.patch.isExecuting != null) next.isExecuting = message.patch.isExecuting;
      write('indexClientMetadataPatch', message.patch.sessionId, next);
    } else if (message.type === 'indexPageRequest') {
      if (message.mode === 'delta' && resetNext) {
        resetNext = false;
        queueMicrotask(() => socket.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: message.requestId, mode: 'delta', entries: [], complete: false, resetRequired: true }));
        return;
      }
      const since = message.mode === 'delta' ? message.sinceRevision ?? 0 : 0;
      const entries = [...rows.entries()].filter(([, row]) => row.revision > since)
        .sort(([, a], [, b]) => a.revision - b.revision)
        .map(([id, row]) => ({ entity: 'session', id, revision: row.revision, deleted: false, session: row.session }));
      queueMicrotask(() => socket.receive({ type: 'indexPageResponse', protocolVersion: 2, requestId: message.requestId, mode: message.mode, entries, complete: true, cursor: revision }));
    }
  };
  return {
    attach(socket: FakeWebSocket) {
      socket.send.mockImplementation((payload: string) => handle(socket, JSON.parse(payload)));
    },
    /** Writes this socket already spent in the current minute (live index, file index, receipts). */
    spendBudget(socket: FakeWebSocket, used: number) {
      budgetOf(socket).used = used;
    },
    /** Deleted while the client was away, its tombstone aged out: the next delta must re-bootstrap without it. */
    dropWithoutTombstone(sessionId: string) {
      rows.delete(sessionId);
      resetNext = true;
    },
    /** A new revision whose blob this key cannot read. */
    makeUnreadable(sessionId: string) {
      const row = rows.get(sessionId)!;
      write('corrupt', sessionId, { ...row.session, encryptedClientMetadata: 'AAAAAAAAAAAAAAAAAAAAAAAA', clientMetadataIv: 'AAAAAAAAAAAAAAAA' });
    },
    /** Packets leave the client but never arrive: a socket lost after `send` returned. */
    loseTraffic(value: boolean) {
      lost = value;
    },
    stored,
    refused,
    counted,
    async markOf(sessionId: string): Promise<boolean | undefined> {
      const session = rows.get(sessionId)?.session;
      if (!session?.encryptedClientMetadata) return undefined;
      return JSON.parse(await decrypt(session.encryptedClientMetadata, session.clientMetadataIv, encryptionKey)).transcriptSyncDisabled;
    },
    async blobOf(sessionId: string): Promise<Record<string, any> | undefined> {
      const session = rows.get(sessionId)?.session;
      if (!session?.encryptedClientMetadata) return undefined;
      return JSON.parse(await decrypt(session.encryptedClientMetadata, session.clientMetadataIv, encryptionKey));
    },
  };
}
