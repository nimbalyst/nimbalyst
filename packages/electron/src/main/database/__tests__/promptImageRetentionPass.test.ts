// @vitest-environment node
/**
 * Runs the prompt image pass against the real migrated schema, because what
 * matters is row selection: which rows the SQL admits, which it must never
 * touch, and that preview and apply agree.
 */
import { describe, expect, it } from 'vitest';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { createPromptImageRetentionWork } from '../promptImageRetentionPass';
import { openMigratedDb } from '../sqlite/__tests__/messageFtsOracle';
import {
  createPromptImageRetentionController,
  type PromptImageChunkRequest,
  type PromptImageChunkResult,
} from '../../services/promptImageRetentionController';

const STAMP = '2026-12-11T12:00:00.000Z';
const CUTOFF = '2026-09-12T12:00:00.000Z';
const OLD = '2026-01-05T00:00:00.000Z';
const YOUNG = '2026-12-01T00:00:00.000Z';
const PNG = 'iVBORw0KGgo' + 'Q'.repeat(30_000);
const THUMB = `data:image/jpeg;base64,/9j/${'R'.repeat(6_000)}`;

function seed(db: SqliteDatabase) {
  db.prepare(`INSERT INTO ai_sessions (id, provider, title, status) VALUES ('live', 'claude-code', 'l', 'running')`).run();
  const insert = db.prepare(
    `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, metadata, message_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const add = (session: string, createdAt: string, source: string, direction: string, content: string, metadata: unknown, kind: string) =>
    Number(insert.run(session, createdAt, source, direction, content, metadata == null ? null : JSON.stringify(metadata), kind).lastInsertRowid);
  const att = { id: 'a', filename: 'shot.png', filepath: '/tmp/shot.png', mimeType: 'image/png', size: 1, type: 'image', addedAt: 1 };
  const userImage = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
  });
  const toolImage = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }] },
  });
  return {
    oldThumb: add('s', OLD, 'claude-code', 'input', JSON.stringify({ prompt: 'hi', options: {} }), { attachments: [{ ...att, thumbnail: THUMB }] }, 'user'),
    oldImported: add('s', OLD, 'claude-code', 'output', userImage, null, 'user'),
    toolScreenshot: add('s', OLD, 'claude-code', 'output', toolImage, null, 'tool'),
    youngImported: add('s', YOUNG, 'claude-code', 'output', userImage, null, 'user'),
    liveSession: add('live', OLD, 'claude-code', 'output', userImage, null, 'user'),
    afterYoung: add('s', OLD, 'claude-code', 'input', JSON.stringify({ prompt: 'again', options: {} }), { attachments: [{ ...att, thumbnail: THUMB }] }, 'user'),
  };
}

function runRequest(db: SqliteDatabase, req: Partial<PromptImageChunkRequest>): PromptImageChunkResult {
  let result: PromptImageChunkResult | null = null;
  const work = createPromptImageRetentionWork(
    { mode: 'preview', cutoffIso: CUTOFF, startAfterId: 0, maxRows: 100_000, stampIso: STAMP, ...req },
    (r) => {
      result = r;
    },
  );
  for (let i = 0; i < 10_000 && !result; i++) work.chunk(db);
  return result!;
}

function contentOf(db: SqliteDatabase, id: number) {
  return db.prepare('SELECT content, metadata FROM ai_agent_messages WHERE id = ?').get(id) as { content: string; metadata: string | null };
}

describe('prompt image retention pass', () => {
  it('preview counts exactly what apply removes, and writes nothing', () => {
    const db = openMigratedDb();
    const ids = seed(db);
    const before = db.prepare('SELECT id, content, metadata FROM ai_agent_messages ORDER BY id').all();

    const preview = runRequest(db, { mode: 'preview' });
    expect(db.prepare('SELECT id, content, metadata FROM ai_agent_messages ORDER BY id').all()).toEqual(before);
    expect(preview.done).toBe(true);
    expect(preview.maxId).toBe(ids.afterYoung);
    expect(preview.payloadCopies).toBe(3);
    expect(preview.payloadBytes).toBe(THUMB.length * 2 + PNG.length);
    expect(preview.rowsRewritten).toBe(0);

    const applied = runRequest(db, { mode: 'apply', maxId: preview.maxId });
    expect(applied.payloadCopies).toBe(preview.payloadCopies);
    expect(applied.payloadBytes).toBe(preview.payloadBytes);
    expect(applied.rowsRewritten).toBe(3);
    expect(applied.sessionIds).toEqual(['s']);
  });

  it('touches only aged prompt images: not tool screenshots, young rows, or a running session', () => {
    const db = openMigratedDb();
    const ids = seed(db);
    runRequest(db, { mode: 'apply' });

    expect(contentOf(db, ids.oldThumb).metadata).not.toContain('data:image');
    expect(contentOf(db, ids.oldImported).content).not.toContain(PNG);
    expect(contentOf(db, ids.oldImported).content).toContain('Image removed from saved history');
    expect(contentOf(db, ids.toolScreenshot).content).toContain(PNG);
    expect(contentOf(db, ids.youngImported).content).toContain(PNG);
    expect(contentOf(db, ids.liveSession).content).toContain(PNG);
    // Prompt text and the original path survive.
    const meta = JSON.parse(contentOf(db, ids.oldThumb).metadata!);
    expect(meta.attachments[0]).toMatchObject({ filepath: '/tmp/shot.png', imageBytesRemovedAt: STAMP });
    expect(JSON.parse(contentOf(db, ids.oldThumb).content).prompt).toBe('hi');
  });

  it('leaves rows written after the preview out of scope', () => {
    const db = openMigratedDb();
    seed(db);
    const preview = runRequest(db, { mode: 'preview' });
    const lateId = Number(db.prepare(
      `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, metadata, message_kind)
       VALUES ('s', ?, 'claude-code', 'input', '{"prompt":"late"}', ?, 'user')`,
    ).run(OLD, JSON.stringify({ attachments: [{ type: 'image', thumbnail: THUMB }] })).lastInsertRowid);

    runRequest(db, { mode: 'apply', maxId: preview.maxId });
    expect(contentOf(db, lateId).metadata).toContain('data:image');
  });

  it('bounded requests resume where the last stopped and add up to one pass', () => {
    const db = openMigratedDb();
    seed(db);
    const first = runRequest(db, { mode: 'preview', maxRows: 2 });
    expect(first.done).toBe(false);
    expect(first.lastId).toBe(2);
    const rest = runRequest(db, { mode: 'preview', startAfterId: first.lastId, maxId: first.maxId });
    expect(rest.done).toBe(true);
    expect(first.payloadCopies + rest.payloadCopies).toBe(3);
  });

  it('scheduled walk defers young and active-session image rows instead of stopping, so the cursor leaves no hole', () => {
    const db = openMigratedDb();
    const ids = seed(db);
    const res = runRequest(db, { mode: 'apply', deferIneligible: true });
    expect(res.done).toBe(true);
    expect(res.lastId).toBe(res.maxId);
    // The backdated import behind the young row is reached the same day.
    expect(contentOf(db, ids.afterYoung).metadata).not.toContain('data:image');
    expect(res.deferredIds).toEqual([ids.youngImported, ids.liveSession].sort((a, b) => a - b));
  });

  it('revisits deferred ids once they qualify, and keeps the rest deferred', () => {
    const db = openMigratedDb();
    const ids = seed(db);
    const first = runRequest(db, { mode: 'apply', deferIneligible: true });
    // The live session ends; the young row is still young.
    db.prepare(`UPDATE ai_sessions SET status = 'idle' WHERE id = 'live'`).run();

    const revisit = runRequest(db, { mode: 'apply', deferIneligible: true, ids: first.deferredIds });
    expect(revisit.done).toBe(true);
    expect(revisit.payloadCopies).toBe(1);
    expect(contentOf(db, ids.liveSession).content).not.toContain(PNG);
    expect(revisit.deferredIds).toEqual([ids.youngImported]);
  });

  it('stops deferring at the cap and leaves the cursor before the row that did not fit', () => {
    const db = openMigratedDb();
    const ids = seed(db);
    const res = runRequest(db, { mode: 'apply', deferIneligible: true, maxDeferred: 1 });
    expect(res.deferredIds).toEqual([ids.youngImported]);
    expect(res.deferralFull).toBe(true);
    expect(res.lastId).toBe(ids.liveSession - 1);
    expect(contentOf(db, ids.liveSession).content).toContain(PNG);
  });

  it('loads payloads one row at a time and yields the lane once a turn has read its byte budget', () => {
    const db = openMigratedDb();
    seed(db);
    let result: PromptImageChunkResult | null = null;
    const work = createPromptImageRetentionWork(
      { mode: 'preview', cutoffIso: CUTOFF, startAfterId: 0, maxRows: 100_000, stampIso: STAMP, lanePayloadBudget: 1 },
      (r) => {
        result = r;
      },
    );
    let turns = 0;
    while (!result && turns < 100) {
      work.chunk(db);
      turns++;
    }
    // Six rows pass the SQL prefilter (the tool screenshot included). With a
    // 1-byte budget each lane turn reads at most one of their payloads.
    expect(turns).toBeGreaterThanOrEqual(6);
    expect(result!.payloadCopies).toBe(3);
  });

  it('ends a request at its payload budget and resumes after the last row it read', () => {
    const db = openMigratedDb();
    seed(db);
    const first = runRequest(db, { mode: 'preview', maxPayloadBytes: 1 });
    expect(first.done).toBe(false);
    expect(first.lastId).toBe(1);
    let total = first.payloadCopies;
    let cursor = first.lastId;
    for (let i = 0; i < 20; i++) {
      const next = runRequest(db, { mode: 'preview', maxPayloadBytes: 1, startAfterId: cursor, maxId: first.maxId });
      total += next.payloadCopies;
      cursor = next.lastId;
      if (next.done) break;
    }
    expect(total).toBe(3);
  });

  it('selects an imported prompt written with whitespace in its JSON', () => {
    const db = openMigratedDb();
    const pretty = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
    }, null, 2);
    const id = Number(db.prepare(
      `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, message_kind)
       VALUES ('s', ?, 'claude-code', 'output', ?, 'user')`,
    ).run(OLD, pretty).lastInsertRowid);
    runRequest(db, { mode: 'apply' });
    expect(contentOf(db, id).content).not.toContain(PNG);
  });

  it('removes an inline data URL filepath on an input row', () => {
    const db = openMigratedDb();
    const id = Number(db.prepare(
      `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, metadata, message_kind)
       VALUES ('s', ?, 'claude-code', 'input', '{"prompt":"x"}', ?, 'user')`,
    ).run(OLD, JSON.stringify({ attachments: [{ id: 'a', type: 'image', filename: 'p.png', filepath: `data:image/png;base64,${PNG}` }] })).lastInsertRowid);
    const res = runRequest(db, { mode: 'apply' });
    expect(res.payloadCopies).toBe(1);
    expect(JSON.parse(contentOf(db, id).metadata!).attachments[0].filepath).toBe('');
  });
  it('realistic workload: screenshots from tools are never loaded, only real prompt rows are', () => {
    const db = openMigratedDb();
    const insert = db.prepare(
      `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, metadata, message_kind)
       VALUES ('s', ?, ?, ?, ?, ?, ?)`,
    );
    const screenshot = (i: number) => JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }] },
    });
    const assistantWithBase64 = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'the "base64" field holds it' }] } });
    const imported = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] },
    });
    let promptRows = 0;
    db.transaction(() => {
      for (let i = 0; i < 300; i++) {
        insert.run(OLD, 'claude-code', 'output', screenshot(i), null, 'tool');
        insert.run(OLD, 'claude-code', 'output', assistantWithBase64, null, 'assistant');
        insert.run(OLD, 'openai-codex', 'output', `{"base64":"${'Z'.repeat(2000)}"}`, null, 'tool');
        if (i % 50 === 0) {
          insert.run(OLD, 'claude-code', 'output', imported, null, 'tool');
          promptRows++;
        }
      }
    })();

    const res = runRequest(db, { mode: 'apply' });
    expect(res.payloadCopies).toBe(promptRows);
    // Only the prompt rows were loaded into the worker and parsed.
    expect(res.rowsLoaded).toBe(promptRows);
    // Other providers' rows never reach the probe at all.
    expect(res.rowsProbed).toBe(300 * 2 + promptRows);
  });

  it('yields after every window, so a long stretch of rows that cannot qualify never holds the lane', () => {
    const db = openMigratedDb();
    db.prepare(
      `INSERT INTO ai_agent_messages (id, session_id, created_at, source, direction, content, message_kind)
       VALUES (20000, 's', ?, 'openai-codex', 'output', '{}', 'tool')`,
    ).run(OLD);
    let result: PromptImageChunkResult | null = null;
    const work = createPromptImageRetentionWork(
      { mode: 'preview', cutoffIso: CUTOFF, startAfterId: 0, maxRows: 100_000, stampIso: STAMP },
      (r) => {
        result = r;
      },
    );
    let turns = 0;
    while (!result && turns < 1000) {
      work.chunk(db);
      turns++;
    }
    expect(result!.done).toBe(true);
    expect(turns).toBeGreaterThanOrEqual(20000 / 500);
  });

  it('reports the identity of the row at its cursor, so a restored database can be detected', () => {
    const db = openMigratedDb();
    seed(db);
    const res = runRequest(db, { mode: 'preview', deferIneligible: true });
    const row = db.prepare('SELECT id, created_at, session_id FROM ai_agent_messages WHERE id = ?').get(res.lastId) as {
      id: number; created_at: string; session_id: string;
    };
    expect(res.anchor).toEqual({ id: row.id, createdAt: row.created_at, sessionId: row.session_id });

    const probe = runRequest(db, { mode: 'preview', ids: [], anchorAtOrBelow: 3 });
    expect(probe.anchor?.id).toBe(3);
  });
  it('manual apply over the preview ids: a session that went running -> idle stays out of scope', () => {
    const db = openMigratedDb();
    const ids = seed(db);
    const preview = runRequest(db, { mode: 'preview' });
    expect(preview.matchedIds).toEqual([ids.oldThumb, ids.oldImported, ids.afterYoung]);
    expect(preview.matchedIds).not.toContain(ids.liveSession);

    // The running session ends between preview and Apply.
    db.prepare(`UPDATE ai_sessions SET status = 'idle' WHERE id = 'live'`).run();
    const applied = runRequest(db, { mode: 'apply', ids: preview.matchedIds });

    expect(applied.payloadCopies).toBe(preview.payloadCopies);
    expect(contentOf(db, ids.liveSession).content).toContain(PNG);
  });

  it('manual apply over the preview ids: a session that went idle -> running is skipped', () => {
    const db = openMigratedDb();
    const ids = seed(db);
    const preview = runRequest(db, { mode: 'preview' });

    db.prepare(`UPDATE ai_sessions SET status = 'running' WHERE id = 's'`).run();
    const applied = runRequest(db, { mode: 'apply', ids: preview.matchedIds });

    expect(applied.rowsRewritten).toBe(0);
    expect(applied.deferredIds).toEqual([]);
    expect(contentOf(db, ids.oldImported).content).toContain(PNG);
  });

  it('end to end: Apply removes exactly what the preview counted when sessions change state in between', async () => {
    const db = openMigratedDb();
    const ids = seed(db);
    const backups: number[] = [];
    const controller = createPromptImageRetentionController({
      getRunner: () => ({ promptImageRetentionChunk: async (req) => runRequest(db, req) }),
      ensureVerifiedBackup: async (notBefore) => {
        backups.push(notBefore);
        return { ok: true };
      },
      hasVerifiedBackupSince: async () => true,
      invalidateSessions: async () => {},
      now: () => Date.parse(STAMP),
      sleep: async () => {},
    });

    // One counted row lives in its own idle session, so it can go busy later.
    db.prepare(`INSERT INTO ai_sessions (id, provider, title, status) VALUES ('s2', 'claude-code', 't', 'idle')`).run();
    db.prepare(`UPDATE ai_agent_messages SET session_id = 's2' WHERE id = ?`).run(ids.afterYoung);

    const preview = await controller.preview({ retentionDays: 90 });
    expect(preview.payloadCopies).toBe(3); // oldThumb, oldImported, afterYoung; the live session is excluded

    // running -> idle: the live session's image was not in the count, so it must not go.
    db.prepare(`UPDATE ai_sessions SET status = 'idle' WHERE id = 'live'`).run();
    // idle -> running: a counted row's session is now busy, so that row waits.
    db.prepare(`UPDATE ai_sessions SET status = 'running' WHERE id = 's2'`).run();

    const result = await controller.run({ previewId: preview.previewId! });

    expect(result).toMatchObject({ success: true, payloadCopies: 2, rowsRewritten: 2 });
    expect(contentOf(db, ids.liveSession).content).toContain(PNG);
    expect(contentOf(db, ids.afterYoung).metadata).toContain('data:image');
    expect(contentOf(db, ids.oldImported).content).not.toContain(PNG);
    expect(contentOf(db, ids.oldThumb).metadata).not.toContain('data:image');
    expect(backups).toHaveLength(1);
  });

});

describe('output cleanup categories', () => {
  const TOOL_TEXT = 'line of build output\n'.repeat(400);

  function seedOutput(db: SqliteDatabase) {
    db.prepare(`INSERT INTO ai_sessions (id, provider, title, status) VALUES ('live', 'claude-code', 'l', 'running')`).run();
    const insert = db.prepare(
      `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, metadata, message_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const add = (session: string, createdAt: string, direction: string, content: unknown, kind: string, metadata: unknown = null) =>
      Number(insert.run(session, createdAt, 'claude-code', direction, JSON.stringify(content), metadata == null ? null : JSON.stringify(metadata), kind).lastInsertRowid);
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
    const toolResult = (id: string, body: unknown) => ({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: body }] },
    });
    return {
      prompt: add('s', OLD, 'input', { prompt: 'look', options: {} }, 'user', { attachments: [{ type: 'image', thumbnail: THUMB }] }),
      importedPrompt: add('s', OLD, 'output', { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'see' }, image] } }, 'user'),
      toolCall: add('s', OLD, 'output', {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'shot', name: 'Bash', input: { command: 'x'.repeat(2000) } }] },
      }, 'assistant'),
      screenshot: add('s', OLD, 'output', toolResult('shot', [image]), 'tool'),
      toolText: add('s', OLD, 'output', toolResult('build', TOOL_TEXT), 'tool'),
      youngScreenshot: add('s', YOUNG, 'output', toolResult('y', [image]), 'tool'),
      liveScreenshot: add('live', OLD, 'output', toolResult('l', [image]), 'tool'),
    };
  }

  function storedBytes(db: SqliteDatabase): number {
    return Number((db.prepare(
      'SELECT SUM(octet_length(content) + COALESCE(octet_length(metadata), 0)) AS n FROM ai_agent_messages',
    ).get() as { n: number }).n);
  }

  it('output images: preview counts the stored-byte drop exactly, and only aged screenshots go', () => {
    const db = openMigratedDb();
    const ids = seedOutput(db);
    const before = storedBytes(db);

    const preview = runRequest(db, { mode: 'preview', category: 'outputImages' });
    expect(storedBytes(db)).toBe(before);
    expect(preview.matchedIds).toEqual([ids.screenshot]);
    expect(preview.imageKeys).toHaveLength(1);

    const applied = runRequest(db, { mode: 'apply', category: 'outputImages', ids: preview.matchedIds });
    expect(applied.payloadBytes).toBe(preview.payloadBytes);
    expect(before - storedBytes(db)).toBe(preview.payloadBytes);

    expect(contentOf(db, ids.screenshot).content).not.toContain(PNG);
    // Other categories' rows, young rows and running sessions are untouched.
    expect(contentOf(db, ids.importedPrompt).content).toContain(PNG);
    expect(contentOf(db, ids.prompt).metadata).toContain('data:image');
    expect(contentOf(db, ids.toolText).content).toContain('line of build output');
    expect(contentOf(db, ids.youngScreenshot).content).toContain(PNG);
    expect(contentOf(db, ids.liveScreenshot).content).toContain(PNG);
  });

  it('tool outputs: removes bodies and their images, keeps the call, and counts pictures separately from bodies', () => {
    const db = openMigratedDb();
    const ids = seedOutput(db);
    const callBefore = contentOf(db, ids.toolCall).content;
    const before = storedBytes(db);

    const preview = runRequest(db, { mode: 'preview', category: 'toolOutputs' });
    expect(preview.matchedIds).toEqual([ids.screenshot, ids.toolText]);
    // One picture among the removed payloads; the text body is a copy, not an image.
    expect(new Set(preview.imageKeys).size).toBe(1);
    expect(preview.payloadCopies).toBe(2);

    runRequest(db, { mode: 'apply', category: 'toolOutputs', ids: preview.matchedIds });
    expect(before - storedBytes(db)).toBe(preview.payloadBytes);
    expect(contentOf(db, ids.toolText).content).not.toContain('line of build output');
    expect(contentOf(db, ids.toolCall).content).toBe(callBefore);
    expect(contentOf(db, ids.importedPrompt).content).toContain(PNG);
    expect(contentOf(db, ids.prompt).metadata).toContain('data:image');
  });

  it('prompt images never reach output rows, and output categories never reach prompts', () => {
    const db = openMigratedDb();
    const ids = seedOutput(db);
    const prompt = runRequest(db, { mode: 'preview' });
    expect(prompt.matchedIds).toEqual([ids.prompt, ids.importedPrompt]);
    const images = runRequest(db, { mode: 'preview', category: 'outputImages' });
    const tools = runRequest(db, { mode: 'preview', category: 'toolOutputs' });
    for (const id of [ids.prompt, ids.importedPrompt]) {
      expect(images.matchedIds).not.toContain(id);
      expect(tools.matchedIds).not.toContain(id);
    }
  });

  it('a second run of a category finds nothing, and the other category no longer counts the shared screenshot', () => {
    const db = openMigratedDb();
    const ids = seedOutput(db);
    const first = runRequest(db, { mode: 'apply', category: 'toolOutputs' });
    expect(first.rowsRewritten).toBe(2);
    expect(runRequest(db, { mode: 'preview', category: 'toolOutputs' }).matchedIds).toEqual([]);
    expect(runRequest(db, { mode: 'preview', category: 'outputImages' }).matchedIds).not.toContain(ids.screenshot);
  });

  it('refuses deferral for an output category, which only the scheduled prompt pass uses', () => {
    expect(() => createPromptImageRetentionWork(
      { mode: 'preview', category: 'toolOutputs', cutoffIso: CUTOFF, startAfterId: 0, maxRows: 10, stampIso: STAMP, deferIneligible: true },
      () => {},
    )).toThrow(/deferral/);
  });
});

describe('tool metadata cleanup category', () => {
  const TOOLS = Array.from({ length: 120 }, (_, i) => `mcp__server__tool_number_${i}`);

  function seedMetadata(db: SqliteDatabase) {
    db.prepare(`INSERT INTO ai_sessions (id, provider, title, status) VALUES ('live', 'claude-code', 'l', 'running')`).run();
    const insert = db.prepare(
      `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, metadata, message_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const add = (session: string, createdAt: string, source: string, content: unknown, kind: string | null) =>
      Number(insert.run(session, createdAt, source, 'output', JSON.stringify(content), null, kind).lastInsertRowid);
    const input = { command: 'git status', description: 'x'.repeat(300) };
    const init = { type: 'system', subtype: 'init', model: 'm', cwd: '/repo', session_id: 'abc', tools: TOOLS };
    const call = (wire: unknown) => ({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input }] },
      wire_tool_inputs: { tu1: wire },
    });
    return {
      init: add('s', OLD, 'claude-code', init, 'system'),
      duplicateWire: add('s', OLD, 'claude-code', call(input), 'assistant'),
      differentWire: add('s', OLD, 'claude-code', call({ command: 'git status --short' }), 'assistant'),
      youngInit: add('s', YOUNG, 'claude-code', init, 'system'),
      liveInit: add('live', OLD, 'claude-code', init, 'system'),
      codexInit: add('s', OLD, 'openai-codex', init, 'system'),
    };
  }

  it('removes old catalogs and verified duplicate wire inputs only, keeping calls, args and session facts', () => {
    const db = openMigratedDb();
    const ids = seedMetadata(db);
    const preview = runRequest(db, { mode: 'preview', category: 'toolMetadata' });
    expect(preview.matchedIds).toEqual([ids.init, ids.duplicateWire]);
    // Metadata is not pictures.
    expect(preview.imageKeys).toEqual([]);
    expect(preview.payloadCopies).toBe(2);

    const before = Number((db.prepare('SELECT SUM(octet_length(content)) AS n FROM ai_agent_messages').get() as { n: number }).n);
    runRequest(db, { mode: 'apply', category: 'toolMetadata', ids: preview.matchedIds });
    const after = Number((db.prepare('SELECT SUM(octet_length(content)) AS n FROM ai_agent_messages').get() as { n: number }).n);
    expect(before - after).toBe(preview.payloadBytes);

    const init = JSON.parse(contentOf(db, ids.init).content);
    expect(init).toMatchObject({ type: 'system', subtype: 'init', model: 'm', cwd: '/repo', session_id: 'abc' });
    expect(init.tools).toBeUndefined();
    const call = JSON.parse(contentOf(db, ids.duplicateWire).content);
    expect(call.message.content[0]).toMatchObject({ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git status' } });
    // A wire input that differs from what ran is kept, as are young, live and non-Claude rows.
    expect(JSON.parse(contentOf(db, ids.differentWire).content).wire_tool_inputs.tu1).toEqual({ command: 'git status --short' });
    for (const id of [ids.youngInit, ids.liveInit, ids.codexInit]) {
      expect(JSON.parse(contentOf(db, id).content).tools).toHaveLength(TOOLS.length);
    }
  });
});

describe('statement reuse', () => {
  it('prepares each statement once per request, not once per row or window', () => {
    const db = openMigratedDb();
    const insert = db.prepare(
      `INSERT INTO ai_agent_messages (session_id, created_at, source, direction, content, metadata, message_kind)
       VALUES ('s', ?, 'claude-code', 'output', ?, NULL, 'tool')`,
    );
    const body = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'out\n'.repeat(400) }] },
    });
    for (let i = 0; i < 3000; i++) insert.run(OLD, body);

    const prepared: string[] = [];
    const counting = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            prepared.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as SqliteDatabase;

    const preview = runRequest(counting, { mode: 'preview', category: 'toolOutputs' });
    expect(preview.matchedIds).toHaveLength(3000);
    const applied = runRequest(counting, { mode: 'apply', category: 'toolOutputs', ids: preview.matchedIds });
    expect(applied.rowsRewritten).toBe(3000);
    // Two requests: each prepares its handful of statements once.
    expect(prepared.length).toBeLessThanOrEqual(16);
  });
});
