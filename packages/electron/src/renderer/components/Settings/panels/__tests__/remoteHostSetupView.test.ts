// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { remoteHostCardView, type RemoteHostInFlight, type RemoteHostIntent } from '../remoteHostCardView';
import { isUpdate, setupDoneNoticeText, signInCommand, usefulLines } from '../remoteHostSetupView';
import type { HostProviderStatusLike, HostRouteView } from '../../../AgenticCoding/hostGroupView';
import { HOST_SETUP_INTERRUPTS_TURNS, type HostLook, type HostSetupFailure, type HostSetupRun, type HostSetupState } from '../../../../../shared/remoteHostSetup';
import { bridgeFailure, classifySshExit } from '@nimbalyst/runtime/sync/hostSession/sshTransport';
import { nodeFailure } from '../../../../../main/services/remoteHosts/hostSetupStep';

/** What the card offers and says about setting up a machine, for each state main can publish. */

const STATE = '/home/me/.nimbalyst-node';
const INSTALLED = { version: '0.1.0', at: 5 };
const LOOK: HostLook = {
  user: 'me', uid: 1000, os: 'Linux', arch: 'aarch64', home: '/home/me', stateDir: STATE, diskFreeKb: 9_000_000,
  node: { path: '/usr/bin/node', version: '22.20.0', nodeApi: 10, from: 'path', supported: true }, npm: { path: '/usr/bin/npm', version: '11.0.0' },
  installedVersion: null, missingAgents: [], programs: { claude: null, codex: null }, config: false, host: 'notServing', hostFrom: null, working: false, problem: null,
};
const PROGRAMS = { claude: `${STATE}/install/node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude`, codex: `${STATE}/install/node_modules/@openai/codex-linux-arm64/vendor/t/bin/codex` };
const THERE: HostLook = { ...LOOK, installedVersion: '0.1.0', programs: PROGRAMS, config: true, host: 'serving', hostFrom: 'setup' };

const setupState = (extra: Partial<HostSetupState> = {}): HostSetupState => ({ routeId: 'rh_1', installed: null, expectedVersion: '0.1.0', run: null, look: null, lookStale: false, lookFailed: null, typedCommand: false, sharedWith: [], interruptsTurns: { ...HOST_SETUP_INTERRUPTS_TURNS }, ...extra });
const run = (action: HostSetupRun['action'], state: HostSetupRun['state'], steps: Array<[HostSetupRun['steps'][number]['step'], HostSetupRun['steps'][number]['state']]>, extra: Partial<HostSetupRun> = {}): HostSetupRun => ({ id: 1, action, startedBy: 'person', state, steps: steps.map(([step, s]) => ({ step, state: s })), lines: [], startedAt: 1, ...extra });
const failed = (action: HostSetupRun['action'], failure: HostSetupFailure, extra: Partial<HostSetupRun> = {}) => run(action, failure.uncertain ? 'uncertain' : 'failed', [[failure.step, failure.uncertain ? 'uncertain' : 'failed']], { failure, ...extra });

const READY = { state: 'ready', binding: {} } as HostRouteView['status'];
const NO_COMMAND = { state: 'unreachable', since: 7, lastFailure: classifySshExit({ alias: 'devbox', remoteCommand: "'nimbalyst-node' 'bridge'", exitCode: 127, signal: null, stderr: 'sh: nimbalyst-node: not found', stdout: '', sawBridge: false, established: false, local: false }) } as HostRouteView['status'];
const notRunning = (waiting: boolean) => ({ state: 'connecting', attempt: 2, ...(waiting ? { waiting: true } : {}), lastFailure: bridgeFailure('devbox', 'hostNotRunning', 'No host is serving.') }) as HostRouteView['status'];

function card(status: HostRouteView['status'], state: HostSetupState | null, extra: Partial<HostRouteView> = {}, more: { providers?: HostProviderStatusLike[]; intent?: RemoteHostIntent; inFlight?: RemoteHostInFlight } = {}) {
  const waiting = status.state === 'unreachable' || (status as { waiting?: boolean }).waiting === true;
  const route: HostRouteView = { routeId: 'rh_1', label: 'My box', sshAlias: 'devbox', folders: [{ folderId: 'rh_1', path: '/srv', projectId: 'p', registering: false }], status, outbox: 0, retryActs: waiting, ...extra };
  return remoteHostCardView(route, more.inFlight ?? null, more.intent ?? null, { state, providers: more.providers ?? null });
}
const enabled = (view: ReturnType<typeof card>) => view.buttons.filter((b) => b.enabled).map((b) => b.id);

describe('setting up a host from its card', () => {
  it('offers Set up where there is no host command, and says first what it does, from the look', () => {
    const offer = (look: HostLook | null, extra: Partial<HostSetupState> = {}) => card(NO_COMMAND, setupState({ look, ...extra })).setup!.offer!.text;
    expect(enabled(card(NO_COMMAND, setupState()))).toEqual(['setup', 'retry', 'remove']);
    expect(offer(LOOK)).toBe(`Set up installs the host on devbox for user me under ${STATE}/install (about 850 MB), writes a config in ${STATE} if there is none, and starts it.`);
    // Nothing is claimed about the machine before a look, or from one taken before a change.
    for (const text of [offer(null), offer(LOOK, { lookStale: true })]) expect(text).toBe('Set up installs the host on devbox for the user ssh connects as in its state directory (about 850 MB), writes a config there if there is none, and starts it.');
    expect(offer(THERE)).toMatch(/is already running on devbox.*connects to it without installing again\.$/);
    // Set up runs npm again over an install whose host is not running, so it does not say otherwise.
    expect(offer({ ...THERE, host: 'notServing' })).toMatch(/is not running\. Set up installs the host again .*850 MB/);
    expect(offer({ ...LOOK, host: 'serving', hostFrom: 'other' })).toMatch(/started another way is already running there and is used as it is\.$/);
    expect(offer(LOOK, { typedCommand: true })).toMatch(/instead of the host command it has now\.$/);
  });

  it('offers nothing new to an entry with a host installed by hand, whatever its state', () => {
    const states: HostRouteView['status'][] = [READY, notRunning(true), { state: 'incompatible', action: 'updateHost', message: 'too old' }, { state: 'stopped' }];
    for (const status of states) {
      const before = remoteHostCardView({ routeId: 'rh_1', label: 'My box', sshAlias: 'devbox', folders: [{ folderId: 'rh_1', path: '/srv', projectId: 'p', registering: false }], status, outbox: 0, retryActs: true }, null, { kind: 'remove' });
      const now = remoteHostCardView({ routeId: 'rh_1', label: 'My box', sshAlias: 'devbox', folders: [{ folderId: 'rh_1', path: '/srv', projectId: 'p', registering: false }], status, outbox: 0, retryActs: true }, null, { kind: 'remove' }, { state: setupState({ typedCommand: true }), providers: [{ provider: 'openai-codex', installed: true, signIn: 'notSignedIn' }] });
      const { setup, ...rest } = now;
      expect(rest).toEqual(before);
      expect(setup).toMatchObject({ notes: [], signIn: [], lookFor: null });
      expect(setup).not.toHaveProperty('offer');
    }
  });

  it('while a run goes on, disables the setup action, says the step, and drops what to do about the failure from before', () => {
    const going = run('setup', 'running', [['look', 'done'], ['install', 'running'], ['configure', 'waiting'], ['start', 'waiting']], { program: 'installed', lines: ['npm http cache a', 'npm http cache b'] });
    const view = card(NO_COMMAND, setupState({ look: LOOK, run: going }));
    expect(view.setup!.progress).toEqual({ text: 'Setting up devbox: installing the host (step 2 of 4)…', line: 'npm http cache b' });
    expect(view.buttons.find((b) => b.id === 'setup')).toMatchObject({ enabled: false });
    expect(enabled(view)).toEqual(['retry', 'remove']);
    expect(view).toMatchObject({ commands: [] });
    for (const key of ['action', 'hint', 'detail']) expect(view).not.toHaveProperty(key);
    // What pressing it would do is not said while it is being done.
    expect(view.setup!.offer).not.toHaveProperty('text');
    // Whether npm runs is main's to say; until it does, and when a host is kept, nothing is called an install.
    const step = (program?: 'installed' | 'kept') => card(NO_COMMAND, setupState({ run: { ...going, program } })).setup!.progress!.text;
    expect(step()).toBe('Setting up devbox: checking what is installed (step 2 of 4)…');
    expect(step('kept')).toBe('Setting up devbox: using the host that is already there (step 2 of 4)…');
    expect(setupDoneNoticeText('setup', 'x', 'kept')).toBe('Set up x: the host on that machine is running.');
    expect(setupDoneNoticeText('setup', 'x', 'installed')).toBe('Set up x: the host on that machine was installed and is running.');
    // A look changes nothing, so the failure's own help stays.
    expect(card(NO_COMMAND, setupState({ run: run('look', 'running', [['look', 'running']]) }))).toMatchObject({ hint: expect.any(String), action: expect.any(String) });
  });

  it('shows a failed run with the lines a person can use, and an uncertain one without saying it is still running', () => {
    const noise = Array.from({ length: 30 }, (_, i) => `npm http cache pkg-${i}`);
    expect(usefulLines([...noise, 'added 138 packages in 54s'])).toEqual(['added 138 packages in 54s']);
    expect(usefulLines(['npm warn deprecated x', ...noise, 'npm error code ENOENT', 'npm error path /x', 'npm http fetch y'])).toEqual(['npm error code ENOENT', 'npm error path /x']);
    const npm = card(NO_COMMAND, setupState({ look: LOOK, lookStale: true, run: failed('setup', { code: 'npmFailed', step: 'install', message: 'npm ended with code 254.', detail: 'npm http cache z' }, { lines: [...noise, 'npm error code ENOENT'], steps: [{ step: 'look', state: 'done' }, { step: 'install', state: 'failed' }, { step: 'configure', state: 'waiting' }, { step: 'start', state: 'waiting' }] }) }));
    expect(npm.setup!.outcome).toEqual({ text: 'Setting up devbox failed while installing the host. npm ended with code 254.', tone: 'problem', commands: [], lines: 'npm error code ENOENT' });
    expect(enabled(npm)).toContain('setup');
    // The failure is not looked away.
    expect(npm.setup!.lookFor).toBeNull();
    const unknown = card(NO_COMMAND, setupState({ run: failed('setup', { code: 'noResponse', step: 'install', message: 'The script did not answer. Nimbalyst does not know what was done on devbox.', action: 'Check the network. Nimbalyst keeps trying.', uncertain: true }) })).setup!.outcome!;
    expect(unknown.text).toMatch(/^Nimbalyst does not know how setting up devbox ended\./);
    expect(unknown.text).not.toMatch(/still running|failed/);
    // Nothing repeats a setup action by itself.
    expect(unknown.action).toBe('Check the network.');
  });

  it('puts what Set up does before the manual way, which stays, and leaves every other failure\'s advice where it was', () => {
    const view = card(NO_COMMAND, setupState({ look: LOOK }));
    expect(view).toMatchObject({ adviceLast: true, action: expect.stringContaining('Install nimbalyst-node on devbox'), hint: expect.stringContaining('remove this host and add it again') });
    // The order does not change under a question or a run.
    expect(card(NO_COMMAND, setupState({ look: LOOK }), {}, { intent: { kind: 'remove' } }).adviceLast).toBe(true);
    expect(card(NO_COMMAND, null)).not.toHaveProperty('adviceLast');
    expect(card(notRunning(true), setupState())).not.toHaveProperty('adviceLast');
  });

  it('says what an update that failed left behind', () => {
    const update = (stop: 'waiting' | 'done', start: 'waiting' | 'done') => card(READY, setupState({ look: THERE, run: run('update', 'failed', [['install', 'failed'], ['stop', stop], ['start', start]], { failure: { code: 'npmFailed', step: 'install', message: 'why.' } }) }), { installed: INSTALLED }).setup!.outcome!.text;
    expect(update('waiting', 'waiting')).toMatch(/The host there was not stopped\.$/);
    expect(update('done', 'done')).toMatch(/The program that was there before was started again\.$/);
    // An uninstall refused after its stop.
    const uninstall = (steps: Parameters<typeof run>[2]) => card(READY, setupState({ look: THERE, run: run('uninstall', 'failed', steps, { failure: { code: 'protectedData', step: 'uninstall', message: 'why.' } }) }), { installed: INSTALLED }).setup!.outcome!.text;
    expect(uninstall([['stop', 'done'], ['uninstall', 'failed'], ['start', 'done']])).toBe('Uninstalling the host from devbox failed while deleting the program. why. The program that was there before was started again.');
    expect(uninstall([['stop', 'done'], ['uninstall', 'failed']])).toMatch(/why\.$/);
  });

  it('takes only an older version for an update, a prerelease before its release, and any difference where there is no order', () => {
    for (const [older, newer] of [['0.1.0', '0.2.0'], ['0.9.0', '0.10.0'], ['0.1', '0.1.1'], ['0.2.0-beta.1', '0.2.0'], ['0.1.9', '0.2.0-beta.1'], ['0.2.0-beta.2', '0.2.0-beta.10'], ['0.2.0-beta', '0.2.0-beta.1'], ['0.2.0-1', '0.2.0-beta']]) {
      expect([isUpdate(older, newer), isUpdate(newer, older)], `${older} ${newer}`).toEqual([true, false]);
    }
    for (const same of ['0.1.0', '0.1.0-beta.1', 'local']) expect(isUpdate(same, same)).toBe(false);
    expect(isUpdate('0.1', '0.1.0')).toBe(false);
    for (const [a, b] of [['local', '0.1.0'], ['0.2.0+build', '0.1.0']]) expect([isUpdate(a, b), isUpdate(b, a)]).toEqual([true, true]);
  });

  it('offers Update when the host is too old or an older version than this desktop installs, only where Nimbalyst installed it, and says turns are interrupted', () => {
    const tooOld = { state: 'incompatible', action: 'updateHost', message: 'too old' } as HostRouteView['status'];
    const old = card(tooOld, setupState({ look: null }), { installed: INSTALLED });
    expect(enabled(old)).toEqual(['update', 'remove']);
    expect(old.setup!.offer!.text).toBe('Update installs version 0.1.0 on devbox and restarts the host. Turns running on that host are interrupted.');
    const other = card(READY, setupState({ expectedVersion: '0.2.0' }), { installed: INSTALLED });
    expect(other.setup!.offer).toMatchObject({ action: 'update', text: expect.stringContaining('0.2.0 on devbox, where 0.1.0 is now,') });
    expect(card(READY, setupState(), { installed: INSTALLED }).setup).not.toHaveProperty('offer');
    // A newer host is never offered an older program; one this desktop refuses as too old is, whatever its version says.
    expect(card(READY, setupState(), { installed: { version: '0.2.0', at: 5 } }).setup).not.toHaveProperty('offer');
    expect(card(tooOld, setupState(), { installed: { version: '0.2.0', at: 5 } }).setup!.offer).toMatchObject({ action: 'update', text: expect.not.stringContaining('0.2.0') });
    expect(card(READY, setupState(), { installed: { version: 'local', at: 5 } }).setup!.offer!.action).toBe('update');
    // Another entry updated that machine: the look knows better than this entry's own record.
    expect(card(READY, setupState({ expectedVersion: '0.2.0', look: { ...THERE, installedVersion: '0.2.0' } }), { installed: INSTALLED }).setup).not.toHaveProperty('offer');
    // The host says this desktop is the side to update: an older version in this entry's record is out of date.
    for (const expectedVersion of ['0.1.0', '0.2.0']) for (const look of [null, THERE]) {
      expect(card({ ...tooOld, action: 'updateClient' } as HostRouteView['status'], setupState({ expectedVersion, look }), { installed: INSTALLED }).setup).not.toHaveProperty('offer');
    }
  });

  it('for an installed host that is not running, shows the start\'s own message instead of the command to start it by hand', () => {
    const SPENT = 'Nimbalyst already started this host once by itself, and it ended again. Retry starts it once more.';
    const spent = setupState({ run: failed('start', { code: 'startSpent', step: 'start', message: SPENT }, { startedBy: 'connect' }) });
    const view = card(notRunning(true), spent, { installed: INSTALLED });
    expect(view).not.toHaveProperty('action');
    expect(view.commands).toEqual([]);
    // By the name the button has at that moment.
    expect(view.buttons.map((b) => b.label)).toContain('Retry now');
    expect(view.setup!.outcome!.text).toBe(SPENT.replace('Retry', '"Retry now"'));
    expect(card({ ...notRunning(true), state: 'unreachable', since: 1 } as HostRouteView['status'], spent, { installed: INSTALLED }).setup!.outcome!.text).toBe(SPENT.replace('Retry', '"Retry"'));
    // Retry is named only while it is on the card.
    expect(card(notRunning(false), spent, { installed: INSTALLED }).setup!.outcome!.text).not.toMatch(/Retry/);
    expect(card(notRunning(true), spent, { installed: INSTALLED }, { intent: { kind: 'remove' } }).setup!.outcome!.text).not.toMatch(/Retry/);
    // Before main has said anything, the wrong advice is not shown either; an entry installed by hand keeps it.
    expect(card(notRunning(true), null, { installed: INSTALLED }).action).toBeUndefined();
    expect(card(notRunning(true), setupState()).commands).toEqual(['nimbalyst-node host --config <file>']);
    expect(card(notRunning(true), setupState(), { installed: INSTALLED }).action).toBe('"Retry now" starts it.');
  });

  it('an entry that lost the race for an automatic start shows no failure once it is connected, and still learns where the programs are', () => {
    const busy = setupState({ run: failed('start', { code: 'busy', step: 'start', message: 'Another setup action is running.' }, { startedBy: 'connect' }) });
    const ready = card(READY, busy, { installed: INSTALLED });
    expect(ready.setup).not.toHaveProperty('outcome');
    expect(ready.setup!.lookFor).toBe('programs:5');
    expect(ready.line.tone).toBe('ready');
    expect(card(notRunning(true), busy, { installed: INSTALLED }).setup!.outcome).toMatchObject({ tone: 'muted', text: expect.stringMatching(/tries again by itself\.$/) });
  });

  it('gives the sign-in command for each agent that needs one, by its full path, only on a connected host Nimbalyst installed', () => {
    const providers: HostProviderStatusLike[] = [{ provider: 'claude-code', installed: true, signIn: 'unknown' }, { provider: 'openai-codex', installed: true, signIn: 'notSignedIn' }];
    const commands = (status: HostRouteView['status'], look: HostLook, list: HostProviderStatusLike[], installed = true) => card(status, setupState({ look }), installed ? { installed: INSTALLED } : {}, { providers: list }).setup!.signIn.map((s) => s.command);
    expect(commands(READY, THERE, providers)).toEqual([`ssh -t devbox ${PROGRAMS.claude}`, `ssh -t devbox ${PROGRAMS.codex} login --device-auth`]);
    expect(commands(READY, THERE, providers, false)).toEqual([]);
    expect(commands(notRunning(true), THERE, providers)).toEqual([]);
    // Signed in, a Codex check that failed, not installed, or a program that is not there: no command.
    expect(commands(READY, THERE, [{ ...providers[0], signIn: 'signedIn' }, { ...providers[1], signIn: 'unknown' }])).toEqual([]);
    expect(commands(READY, THERE, [{ ...providers[1], installed: false }])).toEqual([]);
    expect(commands(READY, { ...THERE, programs: { ...PROGRAMS, codex: null } }, providers)).toHaveLength(1);
    // Through this computer's shell and the machine's.
    expect(signInCommand('devbox', "/home/o'n $(x)/claude")).toBe(`ssh -t devbox ''\\''/home/o'\\''\\'\\'''\\''n $(x)/claude'\\'''`);
  });

  it('says when a failed look is why there are no sign-in commands, and lets the person look again', () => {
    const providers: HostProviderStatusLike[] = [{ provider: 'claude-code', installed: true, signIn: 'unknown' }, { provider: 'openai-codex', installed: true, signIn: 'signedIn' }];
    const message = 'Could not connect to devbox.';
    const seen = (state: Partial<HostSetupState>, more: Partial<HostRouteView> = { installed: INSTALLED }, list: HostProviderStatusLike[] | null = providers, rest: { intent?: RemoteHostIntent; inFlight?: RemoteHostInFlight } = {}) => card(READY, setupState({ lookFailed: message, ...state }), more, { ...(list ? { providers: list } : {}), ...rest });
    const failedLook = run('look', 'failed', [['look', 'failed']], { failure: { code: 'cannotConnect', step: 'look', message } });
    const view = seen({ run: failedLook });
    expect(view.setup).toMatchObject({ lookAgain: 'Nimbalyst could not look at devbox for the sign-in commands: Could not connect to devbox.', signIn: [] });
    expect(view.setup).not.toHaveProperty('outcome');
    expect(enabled(view)).toEqual(['lookAgain', 'remove']);
    const going = seen({ run: run('look', 'running', [['look', 'running']]) });
    expect(going.buttons.find((b) => b.id === 'lookAgain')).toMatchObject({ label: 'Look again', enabled: false });
    // An update that failed since is on the card itself, and the way to look again stays.
    expect(enabled(seen({ run: failed('update', { code: 'npmFailed', step: 'install', message: 'why.' }) }))).toContain('lookAgain');
    const none = [
      seen({ lookFailed: null, look: THERE }),
      seen({ look: THERE }),
      seen({ run: failedLook }, {}),
      seen({ run: failedLook }, undefined, null),
      seen({ run: failedLook }, undefined, [{ ...providers[0], signIn: 'signedIn' }, providers[1]]),
      seen({ run: failedLook }, undefined, [{ ...providers[0], installed: false }]),
      seen({ run: failedLook }, undefined, providers, { intent: { kind: 'remove' } }),
      seen({ run: failedLook }, undefined, providers, { inFlight: 'remove' }),
      card(notRunning(true), setupState({ lookFailed: message }), { installed: INSTALLED }, { providers }),
    ];
    for (const other of none) {
      expect(other.setup).not.toHaveProperty('lookAgain');
      expect(other.buttons.map((b) => b.id)).not.toContain('lookAgain');
    }
  });

  it('says which agent the machine has no program for as a note, from the run that installed or else the look', () => {
    const notes = (state: Partial<HostSetupState>) => card(READY, setupState(state), { installed: INSTALLED }).setup!;
    const done = notes({ look: LOOK, lookStale: true, run: run('setup', 'done', [['start', 'done']], { missingAgents: ['Codex'] }) });
    expect(done.notes).toEqual(['Codex is not installed on devbox; the host runs without it.']);
    expect(done).not.toHaveProperty('outcome');
    expect(notes({ look: { ...THERE, missingAgents: ['Claude', 'Codex'] } }).notes).toEqual(['Claude and Codex are not installed on devbox; the host runs without them.']);
    expect(notes({ look: { ...THERE, missingAgents: ['Codex'] }, lookStale: true }).notes).toEqual([]);
  });

  it('asks for a path to node when the look or a run found none it can use, and Set up stays there to press', () => {
    const problem = { ...nodeFailure('nodeTooOld', 'devbox', { path: '/usr/bin/node', version: '18.20.4' }) };
    const old = card(NO_COMMAND, setupState({ look: { ...LOOK, problem } }));
    expect(old.setup!.node).toEqual({ text: problem.message, action: expect.stringContaining('command -v node'), commands: ['command -v node'] });
    expect(problem.message).toMatch(/Node 18\.20\.4 at \/usr\/bin\/node.*needs Node 22\.14/);
    expect(enabled(old)).toContain('setup');
    // A run that stopped on it has said it already: only the field, and the hint once.
    for (const code of ['noNode', 'nodeTooOld', 'nodeNotUsable'] as const) {
      const { setup } = card(NO_COMMAND, setupState({ look: { ...LOOK, problem }, run: failed('setup', { ...nodeFailure(code, 'devbox', { path: '/x' }), step: 'look' }) }));
      expect(setup!.node!.text).toBeUndefined();
      expect([...setup!.outcome!.commands, ...setup!.node!.commands]).toEqual(['command -v node']);
    }
    expect(card(NO_COMMAND, setupState({ look: LOOK })).setup).not.toHaveProperty('node');
  });

  it('offers to uninstall with a removal only where Nimbalyst installed the host, off until ticked, and never holds back removing alone', () => {
    expect(card(READY, setupState(), {}, { intent: { kind: 'remove' } }).confirm).not.toHaveProperty('uninstall');
    const asked = (uninstall: boolean | undefined, action?: 'update' | 'start') => card(READY, setupState({ look: THERE, ...(action ? { run: run(action, 'running', [['start', 'running']]) } : {}) }), { installed: INSTALLED }, { intent: { kind: 'remove', ...(uninstall === undefined ? {} : { uninstall }) } });
    expect(asked(undefined).confirm!.uninstall).toMatchObject({ label: 'Also uninstall from devbox', checked: false, text: expect.stringMatching(/config, sessions and transcripts stay on that machine/) });
    expect(asked(true).confirm!.uninstall!.checked).toBe(true);
    const text = (sharedWith: string[]) => card(READY, setupState({ sharedWith }), { installed: INSTALLED }, { intent: { kind: 'remove' } }).confirm!.uninstall!.text;
    expect(text([])).toMatch(/stay on that machine\.$/);
    expect(text(['Work'])).toMatch(/stay on that machine\. Work uses the same host and will offer Set up again\.$/);
    expect(text(['Work', 'B', 'C'])).toMatch(/ Work, B and C use the same host and will offer Set up again\.$/);
    expect(enabled(asked(undefined, 'update'))).toEqual(['confirmRemove', 'cancel']);
    // Main would refuse this one; during a start it waits.
    expect(enabled(asked(true, 'update'))).toEqual(['cancel']);
    expect(enabled(asked(true, 'start'))).toEqual(['confirmRemove', 'cancel']);
    // Nothing on the card describes a button that is not there.
    expect(card(NO_COMMAND, setupState({ look: LOOK }), {}, { intent: { kind: 'remove' } }).setup).not.toHaveProperty('offer');
  });
});
