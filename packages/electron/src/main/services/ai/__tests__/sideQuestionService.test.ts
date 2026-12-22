// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getProvider: vi.fn(),
  askSideQuestion: vi.fn(),
  buildColdSideQuestionOptions: vi.fn(),
  codexAsk: vi.fn(),
  codexProtocolOptions: vi.fn(),
}));

vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: mocks.getSession },
}));
vi.mock('@nimbalyst/runtime/ai/server/ProviderFactory', () => ({
  ProviderFactory: { getProvider: mocks.getProvider },
}));
vi.mock('@nimbalyst/runtime/ai/server/providers/claudeCode/sideQuestion', () => ({
  askSideQuestion: mocks.askSideQuestion,
  buildColdSideQuestionOptions: mocks.buildColdSideQuestionOptions,
  SIDE_QUESTION_TIMEOUT_MS: 180_000,
}));
vi.mock('../../../utils/store', () => ({ getDefaultThinkingMode: () => 'adaptive' }));
vi.mock('@nimbalyst/runtime/ai/server/protocols/CodexAppServerProtocol', () => ({
  CodexAppServerProtocol: class {
    constructor(options: unknown) { mocks.codexProtocolOptions(options); }
    askSideQuestion(...args: unknown[]) { return mocks.codexAsk(...args); }
  },
}));
vi.mock('@nimbalyst/runtime/ai/server/providers/OpenAICodexProvider', () => ({
  OpenAICodexProvider: { codexChildEnvironment: () => ({ PATH: '/shell/bin' }) },
}));
vi.mock('@nimbalyst/runtime/ai/server/providers/codex/codexBinaryPath', () => ({
  resolvePackagedCodexBinaryPath: () => undefined,
}));
vi.mock('../../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn() } } }));

import { cancelSideQuestion, runSideQuestion, SIDE_QUESTION_UNSUPPORTED_MESSAGE } from '../sideQuestionService';

const deps = { getApiKeyForProvider: vi.fn(() => 'key') };
const request = (overrides: Partial<{ sessionId: string; question: string; requestId: string }> = {}) =>
  ({ sessionId: 's1', question: 'what changed?', requestId: 'r1', ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    id: 's1', provider: 'claude-code', workspacePath: '/project', worktreePath: '/project-wt',
    model: 'claude-code:sonnet', providerSessionId: 'stored-claude-id',
  });
  mocks.getProvider.mockReturnValue(null);
});

it('answers from the stored Claude session in the worktree when no turn is running', async () => {
  mocks.askSideQuestion.mockImplementation(async (target, question) => {
    expect(target.liveQuery()).toBeNull();
    await target.buildColdOptions();
    expect(question).toBe('what changed?\n\n<session-details>\nNimbalyst session id: s1\n'
      + 'Claude Code session id: stored-claude-id\nWorking folder: /project-wt\n</session-details>');
    return { answer: 'answer', synthetic: false };
  });
  await expect(runSideQuestion(deps, request())).resolves.toEqual({ ok: true, answer: 'answer', synthetic: false });
  expect(mocks.buildColdSideQuestionOptions).toHaveBeenCalledWith(expect.objectContaining({
    workspacePath: '/project-wt',
    providerSessionId: 'stored-claude-id',
    config: { model: 'claude-code:sonnet', apiKey: 'key', thinkingMode: 'adaptive' },
  }));
  expect(deps.getApiKeyForProvider).toHaveBeenCalledWith('claude-code', '/project');
});

it('uses the live provider query and its fresher Claude session id', async () => {
  const live = { id: 'running-query' };
  mocks.getProvider.mockReturnValue({
    getSideQuestionLiveQuery: () => live,
    getProviderSessionData: () => ({ claudeSessionId: 'live-claude-id' }),
  });
  mocks.askSideQuestion.mockImplementation(async (target, question: string) => {
    expect(target.liveQuery()).toBe(live);
    expect(question).toContain('Claude Code session id: live-claude-id');
    await target.buildColdOptions();
    return { answer: 'ok', synthetic: false };
  });
  await runSideQuestion(deps, request());
  expect(mocks.buildColdSideQuestionOptions).toHaveBeenCalledWith(expect.objectContaining({ providerSessionId: 'live-claude-id' }));
});

it('answers a Codex session from its thread in a fork, with the Codex key and shell environment', async () => {
  mocks.getSession.mockResolvedValue({ id: 's1', provider: 'openai-codex', workspacePath: '/project', providerSessionId: 'stored-thread' });
  mocks.getProvider.mockReturnValue({ getProviderSessionData: () => ({ codexThreadId: 'live-thread' }) });
  mocks.codexAsk.mockResolvedValue('codex answer');
  await expect(runSideQuestion(deps, request())).resolves.toEqual({ ok: true, answer: 'codex answer', synthetic: false });
  expect(mocks.getProvider).toHaveBeenCalledWith('openai-codex', 's1');
  expect(mocks.codexProtocolOptions).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'key' }));
  expect(deps.getApiKeyForProvider).toHaveBeenCalledWith('openai-codex', '/project');
  const [threadId, question, options] = mocks.codexAsk.mock.calls[0];
  expect(threadId).toBe('live-thread');
  expect(question).toContain('Codex thread id: live-thread');
  expect(options).toMatchObject({ workspacePath: '/project', env: { PATH: '/shell/bin' } });
  expect(mocks.askSideQuestion).not.toHaveBeenCalled();
});

it('asks a Codex session with no conversation yet to send a first message', async () => {
  mocks.getSession.mockResolvedValue({ id: 's1', provider: 'openai-codex', workspacePath: '/project' });
  await expect(runSideQuestion(deps, request())).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/first message/) });
  expect(mocks.codexAsk).not.toHaveBeenCalled();
});

it('refuses other providers and empty questions without starting anything', async () => {
  mocks.getSession.mockResolvedValue({ id: 's1', provider: 'opencode', workspacePath: '/project' });
  await expect(runSideQuestion(deps, request())).resolves.toEqual({ ok: false, error: SIDE_QUESTION_UNSUPPORTED_MESSAGE });
  await expect(runSideQuestion(deps, request({ question: '  ' }))).resolves.toMatchObject({ ok: false });
  expect(mocks.askSideQuestion).not.toHaveBeenCalled();
});

it('reports a cancel as cancelled and lets the request id be reused', async () => {
  mocks.askSideQuestion.mockImplementation((_target, _question, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const pending = runSideQuestion(deps, request());
  await vi.waitFor(() => expect(mocks.askSideQuestion).toHaveBeenCalled());
  expect(cancelSideQuestion('r1')).toBe(true);
  await expect(pending).resolves.toEqual({ ok: false, cancelled: true, error: 'Side question cancelled' });
  expect(cancelSideQuestion('r1')).toBe(false);
});

it('times out a side question that never answers', async () => {
  mocks.askSideQuestion.mockImplementation((_target, _question, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
  await expect(runSideQuestion({ ...deps, timeoutMs: 5 }, request())).resolves.toEqual({ ok: false, error: 'The side question timed out' });
});

it('returns the failure message instead of throwing', async () => {
  mocks.askSideQuestion.mockRejectedValue(new Error('This version of Claude Code does not support side questions'));
  await expect(runSideQuestion(deps, request())).resolves.toEqual({
    ok: false, error: 'This version of Claude Code does not support side questions',
  });
});
