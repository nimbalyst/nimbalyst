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
  ForkFromMessageError,
  MAX_FORK_DEPTH,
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

/**
 * Histories for the boundary table (#2117), one session each. A clicked
 * prompt is marked `CLICK`. Ids are fixed so both backends agree.
 */
const legacyAssistant = (uuid: string | null, text: string) => ({
  direction: 'output',
  content: JSON.stringify({ type: 'assistant', ...(uuid ? { uuid } : {}), session_id: 'sdk-t', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
});
const resultRow = () => ({ direction: 'output', content: JSON.stringify({ type: 'result', subtype: 'success', session_id: 'sdk-t' }) });
/** The row written when a question is answered in the app, before the agent's own echo of the answer. */
const answerRow = (toolUseId: string) => ({ direction: 'output', content: JSON.stringify({ type: 'nimbalyst_tool_result', tool_use_id: toolUseId, result: '{"answers":{"q":"Yes"}}' }) });
const t = (uuid: string, opts: { toolUse?: string } = {}) => assistant(uuid, { sid: 'sdk-t', ...opts });
const TABLE: Record<string, Array<[number, Row]>> = {
  clean: [[201, prompt('A')], [202, t('ca1')], [203, resultRow()], [204, prompt('CLICK')]],
  pendingTool: [[211, prompt('A')], [212, t('pa1')], [213, prompt('B')], [214, t('pb1', { toolUse: 'pt' })], [215, prompt('CLICK')]],
  interrupted: [[221, prompt('A')], [222, t('ia1')], [223, prompt('B')], [224, prompt('CLICK')]],
  steered: [[231, prompt('A')], [232, t('sa1', { toolUse: 'st' })], [233, prompt('CLICK')], [234, toolResult('su1', 'st', 'sdk-t')], [235, t('sa2')]],
  noUuid: [[241, prompt('A')], [242, legacyAssistant(null, 'old reply')], [243, prompt('CLICK')]],
  legacyUuid: [[251, prompt('A')], [252, legacyAssistant('la1', 'old reply')], [253, prompt('CLICK')]],
  firstInterrupted: [[261, prompt('A')], [262, prompt('CLICK')]],
  first: [[271, prompt('CLICK')]],
  // An answer recorded in the app after the agent's last entry: outside the provider copy.
  answerAfterCut: [[331, prompt('A')], [332, t('qa1', { toolUse: 'q1' })], [333, answerRow('q1')], [334, prompt('CLICK')]],
  // Forks of `clean` cut where the new code would cut it (its boundary 203, the row after the reply).
  nestedEmpty: [[281, prompt('CLICK')]],
  nestedOwnPrompt: [[291, prompt('A')], [292, prompt('CLICK')]],
  // A fork of p stored at the clicked row 8, after interrupted prompt 7.
  misaligned: [[301, prompt('CLICK')]],
  orphan: [[311, prompt('CLICK')]],
  ordinaryBranch: [[321, prompt('CLICK')]],
  // A waiting tool call older than one 200-row page of entries.
  pageSpanning: [[1001, prompt('A')], [1002, t('old', { toolUse: 'old-tool' })],
    ...Array.from({ length: 210 }, (_, i) => [1003 + i, t(`e${i}`)] as [number, Row]), [1213, prompt('CLICK')]],
};
// A chain of forks, each made at the previous one's first prompt: deep0 holds
// the only reply, deepN has N ancestors. The display reads eight ancestors.
TABLE.deep0 = [[2000, prompt('A')], [2001, t('d0')], [2002, prompt('CLICK')]];
for (let n = 1; n <= 8; n++) TABLE[`deep${n}`] = [[2000 + n * 10, prompt('CLICK')]];
// The same eighth fork with a reply of its own: the cut is in it, the oldest history would still not be shown.
TABLE.deep8own = [[2100, prompt('A')], [2101, t('d8')], [2102, prompt('CLICK')]];
const tableSession = (id: string, extra: Partial<ForkSessionRecord> = {}): ForkSessionRecord =>
  ({ id, provider: 'claude-code', title: id, providerSessionId: 'sdk-t', workspacePath: '/ws', ...extra });
for (const id of Object.keys(TABLE)) sessions[id] = tableSession(id);
Object.assign(sessions.nestedEmpty, { branchedFromSessionId: 'clean', branchPointMessageId: 203 });
Object.assign(sessions.nestedOwnPrompt, { branchedFromSessionId: 'clean', branchPointMessageId: 203 });
Object.assign(sessions.deep8own, { branchedFromSessionId: 'deep7', branchPointMessageId: 2070 });
for (let n = 1; n <= 8; n++) Object.assign(sessions[`deep${n}`], { branchedFromSessionId: `deep${n - 1}`, branchPointMessageId: n === 1 ? 2002 : 2000 + (n - 1) * 10 });
Object.assign(sessions.misaligned, { branchedFromSessionId: 'p', branchPointMessageId: 8 });
Object.assign(sessions.orphan, { branchedFromSessionId: 'gone', branchPointMessageId: 5 });
Object.assign(sessions.ordinaryBranch, { branchedFromSessionId: 'clean' });
const getSession = async (id: string) => sessions[id] ?? null;

describe.each(['pglite', 'sqlite'] as const)('fork point on %s', (backend) => {
  let db: ForkQueryDb;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ db, close } = await openBackend(backend));
    if (backend === 'sqlite') {
      for (const s of Object.keys(sessions)) {
        await db.query('INSERT INTO ai_sessions (id, workspace_id, provider, title) VALUES ($1, $2, $3, $4)', [s, '/ws', sessions[s].provider, s]);
      }
    }
    await insertRows(db, 'p', PARENT_ROWS);
    await insertRows(db, 'f', FORK_ROWS);
    for (const [id, rows] of Object.entries(TABLE)) await insertRows(db, id, rows);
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

  const clickedRow = (session: string) => TABLE[session].find(([, row]) => row.content === prompt('CLICK').content)![0];

  /**
   * The newest row the fork shows, read the way the display reads ancestors:
   * nearest ancestor first, at most eight of them. A chain entry is named by
   * its uuid; any other row is named by what it is, so a row shown after the
   * provider cut fails the comparison.
   */
  async function lastShownRow(start: { branchedFromSessionId?: string; branchPointMessageId?: number }): Promise<string | null> {
    let current = start;
    for (let depth = 0; depth < MAX_FORK_DEPTH && current.branchedFromSessionId && current.branchPointMessageId != null; depth++) {
      const { rows } = await db.query<any>(
        'SELECT id, direction, content, provider_message_id FROM ai_agent_messages WHERE session_id = $1 AND id < $2 ORDER BY id DESC LIMIT 1',
        [current.branchedFromSessionId, current.branchPointMessageId],
      );
      const row = rows[0];
      if (row) {
        if (row.direction === 'input') return `prompt ${row.id}`;
        const chunk = JSON.parse(row.content);
        if ((chunk.type === 'assistant' || chunk.type === 'user') && !chunk.parent_tool_use_id) return row.provider_message_id ?? chunk.uuid ?? `entry ${row.id} with no id`;
        return `row ${row.id} (${chunk.type}) after the cut`;
      }
      current = sessions[current.branchedFromSessionId];
    }
    return null;
  }

  /** Fork at the session's CLICK row: the failure, or the provider cut next to the last shown row. */
  async function forkAtClick(session: string) {
    const forkProviderSession = vi.fn(async (_point: { upToMessageId: string }) => 'sdk-new');
    const branchSession = vi.fn(async (..._args: unknown[]) => ({ id: 'new' }));
    try {
      await forkSessionFromMessage({ db, getSession, forkProviderSession, branchSession }, { parentSessionId: session, branchPointMessageId: clickedRow(session) });
    } catch (error) {
      expect(error).toBeInstanceOf(ForkFromMessageError);
      expect(forkProviderSession).not.toHaveBeenCalled();
      expect(branchSession).not.toHaveBeenCalled();
      return 'fails visibly';
    }
    const [, branchPointMessageId, , options] = branchSession.mock.calls[0] as [string, number, string, { providerSessionId?: string }];
    const cut = forkProviderSession.mock.calls[0]?.[0] as { upToMessageId: string } | undefined;
    expect(options.providerSessionId).toBe(cut ? 'sdk-new' : undefined);
    return { cut: cut?.upToMessageId ?? null, lastShown: await lastShownRow({ branchedFromSessionId: session, branchPointMessageId }) };
  }

  it.each([
    ['a clean turn boundary', 'clean', { cut: 'ca1', lastShown: 'ca1' }],
    ['a tool call still waiting before the click', 'pendingTool', { cut: 'pb1', lastShown: 'pb1' }],
    ['an interrupted prompt with no output before the click', 'interrupted', { cut: 'ia1', lastShown: 'ia1' }],
    ['a prompt steered into a running turn', 'steered', { cut: 'sa1', lastShown: 'sa1' }],
    ['a waiting tool call older than the newest page', 'pageSpanning', { cut: 'e209', lastShown: 'e209' }],
    ['a reply saved before uuids were stamped, with the uuid in its chunk', 'legacyUuid', { cut: 'la1', lastShown: 'la1' }],
    ['an answer recorded in the app after the agent\'s last entry', 'answerAfterCut', { cut: 'qa1', lastShown: 'qa1' }],
    ['a fork with eight ancestors, the oldest holding the only reply', 'deep7', { cut: 'd0', lastShown: 'd0' }],
    ['a fork that would have nine ancestors, one more than the display reads', 'deep8', 'fails visibly'],
    ['a fork that would have nine ancestors, with the cut in its own parent', 'deep8own', 'fails visibly'],
    ['a nested fork with no rows of its own', 'nestedEmpty', { cut: 'ca1', lastShown: 'ca1' }],
    ['a nested fork whose own rows hold only an interrupted prompt', 'nestedOwnPrompt', { cut: 'ca1', lastShown: 'ca1' }],
    ['the first message', 'first', { cut: null, lastShown: null }],
    ['a reply with no provider message id', 'noUuid', 'fails visibly'],
    ['only an interrupted prompt before the click', 'firstInterrupted', 'fails visibly'],
    ['a fork whose stored boundary does not line up with its parent\'s conversation', 'misaligned', 'fails visibly'],
    ['a fork whose parent was deleted', 'orphan', 'fails visibly'],
    ['a Branch from the end with nothing of its own before the click', 'ordinaryBranch', 'fails visibly'],
  ] as const)('%s: the provider cut is the last shown row, or the fork fails visibly', async (_name, session, expected) => {
    expect(await forkAtClick(session)).toEqual(expected);
  });

  it('forks the provider in the file and directory of the session that holds the cut', async () => {
    const forkProviderSession = vi.fn(async () => 'sdk-new');
    const branchSession = vi.fn(async () => ({ id: 'new' }));
    await forkSessionFromMessage({ db, getSession, forkProviderSession, branchSession }, { parentSessionId: 'p', branchPointMessageId: 3, workspacePath: '/ws' });
    expect(forkProviderSession).toHaveBeenCalledWith({ providerSessionId: 'sdk-old', upToMessageId: 'a1', dir: '/wt' });
    expect(branchSession).toHaveBeenCalledWith('p', 3, '/ws', { providerSessionId: 'sdk-new' });
  });

  it('two quick requests for the same message make one fork and get the same session; a later one makes another', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const forkProviderSession = vi.fn(async () => { await gate; return 'sdk-new'; });
    let created = 0;
    const branchSession = vi.fn(async () => ({ id: `new-${++created}` }));
    const deps = { db, getSession, forkProviderSession, branchSession };
    const args = { parentSessionId: 'p', branchPointMessageId: 14 };
    const first = forkSessionFromMessage(deps, args);
    const second = forkSessionFromMessage(deps, args);
    release();
    expect(await Promise.all([first, second])).toEqual([{ id: 'new-1' }, { id: 'new-1' }]);
    expect(forkProviderSession).toHaveBeenCalledTimes(1);
    expect(branchSession).toHaveBeenCalledTimes(1);
    expect(await forkSessionFromMessage(deps, args)).toEqual({ id: 'new-2' });
  });

  it('a failed request does not block a later one for the same message', async () => {
    const branchSession = vi.fn(async () => ({ id: 'new' }));
    const failing = vi.fn(async () => { throw new ForkFromMessageError('not found'); });
    await expect(forkSessionFromMessage({ db, getSession, forkProviderSession: failing, branchSession }, { parentSessionId: 'p', branchPointMessageId: 14 }))
      .rejects.toThrow('not found');
    await expect(forkSessionFromMessage({ db, getSession, forkProviderSession: async () => 'sdk-new', branchSession }, { parentSessionId: 'p', branchPointMessageId: 14 }))
      .resolves.toEqual({ id: 'new' });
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
