// @vitest-environment node
import { describe, it, expect } from 'vitest';

import {
  chooseInstallMode,
  describeInstallFailure,
  recordInstallHandoff,
  resolvePreviousInstall,
  type InstallAttemptStorage,
} from '../updateInstallAttempt';

// Edge cases of the hand-off record behind #2059. The main scenario (silent
// install leaves the old version, next relaunch shows the installer) runs
// through the real service in autoUpdater.channelPolicy.test.ts.

function memoryStorage(initial?: unknown): InstallAttemptStorage & { value: unknown } {
  const storage = {
    value: initial,
    read: () => storage.value,
    write: (attempt: unknown) => {
      storage.value = attempt;
    },
    clear: () => {
      storage.value = undefined;
    },
  };
  return storage;
}

const T0 = Date.UTC(2026, 10, 30, 17, 0, 0);

describe('update install hand-off tracking', () => {
  it('clears the record once the app is running a different version', () => {
    const storage = memoryStorage();
    recordInstallHandoff(storage, {
      targetVersion: '0.84.5',
      fromVersion: '0.83.0',
      mode: 'silent',
      trigger: 'quit',
      now: T0,
    });

    expect(resolvePreviousInstall(storage, '0.84.5').status).toBe('applied');
    expect(storage.value).toBeUndefined();
    expect(resolvePreviousInstall(storage, '0.84.5')).toEqual({ status: 'none' });
  });

  it('keeps counting when a newer release replaces the one that failed to install', () => {
    const storage = memoryStorage();
    recordInstallHandoff(storage, { targetVersion: '0.84.5', fromVersion: '0.83.0', mode: 'silent', trigger: 'quit', now: T0 });
    const next = recordInstallHandoff(storage, {
      targetVersion: '0.84.6',
      fromVersion: '0.83.0',
      mode: 'silent',
      trigger: 'quit',
      now: T0 + 1000,
    });
    expect(next).toMatchObject({ targetVersion: '0.84.6', attempts: 2 });
  });

  it('starts a fresh count for a hand-off from a different installed version', () => {
    const storage = memoryStorage();
    recordInstallHandoff(storage, { targetVersion: '0.84.5', fromVersion: '0.83.0', mode: 'silent', trigger: 'quit', now: T0 });
    const next = recordInstallHandoff(storage, {
      targetVersion: '0.85.0',
      fromVersion: '0.84.5',
      mode: 'silent',
      trigger: 'relaunch',
      now: T0 + 1000,
    });
    expect(next).toMatchObject({ fromVersion: '0.84.5', attempts: 1, firstAttemptAt: T0 + 1000 });
  });

  it('discards a stored value it cannot read instead of reporting a failed install', () => {
    const storage = memoryStorage({ targetVersion: 42, attempts: 'many' });
    expect(resolvePreviousInstall(storage, '0.83.0')).toEqual({ status: 'none' });
    expect(storage.value).toBeUndefined();
  });

  it('only shows the installer on Windows, where the silent run hides its own prompts', () => {
    const storage = memoryStorage();
    const attempt = recordInstallHandoff(storage, {
      targetVersion: '0.84.5',
      fromVersion: '0.83.0',
      mode: 'silent',
      trigger: 'relaunch',
      now: T0,
    });
    expect(chooseInstallMode('darwin', attempt)).toBe('silent');
    expect(chooseInstallMode('linux', attempt)).toBe('silent');
  });

  it('buckets the failure for analytics without sending raw counts or times', () => {
    const storage = memoryStorage();
    recordInstallHandoff(storage, { targetVersion: '0.84.5', fromVersion: '0.83.0', mode: 'silent', trigger: 'quit', now: T0 });
    recordInstallHandoff(storage, { targetVersion: '0.84.5', fromVersion: '0.83.0', mode: 'silent', trigger: 'quit', now: T0 + 1000 });
    const attempt = recordInstallHandoff(storage, {
      targetVersion: '0.84.5',
      fromVersion: '0.83.0',
      mode: 'interactive',
      trigger: 'relaunch',
      now: T0 + 2000,
    });

    expect(describeInstallFailure(attempt, T0 + 2000 + 30_000)).toEqual({
      install_mode: 'interactive',
      install_trigger: 'relaunch',
      attempts: '3+',
      since_attempt: 'under_5m',
    });
    expect(describeInstallFailure(attempt, T0 + 2000 + 20 * 60_000).since_attempt).toBe('under_1h');
    expect(describeInstallFailure(attempt, T0 + 2000 + 3 * 3_600_000).since_attempt).toBe('over_1h');
  });
});
