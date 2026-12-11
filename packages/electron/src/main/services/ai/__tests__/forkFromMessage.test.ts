// @vitest-environment node
/**
 * Fork from a message (#2117): the fork point and the fork's visible history,
 * on both database backends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const sdk = vi.hoisted(() => ({ forkSession: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ forkSession: sdk.forkSession }));
// The transcript runtime's raw reader, pointed at the fixture of the running case.
const fixtureDb = vi.hoisted(() => ({ current: null as null | { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({
  database: { isInitialized: () => true, query: (sql: string, params?: unknown[]) => fixtureDb.current!.query(sql, params) },
}));

import { SQLiteDatabase } from '../../../database/sqlite/SQLiteDatabase';
import {
  forkClaudeProviderSession,
  forkSessionFromMessage,
  resolveProviderForkPoint,
  ForkFromMessageError,
  type ForkQueryDb,
  type ForkSessionRecord,
} from '../forkFromMessage';
import { clearForkHistoryCache, loadForkHistory } from '../forkTranscriptHistory';
import { createRawMessageStoreAdapter } from '../../TranscriptMigrationAdapters';

// Isolated in-memory PostgreSQL fixture; never opens the user's live database.
const PG_SCHEMA = `CREATE TABLE ai_agent_messages (
  id SERIAL PRIMARY KEY, session_id TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(),
  source TEXT NOT NULL, direction TEXT NOT NULL, content TEXT NOT NULL, metadata JSONB,
  hidden BOOLEAN NOT NULL DEFAULT FALSE, provider_message_id TEXT
);
CREATE INDEX idx_ai_agent_messages_session ON ai_agent_messages(session_id, id);`;

async function openBackend(backend: 'pglite' | 'sqlite') {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-fork-'));
  if (backend === 'pglite') {
    const pg = new PGlite();
    await pg.waitReady;
    await pg.exec(PG_SCHEMA);
    const db: ForkQueryDb = { query: (sql, params) => pg.query(sql, params as any[]) as any };
    return { db, close: async () => { await pg.close(); fs.rmSync(temporary, { recursive: true, force: true }); } };
  }
  const sqlite = new SQLiteDatabase({ dbDir: temporary, schemaDir: path.resolve(__dirname, '../../../database/sqlite/schemas'), sampleRate: 0 });
  await sqlite.initialize();
  return { db: sqlite as unknown as ForkQueryDb, close: async () => { await sqlite.close(); fs.rmSync(temporary, { recursive: true, force: true }); } };
}

const prompt = (text: string) => ({ direction: 'input', content: JSON.stringify({ prompt: text }) });
const assistant = (uuid: string, opts: { sid?: string; toolUse?: string; parentToolUseId?: string; text?: string } = {}) => ({
  direction: 'output',
  providerMessageId: uuid,
  content: JSON.stringify({
    type: 'assistant', uuid, session_id: opts.sid ?? 'sdk-p', parent_tool_use_id: opts.parentToolUseId ?? null,
    message: { role: 'assistant', content: opts.toolUse
      ? [{ type: 'tool_use', id: opts.toolUse, name: 'Bash', input: { command: 'ls' } }]
      : [{ type: 'text', text: opts.text ?? `reply ${uuid}` }] },
  }),
});
const toolResult = (uuid: string, toolUseId: string, sid = 'sdk-p') => ({
  direction: 'output',
  providerMessageId: uuid,
  content: JSON.stringify({
    type: 'user', uuid, session_id: sid, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
  }),
});

type Row = { direction: string; content: string; providerMessageId?: string };

/**
 * Parent `p`, ids fixed so both backends agree:
 *   1 first | 2 a1 | 3 second | 4 a2 tool_use t1 | 5 u2 result t1 | 6 a3
 *   7 third (interrupted, no output) | 8 fourth | 9 a4 tool_use t2 | 10 steered
 *   11 u4 result t2 | 12 a5 | 13 subagent entry | 14 fifth | 15 a6
 * Fork `f` of p at row 8, own rows:
 *   101 f-first | 102 fa1 | 103 f-second | 104 fa2
 */
const PARENT_ROWS: Array<[number, Row]> = [
  [1, prompt('first')], [2, assistant('a1', { sid: 'sdk-old' })], [3, prompt('second')],
  [4, assistant('a2', { toolUse: 't1' })], [5, toolResult('u2', 't1')], [6, assistant('a3')],
  [7, prompt('third')], [8, prompt('fourth')], [9, assistant('a4', { toolUse: 't2' })],
  [10, prompt('steered')], [11, toolResult('u4', 't2')], [12, assistant('a5')],
  [13, assistant('s1', { parentToolUseId: 'task-1' })], [14, prompt('fifth')], [15, assistant('a6')],
];
const FORK_ROWS: Array<[number, Row]> = [
  [101, prompt('f-first')], [102, assistant('fa1', { sid: 'sdk-f' })],
  [103, prompt('f-second')], [104, assistant('fa2', { sid: 'sdk-f' })],
];

async function insertRows(db: ForkQueryDb, sessionId: string, rows: Array<[number, Row]>) {
  for (const [id, row] of rows) {
    await db.query(
      `INSERT INTO ai_agent_messages (id, session_id, source, direction, content, provider_message_id, created_at)
       VALUES ($1, $2, 'claude-code', $3, $4, $5, $6)`,
      [id, sessionId, row.direction, row.content, row.providerMessageId ?? null, new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString()],
    );
  }
}

const sessions: Record<string, ForkSessionRecord> = {
  p: { id: 'p', provider: 'claude-code', title: 'Parent', providerSessionId: 'sdk-p', workspacePath: '/ws', worktreePath: '/wt' },
  f: { id: 'f', provider: 'claude-code', title: 'Fork', providerSessionId: 'sdk-f', workspacePath: '/ws', branchedFromSessionId: 'p', branchPointMessageId: 8 },
  codex: { id: 'codex', provider: 'openai-codex', workspacePath: '/ws' },
};
const getSession = async (id: string) => sessions[id] ?? null;

describe.each(['pglite', 'sqlite'] as const)('fork point on %s', (backend) => {
  let db: ForkQueryDb;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ db, close } = await openBackend(backend));
    if (backend === 'sqlite') {
      for (const s of ['p', 'f', 'codex']) {
        await db.query('INSERT INTO ai_sessions (id, workspace_id, provider, title) VALUES ($1, $2, $3, $4)', [s, '/ws', sessions[s].provider, s]);
      }
    }
    await insertRows(db, 'p', PARENT_ROWS);
    await insertRows(db, 'f', FORK_ROWS);
    fixtureDb.current = db;
    clearForkHistoryCache();
  });
  afterEach(async () => { await close(); });

  const userTexts = (messages: Array<{ type: string; text?: string; inheritedFrom?: string; forkDivider?: { sessionId: string } }>) =>
    messages.map(m => m.forkDivider ? `--forked from ${m.forkDivider.sessionId}--` : m.type === 'user_message' ? `${m.inheritedFrom}:${m.text}` : null).filter(Boolean);

  it('shows the parent rows before the fork point, then a divider, and nothing from the point on', async () => {
    const history = await loadForkHistory(db, getSession, sessions.f);
    expect(userTexts(history)).toEqual(['p:first', 'p:second', 'p:third', '--forked from p--']);
    expect(history.filter(m => m.type === 'user_message').map(m => m.rawMessageId)).toEqual([1, 3, 7]);
    expect(history.every(m => m.inheritedFrom === 'p')).toBe(true);
    expect(new Set(history.map(m => m.id)).size).toBe(history.length);
    expect(Math.min(...history.map(m => m.id))).toBeGreaterThan(2 ** 49);
  });

  it('walks a fork of a fork, each ancestor up to its own point', async () => {
    const g = { branchedFromSessionId: 'f', branchPointMessageId: 103 };
    expect(userTexts(await loadForkHistory(db, getSession, g))).toEqual([
      'p:first', 'p:second', 'p:third', '--forked from p--', 'f:f-first', '--forked from f--',
    ]);
  });

  it('shows only the fork\'s own rows once the parent is deleted', async () => {
    const withoutParent = async (id: string) => (id === 'p' ? null : sessions[id] ?? null);
    expect(await loadForkHistory(db, withoutParent, sessions.f)).toEqual([]);
    expect(await loadForkHistory(db, getSession, { branchedFromSessionId: 'p' })).toEqual([]);
  });

  it('keeps the parent rows out of the raw reader behind export, share, peek and tool matching', async () => {
    const rows = await createRawMessageStoreAdapter().getMessages('f');
    expect(rows.map(r => r.id)).toEqual([101, 102, 103, 104]);
  });

  const pointAt = (session: string, row: number) => resolveProviderForkPoint(db, getSession, sessions[session], row);

  it('cuts the provider conversation at the reply before the clicked prompt', async () => {
    expect(await pointAt('p', 3)).toEqual({ providerSessionId: 'sdk-old', upToMessageId: 'a1', dir: '/wt' });
    expect(await pointAt('p', 14)).toEqual({ providerSessionId: 'sdk-p', upToMessageId: 'a5', dir: '/wt' });
  });

  it('has no history for the first message', async () => {
    expect(await pointAt('p', 1)).toBeNull();
  });

  it('forks after an interrupted turn at the last complete entry before it', async () => {
    expect((await pointAt('p', 7))?.upToMessageId).toBe('a3');
    expect((await pointAt('p', 8))?.upToMessageId).toBe('a3');
  });

  it('never cuts between a tool call and its result for a prompt steered into a running turn', async () => {
    expect((await pointAt('p', 10))?.upToMessageId).toBe('a3');
  });

  it('resolves a fork of a fork in the ancestor when the fork has nothing of its own before the click', async () => {
    expect(await pointAt('f', 101)).toEqual({ providerSessionId: 'sdk-p', upToMessageId: 'a3', dir: '/wt' });
    expect(await pointAt('f', 103)).toEqual({ providerSessionId: 'sdk-f', upToMessageId: 'fa1', dir: '/ws' });
  });

  it('forks the provider at the click and stores the new id on the new session', async () => {
    const forkProviderSession = vi.fn(async () => 'sdk-new');
    const branchSession = vi.fn(async () => ({ id: 'new' }));
    await forkSessionFromMessage({ db, getSession, forkProviderSession, branchSession }, { parentSessionId: 'p', branchPointMessageId: 8, workspacePath: '/ws' });
    expect(forkProviderSession).toHaveBeenCalledWith({ providerSessionId: 'sdk-p', upToMessageId: 'a3', dir: '/wt' });
    expect(branchSession).toHaveBeenCalledWith('p', 8, '/ws', { providerSessionId: 'sdk-new' });
  });

  it('creates a fork with no provider session for the first message', async () => {
    const forkProviderSession = vi.fn();
    const branchSession = vi.fn(async () => ({ id: 'new' }));
    await forkSessionFromMessage({ db, getSession, forkProviderSession, branchSession }, { parentSessionId: 'p', branchPointMessageId: 1 });
    expect(forkProviderSession).not.toHaveBeenCalled();
    expect(branchSession).toHaveBeenCalledWith('p', 1, undefined, { providerSessionId: undefined });
  });

  it('refuses unsupported providers and rows outside the parent with a reason', async () => {
    const deps = { db, getSession, forkProviderSession: vi.fn(), branchSession: vi.fn() };
    await expect(forkSessionFromMessage(deps, { parentSessionId: 'codex', branchPointMessageId: 1 }))
      .rejects.toThrow(/only available for Claude Agent sessions/);
    await expect(forkSessionFromMessage(deps, { parentSessionId: 'p', branchPointMessageId: 101 }))
      .rejects.toThrow(/no longer part of this session/);
    await expect(forkSessionFromMessage(deps, { parentSessionId: 'p', branchPointMessageId: 2 }))
      .rejects.toThrow(/no longer part of this session/);
    expect(deps.branchSession).not.toHaveBeenCalled();
  });
});

describe('forkClaudeProviderSession', () => {
  it('calls the SDK fork with the session file directory and the inclusive cut', async () => {
    sdk.forkSession.mockResolvedValueOnce({ sessionId: 'sdk-new' });
    await expect(forkClaudeProviderSession({ providerSessionId: 'sdk-p', upToMessageId: 'a3', dir: '/wt' })).resolves.toBe('sdk-new');
    expect(sdk.forkSession).toHaveBeenCalledWith('sdk-p', { dir: '/wt', upToMessageId: 'a3' });
  });

  it('fails visibly when the point is not in the saved conversation', async () => {
    sdk.forkSession.mockRejectedValueOnce(new Error('Message a3 not found in session sdk-p'));
    const result = forkClaudeProviderSession({ providerSessionId: 'sdk-p', upToMessageId: 'a3', dir: '/wt' });
    await expect(result).rejects.toBeInstanceOf(ForkFromMessageError);
    await expect(result).rejects.toThrow(/Could not find this point/);
  });
});
