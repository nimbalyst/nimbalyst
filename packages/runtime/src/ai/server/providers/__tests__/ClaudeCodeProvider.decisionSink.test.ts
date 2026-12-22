// @vitest-environment node
/**
 * Claude's AskUserQuestion and ExitPlanMode through a host's decision sink,
 * driven through the real `canUseTool` handler into the real host broker over a
 * temporary SQLite file. No fake handle: the handle is the one the provider
 * raises.
 *
 * The last block pins the no-sink path (every desktop today) so a change to it
 * fails here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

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

import { ClaudeCodeProvider } from '../ClaudeCodeProvider';
import { openDatabase } from '../../../../../../node/src/db/openDatabase';
import { DecisionStore, type DecisionStorePort } from '../../../../../../node/src/serve/decisionStore';
import { DecisionBroker } from '../../../../../../node/src/serve/decisionBroker';
import { createNodeAgentMessagesStore } from '../../../../../../node/src/store/NodeAgentMessagesStore';
import { AgentMessagesRepository } from '../../../../storage/repositories/AgentMessagesRepository';

const SESSION = 'session-1';
const PROMPT = 'prompt-1';
const QUESTION_INPUT = { questions: [{ question: 'Which database?', header: 'DB', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] };

let dir: string;
let db: ReturnType<typeof openDatabase>['db'];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'claude-decision-sink-'));
  db = openDatabase(path.join(dir, 'host.db')).db;
  db.prepare(`INSERT INTO ai_sessions (id, provider) VALUES (?, 'claude-code')`).run(SESSION);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function hostProvider(store: DecisionStorePort = new DecisionStore(db)) {
  const broker = new DecisionBroker({ store, log: () => {} });
  const provider = new ClaudeCodeProvider();
  const logAgentMessage = vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
  const poll = vi.spyOn(provider as any, 'pollForAskUserQuestionResponse').mockResolvedValue(undefined);
  const emit = vi.spyOn(provider, 'emit');
  provider.setDecisionSink(broker.sinkForTurn(SESSION, PROMPT));
  const canUseTool = (provider as any).createCanUseToolHandler(SESSION, '/proj', '/proj');
  const opened = () => new Promise<string>((resolve) => {
    const off = broker.subscribe((c) => { if (c.state === 'open') { off(); resolve(c.decisionId); } });
  });
  return { broker, provider, canUseTool, logAgentMessage, poll, emit, opened };
}

const rowOf = (id: string) => db.prepare('SELECT * FROM host_decisions WHERE decision_id = ?').get(id) as any;
const decisionRowsWrittenByProvider = (logAgentMessage: ReturnType<typeof vi.fn>) => logAgentMessage.mock.calls.length;
const liveCount = (provider: ClaudeCodeProvider) => (provider as any).liveDecisions.size as number;

describe('ClaudeCodeProvider with a host decision sink', () => {
  it('answers an AskUserQuestion through the broker with no rows, poller, event or timer of its own', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { broker, provider, canUseTool, logAgentMessage, poll, emit, opened } = hostProvider();
    const waitingFor = opened();
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_q' });

    expect(await waitingFor).toBe('toolu_q');
    expect(vi.getTimerCount()).toBe(0);
    expect((provider as any).hasPendingUserInteraction()).toBe(true);
    expect(broker.listOpen(SESSION)).toMatchObject([{ decisionId: 'toolu_q', kind: 'askUserQuestion', title: 'DB', request: QUESTION_INPUT }]);

    expect(await broker.answerDecision({
      sessionId: SESSION, decisionId: 'toolu_q', answerId: 'a1',
      answer: { type: 'answer', value: { answers: { 'Which database?': 'SQLite' } } },
    })).toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });

    expect(await result).toEqual({ behavior: 'allow', updatedInput: { ...QUESTION_INPUT, answers: { 'Which database?': 'SQLite' } } });
    expect(rowOf('toolu_q')).toMatchObject({ state: 'answered', answer_id: 'a1' });
    expect(decisionRowsWrittenByProvider(logAgentMessage)).toBe(0);
    expect(poll).not.toHaveBeenCalled();
    expect(emit.mock.calls.map((c) => c[0])).not.toContain('askUserQuestion:pending');
    expect(liveCount(provider)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const rows = db.prepare('SELECT provider_message_id FROM ai_agent_messages ORDER BY id').all();
    expect(rows).toEqual([{ provider_message_id: 'hd:req:toolu_q' }, { provider_message_id: 'hd:res:toolu_q' }]);
  });

  it('approves and denies an ExitPlanMode through the broker', async () => {
    const { broker, provider, canUseTool, logAgentMessage, opened } = hostProvider();
    (provider as any).currentMode = 'planning';
    const input = { plan: '# Plan', planFilePath: '/proj/plan.md' };

    let waiting = opened();
    const denied = canUseTool('ExitPlanMode', input, { signal: new AbortController().signal, toolUseID: 'toolu_p1' });
    await waiting;
    await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_p1', answerId: 'd', answer: { type: 'answer', value: { approved: false, feedback: 'add tests' } } });
    expect(await denied).toMatchObject({ behavior: 'deny', message: expect.stringContaining('add tests') });
    expect((provider as any).currentMode).toBe('planning');

    waiting = opened();
    const approved = canUseTool('ExitPlanMode', input, { signal: new AbortController().signal, toolUseID: 'toolu_p2' });
    await waiting;
    expect(broker.listOpen(SESSION)).toMatchObject([{ kind: 'exitPlanMode', request: input }]);
    await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_p2', answerId: 'a', answer: { type: 'answer', value: { approved: true } } });
    expect(await approved).toEqual({ behavior: 'allow', updatedInput: input });
    expect((provider as any).currentMode).toBe('agent');
    expect(decisionRowsWrittenByProvider(logAgentMessage)).toBe(0);
  });

  // Observed on a real host: the CLI accepts EnterPlanMode without calling
  // canUseTool (it reports the switch only as a `system/status` frame with
  // `permissionMode: 'plan'`), and refuses ExitPlanMode outside plan mode before
  // asking. So the provider's own mode still reads agent when the CLI asks
  // about ExitPlanMode, and that ask is the proof the CLI is planning.
  it('raises a plan approval when the agent entered plan mode itself and the provider still reads agent, and waits for it', async () => {
    const { broker, provider, canUseTool, opened } = hostProvider();
    (provider as any).currentMode = 'agent';
    const input = { plan: 'print hello\n', planFilePath: '/proj/nimbalyst-local/plans/p.md' };

    const waiting = opened();
    let settled = false;
    const result = canUseTool('ExitPlanMode', input, { signal: new AbortController().signal, toolUseID: 'toolu_self' });
    void result.then(() => { settled = true; });
    expect(await waiting).toBe('toolu_self');
    expect(broker.listOpen(SESSION)).toMatchObject([{ decisionId: 'toolu_self', kind: 'exitPlanMode', request: input }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_self', answerId: 'a', answer: { type: 'answer', value: { approved: true } } });
    expect(await result).toEqual({ behavior: 'allow', updatedInput: input });
    expect((provider as any).currentMode).toBe('agent');
    expect(rowOf('toolu_self')).toMatchObject({ state: 'answered' });
  });

  it('closes the decision as cancelled and denies when the turn aborts mid-wait', async () => {
    const { broker, provider, canUseTool, opened } = hostProvider();
    const controller = new AbortController();
    const waiting = opened();
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: controller.signal, toolUseID: 'toolu_a' });
    await waiting;

    controller.abort();
    expect(await result).toEqual({ behavior: 'deny', message: 'Request aborted' });
    expect(rowOf('toolu_a')).toMatchObject({ state: 'cancelled' });
    expect(liveCount(provider)).toBe(0);
    expect(await broker.answerDecision({
      sessionId: SESSION, decisionId: 'toolu_a', answerId: 'late',
      answer: { type: 'answer', value: { answers: { 'Which database?': 'SQLite' } } },
    })).toMatchObject({ ok: false, code: 'decisionClosed', state: 'cancelled' });
  });

  it('closes a waiting decision when the provider rejects all pending questions (turn teardown)', async () => {
    const { provider, canUseTool, opened } = hostProvider();
    const waiting = opened();
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_t' });
    await waiting;
    provider.rejectAllPendingQuestions();
    expect(await result).toMatchObject({ behavior: 'deny' });
    expect(rowOf('toolu_t').state).toBe('cancelled');
  });

  it('raises nothing for an ExitPlanMode whose signal was already aborted', async () => {
    const { provider, canUseTool } = hostProvider();
    (provider as any).currentMode = 'planning';
    const controller = new AbortController();
    controller.abort();
    const result = await canUseTool('ExitPlanMode', { plan: 'x', planFilePath: '/p.md' }, { signal: controller.signal, toolUseID: 'toolu_pre' });
    expect(result).toEqual({ behavior: 'deny', message: 'ExitPlanMode was cancelled or interrupted.' });
    expect(rowOf('toolu_pre')).toBeUndefined();
    expect(liveCount(provider)).toBe(0);
  });

  it('denies at once instead of waiting when the host cannot record the question', async () => {
    const real = new DecisionStore(db);
    const failing: DecisionStorePort = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      insertOpen: () => { throw new Error('disk full'); },
    });
    const { provider, canUseTool } = hostProvider(failing);
    const result = await canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_f' });
    expect(result).toMatchObject({ behavior: 'deny', message: expect.stringContaining('disk full') });
    expect(rowOf('toolu_f')).toBeUndefined();
    expect(liveCount(provider)).toBe(0);
  });

  it('tells the person to answer again when the answer does not fit the question, and keeps the question open', async () => {
    const { broker, canUseTool, opened } = hostProvider();
    const waiting = opened();
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_v' });
    await waiting;
    expect(await broker.answerDecision({
      sessionId: SESSION, decisionId: 'toolu_v', answerId: 'x', answer: { type: 'answer', value: { answers: { 'Which database?': 7 } } },
    })).toMatchObject({ ok: false, code: 'answerRejected' });
    expect(rowOf('toolu_v')).toMatchObject({ state: 'open', answer_id: null });
    await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_v', answerId: 'y', answer: { type: 'decline' } });
    expect(await result).toEqual({ behavior: 'deny', message: 'User cancelled the question' });
    expect(rowOf('toolu_v')).toMatchObject({ state: 'declined', answer_id: 'y' });
  });
});

describe('ClaudeCodeProvider on a host whose broker can queue answers', () => {
  it('a question aborted by anything but the person\'s stop stays open for a later answer; a plan approval closes', async () => {
    const queued: string[] = [];
    const broker = new DecisionBroker({
      store: new DecisionStore(db),
      log: () => {},
      answerPrompts: {
        enqueue: (p) => db.prepare(`INSERT INTO queued_prompts (id, session_id, prompt, status, created_at) VALUES (?, ?, ?, 'pending', '')`).run(p.id, p.sessionId, p.text).changes === 1,
        queued: (_s, id) => { queued.push(id); },
      },
    });
    const provider = new ClaudeCodeProvider();
    vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
    provider.setDecisionSink(broker.sinkForTurn(SESSION, PROMPT));
    (provider as any).currentMode = 'planning';
    const canUseTool = (provider as any).createCanUseToolHandler(SESSION, '/proj', '/proj');
    const question = new AbortController();
    const plan = new AbortController();
    const asked = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: question.signal, toolUseID: 'toolu_q' });
    const planned = canUseTool('ExitPlanMode', { plan: '# P', planFilePath: '/proj/p.md' }, { signal: plan.signal, toolUseID: 'toolu_p' });
    await vi.waitFor(() => expect(broker.listOpen(SESSION)).toHaveLength(2));
    question.abort();
    plan.abort();
    expect(await asked).toMatchObject({ behavior: 'deny' });
    expect(await planned).toMatchObject({ behavior: 'deny' });
    await broker.finishTurn(SESSION, PROMPT);
    expect(rowOf('toolu_q')).toMatchObject({ state: 'open', survives_turn: 1 });
    expect(rowOf('toolu_p')).toMatchObject({ state: 'cancelled', survives_turn: 0 });
    expect(await broker.answerDecision({ sessionId: SESSION, decisionId: 'toolu_q', answerId: 'a1', answer: { type: 'answer', value: { answers: { 'Which database?': 'SQLite' } } } }))
      .toMatchObject({ ok: true, outcome: 'applied', state: 'answered' });
    expect(queued).toEqual(['decision:toolu_q']);
  });
});

describe('ClaudeCodeProvider with a host decision sink: transcript order', () => {
  afterEach(() => {
    AgentMessagesRepository.clearStore();
  });

  it('writes text streamed before the question ahead of the question row (question before its text)', async () => {
    AgentMessagesRepository.setStore(createNodeAgentMessagesStore(db));
    const { broker, provider, canUseTool, opened } = hostProvider();
    // Streamed text still in the shared write queue when canUseTool fires.
    (provider as any).logAgentMessageNonBlocking(SESSION, 'claude-code', 'output', 'Before I go on, one question.');
    const waiting = opened();
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_o' });
    await waiting;
    await broker.answerDecision({
      sessionId: SESSION, decisionId: 'toolu_o', answerId: 'a',
      answer: { type: 'answer', value: { answers: { 'Which database?': 'SQLite' } } },
    });
    await result;
    await (provider as any).flushPendingWrites();

    const idOf = (where: string) => (db.prepare(`SELECT id FROM ai_agent_messages WHERE ${where}`).get() as { id: number }).id;
    const textId = idOf(`content = 'Before I go on, one question.'`);
    const requestId = idOf(`provider_message_id = 'hd:req:toolu_o'`);
    expect(textId).toBeLessThan(requestId);
  });

  it('kicks one flush for its own text and leaves another session\'s later rows to normal batching (unbounded shared drain)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // the queue's idle timer never fires on its own
    const real = createNodeAgentMessagesStore(db);
    const other = new ClaudeCodeProvider();
    let writes = 0;
    AgentMessagesRepository.setStore({
      ...real,
      createMany: async (messages) => {
        writes += 1;
        await real.createMany!(messages);
        // Another session streams one row during every write.
        if (writes < 50) (other as any).logAgentMessageNonBlocking('session-2', 'claude-code', 'output', `other ${writes}`);
      },
    });
    db.prepare(`INSERT INTO ai_sessions (id, provider) VALUES ('session-2', 'claude-code')`).run();
    const provider = new ClaudeCodeProvider();
    (provider as any).logAgentMessageNonBlocking(SESSION, 'claude-code', 'output', 'my text');

    await (provider as any).flushPendingWritesNow();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));

    expect(db.prepare(`SELECT COUNT(*) AS n FROM ai_agent_messages WHERE content = 'my text'`).get()).toEqual({ n: 1 });
    expect(writes).toBe(1);
    // The other session's row waits for the queue's ordinary idle flush.
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ai_agent_messages WHERE session_id = 'session-2'`).get()).toEqual({ n: 0 });
    await vi.advanceTimersByTimeAsync(250);
    expect(writes).toBe(2);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ai_agent_messages WHERE session_id = 'session-2'`).get()).toEqual({ n: 1 });
    // Stop the other session and let the queue settle before the next test.
    writes = 100;
    await vi.advanceTimersByTimeAsync(250);
    await (other as any).flushPendingWrites();
  });

  it('raises the question with a diagnostic when earlier text is never written (stuck before the decision exists)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((resolve) => { releaseWriter = resolve; });
    const real = createNodeAgentMessagesStore(db);
    AgentMessagesRepository.setStore({ ...real, createMany: async (messages) => { await writerGate; await real.createMany!(messages); } });
    const { broker, provider, canUseTool } = hostProvider();
    (provider as any).logAgentMessageNonBlocking(SESSION, 'claude-code', 'output', 'never written');
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_stuck' });

    await vi.advanceTimersByTimeAsync(9_000);
    expect(rowOf('toolu_stuck')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(rowOf('toolu_stuck')).toMatchObject({ state: 'open' });
    expect(errors.mock.calls.map((c) => String(c[0])).join('\n')).toContain('raising the decision without it');
    expect(vi.getTimerCount()).toBe(0); // the human wait has no deadline

    await broker.answerDecision({
      sessionId: SESSION, decisionId: 'toolu_stuck', answerId: 'a',
      answer: { type: 'answer', value: { answers: { 'Which database?': 'SQLite' } } },
    });
    expect(await result).toMatchObject({ behavior: 'allow' });
    releaseWriter();
    await (provider as any).flushPendingWrites();
  });

  it('raises nothing when the turn aborts while earlier text is still being written', async () => {
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((resolve) => { releaseWriter = resolve; });
    const real = createNodeAgentMessagesStore(db);
    AgentMessagesRepository.setStore({ ...real, createMany: async (messages) => { await writerGate; await real.createMany!(messages); } });
    const { provider, canUseTool } = hostProvider();
    (provider as any).logAgentMessageNonBlocking(SESSION, 'claude-code', 'output', 'streamed text');
    const controller = new AbortController();
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: controller.signal, toolUseID: 'toolu_fa' });
    await new Promise((resolve) => setImmediate(resolve));

    controller.abort();
    expect(await result).toEqual({ behavior: 'deny', message: 'Request aborted' });
    expect(rowOf('toolu_fa')).toBeUndefined();
    expect(liveCount(provider)).toBe(0);
    releaseWriter();
    await (provider as any).flushPendingWrites();
    expect(rowOf('toolu_fa')).toBeUndefined();
  });

  it('raises nothing when teardown rejects pending questions while earlier text is still being written', async () => {
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((resolve) => { releaseWriter = resolve; });
    const real = createNodeAgentMessagesStore(db);
    AgentMessagesRepository.setStore({ ...real, createMany: async (messages) => { await writerGate; await real.createMany!(messages); } });
    const { provider, canUseTool } = hostProvider();
    (provider as any).logAgentMessageNonBlocking(SESSION, 'claude-code', 'output', 'streamed text');
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_ft' });
    await new Promise((resolve) => setImmediate(resolve));

    provider.rejectAllPendingQuestions();
    releaseWriter();
    expect(await result).toEqual({ behavior: 'deny', message: 'Request aborted' });
    expect(rowOf('toolu_ft')).toBeUndefined();
  });
});

describe('ClaudeCodeProvider with no decision sink (the desktop path, pinned)', () => {
  function desktopProvider() {
    const provider = new ClaudeCodeProvider();
    const logAgentMessage = vi.spyOn(provider as any, 'logAgentMessage').mockResolvedValue(undefined);
    const poll = vi.spyOn(provider as any, 'pollForAskUserQuestionResponse').mockResolvedValue(undefined);
    const emit = vi.spyOn(provider, 'emit');
    const canUseTool = (provider as any).createCanUseToolHandler(SESSION, '/proj', '/proj');
    return { provider, logAgentMessage, poll, emit, canUseTool };
  }

  it('AskUserQuestion still writes its own rows, polls, emits, and settles through resolveAskUserQuestion', async () => {
    const { provider, logAgentMessage, poll, emit, canUseTool } = desktopProvider();
    const result = canUseTool('AskUserQuestion', QUESTION_INPUT, { signal: new AbortController().signal, toolUseID: 'toolu_d' });
    await vi.waitFor(() => expect((provider as any).pendingAskUserQuestions.has('toolu_d')).toBe(true));

    expect(JSON.parse(logAgentMessage.mock.calls[0][3] as string)).toEqual({
      type: 'nimbalyst_tool_use', id: 'toolu_d', name: 'AskUserQuestion', input: QUESTION_INPUT,
    });
    expect(poll).toHaveBeenCalledWith(SESSION, 'toolu_d', expect.anything());
    expect(emit).toHaveBeenCalledWith('askUserQuestion:pending', expect.objectContaining({ questionId: 'toolu_d', sessionId: SESSION }));
    expect(liveCount(provider)).toBe(0);

    expect(provider.resolveAskUserQuestion('toolu_d', { 'Which database?': 'SQLite' }, SESSION)).toBe(true);
    expect(await result).toEqual({ behavior: 'allow', updatedInput: { ...QUESTION_INPUT, answers: { 'Which database?': 'SQLite' } } });
    expect(JSON.parse(logAgentMessage.mock.calls[1][3] as string)).toMatchObject({ type: 'nimbalyst_tool_result', tool_use_id: 'toolu_d' });
  });

  it('ExitPlanMode still writes its request row, emits confirm, and settles through resolveExitPlanModeConfirmation', async () => {
    const { provider, logAgentMessage, emit, canUseTool } = desktopProvider();
    (provider as any).currentMode = 'planning';
    const input = { plan: '# Plan', planFilePath: '/proj/plan.md' };
    const result = canUseTool('ExitPlanMode', input, { signal: new AbortController().signal, toolUseID: 'toolu_e' });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith('exitPlanMode:confirm', expect.objectContaining({ requestId: 'toolu_e' })));

    expect(JSON.parse(logAgentMessage.mock.calls[0][3] as string)).toMatchObject({ type: 'exit_plan_mode_request', requestId: 'toolu_e', status: 'pending' });
    expect((provider as any).pendingExitPlanModeConfirmations.has('toolu_e')).toBe(true);
    provider.resolveExitPlanModeConfirmation('toolu_e', { approved: true }, SESSION);
    expect(await result).toEqual({ behavior: 'allow', updatedInput: input });
    expect(JSON.parse(logAgentMessage.mock.calls[1][3] as string)).toMatchObject({ type: 'exit_plan_mode_response', requestId: 'toolu_e', approved: true });
  });

  // Unchanged on purpose in this round: the desktop still allows an ExitPlanMode
  // at once when its own mode reads agent, which is what it reads when the agent
  // entered plan mode itself. Pinned so a change to the desktop is deliberate.
  it('ExitPlanMode while the provider reads agent is still allowed at once with no request row or event', async () => {
    const { provider, logAgentMessage, emit, canUseTool } = desktopProvider();
    (provider as any).currentMode = 'agent';
    const input = { plan: '# Plan', planFilePath: '/proj/plan.md' };
    expect(await canUseTool('ExitPlanMode', input, { signal: new AbortController().signal, toolUseID: 'toolu_f' })).toEqual({ behavior: 'allow', updatedInput: input });
    expect(logAgentMessage).not.toHaveBeenCalled();
    expect(emit.mock.calls.map((c) => c[0])).not.toContain('exitPlanMode:confirm');
  });
});
