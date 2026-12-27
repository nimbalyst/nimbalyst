import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkWorktreeArchiveConsistency, createWorktreeStore } from '../WorktreeStore';
import * as fs from 'fs';

vi.mock('fs', () => ({
  existsSync: vi.fn(),
}));

describe('getGroupHeader', () => {
  it('is the oldest unarchived session, the row the phone draws the group as', async () => {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, worktree_id TEXT, is_archived INTEGER, created_at INTEGER);
        INSERT INTO ai_sessions VALUES ('archived', 'a', 1, 1), ('c', 'a', NULL, 2), ('b', 'a', 0, 2), ('new', 'a', 0, 3), ('other', 'z', 0, 0);
      `);
      const store = createWorktreeStore({
        query: async (sql: string, params: string[]) => ({ rows: db.prepare(sql).all({ 1: params[0] }) }),
      } as never);
      expect(await store.getGroupHeader('a')).toEqual({ sessionId: 'b', sessionCount: 3 });
      expect(await store.getGroupHeader('none')).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe('checkWorktreeArchiveConsistency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('leaves children of archived workstreams archived across launches while recovering independent sessions', async () => {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(':memory:');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    try {
      db.exec(`
        CREATE TABLE worktrees (id TEXT PRIMARY KEY, path TEXT, is_archived INTEGER);
        CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, workspace_id TEXT, worktree_id TEXT, is_archived INTEGER);
        INSERT INTO worktrees VALUES ('a', '/a', 0), ('b', '/b', 0);
        INSERT INTO ai_sessions VALUES
          ('parent', NULL, 'ws', NULL, 1), ('child', 'parent', 'ws', 'a', 1),
          ('grandchild', 'child', 'ws', 'a', 1), ('other', NULL, 'ws', 'b', 1);
      `);
      const adapter = {
        async query<T>(sql: string, params: string[] = []) {
          const statement = db.prepare(sql);
          const bindings = params.length ? [{ 1: params[0] }] : [];
          if (statement.reader) return { rows: statement.all(...bindings) as T[] };
          statement.run(...bindings);
          return { rows: [] as T[] };
        },
      };
      const first = await checkWorktreeArchiveConsistency(adapter);
      expect(first.map(r => r.worktreeId)).toEqual(['b']);
      expect(await checkWorktreeArchiveConsistency(adapter)).toEqual([]);
      expect(db.prepare('SELECT id FROM ai_sessions WHERE is_archived = 0').all()).toEqual([{ id: 'other' }]);
    } finally {
      db.close();
    }
  });

  it('archives lingering visible sessions for an already-archived worktree', async () => {
    const db = {
      query: vi.fn(async (sql: string, params?: any[]) => {
        if (sql.includes('HAVING COUNT(s.id) > 0 AND COUNT(s.id) = COUNT(CASE WHEN s.is_archived = true THEN 1 END)')) {
          return { rows: [] };
        }

        if (sql.includes('WHERE w.is_archived = true')) {
          return {
            rows: [{
              worktree_id: 'wt-1',
              worktree_path: '/tmp/wt-1',
              session_count: 2,
              visible_session_count: 1,
            }],
          };
        }

        if (sql.includes('UPDATE ai_sessions') && params?.[0] === 'wt-1') {
          return { rows: [] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      }),
    } as any;

    const results = await checkWorktreeArchiveConsistency(db);

    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('SET is_archived = true'),
      ['wt-1']
    );
    expect(results).toEqual([
      {
        worktreeId: 'wt-1',
        action: 'completed',
        details: 'Worktree already archived; marked 1 lingering session(s) as archived',
      },
    ]);
    expect(fs.existsSync).not.toHaveBeenCalled();
  });

  it('leaves queued archives to the queue replay, with or without their checkout on disk', async () => {
    vi.mocked(fs.existsSync).mockImplementation((p) => !String(p).endsWith('gone'));
    const db = {
      query: vi.fn(async (sql: string, _params?: any[]): Promise<{ rows: any[] }> => {
        if (sql.includes('HAVING COUNT(s.id) > 0 AND COUNT(s.id) = COUNT(CASE WHEN s.is_archived = true THEN 1 END)')) {
          return {
            rows: ['queued', 'queued-gone', 'stale', 'gone'].map((id) => ({
              worktree_id: id,
              worktree_path: `/tmp/${id}`,
              session_count: 1,
              archived_session_count: 1,
            })),
          };
        }
        if (sql.includes('RETURNING id')) return { rows: [{ id: 'restored' }] };
        return { rows: [] };
      }),
    };

    const results = await checkWorktreeArchiveConsistency(db, { pendingArchiveIds: ['queued', 'queued-gone'] });

    // The replay that runs next deletes the queued checkout; reverting here
    // would leave its sessions visible on a deleted worktree. Completing an
    // already-deleted one here would make the replay skip it, leaving its
    // super loop unarchived and its registration in the source repo.
    const updated = db.query.mock.calls
      .filter(([sql]) => sql.includes('UPDATE'))
      .map(([sql, params]) => [sql.includes('UPDATE worktrees') ? 'worktree archived' : 'sessions reverted', params?.[0]]);
    expect(updated).toEqual([['sessions reverted', 'stale'], ['worktree archived', 'gone']]);
    expect(results.map((r) => [r.worktreeId, r.action])).toEqual([['stale', 'reverted'], ['gone', 'completed']]);
  });
});

/**
 * `source_folder_path` records which root of a multi-root workspace a worktree
 * was branched from. `workspace_id` stays the primary root, so without this
 * column a worktree cut from an attached repo is indistinguishable from one cut
 * from the project itself.
 */
describe('worktree source folder', () => {
  const makeDb = () => {
    const calls: Array<{ sql: string; params?: any[] }> = [];
    const db = {
      query: vi.fn(async (sql: string, params?: any[]) => {
        calls.push({ sql, params });
        return { rows: [] };
      }),
    };
    return { db, calls };
  };

  const worktree = {
    id: 'wt-1',
    name: 'feature',
    path: '/proj_worktrees/feature',
    branch: 'worktree/feature',
    baseBranch: 'main',
    projectPath: '/proj',
    createdAt: 1_700_000_000_000,
  };

  it('defaults to the primary root when the caller names no source folder', async () => {
    const { db, calls } = makeDb();

    await createWorktreeStore(db).create(worktree);

    const insert = calls.find((c) => c.sql.includes('INSERT INTO worktrees'));
    expect(insert?.sql).toContain('source_folder_path');
    expect(insert?.params?.[6]).toBe('/proj');
  });

  it('records the attached root a worktree was branched from', async () => {
    const { db, calls } = makeDb();

    await createWorktreeStore(db).create({ ...worktree, sourceFolderPath: '/other/collab' });

    const insert = calls.find((c) => c.sql.includes('INSERT INTO worktrees'));
    expect(insert?.params?.[1]).toBe('/proj');
    expect(insert?.params?.[6]).toBe('/other/collab');
  });

  it('reads a pre-multi-root row as having come from the primary root', async () => {
    const db = {
      query: vi.fn(async (): Promise<{ rows: any[] }> => ({
        rows: [{
          id: 'wt-1',
          workspace_id: '/proj',
          name: 'feature',
          path: '/proj_worktrees/feature',
          branch: 'worktree/feature',
          base_branch: 'main',
          source_folder_path: null,
          created_at: 1_700_000_000_000,
          updated_at: 1_700_000_000_000,
        }],
      })),
    };

    const found = await createWorktreeStore(db).get('wt-1');

    expect(found?.sourceFolderPath).toBe('/proj');
  });
});
