/**
 * `HostBackend` over the node: the host runtime for everything that runs or
 * changes work, the project registry, and synchronous reads of the node's own
 * database for listings and transcript pages.
 *
 * The SQLite helpers below are the production readers. Tests that do not need
 * a commit boundary pass in-memory versions of the same interfaces.
 */

import type { Database as SqliteDatabase } from 'better-sqlite3';
import {
  HOST_MAX_LIST_PAGE,
  type HostAnswerDecisionResult,
  type HostAnswerOperationStatus,
  type HostDecisionDetail,
  type HostListQueueResult,
  type HostOperationStatus,
  type HostSessionStatus,
  type HostSessionSummary,
} from '@nimbalyst/collab-protocol';
import { HostOperationError, type BackendSessionState, type HostBackend, type HostDecisionRecord } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import type { TranscriptRow, TranscriptSource } from '@nimbalyst/runtime/sync/hostSession/transcriptPages';
import type { AgentMessagesStore } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import type { QueuedPromptStore } from './queuedPrompts.js';
import type { CreateRequestRecord, HostRuntime, HostRuntimeDeps } from './hostRuntime.js';
import { ProjectPathError, type ProjectRegistry } from './projects.js';
import { ANSWER_PROMPT_PREFIX, type DecisionBroker } from './decisionBroker.js';
import type { ProviderStatusChecker } from './providerStatus.js';

/** The broker as the wire sees it. `DecisionBroker` is the production one. */
export type HostDecisionPort = Pick<DecisionBroker, 'listOpen' | 'answerDecision' | 'getOperationStatus' | 'getDecision' | 'subscribe'>;

export interface HostSessionRecord {
  sessionId: string;
  hostProjectId: string;
  title: string;
  provider: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
}

/** Host sessions are the ones whose metadata names a registered project. */
export interface HostSessionIndex {
  exists(sessionId: string): boolean;
  /** Newest first. */
  list(options: { hostProjectId?: string; offset: number; limit: number }): HostSessionRecord[];
  findByCreateRequest(requestId: string): string | null;
  /** The initial prompt id a create recorded with its session, if it had one. */
  initialPromptIdOf?(sessionId: string): string | null;
  /** The provider the session was created with. */
  providerOf?(sessionId: string): string | null;
}

/** Fan-out for "rows were committed for this session". */
export interface CommitNotifier {
  notify(sessionId: string): void;
  subscribe(cb: (sessionId: string) => void): () => void;
}

export function createCommitNotifier(): CommitNotifier {
  const listeners = new Set<(sessionId: string) => void>();
  return {
    notify(sessionId) {
      for (const listener of [...listeners]) {
        try { listener(sessionId); } catch (error) { console.error('[nimbalyst-node] commit listener threw', error); }
      }
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
}

/**
 * Notify after the store's write has returned. The node store writes
 * synchronously inside a transaction, so by then the rows are committed and a
 * reader on the same connection sees them.
 */
export function withCommitNotifications(store: AgentMessagesStore, notifier: CommitNotifier): AgentMessagesStore {
  return {
    ...store,
    async create(message) {
      await store.create(message);
      notifier.notify(message.sessionId);
    },
    async createMany(messages) {
      if (store.createMany) await store.createMany(messages);
      else for (const message of messages) await store.create(message);
      for (const sessionId of new Set(messages.map((message) => message.sessionId))) notifier.notify(sessionId);
    },
  };
}

/**
 * Local host only: the prompt id each running turn is for, by session, so
 * the turn's input row can carry it (`withPromptIds`).
 */
export interface PromptIdStamps {
  begin(sessionId: string, promptId: string): void;
  end(sessionId: string, promptId: string): void;
  /** The id to stamp on this row, once per turn; null for any other row. */
  take(message: { sessionId: string; direction: string; metadata?: Record<string, unknown> }): string | null;
}

export function createPromptIdStamps(): PromptIdStamps {
  const pending = new Map<string, string>();
  return {
    begin(sessionId, promptId) { pending.set(sessionId, promptId); },
    end(sessionId, promptId) { if (pending.get(sessionId) === promptId) pending.delete(sessionId); },
    take(message) {
      if (message.direction !== 'input') return null;
      const promptId = pending.get(message.sessionId);
      if (!promptId) return null;
      // Rows a turn writes besides its prompt: a message steered in mid-turn, a reminder, an injected teammate message.
      const meta = message.metadata ?? {};
      if (meta.deliveredMidTurn === true || meta.promptType !== undefined || meta.messageType !== undefined) return null;
      pending.delete(message.sessionId);
      return promptId;
    },
  };
}

/**
 * Local host only: the first plain input row a turn writes is its prompt;
 * it gets `metadata.promptId`, before the insert, so pages and live frames
 * both carry it. The desktop recognises an answer's prompt
 * (`decision:<decisionId>`) by it. Every other row is written as it was.
 */
export function withPromptIds(store: AgentMessagesStore, stamps: PromptIdStamps): AgentMessagesStore {
  const stamp = <T extends { sessionId: string; direction: string; metadata?: Record<string, unknown> }>(message: T): T => {
    const promptId = stamps.take(message);
    return promptId ? { ...message, metadata: { ...(message.metadata ?? {}), promptId } } : message;
  };
  return {
    ...store,
    create: (message) => store.create(stamp(message)),
    createMany: async (messages) => {
      const stamped = messages.map(stamp);
      if (store.createMany) await store.createMany(stamped);
      else for (const message of stamped) await store.create(message);
    },
  };
}

/** Wraps a host turn runner so its turn's input row is stamped with the turn's prompt id. */
export function stampingPromptIds<I extends { sessionId: string; promptId?: string }, R>(stamps: PromptIdStamps, runTurn: (input: I) => Promise<R>): (input: I) => Promise<R> {
  return async (input) => {
    if (!input.promptId) return runTurn(input);
    stamps.begin(input.sessionId, input.promptId);
    try {
      return await runTurn(input);
    } finally {
      stamps.end(input.sessionId, input.promptId);
    }
  };
}

function epochMillis(value: unknown): number {
  if (typeof value !== 'string') return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function parseObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export function createSqliteTranscriptSource(db: SqliteDatabase): TranscriptSource {
  const columns = 'id, created_at, source, direction, content, metadata, hidden';
  const head = db.prepare('SELECT MAX(id) AS head FROM ai_agent_messages WHERE session_id = ?');
  const after = db.prepare(`SELECT ${columns} FROM ai_agent_messages WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?`);
  const before = db.prepare(`SELECT ${columns} FROM (SELECT ${columns} FROM ai_agent_messages WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC`);
  const one = db.prepare('SELECT created_at FROM ai_agent_messages WHERE session_id = ? AND id = ?');
  const toRow = (row: Record<string, unknown>): TranscriptRow => {
    const metadata = parseObject(row.metadata);
    return {
      seq: Number(row.id),
      createdAt: epochMillis(row.created_at),
      source: String(row.source),
      direction: String(row.direction),
      content: String(row.content ?? ''),
      ...(metadata ? { metadata } : {}),
      hidden: Number(row.hidden) === 1,
    };
  };
  return {
    headSeq: (sessionId) => Number((head.get(sessionId) as { head: number | null }).head ?? 0),
    readAfter: (sessionId, afterSeq, limit) => (after.all(sessionId, afterSeq, limit) as Array<Record<string, unknown>>).map(toRow),
    readBefore: (sessionId, beforeSeq, limit) => (before.all(sessionId, beforeSeq, limit) as Array<Record<string, unknown>>).map(toRow),
    hasRow(sessionId, seq, createdAt) {
      const row = one.get(sessionId, seq) as { created_at?: string } | undefined;
      return Boolean(row) && epochMillis(row!.created_at) === createdAt;
    },
  };
}

/**
 * Host sessions over `ai_sessions`. The create lookup is a scan of session
 * metadata, which the spec accepts at hundreds to low thousands of sessions per
 * host; no index is added to the shared schema for it.
 */
export function createSqliteHostSessionIndex(db: SqliteDatabase): HostSessionIndex {
  const exists = db.prepare(`SELECT 1 FROM ai_sessions WHERE id = ? AND json_extract(metadata, '$.hostProjectId') IS NOT NULL`);
  const byRequest = db.prepare(`SELECT id FROM ai_sessions WHERE json_extract(metadata, '$.createRequest.requestId') = ? LIMIT 1`);
  const initialPrompt = db.prepare(`SELECT json_extract(metadata, '$.createRequest.initialPrompt.promptId') AS prompt_id FROM ai_sessions WHERE id = ?`);
  const providerOf = db.prepare(`SELECT provider FROM ai_sessions WHERE id = ?`);
  const listAll = db.prepare(`
    SELECT id, title, provider, model, created_at, updated_at, json_extract(metadata, '$.hostProjectId') AS host_project_id
    FROM ai_sessions WHERE json_extract(metadata, '$.hostProjectId') IS NOT NULL
    ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`);
  const listProject = db.prepare(`
    SELECT id, title, provider, model, created_at, updated_at, json_extract(metadata, '$.hostProjectId') AS host_project_id
    FROM ai_sessions WHERE json_extract(metadata, '$.hostProjectId') = ?
    ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`);
  const toRecord = (row: Record<string, unknown>): HostSessionRecord => ({
    sessionId: String(row.id),
    hostProjectId: String(row.host_project_id),
    title: String(row.title ?? 'New conversation'),
    provider: String(row.provider),
    ...(row.model ? { model: String(row.model) } : {}),
    createdAt: epochMillis(row.created_at),
    updatedAt: epochMillis(row.updated_at),
  });
  return {
    exists: (sessionId) => Boolean(exists.get(sessionId)),
    list({ hostProjectId, offset, limit }) {
      const rows = hostProjectId ? listProject.all(hostProjectId, limit, offset) : listAll.all(limit, offset);
      return (rows as Array<Record<string, unknown>>).map(toRecord);
    },
    findByCreateRequest: (requestId) => (byRequest.get(requestId) as { id?: string } | undefined)?.id ?? null,
    initialPromptIdOf: (sessionId) => (initialPrompt.get(sessionId) as { prompt_id?: string | null } | undefined)?.prompt_id ?? null,
    providerOf: (sessionId) => (providerOf.get(sessionId) as { provider?: string | null } | undefined)?.provider ?? null,
  };
}

/** The create-record lookups the host runtime needs, over `ai_sessions` and `queued_prompts`. */
export function createSqliteCreateRequestDeps(db: SqliteDatabase): Required<Pick<HostRuntimeDeps,
  'findSessionByCreateRequest' | 'getCreateRequest' | 'listUnqueuedCreateRequests'>> {
  const index = createSqliteHostSessionIndex(db);
  const record = db.prepare(`SELECT json_extract(metadata, '$.createRequest') AS record FROM ai_sessions WHERE id = ?`);
  const unqueued = db.prepare(`
    SELECT s.id AS id, json_extract(s.metadata, '$.createRequest') AS record
    FROM ai_sessions s
    WHERE json_extract(s.metadata, '$.createRequest.initialPrompt.promptId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM queued_prompts q WHERE q.id = json_extract(s.metadata, '$.createRequest.initialPrompt.promptId')
      )`);
  const parse = (value: unknown): CreateRequestRecord | null => (parseObject(value) as CreateRequestRecord | undefined) ?? null;
  return {
    findSessionByCreateRequest: async (requestId) => index.findByCreateRequest(requestId),
    getCreateRequest: async (sessionId) => parse((record.get(sessionId) as { record?: string } | undefined)?.record),
    listUnqueuedCreateRequests: async () => (unqueued.all() as Array<{ id: string; record: string }>)
      .flatMap((row) => {
        const createRequest = parse(row.record);
        return createRequest ? [{ sessionId: row.id, createRequest }] : [];
      }),
  };
}

export interface HostBackendOptions {
  hostId: string;
  hostName: string;
  version: string;
  platform: string;
  epoch(): string;
  runtime: HostRuntime;
  queue: QueuedPromptStore;
  projects: ProjectRegistry;
  sessions: HostSessionIndex;
  transcript: TranscriptSource;
  commits: CommitNotifier;
  /** The decision broker and the kinds this host's providers can raise. Absent: no decisions on this host. */
  decisions?: { broker: HostDecisionPort; kinds: string[] };
  /**
   * The providers this host runs and their sign-in status. Absent: the host
   * advertises no providers and runs `claude-code` only.
   */
  providers?: ProviderStatusChecker;
}

/** Wire fields are omitted, never null. */
function reasonField(reason: string | null | undefined): { reason?: string } {
  return typeof reason === 'string' ? { reason } : {};
}

const DECISION_STATE_TEXT: Record<string, string> = {
  answered: 'already answered',
  declined: 'already declined',
  cancelled: 'cancelled',
  expired: 'expired',
  interrupted: 'interrupted when the host restarted',
  unknown: 'closed with an outcome nobody can confirm',
  unsupported: 'something this host cannot show; it was declined',
};

function boundedLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) return HOST_MAX_LIST_PAGE;
  return Math.min(Math.floor(limit), HOST_MAX_LIST_PAGE);
}

function offsetCursor(cursor: unknown): number {
  if (typeof cursor !== 'string') return 0;
  const value = Number.parseInt(cursor, 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new HostOperationError('invalidRequest', `${field} is required.`);
  return value;
}

export function createHostBackend(options: HostBackendOptions): HostBackend {
  const { runtime, projects, sessions, transcript } = options;

  /**
   * Refuse work for a provider the host's own check says is signed out.
   * `unknown` is accepted: Claude has no cheap check, and a failed check is
   * not proof of a sign-out. A provider this host does not run is left to the
   * runtime's `providerUnsupported`.
   */
  async function requireSignedIn(provider: string): Promise<void> {
    const status = await options.providers?.statusOf(provider);
    if (status && !status.installed) {
      throw new HostOperationError('providerUnsupported', `${provider} is not installed on this host.`, 'afterState', {
        provider,
        ...(status.detail ? { detail: status.detail } : {}),
      });
    }
    if (status?.signIn === 'notSignedIn') {
      throw new HostOperationError('providerNotSignedIn', `${provider} is not signed in on this host.`, 'afterState', {
        provider,
        ...(status.detail ? { detail: status.detail } : {}),
      });
    }
  }

  function requireSession(sessionId: unknown): string {
    const id = requireString(sessionId, 'sessionId');
    if (!sessions.exists(id)) throw new HostOperationError('unknownSession', 'This session does not exist on this host.');
    return id;
  }

  const decisions = options.decisions?.broker ?? null;

  function openDecisionCount(sessionId: string): number {
    return decisions ? decisions.listOpen(sessionId).length : 0;
  }

  /**
   * Waiting: an open decision is what the session needs next. Either the
   * running turn asked it, or no turn is running and a question outlived the
   * turn that asked (whatever that turn's outcome). A turn running for
   * another prompt is running.
   */
  function statusOf(sessionId: string, core: { status: HostSessionStatus; turn: { promptId: string } | null }): HostSessionStatus {
    const open = decisions ? decisions.listOpen(sessionId) : [];
    if (open.length === 0) return core.status;
    if (!core.turn) return 'waiting';
    return core.status === 'running' && open.some((d) => d.promptId === core.turn!.promptId) ? 'waiting' : core.status;
  }

  function sessionState(sessionId: string): BackendSessionState {
    const core = runtime.sessionState(sessionId);
    // A turn blocked on a person is waiting, not working.
    const status = statusOf(sessionId, core);
    return { ...core, status, sessionId, headSeq: transcript.headSeq(sessionId) };
  }

  function requireDecisions(): HostDecisionPort {
    if (!decisions) throw new HostOperationError('invalidRequest', 'This host raises no decisions.');
    return decisions;
  }

  function answerStatus(op: { sessionId: string; decisionId: string; answerId: string }): HostAnswerOperationStatus {
    const ids = { op: 'answerDecision' as const, sessionId: op.sessionId, decisionId: op.decisionId, answerId: op.answerId };
    const status = requireDecisions().getOperationStatus(op);
    switch (status.outcome) {
      case 'notRecorded': return { ...ids, outcome: 'notRecorded', ...(status.decisionState ? { decisionState: status.decisionState } : {}) };
      case 'unknown': return { ...ids, outcome: 'unknown', decisionState: 'unknown', ...reasonField(status.reason) };
      case 'closedWithoutThisAnswer': return { ...ids, outcome: 'closedWithoutThisAnswer', decisionState: status.decisionState, ...reasonField(status.reason) };
      default: return { ...ids, outcome: status.outcome, decisionState: status.decisionState } as HostAnswerOperationStatus;
    }
  }

  return {
    hostId: options.hostId,
    hostName: options.hostName,
    version: options.version,
    platform: options.platform,
    capabilities: [
      'transcript.v1', 'projects.register',
      ...(options.decisions ? ['decisions.v1'] : []),
      ...(options.providers ? ['providers.v1'] : []),
    ],
    epoch: options.epoch,
    transcript,
    hasSession: (sessionId) => sessions.exists(sessionId),
    getSessionState: (sessionId) => (sessions.exists(sessionId) ? sessionState(sessionId) : null),
    decisionKinds: options.decisions?.kinds ?? [],
    ...(options.providers ? {
      providers: options.providers.names,
      listProviders: async () => ({ providers: await options.providers!.statusAll() }),
    } : {}),

    listDecisions(sessionId): HostDecisionRecord[] {
      if (!decisions) return [];
      return decisions.listOpen(sessionId).map((summary) => ({
        decisionId: summary.decisionId,
        kind: summary.kind,
        title: summary.title,
        promptId: summary.promptId,
        state: summary.state,
        openedAt: summary.openedAt,
        bodyBytes: summary.bodyBytes,
        ...(summary.request !== undefined ? { request: summary.request } : {}),
      }));
    },

    async answerDecision(request): Promise<HostAnswerDecisionResult> {
      const broker = requireDecisions();
      const sessionId = requireSession(request.sessionId);
      const decisionId = requireString(request.decisionId, 'decisionId');
      const answerId = requireString(request.answerId, 'answerId');
      const answer = request.answer;
      if (!answer || (answer.type !== 'decline' && !(answer.type === 'answer' && 'value' in answer))) {
        throw new HostOperationError('invalidRequest', 'answer must be { type: "answer", value } or { type: "decline" }.');
      }
      const result = await broker.answerDecision({ sessionId, decisionId, answerId, answer });
      if (result.ok) {
        const base = { decisionId: result.decisionId, answerId: result.answerId };
        if (result.outcome === 'applied') return { outcome: 'applied', state: result.state, ...base, ...(result.duplicate ? { duplicate: true as const } : {}) };
        if (result.outcome === 'appliedUnknown') return { outcome: 'appliedUnknown', state: 'unknown', ...base, ...reasonField(result.reason), ...(result.duplicate ? { duplicate: true as const } : {}) };
        return { outcome: 'appliedUnconfirmed', state: result.state, ...base, ...reasonField(result.reason) };
      }
      switch (result.code) {
        case 'decisionClosed':
          throw new HostOperationError('decisionClosed', `This decision was ${DECISION_STATE_TEXT[result.state] ?? result.state}.`, 'never', { state: result.state, ...reasonField(result.reason) });
        case 'answerInFlight':
          throw new HostOperationError('answerInFlight', result.byThisAnswer ? 'This answer is being delivered.' : 'Another answer is being delivered.', 'afterState', { byThisAnswer: result.byThisAnswer });
        case 'answerRejected':
          throw new HostOperationError('answerRejected', result.detail, result.retry, { detail: result.detail });
        default:
          throw new HostOperationError('decisionNotFound', 'This session has no such decision.', 'never');
      }
    },

    async getDecision(request): Promise<HostDecisionDetail> {
      const broker = requireDecisions();
      const sessionId = requireSession(request.sessionId);
      const found = broker.getDecision(sessionId, requireString(request.decisionId, 'decisionId'));
      if (!found.ok) {
        if (found.code === 'decisionTooLarge') {
          throw new HostOperationError('decisionTooLarge', 'This decision is too large to send whole; answer it from its preview.', 'never', { bodyBytes: found.bodyBytes, limitBytes: found.limitBytes });
        }
        throw new HostOperationError('decisionNotFound', 'This session has no such decision.', 'never');
      }
      const d = found.decision;
      return {
        decisionId: d.decisionId, sessionId: d.sessionId, promptId: d.promptId, provider: d.provider, kind: d.kind, title: d.title,
        state: d.state, openedAt: d.openedAt, bodyBytes: d.bodyBytes, request: d.request,
        ...(d.closeReason !== null ? { closeReason: d.closeReason } : {}),
        ...(d.closedAt !== null ? { closedAt: d.closedAt } : {}),
      };
    },

    listQueue(request): HostListQueueResult {
      const offset = offsetCursor(request.cursor);
      // The order the queue runs in, the same one `sessionState.queue` shows.
      const pending = runtime.listPending(request.sessionId);
      const page = pending.slice(offset, offset + HOST_MAX_LIST_PAGE);
      const next = offset + page.length;
      return {
        queue: page.map((row) => ({ promptId: row.id, queuedAt: row.createdAt })),
        ...(next < pending.length ? { nextCursor: String(next) } : {}),
      };
    },

    async listProjects(request) {
      const { projects: page, nextCursor } = projects.list(typeof request.cursor === 'string' ? request.cursor : undefined, HOST_MAX_LIST_PAGE);
      return {
        projects: page.map((project) => ({ projectId: project.projectId, name: project.name, path: project.path })),
        ...(nextCursor ? { nextCursor } : {}),
      };
    },

    async registerProject(request) {
      const inputPath = requireString(request.path, 'path');
      try {
        const { project, created } = projects.register(inputPath);
        return { projectId: project.projectId, created };
      } catch (error) {
        if (error instanceof ProjectPathError) throw new HostOperationError('notADirectory', error.message, 'never', { problem: error.problem });
        throw error;
      }
    },

    async listSessions(request) {
      const limit = boundedLimit(request.limit);
      const offset = offsetCursor(request.cursor);
      const records = sessions.list({ ...(request.projectId ? { hostProjectId: request.projectId } : {}), offset, limit: limit + 1 });
      const page = records.slice(0, limit);
      const summaries: HostSessionSummary[] = page.map((record) => {
        const state = runtime.sessionState(record.sessionId);
        return {
          sessionId: record.sessionId,
          projectId: record.hostProjectId,
          title: record.title,
          provider: record.provider,
          ...(record.model ? { model: record.model } : {}),
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          status: statusOf(record.sessionId, state),
          openDecisions: openDecisionCount(record.sessionId),
          queued: state.queueTotal,
        };
      });
      return { sessions: summaries, ...(records.length > limit ? { nextCursor: String(offset + limit) } : {}) };
    },

    async createSession(request) {
      const requestId = requireString(request.requestId, 'requestId');
      const project = projects.get(requireString(request.projectId, 'projectId'));
      if (!project) throw new HostOperationError('unknownProject', 'This project is not registered on this host.');
      if (request.initialPrompt && typeof request.initialPrompt.text !== 'string') {
        throw new HostOperationError('invalidRequest', 'initialPrompt.text must be a string.');
      }
      const provider = requireString(request.provider, 'provider');
      // A repeat of a recorded create returns what was recorded, whatever the sign-in is now.
      if (!sessions.findByCreateRequest(requestId)) await requireSignedIn(provider);
      return runtime.createHostSession({
        requestId,
        workspacePath: project.path,
        hostProjectId: project.projectId,
        provider,
        ...(request.model ? { model: request.model } : {}),
        ...(request.mode ? { mode: request.mode } : {}),
        ...(request.initialPrompt ? { initialPrompt: request.initialPrompt } : {}),
      });
    },

    async submitPrompt(request) {
      const sessionId = requireSession(request.sessionId);
      const promptId = requireString(request.promptId, 'promptId');
      // Reserved for the prompt an answer is delivered as: a client prompt with
      // such an id would take the queue row that answer needs.
      if (promptId.startsWith(ANSWER_PROMPT_PREFIX)) {
        throw new HostOperationError('invalidRequest', `promptId must not start with "${ANSWER_PROMPT_PREFIX}"; the host keeps those ids for answers delivered as prompts.`);
      }
      if (typeof request.text !== 'string') throw new HostOperationError('invalidRequest', 'text must be a string.');
      // A repeat of an accepted prompt reports its status, whatever the sign-in is now.
      if (!runtime.promptStatus(sessionId, promptId)) {
        const provider = sessions.providerOf?.(sessionId);
        if (provider) await requireSignedIn(provider);
      }
      return runtime.submitPrompt({ sessionId, promptId, text: request.text, ...(request.options ? { options: request.options } : {}) });
    },

    async cancelPrompt(request) {
      return runtime.cancelPrompt({ sessionId: requireSession(request.sessionId), promptId: requireString(request.promptId, 'promptId') });
    },

    async stop(request) {
      return runtime.stopPrompt({ sessionId: requireSession(request.sessionId), promptId: requireString(request.promptId, 'promptId') });
    },

    async getOperationStatus(request) {
      const results: HostOperationStatus[] = request.ops.map((op) => {
        if (op?.op === 'createSession' && typeof op.requestId === 'string') {
          const sessionId = sessions.findByCreateRequest(op.requestId);
          if (!sessionId) return { op: 'createSession', requestId: op.requestId, recorded: false };
          // As the create reply says it: a create with an initial prompt names it.
          const initialPromptId = sessions.initialPromptIdOf?.(sessionId) ?? null;
          return { op: 'createSession', requestId: op.requestId, recorded: true, sessionId, ...(initialPromptId ? { initialPromptId } : {}) };
        }
        if (op?.op === 'submitPrompt' && typeof op.sessionId === 'string' && typeof op.promptId === 'string') {
          const status = runtime.promptStatus(op.sessionId, op.promptId);
          return status ? { op: 'submitPrompt', sessionId: op.sessionId, promptId: op.promptId, recorded: true, status } : { op: 'submitPrompt', sessionId: op.sessionId, promptId: op.promptId, recorded: false };
        }
        if (op?.op === 'answerDecision' && typeof op.sessionId === 'string' && typeof op.decisionId === 'string' && typeof op.answerId === 'string') {
          return answerStatus(op);
        }
        throw new HostOperationError('invalidRequest', 'Each op must be createSession with a requestId, submitPrompt with a sessionId and promptId, or answerDecision with a sessionId, decisionId and answerId.');
      });
      return { results };
    },

    onSessionStateChanged(cb) {
      const offRuntime = runtime.onSessionStateChange(cb);
      // Every committed decision change moves `decisions` (and maybe `status`).
      const offDecisions = decisions?.subscribe((change) => cb(change.sessionId)) ?? (() => {});
      return () => { offRuntime(); offDecisions(); };
    },
    onTranscriptCommitted: (cb) => options.commits.subscribe(cb),
  };
}
