/**
 * Setting up a remote host: the actions a person starts (look, setup, update,
 * uninstall), the start of an installed host a route found not running, and
 * their published state. No Electron import. Everything here is in memory:
 * nothing about a run is saved, queued or retried.
 *
 * What may be done to a machine is decided on the machine (`hostSetupHelper.ts`):
 * its own lock keeps two actions apart, whichever entry, desktop or spelling of
 * the directory they come from, and it knows which host is setup's to stop.
 * Nothing here says two entries name one machine. Here, one run at a time per
 * entry: an action answers `busy` during another of the person's, and waits for
 * a start already under way.
 *
 * What a run changes in the app for good:
 *
 * - Set up makes the installed launcher this entry's stored command. Nothing
 *   else changes a stored command, an update included.
 * - Set up and Update record the version and rebuild the connection.
 *
 * Start on connect. An entry whose command is a launcher setup returned, and
 * whose connect attempt ends in `hostNotRunning`, asks the machine to start the
 * host: once, until it was connected again or the person presses Retry, and
 * again at the next attempt if the machine was busy with another action. That
 * once only avoids asking for nothing. The bound is the machine's: Nimbalyst
 * starts a host by itself at most once until that host still answers five
 * minutes after it began to, a person's start of it has worked, or the machine
 * has restarted, whichever entries and desktops ask. Retry asks as the person,
 * which that does not limit.
 */

import type { RemoteHostRecord } from './hostList';
import type { HostView } from './HostConnections';
import { HOST_PACKAGE_NAME, HOST_PACKAGE_VERSION, type HostSetupRemoteAction } from './hostSetupScript';
import { lookFrom, missingAgentsFrom, nodeFailure, type SetupActionRequest, type SetupActionResult } from './hostSetupStep';
import {
  HOST_SETUP_INTERRUPTS_TURNS,
  setupFailureShown,
  type HostInstall,
  type HostLook,
  type HostNotRemovedReply,
  type HostSetupAction,
  type HostSetupFailure,
  type HostSetupReply,
  type HostSetupRun,
  type HostSetupState,
  type HostSetupStepName,
  type HostSetupStepState,
} from '../../../shared/remoteHostSetup';

/** Lines from the remote kept per run. */
export const SETUP_LINES_KEPT = 40;
/** Lines are published at most this often; steps and outcomes at once. */
export const SETUP_PUBLISH_MS = 250;

/** Where setup puts the launcher: what it stores as the command of an entry it set up. */
const LAUNCHER_PATH = /^\/[^\u0000-\u001f\u007f]*\/install\/nimbalyst-node$/;

/** Notes of the helper's install step (hostSetupHelper.ts) that say whether npm runs. A test holds the helper to them. */
const NPM_RUNS = 'npm install --prefix ';
const HOST_KEPT = 'a host is running from ';

const STEPS: Record<HostSetupAction, HostSetupStepName[]> = {
  look: ['look'],
  setup: ['look', 'install', 'configure', 'start'],
  start: ['start'],
  update: ['install', 'stop', 'start'],
  uninstall: ['stop', 'uninstall'],
};

export interface HostSetupDeps {
  /** Throws for a route that is not configured. */
  record(routeId: string): RemoteHostRecord;
  records(): RemoteHostRecord[];
  /** `command`: the new stored command. `rebuild`: connect anew with what is stored. `installed: null`: no longer an install of setup's. */
  setInstall(routeId: string, change: { installed: HostInstall | null; command?: string[]; rebuild?: boolean }): void;
  /** Connect now: starts a stopped route, attempts now on one waiting. */
  reconnect(routeId: string): void;
  run(record: RemoteHostRecord, request: Pick<SetupActionRequest, 'action' | 'node' | 'packageSpec' | 'authority' | 'signal' | 'onLine' | 'onStep' | 'onStepFailed'>): Promise<SetupActionResult>;
  /** npm's spec for `setup` and `update`; null uses the published package at the expected version. */
  packageSpec?(): string | null;
  publish(state: HostSetupState): void;
  log(event: string, data?: Record<string, unknown>): void;
  now?(): number;
  setTimer?(cb: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface HostSetup {
  /** Starts an action and answers at once; its progress and outcome are published. `node`: a full path to `node` there. */
  act(routeId: string, action: Exclude<HostSetupAction, 'start'>, input?: { node?: string }): HostSetupReply;
  /**
   * A look the settings page wants without anyone pressing for it: once per outage where the machine has no host command, and
   * once per app start and after each Set up or Update of a connected entry setup installed, however many pages and windows
   * ask. Never over a run that is going or whose failure is on the card. Whether it began one.
   */
  lookByItself(routeId: string): boolean;
  /** Uninstalls and waits for the end, for a removal that asked for it. Null when it worked. */
  uninstallFirst(routeId: string, input?: { node?: string }): Promise<HostNotRemovedReply | null>;
  state(routeId: string): HostSetupState;
  /** Every published view of a route: where start on connect begins. */
  onRouteView(view: HostView): void;
  /** The person asked this route to connect, and with it for its host to be started if an attempt finds none. */
  onRetry(routeId: string): void;
  /** Ends its run and forgets it. */
  onRouteRemoved(routeId: string): void;
  close(): void;
}

interface Route {
  /** The current run, or the last one. */
  run: HostSetupRun | null;
  /** While a run is going: how to cut it off, and its end. */
  active: { abort: AbortController; ended: Promise<void> } | null;
  look: HostLook | null;
  /** The machine was, or may have been, changed from here since `look`. */
  lookStale: boolean;
  /** Why a look failed, until one has worked. */
  lookFailed: string | null;
  /** Its last published status. */
  status: HostView['status'] | null;
  /** What was already looked at by itself: this outage, and the install (its `at`) of a connected entry. */
  lookedOutage: boolean;
  lookedInstall: number | null;
  /** Its last published view was a working connection. */
  connected: boolean;
  /** A connect attempt has begun since the last run or Retry, so the next failure is news. */
  attempting: boolean;
  /** The start for this outage was asked for already. */
  asked: boolean;
  /** Retry was pressed, and no start was asked for since. */
  retried: boolean;
}

export function createHostSetup(deps: HostSetupDeps): HostSetup {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const routes = new Map<string, Route>();
  const publishTimers = new Map<string, unknown>();
  let lastRunId = 0;
  let closed = false;

  function routeOf(routeId: string): Route {
    let route = routes.get(routeId);
    if (!route) routes.set(routeId, route = { run: null, active: null, look: null, lookStale: false, lookFailed: null, status: null, lookedOutage: false, lookedInstall: null, connected: false, attempting: false, asked: false, retried: false });
    return route;
  }

  function stateOf(record: RemoteHostRecord): HostSetupState {
    const route = routes.get(record.routeId);
    const run = route?.run;
    return {
      routeId: record.routeId,
      installed: record.installed ?? null,
      expectedVersion: HOST_PACKAGE_VERSION,
      run: run ? { ...run, steps: run.steps.map((step) => ({ ...step })), lines: [...run.lines] } : null,
      look: route?.look ?? null,
      lookStale: route?.lookStale ?? false,
      lookFailed: route?.lookFailed ?? null,
      typedCommand: !!record.remoteCommand && !runsLauncher(record),
      sharedWith: sharing(record).map((other) => other.label),
      interruptsTurns: { ...HOST_SETUP_INTERRUPTS_TURNS },
    };
  }

  function publish(routeId: string): void {
    const timer = publishTimers.get(routeId);
    if (timer !== undefined) { clearTimer(timer); publishTimers.delete(routeId); }
    if (closed) return;
    try { deps.publish(stateOf(deps.record(routeId))); } catch (error) { deps.log('remote-hosts:setup-publish-failed', { routeId, error: messageOf(error) }); }
  }

  function publishSoon(routeId: string): void {
    if (closed || publishTimers.has(routeId)) return;
    publishTimers.set(routeId, setTimer(() => { publishTimers.delete(routeId); publish(routeId); }, SETUP_PUBLISH_MS));
  }

  /** The other entries for the same destination with the same command. */
  function sameCommand(record: RemoteHostRecord): RemoteHostRecord[] {
    const command = JSON.stringify(record.remoteCommand ?? null);
    return deps.records().filter((other) => other.routeId !== record.routeId && other.sshAlias === record.sshAlias && JSON.stringify(other.remoteCommand ?? null) === command);
  }

  /** Those that run the install this entry's launcher is in. */
  function sharing(record: RemoteHostRecord): RemoteHostRecord[] {
    return runsLauncher(record) ? sameCommand(record) : [];
  }

  /** Whether this entry's command is the launcher a setup returned, to it or to another entry for the same destination. */
  function runsLauncher(record: RemoteHostRecord): boolean {
    return !!record.installed || sameCommand(record).some((other) => !!other.installed);
  }

  /** One run, start to end. Never rejects. */
  async function perform(route: Route, routeId: string, run: HostSetupRun, abort: AbortController, node: string | undefined): Promise<void> {
    /** Still this route's run to publish and to change the route with. */
    const live = () => !closed && !abort.signal.aborted;
    const mark = (step: HostSetupStepName, state: HostSetupStepState) => { for (const entry of run.steps) if (entry.step === step) entry.state = state; };
    const stateIs = (step: HostSetupStepName) => run.steps.find((entry) => entry.step === step)?.state;
    const remote = async (action: HostSetupRemoteAction, first: HostSetupStepName): Promise<SetupActionResult> => {
      const begun = (step: HostSetupStepName) => {
        // One the action does not always have: an uninstall refused after its stop starts the host again.
        if (stateIs(step) === undefined) run.steps.push({ step, state: 'waiting' });
        for (const entry of run.steps) if (entry.state === 'running') entry.state = 'done';
        mark(step, 'running');
        if (live()) publish(routeId);
      };
      begun(first);
      let result: SetupActionResult;
      try {
        // Read here: the route may have been removed.
        result = await deps.run(deps.record(routeId), {
          action,
          ...(node ? { node } : {}),
          ...(action === 'setup' || action === 'update' ? { packageSpec: deps.packageSpec?.() ?? `${HOST_PACKAGE_NAME}@${HOST_PACKAGE_VERSION}` } : {}),
          ...(action === 'start' ? { authority: run.startedBy } : {}),
          signal: abort.signal,
          onLine: (line) => {
            run.lines.push(line);
            if (stateIs('install') === 'running') {
              if (line.startsWith(NPM_RUNS)) run.program = 'installed';
              else if (line.startsWith(HOST_KEPT)) run.program = 'kept';
            }
            if (run.lines.length > SETUP_LINES_KEPT) run.lines.shift();
            publishSoon(routeId);
          },
          onStep: (step) => { if (stateIs(step) !== 'running') begun(step); },
          onStepFailed: (step) => { mark(step, 'failed'); if (live()) publish(routeId); },
        });
      } catch (error) {
        result = { ok: false, facts: {}, failure: { code: 'stepFailed', step: first, message: messageOf(error) } };
      }
      for (const entry of run.steps) if (entry.state === 'running') entry.state = 'done';
      if (!result.ok) mark(result.failure.step, result.failure.uncertain ? 'uncertain' : 'failed');
      deps.log('remote-hosts:setup-remote', { routeId, action, ok: result.ok, ...(result.ok ? {} : { step: result.failure.step, code: result.failure.code }) });
      return result;
    };

    let failure: HostSetupFailure | null = null;
    let install: { command: string; installed: HostInstall } | null = null;
    if (run.action === 'look' || run.action === 'setup') {
      const result = await remote('look', 'look');
      if (result.ok) {
        const found = lookFrom(result.facts);
        const problem = lookFailure(found, aliasOf(routeId), node);
        route.look = { ...found, problem };
        route.lookStale = false;
        if (run.action === 'look') route.lookFailed = null;
        // `look` alone reports these; setup stops on them.
        const missing = run.action === 'setup' ? problem : null;
        if (missing) { failure = { ...missing, step: 'look' }; mark('look', 'failed'); }
      } else {
        failure = result.failure;
        route.lookFailed = failure.message;
      }
    }
    if (run.action !== 'look' && !failure && live()) {
      if (run.action !== 'start') Object.assign(route, { lookStale: true, lookedOutage: false });
      const result = await remote(run.action, run.action === 'setup' ? 'install' : STEPS[run.action][0]);
      if (!result.ok) failure = result.failure;
      const { launcher, installedVersion } = result.facts;
      const missing = missingAgentsFrom(result.facts);
      if (missing.length) run.missingAgents = missing;
      if (installedVersion && launcher && LAUNCHER_PATH.test(launcher)) {
        install = { command: launcher, installed: { version: installedVersion.slice(0, 100), at: now() } };
      } else if (result.ok && (run.action === 'setup' || run.action === 'update')) {
        // The launcher goes into the stored command, so it is held to what a command word may be.
        failure = { code: 'installIncomplete', step: 'install', message: `${aliasOf(routeId)} did not say where the host was installed.` };
        mark('install', 'failed');
      }
    }
    if (live()) {
      try {
        if (run.action === 'setup' && install && !failure) deps.setInstall(routeId, { installed: install.installed, command: [install.command], rebuild: true });
        // An update that fails after its stop normally puts the old program back and says nothing of an install. One that says so
        // and failed could not stop its new host, so the new program stayed: the rebuilt connection shows what is true of it now.
        else if (run.action === 'update' && install) deps.setInstall(routeId, { installed: runsLauncher(deps.record(routeId)) ? install.installed : null, rebuild: true });
        else if (run.action === 'uninstall' && !failure) deps.setInstall(routeId, { installed: null });
        else if (stateIs('start') === 'done') deps.reconnect(routeId);
      } catch (error) {
        failure = { code: 'notSaved', step: run.steps[run.steps.length - 1].step, message: `The machine is set up, but this host's connection could not be changed: ${messageOf(error)}` };
      }
      // What a failed run has to say stays on the card: no start by itself follows it before the route has connected again.
      // A route still connected (an update whose install failed interrupts nothing) is past that already.
      // A setup or update cut off can have left the host stopped, so there the next attempt may ask; an uninstall is meant to stop it.
      if (run.action !== 'look' && run.action !== 'start') route.asked = !!failure && !route.connected && !(failure.uncertain && run.action !== 'uninstall');
      // Busy says nothing about the host and started nothing: the next attempt asks again. (`asked` is off already if the route connected meanwhile.)
      if (run.action === 'start' && failure?.code === 'busy' && route.asked) { route.asked = false; route.retried = run.startedBy === 'person'; }
    }
    // Its look came before the install, so it counts only if it found the programs. What an install names is no look.
    if (run.action === 'setup' && !failure && (route.look?.programs.claude || route.look?.programs.codex)) route.lookFailed = null;
    route.attempting = false;
    run.state = !failure ? 'done' : failure.uncertain ? 'uncertain' : 'failed';
    if (failure) run.failure = failure;
    run.endedAt = now();
    deps.log('remote-hosts:setup-end', { routeId, action: run.action, startedBy: run.startedBy, state: run.state, ...(failure ? { step: failure.step, code: failure.code } : {}) });
    if (live() && route.run === run) publish(routeId);
  }

  function aliasOf(routeId: string): string {
    try { return deps.record(routeId).sshAlias; } catch { return 'The machine'; }
  }

  function begin(record: RemoteHostRecord, action: HostSetupAction, startedBy: HostSetupRun['startedBy'], node?: string): void {
    const route = routeOf(record.routeId);
    const before = route.active;
    const run: HostSetupRun = {
      id: ++lastRunId, action, startedBy, state: 'running',
      steps: STEPS[action].map((step) => ({ step, state: 'waiting' as const })),
      lines: before ? ['Waiting for the host to finish starting.'] : [], startedAt: now(),
    };
    const abort = new AbortController();
    route.run = run;
    deps.log('remote-hosts:setup-begin', { routeId: record.routeId, alias: record.sshAlias, action, startedBy });
    if (before) abort.signal.addEventListener('abort', () => before.abort.abort(), { once: true });
    const active = { abort, ended: Promise.resolve() };
    route.active = active;
    active.ended = (async () => {
      if (before) { publish(record.routeId); await before.ended; }
      await perform(route, record.routeId, run, abort, node);
      if (route.active === active) route.active = null;
    })();
  }

  function act(routeId: string, action: Exclude<HostSetupAction, 'start'>, input: { node?: string } = {}): HostSetupReply {
    if (closed) throw new Error('Nimbalyst is quitting.');
    const record = deps.record(routeId);
    const { active, run } = routeOf(routeId);
    const refuse = (reason: Extract<HostSetupReply, { ok: false }>['reason'], message: string): HostSetupReply => ({ ok: false, reason, message, state: stateOf(record) });
    const node = input.node?.trim() ? input.node : undefined;
    if (node !== undefined && (!/^(\/|~\/)/.test(node) || /[\u0000-\u001f\u007f]/.test(node))) return refuse('invalidInput', 'Enter the full path to node on that machine, starting with / or ~/.');
    if (active && run?.action !== 'start') return refuse('busy', `Nimbalyst is already working on ${record.sshAlias} for this entry.`);
    begin(record, action, 'person', node);
    return { ok: true, state: stateOf(record) };
  }

  return {
    act,

    lookByItself(routeId) {
      if (closed) return false;
      const record = deps.record(routeId);
      const route = routeOf(routeId);
      const { status, run } = route;
      if (route.active || !status || (run && setupFailureShown(run, status))) return false;
      if (status.state === 'unreachable' && status.lastFailure?.code === 'commandNotFound') {
        if (route.lookedOutage) return false;
        route.lookedOutage = true;
      } else if (status.state === 'ready' && record.installed && (!route.look || route.lookStale)) {
        if (route.lookedInstall === record.installed.at) return false;
        route.lookedInstall = record.installed.at;
      } else return false;
      begin(record, 'look', 'person');
      return true;
    },

    async uninstallFirst(routeId, input) {
      const reply = act(routeId, 'uninstall', input);
      if (!reply.ok) return { removed: false, uninstall: 'notStarted', message: reply.message };
      const { run, active } = routeOf(routeId);
      await active?.ended;
      if (run!.state === 'done') return null;
      return { removed: false, uninstall: run!.state === 'uncertain' ? 'uncertain' : 'failed', message: run!.failure?.message ?? '' };
    },

    state: (routeId) => stateOf(deps.record(routeId)),

    onRouteView({ routeId, status }) {
      if (closed) return;
      routeOf(routeId).status = status;
      if (status.state === 'ready') {
        Object.assign(routeOf(routeId), { lookedOutage: false, connected: true, asked: false, retried: false, attempting: false });
        return;
      }
      const route = routeOf(routeId);
      route.connected = false;
      if (status.state !== 'connecting' && status.state !== 'unreachable') return;
      // A route repeats its last failure while it waits and while it tries again: only an attempt that has ended is news.
      if (status.state === 'connecting' && !status.waiting) { route.attempting = true; return; }
      if (!route.attempting) return;
      route.attempting = false;
      if (status.lastFailure?.code !== 'hostNotRunning' || route.asked || route.active) return;
      let record: RemoteHostRecord;
      try { record = deps.record(routeId); } catch { return; }
      if (!runsLauncher(record)) return;
      const startedBy = route.retried ? 'person' : 'connect';
      route.asked = true;
      route.retried = false;
      begin(record, 'start', startedBy);
    },

    onRetry(routeId) {
      deps.record(routeId);
      Object.assign(routeOf(routeId), { asked: false, retried: true, attempting: false });
    },

    onRouteRemoved(routeId) {
      routes.get(routeId)?.active?.abort.abort();
      const timer = publishTimers.get(routeId);
      if (timer !== undefined) { clearTimer(timer); publishTimers.delete(routeId); }
      routes.delete(routeId);
    },

    close() {
      closed = true;
      for (const timer of publishTimers.values()) clearTimer(timer);
      publishTimers.clear();
      for (const route of routes.values()) route.active?.abort.abort();
    },
  };
}

function lookFailure(look: Pick<HostLook, 'node' | 'npm'>, alias: string, node: string | undefined): Omit<HostSetupFailure, 'step'> | null {
  if (!look.node) return node ? nodeFailure('nodeNotUsable', alias, { path: node }) : nodeFailure('noNode', alias);
  if (!look.node.supported) return nodeFailure('nodeTooOld', alias, look.node);
  if (!look.npm) return nodeFailure('noNpm', alias, look.node);
  return null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
