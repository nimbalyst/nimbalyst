/**
 * Durable state for decisions that wait for a person on this host.
 *
 * `host_decisions` is the only authority for whether a decision is open, being
 * delivered, or closed and how. The transcript rows written beside it (a
 * `nimbalyst_tool_use` request and a `nimbalyst_tool_result` close) are
 * presentation: they are inserted in the same transaction as the state change
 * they describe, and nothing here ever reads `ai_agent_messages` back to decide
 * anything.
 *
 * The table is created by the host at startup, outside the shared schema
 * directory, so a desktop that never hosts pays nothing for it.
 *
 * Every method is one synchronous `better-sqlite3` immediate transaction, and
 * every state change is conditional on the state it expects, so a racing or
 * repeated caller changes nothing instead of overwriting a recorded outcome.
 */

import type { Database as SqliteDatabase, Statement } from 'better-sqlite3';
import { STOPPED_BY_USER } from './queuedPrompts.js';

export type OpenDecisionState = 'open' | 'delivering';
export type TerminalDecisionState =
  | 'answered'
  | 'declined'
  | 'cancelled'
  | 'expired'
  | 'interrupted'
  | 'unknown'
  | 'unsupported';
export type DecisionState = OpenDecisionState | TerminalDecisionState;

export const TERMINAL_DECISION_STATES: ReadonlySet<DecisionState> = new Set<DecisionState>([
  'answered', 'declined', 'cancelled', 'expired', 'interrupted', 'unknown', 'unsupported',
]);

export interface DecisionRow {
  decisionId: string;
  sessionId: string;
  promptId: string;
  provider: string;
  providerRequestId: string;
  kind: string;
  title: string;
  requestJson: string;
  requestMsgId: number | null;
  state: DecisionState;
  answerId: string | null;
  answerKind: 'answer' | 'decline' | null;
  answerRedactedJson: string | null;
  closeReason: string | null;
  openedAt: number;
  updatedAt: number;
  closedAt: number | null;
  /**
   * Stays open past the end of its turn, a provider exit and a host restart;
   * an answer then becomes the session's next prompt (see the broker).
   */
  survivesTurn: boolean;
  /** The queued prompt an answer given after the turn ended was delivered as. */
  answerPromptId: string | null;
}

/** A transcript row to insert beside a state change. */
export interface PresentationRowInput {
  sessionId: string;
  source: string;
  content: string;
  /** Tiny: `{ decisionId, kind }`. Never the request body. */
  metadata: Record<string, unknown>;
  providerMessageId: string;
  createdAt: number;
}

/** A presentation row as committed, for the connection layer to publish. */
export interface PresentationRow extends PresentationRowInput {
  id: number;
  direction: 'output';
}

export const HOST_DECISIONS_DDL = `
CREATE TABLE IF NOT EXISTS host_decisions (
  decision_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
  prompt_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  request_json TEXT NOT NULL,
  request_msg_id INTEGER,
  state TEXT NOT NULL CHECK (state IN (
    'open', 'delivering',
    'answered', 'declined', 'cancelled', 'expired', 'interrupted', 'unknown', 'unsupported'
  )),
  answer_id TEXT,
  answer_kind TEXT CHECK (answer_kind IS NULL OR answer_kind IN ('answer', 'decline')),
  answer_redacted_json TEXT,
  close_reason TEXT,
  opened_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  survives_turn INTEGER NOT NULL DEFAULT 0,
  answer_prompt_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_host_decisions_session_open
  ON host_decisions(session_id, opened_at)
  WHERE state IN ('open', 'delivering');

CREATE INDEX IF NOT EXISTS idx_host_decisions_open
  ON host_decisions(state)
  WHERE state IN ('open', 'delivering');
`;

/** Exposed so a test can check the query plans never touch `ai_agent_messages`. */
export const DECISION_SQL = {
  listOpenForSession: `SELECT * FROM host_decisions
    WHERE session_id = ? AND state IN ('open', 'delivering')
    ORDER BY opened_at ASC`,
  listOpenForTurn: `SELECT * FROM host_decisions
    WHERE session_id = ? AND state IN ('open', 'delivering') AND prompt_id = ?
    ORDER BY opened_at ASC`,
  listAllOpen: `SELECT * FROM host_decisions WHERE state IN ('open', 'delivering')`,
  get: 'SELECT * FROM host_decisions WHERE decision_id = ?',
  /**
   * Answers delivered as prompts that have not started yet, in the order the
   * answers were accepted: the queue row's insertion order, which the answer
   * transaction assigns and which neither ties nor follows the clock.
   */
  pendingAnswerPrompts: `SELECT d.answer_prompt_id AS prompt_id FROM host_decisions d
    JOIN queued_prompts q ON q.id = d.answer_prompt_id
    WHERE d.session_id = ? AND d.answer_prompt_id IS NOT NULL AND q.status = 'pending'
    ORDER BY q.rowid ASC`,
  promptStoppedByUser: `SELECT 1 FROM queued_prompts WHERE id = ? AND status = 'failed' AND error_message = ?`,
} as const;

/** Columns added after the table first shipped, with their definitions. */
const ADDED_COLUMNS: Array<[string, string]> = [
  ['survives_turn', 'INTEGER NOT NULL DEFAULT 0'],
  ['answer_prompt_id', 'TEXT'],
];

/** An answer to a decision whose turn has ended, delivered as the session's next prompt. */
export interface AnswerAsPromptTransition {
  decisionId: string;
  from: OpenDecisionState;
  /** For `from: 'delivering'`, the answer that must still own the row. */
  expectedAnswerId?: string;
  answerId: string;
  answerKind: 'answer' | 'decline';
  answerRedactedJson: string | null;
  to: 'answered' | 'declined';
  promptId: string;
  presentation: PresentationRowInput;
  now: number;
}

/** Why a question closed because the person stopped the turn that asked it. Matches the broker's in-process text. */
export const STOPPED_REASON = 'The turn was stopped';

/** Thrown inside the answer transaction when the prompt id is already taken; nothing is written. */
export class AnswerPromptIdTakenError extends Error {
  constructor(readonly promptId: string) {
    super(`prompt id ${promptId} is already in the queue`);
  }
}

/** One closing update: which row, from which state, to which outcome. */
export interface TerminalTransition {
  decisionId: string;
  from: OpenDecisionState;
  /** For `from: 'delivering'`, the answer that must still own the row. */
  expectedAnswerId?: string;
  to: TerminalDecisionState;
  /** Kept on the row (`unknown`, answered) or cleared (closure without the answer). */
  keepAnswer: boolean;
  closeReason: string | null;
  presentation: PresentationRowInput;
  now: number;
}

/**
 * What a write that accepts or reopens an answer did. `stopped`: the person
 * stopped the turn that asked (its prompt row says so), so the decision was
 * cancelled instead, in the same transaction, and `presentation` is its result
 * row. `changed`: the row was not in the expected state; nothing was written.
 */
export type StopGuarded<T> = T | { status: 'stopped'; presentation: PresentationRow } | { status: 'changed' };

/** Builds the result row for a decision cancelled because its turn was stopped. */
export type StoppedPresentation = (row: DecisionRow) => PresentationRowInput;

/**
 * The store interface the broker depends on, so tests can inject a failure at
 * any one operation.
 *
 * Every write that hands an answer on (`claimForDelivery`, `answerAsPrompt`) or
 * makes a decision answerable again (`revertToOpen`) reads the asking prompt's
 * stopped row inside its own transaction and cancels instead when it is set.
 * No caller can get past that check. A read that throws aborts the
 * transaction: nothing is delivered, queued or cancelled.
 */
export interface DecisionStorePort {
  insertOpen(row: Omit<DecisionRow, 'requestMsgId' | 'state' | 'answerId' | 'answerKind' | 'answerRedactedJson' | 'closeReason' | 'closedAt' | 'survivesTurn' | 'answerPromptId'> & { survivesTurn?: boolean }, presentation: PresentationRowInput): PresentationRow;
  insertUnsupported(row: Omit<DecisionRow, 'requestMsgId' | 'state' | 'answerId' | 'answerKind' | 'answerRedactedJson' | 'closedAt' | 'survivesTurn' | 'answerPromptId'>, presentation: PresentationRowInput[]): PresentationRow[];
  claimForDelivery(decisionId: string, answerId: string, answerKind: 'answer' | 'decline', answerRedactedJson: string | null, now: number, stopped: StoppedPresentation): StopGuarded<{ status: 'claimed' }>;
  revertToOpen(decisionId: string, answerId: string, now: number, stopped: StoppedPresentation): StopGuarded<{ status: 'reverted' }>;
  commitTerminal(transition: TerminalTransition): PresentationRow | null;
  /**
   * In one transaction: close the decision with this answer and, through
   * `enqueue`, insert the prompt that carries it. Both or neither. `changed`,
   * writing nothing, when the row was not in the expected state or does not
   * survive its turn; `stopped` when its turn was stopped. `enqueue` returning
   * false (the id is taken) throws `AnswerPromptIdTakenError` and writes
   * nothing.
   */
  answerAsPrompt(transition: AnswerAsPromptTransition, enqueue: () => boolean, stopped: StoppedPresentation): StopGuarded<{ status: 'applied'; presentation: PresentationRow }>;
  /** Pending prompts that carry answers, for one session, in the order the answers were accepted. */
  pendingAnswerPromptIds(sessionId: string): string[];
  /**
   * The person stopped this prompt's turn: its queue row was failed as
   * stopped by the user, which an accepted stop writes before the runner is
   * reached. The one record of a stop; nothing in memory stands in for it.
   */
  promptStoppedByUser(promptId: string): boolean;
  /**
   * Close every decision a previous run left open, except an `open` one that
   * survives its turn: that stays open for a later answer, unless the person
   * stopped the turn that asked it, in which case it is `cancelled`.
   */
  recoverAllOpen(now: number, presentationFor: (row: DecisionRow, to: TerminalDecisionState, reason: string) => PresentationRowInput): Array<{ row: DecisionRow; to: TerminalDecisionState; reason: string; presentation: PresentationRow }>;
  get(decisionId: string): DecisionRow | null;
  listOpenForSession(sessionId: string): DecisionRow[];
  listOpenForTurn(sessionId: string, promptId: string): DecisionRow[];
}

interface RawRow {
  decision_id: string;
  session_id: string;
  prompt_id: string;
  provider: string;
  provider_request_id: string;
  kind: string;
  title: string;
  request_json: string;
  request_msg_id: number | null;
  state: DecisionState;
  answer_id: string | null;
  answer_kind: 'answer' | 'decline' | null;
  answer_redacted_json: string | null;
  close_reason: string | null;
  opened_at: number;
  updated_at: number;
  closed_at: number | null;
  survives_turn: number | null;
  answer_prompt_id: string | null;
}

function fromRaw(raw: RawRow): DecisionRow {
  return {
    decisionId: raw.decision_id,
    sessionId: raw.session_id,
    promptId: raw.prompt_id,
    provider: raw.provider,
    providerRequestId: raw.provider_request_id,
    kind: raw.kind,
    title: raw.title,
    requestJson: raw.request_json,
    requestMsgId: raw.request_msg_id,
    state: raw.state,
    answerId: raw.answer_id,
    answerKind: raw.answer_kind,
    answerRedactedJson: raw.answer_redacted_json,
    closeReason: raw.close_reason,
    openedAt: raw.opened_at,
    updatedAt: raw.updated_at,
    closedAt: raw.closed_at,
    survivesTurn: raw.survives_turn === 1,
    answerPromptId: raw.answer_prompt_id ?? null,
  };
}

/** Create the table and its two partial indexes. Idempotent; run at host startup. */
export function ensureDecisionSchema(db: SqliteDatabase): void {
  db.exec(HOST_DECISIONS_DDL);
  // A table created before these columns existed gets them; old rows read as
  // closing with their turn, which is what they did when they were written.
  const have = new Set((db.prepare('PRAGMA table_info(host_decisions)').all() as Array<{ name: string }>).map((c) => c.name));
  for (const [name, definition] of ADDED_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE host_decisions ADD COLUMN ${name} ${definition}`);
  }
}

export class DecisionStore implements DecisionStorePort {
  private readonly insertMessage;
  private readonly touchSession;
  private readonly getStmt;
  private readonly listSessionStmt;
  private readonly listTurnStmt;
  private readonly listAllStmt;
  private readonly pendingAnswersStmt: ReturnType<SqliteDatabase['prepare']> | null;
  private readonly stoppedStmt: Statement<unknown[]> | null;

  constructor(private readonly db: SqliteDatabase) {
    ensureDecisionSchema(db);
    // Same columns the node's agent-messages store writes. `searchable_text`
    // stays null: a decision row is not prose to search.
    this.insertMessage = db.prepare(`
      INSERT INTO ai_agent_messages (
        session_id, source, direction, content, metadata, hidden, created_at,
        provider_message_id, searchable, searchable_text, message_kind
      ) VALUES (?, ?, 'output', ?, ?, 0, ?, ?, 0, NULL, NULL)
    `);
    this.touchSession = db.prepare('UPDATE ai_sessions SET updated_at = ? WHERE id = ?');
    this.getStmt = db.prepare(DECISION_SQL.get);
    this.listSessionStmt = db.prepare(DECISION_SQL.listOpenForSession);
    this.listTurnStmt = db.prepare(DECISION_SQL.listOpenForTurn);
    this.listAllStmt = db.prepare(DECISION_SQL.listAllOpen);
    // `queued_prompts` is the shared schema's table; a database without it
    // (a store used on its own) has no answers delivered as prompts.
    const hasQueue = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queued_prompts'`).get();
    this.pendingAnswersStmt = hasQueue ? db.prepare(DECISION_SQL.pendingAnswerPrompts) : null;
    this.stoppedStmt = hasQueue ? db.prepare(DECISION_SQL.promptStoppedByUser) : null;
  }

  private writePresentation(input: PresentationRowInput): PresentationRow {
    const createdAt = new Date(input.createdAt).toISOString();
    const result = this.insertMessage.run(
      input.sessionId,
      input.source,
      input.content,
      JSON.stringify(input.metadata),
      createdAt,
      input.providerMessageId,
    );
    this.touchSession.run(createdAt, input.sessionId);
    return { ...input, id: Number(result.lastInsertRowid), direction: 'output' };
  }

  insertOpen(row: Parameters<DecisionStorePort['insertOpen']>[0], presentation: PresentationRowInput): PresentationRow {
    return this.db.transaction(() => {
      const written = this.writePresentation(presentation);
      this.db.prepare(`
        INSERT INTO host_decisions (
          decision_id, session_id, prompt_id, provider, provider_request_id, kind, title,
          request_json, request_msg_id, state, opened_at, updated_at, survives_turn
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
      `).run(
        row.decisionId, row.sessionId, row.promptId, row.provider, row.providerRequestId,
        row.kind, row.title, row.requestJson, written.id, row.openedAt, row.updatedAt,
        row.survivesTurn ? 1 : 0,
      );
      return written;
    }).immediate();
  }

  insertUnsupported(row: Parameters<DecisionStorePort['insertUnsupported']>[0], presentation: PresentationRowInput[]): PresentationRow[] {
    return this.db.transaction(() => {
      const written = presentation.map((p) => this.writePresentation(p));
      this.db.prepare(`
        INSERT INTO host_decisions (
          decision_id, session_id, prompt_id, provider, provider_request_id, kind, title,
          request_json, request_msg_id, state, close_reason, opened_at, updated_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unsupported', ?, ?, ?, ?)
      `).run(
        row.decisionId, row.sessionId, row.promptId, row.provider, row.providerRequestId,
        row.kind, row.title, row.requestJson, written[0]?.id ?? null, row.closeReason,
        row.openedAt, row.updatedAt, row.updatedAt,
      );
      return written;
    }).immediate();
  }

  /**
   * Inside a write's transaction: when the person stopped the asking turn,
   * cancel the decision from the state the caller expected and return its
   * result row; otherwise null. Dispatched through `this` so a test's fault
   * proxy still reaches `promptStoppedByUser`.
   */
  private cancelIfStopped(row: DecisionRow, from: OpenDecisionState, expectedAnswerId: string | undefined, now: number, stopped: StoppedPresentation): PresentationRow | null {
    if (!this.promptStoppedByUser(row.promptId)) return null;
    const guard = from === 'delivering' ? ' AND answer_id = ?' : '';
    const params: unknown[] = [STOPPED_REASON, now, now, row.decisionId, from];
    if (from === 'delivering') params.push(expectedAnswerId ?? null);
    const changed = this.db.prepare(`
      UPDATE host_decisions
      SET state = 'cancelled', answer_id = NULL, answer_kind = NULL, answer_redacted_json = NULL,
          close_reason = ?, closed_at = ?, updated_at = ?
      WHERE decision_id = ? AND state = ?${guard}
    `).run(...params).changes === 1;
    if (!changed) throw new Error(`decision ${row.decisionId} changed inside its own transaction`);
    return this.writePresentation(stopped(row));
  }

  private rowFor(decisionId: string): DecisionRow | null {
    const raw = this.getStmt.get(decisionId) as RawRow | undefined;
    return raw ? fromRaw(raw) : null;
  }

  claimForDelivery(decisionId: string, answerId: string, answerKind: 'answer' | 'decline', answerRedactedJson: string | null, now: number, stopped: StoppedPresentation): StopGuarded<{ status: 'claimed' }> {
    return this.db.transaction((): StopGuarded<{ status: 'claimed' }> => {
      const row = this.rowFor(decisionId);
      if (!row || row.state !== 'open') return { status: 'changed' };
      // Every decision, surviving or not: a stopped turn takes no answer.
      const cancelled = this.cancelIfStopped(row, 'open', undefined, now, stopped);
      if (cancelled) return { status: 'stopped', presentation: cancelled };
      this.db.prepare(`
        UPDATE host_decisions
        SET state = 'delivering', answer_id = ?, answer_kind = ?, answer_redacted_json = ?, updated_at = ?
        WHERE decision_id = ? AND state = 'open'
      `).run(answerId, answerKind, answerRedactedJson, now, decisionId);
      return { status: 'claimed' };
    }).immediate();
  }

  revertToOpen(decisionId: string, answerId: string, now: number, stopped: StoppedPresentation): StopGuarded<{ status: 'reverted' }> {
    return this.db.transaction((): StopGuarded<{ status: 'reverted' }> => {
      const row = this.rowFor(decisionId);
      if (!row || row.state !== 'delivering' || row.answerId !== answerId) return { status: 'changed' };
      const cancelled = this.cancelIfStopped(row, 'delivering', answerId, now, stopped);
      if (cancelled) return { status: 'stopped', presentation: cancelled };
      this.db.prepare(`
        UPDATE host_decisions
        SET state = 'open', answer_id = NULL, answer_kind = NULL, answer_redacted_json = NULL, updated_at = ?
        WHERE decision_id = ? AND state = 'delivering' AND answer_id = ?
      `).run(now, decisionId, answerId);
      return { status: 'reverted' };
    }).immediate();
  }

  commitTerminal(t: TerminalTransition): PresentationRow | null {
    return this.db.transaction(() => {
      const answerSql = t.keepAnswer
        ? ''
        : ', answer_id = NULL, answer_kind = NULL, answer_redacted_json = NULL';
      const guard = t.from === 'delivering' ? ' AND answer_id = ?' : '';
      const params: unknown[] = [t.to, t.closeReason, t.now, t.now, t.decisionId, t.from];
      if (t.from === 'delivering') params.push(t.expectedAnswerId ?? null);
      const changed = this.db.prepare(`
        UPDATE host_decisions
        SET state = ?, close_reason = ?, closed_at = ?, updated_at = ?${answerSql}
        WHERE decision_id = ? AND state = ?${guard}
      `).run(...params).changes === 1;
      return changed ? this.writePresentation(t.presentation) : null;
    }).immediate();
  }

  answerAsPrompt(t: AnswerAsPromptTransition, enqueue: () => boolean, stopped: StoppedPresentation): StopGuarded<{ status: 'applied'; presentation: PresentationRow }> {
    return this.db.transaction((): StopGuarded<{ status: 'applied'; presentation: PresentationRow }> => {
      const row = this.rowFor(t.decisionId);
      // A decision that does not survive its turn never reaches the queue.
      if (!row || row.state !== t.from || !row.survivesTurn || (t.from === 'delivering' && row.answerId !== t.expectedAnswerId)) {
        return { status: 'changed' };
      }
      const cancelled = this.cancelIfStopped(row, t.from, t.expectedAnswerId, t.now, stopped);
      if (cancelled) return { status: 'stopped', presentation: cancelled };
      const guard = t.from === 'delivering' ? ' AND answer_id = ?' : '';
      const params: unknown[] = [t.to, t.answerId, t.answerKind, t.answerRedactedJson, t.promptId, t.now, t.now, t.decisionId, t.from];
      if (t.from === 'delivering') params.push(t.expectedAnswerId ?? null);
      this.db.prepare(`
        UPDATE host_decisions
        SET state = ?, answer_id = ?, answer_kind = ?, answer_redacted_json = ?, answer_prompt_id = ?,
            close_reason = NULL, closed_at = ?, updated_at = ?
        WHERE decision_id = ? AND state = ? AND survives_turn = 1${guard}
      `).run(...params);
      // Throwing rolls the decision update back with it.
      if (!enqueue()) throw new AnswerPromptIdTakenError(t.promptId);
      return { status: 'applied', presentation: this.writePresentation(t.presentation) };
    }).immediate();
  }

  promptStoppedByUser(promptId: string): boolean {
    return Boolean(this.stoppedStmt?.get(promptId, STOPPED_BY_USER));
  }

  pendingAnswerPromptIds(sessionId: string): string[] {
    if (!this.pendingAnswersStmt) return [];
    return (this.pendingAnswersStmt.all(sessionId) as Array<{ prompt_id: string }>).map((r) => r.prompt_id);
  }

  recoverAllOpen(now: number, presentationFor: (row: DecisionRow, to: TerminalDecisionState, reason: string) => PresentationRowInput) {
    return this.db.transaction(() => {
      const rows = (this.listAllStmt.all() as RawRow[]).map(fromRaw);
      const recovered: Array<{ row: DecisionRow; to: TerminalDecisionState; reason: string; presentation: PresentationRow }> = [];
      for (const row of rows) {
        // Its turn is gone, but its answer is still wanted: it stays open,
        // and an answer will be delivered as the session's next prompt.
        // Unless the person stopped that turn: then it closes as a stop
        // closes it in-process, whether or not that close was written.
        const stopped = row.state === 'open' && row.survivesTurn && this.promptStoppedByUser(row.promptId);
        if (row.state === 'open' && row.survivesTurn && !stopped) continue;
        const to: TerminalDecisionState = stopped ? 'cancelled' : row.state === 'delivering' ? 'unknown' : 'interrupted';
        const reason = stopped
          ? STOPPED_REASON
          : to === 'unknown'
            ? 'Host restarted while an answer was being delivered; it may or may not have been applied'
            : 'Host restarted before this decision was answered';
        // `unknown` keeps the answer id, so its owner can still learn the truth.
        this.db.prepare(`
          UPDATE host_decisions SET state = ?, close_reason = ?, closed_at = ?, updated_at = ?
          WHERE decision_id = ? AND state = ?
        `).run(to, reason, now, now, row.decisionId, row.state);
        const presentation = this.writePresentation(presentationFor(row, to, reason));
        recovered.push({ row, to, reason, presentation });
      }
      return recovered;
    }).immediate();
  }

  get(decisionId: string): DecisionRow | null {
    const raw = this.getStmt.get(decisionId) as RawRow | undefined;
    return raw ? fromRaw(raw) : null;
  }

  listOpenForSession(sessionId: string): DecisionRow[] {
    return (this.listSessionStmt.all(sessionId) as RawRow[]).map(fromRaw);
  }

  listOpenForTurn(sessionId: string, promptId: string): DecisionRow[] {
    return (this.listTurnStmt.all(sessionId, promptId) as RawRow[]).map(fromRaw);
  }
}
