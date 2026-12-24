/**
 * Failing-test-first deliverable for NIM-807.
 *
 * Renaming a project must update workspace_id AND rewrite absolute file_path
 * prefixes across ai_sessions, session_files, and document_history. The
 * original implementation issued PostgreSQL-only SQL
 * (`SUBSTRING(file_path FROM LENGTH($2) + 1)` plus text `||` concat), which
 * the PG->SQLite dialect translator mangled into
 * `json_patch($p1, SUBSTRIN)G(...)` — producing `SqliteError: near "G"` and
 * rolling the rename back. This test reproduces that against a real SQLite
 * backend and must flip red->green with the fix.
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

// ProjectMigrationService -> WindowManager calls app.on() at module load; the
// shared setup mock only stubs app.getPath. Extend it here.
vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../../test-stubs/privateUserData')).testApp.getPath,
    getName: vi.fn(() => 'test-app'),
    getVersion: vi.fn(() => '1.0.0'),
    on: vi.fn(),
  },
}));

const claudeConfigDir = vi.hoisted(() => ({ value: '' }));
// Paths whose rename fails with EXDEV, simulating a move to another volume.
const crossVolume = vi.hoisted(() => ({ sources: new Set<string>() }));
// When set, the credential move in the settings step throws, failing the move late.
const settingsMoveFails = vi.hoisted(() => ({ value: false }));
// Every credential move as [from, to], and a switch that fails the recent-projects save.
const credentialMoves = vi.hoisted(() => ({ calls: [] as Array<[string, string]> }));
const credentialScopes = vi.hoisted(() => new Set<string>());
const recentSaveFails = vi.hoisted(() => ({ value: false }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (crossVolume.sources.has(from)) {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      }
      return actual.rename(from, to);
    },
  };
});
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/claudeConfigDir', () => ({
  resolveClaudeConfigDir: () => claudeConfigDir.value,
}));
vi.mock('../credentials/providerCredentials', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getProviderCredentials: () => ({
    moveWorkspace: vi.fn((from: string, to: string) => {
      if (settingsMoveFails.value) throw new Error('credential move failed');
      credentialMoves.calls.push([from, to]);
      if (!credentialScopes.delete(from)) return;
      credentialScopes.add(to);
      return () => {
        credentialMoves.calls.push([to, from]);
        credentialScopes.delete(to);
        credentialScopes.add(from);
      };
    }),
  }),
}));
vi.mock('../../utils/store', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getRecentItems: () => [],
  invalidateWorkspaceStoreCache: vi.fn(),
  store: {
    set: vi.fn(() => {
      if (recentSaveFails.value) throw new Error('recent projects save failed');
    }),
  },
}));

import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { ProjectMigrationService } from '../ProjectMigrationService';
import { encodeWorkspaceDir } from '../ClaudeCodeSessionScanner';
import PrivateSettingsStore from '../../utils/privateSettingsStore';
import { setOrchestrationProject, addInboundProject, getProjectOrchestration } from '../agentInboundProjects';

const SCHEMA_DIR = path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas');

describe('ProjectMigrationService.migrateDatabase (SQLite backend)', () => {
  let tmp: string;
  let sqlite: SQLiteDatabase;

  const oldPath = '/Users/test/projects/my_project';
  const newPath = '/Users/test/projects/renamed_project';

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-projmigrate-'));
    sqlite = new SQLiteDatabase({
      dbDir: path.join(tmp, 'sqlite-db'),
      schemaDir: SCHEMA_DIR,
      slowQueryThresholdMs: 1000,
      sampleRate: 0,
    });
    await sqlite.initialize();

    await sqlite.query(
      `INSERT INTO ai_sessions (id, workspace_id, file_path, provider) VALUES ($1, $2, $3, $4)`,
      ['s1', oldPath, `${oldPath}/notes/foo.md`, 'claude'],
    );
    await sqlite.query(
      `INSERT INTO session_files (id, session_id, workspace_id, file_path, link_type) VALUES ($1, $2, $3, $4, $5)`,
      ['f1', 's1', oldPath, `${oldPath}/notes/foo.md`, 'edited'],
    );
    await sqlite.query(
      `INSERT INTO document_history (workspace_id, file_path, content, timestamp) VALUES ($1, $2, $3, $4)`,
      [oldPath, `${oldPath}/notes/foo.md`, Buffer.from('hello'), 1],
    );
  });

  afterEach(async () => {
    await sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('rewrites workspace_id and absolute file_path prefixes without a SQL syntax error', async () => {
    const service = new ProjectMigrationService(sqlite as any);

    // Reproduces the failing path: the private migrateDatabase must run all
    // of its UPDATEs against SQLite without throwing.
    await expect(
      (service as any).migrateDatabase(oldPath, newPath),
    ).resolves.toBeUndefined();

    const session = await sqlite.query<{ workspace_id: string; file_path: string }>(
      `SELECT workspace_id, file_path FROM ai_sessions WHERE id = $1`,
      ['s1'],
    );
    expect(session.rows[0].workspace_id).toBe(newPath);
    expect(session.rows[0].file_path).toBe(`${newPath}/notes/foo.md`);

    const file = await sqlite.query<{ workspace_id: string; file_path: string }>(
      `SELECT workspace_id, file_path FROM session_files WHERE id = $1`,
      ['f1'],
    );
    expect(file.rows[0].workspace_id).toBe(newPath);
    expect(file.rows[0].file_path).toBe(`${newPath}/notes/foo.md`);

    const history = await sqlite.query<{ workspace_id: string; file_path: string }>(
      `SELECT workspace_id, file_path FROM document_history`,
    );
    expect(history.rows[0].workspace_id).toBe(newPath);
    expect(history.rows[0].file_path).toBe(`${newPath}/notes/foo.md`);
  });

  it('rewrites trailing and mixed Windows separators without touching sibling prefixes', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const service = new ProjectMigrationService(sqlite as any);
    const paths = ['C:/proj/a', 'C:/proj\\b', 'C:/proj-other/c'];
    for (const file of paths) {
      await sqlite.query('INSERT INTO ai_sessions (id, workspace_id, file_path, provider) VALUES ($1, $2, $3, $4)',
        [file, 'C:/proj/', file, 'claude']);
    }
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      await (service as any).migrateDatabase('C:/proj/', 'C:/new');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    const result = await sqlite.query<{ file_path: string }>('SELECT file_path FROM ai_sessions WHERE workspace_id = $1', ['C:/new']);
    expect(result.rows.map(row => row.file_path).sort()).toEqual(['C:/new/a', 'C:/new\\b', 'C:/proj-other/c']);
  });

  it('keeps /tmp/proj-other file paths when moving /tmp/proj', async () => {
    await sqlite.query("UPDATE ai_sessions SET workspace_id = '/tmp/proj', file_path = '/tmp/proj-other/a'");
    await (new ProjectMigrationService(sqlite as any) as any).migrateDatabase('/tmp/proj', '/tmp/new');
    expect((await sqlite.query('SELECT file_path FROM ai_sessions')).rows).toEqual([{ file_path: '/tmp/proj-other/a' }]);
  });

  it('moves pending wakeups and queued tracker changes to the new path', async () => {
    await sqlite.query(
      `INSERT INTO ai_session_wakeups (id, session_id, workspace_id, prompt, fire_at) VALUES ($1, $2, $3, $4, $5)`,
      ['w1', 's1', oldPath, 'check the build', '2030-01-01T00:00:00.000Z'],
    );
    await sqlite.query(
      `INSERT INTO tracker_transactions (client_mutation_id, item_id, workspace_path, state, kind) VALUES ($1, $2, $3, $4, $5)`,
      ['m1', 'item-1', oldPath, 'queued', 'update'],
    );

    await (new ProjectMigrationService(sqlite as any) as any).migrateDatabase(oldPath, newPath);

    const wakeup = await sqlite.query<{ workspace_id: string }>(`SELECT workspace_id FROM ai_session_wakeups WHERE id = $1`, ['w1']);
    expect(wakeup.rows[0].workspace_id).toBe(newPath);
    const txn = await sqlite.query<{ workspace_path: string }>(`SELECT workspace_path FROM tracker_transactions WHERE client_mutation_id = $1`, ['m1']);
    expect(txn.rows[0].workspace_path).toBe(newPath);
  });
});

describe('ProjectMigrationService.moveProject with worktrees (SQLite backend)', () => {
  let tmp: string;
  let sqlite: SQLiteDatabase;
  let db: any;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
    }).trim();

  beforeEach(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nim-projmove-')));
    claudeConfigDir.value = path.join(tmp, 'claude');
    sqlite = new SQLiteDatabase({
      dbDir: path.join(tmp, 'sqlite-db'),
      schemaDir: SCHEMA_DIR,
      slowQueryThresholdMs: 1000,
      sampleRate: 0,
    });
    await sqlite.initialize();
    db = {
      query: sqlite.query.bind(sqlite),
      runTransaction: vi.fn(sqlite.runTransaction.bind(sqlite)),
      createBackup: async () => ({ success: true, backupPath: path.join(tmp, 'backup.sqlite') }),
    };
  });

  afterEach(async () => {
    crossVolume.sources.clear();
    settingsMoveFails.value = false;
    recentSaveFails.value = false;
    credentialMoves.calls = [];
    credentialScopes.clear();
    const settings = new PrivateSettingsStore({ name: 'workspace-settings' });
    for (const folder of ['source', 'destination']) {
      settings.delete('ws:' + Buffer.from(path.join(tmp, folder)).toString('base64url'));
    }
    await sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function makeProjectWithWorktree() {
    const projectPath = path.join(tmp, 'src', 'proj');
    fs.mkdirSync(projectPath, { recursive: true });
    git(projectPath, 'init', '-q', '-b', 'main');
    // Sandbox guard: the repo must be the temp project, never this checkout.
    expect(git(projectPath, 'rev-parse', '--show-toplevel')).toBe(projectPath);
    fs.writeFileSync(path.join(projectPath, 'a.txt'), 'a');
    git(projectPath, 'add', 'a.txt');
    git(projectPath, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

    const worktreePath = path.join(tmp, 'src', 'proj_worktrees', 'wt1');
    git(projectPath, 'worktree', 'add', '-q', '-b', 'worktree/wt1', worktreePath);
    await sqlite.query(
      `INSERT INTO worktrees (id, workspace_id, name, path, branch, is_archived) VALUES ($1, $2, $3, $4, $5, $6)`,
      ['w1', projectPath, 'wt1', worktreePath, 'worktree/wt1', true],
    );
    await sqlite.query(
      `INSERT INTO session_files (id, session_id, workspace_id, file_path, link_type) VALUES ($1, $2, $3, $4, $5)`,
      ['f1', 's1', worktreePath, `${worktreePath}/a.txt`, 'edited'],
    );
    return { projectPath, worktreePath };
  }

  it('moves a project with an archived worktree and keeps the worktree linked to git', async () => {
    const { projectPath } = await makeProjectWithWorktree();
    await setOrchestrationProject(projectPath);
    await addInboundProject(path.join(projectPath, 'nested-project'), projectPath);
    const service = new ProjectMigrationService(db);

    expect(await service.canMoveProject(projectPath)).toEqual({ canMove: true });

    fs.mkdirSync(path.join(tmp, 'dest'));
    const newPath = path.join(tmp, 'dest', 'proj');
    const newWorktreePath = path.join(tmp, 'dest', 'proj_worktrees', 'wt1');
    const result = await service.moveProject(projectPath, newPath);
    expect(result).toMatchObject({ success: true, newPath });
    expect(getProjectOrchestration()).toEqual({ project: newPath, targets: [path.join(newPath, 'nested-project')] });

    expect(fs.existsSync(path.join(newWorktreePath, 'a.txt'))).toBe(true);
    // git sees the worktree from the new main repo, and the worktree resolves its repo.
    expect(git(newPath, 'worktree', 'list', '--porcelain')).toContain(`worktree ${newWorktreePath}`);
    expect(git(newWorktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('worktree/wt1');
    expect(git(newWorktreePath, 'rev-parse', '--git-common-dir')).toBe(path.join(newPath, '.git'));

    const wt = await sqlite.query<{ workspace_id: string; path: string }>(
      `SELECT workspace_id, path FROM worktrees WHERE id = $1`,
      ['w1'],
    );
    expect(wt.rows[0]).toEqual({ workspace_id: newPath, path: newWorktreePath });

    const file = await sqlite.query<{ workspace_id: string; file_path: string }>(
      `SELECT workspace_id, file_path FROM session_files WHERE id = $1`,
      ['f1'],
    );
    expect(file.rows[0]).toEqual({ workspace_id: newWorktreePath, file_path: `${newWorktreePath}/a.txt` });
  });

  it('undoes only changed rows when a shorter rename fails before file paths are rewritten', async () => {
    const source = path.join(tmp, 'project-long');
    const destination = path.join(tmp, 'project');
    fs.mkdirSync(source);
    await sqlite.query(
      `INSERT INTO session_files (id, session_id, workspace_id, file_path, link_type)
       VALUES ('a', 's1', $1, $2, 'edited'), ('b', 's2', $3, $4, 'edited')`,
      [source, path.join(source, 'a.txt'), destination, path.join(destination, 'b.txt')],
    );
    const query = db.query;
    db.query = async (sql: string, params: unknown[]) => {
      if (sql.startsWith('UPDATE document_history SET workspace_id') && params[0] === destination) {
        throw new Error('interrupted migration');
      }
      return query(sql, params);
    };
    const result = await new ProjectMigrationService(db).renameProject(source, 'project');
    expect(result).toMatchObject({ success: false, error: 'interrupted migration' });
    expect(fs.existsSync(source)).toBe(true);
    const files = await sqlite.query('SELECT workspace_id, file_path FROM session_files ORDER BY id');
    expect(files.rows).toEqual([
      { workspace_id: source, file_path: path.join(source, 'a.txt') },
      { workspace_id: destination, file_path: path.join(destination, 'b.txt') },
    ]);
  });

  it.each(['project', 'worktrees', 'claude'])('restores records independently when the %s folder cannot return', async blocked => {
    const { projectPath, worktreePath } = await makeProjectWithWorktree();
    const destination = path.join(tmp, 'new');
    const newWorktree = path.join(tmp, 'new_worktrees', 'wt1');
    const sessions = path.join(claudeConfigDir.value, 'projects', encodeWorkspaceDir(projectPath));
    fs.mkdirSync(sessions, { recursive: true });
    credentialScopes.add(projectPath);
    credentialScopes.add(worktreePath);
    const result = await new ProjectMigrationService(db).moveProject(projectPath, destination, phase => {
      if (phase !== 'repairing-worktrees') return;
      fs.mkdirSync({ project: projectPath, worktrees: path.dirname(worktreePath), claude: sessions }[blocked]!);
      throw new Error('late failure');
    });
    const owner = blocked === 'project' ? destination : projectPath;
    const checkout = blocked === 'worktrees' ? newWorktree : worktreePath;
    expect((await sqlite.query('SELECT workspace_id, path FROM worktrees')).rows).toEqual([{ workspace_id: owner, path: checkout }]);
    expect(credentialScopes).toEqual(new Set([owner, checkout]));
    expect(result.error).toContain('records may be split');
    expect(result.error).toContain(path.join(tmp, 'backup.sqlite'));
  });

  it.each([true, false])('tries one undo transaction then falls back per statement (step fails: %s)', async fails => {
    const { projectPath, worktreePath } = await makeProjectWithWorktree();
    db.runTransaction.mockRejectedValueOnce(new Error('transaction failed'));
    const query = db.query;
    db.query = (sql: string, params: unknown[]) => {
      if (fails && sql.startsWith('UPDATE worktrees SET path') && params[0] === worktreePath) {
        throw new Error('failed undo');
      }
      return query(sql, params);
    };
    recentSaveFails.value = true;
    const result = await new ProjectMigrationService(db).moveProject(projectPath, path.join(tmp, 'new'));
    expect(db.runTransaction).toHaveBeenCalledTimes(1);
    expect((await sqlite.query('SELECT workspace_id FROM worktrees')).rows).toEqual([{ workspace_id: projectPath }]);
    if (fails) {
      expect(result.error).toContain('records may be split');
      expect(result.error).toContain(path.join(tmp, 'backup.sqlite'));
    } else {
      expect(result.error).toBe('recent projects save failed');
    }
  });

  it('puts database records back on the old paths when a later step fails', async () => {
    const { projectPath, worktreePath } = await makeProjectWithWorktree();
    await sqlite.query(
      `INSERT INTO session_files (id, session_id, workspace_id, file_path, link_type) VALUES ($1, $2, $3, $4, $5)`,
      ['f2', 's2', projectPath, `${projectPath}/a.txt`, 'edited'],
    );
    settingsMoveFails.value = true;
    const service = new ProjectMigrationService(db);

    fs.mkdirSync(path.join(tmp, 'dest'));
    const newPath = path.join(tmp, 'dest', 'proj');
    const result = await service.moveProject(projectPath, newPath);
    expect(result).toMatchObject({ success: false, error: 'credential move failed' });

    expect(fs.existsSync(path.join(projectPath, 'a.txt'))).toBe(true);
    const files = await sqlite.query<{ id: string; workspace_id: string; file_path: string }>(
      `SELECT id, workspace_id, file_path FROM session_files ORDER BY id`,
    );
    expect(files.rows).toEqual([
      { id: 'f1', workspace_id: worktreePath, file_path: `${worktreePath}/a.txt` },
      { id: 'f2', workspace_id: projectPath, file_path: `${projectPath}/a.txt` },
    ]);
    const wt = await sqlite.query<{ workspace_id: string; path: string }>(
      `SELECT workspace_id, path FROM worktrees WHERE id = $1`,
      ['w1'],
    );
    expect(wt.rows[0]).toEqual({ workspace_id: projectPath, path: worktreePath });
  });

  it.each([false, true])('preserves historical settings and credentials on rollback (source populated: %s)', async (populated) => {
    const source = path.join(tmp, 'source');
    const destination = path.join(tmp, 'destination');
    fs.mkdirSync(source);
    const settings = new PrivateSettingsStore({ name: 'workspace-settings' });
    const key = (p: string) => 'ws:' + Buffer.from(p).toString('base64url');
    const historical = { workspacePath: destination, lastUpdated: 12, recentDocuments: [destination] };
    const original = { workspacePath: source, lastUpdated: 34, recentDocuments: [destination] };
    settings.set(key(destination), historical);
    if (populated) settings.set(key(source), original);
    credentialScopes.add(destination);
    recentSaveFails.value = true;
    const result = await new ProjectMigrationService(db).renameProject(source, 'destination');
    expect(result).toMatchObject({ success: false, error: 'recent projects save failed' });
    expect({
      source: settings.get(key(source)),
      destination: settings.get(key(destination)),
      credentials: [...credentialScopes],
    }).toEqual({ source: populated ? original : undefined, destination: historical, credentials: [destination] });
  });

  it('moves settings and records back when the move fails after the settings step', async () => {
    const { projectPath, worktreePath } = await makeProjectWithWorktree();
    credentialScopes.add(projectPath);
    credentialScopes.add(worktreePath);
    await sqlite.query(
      `INSERT INTO document_history (workspace_id, file_path, content, timestamp) VALUES ($1, $2, $3, $4)`,
      [projectPath, `${projectPath}/a.txt`, 'a', Date.now()],
    );
    recentSaveFails.value = true;
    const service = new ProjectMigrationService(db);

    fs.mkdirSync(path.join(tmp, 'dest'));
    const newPath = path.join(tmp, 'dest', 'proj');
    const newWorktreePath = path.join(tmp, 'dest', 'proj_worktrees', 'wt1');
    const result = await service.moveProject(projectPath, newPath);
    expect(result).toMatchObject({ success: false, error: 'recent projects save failed' });

    expect(credentialMoves.calls).toEqual([
      [projectPath, newPath],
      [worktreePath, newWorktreePath],
      [newWorktreePath, worktreePath],
      [newPath, projectPath],
    ]);
    const history = await sqlite.query<{ workspace_id: string; file_path: string }>(
      `SELECT workspace_id, file_path FROM document_history`,
    );
    expect(history.rows).toEqual([{ workspace_id: projectPath, file_path: `${projectPath}/a.txt` }]);
    const wt = await sqlite.query<{ workspace_id: string; path: string }>(
      `SELECT workspace_id, path FROM worktrees WHERE id = $1`,
      ['w1'],
    );
    expect(wt.rows[0]).toEqual({ workspace_id: projectPath, path: worktreePath });
  });

  it('rolls back the orchestration project and targets when a later move step fails', async () => {
    const { projectPath } = await makeProjectWithWorktree();
    await setOrchestrationProject(projectPath);
    await addInboundProject(path.join(projectPath, 'nested-project'), projectPath);
    const service = new ProjectMigrationService(db);
    vi.spyOn(service as any, 'repairWorktrees').mockRejectedValueOnce(new Error('late move failure'));
    const result = await service.moveProject(projectPath, path.join(tmp, 'moved-project'));
    expect(result.success).toBe(false);
    expect(getProjectOrchestration()).toEqual({ project: projectPath, targets: [path.join(projectPath, 'nested-project')] });
  });

  it('copies across volumes, keeps the originals, and links the copied worktree to the copied repo', async () => {
    const { projectPath, worktreePath } = await makeProjectWithWorktree();
    crossVolume.sources.add(projectPath);
    crossVolume.sources.add(path.dirname(worktreePath));
    const service = new ProjectMigrationService(db);

    fs.mkdirSync(path.join(tmp, 'dest'));
    const newPath = path.join(tmp, 'dest', 'proj');
    const newWorktreePath = path.join(tmp, 'dest', 'proj_worktrees', 'wt1');
    const result = await service.moveProject(projectPath, newPath);
    expect(result).toMatchObject({ success: true, newPath });

    expect(fs.existsSync(path.join(projectPath, 'a.txt'))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, 'a.txt'))).toBe(true);
    expect(git(newWorktreePath, 'rev-parse', '--git-common-dir')).toBe(path.join(newPath, '.git'));
    expect(git(newPath, 'worktree', 'list', '--porcelain')).toContain(`worktree ${newWorktreePath}`);
  });
});
