// @vitest-environment node
/**
 * The host's pending-decision broker over a real SQLite file.
 *
 * Each test is named for the bug it guards against. Failures are injected at
 * one named store operation; crashes are simulated by dropping the broker
 * without `finishTurn` and opening a new one over the same file.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import type {
  DeliveryOutcome,
  LiveDecisionHandle,
  ProviderAnswer,
  ProviderClosure,
} from '@nimbalyst/runtime/ai/server/decisionSink';
import { openDatabase } from '../db/openDatabase.js';
import { DECISION_SQL, DecisionStore, type DecisionStorePort } from '../serve/decisionStore.js';
import { DecisionBroker } from '../serve/decisionBroker.js';

const SESSION = 'session-1';
const PROMPT = 'prompt-1';

const dirs: string[] = [];
const dbs: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) {
    try { db.close(); } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'decision-broker-'));
  dirs.push(dir);
  return path.join(dir, 'host.db');
}

function openDb(file: string): SqliteDatabase {
  const { db } = openDatabase(file);
  dbs.push(db);
  db.prepare(`INSERT OR IGNORE INTO ai_sessions (id, provider) VALUES (?, 'claude-code')`).run(SESSION);
  return db;
}

/** A provider handle whose delivery outcome the test scripts. */
class ScriptedHandle implements LiveDecisionHandle {
  readonly provider = 'claude-code';
  readonly sessionId = SESSION;
  readonly generation = 'gen-1';
  readonly title = 'Pick one';
  closed: ProviderClosure | null = null;
  delivered: ProviderAnswer[] = [];
  private listeners = new Set<(c: ProviderClosure) => void>();
  /** Returns the outcome for each delivery; defaults to accepted. */
  script: (answer: ProviderAnswer) => DeliveryOutcome | Promise<DeliveryOutcome> = () => ({ outcome: 'accepted' });

  constructor(
    readonly providerRequestId = 'toolu_1',
    readonly kind: string = 'askUserQuestion',
    readonly request: any = { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] },
    readonly unsupportedReason?: string,
  ) {}

  deliver(answer: ProviderAnswer) {
    this.delivered.push(answer);
    return this.script(answer);
  }

  onClosed(cb: (c: ProviderClosure) => void) {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  close(closure: ProviderClosure) {
    this.closed = closure;
    for (const cb of [...this.listeners]) cb(closure);
    this.listeners.clear();
  }
}

const answerA: ProviderAnswer = { type: 'answer', value: { answers: { 'Which?': 'A' } } };
const answerB: ProviderAnswer = { type: 'answer', value: { answers: { 'Which?': 'B' } } };

function rowOf(db: SqliteDatabase, decisionId = 'toolu_1') {
  return db.prepare('SELECT * FROM host_decisions WHERE decision_id = ?').get(decisionId) as any;
}

function presentationRows(db: SqliteDatabase) {
  return db.prepare(`SELECT provider_message_id, content, metadata FROM ai_agent_messages WHERE session_id = ? ORDER BY id`).all(SESSION) as any[];
}

describe('DecisionBroker', () => {
  it('applies one answer once: a later different answer is told answered, a repeat of the first is told applied', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle();

    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    expect(broker.listOpen(SESSION).map((d) => [d.decisionId, d.state])).toEqual([['toolu_1', 'open']]);

    const first = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
    expect(first).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    expect(handle.delivered).toEqual([answerA]);
    expect(rowOf(db)).toMatchObject({ state: 'answered', answer_id: 'ans-A' });

    const other = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-B', answer: answerB });
    expect(other).toEqual({ ok: false, code: 'decisionClosed', state: 'answered', reason: null, retry: 'never' });

    const repeat = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
    expect(repeat).toMatchObject({ ok: true, outcome: 'applied', state: 'answered', duplicate: true });

    expect(handle.delivered).toHaveLength(1);
    expect(broker.listOpen(SESSION)).toEqual([]);
    expect(presentationRows(db).map((r) => r.provider_message_id)).toEqual(['hd:req:toolu_1', 'hd:res:toolu_1']);
  });

  it('does not hang when the provider closes the request while an asynchronous delivery is pending (lane self-deadlock)', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle();
    let settle!: (o: DeliveryOutcome) => void;
    handle.script = () => new Promise((resolve) => { settle = resolve; });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    const pending = broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
    await Promise.resolve();
    handle.close({ reason: 'providerResolved' });
    expect(rowOf(db).state).toBe('delivering');
    settle({ outcome: 'notDelivered', reason: 'closed' });

    expect(await pending).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled' });
    expect(rowOf(db)).toMatchObject({ state: 'cancelled', answer_id: null });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db).state).toBe('cancelled');
  });

  it('lets the same answer id retry after the provider refused it as invalid (duplicate intent collision)', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle();
    let calls = 0;
    handle.script = () => (++calls === 1 ? { outcome: 'notDelivered', reason: 'invalid', detail: 'nope' } : { outcome: 'accepted' });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    const first = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
    expect(first).toEqual({ ok: false, code: 'answerRejected', detail: 'nope', retry: 'never' });
    expect(rowOf(db)).toMatchObject({ state: 'open', answer_id: null });

    const again = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
    expect(again).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
  });

  it('tells a second answer in the same tick to wait, never that it was already answered (#2126)', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle();
    let settle!: (o: DeliveryOutcome) => void;
    handle.script = () => new Promise((resolve) => { settle = resolve; });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    const a = broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
    const b = broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-B', answer: answerB });
    const aAgain = broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
    expect(await b).toEqual({ ok: false, code: 'answerInFlight', byThisAnswer: false, retry: 'afterState' });
    expect(await aAgain).toEqual({ ok: false, code: 'answerInFlight', byThisAnswer: true, retry: 'afterState' });
    expect(broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-B' }))
      .toEqual({ op: 'answerDecision', outcome: 'otherInFlight', decisionState: 'delivering' });

    settle({ outcome: 'accepted' });
    expect(await a).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    const c = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-C', answer: answerB });
    expect(c).toMatchObject({ ok: false, code: 'decisionClosed', state: 'answered' });
    expect(handle.delivered).toHaveLength(1);
  });

  it('refuses the tool call instead of waiting invisibly when the open decision cannot be recorded', async () => {
    const db = openDb(tempDbPath());
    const { store, faults } = faulting(new DecisionStore(db));
    faults.add('insertOpen');
    const broker = new DecisionBroker({ store, log: () => {} });
    const handle = new ScriptedHandle();

    await expect(broker.sinkForTurn(SESSION, PROMPT).raise(handle)).rejects.toThrow('injected insertOpen');
    expect(rowOf(db)).toBeUndefined();
    expect(presentationRows(db)).toEqual([]);
    // No live entry is left to be answered or to hold a closure listener.
    handle.close({ reason: 'aborted' });
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a', answer: answerA }))
      .toMatchObject({ code: 'decisionNotFound' });
  });

  it('never delivers an answer it failed to record, and leaves the decision answerable (failed claim write)', async () => {
    const db = openDb(tempDbPath());
    const { store, faults } = faulting(new DecisionStore(db));
    const broker = new DecisionBroker({ store, log: () => {} });
    const handle = new ScriptedHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    faults.add('claimForDelivery');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
      .toEqual({ ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' });
    expect(handle.delivered).toHaveLength(0);
    expect(rowOf(db).state).toBe('open');

    faults.clear();
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
      .toMatchObject({ ok: true, outcome: 'applied' });
    expect(handle.delivered).toHaveLength(1);
  });

  it('never records an applied answer as cancelled when its terminal write fails (answer then cancelled)', async () => {
    const db = openDb(tempDbPath());
    const { store, faults } = faulting(new DecisionStore(db));
    const broker = new DecisionBroker({ store, log: () => {} });
    const handle = new ScriptedHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    faults.add('commitTerminal');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
      .toMatchObject({ ok: true, outcome: 'appliedUnconfirmed', state: 'answered' });
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-B', answer: answerB }))
      .toEqual({ ok: false, code: 'answerInFlight', byThisAnswer: false, retry: 'afterState' });
    expect(broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A' }))
      .toEqual({ op: 'answerDecision', outcome: 'appliedUnconfirmed', decisionState: 'answered' });

    handle.close({ reason: 'aborted' });
    expect(rowOf(db)).toMatchObject({ state: 'delivering', answer_id: 'ans-A' });

    faults.clear();
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db)).toMatchObject({ state: 'answered', answer_id: 'ans-A' });
    expect(presentationRows(db).map((r) => r.provider_message_id)).toEqual(['hd:req:toolu_1', 'hd:res:toolu_1']);
    expect(handle.delivered).toHaveLength(1);
  });

  it('reports an unrecorded unknown outcome as unknown, never as delivered', async () => {
    const db = openDb(tempDbPath());
    const { store, faults } = faulting(new DecisionStore(db));
    const broker = new DecisionBroker({ store, log: () => {} });
    const handle = new ScriptedHandle();
    handle.script = async () => ({ outcome: 'indeterminate', reason: 'written to stdin, unconfirmed' });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    faults.add('commitTerminal');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
      .toMatchObject({ ok: true, outcome: 'appliedUnconfirmed', state: 'unknown', reason: 'written to stdin, unconfirmed' });
    expect(broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A' }))
      .toMatchObject({ outcome: 'unknown', decisionState: 'unknown' });
    expect(broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'never-sent' }))
      .toMatchObject({ outcome: 'otherInFlight' });
  });

  it('never promotes an unknown outcome to success on retry or status (unknown promoted to success)', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle();
    handle.script = async () => ({ outcome: 'indeterminate', reason: 'unconfirmed' });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
      .toEqual({ ok: true, outcome: 'appliedUnknown', state: 'unknown', decisionId: 'toolu_1', answerId: 'ans-A', reason: 'unconfirmed' });
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
      .toMatchObject({ ok: true, outcome: 'appliedUnknown', state: 'unknown', duplicate: true });
    expect(broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A' }))
      .toEqual({ op: 'answerDecision', outcome: 'unknown', decisionState: 'unknown', reason: 'unconfirmed' });
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-B', answer: answerB }))
      .toMatchObject({ ok: false, code: 'decisionClosed', state: 'unknown' });
    expect(handle.delivered).toHaveLength(1);
  });

  it('keeps the decision answerable when reopening after an invalid answer fails (wedged in delivering)', async () => {
    const db = openDb(tempDbPath());
    const { store, faults } = faulting(new DecisionStore(db));
    const broker = new DecisionBroker({ store, log: () => {} });
    const handle = new ScriptedHandle();
    let calls = 0;
    handle.script = () => (++calls === 1 ? { outcome: 'notDelivered', reason: 'invalid' } : { outcome: 'accepted' });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    faults.add('revertToOpen');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
      .toMatchObject({ ok: false, code: 'answerRejected' });
    expect(rowOf(db).state).toBe('delivering');

    faults.clear();
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-B', answer: answerB }))
      .toMatchObject({ ok: true, outcome: 'applied', state: 'answered', answerId: 'ans-B' });
    expect(rowOf(db)).toMatchObject({ state: 'answered', answer_id: 'ans-B' });
  });

  it('holds a provider closure whose write failed and records it at turn end', async () => {
    const db = openDb(tempDbPath());
    const { store, faults } = faulting(new DecisionStore(db));
    const broker = new DecisionBroker({ store, log: () => {} });
    const handle = new ScriptedHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);

    faults.add('commitTerminal');
    handle.close({ reason: 'expired' });
    expect(rowOf(db).state).toBe('open');
    faults.clear();
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db)).toMatchObject({ state: 'expired', answer_id: null });
  });

  it('closes an orphan left open by a completed turn whose close write failed (completed-turn orphan)', async () => {
    const file = tempDbPath();
    const db = openDb(file);
    const { store, faults } = faulting(new DecisionStore(db));
    const broker = new DecisionBroker({ store, log: () => {} });
    await broker.sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle());

    faults.add('commitTerminal');
    await broker.finishTurn(SESSION, PROMPT); // the turn is over; the row is still open
    expect(rowOf(db).state).toBe('open');
    db.close();

    const reopened = openDb(file);
    const recovered = new DecisionBroker({ store: new DecisionStore(reopened) });
    expect(recovered.recoverOnStartup()).toEqual({ interrupted: 1, unknown: 0, cancelled: 0 });
    expect(rowOf(reopened)).toMatchObject({ state: 'interrupted' });
    const rows = presentationRows(reopened);
    expect(rows.map((r) => r.provider_message_id)).toEqual(['hd:req:toolu_1', 'hd:res:toolu_1']);
    expect(JSON.parse(JSON.parse(rows[1].content).result)).toMatchObject({ outcome: 'interrupted' });
  });

  describe('a kill between steps, then recovery over the same file', () => {
    async function crashAndRecover(file: string, db: SqliteDatabase) {
      db.close();
      const reopened = openDb(file);
      const broker = new DecisionBroker({ store: new DecisionStore(reopened) });
      const result = broker.recoverOnStartup();
      return { db: reopened, broker, result };
    }

    it('after raise, before any answer: interrupted', async () => {
      const file = tempDbPath();
      const db = openDb(file);
      await new DecisionBroker({ store: new DecisionStore(db) }).sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle());
      const after = await crashAndRecover(file, db);
      expect(rowOf(after.db)).toMatchObject({ state: 'interrupted', answer_id: null });
      expect(after.broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A' }))
        .toMatchObject({ outcome: 'closedWithoutThisAnswer', decisionState: 'interrupted' });
    });

    it('after the claim, before or during delivery: unknown, with the answer id kept', async () => {
      const file = tempDbPath();
      const db = openDb(file);
      const handle = new ScriptedHandle();
      handle.script = () => new Promise(() => {}); // the host dies before delivery returns
      const broker = new DecisionBroker({ store: new DecisionStore(db) });
      await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
      void broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
      await Promise.resolve();
      const after = await crashAndRecover(file, db);
      expect(after.result).toEqual({ interrupted: 0, unknown: 1, cancelled: 0 });
      expect(rowOf(after.db)).toMatchObject({ state: 'unknown', answer_id: 'ans-A' });
      expect(after.broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A' }))
        .toMatchObject({ outcome: 'unknown', decisionState: 'unknown' });
      expect(await after.broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA }))
        .toMatchObject({ ok: true, outcome: 'appliedUnknown', duplicate: true });
    });

    it('after an accepted delivery whose terminal write failed: unknown, never answered or cancelled', async () => {
      const file = tempDbPath();
      const db = openDb(file);
      const { store, faults } = faulting(new DecisionStore(db));
      const broker = new DecisionBroker({ store, log: () => {} });
      await broker.sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle());
      faults.add('commitTerminal');
      await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
      const after = await crashAndRecover(file, db);
      expect(rowOf(after.db)).toMatchObject({ state: 'unknown', answer_id: 'ans-A' });
    });

    it('after the terminal write, before the reply: stays answered and status says applied', async () => {
      const file = tempDbPath();
      const db = openDb(file);
      const broker = new DecisionBroker({ store: new DecisionStore(db) });
      await broker.sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle());
      await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
      const after = await crashAndRecover(file, db);
      expect(after.result).toEqual({ interrupted: 0, unknown: 0, cancelled: 0 });
      expect(after.broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A' }))
        .toEqual({ op: 'answerDecision', outcome: 'applied', decisionState: 'answered' });
    });

    it('after the provider closed during delivery: stays cancelled and the answer is not claimed', async () => {
      const file = tempDbPath();
      const db = openDb(file);
      const handle = new ScriptedHandle();
      handle.script = () => ({ outcome: 'notDelivered', reason: 'closed' });
      const broker = new DecisionBroker({ store: new DecisionStore(db) });
      await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
      await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A', answer: answerA });
      const after = await crashAndRecover(file, db);
      expect(rowOf(after.db)).toMatchObject({ state: 'cancelled', answer_id: null });
      expect(after.broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'ans-A' }))
        .toMatchObject({ outcome: 'closedWithoutThisAnswer', decisionState: 'cancelled' });
    });

    it('a status query for an answer this host never recorded says not recorded', async () => {
      const file = tempDbPath();
      const db = openDb(file);
      const after = await crashAndRecover(file, db);
      expect(after.broker.getOperationStatus({ sessionId: SESSION, decisionId: 'toolu_x', answerId: 'ans-A' }))
        .toEqual({ op: 'answerDecision', outcome: 'notRecorded' });
    });
  });

  it('lists and recovers decisions without reading ai_agent_messages (desktop pays nothing)', async () => {
    const db = openDb(tempDbPath());
    const store = new DecisionStore(db);
    const insert = db.prepare(`INSERT INTO ai_agent_messages (session_id, source, direction, content) VALUES (?, 'claude-code', 'output', ?)`);
    // A long-lived host: many transcript rows and many decisions already closed.
    const closed = db.prepare(`INSERT INTO host_decisions (decision_id, session_id, prompt_id, provider, provider_request_id, kind, title, request_json, state, opened_at, updated_at, closed_at)
      VALUES (?, ?, 'p0', 'claude-code', ?, 'askUserQuestion', 't', '{}', 'answered', ?, ?, ?)`);
    db.transaction(() => {
      for (let i = 0; i < 5000; i += 1) insert.run(SESSION, `row ${i}`);
      for (let i = 0; i < 5000; i += 1) closed.run(`old-${i}`, SESSION, `old-${i}`, i, i, i);
    })();
    await new DecisionBroker({ store }).sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle());
    db.exec('ANALYZE');

    const plan = (sql: string, ...args: unknown[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    const listPlan = plan(DECISION_SQL.listOpenForSession, SESSION);
    const turnPlan = plan(DECISION_SQL.listOpenForTurn, SESSION, PROMPT);
    const recoverPlan = plan(DECISION_SQL.listAllOpen);
    expect(listPlan).toContain('idx_host_decisions_session_open');
    expect(turnPlan).toContain('idx_host_decisions_session_open');
    expect(recoverPlan).toMatch(/idx_host_decisions_(open|session_open)/);
    for (const p of [listPlan, turnPlan, recoverPlan]) expect(p).not.toContain('ai_agent_messages');
  });

  it('stores and transcribes a secret answer only as a placeholder', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle('toolu_s', 'askUserQuestion', {
      questions: [{ question: 'Token?', secret: true }, { question: 'Name?' }],
    });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    const answer: ProviderAnswer = { type: 'answer', value: { answers: { 'Token?': 'hunter2-secret', 'Name?': 'ok' } } };
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_s', answerId: 'a', answer }))
      .toMatchObject({ ok: true, outcome: 'applied' });

    expect(handle.delivered).toEqual([answer]);
    const everything = JSON.stringify([db.prepare('SELECT * FROM host_decisions').all(), db.prepare('SELECT * FROM ai_agent_messages').all()]);
    expect(everything).not.toContain('hunter2-secret');
    expect(JSON.parse(rowOf(db, 'toolu_s').answer_redacted_json)).toEqual({ answers: { 'Token?': '[secret]', 'Name?': 'ok' } });
  });

  it('declines a request the host cannot represent at once and records it unsupported', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle('toolu_u', 'futureKind', {}, 'This host cannot show this request');
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    expect(handle.delivered).toEqual([{ type: 'decline' }]);
    expect(rowOf(db, 'toolu_u')).toMatchObject({ state: 'unsupported', close_reason: 'This host cannot show this request' });
    expect(broker.listOpen(SESSION)).toEqual([]);
  });

  it('refuses an answer that does not fit the request without touching the decision', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const handle = new ScriptedHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    const bad: ProviderAnswer = { type: 'answer', value: { answers: { 'Not asked?': 'x' } } };
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a', answer: bad }))
      .toMatchObject({ ok: false, code: 'answerRejected', retry: 'never' });
    expect(handle.delivered).toEqual([]);
    expect(rowOf(db)).toMatchObject({ state: 'open', answer_id: null });
    expect(await broker.answerDecision({ sessionId: 'other-session', decisionId: 'toolu_1', answerId: 'a', answer: answerA }))
      .toEqual({ ok: false, code: 'decisionNotFound', retry: 'never' });
  });

  it('answers a body too large for one frame with a typed error, and keeps the transcript row bounded', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const plan = 'p'.repeat(700 * 1024);
    await broker.sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle('toolu_big', 'exitPlanMode', { plan, planFilePath: '/p.md' }));
    for (let i = 0; i < 5; i += 1) {
      await broker.sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle(`toolu_${i}`, 'exitPlanMode', { plan: 'q'.repeat(40 * 1024), planFilePath: '/q.md' }));
    }

    expect(broker.getDecision(SESSION, 'toolu_big')).toMatchObject({ ok: false, code: 'decisionTooLarge', limitBytes: 512 * 1024 });
    expect(broker.getDecision(SESSION, 'toolu_0')).toMatchObject({ ok: true, decision: { request: { planFilePath: '/q.md' } } });

    const summaries = broker.listOpen(SESSION);
    expect(summaries).toHaveLength(6);
    const inlined = summaries.filter((s) => s.request !== undefined);
    expect(inlined.reduce((n, s) => n + s.bodyBytes, 0)).toBeLessThanOrEqual(128 * 1024);
    expect(summaries.find((s) => s.decisionId === 'toolu_big')?.request).toBeUndefined();

    const requestRow = db.prepare(`SELECT content, metadata FROM ai_agent_messages WHERE provider_message_id = 'hd:req:toolu_big'`).get() as any;
    expect(Buffer.byteLength(requestRow.content)).toBeLessThan(40 * 1024);
    expect(JSON.parse(requestRow.content)).toMatchObject({ type: 'nimbalyst_tool_use', name: 'ExitPlanMode', input: { truncated: true, planFilePath: '/p.md' } });
    expect(Buffer.byteLength(requestRow.metadata)).toBeLessThan(512);
    expect(Buffer.byteLength(rowOf(db, 'toolu_big').request_json)).toBeGreaterThan(700 * 1024);
  });

  it('notifies subscribers of every committed change with the rows to publish', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db) });
    const changes: Array<[string, number]> = [];
    broker.subscribe((c) => changes.push([c.state, c.presentationRows.length]));
    await broker.sinkForTurn(SESSION, PROMPT).raise(new ScriptedHandle());
    await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a', answer: answerA });
    expect(changes).toEqual([['open', 1], ['delivering', 0], ['answered', 1]]);
  });
});

function faulting(inner: DecisionStorePort) {
  const faults = new Set<keyof DecisionStorePort>();
  const store = new Proxy(inner, {
    get(target, key) {
      const value = (target as any)[key];
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (faults.has(key as keyof DecisionStorePort)) throw new Error(`injected ${String(key)} failure`);
        return value.apply(target, args);
      };
    },
  }) as DecisionStorePort;
  return { store, faults };
}

/** A question whose answer still matters after its turn (what both host adapters raise for questions). */
class SurvivingHandle extends ScriptedHandle {
  readonly survivesTurn = true;
}

describe('DecisionBroker: a question that outlives its turn', () => {
  function withQueue(db: SqliteDatabase, overrides: { enqueue?: () => boolean } = {}) {
    const queued: string[] = [];
    const insert = db.prepare(`INSERT OR IGNORE INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', ?)`);
    const broker = new DecisionBroker({
      store: new DecisionStore(db),
      log: () => {},
      answerPrompts: {
        enqueue: overrides.enqueue ?? ((p) => insert.run(p.id, p.sessionId, p.text, new Date(p.createdAt).toISOString()).changes === 1),
        queued: (_s, promptId) => { queued.push(promptId); },
      },
    });
    return { broker, queued };
  }
  const promptRow = (db: SqliteDatabase, id: string) => db.prepare('SELECT id, prompt, status FROM queued_prompts WHERE id = ?').get(id) as any;

  it('without a prompt queue, closes with its turn as before', async () => {
    const db = openDb(tempDbPath());
    const broker = new DecisionBroker({ store: new DecisionStore(db), log: () => {} });
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    handle.close({ reason: 'turnEnded' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db)).toMatchObject({ state: 'cancelled', survives_turn: 0 });
  });

  it('keeps the row open at turn end, then closes it and queues its prompt in one write', async () => {
    const db = openDb(tempDbPath());
    const { broker, queued } = withQueue(db);
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    handle.close({ reason: 'turnEnded' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db)).toMatchObject({ state: 'open', survives_turn: 1 });
    expect(broker.listOpen(SESSION)).toHaveLength(1);

    const result = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA });
    expect(result).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    expect(handle.delivered).toEqual([]);
    expect(rowOf(db)).toMatchObject({ state: 'answered', answer_id: 'a1', answer_prompt_id: 'decision:toolu_1' });
    expect(promptRow(db, 'decision:toolu_1')).toEqual({ id: 'decision:toolu_1', prompt: 'You asked me: "Which?"\n\nMy answer: A', status: 'pending' });
    expect(queued).toEqual(['decision:toolu_1']);
    expect(broker.pendingAnswerPromptIds(SESSION)).toEqual(['decision:toolu_1']);
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a2', answer: answerB }))
      .toMatchObject({ ok: false, code: 'decisionClosed', state: 'answered' });
    expect(presentationRows(db).map((r) => r.provider_message_id)).toEqual(['hd:req:toolu_1', 'hd:res:toolu_1']);
  });

  it('writes neither the answer nor the prompt when the queue insert fails, and stays answerable', async () => {
    const db = openDb(tempDbPath());
    let fail = true;
    const insert = db.prepare(`INSERT INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`);
    const { broker } = withQueue(db, { enqueue: () => { if (fail) throw new Error('disk full'); return insert.run('decision:toolu_1', SESSION, 'x').changes === 1; } });
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    handle.close({ reason: 'turnEnded' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA }))
      .toMatchObject({ ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' });
    expect(rowOf(db)).toMatchObject({ state: 'open', answer_id: null, answer_prompt_id: null });
    expect(presentationRows(db)).toHaveLength(1);
    fail = false;
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: true, outcome: 'applied' });
  });

  it('refuses an answer whose prompt id is taken, writing nothing', async () => {
    const db = openDb(tempDbPath());
    db.prepare(`INSERT INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES ('decision:toolu_1', ?, 'mine', 'pending', '')`).run(SESSION);
    const { broker } = withQueue(db);
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    handle.close({ reason: 'turnEnded' });
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA }))
      .toMatchObject({ ok: false, code: 'answerRejected', detail: 'promptIdTaken' });
    expect(rowOf(db)).toMatchObject({ state: 'open', answer_id: null });
    expect(promptRow(db, 'decision:toolu_1').prompt).toBe('mine');
  });

  it('an answer the turn refused because it had just ended becomes the next prompt, once', async () => {
    const db = openDb(tempDbPath());
    const { broker } = withQueue(db);
    const handle = new SurvivingHandle();
    // Codex refuses the steer: the asking turn is gone.
    handle.script = () => { handle.close({ reason: 'turnEnded' }); return { outcome: 'notDelivered', reason: 'closed' }; };
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    expect(handle.delivered).toHaveLength(1);
    expect(rowOf(db)).toMatchObject({ state: 'answered', answer_prompt_id: 'decision:toolu_1' });
    expect(promptRow(db, 'decision:toolu_1').status).toBe('pending');
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db).state).toBe('answered');
  });

  it('an answer the provider may have applied is unknown and never queued', async () => {
    const db = openDb(tempDbPath());
    const { broker } = withQueue(db);
    const handle = new SurvivingHandle();
    handle.script = () => { handle.close({ reason: 'turnEnded' }); return { outcome: 'indeterminate', reason: 'no reply' }; };
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ outcome: 'appliedUnknown' });
    expect(promptRow(db, 'decision:toolu_1')).toBeUndefined();
  });

  it('a stop by the person closes it; an abort that is not the person\'s stop keeps it open', async () => {
    const db = openDb(tempDbPath());
    const { broker } = withQueue(db);
    const stoppedHandle = new SurvivingHandle('toolu_s');
    await broker.sinkForTurn(SESSION, 'p-stop').raise(stoppedHandle);
    // An accepted stop: the prompt's row failed as stopped by the user.
    db.prepare(`INSERT INTO queued_prompts (id, session_id, prompt, status, created_at, error_message) VALUES ('p-stop', ?, 'x', 'failed', '', 'Stopped by the user')`).run(SESSION);
    stoppedHandle.close({ reason: 'aborted' });
    await broker.finishTurn(SESSION, 'p-stop');
    expect(rowOf(db, 'toolu_s').state).toBe('cancelled');

    const shutdownHandle = new SurvivingHandle('toolu_h');
    await broker.sinkForTurn(SESSION, 'p-shut').raise(shutdownHandle);
    shutdownHandle.close({ reason: 'aborted' });
    await broker.finishTurn(SESSION, 'p-shut');
    expect(rowOf(db, 'toolu_h').state).toBe('open');

    const withdrawn = new SurvivingHandle('toolu_w');
    await broker.sinkForTurn(SESSION, 'p-w').raise(withdrawn);
    withdrawn.close({ reason: 'providerResolved' });
    expect(rowOf(db, 'toolu_w').state).toBe('cancelled');
  });

  it('recovery keeps an open question open, still reports a delivering one unknown, and never queues either', async () => {
    const file = tempDbPath();
    const db = openDb(file);
    const { broker } = withQueue(db);
    await broker.sinkForTurn(SESSION, PROMPT).raise(new SurvivingHandle('toolu_open'));
    const crossing = new SurvivingHandle('toolu_crossing');
    crossing.script = () => new Promise(() => {});
    await broker.sinkForTurn(SESSION, PROMPT).raise(crossing);
    void broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_crossing', answerId: 'a1', answer: answerA });
    await Promise.resolve();
    expect(rowOf(db, 'toolu_crossing').state).toBe('delivering');

    const next = withQueue(openDb(file));
    expect(next.broker.recoverOnStartup()).toEqual({ interrupted: 0, unknown: 1, cancelled: 0 });
    expect(rowOf(db, 'toolu_open').state).toBe('open');
    expect(rowOf(db, 'toolu_crossing')).toMatchObject({ state: 'unknown', answer_id: 'a1', answer_prompt_id: null });
    expect(await next.broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_crossing', answerId: 'a2', answer: answerB })).toMatchObject({ code: 'decisionClosed', state: 'unknown' });
    expect(await next.broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_open', answerId: 'a3', answer: answerB })).toMatchObject({ ok: true, outcome: 'applied' });
    expect(db.prepare('SELECT id FROM queued_prompts').all()).toEqual([{ id: 'decision:toolu_open' }]);
  });

  it('a secret question closes with its turn even when its provider says it survives', async () => {
    const db = openDb(tempDbPath());
    const { broker } = withQueue(db);
    const handle = new SurvivingHandle('toolu_secret', 'askUserQuestion', { questions: [{ question: 'Token?', secret: true }] });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    handle.close({ reason: 'turnEnded' });
    expect(rowOf(db, 'toolu_secret')).toMatchObject({ state: 'cancelled', survives_turn: 0 });
  });

  it('adds the new columns to a table created before they existed; old rows close with their turn', () => {
    const file = tempDbPath();
    const db = openDb(file);
    db.exec(`CREATE TABLE host_decisions (
      decision_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, provider TEXT NOT NULL,
      provider_request_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, request_json TEXT NOT NULL,
      request_msg_id INTEGER, state TEXT NOT NULL, answer_id TEXT, answer_kind TEXT, answer_redacted_json TEXT,
      close_reason TEXT, opened_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER)`);
    db.prepare(`INSERT INTO host_decisions (decision_id, session_id, prompt_id, provider, provider_request_id, kind, title, request_json, state, opened_at, updated_at)
      VALUES ('old', ?, 'p', 'claude-code', 'old', 'askUserQuestion', 't', '{}', 'open', 1, 1)`).run(SESSION);
    const { broker } = withQueue(db);
    expect(broker.recoverOnStartup()).toEqual({ interrupted: 1, unknown: 0, cancelled: 0 });
    expect(rowOf(db, 'old')).toMatchObject({ state: 'interrupted', survives_turn: 0, answer_prompt_id: null });
  });
});

describe('DecisionBroker: a new prompt skips questions from earlier turns', () => {
  it('an answer prompt skips nothing; a client prompt closes the open ones, but not a live one or one being answered', async () => {
    const db = openDb(tempDbPath());
    const insert = db.prepare(`INSERT OR IGNORE INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`);
    const broker = new DecisionBroker({
      store: new DecisionStore(db),
      log: () => {},
      answerPrompts: { enqueue: (p) => insert.run(p.id, p.sessionId, p.text).changes === 1, queued: () => {} },
    });
    for (const [id, prompt] of [['q1', 'p1'], ['q2', 'p2']] as const) {
      const h = new SurvivingHandle(id);
      await broker.sinkForTurn(SESSION, prompt).raise(h);
      h.close({ reason: 'turnEnded' });
      await broker.finishTurn(SESSION, prompt);
    }
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'q1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: true });
    // The answer prompt for q1 starting: q2 stays open.
    expect(broker.supersedeOpenQuestions(SESSION, 'decision:q1')).toEqual([]);
    expect(rowOf(db, 'q2').state).toBe('open');
    // One whose answer is being delivered, from an earlier turn.
    const crossing = new SurvivingHandle('q4');
    crossing.script = () => new Promise(() => {});
    await broker.sinkForTurn(SESSION, 'p4').raise(crossing);
    void broker.answerDecision({ sessionId: SESSION, decisionId: 'q4', answerId: 'a4', answer: answerA });
    await Promise.resolve();
    expect(rowOf(db, 'q4').state).toBe('delivering');
    // A live question of the running turn is untouched.
    const live = new SurvivingHandle('q3');
    await broker.sinkForTurn(SESSION, 'p3').raise(live);
    expect(broker.supersedeOpenQuestions(SESSION, 'p3')).toEqual(['q2']);
    expect(rowOf(db, 'q2')).toMatchObject({ state: 'cancelled', close_reason: 'The person sent a new message instead of answering' });
    expect(rowOf(db, 'q3').state).toBe('open');
    expect(rowOf(db, 'q4')).toMatchObject({ state: 'delivering', answer_id: 'a4' });
    // A client prompt id that merely looks like an answer prompt is a human turn.
    live.close({ reason: 'turnEnded' });
    await broker.finishTurn(SESSION, 'p3');
    expect(broker.supersedeOpenQuestions(SESSION, 'decision:not-a-decision')).toEqual(['q3']);
  });
});

describe('DecisionBroker: a stopped turn, read from its stored prompt row', () => {
  it('a stopped turn whose close write fails leaves nothing answerable, in this boot or after recovery', async () => {
    const file = tempDbPath();
    const db = openDb(file);
    const insert = db.prepare(`INSERT OR IGNORE INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`);
    const real = new DecisionStore(db);
    let failClose = true;
    const store: DecisionStorePort = Object.create(real);
    store.commitTerminal = (t) => { if (failClose && t.to === 'cancelled') throw new Error('disk full'); return real.commitTerminal(t); };
    const broker = new DecisionBroker({ store, log: () => {}, answerPrompts: { enqueue: (p) => insert.run(p.id, p.sessionId, p.text).changes === 1, queued: () => {} } });
    // The asking prompt, failed by an accepted Stop before the runner was reached.
    db.prepare(`INSERT INTO queued_prompts (id, session_id, prompt, status, created_at, claimed_at, completed_at, error_message) VALUES (?, ?, 'ask', 'failed', '', '2026-12-21T00:00:00.000Z', '2026-12-21T00:00:01.000Z', 'Stopped by the user')`).run(PROMPT, SESSION);
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    handle.close({ reason: 'aborted' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db).state).toBe('open');
    failClose = false;
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'late', answer: answerA }))
      .toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled' });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM queued_prompts WHERE id LIKE 'decision:%'`).get()).toEqual({ n: 0 });

    // The same row left open, read by a fresh broker at startup.
    db.prepare(`UPDATE host_decisions SET state = 'open', close_reason = NULL, closed_at = NULL WHERE decision_id = 'toolu_1'`).run();
    const next = new DecisionBroker({ store: new DecisionStore(openDb(file)), log: () => {}, answerPrompts: { enqueue: () => true, queued: () => {} } });
    expect(next.recoverOnStartup()).toMatchObject({ cancelled: 1, interrupted: 0, unknown: 0 });
    expect(rowOf(db)).toMatchObject({ state: 'cancelled', close_reason: 'The turn was stopped' });
  });
});

describe('DecisionBroker: answers run in the order they were accepted', () => {
  it('two answers at the same instant, and with the clock going backwards, keep acceptance order', async () => {
    const db = openDb(tempDbPath());
    const insert = db.prepare(`INSERT OR IGNORE INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`);
    const times = [5000, 5000, 5000, 5000, 5000, 5000, 4000, 3000, 2000, 1000];
    let i = 0;
    const broker = new DecisionBroker({
      store: new DecisionStore(db),
      now: () => times[Math.min(i++, times.length - 1)],
      log: () => {},
      answerPrompts: { enqueue: (p) => insert.run(p.id, p.sessionId, p.text).changes === 1, queued: () => {} },
    });
    for (const id of ['q1', 'q2', 'q3']) {
      const h = new SurvivingHandle(id);
      await broker.sinkForTurn(SESSION, PROMPT).raise(h);
      h.close({ reason: 'turnEnded' });
    }
    // Asked q1, q2, q3; answered q2, q3, q1, later answers stamped earlier.
    for (const id of ['q2', 'q3', 'q1']) {
      expect(await broker.answerDecision({ sessionId: SESSION, decisionId: id, answerId: `a-${id}`, answer: answerA })).toMatchObject({ ok: true });
    }
    expect(broker.pendingAnswerPromptIds(SESSION)).toEqual(['decision:q2', 'decision:q3', 'decision:q1']);
  });
});

describe('DecisionBroker: Stop against answer at the seams the host pipe cannot force', () => {
  function setup() {
    const db = openDb(tempDbPath());
    const insert = db.prepare(`INSERT OR IGNORE INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`);
    const broker = new DecisionBroker({ store: new DecisionStore(db), log: () => {}, answerPrompts: { enqueue: (p) => insert.run(p.id, p.sessionId, p.text).changes === 1, queued: () => {} } });
    const stopPrompt = (promptId: string) => db.prepare(`INSERT OR REPLACE INTO queued_prompts (id, session_id, prompt, status, created_at, error_message) VALUES (?, ?, 'x', 'failed', '', 'Stopped by the user')`).run(promptId, SESSION);
    const answerRows = () => (db.prepare(`SELECT COUNT(*) AS n FROM queued_prompts WHERE id LIKE 'decision:%'`).get() as { n: number }).n;
    return { db, broker, stopPrompt, answerRows };
  }

  it('1: a closure latched without its event, after a Stop: the answer is refused and nothing is queued', async () => {
    const { db, broker, stopPrompt, answerRows } = setup();
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    stopPrompt(PROMPT);
    handle.closed = { reason: 'turnEnded' }; // latched, no onClosed
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled' });
    expect(handle.delivered).toEqual([]);
    expect(answerRows()).toBe(0);
    expect(rowOf(db).state).toBe('cancelled');
  });

  it('2 (E9): nothing runs between the claim and the hand-over; a Stop a subscriber writes on the delivering change lands after the provider has the answer', async () => {
    const { db, broker, stopPrompt, answerRows } = setup();
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    let deliveredWhenPublished = -1;
    const off = broker.subscribe((c) => {
      if (c.state !== 'delivering') return;
      off();
      deliveredWhenPublished = handle.delivered.length;
      stopPrompt(PROMPT); // the durable stop row only; the provider has not closed
    });
    const reply = await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA });
    expect(deliveredWhenPublished).toBe(1);
    // The provider took it before the stop existed: that is what is recorded.
    expect(reply).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    expect(handle.delivered).toHaveLength(1);
    expect(answerRows()).toBe(0);
    expect(rowOf(db).state).toBe('answered');
  });

  it('3: a stopped turn whose close writes fail: the answer is refused for retry, nothing handed over or queued; once writes work it is closed', async () => {
    const { db, broker, stopPrompt, answerRows } = setup();
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    stopPrompt(PROMPT);
    db.exec(`CREATE TRIGGER fail_cancel BEFORE UPDATE OF state ON host_decisions WHEN NEW.state = 'cancelled' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    handle.close({ reason: 'aborted' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db).state).toBe('open');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' });
    expect(handle.delivered).toEqual([]);
    expect(answerRows()).toBe(0);
    db.exec('DROP TRIGGER fail_cancel');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled', reason: 'The turn was stopped' });
    expect(answerRows()).toBe(0);
  });

  it('4: an answer that starts while turn end waits on another delivery is not handed to the ended turn, and is not dropped', async () => {
    const { db, broker, answerRows } = setup();
    const q1 = new SurvivingHandle('q1');
    const q2 = new SurvivingHandle('q2');
    let release!: (o: DeliveryOutcome) => void;
    q1.script = () => new Promise((r) => { release = r; });
    await broker.sinkForTurn(SESSION, PROMPT).raise(q1);
    await broker.sinkForTurn(SESSION, PROMPT).raise(q2);
    const first = broker.answerDecision({ sessionId: SESSION, decisionId: 'q1', answerId: 'a1', answer: answerA });
    await Promise.resolve();
    const ending = broker.finishTurn(SESSION, PROMPT);
    await Promise.resolve();
    const second = await broker.answerDecision({ sessionId: SESSION, decisionId: 'q2', answerId: 'a2', answer: answerA });
    // The turn has ended: its provider is not handed the answer; it becomes the next prompt.
    expect(q2.delivered).toEqual([]);
    expect(second).toMatchObject({ ok: true, outcome: 'applied' });
    expect(rowOf(db, 'q2')).toMatchObject({ state: 'answered', answer_prompt_id: 'decision:q2' });
    release({ outcome: 'accepted' });
    expect(await first).toMatchObject({ ok: true, outcome: 'applied' });
    await ending;
    expect(rowOf(db, 'q1').state).toBe('answered');
    expect(answerRows()).toBe(1);
  });

  it('5: a question raised after the Stop was accepted closes at once and takes no answer', async () => {
    const { db, broker, stopPrompt, answerRows } = setup();
    stopPrompt(PROMPT);
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    expect(rowOf(db)).toMatchObject({ state: 'cancelled', close_reason: 'The turn was stopped' });
    expect(broker.listOpen(SESSION)).toEqual([]);
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled' });
    expect(handle.delivered).toEqual([]);
    expect(answerRows()).toBe(0);
  });

  it('6: a new prompt skips every earlier open question even when closing one of them fails', async () => {
    const { db, broker } = setup();
    for (const id of ['q1', 'q2']) await broker.sinkForTurn(SESSION, PROMPT).raise(new SurvivingHandle(id));
    await broker.finishTurn(SESSION, PROMPT);
    db.exec(`CREATE TRIGGER fail_q1 BEFORE UPDATE OF state ON host_decisions WHEN OLD.decision_id = 'q1' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(broker.supersedeOpenQuestions(SESSION, 'prompt-2')).toEqual(['q2']);
    expect(rowOf(db, 'q1').state).toBe('open');
    expect(rowOf(db, 'q2').state).toBe('cancelled');
  });

  it('9 (found in round 4, seed 518): a Stop that lands while an answer given inside the raise is in flight does not drop that delivery', async () => {
    const { db, broker, stopPrompt } = setup();
    const handle = new SurvivingHandle();
    let release!: (o: DeliveryOutcome) => void;
    handle.script = () => new Promise((r) => { release = r; });
    let answered: Promise<unknown> | null = null;
    const off = broker.subscribe((c) => {
      if (c.state === 'open' && !answered) answered = broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA });
      if (c.state === 'delivering') { off(); stopPrompt(PROMPT); }
    });
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    expect(handle.delivered).toHaveLength(1);
    expect(rowOf(db).state).toBe('delivering');
    // Turn end waits for the delivery that is still on its way.
    let ended = false;
    const ending = broker.finishTurn(SESSION, PROMPT).then(() => { ended = true; });
    await new Promise((r) => setImmediate(r));
    expect(ended).toBe(false);
    release({ outcome: 'accepted' });
    await ending;
    expect(await answered).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    expect(rowOf(db).state).toBe('answered');
  });

  it('7 (E10): a withdrawal whose write failed is not forgotten at turn end; a later answer is refused, not queued', async () => {
    const { db, broker, answerRows } = setup();
    const handle = new SurvivingHandle();
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    db.exec(`CREATE TRIGGER fail_cancel BEFORE UPDATE OF state ON host_decisions WHEN NEW.state = 'cancelled' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    handle.close({ reason: 'providerResolved' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db).state).toBe('open');
    db.exec('DROP TRIGGER fail_cancel');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled' });
    expect(handle.delivered).toEqual([]);
    expect(answerRows()).toBe(0);
  });

  it('8 (E11): a held reopen that lands after its turn ended leaves an ordinary orphan, which a new prompt skips', async () => {
    const db = openDb(tempDbPath());
    const insert = db.prepare(`INSERT OR IGNORE INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`);
    const { store, faults } = faulting(new DecisionStore(db));
    const broker = new DecisionBroker({ store, log: () => {}, answerPrompts: { enqueue: (p) => insert.run(p.id, p.sessionId, p.text).changes === 1, queued: () => {} } });
    const answerRows = () => (db.prepare(`SELECT COUNT(*) AS n FROM queued_prompts WHERE id LIKE 'decision:%'`).get() as { n: number }).n;
    const handle = new SurvivingHandle();
    // A refused steer: the turn is gone and the provider says so.
    handle.script = () => { handle.close({ reason: 'turnEnded' }); return { outcome: 'notDelivered', reason: 'closed' }; };
    await broker.sinkForTurn(SESSION, PROMPT).raise(handle);
    faults.add('answerAsPrompt');
    faults.add('revertToOpen');
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: false, code: 'answerRejected', detail: 'hostStorageFailed' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf(db).state).toBe('delivering');
    faults.clear();
    broker.listOpen(SESSION); // the held reopen lands
    expect(rowOf(db).state).toBe('open');
    expect(broker.supersedeOpenQuestions(SESSION, 'prompt-2')).toEqual(['toolu_1']);
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_1', answerId: 'a1', answer: answerA })).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled' });
    expect(answerRows()).toBe(0);
    expect(handle.delivered).toHaveLength(1);
  });
});

/**
 * A seeded, deterministic explorer of the broker's interleavings, over a real
 * SQLite file with two sessions. Every provider delivery is held until a step
 * settles it. A step is one of: a turn raises a question (surviving, plan
 * approval, secret under either spelling, or one reusing an existing id); an
 * answer (a new id, the same id again with the same or a different payload, a
 * second client's id, a decline, or one addressed to the other session); the
 * provider closes a handle with any closure reason; a held delivery settles
 * (accepted, indeterminate, refused-closed, refused-invalid); an accepted Stop
 * writes a prompt's stopped row; `finishTurn`; a client prompt starts
 * (`supersedeOpenQuestions`); an answer prompt starts; a touch (`listOpen`,
 * `getOperationStatus`, `getDecision`); a storage fault on one store method
 * (each write and the stopped-row read) for a few steps; the host dying and
 * a new broker recovering over the same file. Half the seeds add a
 * subscriber that calls back into the broker from inside a change. The
 * invariants are checked at every effect, at every reply and after every
 * step; then the run is driven to rest with faults off and checked again.
 *
 * For a longer local run: DECISION_BROKER_EXPLORE_SEEDS, _STEPS and _FIRST. To
 * debug: DECISION_BROKER_EXPLORE_ALL=1 lists every violation, _TRACE=<seed>
 * (or `all`) prints that seed's whole trace.
 */

const SESSION2 = 'session-2';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface XViolation { kind: string; step: number; detail: string }
type XQuestionKind = 'surviving' | 'plan' | 'secret' | 'isSecret';
type XOutcome = 'accepted' | 'indeterminate' | 'closed' | 'invalid';
const X_FAULTABLE = ['insertOpen', 'claimForDelivery', 'revertToOpen', 'answerAsPrompt', 'commitTerminal', 'promptStoppedByUser', 'get', 'listOpenForSession', 'listOpenForTurn'] as const;
type XFaultable = (typeof X_FAULTABLE)[number];
const X_CLOSURES: ProviderClosure['reason'][] = ['turnEnded', 'processExited', 'aborted', 'providerResolved', 'expired'];
const X_TERMINAL = new Set(['answered', 'declined', 'cancelled', 'interrupted', 'unknown', 'expired', 'unsupported']);
const isWithdrawal = (c: ProviderClosure | null) => c?.reason === 'providerResolved' || c?.reason === 'expired';

/** A pinned opening the random run cannot skip, then random steps. */
type XPinned = (x: XRunApi) => Promise<void>;
interface XRunApi {
  raise(kind: XQuestionKind, sync?: XOutcome): Promise<string>;
  answer(decisionId: string, answerId: string): Promise<void>;
  settle(decisionId: string, outcome: XOutcome): Promise<void>;
  close(decisionId: string, reason: ProviderClosure['reason']): Promise<void>;
  stop(): Promise<void>;
  finish(): Promise<void>;
  human(): Promise<void>;
  touch(): Promise<void>;
  crash(): Promise<void>;
  fault(method: XFaultable, on: boolean): Promise<void>;
  subscribe(mode: 'stop-on-delivering' | 'answer-on-open-stop-on-delivering' | 'none'): void;
  /** The last reply to this decision and answer id, and the queue rows the decision has. */
  replyOf(decisionId: string, answerId: string): any;
  queueRows(decisionId: string): number;
}

interface XDelivery { decisionId: string; outcome: XOutcome | 'pending'; gen: number; resolve?: (o: DeliveryOutcome) => void }
interface XHeld { transition: { from: string; to: string; closeReason: string | null; decisionId: string }; answerId: string | null }
interface XLive { pendingPersist: XHeld | null; pendingRevertAnswerId: string | null; promptId: string; inFlight: unknown; turnOver?: boolean }

class XHandle implements LiveDecisionHandle {
  readonly provider = 'claude-code';
  readonly generation = 'gen-x';
  closed: ProviderClosure | null = null;
  /** The closure, if the broker was listening when it happened. */
  observed: ProviderClosure | null = null;
  private listeners = new Set<(c: ProviderClosure) => void>();
  constructor(
    readonly sessionId: string,
    readonly providerRequestId: string,
    readonly kind: string,
    readonly title: string,
    readonly request: unknown,
    readonly survivesTurn: boolean,
    private readonly onDeliver: (handle: XHandle, answer: ProviderAnswer) => DeliveryOutcome | Promise<DeliveryOutcome>,
  ) {}
  deliver(answer: ProviderAnswer) { return this.onDeliver(this, answer); }
  onClosed(cb: (c: ProviderClosure) => void) {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
  close(closure: ProviderClosure) {
    if (this.closed) return;
    this.closed = closure;
    if (this.listeners.size > 0) this.observed = closure;
    for (const cb of [...this.listeners]) cb(closure);
    this.listeners.clear();
  }
}

async function exploreBroker(seed: number, steps: number, pinned?: XPinned): Promise<{ violations: XViolation[]; trace: string[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'decision-explore-'));
  const file = path.join(dir, 'host.db');
  const dbsOpen: SqliteDatabase[] = [];
  try {
    return await exploreBrokerRun(seed, steps, pinned, file, dbsOpen);
  } finally {
    for (const db of dbsOpen) { try { db.close(); } catch { /* closed */ } }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function exploreBrokerRun(seed: number, steps: number, pinned: XPinned | undefined, file: string, dbsOpen: SqliteDatabase[]): Promise<{ violations: XViolation[]; trace: string[] }> {
  const rng = mulberry32(seed);
  const chance = (p: number) => rng() < p;
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
  const trace: string[] = [];
  const violations: XViolation[] = [];
  const seen = new Set<string>();
  let step = 0;
  const note = (line: string) => { trace.push(`${step}: ${line}`); };
  const violate = (kind: string, detail: string) => {
    if (seen.has(`${kind}|${detail}`)) return;
    seen.add(`${kind}|${detail}`);
    violations.push({ kind, step, detail });
    trace.push(`${step}: !! ${kind}: ${detail}`);
  };
  const drain = async () => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r)); };
  const injected = (error: unknown) => String((error as Error)?.message ?? error).startsWith('injected ');

  // --- the world -----------------------------------------------------------
  const SESSIONS = [SESSION, SESSION2] as const;
  const open = () => {
    const { db } = openDatabase(file);
    dbsOpen.push(db);
    for (const s of SESSIONS) db.prepare(`INSERT OR IGNORE INTO ai_sessions (id, provider) VALUES (?, 'claude-code')`).run(s);
    return db;
  };
  let db = open();
  const faults = new Set<XFaultable>();
  let gen = 0;
  let broker!: DecisionBroker;
  const decisions = new Map<string, { sessionId: string; promptId: string; kind: XQuestionKind; handle: XHandle; gen: number; lastAnswerId: string | null }>();
  const deliveries: XDelivery[] = [];
  const turns = new Map<string, { sessionId: string; gen: number; state: 'active' | 'finishing' | 'ended'; human: boolean }>();
  const skipped = new Set<string>();
  /** Questions a client prompt left open because their entry held a close; they must close once it lands. */
  const heldAtSkip = new Set<string>();
  /** Found 6 (E12), the accepted limit: a withdrawal still held when the host died. */
  const lostAtDeath = new Set<string>();
  const replies = new Map<string, any>();
  const applied = new Set<string>();
  const pending = new Map<number, { label: string; gen: number }>();
  let pendingSeq = 0;
  let answerSeq = 0;
  let questionSeq = 0;
  let promptSeq = 0;
  let reentry = 0;
  let subscriberMode: 'none' | 'random' | 'stop-on-delivering' | 'answer-on-open-stop-on-delivering' = 'none';
  /** The `answerAsPrompt` call in progress, with its row as it was before. */
  let inAnswerAsPrompt: { t: { decisionId: string; from: string; to: string; answerId: string }; before: { state: string } | undefined } | null = null;

  const rowOfX = (id: string) => db.prepare('SELECT state, answer_id AS answerId, survives_turn AS survives, prompt_id AS promptId, session_id AS sessionId, close_reason AS closeReason, answer_prompt_id AS answerPromptId FROM host_decisions WHERE decision_id = ?').get(id) as { state: string; answerId: string | null; survives: number; promptId: string; sessionId: string; closeReason: string | null; answerPromptId: string | null } | undefined;
  const stoppedRow = (promptId: string) => Boolean(db.prepare(`SELECT 1 FROM queued_prompts WHERE id = ? AND status = 'failed' AND error_message = 'Stopped by the user'`).get(promptId));
  const queueRows = (id: string) => (db.prepare('SELECT COUNT(*) AS n FROM queued_prompts WHERE id = ?').get(`decision:${id}`) as { n: number }).n;
  const liveOf = (id: string) => (broker as any).live.get(id) as XLive | undefined;
  /** The entry holds a close from `open` that will close the row when it lands. */
  const holdsCloseFromOpen = (live: XLive | undefined) => Boolean(live?.pendingPersist && live.pendingPersist.transition.from === 'open' && X_TERMINAL.has(live.pendingPersist.transition.to) && live.pendingPersist.answerId === null);
  const activeTurn = (sessionId: string) => [...turns.entries()].find(([, t]) => t.sessionId === sessionId && t.gen === gen && t.state === 'active')?.[0] ?? null;
  const busy = (sessionId: string) => [...turns.values()].some((t) => t.sessionId === sessionId && t.gen === gen && t.state !== 'ended');

  /** Track a promise: it must settle once its gates are released (8), and never reject unless allowed. */
  const track = <T,>(label: string, promise: Promise<T>, allow: (error: unknown) => boolean, then?: (value: T) => void) => {
    const id = ++pendingSeq;
    pending.set(id, { label, gen });
    promise.then((value) => {
      pending.delete(id);
      then?.(value);
    }, (error) => {
      pending.delete(id);
      if (allow(error)) { note(`  ${label} threw ${String((error as Error)?.message ?? error)}`); return; }
      violate('threw', `${label}: ${String((error as Error)?.message ?? error)}`);
    });
  };

  // --- effects: checked at the instant they happen (invariants 1, 2, 4, 5) --
  const checkEffect = (what: 'deliver' | 'enqueue', decisionId: string) => {
    const d = decisions.get(decisionId);
    if (!d) { violate('unknownEffect', `${what} for ${decisionId}`); return; }
    if (stoppedRow(d.promptId)) violate('effectAfterStop', `${what} for ${decisionId} after ${d.promptId} was stopped`);
    if (skipped.has(decisionId)) violate('effectAfterSkip', `${what} for skipped ${decisionId}`);
    const row = rowOfX(decisionId);
    // The queue insert runs inside `answerAsPrompt`, after it moved this row
    // from the state it expected to this answer: that one write is allowed.
    const a = inAnswerAsPrompt;
    const ownWrite = what === 'enqueue' && a !== null && a.t.decisionId === decisionId && db.inTransaction
      && a.before?.state === a.t.from && row?.state === a.t.to && (row.state === 'answered' || row.state === 'declined') && row.answerId === a.t.answerId;
    if (what === 'enqueue' && !ownWrite) violate('enqueueOutsideAnswer', `enqueue for ${decisionId} not inside its own answer write (row ${row?.state}/${row?.answerId})`);
    if (row && X_TERMINAL.has(row.state) && !ownWrite) violate('effectOnClosed', `${what} for ${decisionId} in state ${row.state}`);
    if (what === 'deliver') {
      if (d.handle.closed) violate('effectOnClosed', `deliver for ${decisionId} after its handle closed ${d.handle.closed.reason}`);
      const turn = turns.get(d.promptId);
      if (turn && turn.state !== 'active') violate('effectOnClosed', `deliver for ${decisionId} after its turn ${turn.state}`);
      if (d.gen !== gen) violate('effectOnClosed', `deliver for ${decisionId} from a dead host`);
    } else {
      // Only found 6 is exempt: a withdrawal the broker observed, still held
      // (not written) when the host died, on a row that was open then.
      if (isWithdrawal(d.handle.observed) && !(d.gen !== gen && lostAtDeath.has(decisionId))) {
        violate('effectOnClosed', `enqueue for ${decisionId} after the provider withdrew it (${d.handle.observed!.reason})`);
      }
      if (d.kind !== 'surviving') violate('queuedNotSurviving', `enqueue for ${d.kind} ${decisionId}`);
    }
  };

  const makeBroker = () => {
    const inner = new DecisionStore(db);
    const store: DecisionStorePort = new Proxy(inner, {
      get(target, key, receiver) {
        const value = (target as any)[key];
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (faults.has(key as XFaultable)) throw new Error(`injected ${String(key)} failure`);
          if (key !== 'answerAsPrompt') return value.apply(receiver, args); // `receiver`: the store's own stopped-row read is faulted too
          const t = args[0] as { decisionId: string; from: string; to: string; answerId: string };
          const outer = inAnswerAsPrompt;
          inAnswerAsPrompt = { t, before: rowOfX(t.decisionId) };
          try { return value.apply(receiver, args); } finally { inAnswerAsPrompt = outer; }
        };
      },
    });
    const insert = db.prepare(`INSERT OR IGNORE INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`);
    const b = new DecisionBroker({
      store,
      log: () => {},
      answerPrompts: {
        enqueue: (p) => {
          const id = p.id.slice('decision:'.length);
          checkEffect('enqueue', id);
          if (decisions.get(id) && p.sessionId !== decisions.get(id)!.sessionId) violate('wrongSession', `enqueue for ${id} into ${p.sessionId}`);
          note(`  enqueue ${p.id}`);
          return insert.run(p.id, p.sessionId, p.text).changes === 1;
        },
        queued: () => {},
      },
    });
    b.subscribe((change) => onChange(b, change));
    return b;
  };

  const onChange = (b: DecisionBroker, change: { sessionId: string; decisionId: string; state: string }) => {
    if (b !== broker || subscriberMode === 'none' || reentry > 1) return;
    reentry += 1;
    try {
      if (subscriberMode === 'answer-on-open-stop-on-delivering' && change.state === 'open' && decisions.has(change.decisionId) && !decisions.get(change.decisionId)!.lastAnswerId) {
        note(`  subscriber answers ${change.decisionId} on its open change`);
        answer(change.decisionId, `s${++answerSeq}`);
        return;
      }
      if (subscriberMode === 'stop-on-delivering' || subscriberMode === 'answer-on-open-stop-on-delivering') {
        if (change.state === 'delivering') {
          const d = decisions.get(change.decisionId);
          if (d) { note(`  subscriber writes the stop row of ${d.promptId} on ${change.decisionId} delivering`); writeStop(d.promptId); }
        }
        return;
      }
      if (!chance(0.3)) return;
      const r = rng();
      if (r < 0.4) {
        const target = pick([...decisions.keys()]);
        if (target) { note(`  subscriber answers ${target} on ${change.decisionId} ${change.state}`); answer(target, `s${++answerSeq}`); }
      } else if (r < 0.7) {
        note(`  subscriber lists on ${change.decisionId} ${change.state}`);
        try { b.listOpen(change.sessionId); } catch (error) { if (!injected(error)) violate('threw', `listOpen: ${String(error)}`); }
      } else {
        const d = decisions.get(change.decisionId);
        if (d) { note(`  subscriber writes the stop row of ${d.promptId} on ${change.decisionId} ${change.state}`); writeStop(d.promptId); }
      }
    } finally {
      reentry -= 1;
    }
  };

  const writeStop = (promptId: string) => {
    const sessionId = turns.get(promptId)?.sessionId ?? SESSION;
    db.prepare(`INSERT OR REPLACE INTO queued_prompts (id, session_id, prompt, status, created_at, error_message) VALUES (?, ?, 'x', 'failed', '', 'Stopped by the user')`).run(promptId, sessionId);
  };

  // --- replies: checked when they settle (invariant 7) ----------------------
  const checkReply = (decisionId: string, answerId: string, addressed: string, reply: any) => {
    const d = decisions.get(decisionId)!;
    const row = rowOfX(decisionId);
    const live = liveOf(decisionId);
    const held = live?.pendingPersist ?? null;
    const desc = `${decisionId}/${answerId}@${addressed} -> ${reply.ok ? `${reply.outcome} ${reply.state}` : `${reply.code}${reply.state ? ` ${reply.state}` : ''}${reply.detail ? ` ${reply.detail}` : ''}`}`;
    note(`  reply ${desc} (row ${row?.state ?? 'none'})`);
    replies.set(`${decisionId}/${answerId}`, reply);
    if (addressed !== d.sessionId) {
      // Not found, or the row could not be read at all: either way nothing was taken.
      const untaken = !reply.ok && (reply.code === 'decisionNotFound' || (reply.code === 'answerRejected' && reply.detail === 'hostStorageFailed'));
      if (!untaken) violate('wrongSession', `${desc}: an answer addressed to another session was taken`);
      return;
    }
    const recorded = (state: string) => row?.state === state && row.answerId === answerId;
    if (reply.ok && reply.outcome === 'applied') {
      if (!recorded(reply.state)) violate('replyInconsistent', `${desc} but the row is ${row?.state}/${row?.answerId}`);
      else applied.add(decisionId);
    }
    if (reply.ok && reply.outcome === 'appliedUnknown' && !recorded('unknown')) violate('replyInconsistent', `${desc} but the row is ${row?.state}/${row?.answerId}`);
    if (reply.ok && reply.outcome === 'appliedUnconfirmed') {
      const heldThis = held && held.answerId === answerId && held.transition.to === reply.state;
      if (!heldThis && !recorded(reply.state)) violate('replyInconsistent', `${desc} but nothing holds or records ${reply.state} for this answer (row ${row?.state}/${row?.answerId})`);
      if (reply.state === 'answered' || reply.state === 'declined') applied.add(decisionId);
    }
    if (!reply.ok && reply.code === 'decisionClosed') {
      const rowMatches = row && X_TERMINAL.has(row.state) && row.state === reply.state && row.closeReason === reply.reason;
      const heldMatches = held && held.transition.to === reply.state && held.transition.closeReason === reply.reason;
      if (!rowMatches && !heldMatches) violate('replyInconsistent', `${desc} (${reply.reason}) but the row is ${row?.state} (${row?.closeReason}) and the held close is ${held ? `${held.transition.to} (${held.transition.closeReason})` : 'none'}`);
    }
  };

  // --- actions --------------------------------------------------------------
  const answerValue = (kind: XQuestionKind, alt: boolean): ProviderAnswer => kind === 'plan'
    ? { type: 'answer', value: { approved: !alt } }
    : { type: 'answer', value: { answers: { [kind === 'surviving' ? 'Which?' : 'Token?']: alt ? 'B' : 'A' } } };

  function answer(decisionId: string, answerId: string, opts: { session?: string; decline?: boolean; alt?: boolean } = {}) {
    const d = decisions.get(decisionId)!;
    const addressed = opts.session ?? d.sessionId;
    if (addressed === d.sessionId) d.lastAnswerId = answerId;
    const value: ProviderAnswer = opts.decline ? { type: 'decline' } : answerValue(d.kind, Boolean(opts.alt));
    track(`answer ${decisionId}/${answerId}`, broker.answerDecision({ sessionId: addressed, decisionId, answerId, answer: value }), () => false, (reply) => checkReply(decisionId, answerId, addressed, reply));
  }

  const raise = (kind: XQuestionKind, sync?: XOutcome, reuse = false): string | null => {
    const sessions = SESSIONS.filter((s) => activeTurn(s));
    if (sessions.length === 0) return null;
    const sessionId = pick(sessions);
    const promptId = activeTurn(sessionId)!;
    if (reuse) {
      // A provider repeating an id the host already has: refused, and the existing question is untouched.
      const existing = pick([...decisions.keys()].filter((q) => rowOfX(q)));
      if (!existing) return null;
      const before = JSON.stringify(rowOfX(existing));
      const handle = new XHandle(sessionId, existing, 'askUserQuestion', 'dup', { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] }, true, () => { violate('effectOnClosed', `deliver to a duplicate handle for ${existing}`); return { outcome: 'accepted' }; });
      note(`raise a second handle under ${existing} in ${promptId}`);
      track(`raise duplicate ${existing}`, broker.sinkForTurn(sessionId, promptId).raise(handle as any), () => true, () => violate('duplicateAccepted', `a second handle under ${existing} was accepted`));
      const after = JSON.stringify(rowOfX(existing));
      if (after !== before) violate('duplicateChanged', `${existing}: ${before} became ${after}`);
      return existing;
    }
    const id = `q${++questionSeq}`;
    const question = kind === 'surviving' ? 'Which?' : 'Token?';
    const request = kind === 'plan'
      ? { plan: '# P', planFilePath: '/p.md' }
      : { questions: [{ question, options: [{ label: 'A' }, { label: 'B' }], ...(kind === 'secret' ? { secret: true } : kind === 'isSecret' ? { isSecret: true } : {}) }] };
    const myGen = gen;
    const handle = new XHandle(sessionId, id, kind === 'plan' ? 'exitPlanMode' : 'askUserQuestion', kind, request, kind !== 'plan', (h) => {
      checkEffect('deliver', id);
      const delivery: XDelivery = { decisionId: id, outcome: 'pending', gen: myGen };
      deliveries.push(delivery);
      if (sync) {
        note(`  deliver ${id} (sync ${sync})`);
        return settleOutcome(h, delivery, sync);
      }
      note(`  deliver ${id} (held)`);
      return new Promise<DeliveryOutcome>((resolve) => { delivery.resolve = resolve; });
    });
    decisions.set(id, { sessionId, promptId, kind, handle, gen, lastAnswerId: null });
    note(`raise ${id} ${kind}${sync ? ` sync ${sync}` : ''} in ${sessionId}/${promptId}`);
    track(`raise ${id}`, broker.sinkForTurn(sessionId, promptId).raise(handle as any), injected);
    return id;
  };

  const settleOutcome = (h: XHandle, delivery: XDelivery, outcome: XOutcome): DeliveryOutcome => {
    delivery.outcome = outcome;
    if (outcome === 'accepted') return { outcome: 'accepted' };
    if (outcome === 'indeterminate') return { outcome: 'indeterminate', reason: 'lost' };
    if (outcome === 'closed') { h.close({ reason: 'turnEnded' }); return { outcome: 'notDelivered', reason: 'closed' }; }
    return { outcome: 'notDelivered', reason: 'invalid', detail: 'refused' };
  };

  const settle = (delivery: XDelivery, outcome: XOutcome) => {
    const d = decisions.get(delivery.decisionId)!;
    note(`settle ${delivery.decisionId} ${outcome}`);
    const resolve = delivery.resolve!;
    delivery.resolve = undefined;
    resolve(settleOutcome(d.handle, delivery, outcome));
  };

  const finish = (promptId: string) => {
    const t = turns.get(promptId)!;
    t.state = 'finishing';
    note(`finishTurn ${t.sessionId}/${promptId}`);
    track(`finishTurn ${promptId}`, broker.finishTurn(t.sessionId, promptId), () => false, () => { t.state = 'ended'; note(`  finishTurn ${promptId} done`); });
  };

  const startPrompt = (sessionId: string, promptId: string, human: boolean) => {
    if (human) db.prepare(`INSERT INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, 'x', 'executing', '')`).run(promptId, sessionId);
    else db.prepare(`UPDATE queued_prompts SET status = 'executing' WHERE id = ?`).run(promptId);
    turns.set(promptId, { sessionId, gen, state: 'active', human });
    const relevantFaults = ['commitTerminal', 'listOpenForSession', 'get'].some((m) => faults.has(m as XFaultable));
    const result = broker.supersedeOpenQuestions(sessionId, promptId);
    note(`${human ? 'client' : 'answer'} prompt ${sessionId}/${promptId} starts; skipped [${result.join(',')}]`);
    if (!human && result.length > 0) violate('answerPromptSkipped', `${promptId} skipped ${result.join(',')}`);
    for (const id of result) {
      skipped.add(id);
      if (decisions.get(id)?.sessionId !== sessionId) violate('wrongSession', `${promptId} of ${sessionId} skipped ${id} of another session`);
    }
    if (human && !relevantFaults) {
      // Invariant 5, the other half: a question nobody can be waiting on any more is skipped,
      // unless its entry holds a close that will close it (checked again when that lands).
      for (const [id, d] of decisions) {
        if (d.sessionId !== sessionId) continue;
        const row = rowOfX(id);
        const turn = turns.get(d.promptId);
        const turnOver = d.gen !== gen || turn?.state === 'ended';
        if (row?.state !== 'open' || !row.survives || d.promptId === promptId || !turnOver) continue;
        const live = liveOf(id);
        if (holdsCloseFromOpen(live)) { heldAtSkip.add(id); continue; }
        violate('notSkipped', `${id} of ended ${d.promptId} stayed open through client prompt ${promptId}${live ? ` (a live entry shields it: held ${live.pendingPersist ? live.pendingPersist.transition.to : 'nothing'}, reopen ${live.pendingRevertAnswerId ?? 'none'})` : ''}`);
      }
    }
  };

  const crash = () => {
    note(`host dies; a new broker recovers over the same file`);
    for (const [id, d] of decisions) {
      if (d.gen !== gen) continue;
      const live = liveOf(id);
      const row = rowOfX(id);
      const held = live?.pendingPersist;
      if (row?.state === 'open' && isWithdrawal(d.handle.observed) && held && held.answerId === null && held.transition.from === 'open' && (held.transition.to === 'cancelled' || held.transition.to === 'expired')) {
        lostAtDeath.add(id);
        note(`  ${id}: a withdrawal still held at death is lost (the accepted limit)`);
      }
    }
    for (const [, t] of turns) if (t.gen === gen) t.state = 'ended';
    db.prepare(`UPDATE queued_prompts SET status = 'failed', error_message = 'interrupted' WHERE status = 'executing'`).run();
    for (const [id, p] of pending) if (p.gen === gen) pending.delete(id); // the dead host's work never settles
    faults.clear();
    faultEnds.clear();
    heldAtSkip.clear(); // the held closes died with the host; recovery decides those rows
    try { db.close(); } catch { /* closed */ }
    db = open();
    gen += 1;
    broker = makeBroker();
    broker.recoverOnStartup();
  };

  const touch = () => {
    const r = rng();
    const sessionId = pick(SESSIONS);
    if (r < 0.4) {
      note(`touch listOpen ${sessionId}`);
      try {
        const listed = broker.listOpen(sessionId);
        for (const s of listed) if (decisions.get(s.decisionId)?.sessionId !== sessionId) violate('wrongSession', `listOpen ${sessionId} listed ${s.decisionId}`);
      } catch (error) { if (!injected(error)) violate('threw', `listOpen: ${String(error)}`); else note('  listOpen threw (injected)'); }
      return;
    }
    const id = pick([...decisions.keys()]);
    if (!id) return;
    const d = decisions.get(id)!;
    const asked = chance(0.8) ? d.sessionId : sessionId;
    if (r < 0.7) {
      note(`touch getOperationStatus ${id}@${asked}`);
      try {
        const status = broker.getOperationStatus({ sessionId: asked, decisionId: id, answerId: d.lastAnswerId ?? 'none' });
        if (asked !== d.sessionId && status.outcome !== 'notRecorded') violate('wrongSession', `getOperationStatus ${id}@${asked} said ${status.outcome}`);
      } catch (error) { if (!injected(error)) violate('threw', `getOperationStatus: ${String(error)}`); else note('  getOperationStatus threw (injected)'); }
      return;
    }
    note(`touch getDecision ${id}@${asked}`);
    try {
      const got = broker.getDecision(asked, id);
      const row = rowOfX(id);
      if (asked !== d.sessionId) { if (got.ok) violate('wrongSession', `getDecision ${id}@${asked} returned it`); }
      else if (row ? (!got.ok || got.decision.state !== row.state || got.decision.closeReason !== row.closeReason) : got.ok) violate('readInconsistent', `getDecision ${id}: ${JSON.stringify(got.ok ? { state: got.decision.state, reason: got.decision.closeReason } : got)} vs row ${row?.state} (${row?.closeReason})`);
    } catch (error) { if (!injected(error)) violate('threw', `getDecision: ${String(error)}`); else note('  getDecision threw (injected)'); }
  };

  // --- invariants after every step (3, 4, 5, 6) ----------------------------
  const checkState = () => {
    for (const [id, d] of decisions) {
      const possible = deliveries.filter((x) => x.decisionId === id && (x.outcome === 'accepted' || x.outcome === 'indeterminate' || x.outcome === 'pending')).length;
      const queued = queueRows(id);
      if (possible + queued > 1) violate('twoEffects', `${id}: ${possible} deliveries that may have applied, ${queued} queued`);
      if (d.kind !== 'surviving' && queued > 0) violate('queuedNotSurviving', `${id} (${d.kind}) has a queue row`);
      const row = rowOfX(id);
      const live = liveOf(id);
      // Invariant 6 at every step: a question that does not survive its turn
      // is closed once that turn has ended, unless its entry holds that close.
      const ended = d.gen === gen && turns.get(d.promptId)?.state === 'ended';
      if (ended && row?.state === 'open' && !row.survives && !holdsCloseFromOpen(live)) violate('deadQuestionOpen', `${id} (${d.kind}) is open after ${d.promptId} ended, and nothing holds its close`);
      if (skipped.has(id) && row && !X_TERMINAL.has(row.state)) violate('skippedAnswerable', `${id} is ${row.state} after it was skipped`);
      // Invariant 5 when the hold clears: the question it shielded is closed.
      if (heldAtSkip.has(id) && !holdsCloseFromOpen(live)) {
        heldAtSkip.delete(id);
        if (row && !X_TERMINAL.has(row.state)) violate('heldSkipNotClosed', `${id} was left open at a client prompt for a held close, and is ${row.state} once the hold cleared`);
      }
    }
  };

  // --- the run --------------------------------------------------------------
  // Each seed faults a few store methods, not all of them: a fault that is on
  // most of the time hides every path behind it.
  const faultEnds = new Map<XFaultable, number>();
  const outcomes = (['accepted', 'indeterminate', 'closed', 'invalid'] as const).filter(() => chance(0.6));
  if (outcomes.length === 0) outcomes.push('accepted');
  const faultPool = [...X_FAULTABLE].sort(() => rng() - 0.5).slice(0, 1 + Math.floor(rng() * 2));
  note(`faults this seed may inject: ${faultPool.join(', ')}`);
  broker = makeBroker();
  if (!pinned && chance(0.5)) subscriberMode = 'random';
  startPrompt(SESSION, `p${++promptSeq}`, true);
  if (!pinned) startPrompt(SESSION2, `p${++promptSeq}`, true);

  const api: XRunApi = {
    async raise(kind, sync) { step += 1; const id = raise(kind, sync)!; await drain(); checkState(); return id; },
    async answer(id, answerId) { step += 1; note(`answer ${id}/${answerId}`); answer(id, answerId); await drain(); checkState(); },
    async settle(id, outcome) { step += 1; const d = deliveries.find((x) => x.decisionId === id && x.resolve); if (d) settle(d, outcome); await drain(); checkState(); },
    async close(id, reason) { step += 1; note(`close ${id} ${reason}`); decisions.get(id)!.handle.close({ reason }); await drain(); checkState(); },
    async stop() { step += 1; const p = activeTurn(SESSION)!; note(`stop ${p}`); writeStop(p); await drain(); checkState(); },
    async finish() { step += 1; finish(activeTurn(SESSION)!); await drain(); checkState(); },
    async human() { step += 1; startPrompt(SESSION, `p${++promptSeq}`, true); await drain(); checkState(); },
    async touch() { step += 1; note('touch listOpen'); broker.listOpen(SESSION); await drain(); checkState(); },
    async crash() { step += 1; crash(); await drain(); checkState(); },
    async fault(method, on) { step += 1; note(`fault ${method} ${on ? 'on' : 'off'}`); if (on) faults.add(method); else faults.delete(method); await drain(); checkState(); },
    subscribe(mode) { subscriberMode = mode; },
    replyOf(id, answerId) { return replies.get(`${id}/${answerId}`); },
    queueRows(id) { return queueRows(id); },
  };
  if (pinned) {
    note('-- pinned opening --');
    await pinned(api);
    note('-- pinned opening done --');
    if (!busy(SESSION2)) startPrompt(SESSION2, `p${++promptSeq}`, true);
  }

  /** E14's bias: a turn-over entry that holds a reopen makes a client prompt more likely, to reach E11's shielded skip. */
  const heldPastTurnEnd = () => [...((broker as any).live as Map<string, XLive>).values()].some((e) => e.turnOver && (e.pendingRevertAnswerId || e.pendingPersist));
  const weights: Array<[number, () => void]> = [
    [12, () => { const kind = pick(['surviving', 'surviving', 'plan', 'secret', 'isSecret'] as const); raise(kind, chance(0.3) ? pick(['accepted', 'accepted', 'invalid', 'closed'] as const) : undefined, chance(0.05)) ?? note('raise: no active turn'); }],
    [14, () => {
      const answerable = [...decisions.keys()].filter((q) => decisions.get(q)!.gen === gen && ['open', 'delivering'].includes(rowOfX(q)?.state ?? ''));
      const id = answerable.length > 0 && chance(0.75) ? pick(answerable) : pick([...decisions.keys()]);
      if (!id) return;
      const d = decisions.get(id)!;
      const r = rng();
      const same = r < 0.3 && d.lastAnswerId;
      const answerId = same ? d.lastAnswerId! : r < 0.5 ? `c2-${++answerSeq}` : `a${++answerSeq}`;
      const opts = { session: chance(0.1) ? SESSIONS.find((s) => s !== d.sessionId) : undefined, decline: chance(0.15), alt: Boolean(same) && chance(0.5) };
      note(`answer ${id}/${answerId}${opts.session ? ` addressed to ${opts.session}` : ''}${opts.decline ? ' (decline)' : ''}${opts.alt ? ' (same id, other payload)' : ''}`);
      answer(id, answerId, opts);
    }],
    [8, () => {
      const openHandles = [...decisions.entries()].filter(([, d]) => d.gen === gen && !d.handle.closed);
      if (openHandles.length === 0) return;
      const [id, d] = pick(openHandles);
      // Withdrawals are the closures that must never be answered past; weight them up.
      const reason = chance(0.4) ? pick(['providerResolved', 'expired'] as const) : pick(X_CLOSURES);
      note(`close ${id} ${reason}`);
      d.handle.close({ reason });
    }],
    [12, () => {
      const held = deliveries.filter((x) => x.resolve && x.gen === gen);
      if (held.length === 0) return;
      settle(pick(held), pick(outcomes));
    }],
    [6, () => {
      const candidates = [...turns.entries()].filter(([, t]) => t.gen === gen && t.state !== 'ended').map(([p]) => p);
      const p = candidates.length > 0 && chance(0.8) ? pick(candidates) : pick([...turns.keys()]);
      note(`stop ${p}`);
      writeStop(p);
    }],
    [7, () => { const active = SESSIONS.map(activeTurn).filter((p): p is string => p !== null); if (active.length > 0) finish(pick(active)); }],
    [6, () => {
      const free = SESSIONS.filter((s) => !busy(s));
      if (free.length > 0) startPrompt(pick(free), `p${++promptSeq}`, true);
      // E14's bias toward E11: while a reopen is held past turn end, a client prompt is likelier.
      if (heldPastTurnEnd() && chance(0.5)) { const again = SESSIONS.filter((s) => !busy(s)); if (again.length > 0) startPrompt(pick(again), `p${++promptSeq}`, true); }
    }],
    [6, () => {
      const next = db.prepare(`SELECT id, session_id AS sessionId FROM queued_prompts WHERE status = 'pending' AND id LIKE 'decision:%' ORDER BY rowid`).all() as Array<{ id: string; sessionId: string }>;
      const runnable = next.find((n) => !busy(n.sessionId));
      if (runnable) startPrompt(runnable.sessionId, runnable.id, false);
    }],
    [6, touch],
    [10, () => {
      // Storage fails for a while, then recovers: a fault lasts 1 to 6 steps.
      const m = pick(faultPool);
      if (faults.has(m)) { note(`fault ${m} off`); faults.delete(m); faultEnds.delete(m); return; }
      const lasts = 1 + Math.floor(rng() * 6);
      note(`fault ${m} on for ${lasts} steps`);
      faults.add(m);
      faultEnds.set(m, step + lasts);
    }],
    [5, () => { if (faults.size > 0) { note('faults all off'); faults.clear(); faultEnds.clear(); } }],
    [2, crash],
  ];
  // Swarm: each seed leaves out some optional step kinds (closures, stops,
  // answer prompts, touches, faults, clears, host deaths), so long chains
  // through the ones it keeps are reached far more often.
  const optional = [2, 4, 7, 8, 9, 10, 11];
  const enabled = weights.map((_, i) => !optional.includes(i) || chance(0.6));
  note(`step kinds left out this seed: ${weights.map((_, i) => i).filter((i) => !enabled[i]).join(',') || 'none'}`);
  for (let i = 0; i < weights.length; i++) if (!enabled[i]) weights[i][0] = 0;
  const total = weights.reduce((n, [w]) => n + w, 0);
  for (let i = 0; i < steps; i++) {
    step += 1;
    for (const [m, end] of faultEnds) if (step >= end) { note(`fault ${m} off (recovered)`); faults.delete(m); faultEnds.delete(m); }
    // E14's bias toward E11: once storage is back and a reopen held past turn end may have landed, touch and start a client prompt.
    if (heldPastTurnEnd() && faults.size === 0 && chance(0.3)) {
      note('bias: a write held past turn end, storage working: touch, then a client prompt');
      for (const s of SESSIONS) { try { broker.listOpen(s); } catch (error) { if (!injected(error)) violate('threw', `listOpen: ${String(error)}`); } }
      const free = SESSIONS.filter((s) => !busy(s));
      if (free.length > 0) startPrompt(pick(free), `p${++promptSeq}`, true);
    } else {
      let r = rng() * total;
      const action = weights.find(([w]) => (r -= w) < 0)![1];
      try { action(); } catch (error) { violate('threw', `step: ${String(error)}`); }
    }
    await drain();
    checkState();
  }

  // --- rest (invariants 3, 5, 6 and 8) ----------------------------------------
  step += 1;
  note('-- rest: faults off, every held delivery settles, every turn finishes --');
  faults.clear();
  for (let round = 0; round < 6; round++) {
    for (const d of deliveries.filter((x) => x.resolve && x.gen === gen)) settle(d, pick(['accepted', 'indeterminate', 'closed', 'invalid'] as const));
    for (const s of SESSIONS) { try { broker.listOpen(s); } catch (error) { violate('threw', `listOpen: ${String(error)}`); } }
    for (const [id, d] of decisions) {
      try { broker.getOperationStatus({ sessionId: d.sessionId, decisionId: id, answerId: d.lastAnswerId ?? 'none' }); } catch (error) { violate('threw', `getOperationStatus: ${String(error)}`); }
    }
    for (const [p, t] of turns) if (t.gen === gen && t.state === 'active') finish(p);
    await drain();
  }
  checkState();
  for (const [, p] of pending) if (p.gen === gen) violate('unsettled', `${p.label} never settled`);
  const live = (broker as any).live as Map<string, XLive>;
  for (const [id, entry] of live) {
    if (turns.get(entry.promptId)?.state === 'ended') violate('liveAfterTurn', `${id} still live after ${entry.promptId} ended`);
    if (entry.pendingPersist || entry.pendingRevertAnswerId) violate('heldAtRest', `${id} still holds a write with storage working`);
  }
  for (const id of heldAtSkip) {
    const row = rowOfX(id);
    if (row && !X_TERMINAL.has(row.state)) violate('heldSkipNotClosed', `${id} was left open at a client prompt for a held close, and is ${row.state} at rest`);
  }
  for (const id of decisions.keys()) {
    const row = rowOfX(id);
    if (row && !X_TERMINAL.has(row.state) && !(row.state === 'open' && row.survives)) violate('notAtRest', `${id} is ${row.state} (survives ${row.survives}) at rest`);
  }
  // Invariant 3, the other half: every answer reported applied has exactly one effect.
  for (const id of applied) {
    const accepted = deliveries.filter((x) => x.decisionId === id && x.outcome === 'accepted').length;
    const queued = queueRows(id);
    if (accepted + queued !== 1) violate('appliedWithoutEffect', `${id} was reported applied with ${accepted} accepted deliveries and ${queued} queue rows`);
  }
  note('-- end --');
  const want = process.env.DECISION_BROKER_EXPLORE_TRACE;
  if (want === String(seed) || want === 'all') console.log(`== seed ${seed}\n${trace.join('\n')}`);
  return { violations, trace };
}

function brokerExploreReport(failures: Array<{ seed: number; violations: XViolation[]; trace: string[] }>): string {
  const firstByKind = new Map<string, { seed: number; step: number; detail: string; trace: string[] }>();
  const seedsByKind = new Map<string, number[]>();
  for (const run of failures) {
    for (const v of run.violations) {
      seedsByKind.set(v.kind, [...new Set([...(seedsByKind.get(v.kind) ?? []), run.seed])]);
      const best = firstByKind.get(v.kind);
      if (!best || v.step < best.step) firstByKind.set(v.kind, { seed: run.seed, step: v.step, detail: v.detail, trace: run.trace });
    }
  }
  const lines: string[] = [];
  if (process.env.DECISION_BROKER_EXPLORE_ALL) for (const run of failures) for (const v of run.violations) lines.push(`ALL ${run.seed} ${v.step} ${v.kind}: ${v.detail}`);
  for (const [kind, first] of firstByKind) {
    lines.push(`== ${kind}: seeds ${seedsByKind.get(kind)!.join(',')}`);
    lines.push(`   seed ${first.seed}, step ${first.step}: ${first.detail}`);
    const end = first.trace.findIndex((line) => line.includes(`!! ${kind}: ${first.detail}`));
    lines.push(...first.trace.slice(0, end + 1).map((line) => `   | ${line}`));
  }
  return lines.join('\n');
}

/**
 * Fixed openings for the three defects review round 3 found by hand (E9 to
 * E11), each followed by random steps. The random run reaches them too (see
 * the handoff for seeds); these keep them covered at the default seed count.
 */
const X_OPENINGS: Record<string, XPinned> = {
  'E9: a subscriber writes the stop row on the delivering change': async (x) => {
    x.subscribe('stop-on-delivering');
    const q = await x.raise('surviving');
    await x.answer(q, 'a1');
    await x.settle(q, 'accepted');
    x.subscribe('none');
  },
  'E10: a withdrawal whose write failed, then turn end': async (x) => {
    const q = await x.raise('surviving');
    await x.fault('commitTerminal', true);
    await x.close(q, 'providerResolved');
    await x.finish();
    await x.fault('commitTerminal', false);
    await x.answer(q, 'a1');
  },
  'found 1 (seed 340): the provider withdraws a question while turn end waits on its delivery': async (x) => {
    const q = await x.raise('surviving');
    await x.answer(q, 'a1');
    await x.finish();
    await x.close(q, 'expired');
    await x.settle(q, 'invalid');
  },
  'found 2 (seed 50): listing the turn\'s questions fails at turn end': async (x) => {
    await x.raise('plan');
    await x.fault('listOpenForTurn', true);
    await x.finish();
    await x.fault('listOpenForTurn', false);
  },
  'found 3 (seed 670): an answer inside the raise is held, then the stop closes the raise': async (x) => {
    x.subscribe('answer-on-open-stop-on-delivering');
    await x.fault('commitTerminal', true);
    await x.raise('surviving', 'accepted');
    x.subscribe('none');
    await x.fault('commitTerminal', false);
  },
  'found 5 (seed 1786): a refused plan approval\'s held reopen lands after turn end': async (x) => {
    const q = await x.raise('plan');
    await x.answer(q, 'a1');
    await x.fault('revertToOpen', true);
    await x.settle(q, 'invalid');
    await x.finish();
    await x.fault('revertToOpen', false);
    await x.touch();
  },
  'found in round 4 (seed 518): a Stop lands while an answer given inside the raise is in flight': async (x) => {
    x.subscribe('answer-on-open-stop-on-delivering');
    const q = await x.raise('surviving');
    x.subscribe('none');
    await x.fault('commitTerminal', true);
    await x.finish();
    await x.settle(q, 'accepted');
    await x.fault('commitTerminal', false);
  },
  'known limit E12 (found 6): a withdrawal still held when the host dies is lost, and a later answer is queued': async (x) => {
    const q = await x.raise('surviving');
    await x.fault('commitTerminal', true);
    await x.close(q, 'providerResolved');
    await x.answer(q, 'a1');
    expect(x.replyOf(q, 'a1')).toMatchObject({ ok: false, code: 'answerRejected', detail: 'hostStorageFailed', retry: 'sameId' });
    await x.finish();
    await x.crash();
    // Today's behavior, accepted as a limit: after restart the question is open and the retry is queued.
    await x.answer(q, 'a1');
    expect(x.replyOf(q, 'a1')).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    expect(x.queueRows(q)).toBe(1);
  },
  'E11: a held reopen that lands after turn end': async (x) => {
    const q = await x.raise('surviving');
    await x.answer(q, 'a1');
    await x.fault('revertToOpen', true);
    await x.settle(q, 'invalid');
    await x.finish();
    await x.fault('revertToOpen', false);
    await x.touch();
    await x.human();
    await x.answer(q, 'a1');
  },
};

describe('DecisionBroker interleaving explorer', () => {
  it.each(Object.keys(X_OPENINGS))('holds the broker invariants after the pinned opening %s, on every seed', async (name) => {
    const failures: Array<{ seed: number; violations: XViolation[]; trace: string[] }> = [];
    for (let seed = 1; seed <= 10; seed++) {
      const run = await exploreBroker(seed, 30, X_OPENINGS[name]);
      if (run.violations.length > 0) failures.push({ seed, ...run });
    }
    expect(brokerExploreReport(failures)).toBe('');
  }, 60_000);

  it('holds the broker invariants on every seed', async () => {
    const seeds = Number(process.env.DECISION_BROKER_EXPLORE_SEEDS ?? 80);
    const steps = Number(process.env.DECISION_BROKER_EXPLORE_STEPS ?? 60);
    const first = Number(process.env.DECISION_BROKER_EXPLORE_FIRST ?? 1);
    const failures: Array<{ seed: number; violations: XViolation[]; trace: string[] }> = [];
    for (let seed = first; seed < first + seeds; seed++) {
      const run = await exploreBroker(seed, steps);
      if (run.violations.length > 0) failures.push({ seed, ...run });
    }
    expect(brokerExploreReport(failures)).toBe('');
  }, Math.max(60_000, Number(process.env.DECISION_BROKER_EXPLORE_SEEDS ?? 80) * Number(process.env.DECISION_BROKER_EXPLORE_STEPS ?? 60) * 5));
});
