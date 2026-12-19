/**
 * How main asks the built-in Run Manager to describe and run a dashboard collector.
 *
 * Ordering rules (review R3):
 * - A run's cancellation signal is checked after every await of the start path (trust,
 *   module resolution, project path, module start) and immediately before the request.
 *   A withdrawn run sends nothing.
 * - Withdrawing a run that was sent always sends `host_cancel_run` for its `runId`, to the
 *   module that is already running. Cancelling needs neither trust nor enablement and
 *   never starts or restarts the module. Run Manager also honors a cancel that arrives
 *   before the run registered.
 *
 * Dependencies are injected so this boundary is tested without Electron.
 */
import { randomUUID } from 'node:crypto';
import type { DashboardCollectorConsent } from './dashboardGrantStore';
import type { CollectorRunResult, DescribeResult } from './dashboardCollector';

export interface RunManagerClientDeps {
  /** Why collectors cannot run on this platform at all, or null. Checked before anything else. */
  unavailableReason: () => string | null;
  enabled: () => boolean;
  trusted: (workspacePath: string) => Promise<boolean>;
  /** The built-in Run Manager module, or null when it is not installed. */
  resolveModule: () => Promise<{ extensionId: string; moduleId: string; start: (projectPath: string) => Promise<{ status: string }> } | null>;
  projectPath: (workspacePath: string) => Promise<string>;
  /** The module is already running for this project (looked up, never started). */
  runningModule: (projectPath: string) => boolean;
  request: (projectPath: string, method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
}

/** Slack over the run's own deadline for Run Manager to stop it and answer. */
const RUN_ANSWER_SLACK_MS = 20_000;
const WITHDRAWN = 'The collector run was withdrawn.';

type Sent<T> = { ok: true; value: T } | { ok: false; message: string };

export function createRunManagerClient(deps: RunManagerClientDeps) {
  /** The start path: every gate a new request needs, with the signal checked after each await. */
  async function send<T>(workspacePath: string, method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Sent<T>> {
    const unavailable = deps.unavailableReason();
    if (unavailable) return { ok: false, message: unavailable };
    const withdrawn = () => !!signal?.aborted;
    if (withdrawn()) return { ok: false, message: WITHDRAWN };
    if (!deps.enabled()) return { ok: false, message: 'The Run Manager extension is turned off.' };
    if (!(await deps.trusted(workspacePath))) return { ok: false, message: 'Trust this project to run collectors.' };
    if (withdrawn()) return { ok: false, message: WITHDRAWN };
    const module = await deps.resolveModule();
    if (withdrawn()) return { ok: false, message: WITHDRAWN };
    if (!module) return { ok: false, message: 'Run Manager is not installed.' };
    const projectPath = await deps.projectPath(workspacePath);
    if (withdrawn()) return { ok: false, message: WITHDRAWN };
    const state = await module.start(projectPath);
    if (withdrawn()) return { ok: false, message: WITHDRAWN };
    if (state.status !== 'running') return { ok: false, message: `Run Manager is not running (${state.status}).` };
    try {
      return { ok: true, value: (await deps.request(projectPath, method, params, timeoutMs)) as T };
    } catch (error) {
      return { ok: false, message: `Run Manager failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** Withdraw `runId`: only to a module that is already running, with no trust or enablement gate. */
  async function cancel(workspacePath: string, runId: string): Promise<void> {
    const projectPath = await deps.projectPath(workspacePath);
    if (!deps.runningModule(projectPath)) return; // Gone: the host stopped its commands with it.
    await deps.request(projectPath, 'host_cancel_run', { runId }, 10_000);
  }

  return {
    async describe(workspacePath: string, runTarget: string): Promise<DescribeResult> {
      const result = await send<DescribeResult>(workspacePath, 'host_describe_target', { id: runTarget }, 15_000);
      if (!result.ok) return result;
      const value = result.value;
      return value && typeof value === 'object' && 'ok' in value ? value : { ok: false, message: 'Run Manager gave no answer.' };
    },

    async run(workspacePath: string, consent: DashboardCollectorConsent, signal: AbortSignal): Promise<CollectorRunResult> {
      const runId = randomUUID();
      // Withdrawal before dispatch: the start path refuses on its own. From dispatch on, or if the
      // request is already on its way, Run Manager gets the cancel; it also honors a cancel that
      // arrives before the run registered, and ignores one for a run that never comes.
      const onAbort = () => {
        void cancel(workspacePath, runId).catch(error => console.error('[dashboards] collector cancel failed:', error));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const result = await send<{ status?: string; message?: string; logs?: string }>(workspacePath, 'host_run_once', {
          id: consent.runTarget, command: consent.command, cwd: consent.cwd, env: consent.env, timeoutMs: consent.timeoutMs, runId,
        }, consent.timeoutMs + RUN_ANSWER_SLACK_MS, signal);
        if (!result.ok) return result;
        const { status, message, logs } = result.value ?? {};
        const output = typeof logs === 'string' && logs ? { output: logs } : {};
        if (status === 'succeeded') return { ok: true };
        if (status === 'cancelled') return { ok: false, message: WITHDRAWN };
        if (status === 'timed-out') return { ok: false, message: message ?? 'The collector did not finish in time and was stopped.', ...output };
        if (status === 'changed') return { ok: false, message: `${message ?? 'The collector changed.'} Review access again to run it.` };
        return { ok: false, message: message ?? 'The collector failed.', ...output };
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

export type RunManagerClient = ReturnType<typeof createRunManagerClient>;
