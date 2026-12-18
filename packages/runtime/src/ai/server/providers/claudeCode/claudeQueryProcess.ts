import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Options } from '@anthropic-ai/claude-agent-sdk';

/** An SDK stream can finish or fail before its OS process exits. */
export function trackClaudeQueryProcess(stderr?: (text: string) => void, signal?: AbortSignal) {
  let retired = false;
  let child: ChildProcessWithoutNullStreams | undefined;
  let acknowledgeExit!: () => void;
  const exited = new Promise<void>(resolve => { acknowledgeExit = resolve; });
  const spawnProcess: NonNullable<Options['spawnClaudeCodeProcess']> = ({ command, args, cwd, env, signal: spawnSignal }) => {
    signal?.throwIfAborted();
    if (retired) throw new Error('Claude Code query retired before spawn');
    child = spawn(command, args, { cwd, env, signal: spawnSignal, windowsHide: true, stdio: 'pipe' });
    if (stderr) child.stderr.on('data', chunk => stderr(String(chunk)));
    else child.stderr.resume();
    child.once('exit', acknowledgeExit);
    child.once('error', () => { if (!child?.pid) acknowledgeExit(); });
    return child;
  };

  async function finish(graceMs: number): Promise<void> {
    retired = true;
    const running = child;
    if (!running || running.exitCode !== null || running.signalCode !== null) {
      acknowledgeExit();
      return;
    }
    const force = setTimeout(() => {
      if (running.exitCode === null && running.signalCode === null) running.kill('SIGKILL');
    }, graceMs);
    force.unref?.();
    try { await exited; }
    finally { clearTimeout(force); }
  }

  return { spawnProcess, exited, finish };
}
