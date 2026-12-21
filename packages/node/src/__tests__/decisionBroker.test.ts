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
    expect(recovered.recoverOnStartup()).toEqual({ interrupted: 1, unknown: 0 });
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
      expect(after.result).toEqual({ interrupted: 0, unknown: 1 });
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
      expect(after.result).toEqual({ interrupted: 0, unknown: 0 });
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
