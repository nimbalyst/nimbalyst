// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createPGLiteQueuedPromptsStore } from '../PGLiteQueuedPromptsStore';
import { createPGLiteAgentMessagesStore } from '../PGLiteAgentMessagesStore';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { attributeExtensionWidgetPrompt } from '@nimbalyst/runtime/ai/server/promptAttribution';
import { projectRawMessagesToViewMessages } from '@nimbalyst/runtime/ai/server/transcript/projectRawMessages';
import { beginSessionStop, sessionStopGeneration, stoppedSince } from '../ai/sessionStopGeneration';

type DbStub = { query: <T = any>(sql: string, params?: any[]) => Promise<{ rows: T[] }> };

describe('PGLiteQueuedPromptsStore.rollbackExecuting', () => {
  it('resets executing rows for the given session back to pending', async () => {
    const query = vi.fn(async (sql: string, params?: any[]) => {
      expect(sql).toContain("SET status = 'pending'");
      expect(sql).toContain('claimed_at = NULL');
      expect(sql).toContain("status = 'executing'");
      expect(sql).toContain('WHERE session_id = $1');
      expect(params).toEqual(['session-abc']);
      return { rows: [{ id: 'prompt-1' }, { id: 'prompt-2' }] };
    });
    const db: DbStub = { query: query as any };

    const store = createPGLiteQueuedPromptsStore(db);
    const rolledBack = await store.rollbackExecuting('session-abc');

    expect(rolledBack).toBe(2);
    expect(query).toHaveBeenCalledOnce();
  });

  it('returns 0 when no rows are stuck in executing', async () => {
    const db: DbStub = { query: (async () => ({ rows: [] })) as any };

    const store = createPGLiteQueuedPromptsStore(db);
    const rolledBack = await store.rollbackExecuting('session-no-rows');

    expect(rolledBack).toBe(0);
  });

  it('is scoped to the given session id only', async () => {
    let capturedParams: any[] | undefined;
    const db: DbStub = {
      query: (async (_sql: string, params?: any[]) => {
        capturedParams = params;
        return { rows: [] };
      }) as any,
    };

    const store = createPGLiteQueuedPromptsStore(db);
    await store.rollbackExecuting('session-only-this-one');

    expect(capturedParams).toEqual(['session-only-this-one']);
  });
});

describe('PGLiteQueuedPromptsStore.rollbackAllExecuting', () => {
  it('resets every executing row across all sessions', async () => {
    const query = vi.fn(async (sql: string, params?: any[]) => {
      expect(sql).toContain("SET status = 'pending'");
      expect(sql).toContain('claimed_at = NULL');
      expect(sql).toContain("status = 'executing'");
      expect(sql).not.toContain('session_id');
      expect(params).toBeUndefined();
      return { rows: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
    });
    const db: DbStub = { query: query as any };

    const store = createPGLiteQueuedPromptsStore(db);
    const rolledBack = await store.rollbackAllExecuting();

    expect(rolledBack).toBe(3);
  });

  it('is idempotent when the table has no stuck rows', async () => {
    const db: DbStub = { query: (async () => ({ rows: [] })) as any };

    const store = createPGLiteQueuedPromptsStore(db);
    expect(await store.rollbackAllExecuting()).toBe(0);
    expect(await store.rollbackAllExecuting()).toBe(0);
  });
});

describe('PGLiteQueuedPromptsStore.sweepExecutingOnBoot', () => {
  it('completes answered rows, fails delivered-but-unanswered ones, rolls back undelivered ones', async () => {
    const calls: { sql: string; params?: any[] }[] = [];
    const db: DbStub = {
      query: (async (sql: string, params?: any[]) => {
        if (sql.includes("inboxDelivery' IS NOT NULL")) return { rows: [] };
        calls.push({ sql, params });
        // Pass 1: completed-update returns rows with delivery AND output evidence
        if (sql.includes("SET status = 'completed'")) {
          return { rows: [{ id: 'answered-1' }, { id: 'answered-2' }] };
        }
        // Pass 2: failed-update returns delivered rows with no output evidence
        if (sql.includes("SET status = 'failed'")) {
          return { rows: [{ id: 'unanswered-1' }] };
        }
        // Pass 3: rollback-update returns the remaining stuck rows
        if (sql.includes("SET status = 'pending'") && sql.includes('claimed_at = NULL')) {
          return { rows: [{ id: 'undelivered-1' }] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }) as any,
    };

    const store = createPGLiteQueuedPromptsStore(db);
    const result = await store.sweepExecutingOnBoot();

    expect(result).toEqual({ completed: 2, failed: 1, rolledBack: 1 });
    expect(calls).toHaveLength(3);

    // First pass: executing rows need BOTH the delivered input row AND
    // output evidence after claimed_at to count as completed (#783: a
    // delivered input alone does not prove the agent ever responded).
    // Pending-with-content-match and 24h-abandoned branches stay.
    expect(calls[0].sql).toContain("SET status = 'completed'");
    expect(calls[0].sql).toContain("status = 'executing'");
    expect(calls[0].sql).toContain("status = 'pending'");
    expect(calls[0].sql).toContain('claimed_at IS NOT NULL');
    expect(calls[0].sql).toContain('ai_agent_messages');
    expect(calls[0].sql).toContain("direction = 'input'");
    expect(calls[0].sql).toContain("direction = 'output'");
    expect(calls[0].sql).toContain('m.created_at >= queued_prompts.claimed_at');
    expect(calls[0].sql).toContain('m.created_at >= queued_prompts.created_at');
    expect(calls[0].sql).toContain('POSITION(queued_prompts.prompt IN m.content)');

    // Second pass: delivered-but-unanswered rows become a VISIBLE terminal
    // state, never 'completed' (silent success) and never 'pending'
    // (re-claim would re-send the delivered input, regressing NIM-615).
    // The pass re-checks output absence itself (NOT EXISTS) so it stays
    // correct even if an output row commits between the two statements.
    expect(calls[1].sql).toContain("SET status = 'failed'");
    expect(calls[1].sql).toContain('error_message');
    expect(calls[1].sql).toContain("status = 'executing'");
    expect(calls[1].sql).toContain('claimed_at IS NOT NULL');
    expect(calls[1].sql).toContain("direction = 'input'");
    expect(calls[1].sql).toContain('NOT EXISTS');
    expect(calls[1].sql).toContain("direction = 'output'");

    // Third pass: rolls back anything still executing (i.e. undelivered)
    expect(calls[2].sql).toContain("SET status = 'pending'");
    expect(calls[2].sql).toContain('claimed_at = NULL');
    expect(calls[2].sql).toContain("status = 'executing'");
  });

  it('fails a delivered executing row with no output after claimed_at instead of completing it (#783)', async () => {
    // Karl's forensic case: input row logged after claim, app quit
    // SIGTERM'd the provider, zero output events persisted. The old sweep
    // marked the row completed and the session looked answered-and-idle.
    const calls: { sql: string; params?: any[] }[] = [];
    const db: DbStub = {
      query: (async (sql: string, params?: any[]) => {
        if (sql.includes("inboxDelivery' IS NOT NULL")) return { rows: [] };
        calls.push({ sql, params });
        if (sql.includes("SET status = 'completed'")) {
          return { rows: [] };
        }
        if (sql.includes("SET status = 'failed'")) {
          return { rows: [{ id: 'local-1783443721220-i0jrwc8' }] };
        }
        if (sql.includes("SET status = 'pending'")) {
          return { rows: [] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }) as any,
    };

    const store = createPGLiteQueuedPromptsStore(db);
    const result = await store.sweepExecutingOnBoot();

    expect(result).toEqual({ completed: 0, failed: 1, rolledBack: 0 });
  });

  it('returns zeros when nothing was executing', async () => {
    const db: DbStub = { query: (async () => ({ rows: [] })) as any };

    const store = createPGLiteQueuedPromptsStore(db);
    expect(await store.sweepExecutingOnBoot()).toEqual({ completed: 0, failed: 0, rolledBack: 0 });
  });

  it('completes pending rows that match a delivered input message (leftover-corruption cleanup)', async () => {
    // Simulates the leftover state after a pre-fix build's
    // rollbackAllExecuting boot sweep set already-delivered rows back to
    // pending. The new sweep should catch them by matching prompt text
    // against ai_agent_messages content.
    let completedSql = '';
    const db: DbStub = {
      query: (async (sql: string) => {
        if (sql.includes("SET status = 'completed'")) {
          completedSql = sql;
          return { rows: [{ id: 'leftover-1' }, { id: 'leftover-2' }, { id: 'leftover-3' }] };
        }
        if (sql.includes("SET status = 'failed'") || sql.includes("SET status = 'pending'")) {
          return { rows: [] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }) as any,
    };

    const store = createPGLiteQueuedPromptsStore(db);
    const result = await store.sweepExecutingOnBoot();

    expect(result).toEqual({ completed: 3, failed: 0, rolledBack: 0 });
    // The combined query must contain both branches so an existing
    // pending row whose prompt text already appears in the conversation
    // gets cleaned up alongside the executing-but-delivered case.
    expect(completedSql).toContain("status = 'pending'");
    expect(completedSql).toContain('POSITION(queued_prompts.prompt IN m.content)');
  });

  it('completes pending rows older than 24h regardless of content match (abandoned cleanup)', async () => {
    let completedSql = '';
    const db: DbStub = {
      query: (async (sql: string) => {
        if (sql.includes("SET status = 'completed'")) {
          completedSql = sql;
          return { rows: [{ id: 'abandoned-1' }, { id: 'abandoned-2' }] };
        }
        if (sql.includes("SET status = 'failed'") || sql.includes("SET status = 'pending'")) {
          return { rows: [] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }) as any,
    };

    const store = createPGLiteQueuedPromptsStore(db);
    const result = await store.sweepExecutingOnBoot();

    expect(result).toEqual({ completed: 2, failed: 0, rolledBack: 0 });
    // Age branch: pending rows older than 24h are completed
    // unconditionally. Handles content-match false negatives caused by
    // JSON escaping (newlines / quotes / attachments) and genuinely
    // abandoned prompts.
    expect(completedSql).toContain("status = 'pending'");
    expect(completedSql).toContain("created_at < NOW() - INTERVAL '1 day'");
  });
});

describe('PGLiteQueuedPromptsStore.complete', () => {
  it('clears error_message so a turn resolving after a provisional sweep-fail does not keep the stale error', async () => {
    const query = vi.fn(async (sql: string, params?: any[]) => {
      expect(sql).toContain("SET status = 'completed'");
      expect(sql).toContain('error_message = NULL');
      expect(params).toEqual(['prompt-1']);
      return { rows: [] };
    });
    const db: DbStub = { query: query as any };

    const store = createPGLiteQueuedPromptsStore(db);
    await store.complete('prompt-1');

    expect(query).toHaveBeenCalledOnce();
  });
});

describe('PGLiteQueuedPromptsStore.sweepExecutingForSession', () => {
  it('scopes all three passes to the given session id', async () => {
    const calls: { sql: string; params?: any[] }[] = [];
    const db: DbStub = {
      query: (async (sql: string, params?: any[]) => {
        if (sql.includes("inboxDelivery' IS NOT NULL")) return { rows: [] };
        calls.push({ sql, params });
        if (sql.includes("SET status = 'completed'")) {
          return { rows: [{ id: 'answered-1' }] };
        }
        if (sql.includes("SET status = 'failed'")) {
          return { rows: [{ id: 'unanswered-1' }] };
        }
        if (sql.includes("SET status = 'pending'")) {
          return { rows: [{ id: 'undelivered-1' }, { id: 'undelivered-2' }] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }) as any,
    };

    const store = createPGLiteQueuedPromptsStore(db);
    const result = await store.sweepExecutingForSession('session-xyz');

    expect(result).toEqual({ completed: 1, failed: 1, rolledBack: 2 });
    expect(calls).toHaveLength(3);

    // Pass 1: completion needs input AND output evidence, session-scoped
    // (#790: an interrupt sweep marked a delivered-but-never-answered
    // prompt completed on the input row alone).
    expect(calls[0].sql).toContain("SET status = 'completed'");
    expect(calls[0].sql).toContain("session_id = $1");
    expect(calls[0].sql).toContain('claimed_at IS NOT NULL');
    expect(calls[0].sql).toContain('ai_agent_messages');
    expect(calls[0].sql).toContain("direction = 'input'");
    expect(calls[0].sql).toContain("direction = 'output'");
    expect(calls[0].sql).toContain('m.created_at >= queued_prompts.claimed_at');
    expect(calls[0].params).toEqual(['session-xyz']);

    // Pass 2: delivered-but-unanswered rows go to a visible failed state,
    // with an independent no-output recheck (NOT EXISTS)
    expect(calls[1].sql).toContain("SET status = 'failed'");
    expect(calls[1].sql).toContain('error_message');
    expect(calls[1].sql).toContain('session_id = $1');
    expect(calls[1].sql).toContain('NOT EXISTS');
    expect(calls[1].params?.[0]).toBe('session-xyz');
    expect(calls[1].params?.[1]).toContain('interrupted before a response was recorded');

    // Pass 3: roll back undelivered executing rows for the same session
    expect(calls[2].sql).toContain("SET status = 'pending'");
    expect(calls[2].sql).toContain('claimed_at = NULL');
    expect(calls[2].sql).toContain("status = 'executing'");
    expect(calls[2].sql).toContain('session_id = $1');
    expect(calls[2].params).toEqual(['session-xyz']);
  });

  it('returns zeros when the session has no executing rows', async () => {
    const db: DbStub = { query: (async () => ({ rows: [] })) as any };

    const store = createPGLiteQueuedPromptsStore(db);
    expect(await store.sweepExecutingForSession('session-clean')).toEqual({
      completed: 0,
      failed: 0,
      rolledBack: 0,
    });
  });
});

describe('PGLiteQueuedPromptsStore boot re-drive helpers', () => {
  it('listSessionIdsWithPending returns each session once, pending rows only', async () => {
    const query = vi.fn(async (sql: string, params?: any[]) => {
      expect(sql).toContain('DISTINCT session_id');
      expect(sql).toContain("status = 'pending'");
      expect(params).toBeUndefined();
      return { rows: [{ session_id: 'session-a' }, { session_id: 'session-b' }] };
    });
    const db: DbStub = { query: query as any };

    const store = createPGLiteQueuedPromptsStore(db);

    expect(await store.listSessionIdsWithPending()).toEqual(['session-a', 'session-b']);
  });

  it('failAllPendingForSession fails only that session\'s pending rows', async () => {
    const query = vi.fn(async (sql: string, params?: any[]) => {
      expect(sql).toContain("SET status = 'failed'");
      // Must not touch an executing row: that prompt is already in the
      // conversation and failing it would contradict the boot sweep.
      expect(sql).toContain("status = 'pending'");
      expect(sql).toContain('session_id = $1');
      expect(params).toEqual(['session-gone', 'Project folder is no longer available at /gone']);
      return { rows: [{ id: 'p1' }, { id: 'p2' }] };
    });
    const db: DbStub = { query: query as any };

    const store = createPGLiteQueuedPromptsStore(db);

    expect(
      await store.failAllPendingForSession(
        'session-gone',
        'Project folder is no longer available at /gone',
      ),
    ).toBe(2);
  });
});

describe('PGLiteQueuedPromptsStore.cleanup', () => {
  // Runs against a real SQLite database: the old data-modifying CTE was
  // Postgres-only, so the SQLite backend is the one that needs proving.
  it('deletes only completed/failed rows older than the cutoff, on SQLite', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-queued-cleanup-'));
    const dbDir = path.join(tmp, 'sqlite-db');
    fs.mkdirSync(dbDir, { recursive: true });
    const sqlite = new SQLiteDatabase({
      dbDir,
      schemaDir: path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas'),
    });
    try {
      await sqlite.initialize();
      const handle = sqlite.getRawHandle()!;
      handle.prepare('INSERT INTO ai_sessions(id, provider, title) VALUES (?, ?, ?)').run('s1', 'claude', 't');
      const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
      const recent = new Date(Date.now() - 86_400_000).toISOString();
      const insert = handle.prepare(
        'INSERT INTO queued_prompts(id, session_id, prompt, status, completed_at) VALUES (?, ?, ?, ?, ?)',
      );
      for (let i = 0; i < 1203; i++) insert.run(`old-done-${i}`, 's1', 'p', 'completed', old);
      insert.run('old-failed', 's1', 'p', 'failed', old);
      insert.run('recent-done', 's1', 'p', 'completed', recent);
      insert.run('old-pending', 's1', 'p', 'pending', old);
      insert.run('executing', 's1', 'p', 'executing', null);

      const store = createPGLiteQueuedPromptsStore(sqlite as never);
      const deleted = await store.cleanup(30 * 86_400_000);

      expect(deleted).toBe(1204);
      const left = handle.prepare('SELECT id FROM queued_prompts ORDER BY id').all() as Array<{ id: string }>;
      expect(left.map(r => r.id)).toEqual(['executing', 'old-pending', 'recent-done']);
    } finally {
      try { await sqlite.close(); } catch { /* ignore */ }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('PGLiteQueuedPromptsStore.create', () => {
  it.each(['before insert', 'during insert', 'during promotion'] as const)('keeps app work out of the queue when revoked %s', async phase => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-app-admission-'));
    const sqlite = new SQLiteDatabase({ dbDir: dir, schemaDir: path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas') });
    const paused = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const sessionId = `app-stop-${phase}`;
    let current = true;
    try {
      await sqlite.initialize();
      sqlite.getRawHandle()!.prepare('INSERT INTO ai_sessions(id, provider, title) VALUES (?, ?, ?)').run(sessionId, 'claude-code', 'App');
      const store = createPGLiteQueuedPromptsStore({ query: async (sql, params) => {
        const result = await sqlite.query(sql, params);
        const barrier = phase === 'before insert' ? 'SELECT session_type' : phase === 'during insert'
          ? 'INSERT INTO queued_prompts' : "UPDATE queued_prompts SET status = 'pending', error_message = NULL";
        if (sql.startsWith(barrier)) {
          reached.resolve();
          await paused.promise;
        }
        return result as never;
      } });
      const generation = sessionStopGeneration(sessionId);
      const queued = store.create({ id: 'app', sessionId, prompt: 'From app' }, () => {
        if (!current || stoppedSince(sessionId, generation)) throw new Error('revoked app grant');
      });
      void queued.catch(() => {});
      await reached.promise;
      expect(await store.listPending(sessionId)).toEqual([]);
      expect(await store.claim('app')).toBeNull();
      if (phase === 'before insert') {
        const endStop = beginSessionStop(sessionId);
        await store.stopAllPendingForSession(sessionId);
        endStop();
      } else current = false;
      paused.resolve();
      await expect(queued).rejects.toThrow('revoked app grant');
      expect(await store.listPending(sessionId)).toEqual([]);
      expect(await store.claim('app')).toBeNull();
      if (phase === 'before insert') expect(await store.get('app')).toBeNull();
      else expect(await store.get('app')).toMatchObject({ status: 'stopped' });
    } finally {
      paused.resolve();
      await sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('recovers widget authorship from the queued and delivered rows after reopening SQLite', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-queued-widget-'));
    const options = { dbDir: tmp, schemaDir: path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas') };
    const sqlite = new SQLiteDatabase(options);
    const reopened = new SQLiteDatabase(options);
    try {
      await sqlite.initialize();
      sqlite.getRawHandle()!.prepare(
        "INSERT INTO ai_sessions(id, provider, title) VALUES ('target', 'claude-code', 'Target'), ('other', 'claude-code', 'Other')",
      ).run();
      const documentContext = { promptProvenance: {
        actor: 'extension', origin: 'extension-widget', extensionId: 'com.test.colors', toolCallId: 'call-1', queuedPromptId: 'local-widget',
      } } as const;
      await createPGLiteQueuedPromptsStore(sqlite).create({
        id: 'local-widget', sessionId: 'target', prompt: 'Selected blue', documentContext,
      });
      const delivered = { ...documentContext.promptProvenance, queuedPromptId: 'local-previous', toolCallId: 'call-0' };
      await createPGLiteAgentMessagesStore(sqlite).create({
        sessionId: 'target', source: 'claude-code', direction: 'input', createdAt: new Date(),
        content: JSON.stringify({ prompt: attributeExtensionWidgetPrompt('Selected red', delivered) }),
        metadata: { promptProvenance: delivered },
      });
      await sqlite.close();

      await reopened.initialize();
      const queue = createPGLiteQueuedPromptsStore(reopened);
      expect(await queue.listPending('target')).toEqual([expect.objectContaining({ prompt: 'Selected blue', documentContext })]);
      expect(await queue.listPending('other')).toEqual([]);
      const raw = await createPGLiteAgentMessagesStore(reopened).list('target');
      expect(raw[0]?.metadata?.promptProvenance).toEqual(delivered);
      const history = await projectRawMessagesToViewMessages(
        raw.map(row => ({ ...row, id: row.id!, createdAt: row.createdAt! })), 'claude-code',
      );
      expect(history).toEqual([expect.objectContaining({
        text: 'Selected red', promptActor: 'extension', promptOrigin: 'extension-widget',
        extensionWidget: { extensionId: 'com.test.colors', toolCallId: 'call-0' },
      })]);
    } finally {
      await reopened.close();
      await sqlite.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses to queue a prompt for a workstream container, which has no agent to run it', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-queued-container-'));
    const sqlite = new SQLiteDatabase({ dbDir: tmp, schemaDir: path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas') });
    try {
      await sqlite.initialize();
      const handle = sqlite.getRawHandle()!;
      handle.prepare("INSERT INTO ai_sessions(id, provider, title, session_type) VALUES ('ws', 'claude-code', 'W', 'workstream')").run();
      handle.prepare("INSERT INTO ai_sessions(id, provider, title) VALUES ('s', 'claude-code', 'S')").run();
      const store = createPGLiteQueuedPromptsStore(sqlite as never);
      await expect(store.create({ id: 'p1', sessionId: 'ws', prompt: 'hi' })).rejects.toThrow(/workstream/);
      await expect(store.create({ id: 'p2', sessionId: 's', prompt: 'hi' })).resolves.toMatchObject({ id: 'p2' });
      expect((handle.prepare('SELECT id FROM queued_prompts').all() as Array<{ id: string }>).map(r => r.id)).toEqual(['p2']);
    } finally {
      await sqlite.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('PGLiteQueuedPromptsStore busy-recipient queue hygiene (NIM-7822)', () => {
  async function withStore(run: (store: ReturnType<typeof createPGLiteQueuedPromptsStore>, handle: any) => Promise<void>) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-queued-hygiene-'));
    const sqlite = new SQLiteDatabase({ dbDir: tmp, schemaDir: path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas') });
    try {
      await sqlite.initialize();
      const handle = sqlite.getRawHandle()!;
      handle.prepare("INSERT INTO ai_sessions(id, provider, title) VALUES ('coord', 'claude-code', 'C')").run();
      handle.prepare("INSERT INTO ai_sessions(id, provider, title) VALUES ('other', 'claude-code', 'O')").run();
      await run(createPGLiteQueuedPromptsStore(sqlite as never), handle);
    } finally {
      await sqlite.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const wakeup = { promptOrigin: 'wakeup_resume', promptProvenance: { actor: 'system', origin: 'automation' } } as never;
  const report = (from: string, messageKind = 'report') => ({ promptProvenance: { actor: 'agent', origin: 'session-orchestration', messageKind, originSessionId: from } }) as never;

  it('supersedes only pending wakeup rows of that session', async () => {
    await withStore(async (store, handle) => {
      await store.create({ id: 'w1', sessionId: 'coord', prompt: 'continue 1', documentContext: wakeup });
      await store.create({ id: 'w2', sessionId: 'coord', prompt: 'continue 2', documentContext: wakeup });
      await store.create({ id: 'r1', sessionId: 'coord', prompt: 'report', documentContext: report('worker') });
      await store.create({ id: 'w-other', sessionId: 'other', prompt: 'continue', documentContext: wakeup });
      await store.claim('w1');

      const superseded = await store.supersedePendingWakeups('coord', 'Superseded by a later scheduled wakeup');

      expect(superseded).toEqual(['w2']);
      const rows = handle.prepare('SELECT id, status, error_message FROM queued_prompts ORDER BY id').all();
      expect(rows).toEqual([
        { id: 'r1', status: 'pending', error_message: null },
        { id: 'w-other', status: 'pending', error_message: null },
        { id: 'w1', status: 'executing', error_message: null },
        { id: 'w2', status: 'failed', error_message: 'Superseded by a later scheduled wakeup' },
      ]);
    });
  });

  it('appends to the newest pending report from the same sender, never to instructions, other senders, or claimed rows', async () => {
    await withStore(async (store) => {
      await store.create({ id: 'a-old', sessionId: 'coord', prompt: 'A1', documentContext: report('a') });
      await store.create({ id: 'a-instr', sessionId: 'coord', prompt: 'do X', documentContext: report('a', 'instruction') });
      await store.create({ id: 'b', sessionId: 'coord', prompt: 'B1', documentContext: report('b', 'status') });

      const appended = await store.appendToPendingReport('coord', 'a', '\n\nA2');
      expect(appended).toMatchObject({ id: 'a-old', prompt: 'A1\n\nA2' });
      expect(await store.appendToPendingReport('coord', 'c', 'C1')).toBeNull();

      await store.claim('a-old');
      expect(await store.appendToPendingReport('coord', 'a', 'A3')).toBeNull();
      expect((await store.get('b'))?.prompt).toBe('B1');
      expect((await store.get('a-instr'))?.prompt).toBe('do X');
    });
  });
});
