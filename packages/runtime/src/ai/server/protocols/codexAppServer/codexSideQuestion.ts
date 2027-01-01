import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { JsonRpcClient } from './jsonRpcClient';

/**
 * `/btw` side questions for Codex sessions.
 *
 * Codex's own `/btw` (an alias of `/side`) lives in its terminal UI, not in the
 * app-server protocol. The same effect comes from `thread/fork` with
 * `ephemeral: true`: the fork carries the conversation, is never saved, and
 * answers in its own app-server process, so the session's running turn and its
 * process are untouched. The fork holds only finished turns, so the answer
 * cannot see a turn still in progress.
 */

export const CODEX_SIDE_QUESTION_INSTRUCTIONS = [
  'This is a side question asked while the main conversation continues.',
  'Answer it in a single reply from the conversation so far and general knowledge.',
  'Do not run commands, read or edit files, or call tools.',
].join(' ');

export interface CodexSideQuestionParams {
  binary: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The session's Codex thread id. */
  threadId: string;
  question: string;
  signal: AbortSignal;
  clientInfo: { name: string; version: string };
  terminate: (child: ChildProcessWithoutNullStreams) => void;
  /** Injectable for tests. */
  spawnProcess?: (binary: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
}

type ThreadForkResponse = { thread?: { id?: string } };

export async function runCodexSideQuestion(params: CodexSideQuestionParams): Promise<string> {
  const { binary, env, cwd, threadId, question, signal, clientInfo, terminate } = params;
  signal.throwIfAborted();
  const spawnProcess = params.spawnProcess
    ?? ((bin, args, options) => spawn(bin, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams);
  const child = spawnProcess(binary, ['app-server', '--listen', 'stdio://'], { cwd, env });
  child.stderr?.resume();
  const client = new JsonRpcClient(child, {
    logger: { log: () => {}, warn: (m, ...a) => console.warn('[CODEX][SIDE-QUESTION]', m, ...a) },
  });
  // Nothing in a side question may act: refuse anything the server asks for.
  // JsonRpcClient already answers unknown methods with an error.
  let forkId: string | null = null;
  let answer = '';
  let settle!: { resolve: () => void; reject: (error: Error) => void };
  const finished = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
  const unsubscribe = client.onNotification((method, raw) => {
    const notification = raw as { threadId?: string; delta?: string; willRetry?: boolean; turn?: { status?: string; error?: { message?: string } | null }; error?: { message?: string } };
    if (!forkId || notification?.threadId !== forkId) return;
    if (method === 'item/agentMessage/delta' && typeof notification.delta === 'string') answer += notification.delta;
    else if (method === 'turn/completed') {
      const failure = notification.turn?.status === 'failed' ? notification.turn.error?.message : undefined;
      if (failure) settle.reject(new Error(failure));
      else settle.resolve();
    } else if (method === 'turn/failed' || (method === 'error' && notification.willRetry !== true)) {
      settle.reject(new Error(notification.error?.message ?? 'Codex could not answer the side question'));
    }
  });
  const onAbort = () => settle.reject(signal.reason instanceof Error ? signal.reason : new Error('Side question cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  child.once('exit', () => settle.reject(new Error('Codex exited before answering the side question')));
  try {
    await Promise.race([client.request('initialize', { clientInfo, capabilities: { experimentalApi: true } }), finished]);
    client.notify('initialized', {});
    const fork = await Promise.race([client.request<ThreadForkResponse>('thread/fork', {
      threadId,
      ephemeral: true,
      excludeTurns: true,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      developerInstructions: CODEX_SIDE_QUESTION_INSTRUCTIONS,
    }), finished]) as ThreadForkResponse;
    forkId = fork?.thread?.id ?? null;
    if (!forkId) throw new Error('Codex did not open a side thread');
    await Promise.race([client.request('turn/start', { threadId: forkId, input: [{ type: 'text', text: question }] }), finished]);
    await finished;
    const text = answer.trim();
    if (!text) throw new Error('Codex returned no answer to the side question');
    return text;
  } finally {
    signal.removeEventListener('abort', onAbort);
    unsubscribe();
    finished.catch(() => {});
    try { client.close('side question done'); } catch { /* already closed */ }
    terminate(child);
  }
}
