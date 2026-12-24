/**
 * The part of a host's card that is about setting up its machine: installing
 * the agent host there, updating it, starting it, and signing its agents in.
 * Pure, like `remoteHostCardView`, which places what this returns.
 *
 * Decided from what main publishes and nothing else: the route's status, and
 * `HostSetupState` (its run, its newest look, what is installed). What an entry
 * offers comes from its status and the look; a failure code only picks words,
 * or asks for a path to `node`.
 *
 * - Set up: the machine has no host command (`commandNotFound`).
 * - Update: Nimbalyst installed this entry's host, and the connection says the
 *   host is too old or its version is older than the one this desktop installs.
 *   Never when the host says this desktop is the side to update.
 * - There is no Start: the desktop starts an installed host by itself, and
 *   Retry is the person's start.
 *
 * A look only reads, so the page asks for one by itself where it needs what a
 * look finds (`lookFor`). Main decides whether one runs, once for all pages and
 * windows (`lookByItself` in hostSetup.ts).
 */

import type { HostProviderStatusLike, HostRouteView } from '../../AgenticCoding/hostGroupView';
import { HOST_CONTROLS } from '../../../../shared/remoteHostSentences';
import { setupFailureShown, type HostLook, type HostSetupRun, type HostSetupState, type HostSetupStepName } from '../../../../shared/remoteHostSetup';

/** What the card knows of the setup besides the route. */
export interface RemoteHostSetupFacts {
  state: HostSetupState | null;
  /** The host's own report on its agents; null until it has answered. */
  providers: HostProviderStatusLike[] | null;
}

export interface RemoteHostSetupOutcome {
  text: string;
  tone: 'problem' | 'muted';
  /** What to do about it, with the commands it names. */
  action?: string;
  commands: string[];
  /** The last lines of the run a person can use. */
  lines?: string;
}

export interface RemoteHostSetupView {
  /** What is being done to the machine now, with the last line it printed. */
  progress?: { text: string; line?: string };
  /** How the last run ended, when that still matters. */
  outcome?: RemoteHostSetupOutcome;
  /** The setup action offered, and what pressing it does. */
  offer?: {
    action: 'setup' | 'update';
    label: string;
    /** Absent while the machine is being changed: what the look found is out of date then, and the progress says what happens. */
    text?: string;
  };
  /** The card asks for the full path to `node` on that machine. */
  node?: { text?: string; action?: string; commands: string[] };
  /** Things to know that are no failure. */
  notes: string[];
  signIn: Array<{ text: string; command: string }>;
  /** Why there are no sign-in commands although an agent needs one: the look that finds the programs failed. With a "Look again" button. */
  lookAgain?: string;
  /** The route's own "start it" text does not apply: Nimbalyst starts this host. */
  startsItself: boolean;
  /** A run of any action is going; another would be refused. */
  running: boolean;
  /** That run is a look, which changes nothing. */
  looking: boolean;
  /** An uninstall asked for now would be refused; one asked for during a start waits for it. */
  uninstallBlocked: boolean;
  /** What a look is wanted for; null when none is. Asked of main whenever it changes. */
  lookFor: string | null;
}

const STEP_TEXT: Record<HostSetupStepName, string> = {
  look: 'looking at the machine',
  install: 'installing the host',
  configure: 'writing its config',
  start: 'starting the host',
  stop: 'stopping the host',
  uninstall: 'deleting the program',
};

/** What a step is doing. The install step of a Set up may install nothing. */
function stepText(run: HostSetupRun, step: HostSetupStepName): string {
  if (run.program === 'kept') return 'using the host that is already there';
  return step === 'install' && !run.program ? 'checking what is installed' : STEP_TEXT[step];
}

const doing: Record<HostSetupRun['action'], (alias: string) => string> = {
  look: (alias) => `Looking at ${alias}`,
  setup: (alias) => `Setting up ${alias}`,
  start: (alias) => `Starting the host on ${alias}`,
  update: (alias) => `Updating the host on ${alias}`,
  uninstall: (alias) => `Uninstalling the host from ${alias}`,
};
const lower = (text: string) => text[0].toLowerCase() + text.slice(1);

/** Failures another path to `node` can fix. */
const NODE_CODES = new Set(['noNode', 'nodeNotUsable', 'nodeTooOld', 'noNpm']);

const PUT_BACK = 'The program that was there before was started again.';

const NODE_HINT = 'In a normal terminal on that machine, "command -v node" prints the full path to node.';

const LINES_SHOWN = 12;

/** A version's number parts and its prerelease parts, or null for a text that has no order. */
function versionParts(version: string): { numbers: number[]; pre: string[] | null } | null {
  const match = /^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  return match && { numbers: match[1].split('.').map(Number), pre: match[2]?.split('.') ?? null };
}

/** Whether `expected` is newer than what is installed. Two versions that cannot be put in order count as an update when they differ. */
export function isUpdate(installed: string, expected: string): boolean {
  const from = versionParts(installed);
  const to = versionParts(expected);
  if (!from || !to) return installed !== expected;
  for (let i = 0; i < Math.max(from.numbers.length, to.numbers.length); i++) {
    const by = (to.numbers[i] ?? 0) - (from.numbers[i] ?? 0);
    if (by !== 0) return by > 0;
  }
  // The same numbers: a prerelease comes before its release.
  if (!from.pre || !to.pre) return !!from.pre && !to.pre;
  for (let i = 0; i < Math.max(from.pre.length, to.pre.length); i++) {
    const [a, b] = [from.pre[i], to.pre[i]];
    if (a === b) continue;
    if (a === undefined || b === undefined) return a === undefined;
    const [aNumber, bNumber] = [/^\d+$/.test(a), /^\d+$/.test(b)];
    if (aNumber && bNumber) return Number(b) > Number(a);
    // A number comes before a word.
    return aNumber !== bNumber ? aNumber : b > a;
  }
  return false;
}

/** What a person can use of a run's last lines: npm's errors when it reported any, else the lines that are not its request log. */
export function usefulLines(lines: readonly string[]): string[] {
  const errors = lines.filter((line) => /^npm (error|ERR!)/.test(line));
  const said = errors.length > 0 ? errors : lines.filter((line) => !/^npm (http|timing|verbose|silly|info|sill|verb)\b/.test(line));
  return said.slice(-LINES_SHOWN);
}

/** One word for a POSIX shell, quoted only when it has to be. */
function word(text: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

/** The command that signs an agent in, for a terminal on this computer. The program's path passes through two shells: this one and the machine's. */
export function signInCommand(alias: string, program: string, args = ''): string {
  return `ssh -t ${word(alias)} ${word(word(program))}${args ? ` ${args}` : ''}`;
}

function quotedCommands(text: string | undefined): string[] {
  return [...(text ?? '').matchAll(/"([^"\n]{1,300})"/g)].map((match) => match[1].trim()).filter((command, i, all) => command && all.indexOf(command) === i);
}

function progressOf(run: HostSetupRun, alias: string): RemoteHostSetupView['progress'] {
  const at = run.steps.findIndex((step) => step.state === 'running');
  const said = doing[run.action](alias);
  const last = run.lines[run.lines.length - 1];
  if (at < 0) return { text: `${said}: waiting for an earlier start to finish…` };
  if (run.steps.length === 1) return { text: `${said}…`, ...(last ? { line: last } : {}) };
  return { text: `${said}: ${stepText(run, run.steps[at].step)} (step ${at + 1} of ${run.steps.length})…`, ...(last ? { line: last } : {}) };
}

function outcomeOf(run: HostSetupRun, alias: string, retryLabel: string | null): RemoteHostSetupOutcome | undefined {
  const { failure } = run;
  if (!failure || (run.state !== 'failed' && run.state !== 'uncertain')) return undefined;
  const said = doing[run.action](alias);
  const stateOf = (step: HostSetupStepName) => run.steps.find((entry) => entry.step === step)?.state;
  const parts: string[] = [];
  const busy = failure.code === 'busy';
  if (run.state === 'uncertain') parts.push(`Nimbalyst does not know how ${lower(said)} ended.`);
  else if (busy) parts.push(`${said} did not begin.`);
  else if (failure.code !== 'startSpent') parts.push(run.steps.length === 1 ? `${said} failed.` : `${said} failed while ${STEP_TEXT[failure.step]}.`);
  // The next connect attempt asks for the start again.
  if (busy && run.action === 'start') parts.push('Another setup action is changing that machine. Nimbalyst tries again by itself.');
  // The machine's sentence names Retry: by the label the button has now, and not at all while it cannot be pressed.
  else parts.push(failure.code === 'startSpent' ? failure.message.replace(/ Retry( starts it once more\.)$/, (_all, rest) => (retryLabel ? ` "${retryLabel}"${rest}` : '')) : failure.message);
  if (run.action === 'update' && run.state === 'failed' && !busy) {
    if (stateOf('stop') === 'waiting') parts.push('The host there was not stopped.');
    else if (failure.step === 'install' && stateOf('start') === 'done') parts.push(PUT_BACK);
  }
  // Refused after it had stopped the host.
  if (run.action === 'uninstall' && run.state === 'failed' && stateOf('start') === 'done') parts.push(PUT_BACK);
  // A route tries again by itself; a setup action does not.
  const action = failure.action?.replace(/ Nimbalyst keeps trying\.$/, '');
  const lines = usefulLines(run.lines).filter((line) => line !== failure.message);
  const shown = lines.length > 0 ? lines.join('\n') : failure.detail;
  return {
    text: parts.join(' '),
    tone: busy ? 'muted' : 'problem',
    ...(action ? { action } : {}),
    commands: quotedCommands(action),
    ...(shown ? { lines: shown } : {}),
  };
}

function setupOfferText(alias: string, look: HostLook | null, typedCommand: boolean): string {
  const parts: string[] = [];
  const size = 'about 850 MB';
  const where = look?.stateDir ?? null;
  const user = look?.user ? `user ${look.user}` : 'the user ssh connects as';
  const install = where ? `under ${where}/install` : 'in its state directory';
  if (look?.installedVersion && look.host === 'serving') {
    parts.push(`A host installed by Nimbalyst (${look.installedVersion}) is already running on ${alias}, from ${where}/install. Set up connects to it without installing again.`);
  } else {
    if (look?.installedVersion) parts.push(`A host installed by Nimbalyst (${look.installedVersion}) is already on ${alias} but is not running.`);
    parts.push(`Set up installs the host${look?.installedVersion ? ' again' : ` on ${alias}`} for ${user} ${install} (${size}), writes a config ${where ? `in ${where}` : 'there'} if there is none, and starts it.`);
    if (look && !look.installedVersion && look.host === 'serving') parts.push('A host started another way is already running there and is used as it is.');
  }
  if (typedCommand) parts.push('This entry then uses that host instead of the host command it has now.');
  if (look?.working) parts.push(`Another setup action is changing ${alias} now; until it ends, Set up answers busy.`);
  return parts.join(' ');
}

const AGENTS: Record<string, { name: string; program: 'claude' | 'codex'; args: string; then: string }> = {
  'claude-code': { name: 'Claude Code', program: 'claude', args: '', then: 'run this in a terminal and type /login' },
  'openai-codex': { name: 'Codex', program: 'codex', args: 'login --device-auth', then: 'run this in a terminal and follow what it prints' },
};

/** Whether the host's report calls for a sign-in command. Claude has no check there, so it always reports "unknown"; for Codex that is a check that failed. */
function needsSignIn(provider: HostProviderStatusLike): boolean {
  return provider.installed && provider.provider in AGENTS && (provider.signIn === 'notSignedIn' || (provider.provider === 'claude-code' && provider.signIn === 'unknown'));
}

function signInOf(alias: string, look: HostLook | null, providers: HostProviderStatusLike[] | null): RemoteHostSetupView['signIn'] {
  const found: RemoteHostSetupView['signIn'] = [];
  for (const provider of providers ?? []) {
    const agent = AGENTS[provider.provider];
    const program = agent && look?.programs[agent.program];
    if (!program || !needsSignIn(provider)) continue;
    const signedOut = provider.signIn === 'notSignedIn';
    const who = look?.user ? ` It signs in ${look.user}, the user the host runs as.` : '';
    found.push({
      text: `${signedOut ? `${agent.name} is not signed in on ${alias}. To sign in, ${agent.then}.` : `Nimbalyst cannot tell whether ${agent.name} is signed in on ${alias}. If it is not, ${agent.then}.`}${who}`,
      command: signInCommand(alias, program, agent.args),
    });
  }
  return found;
}

/** `retryLabel`: what the Retry button says, or null when it cannot be pressed. */
export function remoteHostSetupView(route: HostRouteView, { state, providers }: RemoteHostSetupFacts, retryLabel: string | null): RemoteHostSetupView | null {
  if (!state) return null;
  const alias = route.sshAlias ?? route.label;
  const status = route.status;
  const { run, expectedVersion } = state;
  const running = run?.state === 'running';
  const look = state.lookStale ? null : state.look;
  const code = status.state === 'connecting' || status.state === 'unreachable' ? status.lastFailure?.code : undefined;
  const ready = status.state === 'ready';
  const notRunning = code === 'hostNotRunning';
  // An entry that shares another's install has a start of its own and no record of the install.
  const startsItself = notRunning && (!!route.installed || run?.action === 'start');

  const offersSetup = code === 'commandNotFound';
  const version = look ? look.installedVersion : route.installed?.version ?? null;
  const tooOld = status.state === 'incompatible' && status.action === 'updateHost';
  const desktopTooOld = status.state === 'incompatible' && status.action === 'updateClient';
  const offersUpdate = !!route.installed && !offersSetup && !desktopTooOld && (tooOld || (version !== null && isUpdate(version, expectedVersion)));
  const changing = running && run?.action !== 'look';
  let offer: RemoteHostSetupView['offer'];
  if (offersSetup) offer = { action: 'setup', label: HOST_CONTROLS.setUp, ...(changing ? {} : { text: setupOfferText(alias, look, state.typedCommand) }) };
  else if (offersUpdate) {
    offer = {
      action: 'update',
      label: HOST_CONTROLS.update,
      // A version that is not older contradicts a host refused as too old, so it is out of date and not named.
      ...(changing ? {} : { text: `Update installs version ${expectedVersion} on ${alias}${version && isUpdate(version, expectedVersion) ? `, where ${version} is now,` : ''} and restarts the host.${state.interruptsTurns.update ? ' Turns running on that host are interrupted.' : ''}` }),
    };
  }

  const outcome = run && setupFailureShown(run, status) ? outcomeOf(run, alias, retryLabel) : undefined;

  let node: RemoteHostSetupView['node'];
  if (offer && !running) {
    if (outcome && NODE_CODES.has(run?.failure?.code ?? '')) {
      // The outcome says what was found and what is needed.
      node = outcome.commands.includes('command -v node') ? { commands: [] } : { action: NODE_HINT, commands: quotedCommands(NODE_HINT) };
    } else if (offersSetup && look?.problem) {
      const action = [look.problem.action, ...(look.problem.action?.includes('command -v node') ? [] : [NODE_HINT])].filter(Boolean).join(' ');
      node = { text: look.problem.message, action, commands: quotedCommands(action) };
    }
  }

  // A run that installed says it itself: the look is from before.
  const missing = run?.missingAgents ?? look?.missingAgents ?? [];
  const notes = route.installed && !offersSetup && missing.length > 0
    ? [`${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not installed on ${alias}; the host runs without ${missing.length > 1 ? 'them' : 'it'}.`]
    : [];

  let lookFor: string | null = null;
  if (!outcome && !running) {
    if (offersSetup && status.state === 'unreachable') lookFor = `setup:${status.since}`;
    else if (ready && route.installed && !look) lookFor = `programs:${route.installed.at}`;
  }

  const noPrograms = !state.look?.programs.claude && !state.look?.programs.codex;
  const lookAgain = ready && route.installed && state.lookFailed !== null && noPrograms && (providers ?? []).some(needsSignIn);

  return {
    ...(run && running ? { progress: progressOf(run, alias) } : {}),
    ...(outcome ? { outcome } : {}),
    ...(offer ? { offer } : {}),
    ...(node ? { node } : {}),
    notes,
    // Where the programs are does not change with a new version; only which of them are there does, and the next look says that.
    signIn: ready && route.installed ? signInOf(alias, state.look, providers) : [],
    ...(lookAgain ? { lookAgain: `Nimbalyst could not look at ${alias} for the sign-in commands: ${state.lookFailed}` } : {}),
    startsItself,
    running,
    looking: running && run?.action === 'look',
    uninstallBlocked: running && run?.action !== 'start',
    lookFor,
  };
}

/** What a finished Set up or Update did, as a page notice. Its failures stay on the card. */
export function setupDoneNoticeText(action: 'setup' | 'update', label: string, program?: HostSetupRun['program']): string {
  return action === 'setup' ? `Set up ${label}: the host on that machine ${program === 'installed' ? 'was installed and is running' : 'is running'}.` : `Updated the host on ${label} and started it again.`;
}

/** An action main did not begin, with main's reason. */
export function setupNotStartedNoticeText(action: 'setup' | 'update' | 'look', label: string, reason: string): string {
  return `Did not ${{ setup: 'set up', update: 'update the host on', look: 'look at' }[action]} ${label}: ${reason}`;
}
