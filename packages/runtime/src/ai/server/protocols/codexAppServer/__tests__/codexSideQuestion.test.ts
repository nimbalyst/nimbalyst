// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { CODEX_SIDE_QUESTION_INSTRUCTIONS, runCodexSideQuestion } from '../codexSideQuestion';

type Frame = { id?: number; method?: string; params?: any };

/** A scripted app-server: answers each request through `reply`, records what it was sent. */
function fakeServer(reply: (frame: Frame, send: (msg: unknown) => void) => void) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 1,
  });
  const sent: Frame[] = [];
  const send = (msg: unknown) => child.stdout.write(JSON.stringify(msg) + '\n');
  let buffer = '';
  child.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const frame = JSON.parse(buffer.slice(0, i)) as Frame;
      buffer = buffer.slice(i + 1);
      sent.push(frame);
      reply(frame, send);
    }
  });
  const terminate = vi.fn();
  return { child: child as unknown as ChildProcessWithoutNullStreams, sent, send, terminate };
}

const fork = { thread: { id: 'fork-1' } };

function answering(deltas: string[], extra?: (send: (msg: unknown) => void) => void) {
  return (frame: Frame, send: (msg: unknown) => void) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: {} });
    if (frame.method === 'thread/fork') send({ id: frame.id, result: fork });
    if (frame.method === 'turn/start') {
      send({ id: frame.id, result: { turn: { id: 't1' } } });
      // The main thread's traffic on the same process must not leak in.
      send({ method: 'item/agentMessage/delta', params: { threadId: 'main', delta: 'MAIN TURN TEXT' } });
      extra?.(send);
      for (const delta of deltas) send({ method: 'item/agentMessage/delta', params: { threadId: 'fork-1', delta } });
      send({ method: 'turn/completed', params: { threadId: 'fork-1', turn: { id: 't1', status: 'completed' } } });
    }
  };
}

const run = (server: ReturnType<typeof fakeServer>, signal = new AbortController().signal) => runCodexSideQuestion({
  binary: '/bin/codex', env: { PATH: '/bin' }, cwd: '/ws', threadId: 'main', question: 'what is the codeword?', signal,
  clientInfo: { name: 'nimbalyst', version: '1' }, terminate: server.terminate, spawnProcess: () => server.child,
});

it('answers in an ephemeral, read-only fork that cannot ask for approval, then ends its process', async () => {
  const server = fakeServer(answering(['The codeword ', 'is PINEAPPLE-42.']));
  await expect(run(server)).resolves.toBe('The codeword is PINEAPPLE-42.');
  const forkRequest = server.sent.find(frame => frame.method === 'thread/fork');
  expect(forkRequest?.params).toEqual({
    threadId: 'main', ephemeral: true, excludeTurns: true, approvalPolicy: 'never', sandbox: 'read-only',
    developerInstructions: CODEX_SIDE_QUESTION_INSTRUCTIONS,
  });
  expect(server.sent.find(frame => frame.method === 'turn/start')?.params).toEqual({
    threadId: 'fork-1', input: [{ type: 'text', text: 'what is the codeword?' }],
  });
  expect(server.terminate).toHaveBeenCalledOnce();
});

it('refuses a request the server sends instead of acting on it', async () => {
  const server = fakeServer(answering(['ok'], send =>
    send({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'fork-1' } })));
  await expect(run(server)).resolves.toBe('ok');
  await vi.waitFor(() => expect(server.sent.some(frame => frame.id === 99 && 'error' in (frame as object))).toBe(true));
});

it('keeps waiting through a retrying error and reports a failed turn', async () => {
  const retrying = fakeServer(answering(['fine'], send =>
    send({ method: 'error', params: { threadId: 'fork-1', willRetry: true, error: { message: 'reconnecting' } } })));
  await expect(run(retrying)).resolves.toBe('fine');

  const failing = fakeServer((frame, send) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: {} });
    if (frame.method === 'thread/fork') send({ id: frame.id, result: fork });
    if (frame.method === 'turn/start') {
      send({ id: frame.id, result: {} });
      send({ method: 'turn/completed', params: { threadId: 'fork-1', turn: { status: 'failed', error: { message: 'usage limit reached' } } } });
    }
  });
  await expect(run(failing)).rejects.toThrow('usage limit reached');
  expect(failing.terminate).toHaveBeenCalledOnce();
});

it('rejects an empty answer and a server that exits early', async () => {
  await expect(run(fakeServer(answering([' ', ''])))).rejects.toThrow(/no answer/);

  const exiting = fakeServer((frame, send) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: {} });
    if (frame.method === 'thread/fork') send({ id: frame.id, result: fork });
  });
  const pending = run(exiting);
  await vi.waitFor(() => expect(exiting.sent.some(frame => frame.method === 'turn/start')).toBe(true));
  (exiting.child as unknown as EventEmitter).emit('exit', 1, null);
  await expect(pending).rejects.toThrow(/exited/);
});

it('stops and ends the process when cancelled while waiting', async () => {
  const server = fakeServer((frame, send) => {
    if (frame.method === 'initialize') send({ id: frame.id, result: {} });
    if (frame.method === 'thread/fork') send({ id: frame.id, result: fork });
    if (frame.method === 'turn/start') send({ id: frame.id, result: {} });
  });
  const controller = new AbortController();
  const pending = run(server, controller.signal);
  await vi.waitFor(() => expect(server.sent.some(frame => frame.method === 'turn/start')).toBe(true));
  controller.abort(new Error('Side question cancelled'));
  await expect(pending).rejects.toThrow('Side question cancelled');
  expect(server.terminate).toHaveBeenCalledOnce();
});
