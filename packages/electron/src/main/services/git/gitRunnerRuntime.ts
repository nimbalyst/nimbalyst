/**
 * The git runner's work loop, inside the utility process: run each requested
 * git command with `execFile` and post the result or the serialized error back.
 *
 * Calls run concurrently, as they did in main. Nothing is logged here: the
 * callers handle expected git failures (non-zero exits) themselves, and they
 * repeat on every call in a non-git or unborn workspace.
 *
 * Kept apart from the entry file so tests can run it behind a fake port.
 */
import { execFile, spawnSync } from 'child_process';
import { readdirSync } from 'fs';
import type { ChildConnection } from '../../utilityProcess/childConnection';
import {
  GIT_RUNNER_PROTOCOL_VERSION,
  gitExecOptions,
  serializeGitError,
  type GitRunReply,
  type GitRunRequest,
  type SerializedGitError,
} from './gitRunnerProtocol';

/** This process's open fd count, as `getOpenFdCount` in gitUtils counts main's. */
function openFdCount(): number | null {
  if (process.platform === 'win32') return null;
  try {
    return readdirSync('/dev/fd').length - 1;
  } catch {
    return null;
  }
}

/** An EBADF is diagnosed by the fd count of the process that spawned, which is this one. */
function withFdCount(error: SerializedGitError): SerializedGitError {
  return error.message.includes('EBADF') ? { ...error, openFdCount: openFdCount() } : error;
}

const SETPRIV = '/usr/bin/setpriv';
const DEATH_SIGNAL = ['--pdeathsig', 'KILL', '--'];

/**
 * Probe once inside the utility process. A regular execFile timeout disappears
 * with its parent. setpriv installs the kernel death signal and execs git in
 * place, so the timeout and parent death both target the same direct child.
 * Older util-linux builds may lack the flag. Disable this runner in that case.
 */
export function startLinuxGitRunner(connection: ChildConnection): void {
  const probe = spawnSync(SETPRIV, [...DEATH_SIGNAL, '/usr/bin/true'], {
    stdio: 'ignore', timeout: 2000, killSignal: 'SIGKILL',
  });
  if (probe.status !== 0) {
    connection.ready(GIT_RUNNER_PROTOCOL_VERSION);
    connection.postMessage({ type: 'unavailable' } satisfies GitRunReply);
    return;
  }
  startGitRunner(connection, true);
}

/** Keep the command visible to callers identical to execFile('git', args). */
function unwrapCommand(error: SerializedGitError, args: string[]): SerializedGitError {
  const prefix = [SETPRIV, ...DEATH_SIGNAL, ''].join(' ');
  error.message = error.message.replace(prefix, '');
  error.stack = error.stack?.replace(prefix, '');
  if (typeof error.props.cmd === 'string') error.props.cmd = ['git', ...args].join(' ');
  return error;
}

export function startGitRunner(connection: ChildConnection, guarded = false): void {
  const reply = (message: GitRunReply) => connection.postMessage(message);
  connection.onMessage((raw) => {
    const message = raw as Partial<GitRunRequest> | null;
    if (message?.type !== 'run' || typeof message.id !== 'number' || !Array.isArray(message.args)) return;
    const { id, args } = message;
    try {
      const command = guarded ? SETPRIV : 'git';
      const argv = guarded ? [...DEATH_SIGNAL, 'git', ...args] : args;
      const options = gitExecOptions(message.options ?? {});
      execFile(command, argv, { windowsHide: true, encoding: 'utf8', ...options }, (error, stdout, stderr) => {
        if (!error) {
          reply({ type: 'result', id, stdout, stderr });
          return;
        }
        // A failed exec (including missing git or cwd) needs Node's original
        // spawn error. Let main retry directly with the caller's environment.
        if (guarded && (error.code === 126 || error.code === 127 || error.code === 'ENOENT' || error.code === 'EACCES')) {
          reply({ type: 'retry', id });
          return;
        }
        const failure = withFdCount(serializeGitError(error, stdout, stderr));
        reply({ type: 'failure', id, error: guarded ? unwrapCommand(failure, args) : failure });
      });
    } catch (error) {
      // execFile throws synchronously on invalid arguments, as it would in main.
      reply({ type: 'failure', id, error: withFdCount(serializeGitError(error, undefined, undefined)) });
    }
  });
  connection.ready(GIT_RUNNER_PROTOCOL_VERSION);
}
