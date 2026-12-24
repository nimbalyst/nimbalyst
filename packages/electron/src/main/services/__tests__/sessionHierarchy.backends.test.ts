// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { createSQLiteStoreAdapter } from '../../database/sqlite/SQLiteStoreAdapter';
import { createPGLiteSessionStore } from '../PGLiteSessionStore';
import { readSessionSubtree, findSessionTreeRoot, SESSION_SUBTREE_SQL, SESSION_DESCENDANTS_CTE, type HierarchyDatabase } from '../sessionHierarchy';
import { migrateSessionTrees } from '../sessionTreeMigration';
import { healArchivedWorkstreamChildren } from '../healArchivedWorkstreamChildren';
import { assertChildSpawnCapacity, reserveChildSpawnCapacity, getSpawnedSessionRows } from '../metaAgentSessionQueries';
import { LIST_ASKED_BY_SQL, readProjectAsk } from '../projectAsk/ProjectAskService';
import { QueueDriveService } from '../ai/QueueDriveService';
import { LEGACY_SESSION_TYPES_SQL } from '../../database/legacySessionTypes';

vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: vi.fn() } }));

// Spawn limits are app settings read at enforcement time (#1931, #2102).
const spawnLimitSettings = vi.hoisted(() => ({ values: {} as Record<string, number> }));
vi.mock('../SettingsService', () => ({
  getSettingsService: () => ({
    get: (key: string) => spawnLimitSettings.values[key] ?? ({ 'agent.maxConcurrentChildSessions': 4, 'agent.maxLifetimeChildSessions': 50 } as Record<string, number>)[key],
  }),
}));

// Isolated in-memory PostgreSQL fixture; never opens the user's live database.
const PG_SCHEMA = `CREATE TABLE worktrees (id TEXT PRIMARY KEY, name TEXT, branch TEXT, path TEXT, workspace_id TEXT, is_archived BOOLEAN DEFAULT FALSE);
  CREATE TABLE ai_sessions (
    id TEXT PRIMARY KEY, workspace_id TEXT, file_path TEXT, provider TEXT, model TEXT, title TEXT,
    session_type TEXT DEFAULT 'session', mode TEXT, agent_role TEXT,
    worktree_id TEXT REFERENCES worktrees(id), parent_session_id TEXT REFERENCES ai_sessions(id) ON DELETE SET NULL,
    created_by_session_id TEXT REFERENCES ai_sessions(id) ON DELETE SET NULL,
    document_context JSONB, provider_config JSONB, provider_session_id TEXT, draft_input TEXT,
    metadata JSONB DEFAULT '{}', has_been_named BOOLEAN, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
    branched_from_session_id TEXT, branch_point_message_id INTEGER, branched_at TIMESTAMPTZ,
    is_archived BOOLEAN DEFAULT FALSE, is_pinned BOOLEAN DEFAULT FALSE, status TEXT DEFAULT 'idle', last_activity TIMESTAMPTZ,
    last_read_timestamp TIMESTAMPTZ, last_document_state JSONB
  );
  CREATE TABLE ai_agent_messages (id INTEGER, session_id TEXT, direction TEXT, hidden BOOLEAN,
    source TEXT, content TEXT, searchable INTEGER, searchable_text TEXT, message_kind TEXT, created_at TIMESTAMPTZ);
  CREATE TABLE queued_prompts (id TEXT PRIMARY KEY, session_id TEXT, prompt TEXT, status TEXT, document_context JSONB);`;

async function openBackend(backend: 'pglite' | 'sqlite') {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-session-tree-'));
  const raw = backend === 'pglite' ? new PGlite() : new SQLiteDatabase({ dbDir: temporary,
    schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 });
  if (raw instanceof PGlite) { await raw.waitReady; await raw.exec(PG_SCHEMA); }
  else await raw.initialize();
  const db: HierarchyDatabase = raw instanceof PGlite ? {
    query: (sql, params) => raw.query(sql, params),
    runTransaction: async statements => { await raw.transaction(async tx => {
      for (const statement of statements) {
        const result = await tx.query(statement.sql, statement.params);
        if (statement.expectedRows !== undefined && result.rows.length !== statement.expectedRows) throw new Error('Transaction conflict');
      }
    }); },
  } : raw;
  return { db, sqlite: raw instanceof SQLiteDatabase ? raw : undefined,
    close: async () => { await raw.close(); fs.rmSync(temporary, { recursive: true, force: true }); } };
}

it.each(['sqlite', 'pglite'] as const)('%s keeps an asked session\'s question state across writes and finds it by its source', async backend => {
  const { db, sqlite, close } = await openBackend(backend);
  try {
    const store = createPGLiteSessionStore(sqlite ? createSQLiteStoreAdapter(sqlite) : db);
    const projectAsk = { sourceSessionId: 'source', sourceProject: '/ws/a', sourceProjectName: 'a', open: [] as string[] };
    for (const id of ['source', 'asked', 'archived', 'other']) {
      await store.create({ id, provider: 'claude-code', workspaceId: '/ws/b', title: id,
        ...(id === 'asked' || id === 'archived' ? { metadata: { projectAsk } } : {}) } as Parameters<typeof store.create>[0]);
    }
    await store.updateMetadata('archived', { isArchived: true });
    await store.updateMetadata('asked', { metadata: { projectAsk: { ...projectAsk, open: ['q1', 'q2'] } } } as Parameters<typeof store.updateMetadata>[1]);
    await store.updateMetadata('asked', { metadata: { hasUnread: true } } as Parameters<typeof store.updateMetadata>[1]);
    expect(readProjectAsk((await store.get('asked'))?.metadata)?.open).toEqual(['q1', 'q2']);
    await store.updateMetadata('asked', { metadata: { projectAsk: { ...projectAsk, open: [] } } } as Parameters<typeof store.updateMetadata>[1]);
    expect(readProjectAsk((await store.get('asked'))?.metadata)).toEqual(projectAsk);
    expect((await db.query<{ id: string }>(LIST_ASKED_BY_SQL, ['source'])).rows.map(row => row.id)).toEqual(['asked']);
  } finally { await close(); }
});

it.each(['sqlite', 'pglite'] as const)('%s session search keeps a balanced quoted phrase adjacent', async backend => {
  const { db, sqlite, close } = await openBackend(backend);
  try {
    const store = createPGLiteSessionStore(sqlite ? createSQLiteStoreAdapter(sqlite) : db);
    for (const [id, text] of [['adjacent', 'foo-bar alpha beta foo'], ['separated', 'foo-bar alpha extra beta foo']]) {
      await store.create({ id, provider: 'claude-code', workspaceId: 'ws-phrase', title: 'Conversation' });
      await db.query(`INSERT INTO ai_agent_messages (session_id, source, direction, content, searchable, searchable_text, message_kind, created_at)
        VALUES ($1, 'user', 'input', $2, 1, $2, 'user', CURRENT_TIMESTAMP)`, [id, text]);
    }
    expect((await store.search('ws-phrase', '"alpha beta"')).map(row => row.id)).toEqual(['adjacent']);
    expect((await store.search('ws-phrase', 'foo-bar "alpha beta"')).map(row => row.id)).toEqual(['adjacent']);
    const phraseWithTerm = (await store.search('ws-phrase', '"alpha beta" foo')).map(row => row.id);
    expect(phraseWithTerm).toEqual(['adjacent']);
    for (const query of ['"alpha beta", foo', '"alpha beta",foo', '"alpha beta"; foo']) {
      expect((await store.search('ws-phrase', query)).map(row => row.id)).toEqual(phraseWithTerm);
    }
    expect(new Set((await store.search('ws-phrase', 'alpha beta')).map(row => row.id))).toEqual(new Set(['adjacent', 'separated']));
    await store.create({ id: 'title-only', provider: 'claude-code', workspaceId: 'ws-phrase-title', title: '"alpha beta" foo' });
    const titleMatch = (await store.search('ws-phrase-title', '"alpha beta" foo')).map(row => row.id);
    expect(titleMatch).toEqual(['title-only']);
    expect((await store.search('ws-phrase-title', '"alpha beta",foo')).map(row => row.id)).toEqual(titleMatch);
  } finally { await close(); }
});

it.each(['pglite', 'sqlite'] as const)('%s executes recursive fetch/count/archive/heal, safe migration and hierarchy guards', async backend => {
  const { db, close } = await openBackend(backend);
  try {
    const store = createPGLiteSessionStore(db);
    await store.create({ id: 'wrapper', provider: 'claude-code', workspaceId: '/p', sessionType: 'workstream' });
    await store.create({ id: 'root', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper' });
    await store.create({ id: 'child', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'root' });
    await store.create({ id: 'leaf', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'child' });
    expect((await migrateSessionTrees(db)).moved).toBe(2);
    expect((await migrateSessionTrees(db)).moved).toBe(0);
    expect((await store.get('leaf'))?.metadata).toMatchObject({ preTreeParentSessionId: 'wrapper' });
    expect((await readSessionSubtree(db, 'wrapper', '/p')).map(row => [row.id, Number(row.depth)])).toEqual([
      ['wrapper', 0], ['root', 1], ['child', 2], ['leaf', 3],
    ]);
    expect((await readSessionSubtree(db, 'wrapper', '/p')).map(row => [row.id, Number(row.descendant_count)])).toEqual([
      ['wrapper', 3], ['root', 2], ['child', 1], ['leaf', 0],
    ]);
    expect(await findSessionTreeRoot(db, 'leaf', '/p')).toBe('wrapper');
    expect((await store.list('/p')).find(row => row.id === 'root')).toMatchObject({ childCount: 1, descendantCount: 2 });
    await expect(store.updateMetadata('root', { parentSessionId: 'leaf' })).rejects.toThrow(/cycle/i);
    await expect(store.updateMetadata('wrapper', { parentSessionId: 'root' })).rejects.toThrow(/roots/i);
    await db.query("INSERT INTO worktrees (id, workspace_id, name, branch, path) VALUES ('wt', '/p', 'wt', 'wt', '/p-wt')");
    await store.create({ id: 'foreign', provider: 'claude-code', workspaceId: '/p', worktreeId: 'wt' });
    await expect(store.updateMetadata('child', { parentSessionId: 'foreign' })).rejects.toThrow(/worktree/i);
    await store.create({ id: 'blitz', provider: 'claude-code', workspaceId: '/p', sessionType: 'blitz' });
    await store.create({ id: 'blitz-worker', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'blitz', worktreeId: 'wt' });
    await store.updateMetadata('root', { isArchived: true });
    expect(Boolean((await store.get('leaf'))?.isArchived)).toBe(true);
    await store.updateMetadata('root', { isArchived: false });
    expect(Boolean((await store.get('leaf'))?.isArchived)).toBe(false);
    await db.query("UPDATE ai_sessions SET is_archived = TRUE WHERE id = 'root'");
    expect((await healArchivedWorkstreamChildren(db)).healed).toBe(2);
    expect((await healArchivedWorkstreamChildren(db)).healed).toBe(0);
    await store.updateMetadata('root', { isArchived: false });
    await store.delete('child');
    expect((await store.get('leaf'))?.parentSessionId).toBe('root');
    await store.updateMetadata('leaf', { parentSessionId: null });
    const [intent] = (await store.listPendingHierarchyIntents!()).filter(row => row.sessionId === 'leaf');
    expect(intent).toMatchObject({ parentSessionId: null, createdBySessionId: null });
    expect(await store.acknowledgeHierarchyIntent!('leaf', intent.revision, null, null)).toBe(true);
    const remote = await store.applyRemoteHierarchySnapshot!([{ sessionId: 'leaf', parentSessionId: 'root' }], () => true);
    expect(remote[0]).toMatchObject({ accepted: true, parentSessionId: 'root', createdBySessionId: null });
    expect((await store.listPendingHierarchyIntents!()).some(row => row.sessionId === 'leaf')).toBe(false);
    // Handoff chains nest one level per spawn and must not stop at a small fixed depth.
    let previous: string | null = null;
    for (let i = 0; i <= 20; i++) {
      await store.create({ id: `chain-${i}`, provider: 'claude-code', workspaceId: '/p', parentSessionId: previous, createdBySessionId: previous });
      previous = `chain-${i}`;
    }
    expect(await findSessionTreeRoot(db, 'chain-20', '/p')).toBe('chain-0');
    expect(Number((await readSessionSubtree(db, 'chain-0', '/p')).find(row => row.id === 'chain-20')?.depth)).toBe(20);
  } finally { await close(); }
});

// A manager receives its children's completion reports and is woken by them,
// so tree placement must never create one (#1858). A move keeps the manager
// only while the manager is still an ancestor, and otherwise clears it.
it.each(['pglite', 'sqlite'] as const)('%s moves never assign a manager and clear one the session left', async backend => {
  const { db, close } = await openBackend(backend);
  try {
    const store = createPGLiteSessionStore(db);
    for (const id of ['peerA', 'peerB', 'spawner']) await store.create({ id, provider: 'claude-code', workspaceId: '/p' });
    for (const id of ['worker', 'sibling', 'remoteWorker']) await store.create({ id, provider: 'claude-code', workspaceId: '/p', parentSessionId: 'spawner', createdBySessionId: 'spawner' });
    const manager = async (id: string) => (await store.get(id))?.createdBySessionId ?? null;

    await store.updateMetadata('peerB', { parentSessionId: 'peerA' });
    expect(await manager('peerB')).toBeNull();
    await store.updateMetadata('worker', { parentSessionId: 'sibling' });
    expect(await manager('worker')).toBe('spawner');
    await store.updateMetadata('worker', { parentSessionId: 'peerA' });
    expect(await manager('worker')).toBeNull();

    const remote = await store.applyRemoteHierarchySnapshot!([
      { sessionId: 'remoteWorker', parentSessionId: 'peerA' },
      { sessionId: 'peerB', parentSessionId: 'spawner' },
    ], () => true);
    expect(remote.map(row => [row.sessionId, row.createdBySessionId])).toEqual([['remoteWorker', null], ['peerB', null]]);
  } finally { await close(); }
});

// The two drivers return different shapes: SQLite gives 0/1 for booleans and
// text for JSON. A 0/1 hasBeenNamed reached the phone and hid every session
// created from it, so assert exact types, not truthiness, on both backends.
it.each(['pglite', 'sqlite'] as const)('%s session reads return booleans and parsed metadata', async backend => {
  const { db, close } = await openBackend(backend);
  try {
    const store = createPGLiteSessionStore(db);
    await store.create({ id: 'plain', provider: 'claude-code', workspaceId: '/p' });
    await store.create({ id: 'named', provider: 'claude-code', workspaceId: '/p' });
    await store.updateMetadata('named', { hasBeenNamed: true, isPinned: true, metadata: { phase: 'planning' } } as any);
    for (const session of [await store.get('plain'), await store.get('named'), ...await store.getMany!(['plain', 'named'])]) {
      expect(typeof session?.hasBeenNamed).toBe('boolean');
      expect(typeof session?.isArchived).toBe('boolean');
      expect(typeof session?.isPinned).toBe('boolean');
      expect(typeof session?.metadata).toBe('object');
    }
    expect((await store.get('named'))).toMatchObject({ hasBeenNamed: true, isPinned: true, metadata: { phase: 'planning' } });
    expect((await store.get('plain'))?.hasBeenNamed).toBe(false);
    for (const row of await store.list('/p')) {
      expect(typeof row.isArchived).toBe('boolean');
      expect(typeof row.isPinned).toBe('boolean');
    }
  } finally { await close(); }
});

it('legacy startup conversion preserves real tree parents as sessions', async () => {
  const raw = new PGlite();
  try {
    await raw.waitReady; await raw.exec(PG_SCHEMA);
    await raw.query("INSERT INTO ai_sessions (id, session_type) VALUES ('root', 'session'), ('wrapper', 'workstream')");
    await raw.query("INSERT INTO ai_sessions (id, parent_session_id) VALUES ('leaf', 'root')");
    await raw.exec(LEGACY_SESSION_TYPES_SQL);
    expect((await raw.query("SELECT session_type FROM ai_sessions WHERE id = 'root'")).rows).toEqual([{ session_type: 'session' }]);
  } finally { await raw.close(); }
});

it.each(['pglite', 'sqlite'] as const)('%s excludes drag-acquired history from lifetime limits, but counts running sessions', async backend => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-session-limit-'));
  const raw = backend === 'pglite' ? new PGlite() : new SQLiteDatabase({ dbDir: temporary,
    schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 });
  try {
    if (raw instanceof PGlite) { await raw.waitReady; await raw.exec(PG_SCHEMA); }
    else await raw.initialize();
    await raw.query("INSERT INTO ai_sessions (id, workspace_id, provider) VALUES ('old', '/p', 'claude-code'), ('new', '/p', 'claude-code')");
    for (let i = 0; i < 50; i++) await raw.query(`INSERT INTO ai_sessions (id, workspace_id, provider, created_by_session_id, metadata)
      VALUES ($1, '/p', 'claude-code', 'new', $2)`, [`s${i}`, JSON.stringify({ originalSpawnerSessionId: 'old', managerReassignedByUser: true })]);
    await expect(assertChildSpawnCapacity('/p', 'new', raw)).resolves.toBeUndefined();
    expect(await getSpawnedSessionRows('old', '/p', raw)).toHaveLength(0);
    expect(await getSpawnedSessionRows('new', '/p', raw)).toHaveLength(50);
    const pending = await Promise.all([0, 1, 2, 3].map(index => reserveChildSpawnCapacity('/p', 'new', `reserved${index}`, raw)));
    try {
      await expect(reserveChildSpawnCapacity('/p', 'new', 'fifth', raw)).rejects.toThrow(/running at once/i);
      await raw.query("INSERT INTO ai_sessions (id, provider, workspace_id, created_by_session_id, status) VALUES ('reserved0', 'claude-code', '/p', 'new', 'running')");
      await expect(reserveChildSpawnCapacity('/p', 'new', 'fifth', raw)).rejects.toThrow(/running at once/i);
    } finally { pending.forEach(release => release()); }
    await raw.query("DELETE FROM ai_sessions WHERE id = 'reserved0'");
    await raw.query("INSERT INTO ai_sessions (id, provider, workspace_id) VALUES ('limit', 'claude-code', '/p')");
    for (let index = 0; index < 49; index++) await raw.query("INSERT INTO ai_sessions (id, provider, workspace_id, created_by_session_id) VALUES ($1, 'claude-code', '/p', 'limit')", [`limit${index}`]);
    const reservations = await Promise.allSettled([reserveChildSpawnCapacity('/p', 'limit', 'last-slot', raw), reserveChildSpawnCapacity('/p', 'limit', 'over-limit', raw)]);
    expect(reservations.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of reservations) if (result.status === 'fulfilled') result.value();
    await raw.query("UPDATE ai_sessions SET status = 'running' WHERE id IN ('s0','s1','s2','s3')");
    await expect(assertChildSpawnCapacity('/p', 'new', raw)).rejects.toThrow(/running at once/i);
  } finally { await raw.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
});

it.each(['pglite', 'sqlite'] as const)('%s resumes migration and preserves null provenance across interrupted batches', async backend => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-tree-resume-'));
  const raw = backend === 'pglite' ? new PGlite() : new SQLiteDatabase({ dbDir: temporary, schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 });
  try {
    if (raw instanceof PGlite) { await raw.waitReady; await raw.exec(PG_SCHEMA); } else await raw.initialize();
    const db: HierarchyDatabase = raw instanceof PGlite ? { query: (sql, params) => raw.query(sql, params), runTransaction: async statements => { await raw.transaction(async tx => { for (const statement of statements) await tx.query(statement.sql, statement.params); }); } } : raw;
    const store = createPGLiteSessionStore(db);
    await store.create({ id: 'wrapper', provider: 'claude-code', workspaceId: '/p', sessionType: 'workstream' });
    await store.create({ id: 'root', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper' });
    await store.create({ id: 'escaped', provider: 'claude-code', workspaceId: '/p', createdBySessionId: 'root' });
    for (let index = 0; index < 100; index++) await store.create({ id: `m${index}`, provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'root' });
    await store.create({ id: 'leaf', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'm0' });
    let transactions = 0;
    const interrupted = { query: db.query.bind(db), runTransaction: async (statements: any[]) => { if (++transactions === 2) throw new Error('interrupted'); await db.runTransaction!(statements); } };
    await expect(migrateSessionTrees(interrupted)).rejects.toThrow('interrupted');
    expect((await store.get('escaped'))?.metadata).toHaveProperty('preTreeParentSessionId', null);
    expect((await migrateSessionTrees(db)).moved).toBeGreaterThan(0);
    expect((await store.get('leaf'))?.parentSessionId).toBe('m0');
    expect(await migrateSessionTrees(db)).toEqual({ moved: 0 });
    for (const id of ['A', 'B', 'unspawned']) await store.create({ id, provider: 'claude-code', workspaceId: '/p' });
    for (const parentSessionId of ['A', 'B', 'A']) await store.updateMetadata('unspawned', { parentSessionId });
    expect((await store.get('unspawned'))?.metadata).toHaveProperty('originalSpawnerSessionId', null);
  } finally { await raw.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
});


it.each(['pglite', 'sqlite'] as const)('%s keeps deferred launches charged through actual queue-drive window recovery', async backend => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-tree-deferred-'));
  const raw = backend === 'pglite' ? new PGlite() : new SQLiteDatabase({ dbDir: temporary, schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 });
  let available = false;
  const listeners = new Set<() => void>();
  const driver = new QueueDriveService({
    attempt: async ({ sessionId }) => {
      if (!available) return { kind: 'deferred', reason: 'no-window' };
      await raw.query("UPDATE queued_prompts SET status='executing' WHERE session_id=$1", [sessionId]);
      await raw.query("UPDATE ai_sessions SET status='running' WHERE id=$1", [sessionId]);
      return { kind: 'dispatched' };
    },
    onWindowAvailable: (_workspace, callback) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    onSessionIdle: () => () => {}, logInfo: () => {}, logWarn: () => {}, logError: () => {},
  });
  try {
    if (raw instanceof PGlite) { await raw.waitReady; await raw.exec(PG_SCHEMA); } else await raw.initialize();
    await raw.query("INSERT INTO ai_sessions (id, workspace_id, provider) VALUES ('manager', '/p', 'claude-code')");
    for (let index = 0; index < 4; index++) {
      const id = `queued${index}`;
      const release = await reserveChildSpawnCapacity('/p', 'manager', id, raw);
      try {
        await raw.query("INSERT INTO ai_sessions (id, workspace_id, provider, created_by_session_id) VALUES ($1, '/p', 'claude-code', 'manager')", [id]);
        await raw.query("INSERT INTO queued_prompts (id, session_id, prompt, status) VALUES ($1, $1, 'launch', 'pending')", [id]);
        expect(await driver.drive(id, '/p', 'meta-agent')).toEqual({ kind: 'deferred', reason: 'no-window' });
      } finally { release(); }
    }
    await expect(reserveChildSpawnCapacity('/p', 'manager', 'fifth', raw)).rejects.toThrow(/running at once/i);
    available = true;
    for (const callback of [...listeners]) callback();
    await vi.waitFor(async () => expect((await raw.query("SELECT id FROM ai_sessions WHERE status='running'")).rows).toHaveLength(4));
    await expect(assertChildSpawnCapacity('/p', 'manager', raw)).rejects.toThrow(/running at once/i);
    await raw.query("UPDATE ai_sessions SET status='idle' WHERE id='queued0'");
    await expect(assertChildSpawnCapacity('/p', 'manager', raw)).rejects.toThrow(/running at once/i);
    await raw.query("UPDATE queued_prompts SET status='completed' WHERE session_id='queued0'");
    await expect(assertChildSpawnCapacity('/p', 'manager', raw)).resolves.toBeUndefined();
  } finally { driver.dispose(); await raw.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
});

it.each(['pglite', 'sqlite'] as const)('%s never stores a workstream container as a manager, on create or move', async backend => {
  const { db, close } = await openBackend(backend);
  try {
    const store = createPGLiteSessionStore(db);
    const manager = async (id: string) => (await db.query<{ created_by_session_id: string | null }>('SELECT created_by_session_id FROM ai_sessions WHERE id = $1', [id])).rows[0].created_by_session_id;
    await store.create({ id: 'ws', provider: 'claude-code', workspaceId: '/p', sessionType: 'workstream' });
    await store.create({ id: 'spawner', provider: 'claude-code', workspaceId: '/p' });
    // A phone or any caller creating a child in the container names it as manager.
    await store.create({ id: 'inside', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'ws', createdBySessionId: 'ws' });
    expect(await manager('inside')).toBeNull();
    await store.create({ id: 'moved', provider: 'claude-code', workspaceId: '/p', createdBySessionId: 'spawner' });
    await store.updateMetadata('moved', { parentSessionId: 'ws', createdBySessionId: 'ws' });
    expect(await manager('moved')).toBeNull();
    // Without an explicit manager, the move rule drops a manager that is no longer an ancestor.
    await store.create({ id: 'plain', provider: 'claude-code', workspaceId: '/p', createdBySessionId: 'spawner' });
    await store.updateMetadata('plain', { parentSessionId: 'ws' });
    expect(await manager('plain')).toBeNull();
  } finally { await close(); }
});

// Each recursion step filters on parent and workspace. With a constant
// workspace filter SQLite drove the step from idx_ai_sessions_workspace and
// walked every session in the project per level: 93ms for a 51-session
// workstream on an 11,000-session database, versus 1ms by parent.
it('walks session subtrees by parent, not by scanning the workspace, on SQLite', async () => {
  const { db, close } = await openBackend('sqlite');
  try {
    for (const [sql, params] of [[SESSION_SUBTREE_SQL, ['root', '/p']], [`${SESSION_DESCENDANTS_CTE} SELECT id FROM session_subtree`, ['root']]] as const) {
      const { rows } = await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, [...params]);
      const step = rows.map(row => row.detail).join(' | ').split('RECURSIVE STEP')[1];
      expect(step).toMatch(/^ \| SCAN p \| SEARCH c USING INDEX idx_ai_sessions_parent \(parent_session_id=\?\)/);
    }
  } finally { await close(); }
});

it.each(['pglite', 'sqlite'] as const)('%s reads the spawn limits from settings and names them when refusing (#1931, #2102)', async backend => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-spawn-limits-'));
  const raw = backend === 'pglite' ? new PGlite() : new SQLiteDatabase({ dbDir: temporary,
    schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 });
  try {
    if (raw instanceof PGlite) { await raw.waitReady; await raw.exec(PG_SCHEMA); }
    else await raw.initialize();
    await raw.query("INSERT INTO ai_sessions (id, workspace_id, provider) VALUES ('mgr', '/p', 'claude-code')");
    for (let i = 0; i < 5; i++) await raw.query("INSERT INTO ai_sessions (id, workspace_id, provider, created_by_session_id, status) VALUES ($1, '/p', 'claude-code', 'mgr', 'running')", [`c${i}`]);

    // Defaults keep today's limits: 5 running children is over 4.
    spawnLimitSettings.values = {};
    await expect(assertChildSpawnCapacity('/p', 'mgr', raw)).rejects.toThrow(/Max concurrent child sessions/);

    // A raised concurrent limit is honored without a restart.
    spawnLimitSettings.values = { 'agent.maxConcurrentChildSessions': 8 };
    await expect(assertChildSpawnCapacity('/p', 'mgr', raw)).resolves.toBeUndefined();

    // A lowered lifetime limit refuses and names its setting.
    spawnLimitSettings.values = { 'agent.maxConcurrentChildSessions': 8, 'agent.maxLifetimeChildSessions': 5 };
    await expect(assertChildSpawnCapacity('/p', 'mgr', raw)).rejects.toThrow(/Max child sessions per agent/);
  } finally {
    spawnLimitSettings.values = {};
    await raw.close(); fs.rmSync(temporary, { recursive: true, force: true });
  }
});
