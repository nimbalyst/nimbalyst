// @vitest-environment node
/**
 * Two PromptForUserInput forms in one session: an answer the user gave to one
 * of them must never settle the other. The relaxation for ids that do not line
 * up let a form that became the only pending one take the answer
 * persisted for its neighbour, or the answer to a card whose call had ended.
 *
 * Runs the real tool handler against the real answer handler over one
 * in-memory message table, so both the IPC and the polling path are covered.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ipc: null as unknown as EventEmitter,
  provider: 'openai-codex',
  rows: [] as Array<{ content: string; createdAt: Date }>,
  published: [] as string[],
  handlers: new Map<string, (...args: any[]) => any>(),
  queued: new Map<string, { id: string; prompt: string }>(),
  /** Runs while the answer handler processes the row it just stored. */
  whileProcessing: null as null | (() => Promise<void>),
  /** Runs while the session row is read. */
  whileReadingSession: null as null | (() => Promise<void>),
}));
const messages = vi.hoisted(() => ({
  create: async () => {},
  listTail: async () => [...h.rows],
}));

vi.mock('electron', () => ({ ipcMain: h.ipc = new EventEmitter(), BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({ AgentMessagesRepository: messages }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    get: async () => {
      await h.whileReadingSession?.();
      return { title: 'Test', provider: h.provider, workspacePath: '/ws' };
    },
  },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({
  TranscriptMigrationRepository: {
    hasService: () => h.whileProcessing !== null,
    getService: () => ({ processNewMessages: () => h.whileProcessing?.() }),
  },
}));
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({ updateActivity: async () => {}, getSessionState: () => undefined }),
}));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({
  database: {
    query: async (sql: string, params: any[]) => {
      if (/^\s*INSERT/.test(sql)) h.rows.push({ content: params[3], createdAt: params[4] });
      return { rows: [...h.rows] };
    },
  },
}));
vi.mock('../tools/interactivePromptTranscript', () => ({
  isClaudeCliSession: async () => false,
  persistInteractivePromptToolUse: async (a: { toolUseId: string }) => { h.published.push(a.toolUseId); },
  persistInteractivePromptToolResult: async (a: { toolUseId: string; result: unknown }) => {
    h.rows.push({
      content: JSON.stringify({ type: 'nimbalyst_tool_result', tool_use_id: a.toolUseId, result: a.result }),
      createdAt: new Date(),
    });
  },
}));
vi.mock('../../services/RepositoryManager', () => ({
  getQueuedPromptsStore: () => ({
    get: async (id: string) => h.queued.get(id) ?? null,
    create: async (row: { id: string; prompt: string }) => { h.queued.set(row.id, row); return row; },
  }),
}));
vi.mock('../../utils/ipcRegistry', () => ({
  safeHandle: (channel: string, fn: (...args: any[]) => any) => h.handlers.set(channel, fn),
}));
vi.mock('../../services/NotificationService', () => ({ notificationService: { showBlockedNotification: async () => {} } }));
vi.mock('../tools/interactivePromptSettleState', () => ({ applyInteractivePromptSettleTurnState: async () => {} }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: async () => {} }));
vi.mock('../../services/ai/drainFollowUp', () => ({ isLeadTurnPending: () => false }));
vi.mock('../../services/ai/PromptAnswerReservation', () => ({ reservePromptAnswer: () => true }));
vi.mock('../../services/ai/codexQuestionDelivery', () => ({ deliverCodexQuestionAnswer: vi.fn() }));
vi.mock('../../services/ai/gitCommitProposalPromptUtils', () => ({}));
vi.mock('../../services/ai/CommitProposalExecution', () => ({}));
vi.mock('../../services/SessionCommitService', () => ({}));
vi.mock('../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: () => {} }) } }));
vi.mock('../../utils/privateSettingsStore', () => ({}));
vi.mock('../../services/gitEnv', () => ({}));
vi.mock('../mcpWorkspaceResolver', () => ({}));
vi.mock('../../services/ai/claudeCliToolPermission', () => ({}));
vi.mock('../../services/ai/claudeCliPermissionCache', () => ({}));
vi.mock('../../services/ai/claudeCliUserPromptLog', () => ({}));
vi.mock('../../services/ClaudeSettingsManager', () => ({}));
vi.mock('../../services/PermissionService', () => ({}));
vi.mock('../../services/gitCommitProposalTarget', () => ({}));
vi.mock('../tools/promptResponsePoll', () => ({}));

import { registerSessionPromptResponseHandler } from '../../ipc/sessionPromptResponseHandler';
import { configureRequestUserInputResume } from '../../services/ai/requestUserInputOrphanedAnswer';
import { handleRequestUserInput } from '../tools/interactiveToolHandlers';

// Codex names an MCP call `exec-<uuid>`.
const EXEC_A = 'exec-7581233b-2348-4d7a-ad5c-7e14e65e4157';
const EXEC_B = 'exec-21d55d57-adc9-4a89-a25a-2d4c65520fe2';

let n = 0;
let sid = '';
const open: AbortController[] = [];

beforeEach(() => {
  sid = `cross-${++n}`;
  h.provider = 'openai-codex';
  h.rows.length = 0;
  h.published.length = 0;
  h.queued.clear();
  h.whileProcessing = null;
  h.whileReadingSession = null;
  h.ipc.removeAllListeners();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  registerSessionPromptResponseHandler();
});

afterEach(async () => {
  open.splice(0).forEach((c) => c.abort());
  await flush();
  vi.useRealTimers();
});

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const poll = async () => { await vi.advanceTimersByTimeAsync(2100); await flush(); };

/** `callId` is what the client sends in `_meta`; without it the waiter gets a synthetic id. */
async function openForm(callId?: string, meta?: Record<string, unknown>) {
  const abort = new AbortController();
  open.push(abort);
  const form = { answer: undefined as string | undefined, cancelled: false, abort: () => abort.abort(), card: '' };
  void handleRequestUserInput(
    { fields: [{ id: 'ok', type: 'confirm', label: 'Continue?' }] },
    sid,
    undefined,
    { params: callId || meta ? { _meta: { ...(callId && { callId }), ...meta } } : {} },
    { signal: abort.signal } as any,
  ).then((result) => {
    const body = JSON.parse((result.content[0] as { text: string }).text);
    form.answer = body.answers?.ok;
    form.cancelled = body.cancelled === true;
  });
  await flush();
  form.card = callId ? `nimtc|${callId}|1000|0` : h.published.at(-1) ?? '';
  return form;
}

const respond = async (card: string, value: string) => {
  const result = await h.handlers.get('messages:respond-to-prompt')!({ sender: { send: () => {} } }, {
    sessionId: sid,
    promptId: card,
    promptType: 'request_user_input_request',
    response: { answers: { ok: value } },
    respondedBy: 'desktop',
  });
  await flush();
  return result;
};

describe.each([
  ['Codex', 'openai-codex', [EXEC_A, EXEC_B]],
  ['Gemini', 'antigravity-gemini-agent', [undefined, undefined]],
] as const)('%s: two forms in one session', (_name, provider, [idA, idB]) => {
  beforeEach(() => { h.provider = provider; });

  it('leaves the second form open after the first is answered', async () => {
    const a = await openForm(idA);
    const b = await openForm(idB);

    await respond(a.card, 'for A');
    await poll();

    expect(a.answer).toBe('for A');
    expect(b.answer).toBeUndefined();

    await respond(b.card, 'for B');
    expect(b.answer).toBe('for B');
  });

  it('sends the answer to a card whose call ended to the agent, not to the open form', async () => {
    const a = await openForm(idA);
    a.abort();
    await flush();
    expect(a.cancelled).toBe(true);
    const b = await openForm(idB);

    await respond(a.card, 'for A');
    await poll();

    expect(b.answer).toBeUndefined();
    expect([...h.queued.values()]).toEqual([expect.objectContaining({ prompt: expect.stringContaining('for A') })]);

    await respond(b.card, 'for B');
    expect(b.answer).toBe('for B');
  });
});

it('leaves the second Codex form open after the first is answered when their raw ids can repeat', async () => {
  const a = await openForm('call_a');
  const b = await openForm('call_b');

  await respond(a.card, 'for A');
  await poll();
  expect(a.answer).toBe('for A');
  expect(b.answer).toBeUndefined();

  await respond(b.card, 'for B');
  expect(b.answer).toBe('for B');
});

it('delivers an answer once when polling settles its form before the answer handler emits', async () => {
  const a = await openForm('call_a');
  const b = await openForm('call_b');
  h.whileProcessing = poll;

  await respond(a.card, 'for A');

  expect(a.answer).toBe('for A');
  expect(b.answer).toBeUndefined();
  expect(h.queued.size).toBe(0);
});

it.each(['whileProcessing', 'whileReadingSession'] as const)('delivers an answer once when polling settles a form whose ids do not line up (%s)', async (moment) => {
  const resume = vi.fn(async () => {});
  configureRequestUserInputResume(resume);
  const form = await openForm('exec-wrong');
  h[moment] = poll;

  await respond('nimtc|exec-card|1000|0', 'mine');

  expect(form.answer).toBe('mine');
  expect(resume).not.toHaveBeenCalled();
});

it('keeps an answer whose form a new turn closed while it was being stored', async () => {
  const a = await openForm(EXEC_A);
  await openForm(EXEC_B);
  h.whileProcessing = async () => {
    h.ipc.emit(`request-user-input-response:${sid}:${EXEC_A}`, null, { cancelled: true, reason: 'superseded' });
    await flush();
  };

  await respond(a.card, 'for A');

  expect(a.cancelled).toBe(true);
  expect([...h.queued.values()]).toEqual([expect.objectContaining({ prompt: expect.stringContaining('for A') })]);
});

it('settles a live form even when the session row cannot be read', async () => {
  const live = await openForm('call_a');
  h.whileReadingSession = async () => { throw new Error('read failed'); };

  await respond(live.card, 'mine');

  expect(live.answer).toBe('mine');
});

describe('ids that do not line up', () => {
  // Codex numbers raw ids per turn, so item_0 names a new card in each one.
  it.each(['ipc', 'polling', 'no form'])('settles the next form when its card reuses a raw id answered through %s', async (route) => {
    const earlier = route === 'no form' ? undefined : await openForm('exec-1');
    if (route === 'polling') h.whileProcessing = poll;
    await respond('nimtc|item_0|1000|0', 'earlier');
    expect(earlier?.answer).toBe(earlier && 'earlier');
    h.whileProcessing = null;
    const form = await openForm('exec-2');

    await respond('nimtc|item_0|2000|0', 'mine');

    expect(form.answer).toBe('mine');
  });

  // The abandoned call held item_0 itself. No gap between the calls tells the
  // two cards apart, and a card can also carry the bare raw id.
  it.each(
    [0, 500, 1000, 60_000, null].flatMap((gapMs) => [[gapMs, 'ipc'], [gapMs, 'polling']] as const),
  )('settles the next form when its card reuses the raw id of an abandoned call (%s ms later, %s)', async (gapMs, route) => {
    const registeredAt = Date.now();
    const abandoned = await openForm('item_0');
    abandoned.abort();
    await flush();
    const form = await openForm('exec-2');
    const card = gapMs === null ? 'item_0' : `nimtc|item_0|${registeredAt + gapMs}|1`;

    if (route === 'ipc') {
      await respond(card, 'mine');
    } else {
      h.rows.push({
        content: JSON.stringify({ type: 'request_user_input_response', promptId: card, rawPromptId: 'item_0', answers: { ok: 'mine' } }),
        createdAt: new Date(),
      });
      await poll();
    }

    expect(form.answer).toBe('mine');
    expect(h.queued.size).toBe(0);
  });

  // Without `_meta.callId` the id is recovered from the transcript, where a
  // later call can find only the first call's card and take its id.
  describe('a later call that took the first form\'s id', () => {
    const openBoth = async () => {
      const first = await openForm();
      h.rows.push({
        content: JSON.stringify({ method: 'item/started', params: { turnId: 't1', item: { type: 'mcpToolCall', tool: 'PromptForUserInput', id: EXEC_A } } }),
        createdAt: new Date(),
      });
      return { first, later: await openForm(undefined, { 'x-codex-turn-metadata': { turn_id: 't1' } }) };
    };

    it('does not keep the answer from the first form once the later call has ended', async () => {
      const { first, later } = await openBoth();
      later.abort();
      await flush();
      expect(later.cancelled).toBe(true);

      await respond(`nimtc|${EXEC_A}|1000|0`, 'mine');

      expect(first.answer).toBe('mine');
    });

    it('still lets the first form pick up the answer the later call was given', async () => {
      const { first, later } = await openBoth();

      await respond(`nimtc|${EXEC_A}|1000|0`, 'mine');
      await poll();

      expect([first.answer, later.answer]).toEqual(['mine', 'mine']);
    });
  });

  it.each([['a wrong Codex id', 'exec-wrong'], ['a synthetic id', undefined]])(
    'still settles the only open form when the waiter holds %s',
    async (_label, callId) => {
      const done = await openForm('call_done');
      await respond(done.card, 'earlier');
      const form = await openForm(callId);

      await respond('nimtc|exec-card|1000|0', 'mine');

      expect(form.answer).toBe('mine');
    },
  );

  it('still settles the only open form from the persisted row when IPC is lost', async () => {
    const form = await openForm('exec-wrong');
    h.rows.push({
      content: JSON.stringify({ type: 'request_user_input_response', promptId: 'nimtc|exec-card|1000|0', answers: { ok: 'mine' } }),
      createdAt: new Date(),
    });

    await poll();

    expect(form.answer).toBe('mine');
  });

  it('finds its own older row behind a newer answer to another form', async () => {
    const a = await openForm(EXEC_A);
    const b = await openForm(EXEC_B);
    a.abort();
    await flush();
    for (const [id, ok] of [[EXEC_B, 'for B'], [EXEC_A, 'for A']]) {
      h.rows.push({
        content: JSON.stringify({ type: 'request_user_input_response', promptId: id, answers: { ok } }),
        createdAt: new Date(),
      });
    }

    await poll();

    expect(b.answer).toBe('for B');
  });
});
