// @vitest-environment node
/**
 * NIM-7240: a human turn closes every question asked before it; nothing else
 * does. A stop with no new turn leaves the question answerable (#1116), which
 * the gate below protects by never firing for non-human sends.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require('node:events') as typeof import('node:events');
  return {
    ipcMain: new EventEmitter(),
    rows: [] as Array<{ sessionId: string; toolUseId: string; result: any; source?: string }>,
    messages: [] as unknown[],
    receipts: new Set<string>(),
    reservations: new Map<string, unknown>(),
    handlers: new Map<string, (...args: any[]) => any>(),
  };
});

vi.mock('electron', () => ({ ipcMain: h.ipcMain }));
vi.mock('../../../utils/logger', () => ({
  logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('../../../utils/transcriptHelpers', () => ({
  loadViewMessages: vi.fn(async () => ({ success: true, messages: h.messages })),
}));
vi.mock('../../RepositoryManager', () => ({
  getQueuedPromptsStore: () => ({ get: async (id: string) => (h.receipts.has(id) ? { id, status: 'pending' } : null) }),
}));
vi.mock('../../../mcp/tools/interactivePromptTranscript', async () => {
  const seen = await import('../claudeCliToolResultSeen');
  return {
    buildInteractivePromptToolResultContent: (a: { toolUseId: string; result: unknown }) =>
      JSON.stringify({ type: 'nimbalyst_tool_result', tool_use_id: a.toolUseId, result: JSON.stringify(a.result) }),
    persistInteractivePromptToolResult: vi.fn(async (a: { sessionId: string; toolUseId: string; result: any; source?: string }) => {
      seen.markToolResultPersisted(a.sessionId, a.toolUseId);
      h.rows.push(a);
    }),
  };
});
vi.mock('../pendingPromptPersistence', () => ({ setSessionPendingPrompt: vi.fn(async () => {}) }));
vi.mock('../../../utils/privateSettingsStore', () => ({
  default: class {
    get(key: string) { return h.reservations.get(key); }
    set(key: string, value: unknown) { h.reservations.set(key, value); }
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: vi.fn(async () => undefined), list: vi.fn(async () => []) },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: vi.fn(async () => ({ provider: 'claude-code', workspacePath: '/ws' })) },
}));
vi.mock('@nimbalyst/runtime/ai/server', () => ({
  ProviderFactory: { getProvider: () => undefined },
  isAskUserQuestionProvider: () => false,
}));
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, fn: (...args: any[]) => any) => h.handlers.set(channel, fn),
}));
// The "database" holds whatever terminal rows the test wrote, and survives a
// simulated restart that drops the in-memory guards.
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({
  database: {
    query: vi.fn(async (_sql: string, [sessionId, needle]: [string, string]) => ({
      rows: h.rows
        .filter((r) => r.sessionId === sessionId)
        .map((r) => ({
          content: JSON.stringify({ type: 'nimbalyst_tool_result', tool_use_id: r.toolUseId, result: JSON.stringify(r.result) }),
        }))
        .filter((r) => r.content.includes(needle.slice(1, -1))),
    })),
  },
}));
// Module-load imports of the prompt-response handler; the closed-form refusal
// returns before any of them is used.
vi.mock('../CommitProposalExecution', () => ({ cancelCommitProposalOnce: vi.fn(), acceptsCommitProposalResponse: vi.fn() }));
vi.mock('../../SessionCommitService', () => ({ SessionCommitService: {} }));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({
  TranscriptMigrationRepository: { hasService: () => false },
}));
vi.mock('../../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));
vi.mock('../../../mcp/tools/codexToolCallResolver', () => ({
  resolveRequestUserInputPromptTargets: (id: string) => ({ promptId: id, waiterPromptIds: [id] }),
}));
vi.mock('../gitCommitProposalPromptUtils', () => ({
  getGitCommitProposalResponseChannel: vi.fn(),
  resolveGitCommitProposalPromptId: vi.fn(),
}));
vi.mock('../codexQuestionDelivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../codexQuestionDelivery')>()),
  deliverCodexQuestionAnswer: vi.fn(async () => ({ success: true, delivery: 'already-answered' })),
  hasAnswer: vi.fn(async () => false),
}));

import {
  closeSupersededQuestions,
  snapshotQuestionsToSupersede,
  supersedeOpenQuestions,
  type TurnOriginContext,
} from '../supersedeOpenQuestions';
import { openPrompt } from '../openPromptRegistry';
import { registerSessionPromptResponseHandler } from '../../../ipc/sessionPromptResponseHandler';
import { setSessionPendingPrompt } from '../pendingPromptPersistence';
import { loadViewMessages } from '../../../utils/transcriptHelpers';
import { codexQuestionRecoveryId, deliverCodexQuestionAnswer } from '../codexQuestionDelivery';
import { registerAskUserQuestionAnswerHandler } from '../ipc/registerAskUserQuestionAnswerHandler';
import { markToolResultPersisted } from '../claudeCliToolResultSeen';
import { clearTerminalizedAskUserQuestions, hasTerminalizedAskUserQuestion } from '../askUserQuestionFallbackResolution';
import { reservePromptAnswer } from '../PromptAnswerReservation';
import {
  clearLiveInteractivePrompt,
  countLiveInteractivePrompts,
  listLiveQuestionIds,
  noteLiveInteractivePrompt,
  registerLiveQuestion,
} from '../../../mcp/tools/interactivePromptLiveness';
import { configureRequestUserInputResume } from '../requestUserInputOrphanedAnswer';
import { getRequestUserInputResponseChannel } from '../../../mcp/tools/interactivePromptFallback';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';

const HUMAN = { inputType: 'user' };
const user = { type: 'user_message' };
const question = (id: string, toolName = 'mcp__nimbalyst__AskUserQuestion') => ({
  type: 'tool_call',
  toolCall: { toolName, providerToolCallId: id },
});
let n = 0;
let sid = '';

beforeEach(() => {
  sid = `session-${++n}`;
  h.rows.length = 0;
  h.receipts.clear();
  h.ipcMain.removeAllListeners();
  vi.clearAllMocks();
});

describe('supersedeOpenQuestions', () => {
  it('closes an open question on a human turn and refuses a late answer', async () => {
    // Production shape: the new turn's user row is not persisted yet.
    h.messages = [user, question('toolu_q1')];

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN });

    expect(outcome.superseded).toEqual(['toolu_q1']);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({
      toolUseId: 'toolu_q1',
      result: { answers: {}, cancelled: true, reason: 'superseded', respondedBy: 'desktop' },
    });
    expect(setSessionPendingPrompt).toHaveBeenCalledWith(sid, false);

    const sendMessageHandler = vi.fn();
    registerAskUserQuestionAnswerHandler({ sendMessageHandler } as any);
    const answer = h.handlers.get('claude-code:answer-question')!;
    const response = await answer({}, { questionId: 'toolu_q1', answers: { Q: 'A' }, sessionId: sid });
    expect(response.success).toBe(false);
    expect(sendMessageHandler).not.toHaveBeenCalled();
  });

  it('refuses a late answer after a restart from the durable terminal row', async () => {
    h.messages = [user, question('toolu_q1')];
    await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN });
    // Restart: the in-memory terminalized set and the reservation store are gone.
    clearTerminalizedAskUserQuestions(sid);
    h.reservations.clear();

    const sendMessageHandler = vi.fn();
    registerAskUserQuestionAnswerHandler({ sendMessageHandler } as any);
    const answer = h.handlers.get('claude-code:answer-question')!;

    const late = await answer({}, { questionId: 'toolu_q1', answers: { Q: 'A' }, sessionId: sid });
    expect(late).toEqual({ success: false, alreadyAnswered: true, error: 'Question already answered' });
    // A question with no terminal row still takes the #1116 resume path.
    const open = await answer({}, { questionId: 'toolu_q2', answers: { Q: 'A' }, sessionId: sid });
    expect(open).toEqual({ success: true });
  });

  it('lets a live CLI waiter write the only terminal row', async () => {
    h.messages = [user, question('toolu_live')];
    const payloads: unknown[] = [];
    h.ipcMain.once(`ask-user-question-response:${sid}:toolu_live`, (_e: unknown, payload: any) => {
      payloads.push(payload);
      markToolResultPersisted(sid, 'toolu_live');
      h.rows.push({ sessionId: sid, toolUseId: 'toolu_live', result: payload });
    });

    await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code-cli', context: HUMAN });

    expect(payloads).toEqual([expect.objectContaining({ cancelled: true, reason: 'superseded' })]);
    expect(h.rows).toHaveLength(1);
  });

  it.each<[string, TurnOriginContext | undefined]>([
    ['answer auto-resume', { promptOrigin: 'interactive-question' }],
    ['agent send_prompt', { inputType: 'user', promptProvenance: { actor: 'agent', origin: 'session-orchestration' } }],
    ['system wakeup', { promptOrigin: 'wakeup_resume', promptProvenance: { actor: 'system', origin: 'automation' } }],
    ['queued send without provenance', { inputType: 'user', queuedPromptId: 'q-1' }],
    ['no context', undefined],
  ])('supersedes nothing for %s, including live-only questions', async (_label, context) => {
    h.messages = [user, question('toolu_q1')];
    const unregister = registerLiveQuestion(sid, 'toolu_orphan');
    noteLiveInteractivePrompt(sid);

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context });

    expect(outcome.superseded).toEqual([]);
    expect(loadViewMessages).not.toHaveBeenCalled();
    expect(h.rows).toHaveLength(0);
    expect(listLiveQuestionIds(sid)).toEqual(['toolu_orphan']);
    expect(countLiveInteractivePrompts(sid)).toBe(1);
    unregister();
    clearLiveInteractivePrompt(sid);
  });

  it('closes only what the pre-turn snapshot saw', async () => {
    // Every unanswered question before the new turn closes, on either side of
    // the last persisted user message.
    h.messages = [question('toolu_old', 'PromptForUserInput'), user, question('toolu_mid')];
    const snapshot = await snapshotQuestionsToSupersede({
      sessionId: sid,
      provider: 'claude-code-cli',
      context: { promptProvenance: { actor: 'human', origin: 'mobile' } },
    });
    // The CLI submit logs the new user row and the new turn asks again.
    h.messages = [...h.messages, user, question('toolu_new')];

    const outcome = await closeSupersededQuestions(snapshot);

    expect(outcome.superseded).toEqual(['toolu_old', 'toolu_mid']);
    expect(h.rows.map((r) => r.toolUseId)).toEqual(['toolu_old', 'toolu_mid']);
  });

  it('leaves an in-process question to the abort that owns it', async () => {
    h.messages = [user, question('toolu_sdk', 'AskUserQuestion')];
    openPrompt(sid, 'toolu_sdk', 'decision');

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN });

    expect(outcome).toEqual({ superseded: [], skipped: ['toolu_sdk'] });
    expect(h.rows).toHaveLength(0);
  });

  it('never fails the send when the transcript read fails', async () => {
    vi.mocked(loadViewMessages).mockRejectedValueOnce(new Error('projection failed'));

    await expect(
      supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN }),
    ).resolves.toEqual({ superseded: [], skipped: [] });
  });

  it('refuses an old form answer so it cannot settle a newer form through the fallback', async () => {
    h.messages = [user, question('form_old', 'mcp__nimbalyst__PromptForUserInput')];
    await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN });
    // Restart, then a newer form becomes the session's only waiter.
    clearTerminalizedAskUserQuestions(sid);
    const newForm = vi.fn();
    h.ipcMain.on(`request-user-input-response:${sid}:__fallback__`, newForm);

    registerSessionPromptResponseHandler();
    const respond = h.handlers.get('messages:respond-to-prompt')!;
    const result = await respond({ sender: { send: vi.fn() } }, {
      sessionId: sid,
      promptId: 'form_old',
      promptType: 'request_user_input_request',
      response: { answers: { name: 'old' } },
      respondedBy: 'mobile',
    });

    expect(result).toEqual({ success: false, alreadyAnswered: true, error: 'This form is already closed.' });
    expect(newForm).not.toHaveBeenCalled();
  });

  // #1647: the form outlived its waiter (app restart, abandoned MCP call), so
  // the only way the answers reach the agent is a resumed turn carrying them.
  const respondToForm = (promptId: string, response: Record<string, unknown>) => {
    registerSessionPromptResponseHandler();
    return h.handlers.get('messages:respond-to-prompt')!({ sender: { send: vi.fn() } }, {
      sessionId: sid,
      promptId,
      promptType: 'request_user_input_request',
      response,
      respondedBy: 'desktop',
    });
  };

  it('resumes the session with a form answer that reaches no live waiter, exactly once', async () => {
    const resume = vi.fn(async () => undefined);
    configureRequestUserInputResume(resume);
    const answers = { notes: { type: 'editText', text: 'thirty minutes of typing', edited: true } };

    expect(await respondToForm('form_orphan', { answers })).toMatchObject({ success: true });

    expect(h.rows).toEqual([
      expect.objectContaining({ toolUseId: 'form_orphan', result: expect.objectContaining({ cancelled: false, answers }) }),
    ]);
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: sid,
      workspacePath: '/ws',
      message: expect.stringContaining('thirty minutes of typing'),
    }));

    expect(await respondToForm('form_orphan', { answers })).toEqual({ success: false, alreadyAnswered: true, error: 'This form is already closed.' });
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a cancel', 'claude-code', { answers: {}, cancelled: true }, true],
    ['a claude-code-cli answer', 'claude-code-cli', { answers: { ok: { type: 'confirm', value: true } } }, false],
  ])('closes the form without resuming for %s', async (_label, provider, response, cancelled) => {
    vi.mocked(AISessionsRepository.get).mockResolvedValue({ provider, workspacePath: '/ws' } as any);
    const resume = vi.fn(async () => undefined);
    configureRequestUserInputResume(resume);

    expect(await respondToForm('form_quiet', response)).toMatchObject({ success: true });

    expect(h.rows).toEqual([expect.objectContaining({ toolUseId: 'form_quiet', result: expect.objectContaining({ cancelled }) })]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(resume).not.toHaveBeenCalled();
    vi.mocked(AISessionsRepository.get).mockResolvedValue({ provider: 'claude-code', workspacePath: '/ws' } as any);
  });

  it('skips a Codex question whose answer recovery is already queued', async () => {
    const queued = 'nimtc|call_a|1000|0';
    const open = 'nimtc|call_b|2000|0';
    h.receipts.add(codexQuestionRecoveryId(sid, queued));
    h.messages = [user, question(queued), question(open)];

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'openai-codex', context: HUMAN });

    expect(outcome).toEqual({ superseded: [open], skipped: [queued] });
    expect(deliverCodexQuestionAnswer).toHaveBeenCalledTimes(1);
    expect(deliverCodexQuestionAnswer).toHaveBeenCalledWith(
      sid,
      open,
      expect.objectContaining({ cancelled: true, reason: 'superseded' }),
    );
  });

  // #2341: the asker is gone, the question never reached the transcript, and
  // the waiter is still live. A human turn must settle it as superseded and
  // clear the pending bit, which is what releases a held live wake.
  it('settles a live question that never reached the transcript and clears the pending bit', async () => {
    h.messages = [];
    const questionId = 'orphan_cli_without_card';
    const unregister = registerLiveQuestion(sid, questionId);
    noteLiveInteractivePrompt(sid);
    const payloads: unknown[] = [];
    h.ipcMain.once(`ask-user-question-response:${sid}:${questionId}`, (_e: unknown, payload: any) => {
      payloads.push(payload);
      markToolResultPersisted(sid, questionId);
      h.rows.push({ sessionId: sid, toolUseId: questionId, result: payload });
      unregister();
      clearLiveInteractivePrompt(sid);
    });

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code-cli', context: HUMAN });

    expect(outcome.superseded).toEqual([questionId]);
    expect(payloads).toEqual([expect.objectContaining({ cancelled: true, reason: 'superseded' })]);
    expect(h.rows).toHaveLength(1);
    expect(listLiveQuestionIds(sid)).toEqual([]);
    expect(countLiveInteractivePrompts(sid)).toBe(0);
    expect(setSessionPendingPrompt).toHaveBeenCalledWith(sid, false);
  });

  it('closes a question present in both transcript and live registry once, plus two orphans, leaving other sessions alone', async () => {
    h.messages = [user, question('toolu_q1')];
    const unregisterQ1 = registerLiveQuestion(sid, 'toolu_q1');
    const unregisterA = registerLiveQuestion(sid, 'orphan_a');
    const unregisterB = registerLiveQuestion(sid, 'orphan_b');
    const otherSid = `${sid}-other`;
    const unregisterOther = registerLiveQuestion(otherSid, 'orphan_other');
    const payloads: unknown[] = [];
    h.ipcMain.once(`ask-user-question-response:${sid}:toolu_q1`, (_e: unknown, payload: any) => {
      payloads.push(payload);
      markToolResultPersisted(sid, 'toolu_q1');
      h.rows.push({ sessionId: sid, toolUseId: 'toolu_q1', result: payload });
    });

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code-cli', context: HUMAN });

    expect(outcome.superseded).toEqual(['toolu_q1', 'orphan_a', 'orphan_b']);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual(expect.objectContaining({ cancelled: true, reason: 'superseded' }));
    expect(h.rows.map((r) => r.toolUseId)).toEqual(['toolu_q1', 'orphan_a', 'orphan_b']);
    expect(listLiveQuestionIds(otherSid)).toEqual(['orphan_other']);
    expect(h.rows.filter((r) => r.sessionId === otherSid)).toEqual([]);
    unregisterQ1();
    unregisterA();
    unregisterB();
    unregisterOther();
  });

  it('writes one harmless terminal row for an orphan id and reserves answers for ids with no transcript tool_use', async () => {
    h.messages = [];
    const unregister = registerLiveQuestion(sid, 'orphan_no_tool_use');

    const first = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN });
    expect(first.superseded).toEqual(['orphan_no_tool_use']);
    expect(h.rows).toEqual([
      expect.objectContaining({
        sessionId: sid,
        toolUseId: 'orphan_no_tool_use',
        result: expect.objectContaining({ answers: {}, cancelled: true, reason: 'superseded' }),
      }),
    ]);
    expect(hasTerminalizedAskUserQuestion(sid, 'orphan_no_tool_use')).toBe(true);

    // A later human turn must not write a second terminal row for the same id.
    const second = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN });
    expect(second.superseded).toEqual(['orphan_no_tool_use']);
    expect(h.rows).toHaveLength(1);

    // The answer reservation keys on the id alone, not on a transcript tool_use.
    expect(reservePromptAnswer(sid, 'question', 'another_orphan_id', { answers: {}, cancelled: true })).toBe(true);
    unregister();
  });

  it('snapshots live question ids before loading the transcript and marks them index -1', async () => {
    h.messages = [];
    const unregisterEarly = registerLiveQuestion(sid, 'live_early');
    let unregisterLate: (() => void) | undefined;
    vi.mocked(loadViewMessages).mockImplementationOnce(async () => {
      unregisterLate = registerLiveQuestion(sid, 'live_after_load');
      return { success: true, messages: [] };
    });

    const snapshot = await snapshotQuestionsToSupersede({ sessionId: sid, provider: 'claude-code', context: HUMAN });

    expect(snapshot?.questions).toEqual([
      { id: 'live_early', toolName: 'AskUserQuestion', index: -1 },
    ]);
    unregisterEarly();
    unregisterLate?.();
  });

  // #2341: a live question whose waiter settles while the transcript loads is
  // no orphan; its own settlement closed it, so no cancel row is written.
  it('writes no cancel row for a live question that settles during the transcript load', async () => {
    h.messages = [];
    const unregister = registerLiveQuestion(sid, 'live_settled');
    noteLiveInteractivePrompt(sid);
    vi.mocked(loadViewMessages).mockImplementationOnce(async () => {
      unregister();
      clearLiveInteractivePrompt(sid);
      return { success: true, messages: [] };
    });

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code-cli', context: HUMAN });

    expect(outcome).toEqual({ superseded: [], skipped: [] });
    expect(h.rows).toHaveLength(0);
    expect(listLiveQuestionIds(sid)).toEqual([]);
    expect(countLiveInteractivePrompts(sid)).toBe(0);
  });

  // A structured-input form is not an AskUserQuestion. An orphaned form must be
  // closed through the request-user-input response channel, and its live
  // waiter unregisters itself when it settles.
  it('test_edge_closes_an_orphaned_PromptForUserInput_form_through_its_response_channel', async () => {
    h.messages = [];
    const formId = 'form_orphan_live';
    const unregister = registerLiveQuestion(sid, formId, 'PromptForUserInput');
    noteLiveInteractivePrompt(sid);
    const payloads: unknown[] = [];
    const channel = getRequestUserInputResponseChannel(sid, formId);
    h.ipcMain.once(channel, (_e: unknown, payload: any) => {
      payloads.push(payload);
      markToolResultPersisted(sid, formId);
      h.rows.push({ sessionId: sid, toolUseId: formId, result: payload });
      unregister();
      clearLiveInteractivePrompt(sid);
    });

    const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'claude-code', context: HUMAN });

    expect(outcome.superseded).toEqual([formId]);
    expect(payloads).toEqual([expect.objectContaining({ cancelled: true, reason: 'superseded' })]);
    expect(listLiveQuestionIds(sid)).toEqual([]);
    expect(countLiveInteractivePrompts(sid)).toBe(0);
    expect(h.rows).toHaveLength(1);
    expect(setSessionPendingPrompt).toHaveBeenCalledWith(sid, false);
  });

  it('test_edge_closes_a_codex_question_once_when_the_live_waiter_uses_the_raw_id', async () => {
    const rawId = 'call_raw_live';
    const transcriptId = `nimtc|${rawId}|4000|0`;
    h.messages = [user, question(transcriptId)];
    const unregister = registerLiveQuestion(sid, rawId);
    try {
      const outcome = await supersedeOpenQuestions({ sessionId: sid, provider: 'openai-codex', context: HUMAN });

      expect(outcome).toEqual({ superseded: [transcriptId], skipped: [] });
      expect(deliverCodexQuestionAnswer).toHaveBeenCalledTimes(1);
      expect(deliverCodexQuestionAnswer).toHaveBeenCalledWith(
        sid,
        transcriptId,
        expect.objectContaining({ cancelled: true, reason: 'superseded' }),
      );
    } finally {
      unregister();
    }
  });
});
