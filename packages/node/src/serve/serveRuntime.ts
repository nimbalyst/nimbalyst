/**
 * The `serve` decision layer: what to do when a request, an index broadcast or
 * a control message arrives.
 *
 * Everything it touches is injected -- the sync provider, git, the session
 * factory, the turn runner, the clock. That is not test decoration: the desktop
 * responder this replaces (`MobileSyncHandler`) is welded to BrowserWindow
 * lookups and could only ever be exercised against a live Electron app, which
 * is why its request-routing bugs were only ever found by hand. This one runs
 * end to end in a unit test with no socket, no git and no `claude` binary.
 *
 * Two rules that are easy to get backwards:
 *
 *  - The session's published `projectId` is the REQUESTER's workspace path, not
 *    this node's checkout directory. The desktop groups sessions by that value;
 *    publishing `/workspace/repo` would file every remote session under a
 *    project the user does not have. The checkout directory is the agent's cwd
 *    and nothing else.
 *  - git only runs when the session is created. A queued follow-up turn reuses
 *    the tree as the previous turn left it -- `checkout -B <branch> FETCH_HEAD`
 *    before every turn would silently discard the agent's uncommitted work.
 *
 * Running prompts (the per-session drain, one turn, stop, recovery, shutdown)
 * is the shared turn executor in `turnExecutor.ts`; the local host's adapter
 * over the same executor is `hostRuntime.ts`. This file is the sandbox route's
 * adapter: create requests, index broadcasts and control messages.
 */

import type {
  CreateSessionRequest,
  CreateSessionResponse,
  SessionChange,
  PushChangeOutcome,
  SessionControlMessage,
  SyncedQueuedPrompt,
} from '@nimbalyst/runtime/sync/types';
import type { Logger } from './log.js';
import type { QueuedPromptStore } from './queuedPrompts.js';
import { findWorkspace, type WorkspaceMapping } from './workspaces.js';
import type { CheckoutOutcome } from './repoCheckout.js';
import { createTurnExecutor, type RunTurnInput, type TurnExecutor } from './turnExecutor.js';

export type { RunTurnInput, TurnControl } from './turnExecutor.js';

/** The slice of `SyncProvider` this runtime actually uses. */
export interface ServeSyncProvider {
  sendSessionControlMessage?(message: SessionControlMessage): Promise<void>;
  pushChange(sessionId: string, change: SessionChange): void | Promise<void | PushChangeOutcome>;
  sendCreateSessionResponse?(response: CreateSessionResponse): Promise<void>;
}

export interface CreateSessionInput {
  /** The REQUESTER's workspace path. Becomes the session's `workspaceId`. */
  projectId: string;
  provider: string;
  model?: string;
  sessionType?: string;
  agentRole?: string;
  parentSessionId?: string;
  hostDeviceId: string;
}

export interface CreatedSession {
  id: string;
}

export interface ServeRuntimeDeps {
  /** This node's announced device id; targeted requests carry it. */
  deviceId: string;
  sync: ServeSyncProvider;
  /** Re-read per request so the desktop can map a new project without a restart. */
  loadWorkspaces(): WorkspaceMapping[];
  ensureCheckout(mapping: WorkspaceMapping): Promise<CheckoutOutcome>;
  /**
   * The canonical checkout directory for a mapping, or a throw if it is not
   * confined to the configured root.
   *
   * Applied on EVERY path that produces a working directory, including queued
   * follow-up turns, which run no git at all. The workspaces file is re-read
   * from disk on every request, so a mapping that was safe when the session was
   * created is not necessarily the mapping in force when its next prompt runs.
   */
  confineCheckout(mapping: WorkspaceMapping): string;
  createSession(input: CreateSessionInput): Promise<CreatedSession>;
  /** The session's `workspaceId`, or null when this node does not host it. */
  getSessionProjectId(sessionId: string): Promise<string | null>;
  workspaceContext?(workspacePath: string): Promise<Record<string, unknown>>;
  runTurn(input: RunTurnInput): Promise<{ error?: string }>;
  queue: QueuedPromptStore;
  log: Logger;
  now?: () => number;

  /**
   * Monotonic counter that changes whenever the index socket is replaced.
   *
   * The server binds a create-session claim to the SOCKET that received the
   * broadcast. A reconnect between claiming and answering (the twelve-minute
   * credential rotation is the common one) means our response goes out on a
   * socket the server does not associate with the claim: it rejects the
   * response and tells the requester the host vanished -- while we happily run
   * the prompt anyway, producing a turn nobody is listening to.
   */
  connectionGeneration(): number;

  /**
   * Wait for transcript rows to reach the session room. Returns the number
   * still unpublished when the bound expired.
   */
  flushTranscripts?(timeoutMs?: number): Promise<number>;

  /** Preparation failures must be visible even when no provider was started. */
  noteFailed?(sessionId: string, prompt: string, error: string): Promise<void>;

  /** Record that an interrupted turn was abandoned, in the session's own transcript. */
  noteInterrupted?(sessionId: string, prompt: string): Promise<void>;
}

/** The `queuedPrompts` shape as it arrives on an index entry. */
export interface IndexEntryQueue {
  queuedPrompts?: SyncedQueuedPrompt[];
}

export interface ServeRuntime {
  handleCreateSessionRequest(request: CreateSessionRequest): Promise<void>;
  handleIndexChange(sessionId: string, entry: IndexEntryQueue): Promise<void>;
  handleSessionControlMessage(message: SessionControlMessage): Promise<void>;
  /**
   * Resolve work the previous process left behind: pending rows are driven,
   * rows interrupted mid-execution are failed rather than replayed.
   */
  recoverPersistedQueue(): Promise<void>;
  /** Refuse new work. Already-running turns keep going. */
  stopIntake(): void;
  /** Interrupt every streaming turn. */
  cancelAll(): Promise<void>;
  /** Resolves once every in-flight drain has settled and transcripts are flushed. */
  idle(): Promise<void>;
}

const DEFAULT_PROVIDER = 'claude-code';

/**
 * The queue id an initial prompt is recorded under.
 *
 * De-duplication is by IDENTITY and nothing else. An earlier version matched a
 * queued prompt against the request's text within sixty seconds, which is wrong
 * in both directions: a copy that arrives late runs a second time, and a user
 * who deliberately sends the same prompt twice in a minute gets silently
 * ignored. Text is not identity and a clock is not a fact about the submission.
 *
 * The initial prompt is written here as `completed` when the session is created,
 * so a queued row carrying this id is skipped forever, and every other id runs.
 */
function initialSubmissionId(requestId: string): string {
  return `request:${requestId}`;
}

export function createServeRuntime(deps: ServeRuntimeDeps): ServeRuntime {
  const now = deps.now ?? Date.now;

  /**
   * Requests are re-delivered: a reconnect replays the broadcast, and the phone
   * retries a request whose response it missed. Creating a second session and a
   * second checkout for one requestId is the visible failure.
   */
  const handledRequests = new Set<string>();

  async function respond(response: CreateSessionResponse): Promise<void> {
    if (!deps.sync.sendCreateSessionResponse) return;
    try {
      // Only the socket that received the broadcast may answer it, which is why
      // this goes back through the same provider rather than any other lane.
      await deps.sync.sendCreateSessionResponse(response);
    } catch (error) {
      deps.log('response-send-failed', {
        requestId: response.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function refuse(requestId: string, reason: string): Promise<void> {
    deps.log('request-refused', { requestId, reason });
    await respond({ requestId, success: false, error: reason });
  }

  /**
   * The checkout directory for a session this node hosts, or null.
   *
   * Resolved per drain, never re-fetched: the checkout was cloned (and last
   * fetched) when the session was created, and re-running git between queued
   * turns would throw away work the agent has not committed yet.
   */
  async function resolveWorkspacePath(sessionId: string): Promise<string | null> {
    const projectId = await deps.getSessionProjectId(sessionId);
    if (!projectId) {
      deps.log('drain-skipped', { sessionId, reason: 'session not hosted here' });
      return null;
    }

    try {
      const mapping = findWorkspace(deps.loadWorkspaces(), projectId);
      if (!mapping) {
        deps.log('drain-skipped', { sessionId, reason: `no workspace mapping for ${projectId}` });
        return null;
      }
      // Re-confined here, not trusted from the create path. This mapping was
      // read from disk just now and may not be the one the session was created
      // against; an unvalidated `checkoutDir` becomes the agent's cwd, and the
      // agent runs with the OS user's permissions.
      return deps.confineCheckout(mapping);
    } catch (error) {
      deps.log('drain-skipped', {
        sessionId,
        reason: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  const executor: TurnExecutor = createTurnExecutor({
    sync: deps.sync,
    queue: deps.queue,
    log: deps.log,
    now,
    runTurn: deps.runTurn,
    resolveWorkspacePath,
    flushTranscripts: deps.flushTranscripts,
    noteFailed: deps.noteFailed,
    noteInterrupted: deps.noteInterrupted,
    // Every sync cancel and cancel-all pass reaches a turn's handle, as it
    // always has here; only a turn with no handle yet is latched once.
    repeatCancelToHandle: true,
  });
  const drive = (sessionId: string): Promise<void> => executor.drive(sessionId);

  /**
   * Run the prompt that arrived inside a create-session request.
   *
   * Deliberately NOT drained through the queue: it is recorded there as already
   * completed (so nothing can replay it) and then run directly. Executing it as
   * a pending row would mean a claim, a status transition and a queue
   * publication for work that was never queued.
   */
  function runInitialPrompt(
    sessionId: string,
    prompt: string,
    workspacePath: string,
    submissionId: string,
  ): Promise<void> {
    return executor.schedule(sessionId, async () => {
      if (executor.isIntakeStopped()) return;
      // `queued: false` -- the row is already recorded as completed, and a turn
      // that fails must not flip it back to something a replay could pick up.
      await executor.runOne(sessionId, { id: submissionId, prompt }, workspacePath, false);
    });
  }

  return {
    async handleCreateSessionRequest(request: CreateSessionRequest): Promise<void> {
      // CollabV3Sync already filters targeted broadcasts, but a request that
      // reaches the wrong host creates a session on a machine the user never
      // chose, so the check is repeated where the consequence lives.
      if (request.targetDeviceId !== undefined && request.targetDeviceId !== deps.deviceId) {
        return;
      }
      if (executor.isIntakeStopped()) {
        deps.log('request-refused', { requestId: request.requestId, reason: 'node is shutting down' });
        return;
      }
      if (handledRequests.has(request.requestId)) {
        deps.log('request-duplicate', { requestId: request.requestId });
        return;
      }
      handledRequests.add(request.requestId);

      // The socket that received this broadcast is the only one the server will
      // accept an answer on, so every later check compares against the
      // generation as of RECEIPT.
      //
      // `receiptGeneration` is stamped by the provider before it decrypts the
      // request, and that distinction is the whole point: decryption is
      // asynchronous, so a disconnect during it delivers a request whose claim
      // is already gone -- and reading the generation here would read the new
      // socket's and conclude the claim was still ours. Sampling on delivery is
      // only the fallback for a provider that does not report receipt.
      const claimedGeneration = request.receiptGeneration ?? deps.connectionGeneration();

      /**
       * Give up on a claim the server no longer associates with us.
       *
       * `forget` un-marks the requestId as handled, which is right exactly while
       * nothing has been created yet: the requester will re-send, and a
       * duplicate-suppressed retry would leave it waiting forever. Once the
       * session exists the opposite is true -- handling it again would create a
       * second one -- so those callers keep the id.
       */
      function claimLost(when: string, forget: boolean): boolean {
        if (deps.connectionGeneration() === claimedGeneration) return false;
        if (forget) handledRequests.delete(request.requestId);
        deps.log('claim-abandoned', {
          requestId: request.requestId,
          when,
          reason: 'the index socket was replaced; the server no longer associates this claim with us',
        });
        return true;
      }

      // Before anything else: the provider decrypts a broadcast asynchronously,
      // so the socket can already be gone by the time this runs.
      if (claimLost('the request was decrypted', true)) return;

      if (request.provider && request.provider !== DEFAULT_PROVIDER) {
        await refuse(request.requestId, 'This machine currently supports Claude Code sessions.');
        return;
      }
      if (request.parentSessionId && await deps.getSessionProjectId(request.parentSessionId) !== request.projectId) {
        await refuse(request.requestId, 'The parent session is not hosted in this workspace on this machine.');
        return;
      }

      if (!request.projectId || request.projectId === 'unknown' || request.projectId === 'default') {
        // 'unknown' is what CollabV3Sync substitutes when the encrypted
        // projectId could not be decrypted -- a key mismatch, not a mapping gap.
        await refuse(
          request.requestId,
          `projectId is required and could not be read (got "${request.projectId}")`,
        );
        return;
      }

      let mapping: WorkspaceMapping | undefined;
      try {
        mapping = findWorkspace(deps.loadWorkspaces(), request.projectId);
      } catch (error) {
        await refuse(
          request.requestId,
          error instanceof Error ? error.message : String(error),
        );
        return;
      }

      if (!mapping) {
        await refuse(
          request.requestId,
          `no workspace mapping for project ${request.projectId}. `
          + 'Add it to the node\'s workspaces file.',
        );
        return;
      }

      deps.log('request-claimed', {
        requestId: request.requestId,
        projectId: request.projectId,
        checkoutDir: mapping.checkoutDir,
      });

      // The canonical, confined path -- the same value the drain path resolves
      // for a follow-up turn, so both run the agent in exactly one place.
      let checkoutDir: string;
      try {
        checkoutDir = deps.confineCheckout(mapping);
        const outcome = await deps.ensureCheckout(mapping);
        deps.log('checkout-ready', {
          checkoutDir,
          branch: mapping.branch,
          outcome,
        });
      } catch (error) {
        await refuse(
          request.requestId,
          `checkout failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }

      // Checked before the session exists: the server has already reported
      // host-vanished to the requester, who will have re-sent to whoever is
      // available. Creating a session and running a turn now produces a second
      // agent working the same checkout with nobody watching.
      if (claimLost('the checkout finished', true)) return;

      let session: CreatedSession;
      try {
        session = await deps.createSession({
          // The requester's path, deliberately. See the header.
          projectId: request.projectId,
          provider: request.provider || DEFAULT_PROVIDER,
          model: request.model,
          sessionType: request.sessionType,
          agentRole: request.agentRole,
          parentSessionId: request.parentSessionId,
          hostDeviceId: deps.deviceId,
        });
      } catch (error) {
        await refuse(
          request.requestId,
          `session creation failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }

      deps.log('session-created', {
        requestId: request.requestId,
        sessionId: session.id,
        projectId: request.projectId,
      });

      // Re-checked immediately before the answer goes out. `createSession`
      // writes to the database and publishes an index entry, which is long
      // enough for the twelve-minute rotation to land in the middle of it. A
      // response on a socket that does not hold the claim is rejected by the
      // server and the requester is told the host vanished -- so running the
      // prompt after that produces a turn nobody is listening to.
      if (claimLost('the session was created', false)) return;

      // Answer before running anything. The requester is waiting on this to
      // open the session; a turn can take minutes and the request would time
      // out and be retried, creating a second session for the same ask.
      await respond({ requestId: request.requestId, success: true, sessionId: session.id });

      if (request.initialPrompt) {
        // Durable de-duplication, and the ONLY kind: recorded as completed under
        // an id derived from the requestId, so a queued copy carrying that id is
        // skipped forever -- no text comparison, no window. See
        // `initialSubmissionId`.
        const submissionId = initialSubmissionId(request.requestId);
        if (deps.queue.offer({
          id: submissionId,
          sessionId: session.id,
          prompt: request.initialPrompt,
          createdAt: now(),
        })) {
          deps.queue.complete(submissionId);
        }

        // Last check before work starts. Everything above is recoverable; a turn
        // is not, and this one would be running against a claim we no longer
        // hold.
        if (claimLost('the prompt was about to run', false)) return;

        void runInitialPrompt(session.id, request.initialPrompt, checkoutDir, submissionId);
      }
    },

    async handleIndexChange(sessionId: string, entry: IndexEntryQueue): Promise<void> {
      if (executor.isIntakeStopped()) return;
      const queued = entry.queuedPrompts;
      if (!queued || queued.length === 0) return;

      // Only for sessions this node hosts. Every index entry the user owns is
      // broadcast here, including ones running on their laptop.
      const projectId = await deps.getSessionProjectId(sessionId);
      if (!projectId) return;

      let accepted = 0;
      for (const prompt of queued) {
        if (!prompt?.id || typeof prompt.prompt !== 'string') continue;

        // Identity is the whole rule. A replayed id is already recorded --
        // whatever status it reached -- which is what stops a reconnect from
        // re-running the last prompt, and it is also what stops a queued copy of
        // the request's own initial prompt (recorded as completed under
        // `request:<requestId>`) from running a second time. Nothing here
        // compares text or clocks.
        if (deps.queue.offer({
          id: prompt.id,
          sessionId,
          prompt: prompt.prompt,
          createdAt: prompt.timestamp || now(),
          attachments: prompt.attachments,
          options: prompt.options,
        })) {
          accepted += 1;
        } else if (prompt.id.startsWith('request:')) {
          deps.log('initial-prompt-duplicate-skipped', {
            sessionId,
            promptId: prompt.id,
            note: 'the requester queued the prompt it already sent inside the request',
          });
        }
      }

      if (accepted === 0) return;
      deps.log('prompts-queued', { sessionId, count: accepted });
      void drive(sessionId);
    },

    async handleSessionControlMessage(message: SessionControlMessage): Promise<void> {
      if (message.targetDeviceId !== undefined && message.targetDeviceId !== deps.deviceId) {
        return;
      }

      if (message.type === 'workspace-context-request') {
        if (!message.sentByDeviceId || typeof message.payload?.requestId !== 'string' || !deps.workspaceContext) return;
        const workspace = await resolveWorkspacePath(message.sessionId);
        if (!workspace) return;
        try {
          const payload = await deps.workspaceContext(workspace);
          await deps.sync.sendSessionControlMessage?.({sessionId: message.sessionId, type: 'workspace-context-response', targetDeviceId: message.sentByDeviceId, sentByDeviceId: deps.deviceId, sentBy: 'desktop', timestamp: now(), payload: {...payload, requestId: message.payload.requestId}});
        } catch { deps.log('workspace-context-failed', {sessionId: message.sessionId}); }
        return;
      }
      switch (message.type) {
        case 'cancel': {
          if (!executor.activeTurn(message.sessionId)) {
            deps.log('cancel-ignored', { sessionId: message.sessionId, reason: 'no active turn' });
            return;
          }
          // Reaches the handle every time. A turn that has no cancel handle yet
          // is latched: it is reached when it hands one out, and one still
          // publishing its execution state does not start. The turn's own
          // result records how it ended.
          const cancelled = await executor.stopTurn(message.sessionId, {
            onAccepted: () => deps.log('turn-cancelled', { sessionId: message.sessionId }),
          });
          if (!cancelled) {
            deps.log('cancel-ignored', { sessionId: message.sessionId, reason: 'the turn has no cancel handle, and is already cancelled or has ended' });
          }
          return;
        }

        case 'prompt':
          // The prompt itself arrives through the index; this is only a nudge
          // to start draining now rather than on the next broadcast.
          void drive(message.sessionId);
          return;

        default:
          // Interactive prompts (AskUserQuestion, plan approval) are not
          // answerable from here yet. Log and keep serving -- crashing the node
          // because the phone asked something is far worse than not answering.
          deps.log('control-unsupported', {
            sessionId: message.sessionId,
            type: message.type,
          });
      }
    },

    recoverPersistedQueue: () => executor.recoverPersistedQueue(),
    stopIntake: () => executor.stopIntake(),
    cancelAll: () => executor.cancelAll(),
    idle: () => executor.idle(),
  };
}
