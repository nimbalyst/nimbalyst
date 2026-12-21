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

import type { Database as SqliteDatabase } from 'better-sqlite3';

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
  closed_at INTEGER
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
} as const;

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
 * The store interface the broker depends on, so tests can inject a failure at
 * any one operation.
 */
export interface DecisionStorePort {
  insertOpen(row: Omit<DecisionRow, 'requestMsgId' | 'state' | 'answerId' | 'answerKind' | 'answerRedactedJson' | 'closeReason' | 'closedAt'>, presentation: PresentationRowInput): PresentationRow;
  insertUnsupported(row: Omit<DecisionRow, 'requestMsgId' | 'state' | 'answerId' | 'answerKind' | 'answerRedactedJson' | 'closedAt'>, presentation: PresentationRowInput[]): PresentationRow[];
  claimForDelivery(decisionId: string, answerId: string, answerKind: 'answer' | 'decline', answerRedactedJson: string | null, now: number): boolean;
  revertToOpen(decisionId: string, answerId: string, now: number): boolean;
  commitTerminal(transition: TerminalTransition): PresentationRow | null;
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
  };
}

/** Create the table and its two partial indexes. Idempotent; run at host startup. */
export function ensureDecisionSchema(db: SqliteDatabase): void {
  db.exec(HOST_DECISIONS_DDL);
}

export class DecisionStore implements DecisionStorePort {
  private readonly insertMessage;
  private readonly touchSession;
  private readonly getStmt;
  private readonly listSessionStmt;
  private readonly listTurnStmt;
  private readonly listAllStmt;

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
          request_json, request_msg_id, state, opened_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
      `).run(
        row.decisionId, row.sessionId, row.promptId, row.provider, row.providerRequestId,
        row.kind, row.title, row.requestJson, written.id, row.openedAt, row.updatedAt,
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

  claimForDelivery(decisionId: string, answerId: string, answerKind: 'answer' | 'decline', answerRedactedJson: string | null, now: number): boolean {
    return this.db.transaction(() => this.db.prepare(`
      UPDATE host_decisions
      SET state = 'delivering', answer_id = ?, answer_kind = ?, answer_redacted_json = ?, updated_at = ?
      WHERE decision_id = ? AND state = 'open'
    `).run(answerId, answerKind, answerRedactedJson, now, decisionId).changes === 1).immediate();
  }

  revertToOpen(decisionId: string, answerId: string, now: number): boolean {
    return this.db.transaction(() => this.db.prepare(`
      UPDATE host_decisions
      SET state = 'open', answer_id = NULL, answer_kind = NULL, answer_redacted_json = NULL, updated_at = ?
      WHERE decision_id = ? AND state = 'delivering' AND answer_id = ?
    `).run(now, decisionId, answerId).changes === 1).immediate();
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

  recoverAllOpen(now: number, presentationFor: (row: DecisionRow, to: TerminalDecisionState, reason: string) => PresentationRowInput) {
    return this.db.transaction(() => {
      const rows = (this.listAllStmt.all() as RawRow[]).map(fromRaw);
      const recovered: Array<{ row: DecisionRow; to: TerminalDecisionState; reason: string; presentation: PresentationRow }> = [];
      for (const row of rows) {
        const to: TerminalDecisionState = row.state === 'delivering' ? 'unknown' : 'interrupted';
        const reason = to === 'unknown'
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
