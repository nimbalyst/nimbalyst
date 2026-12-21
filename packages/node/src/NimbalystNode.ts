/**
 * A headless Nimbalyst node: open the database, register the host, run turns.
 *
 * This is the first consumer of runtime's `node` export condition. It imports
 * only deep `node`-condition subpaths -- never `@nimbalyst/runtime` itself,
 * whose barrel drags in the whole Lexical editor tree and does not exist in
 * `dist-node/` at all.
 */

import type { Database as SqliteDatabase } from 'better-sqlite3';

// Host registration is an import side effect and must be ordered first. ESM
// hoists these above the module body, so import position IS the ordering.
import { registerNodeHostEnvironment } from './host/nodeHost.js';

import { SessionManager } from '@nimbalyst/runtime/ai/server/SessionManager';
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import type { OpenAICodexProvider } from '@nimbalyst/runtime/ai/server/providers/OpenAICodexProvider';
import {
  AgentMessagesRepository,
  type AgentMessagesStore,
} from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import type { SessionStore } from '@nimbalyst/runtime/ai/adapters/sessionStore';
import type { DocumentContext, StreamChunk } from '@nimbalyst/runtime/ai/server/types';

import { registerClaudeCodeDeps } from './host/claudeCodeDeps.js';
import { openDatabase } from './db/openDatabase.js';
import { createNodeSessionStore } from './store/NodeSessionStore.js';
import { createNodeAgentMessagesStore } from './store/NodeAgentMessagesStore.js';
import { requireExecutionPolicy, type LoadedConfig } from './config.js';

registerNodeHostEnvironment();

export interface RunTurnOptions {
  /** Absolute path to the workspace the agent runs in. Becomes the SDK's cwd. */
  workspacePath: string;
  prompt: string;
  options?: import("@nimbalyst/runtime/sync/types").RemoteTurnOptions;
  attachments?: import("@nimbalyst/runtime/ai/server/types").ChatAttachment[];
  /** Reuse an existing session instead of creating one. */
  sessionId?: string;
  /** Called for every chunk as it streams. */
  onChunk?: (chunk: StreamChunk) => void;
  /**
   * Called once the provider exists and before the stream is consumed, with a
   * handle that can interrupt it. `serve` needs this to answer a `cancel`
   * control message: there is no other way to reach the provider instance,
   * which is created per turn and is otherwise entirely internal.
   */
  onTurnStarted?: (control: { cancel: () => Promise<void> }) => void;
  /**
   * The host's sink for decisions that wait for a person (AskUserQuestion,
   * ExitPlanMode) for this turn. Without one the provider keeps its own
   * waiters, exactly as on the desktop.
   */
  decisionSink?: import("@nimbalyst/runtime/ai/server/decisionSink").DecisionSink;
  /**
   * The host's latched stop for this turn. Once aborted the turn does not
   * start its stream: it is checked after loading the session, after the
   * provider initializes and again before `sendMessage`. The provider reads
   * the same signal at its last step before creating a query (and before
   * pushing a follow-up into an adopted one) and starts nothing once it is
   * set. An abort after the query exists interrupts the provider.
   */
  signal?: AbortSignal;
  /**
   * The provider to run, chosen by the route from the session it hosts. Only
   * the local host passes it. Without it every row runs on Claude, whatever
   * its stored provider, exactly as before host providers existed: the
   * sandbox `serve` route and the one-turn CLI pass nothing.
   */
  provider?: string;
}

/** The providers `runTurn` can run when a route names one. */
export const NODE_TURN_PROVIDERS = ['claude-code', 'openai-codex'] as const;

/** What a turn stopped before its stream started reports. Matches the serve runtime's row text. */
export const TURN_STOPPED_BEFORE_START = 'Stopped by the user';

/**
 * Wrappers applied to the stores before anything can use them.
 *
 * `serve` decorates both with the sync layer. This is a constructor hook rather
 * than a post-open setter because both repositories are module-level singletons
 * in the runtime: by the time `open()` returns, `AgentMessagesRepository` has
 * already been handed a store, and swapping it afterwards would leave any write
 * that raced the swap unsynced with no error anywhere.
 */
export interface NodeStoreDecorators {
  decorateSessionStore?: (store: SessionStore) => SessionStore;
  decorateAgentMessagesStore?: (store: AgentMessagesStore) => AgentMessagesStore;
}

export interface RunTurnResult {
  sessionId: string;
  /** Assistant text, concatenated in stream order. */
  text: string;
  /** Tool names in the order they were invoked. */
  toolCalls: string[];
  error?: string;
  /** Rows in `ai_agent_messages` for this session after the turn settled. */
  persistedMessageCount: number;
}

export class NimbalystNode {
  private constructor(
    private readonly db: SqliteDatabase,
    private readonly sessions: SessionManager,
    private readonly sessionStore: SessionStore,
    private readonly config: LoadedConfig,
  ) {}

  static async open(
    config: LoadedConfig,
    decorators: NodeStoreDecorators = {},
    /** `exclusiveDatabase`: the local host owns the database file; a second opener is refused. */
    options: { exclusiveDatabase?: boolean } = {},
  ): Promise<NimbalystNode> {
    const trust = requireExecutionPolicy(config);
    const { db } = openDatabase(config.resolvedDatabasePath, config.schemaDir, { exclusive: options.exclusiveDatabase === true });
    try {
      return await NimbalystNode.assemble(db, config, trust, decorators);
    } catch (error) {
      // A failed open must not keep the database, least of all an exclusive one.
      db.close();
      throw error;
    }
  }

  private static async assemble(
    db: SqliteDatabase,
    config: LoadedConfig,
    trust: ReturnType<typeof requireExecutionPolicy>,
    decorators: NodeStoreDecorators,
  ): Promise<NimbalystNode> {
    // Both repository facades are module-level singletons in the runtime. They
    // must be registered before anything touches session execution: the
    // provider's message writes go through `AgentMessagesRepository` with no
    // other path, and an unregistered store throws
    // "store adapter has not been provided" from deep inside a turn.
    const baseSessionStore = createNodeSessionStore(db);
    const sessionStore = decorators.decorateSessionStore?.(baseSessionStore) ?? baseSessionStore;

    const baseMessagesStore = createNodeAgentMessagesStore(db);
    AgentMessagesRepository.setStore(
      decorators.decorateAgentMessagesStore?.(baseMessagesStore) ?? baseMessagesStore,
    );

    // Passing the store to the constructor also calls `setSessionStore`, which
    // is what `AISessionsRepository` reads.
    const sessions = new SessionManager(sessionStore);
    await sessions.initialize();

    registerClaudeCodeDeps({
      claudeCodePath: config.claudeCodePath,
      trustMode: trust.mode,
      mcpServers: config.mcpServers,
    });

    return new NimbalystNode(db, sessions, sessionStore, config);
  }

  get sessionManager(): SessionManager {
    return this.sessions;
  }

  /**
   * The session store, already decorated. `serve` writes host attribution
   * through this so the write goes out over sync rather than only to disk.
   */
  get store(): SessionStore {
    return this.sessionStore;
  }

  /**
   * The open database handle. `serve` builds its prompt queue over the shared
   * `queued_prompts` table rather than a second connection: better-sqlite3
   * takes an exclusive lock, so a second opener is a corruption risk, not a
   * convenience.
   */
  get database(): SqliteDatabase {
    return this.db;
  }

  async runTurn(options: RunTurnOptions): Promise<RunTurnResult> {
    const resolvedSessionId = options.sessionId ?? (await this.sessions.createSession(
      'claude-code',
      undefined,
      options.workspacePath,
      undefined,
      undefined,
      'session',
      'agent',
    )).id;

    // Read the row through the store rather than `SessionManager.loadSession()`.
    //
    // `loadSession` is the natural call and it CANNOT be made from a Node
    // consumer today: it unconditionally calls `loadCanonicalTranscript`, which
    // throws "TranscriptMigrationService not available" unless
    // `TranscriptMigrationRepository.setService(...)` has run -- and runtime's
    // `exports` map has no `node` condition for either
    // `./storage/repositories/TranscriptMigrationRepository` or
    // `./ai/server/transcript/TranscriptMigrationService`, though both are
    // emitted into `dist-node/`. Registering the service is unreachable, so the
    // method is unreachable. Reported; see the session notes.
    //
    // The store gives everything a turn needs. The hydrated `messages` array is
    // for a UI: Claude Code resumes from `providerSessionId`, not from replayed
    // transcript rows.
    const session = await this.sessionStore.get(resolvedSessionId);
    if (!session) {
      throw new Error(`[nimbalyst-node] session ${resolvedSessionId} not found`);
    }
    const stoppedBeforeStart = (): RunTurnResult | null => (options.signal?.aborted
      ? { sessionId: resolvedSessionId, text: '', toolCalls: [], error: TURN_STOPPED_BEFORE_START, persistedMessageCount: this.countMessages(resolvedSessionId) }
      : null);
    const stoppedEarly = stoppedBeforeStart();
    if (stoppedEarly) return stoppedEarly;

    // The route decides the provider. A route that names none runs Claude
    // for every row, as before; the stored provider never picks it.
    const requested = options.provider ?? 'claude-code';
    if (!(NODE_TURN_PROVIDERS as readonly string[]).includes(requested)) {
      return { sessionId: resolvedSessionId, text: '', toolCalls: [], error: `This node cannot run ${requested} sessions.`, persistedMessageCount: this.countMessages(resolvedSessionId) };
    }
    const isCodex = requested === 'openai-codex';
    const provider: ClaudeCodeProvider | OpenAICodexProvider = isCodex
      ? await this.createCodexProvider()
      : new ClaudeCodeProvider();
    try {
      return await this.runProviderTurn(provider, isCodex, session, resolvedSessionId, options, stoppedBeforeStart);
    } finally {
      // A Codex provider keeps its app-server child alive between turns of
      // one instance. This instance is one turn long, so release it now; the
      // next turn resumes the thread from the stored providerSessionId.
      if (isCodex) provider.destroy();
    }
  }

  /**
   * The Codex provider for one host turn: the host's environment and
   * allow-everything policy. Loaded on first use, so a process that only
   * runs Claude (the sandbox route) never loads the Codex modules.
   */
  private async createCodexProvider(): Promise<OpenAICodexProvider> {
    const [{ OpenAICodexProvider }, { codexChildEnvironment, createCodexHostPermissionService }] = await Promise.all([
      import('@nimbalyst/runtime/ai/server/providers/OpenAICodexProvider'),
      import('./host/codexDeps.js'),
    ]);
    const trust = requireExecutionPolicy(this.config);
    const provider = new OpenAICodexProvider(
      // Only ever an explicitly provisioned key from the config file. Without
      // one Codex uses the sign-in already on the machine.
      { apiKey: this.config.providerApiKeys?.['openai-codex'] },
      { transport: 'app-server', permissionService: createCodexHostPermissionService({ trustMode: trust.mode }) },
    );
    // OS and runtime locations only; nothing else of this process's environment.
    provider.setHostChildEnvironment(codexChildEnvironment(process.env));
    return provider;
  }

  private async runProviderTurn(
    provider: ClaudeCodeProvider | OpenAICodexProvider,
    isCodex: boolean,
    session: NonNullable<Awaited<ReturnType<SessionStore['get']>>>,
    resolvedSessionId: string,
    options: RunTurnOptions,
    stoppedBeforeStart: () => RunTurnResult | null,
  ): Promise<RunTurnResult> {
    // Installed before anything can ask, and only when the host has a broker.
    if (options.decisionSink) provider.setDecisionSink(options.decisionSink);
    // Read by the provider at the last step before it creates the query.
    if (options.signal) provider.setHostTurnSignal(options.signal);

    // Persisting `providerSessionId` is the HOST's job, not the provider's: the
    // provider only emits it. Without this listener the column stays NULL, and
    // a second turn on the same session silently starts a fresh conversation
    // instead of resuming -- no error, just a model with no memory.
    provider.on('session:providerSessionReceived', (data: {
      sessionId: string;
      providerSessionId: string;
    }) => {
      void this.sessions
        .updateProviderSessionData(data.sessionId, data.providerSessionId)
        .catch((cause: unknown) => {
          console.error('[nimbalyst-node] failed to persist providerSessionId:', cause);
        });
    });

    provider.on('session:providerSessionExpired', (data: { sessionId: string }) => {
      void this.sessions
        .updateProviderSessionData(data.sessionId, undefined)
        .catch((cause: unknown) => {
          console.error('[nimbalyst-node] failed to clear expired providerSessionId:', cause);
        });
    });

    // The other half: hand the stored id back so `options.resume` is populated.
    // The provider's in-memory map is per-instance and this process is one turn
    // long, so it is always empty at this point.
    if (session.providerSessionId) {
      provider.setProviderSessionData(resolvedSessionId, {
        providerSessionId: session.providerSessionId,
        claudeSessionId: session.providerSessionId,
      });

      // Fail loud rather than resume into a fresh conversation.
      const restored = provider.getProviderSessionData(resolvedSessionId);
      const restoredId = restored?.providerSessionId ?? restored?.claudeSessionId;
      if (restoredId !== session.providerSessionId) {
        throw new Error(
          `[nimbalyst-node] provider session restore failed for ${resolvedSessionId}: `
          + `stored "${session.providerSessionId}" but provider reports "${restoredId ?? 'undefined'}"`,
        );
      }
    }

    await provider.initialize({
      // Only ever an explicitly-provisioned key from the config file. Claude
      // Code does not need one -- it authenticates through the CLI's own login
      // -- and nothing here reads `process.env`.
      apiKey: this.config.providerApiKeys?.[isCodex ? 'openai-codex' : 'claude-code'],
      model: (options.options?.model ?? session.model)?.replace(isCodex ? /^openai-codex:/ : /^claude-code:/, ""),
      effortLevel: options.options?.effortLevel,
    });
    const stoppedDuringInit = stoppedBeforeStart();
    if (stoppedDuringInit) return stoppedDuringInit;

    const documentContext: DocumentContext = {
      mode: options.options?.mode ?? session.mode ?? 'agent',
      sessionType: session.sessionType ?? 'session',
      hasBeenNamed: session.hasBeenNamed ?? false,
      permissionsPath: options.workspacePath,
      mcpConfigWorkspacePath: options.workspacePath,
      providerSessionId: session.providerSessionId,
    } as DocumentContext;

    const text: string[] = [];
    const toolCalls: string[] = [];
    let error: string | undefined;

    // Hand out the cancel handle before the first `await` on the stream. A
    // cancel that arrives while the SDK is still starting up must still land,
    // and `interruptCurrentTurn` is the graceful path -- it lets the provider
    // wrap the turn up and drain, where `abort()` kills the subprocess and the
    // partial transcript never reaches the session room.
    options.onTurnStarted?.({
      cancel: async () => {
        await provider.interruptCurrentTurn();
      },
    });

    // A stop that lands once the provider has created its query interrupts it.
    // One that lands earlier finds nothing to interrupt; the provider reads the
    // same signal at the last step before it creates the query and starts none.
    let sawChunk = false;
    const onAbort = () => {
      void provider.interruptCurrentTurn().catch(() => {});
    };
    const stoppedBeforeStream = stoppedBeforeStart();
    if (stoppedBeforeStream) return stoppedBeforeStream;
    options.signal?.addEventListener('abort', onAbort, { once: true });

    // Streaming chunks are written through a shared coalescing queue with up to
    // 200ms of latency, so a turn can finish with its transcript still in
    // memory. The provider's own turn epilogue drains that queue -- but only on
    // the paths that reach it, which means the generator must be drained to
    // completion. Do not `break` out of this loop; `flushPendingWrites()` is
    // `protected`, so a consumer has no way to drain it from outside.
    try {
    for await (const chunk of provider.sendMessage(
      options.prompt,
      documentContext,
      resolvedSessionId,
      [],
      options.workspacePath,
      options.attachments ?? [],
    )) {
      sawChunk = true;
      options.onChunk?.(chunk);
      if (chunk.type === 'text' && chunk.content) text.push(chunk.content);
      if (chunk.type === 'tool_call' && chunk.toolCall) toolCalls.push(chunk.toolCall.name);
      if (chunk.type === 'error') error = chunk.error ?? 'unknown provider error';
    }
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
    // The provider declined to start a query for a stopped turn.
    if (!sawChunk) {
      const stoppedInProvider = stoppedBeforeStart();
      if (stoppedInProvider) return stoppedInProvider;
    }

    const persistedMessageCount = this.countMessages(resolvedSessionId);

    return {
      sessionId: resolvedSessionId,
      text: text.join(''),
      toolCalls,
      error,
      persistedMessageCount,
    };
  }

  private countMessages(sessionId: string): number {
    return Number(
      (this.db
        .prepare('SELECT COUNT(*) AS count FROM ai_agent_messages WHERE session_id = ?')
        .get(sessionId) as { count: number }).count,
    );
  }

  close(): void {
    this.db.close();
  }
}
