/**
 * The desktop end of an SSH route: start the system `ssh` for an alias, run
 * the host's bridge command on the far side, and hand `createHostClient` the
 * pipe that comes out. Node only (child processes); no Electron, so it runs
 * under vitest and in the Electron main process alike.
 *
 *   <supervisor> -> ssh <pinned options> -- <alias> '<nimbalyst-node>' 'bridge' '--nonce' '<hex>' ['--state-dir' '<dir>']
 *
 * What this module promises:
 *
 * - Never a shell on this machine: everything is spawned with an argument
 *   vector. The remote command is one string the remote shell parses, so
 *   every word in it is single-quoted here, and anything that cannot be
 *   quoted safely (a control character) or that ssh would read as an option
 *   (an alias starting with `-`) is refused before anything starts.
 * - Never a prompt: `BatchMode=yes`, no terminal, no askpass, and no
 *   controlling terminal to open. A host that wants a password, a passphrase
 *   or a host-key confirmation fails at once, and the diagnostic says what to
 *   do in a terminal.
 * - The person's ssh config cannot change what kind of process this is:
 *   backgrounding, connection sharing, stdin from /dev/null, another session
 *   type, a remote command of its own and quiet logging are all pinned on the
 *   command line, which wins over the config.
 * - Pinned off whatever the config says: agent forwarding, X11 forwarding,
 *   local, remote and dynamic port forwards, tunnel devices, LocalCommand,
 *   the escape character and a terminal.
 * - Still the person's own ssh configuration, honored as written, because it
 *   is how they reach and trust their hosts: the host name, port, user, keys
 *   and authentication methods, the agent ssh uses (`IdentityAgent`), host
 *   key checking and known-hosts files, and anything the config runs or loads
 *   on this machine (`ProxyCommand`, `ProxyJump`, `Match exec`,
 *   `KnownHostsCommand`, PKCS#11 and security-key providers). That includes
 *   Kerberos: with `GSSAPIAuthentication` and `GSSAPIDelegateCredentials` set
 *   for a host, ssh delegates the person's Kerberos credentials to it
 *   (`KRB5CCNAME` is in the allowlist for this). Nothing here weakens host
 *   key checking.
 * - ssh gets only an allowlisted environment (`SSH_ENV_ALLOWLIST`). A
 *   `SendEnv` in the config cannot be cleared from the command line (it only
 *   accumulates), so what it could send is limited to those names; `SetEnv`
 *   from the config is overridden with one constant.
 * - ssh runs under a supervisor (`supervisedProcess.ts`, shared with the
 *   host's Codex sign-in check): a few lines of Node started from this
 *   process's own binary that lead their own process group, with ssh and
 *   anything it starts (a ProxyCommand) inside it, and a lifeline pipe from
 *   this process. When the lifeline closes, for whatever reason this process
 *   went (close, crash, SIGKILL), the supervisor sends its group SIGTERM and
 *   then SIGKILL. That module's header says who may signal what, and which
 *   cases are left running by decision.
 * - From this side: a failed attempt stops the group at once; a closed pipe
 *   ends stdin, then stops the group after the close grace; and if the
 *   supervisor itself does not end, its group is SIGKILLed while it is still
 *   this process's to signal. Once the supervisor has exited, nothing here
 *   sends any signal, and the timers are cancelled.
 * - A connect attempt is bounded on its own, under the client's 30 s: until
 *   ssh prints anything (`connectTimeoutMs`), then the preamble's 10 s.
 * - Each way it can fail has its own `HostRouteFailure`; a dead ssh after the
 *   connection worked is a closed pipe carrying `connectionDropped`.
 * - `runSshCommand` runs one other command (the desktop's host setup) under the
 *   same options, environment, supervisor and ownership rules.
 */

import { randomBytes } from 'node:crypto';
import {
  startSupervisedProcess,
  type SupervisedProcess,
  type SupervisedProcessDeps,
} from '../../ai/server/protocols/supervisedProcess';
import { HOST_PREAMBLE_TIMEOUT_MS } from '@nimbalyst/collab-protocol';
import {
  HOST_BRIDGE_VERSION,
  HostRouteError,
  openClientLinePipe,
  parseBridgeLine,
  printableExcerpt,
  type ByteDuplex,
  type HostPipe,
  type HostRouteFailure,
} from './pipe';

export interface SshRoute {
  /** A Host from the person's ssh config, or `[user@]hostname`. Passed to ssh after `--`. */
  alias: string;
  /** The host binary on the remote machine, as words. Default `['nimbalyst-node']`. A leading `~/` is the remote home. */
  remoteCommand?: string[];
  /** The host's state directory on the remote machine; omitted uses the bridge's default. */
  remoteStateDir?: string;
}

/** What starting one ssh needs. `nonce` is in `args` too; tests read it here. */
export interface SshStart {
  sshPath: string;
  args: string[];
  env: Record<string, string>;
  nonce: string;
  killGraceMs: number;
}

/**
 * One supervised ssh, as this module drives it. Production is
 * `startSupervisedSsh`; tests give a scripted one. Its events and ownership
 * rules are `SupervisedProcess`'s: `target` (ssh's pid, diagnostics only),
 * `exit`, `error` (`source: 'target'` when ssh could not start,
 * `'supervisor'` when the supervisor could not), `close`.
 */
export type SshProcess = SupervisedProcess;

/**
 * Three choices about the route, as one object. The defaults are what this
 * module did before the object existed.
 *
 * - `permanentFailures`: what a failure the person must act on does (a
 *   refused login, a changed or unknown host key, a missing command, ssh not
 *   installed, a config error, a host directory that is not theirs).
 *   `stopUntilRetry` stops at once and waits for Retry; `retryAll` keeps
 *   trying on the reconnect schedule, still showing why; `{ retries: n }`
 *   tries n more times, then stops until Retry, which gives n more. A route
 *   Nimbalyst refuses before starting ssh (`invalidRoute`) and a version
 *   mismatch (`incompatible`) always stop: retrying the same input cannot
 *   change them.
 * - `shareConnection`: `never` pins `ControlPath=none`; `useExisting` leaves
 *   `ControlPath` to the config, so ssh uses a master connection that is
 *   already running, while `ControlMaster=no` still keeps it from creating
 *   one (so no process this route starts outlives it).
 * - `kerberosDelegation`: `followConfig` leaves `GSSAPIDelegateCredentials`
 *   to the config; `never` adds `GSSAPIDelegateCredentials=no`.
 */
export interface SshPolicy {
  permanentFailures: 'stopUntilRetry' | 'retryAll' | { retries: number };
  shareConnection: 'never' | 'useExisting';
  kerberosDelegation: 'followConfig' | 'never';
}

export const DEFAULT_SSH_POLICY: SshPolicy = Object.freeze({
  permanentFailures: 'stopUntilRetry',
  shareConnection: 'never',
  kerberosDelegation: 'followConfig',
}) as SshPolicy;

export interface SshConnectOptions extends SshRoute {
  /** Defaults to `DEFAULT_SSH_POLICY`, field by field. */
  policy?: Partial<SshPolicy>;
  /** Default `ssh`, found on the allowlisted PATH. */
  sshPath?: string;
  /**
   * Where ssh's environment comes from, default this process's. Only the
   * names in `SSH_ENV_ALLOWLIST` are passed on.
   */
  env?: Record<string, string | undefined>;
  /** Extra ssh arguments placed before the pinned options, such as `['-F', file]`. Tests only. */
  sshArgs?: string[];
  /** From spawn until ssh prints anything. Default 15 s; ssh's own ConnectTimeout is 5 s less. */
  connectTimeoutMs?: number;
  /** From the first byte until the marker. Default 10 s. */
  preambleTimeoutMs?: number;
  /** After stdin ends, how long ssh has to exit before its group is stopped. Default 2 s. */
  closeGraceMs?: number;
  /** After SIGTERM to the group, how long before SIGKILL. Default 1 s. */
  killGraceMs?: number;
  /** Bridge versions this client speaks. Default exactly `HOST_BRIDGE_VERSION`. */
  supportedBridge?: { min: number; max: number };
  /** The binary that runs the supervisor. Default this process's own (Electron runs it as Node). */
  nodePath?: string;
  /** Tests: start a scripted process instead of the supervisor and ssh. */
  startProcess?: (start: SshStart) => SshProcess;
  newNonce?: () => string;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Observation only: called right after the supervisor starts. A throw is ignored. */
  onSpawn?: (info: { pid: number | undefined }) => void;
  /** Observation only: ssh's own pid, once the supervisor reports it. A throw is ignored. */
  onSshStarted?: (info: { pid: number }) => void;
}

export const SSH_CONNECT_TIMEOUT_MS = 15_000;
export const SSH_CLOSE_GRACE_MS = 2_000;
export const SSH_KILL_GRACE_MS = 1_000;
/** How long past the kill grace this side waits for the supervisor before killing it too. */
export const SSH_SUPERVISOR_SLACK_MS = 1_000;
/** How much of ssh's error output is kept for diagnosis. */
const STDERR_KEEP_BYTES = 16 * 1024;
const DETAIL_MAX_CHARS = 600;

/**
 * Everything ssh is given from this process's environment: what it needs to
 * find the home directory and its config, the agent, Kerberos credentials,
 * and the PATH and shell a ProxyCommand runs with. Nothing else, so a
 * `SendEnv` rule in the person's config can send at most these (the agent
 * socket's path, not the agent; locations, not secrets).
 */
export const SSH_ENV_ALLOWLIST = ['HOME', 'PATH', 'SHELL', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR', 'XDG_RUNTIME_DIR', 'KRB5CCNAME'] as const;

export function sshChildEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of SSH_ENV_ALLOWLIST) {
    const value = source[name];
    if (typeof value === 'string') env[name] = value;
  }
  env.SSH_ASKPASS_REQUIRE = 'never';
  return env;
}

// ---------------------------------------------------------------------------
// Arguments and quoting
// ---------------------------------------------------------------------------

/**
 * One word for a POSIX remote shell (sh, bash, zsh, dash; fish parses the same
 * form). Single quotes make every byte literal; a single quote inside is
 * closed, escaped and reopened. A leading `~/` stays outside the quotes so the
 * remote shell expands it to the remote home. Control characters are refused:
 * a newline would end the command in some shells whatever the quoting.
 */
export function quoteRemoteWord(word: string): string {
  if (/[\u0000-\u001f\u007f]/.test(word)) {
    throw new HostRouteError(invalidRoute('A remote command or path contains a control character, which cannot be passed to the remote shell safely.'));
  }
  if (word === '~') return '~';
  if (word.startsWith('~/')) return `~/${quoteRemoteWord(word.slice(2))}`;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * An alias ssh will read as a destination and nothing else: no leading `-`
 * (an option), no whitespace, quotes, shell or glob characters. `user@host`,
 * `host.example.com`, `[::1]` and `ssh://user@host:2222` pass.
 */
export function validateSshAlias(alias: string): void {
  if (alias.length === 0 || alias.length > 255) throw new HostRouteError(invalidRoute('The SSH host name is empty or longer than 255 characters.'));
  if (alias.startsWith('-')) throw new HostRouteError(invalidRoute(`"${printableExcerpt(alias, 80)}" starts with "-", which ssh would read as an option.`));
  if (!/^[A-Za-z0-9._@:%+\[\]\/=-]+$/.test(alias)) {
    throw new HostRouteError(invalidRoute(`"${printableExcerpt(alias, 80)}" contains characters an SSH host name cannot have. Use a Host name from ~/.ssh/config or user@hostname.`));
  }
}

/** The remote command line: what the remote shell runs. */
export function buildRemoteCommand(route: SshRoute, nonce?: string): string {
  const command = route.remoteCommand && route.remoteCommand.length > 0 ? route.remoteCommand : ['nimbalyst-node'];
  const words = [
    ...command,
    'bridge',
    ...(nonce ? ['--nonce', nonce] : []),
    ...(route.remoteStateDir !== undefined ? ['--state-dir', route.remoteStateDir] : []),
  ];
  return words.map(quoteRemoteWord).join(' ');
}

/**
 * The ssh argument vector. Validates the alias and quotes the remote words.
 * Options given with `-o` win over the person's config ("the first obtained
 * value is used"), except the cumulative ones (`SendEnv`), which the
 * environment allowlist bounds instead.
 */
export function buildSshArgs(route: SshRoute, options: { connectTimeoutSeconds: number; extra?: string[]; nonce?: string; policy?: Partial<Pick<SshPolicy, 'shareConnection' | 'kerberosDelegation'>> }): string[] {
  validateSshAlias(route.alias);
  return pinnedSshArgs(route.alias, buildRemoteCommand(route, options.nonce), options);
}

/** `buildSshArgs` for one command of ours instead of the bridge: the same options, every word quoted the same way. */
export function buildSshCommandArgs(alias: string, words: string[], options: Pick<Parameters<typeof buildSshArgs>[1], 'connectTimeoutSeconds' | 'extra' | 'policy'>): string[] {
  validateSshAlias(alias);
  return pinnedSshArgs(alias, words.map(quoteRemoteWord).join(' '), options);
}

function pinnedSshArgs(alias: string, remote: string, options: Parameters<typeof buildSshArgs>[1]): string[] {
  const share = options.policy?.shareConnection ?? DEFAULT_SSH_POLICY.shareConnection;
  const delegation = options.policy?.kerberosDelegation ?? DEFAULT_SSH_POLICY.kerberosDelegation;
  return [
    ...(options.extra ?? []),
    // Fail instead of asking for anything: password, passphrase, host key.
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${options.connectTimeoutSeconds}`,
    // A dead connection (a laptop that slept) shows as a closed pipe within
    // about 45 s instead of hanging until TCP gives up.
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    // One process, the one the supervisor started, carries the connection:
    // no backgrounding after login and never a master of its own, so no
    // process it starts holds the connection or outlives the group. With
    // `useExisting`, the config's ControlPath stays and an already-running
    // master (someone else's process) may carry it.
    '-o', 'ForkAfterAuthentication=no',
    '-o', 'ControlMaster=no',
    ...(share === 'never' ? ['-o', 'ControlPath=none'] : []),
    '-o', 'ControlPersist=no',
    ...(delegation === 'never' ? ['-o', 'GSSAPIDelegateCredentials=no'] : []),
    // A byte pipe over stdin and stdout, running this command and no other.
    '-o', 'StdinNull=no',
    '-o', 'SessionType=default',
    '-o', 'RemoteCommand=none',
    '-T', '-e', 'none',
    // The default level: errors stay visible even if the config asks for quiet.
    '-o', 'LogLevel=INFO',
    // No agent, X11, port or tunnel forwarding, and no LocalCommand. What the
    // config runs on this machine to connect (ProxyCommand, ProxyJump, Match
    // exec) and configured GSSAPI delegation are left to it; see the header.
    '-a', '-x',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'Tunnel=no',
    '-o', 'PermitLocalCommand=no',
    // `SetEnv` keeps its first value, so this one constant replaces whatever
    // the config would set. (An empty value is refused by ssh.)
    '-o', 'SetEnv=NIMBALYST_BRIDGE=1',
    '--', alias,
    remote,
  ];
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function detailOf(text: string): string | undefined {
  return printableExcerpt(text, DETAIL_MAX_CHARS, 'end') || undefined;
}

// Every failure below says what happened and, where it helps, what to do outside Nimbalyst. None names a control
// in the app: a page that shows one adds that itself, when the control is there.

export function invalidRoute(message: string): HostRouteFailure {
  return { code: 'invalidRoute', message, action: 'Change the host name or path.', transient: false };
}

export interface SshExitFacts {
  alias: string;
  remoteCommand: string;
  exitCode: number | null;
  signal: string | null;
  stderr: string;
  /** What arrived on stdout before the marker. */
  stdout: string;
  /** Whether this attempt's own bridge line arrived: the remote command ran. */
  sawBridge: boolean;
  /** Whether the pipe had been handed to the client. */
  established: boolean;
  /** Whether this side ended it (close, abort, timeout). */
  local: boolean;
}

/** ssh printed nothing within the connect bound. */
export function noResponseFailure(alias: string, connectTimeoutMs: number): HostRouteFailure {
  return {
    code: 'noResponse',
    message: `ssh to ${alias} printed nothing for ${Math.round(connectTimeoutMs / 1000)} seconds.`,
    action: `Check that the machine is reachable. Run "ssh ${alias}" in a terminal to see what it waits for.`,
    transient: true,
  };
}

/** The attempt was stopped before ssh started (a newer attempt or a close took its place). */
export function connectCancelledFailure(): HostRouteFailure {
  return { code: 'routeFailed', message: 'The connect attempt was cancelled.', action: 'Nimbalyst keeps trying.', transient: true };
}

/** The attempt was stopped while ssh ran. */
export function connectGivenUpFailure(): HostRouteFailure {
  return { code: 'routeFailed', message: 'The connect attempt was given up.', action: 'Nimbalyst keeps trying.', transient: true };
}

/**
 * What a person sees when ssh ended. Pure: the facts in, one failure out. The
 * patterns are OpenSSH's own messages; the order matters (a changed host key
 * also prints "Host key verification failed").
 */
export function classifySshExit(facts: SshExitFacts): HostRouteFailure {
  const { alias } = facts;
  const err = facts.stderr;
  const detail = detailOf([facts.stderr, facts.stdout].filter(Boolean).join('\n'));
  const withDetail = (failure: HostRouteFailure): HostRouteFailure => (detail ? { ...failure, detail } : failure);
  const terminal = `Run "ssh ${alias}" in a terminal`;
  const command = facts.remoteCommand.split(' ')[0] ?? 'nimbalyst-node';

  if (facts.established) {
    // It worked, then ended: whatever ssh says now ("Broken pipe", "reset"),
    // this is a drop, and the reconnect handles it.
    const why = facts.signal ? `ssh was stopped (${facts.signal})` : facts.exitCode === 0 ? 'The host ended the connection' : `ssh exited with code ${facts.exitCode}`;
    return withDetail({
      code: 'connectionDropped',
      message: `${why}. The connection to ${alias} dropped.`,
      action: 'Nimbalyst reconnects and catches up by itself.',
      transient: true,
    });
  }
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(err)) {
    return withDetail({
      code: 'hostKeyChanged',
      message: `The SSH host key for ${alias} is not the one recorded for it. The machine may have been reinstalled, or something may be intercepting the connection.`,
      action: `Confirm the new key with whoever runs the machine. Then remove the old entry with "ssh-keygen -R <hostname>" and ${terminal.toLowerCase()} to accept the new key.`,
      transient: false,
    });
  }
  if (/Host key verification failed|No [A-Z0-9-]+ host key is known for|authenticity of host/i.test(err)) {
    return withDetail({
      code: 'hostKeyUnknown',
      message: `ssh has no recorded host key for ${alias}, and Nimbalyst does not accept one on your behalf.`,
      action: `${terminal} once, check the fingerprint and accept it.`,
      transient: false,
    });
  }
  if (/Permission denied \(|Too many authentication failures|Authentication failed/i.test(err)) {
    return withDetail({
      code: 'authRefused',
      message: `${alias} refused every key ssh could use without asking for a password or passphrase.`,
      action: `${terminal}. If it asks for a password or a key passphrase, set up key login and load the key into your SSH agent (ssh-add) so ssh connects without prompting.`,
      transient: false,
    });
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname|Temporary failure in name resolution/i.test(err)) {
    return withDetail({
      code: 'unknownHost',
      message: `ssh could not find a host named ${alias}.`,
      action: `Check that ${alias} is a Host in ~/.ssh/config or a name this computer can resolve, and that you are online.`,
      transient: true,
    });
  }
  if (/Bad configuration option|Bad owner or permissions on|garbage at end of line|Unsupported option|keyword .* extra arguments|Can't open user config file|command-line line \d+:/i.test(err)) {
    return withDetail({
      code: 'sshConfig',
      message: 'ssh could not read its configuration.',
      action: `${terminal} to see the error, then fix the file it names.`,
      transient: false,
    });
  }
  if (/connect to host .* port \d+|Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection reset|kex_exchange_identification|Connection closed by .* port|banner exchange|Host is down/i.test(err) && !facts.sawBridge) {
    return withDetail({
      code: 'cannotConnect',
      message: `Could not connect to ${alias}.`,
      action: 'Check that the machine is on and reachable from this network. Nimbalyst keeps trying.',
      transient: true,
    });
  }
  // A nimbalyst-node from before the bridge, or from before `--nonce`.
  if (/unknown argument: (bridge|--nonce)/.test(`${err}\n${facts.stdout}`)) {
    return withDetail({
      code: 'bridgeUnsupported',
      message: `The nimbalyst-node on ${alias} is too old to connect to.`,
      action: `Update nimbalyst-node on ${alias}.`,
      transient: false,
      incompatible: 'updateHost',
    });
  }
  if (!facts.sawBridge && (facts.exitCode === 127 || facts.exitCode === 126 || /command not found|: not found|Unknown command|No such file or directory/i.test(err))) {
    return withDetail({
      code: 'commandNotFound',
      message: facts.exitCode === 126
        ? `${alias} found ${command} but could not run it.`
        : `${alias} has no command ${command} on the PATH ssh commands get.`,
      action: `Install nimbalyst-node on ${alias}, or give its full path. ssh runs commands in a non-login shell, so a PATH set only in a login profile does not apply.`,
      transient: false,
    });
  }
  return withDetail({
    code: 'routeFailed',
    message: facts.signal
      ? `ssh to ${alias} was stopped (${facts.signal}) before the host answered.`
      : `ssh to ${alias} exited with code ${facts.exitCode} before the host answered.`,
    action: `${terminal} to see what it reports.`,
    transient: true,
  });
}

export function bridgeFailure(alias: string, code: string, remoteMessage: string): HostRouteFailure {
  // The bridge's message is remote text like any other.
  const detail = printableExcerpt(remoteMessage, DETAIL_MAX_CHARS, 'start');
  const withDetail = (failure: HostRouteFailure): HostRouteFailure => (detail ? { ...failure, detail } : failure);
  if (code === 'hostNotRunning') {
    return withDetail({
      code: 'hostNotRunning',
      message: `No Nimbalyst host is running on ${alias}.`,
      action: `Start it on ${alias} with "nimbalyst-node host --config <file>". Nimbalyst keeps trying.`,
      transient: true,
    });
  }
  if (code === 'hostNotOwned') {
    return withDetail({
      code: 'hostNotOwned',
      message: `The Nimbalyst host's files on ${alias} belong to another user or are not private.`,
      action: 'Connect as the user that runs the host, or fix the directory the message names.',
      transient: false,
    });
  }
  return withDetail({ code: 'routeFailed', message: `The bridge on ${alias} failed.`, action: `Run "ssh ${alias} nimbalyst-node bridge" in a terminal to see why.`, transient: true });
}

// ---------------------------------------------------------------------------
// The supervised process
// ---------------------------------------------------------------------------

/** The production process: the supervisor started from this process's binary, and ssh under it. */
export function startSupervisedSsh(start: SshStart, nodePath?: string, deps?: SupervisedProcessDeps): SshProcess {
  return startSupervisedProcess({ command: start.sshPath, args: start.args, env: start.env, killGraceMs: start.killGraceMs, ...(nodePath ? { nodePath } : {}) }, deps);
}

/** Every live process, so this process's exit can stop them; the exit hook exists only while there are any. */
const liveProcesses = new Set<SshProcess>();
let exitHook: (() => void) | null = null;

function track(proc: SshProcess): void {
  liveProcesses.add(proc);
  if (!exitHook) {
    exitHook = () => { for (const each of liveProcesses) { try { each.terminateSync(); } catch { /* already gone */ } } };
    process.on('exit', exitHook);
  }
}

function untrack(proc: SshProcess): void {
  liveProcesses.delete(proc);
  if (liveProcesses.size === 0 && exitHook) {
    process.off('exit', exitHook);
    exitHook = null;
  }
}

/** Processes this module started that have not closed. Tests read it. */
export function liveSshChildCount(): number {
  return liveProcesses.size;
}

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

/**
 * A connect function for `createHostClient`: each call is one attempt with one
 * supervised ssh. Rejects with a `HostRouteError` (or the framing's own
 * `HostFramingError`) carrying the diagnostic.
 */
export function createSshConnect(options: SshConnectOptions): (signal?: AbortSignal) => Promise<HostPipe> {
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const connectTimeoutMs = options.connectTimeoutMs ?? SSH_CONNECT_TIMEOUT_MS;
  const preambleTimeoutMs = options.preambleTimeoutMs ?? HOST_PREAMBLE_TIMEOUT_MS;
  const closeGraceMs = options.closeGraceMs ?? SSH_CLOSE_GRACE_MS;
  const killGraceMs = options.killGraceMs ?? SSH_KILL_GRACE_MS;
  const supported = options.supportedBridge ?? { min: HOST_BRIDGE_VERSION, max: HOST_BRIDGE_VERSION };
  const newNonce = options.newNonce ?? (() => randomBytes(16).toString('hex'));
  const startProcess = options.startProcess ?? ((start: SshStart) => startSupervisedSsh(start, options.nodePath));
  const observe = <T>(callback: ((info: T) => void) | undefined, info: T) => {
    // An observer that throws must not take the child out of this module's hands.
    try { callback?.(info); } catch { /* observation only */ }
  };

  const permanent = options.policy?.permanentFailures ?? DEFAULT_SSH_POLICY.permanentFailures;
  if (permanent === 'stopUntilRetry') return attemptOnce;
  // Failures the person must act on, in a row on this route. Reset by a
  // connection, and by the stop it leads to (so Retry gets the full count).
  let refusedInRow = 0;
  return (signal?: AbortSignal) => attemptOnce(signal).then(
    (pipe) => { refusedInRow = 0; return pipe; },
    (error: unknown) => {
      const failure = (error as { name?: string; failure?: HostRouteFailure }).failure;
      if ((error as { name?: string }).name !== 'HostRouteError' || !failure || failure.transient || failure.incompatible || failure.code === 'invalidRoute') throw error;
      refusedInRow += 1;
      if (permanent !== 'retryAll' && refusedInRow > Math.max(0, permanent.retries)) { refusedInRow = 0; throw error; }
      // Shown as it is, with the schedule continuing.
      throw new HostRouteError({ ...failure, transient: true });
    },
  );

  // One attempt with one supervised ssh. (Kept at its original indentation.)
  function attemptOnce(signal?: AbortSignal): Promise<HostPipe> {
  return new Promise<HostPipe>((resolve, reject) => {
    const nonce = newNonce();
    let args: string[];
    try {
      args = buildSshArgs(options, { connectTimeoutSeconds: Math.max(1, Math.floor((connectTimeoutMs - 5_000) / 1000)), extra: options.sshArgs, nonce, policy: options.policy });
    } catch (error) {
      reject(error);
      return;
    }
    if (signal?.aborted) { reject(new HostRouteError(connectCancelledFailure())); return; }
    const remoteCommand = args[args.length - 1]!;

    let proc: SshProcess;
    try {
      proc = startProcess({ sshPath: options.sshPath ?? 'ssh', args, env: sshChildEnv(options.env ?? process.env), nonce, killGraceMs });
    } catch (error) {
      reject(new HostRouteError(helperFailure(error)));
      return;
    }
    track(proc);

    /** `connecting` until the first byte; `preamble` until the marker; `open` after; `done` once everything closed. */
    let phase: 'connecting' | 'preamble' | 'open' | 'done' = 'connecting';
    let settled = false;
    let local = false;
    let sawBridge = false;
    let stderr = '';
    let stdoutPreamble = '';
    let connectTimer: unknown = null;
    let graceTimer: unknown = null;
    let hardKillTimer: unknown = null;
    /** The supervisor has exited: from here on nothing is signalled and no timer is armed. */
    let processExited = false;
    let onData: ((bytes: Uint8Array) => void) | null = null;
    let onEnd: ((failure?: HostRouteFailure) => void) | null = null;
    const early: Uint8Array[] = [];
    let exitFacts: { exitCode: number | null; signal: string | null } | null = null;
    let startError: HostRouteFailure | null = null;
    /** Whether the framing has been told the stream ended, and why. */
    let endReported = false;
    let endedWith: HostRouteFailure | undefined;
    const reportEnd = (failure: HostRouteFailure | undefined) => {
      if (endReported) return;
      endReported = true;
      endedWith = failure;
      onEnd?.(failure);
    };

    const settle = (outcome: { pipe: HostPipe } | { error: unknown }) => {
      if (settled) return;
      settled = true;
      clearTimer(connectTimer);
      connectTimer = null;
      signal?.removeEventListener('abort', onAbort);
      if ('pipe' in outcome) resolve(outcome.pipe);
      else reject(outcome.error);
    };

    /** Stop the group now, and kill everything if the supervisor has not ended in time. */
    const stopGroup = () => {
      if (phase === 'done' || processExited || hardKillTimer !== null) return;
      if (graceTimer !== null) { clearTimer(graceTimer); graceTimer = null; }
      try { proc.terminate(); } catch { /* gone */ }
      hardKillTimer = setTimer(() => {
        hardKillTimer = null;
        // `kill` itself signals only while the supervisor is still ours.
        if (phase !== 'done' && !processExited) { try { proc.kill(); } catch { /* gone */ } }
      }, killGraceMs + SSH_SUPERVISOR_SLACK_MS);
    };

    /** Stop: end stdin, then stop the group (after the close grace when graceful). */
    const stop = (graceful: boolean) => {
      local = true;
      if (phase === 'done') return;
      if (!graceful) {
        // Stop before stdin ends, so on Windows taskkill starts while ssh is still running.
        stopGroup();
        try { proc.stdin?.end(); } catch { /* closed */ }
        return;
      }
      try { proc.stdin?.end(); } catch { /* closed */ }
      if (graceTimer === null && hardKillTimer === null && !processExited) graceTimer = setTimer(() => { graceTimer = null; stopGroup(); }, closeGraceMs);
    };

    const onAbort = () => {
      if (settled) return;
      stop(false);
      settle({ error: new HostRouteError(connectGivenUpFailure()) });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const facts = (): SshExitFacts => ({
      alias: options.alias,
      remoteCommand,
      exitCode: exitFacts?.exitCode ?? null,
      signal: exitFacts?.signal ?? null,
      stderr,
      stdout: stdoutPreamble,
      sawBridge,
      established: phase === 'open',
      local,
    });

    const duplex: ByteDuplex = {
      write: (bytes) => {
        const stdin = proc.stdin;
        if (stdin && !stdin.destroyed && stdin.writable) stdin.write(bytes);
      },
      bufferedBytes: () => proc.stdin?.writableLength ?? 0,
      onData: (cb) => {
        onData = cb;
        const replay = early.splice(0);
        for (const bytes of replay) cb(bytes);
      },
      onEnd: (cb) => {
        onEnd = cb;
        if (endReported) cb(endedWith);
      },
      end: () => stop(true),
      destroy: () => stop(false),
    };

    proc.stdin?.on('error', () => { /* EPIPE after ssh died; its close reports it */ });
    proc.stdout?.on('error', () => {});
    proc.stderr?.on('error', () => {});
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > STDERR_KEEP_BYTES) stderr = stderr.slice(-STDERR_KEEP_BYTES);
    });
    proc.stdout?.on('data', (chunk: Buffer) => {
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (phase !== 'open' && stdoutPreamble.length < 2048) stdoutPreamble += chunk.toString('utf8').slice(0, 2048 - stdoutPreamble.length);
      if (phase === 'connecting') beginPreamble();
      if (onData) onData(bytes);
      else early.push(bytes);
    });

    proc.on('target', (pid: number) => observe(options.onSshStarted, { pid }));
    proc.on('error', (error: NodeJS.ErrnoException & { source?: string }) => {
      if (error.source === 'target') {
        // ssh itself could not start; the supervisor reports it and exits.
        startError = error.code === 'ENOENT' ? sshMissing(options.sshPath) : helperFailure(error);
        return;
      }
      if (!proc.pid) {
        // The supervisor never started: no close will come.
        startError = helperFailure(error);
        closed();
        return;
      }
      if (!settled) { stop(false); settle({ error: new HostRouteError(helperFailure(error)) }); return; }
      // After the pipe was handed over: the connection is over now, whether or
      // not the process has gone yet. It stays tracked until it closes.
      if (phase === 'open' && !local) {
        stop(false);
        reportEnd({ code: 'connectionDropped', message: `ssh to ${options.alias} failed: ${printableExcerpt(error.message, 200)}`, action: 'Nimbalyst reconnects and catches up by itself.', transient: true });
      }
    });
    proc.on('exit', (exitCode: number | null, exitSignal: string | null) => {
      exitFacts ??= { exitCode, signal: exitSignal };
      // The supervisor is gone: cancel what would have stopped it.
      processExited = true;
      clearTimer(graceTimer); graceTimer = null;
      clearTimer(hardKillTimer); hardKillTimer = null;
    });
    proc.on('close', () => closed());

    function closed(): void {
      if (phase === 'done') return;
      const before = phase;
      phase = 'done';
      clearTimer(graceTimer); graceTimer = null;
      clearTimer(hardKillTimer); hardKillTimer = null;
      untrack(proc);
      if (before === 'connecting') {
        // Nothing reached the framing: this is the whole diagnosis.
        settle({ error: new HostRouteError(startError ?? classifySshExit({ ...facts(), established: false })) });
        return;
      }
      // The framing (preamble or open pipe) hears of it with the reason.
      reportEnd(startError ?? (local ? undefined : classifySshExit({ ...facts(), established: before === 'open' })));
    }

    // Observation comes after the process is tracked and the abort listener
    // is on: an observer that closes the client stops this process through it.
    observe(options.onSpawn, { pid: proc.pid });
    if (settled) return;

    connectTimer = setTimer(() => {
      connectTimer = null;
      if (settled || phase !== 'connecting') return;
      const failure: HostRouteFailure = stderr.trim() ? classifySshExit(facts()) : noResponseFailure(options.alias, connectTimeoutMs);
      stop(false);
      settle({ error: new HostRouteError(failure) });
    }, connectTimeoutMs);

    function beginPreamble(): void {
      phase = 'preamble';
      clearTimer(connectTimer);
      connectTimer = null;
      openClientLinePipe(duplex, {
        routeName: `ssh ${options.alias}`,
        preambleTimeoutMs,
        setTimer,
        clearTimer,
        // A login script can print a marker too; only bytes after this
        // attempt's own bridge line are the host's.
        markerAllowed: () => sawBridge,
        inspectPreambleLine: (line) => {
          const bridge = parseBridgeLine(line);
          // A bridge-looking line without this attempt's nonce is banner text.
          if (!bridge || bridge.nonce !== nonce) return null;
          if (bridge.kind === 'error') return new HostRouteError(bridgeFailure(options.alias, bridge.code, bridge.message));
          if (sawBridge) return null;
          sawBridge = true;
          if (bridge.bridge < supported.min || bridge.bridge > supported.max) {
            const action = bridge.bridge < supported.min ? 'updateHost' : 'updateClient';
            return new HostRouteError({
              code: 'bridgeUnsupported',
              message: action === 'updateHost'
                ? `The nimbalyst-node on ${options.alias} uses an older bridge. Update it.`
                : `The nimbalyst-node on ${options.alias} uses a newer bridge. Update Nimbalyst.`,
              action: action === 'updateHost' ? `Update nimbalyst-node on ${options.alias}.` : 'Update Nimbalyst.',
              transient: false,
              incompatible: action,
            });
          }
          return null;
        },
      }).then(
        (pipe) => {
          if (settled) { pipe.close({ code: 'closed' }); return; }
          if (pipe.closed) {
            // The process closed between the marker and here: a pipe nobody
            // can hear close is no connection. The attempt fails with the reason.
            settle({ error: new HostRouteError(endedWith ?? classifySshExit({ ...facts(), established: false })) });
            return;
          }
          phase = 'open';
          stdoutPreamble = '';
          settle({ pipe });
        },
        (error: unknown) => {
          // The framing already ended the duplex (stop(true)); a failed attempt
          // does not wait out a grace period.
          stop(false);
          settle({ error: refineFramingError(error) });
        },
      );
    }

    function refineFramingError(error: unknown): unknown {
      const failure = (error as { name?: string; failure?: { code?: string } }).failure;
      if ((error as { name?: string }).name !== 'HostFramingError' || failure?.code !== 'noMarker') return error;
      if (phase === 'done' && !local) return new HostRouteError(classifySshExit({ ...facts(), established: false }));
      return error;
    }
  });
  }
}

// ---------------------------------------------------------------------------
// One command
// ---------------------------------------------------------------------------

export interface SshCommandOptions extends Pick<SshConnectOptions, 'alias' | 'policy' | 'sshPath' | 'env' | 'sshArgs' | 'killGraceMs' | 'nodePath' | 'startProcess' | 'setTimer' | 'clearTimer' | 'onSpawn' | 'onSshStarted'> {
  /** The remote command, as words; each is quoted like the bridge's. */
  words: string[];
  /**
   * Written to the command's stdin, which then stays open until the command
   * ends, so the far side can tell that this side went away.
   */
  input: string;
  /** ssh's own ConnectTimeout. Default 10 s, as for the bridge. */
  connectTimeoutSeconds?: number;
  onStdout(text: string): void;
  onStderr(text: string): void;
  /** Ends the command: ssh's group is stopped, then killed after the grace. The only bound here; the caller owns the clock. */
  signal: AbortSignal;
}

/** `stopped`: the caller's signal ended it. ssh is being stopped and stays tracked until it has closed. */
export type SshCommandEnd =
  | { ended: 'exit'; exitCode: number | null; signal: string | null }
  | { ended: 'notStarted'; failure: HostRouteFailure }
  | { ended: 'stopped' };

/** Runs one remote command over a supervised ssh of its own, with the bridge's options and environment. Rejects only for an alias or word ssh must not be given. */
export function runSshCommand(options: SshCommandOptions): Promise<SshCommandEnd> {
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const killGraceMs = options.killGraceMs ?? SSH_KILL_GRACE_MS;
  const startProcess = options.startProcess ?? ((start: SshStart) => startSupervisedSsh(start, options.nodePath));
  return new Promise<SshCommandEnd>((resolve, reject) => {
    let args: string[];
    try {
      args = buildSshCommandArgs(options.alias, options.words, { connectTimeoutSeconds: options.connectTimeoutSeconds ?? (SSH_CONNECT_TIMEOUT_MS - 5_000) / 1000, extra: options.sshArgs, policy: options.policy });
    } catch (error) {
      reject(error);
      return;
    }
    if (options.signal.aborted) { resolve({ ended: 'stopped' }); return; }
    let proc: SshProcess;
    try {
      proc = startProcess({ sshPath: options.sshPath ?? 'ssh', args, env: sshChildEnv(options.env ?? process.env), nonce: '', killGraceMs });
    } catch (error) {
      resolve({ ended: 'notStarted', failure: helperFailure(error) });
      return;
    }
    track(proc);
    let settled = false;
    let closed = false;
    /** The supervisor has exited: nothing is signalled and no timer is armed from here on. */
    let processExited = false;
    let hardKillTimer: unknown = null;
    let exit: { exitCode: number | null; signal: string | null } | null = null;
    let startError: HostRouteFailure | null = null;

    const settle = (end: SshCommandEnd) => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener('abort', onAbort);
      resolve(end);
    };
    const stop = () => {
      if (closed || processExited || hardKillTimer !== null) return;
      try { proc.terminate(); } catch { /* gone */ }
      hardKillTimer = setTimer(() => {
        hardKillTimer = null;
        if (!closed && !processExited) { try { proc.kill(); } catch { /* gone */ } }
      }, killGraceMs + SSH_SUPERVISOR_SLACK_MS);
      try { proc.stdin?.end(); } catch { /* closed */ }
    };
    const onAbort = () => { stop(); settle({ ended: 'stopped' }); };
    const onClosed = () => {
      if (closed) return;
      closed = true;
      clearTimer(hardKillTimer); hardKillTimer = null;
      untrack(proc);
      settle(startError ? { ended: 'notStarted', failure: startError } : { ended: 'exit', exitCode: exit?.exitCode ?? null, signal: exit?.signal ?? null });
    };
    options.signal.addEventListener('abort', onAbort, { once: true });

    const decoded = (stream: SshProcess['stdout'], report: (text: string) => void) => {
      const decoder = new TextDecoder();
      stream?.on('error', () => {});
      stream?.on('data', (chunk: Uint8Array) => { if (!settled) report(decoder.decode(chunk, { stream: true })); });
    };
    decoded(proc.stdout, options.onStdout);
    decoded(proc.stderr, options.onStderr);
    proc.stdin?.on('error', () => { /* EPIPE after ssh died; its close reports it */ });
    proc.on('target', (pid: number) => { try { options.onSshStarted?.({ pid }); } catch { /* observation only */ } });
    proc.on('error', (error: NodeJS.ErrnoException & { source?: string }) => {
      startError ??= error.source === 'target' && error.code === 'ENOENT' ? sshMissing(options.sshPath) : helperFailure(error);
      // The supervisor never started: no close will come. Any other error ends in one.
      if (!proc.pid) onClosed(); else if (error.source !== 'target') stop();
    });
    proc.on('exit', (exitCode: number | null, signal: string | null) => {
      exit ??= { exitCode, signal };
      processExited = true;
      clearTimer(hardKillTimer); hardKillTimer = null;
    });
    proc.on('close', onClosed);
    try { options.onSpawn?.({ pid: proc.pid }); } catch { /* observation only */ }
    if (!settled) proc.stdin?.write(options.input);
  });
}

export function sshMissing(sshPath: string | undefined): HostRouteFailure {
  return {
    code: 'sshMissing',
    message: sshPath ? `There is no ssh at ${sshPath}.` : 'ssh is not installed, or not on the PATH Nimbalyst sees.',
    action: 'Install the OpenSSH client.',
    transient: false,
  };
}

function helperFailure(error: unknown): HostRouteFailure {
  return {
    code: 'routeFailed',
    message: `ssh could not be started: ${printableExcerpt(error instanceof Error ? error.message : String(error), 200)}`,
    action: 'Check that ssh runs in a terminal. Nimbalyst keeps trying.',
    transient: true,
  };
}
