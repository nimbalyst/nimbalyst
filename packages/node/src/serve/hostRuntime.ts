/**
 * The local host's runtime: host session operations over the shared turn
 * executor (`turnExecutor.ts`).
 *
 * Every operation here is decided by durable state, so a repeat with the same
 * id after a lost reply returns the recorded outcome:
 *
 *  - A create records its request id and its initial prompt in the session's
 *    metadata, in the same insert as the row. The initial prompt is then an
 *    ordinary pending row, queued before any follow-up is accepted, and
 *    recovery queues it if the previous process stopped before it did.
 *  - A prompt is accepted once per promptId, by the queue's primary key.
 *  - A stop is recorded before the runner is reached, and only for the prompt
 *    that is running.
 *
 * The sandbox `serve` route (`serveRuntime.ts`) does none of this: its create
 * claim is bound to an index socket and confirmed only after it answers, so it
 * runs its initial prompt directly and never offers it to the pending queue.
 */

import type {
  HostCreateSessionResult,
  HostLastTurn,
  HostPromptOptions,
  HostPromptStatus,
  HostQueueEntry,
  HostSessionStatus,
  HostSubmitPromptResult,
} from '@nimbalyst/collab-protocol';
import { HostOperationError } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import type { DecisionSink } from '@nimbalyst/runtime/ai/server/decisionSink';
import type { Logger } from './log.js';
import {
  CANCELLED_BEFORE_RUN,
  INTERRUPTED_PREFIX,
  STOPPED_BY_USER,
  type PendingPrompt,
  type QueueRowRecord,
  type QueuedPromptStore,
} from './queuedPrompts.js';
import { createTurnExecutor, type ExecutorSync, type RunTurnInput } from './turnExecutor.js';

/** The local host's session insert: one row, with its metadata, in one write. */
export interface HostSessionInsert {
  /** The host's own directory for the project. Becomes the session's `workspaceId`. */
  projectId: string;
  provider: string;
  model?: string;
  hostDeviceId: string;
  /** Written with the session row, in the same insert. */
  metadata: Record<string, unknown>;
  /** The session's stored mode, the default for every turn without its own `options.mode`. Absent: agent. */
  mode?: 'planning' | 'agent' | 'auto';
}

/**
 * What a host session create records in the session's metadata, in the same
 * insert as the row: the request id (the create dedupe) and the initial prompt
 * (so recovery can queue it if the host stopped before it did).
 */
export interface CreateRequestRecord {
  requestId: string;
  initialPrompt?: { promptId: string; text: string; options?: HostPromptOptions; createdAt: number };
}

export interface HostCreateInput {
  requestId: string;
  /** The host's own directory for the project. The session's workspace and the agent's cwd. */
  workspacePath: string;
  /** The opaque `prj_` id, kept in metadata so listings can file the session. */
  hostProjectId: string;
  provider: string;
  model?: string;
  mode?: 'planning' | 'agent' | 'auto';
  initialPrompt?: { text: string; options?: HostPromptOptions };
}

export interface HostSessionStateCore {
  status: HostSessionStatus;
  turn: { promptId: string; startedAt: number } | null;
  queue: HostQueueEntry[];
  queueTotal: number;
  lastTurn: HostLastTurn | null;
}

export interface HostRuntimeDeps {
  /** The host's id, recorded as the session's host device. */
  hostId: string;
  queue: QueuedPromptStore;
  log: Logger;
  now?: () => number;
  /** Publication of execution and queue state. Absent: nothing is published (a local host has no sync). */
  sync?: ExecutorSync;
  createSession(input: HostSessionInsert): Promise<{ id: string }>;
  /** The session's registered project id: non-null exactly when this host owns the session. */
  getSessionProjectId(sessionId: string): Promise<string | null>;
  /** The agent's cwd for a session, or null. Re-read per drain: a project removed from the registry stops running. */
  resolveSessionWorkspace(sessionId: string): Promise<string | null>;
  /** The session created for a `createSession` request id, from durable state. */
  findSessionByCreateRequest(requestId: string): Promise<string | null>;
  /** The create record in a session's metadata, or null. */
  getCreateRequest(sessionId: string): Promise<CreateRequestRecord | null>;
  /** Every create record whose initial prompt has no queue row, for startup recovery. */
  listUnqueuedCreateRequests(): Promise<Array<{ sessionId: string; createRequest: CreateRequestRecord }>>;
  runTurn(input: RunTurnInput): Promise<{ error?: string }>;
  noteFailed?(sessionId: string, prompt: string, error: string): Promise<void>;
  noteInterrupted?(sessionId: string, prompt: string): Promise<void>;
  flushTranscripts?(timeoutMs?: number): Promise<number>;
  /** Providers a session can be created with and run on. Absent: `claude-code` only. */
  providers?: string[];
  /**
   * The provider stored on a session's row. When given, each turn runs on it
   * (passed to `runTurn`), and a session whose provider this host does not
   * run is neither drained nor given new prompts; its row and queue are left
   * as they are.
   */
  getSessionProvider?(sessionId: string): Promise<string | null>;
  /** The sink for one turn's decisions, passed through to the provider. */
  decisionSinkForTurn?(sessionId: string, promptId: string): DecisionSink;
  /**
   * Wait for the turn's decisions to close: a delivery in progress finishes,
   * an unrecorded outcome is retried, and what is still open closes as
   * cancelled. Runs before the next turn starts and before state reports the
   * turn ended.
   */
  finishTurnDecisions?(sessionId: string, promptId: string): Promise<void>;
  /**
   * Pending prompts that carry answers to questions whose turn had ended,
   * oldest answer first. They run ahead of the session's other pending
   * prompts: the agent asked and is waiting on them.
   */
  answerPromptsFirst?(sessionId: string): string[];
  /**
   * A prompt's turn is starting: called after its row is claimed and the stop
   * check passed, right before the runner. The local host closes questions
   * the person skipped by sending it.
   */
  onTurnStarting?(sessionId: string, promptId: string): void;
}

/**
 * The queue as the local host drains it: answers given after their turn
 * ended run first, every other row in acceptance order.
 */
function answersFirst(queue: QueuedPromptStore, first: (sessionId: string) => string[]): QueuedPromptStore {
  return {
    ...queue,
    listPending(sessionId) {
      const pending = queue.listPending(sessionId);
      const ids = first(sessionId);
      if (ids.length === 0) return pending;
      const rank = new Map(ids.map((id, i) => [id, i]));
      const answers = pending.filter((row) => rank.has(row.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
      return [...answers, ...pending.filter((row) => !rank.has(row.id))];
    },
  };
}

type SubmitInput = { sessionId: string; promptId: string; text: string; options?: HostPromptOptions };
type PromptRef = { sessionId: string; promptId: string };

export interface HostRuntime {
  /**
   * Queue every create the previous process recorded but did not queue, then
   * fail interrupted turns and drive pending rows.
   */
  recoverPersistedQueue(): Promise<void>;
  stopIntake(): void;
  /** Stop every turn, including one still starting with no cancel handle. */
  cancelAll(): Promise<void>;
  idle(): Promise<void>;

  createHostSession(input: HostCreateInput): Promise<HostCreateSessionResult>;
  submitPrompt(input: { sessionId: string; promptId: string; text: string; options?: HostPromptOptions }): Promise<HostSubmitPromptResult>;
  cancelPrompt(input: { sessionId: string; promptId: string }): Promise<{ status: HostPromptStatus }>;
  /** Stops only the named prompt, and only while it is the one running and its outcome is not yet decided. */
  stopPrompt(input: { sessionId: string; promptId: string }): Promise<{ stopped: boolean; status: HostPromptStatus }>;
  /** The stored status of a prompt in a session, or null when it was never accepted there. */
  promptStatus(sessionId: string, promptId: string): HostPromptStatus | null;
  sessionState(sessionId: string): HostSessionStateCore;
  /** A session's pending prompts in the order they will run (answers first), as `sessionState.queue` lists them. */
  listPending(sessionId: string): PendingPrompt[];
  /** A prompt was queued outside `submitPrompt` (an answer delivered as a prompt): publish and run it. */
  promptQueued(sessionId: string): void;
  /** Status, turn or queue changed for a session. */
  onSessionStateChange(cb: (sessionId: string) => void): () => void;
}

/** How a stored queue row reads on the wire. */
export function promptStatusOf(row: Pick<QueueRowRecord, 'status' | 'errorMessage'>): HostPromptStatus {
  switch (row.status) {
    case 'pending': return 'queued';
    case 'executing': return 'running';
    case 'completed': return 'completed';
    default:
      if (row.errorMessage === CANCELLED_BEFORE_RUN || row.errorMessage === STOPPED_BY_USER) return 'cancelled';
      if (row.errorMessage?.startsWith(INTERRUPTED_PREFIX)) return 'interrupted';
      return 'failed';
  }
}

const STATE_QUEUE_INLINE = 50;

const HOST_PROVIDER = 'claude-code';

/** No sync on a local host. `retryable: false` tells the publish-outcome warnings not to report it. */
const UNPUBLISHED: ExecutorSync = {
  pushChange: async () => ({ published: false, reason: 'local host without sync', retryable: false }),
};

/**
 * The queue id a create's initial prompt is recorded under, derived from the
 * request id so a repeat of the create names the same prompt.
 */
function initialPromptId(requestId: string): string {
  return `request:${requestId}`;
}

export function createHostRuntime(deps: HostRuntimeDeps): HostRuntime {
  const now = deps.now ?? Date.now;
  const providers = deps.providers ?? [HOST_PROVIDER];
  /** Each session's stored provider, read by its drain's workspace lookup. */
  const drainProviders = new Map<string, string>();

  /** The session's provider and whether this host runs it. A row with none is `claude-code`, as before. */
  async function sessionProvider(sessionId: string): Promise<{ provider: string; supported: boolean } | null> {
    if (!deps.getSessionProvider) return null;
    const provider = (await deps.getSessionProvider(sessionId)) ?? HOST_PROVIDER;
    return { provider, supported: providers.includes(provider) };
  }
  /** Orders concurrent creates for one request id. It orders work; it never answers by itself. */
  const inFlightCreates = new Map<string, Promise<unknown>>();
  const queue = deps.answerPromptsFirst ? answersFirst(deps.queue, deps.answerPromptsFirst) : deps.queue;

  const executor = createTurnExecutor({
    sync: deps.sync ?? UNPUBLISHED,
    queue,
    log: deps.log,
    now,
    runTurn(input) {
      // Resolved by this drain's workspace lookup, so the runner is reached
      // with no await between the executor's stop check and its start. A row's
      // provider never changes.
      const provider = drainProviders.get(input.sessionId);
      if (provider || !deps.getSessionProvider) return deps.runTurn(provider ? { ...input, provider } : input);
      return sessionProvider(input.sessionId).then((stored) => deps.runTurn(stored ? { ...input, provider: stored.provider } : input));
    },
    async resolveWorkspacePath(sessionId) {
      const stored = await sessionProvider(sessionId);
      if (stored) drainProviders.set(sessionId, stored.provider);
      if (stored && !stored.supported) {
        // Left queued, not failed: the provider may come back to this host.
        deps.log('drain-skipped', { sessionId, reason: `this host does not run ${stored.provider} sessions` });
        return null;
      }
      const workspace = await deps.resolveSessionWorkspace(sessionId);
      if (!workspace) deps.log('drain-skipped', { sessionId, reason: 'the session has no registered project on this host' });
      return workspace;
    },
    flushTranscripts: deps.flushTranscripts,
    noteFailed: deps.noteFailed,
    noteInterrupted: deps.noteInterrupted,
    // The executor asks for the turn's sink right before it starts the runner,
    // after the claim and the stop check, so that is where a turn starts.
    decisionSinkForTurn: deps.decisionSinkForTurn
      ? (sessionId, promptId) => {
        deps.onTurnStarting?.(sessionId, promptId);
        return deps.decisionSinkForTurn!(sessionId, promptId);
      }
      : undefined,
    finishTurnDecisions: deps.finishTurnDecisions,
  });

  /**
   * Queue a session's initial prompt if its create record has one and the
   * queue has no row for it yet. Called before any follow-up is accepted, so
   * the initial prompt is always accepted first, and by recovery for a create
   * the previous process did not finish.
   */
  function offerInitialPrompt(sessionId: string, record: CreateRequestRecord | null): boolean {
    const initial = record?.initialPrompt;
    if (!initial || deps.queue.get(initial.promptId)) return false;
    return deps.queue.offer({
      id: initial.promptId,
      sessionId,
      prompt: initial.text,
      createdAt: initial.createdAt,
      ...(initial.options ? { options: initial.options } : {}),
    });
  }

  async function requireHostedSession(sessionId: string): Promise<void> {
    if (!await deps.getSessionProjectId(sessionId)) throw new HostOperationError('unknownSession', 'This session does not exist on this host.');
  }

  function requirePromptStatus(sessionId: string, promptId: string): HostPromptStatus {
    const row = deps.queue.get(promptId);
    if (!row || row.sessionId !== sessionId) throw new HostOperationError('unknownPrompt', 'This host has no record of that prompt in this session.');
    return promptStatusOf(row);
  }

  /**
   * An operation admitted before intake stopped still writes (an insert, an
   * offer, a stop) after its lookups. Tracked, so `idle`, and so shutdown,
   * waits for it inside the shutdown deadline before the database closes.
   */
  function admit<A, R>(op: (input: A) => Promise<R>): (input: A) => Promise<R> {
    return (input) => executor.track(op(input));
  }

  function refuseWhileStopping(): void {
    if (executor.isIntakeStopped()) throw new HostOperationError('shuttingDown', 'The host is shutting down.', 'sameId');
  }

  return {
    async recoverPersistedQueue(): Promise<void> {
      // A create the previous process recorded but did not queue: its initial
      // prompt never started, so queueing it now is not a replay. Queued
      // before anything drains, so it runs before any follow-up.
      for (const { sessionId, createRequest } of await deps.listUnqueuedCreateRequests()) {
        if (offerInitialPrompt(sessionId, createRequest)) {
          deps.log('initial-prompt-recovered', { sessionId, promptId: createRequest.initialPrompt?.promptId });
        }
      }
      await executor.recoverPersistedQueue();
    },

    stopIntake: () => executor.stopIntake(),
    cancelAll: () => executor.cancelAll(),
    idle: () => executor.idle(),

    createHostSession: admit(async (input: HostCreateInput): Promise<HostCreateSessionResult> => {
      refuseWhileStopping();
      // Concurrent duplicates in one process run one at a time, in arrival
      // order: each caller takes its place in the chain before waiting, and
      // does the durable lookup only when its turn comes. So when an earlier
      // attempt fails, the next one creates and every later one finds it. The
      // map orders work; it never answers by itself.
      const previous = inFlightCreates.get(input.requestId) ?? Promise.resolve();

      const work = previous.catch(() => {}).then(async (): Promise<HostCreateSessionResult> => {
        const promptId = input.initialPrompt ? initialPromptId(input.requestId) : undefined;
        const existing = await deps.findSessionByCreateRequest(input.requestId);
        // A repeat of a recorded create returns what was recorded, even after
        // its provider left this host; only a new create is checked.
        if (!existing && !providers.includes(input.provider)) {
          throw new HostOperationError('providerUnsupported', `This host runs ${providers.join(' and ')} sessions.`);
        }
        if (existing) {
          // A create the previous process recorded but did not finish queueing
          // is completed here too, not only by recovery.
          if (offerInitialPrompt(existing, await deps.getCreateRequest(existing))) {
            executor.stateChanged(existing);
            void executor.drive(existing);
          }
          return { sessionId: existing, created: false, ...(promptId ? { initialPromptId: promptId } : {}) };
        }
        const createRequest: CreateRequestRecord = {
          requestId: input.requestId,
          ...(input.initialPrompt && promptId ? {
            initialPrompt: {
              promptId,
              text: input.initialPrompt.text,
              ...(input.initialPrompt.options ? { options: input.initialPrompt.options } : {}),
              createdAt: now(),
            },
          } : {}),
        };
        // The row and its create record are one insert: after it, a repeat of
        // this request id finds this session, and recovery can queue the
        // initial prompt if we stop before the offer below.
        const session = await deps.createSession({
          projectId: input.workspacePath,
          provider: input.provider,
          model: input.model,
          hostDeviceId: deps.hostId,
          ...(input.mode ? { mode: input.mode } : {}),
          metadata: { createRequest, hostProjectId: input.hostProjectId },
        });
        deps.log('session-created', { requestId: input.requestId, sessionId: session.id, route: 'host' });
        if (offerInitialPrompt(session.id, createRequest)) {
          executor.stateChanged(session.id);
          void executor.drive(session.id);
        }
        return { sessionId: session.id, created: true, ...(promptId ? { initialPromptId: promptId } : {}) };
      });
      inFlightCreates.set(input.requestId, work);
      try {
        return await work;
      } finally {
        if (inFlightCreates.get(input.requestId) === work) inFlightCreates.delete(input.requestId);
      }
    }),

    submitPrompt: admit(async (input: SubmitInput): Promise<HostSubmitPromptResult> => {
      refuseWhileStopping();
      await requireHostedSession(input.sessionId);
      // A repeat of an accepted prompt reports it; a new prompt for a session
      // whose provider this host no longer runs is refused.
      const recorded = deps.queue.get(input.promptId);
      if (!recorded || recorded.sessionId !== input.sessionId) {
        const stored = await sessionProvider(input.sessionId);
        if (stored && !stored.supported) {
          throw new HostOperationError('providerUnsupported', `This host does not run ${stored.provider} sessions.`);
        }
      }
      // The initial prompt is accepted before any follow-up, even one whose
      // create has not finished queueing it yet.
      const initialOffered = offerInitialPrompt(input.sessionId, await deps.getCreateRequest(input.sessionId));
      // One execution per promptId, decided by the primary key.
      const accepted = deps.queue.offer({
        id: input.promptId,
        sessionId: input.sessionId,
        prompt: input.text,
        createdAt: now(),
        ...(input.options ? { options: input.options } : {}),
      });
      const row = deps.queue.get(input.promptId);
      if (!row) throw new Error(`prompt ${input.promptId} was neither stored nor found`);
      if (row.sessionId !== input.sessionId) {
        throw new HostOperationError('promptIdConflict', 'This prompt id belongs to another session.');
      }
      if (accepted || initialOffered) {
        deps.log('prompts-queued', { sessionId: input.sessionId, count: 1, route: 'host' });
        executor.stateChanged(input.sessionId);
        void executor.drive(input.sessionId);
      }
      return { promptId: input.promptId, status: promptStatusOf(row), duplicate: !accepted };
    }),

    cancelPrompt: admit(async (input: PromptRef): Promise<{ status: HostPromptStatus }> => {
      await requireHostedSession(input.sessionId);
      if (deps.queue.cancelPending(input.sessionId, input.promptId, CANCELLED_BEFORE_RUN)) {
        executor.stateChanged(input.sessionId);
        void executor.publishQueue(input.sessionId);
        return { status: 'cancelled' };
      }
      // Nothing changed: report what the row really is, so a duplicate of a
      // cancel that already succeeded reads `cancelled` and a running one reads
      // `running` (the client then offers stop).
      return { status: requirePromptStatus(input.sessionId, input.promptId) };
    }),

    stopPrompt: admit(async (input: PromptRef): Promise<{ stopped: boolean; status: HostPromptStatus }> => {
      await requireHostedSession(input.sessionId);
      // Only the prompt the client saw running, and only while its outcome is
      // still open. A delayed or duplicate stop for a turn that already ended
      // must not end the next one, and a stop that arrives after the stream
      // finished must not rewrite a completed turn as cancelled. The executor
      // records the stop before it reaches the runner.
      // The recorded stop (the prompt's row, failed as stopped by the user)
      // is also what tells the decision broker to close this turn's
      // questions instead of keeping them for a later answer.
      if (!await executor.stopTurn(input.sessionId, { promptId: input.promptId, record: true })) {
        return { stopped: false, status: requirePromptStatus(input.sessionId, input.promptId) };
      }
      deps.log('turn-stopped', { sessionId: input.sessionId, promptId: input.promptId });
      executor.stateChanged(input.sessionId);
      return { stopped: true, status: 'cancelled' };
    }),

    promptStatus(sessionId: string, promptId: string): HostPromptStatus | null {
      const row = deps.queue.get(promptId);
      if (!row || row.sessionId !== sessionId) return null;
      return promptStatusOf(row);
    },

    sessionState(sessionId: string): HostSessionStateCore {
      const turn = executor.activeTurn(sessionId);
      const pending = queue.listPending(sessionId);
      const last = deps.queue.lastFinishedTurn(sessionId);
      const lastTurn: HostLastTurn | null = last ? (() => {
        const status = promptStatusOf(last);
        const outcome = status === 'completed' || status === 'cancelled' || status === 'interrupted' ? status : 'failed';
        return {
          promptId: last.id,
          outcome,
          endedAt: last.completedAt ?? 0,
          ...(outcome === 'failed' && last.errorMessage ? { error: last.errorMessage } : {}),
        };
      })() : null;
      let status: HostSessionStatus = 'idle';
      if (turn) status = 'running';
      else if (lastTurn?.outcome === 'interrupted') status = 'interrupted';
      else if (lastTurn?.outcome === 'failed') status = 'failed';
      return {
        status,
        turn,
        queue: pending.slice(0, STATE_QUEUE_INLINE).map((row) => ({ promptId: row.id, queuedAt: row.createdAt })),
        queueTotal: pending.length,
        lastTurn,
      };
    },

    listPending: (sessionId) => queue.listPending(sessionId),

    promptQueued(sessionId: string): void {
      executor.stateChanged(sessionId);
      void executor.drive(sessionId);
    },

    onSessionStateChange: (cb) => executor.onSessionStateChange(cb),
  };
}
