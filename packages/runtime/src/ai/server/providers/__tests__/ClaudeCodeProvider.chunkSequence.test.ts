// @vitest-environment node
/**
 * Characterization gate for `ClaudeCodeProvider.sendMessage()`.
 *
 * `sendMessage` is an async generator whose chunk loop and epilogue share ~18
 * mutable turn-local variables. Any decomposition that copies one of those
 * instead of sharing it breaks the epilogue silently -- the turn still streams
 * text, it just stops emitting `complete`, or emits it twice, or loses the
 * usage payload.
 *
 * This test drives the generator with a scripted SDK message stream and pins
 * the exact sequence of StreamChunks it yields, plus the prologue's inputs to
 * buildSdkOptions. It was written and confirmed green against the undecomposed
 * method, so it certifies the *old* behavior rather than the new shape.
 *
 * It is a behavior snapshot, not a spec: if you intentionally change what
 * sendMessage emits, update the expectations and say so in the commit.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

vi.mock('electron', async () => ({
  app: { ...(await import('../../../../../../electron/test-stubs/privateUserData')).testApp, isPackaged: false },
}));

vi.mock('../claudeCode/cliPathResolver', () => ({
  resolveClaudeAgentCliPath: async () => '/fake/claude',
}));

vi.mock('../../../../electron/claudeCodeEnvironment', () => ({
  setupClaudeCodeEnvironment: () => ({}),
  resolveNativeBinaryPath: () => undefined,
}));

// The real window is 8s; the tests that let it expire cannot wait that long.
vi.mock('../claudeCode/promptSuggestionWait', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../claudeCode/promptSuggestionWait')>()),
  PROMPT_SUGGESTION_WAIT_MS: 300,
}));

// The real windows are 60s and 15s; the tests that let them run out cannot wait that long.
vi.mock('../claudeCode/drainHandoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../claudeCode/drainHandoff')>()),
  LIVE_WAKE_TIMEOUT_MS: 400,
  CLI_TURN_START_MS: 300,
  CLI_STATE_EVIDENCE_MS: 1500,
}));

const queryMock = vi.fn();
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: unknown) => queryMock(args),
}));

import os from 'os';
import { ClaudeCodeProvider } from '../ClaudeCodeProvider';
import { mcpAppRecords, mcpAppServerIdentity, type McpAppRecord, type McpAppServer } from '../claudeCode/mcpAppCapture';
import * as mcpAppControl from '../claudeCode/mcpAppControlQuery';
import { mcpAppActionsForSession } from '../claudeCode/mcpAppActions';
import { ClaudeCodeTranscriptAdapter } from '../claudeCode/ClaudeCodeTranscriptAdapter';
import type { StreamChunk } from '../../types';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';

beforeEach(() => AISessionsRepository.setStore({ get: async () => ({ metadata: {} }) } as never));
afterEach(() => AISessionsRepository.clearStore());

/** A scripted stand-in for the SDK's Query handle. */
function scriptQuery(script: Array<Record<string, unknown> | (() => never)>): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const entry of script) {
        if (typeof entry === 'function') entry();
        yield entry;
      }
    },
    // The provider narrows this to `Query` and only touches these on the
    // teammate/interrupt paths, which this test never enters.
    interrupt: async () => {},
    streamInput: async () => {},
    close: () => {},
  } as AsyncIterable<unknown>;
}

/**
 * Scripted query plus the `close` spy. Closing the subprocess is how the
 * provider stops the CLI from running its own queued `<task-notification>`
 * continuation against a control channel we already tore down. See #1410.
 */
function scriptQueryWithClose(
  script: Array<Record<string, unknown> | (() => never)>,
): { query: AsyncIterable<unknown>; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn();
  const query = scriptQuery(script) as AsyncIterable<unknown> & { close: () => void };
  query.close = close;
  return { query, close };
}

type Stubs = {
  logError: ReturnType<typeof vi.fn>;
  logAgentMessage: ReturnType<typeof vi.fn>;
  captureSessionId: ReturnType<typeof vi.fn>;
};

async function makeProvider(): Promise<{ provider: ClaudeCodeProvider; stubs: Stubs }> {
  const provider = new ClaudeCodeProvider();
  await provider.initialize({ provider: 'claude-code', model: 'sonnet' } as never);

  const stubs: Stubs = {
    logError: vi.fn(),
    logAgentMessage: vi.fn(async () => {}),
    captureSessionId: vi.fn(),
  };

  // Everything below is infrastructure the chunk sequence does not depend on:
  // DB writes, transcript transformation, git context, MCP config, tool hooks.
  const internals = provider as unknown as Record<string, unknown>;
  internals.logAgentMessage = stubs.logAgentMessage;
  internals.logAgentMessageNonBlocking = vi.fn();
  internals.logError = stubs.logError;
  internals.logSecurity = vi.fn();
  internals.flushPendingWrites = vi.fn(async () => {});
  internals.processTranscriptMessages = vi.fn(async () => {});
  internals.scheduleTranscriptProcessing = vi.fn();
  internals.emitTodoUpdate = vi.fn(async () => {});
  internals.emitTaskUpdate = vi.fn(async () => {});
  internals.maybeApplyDefaultSessionPhase = vi.fn(async () => {});
  internals.checkSessionExists = vi.fn(async () => true);
  internals.getMcpServersSnapshot = vi.fn(async () => ({}));
  internals.ensureGitContext = vi.fn(async () => {});
  internals.sessions = {
    getSessionId: () => null,
    captureSessionId: stubs.captureSessionId,
    expireSession: vi.fn(),
    getBranchedFrom: () => null,
  };

  return { provider, stubs };
}

it('rebuilds a resumed control query and preserves the workspace auto-approve decision', async () => {
  const { provider } = await makeProvider();
  const sessionId = 'mcp-app-permission-session';
  const workspacePath = os.tmpdir();
  const server: McpAppServer = {
    name: 'fixture', status: 'connected', source: 'project', config: { type: 'stdio', command: 'fixture' },
    tools: [{ name: 'private_action', _meta: { ui: { visibility: ['app'] } } }],
  };
  const record = { sessionId, workspacePath, callId: 'call', serverName: server.name, serverIdentity: mcpAppServerIdentity(server) } as McpAppRecord;
  const snapshot = vi.fn(async () => ({ fixture: { command: 'fixture' } }));
  const internals = provider as unknown as Record<string, unknown>;
  Object.assign(internals, {
    mcpAppSessionId: sessionId, mcpAppToolsAvailable: true, mcpAppExecutable: '/fake/claude',
    mcpConfigService: { getMcpServersConfig: snapshot },
    sessions: { ...internals.sessions as object, getSessionId: () => 'resumed-conversation', clear: vi.fn() },
  });
  AISessionsRepository.setStore({ get: async () => ({ sessionId, provider: 'claude-code', workspacePath, mode: 'agent' }) } as never);
  ClaudeCodeProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }));
  const open = vi.spyOn(mcpAppControl, 'openMcpAppControlQuery').mockImplementation(async (built, signal, attach) => {
    expect(built.options).toMatchObject({ resume: 'resumed-conversation', permissionMode: 'default', mcpServers: { fixture: { command: 'fixture' } } });
    expect(built.options.hooks).not.toHaveProperty('PostToolBatch');
    const prompt = built.promptInput[Symbol.asyncIterator]().next();
    built.promptController.end('test');
    expect(await prompt).toMatchObject({ done: true });
    attach(async () => {});
    return {
      capabilities: ['mcp_call_result_not_for_model_v1', 'mcp_call_check_permissions_v1'],
      query: {
        mcpServerStatus: async () => [server], reconnectMcpServer: async () => {},
        request: async (request: { tool: string; arguments: Record<string, unknown>; check_permissions: boolean }) => {
          expect(request.check_permissions).toBe(true);
          const decision = await built.options.canUseTool!(request.tool, request.arguments, {
            signal, toolUseID: 'toolu_private_action', requestId: 'private_action_permission',
          });
          expect(decision).toEqual({ behavior: 'allow', updatedInput: { selected: true } });
          return { response: { content: [{ type: 'text', text: 'app response' }] } };
        },
      },
    };
  });
  try {
    await expect(provider.callAppTool(record, { name: 'private_action', arguments: { selected: true } }, () => {}, new AbortController().signal))
      .resolves.toEqual({ content: [{ type: 'text', text: 'app response' }] });
    expect(snapshot).toHaveBeenCalledWith({ sessionId, workspacePath, profile: 'standard' });
    expect(open).toHaveBeenCalledOnce();
  } finally {
    provider.abort();
    open.mockRestore();
    ClaudeCodeProvider.setTrustChecker(null);
  }
});

/** Drop volatile fields so the sequence is comparable across runs. */
function normalize(chunks: StreamChunk[]): unknown[] {
  return chunks.map((chunk) => {
    const c = chunk as unknown as Record<string, unknown>;
    if (c.type === 'tool_call' || c.type === 'tool_result') {
      const call = c.toolCall as Record<string, unknown>;
      return { type: c.type, id: call.id, name: call.name, isError: call.isError ?? false };
    }
    return c;
  });
}

async function runTurn(
  provider: ClaudeCodeProvider,
  message: string,
  onChunk?: (chunk: StreamChunk, index: number) => void,
  documentContext: object = { mode: 'agent' },
): Promise<StreamChunk[]> {
  const collected: StreamChunk[] = [];
  let index = 0;
  for await (const chunk of provider.sendMessage(
    message,
    documentContext as never,
    'nimbalyst-session-1',
    undefined,
    os.tmpdir(),
  )) {
    collected.push(chunk);
    onChunk?.(chunk, index++);
  }
  return collected;
}

const INIT_CHUNK = {
  type: 'system',
  subtype: 'init',
  session_id: 'sdk-session-1',
  slash_commands: [],
  skills: [],
  mcp_servers: [],
  tools: [],
};

const APP_CAPABILITIES = ['mcp_tool_ui_meta_v1', 'mcp_read_resource_v1', 'mcp_call_result_not_for_model_v1', 'mcp_call_check_permissions_v1'];
const APP_SERVER: McpAppServer = {
  name: 'fixture', status: 'connected', config: { type: 'stdio', command: 'fixture' },
  tools: [{ name: 'show', _meta: { ui: { resourceUri: 'ui://fixture/view', visibility: ['model', 'app'] } } }],
};

function saveEarlierApp(sessionId: string) {
  const scope = { sessionId, callId: 'earlier-app', workspacePath: os.tmpdir(), toolName: 'mcp__fixture__show' };
  const record: McpAppRecord = {
    ...scope, serverName: APP_SERVER.name, serverIdentity: mcpAppServerIdentity(APP_SERVER),
    serverTransport: 'stdio', resourceUri: 'ui://fixture/view', html: '<p>Fixture</p>', input: {}, result: { content: [] },
  };
  mcpAppRecords.publish(mcpAppRecords.begin(scope, Symbol())!, record);
  return record;
}

function setAppSession(provider: ClaudeCodeProvider, sessionId: string) {
  const internals = provider as unknown as Record<string, unknown>;
  Object.assign(internals, {
    mcpAppSessionId: sessionId, mcpAppToolsAvailable: true, mcpAppExecutable: '/fake/claude',
    mcpConfigService: { getMcpServersConfig: async () => ({}) },
    sessions: { ...internals.sessions as object, getSessionId: () => 'fixture-resume' },
  });
  const session = { provider: 'claude-code', workspacePath: os.tmpdir(), worktreePath: os.tmpdir(), mode: 'agent' };
  AISessionsRepository.setStore({ get: async () => ({ ...session }) } as never);
  return session;
}

function appPipe(request: (body: any) => Promise<unknown>) {
  return { capabilities: APP_CAPABILITIES, query: { mcpServerStatus: async () => [APP_SERVER], reconnectMcpServer: async () => {}, request } };
}

it('resolves queued app calls against the worktree and mode current at dispatch', async () => {
  const { provider } = await makeProvider();
  const sessionId = 'mcp-app-fresh-policy';
  const session = setAppSession(provider, sessionId);
  const record = saveEarlierApp(sessionId);
  const first = Promise.withResolvers<void>();
  const executing = Promise.withResolvers<void>();
  const calls: string[] = [];
  const close = vi.fn(async () => {});
  const open = vi.spyOn(mcpAppControl, 'openMcpAppControlQuery').mockImplementation(async ({ options }, _signal, attach) => {
    attach(close);
    return appPipe(async ({ arguments: args }) => {
      calls.push(`${options.cwd}:${options.permissionMode}`);
      if (args.first) { executing.resolve(); await first.promise; }
      return { response: { content: [] } };
    });
  });
  const call = (isFirst: boolean) => provider.callAppTool(record, { name: 'show', arguments: { first: isFirst } }, () => {}, new AbortController().signal);
  try {
    const running = call(true);
    await executing.promise;
    const queued = call(false);
    session.worktreePath = '/new-worktree';
    session.mode = 'planning';
    first.resolve();
    await Promise.all([running, queued]);
    expect(calls).toEqual([`${os.tmpdir()}:default`, '/new-worktree:plan']);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    provider.abort();
    mcpAppRecords.revokeSession(sessionId);
    open.mockRestore();
  }
});

it('holds the control lane after a normal iterator error until the child emits exit', async () => {
  const { provider } = await makeProvider();
  const sessionId = 'nimbalyst-session-1';
  setAppSession(provider, sessionId);
  const record = saveEarlierApp(sessionId);
  const child = Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null,
  });
  let iteratorFailed = false;
  queryMock.mockImplementation(({ options }: { options: Options & {
    onProcessSpawned: (pid: number) => void; onProcessExit: (code: number | null) => void;
  } }) => {
    expect(options.spawnClaudeCodeProcess).toBeUndefined();
    options.onProcessSpawned(child.pid);
    child.once('exit', options.onProcessExit);
    return Object.assign(scriptQuery([
      { ...INIT_CHUNK, session_id: 'fixture-resume', capabilities: APP_CAPABILITIES },
      () => { iteratorFailed = true; throw new Error('synthetic iterator read error'); },
    ]), appPipe(async () => ({ response: { content: [] } })).query);
  });
  const open = vi.spyOn(mcpAppControl, 'openMcpAppControlQuery').mockImplementation(async (_built, _signal, attach) => {
    attach(async () => {});
    return appPipe(async () => ({ response: { content: [] } }));
  });
  try {
    await runTurn(provider, 'normal turn throws');
    expect(iteratorFailed).toBe(true);
    const pending = provider.callAppTool(record, { name: 'show' }, () => {}, new AbortController().signal);
    void pending.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    expect(open).not.toHaveBeenCalled();
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    child.emit('exit', 1, null);
    await expect(pending).resolves.toEqual({ content: [] });
    expect(open).toHaveBeenCalledOnce();
  } finally {
    child.emit('exit', 1, null);
    provider.abort();
    mcpAppRecords.revokeSession(sessionId);
    open.mockRestore();
    queryMock.mockReset();
  }
});

it('keeps the SDK default process lifecycle for a normal turn with no app', async () => {
  const { provider } = await makeProvider();
  queryMock.mockReturnValue(scriptQuery([INIT_CHUNK]));
  await runTurn(provider, 'plain normal turn');
  const options: Options = queryMock.mock.lastCall?.[0].options;
  expect(options.spawnClaudeCodeProcess).toBeUndefined();
});

it('waits 500 ms before opening control when the SDK reports neither spawn nor exit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { provider } = await makeProvider();
  const sessionId = 'nimbalyst-session-1';
  setAppSession(provider, sessionId);
  const record = saveEarlierApp(sessionId);
  queryMock.mockReturnValue(Object.assign(
    scriptQuery([{ ...INIT_CHUNK, session_id: 'fixture-resume', capabilities: APP_CAPABILITIES }]),
    appPipe(async () => ({ response: { content: [] } })).query,
  ));
  const open = vi.spyOn(mcpAppControl, 'openMcpAppControlQuery').mockImplementation(async (_built, _signal, attach) => {
    attach(async () => {});
    return appPipe(async () => ({ response: { content: [] } }));
  });
  try {
    await runTurn(provider, 'normal turn without process callbacks');
    const pending = provider.callAppTool(record, { name: 'show' }, () => {}, new AbortController().signal);
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(499);
    expect(open).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ content: [] });
    expect(open).toHaveBeenCalledOnce();
  } finally {
    provider.abort();
    mcpAppRecords.revokeSession(sessionId);
    open.mockRestore();
    queryMock.mockReset();
    vi.useRealTimers();
  }
});

it('provider abort preserves ready apps from earlier queries and closes an idle control', async () => {
  const { provider } = await makeProvider();
  const sessionId = 'mcp-app-abort';
  setAppSession(provider, sessionId);
  const record = saveEarlierApp(sessionId);
  const close = vi.fn(async () => {});
  const lane = mcpAppActionsForSession(sessionId);
  try {
    await lane.call(record, { name: 'show' }, () => {}, async () => ({ key: 'agent', start: async (_signal, attach) => {
      attach(close);
      return appPipe(async () => ({ response: { content: [] } }));
    } }));
    provider.abort();
    expect(close).toHaveBeenCalledOnce();
    expect(provider.getStopCount()).toBe(1);
    expect(mcpAppRecords.get(sessionId, record.callId)).toBe(record);
  } finally {
    mcpAppRecords.revokeSession(sessionId);
  }
});

it('provider abort cancels app calls admitted before control initialization completes', async () => {
  const { provider } = await makeProvider();
  const sessionId = 'mcp-app-abort-initialize';
  setAppSession(provider, sessionId);
  const record = saveEarlierApp(sessionId);
  const started = Promise.withResolvers<void>();
  const initialized = Promise.withResolvers<void>();
  const request = vi.fn(async () => ({ response: { content: [] } }));
  const open = vi.spyOn(mcpAppControl, 'openMcpAppControlQuery').mockImplementation(async (_built, _signal, attach) => {
    attach(async () => {});
    started.resolve();
    await initialized.promise;
    return appPipe(request);
  });
  const call = () => provider.callAppTool(record, { name: 'show' }, () => {}, new AbortController().signal);
  try {
    const initializing = call().catch(error => error.message);
    await started.promise;
    const queued = call().catch(error => error.message);
    provider.abort();
    initialized.resolve();
    expect(await Promise.all([initializing, queued])).toEqual(['MCP App actions were stopped', 'MCP App actions were stopped']);
    expect(request).not.toHaveBeenCalled();
    expect(mcpAppRecords.get(sessionId, record.callId)).toBe(record);
    await expect(call()).resolves.toEqual({ content: [] });
    expect(open).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledOnce();
  } finally {
    initialized.resolve();
    provider.abort();
    mcpAppRecords.revokeSession(sessionId);
    open.mockRestore();
  }
});

it('provider abort revokes the active query generation and preserves the earlier one', async () => {
  const { provider } = await makeProvider();
  const sessionId = 'nimbalyst-session-1';
  setAppSession(provider, sessionId);
  const earlier = saveEarlierApp(sessionId);
  const ending = Promise.withResolvers<void>();
  const currentId = 'current-app';
  queryMock.mockReturnValue({
    ...appPipe(async () => ({ response: { content: [] } })).query,
    readMcpResource: async () => ({ contents: [{ uri: 'ui://fixture/view', mimeType: 'text/html;profile=mcp-app', text: '<p>Current</p>' }] }),
    close: () => {},
    async *[Symbol.asyncIterator]() {
      yield { ...INIT_CHUNK, session_id: 'fixture-resume', capabilities: APP_CAPABILITIES, mcp_servers: [{ name: 'fixture' }] };
      yield { type: 'assistant', message: { id: 'fixture-tool', content: [{ type: 'tool_use', id: currentId, name: 'mcp__fixture__show', input: {} }] } };
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: currentId, content: 'Ready' }] } };
      await ending.promise;
    },
  });
  const running = runTurn(provider, 'Show a second app');
  void running.catch(() => {});
  try {
    await vi.waitFor(() => expect(mcpAppRecords.get(sessionId, currentId)?.html).toBe('<p>Current</p>'));
    provider.abort();
    expect(mcpAppRecords.get(sessionId, currentId)).toBeUndefined();
    expect(mcpAppRecords.get(sessionId, earlier.callId)).toBe(earlier);
  } finally {
    ending.resolve();
    await running;
    mcpAppRecords.revokeSession(sessionId);
    queryMock.mockReset();
  }
});

describe('ClaudeCodeProvider.sendMessage chunk sequence', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it('retains an MCP App when its resource arrives after the final model result', async () => {
    const { provider } = await makeProvider();
    const sessionId = 'nimbalyst-session-1';
    const callId = 'late-app';
    const uri = 'ui://fixture/late';
    const resource = { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>late app</p>' }] };
    let resolveResource!: (reply: typeof resource) => void;
    const pendingResource = new Promise<typeof resource>(resolve => { resolveResource = resolve; });
    const readMcpResource = vi.fn(() => pendingResource);
    const mcpServerStatus = vi.fn(async () => [{
      name: 'fixture', status: 'connected',
      tools: [{ name: 'show', _meta: { ui: { resourceUri: uri } } }],
    }]);
    queryMock.mockReturnValue(Object.assign(scriptQuery([
      { ...INIT_CHUNK, capabilities: ['mcp_tool_ui_meta_v1', 'mcp_read_resource_v1'], mcp_servers: [{ name: 'fixture' }] },
      { type: 'assistant', message: { id: 'app-call', content: [{ type: 'tool_use', name: 'mcp__fixture__show', id: callId, input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: callId, content: 'Visible text' }] } },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 1 },
    ]), { mcpServerStatus, readMcpResource }));
    try {
      await runTurn(provider, 'Show the app', chunk => {
        if (chunk.type === 'complete') setImmediate(() => resolveResource(resource));
      });
      expect(readMcpResource).toHaveBeenCalledWith('fixture', uri);
      expect(mcpAppRecords.get(sessionId, callId)?.html).toBe('<p>late app</p>');
      expect(mcpServerStatus).toHaveBeenCalledTimes(1);
    } finally {
      provider.abort();
      mcpAppRecords.revokeSession(sessionId);
    }
  });

  it('emits per-step context usage, text, then a terminal complete carrying usage', async () => {
    const { provider, stubs } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: {
            id: 'msg_1',
            content: [{ type: 'text', text: 'Hello ' }],
            usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 },
          },
        },
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: { id: 'msg_2', content: [{ type: 'text', text: 'world' }] },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 2,
          usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 5 },
        },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');

    expect(normalize(chunks)).toEqual([
      { type: 'context_usage', contextFillTokens: 15 },
      { type: 'text', content: 'Hello ' },
      { type: 'text', content: 'world' },
      {
        type: 'complete',
        isComplete: true,
        usage: {
          input_tokens: 12,
          output_tokens: 7,
          cache_read_input_tokens: 5,
          cache_creation_input_tokens: 0,
          total_tokens: 19,
        },
        contextFillTokens: 15,
      },
    ]);
    expect(stubs.captureSessionId).toHaveBeenCalledWith('nimbalyst-session-1', 'sdk-session-1');
    expect(stubs.logError).not.toHaveBeenCalled();
  });

  it('carries the 5m/1h cache-write split on the complete usage when result.usage reports it', async () => {
    const { provider } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: { id: 'msg_1', content: [{ type: 'text', text: 'ok' }] },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          usage: {
            input_tokens: 3,
            output_tokens: 4,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 900,
            cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 800 },
          },
        },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');
    const complete = chunks.find((c) => c.type === 'complete');
    expect(complete?.usage).toEqual({
      input_tokens: 3,
      output_tokens: 4,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 900,
      cache_creation_ephemeral_5m_input_tokens: 100,
      cache_creation_ephemeral_1h_input_tokens: 800,
      total_tokens: 7,
    });
  });

  it('sums the cache-write split from modelUsage when result.usage is absent', async () => {
    const { provider } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: { id: 'msg_1', content: [{ type: 'text', text: 'ok' }] },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          modelUsage: {
            'claude-opus': { inputTokens: 2, outputTokens: 1, cacheCreationInputTokens: 600, cacheCreationEphemeral5mInputTokens: 50, cacheCreationEphemeral1hInputTokens: 500 },
            // An older CLI's entry: no split, which must not read as a 0 split.
            'claude-haiku': { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 40 },
          },
        },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');
    expect(chunks.find((c) => c.type === 'complete')?.usage).toMatchObject({
      cache_creation_input_tokens: 640,
      cache_creation_ephemeral_5m_input_tokens: 50,
      cache_creation_ephemeral_1h_input_tokens: 500,
    });
  });

  it('yields tool_call at tool_use and tool_result when the result comes back', async () => {
    const { provider } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: {
            id: 'msg_1',
            content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/tmp/a.txt' } }],
          },
        },
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body', is_error: false }],
          },
        },
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: { id: 'msg_2', content: [{ type: 'text', text: 'done' }] },
        },
        { type: 'result', subtype: 'success', is_error: false, num_turns: 2 },
      ]),
    );

    const chunks = await runTurn(provider, 'read the file');

    expect(normalize(chunks)).toEqual([
      { type: 'tool_call', id: 'toolu_1', name: 'Read', isError: false },
      { type: 'tool_result', id: 'toolu_1', name: 'Read', isError: false },
      { type: 'text', content: 'done' },
      { type: 'complete', isComplete: true },
    ]);
  });

  it('classifies an is_error result chunk as an error followed by complete', async () => {
    const { provider, stubs } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: 'upstream exploded',
        },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');

    // Exactly one `complete`. The chunk loop used to yield its own and leave
    // `completeEmitted` false, so the epilogue's fallback yielded a second.
    expect(normalize(chunks)).toEqual([
      { type: 'error', error: 'upstream exploded' },
      { type: 'complete', isComplete: true },
    ]);
    expect(stubs.logError.mock.calls[0]?.[3]).toBe('result_chunk');
  });

  it('emits one complete when the SDK reports an authentication failure', async () => {
    const { provider, stubs } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        { type: 'assistant', session_id: 'sdk-session-1', error: 'authentication_failed' },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');

    expect(normalize(chunks)).toEqual([
      { type: 'error', error: 'Authentication failed. Please log in to continue.', isAuthError: true },
      { type: 'complete', isComplete: true },
    ]);
    expect(stubs.logError.mock.calls[0]?.[3]).toBe('assistant_chunk');
  });

  it('carries usage on the terminal complete when a turn errors after streaming', async () => {
    // The epilogue owns terminal completion on the error path too, so the
    // tokens already spent this turn still reach the consumer.
    const { provider } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: {
            id: 'msg_1',
            content: [{ type: 'text', text: 'partial answer' }],
            usage: { input_tokens: 30, output_tokens: 4, cache_read_input_tokens: 2 },
          },
        },
        { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'rate limit exceeded' },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');

    expect(normalize(chunks)).toEqual([
      { type: 'context_usage', contextFillTokens: 32 },
      { type: 'text', content: 'partial answer' },
      { type: 'error', error: 'rate limit exceeded' },
      {
        type: 'complete',
        isComplete: true,
        usage: {
          input_tokens: 30,
          output_tokens: 4,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 0,
          total_tokens: 34,
        },
        contextFillTokens: 32,
      },
    ]);
  });

  it('attaches the usage limit reset to the error and saves it as a rate-limit card', async () => {
    // Main schedules the auto-resume from these fields; the transcript row in
    // marker form is what renders RateLimitWidget instead of a bare red error.
    const { provider } = await makeProvider();
    const systemMessage = vi.spyOn(ClaudeCodeTranscriptAdapter.prototype, 'systemMessage');
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 1772233200, rateLimitType: 'five_hour' },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: true,
          result: "You've hit your session limit · resets 11:40am (America/Los_Angeles)",
        },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');

    expect(chunks.find((c) => c.type === 'error')).toEqual({
      type: 'error',
      error: "You've hit your session limit · resets 11:40am (America/Los_Angeles)",
      usageLimitResetsAtMs: 1772233200000,
      usageLimitType: 'five_hour',
    });
    const saved = systemMessage.mock.calls.find((call) => call[1] === 'error')?.[0] ?? '';
    expect(saved).toContain('[RATE_LIMIT] limitType=5-hour session resetsAtUnix=1772233200');
    expect(saved).toContain("You've hit your session limit");
    systemMessage.mockRestore();
  });

  it('attaches no usage limit when the turn saw only a warning', async () => {
    const { provider } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed_warning', resetsAt: 1772233200, rateLimitType: 'five_hour', utilization: 0.9 },
        },
        { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'upstream exploded' },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');

    expect(chunks.find((c) => c.type === 'error')).toEqual({ type: 'error', error: 'upstream exploded' });
  });

  it('yields error then complete when the SDK iterator throws mid-stream', async () => {
    const { provider, stubs } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: { id: 'msg_1', content: [{ type: 'text', text: 'partial' }] },
        },
        () => {
          throw new Error('transport blew up');
        },
      ]),
    );

    const chunks = await runTurn(provider, 'hi');

    expect(chunks[0]).toEqual({ type: 'text', content: 'partial' });
    expect((chunks[1] as { type: string; error: string }).type).toBe('error');
    expect((chunks[1] as { type: string; error: string }).error).toContain('transport blew up');
    expect(chunks[2]).toEqual({ type: 'complete' });
    expect(stubs.logError.mock.calls[0]?.[3]).toBe('catch_block');
  });

  it('emits a bare complete when the turn is aborted mid-stream', async () => {
    const { provider } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: { id: 'msg_1', content: [{ type: 'text', text: 'first' }] },
        },
        {
          type: 'assistant',
          session_id: 'sdk-session-1',
          message: { id: 'msg_2', content: [{ type: 'text', text: 'never reached' }] },
        },
        { type: 'result', subtype: 'success', is_error: false, num_turns: 2 },
      ]),
    );

    const chunks = await runTurn(provider, 'hi', (chunk) => {
      if (chunk.type === 'text') provider.abort();
    });

    expect(normalize(chunks)).toEqual([
      { type: 'text', content: 'first' },
      { type: 'complete', isComplete: true },
    ]);
  });

  it('logs a slash-command-error when a slash command produces no output and no tool calls', async () => {
    const { provider, stubs } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([INIT_CHUNK, { type: 'result', subtype: 'success', is_error: false, num_turns: 1 }]),
    );

    const chunks = await runTurn(provider, '/nosuchcommand');

    expect(normalize(chunks)).toEqual([{ type: 'complete', isComplete: true }]);
    expect(stubs.logError.mock.calls[0]?.[3]).toBe('slash_command');
    expect((stubs.logError.mock.calls[0]?.[2] as Error).message).toContain('/nosuchcommand');
  });

  it('does not log a slash-command-error when the turn was compacted', async () => {
    const { provider, stubs } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([
        INIT_CHUNK,
        { type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 1234 } },
        { type: 'result', subtype: 'success', is_error: false, num_turns: 1 },
      ]),
    );

    const chunks = await runTurn(provider, '/compact');

    expect(normalize(chunks)).toEqual([
      { type: 'text', content: 'Conversation compacted (was 1234 tokens)' },
      { type: 'complete', isComplete: true, contextCompacted: true },
    ]);
    expect(stubs.logError).not.toHaveBeenCalled();
  });

  // #1410: a backgrounded task that settles DURING the turn engages none of the
  // drain machinery (hasRunningTasks() is already false at the result chunk), so
  // the CLI's queued continuation turn used to run invisibly against a channel
  // we closed ~0.3s earlier and every tool needing permission was denied.
  it('closes the subprocess and wakes the session when a backgrounded task settles mid-turn', async () => {
    const { provider } = await makeProvider();
    const { query, close } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        // #1493 made this flag load-bearing. The fixture carried no background
        // evidence at all — no flag and no launch-acknowledgement tool_result —
        // which is now indistinguishable from an ordinary foreground Bash. The
        // scenario it models is a backgrounded shell, so it says so.
        is_backgrounded: true,
        description: 'npm run build',
        tool_use_id: 'toolu_bg',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: { id: 'msg_1', content: [{ type: 'text', text: 'started the build' }] },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 2 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: Array<{ sessionId: string; message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    const chunks = await runTurn(provider, 'run the build in the background');

    expect(normalize(chunks)).toEqual([
      { type: 'text', content: 'started the build' },
      { type: 'complete', isComplete: true },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(idleMessages).toHaveLength(1);
    expect(idleMessages[0].sessionId).toBe('nimbalyst-session-1');
    expect(idleMessages[0].message).toContain('npm run build');
    expect(idleMessages[0].message).toContain('build succeeded');
  });

  // The negative half of #1410's gate: a FOREGROUND Task settles via its own
  // tool_result, the model already saw the result inline, and the CLI queues no
  // continuation. Treating its notification as a trigger would bill an extra
  // turn per delegation.
  it('neither closes nor wakes when a foreground Task settles via its own tool_result', async () => {
    const { provider } = await makeProvider();
    const { query, close } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'agent',
        description: 'review the diff',
        tool_use_id: 'toolu_1',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Task', input: { prompt: 'review' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: 'Agent finished: findings attached.',
              is_error: false,
            },
          ],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'reviewed',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: { id: 'msg_2', content: [{ type: 'text', text: 'the review is in' }] },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: unknown[] = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'review the diff');

    expect(close).not.toHaveBeenCalled();
    expect(idleMessages).toEqual([]);
  });

  // Regression: GitHub #1493. The CLI tracks every Bash call as a local_bash
  // task and flags foregroundness on task_started. The provider dropped
  // is_backgrounded, refused to settle the task from the inline tool_result,
  // then stamped isBackgrounded on it — so an ordinary `npm test` produced a
  // "[System: background task(s) you launched have settled" continuation turn
  // after the user's turn had already ended.
  it('neither closes nor wakes when a foreground Bash settles via its own tool_result', async () => {
    const { provider } = await makeProvider();
    const { query, close } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        is_backgrounded: false,
        description: 'npm test',
        tool_use_id: 'toolu_fg',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_fg', name: 'Bash', input: { command: 'npm test' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_fg',
              content: 'Tests: 42 passed, 42 total',
              is_error: false,
            },
          ],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'npm test finished',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: { id: 'msg_2', content: [{ type: 'text', text: 'all tests pass' }] },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: unknown[] = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'run the tests');

    expect(close).not.toHaveBeenCalled();
    expect(idleMessages).toEqual([]);
  });

  // Older CLIs send no is_backgrounded at all. The absent flag must not be read
  // as "backgrounded" — the inline output is what settles the task.
  it('neither closes nor wakes for a foreground Bash whose task carries no is_backgrounded flag', async () => {
    const { provider } = await makeProvider();
    const { query, close } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        description: 'grep -c TODO src',
        tool_use_id: 'toolu_old',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_old', name: 'Bash', input: { command: 'grep -c TODO src' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_old', content: '17', is_error: false },
          ],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: unknown[] = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'count the TODOs');

    expect(close).not.toHaveBeenCalled();
    expect(idleMessages).toEqual([]);
  });

  // The CLI can report a task foreground on task_started and then move it to
  // the background without ever sending a task_updated patch — the launch
  // acknowledgement is the only notice. The stale `false` must lose to it, or
  // the shell is killed at teardown (NIM-1470) and its result never reported.
  it('wakes when a task_started foreground shell is auto-backgrounded by its acknowledgement', async () => {
    const { provider } = await makeProvider();
    const { query } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        is_backgrounded: false,
        description: 'npm run e2e',
        tool_use_id: 'toolu_auto',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_auto', name: 'Bash', input: { command: 'npm run e2e' } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_auto',
              content: 'Command running in background with ID: task_1.',
              is_error: false,
            },
          ],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'e2e passed',
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'run the e2e suite in the background');

    expect(idleMessages).toHaveLength(1);
    expect(idleMessages[0].message).toContain('npm run e2e');
    expect(idleMessages[0].message).toContain('e2e passed');
  });

  // The notification can beat the inline tool_result. The task is already
  // terminal by the time the result lands, so nothing may settle it a second
  // time or retro-stamp it as backgrounded.
  it('neither closes nor wakes when a foreground Bash notification precedes its tool_result', async () => {
    const { provider } = await makeProvider();
    const { query, close } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        is_backgrounded: false,
        description: 'npm test',
        tool_use_id: 'toolu_early',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_early', name: 'Bash', input: { command: 'npm test' } }],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'tests passed',
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_early', content: '42 passed', is_error: false },
          ],
        },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: unknown[] = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'run the tests');

    expect(close).not.toHaveBeenCalled();
    expect(idleMessages).toEqual([]);
  });

  // A fast background shell on an older CLI settles BEFORE the launch
  // acknowledgement reaches us, so the notification is held until the
  // acknowledgement classifies it. The CLI reads it into the model request that
  // follows the acknowledgement, so the turn has already taken it in: no wake.
  it('does not wake for an older-CLI background shell that settles before its launch acknowledgement', async () => {
    const { provider } = await makeProvider();
    const { query, close } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        description: 'npm run build',
        tool_use_id: 'toolu_fast',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_fast', name: 'Bash', input: { command: 'npm run build' } }],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_fast',
              content: 'Command running in background with ID: task_1.',
              is_error: false,
            },
          ],
        },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'run the build in the background');

    expect(close).not.toHaveBeenCalled();
    expect(idleMessages).toEqual([]);
  });

  // The held notification is released exactly once: a repeat after the
  // acknowledgement must not count as a result the model has not seen.
  it('does not wake when a held notification is followed by a duplicate after the acknowledgement', async () => {
    const { provider } = await makeProvider();
    const { query } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        description: 'npm run build',
        tool_use_id: 'toolu_fast',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: 'msg_1',
          content: [{ type: 'tool_use', id: 'toolu_fast', name: 'Bash', input: { command: 'npm run build' } }],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_fast',
              content: 'Command running in background with ID: task_1.',
              is_error: false,
            },
          ],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 3 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'run the build in the background');

    expect(idleMessages).toEqual([]);
  });

  // A genuinely backgrounded shell still has to reach the drain path, and the
  // repeat task_notification the CLI can send for one must not bill a second
  // continuation turn.
  it('wakes once when a backgrounded shell reports terminally twice', async () => {
    const { provider } = await makeProvider();
    const { query } = scriptQueryWithClose([
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'npm run build',
        tool_use_id: 'toolu_bg',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: { id: 'msg_1', content: [{ type: 'text', text: 'started the build' }] },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 2 },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: Array<{ sessionId: string; message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'run the build in the background');

    expect(idleMessages).toHaveLength(1);
    expect(idleMessages[0].message.match(/npm run build/g)).toHaveLength(1);
  });

  // The recording buffer is per-turn, so a repeat notification arriving on a
  // LATER turn clears it and would wake the session again for work already
  // reported. The guard has to live on the tracked task, not the buffer.
  it('does not wake a second time when the notification repeats on a later turn', async () => {
    const { provider } = await makeProvider();
    const backgroundedTurn = [
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'npm run build',
        tool_use_id: 'toolu_bg',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 2 },
    ];
    const repeatTurn = [
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_1',
        status: 'completed',
        summary: 'build succeeded',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: { id: 'msg_2', content: [{ type: 'text', text: 'acknowledged' }] },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 2 },
    ];

    const idleMessages: unknown[] = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    queryMock.mockImplementation(() => scriptQueryWithClose(backgroundedTurn).query);
    await runTurn(provider, 'run the build in the background');
    expect(idleMessages).toHaveLength(1);

    queryMock.mockImplementation(() => scriptQueryWithClose(repeatTurn).query);
    await runTurn(provider, 'thanks');

    expect(idleMessages).toHaveLength(1);
  });

  // GitHub #1555 (duplicate of #1493): the reported turn ran SEVERAL shell
  // commands, "some in the background", and the continuation listed notices
  // "for commands I already reported on". A single-task fixture cannot catch
  // that — the wake is legitimate here, so what has to hold is which tasks the
  // message names. The foreground ones settled inline and must be absent.
  it('names only the backgrounded command when foreground commands ran in the same turn', async () => {
    const { provider } = await makeProvider();
    const foregroundPair = (taskId: string, toolUseId: string, command: string, output: string) => [
      {
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        task_type: 'local_bash',
        is_backgrounded: false,
        description: command,
        tool_use_id: toolUseId,
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: {
          id: `msg_${taskId}`,
          content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command } }],
        },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        status: 'completed',
        summary: output,
      },
      {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: toolUseId, content: output, is_error: false }],
        },
      },
    ];

    const { query } = scriptQueryWithClose([
      INIT_CHUNK,
      ...foregroundPair('task_fg1', 'toolu_fg1', 'git status', 'nothing to commit'),
      ...foregroundPair('task_fg2', 'toolu_fg2', 'npm run typecheck', 'no errors'),
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_bg',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'npm run build',
        tool_use_id: 'toolu_bg',
      },
      {
        type: 'assistant',
        session_id: 'sdk-session-1',
        message: { id: 'msg_lead', content: [{ type: 'text', text: 'build is running in the background' }] },
      },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 4 },
      // Settles after the lead's result — this is the drain, and the only
      // outcome the session has not already been told about.
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task_bg',
        status: 'completed',
        summary: 'build succeeded',
      },
    ]);
    queryMock.mockImplementation(() => query);

    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'check the tree, typecheck, then build in the background');

    expect(idleMessages).toHaveLength(1);
    expect(idleMessages[0].message).toContain('npm run build');
    expect(idleMessages[0].message).not.toContain('git status');
    expect(idleMessages[0].message).not.toContain('npm run typecheck');
  });

  it('passes the resolved turn inputs through to buildSdkOptions', async () => {
    const { provider } = await makeProvider();
    queryMock.mockImplementation(() =>
      scriptQuery([INIT_CHUNK, { type: 'result', subtype: 'success', is_error: false, num_turns: 1 }]),
    );

    await runTurn(provider, 'hello there');

    expect(queryMock).toHaveBeenCalledTimes(1);
    const { options } = queryMock.mock.calls[0][0] as { options: Record<string, unknown> };
    expect(options.cwd).toBe(os.tmpdir());
    expect(options.pathToClaudeCodeExecutable).toBe('/fake/claude');
    expect(typeof options.canUseTool).toBe('function');
    expect(typeof options.stderr).toBe('function');
    // #1549: Nimbalyst renders its own question widget and waits for a real
    // human answer, so the CLI's idle auto-continue must never fill one in —
    // whatever a user's or enterprise's settings file says. The SDK default is
    // already 'never'; pinning it keeps an inherited setting from changing that.
    expect((options.settings as Record<string, unknown>).askUserQuestionTimeout).toBe('never');
  });

  it.each([
    [
      { enabled: true, customText: 'Use short paragraphs.' },
      'The following is an addendum to the above. Anything in the addendum supersedes the above.\n<addendum>\n\nUse short paragraphs.\n</addendum>\n',
    ],
    [{ enabled: false, customText: 'Saved text while disabled.' }, ''],
  ] as const)('uses the saved Claude Agent instructions in the SDK query (%j)', async (preference, expected) => {
    let metadata: Record<string, unknown> = { claudeInstructionPreferences: { 'claude-code': preference } };
    AISessionsRepository.setStore({ get: async () => ({ metadata }) } as never);
    try {
      const { provider } = await makeProvider();
      const core = { nimbalyst: { type: 'http', url: 'http://localhost/mcp' } };
      const snapshot = (provider as unknown as { getMcpServersSnapshot: ReturnType<typeof vi.fn> }).getMcpServersSnapshot;
      snapshot.mockResolvedValue(core);
      queryMock.mockImplementation(() =>
        scriptQuery([INIT_CHUNK, { type: 'result', subtype: 'success', is_error: false, num_turns: 1 }]),
      );
      await runTurn(provider, 'hello');
      metadata = {};
      await runTurn(provider, 'continue');
      expect(queryMock).toHaveBeenCalledTimes(2);
      for (const [{ options }] of queryMock.mock.calls) {
        expect(options.systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' });
        expect(options.systemPrompt.append ?? '').toBe(expected);
        expect(options.mcpServers).toEqual(core);
      }
    } finally {
      AISessionsRepository.clearStore();
    }
  });

  it('holds the SDK request when saved instructions cannot be read and retries on the next turn', async () => {
    const metadata = { claudeInstructionPreferences: { 'claude-code': { enabled: false } } };
    let unavailable = true;
    AISessionsRepository.setStore({ get: async () => {
      if (unavailable) throw new Error('Session storage unavailable');
      return { metadata };
    } } as never);
    try {
      const { provider } = await makeProvider();
      queryMock.mockImplementation(() =>
        scriptQuery([INIT_CHUNK, { type: 'result', subtype: 'success', is_error: false, num_turns: 1 }]),
      );
      const failed = await runTurn(provider, 'hello');
      expect(queryMock).not.toHaveBeenCalled();
      expect(failed).toContainEqual(expect.objectContaining({
        type: 'error', error: expect.stringContaining('saved instructions'),
      }));
      unavailable = false;
      await runTurn(provider, 'retry');
      expect(queryMock).toHaveBeenCalledTimes(1);
      expect(queryMock.mock.calls[0][0].options.systemPrompt.append ?? '').toBe('');
    } finally {
      AISessionsRepository.clearStore();
    }
  });

  // The appended system prompt heads the prompt-cache prefix on every resumed
  // turn (NIM-1988), so `metadata.sessionDirective` is read on the first turn
  // and frozen: a mid-session edit must not reach the second turn.
  it('appends the session directive from metadata and freezes it for the session', async () => {
    let metadata: Record<string, unknown> = {};
    AISessionsRepository.setStore({ get: async () => ({ metadata }) } as never);
    const appendedPrompts = async (): Promise<string[]> => {
      const { provider } = await makeProvider();
      queryMock.mockReset();
      queryMock.mockImplementation(() =>
        scriptQuery([INIT_CHUNK, { type: 'result', subtype: 'success', is_error: false, num_turns: 1 }]),
      );
      await runTurn(provider, 'turn one');
      metadata = { sessionDirective: 'Directive edited mid-session.' };
      await runTurn(provider, 'turn two');
      return queryMock.mock.calls.map(([args]) => (args as { options: { systemPrompt: { append: string } } }).options.systemPrompt.append);
    };
    try {
      const [plainTurn1] = await appendedPrompts();

      metadata = { sessionDirective: 'Only triage GitHub issues.' };
      const [turn1, turn2] = await appendedPrompts();
      expect(turn1).toContain('Only triage GitHub issues.');
      expect(turn2).toBe(turn1);
      expect(turn1.replace('\nOnly triage GitHub issues.\n', '')).toBe(plainTurn1);
    } finally {
      AISessionsRepository.clearStore();
    }
  });

  it('lets Stop release a quiet shell acknowledged before task_started', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    const wake = vi.fn();
    provider.on('teammate:messageWhileIdle', wake);
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(INIT_CHUNK,
      { type: 'assistant', message: { id: 'launch', content: [
        { type: 'tool_use', id: 'toolu_shell', name: 'Bash', input: {} },
      ] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_shell',
        content: 'Command running in background with ID: shell.' }] } },
      { type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'shell',
        tool_use_id: 'toolu_shell', is_backgrounded: false },
      { type: 'result', subtype: 'success', num_turns: 1 });
    vi.useFakeTimers();
    const turn = runTurn(provider, 'run the shell');
    try {
      await vi.waitFor(() => expect(provider.canAcceptFollowUpDuringDrain()).toBe(true));
      await vi.advanceTimersByTimeAsync(35 * 60_000);
      expect(live.promptStreamEnded).toBe(false);
    } finally {
      provider.abort();
      vi.useRealTimers();
      await turn;
    }
    expect(live.promptStreamEnded).toBe(true);
    expect(wake).not.toHaveBeenCalled();
  });

  it('reports an unknown shell outcome if its SDK iterator ends before the command settles', async () => {
    const { provider } = await makeProvider();
    const wake = vi.fn();
    provider.on('teammate:messageWhileIdle', wake);
    queryMock.mockImplementation(() => scriptQuery([
      INIT_CHUNK,
      { type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'shell',
        is_backgrounded: true, description: 'capture' },
      { type: 'result', subtype: 'success', num_turns: 1 },
    ]));
    await runTurn(provider, 'run the shell');
    expect(wake).toHaveBeenCalledOnce();
    expect(wake.mock.calls[0][0].message).toContain('capture. Their outcome is unknown');
    expect(queryMock).toHaveBeenCalledOnce();
  });
  it('restores the subagent silence window when the last background shell settles', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(INIT_CHUNK,
      { type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'shell', is_backgrounded: true },
      { type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id: 'agent' },
      { type: 'result', subtype: 'success', num_turns: 1 });
    vi.useFakeTimers();
    const turn = runTurn(provider, 'start both tasks');
    try {
      await vi.waitFor(() => expect(provider.canAcceptFollowUpDuringDrain()).toBe(true));
      await vi.advanceTimersByTimeAsync(35 * 60_000);
      expect(live.promptStreamEnded).toBe(false);
      live.send({ type: 'system', subtype: 'task_notification', task_id: 'shell', status: 'completed' });
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
      expect(live.promptStreamEnded).toBe(true);
    } finally {
      provider.abort();
      vi.useRealTimers();
      await turn;
    }
  });
  // The report states what happened and what output exists; it does not tell
  // the agent to stop using tools or forbid continuing authorised work.
  it('reports a CLI background deadline once, as a fact, with the output written before the stop', async () => {
    const { provider } = await makeProvider();
    const wake = vi.fn();
    provider.on('teammate:messageWhileIdle', wake);
    queryMock.mockImplementation(() => scriptQuery([
      INIT_CHUNK,
      { type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'shell',
        is_backgrounded: true, description: 'capture' },
      { type: 'result', subtype: 'success', num_turns: 1 },
      { type: 'system', subtype: 'task_notification', task_id: 'shell', status: 'stopped',
        summary: 'Background command "capture" was stopped after reaching its background time limit',
        output_file: '/tmp/partial.output' },
    ]));

    await runTurn(provider, 'start capture');
    expect(wake).toHaveBeenCalledOnce();
    const message = wake.mock.calls[0][0].message;
    expect(message).toContain('stopped it when it reached its background time limit');
    expect(message).toContain('/tmp/partial.output');
    expect(message).not.toMatch(/without tool calls|do not restart|requires verifying/i);
    expect(queryMock).toHaveBeenCalledOnce();
  });
  // NIM-7327 follow-up: a prompt sent after the answer, while a backgrounded
  // shell keeps the turn draining, used to wait for the shell (up to 30 min)
  // or kill it via Send now. It is now delivered on the same live query, and
  // the shell survives the handoff.
  it('delivers a follow-up into the live query while a background shell keeps running', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const settled: unknown[] = [];
    provider.on('subagents:drainSettled', (payload) => settled.push(payload));
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(
      INIT_CHUNK,
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'sleep 45',
        tool_use_id: 'toolu_bg',
      },
      { type: 'assistant', session_id: 'sdk-session-1', message: { id: 'msg_1', content: [{ type: 'text', text: 'STARTED' }] } },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 1 },
    );
    const first: StreamChunk[] = [];
    vi.useFakeTimers();
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk));
    try {
      await vi.waitFor(() => expect(provider.canAcceptFollowUpDuringDrain()).toBe(true));
      await vi.advanceTimersByTimeAsync(35 * 60_000);
      expect(live.promptStreamEnded).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    const second: StreamChunk[] = [];
    const secondTurn = runTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    expect((live.prompts[1] as { message: { content: unknown } }).message.content).toBe('follow up');

    // The displaced turn ends without closing the process, ending its stdin,
    // reaping the shell, or releasing the session.
    await firstTurn;
    expect(live.close).not.toHaveBeenCalled();
    expect(live.promptStreamEnded).toBe(false);
    expect(settled).toEqual([]);
    expect(first.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['STARTED']);

    live.send(
      INIT_CHUNK,
      { type: 'assistant', session_id: 'sdk-session-1', message: { id: 'msg_2', content: [{ type: 'text', text: 'FOLLOWUP_OK' }] } },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 1 },
    );
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    expect(second.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['FOLLOWUP_OK']);
    expect(queryMock).toHaveBeenCalledTimes(1);

    // The shell finishes later. Its result is sent as a wake for the live CLI,
    // and the queue waits for it. No turn takes it here, so once the wait runs
    // out the drain ends the old way and the wake runs on a fresh query.
    live.send({ type: 'system', subtype: 'task_notification', task_id: 'task_1', status: 'completed', summary: 'sleep finished' });
    await waitFor(() => idleMessages.length === 1);
    expect(idleMessages[0].message).toContain('sleep 45');
    expect(live.close).not.toHaveBeenCalled();
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(false);
    await secondTurn;
    expect(live.close).toHaveBeenCalledOnce();
    expect(idleMessages).toHaveLength(1);
    expect(settled).toEqual([]);
    expect(provider.isLeadBusy()).toBe(true);

    queryMock.mockImplementation(() => scriptQuery([INIT_CHUNK, { type: 'result', subtype: 'success', is_error: false, num_turns: 1 }]));
    await runTurn(provider, idleMessages[0].message);
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(stubsOf(provider).logAgentMessage.mock.calls)).toContain('closed the Claude Code process');
  });

  it('keeps a resumed agent on the live query across a follow-up after a worker restart', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));
    const stopped = { type: 'system', subtype: 'task_notification', task_id: 'agent',
      reason: 'worker_restart', status: 'stopped', summary: 'OLD_STOP' };
    live.send(
      INIT_CHUNK, stopped,
      { type: 'assistant', message: { id: 'resume', content: [
        { type: 'tool_use', id: 'resume-agent', name: 'SendMessage', input: { to: 'agent', message: 'continue' } },
      ] } },
      { type: 'system', subtype: 'task_started', task_id: 'agent', task_type: 'local_agent',
        run_id: 'new', is_backgrounded: true, tool_use_id: 'resume-agent', description: 'resumed agent' },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'resume-agent',
        content: JSON.stringify({ success: true, resumedAgentId: 'agent' }) }] } },
      LEAD_RESULT,
    );
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'resume agent', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(true);

    const second: StreamChunk[] = [];
    const secondTurn = runTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    const uuid = (live.prompts[1] as { uuid: string }).uuid;
    await firstTurn;
    live.send(stopped, { ...assistantText('msg_2', 'FOLLOWUP_OK'), user_message_uuid: uuid },
      { ...LEAD_RESULT, user_message_uuid: uuid });
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(true);
    expect(live.promptStreamEnded).toBe(false);
    expect(idleMessages).toHaveLength(0);

    live.send({ type: 'system', subtype: 'task_notification', task_id: 'agent',
      run_id: 'new', status: 'completed', summary: 'RESUMED_DONE' },
      INIT_CHUNK, assistantText('msg_own', 'CLI_OWN_TURN'));
    await waitFor(() => idleMessages.length === 1);
    expect(idleMessages[0].message).toContain('RESUMED_DONE');
    expect(idleMessages[0].message).not.toContain('OLD_STOP');
    const wake = runTurn(provider, idleMessages[0].message);
    await secondTurn;
    live.send(LEAD_RESULT);
    expect((await wake).filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['CLI_OWN_TURN']);
    expect(live.prompts).toHaveLength(2);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(idleMessages).toHaveLength(1);
  });

  // A follow-up used to wait for every background task once any one had settled.
  it('takes a follow-up onto the live query after one of two background tasks settled', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), backgroundShell('task_2', 'sleep 90'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start two shells', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    live.send(shellSettled('task_1'));
    await waitFor(() => provider.canAcceptFollowUpDuringDrain());

    const second: StreamChunk[] = [];
    const secondTurn = runTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    const uuid = (live.prompts[1] as { uuid?: string }).uuid;
    expect(uuid).toEqual(expect.any(String));
    await firstTurn;
    expect(live.close).not.toHaveBeenCalled();

    // The CLI's own turn about task_1 ran first; its result is not the follow-up's.
    live.send(
      INIT_CHUNK,
      assistantText('msg_own', 'CLI_OWN_TURN'),
      { type: 'result', subtype: 'success', is_error: false, num_turns: 1 },
      INIT_CHUNK,
      { ...assistantText('msg_2', 'FOLLOWUP_OK'), user_message_uuid: uuid },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 1, user_message_uuid: uuid },
    );
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    expect(second.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['FOLLOWUP_OK']);
    expect(second.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);

    // task_2 keeps the follow-up's turn draining. Its wake reports task_2 only:
    // the live CLI already holds task_1's result.
    live.send(shellSettled('task_2'));
    await secondTurn;
    expect(idleMessages).toHaveLength(1);
    expect(idleMessages[0].message).toContain('sleep 90');
    expect(idleMessages[0].message).not.toContain('sleep 45');
  });

  // The last background task settling used to close the CLI and resume it cold
  // with the result. That cut off the CLI's own turn about the task, which the
  // resumed CLI then answered with "No response requested.". Sending the result
  // into the live CLI instead got it answered twice.
  it('wakes the session with the live CLI\'s own turn about the last background result', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const settled: unknown[] = [];
    provider.on('subagents:drainSettled', (payload) => settled.push(payload));
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    // The finished turn's queue chain asks this as the turn ends. The wake does
    // not hold the queue, so "not busy" ends the session under the wake turn.
    let busyAsFirstTurnEnds: boolean | undefined;
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk))
      .then(() => { busyAsFirstTurnEnds = provider.isLeadBusy(); });
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));

    // The CLI starts its own turn about the result before any wake turn exists.
    live.send(shellSettled('task_1'), INIT_CHUNK, assistantText('msg_own', 'CLI_OWN_TURN'));
    await waitFor(() => idleMessages.length === 1);
    expect(idleMessages[0].message).toContain('sleep 45');
    expect(idleMessages[0].message).not.toContain('closed the Claude Code process');
    // The host holds and releases this kind alone, never joined with other messages.
    expect((idleMessages[0] as { kind?: string }).kind).toBe('live-task-wake');
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(false);

    const wake: StreamChunk[] = [];
    const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
    await firstTurn;
    expect(busyAsFirstTurnEnds).toBe(true);
    expect(live.close).not.toHaveBeenCalled();
    expect(live.promptStreamEnded).toBe(false);
    expect(settled).toEqual([]);

    live.send(assistantText('msg_own_2', 'CLI_OWN_TURN_MORE'), { type: 'result', subtype: 'success', is_error: false, num_turns: 1 });
    await wakeTurn;
    // The wake turn is the CLI's turn from its first frame; the CLI is sent nothing.
    expect(wake.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['CLI_OWN_TURN', 'CLI_OWN_TURN_MORE']);
    expect(wake.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);
    expect(live.prompts).toHaveLength(1);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(live.close).not.toHaveBeenCalled();
    expect(idleMessages).toHaveLength(1);
  });

  // #1946 follow-up: the host holds a wake while the session waits on an open
  // prompt, which can be a question the CLI's own turn asked. The 60s fallback
  // then closed the CLI under that open question.
  it('keeps the live CLI open past the live-wake window while the host holds the wake', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => {
      idleMessages.push(payload);
      provider.onIdleWakeHeld();
    });

    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    let firstTurnEnded = false;
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk))
      .then(() => { firstTurnEnded = true; });
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    live.send(shellSettled('task_1'), INIT_CHUNK, assistantText('msg_own', 'CLI_OWN_TURN'));
    await waitFor(() => idleMessages.length === 1);

    // Past the (mocked 400ms) window.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(live.close).not.toHaveBeenCalled();
    expect(firstTurnEnded).toBe(false);

    // The prompt clears and the host releases the wake: it still takes the CLI's turn.
    const wake: StreamChunk[] = [];
    const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
    await firstTurn;
    live.send({ type: 'result', subtype: 'success', is_error: false, num_turns: 1 });
    await wakeTurn;
    expect(wake.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['CLI_OWN_TURN']);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(live.close).not.toHaveBeenCalled();
    expect(idleMessages).toHaveLength(1);
  });

  // #1946 follow-up: a wake the host drops (the session ended while it was due)
  // never starts a turn. The provider must stop waiting for it, or it reads as
  // busy and suppresses every later idle wake until the user sends something.
  it('stops waiting for a live wake the host dropped', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => {
      idleMessages.push(payload);
      provider.onIdleWakeDropped();
    });

    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    live.send(shellSettled('task_1'));
    await firstTurn;

    expect(idleMessages).toHaveLength(1);
    expect(provider.isLeadBusy()).toBe(false);
    expect(provider.willResumeAfterCompletion()).toBe(false);
    expect(live.close).toHaveBeenCalledOnce();
  });

  // The draining turn stops reading behind its live wake. A wake turn that cannot
  // take the live CLI over aborts it instead, and the parked turn must still end.
  it('ends the parked turn and closes its CLI when the wake turn starts a new query', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    let firstTurnEnded = false;
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk))
      .then(() => { firstTurnEnded = true; });
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    live.send(shellSettled('task_1'));
    await waitFor(() => idleMessages.length === 1);

    // The live CLI runs the old model, so the wake turn starts a new query.
    (provider as unknown as { config: { model: string } }).config.model = 'opus';
    queryMock.mockImplementation(() => scriptQuery([INIT_CHUNK, { type: 'result', subtype: 'success', is_error: false, num_turns: 1 }]));
    await runTurn(provider, idleMessages[0].message);
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(stubsOf(provider).logAgentMessage.mock.calls)).toContain('closed the Claude Code process');

    await waitFor(() => firstTurnEnded);
    await firstTurn;
    expect(live.close).toHaveBeenCalledOnce();
    expect(idleMessages).toHaveLength(1);
  });

  // #1410 closed the CLI and woke the session whenever a background task settled
  // during the turn. The CLI reads a notification into its next model request,
  // and each request after the first follows a tool result: here the model saw
  // the result in this turn, so a wake only got it answered twice.
  it('neither closes nor wakes when the turn already took in a mid-turn background result', async () => {
    const { provider } = await makeProvider();
    const { query, close } = scriptQueryWithClose([
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 5'),
      backgroundShell('task_1', 'sleep 5'),
      launchAck('toolu_task_1'),
      leadToolUse('msg_2', 'toolu_fg', 'sleep 15'),
      shellSettled('task_1'),
      { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fg', content: '', is_error: false }] } },
      assistantText('msg_3', 'BG-RESULT task_1 finished'),
      LEAD_RESULT,
    ]);
    queryMock.mockImplementation(() => query);
    const idleMessages: unknown[] = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    await runTurn(provider, 'start the shell, then wait in the foreground');

    expect(close).not.toHaveBeenCalled();
    expect(idleMessages).toEqual([]);
    expect(provider.isLeadBusy()).toBe(false);
  });

  // A result that lands while the turn's last model request streams is answered
  // by the CLI in a turn of its own after `result`; closing the CLI cut that turn off.
  it('wakes with the live CLI\'s own turn about a result that settled during the final request', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
      backgroundShell('task_1', 'sleep 4'),
      launchAck('toolu_task_1'),
      shellSettled('task_1'),
      assistantText('msg_2', 'STORY'),
      LEAD_RESULT,
      // The CLI starts its own turn about the result right away.
      INIT_CHUNK,
      assistantText('msg_own', 'CLI_OWN_TURN'),
    );
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start the shell, then write a story', (chunk) => first.push(chunk));
    await waitFor(() => idleMessages.length === 1);
    expect(first.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['STORY']);
    expect(idleMessages[0].message).toContain('sleep 4');
    expect(idleMessages[0].message).not.toContain('closed the Claude Code process');

    const wake: StreamChunk[] = [];
    const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
    await firstTurn;
    live.send(LEAD_RESULT);
    await wakeTurn;
    expect(wake.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['CLI_OWN_TURN']);
    expect(live.prompts).toHaveLength(1);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(live.close).not.toHaveBeenCalled();
    expect(idleMessages).toHaveLength(1);
  });

  // If the CLI took the result in after all, it starts no turn, and the wake
  // turn would wait on silence until the stall watchdog. It sends the wake instead.
  // V1-05: a CLI that sends no state reports cannot show it started no turn of
  // its own, and pushing the wake into it after a silence let it answer the
  // task twice once its own notification turn arrived. It is never sent the
  // wake: after the silence it is closed, so its own turn can no longer come,
  // and the result goes out once on a new query.
  it('closes a CLI that reports no state and stays silent, and delivers the result once on a new query', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string; kind?: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
      backgroundShell('task_1', 'sleep 4'),
      launchAck('toolu_task_1'),
      shellSettled('task_1'),
      assistantText('msg_2', 'STORY'),
      LEAD_RESULT,
      // Frames after `result` that start no turn: a suggestion, and an older CLI's duplicate notification.
      { type: 'prompt_suggestion', suggestion: 'run the tests', uuid: 'u1', session_id: 'sdk-session-1' },
      shellSettled('task_1'),
    );
    const firstTurn = runTurn(provider, 'start the shell, then write a story');
    await waitFor(() => idleMessages.length === 1);

    const wake: StreamChunk[] = [];
    const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
    await firstTurn;
    await wakeTurn;
    // The synthetic prompt never reached the live CLI; the CLI was closed instead.
    expect(live.prompts).toHaveLength(1);
    expect(live.close).toHaveBeenCalled();
    expect(idleMessages).toHaveLength(2);
    expect(idleMessages[1].kind).toBeUndefined();
    expect(idleMessages[1].message).toContain('sleep 4');
    expect(idleMessages[1].message).toContain('closed the Claude Code process');

    queryMock.mockImplementation(() => scriptQuery([INIT_CHUNK, assistantText('msg_reply', 'WAKE_ANSWER'), LEAD_RESULT]));
    const cold: StreamChunk[] = [];
    await runTurn(provider, idleMessages[1].message, (chunk) => cold.push(chunk));
    expect(cold.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['WAKE_ANSWER']);
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(idleMessages).toHaveLength(2);
  });

  // #1946 follow-up: a CLI that is still working on its own notification turn
  // (an API delay or retry) can be silent for longer than the fallback window.
  // Sending the wake then gave that CLI both its own turn and a second prompt.
  // Only the CLI's own idle report shows it started no turn.
  it('never sends the wake while the CLI reports it is still working, however long it is silent', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
      backgroundShell('task_1', 'sleep 4'),
      launchAck('toolu_task_1'),
      shellSettled('task_1'),
      assistantText('msg_2', 'STORY'),
      LEAD_RESULT,
      sessionState('running'),
      { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 5000, error_status: 529, error: 'overloaded', uuid: 'r1', session_id: 'sdk-session-1' },
    );
    const firstTurn = runTurn(provider, 'start the shell, then write a story');
    await waitFor(() => idleMessages.length === 1);

    const wake: StreamChunk[] = [];
    const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
    await firstTurn;
    // Well past the (mocked 300ms) window.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(live.prompts).toHaveLength(1);

    live.send(INIT_CHUNK, assistantText('msg_own', 'CLI_OWN_TURN'), LEAD_RESULT);
    await wakeTurn;
    expect(wake.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['CLI_OWN_TURN']);
    expect(live.prompts).toHaveLength(1);
    expect(idleMessages).toHaveLength(1);
  });

  // V1-19: a CLI that reports state but then sends neither idle nor a turn
  // left the wake turn waiting forever with no watchdog. Past the evidence
  // window (any frame restarts it), the CLI is closed and the result goes out
  // once on a new query, so it is delivered and the session is not stuck.
  it('closes a reporting CLI that sends no idle and no turn, and delivers the result once on a new query', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string; kind?: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
      backgroundShell('task_1', 'sleep 4'),
      launchAck('toolu_task_1'),
      shellSettled('task_1'),
      assistantText('msg_2', 'STORY'),
      LEAD_RESULT,
      sessionState('running'),
    );
    const firstTurn = runTurn(provider, 'start the shell, then write a story');
    await waitFor(() => idleMessages.length === 1);

    const wakeTurn = runTurn(provider, idleMessages[0].message);
    await firstTurn;
    let wakeEnded = false;
    void wakeTurn.then(() => { wakeEnded = true; });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(wakeEnded).toBe(true);
    expect(live.prompts).toHaveLength(1);
    expect(live.close).toHaveBeenCalled();
    expect(idleMessages).toHaveLength(2);
    expect(idleMessages[1].message).toContain('sleep 4');
    expect(idleMessages[1].message).toContain('closed the Claude Code process');
  });

  // V1-20: shell B is running in the CLI when the wake turn starts waiting for
  // the CLI's turn about A. The silence fallbacks then closed the CLI, killing
  // B. With anything running or launched in the CLI, the wake is pushed into it
  // instead (a CLI that gave no evidence may then answer twice), and nothing is
  // killed.
  const SHELL_B_ACK = { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_B', content: 'Command running in background with ID: shellB.', is_error: false }] } };
  const SHELL_B_STARTED = { type: 'system', subtype: 'task_started', task_id: 'shellB', task_type: 'local_bash', is_backgrounded: true, description: 'sleep 300', tool_use_id: 'toolu_B' };
  for (const path of ['15 second (no state reports)', '5 minute (state reports)'] as const) {
    it(`never closes the CLI under a shell launched before the wake, on the ${path} path`, async () => {
      const { provider } = await makeProvider();
      const live = liveQuery();
      queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        live.attach(prompt);
        return live.query;
      });
      const idleMessages: Array<{ message: string; kind?: string }> = [];
      provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));
      const reports = path.startsWith('5') ? [sessionState('running')] : [];

      live.send(
        INIT_CHUNK,
        leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
        backgroundShell('task_1', 'sleep 4'),
        launchAck('toolu_task_1'),
        shellSettled('task_1'),
        assistantText('msg_2', 'STORY'),
        LEAD_RESULT,
        ...reports,
      );
      const firstTurn = runTurn(provider, 'start both shells, then write a story');
      await waitFor(() => idleMessages.length === 1);
      // B's start reaches the wake turn ahead of any frame of a CLI turn. An
      // acknowledgement would itself start one, so this is a launch whose
      // acknowledgement was not recognized.
      live.send(SHELL_B_STARTED);
      const wake: StreamChunk[] = [];
      const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
      await firstTurn;
      // Past the (mocked) 300ms and 1500ms windows.
      await new Promise((resolve) => setTimeout(resolve, 1800));

      expect(live.close).not.toHaveBeenCalled();
      expect(live.promptStreamEnded).toBe(false);
      // A's result went into the live CLI once; no second, closed-process wake.
      expect(live.prompts).toHaveLength(2);
      expect((live.prompts[1] as { message: { content: unknown } }).message.content).toBe(idleMessages[0].message);
      expect(idleMessages).toHaveLength(1);

      live.send(INIT_CHUNK, assistantText('msg_reply', 'WAKE_ANSWER'), LEAD_RESULT);
      await waitFor(() => wake.some((chunk) => chunk.type === 'complete'));
      // B keeps the turn draining instead of being killed.
      expect(provider.canAcceptFollowUpDuringDrain()).toBe(true);
      expect(live.close).not.toHaveBeenCalled();
      provider.abort();
      await wakeTurn;
    });
  }

  // V1-20: B was acknowledged as launched but its task_started was late. Turn
  // completion counted only started tasks, so the turn that answered A ended
  // without draining, ended the CLI's input and killed B with its result. An
  // acknowledged launch now counts as running work wherever that is decided.
  for (const path of ['15 second (no state reports)', '5 minute (state reports)'] as const) {
    it(`keeps the CLI open for a shell whose start arrives after A's answer, on the ${path} path`, async () => {
      const { provider } = await makeProvider();
      const live = liveQuery();
      queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        live.attach(prompt);
        return live.query;
      });
      const idleMessages: Array<{ message: string; kind?: string }> = [];
      provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));
      const reports = path.startsWith('5') ? [sessionState('running')] : [];

      live.send(
        INIT_CHUNK,
        leadToolUse('msg_0', 'toolu_B', 'sleep 300'),
        SHELL_B_ACK,
        leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
        backgroundShell('task_1', 'sleep 4'),
        launchAck('toolu_task_1'),
        shellSettled('task_1'),
        assistantText('msg_2', 'STORY'),
        LEAD_RESULT,
        ...reports,
      );
      const first: StreamChunk[] = [];
      const firstTurn = runTurn(provider, 'start both shells, then write a story', (chunk) => first.push(chunk));
      await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
      // Silence past both (mocked) windows.
      await new Promise((resolve) => setTimeout(resolve, 1700));
      // The CLI's own turn about A.
      live.send(INIT_CHUNK, assistantText('msg_reply', 'A_ANSWER'), LEAD_RESULT);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(live.promptStreamEnded).toBe(false);
      expect(live.close).not.toHaveBeenCalled();

      live.send(SHELL_B_STARTED, shellSettled('shellB'));
      await waitFor(() => idleMessages.some((m) => m.message.includes('sleep 300')));
      expect(live.promptStreamEnded).toBe(false);
      expect(live.close).not.toHaveBeenCalled();
      // No wake was pushed for A while B ran; one wake carries each result once.
      expect(live.prompts).toHaveLength(1);
      expect(idleMessages).toHaveLength(1);
      expect(idleMessages[0].kind).toBe('live-task-wake');
      expect(idleMessages[0].message.split('"sleep 4"')).toHaveLength(2);
      expect(idleMessages[0].message.split('"sleep 300"')).toHaveLength(2);
      provider.abort();
      await firstTurn;
    });
  }

  // V1-20: B's first event after its acknowledgement was a task_updated, which
  // took it out of the acknowledged set without creating a tracked task. B was
  // then in neither, A's wake started, and the silence that followed closed the
  // CLI under B. A host runs every wake as it arrives.
  for (const path of ['15 second (no state reports)', '5 minute (state reports)'] as const) {
    it(`keeps a shell tracked across a task_updated that precedes its task_started, on the ${path} path`, async () => {
      const { provider } = await makeProvider();
      const live = liveQuery();
      queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        live.attach(prompt);
        return live.query;
      });
      const idleMessages: Array<{ message: string; kind?: string }> = [];
      const turns: Promise<unknown>[] = [];
      provider.on('teammate:messageWhileIdle', (payload) => {
        idleMessages.push(payload);
        turns.push(runTurn(provider, payload.message));
      });
      const reports = path.startsWith('5') ? [sessionState('running')] : [];

      live.send(
        INIT_CHUNK,
        leadToolUse('msg_0', 'toolu_B', 'sleep 300'),
        SHELL_B_ACK,
        leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
        backgroundShell('task_1', 'sleep 4'),
        launchAck('toolu_task_1'),
        shellSettled('task_1'),
        { type: 'system', subtype: 'task_updated', task_id: 'shellB', patch: { status: 'running' } },
        assistantText('msg_2', 'STORY'),
        LEAD_RESULT,
        ...reports,
      );
      const first: StreamChunk[] = [];
      turns.push(runTurn(provider, 'start both shells, then write a story', (chunk) => first.push(chunk)));
      await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
      // Silence past both (mocked) windows.
      await new Promise((resolve) => setTimeout(resolve, 1700));
      expect(live.close).not.toHaveBeenCalled();
      expect(live.promptStreamEnded).toBe(false);

      live.send(SHELL_B_STARTED, shellSettled('shellB'));
      await waitFor(() => idleMessages.some((m) => m.message.includes('sleep 300')));
      expect(live.close).not.toHaveBeenCalled();
      expect(live.promptStreamEnded).toBe(false);
      // Each result is delivered once, in one wake, and nothing was pushed for A alone.
      expect(idleMessages).toHaveLength(1);
      expect(idleMessages[0].message.split('"sleep 4"')).toHaveLength(2);
      expect(idleMessages[0].message.split('"sleep 300"')).toHaveLength(2);
      expect(live.prompts.filter((p) => JSON.stringify(p).includes('sleep 4'))).toHaveLength(0);
      provider.abort();
      await Promise.allSettled(turns);
    });
  }

  // V1-21: B's notification overtook its task_started. The late start made the
  // finished B running again, so once A settled the drain waited on B forever.
  it('does not revive a shell whose start arrives after its notification', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string; kind?: string }> = [];
    const wakeTurns: Promise<unknown>[] = [];
    const wake: StreamChunk[] = [];
    provider.on('teammate:messageWhileIdle', (payload) => {
      idleMessages.push(payload);
      wakeTurns.push(runTurn(provider, payload.message, (chunk) => wake.push(chunk)));
    });

    live.send(
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
      backgroundShell('task_1', 'sleep 4'),
      launchAck('toolu_task_1'),
      leadToolUse('msg_0', 'toolu_B', 'sleep 300'),
      SHELL_B_ACK,
      { ...shellSettled('shellB'), description: 'sleep 300' },
      SHELL_B_STARTED,
      assistantText('msg_2', 'STORY'),
      LEAD_RESULT,
    );
    const firstTurn = runTurn(provider, 'start both shells, then write a story');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(idleMessages).toHaveLength(0);
    live.send(shellSettled('task_1'));
    await waitFor(() => idleMessages.length === 1);
    await firstTurn;
    expect(idleMessages[0].message.split('"sleep 4"')).toHaveLength(2);
    expect(idleMessages[0].message.split('"sleep 300"')).toHaveLength(2);

    // The wake turn is the CLI's own turn about the results; nothing keeps it draining.
    live.send(INIT_CHUNK, assistantText('msg_reply', 'WAKE_ANSWER'), LEAD_RESULT);
    await Promise.all(wakeTurns);
    expect(wake.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['WAKE_ANSWER']);
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(false);
    expect(provider.willResumeAfterCompletion()).toBe(false);
    expect(idleMessages).toHaveLength(1);
  });

  // V1-22: B's notification arrived before anything else about B, so its result
  // was held for lack of background evidence. The evidence then came on B's late
  // task_started or on a backgrounding patch, and was dropped: the result never
  // went out.
  for (const evidence of ['late task_started', 'backgrounding patch'] as const) {
    it(`releases a held result when its background evidence arrives on a ${evidence}`, async () => {
      const { provider } = await makeProvider();
      const live = liveQuery();
      queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        live.attach(prompt);
        return live.query;
      });
      const idleMessages: Array<{ message: string; kind?: string }> = [];
      const wakeTurns: Promise<unknown>[] = [];
      provider.on('teammate:messageWhileIdle', (payload) => {
        idleMessages.push(payload);
        wakeTurns.push(runTurn(provider, payload.message));
      });

      live.send(
        INIT_CHUNK,
        shellSettled('shellB'),
        evidence === 'late task_started'
          ? SHELL_B_STARTED
          : { type: 'system', subtype: 'task_updated', task_id: 'shellB', patch: { is_backgrounded: true } },
        assistantText('msg_2', 'STORY'),
        LEAD_RESULT,
      );
      await runTurn(provider, 'start the shell, then write a story');
      await waitFor(() => idleMessages.length === 1);
      expect(idleMessages[0].message.split('shellB finished')).toHaveLength(2);
      live.send(INIT_CHUNK, assistantText('msg_reply', 'WAKE_ANSWER'), LEAD_RESULT);
      await Promise.all(wakeTurns);
      expect(idleMessages).toHaveLength(1);
      expect(provider.willResumeAfterCompletion()).toBe(false);
    });
  }

  // V1-20: when the CLI goes away under the wake turn, whatever was tracked as
  // running in it died with it. It is reaped, so the next turn does not drain
  // on a dead shell, and the result the wake turn was holding still goes out.
  it('reaps tasks that died with the CLI and still delivers the held result', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string; kind?: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
      backgroundShell('task_1', 'sleep 4'),
      launchAck('toolu_task_1'),
      shellSettled('task_1'),
      assistantText('msg_2', 'STORY'),
      LEAD_RESULT,
    );
    const firstTurn = runTurn(provider, 'start both shells, then write a story');
    await waitFor(() => idleMessages.length === 1);
    // B's start reaches the wake turn ahead of any frame of a CLI turn. An
    // acknowledgement would itself start one, so this is a launch whose
    // acknowledgement was not recognized.
    live.send(SHELL_B_STARTED);
    const wakeTurn = runTurn(provider, idleMessages[0].message);
    await firstTurn;
    live.exit();
    await wakeTurn;

    expect(idleMessages).toHaveLength(2);
    expect(idleMessages[1].message).toContain('sleep 4');
    queryMock.mockImplementation(() => scriptQuery([INIT_CHUNK, assistantText('msg_next', 'NEXT'), LEAD_RESULT]));
    const next: StreamChunk[] = [];
    await runTurn(provider, idleMessages[1].message, (chunk) => next.push(chunk));
    expect(next.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['NEXT']);
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(false);
    expect(idleMessages).toHaveLength(2);
  });

  it('sends the wake as soon as the CLI reports it went idle without a turn of its own', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(
      INIT_CHUNK,
      leadToolUse('msg_1', 'toolu_task_1', 'sleep 4'),
      backgroundShell('task_1', 'sleep 4'),
      launchAck('toolu_task_1'),
      shellSettled('task_1'),
      assistantText('msg_2', 'STORY'),
      LEAD_RESULT,
      sessionState('running'),
    );
    const firstTurn = runTurn(provider, 'start the shell, then write a story');
    await waitFor(() => idleMessages.length === 1);

    const wake: StreamChunk[] = [];
    const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
    await firstTurn;
    const sentAt = Date.now();
    live.send(sessionState('idle'));
    await waitFor(() => live.prompts.length === 2);
    expect(Date.now() - sentAt).toBeLessThan(250);
    expect((live.prompts[1] as { message: { content: unknown } }).message.content).toBe(idleMessages[0].message);

    live.send(INIT_CHUNK, assistantText('msg_reply', 'WAKE_ANSWER'), LEAD_RESULT);
    await wakeTurn;
    expect(wake.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['WAKE_ANSWER']);
  });
});

function sessionState(state: 'idle' | 'running' | 'requires_action') {
  return { type: 'system', subtype: 'session_state_changed', state, uuid: `state-${state}`, session_id: 'sdk-session-1' };
}
const STARTED ={ type: 'assistant', session_id: 'sdk-session-1', message: { id: 'msg_1', content: [{ type: 'text', text: 'STARTED' }] } };
const LEAD_RESULT = { type: 'result', subtype: 'success', is_error: false, num_turns: 1 };

function backgroundShell(taskId: string, description: string) {
  return { type: 'system', subtype: 'task_started', task_id: taskId, task_type: 'local_bash', is_backgrounded: true, description, tool_use_id: `toolu_${taskId}` };
}

function shellSettled(taskId: string) {
  return { type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed', summary: `${taskId} finished` };
}

function leadToolUse(id: string, toolUseId: string, command: string) {
  return { type: 'assistant', session_id: 'sdk-session-1', parent_tool_use_id: null, message: { id, content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command } }] } };
}

function launchAck(toolUseId: string) {
  // The CLI names the shell it launched; backgroundShell() gives it the id after `toolu_`.
  const shellId = toolUseId.replace(/^toolu_/, '');
  return { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: `Command running in background with ID: ${shellId}.`, is_error: false }] } };
}

function assistantText(id: string, text: string) {
  return { type: 'assistant', session_id: 'sdk-session-1', parent_tool_use_id: null, message: { id, content: [{ type: 'text', text }] } };
}

function stubsOf(provider: ClaudeCodeProvider): {
  logAgentMessage: ReturnType<typeof vi.fn>;
  logAgentMessageNonBlocking: ReturnType<typeof vi.fn>;
} {
  return provider as unknown as {
    logAgentMessage: ReturnType<typeof vi.fn>;
    logAgentMessageNonBlocking: ReturnType<typeof vi.fn>;
  };
}

describe('ClaudeCodeProvider prompt suggestions', () => {
  const ANSWER = [
    INIT_CHUNK,
    { type: 'assistant', session_id: 'sdk-session-1', message: { id: 'msg_1', content: [{ type: 'text', text: 'done' }] } },
    { type: 'result', subtype: 'success', is_error: false, num_turns: 1 },
  ];
  const SUGGESTION = { type: 'prompt_suggestion', suggestion: 'run the tests', uuid: 'u1', session_id: 'sdk-session-1' };
  const HUMAN = { mode: 'agent', promptProvenance: { actor: 'human', origin: 'composer' } };
  const humanTurn = (provider: ClaudeCodeProvider, message: string, onChunk?: (chunk: StreamChunk, index: number) => void) =>
    runTurn(provider, message, onChunk, HUMAN);

  async function makeResumedProvider(): Promise<ClaudeCodeProvider> {
    const { provider } = await makeProvider();
    // A provider session id already exists: the CLI suppresses a suggestion on the first turn only.
    (provider as unknown as { sessions: { getSessionId: () => string } }).sessions.getSessionId = () => 'sdk-session-1';
    return provider;
  }

  beforeEach(() => {
    queryMock.mockReset();
    ClaudeCodeProvider.setPromptSuggestionsEnabledLoader(() => true);
  });
  afterEach(() => {
    ClaudeCodeProvider.setPromptSuggestionsEnabledLoader(null);
  });

  it('reads the frame the SDK sends after result and yields it once after complete', async () => {
    const provider = await makeResumedProvider();
    queryMock.mockImplementation(() => scriptQuery([...ANSWER, SUGGESTION]));

    const chunks = await humanTurn(provider, 'hi');

    expect(queryMock.mock.calls[0][0].options.promptSuggestions).toBe(true);
    expect(chunks.map((chunk) => chunk.type)).toEqual(['text', 'complete', 'prompt_suggestion']);
    expect(chunks[2]).toEqual({ type: 'prompt_suggestion', suggestion: 'run the tests' });
  });

  it('does not request one for a prompt an automation or agent sent', async () => {
    const provider = await makeResumedProvider();
    queryMock.mockImplementation(() => scriptQuery([...ANSWER, SUGGESTION]));

    const chunks = await runTurn(provider, 'hi', undefined, { mode: 'agent', promptProvenance: { actor: 'system', origin: 'automation' } });

    expect(queryMock.mock.calls[0][0].options.promptSuggestions).toBeUndefined();
    expect(chunks.map((chunk) => chunk.type)).toEqual(['text', 'complete']);
  });

  it('neither requests nor reads suggestions while the setting is off', async () => {
    ClaudeCodeProvider.setPromptSuggestionsEnabledLoader(() => false);
    const provider = await makeResumedProvider();
    queryMock.mockImplementation(() => scriptQuery([...ANSWER, SUGGESTION]));

    const chunks = await humanTurn(provider, 'hi');

    expect(queryMock.mock.calls[0][0].options.promptSuggestions).toBeUndefined();
    expect(chunks.map((chunk) => chunk.type)).toEqual(['text', 'complete']);
  });

  it('does not wait on the first turn of a conversation, where the CLI sends none', async () => {
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(...ANSWER);

    await humanTurn(provider, 'hi');

    expect(provider.canAcceptFollowUpDuringDrain()).toBe(false);
  });

  it('stops waiting when no suggestion comes, and a follow-up may adopt the query meanwhile', async () => {
    const provider = await makeResumedProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(...ANSWER);
    const chunks: StreamChunk[] = [];
    const turn = humanTurn(provider, 'hi', (chunk) => chunks.push(chunk));

    await waitFor(() => chunks.some((chunk) => chunk.type === 'complete'));
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(true);

    await turn;
    expect(chunks.some((chunk) => chunk.type === 'prompt_suggestion')).toBe(false);
    expect(provider.canAcceptFollowUpDuringDrain()).toBe(false);
  });

  it('ends the wait at its deadline even while other chunks keep arriving after result', async () => {
    const provider = await makeResumedProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(...ANSWER);
    let awaitingAtComplete: boolean | null = null;
    const turn = humanTurn(provider, 'hi', (chunk) => {
      // The host reads this while handling `complete` to tell mobile the turn is over.
      if (chunk.type === 'complete') awaitingAtComplete = provider.willAwaitPromptSuggestion();
    });
    // Each chunk would restart a silence window; the 300ms (mocked) deadline must still hold.
    const ticker = setInterval(() => live.send({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }), 50);
    const startedAt = Date.now();
    try {
      await turn;
    } finally {
      clearInterval(ticker);
    }

    expect(awaitingAtComplete).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(provider.willAwaitPromptSuggestion()).toBe(false);
  });

  it('hands the live query to a follow-up and drops the stale frame that arrives for the old turn', async () => {
    const provider = await makeResumedProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(...ANSWER);
    const first: StreamChunk[] = [];
    const firstTurn = humanTurn(provider, 'hi', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    await waitFor(() => provider.canAcceptFollowUpDuringDrain());

    const second: StreamChunk[] = [];
    const secondTurn = humanTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    await firstTurn;

    // The process survives the handoff; nothing was closed or aborted.
    expect(live.close).not.toHaveBeenCalled();
    expect(live.promptStreamEnded).toBe(false);
    expect(queryMock).toHaveBeenCalledTimes(1);

    // The frame for the first answer lands during the second turn: it is not the second turn's.
    live.send(SUGGESTION, INIT_CHUNK,
      { type: 'assistant', session_id: 'sdk-session-1', message: { id: 'msg_2', content: [{ type: 'text', text: 'FOLLOWUP_OK' }] } },
      { type: 'result', subtype: 'success', is_error: false, num_turns: 1 });
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    await secondTurn;

    expect(first.some((chunk) => chunk.type === 'prompt_suggestion')).toBe(false);
    expect(second.some((chunk) => chunk.type === 'prompt_suggestion')).toBe(false);
    expect(second.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['FOLLOWUP_OK']);
  });
});

// #1978: a message the user sends while a turn runs, steered into that turn
// instead of queued or sent as an interrupt.
describe('ClaudeCodeProvider.steerCurrentTurn', () => {
  async function runningTurn() {
    queryMock.mockClear();
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const chunks: StreamChunk[] = [];
    live.send(INIT_CHUNK, leadToolUse('msg_1', 'toolu_1', 'npm test'));
    const turn = runTurn(provider, 'run the tests', (chunk) => chunks.push(chunk));
    await waitFor(() => chunks.some((chunk) => chunk.type === 'tool_call'));
    return { provider, live, chunks, turn };
  }

  it('folds the message into the running turn at the next model request', async () => {
    const { provider, live, chunks, turn } = await runningTurn();

    await expect(provider.steerCurrentTurn('nimbalyst-session-1', ' use the v2 API ')).resolves.toEqual({ delivered: true });
    await waitFor(() => live.prompts.length === 2);
    const steered = live.prompts[1] as { message: { content: unknown }; priority?: string; uuid?: string };
    expect(steered.message.content).toBe('use the v2 API');
    expect(steered.priority).toBe('next');
    expect(steered.uuid).toEqual(expect.any(String));
    // Recorded as the user's message so the transcript shows it.
    expect(JSON.stringify(stubsOf(provider).logAgentMessage.mock.calls)).toContain('use the v2 API');

    live.send(
      { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false }] } },
      { ...assistantText('msg_2', 'USING_V2'), user_message_uuid: steered.uuid },
      { ...LEAD_RESULT, user_message_uuids: [steered.uuid] },
    );
    await turn;
    expect(chunks.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  // The CLI answers a message that missed the turn's last model request in a
  // turn of its own. That turn is read as part of the running one, so the
  // message is answered once and the session does not go idle in between.
  it('reads the CLI\'s own turn for a steered message the running turn did not take in', async () => {
    const { provider, live, chunks, turn } = await runningTurn();
    live.send(
      { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false }] } },
    );
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'also lint')).resolves.toEqual({ delivered: true });
    await waitFor(() => live.prompts.length === 2);
    const uuid = (live.prompts[1] as { uuid?: string }).uuid;

    live.send(assistantText('msg_2', 'TESTS_PASS'), LEAD_RESULT);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(chunks.filter((chunk) => chunk.type === 'complete')).toHaveLength(0);

    live.send(
      INIT_CHUNK,
      { ...assistantText('msg_3', 'LINT_CLEAN'), user_message_uuid: uuid },
      { ...LEAD_RESULT, user_message_uuids: [uuid] },
    );
    await turn;
    expect(chunks.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['TESTS_PASS', 'LINT_CLEAN']);
    expect(chunks.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when no turn is running, or once the turn has its result', async () => {
    const { provider: idle } = await makeProvider();
    await expect(idle.steerCurrentTurn('nimbalyst-session-1', 'hello')).resolves.toEqual({ delivered: false });

    const { provider, live, turn } = await runningTurn();
    live.send(
      { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false }] } },
      assistantText('msg_2', 'DONE'),
      LEAD_RESULT,
    );
    await turn;
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'too late')).resolves.toEqual({ delivered: false });
    expect(live.prompts).toHaveLength(1);
  });

  // #2341: an adopted turn refused every steer, so a message sent during
  // background work waited until the user pressed Stop.
  it('accepts a steer in a follow-up turn that adopted a draining query, with one complete', async () => {
    queryMock.mockReset();
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    await waitFor(() => provider.canAcceptFollowUpDuringDrain());

    const second: StreamChunk[] = [];
    const secondTurn = runTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    await firstTurn;
    // The adopted turn is working on the follow-up.
    live.send(INIT_CHUNK, assistantText('msg_work', 'FOLLOWUP_WORKING'));
    await waitFor(() => second.some((chunk) => chunk.type === 'text'));

    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'use the v2 API')).resolves.toEqual({ delivered: true });
    await waitFor(() => live.prompts.length === 3);
    const steered = live.prompts[2] as { message: { content: unknown }; priority?: string; uuid?: string };
    expect(steered.message.content).toBe('use the v2 API');
    expect(steered.priority).toBe('next');
    expect(steered.uuid).toEqual(expect.any(String));

    live.send(
      { ...assistantText('msg_2', 'USING_V2'), user_message_uuid: steered.uuid },
      { ...LEAD_RESULT, user_message_uuids: [steered.uuid] },
    );
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    expect(second.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);
    expect(second.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['FOLLOWUP_WORKING', 'USING_V2']);
    expect(queryMock).toHaveBeenCalledTimes(1);

    provider.abort();
    await secondTurn;
  });

  it('refuses a steer in a bound adopted turn before the CLI answers the follow-up, and accepts it after', async () => {
    queryMock.mockReset();
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), backgroundShell('task_2', 'sleep 90'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start two shells', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    live.send(shellSettled('task_1'));
    await waitFor(() => provider.canAcceptFollowUpDuringDrain());

    const second: StreamChunk[] = [];
    const secondTurn = runTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    const uuid = (live.prompts[1] as { uuid?: string }).uuid;
    expect(uuid).toEqual(expect.any(String));
    await firstTurn;

    // The CLI runs its own turn about task_1 first; its result is not the follow-up's.
    // Foreign frames are not yielded to the consumer, so wait for them to reach storage.
    const loggedBefore = stubsOf(provider).logAgentMessageNonBlocking.mock.calls.length;
    live.send(INIT_CHUNK, assistantText('msg_own', 'CLI_OWN_TURN'), LEAD_RESULT);
    await waitFor(() => stubsOf(provider).logAgentMessageNonBlocking.mock.calls.length >= loggedBefore + 3);
    expect(second.filter((chunk) => chunk.type === 'complete')).toHaveLength(0);
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'too early')).resolves.toEqual({ delivered: false });

    // The CLI answers the follow-up: the bind opens and steering is allowed.
    live.send({ ...assistantText('msg_2', 'FOLLOWUP_STARTED'), user_message_uuid: uuid });
    await waitFor(() => second.some((chunk) => chunk.type === 'text' && chunk.content === 'FOLLOWUP_STARTED'));
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'use the v2 API')).resolves.toEqual({ delivered: true });
    await waitFor(() => live.prompts.length === 3);
    const steerUuid = (live.prompts[2] as { uuid?: string }).uuid;

    live.send(
      { ...assistantText('msg_3', 'USING_V2'), user_message_uuid: steerUuid },
      { ...LEAD_RESULT, user_message_uuids: [steerUuid] },
    );
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    expect(second.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);
    expect(second.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['FOLLOWUP_STARTED', 'USING_V2']);
    expect(queryMock).toHaveBeenCalledTimes(1);

    provider.abort();
    await secondTurn;
  });

  it('refuses a steer in a wake turn before the CLI starts its turn, and accepts it after', async () => {
    queryMock.mockReset();
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    const idleMessages: Array<{ message: string; kind?: string }> = [];
    provider.on('teammate:messageWhileIdle', (payload) => idleMessages.push(payload));

    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    live.send(shellSettled('task_1'));
    await waitFor(() => idleMessages.length === 1);
    expect(idleMessages[0].kind).toBe('live-task-wake');

    const wake: StreamChunk[] = [];
    const wakeTurn = runTurn(provider, idleMessages[0].message, (chunk) => wake.push(chunk));
    await firstTurn;
    // The CLI has not shown whether it runs its own turn about the settled task.
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'too early')).resolves.toEqual({ delivered: false });

    live.send(INIT_CHUNK, assistantText('msg_own', 'CLI_OWN_TURN'));
    await waitFor(() => wake.some((chunk) => chunk.type === 'text'));
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'use the v2 API')).resolves.toEqual({ delivered: true });
    await waitFor(() => live.prompts.length === 2);
    const steered = live.prompts[1] as { uuid?: string };

    live.send(
      { ...assistantText('msg_own_2', 'WAKE_ANSWER'), user_message_uuid: steered.uuid },
      { ...LEAD_RESULT, user_message_uuids: [steered.uuid] },
    );
    await wakeTurn;
    expect(wake.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);
    expect(wake.filter((chunk) => chunk.type === 'text').map((chunk) => chunk.content)).toEqual(['CLI_OWN_TURN', 'WAKE_ANSWER']);
    expect(live.prompts).toHaveLength(2);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(live.close).not.toHaveBeenCalled();
  });

  it('still refuses a steer while a drain is running and after an adopted turn\'s result', async () => {
    queryMock.mockReset();
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start the shell', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    await waitFor(() => provider.canAcceptFollowUpDuringDrain());
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'during drain')).resolves.toEqual({ delivered: false });

    const second: StreamChunk[] = [];
    const secondTurn = runTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    await firstTurn;
    live.send(INIT_CHUNK, assistantText('msg_1', 'FOLLOWUP_WORKING'));
    await waitFor(() => second.some((chunk) => chunk.type === 'text'));
    live.send(assistantText('msg_2', 'FOLLOWUP_DONE'), LEAD_RESULT);
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'after result')).resolves.toEqual({ delivered: false });
    expect(live.prompts).toHaveLength(2);
    expect(second.filter((chunk) => chunk.type === 'complete')).toHaveLength(1);

    provider.abort();
    await secondTurn;
  });

  // #2341: a result frame that answers the follow-up closes the bind but is
  // the turn's end; a steer then would be accepted without being tracked.
  it('refuses a steer when the adopted reply binds on a result frame while a background shell still runs', async () => {
    queryMock.mockReset();
    const { provider } = await makeProvider();
    const live = liveQuery();
    queryMock.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      live.attach(prompt);
      return live.query;
    });
    live.send(INIT_CHUNK, backgroundShell('task_1', 'sleep 45'), backgroundShell('task_2', 'sleep 90'), STARTED, LEAD_RESULT);
    const first: StreamChunk[] = [];
    const firstTurn = runTurn(provider, 'start two shells', (chunk) => first.push(chunk));
    await waitFor(() => first.some((chunk) => chunk.type === 'complete'));
    live.send(shellSettled('task_1'));
    await waitFor(() => provider.canAcceptFollowUpDuringDrain());

    const second: StreamChunk[] = [];
    const secondTurn = runTurn(provider, 'follow up', (chunk) => second.push(chunk));
    await waitFor(() => live.prompts.length === 2);
    const uuid = (live.prompts[1] as { uuid?: string }).uuid;
    expect(uuid).toEqual(expect.any(String));
    await firstTurn;

    live.send({ ...LEAD_RESULT, user_message_uuids: [uuid] });
    await waitFor(() => second.some((chunk) => chunk.type === 'complete'));
    await expect(provider.steerCurrentTurn('nimbalyst-session-1', 'too late')).resolves.toEqual({ delivered: false });
    expect(live.prompts).toHaveLength(2);

    provider.abort();
    await secondTurn;
  });
});

/**
 * A live CLI stand-in: it reads the provider's prompt stream the way the SDK
 * does and yields whatever the test sends, so a turn can stay open across a
 * second sendMessage.
 */
function liveQuery() {
  const outbox: unknown[] = [];
  let wake: (() => void) | null = null;
  const prompts: unknown[] = [];
  let promptStreamEnded = false;
  let processExited = false;
  const close = vi.fn();
  const query = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (outbox.length > 0) {
          yield outbox.shift();
          continue;
        }
        if (processExited) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    interrupt: async () => {},
    streamInput: async () => {},
    close,
  };
  return {
    query,
    close,
    prompts,
    get promptStreamEnded() { return promptStreamEnded; },
    attach(prompt: AsyncIterable<unknown>) {
      void (async () => {
        for await (const message of prompt) prompts.push(message);
        promptStreamEnded = true;
      })();
    },
    send(...chunks: unknown[]) {
      outbox.push(...chunks);
      const resolve = wake;
      wake = null;
      resolve?.();
    },
    /** The CLI process exits: the iterator ends once queued frames are read. */
    exit() {
      processExited = true;
      const resolve = wake;
      wake = null;
      resolve?.();
    },
  };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor timed out');
}
