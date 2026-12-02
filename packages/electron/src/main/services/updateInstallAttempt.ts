/**
 * Tracks whether handing a downloaded update to the platform installer
 * actually changed the installed version.
 *
 * The app cannot observe the installer: it spawns it and quits. On Windows the
 * NSIS installer runs silently, and in silent mode each of its failure exits is
 * invisible. It auto-cancels its own "cannot close the app" retry prompt, and
 * when a file of the old version is still in use after five tries it restores
 * the old files and exits. The old version stays installed, electron-updater
 * revalidates the cached installer on the next launch, and the same silent run
 * repeats on every launch (#2059).
 *
 * So the hand-off is recorded before it happens and checked on the next
 * launch: same version means the install did not take.
 *
 * Pure, with storage injected, so it is testable without an Electron app
 * global. See `autoUpdaterUtils.ts` for the same split.
 */

export type InstallMode = 'silent' | 'interactive';
export type InstallTrigger = 'relaunch' | 'quit';

export interface UpdateInstallAttempt {
  /** Version the installer was expected to install. */
  targetVersion: string;
  /** Version of the app that handed off. */
  fromVersion: string;
  firstAttemptAt: number;
  lastAttemptAt: number;
  /** Hand-offs from `fromVersion` that have not been seen to take. */
  attempts: number;
  lastMode: InstallMode;
  lastTrigger: InstallTrigger;
}

export interface InstallAttemptStorage {
  read(): unknown;
  write(attempt: UpdateInstallAttempt): void;
  clear(): void;
}

export type PreviousInstallOutcome =
  | { status: 'none' }
  | { status: 'applied'; attempt: UpdateInstallAttempt }
  | { status: 'not-applied'; attempt: UpdateInstallAttempt };

function parseInstallAttempt(raw: unknown): UpdateInstallAttempt | null {
  if (raw == null || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.targetVersion !== 'string' ||
    typeof value.fromVersion !== 'string' ||
    typeof value.firstAttemptAt !== 'number' ||
    typeof value.lastAttemptAt !== 'number' ||
    typeof value.attempts !== 'number' ||
    (value.lastMode !== 'silent' && value.lastMode !== 'interactive') ||
    (value.lastTrigger !== 'relaunch' && value.lastTrigger !== 'quit')
  ) {
    return null;
  }
  return {
    targetVersion: value.targetVersion,
    fromVersion: value.fromVersion,
    firstAttemptAt: value.firstAttemptAt,
    lastAttemptAt: value.lastAttemptAt,
    attempts: value.attempts,
    lastMode: value.lastMode,
    lastTrigger: value.lastTrigger,
  };
}

/**
 * Call once at startup. A record whose `fromVersion` is the running version
 * means the last hand-off did not replace the app; the record is kept so
 * further failures keep counting. Any other running version (the update, or a
 * manual install of something else) settles the record and clears it.
 *
 * This can report `not-applied` early if the user reopens the app while the
 * installer is still working. That is accepted: the installer then closes the
 * app and finishes, and the next launch clears the record.
 */
export function resolvePreviousInstall(
  storage: InstallAttemptStorage,
  currentVersion: string,
): PreviousInstallOutcome {
  const raw = storage.read();
  if (raw == null) return { status: 'none' };

  const attempt = parseInstallAttempt(raw);
  if (!attempt) {
    storage.clear();
    return { status: 'none' };
  }
  if (attempt.fromVersion === currentVersion) {
    return { status: 'not-applied', attempt };
  }
  storage.clear();
  return { status: 'applied', attempt };
}

/** Call immediately before handing off to the installer. */
export function recordInstallHandoff(
  storage: InstallAttemptStorage,
  handoff: {
    targetVersion: string;
    fromVersion: string;
    mode: InstallMode;
    trigger: InstallTrigger;
    now: number;
  },
): UpdateInstallAttempt {
  const previous = parseInstallAttempt(storage.read());
  const continues = previous != null && previous.fromVersion === handoff.fromVersion;
  const attempt: UpdateInstallAttempt = {
    targetVersion: handoff.targetVersion,
    fromVersion: handoff.fromVersion,
    firstAttemptAt: continues ? previous.firstAttemptAt : handoff.now,
    lastAttemptAt: handoff.now,
    attempts: continues ? previous.attempts + 1 : 1,
    lastMode: handoff.mode,
    lastTrigger: handoff.trigger,
  };
  storage.write(attempt);
  return attempt;
}

/**
 * How to run the installer for a user-initiated relaunch.
 *
 * Silent until a hand-off from this installed version has failed. After that,
 * Windows runs the installer with its window, so its retry and error prompts
 * reach the user instead of being auto-cancelled. Other platforms have no
 * interactive installer to fall back to.
 */
export function chooseInstallMode(
  platform: NodeJS.Platform,
  failedAttempt: UpdateInstallAttempt | null,
): InstallMode {
  return platform === 'win32' && failedAttempt != null ? 'interactive' : 'silent';
}

/** Categorical analytics properties for a hand-off that did not take. */
export function describeInstallFailure(
  attempt: UpdateInstallAttempt,
  now: number,
): {
  install_mode: InstallMode;
  install_trigger: InstallTrigger;
  attempts: '1' | '2' | '3+';
  since_attempt: 'under_5m' | 'under_1h' | 'over_1h';
} {
  const elapsedMs = now - attempt.lastAttemptAt;
  return {
    install_mode: attempt.lastMode,
    install_trigger: attempt.lastTrigger,
    attempts: attempt.attempts >= 3 ? '3+' : attempt.attempts === 2 ? '2' : '1',
    // A launch within minutes of the hand-off can be a user reopening the app
    // while the installer is still running, not a failed install.
    since_attempt: elapsedMs < 5 * 60_000 ? 'under_5m' : elapsedMs < 60 * 60_000 ? 'under_1h' : 'over_1h',
  };
}
