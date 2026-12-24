// @vitest-environment node
/**
 * Exact database content analysis (Settings > Storage "Analyze").
 *
 * Everything here runs against a real SQLite file built from the shipped
 * schema, in WAL mode, with a separate writer connection kept open the whole
 * time -- the shape of a live install. The analyzer opens its own read-only
 * handle the way the analysis worker does in the app.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SQLiteDatabase } from '../../../database/sqlite/SQLiteDatabase';
import { loadBetterSqlite, nativeBindingOverride } from '../../../database/sqlite/betterSqliteLoader';
import type { SqliteDatabaseHandle } from '../../../database/sqlite/betterSqliteLoader';
import {
  analyzeMessages,
  analyzePages,
  AnalysisCancelledError,
  type ProgressSink,
} from '../storageAnalysisCore';
import { tombstoneMarker } from '@nimbalyst/runtime/storage/toolOutputRetention';
import { analyzeStorage, storageAnalysisProgress } from '../storageAnalysis';
import { STORAGE_ANALYSIS_WORKER_FILENAME } from '../storageAnalysisProtocol';

vi.mock('../../../utils/logger', () => ({ logger: { main: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } }));

const SCHEMA_DIR = path.resolve(__dirname, '../../../database/sqlite/schemas');

function openReadOnly(dbPath: string): SqliteDatabaseHandle {
  const Sqlite = loadBetterSqlite();
  const nativeBinding = nativeBindingOverride();
  return new Sqlite(dbPath, {
    readonly: true,
    fileMustExist: true,
    ...(nativeBinding ? { nativeBinding } : {}),
  });
}

function sink(overrides: Partial<ProgressSink> = {}): ProgressSink & { stages: string[] } {
  const stages: string[] = [];
  return {
    stages,
    set(stage) {
      if (stages[stages.length - 1] !== stage) stages.push(stage);
    },
    cancelled: () => false,
    ...overrides,
  };
}

const b64 = (n: number, seed = 'A') => seed.repeat(n);
const bytes = (s: string | null) => (s === null ? 0 : Buffer.byteLength(s, 'utf8'));
const byLabel = (list: Array<{ label: string; bytes: number }>) =>
  Object.fromEntries(list.map((e) => [e.label, e.bytes]));

describe('storage content analysis', () => {
  let tmp: string;
  let dbPath: string;
  let sqlite: SQLiteDatabase;
  let writer: SqliteDatabaseHandle;
  let reader: SqliteDatabaseHandle | null = null;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-storage-analysis-'));
    const dbDir = path.join(tmp, 'sqlite-db');
    sqlite = new SQLiteDatabase({ dbDir, schemaDir: SCHEMA_DIR });
    await sqlite.initialize();
    writer = sqlite.getRawHandle()!;
    writer.prepare('INSERT INTO ai_sessions(id, provider) VALUES (?, ?)').run('s1', 'claude-code');
    dbPath = path.join(dbDir, 'nimbalyst.sqlite');
  });

  afterEach(async () => {
    reader?.close();
    reader = null;
    await sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function insert(row: {
    source: string;
    direction: 'input' | 'output';
    content: string;
    metadata?: string | null;
    kind?: string | null;
    hidden?: number;
    searchable?: string | null;
  }): void {
    writer
      .prepare(
        `INSERT INTO ai_agent_messages(session_id, source, direction, content, metadata, hidden, message_kind, searchable_text)
         VALUES ('s1', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.source, row.direction, row.content, row.metadata ?? null, row.hidden ?? 0, row.kind ?? null, row.searchable ?? null);
  }

  it('splits message bytes by type, carving out verified image payloads exactly', () => {
    const screenshot = b64(40_000, 'Q');
    const toolResult = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshot } }, { type: 'text', text: 'ok' }] }] },
    });
    const toolCall = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls "base64"' } }] },
    });
    const response = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Here is the answer.' }] } });
    const thumb = `data:image/png;base64,${b64(9_000, 'z')}`;
    const promptMeta = JSON.stringify({ attachments: [{ filename: 'a.png', thumbnail: thumb }] });
    const systemReminder = '<SYSTEM_REMINDER>context</SYSTEM_REMINDER>';
    const codexCompleted = JSON.stringify({ method: 'item/completed', params: { item: { type: 'commandExecution', command: 'ls', aggregatedOutput: 'a\nb\n'.repeat(500) } } });
    const codexStarted = JSON.stringify({ method: 'item/started', params: { item: { type: 'commandExecution', command: 'ls' } } });
    const nimbalystUse = JSON.stringify({ type: 'nimbalyst_tool_use', name: 'x', input: {} });
    const nimbalystResult = JSON.stringify({ type: 'nimbalyst_tool_result', result: 'r'.repeat(700) });
    // Mentions the image tokens in prose but carries no image: nothing carved.
    const falsePositive = 'Please decode the "base64" in data:image/png;base64,abc';
    // Stored with an escaped slash, so the decoded payload is not verbatim in
    // the row text. The analyzer must not claim those bytes as image bytes.
    const escapedPayload = 'ab/'.repeat(100);
    const escapedRow = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'image', source: { data: escapedPayload } }] }] } }).replace(/\//g, '\\/');

    insert({ source: 'claude-code', direction: 'output', content: toolResult, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: toolCall, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: response, kind: 'assistant', searchable: 'Here is the answer.' });
    insert({ source: 'claude-code', direction: 'input', content: 'Draw this', metadata: promptMeta, kind: 'user', searchable: 'Draw this' });
    insert({ source: 'claude-code', direction: 'input', content: falsePositive, kind: 'user' });
    insert({ source: 'claude-code', direction: 'input', content: systemReminder, kind: 'system' });
    insert({ source: 'openai-codex', direction: 'output', content: codexCompleted, kind: 'tool' });
    insert({ source: 'openai-codex', direction: 'output', content: codexStarted, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: nimbalystUse, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: nimbalystResult, kind: 'tool' });
    // Legacy row: no stored kind. Classified from its payload.
    insert({ source: 'claude-code', direction: 'output', content: response, kind: null });
    insert({ source: 'claude-code', direction: 'output', content: '{"type":"stream_event","event":{}}', kind: 'meta' });
    insert({ source: 'claude-code', direction: 'output', content: escapedRow, kind: 'tool' });

    reader = openReadOnly(dbPath);
    const result = analyzeMessages(reader, sink());
    const got = byLabel(result.messages);

    expect(result.messageCount).toBe(13);
    expect(got['Tool result images']).toBe(screenshot.length);
    expect(got['Prompt images']).toBe(thumb.length);
    expect(got['Tool results']).toBe(
      bytes(toolResult) - screenshot.length + bytes(codexCompleted) + bytes(nimbalystResult) + bytes(escapedRow),
    );
    expect(got['Tool calls']).toBe(bytes(toolCall) + bytes(codexStarted) + bytes(nimbalystUse));
    expect(got['Responses']).toBe(bytes(response) * 2);
    expect(got['Prompts']).toBe(bytes('Draw this') + bytes(promptMeta) - thumb.length + bytes(falsePositive));
    expect(got['System context']).toBe(bytes(systemReminder));
    expect(got['Other']).toBe(bytes('{"type":"stream_event","event":{}}'));
    expect(got['Extracted search text']).toBe(bytes('Here is the answer.') + bytes('Draw this'));

    // Every stored byte of content, metadata and search text lands in exactly one entry.
    const total = writer
      .prepare(
        `SELECT sum(octet_length(content)) + sum(coalesce(octet_length(metadata), 0))
              + sum(coalesce(octet_length(searchable_text), 0)) AS n FROM ai_agent_messages`,
      )
      .get() as { n: number };
    expect(result.messages.reduce((s, e) => s + e.bytes, 0)).toBe(total.n);
    const sizes = result.messages.map((e) => e.bytes);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
    expect(result.messages.every((e) => e.bytes > 0)).toBe(true);
  });

  it('keeps tombstoned and emptied results as results, in-progress items as calls, and carves MCP and bare base64 images', () => {
    const stamp = '2026-12-01T00:00:00.000Z';
    const tombstonedClaude = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: tombstoneMarker(90_000, stamp) }] },
      tool_use_result: tombstoneMarker(80_000, stamp),
    });
    const emptyNimbalystResult = JSON.stringify({ type: 'nimbalyst_tool_result', result: null });
    const codexStartedWithEmptyOutput = JSON.stringify({
      method: 'item/started',
      params: { item: { type: 'commandExecution', command: 'make', aggregatedOutput: '', status: 'inProgress' } },
    });
    const codexCompletedTombstoned = JSON.stringify({
      type: 'item.completed',
      item: { type: 'command_execution', command: 'make', aggregated_output: tombstoneMarker(5_000, stamp) },
    });
    const mcpShot = b64(30_000, 'M');
    const mcpResult = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', content: [{ type: 'image', data: mcpShot, mimeType: 'image/png' }] }] },
    });
    const bare = b64(12_000, 'k');
    const bareMeta = JSON.stringify({ attachments: [{ name: 'shot.png', mimeType: 'image/png', data: bare }] });

    insert({ source: 'claude-code', direction: 'output', content: tombstonedClaude, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: emptyNimbalystResult, kind: 'tool' });
    insert({ source: 'openai-codex', direction: 'output', content: codexStartedWithEmptyOutput, kind: 'tool' });
    insert({ source: 'openai-codex', direction: 'output', content: codexCompletedTombstoned, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: mcpResult, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'input', content: 'look at this', metadata: bareMeta, kind: 'user' });

    reader = openReadOnly(dbPath);
    const got = byLabel(analyzeMessages(reader, sink()).messages);
    expect(got['Tool results']).toBe(
      bytes(tombstonedClaude) + bytes(emptyNimbalystResult) + bytes(codexCompletedTombstoned) + bytes(mcpResult) - mcpShot.length,
    );
    expect(got['Tool calls']).toBe(bytes(codexStartedWithEmptyOutput));
    expect(got['Tool result images']).toBe(mcpShot.length);
    expect(got['Prompt images']).toBe(bare.length);
    expect(got['Prompts']).toBe(bytes('look at this') + bytes(bareMeta) - bare.length);
  });

  it('finishes promptly on pathological payloads and still accounts for every byte', () => {
    // Nested far past any stack, with an image token so the walk is attempted.
    const deep = `{"type":"user","message":{"content":[{"type":"tool_result","content":${'['.repeat(150_000)}"image"${']'.repeat(150_000)}}]}}`;
    // A large flat array of image-looking records.
    const wide = JSON.stringify({ type: 'nimbalyst_tool_result', result: Array.from({ length: 400_000 }, () => ({ type: 'image' })) });
    // Malformed JSON that looks like it holds an image.
    const broken = '{"type":"image","data":"' + 'A'.repeat(5_000);
    insert({ source: 'claude-code', direction: 'output', content: deep, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: wide, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'output', content: broken, kind: null });

    reader = openReadOnly(dbPath);
    const started = Date.now();
    const result = analyzeMessages(reader, sink());
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.messageCount).toBe(3);
    expect(result.messages.reduce((n, e) => n + e.bytes, 0)).toBe(bytes(deep) + bytes(wide) + bytes(broken));
    const got = byLabel(result.messages);
    // Both parse. The deep row is a claude tool_result even though its body
    // holds no text or image block; the walk over each stops at its node
    // budget and carves nothing it could not verify.
    expect(got['Tool results']).toBe(bytes(deep) + bytes(wide));
    // Unparseable text with no stored kind is what the extractor calls a reply.
    expect(got['Responses']).toBe(bytes(broken));
    expect(got['Tool result images'] ?? 0).toBe(0);
  });

  it('accounts for every page of the file from one snapshot while a writer keeps committing', () => {
    const row = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(3000) }] } });
    const ins = writer.prepare(
      `INSERT INTO ai_agent_messages(session_id, source, direction, content, message_kind) VALUES ('s1','claude-code','output',?, 'tool')`,
    );
    writer.transaction(() => {
      for (let i = 0; i < 3000; i++) ins.run(row);
    })();
    // Free some pages so the freelist is non-empty.
    writer.prepare('DELETE FROM ai_agent_messages WHERE id % 3 = 0').run();
    writer.pragma('wal_checkpoint(TRUNCATE)');

    reader = openReadOnly(dbPath);
    let commitsDuringScan = 0;
    const result = analyzePages(
      reader,
      sink({
        set(stage) {
          expect(stage).toBe('pages');
          // WAL readers never block writers: a commit lands mid-scan, and the
          // analysis still describes the snapshot it started from.
          if (commitsDuringScan < 3) {
            ins.run(row);
            commitsDuringScan++;
          }
        },
      }),
      { progressEveryPages: 50 },
    );

    expect(commitsDuringScan).toBe(3);
    expect(result.groupsUnavailable).toBeUndefined();
    const sum = result.groups.reduce((s, g) => s + g.bytes, 0);
    expect(sum).toBe(result.databaseBytes);
    const got = byLabel(result.groups);
    expect(got['Agent messages']).toBeGreaterThan(3000 * 2000 * (2 / 3));
    expect(got['Free pages']).toBeGreaterThan(0);
    // The scan ran on the snapshot taken before the extra commits.
    const after = (writer.pragma('page_count', { simple: true }) as number) * (writer.pragma('page_size', { simple: true }) as number);
    expect(result.databaseBytes).toBeLessThanOrEqual(after);
    const sizes = result.groups.map((g) => g.bytes);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));

    // The read snapshot is released: a truncating checkpoint completes.
    const cp = writer.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    expect(cp[0].busy).toBe(0);
  });

  it('buckets Gemini writes as calls and reports rows too large to parse without dropping their bytes', () => {
    const body = 'export const x = 1;\n'.repeat(400);
    const geminiWrite = JSON.stringify({ name: 'write_file', args: { file_path: 'a.ts', content: body }, result: 'Successfully wrote a.ts' });
    const geminiRead = JSON.stringify({ name: 'read_file', args: { file_path: 'a.ts' }, result: body });
    insert({ source: 'antigravity-gemini-agent', direction: 'output', content: geminiWrite, metadata: '{"role":"tool"}', kind: 'tool' });
    insert({ source: 'antigravity-gemini-agent', direction: 'output', content: geminiRead, metadata: '{"role":"tool"}', kind: 'tool' });
    // Over the parse ceiling used below: never handed to JS.
    const huge = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'z'.repeat(20_000) }] } });
    insert({ source: 'claude-code', direction: 'output', content: huge, kind: 'tool' });
    insert({ source: 'claude-code', direction: 'input', content: 'p'.repeat(20_000), kind: 'user' });

    reader = openReadOnly(dbPath);
    const result = analyzeMessages(reader, sink(), { maxParseBytes: 10_000 });
    const got = byLabel(result.messages);
    expect(got['Tool calls']).toBe(bytes(geminiWrite) + bytes('{"role":"tool"}'));
    expect(got['Tool results']).toBe(bytes(geminiRead) + bytes('{"role":"tool"}'));
    // Unparsed rows keep their bytes, under their stored kind.
    expect(got['Other tool activity']).toBe(bytes(huge));
    expect(got['Prompts']).toBe(20_000);
    expect(result.unclassifiedCount).toBe(2);
    expect(result.unclassifiedBytes).toBe(bytes(huge) + 20_000);
    expect(result.messages.reduce((n, e) => n + e.bytes, 0)).toBe(
      bytes(geminiWrite) + bytes(geminiRead) + 2 * bytes('{"role":"tool"}') + bytes(huge) + 20_000,
    );
  });

  it('walks a large table in bounded chunks and releases the snapshot when cancelled', () => {
    const ins = writer.prepare(
      `INSERT INTO ai_agent_messages(session_id, source, direction, content, message_kind) VALUES ('s1','claude-code','input',?, 'user')`,
    );
    writer.transaction(() => {
      for (let i = 0; i < 60_000; i++) ins.run(`prompt ${i}`);
    })();
    reader = openReadOnly(dbPath);

    const chunks: number[] = [];
    const done = analyzeMessages(reader, sink({
      set(stage, processed, total) {
        expect(stage).toBe('messages');
        expect(total).toBe(60_000);
        chunks.push(processed);
      },
    }), { chunkIds: 5_000 });
    expect(done.messageCount).toBe(60_000);
    expect(chunks[chunks.length - 1]).toBe(60_000);
    expect(chunks.length).toBeGreaterThanOrEqual(12);

    let polls = 0;
    expect(() =>
      analyzeMessages(reader!, sink({ cancelled: () => ++polls > 7_000 }), { chunkIds: 5_000 }),
    ).toThrow(AnalysisCancelledError);
    expect(() => analyzePages(reader!, sink({ cancelled: () => true }), { progressEveryPages: 1 })).toThrow(
      AnalysisCancelledError,
    );
    const cp = writer.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    expect(cp[0].busy).toBe(0);
  });
});

/**
 * The worker as shipped: bundled by esbuild with the same entry, alias and
 * externals as build/build-worker.js, run on a real worker thread. Only
 * better-sqlite3 is pinned to an absolute path, because the bundle lives in a
 * temp dir that has no node_modules beside it.
 */
async function bundleWorker(outDir: string): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const esbuild = require('esbuild') as typeof import('esbuild');
  const outfile = path.join(outDir, STORAGE_ANALYSIS_WORKER_FILENAME);
  const betterSqlite = require.resolve('better-sqlite3');
  await esbuild.build({
    entryPoints: [path.resolve(__dirname, '../storageAnalysisWorker.ts')],
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
    alias: { '@nimbalyst/runtime': path.resolve(__dirname, '../../../../../../runtime/src') },
    plugins: [{
      name: 'pin-better-sqlite3',
      setup(build) {
        build.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: betterSqlite, external: true }));
      },
    }],
  });
  return outfile;
}

describe('analyzeStorage on the analysis worker thread', () => {
  let bundleDir: string;
  let workerPath: string;
  let tmp: string;
  let sqlite: SQLiteDatabase;
  let dbPath: string;
  const proxy = () => ({ isInitialized: () => true, getDatabaseFilePath: () => dbPath });

  beforeAll(async () => {
    bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-storage-analysis-bundle-'));
    workerPath = await bundleWorker(bundleDir);
    return () => fs.rmSync(bundleDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-storage-analysis-svc-'));
    const dbDir = path.join(tmp, 'sqlite-db');
    sqlite = new SQLiteDatabase({ dbDir, schemaDir: SCHEMA_DIR });
    await sqlite.initialize();
    const w = sqlite.getRawHandle()!;
    w.prepare('INSERT INTO ai_sessions(id, provider) VALUES (?, ?)').run('s1', 'claude-code');
    const ins = w.prepare(
      `INSERT INTO ai_agent_messages(session_id, source, direction, content, message_kind) VALUES ('s1','claude-code','input',?, 'user')`,
    );
    w.transaction(() => {
      for (let i = 0; i < 2000; i++) ins.run(`prompt ${i} `.repeat(20));
    })();
    dbPath = path.join(dbDir, 'nimbalyst.sqlite');
  });

  afterEach(async () => {
    // Runs are module-wide; the next test must not join this one's.
    await expect.poll(() => storageAnalysisProgress(proxy())).toMatchObject({ stage: 'idle' });
    await sqlite.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('runs once for concurrent callers, reports progress while running, and matches the live file', async () => {
    const first = analyzeStorage(proxy(), { workerPath });
    const second = analyzeStorage(proxy(), { workerPath });
    expect(second).toBe(first);
    const during = storageAnalysisProgress(proxy());
    expect(during).toMatchObject({ success: true });
    expect(['pages', 'messages']).toContain((during as { stage: string }).stage);

    const result = await first;
    if (!result.success) throw new Error(result.error);
    const w = sqlite.getRawHandle()!;
    const live = (w.pragma('page_count', { simple: true }) as number) * (w.pragma('page_size', { simple: true }) as number);
    expect(result.databaseBytes).toBe(live);
    expect(result.groups.reduce((s, g) => s + g.bytes, 0)).toBe(live);
    expect(result.messageCount).toBe(2000);
    expect(result).toMatchObject({ unclassifiedCount: 0, unclassifiedBytes: 0 });
    const prompts = (w.prepare('SELECT sum(octet_length(content)) AS n FROM ai_agent_messages').get() as { n: number }).n;
    expect(result.messages).toEqual([{ label: 'Prompts', bytes: prompts }]);
    expect(Number.isNaN(Date.parse(result.analyzedAt))).toBe(false);

    // Idle once the thread is gone; a later call starts a fresh run.
    await expect.poll(() => storageAnalysisProgress(proxy())).toEqual({ success: true, stage: 'idle', processed: 0, total: 0 });
    const again = analyzeStorage(proxy(), { workerPath });
    expect(again).not.toBe(first);
    await expect(again).resolves.toMatchObject({ success: true, messageCount: 2000 });
  });

  it('reports a timed-out run as an error and lets the next run start after the worker stops', async () => {
    // The real worker is loaded only once cancel has been asked for. Started directly, it could finish its scan
    // before a one-millisecond time limit fired on a loaded machine, and the run was then reported as a success.
    const late = path.join(tmp, 'late-worker.js');
    fs.writeFileSync(late, [
      "const { workerData } = require('worker_threads');",
      'const cancel = new Int32Array(workerData.cancel);',
      'while (!Atomics.load(cancel, 0)) Atomics.wait(cancel, 0, 0, 10);',
      `require(${JSON.stringify(workerPath)});`,
      '',
    ].join('\n'));
    const timedOut = await analyzeStorage(proxy(), { workerPath: late, timeoutMs: 1 });
    expect(timedOut).toMatchObject({ success: false });
    await expect.poll(() => storageAnalysisProgress(proxy())).toMatchObject({ stage: 'idle' });
    await expect(analyzeStorage(proxy(), { workerPath })).resolves.toMatchObject({ success: true });
  });

  it('answers a timeout at once and terminates a worker that ignores cancel before allowing another run', async () => {
    // Stands in for a worker stuck inside one long statement: it never polls
    // the cancel flag and never replies.
    const stuck = path.join(tmp, 'stuck-worker.js');
    fs.writeFileSync(stuck, 'for (;;) {}\n');
    const logs: string[] = [];
    const log = (msg: string) => { logs.push(msg); };

    const started = Date.now();
    const timedOut = await analyzeStorage(proxy(), { workerPath: stuck, timeoutMs: 100, cancelGraceMs: 300, log });
    expect(timedOut).toMatchObject({ success: false });
    expect((timedOut as { error: string }).error).toMatch(/did not finish/);
    expect(Date.now() - started).toBeLessThan(2_000);
    // Still running: the single-flight slot is held until the thread is gone,
    // so a caller now joins the same (timed-out) answer instead of a second scan.
    expect(storageAnalysisProgress(proxy())).toMatchObject({ success: true, stage: 'pages' });
    expect(await analyzeStorage(proxy(), { workerPath })).toBe(timedOut);

    await expect.poll(() => storageAnalysisProgress(proxy()), { timeout: 5_000 }).toMatchObject({ stage: 'idle' });
    expect(logs).toContain('[StorageAnalysis] worker did not stop after cancel; terminating');
    await expect(analyzeStorage(proxy(), { workerPath, log })).resolves.toMatchObject({ success: true });
  });

  it('never puts worker error text, which can hold paths or row content, in the response', async () => {
    const leaky = path.join(tmp, 'leaky-worker.js');
    const secret = `${dbPath} :: "user prompt text"`;
    fs.writeFileSync(leaky, `require('worker_threads').parentPort.postMessage({ ok: false, error: ${JSON.stringify(secret)} });\n`);
    const throwing = path.join(tmp, 'throwing-worker.js');
    fs.writeFileSync(throwing, `throw new Error(${JSON.stringify(secret)});\n`);
    const logs: unknown[] = [];
    const log = (msg: string, meta?: unknown) => { logs.push([msg, meta]); };

    for (const workerPath of [leaky, throwing]) {
      const r = await analyzeStorage(proxy(), { workerPath, log });
      expect(r.success).toBe(false);
      expect(JSON.stringify(r)).not.toContain(dbPath);
      expect(JSON.stringify(r)).not.toContain('user prompt text');
      await expect.poll(() => storageAnalysisProgress(proxy())).toMatchObject({ stage: 'idle' });
    }
    // The detail is kept for diagnosis, in the main log.
    expect(JSON.stringify(logs)).toContain('user prompt text');
  });

  it('refuses without the SQLite backend, before the database is open, or without the worker bundle', async () => {
    await expect(analyzeStorage(null)).resolves.toMatchObject({ success: false, unsupported: true });
    expect(storageAnalysisProgress(null)).toMatchObject({ success: false, unsupported: true });
    await expect(
      analyzeStorage({ isInitialized: () => false, getDatabaseFilePath: () => dbPath }, { workerPath }),
    ).resolves.toMatchObject({ success: false });
    const missing = await analyzeStorage(proxy(), { workerPath: path.join(tmp, 'nope.js') });
    expect(missing).toMatchObject({ success: false });
    expect((missing as { error: string }).error).toContain(STORAGE_ANALYSIS_WORKER_FILENAME);
  });
});
