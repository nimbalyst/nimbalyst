/**
 * Antigravity CLI account operations owned by main: `agy login` and the
 * shared `agy login --status` read.
 *
 * `agy login` waits on a browser round trip, so the child is owned until it
 * has actually terminated: on timeout or app quit it gets SIGTERM, then
 * SIGKILL after a grace period, and the single-flight guard holds until it is
 * gone so a retry can never leave two login processes running.
 *
 * `agy login --status` is shared across windows: one probe at a time, and a
 * result under AGY_LOGIN_STATUS_REUSE_MS old is reused. A completed sign-in
 * invalidates the cached result so the next read is fresh.
 */

import type { ChildProcess } from 'child_process';
import { scrubProviderApiKeys } from '@nimbalyst/runtime/ai/server/providerApiKeyScrub';
import type { AgyLoginStatus } from '@nimbalyst/runtime/ai/server/providers/geminiAntigravity/agyUsage';

export const AGY_LOGIN_WAIT_MS = 5 * 60 * 1000;
export const AGY_LOGIN_KILL_GRACE_MS = 5 * 1000;
export const AGY_LOGIN_STATUS_REUSE_MS = 5 * 1000;

export type AgyLoginResult = { success: boolean; error?: string };

/** The login child's environment: the final merge, then the provider-key scrub. */
export function buildAgyLoginEnv(baseEnv: NodeJS.ProcessEnv, enhancedPath: string): NodeJS.ProcessEnv {
  return scrubProviderApiKeys({ ...baseEnv, PATH: enhancedPath });
}

export interface AgyAccountDeps {
  cliPath: () => string | null;
  spawnLogin: (cliPath: string) => ChildProcess;
  killChild: (child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL') => void;
  readLoginStatus: () => Promise<AgyLoginStatus>;
}

interface ActiveLogin {
  result: Promise<AgyLoginResult>;
  /** Resolves once the child has terminated (or escalation gave up) and listeners are gone. */
  done: Promise<void>;
  settled: boolean;
  terminate: () => void;
}

export class AgyAccount {
  private active: ActiveLogin | null = null;
  private statusInFlight: { generation: number; promise: Promise<AgyLoginStatus> } | null = null;
  private cachedStatus: { generation: number; at: number; value: AgyLoginStatus } | null = null;
  private generation = 0;

  constructor(private readonly deps: AgyAccountDeps) {}

  isLoginActive(): boolean {
    return this.active !== null;
  }

  /** Run `agy login`, resolving when it exits, fails, or times out. One child at a time. */
  async login(): Promise<AgyLoginResult> {
    while (this.active) {
      if (!this.active.settled) return this.active.result;
      // The previous child is still being terminated; wait, then start fresh.
      await this.active.done;
    }
    const cliPath = this.deps.cliPath();
    if (!cliPath) return { success: false, error: 'The Antigravity CLI is not installed.' };
    let child: ChildProcess;
    try {
      child = this.deps.spawnLogin(cliPath);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }

    let resolveResult!: (r: AgyLoginResult) => void;
    let resolveDone!: () => void;
    const active: ActiveLogin = {
      result: new Promise<AgyLoginResult>((r) => (resolveResult = r)),
      done: new Promise<void>((r) => (resolveDone = r)),
      settled: false,
      terminate: () => {},
    };
    this.active = active;

    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;

    const settle = (result: AgyLoginResult) => {
      if (active.settled) return;
      active.settled = true;
      if (result.success) this.invalidateStatus();
      resolveResult(result);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      if (waitTimer) clearTimeout(waitTimer);
      if (killTimer) clearTimeout(killTimer);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
      if (this.active === active) this.active = null;
      resolveDone();
    };
    const onExit = (code: number | null) => {
      settle(code === 0 ? { success: true } : { success: false, error: `agy login exited with code ${code}` });
      finish();
    };
    const onError = (error: Error) => {
      settle({ success: false, error: error.message });
      finish();
    };
    const terminate = (reason: string) => {
      settle({ success: false, error: reason });
      if (finished || killTimer) return;
      try {
        this.deps.killChild(child, 'SIGTERM');
      } catch {
        /* escalation below */
      }
      killTimer = setTimeout(() => {
        try {
          this.deps.killChild(child, 'SIGKILL');
        } catch {
          /* nothing more to do */
        }
        // SIGKILL cannot be ignored; if no exit arrives, stop owning it anyway.
        killTimer = setTimeout(finish, 0);
      }, AGY_LOGIN_KILL_GRACE_MS);
    };
    active.terminate = () => terminate('Sign-in was cancelled.');

    child.on('exit', onExit);
    child.on('error', onError);
    waitTimer = setTimeout(() => terminate('Sign-in did not finish. Try again.'), AGY_LOGIN_WAIT_MS);
    return active.result;
  }

  /** Terminate a running login (app quit). */
  stop(): void {
    this.active?.terminate();
  }

  /** Shared, throttled `agy login --status`. */
  async loginStatus(): Promise<AgyLoginStatus> {
    const generation = this.generation;
    const cached = this.cachedStatus;
    if (cached && cached.generation === generation && Date.now() - cached.at < AGY_LOGIN_STATUS_REUSE_MS) {
      return cached.value;
    }
    const inFlight = this.statusInFlight;
    if (inFlight && inFlight.generation === generation) return inFlight.promise;
    const promise = (async () => {
      // One probe at a time: a stale in-flight probe finishes first.
      if (inFlight) await inFlight.promise.catch(() => undefined);
      let value: AgyLoginStatus;
      try {
        value = await this.deps.readLoginStatus();
      } catch {
        value = { signedIn: false };
      }
      if (generation === this.generation) this.cachedStatus = { generation, at: Date.now(), value };
      return value;
    })().finally(() => {
      if (this.statusInFlight?.promise === promise) this.statusInFlight = null;
    });
    this.statusInFlight = { generation, promise };
    return promise;
  }

  private invalidateStatus(): void {
    this.generation += 1;
    this.cachedStatus = null;
  }
}
