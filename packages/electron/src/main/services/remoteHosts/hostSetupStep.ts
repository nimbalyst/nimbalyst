/**
 * Runs one action of the remote setup script over its own ssh and reads what
 * it prints. No Electron import. Every wait has a bound here: ssh is stopped
 * through its live handle (`runSshCommand`), and success is only ever the
 * script's own `outcome=ok`. An action that changes something has `failed` only
 * when the script said so, or when it cannot have run: ssh did not start, ssh
 * itself says it got no session, or the remote shell found no `sh`. Any other
 * end is `uncertain`, whatever ssh's exit code, a script that was never heard
 * included. Stopping ssh does not end the work on the machine at that moment;
 * the machine itself answers `busy` until it really has ended.
 */

import { randomBytes } from 'node:crypto';
import {
  classifySshExit,
  noResponseFailure,
  runSshCommand,
  type SshCommandOptions,
} from '@nimbalyst/runtime/sync/hostSession/sshTransport';
import { HostRouteError, printableExcerpt, type HostRouteFailure } from '@nimbalyst/runtime/sync/hostSession/pipe';
import type { HostLook, HostSetupFailure, HostSetupStepName } from '../../../shared/remoteHostSetup';
import { HOST_SETUP_SCRIPT, type HostSetupRemoteAction } from './hostSetupScript';

/** From starting ssh until the script's first line. ssh's own ConnectTimeout is 10 s. */
export const SETUP_CONNECT_MS = 25_000;
/**
 * Per step, the longest it may print nothing, and the longest it may take.
 * Each is above the script's own bounds for that step (50 minutes for npm,
 * 60 s for a host to listen, 50 s for one to end), so the script's reason
 * normally comes first. Both start again with each step of an action.
 */
export const SETUP_STEP_BOUNDS_MS: Record<HostSetupStepName, { silent: number; total: number }> = {
  look: { silent: 45_000, total: 90_000 },
  install: { silent: 10 * 60_000, total: 60 * 60_000 },
  configure: { silent: 30_000, total: 60_000 },
  start: { silent: 150_000, total: 180_000 },
  stop: { silent: 100_000, total: 120_000 },
  uninstall: { silent: 5 * 60_000, total: 10 * 60_000 },
};
/** The step each action begins with. */
const FIRST_STEP: Record<HostSetupRemoteAction, HostSetupStepName> = { look: 'look', setup: 'install', update: 'install', start: 'start', uninstall: 'stop' };

const LINE_MAX_CHARS = 300;
const PARTIAL_MAX_CHARS = 16 * 1024;
const RAW_KEEP_CHARS = 8 * 1024;

export interface SetupActionRequest extends Pick<SshCommandOptions, 'alias' | 'policy' | 'sshPath' | 'env' | 'sshArgs' | 'killGraceMs' | 'nodePath' | 'startProcess' | 'setTimer' | 'clearTimer' | 'onSpawn' | 'onSshStarted'> {
  action: HostSetupRemoteAction;
  /** The route's own state directory; undefined uses the host's default. */
  stateDir?: string;
  /** A full path to `node` the person gave. */
  node?: string;
  /** npm's spec, for `setup` and `update`. */
  packageSpec?: string;
  /** Who asks for a `start`: `connect` is held to one per outage by the machine. */
  authority?: 'person' | 'connect';
  signal: AbortSignal;
  /** One printable line from the remote: npm's and the host's output, and the script's notes. */
  onLine(line: string): void;
  /** A step has begun: the one before it is over. */
  onStep?(step: HostSetupStepName): void;
  /** A step failed and the action goes on. */
  onStepFailed?(step: HostSetupStepName): void;
}

export type SetupActionResult =
  | { ok: true; facts: Record<string, string> }
  | { ok: false; facts: Record<string, string>; failure: HostSetupFailure };

export async function runSetupAction(request: SetupActionRequest): Promise<SetupActionResult> {
  const { alias, action } = request;
  const setTimer = request.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = request.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let step = FIRST_STEP[action];
  const run = randomBytes(8).toString('hex');
  const facts: Record<string, string> = {};
  const abort = new AbortController();
  let begun = false;
  let over = false;
  let stoppedBy = null as 'noResponse' | 'stepSilent' | 'stepTooLong' | 'cancelled' | null;
  let silentTimer: unknown = null;
  /** What came before the script spoke, for ssh's own diagnosis. */
  let rawOut = '';
  let rawErr = '';

  const stop = (why: NonNullable<typeof stoppedBy>) => { stoppedBy ??= why; abort.abort(); };
  const onCancel = () => stop('cancelled');
  if (request.signal.aborted) onCancel(); else request.signal.addEventListener('abort', onCancel, { once: true });
  const connectTimer = setTimer(() => { if (!begun) stop('noResponse'); }, SETUP_CONNECT_MS);
  let totalTimer = setTimer(() => stop('stepTooLong'), SETUP_CONNECT_MS + SETUP_STEP_BOUNDS_MS[step].total);
  const heard = () => {
    if (!begun) return;
    clearTimer(silentTimer);
    silentTimer = setTimer(() => stop('stepSilent'), SETUP_STEP_BOUNDS_MS[step].silent);
  };

  const show = (text: string) => {
    const line = printableExcerpt(text, LINE_MAX_CHARS);
    if (line) request.onLine(line);
  };
  const prefix = new RegExp(`nimbalyst-setup action=${action} run=${run} ([A-Za-z]+)=(.*)$`);
  const onOutLine = (text: string) => {
    const fact = prefix.exec(text.replace(/\r$/, ''));
    // Anything else on stdout is a login script's.
    if (!fact) return;
    const [, key, value] = fact;
    if (key === 'begin') { begun = true; clearTimer(connectTimer); }
    else if (key === 'note') show(value);
    else if (key === 'stage' && isStep(value)) {
      step = value;
      if (!over) {
        clearTimer(totalTimer);
        totalTimer = setTimer(() => stop('stepTooLong'), SETUP_STEP_BOUNDS_MS[step].total);
      }
      request.onStep?.(step);
    } else if (key === 'stageFailed' && isStep(value)) request.onStepFailed?.(value);
    else facts[key] = value;
  };
  const lines = (onLine: (line: string) => void) => {
    let partial = '';
    return {
      push(text: string) {
        const parts = (partial + text).split('\n');
        partial = parts.pop()!.slice(-PARTIAL_MAX_CHARS);
        for (const part of parts) onLine(part);
      },
      flush() { if (partial) onLine(partial); partial = ''; },
    };
  };
  const out = lines(onOutLine);
  const err = lines(show);

  const { action: _action, stateDir, node, packageSpec, authority, signal: _signal, onLine: _onLine, onStep: _onStep, onStepFailed: _onStepFailed, ...ssh } = request;
  const failed = (failure: Omit<HostSetupFailure, 'step'>): SetupActionResult => ({ ok: false, facts, failure: { ...failure, step } });
  /** How the action ended is not known. Looking changes nothing, so a look just failed. */
  const unsure = (failure: Omit<HostSetupFailure, 'step' | 'uncertain'>, known: string): SetupActionResult => failed(action === 'look' ? failure : { ...failure, message: `${failure.message} ${known}`, uncertain: true });
  /** Nimbalyst, or the connection, ended before the script did. */
  const cutOff = (code: string, message: string, more: { detail?: string } = {}) => unsure({ code, message, ...more }, `Nimbalyst stopped waiting; this may still be running on ${alias}. Another action there answers busy until it ends.`);
  const notKnown = `Nimbalyst does not know what was done on ${alias}. If something is still running there, another action answers busy until it ends.`;
  const words = ['sh', '-s', '--', action, run, stateDir ?? '', node ?? '', packageSpec ?? '', authority ?? 'person'];
  let end: Awaited<ReturnType<typeof runSshCommand>>;
  /** The process that runs ssh was started, and ssh itself. */
  let spawned = false;
  let sshStarted = false;
  try {
    end = await runSshCommand({
      ...ssh,
      words,
      input: HOST_SETUP_SCRIPT,
      signal: abort.signal,
      onSpawn: (info) => { spawned = true; request.onSpawn?.(info); },
      onSshStarted: (info) => { sshStarted = true; request.onSshStarted?.(info); },
      onStdout: (text) => { if (!begun) rawOut = (rawOut + text).slice(-RAW_KEEP_CHARS); out.push(text); heard(); },
      onStderr: (text) => { rawErr = (rawErr + text).slice(-RAW_KEEP_CHARS); err.push(text); heard(); },
    });
  } catch (error) {
    if (error instanceof HostRouteError) return failed(fromRoute(error.failure));
    throw error;
  } finally {
    over = true;
    clearTimer(connectTimer);
    clearTimer(totalTimer);
    clearTimer(silentTimer);
    request.signal.removeEventListener('abort', onCancel);
  }
  out.flush();
  err.flush();

  if (end.ended === 'notStarted') return sshStarted || begun ? unsure(fromRoute(end.failure), notKnown) : failed(fromRoute(end.failure));
  if (end.ended === 'stopped') {
    switch (stoppedBy) {
      case 'noResponse': return unsure(action === 'look' && rawErr.trim() ? fromRoute(diagnose(null, null)) : { ...fromRoute(noResponseFailure(alias, SETUP_CONNECT_MS)), message: `The setup script on ${alias} did not answer within ${duration(SETUP_CONNECT_MS)}.`, ...detail(rawErr) }, notKnown);
      case 'stepSilent': return cutOff('stepSilent', `${alias} printed nothing for ${duration(SETUP_STEP_BOUNDS_MS[step].silent)}.`);
      case 'stepTooLong': return cutOff('stepTooLong', `This step had not finished on ${alias} after ${duration(SETUP_STEP_BOUNDS_MS[step].total)}.`);
      default: return spawned ? cutOff('cancelled', 'This was ended before it finished.') : failed({ code: 'cancelled', message: 'This was ended before it began.' });
    }
  }
  if (!begun) {
    const failure = diagnose(end.exitCode, end.signal);
    return neverRan(failure.code, end.exitCode, rawOut, rawErr) ? failed(fromRoute(failure)) : unsure(fromRoute(failure), notKnown);
  }
  if (facts.outcome === 'ok') return { ok: true, facts };
  if (facts.outcome === 'failed') {
    if (isStep(facts.failedStage)) step = facts.failedStage;
    return failed(fromScript(alias, facts, node));
  }
  if (end.exitCode === 255 || end.signal) return cutOff('connectionLost', `The connection to ${alias} ended before this finished.`, detail(rawErr));
  return unsure({ code: 'stepFailed', message: `The setup script on ${alias} ended without a result (code ${end.exitCode}).`, ...detail(rawErr) }, notKnown);

  function diagnose(exitCode: number | null, exitSignal: string | null): HostRouteFailure {
    const failure = classifySshExit({ alias, remoteCommand: 'sh', exitCode, signal: exitSignal, stderr: rawErr, stdout: rawOut, sawBridge: false, established: false, local: false });
    // Its text is about the bridge command, and what could not run here is the machine's own sh.
    if (failure.code !== 'commandNotFound') return failure;
    return { ...failure, message: `${alias} could not run sh for the setup script.`, action: 'Setup needs a machine with a POSIX shell: Linux or macOS.' };
  }
}

/**
 * Whether an ssh that ended without a word from the script proves that the
 * script did not run. ssh's own failures end in 255 with nothing on stdout. A
 * reset or timeout can also come after the session began, so of those only the
 * ones ssh words as connecting count.
 */
function neverRan(code: string, exitCode: number | null, stdout: string, stderr: string): boolean {
  if (exitCode === 127 || exitCode === 126) return code === 'commandNotFound';
  if (exitCode !== 255 || stdout) return false;
  if (code === 'cannotConnect') return /connect to host .* port \d+|kex_exchange_identification|banner exchange/i.test(stderr);
  return ['hostKeyChanged', 'hostKeyUnknown', 'authRefused', 'unknownHost', 'sshConfig'].includes(code);
}

function isStep(value: string | undefined): value is HostSetupStepName {
  return value !== undefined && Object.keys(SETUP_STEP_BOUNDS_MS).includes(value);
}

function detail(text: string): { detail?: string } {
  const excerpt = printableExcerpt(text, 600, 'end');
  return excerpt ? { detail: excerpt } : {};
}

function fromRoute(failure: HostRouteFailure): Omit<HostSetupFailure, 'step'> {
  return { code: failure.code, message: failure.message, action: failure.action, ...(failure.detail ? { detail: failure.detail } : {}) };
}

function duration(ms: number): string {
  return ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`;
}

const NODE_NEEDED = 'The host needs Node 22.14 or newer (on Node 23, 23.6 or newer).';
const NODE_HINT = 'In a normal terminal on that machine, "command -v node" prints the full path to node.';

/** The failures of looking for Node, in the words a card shows. */
export function nodeFailure(code: 'noNode' | 'nodeNotUsable' | 'nodeTooOld' | 'noNpm', alias: string, found: { path?: string; version?: string } = {}): Omit<HostSetupFailure, 'step'> {
  switch (code) {
    case 'noNode': return { code, message: `There is no Node on the PATH ssh commands get on ${alias}.`, action: `${NODE_NEEDED} If it is installed there, give the full path to it. ${NODE_HINT}` };
    case 'nodeNotUsable': return { code, message: `${found.path ?? 'The path given'} did not run as Node on ${alias}.`, action: NODE_HINT };
    case 'nodeTooOld': return { code, message: `${alias} has Node ${found.version ?? '(unknown version)'}${found.path ? ` at ${found.path}` : ''}, which is too old. ${NODE_NEEDED}`, action: `Install a newer Node on ${alias}, or give the full path to one.` };
    case 'noNpm': return { code, message: `There is no npm on ${alias} next to ${found.path ?? 'node'} or on the PATH ssh commands get.`, action: `Install npm on ${alias}.` };
  }
}

function fromScript(alias: string, facts: Record<string, string>, node: string | undefined): Omit<HostSetupFailure, 'step'> {
  const code = facts.reason ?? 'stepFailed';
  if (code === 'nodeNotUsable') return nodeFailure(code, alias, { path: node });
  if (code === 'noNode') return nodeFailure(code, alias);
  if (code === 'noNpm') return nodeFailure(code, alias);
  // Remote text like any other.
  return { code: printableExcerpt(code, 40), message: printableExcerpt(facts.message ?? '', 600) || `This step failed on ${alias}.` };
}

/** The agents npm installed nothing for on that machine, by the names a card shows. */
export function missingAgentsFrom(facts: Record<string, string>): string[] {
  return printableExcerpt(facts.missingAgents ?? '', 100).split(', ').filter(Boolean);
}

const whole = (value: string | undefined): number | null => (value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : null);

/** All that the machine said; `problem` is for the caller, who knows which `node` was asked for. */
export function lookFrom(facts: Record<string, string>): Omit<HostLook, 'problem'> {
  const text = (key: string) => (facts[key] ? printableExcerpt(facts[key], 1_024) : null);
  // Goes into a command a person runs, so it is the whole path as the machine gave it, or none.
  const program = (key: string) => (facts[key]?.startsWith('/') && text(key) === facts[key] ? facts[key] : null);
  const nodePath = text('node');
  const npmPath = text('npm');
  const oneOf = <T extends string>(key: string, values: readonly T[]): T | null => values.find((value) => value === facts[key]) ?? null;
  return {
    user: text('user'),
    uid: whole(facts.uid),
    os: text('os'),
    arch: text('arch'),
    home: text('home'),
    stateDir: text('stateDirReal') ?? text('stateDir'),
    diskFreeKb: whole(facts.diskFreeKb),
    node: nodePath ? { path: nodePath, version: text('nodeVersion') ?? '', nodeApi: whole(facts.nodeApi), from: oneOf('nodeFrom', ['given', 'install', 'path']) ?? 'path', supported: facts.nodeSupported === 'yes' } : null,
    npm: npmPath ? { path: npmPath, version: text('npmVersion') } : null,
    installedVersion: text('installedVersion'),
    missingAgents: missingAgentsFrom(facts),
    programs: { claude: program('claudeProgram'), codex: program('codexProgram') },
    config: facts.config === 'present',
    host: oneOf('host', ['serving', 'notServing']) ?? 'unknown',
    hostFrom: oneOf('hostFrom', ['setup', 'other']),
    working: facts.working === 'yes',
  };
}
