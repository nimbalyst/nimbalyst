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
  /** Full paths of the agents' own programs in that install, for signing in. Null for one that is not there. */
  programs: { claude: string | null; codex: string | null };
  /** Whether a config file exists; setup never changes one. */
  config: boolean;
  host: 'serving' | 'notServing' | 'unknown';
  /** For a host that serves: whether Nimbalyst's keeper there runs it (and so can stop it). `other`: it was started another way, or its keeper was killed. */
  hostFrom: 'setup' | 'other' | null;
  /** Another setup action, from any desktop or host entry, is changing that machine now. */
  working: boolean;
  /** What Set up would stop on, given what this look found (no Node, one too old, no npm), in the words of that failure. */
  problem: { code: string; message: string; action?: string } | null;
}

export interface HostSetupFailure {
  /**
   * From the machine: `noNode`, `nodeNotUsable`, `nodeTooOld`, `noNpm`, `npmFailed`, `installIncomplete`,
   * `noStateDir`, `stateDirNotOwned`, `notInstalled`, `noConfig`, `hostDidNotStart`, `hostDidNotStop`, `stepFailed`;
   * `busy` (another setup action is changing that machine, or an npm it left is still running); `startSpent` (an
   * automatic start, already used for this outage); `newerSetup` (a newer Nimbalyst set that machine up, so this one only
   * looks at it and connects to it: nothing was changed); and three refusals to touch what is not setup's, each with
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
  /**
   * In a Set up or Update, what became of the program: `installed` once npm runs for it, `kept` when a host was running from
   * the install that is there, which is then used as it is (also when that host appeared while npm ran). Absent until the
   * machine has said.
   */
  program?: 'installed' | 'kept';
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
  /** A setup, update or uninstall of this entry ran since that look, so the machine may be different now. */
  lookStale: boolean;
  /**
   * Why a look failed, kept until one has worked: a look by itself, or the one in a Set up that ended done and found the
   * agents' programs. No failed or uncertain run takes it back, whatever it installed. Null otherwise.
   */
  lookFailed: string | null;
  /** This entry has a host command of its own that is not the launcher of an install Nimbalyst made, by the records: Set up replaces it. */
  typedCommand: boolean;
  /** Labels of the other entries that run the same install (same destination and launcher): an uninstall takes the host from them too. */
  sharedWith: string[];
  interruptsTurns: Record<HostSetupAction, boolean>;
}

/**
 * Whether a card shows how this run ended. What a run was for may have come true another way since, and then its failure is
 * history. Main asks too, so a look nobody pressed for never takes the place of a failure on a card.
 */
export function setupFailureShown(run: Pick<HostSetupRun, 'action' | 'state'>, status: { state: string; lastFailure?: { code?: string } }): boolean {
  if (run.state !== 'failed' && run.state !== 'uncertain') return false;
  const code = status.state === 'connecting' || status.state === 'unreachable' ? status.lastFailure?.code : undefined;
  switch (run.action) {
    case 'start': return code === 'hostNotRunning';
    case 'look': return code === 'commandNotFound';
    case 'setup': return status.state !== 'ready';
    case 'update':
    case 'uninstall': return true;
  }
}

/** What `remote-hosts:remove` answers when it was asked to uninstall first and that did not work: nothing was removed. */
export interface HostNotRemovedReply {
  removed: false;
  /** `notStarted`: another action of this entry is running, or the path to node is no path. */
  uninstall: 'notStarted' | 'failed' | 'uncertain';
  /** Main's reason. */
  message: string;
}

/** What removing a host did. */
export type HostRemovalReply =
  | {
    removed: true;
    /** Requests the host had not confirmed, kept on disk. Some may have reached it; none is sent again. */
    keptUnconfirmed: number;
    /** Kept copies of damaged or interrupted saved state. */
    keptRecovered: number;
    /** The list without the host was written, but could not be read back. */
    listUnconfirmed?: true;
  }
  | {
    /** The host stayed in the list. */
    removed: false;
    /** Requests taken out of what is sent before it failed; they stay so. Null when that could not be told. */
    setAside: number | null;
    /** Why, for `whyFailed`. */
    cause?: string;
  };

/** An action's reply comes when it has started, not when it is over: the rest is published. `busy`: this entry's own action is still running. */
export type HostSetupReply =
  | { ok: true; state: HostSetupState }
  | { ok: false; reason: 'busy' | 'invalidInput'; message: string; state: HostSetupState };
