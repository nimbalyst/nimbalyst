// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { appendAgentMessagePreservingArchive, createPGLiteAgentMessagesStore } from '../PGLiteAgentMessagesStore';

it('appends a terminal row once without changing an archived session or its existing messages', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, is_archived BOOLEAN, updated_at TIMESTAMPTZ);
      CREATE TABLE ai_agent_messages (
        id SERIAL PRIMARY KEY, session_id TEXT REFERENCES ai_sessions(id), source TEXT,
        direction TEXT, content TEXT, created_at TIMESTAMPTZ, provider_message_id TEXT, hidden BOOLEAN, metadata JSONB
      );
      INSERT INTO ai_sessions VALUES ('archived', TRUE, '2026-12-01T00:00:00Z');
      INSERT INTO ai_agent_messages (session_id, source, direction, content)
        VALUES ('archived', 'claude-code', 'input', 'Existing prompt');
    `);
    const row = {
      sessionId: 'archived', source: 'extension-tool-response', direction: 'output' as const,
      content: '{"cancelled":true,"reason":"session-archived"}', createdAt: new Date(), providerMessageId: 'wait-1',
    };
    await appendAgentMessagePreservingArchive(db, row);
    await appendAgentMessagePreservingArchive(db, row);
    await appendAgentMessagePreservingArchive(db, { ...row, content: '{}', providerMessageId: 'boundary', hidden: true, metadata: { claudeCliTurnBoundary: 'completed' } });

    expect((await db.query('SELECT is_archived, updated_at FROM ai_sessions')).rows).toEqual([
      { is_archived: true, updated_at: new Date('2026-12-01T00:00:00Z') },
    ]);
    expect((await db.query('SELECT content FROM ai_agent_messages ORDER BY id')).rows).toEqual([
      { content: 'Existing prompt' }, { content: row.content }, { content: '{}' },
    ]);
    expect((await db.query('SELECT hidden, metadata FROM ai_agent_messages WHERE provider_message_id = $1', ['boundary'])).rows).toEqual([
      { hidden: true, metadata: { claudeCliTurnBoundary: 'completed' } },
    ]);
  } finally {
    await db.close();
  }
});

describe('PGLiteAgentMessagesStore.listTail', () => {
  it('queries the newest rows and returns them in chronological order', async () => {
    const query = vi.fn(async (_sql: string, _params?: any[]) => ({
      rows: [
        {
          id: 9,
          session_id: 'session-1',
          created_at: new Date(9_000),
          source: 'test',
          direction: 'output',
          content: 'message-9',
          metadata: '{"kind":"answer"}',
          hidden: false,
          provider_message_id: null,
        },
        {
          id: 10,
          session_id: 'session-1',
          created_at: new Date(10_000),
          source: 'test',
          direction: 'output',
          content: 'message-10',
          metadata: null,
          hidden: false,
          provider_message_id: null,
        },
      ],
    }));
    const store = createPGLiteAgentMessagesStore({ query: query as any });

    const messages = await store.listTail?.('session-1', 2);

    expect(query).toHaveBeenCalledOnce();
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('ORDER BY id DESC');
    expect(sql).toContain(') tail');
    expect(sql).toContain('ORDER BY id ASC');
    expect(params).toEqual(['session-1', 2]);
    expect(messages?.map((message) => message.id)).toEqual([9, 10]);
    expect(messages?.[0].metadata).toEqual({ kind: 'answer' });
  });
});
