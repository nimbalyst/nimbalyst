import { buildCodexThreadStartParams } from './codexAppServer/threadConfiguration';
import { validateCodexSandbox } from './codexAppServer/validateCodexSandbox';
import { summarizeNotificationParams, extractNotificationRouting } from './codexAppServer/notificationDiagnostics';
import { captureCodexStderr } from './codexAppServer/stderrLogging';
/**
 * OpenAI Codex app-server Protocol Adapter
 *
 * Drives `codex app-server --listen stdio://` directly via JSON-RPC v2;
 * the SDK transport instead spawns `codex exec --experimental-json` per turn.
 *
 * Why it exists: the app-server protocol's `item/started` and `item/completed`
 * notifications for `fileChange` items carry the full unified-diff text per
 * affected path, which lets us recover pre-edit content deterministically by
 * reverse-applying the hunks. The SDK exec stream strips this and only sends
 * `{path, kind}`, forcing host-side disk reads that race apply_patch.
 *
 * Architecture:
 *   - One codex app-server child process per session (createSession spawns,
 *     cleanupSession kills). Multiple turns reuse the same process.
 *   - JsonRpcClient handles framing (newline-delimited JSON) and routing.
 *   - sendMessage is an async generator: notifications are pushed onto an
 *     internal queue, the generator pulls and yields ProtocolEvents until
 *     `turn/completed` or `turn/failed` arrives.
 *   - Approval RPCs from codex (server -> client requests) are routed to a
 *     host-provided dispatcher so they flow through Nimbalyst's existing
 *     tool-permission system (mirrors Claude Code's canUseTool callback).
 *
 * Backed by Phase 0 spike findings; see
 * `nimbalyst-local/plans/codex-app-server-protocol-migration.md`.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { buildDocumentAttachmentPromptText } from '../providers/codex/documentAttachmentPrompt';
import { describeCodexConfigError } from './codexConfigError';
import { reverseCodexPatch, type CodexPatchKind } from '../providers/codex/patchReverse';
import {
  AgentProtocol,
  ProtocolSession,
  SessionOptions,
  ProtocolMessage,
  ProtocolEvent,
  ToolResult,
} from './ProtocolInterface';
import { JsonRpcClient, JsonRpcError, JsonRpcNotSentError } from './codexAppServer/jsonRpcClient';
import { runCodexSideQuestion } from './codexAppServer/codexSideQuestion';
import type { SteerTurnResult } from '../AIProvider';
import { observeCodexShellTracking, prepareCodexShellTracking, type CodexShellTrackingRegistration } from './codexAppServer/shellTracking';
import {
  getCodexVendorPathEntries,
  resolveCodexBinaryPath,
} from './codexAppServer/codexAppServerBinary';
import { terminateOwnedProcessTree } from './processTreeTermination';
import { DECLINED_COMMAND_RESULT, DECLINED_FILE_CHANGE_RESULT } from './codexAppServer/approvalDecisions';
import type {
  AnyItem,
  CommandExecutionApprovalResponse,
  DynamicToolCallParams,
  DynamicToolCallResponse,
  ErrorNotification,
  FileChangeApprovalResponse,
  FileChangeChange,
  FileChangeItem,
  InitializeResponse,
  ItemCompletedNotification,
  ItemFileChangeRequestApprovalParams,
  ItemCommandExecutionRequestApprovalParams,
  ItemPermissionsRequestApprovalParams,
  ItemStartedNotification,
  LegacyReviewDecision,
  McpElicitationResponse,
  PermissionsApprovalResponse,
  ThreadResumeResponse,
  ThreadStartParams,
  ThreadStartResponse,
  SkillsListResponse,
  ThreadTokenUsageUpdatedNotification,
  TokenUsage,
  TurnCompletedNotification,
  TurnInterruptParams,
  TurnStartParams,
  UserInputElement,
  WarningNotification,
} from './codexAppServer/types';

// ---- Dynamic tool surface (plumbed but unused in this milestone) ----

export interface DynamicToolSpec {
  name: string;
  description: string;
  inputSchema: unknown;
  namespace?: string;
  deferLoading?: boolean;
}

/**
 * Host-provided dispatcher for codex's server-to-client requests. Maps each
 * approval/elicitation/tool-call request to a Nimbalyst surface (the existing
 * tool-permission system, dialog system, etc.). Returns the response shape
 * codex expects for that method.
 */
/** What the protocol knows about the session an approval request belongs to. */
export interface CodexApprovalContext {
  /** Nimbalyst session id from `SessionOptions.raw.nimbalystSessionId`. */
  nimbalystSessionId?: string;
  workspacePath: string;
  /** Changes from the `fileChange` item that shares the request's `itemId`, when seen. */
  fileChanges?: FileChangeChange[];
}

export interface CodexAppServerHostBindings {
  /** Decide whether codex should be allowed to apply a file-change patch. */
  approveFileChange?: (params: ItemFileChangeRequestApprovalParams, context: CodexApprovalContext) => Promise<FileChangeApprovalResponse>;
  /** Decide whether codex should be allowed to run a shell command. */
  approveCommandExecution?: (params: ItemCommandExecutionRequestApprovalParams, context: CodexApprovalContext) => Promise<CommandExecutionApprovalResponse>;
  /** Decide a request for extra sandbox permissions (network, file system). */
  approvePermissions?: (params: ItemPermissionsRequestApprovalParams, context: CodexApprovalContext) => Promise<PermissionsApprovalResponse>;
  /** Handle an MCP elicitation prompt (MCP tool approval / form prompt). */
  handleMcpElicitation?: (params: unknown) => Promise<McpElicitationResponse> | McpElicitationResponse;
  /**
   * Handle a tool-driven user-input prompt (`item/tool/requestUserInput`).
   * `request` identifies the live request: its JSON-RPC id, and
   * notifications and exit of the child that sent it.
   */
  handleToolUserInput?: (params: unknown, request: CodexServerRequestContext) => Promise<unknown> | unknown;
  /**
   * An agent message that asks the person something without a server
   * request: `delivery: "async"` with `questions` (Codex 0.177's default way
   * of asking). Codex keeps the turn running (it sleeps) until input arrives;
   * the answer goes in through `turn/steer` on that turn. Notification only:
   * nothing is sent back unless `request.steer` is called.
   */
  onAsyncUserQuestions?: (event: CodexAsyncUserQuestions, request: CodexAsyncQuestionContext) => void;
  /** Execute a host-registered dynamic tool. Phase 2 plumbing; no callers yet. */
  callDynamicTool?: (params: DynamicToolCallParams) => Promise<DynamicToolCallResponse> | DynamicToolCallResponse;
}

/** The live server request a host binding is answering. */
export interface CodexServerRequestContext extends Omit<CodexApprovalContext, 'fileChanges'> {
  /** The request's JSON-RPC id; `serverRequest/resolved` names it. */
  rpcId: string | number;
  /** Subscribe to the child's notifications. Returns an unsubscribe. */
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  /** Called once when the child exits; at once if it already has. Returns an unsubscribe. */
  onExit(listener: () => void): () => void;
}

/** `item/completed` of an `agentMessage` with `delivery: "async"` and questions. */
export interface CodexAsyncUserQuestions {
  threadId: string;
  turnId: string;
  itemId: string;
  text: string;
  questions: Array<{ title: string; options: string[] | null }>;
}

export interface CodexAsyncQuestionContext extends Omit<CodexServerRequestContext, 'rpcId'> {
  /**
   * Send text into the turn that asked, with that turn as Codex's
   * `expectedTurnId` precondition. `delivered: true` is Codex's reply naming
   * that turn; `false` means nothing was applied (no such active turn, or
   * the child is gone before the write). A throw means the write may have
   * reached Codex with no reply.
   */
  steer(text: string): Promise<SteerTurnResult>;
}

export type CodexAppServerMessage = ProtocolMessage & Pick<TurnStartParams, 'serviceTierForTurn'>;

export interface CodexAppServerProtocolOptions {
  apiKey?: string;
  /** Resolver for the codex binary path in packaged builds. Optional in dev. */
  resolveCodexPathOverride?: () => string | undefined;
  /** Host approvals/dynamic-tools dispatcher. */
  host?: CodexAppServerHostBindings;
  /** Optional client info to send in initialize. */
  clientInfo?: { name: string; version: string };
  /** Injectable exact-tree terminator for deterministic lifecycle tests. */
  terminateProcessTreeOverride?: (child: ChildProcessWithoutNullStreams) => void;
}

interface AppServerSessionRaw {
  child: ChildProcessWithoutNullStreams;
  client: JsonRpcClient;
  threadId: string;
  options: SessionOptions;
  initResponse: InitializeResponse;
  /** Per-session dynamic tools registered for codex to call back into. */
  dynamicTools: DynamicToolSpec[];
  /** Snapshot of any uncompleted turn for abort handling. */
  activeTurnId: string | null;
  /** Only a user turn accepts input. Terminal frames can precede iterator cleanup. */
  steerTarget?: { turnId: string; compacting: boolean };
  /** stderr buffer for diagnostic surface on failure. */
  stderrTail: string[];
  /** Prevent duplicate cleanup from re-targeting a PID after it exits. */
  cleanupStarted: boolean;
  shellTracking?: CodexShellTrackingRegistration;
}

export class CodexAppServerProtocol implements AgentProtocol {
  readonly platform = 'codex-app-server';
  /** Populated asynchronously by registerSkillRoots (#1253). */
  private skillNames: string[] = [];

  private apiKey: string;
  private readonly resolveCodexPathOverride: () => string | undefined;
  private readonly host: CodexAppServerHostBindings;
  private readonly clientInfo: { name: string; version: string };
  private readonly terminateProcessTree: (child: ChildProcessWithoutNullStreams) => void;

  constructor(options: CodexAppServerProtocolOptions = {}) {
    this.apiKey = options.apiKey ?? '';
    this.resolveCodexPathOverride = options.resolveCodexPathOverride ?? (() => undefined);
    this.host = options.host ?? {};
    this.clientInfo = options.clientInfo ?? { name: 'nimbalyst', version: '0.0.0' };
    this.terminateProcessTree = options.terminateProcessTreeOverride
      ?? ((child) => terminateOwnedProcessTree(child));
  }

  setApiKey(apiKey: string): void {
    this.apiKey = apiKey;
  }

  /**
   * Spawn a new codex app-server child, complete the JSON-RPC handshake, and
   * start a fresh thread. Each `ProtocolSession` owns its child process.
   */
  async createSession(options: SessionOptions): Promise<ProtocolSession> {
    const raw = await this.spawnAndInit(options);
    const startParams = buildCodexThreadStartParams(raw.options);
    const startResponse = await raw.client.request<ThreadStartResponse>('thread/start', startParams).then(async response => {
      await validateCodexSandbox(response.sandbox, startParams.sandbox, raw.client);
      return response;
    }).catch(error => {
      this.killChild(raw);
      throw error;
    });
    const threadId = startResponse?.thread?.id;
    if (!threadId) {
      this.killChild(raw);
      throw new Error('[CodexAppServer] thread/start did not return a thread id');
    }
    raw.threadId = threadId;
    // console.log('[CODEX][APPSERVER] thread started:', threadId);
    return {
      id: threadId,
      platform: this.platform,
      raw: raw as unknown as ProtocolSession['raw'],
    };
  }

  /**
   * Spawn a fresh codex app-server and resume an existing thread by id.
   *
   * Every resume spawns a fresh codex child (the previous one died with the
   * previous Nimbalyst process), so the new child has no MCP servers, no
   * sandbox config, no approval policy, etc. attached until we tell it. The
   * codex v2 ThreadResumeParams schema accepts the same configuration surface
   * as ThreadStartParams (minus `ephemeral`), so we forward everything we
   * pass on first start. Without this, resumed threads start with codex's
   * defaults and the agent sees zero MCP tools available -- breaking
   * `developer_git_commit_proposal`, AskUserQuestion, and every other
   * Nimbalyst-internal tool that ships through the nimbalyst MCP servers.
   */
  async resumeSession(sessionId: string, options: SessionOptions): Promise<ProtocolSession> {
    const raw = await this.spawnAndInit(options);
    const startParams = buildCodexThreadStartParams(raw.options);
    // ThreadResumeParams accepts the same surface as ThreadStartParams minus
    // `ephemeral`. Drop it and replace `model: null` with omission so codex
    // can fall back to the persisted thread's model when we have no override.
    const { ephemeral: _ephemeral, model, ...resumeBase } = startParams as ThreadStartParams & { ephemeral?: boolean };
    const resumeParams: Record<string, unknown> = {
      ...resumeBase,
      threadId: sessionId,
    };
    if (model !== null && model !== undefined) {
      resumeParams.model = model;
    }
    try {
      const resumeResponse = await raw.client.request<ThreadResumeResponse>('thread/resume', resumeParams);
      await validateCodexSandbox(resumeResponse.sandbox, startParams.sandbox, raw.client);
      raw.threadId = resumeResponse?.thread?.id ?? sessionId;
      // console.log('[CODEX][APPSERVER] thread resumed:', raw.threadId);
      return { id: raw.threadId, platform: this.platform, raw: raw as unknown as ProtocolSession['raw'] };
    } catch (err) {
      // #1254: this used to fall back to thread/start. The transcript still
      // rendered every prior message, so a dropped history looked like the
      // agent had spontaneously forgotten the conversation rather than like
      // something had failed. Surface it and let the caller decide -- an
      // interrupted turn is recoverable, silently discarded context is not.
      this.killChild(raw);
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `[CodexAppServer] thread/resume failed for thread ${sessionId}: ${detail}. `
        + 'The saved conversation is unchanged; resolve the error and retry this session.',
      );
    }
  }

  /**
   * Codex's `thread/fork` does support forking, but for parity with the SDK
   * adapter (which currently treats fork as "new thread") we start a new
   * thread. Future work could plumb the real fork RPC through.
   */
  async forkSession(_sessionId: string, options: SessionOptions): Promise<ProtocolSession> {
    return this.createSession(options);
  }

  async *sendMessage(session: ProtocolSession, message: CodexAppServerMessage): AsyncIterable<ProtocolEvent> {
    const raw = this.assertRaw(session);
    // Prefer the per-message signal: `raw.options.abortSignal` is the signal
    // of the turn that CREATED the session, which is stale for every turn
    // that reuses the cached ProtocolSession (NIM-1607).
    const abortSignal = message.abortSignal
      ?? (raw.options as unknown as { abortSignal?: AbortSignal })?.abortSignal
      ?? (session.raw as { options?: { abortSignal?: AbortSignal } })?.options?.abortSignal;

    // Drain queue: notifications and one terminating turn event are pushed by
    // the JsonRpcClient handler; the generator below awaits them.
    const queue: Array<{ kind: 'event'; event: ProtocolEvent } | { kind: 'end' } | { kind: 'fail'; error: Error } | { kind: 'abort' }> = [];
    let waiters: Array<(v: unknown) => void> = [];
    const push = (entry: typeof queue[number]) => {
      if (entry.kind !== 'event') raw.steerTarget = undefined;
      queue.push(entry);
      const w = waiters;
      waiters = [];
      for (const r of w) r(undefined);
    };

    let usage: CodexUsage | undefined;
    let contextFillTokens: number | undefined;
    let contextWindow: number | undefined;
    let fullText = '';

    const unsubscribers: Array<() => void> = [];
    // Codex can flush the turn/start response and the first notifications in
    // one stdout chunk. Hold turn-scoped events until the response establishes
    // which turn this generator owns.
    let turnStartResolved = false;
    const pendingTurnNotifications: Array<{ method: string; params: unknown }> = [];

    const dispatchOwnedNotification = (method: string, params: unknown) => {
      const routing = extractNotificationRouting(params);
      // A single app-server process multiplexes collaboration child threads.
      // Their output remains Codex-internal and must never enter or terminate
      // the owning Nimbalyst session's root stream.
      if (routing.threadId && routing.threadId !== raw.threadId) {
        return;
      }
      if (routing.turnId && !turnStartResolved) {
        pendingTurnNotifications.push({ method, params });
        return;
      }
      if (routing.turnId && raw.activeTurnId && routing.turnId !== raw.activeTurnId) {
        return;
      }

      const item = (params as { item?: { type?: string } } | undefined)?.item;
      if (raw.steerTarget && item?.type === 'contextCompaction') {
        if (method === 'item/started') raw.steerTarget.compacting = true;
        if (method === 'item/completed') raw.steerTarget.compacting = false;
      }

      try {
        this.dispatchNotification(
          method,
          params,
          push,
          raw,
          (delta) => { fullText += delta; },
          (u) => { usage = u; },
          (c) => {
            if (c.contextFillTokens !== undefined) contextFillTokens = c.contextFillTokens;
            if (c.contextWindow !== undefined) contextWindow = c.contextWindow;
          },
        );
      } catch (err) {
        push({ kind: 'fail', error: err instanceof Error ? err : new Error(String(err)) });
      }
    };
    const onNotification = (method: string, params: unknown) => {
      dispatchOwnedNotification(method, params);
    };
    // Capture the unsubscribe so the next turn on this same ProtocolSession does
    // not re-process notifications through this turn's handler. Without this,
    // sendSessionNamingReminder (which runs a second sendMessage on the same
    // session) would double-process every notification: duplicate raw_event,
    // duplicate tool_call from a single item/completed, duplicate completion.
    unsubscribers.push(raw.client.onNotification(onNotification));

    // Wake the pump on abort. Without this, a cancel that lands while we're
    // parked awaiting the next notification is never observed (the aborted
    // check in the loop only runs after an event arrives): turn/interrupt is
    // never sent, the generator never unwinds, and the session stays
    // 'running' forever (NIM-1607). The interrupt is fire-and-forget -- the
    // child may be dead (slept machine, hung codex), and the pump must end
    // regardless of whether codex ever responds.
    let interruptRequested = false;
    const requestInterrupt = () => {
      if (interruptRequested) return;
      // Before turn/start resolves there is no turn to interrupt; the pump
      // still unwinds on the queued 'abort' entry, so skipping the RPC here is
      // safe. Sending without turnId is rejected (-32600) and leaves the turn
      // running (NIM-1607 follow-on).
      if (!raw.activeTurnId) return;
      interruptRequested = true;
      const params: TurnInterruptParams = { threadId: raw.threadId, turnId: raw.activeTurnId };
      Promise.resolve(raw.client.request('turn/interrupt', params))
        .catch((err) => console.warn('[CODEX][APPSERVER] turn/interrupt failed:', err));
    };
    const onAbort = () => {
      requestInterrupt();
      push({ kind: 'abort' });
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
        unsubscribers.push(() => abortSignal.removeEventListener('abort', onAbort));
      }
    }

    // Start the turn. Errors from the request itself are surfaced as fail.
    const turnInput = await this.buildInput(message);
    let turnStartResultId: string | null = null;
    try {
      const turnStart = await raw.client.request<{ turn?: { id?: string } }>('turn/start', {
        threadId: raw.threadId,
        input: turnInput,
        ...(message.serviceTierForTurn && { serviceTierForTurn: message.serviceTierForTurn }),
      } as TurnStartParams);
      turnStartResultId = turnStart?.turn?.id ?? null;
      raw.activeTurnId = turnStartResultId;
      // The provider's internal naming reminder omits sessionId.
      raw.steerTarget = typeof turnStartResultId === 'string' && turnStartResultId && message.sessionId && !abortSignal?.aborted
        ? { turnId: turnStartResultId, compacting: false } : undefined;
      turnStartResolved = true;
      for (const pending of pendingTurnNotifications.splice(0)) {
        dispatchOwnedNotification(pending.method, pending.params);
      }
    } catch (err) {
      for (const unsub of unsubscribers) unsub();
      const baseMsg = err instanceof Error ? err.message : String(err);
      yield {
        type: 'error',
        error: appendStderrTail(baseMsg, raw),
      };
      return;
    }

    // Pump events until we see the terminating queue entry.
    try {
      while (true) {
        if (abortSignal?.aborted) {
          requestInterrupt();
        }
        while (queue.length === 0) {
          await new Promise<void>((resolve) => waiters.push(() => resolve()));
        }
        const entry = queue.shift()!;
        if (entry.kind === 'abort') {
          // Cancelled turn: unwind silently -- no complete (the turn didn't
          // finish) and no error (the caller asked for this).
          return;
        }
        if (entry.kind === 'event') {
          yield entry.event;
          continue;
        }
        if (entry.kind === 'fail') {
          yield { type: 'error', error: appendStderrTail(entry.error.message, raw) };
          return;
        }
        if (entry.kind === 'end') {
          yield {
            type: 'complete',
            content: fullText,
            usage: usage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
            // turn/completed carries no usage on this transport, so both of
            // these come from thread/tokenUsage/updated earlier in the turn.
            ...(contextFillTokens !== undefined ? { contextFillTokens } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          };
          return;
        }
      }
    } finally {
      for (const unsub of unsubscribers) {
        try { unsub(); } catch { /* noop */ }
      }
      raw.activeTurnId = null;
      raw.steerTarget = undefined;
      raw.shellTracking?.endTurn();
    }
  }

  /**
   * `/btw`: answer a side question from the thread's conversation in a
   * temporary fork on its own app-server process (see codexSideQuestion.ts).
   */
  async askSideQuestion(threadId: string, question: string, options: {
    workspacePath: string; env?: Record<string, string> | null; signal: AbortSignal;
  }): Promise<string> {
    const binary = resolveCodexBinaryPath(this.resolveCodexPathOverride);
    const env = this.buildEnv({
      workspacePath: options.workspacePath,
      raw: options.env ? { codexEnv: options.env } : {},
    } as SessionOptions, binary);
    return runCodexSideQuestion({
      binary, env, cwd: options.workspacePath, threadId, question, signal: options.signal,
      clientInfo: this.clientInfo, terminate: this.terminateProcessTree,
    });
  }

  async steerCurrentTurn(session: ProtocolSession, text: string): Promise<SteerTurnResult> {
    const raw = this.assertRaw(session);
    const target = raw.steerTarget;
    if (!target || target.compacting || raw.cleanupStarted || target.turnId !== raw.activeTurnId || !text.trim()) {
      return { delivered: false };
    }
    // No await before writing. A timeout, disconnect or bad acknowledgement
    // must escape, since returning false would resubmit possibly accepted work.
    try {
      const result = await raw.client.request<{ turnId: string }>('turn/steer', {
        threadId: raw.threadId,
        expectedTurnId: target.turnId,
        input: [{ type: 'text', text }],
      }, 5_000);
      if (result?.turnId !== target.turnId) throw new Error('Unconfirmed Codex steer');
      return { delivered: true };
    } catch (error) {
      if (error instanceof JsonRpcNotSentError) return { delivered: false };
      // Invalid request (including stale turn), unknown method or invalid params.
      if (error instanceof JsonRpcError && [-32600, -32601, -32602].includes(error.code)) {
        return { delivered: false };
      }
      throw error;
    }
  }

  /**
   * Compact the thread's context via the app-server's own RPC (#1252).
   *
   * Codex runs compaction as a full turn of its own: `turn/started` ->
   * `item/started` with `{ type: 'contextCompaction' }` -> `item/completed` ->
   * `turn/completed`. The RPC itself resolves as soon as that turn is
   * accepted, so this returning is "compaction started", not "compaction
   * finished". The follow-up `thread/tokenUsage/updated` is what reports the
   * reduced fill.
   */
  async compactSession(session: ProtocolSession): Promise<void> {
    const raw = this.assertRaw(session);
    if (!raw.threadId) {
      throw new Error('[CodexAppServer] cannot compact: no active thread');
    }
    // Explicit compact starts a separate turn. Never target it or the old turn.
    raw.steerTarget = undefined;
    try {
      await raw.client.request('thread/compact/start', { threadId: raw.threadId });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`[CodexAppServer] thread/compact/start failed: ${detail}`);
    }
  }

  abortSession(session: ProtocolSession): void {
    const raw = this.assertRaw(session);
    raw.steerTarget = undefined;
    raw.shellTracking?.endTurn();
    if (raw.activeTurnId && raw.threadId) {
      const params: TurnInterruptParams = { threadId: raw.threadId, turnId: raw.activeTurnId };
      raw.client.notify('turn/interrupt', params);
    }
  }

  cleanupSession(session: ProtocolSession): void {
    const raw = (session.raw as unknown as AppServerSessionRaw | undefined);
    if (!raw) return;
    this.killChild(raw);
  }

  // ---- internals ----

  private assertRaw(session: ProtocolSession): AppServerSessionRaw {
    const raw = session.raw as unknown as AppServerSessionRaw | undefined;
    if (!raw || !raw.client || !raw.child) {
      throw new Error('[CodexAppServer] session has no live child process');
    }
    return raw;
  }

  private killChild(raw: AppServerSessionRaw): void {
    if (raw.cleanupStarted) return;
    raw.cleanupStarted = true;
    raw.shellTracking?.dispose();
    try { raw.client.close('cleanup'); } catch { /* noop */ }
    this.terminateProcessTree(raw.child);
  }

  private async spawnAndInit(options: SessionOptions): Promise<AppServerSessionRaw> {
    const binary = resolveCodexBinaryPath(this.resolveCodexPathOverride);
    const tracking = await prepareCodexShellTracking(options);
    const env = this.buildEnv(options, binary);
    Object.assign(env, tracking?.registration.env);
    const cwd = options.workspacePath || process.cwd();
    // console.log('[CODEX][APPSERVER] spawning child:', {
    //   binary,
    //   cwd,
    //   helperPathEntries: getCodexVendorPathEntries(binary),
    // });
    const child = spawn(binary, [...(tracking?.args ?? []), 'app-server', '--listen', 'stdio://'], {
      env,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stderrTail = captureCodexStderr(child.stderr);
    const client = new JsonRpcClient(child, {
      logger: {
        log: (m, ...a) => console.log('[CODEX][APPSERVER]', m, ...a),
        warn: (m, ...a) => console.warn('[CODEX][APPSERVER]', m, ...a),
      },
    });
    child.once('exit', () => tracking?.registration.dispose());
    this.wireServerRequestHandlers(client, child, {
      nimbalystSessionId: typeof options.raw?.nimbalystSessionId === 'string' ? options.raw.nimbalystSessionId : undefined,
      workspacePath: cwd,
    });
    let initResponse: InitializeResponse;
    try {
      initResponse = await client.request<InitializeResponse>('initialize', {
        clientInfo: this.clientInfo,
        capabilities: { experimentalApi: true },
      });
      client.notify('initialized', {});
      if (tracking) {
        try {
          const trust = await tracking.trust(client);
          options = { ...options, raw: { ...options.raw, codexConfigOverrides: {
            ...(options.raw?.codexConfigOverrides as Record<string, unknown> ?? {}), ...trust,
          } } };
        } catch (error) {
          tracking.registration.unavailable?.();
          tracking.registration.dispose();
          console.warn('[CodexShellTracking] Hooks unavailable; shell attribution disabled:', error);
        }
      }
    } catch (err) {
      try { client.close('init failed'); } catch { /* noop */ }
      this.terminateProcessTree(child);
      tracking?.registration.dispose();
      const tail = stderrTail.join('').slice(-2000);
      const rawError = `${err instanceof Error ? err.message : String(err)}${tail ? `\nstderr tail: ${tail}` : ''}`;
      const configHint = describeCodexConfigError(rawError);
      throw new Error(`[CodexAppServer] initialize failed: ${rawError}${configHint ? `\n\n${configHint}` : ''}`);
    }
    this.registerSkillRoots(client, cwd);
    const raw: AppServerSessionRaw = {
      child,
      client,
      threadId: '',
      options,
      initResponse,
      dynamicTools: this.extractDynamicTools(options),
      activeTurnId: null,
      stderrTail,
      cleanupStarted: false,
      shellTracking: tracking?.registration,
    };
    observeCodexShellTracking(client, raw.shellTracking, () => raw.threadId, () => raw.activeTurnId);
    return raw;
  }
  /**
   * Point codex at Nimbalyst's exported skills (#1253).
   *
   * `AgentWorkflowService.syncCodexExports` already writes every Codex-targeted
   * skill to `<workspace>/.agents/skills/.nimbalyst-generated/<name>/SKILL.md`,
   * but codex only scans its own roots, so the agent saw none of them and
   * plans built with the planning skills had no instructions to execute
   * against. Registering the root closes that gap natively -- no prompt
   * injection, and codex keeps owning skill resolution.
   *
   * Deliberately NOT awaited. The request is written to stdin before
   * `thread/start`, and codex processes stdin in order, so the roots are
   * registered first either way -- blocking on the response would just add a
   * round trip to every session start and make an older codex that never
   * answers hang the whole spawn. Failures are logged, never fatal: skills are
   * an enhancement, not a precondition for running a turn.
   */
  private registerSkillRoots(client: JsonRpcClient, cwd: string): void {
    Promise.resolve(
      client.request('skills/extraRoots/set', {
        extraRoots: [path.join(cwd, '.agents', 'skills', '.nimbalyst-generated')],
      }),
    )
      .then(() => client.request<SkillsListResponse>('skills/list', {}))
      .then((response) => {
        // Cached for the `/` typeahead, which is synchronous and cannot wait on
        // an RPC. An empty cache renders as "no skills" rather than blocking.
        const names = (response?.data ?? [])
          .flatMap((group) => group?.skills ?? [])
          .map((skill) => skill?.name)
          .filter((name): name is string => typeof name === 'string' && name.length > 0);
        this.skillNames = Array.from(new Set(names)).sort();
      })
      .catch((err) => {
        console.warn('[CODEX][APPSERVER] skills registration failed; Nimbalyst skills will not be visible to the agent:', err);
      });
  }

  /** Skill names reported by the last `skills/list`, for the `/` typeahead. */
  getSkillNames(): string[] {
    return [...this.skillNames];
  }

  private extractDynamicTools(options: SessionOptions): DynamicToolSpec[] {
    const raw = options.raw?.codexDynamicTools;
    if (!Array.isArray(raw)) return [];
    return raw.filter((t): t is DynamicToolSpec => !!t && typeof (t as { name?: unknown }).name === 'string');
  }

  private buildEnv(options: SessionOptions, binaryPath?: string): NodeJS.ProcessEnv {
    const baseEnv: NodeJS.ProcessEnv = {};
    // `codexEnvExclusive`: the host supplied the child's whole environment in
    // `codexEnv`; nothing of this process's is inherited.
    if (options.raw?.codexEnvExclusive !== true) {
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) baseEnv[k] = v;
      }
    }
    const rawEnv = options.raw?.codexEnv;
    if (rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)) {
      for (const [k, v] of Object.entries(rawEnv as Record<string, string>)) {
        baseEnv[k] = v;
      }
    }
    const extraPathEntries = binaryPath ? getCodexVendorPathEntries(binaryPath) : [];
    if (extraPathEntries.length > 0) {
      const existingPath = baseEnv.PATH ?? baseEnv.Path ?? '';
      const existingEntries = existingPath
        .split(path.delimiter)
        .map((entry) => entry.trim())
        .filter(Boolean);
      const mergedPath = Array.from(new Set([...extraPathEntries, ...existingEntries])).join(path.delimiter);
      baseEnv.PATH = mergedPath;
      delete baseEnv.Path;
    }
    if (this.apiKey) baseEnv.CODEX_API_KEY = this.apiKey;
    return baseEnv;
  }

  private async buildInput(message: ProtocolMessage): Promise<UserInputElement[]> {
    const elements: UserInputElement[] = [{ type: 'text', text: message.content }];
    for (const attachment of message.attachments ?? []) {
      if (!attachment.filepath) continue;
      if (attachment.type === 'document') {
        elements.push({ type: 'text', text: await buildDocumentAttachmentPromptText(attachment) });
      } else if (attachment.type === 'image') {
        elements.push({ type: 'localImage', path: attachment.filepath });
      }
    }
    return elements;
  }

  /**
   * Register handlers for codex's server-to-client requests. Each handler
   * delegates to the host bindings (Nimbalyst's permission system, dialog
   * surface, etc.). Approval requests fail closed when no host binding is
   * available. Every reply must match the v2 schema exactly: Codex cannot
   * deserialize an unknown decision (the old `'denied'` string was one).
   */
  private wireServerRequestHandlers(
    client: JsonRpcClient,
    child: ChildProcessWithoutNullStreams,
    session: Omit<CodexApprovalContext, 'fileChanges'>,
  ): void {
    let exited = false;
    const exitListeners = new Set<() => void>();
    child.once('exit', () => {
      exited = true;
      const listeners = [...exitListeners];
      exitListeners.clear();
      for (const listener of listeners) {
        try { listener(); } catch (err) { console.warn('[CODEX][APPSERVER] exit listener threw:', err); }
      }
    });
    const liveContext = {
      ...session,
      onNotification: (listener: (method: string, params: unknown) => void) => client.onNotification(listener),
      onExit: (listener: () => void) => {
        if (exited) { listener(); return () => {}; }
        exitListeners.add(listener);
        return () => { exitListeners.delete(listener); };
      },
    };

    if (this.host.onAsyncUserQuestions) {
      const onAsync = this.host.onAsyncUserQuestions;
      client.onNotification((method, params) => {
        if (method !== 'item/completed') return;
        const p = params as { threadId?: unknown; turnId?: unknown; item?: Record<string, unknown> } | undefined;
        const item = p?.item;
        if (item?.type !== 'agentMessage' || item.delivery !== 'async') return;
        const questions = Array.isArray(item.questions)
          ? (item.questions as Array<Record<string, unknown>>)
            .filter((q) => typeof q?.title === 'string' && q.title.length > 0)
            .map((q) => ({
              title: q.title as string,
              options: Array.isArray(q.options) ? (q.options as unknown[]).filter((o): o is string => typeof o === 'string') : null,
            }))
          : [];
        if (questions.length === 0 || typeof p?.threadId !== 'string' || typeof p.turnId !== 'string' || typeof item.id !== 'string') return;
        const threadId = p.threadId;
        const turnId = p.turnId;
        const event: CodexAsyncUserQuestions = { threadId, turnId, itemId: item.id, text: typeof item.text === 'string' ? item.text : '', questions };
        try {
          onAsync(event, {
            ...liveContext,
            steer: async (text: string): Promise<SteerTurnResult> => {
              if (exited || !text.trim()) return { delivered: false };
              try {
                const result = await client.request<{ turnId: string }>('turn/steer', {
                  threadId,
                  expectedTurnId: turnId,
                  input: [{ type: 'text', text }],
                }, 5_000);
                if (result?.turnId !== turnId) throw new Error('Unconfirmed Codex steer');
                return { delivered: true };
              } catch (error) {
                if (error instanceof JsonRpcNotSentError) return { delivered: false };
                // Invalid request (including a turn that is no longer active), unknown method or invalid params.
                if (error instanceof JsonRpcError && [-32600, -32601, -32602].includes(error.code)) return { delivered: false };
                throw error;
              }
            },
          });
        } catch (err) {
          console.warn('[CODEX][APPSERVER] async question handler threw:', err);
        }
      });
    }

    // A file-change approval request carries no paths. Codex sends the
    // `fileChange` item (`item/started`) first, so keep its changes by item id.
    const fileChangesByItemId = new Map<string, FileChangeChange[]>();
    client.onNotification((method, params) => {
      const item = (params as ItemStartedNotification | undefined)?.item;
      if (item?.type !== 'fileChange') return;
      if (method === 'item/started') fileChangesByItemId.set(item.id, (item as FileChangeItem).changes);
      else if (method === 'item/completed') fileChangesByItemId.delete(item.id);
    });

    client.setServerRequestHandler('item/fileChange/requestApproval', async (raw): Promise<FileChangeApprovalResponse> => {
      const params = raw as ItemFileChangeRequestApprovalParams;
      if (this.host.approveFileChange) {
        return this.host.approveFileChange(params, { ...session, fileChanges: fileChangesByItemId.get(params.itemId) });
      }
      console.error('[CODEX][APPSERVER] file change approval with no host binding; declining', { itemId: params.itemId });
      return { decision: 'decline' };
    });

    client.setServerRequestHandler('item/commandExecution/requestApproval', async (raw): Promise<CommandExecutionApprovalResponse> => {
      const params = raw as ItemCommandExecutionRequestApprovalParams;
      if (this.host.approveCommandExecution) return this.host.approveCommandExecution(params, session);
      console.error('[CODEX][APPSERVER] command approval with no host binding; declining', { itemId: params.itemId });
      return { decision: 'decline' };
    });

    client.setServerRequestHandler('item/permissions/requestApproval', async (raw): Promise<PermissionsApprovalResponse> => {
      const params = raw as ItemPermissionsRequestApprovalParams;
      if (this.host.approvePermissions) return this.host.approvePermissions(params, session);
      console.error('[CODEX][APPSERVER] permissions approval with no host binding; granting nothing', { itemId: params.itemId });
      return { permissions: {}, scope: 'turn' };
    });

    // Legacy v1 approvals. The v2 app-server sends the `item/*` requests above
    // instead; if a v1 request ever arrives, refuse it rather than guess its shape.
    const legacyDecline = (method: string): { decision: LegacyReviewDecision } => {
      console.error(`[CODEX][APPSERVER] unsupported legacy ${method}; declining`);
      return { decision: { denied: { rejection: 'Nimbalyst does not support legacy Codex approval requests.' } } };
    };
    client.setServerRequestHandler('applyPatchApproval', async () => legacyDecline('applyPatchApproval'));
    client.setServerRequestHandler('execCommandApproval', async () => legacyDecline('execCommandApproval'));

    client.setServerRequestHandler('mcpServer/elicitation/request', async (raw) => {
      if (this.host.handleMcpElicitation) return this.host.handleMcpElicitation(raw);
      // Nimbalyst MCP tools own their durable prompt flows. Returning `null` fails
      // codex's deserializer ("invalid type: null, expected struct
      // McpServerElicitationRequestResponse") and codex then reports every
      // nimbalyst MCP tool call as "user rejected MCP tool call" (#797).
      const autoAccept: McpElicitationResponse = { action: 'accept', content: null, _meta: null };
      return autoAccept;
    });

    client.setServerRequestHandler('item/tool/requestUserInput', async (raw, meta) => {
      if (this.host.handleToolUserInput) return this.host.handleToolUserInput(raw, { ...liveContext, rpcId: meta.id });
      return null;
    });

    client.setServerRequestHandler('item/tool/call', async (raw) => {
      const params = raw as DynamicToolCallParams;
      if (this.host.callDynamicTool) {
        const result = await this.host.callDynamicTool(params);
        return result;
      }
      return { isError: true, content: [{ type: 'text', text: `dynamic tool ${params.tool} not registered on host` }] };
    });
  }

  /**
   * MCP tool calls codex has announced via `item/started` but not yet settled.
   *
   * Codex normally closes every one with an `item/completed`. Occasionally it
   * does not: the call is announced, never reaches our MCP server, and no
   * terminal event ever arrives. 13 of 3856 `update_session_meta` calls in one
   * install ended this way, clustered — once a session started dropping them it
   * kept dropping them. The server is not the culprit; a stale `/mcp/core`
   * connection answers every POST with a fast 404, never a hang.
   *
   * The damage is that the transcript keeps an in-flight tool call forever and
   * the agent goes on believing the call is merely slow. Sweeping at turn end
   * settles it and gives us a log line naming the tool.
   */
  private inFlightMcpCalls = new Map<
    string,
    { server: string; tool: string; arguments?: unknown; startedAt: number }
  >();

  /**
   * Settle every MCP tool call still open when a turn ends. A turn cannot end
   * with a legitimately-pending tool call: codex blocks the turn on it.
   */
  private sweepOrphanedMcpCalls(
    push: (entry: { kind: 'event'; event: ProtocolEvent } | { kind: 'end' } | { kind: 'fail'; error: Error }) => void,
    threadId: string | undefined,
    turnId: string | undefined,
  ): void {
    if (this.inFlightMcpCalls.size === 0) return;
    const orphans = [...this.inFlightMcpCalls.entries()];
    this.inFlightMcpCalls.clear();

    for (const [itemId, call] of orphans) {
      const waitedMs = Date.now() - call.startedAt;
      console.warn(
        `[CODEX][APPSERVER] tool call never settled: mcp__${call.server}__${call.tool} ` +
          `(item ${itemId}, ${waitedMs}ms) -- the turn ended with it still in flight`
      );
      push({
        kind: 'event',
        event: {
          type: 'tool_call',
          toolCall: {
            id: itemId,
            name: `mcp__${call.server}__${call.tool}`,
            arguments: call.arguments as Record<string, unknown> | undefined,
            result: {
              success: false,
              error: `The ${call.tool} call was never completed by the agent transport (waited ${waitedMs}ms).`,
            } as ToolResult,
            // Rides on the toolCall, not the metadata: the transcript adapter
            // forwards this object by reference, while metadata is dropped when
            // the provider re-yields the chunk. The host reads it to repair
            // calls whose effect would otherwise be silently lost.
            orphaned: true,
          } as NonNullable<ProtocolEvent['toolCall']> & { orphaned: boolean },
          metadata: {
            transport: 'app-server',
            threadId,
            turnId,
            itemId,
            orphaned: true,
          },
        },
      });
    }
  }

  /**
   * Translate a single codex notification into zero or more `ProtocolEvent`s.
   * Pushed entries terminate with either `{kind:'end'}` (turn/completed) or
   * `{kind:'fail',error}` (turn/failed).
   */
  private dispatchNotification(
    method: string,
    paramsUnknown: unknown,
    push: (entry: { kind: 'event'; event: ProtocolEvent } | { kind: 'end' } | { kind: 'fail'; error: Error }) => void,
    raw: AppServerSessionRaw,
    appendText: (delta: string) => void,
    setUsage: (u: CodexUsage) => void,
    setContext: (c: { contextFillTokens?: number; contextWindow?: number }) => void,
  ): void {
    const params = paramsUnknown as Record<string, unknown> | undefined;
    const summary = summarizeNotificationParams(method, paramsUnknown);
    void summary;
    // if (summary) {
    //   console.log('[CODEX][APPSERVER] notification:', method, summary);
    // }
    // Emit a raw_event for every notification so transcript persistence has a
    // complete log, just like the SDK adapter does for SDK events.
    push({
      kind: 'event',
      event: {
        type: 'raw_event',
        metadata: { transport: 'app-server', method, params },
      },
    });

    switch (method) {
      case 'item/started': {
        const n = params as unknown as ItemStartedNotification;
        this.handleItemStarted(n, push);
        return;
      }
      case 'item/completed': {
        const n = params as unknown as ItemCompletedNotification;
        this.handleItemCompleted(n, push, appendText);
        return;
      }
      case 'item/agentMessage/delta': {
        const delta = (params?.delta as string) || '';
        if (delta) {
          appendText(delta);
          push({ kind: 'event', event: { type: 'text', content: delta, metadata: { transport: 'app-server', itemId: params?.itemId } } });
        }
        return;
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const delta = (params?.delta as string) || '';
        if (delta) {
          push({ kind: 'event', event: { type: 'reasoning', content: delta, metadata: { transport: 'app-server', method, itemId: params?.itemId } } });
        }
        return;
      }
      case 'thread/tokenUsage/updated': {
        // The payload nests everything under `tokenUsage`; reading `usage`
        // here is what kept every Codex turn at zero tokens (#1251).
        const n = params as unknown as ThreadTokenUsageUpdatedNotification;
        const breakdown = n?.tokenUsage;
        if (!breakdown) return;

        // `total` is cumulative thread spend -- that is what the billing
        // counters want. `last` is the live context fill, which is the only
        // one that drops when the thread is compacted.
        const normalized = normalizeUsage(breakdown.total ?? breakdown.last);
        if (normalized) setUsage(normalized);

        // Settles on the `complete` event. A mid-turn snapshot would need a
        // `usage` case in AgentProtocolTranscriptAdapter, which drops the type
        // today -- emitting one here without that would be dead code.
        const fill = pickTokenTotal(breakdown.last);
        const window = breakdown.modelContextWindow;
        if (fill !== undefined || window !== undefined) {
          setContext({ contextFillTokens: fill, contextWindow: window });
        }
        return;
      }
      case 'turn/completed': {
        const n = params as unknown as TurnCompletedNotification;
        const usage = normalizeUsage(n.usage);
        if (usage) setUsage(usage);
        this.sweepOrphanedMcpCalls(push, n.threadId, n.turn?.id);
        if (n.turn?.status === 'failed') {
          const msg = n.turn?.error?.message ?? 'turn failed';
          push({ kind: 'fail', error: new Error(msg) });
        } else {
          push({ kind: 'end' });
        }
        return;
      }
      case 'turn/failed':
      case 'error': {
        const n = params as unknown as ErrorNotification;
        // Codex emits the same notification while it retries a transient
        // transport failure. `willRetry: true` explicitly means the turn is
        // still active, so keep the iterator subscribed for the eventual
        // recovery, terminal error, or turn completion (#1523).
        if (method === 'error' && n.willRetry === true) return;
        const msg = n?.error?.message ?? 'codex app-server error';
        this.sweepOrphanedMcpCalls(push, undefined, undefined);
        push({ kind: 'fail', error: new Error(msg) });
        return;
      }
      case 'warning': {
        const n = params as unknown as WarningNotification;
        console.warn('[CODEX][APPSERVER] warning:', n?.message);
        return;
      }
      case 'mcpServer/startupStatus/updated': {
        // Informational only.
        return;
      }
      case 'thread/started': {
        // threadId is already captured from thread/start response. Nothing to do.
        return;
      }
      default: {
        // Unknown notifications are preserved via the raw_event above. Don't spam logs.
        return;
      }
    }
  }

  private handleItemStarted(
    n: ItemStartedNotification,
    push: (entry: { kind: 'event'; event: ProtocolEvent }) => void,
  ): void {
    const item = n.item;
    if (!item) return;

    if (item.type === 'fileChange') {
      // Emit a synthetic "pre-edit baselines computed" event so the host's
      // SessionFileTracker can use it before the patch is on disk. The
      // diff-based reverse is best-effort and only meaningful for the host;
      // we attach it on the tool_call metadata.
      const fileItem = item as FileChangeItem;
      const baselines = this.computeBaselines(fileItem.changes);
      push({
        kind: 'event',
        event: {
          type: 'tool_call',
          toolCall: {
            id: fileItem.id,
            // Use the SDK-transport tool name so the renderer's special-case
            // routing in RichTranscriptView picks the main-enriched file_change
            // renderer. The 'apply_patch' label would fall
            // through to the generic EditToolResultCard path, which expects
            // {old_string,new_string} or {content} fields that the codex
            // change shape ({path, kind, diff}) does not provide.
            name: 'file_change',
            arguments: {
              changes: fileItem.changes,
            },
          },
          metadata: {
            transport: 'app-server',
            stage: 'started',
            fileChangeBaselines: baselines,
            threadId: n.threadId,
            turnId: n.turnId,
            itemId: fileItem.id,
            method: 'item/started',
          },
        },
      });
      return;
    }

    if (item.type === 'mcpToolCall') {
      // Emit an in-flight tool_call (no result yet) the moment codex enters
      // the MCP tool. Custom widgets like the GitCommitConfirmation and the
      // AskUserQuestion flow render off `tool_call_started`; without this
      // event the MCP tool blocks on the user's response while the widget --
      // which can't render until the canonical event lands -- never appears.
      // Mirrors the SDK adapter's `codexEventParser.ts:199-225` behavior of
      // surfacing mcp_tool_call on item.started with no `result` field.
      const mcp = item as AnyItem & {
        server: string;
        tool: string;
        arguments?: unknown;
      };
      if (!mcp.server || !mcp.tool) return;
      const startedId = (mcp as { id?: string }).id;
      if (startedId) {
        this.inFlightMcpCalls.set(startedId, {
          server: mcp.server,
          tool: mcp.tool,
          arguments: mcp.arguments,
          startedAt: Date.now(),
        });
      }
      push({
        kind: 'event',
        event: {
          type: 'tool_call',
          toolCall: {
            id: startedId,
            name: `mcp__${mcp.server}__${mcp.tool}`,
            arguments: mcp.arguments as Record<string, unknown> | undefined,
          },
          metadata: {
            transport: 'app-server',
            stage: 'started',
            threadId: n.threadId,
            turnId: n.turnId,
            itemId: startedId,
            method: 'item/started',
          },
        },
      });
      return;
    }

    if (this.isGenericToolLikeItem(item)) {
      push({
        kind: 'event',
        event: {
          type: 'tool_call',
          toolCall: {
            id: (item as { id?: string }).id,
            name: item.type,
            arguments: this.buildGenericToolLikeArguments(item),
          },
          metadata: {
            transport: 'app-server',
            stage: 'started',
            threadId: n.threadId,
            turnId: n.turnId,
            itemId: (item as { id?: string }).id,
            method: 'item/started',
          },
        },
      });
      return;
    }

    // Other items continue to surface only on item/completed by default.
  }

  private handleItemCompleted(
    n: ItemCompletedNotification,
    push: (entry: { kind: 'event'; event: ProtocolEvent }) => void,
    appendText: (delta: string) => void,
  ): void {
    const item = n.item;
    if (!item) return;
    switch (item.type) {
      case 'agentMessage': {
        // Final message text is also delivered piecemeal via deltas; surface
        // the completion explicitly so callers can flush state.
        const text = (item as AnyItem & { text?: string }).text ?? '';
        if (text) {
          // We've already accumulated deltas; do NOT re-emit text here to avoid
          // duplicate accumulation. Callers reading the `complete` event get
          // the full text.
          appendText(''); // no-op, keeps reference live
        }
        return;
      }
      case 'reasoning': {
        const text = (item as AnyItem & { text?: string }).text ?? '';
        if (text) {
          push({ kind: 'event', event: { type: 'reasoning', content: text, metadata: { transport: 'app-server', itemId: (item as { id?: string }).id } } });
        }
        return;
      }
      case 'fileChange': {
        const fileItem = item as FileChangeItem;
        push({
          kind: 'event',
          event: {
            type: 'tool_call',
            toolCall: {
              id: fileItem.id,
              // Use the SDK-transport tool name so the renderer's special-case
            // routing in RichTranscriptView picks the main-enriched file_change
            // renderer. The 'apply_patch' label would fall
            // through to the generic EditToolResultCard path, which expects
            // {old_string,new_string} or {content} fields that the codex
            // change shape ({path, kind, diff}) does not provide.
            name: 'file_change',
              arguments: { changes: fileItem.changes },
              result: this.fileChangeResult(fileItem),
            },
            metadata: {
              transport: 'app-server',
              stage: 'completed',
              fileChangeBaselines: this.computeBaselines(fileItem.changes),
              threadId: n.threadId,
              turnId: n.turnId,
              itemId: fileItem.id,
              method: 'item/completed',
            },
          },
        });
        return;
      }
      case 'mcpToolCall': {
        const mcp = item as AnyItem & {
          server: string;
          tool: string;
          arguments?: unknown;
          result?: unknown;
          error?: { message: string };
          status: string;
        };
        const completedId = (mcp as { id?: string }).id;
        if (completedId) this.inFlightMcpCalls.delete(completedId);
        push({
          kind: 'event',
          event: {
            type: 'tool_call',
            toolCall: {
              id: (mcp as { id?: string }).id,
              // Match the canonical Claude-Code MCP tool name format
              // (`mcp__<server>__<tool>`) so the provider's session-naming
              // detection, AskUserQuestion router, and widget routing all see
              // the same shape across transports. The persisted-row parser
              // (CodexAppServerRawParser) already uses this format.
              name: `mcp__${mcp.server}__${mcp.tool}`,
              arguments: mcp.arguments as Record<string, unknown> | undefined,
              result: mcp.error
                ? ({ success: false, error: mcp.error.message } as ToolResult)
                : ({ success: mcp.status === 'completed', result: mcp.result } as ToolResult),
            },
            metadata: { transport: 'app-server', threadId: n.threadId, turnId: n.turnId, itemId: (mcp as { id?: string }).id },
          },
        });
        return;
      }
      case 'commandExecution': {
        // The v2 wire is camelCase (aggregatedOutput/exitCode); snake_case is
        // kept for older app-server builds.
        const cmd = item as AnyItem & {
          command: string;
          aggregatedOutput?: string | null;
          aggregated_output?: string;
          exitCode?: number | null;
          exit_code?: number;
          status: string;
        };
        push({
          kind: 'event',
          event: {
            type: 'tool_call',
            toolCall: {
              id: (cmd as { id?: string }).id,
              name: 'command_execution',
              arguments: { command: cmd.command },
              result: {
                success: cmd.status === 'completed',
                command: cmd.command,
                exit_code: cmd.exitCode ?? cmd.exit_code,
                output: cmd.status === 'declined'
                  ? DECLINED_COMMAND_RESULT
                  : cmd.aggregatedOutput ?? cmd.aggregated_output,
              } as ToolResult,
            },
            metadata: { transport: 'app-server', threadId: n.threadId, turnId: n.turnId, itemId: (cmd as { id?: string }).id },
          },
        });
        return;
      }
      default: {
        if (this.isGenericToolLikeItem(item)) {
          push({
            kind: 'event',
            event: {
              type: 'tool_call',
              toolCall: {
                id: (item as { id?: string }).id,
                name: item.type,
                arguments: this.buildGenericToolLikeArguments(item),
                result: this.buildGenericToolLikeResult(item),
              },
              metadata: {
                transport: 'app-server',
                threadId: n.threadId,
                turnId: n.turnId,
                itemId: (item as { id?: string }).id,
                method: 'item/completed',
              },
            },
          });
          return;
        }

        // userMessage / todoList / error -- preserved by raw_event.
        return;
      }
    }
  }

  private isGenericToolLikeItem(item: AnyItem): item is AnyItem & { id: string; type: string } {
    if (!item || typeof item !== 'object') return false;
    if (typeof item.id !== 'string' || !item.id) return false;
    if (typeof item.type !== 'string' || !item.type) return false;
    return !new Set([
      'userMessage',
      'agentMessage',
      'reasoning',
      'todoList',
      'error',
      'fileChange',
      'mcpToolCall',
      'commandExecution',
    ]).has(item.type);
  }

  private buildGenericToolLikeArguments(item: AnyItem): Record<string, unknown> {
    const record = item as Record<string, unknown>;
    const args: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      // Generic started items can carry null/empty output placeholders (for
      // example webSearch's `action`, `results`, and empty `query`). Do not
      // expose those placeholders as user-visible tool arguments.
      if (value == null || value === '') continue;
      if (['id', 'type', 'status', 'result', 'error', 'aggregated_output', 'exit_code', 'text', 'content', 'items'].includes(key)) {
        continue;
      }
      args[key] = value;
    }
    return args;
  }

  private buildGenericToolLikeResult(item: AnyItem): ToolResult | string {
    const record = item as Record<string, unknown>;
    const error = record.error as { message?: string } | undefined;
    // This helper is called only from item/completed. The envelope is the
    // lifecycle authority: current Codex webSearch payloads omit `status`, so
    // equality with the optional duplicate field would mislabel success.
    const success = record.status !== 'failed' && !error?.message;
    if (error?.message) {
      return { success: false, error: error.message } as ToolResult;
    }
    if (record.result !== undefined) {
      return {
        success,
        result: record.result,
      } as ToolResult;
    }
    if (typeof record.aggregated_output === 'string' || typeof record.exit_code === 'number') {
      return {
        success,
        output: record.aggregated_output,
        exit_code: record.exit_code,
      } as ToolResult;
    }

    const summary: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined) continue;
      if (['id', 'type', 'status', 'text', 'content', 'items'].includes(key)) continue;
      summary[key] = value;
    }
    return {
      success,
      result: summary,
    } as ToolResult;
  }

  private fileChangeResult(item: FileChangeItem): ToolResult {
    return {
      success: item.status === 'completed',
      status: item.status,
      ...(item.status === 'declined' ? { error: DECLINED_FILE_CHANGE_RESULT } : {}),
      changes: item.changes,
    };
  }

  /**
   * Pre-compute pre-edit baselines for each change in a file_change item by
   * reverse-applying the diff. For `update` kinds we cannot synchronously
   * read post-edit content here without going async; the host computes the
   * actual pre-edit via the same `reverseCodexPatch` helper when consuming
   * the chunk (it knows when to read disk). For `add` and `delete` the
   * result is fully determined by the diff alone.
   *
   * This metadata gives the host an early, cheap path for add/delete cases
   * and a complete diff payload to feed `reverseCodexPatch` on update cases.
   */
  private computeBaselines(changes: FileChangeChange[]): Array<{ path: string; kind: CodexPatchKind; diff: string; preEditContent: string | null | 'requires-post-edit-content' }> {
    return changes.map((change) => {
      const kind = change.kind.type as CodexPatchKind;
      if (kind === 'add') {
        return { path: change.path, kind, diff: change.diff, preEditContent: null };
      }
      if (kind === 'delete') {
        const r = reverseCodexPatch(change.diff, null, 'delete');
        return { path: change.path, kind, diff: change.diff, preEditContent: r.ok ? r.preEditContent : null };
      }
      // 'update' needs post-edit content read by the host.
      return { path: change.path, kind, diff: change.diff, preEditContent: 'requires-post-edit-content' };
    });
  }
}

// Append the captured codex stderr tail to a fail message so users see the
// binary's own diagnostics (e.g. plugin discovery / auth retry loops) instead
// of an opaque "Reconnecting..." or "turn failed" string.
function appendStderrTail(msg: string, raw: { stderrTail: string[] }): string {
  const tail = raw.stderrTail.join('').slice(-2000).trim();
  return tail ? `${msg}\nstderr tail: ${tail}` : msg;
}

type CodexUsage = NonNullable<ProtocolEvent['usage']>;

/**
 * Codex (like OpenAI) counts cached input INSIDE input_tokens, and reports no
 * cache writes. Split the cached part out so the event follows the host's
 * usage shape (input_tokens uncached, cache reads separate). total_tokens is
 * left as reported, cache included.
 */
function normalizeUsage(u: TokenUsage | undefined): CodexUsage | undefined {
  if (!u) return undefined;
  const input = u.input_tokens ?? u.inputTokens ?? 0;
  const output = u.output_tokens ?? u.outputTokens ?? 0;
  const total = u.total_tokens ?? u.totalTokens ?? input + output;
  if (input === 0 && output === 0 && total === 0) return undefined;
  const cached = Math.min(Math.max(u.cached_input_tokens ?? u.cachedInputTokens ?? 0, 0), input);
  return {
    input_tokens: input - cached,
    output_tokens: output,
    total_tokens: total,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

/**
 * Total tokens from a codex breakdown, tolerating both casings. Returns
 * undefined rather than 0 for a missing breakdown so callers can tell "no
 * reading yet" from "genuinely empty context".
 */
function pickTokenTotal(u: TokenUsage | undefined): number | undefined {
  if (!u) return undefined;
  const total = u.total_tokens ?? u.totalTokens;
  if (typeof total === 'number') return total;
  const input = u.input_tokens ?? u.inputTokens;
  const output = u.output_tokens ?? u.outputTokens;
  if (typeof input === 'number' || typeof output === 'number') {
    return (input ?? 0) + (output ?? 0);
  }
  return undefined;
}
