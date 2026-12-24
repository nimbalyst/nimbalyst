import { mcpAppRecords, mcpAppServerIdentity, type McpAppRecord, type McpAppServer, type McpAppToolResult } from './mcpAppCapture';

const CALL_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 10_000;
const MAX_PENDING_CALLS = 4;
export const MCP_APP_MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;

export interface McpAppToolCall {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface McpAppActionPipe {
  query: {
    mcpServerStatus(): Promise<McpAppServer[]>;
    reconnectMcpServer(server: string): Promise<void>;
  };
  capabilities: Iterable<string>;
  ended?: Promise<void>;
  signal?: AbortSignal;
  policyKey?: () => string;
  approval?: McpAppApproval;
}

/** A checked call's permission card may be open while the SDK waits for the user. */
export class McpAppApproval {
  active?: { tool: string; wait: () => () => void };

  matches(tool: string, toolUseId: string | undefined): boolean {
    // The native checked mcp_call generates this ID, including on a shared pipe.
    return toolUseId?.startsWith('toolu_mcp_call_') === true && this.active?.tool === tool;
  }

  wait(tool: string, toolUseId: string | undefined): (() => void) | undefined {
    return this.matches(tool, toolUseId) ? this.active?.wait() : undefined;
  }
}

// The pinned SDK exposes this method at runtime, but not on public Query.
function controlRequest(query: McpAppActionPipe['query']) {
  return (query as McpAppActionPipe['query'] & { request?: (body: {
    subtype: 'mcp_call'; tool: string; arguments: Record<string, unknown>;
    result_not_for_model: true; check_permissions: true;
  }, options: { signal: AbortSignal }) => Promise<unknown> }).request;
}

export function supportsMcpAppTools(pipe: McpAppActionPipe): boolean {
  const capabilities = new Set(pipe.capabilities);
  return capabilities.has('mcp_call_result_not_for_model_v1') &&
    capabilities.has('mcp_call_check_permissions_v1') && typeof controlRequest(pipe.query) === 'function';
}

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const normalize = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');

class StaleServerConfiguration extends Error {}
class ChangedDispatchPolicy extends Error {}

function resolveServer(record: McpAppRecord, servers: McpAppServer[]): McpAppServer {
  const matches = servers.filter(server => normalize(server.name) === normalize(record.serverName));
  const [server] = matches;
  if (matches.length !== 1 || server.name !== record.serverName || mcpAppServerIdentity(server) !== record.serverIdentity) {
    throw new StaleServerConfiguration('This MCP App server configuration is unavailable');
  }
  return server;
}

function resolveTool(record: McpAppRecord, servers: McpAppServer[], name: string): string {
  const server = resolveServer(record, servers);
  const fullName = `mcp__${normalize(server.name)}__${normalize(name)}`;
  const owners = servers.filter(candidate => fullName.startsWith(`mcp__${normalize(candidate.name)}__`));
  const tools = server.tools?.filter(tool => normalize(tool.name) === normalize(name));
  const visibility = asObject(tools?.[0]?._meta?.ui)?.visibility;
  if (server.status !== 'connected' || owners.length !== 1 || tools?.length !== 1 || tools[0].name !== name ||
      (visibility !== undefined && (!Array.isArray(visibility) || !visibility.includes('app')))) {
    throw new Error('This tool is not available to this app');
  }
  return fullName;
}

function resultFromReply(reply: unknown): McpAppToolResult {
  const result = asObject(asObject(reply)?.response);
  if (!result || !Array.isArray(result.content) || !result.content.every(asObject)) {
    throw new Error('Claude Code returned an invalid MCP App tool result');
  }
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) throw new Error('MCP App tool result is too large');
  return {
    content: result.content,
    ...(asObject(result.structuredContent) && { structuredContent: asObject(result.structuredContent) }),
    ...(asObject(result._meta) && { _meta: asObject(result._meta) }),
    ...(typeof result.isError === 'boolean' && { isError: result.isError }),
  };
}

/** Cancel our wait even when a control request has no SDK cancel operation. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    const cleanup = () => signal.removeEventListener('abort', abort);
    void promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

type StartControl = (signal: AbortSignal, attach: (close: () => Promise<void>) => void) => Promise<McpAppActionPipe>;

export interface McpAppDispatchPolicy {
  key: string;
  start: StartControl;
}

interface Control {
  controller: AbortController;
  policyKey: string;
  pipe: Promise<McpAppActionPipe>;
  close?: () => Promise<void>;
}

/** One lane for all app calls to a session, including across provider replacement. */
export class McpAppSessionActions {
  private readonly normalTurns = new Set<symbol>();
  private latestNormal?: symbol;
  private normal?: { owner: symbol; pipe: McpAppActionPipe };
  private readonly changed = new Set<() => void>();
  private control?: Control;
  private closing?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private actionGeneration = new AbortController();

  constructor(private readonly onIdle?: () => void) {}

  beginNormal() {
    const owner = Symbol();
    this.normalTurns.add(owner);
    this.latestNormal = owner;
    this.normal = undefined;
    const ready = this.closeControl('MCP App control query yielded to a normal turn');
    let ended = false;
    return {
      ready,
      use: (pipe: McpAppActionPipe) => {
        if (this.latestNormal !== owner) return;
        this.normal = { owner, pipe };
        this.notify();
      },
      end: (exit?: Promise<unknown>) => {
        if (ended) return;
        ended = true;
        if (this.latestNormal === owner) this.latestNormal = undefined;
        if (this.normal?.owner === owner) this.normal = undefined;
        const release = () => {
          this.normalTurns.delete(owner);
          this.notify();
          this.releaseIfIdle();
        };
        if (exit) void exit.then(release, error => console.warn('[MCP App] Claude Code process exit was not confirmed', error));
        else release();
      },
    };
  }

  closeControl(reason: string): Promise<void> | undefined {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const control = this.control;
    if (!control) return this.closing;
    this.control = undefined;
    control.controller.abort(new Error(reason));
    if (control.close) {
      this.closing = control.close().finally(() => {
        this.closing = undefined;
        this.releaseIfIdle();
      });
    }
    return this.closing;
  }

  cancelActions(): void {
    const previous = this.actionGeneration;
    this.actionGeneration = new AbortController();
    const reason = 'MCP App actions were stopped';
    previous.abort(new Error(reason));
    void this.closeControl(reason);
  }

  async call(record: McpAppRecord, input: McpAppToolCall, assertCurrent: () => void, loadPolicy: () => Promise<McpAppDispatchPolicy>,
    frameSignal?: AbortSignal): Promise<McpAppToolResult> {
    assertCurrent();
    if (this.pending >= MAX_PENDING_CALLS) throw new Error('This session has too many pending MCP App tool calls');
    this.pending++;
    const deadline = new AbortController();
    const callSignal = AbortSignal.any([deadline.signal, this.actionGeneration.signal, ...(frameSignal ? [frameSignal] : [])]);
    let expiresAt = performance.now() + CALL_TIMEOUT_MS;
    let waiting = 0;
    let pausedAt = 0;
    const expire = () => deadline.abort(new Error('MCP App tool call timed out'));
    const arm = () => {
      const timer = setTimeout(expire, Math.max(0, expiresAt - performance.now()));
      timer.unref?.();
      return timer;
    };
    let timeout = arm();
    let settled = false;
    const waitForApproval = () => {
      if (!waiting && performance.now() >= expiresAt) expire();
      if (callSignal.aborted) return () => {};
      if (waiting++ === 0) {
        pausedAt = performance.now();
        clearTimeout(timeout);
      }
      return () => {
        if (--waiting === 0 && !settled && !callSignal.aborted) {
          expiresAt += performance.now() - pausedAt;
          timeout = arm();
        }
      };
    };
    const check = () => {
      if (!waiting && performance.now() >= expiresAt) expire();
      callSignal.throwIfAborted();
      assertCurrent();
    };
    const readPolicy = async () => {
      check();
      const policy = await untilAborted(loadPolicy(), callSignal);
      check();
      return policy;
    };
    const operation = this.tail.then(async () => {
      while (true) {
        const policy = await readPolicy();
        const checkPolicy = async () => {
          if ((await readPolicy()).key !== policy.key) throw new ChangedDispatchPolicy();
        };
        const active = this.normal;
        if (active && (!active.pipe.policyKey || active.pipe.policyKey() === policy.key)) {
          const signal = active.pipe.signal ? AbortSignal.any([callSignal, active.pipe.signal]) : callSignal;
          const checkNormal = () => { signal.throwIfAborted(); check(); };
          try {
            return await untilAborted(this.dispatch(record, input, active.pipe, async () => {
              await checkPolicy();
              checkNormal();
              if (this.normal !== active || (active.pipe.policyKey && active.pipe.policyKey() !== policy.key)) {
                throw new ChangedDispatchPolicy();
              }
            }, checkNormal, signal, false, waitForApproval), signal);
          } catch (error) {
            if (!(error instanceof ChangedDispatchPolicy)) throw error;
            continue;
          }
        }
        if (!this.normalTurns.size) {
          if (this.control && this.control.policyKey !== policy.key) this.closeControl('Claude Code session permissions changed');
          if (this.closing) {
            await untilAborted(this.closing, callSignal);
            continue;
          }
          try {
            return await this.callControl(record, input, policy, checkPolicy, check, callSignal, deadline.signal, waitForApproval);
          } catch (error) {
            if (!(error instanceof ChangedDispatchPolicy)) throw error;
            continue;
          }
        }
        let notify!: () => void;
        try { await untilAborted(new Promise<void>(resolve => { notify = resolve; this.changed.add(resolve); }), callSignal); }
        finally { this.changed.delete(notify); }
      }
    });
    this.tail = operation.then(() => {}, () => {}).finally(() => {
      this.pending--;
      this.releaseIfIdle();
    });
    try {
      return await untilAborted(operation, callSignal);
    } finally {
      settled = true;
      clearTimeout(timeout);
    }
  }

  private async callControl(record: McpAppRecord, input: McpAppToolCall, policy: McpAppDispatchPolicy,
    checkPolicy: () => Promise<void>, check: () => void, callSignal: AbortSignal, deadline: AbortSignal,
    waitForApproval: () => () => void): Promise<McpAppToolResult> {
    const control = this.control ?? this.openControl(policy.start, policy.key);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const signal = AbortSignal.any([callSignal, control.controller.signal]);
    const checkControl = () => { signal.throwIfAborted(); check(); };
    let initialized = false;
    try {
      const pipe = await untilAborted(control.pipe, signal);
      initialized = true;
      return await untilAborted(this.dispatch(record, input, pipe, async () => {
        await checkPolicy();
        checkControl();
      }, checkControl, signal, true, waitForApproval), signal);
    } catch (error) {
      if (this.control === control && (deadline.aborted || !initialized ||
          error instanceof ChangedDispatchPolicy || error instanceof StaleServerConfiguration)) {
        void this.closeControl('MCP App control query ended');
      }
      throw error;
    } finally {
      if (this.control === control) {
        this.idleTimer = setTimeout(() => { void this.closeControl('MCP App control query was idle'); }, IDLE_TIMEOUT_MS);
        this.idleTimer.unref?.();
      }
    }
  }

  private openControl(start: StartControl, policyKey: string): Control {
    const controller = new AbortController();
    const control: Control = {
      controller,
      policyKey,
      pipe: Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return start(controller.signal, close => { control.close = close; });
      }).then(pipe => {
        if (!supportsMcpAppTools(pipe)) throw new Error('MCP App tool calls are unsupported by this Claude Code query');
        void pipe.ended?.then(() => {
          if (this.control === control) void this.closeControl('MCP App control process exited');
        });
        return pipe;
      }),
    };
    this.control = control;
    return control;
  }

  private async dispatch(record: McpAppRecord, input: McpAppToolCall, pipe: McpAppActionPipe,
    checkDispatch: () => Promise<void>, check: () => void, signal: AbortSignal, reconnect: boolean,
    waitForApproval: () => () => void): Promise<McpAppToolResult> {
    check();
    if (!supportsMcpAppTools(pipe)) throw new Error('MCP App tool calls are unsupported by this Claude Code query');
    let statuses: McpAppServer[] = await pipe.query.mcpServerStatus();
    await checkDispatch();
    // A control-only query has no first model turn to connect pending servers.
    // The connected catalog, including the config fingerprint, is checked below.
    if (reconnect && resolveServer(record, statuses).status === 'pending') {
      await pipe.query.reconnectMcpServer(record.serverName);
      check();
      statuses = await pipe.query.mcpServerStatus();
      await checkDispatch();
    }
    if (!reconnect) mcpAppRecords.reconcileServers(record.sessionId, statuses);
    check();
    const tool = resolveTool(record, statuses, input.name);
    const approval = pipe.approval;
    const active = { tool, wait: waitForApproval };
    if (approval) approval.active = active;
    try {
      const reply = await controlRequest(pipe.query)!.call(pipe.query, {
        subtype: 'mcp_call', tool, arguments: input.arguments ?? {}, result_not_for_model: true, check_permissions: true,
      }, { signal });
      check();
      return resultFromReply(reply);
    } finally {
      if (approval?.active === active) approval.active = undefined;
    }
  }

  private notify(): void {
    for (const notify of this.changed) notify();
    this.changed.clear();
  }

  private releaseIfIdle(): void {
    if (!this.normalTurns.size && !this.control && !this.closing && !this.pending) this.onIdle?.();
  }
}

const sessions = new Map<string, McpAppSessionActions>();

export function mcpAppActionsForSession(sessionId: string): McpAppSessionActions {
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  const actions = new McpAppSessionActions(() => {
    if (sessions.get(sessionId) === actions) sessions.delete(sessionId);
  });
  sessions.set(sessionId, actions);
  return actions;
}

export function cancelMcpAppActions(sessionId: string): void {
  sessions.get(sessionId)?.cancelActions();
}
