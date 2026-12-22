// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import {
  askSideQuestionAtom,
  dismissSideQuestionAtom,
  handlesSideQuestionsInHost,
  parseSideQuestionCommand,
  sessionSideQuestionAtom,
} from '../sideQuestion';

const invoke = vi.fn();
const SIDE_ERROR = '/btw side questions are available in Claude Agent sessions.';

beforeEach(() => {
  vi.stubGlobal('window', { electronAPI: { invoke } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

it.each([
  ['/btw what file is this?', 'what file is this?'],
  ['  /BTW   multi\nline  ', 'multi\nline'],
  ['/btw', ''],
  ['/btw\nnext line', 'next line'],
])('parses %j as a side question', (draft, question) => {
  expect(parseSideQuestionCommand(draft)).toEqual({ question });
});

it.each(['/btwx hi', 'btw hi', 'please /btw hi', '/compact'])('leaves %j for the agent', draft => {
  expect(parseSideQuestionCommand(draft)).toBeNull();
});

it('shows the answer for the question asked', async () => {
  const store = createStore();
  invoke.mockResolvedValue({ ok: true, answer: 'It edits AIInput.tsx', synthetic: false });
  await store.set(askSideQuestionAtom, { sessionId: 's1', question: 'which file?' });
  expect(invoke).toHaveBeenCalledWith('ai:askSideQuestion', 's1', 'which file?', expect.stringMatching(/^btw-s1-/));
  expect(store.get(sessionSideQuestionAtom('s1'))).toMatchObject({ status: 'answered', question: 'which file?', answer: 'It edits AIInput.tsx' });
});

it('explains an empty /btw without calling the main process', async () => {
  const store = createStore();
  await store.set(askSideQuestionAtom, { sessionId: 's1', question: '' });
  expect(invoke).not.toHaveBeenCalled();
  expect(store.get(sessionSideQuestionAtom('s1'))).toMatchObject({ status: 'failed', error: expect.stringMatching(/Type a question/) });
});

it('shows a failure, including a rejected IPC call', async () => {
  const store = createStore();
  invoke.mockResolvedValueOnce({ ok: false, error: SIDE_ERROR });
  await store.set(askSideQuestionAtom, { sessionId: 's1', question: 'q' });
  expect(store.get(sessionSideQuestionAtom('s1'))).toMatchObject({ status: 'failed', error: SIDE_ERROR });

  invoke.mockRejectedValueOnce(new Error('ipc down'));
  await store.set(askSideQuestionAtom, { sessionId: 's1', question: 'q' });
  expect(store.get(sessionSideQuestionAtom('s1'))).toMatchObject({ status: 'failed', error: 'ipc down' });
});

it('cancels the pending question when a new one replaces it, and ignores the stale answer', async () => {
  const store = createStore();
  const first = deferred<unknown>();
  invoke.mockImplementation((channel: string, ...args: unknown[]) => {
    if (channel === 'ai:askSideQuestion' && args[1] === 'first') return first.promise;
    if (channel === 'ai:askSideQuestion') return Promise.resolve({ ok: true, answer: 'second answer', synthetic: false });
    return Promise.resolve(true);
  });
  const asking = store.set(askSideQuestionAtom, { sessionId: 's1', question: 'first' });
  const firstId = (store.get(sessionSideQuestionAtom('s1')) as { requestId: string }).requestId;
  await store.set(askSideQuestionAtom, { sessionId: 's1', question: 'second' });
  expect(invoke).toHaveBeenCalledWith('ai:cancelSideQuestion', firstId);

  first.resolve({ ok: true, answer: 'stale answer', synthetic: false });
  await asking;
  expect(store.get(sessionSideQuestionAtom('s1'))).toMatchObject({ question: 'second', answer: 'second answer' });
});

it('dismissing a pending question cancels it and keeps the card closed', async () => {
  const store = createStore();
  const pending = deferred<unknown>();
  invoke.mockImplementation((channel: string) =>
    channel === 'ai:askSideQuestion' ? pending.promise : Promise.resolve(true));
  const asking = store.set(askSideQuestionAtom, { sessionId: 's1', question: 'q' });
  const { requestId } = store.get(sessionSideQuestionAtom('s1')) as { requestId: string };
  store.set(dismissSideQuestionAtom, 's1');
  expect(invoke).toHaveBeenCalledWith('ai:cancelSideQuestion', requestId);
  pending.resolve({ ok: false, cancelled: true, error: 'Side question cancelled' });
  await asking;
  expect(store.get(sessionSideQuestionAtom('s1'))).toBeNull();
});

it('keeps each session to its own card', async () => {
  const store = createStore();
  invoke.mockResolvedValue({ ok: true, answer: 'a', synthetic: false });
  await store.set(askSideQuestionAtom, { sessionId: 's1', question: 'q' });
  expect(store.get(sessionSideQuestionAtom('s2'))).toBeNull();
});

it('answers /btw in Claude Agent and Codex sessions and leaves it to every other agent', () => {
  expect(handlesSideQuestionsInHost('claude-code')).toBe(true);
  expect(handlesSideQuestionsInHost('openai-codex')).toBe(true);
  for (const provider of ['claude-code-cli', 'antigravity-gemini-agent', 'opencode', undefined]) {
    expect(handlesSideQuestionsInHost(provider)).toBe(false);
  }
});
