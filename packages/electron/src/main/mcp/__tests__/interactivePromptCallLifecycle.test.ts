// @vitest-environment node
//
// NIM-2607 / #1341: a blocking prompt whose MCP call the client abandons used
// to leave the waiter pending forever -- the "awaiting input" bit stuck on, the
// timers and listeners leaked, and the widget kept offering buttons whose
// answer had nowhere to go.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { ipcMain } from 'electron';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { handleAskUserQuestion } from '../tools/askUserQuestionHandler';
import { handleRequestUserInput } from '../tools/interactiveToolHandlers';
import { countLiveInteractivePrompts, listLiveQuestionIds, liveQuestionToolName } from '../tools/interactivePromptLiveness';
import { getRequestUserInputResponseChannel } from '../tools/interactivePromptFallback';
import { codexQuestionTurns } from '../../services/ai/codexQuestionTurns';

import { attachInteractivePromptCall } from '../tools/interactivePromptKeepalive';
import { settleReasonFromResponse, shouldTerminalizePrompt } from '../tools/interactivePromptAbandonment';

type FakeWindow = { isDestroyed: () => boolean; webContents: { send: (channel: string, data: unknown) => void } };
const seams = vi.hoisted(() => ({ persistResult: vi.fn(), pending: vi.fn(), activity: vi.fn(), cli: true, active: true, provider: null as string | null, windows: [] as FakeWindow[] }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return { ipcMain: new EventEmitter(), BrowserWindow: { getAllWindows: () => seams.windows } };
});
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({ AgentMessagesRepository: { listTail: async () => [] } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { get: async () => ({ provider: seams.provider ?? (seams.cli ? 'claude-code-cli' : 'claude-code') }) } }));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({ getSessionStateManager: () => ({ updateActivity: async (...args: unknown[]) => { seams.activity(...args); }, isSessionActive: () => seams.active }) }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: async (...args: unknown[]) => { seams.pending(...args); } }));
vi.mock('../tools/interactivePromptTranscript', () => ({
  isClaudeCliSession: async () => seams.cli,
  persistInteractivePromptToolResult: seams.persistResult,
  persistInteractivePromptToolUse: vi.fn(async () => {}),
}));
vi.mock('../tools/codexToolCallResolver', () => ({
  resolveToolUseIdFromMcpRequest: async (req: { params: { _meta: { toolUseId: string } } }) => req.params._meta.toolUseId,
  resolveRequestUserInputPromptTargets: (id: string) => ({ promptId: id, waiterPromptIds: [id] }),
}));
vi.mock('../../services/NotificationService', () => ({
  notificationService: { showBlockedNotification: vi.fn(async () => {}) },
}));
vi.mock('../mcpWorkspaceResolver', () => ({ findWindowIdForWorkspacePath: vi.fn(async () => undefined) }));
vi.mock('../../utils/privateSettingsStore', () => ({ default: class { get() { return undefined; } set() {} } }));
vi.mock('../../services/gitCommitProposalTarget', () => ({ resolveGitCommitProposalTarget: vi.fn() }));
vi.mock('../../services/ai/CommitProposalExecution', () => ({
  cancelCommitProposalOnce: vi.fn(),
  commitProposalIdentity: vi.fn(),
  runCommitProposalOnce: vi.fn(),
  commitProposalOutcome: vi.fn(),
}));
vi.mock('../tools/promptResponsePoll', () => ({
  findGitCommitProposalResponse: vi.fn(async () => null),
  findToolPermissionResponse: vi.fn(async () => null),
}));
vi.mock('../../services/SessionCommitService', () => ({ SessionCommitService: {} }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({
  TranscriptMigrationRepository: { hasService: () => false },
}));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({
  database: { query: vi.fn(async () => ({ rows: [] })) },
}));
vi.mock('../../services/gitEnv', () => ({ getGitSubprocessEnv: () => ({}) }));
vi.mock('../../services/ClaudeSettingsManager', () => ({ ClaudeSettingsManager: class {} }));
vi.mock('../../services/PermissionService', () => ({ getPermissionService: vi.fn(() => ({})) }));

describe('shouldTerminalizePrompt', () => {
  // A question in an old, dead session stays answerable: answering it persists
  // the answer and resumes the session with it as a new turn (#1116). That
  // fallback only runs when no live waiter is found, so an abandoned call must
  // tear its waiter down WITHOUT closing the widget out.
  it('leaves an abandoned question answerable so the answer can resume the session', () => {
    expect(shouldTerminalizePrompt({ kind: 'ask_user_question', reason: 'client-abandoned' })).toBe(false);
    expect(shouldTerminalizePrompt({ kind: 'request_user_input', reason: 'client-abandoned' })).toBe(false);
    expect(shouldTerminalizePrompt({ kind: 'git_commit_proposal', reason: 'client-abandoned' })).toBe(false);
  });

  it('fails closed on an abandoned permission request', () => {
    // NIM-2607: no resume story for an approval, and a stale Allow answers nobody.
    expect(shouldTerminalizePrompt({ kind: 'tool_permission', reason: 'client-abandoned' })).toBe(true);
  });

  it('always closes out a prompt the user actually answered', () => {
    for (const kind of ['ask_user_question', 'request_user_input', 'git_commit_proposal', 'tool_permission'] as const) {
      expect(shouldTerminalizePrompt({ kind, reason: 'user-responded' })).toBe(true);
    }
  });

  // NIM-7240: a new user turn closes the question for good, unlike a stop.
  it('closes out a question a waiter settles as superseded', () => {
    const reason = settleReasonFromResponse({ reason: 'superseded' });
    expect(reason).toBe('superseded');
    expect(shouldTerminalizePrompt({ kind: 'ask_user_question', reason })).toBe(true);
    expect(shouldTerminalizePrompt({ kind: 'request_user_input', reason })).toBe(true);
    expect(settleReasonFromResponse({})).toBe('user-responded');
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('attachInteractivePromptCall', () => {
  it('settles the waiter when the client aborts the call', () => {
    const controller = new AbortController();
    const onAbort = vi.fn();

    attachInteractivePromptCall({
      request: { params: { _meta: { progressToken: 1 } } },
      extra: { sendNotification: vi.fn(), signal: controller.signal },
      toolName: 'AskUserQuestion',
      onAbort,
    });

    controller.abort();
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('stops heartbeating once the call is aborted', () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const sendNotification = vi.fn();

    attachInteractivePromptCall({
      request: { params: { _meta: { progressToken: 1 } } },
      extra: { sendNotification, signal: controller.signal },
      toolName: 'AskUserQuestion',
      onAbort: () => {},
      intervalMs: 1000,
    });

    vi.advanceTimersByTime(2000);
    expect(sendNotification).toHaveBeenCalledTimes(2);

    controller.abort();
    vi.advanceTimersByTime(5000);
    expect(sendNotification).toHaveBeenCalledTimes(2);
  });

  it('does not fire onAbort after the prompt has settled normally', () => {
    const controller = new AbortController();
    const onAbort = vi.fn();

    const detach = attachInteractivePromptCall({
      request: { params: { _meta: { progressToken: 1 } } },
      extra: { sendNotification: vi.fn(), signal: controller.signal },
      toolName: 'AskUserQuestion',
      onAbort,
    });

    detach();
    controller.abort();
    expect(onAbort).not.toHaveBeenCalled();
  });

  it('settles immediately when handed an already-aborted call', () => {
    const controller = new AbortController();
    controller.abort();
    const onAbort = vi.fn();

    attachInteractivePromptCall({
      request: { params: { _meta: { progressToken: 1 } } },
      extra: { sendNotification: vi.fn(), signal: controller.signal },
      toolName: 'AskUserQuestion',
      onAbort,
    });

    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('still heartbeats when the transport offers no abort signal', () => {
    vi.useFakeTimers();
    const sendNotification = vi.fn();

    const detach = attachInteractivePromptCall({
      request: { params: { _meta: { progressToken: 1 } } },
      extra: { sendNotification },
      toolName: 'AskUserQuestion',
      onAbort: () => { throw new Error('must not abort'); },
      intervalMs: 1000,
    });

    vi.advanceTimersByTime(3000);
    expect(sendNotification).toHaveBeenCalledTimes(3);
    detach();
  });
});

// Real production handler, real protocol cancellation and real stream transport;
// repositories, transcript writes and desktop IPC delivery are in-memory seams.
describe('connected AskUserQuestion lifecycle', () => {
  it.each(['answer', 'cancel', 'delete'] as const)('settles once on %s after progress and ignores late desktop/mobile answers', async reason => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const ipc = ipcMain as unknown as EventEmitter;
    const sessionId = `sdk-question-${reason}`;
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId });
    const server = new Server({ name: 'question-fixture', version: '1' }, { capabilities: { tools: {} } });
    let settlements = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const req = (body?: unknown, method = 'POST') => new Request('http://localhost/mcp', { method, headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-03-26',
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const result = await handleAskUserQuestion(request.params.arguments, sessionId, request, extra);
      settlements++;
      return result;
    });
    try {
      await server.connect(transport);
      await (await transport.handleRequest(req({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' },
      } }))).text();
      const response = await transport.handleRequest(req({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'AskUserQuestion', _meta: { progressToken: 17, toolUseId: '2' }, arguments: { questions: [{ header: 'Choice', question: 'Select', options: [{ label: 'A', description: 'Option A' }] }] },
      } }));
      reader = response.body!.getReader();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(countLiveInteractivePrompts(sessionId)).toBe(1);
      expect(ipc.listenerCount(`ask-user-question-response:${sessionId}:2`)).toBe(1);
      vi.advanceTimersByTime(60000);
      await new Promise<void>(resolve => setImmediate(resolve));
      // The 60s semantic progress remains separate from 15s SSE comments.
      let progress = '';
      for (let i = 0; i < 5 && !progress.includes('notifications/progress'); i++) {
        progress += new TextDecoder().decode((await reader.read()).value);
      }
      expect(progress).toContain('notifications/progress');
      expect(progress).toContain('"progressToken":17');
      expect(settlements).toBe(0);
      if (reason === 'answer') {
        ipc.emit(`ask-user-question-response:${sessionId}:2`, null, { answers: { Choice: 'A' }, respondedBy: 'desktop' });
      } else if (reason === 'cancel') {
        expect((await transport.handleRequest(req({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'fixture cancellation' } }))).status).toBe(202);
      } else {
        expect((await transport.handleRequest(req(undefined, 'DELETE'))).status).toBe(200);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settlements).toBe(1);
      expect(countLiveInteractivePrompts(sessionId)).toBe(0);
      expect(ipc.listenerCount(`ask-user-question-response:${sessionId}:2`)).toBe(0);
      expect(ipc.listenerCount(`ask-user-question:${sessionId}`)).toBe(0);
      expect(seams.pending.mock.calls.filter(args => args[0] === sessionId && args[1] === false)).toHaveLength(1);
      // Abandonment must retire the waiter without writing an answered widget.
      expect(seams.persistResult).toHaveBeenCalledTimes(reason === 'answer' ? 1 : 0);
      ipc.emit(`ask-user-question-response:${sessionId}:2`, null, { answers: { Choice: 'late' }, respondedBy: 'desktop' });
      ipc.emit(`ask-user-question:${sessionId}`, null, { answers: { Choice: 'late' }, respondedBy: 'mobile' });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settlements).toBe(1);
      expect(seams.persistResult).toHaveBeenCalledTimes(reason === 'answer' ? 1 : 0);
    } finally {
      await reader?.cancel();
      await server.close();
      ipc.removeAllListeners();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});

// An SDK session's "waiting for your response" flag is raised by the
// waiting_for_input status this handler sets, and only a terminal session event
// lowers it. A turn kept alive by background tasks can run for an hour after
// the answer, so the settle has to tell the renderer itself.
it('cancels an ended CLI question without creating a waiting state or listener', async () => {
  vi.clearAllMocks();
  const sessionId = 'ended-cli-question';
  const questionId = 'ended-original-question';
  const controller = new AbortController();
  const ipc = ipcMain as unknown as EventEmitter;
  const send = vi.fn();
  seams.cli = true;
  seams.active = false;
  seams.windows = [{ isDestroyed: () => false, webContents: { send } }];
  let settled: Awaited<ReturnType<typeof handleAskUserQuestion>> | undefined;
  const result = handleAskUserQuestion(
    { questions: [{ header: 'Choice', question: 'Select', options: [{ label: 'A', description: 'Option A' }] }] },
    sessionId,
    { params: { _meta: { toolUseId: questionId } } },
    { signal: controller.signal, sendNotification: vi.fn(async () => {}) },
  ).then(value => { settled = value; return value; });
  try {
    await vi.waitFor(() => expect(settled).toBeDefined(), { timeout: 1000 });
    expect(settled).toEqual({ content: [{ type: 'text', text: 'The owning turn ended before the question could wait for an answer.' }], isError: true });
    expect(seams.activity).not.toHaveBeenCalled();
    expect(seams.pending).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(countLiveInteractivePrompts(sessionId)).toBe(0);
    expect(ipc.listenerCount('ask-user-question-response:' + sessionId + ':' + questionId)).toBe(0);
    expect(ipc.listenerCount('ask-user-question:' + sessionId)).toBe(0);
  } finally {
    controller.abort();
    await result;
    seams.active = true;
    seams.windows = [];
  }
});

// #2118: an idle CLI between turns stays in the state manager's active set
// (only process exit ends it), so a question asked there must keep waiting
// instead of taking the ended-turn early return above.
it('keeps waiting on a question in a CLI session that is idle but still running', async () => {
  vi.clearAllMocks();
  const sessionId = 'idle-running-cli-question';
  const questionId = 'idle-running-question';
  const controller = new AbortController();
  const ipc = ipcMain as unknown as EventEmitter;
  seams.cli = true;
  seams.active = true;
  seams.windows = [];
  let settled = false;
  const result = handleAskUserQuestion(
    { questions: [{ header: 'Choice', question: 'Select', options: [{ label: 'A', description: 'Option A' }] }] },
    sessionId,
    { params: { _meta: { toolUseId: questionId } } },
    { signal: controller.signal, sendNotification: vi.fn(async () => {}) },
  ).then(value => { settled = true; return value; });
  try {
    await vi.waitFor(() => expect(ipc.listenerCount('ask-user-question-response:' + sessionId + ':' + questionId)).toBe(1), { timeout: 1000 });
    expect(settled).toBe(false);
    expect(countLiveInteractivePrompts(sessionId)).toBe(1);
    expect(seams.activity).toHaveBeenCalledWith(expect.objectContaining({ sessionId, status: 'waiting_for_input' }));
  } finally {
    controller.abort();
    await result;
  }
});

describe('AskUserQuestion in an SDK session', () => {
  it('tells every window once no question is left waiting', async () => {
    vi.clearAllMocks();
    const ipc = ipcMain as unknown as EventEmitter;
    const sessionId = 'sdk-indicator';
    const sent: Array<[string, unknown]> = [];
    seams.cli = false;
    seams.windows = [{ isDestroyed: () => false, webContents: { send: (channel, data) => { sent.push([channel, data]); } } }];
    const ask = (toolUseId: string) => handleAskUserQuestion(
      { questions: [{ header: 'Choice', question: 'Select', options: [{ label: 'A', description: 'Option A' }] }] },
      sessionId,
      { params: { _meta: { toolUseId } } },
    );
    try {
      const first = ask('q1');
      const second = ask('q2');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(seams.activity).toHaveBeenCalledWith({ sessionId, status: 'waiting_for_input' });

      ipc.emit(`ask-user-question-response:${sessionId}:q1`, null, { answers: { Choice: 'A' }, respondedBy: 'desktop' });
      await first;
      // q2 still blocks the session.
      expect(sent).toEqual([]);

      ipc.emit(`ask-user-question-response:${sessionId}:q2`, null, { answers: { Choice: 'A' }, respondedBy: 'desktop' });
      await second;
      expect(sent).toEqual([['ai:askUserQuestionAnswered', { sessionId, questionId: 'q2' }]]);
    } finally {
      seams.cli = true;
      seams.windows = [];
      ipc.removeAllListeners();
    }
  });
});

// Session 723ddabd: an answer to an older card arrived on the session fallback
// and settled the live question, which was a different one.
describe('AskUserQuestion session fallback', () => {
  const questions = { questions: [{ header: 'Choice', question: 'Select', options: [{ label: 'A', description: 'Option A' }] }] };
  const fallback = (sessionId: string, questionId: string, choice: string) =>
    (ipcMain as unknown as EventEmitter).emit(`ask-user-question:${sessionId}`, null, { questionId, answers: { Choice: choice }, respondedBy: 'desktop' });

  it('ignores an answer naming another card and still takes its own', async () => {
    vi.clearAllMocks();
    const sessionId = 'sdk-fallback-own-card';
    seams.cli = false;
    try {
      let settled = false;
      const live = handleAskUserQuestion(questions, sessionId, { params: { _meta: { toolUseId: 'toolu_live' } } })
        .then((result) => { settled = true; return result; });
      await new Promise<void>(resolve => setImmediate(resolve));

      fallback(sessionId, 'toolu_stale', 'stale');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(seams.persistResult).not.toHaveBeenCalled();

      fallback(sessionId, 'toolu_live', 'A');
      expect(JSON.parse((await live).content[0].text).answers).toEqual({ Choice: 'A' });
    } finally {
      seams.cli = true;
      (ipcMain as unknown as EventEmitter).removeAllListeners();
    }
  });

  it('still takes a cross-id answer when its id came from the JSON-RPC request', async () => {
    vi.clearAllMocks();
    const sessionId = 'sdk-fallback-jsonrpc-id';
    seams.cli = false;
    try {
      const live = handleAskUserQuestion(questions, sessionId, { params: { _meta: { toolUseId: '7' } } });
      await new Promise<void>(resolve => setImmediate(resolve));
      fallback(sessionId, 'toolu_card', 'A');
      expect(JSON.parse((await live).content[0].text).answers).toEqual({ Choice: 'A' });
    } finally {
      seams.cli = true;
      (ipcMain as unknown as EventEmitter).removeAllListeners();
    }
  });
});

// #2341: a question whose tool_use never reached the transcript must still be
// reachable by the live registry, so a new human turn can close it.
describe('AskUserQuestion live question registry', () => {
  const questions = { questions: [{ header: 'Choice', question: 'Select', options: [{ label: 'A', description: 'Option A' }] }] };

  it.each([
    ['SDK', false],
    ['CLI', true],
  ])('registers a non-Codex %s waiter and removes it when the waiter settles', async (_label, cli) => {
    vi.clearAllMocks();
    const ipc = ipcMain as unknown as EventEmitter;
    const sessionId = `live-question-registry-${cli ? 'cli' : 'sdk'}`;
    const questionId = `toolu_live_${cli ? 'cli' : 'sdk'}`;
    seams.cli = cli;
    seams.provider = null;
    seams.active = true;
    seams.windows = [];
    const pending = handleAskUserQuestion(questions, sessionId, { params: { _meta: { toolUseId: questionId } } });
    try {
      await vi.waitFor(() => expect(listLiveQuestionIds(sessionId)).toEqual([questionId]), { timeout: 1000 });
      expect(countLiveInteractivePrompts(sessionId)).toBe(1);

      ipc.emit(`ask-user-question-response:${sessionId}:${questionId}`, null, {
        answers: { Choice: 'A' },
        respondedBy: 'desktop',
      });
      await pending;

      expect(listLiveQuestionIds(sessionId)).toEqual([]);
      expect(countLiveInteractivePrompts(sessionId)).toBe(0);
    } finally {
      seams.cli = true;
      seams.provider = null;
      seams.windows = [];
      ipc.removeAllListeners();
    }
  });

  it('does not register a Codex waiter, which codexQuestionTurns owns', async () => {
    vi.clearAllMocks();
    const ipc = ipcMain as unknown as EventEmitter;
    const sessionId = 'codex-live-question-registry';
    const questionId = 'codex-toolu-1';
    seams.cli = false;
    seams.provider = 'openai-codex';
    const turn = codexQuestionTurns.begin(sessionId);
    const pending = handleAskUserQuestion(questions, sessionId, { params: { _meta: { toolUseId: questionId } } });
    try {
      await vi.waitFor(() => expect(turn.questions.size).toBe(1), { timeout: 1000 });
      expect(listLiveQuestionIds(sessionId)).toEqual([]);

      await codexQuestionTurns.end(turn);
      await pending;
      expect(listLiveQuestionIds(sessionId)).toEqual([]);
    } finally {
      seams.cli = true;
      seams.provider = null;
      ipc.removeAllListeners();
    }
  });
});

// A structured-input form is the sibling of AskUserQuestion. A human turn must
// close an orphaned form through its own channel, so the form waiter registers
// its tool name and clears it on every settle path.
describe('PromptForUserInput live question registry', () => {
  const fields = [{ type: 'confirm', id: 'ok', label: 'OK' }];

  it.each(['answer', 'abort'] as const)('registers the form and unregisters on %s', async (settleBy) => {
    vi.clearAllMocks();
    const ipc = ipcMain as unknown as EventEmitter;
    const sessionId = `live-form-registry-${settleBy}`;
    const formId = `form_live_${settleBy}`;
    const controller = new AbortController();
    seams.cli = false;
    seams.provider = null;
    seams.active = true;
    seams.windows = [];
    let settled: Awaited<ReturnType<typeof handleRequestUserInput>> | undefined;
    const pending = handleRequestUserInput(
      { fields },
      sessionId,
      undefined,
      { params: { _meta: { toolUseId: formId } } },
      { signal: controller.signal },
    ).then((result) => { settled = result; return result; });
    try {
      await vi.waitFor(() => expect(listLiveQuestionIds(sessionId)).toEqual([formId]), { timeout: 1000 });
      expect(liveQuestionToolName(sessionId, formId)).toBe('PromptForUserInput');
      expect(countLiveInteractivePrompts(sessionId)).toBe(1);

      if (settleBy === 'answer') {
        ipc.emit(getRequestUserInputResponseChannel(sessionId, formId), null, {
          answers: { ok: { type: 'confirm', value: true } },
          respondedBy: 'desktop',
        });
      } else {
        controller.abort();
      }
      await pending;

      expect(listLiveQuestionIds(sessionId)).toEqual([]);
      expect(liveQuestionToolName(sessionId, formId)).toBeUndefined();
      expect(countLiveInteractivePrompts(sessionId)).toBe(0);
      if (settleBy === 'abort') expect(settled?.isError).toBe(true);
    } finally {
      controller.abort();
      await pending;
      seams.cli = true;
      seams.provider = null;
      seams.windows = [];
      ipc.removeAllListeners();
    }
  });

  it('test_edge_pre_aborted_form_settles_without_leaving_a_live_question', async () => {
    vi.clearAllMocks();
    const ipc = ipcMain as unknown as EventEmitter;
    const sessionId = 'live-form-registry-pre-aborted';
    const formId = 'form_live_pre_aborted';
    const controller = new AbortController();
    controller.abort();
    seams.cli = false;
    seams.provider = null;
    seams.active = true;
    seams.windows = [];
    try {
      const result = await handleRequestUserInput(
        { fields },
        sessionId,
        undefined,
        { params: { _meta: { toolUseId: formId } } },
        { signal: controller.signal },
      );

      expect(result.isError).toBe(true);
      expect(listLiveQuestionIds(sessionId)).toEqual([]);
      expect(liveQuestionToolName(sessionId, formId)).toBeUndefined();
      expect(countLiveInteractivePrompts(sessionId)).toBe(0);
      expect(ipc.listenerCount(getRequestUserInputResponseChannel(sessionId, formId))).toBe(0);
    } finally {
      seams.cli = true;
      seams.provider = null;
      seams.windows = [];
      ipc.removeAllListeners();
    }
  });
});
