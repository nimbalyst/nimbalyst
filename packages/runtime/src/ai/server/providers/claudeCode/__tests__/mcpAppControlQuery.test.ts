// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import type { Options, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { openMcpAppControlQuery } from '../mcpAppControlQuery';
import { createPersistentPromptStream } from '../sdkOptionsBuilder';

const mocks = vi.hoisted(() => ({ query: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mocks.query }));
const spawnArgs: SpawnOptions = { command: 'synthetic-child', args: [], env: {}, signal: new AbortController().signal };

function fixture(startImmediately: boolean) {
  const child = Object.assign(new EventEmitter(), {
    pid: 123, stderr: new PassThrough(), kill: vi.fn(), exitCode: null, signalCode: null,
  });
  const sdk = {
    close: vi.fn(), initializationResult: async () => ({ capabilities: [] }),
    async *[Symbol.asyncIterator]() { /* no model stream */ },
  };
  let spawnProcess!: NonNullable<Options['spawnClaudeCodeProcess']>;
  mocks.spawn.mockReturnValue(child);
  mocks.query.mockImplementation(({ options }: { options: Options }) => {
    spawnProcess = options.spawnClaudeCodeProcess!;
    if (startImmediately) spawnProcess(spawnArgs);
    return sdk;
  });
  const { iterable, controller } = createPersistentPromptStream();
  let close!: () => Promise<void>;
  const open = openMcpAppControlQuery({
    options: { resume: 'fixture' }, promptInput: iterable, promptController: controller, helperMethod: 'native',
  }, new AbortController().signal, retire => { close = retire; });
  return { open, close, child, sdk, controller, spawnLate: () => spawnProcess(spawnArgs) };
}

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it('ends stdin, forces an unresponsive child at 500 ms and waits for its exit', async () => {
  vi.useFakeTimers();
  const f = fixture(true);
  const pipe = await f.open;
  const closed = vi.fn();
  const closing = f.close().then(closed);
  expect(f.controller.isEnded()).toBe(true);
  await vi.advanceTimersByTimeAsync(499);
  expect(f.child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(closed).not.toHaveBeenCalled();
  f.child.emit('exit', null, 'SIGKILL');
  await pipe.ended;
  await closing;
  expect(f.sdk.close).toHaveBeenCalledOnce();
});

it('settles before spawn and refuses a late SDK spawn', async () => {
  const f = fixture(false);
  const pipe = await f.open;
  await f.close();
  await pipe.ended;
  expect(f.spawnLate).toThrow(/retired/);
  expect(mocks.spawn).not.toHaveBeenCalled();
});
