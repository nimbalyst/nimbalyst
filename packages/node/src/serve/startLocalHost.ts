/**
 * Start a host that serves host session operations over a local Unix socket,
 * with no sync account and no credential. If a person links it, it serves the
 * same operations to that person's devices through the relay as well.
 *
 * `createLocalHost` assembles the host (host runtime, decision broker,
 * backend, responder) over an open database and injected session creation and turn
 * runner, so tests run it against real SQLite with a fake runner and
 * "restart" it by building a second one over the same file.
 * `startLocalHost` adds the real dependencies: the node, the provider and the
 * socket. The sync-backed `serve` path in `startServe.ts` is separate and does
 * not use this.
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { createHostResponder, type HostPipeOrigin, type HostResponder } from '@nimbalyst/runtime/sync/hostSession/hostResponder';
import type { HostPipe } from '@nimbalyst/runtime/sync/hostSession/pipe';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import type { AIProviderType } from '@nimbalyst/runtime/ai/server/types';
import { NimbalystNode } from '../NimbalystNode.js';
import type { LoadedConfig } from '../config.js';
import {
  createCommitNotifier,
  createHostBackend,
  createSqliteCreateRequestDeps,
  createSqliteHostSessionIndex,
  createSqliteTranscriptSource,
  createPromptIdStamps,
  stampingPromptIds,
  withCommitNotifications,
  withPromptIds,
  type CommitNotifier,
} from './hostBackend.js';
import { deriveEpoch, resolveHostId } from './hostIdentity.js';
import { listenLocalSocket, type LocalSocketServer } from './localSocket.js';
import { acquireStateDirectory } from './hostOwnership.js';
import { createStderrLogger, type Logger } from './log.js';
import { shutdownServe } from './lifecycle.js';
import { createProjectRegistry } from './projects.js';
import { createQueuedPromptStore, type QueuedPromptStore } from './queuedPrompts.js';
import { createHostRuntime, type HostRuntime, type HostRuntimeDeps, type HostSessionInsert } from './hostRuntime.js';
import type { RunTurnInput } from './turnExecutor.js';
import type { SessionManager } from '@nimbalyst/runtime/ai/server/SessionManager';
import { DecisionBroker } from './decisionBroker.js';
import { DecisionStore } from './decisionStore.js';
import { createProviderStatusChecker, type ProviderStatusChecker } from './providerStatus.js';
import { resolveClaudeBinary } from '../host/nodeHost.js';
import { createHostRelay, type HostRelay, type HostRelayOptions } from './relay/hostRelay.js';

/** What the Claude adapter raises through a sink. Advertised in `hello`. */
export const LOCAL_HOST_DECISION_KINDS = ['askUserQuestion', 'exitPlanMode'];
import { expandRemoteCommand } from './workspaceContext.js';

const require = createRequire(import.meta.url);

function packageVersion(): string {
  try {
    return (require('../../package.json') as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface LocalHostParts {
  db: SqliteDatabase;
  stateDir: string;
  log: Logger;
  /** Notified by the agent messages store after each committed write. */
  commits: CommitNotifier;
  createSession: HostRuntimeDeps['createSession'];
  runTurn: HostRuntimeDeps['runTurn'];
  noteInterrupted?: HostRuntimeDeps['noteInterrupted'];
  noteFailed?: HostRuntimeDeps['noteFailed'];
  /** The node's `sync.deviceId`, when it has sync configured. */
  configuredDeviceId?: string;
  hostName?: string;
  version?: string;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Total time shutdown gives cancellation and draining together. Defaults to the sandbox's. */
  shutdownGraceMs?: number;
  /** The providers this host runs and their sign-in checks. Absent: `claude-code` only, no `listProviders`. */
  providers?: ProviderStatusChecker;
  /** Makes the host's relay once its id and name are settled. Absent: a host with no relay and no list of devices. */
  relay?: (host: { hostId: string; hostName: string }) => HostRelay | null;
}

export interface LocalHost {
  hostId: string;
  bootId: string;
  epoch: string;
  runtime: HostRuntime;
  responder: HostResponder;
  queue: QueuedPromptStore;
  decisions: DecisionBroker;
  /**
   * Close decisions a previous process left open (open becomes interrupted,
   * delivering becomes unknown), fail interrupted turns, queue unfinished
   * creates, then drive pending rows. Call before serving.
   */
  recover(): Promise<void>;
  /** `origin` decides which device requests the pipe may make; without one, none that need it. */
  attach(pipe: HostPipe, origin?: HostPipeOrigin): void;
  relay: HostRelay | null;
  /**
   * Stop intake, cancel every turn (including one still starting), wait for
   * drains, close connections. Bounded by one deadline: a turn that will not
   * end does not hold the host open.
   */
  shutdown(): Promise<void>;
}

export function createLocalHost(parts: LocalHostParts): LocalHost {
  const { db, log } = parts;
  const hostId = resolveHostId(parts.stateDir, parts.configuredDeviceId);
  const bootId = `boot_${randomUUID()}`;
  const epoch = deriveEpoch(db);
  const queue = createQueuedPromptStore(db);
  const projects = createProjectRegistry(parts.stateDir);
  const sessions = createSqliteHostSessionIndex(db);
  const transcript = createSqliteTranscriptSource(db);
  const workspaceOf = db.prepare(`SELECT json_extract(metadata, '$.hostProjectId') AS project FROM ai_sessions WHERE id = ?`);
  const decisions = new DecisionBroker({
    store: new DecisionStore(db),
    log: (message, data) => log('decision-broker', { message, ...(data ?? {}) }),
    // A question whose turn ended is answered through the session's queue:
    // the same database, so the answer and its prompt commit together.
    answerPrompts: {
      enqueue: (prompt) => queue.offer({ id: prompt.id, sessionId: prompt.sessionId, prompt: prompt.text, createdAt: prompt.createdAt }),
      queued: (sessionId) => runtime.promptQueued(sessionId),
    },
  });
  // The broker writes its transcript rows in the same transaction as the
  // decision state, beside the agent messages store rather than through it, so
  // the commit notifier would never hear of them. Announce them here, which is
  // what puts them in live frames; pages read the table and need nothing.
  decisions.subscribe((change) => {
    if (change.presentationRows.length > 0) parts.commits.notify(change.sessionId);
  });

  const runtime = createHostRuntime({
    hostId,
    // No `sync`: a local host publishes nothing.
    queue,
    log,
    createSession: parts.createSession,
    // The registered project id: non-null exactly when this host owns the session.
    getSessionProjectId: async (sessionId) => (workspaceOf.get(sessionId) as { project?: string } | undefined)?.project ?? null,
    resolveSessionWorkspace: async (sessionId) => {
      // Re-read per drain: a project removed from the registry stops running.
      const projectId = (workspaceOf.get(sessionId) as { project?: string } | undefined)?.project;
      return projectId ? projects.get(projectId)?.path ?? null : null;
    },
    runTurn: (input) => parts.runTurn({ ...input, options: localTurnOptions(input.options) }),
    noteInterrupted: parts.noteInterrupted,
    noteFailed: parts.noteFailed,
    decisionSinkForTurn: (sessionId, promptId) => decisions.sinkForTurn(sessionId, promptId),
    finishTurnDecisions: (sessionId, promptId) => decisions.finishTurn(sessionId, promptId),
    answerPromptsFirst: (sessionId) => decisions.pendingAnswerPromptIds(sessionId),
    // A new prompt from a client skips the questions left open by earlier turns.
    onTurnStarting: (sessionId, promptId) => {
      const skipped = decisions.supersedeOpenQuestions(sessionId, promptId);
      if (skipped.length > 0) log('questions-skipped', { sessionId, promptId, count: skipped.length });
    },
    ...(parts.providers ? { providers: parts.providers.names } : {}),
    getSessionProvider: async (sessionId) => sessions.providerOf?.(sessionId) ?? null,
    ...createSqliteCreateRequestDeps(db),
  });

  const hostName = parts.hostName ?? os.hostname();
  const relay = parts.relay?.({ hostId, hostName }) ?? null;
  const backend = createHostBackend({
    hostId,
    hostName,
    version: parts.version ?? packageVersion(),
    platform: process.platform,
    epoch: () => epoch,
    runtime,
    queue,
    projects,
    sessions,
    transcript,
    commits: parts.commits,
    decisions: { broker: decisions, kinds: LOCAL_HOST_DECISION_KINDS },
    ...(parts.providers ? { providers: parts.providers } : {}),
  });

  const responder = createHostResponder({ backend, bootId, log, setTimer: parts.setTimer, clearTimer: parts.clearTimer, ...(relay ? { devices: relay } : {}) });

  return {
    hostId,
    bootId,
    epoch,
    runtime,
    responder,
    queue,
    decisions,
    async recover() {
      // Decisions first: nothing may drain, and no client may look, while a
      // previous process's decision still reads as open.
      const closed = decisions.recoverOnStartup();
      if (closed.interrupted + closed.unknown + closed.cancelled > 0) log('decisions-recovered', { ...closed });
      await runtime.recoverPersistedQueue();
    },
    attach: (pipe, origin) => responder.attach(pipe, origin),
    relay,
    async shutdown() {
      await shutdownServe({
        runtime,
        unsubscribes: [],
        disconnect: () => responder.close(),
        revoked: false,
        cancelTurnsFirst: true,
        ...(parts.shutdownGraceMs !== undefined ? { graceMs: parts.shutdownGraceMs } : {}),
        log,
      });
      // A sign-in check still waiting on its child is ended with the host.
      await parts.providers?.close?.();
    },
  };
}

/**
 * The providers a local host runs: Claude and Codex, each with the sign-in
 * already on the machine. Claude has no cheap local check, so its sign-in is
 * `unknown`; Codex's comes from its own account read.
 */
export function createLocalHostProviders(config: LoadedConfig, stateDir: string): ProviderStatusChecker {
  // Created with the first Codex check, so the sandbox route never loads the module.
  let owned: import('../host/codexDeps.js').OwnedCheckChildren | undefined;
  return createProviderStatusChecker({
    close: async () => { await owned?.closeAll(); },
    checks: {
      'claude-code': async () => {
        const binary = config.claudeCodePath ?? resolveClaudeBinary();
        return binary
          ? { installed: true, signIn: 'unknown' as const }
          : { installed: false, signIn: 'unknown' as const, detail: 'The Claude Agent SDK binary for this platform is not installed for this host.' };
      },
      // Loaded on first check, so a process that never hosts (the sandbox route) does not load Codex modules.
      'openai-codex': async () => {
        const { checkCodexSignIn, codexChildEnvironment, createOwnedCheckChildren } = await import('../host/codexDeps.js');
        owned ??= createOwnedCheckChildren();
        const key = config.providerApiKeys?.['openai-codex'];
        return checkCodexSignIn({
          env: codexChildEnvironment(process.env),
          cwd: stateDir,
          owned,
          // Only whether a key is set; the key itself stays in the config.
          apiKeyConfigured: typeof key === 'string' && key.length > 0,
        });
      },
    },
  });
}

/** The transcript note for a turn the previous process left running. */
export async function writeInterruptedNote(sessionId: string, prompt: string): Promise<void> {
  await AgentMessagesRepository.create({
    sessionId,
    source: 'system',
    direction: 'output',
    content: JSON.stringify({
      type: 'system',
      text: 'This prompt was interrupted when the host restarted, and was not run again. Send it again if you still want it.',
      prompt: prompt.slice(0, 500),
    }),
    messageKind: 'system',
    createdAt: new Date(),
    searchable: false,
  });
}

/**
 * The local host's session insert. The requested mode is the session's stored
 * mode, which every turn without its own `options.mode` runs in. The create
 * record goes in with the row: the dedupe and the initial prompt are durable
 * the moment the session is.
 */
/**
 * The local host runs `auto` as `agent`, at create (`createLocalSessionRow`)
 * and per prompt (here). In `auto` the SDK's classifier escalates what it
 * doubts to `canUseTool`, which on a host waits for a person nobody is there
 * to be; a host allows every tool whatever the mode, and planning stays
 * planning. The sandbox `serve` route does not pass through here and forwards
 * `auto` unchanged.
 */
export function localTurnOptions(options: RunTurnInput['options']): RunTurnInput['options'] {
  // The per-prompt wire type has no `auto`, but the responder does not check.
  return (options?.mode as string | undefined) === 'auto' ? { ...options, mode: 'agent' } : options;
}

export async function createLocalSessionRow(
  sessions: Pick<SessionManager, 'createSession'>,
  input: HostSessionInsert,
): Promise<{ id: string }> {
  const session = await sessions.createSession(
    input.provider as AIProviderType,
    undefined,
    input.projectId,
    undefined,
    input.model,
    'session',
    // `ai_sessions.mode` admits only planning and agent. On a host `auto` is
    // agent: every tool is allowed and there is no classifier to defer to.
    input.mode === 'planning' ? 'planning' : 'agent',
    undefined,
    undefined,
    undefined,
    'standard',
    undefined,
    input.metadata,
  );
  return { id: session.id };
}

/** What `openLocalHost` needs from the node: an open database and the parts that run work. */
export interface LocalNodeHandle {
  db: SqliteDatabase;
  commits: CommitNotifier;
  parts: Pick<LocalHostParts, 'createSession' | 'runTurn' | 'noteInterrupted' | 'noteFailed' | 'configuredDeviceId' | 'hostName' | 'version' | 'providers'>;
  close(): void;
}

export interface OpenLocalHostOptions {
  stateDir: string;
  log: Logger;
  /** Open the node's database and the parts that run work. */
  openNode(): Promise<LocalNodeHandle>;
  maxConnections?: number;
  relay?: Pick<HostRelayOptions, 'developerOrigin'>;
}

export interface RunningLocalHost {
  host: LocalHost;
  server: LocalSocketServer;
  db: SqliteDatabase;
  /** Shut down, close the socket and the database. */
  stop(): Promise<void>;
}

/**
 * The startup sequence, in order, with the node injected so tests run it for
 * real against SQLite.
 *
 * Ownership comes first and covers everything after it. The state directory
 * is validated and locked before its identity file, project registry or socket
 * is touched; `openNode` must open the database exclusively (as
 * `NimbalystNode.open` with `exclusiveDatabase` does) before migrations,
 * `host_decisions` or recovery write to it. A second host on either path is
 * refused here, before it can recover or schedule the first host's live work.
 * Both are held until `stop`, and released on any startup failure.
 */
/**
 * Runs every cleanup step even when an earlier one throws, so one failing
 * release cannot leave the lock, the database or the socket held. Returns the
 * errors in step order.
 */
async function releaseAll(steps: Array<() => unknown>): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  return errors;
}

/** The relay says itself what is wrong with its files. Should it fail in a way it did not foresee, the host goes on without one: ssh is how that gets repaired. */
function relayOrNone(options: HostRelayOptions): HostRelay | null {
  try {
    return createHostRelay(options);
  } catch (error) {
    options.log('relay-unusable', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

export async function openLocalHost(options: OpenLocalHostOptions): Promise<RunningLocalHost> {
  const { stateDir, log } = options;
  const owned = acquireStateDirectory(stateDir);
  let node: LocalNodeHandle | null = null;
  let host: LocalHost | null = null;
  let server: LocalSocketServer | null = null;
  // Newest first, each step independent of the others.
  const cleanup = (): Array<() => unknown> => [
    ...(host ? [() => host!.shutdown(), () => host!.relay?.close()] : []),
    ...(server ? [() => server!.close()] : []),
    ...(node ? [() => node!.close()] : []),
    () => owned.release(),
  ];
  try {
    node = await options.openNode();
    host = createLocalHost({ db: node.db, stateDir, log, commits: node.commits, ...node.parts, relay: (self) => relayOrNone({ stateDir, log, ...self, ...options.relay }) });
    // Recovery before the socket opens, so no client sees state recovery is
    // about to change, and an interrupted create is queued before any follow-up.
    await host.recover();
    server = await listenLocalSocket({ stateDir, onPipe: (pipe) => host!.attach(pipe, { route: 'local' }), log, ...(options.maxConnections ? { maxConnections: options.maxConnections } : {}) });
    log('host-serving', { hostId: host.hostId, bootId: host.bootId, socket: server.socketPath });
    // Last, and only once recovery is done: whoever connects here can ask for anything at once.
    host.relay?.start((pipe, origin) => host!.attach(pipe, origin));
    const steps = cleanup();
    return {
      host,
      server,
      db: node.db,
      async stop() {
        const errors = await releaseAll(steps);
        if (errors.length) throw errors[0];
      },
    };
  } catch (error) {
    // Unwind what this start took; the start error is the one reported.
    await releaseAll(cleanup());
    throw error;
  }
}

export interface StartLocalHostOptions {
  config: LoadedConfig;
  /** Defaults to `~/.nimbalyst-node`. Must exist, be owned by this user and not be group- or world-writable. */
  stateDir?: string;
  log?: Logger;
  signal?: AbortSignal;
}

export async function startLocalHost(options: StartLocalHostOptions): Promise<{ exitCode: number }> {
  const log = options.log ?? createStderrLogger();
  const stateDir = options.stateDir ?? `${os.homedir()}/.nimbalyst-node`;
  const running = await openLocalHost({
    stateDir,
    log,
    // Checked by the relay itself: a wrong value there costs the relay and never the host.
    relay: { developerOrigin: options.config.relay?.developerOrigin },
    openNode: async () => {
      const commits = createCommitNotifier();
      // Host only: each turn's prompt row carries its prompt id (serve and the one-turn command line do not).
      const promptIds = createPromptIdStamps();
      const node = await NimbalystNode.open(options.config, {
        decorateAgentMessagesStore: (store) => withCommitNotifications(withPromptIds(store, promptIds), commits),
      }, { exclusiveDatabase: true });
      return {
        db: node.database,
        commits,
        close: () => node.close(),
        parts: {
          configuredDeviceId: options.config.sync?.deviceId,
          providers: createLocalHostProviders(options.config, stateDir),
          createSession: (input) => createLocalSessionRow(node.sessionManager, input),
          runTurn: stampingPromptIds(promptIds, async (input) => {
            const result = await node.runTurn({
              sessionId: input.sessionId,
              workspacePath: input.workspacePath,
              prompt: await expandRemoteCommand(input.prompt, input.workspacePath),
              options: input.options,
              onTurnStarted: input.onTurnStarted,
              decisionSink: input.decisionSink,
              signal: input.signal,
              provider: input.provider,
            });
            return { error: result.error };
          }),
          noteInterrupted: writeInterruptedNote,
        },
      };
    },
  });

  await new Promise<void>((resolve) => {
    if (options.signal?.aborted) { resolve(); return; }
    options.signal?.addEventListener('abort', () => resolve(), { once: true });
  });

  await running.stop();
  log('stopped', { exitCode: 0 });
  return { exitCode: 0 };
}
