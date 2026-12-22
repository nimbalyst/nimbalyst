/**
 * What main publishes about setting up a remote host: installing the agent
 * host on the machine a route names, starting, updating and uninstalling it.
 * In memory only. A card shows only what is here.
 */

/** `start` has no button of its own: main runs it when a route finds an installed host not running, by itself or after Retry. */
export type HostSetupAction = 'look' | 'setup' | 'start' | 'update' | 'uninstall';
export type HostSetupStepName = 'look' | 'install' | 'configure' | 'start' | 'stop' | 'uninstall';

/** Published to every window whenever a route's setup state changes: a `HostSetupState`. */
export const REMOTE_HOSTS_SETUP_CHANNEL = 'remote-hosts:setup-changed';

/** Whether an action ends the turns running on that host, so a card can say so before it is pressed. */
export const HOST_SETUP_INTERRUPTS_TURNS: Record<HostSetupAction, boolean> = {
  look: false, setup: false, start: false, update: true, uninstall: true,
};

/** What the `look` step found. Null where the machine did not say. */
export interface HostLook {
  user: string | null;
  uid: number | null;
  /** `uname -s`: `Linux`, `Darwin`. */
  os: string | null;
  /** `uname -m`. */
  arch: string | null;
  home: string | null;
  stateDir: string | null;
  /** Free space where the host would go. For showing; nothing is refused over it. */
  diskFreeKb: number | null;
  /** `from`: the path the person gave, the one the last install recorded, or the PATH ssh commands get. */
  node: { path: string; version: string; nodeApi: number | null; from: 'given' | 'install' | 'path'; supported: boolean } | null;
  npm: { path: string; version: string | null } | null;
  /** The version Nimbalyst's install there has, or null when there is none. */
  installedVersion: string | null;
  /** Agents that install has no program for on this machine (`Claude`, `Codex`), because npm left the package out. The host runs without them. */
  missingAgents: string[];
  /** Whether a config file exists; setup never changes one. */
  config: boolean;
  host: 'serving' | 'notServing' | 'unknown';
  /** For a host that serves: whether Nimbalyst's keeper there runs it (and so can stop it). `other`: it was started another way, or its keeper was killed. */
  hostFrom: 'setup' | 'other' | null;
  /** Another setup action, from any desktop or host entry, is changing that machine now. */
  working: boolean;
}

export interface HostSetupFailure {
  /**
   * From the machine: `noNode`, `nodeNotUsable`, `nodeTooOld`, `noNpm`, `npmFailed`, `installIncomplete`,
   * `noStateDir`, `stateDirNotOwned`, `notInstalled`, `noConfig`, `hostDidNotStart`, `hostDidNotStop`, `stepFailed`;
   * `busy` (another setup action is changing that machine, or an npm it left is still running); `startSpent` (an
   * automatic start, already used for this outage); and three refusals to touch what is not setup's, each with
   * nothing changed: `notOurDirectory`, `hostNotKeeperOwned`, `protectedData`.
   * From here: `noResponse` (nothing within the connect bound), `stepSilent`, `stepTooLong`, `connectionLost`,
   * `cancelled`, `notSaved`, or one of the ssh route's own codes (`authRefused`, `hostKeyUnknown`, `cannotConnect`, ...).
   */
  code: string;
  step: HostSetupStepName;
  message: string;
  /** What to do outside Nimbalyst, when something helps. */
  action?: string;
  detail?: string;
  /**
   * Nimbalyst does not know how it ended, or for `noResponse` and a few ssh failures even whether it began; it may still
   * be running on the machine. Every action but `look` that ends without the machine's own word is this, unless ssh
   * never got a session there.
   */
  uncertain?: true;
}

export type HostSetupStepState = 'waiting' | 'running' | 'done' | 'failed' | 'uncertain';

export interface HostSetupRun {
  /** Counts up; a later run has a higher id. */
  id: number;
  action: HostSetupAction;
  /** `connect`: main started the host by itself because the route found it not running. A start after Retry is the person's. */
  startedBy: 'person' | 'connect';
  /** `uncertain`: main does not know how it ended, and only a later look says what came of it. Never retried by itself. */
  state: 'running' | 'done' | 'failed' | 'uncertain';
  /**
   * In the order they run. An update installs with the host still serving, and then stops and starts it: one that fails in
   * `install` with `stop` still `waiting` interrupted nothing. When the new program could not be put in place after the
   * stop, `install` turns `failed` and `start` still runs, with the program that was there.
   */
  steps: Array<{ step: HostSetupStepName; state: HostSetupStepState }>;
  /** The last lines from the remote, oldest first; kept after the run ends. */
  lines: string[];
  /** As in `HostLook`, for the install this run made or found. Absent when none is missing: the run is `done` either way. */
  missingAgents?: string[];
  failure?: HostSetupFailure;
  startedAt: number;
  endedAt?: number;
}

/** The result of the last Set up or Update of this entry: its stored command is that install's launcher. Another entry can change the install since; `look` says what is there. */
export interface HostInstall {
  version: string;
  at: number;
}

export interface HostSetupState {
  routeId: string;
  installed: HostInstall | null;
  /** The host version this desktop installs. */
  expectedVersion: string;
  /** The current run, or the last one since the app started. */
  run: HostSetupRun | null;
  /** The newest look since the app started. */
  look: HostLook | null;
  interruptsTurns: Record<HostSetupAction, boolean>;
}

/** An action's reply comes when it has started, not when it is over: the rest is published. `busy`: this entry's own action is still running. */
export type HostSetupReply =
  | { ok: true; state: HostSetupState }
  | { ok: false; reason: 'busy' | 'invalidInput'; message: string; state: HostSetupState };
