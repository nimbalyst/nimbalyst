// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { askSideQuestion, sideQuestionQueryOptions } from '../sideQuestion';
import { createPersistentPromptStream } from '../sdkOptionsBuilder';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mocks.query }));

afterEach(() => { vi.clearAllMocks(); });

const signal = () => new AbortController().signal;

function coldTarget(askSideQuestionImpl: (question: string) => Promise<unknown>) {
  const sdk = {
    close: vi.fn(),
    initializationResult: vi.fn(async () => ({})),
    askSideQuestion: vi.fn(askSideQuestionImpl),
    async *[Symbol.asyncIterator]() { /* no frames */ },
  };
  mocks.query.mockReturnValue(sdk);
  const { iterable, controller } = createPersistentPromptStream();
  const buildColdOptions = vi.fn(async () => ({
    options: { resume: 'claude-session', mcpServers: { github: { command: 'gh' } }, allowedTools: ['Bash'], promptSuggestions: true } as Options,
    promptInput: iterable, promptController: controller, helperMethod: 'native' as const,
  }));
  return { sdk, controller, buildColdOptions };
}

it('asks on the running query and never opens a second process', async () => {
  const live = { askSideQuestion: vi.fn(async () => ({ response: '  The tests live in __tests__.  ', synthetic: false })) };
  const buildColdOptions = vi.fn();
  const answer = await askSideQuestion({ liveQuery: () => live, buildColdOptions }, ' where are the tests? ', signal());
  expect(answer).toEqual({ answer: 'The tests live in __tests__.', synthetic: false });
  expect(live.askSideQuestion).toHaveBeenCalledWith('where are the tests?', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(buildColdOptions).not.toHaveBeenCalled();
  expect(mocks.query).not.toHaveBeenCalled();
});

it('between turns resumes the session without persisting, tools or MCP servers, then closes the process', async () => {
  const cold = coldTarget(async () => ({ response: 'Yes.', synthetic: false }));
  const answer = await askSideQuestion({ liveQuery: () => null, buildColdOptions: cold.buildColdOptions }, 'is it done?', signal());
  expect(answer).toEqual({ answer: 'Yes.', synthetic: false });
  const options = mocks.query.mock.calls[0][0].options as Options;
  expect(options).toMatchObject({ resume: 'claude-session', persistSession: false, tools: [], allowedTools: [], mcpServers: {}, hooks: {} });
  expect(options.promptSuggestions).toBeUndefined();
  await expect(options.canUseTool!('Bash', {}, { signal: signal(), toolUseID: 't' } as never)).resolves.toMatchObject({ behavior: 'deny' });
  expect(cold.controller.isEnded()).toBe(true);
  expect(cold.sdk.close).toHaveBeenCalledOnce();
});

it('falls back to a fresh query when the turn ends while the question waits', async () => {
  let running: unknown = {
    askSideQuestion: vi.fn(async () => { running = null; throw new Error('Query closed'); }),
  };
  const cold = coldTarget(async () => ({ response: 'Fallback answer', synthetic: false }));
  const answer = await askSideQuestion({ liveQuery: () => running, buildColdOptions: cold.buildColdOptions }, 'q', signal());
  expect(answer.answer).toBe('Fallback answer');
  expect(cold.buildColdOptions).toHaveBeenCalledOnce();
});

it('reports a failure on a query that is still running instead of retrying it', async () => {
  const live = { askSideQuestion: vi.fn(async () => { throw new Error('rate limited'); }) };
  const buildColdOptions = vi.fn();
  await expect(askSideQuestion({ liveQuery: () => live, buildColdOptions }, 'q', signal())).rejects.toThrow('rate limited');
  expect(buildColdOptions).not.toHaveBeenCalled();
});

it('rejects an empty answer, an empty question and a CLI without side questions', async () => {
  const empty = { askSideQuestion: vi.fn(async () => null) };
  await expect(askSideQuestion({ liveQuery: () => empty, buildColdOptions: vi.fn() }, 'q', signal())).rejects.toThrow(/no answer/);
  await expect(askSideQuestion({ liveQuery: () => empty, buildColdOptions: vi.fn() }, '   ', signal())).rejects.toThrow(/Type a question/);
  const oldCli = {};
  await expect(askSideQuestion({ liveQuery: () => oldCli, buildColdOptions: vi.fn() }, 'q', signal())).rejects.toThrow(/does not support/);
});

it('closes the cold process when the side question fails', async () => {
  const cold = coldTarget(async () => { throw new Error('boom'); });
  await expect(askSideQuestion({ liveQuery: () => null, buildColdOptions: cold.buildColdOptions }, 'q', signal())).rejects.toThrow('boom');
  expect(cold.controller.isEnded()).toBe(true);
  expect(cold.sdk.close).toHaveBeenCalledOnce();
});

it('keeps auth, model and resume from the turn options', () => {
  const options = sideQuestionQueryOptions({
    model: 'opus', resume: 'abc', env: { ANTHROPIC_API_KEY: 'k' }, cwd: '/ws', extraArgs: { chrome: null },
  } as Options);
  expect(options).toMatchObject({ model: 'opus', resume: 'abc', env: { ANTHROPIC_API_KEY: 'k' }, cwd: '/ws' });
  expect(options.extraArgs).toBeUndefined();
});
