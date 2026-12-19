/**
 * Dashboard collectors: a source entry in the local `connections.json` may name a
 * Run Manager target (`runTarget`). Refresh then runs that target to completion
 * before rereading the report. The page never starts anything; only host Refresh,
 * Refresh all and the approved visible-only schedule do.
 *
 * Consent binds the target id and its exact command, cwd and env from
 * `.nimbalyst/run.json`, as shown in the review. A change to any of them refuses
 * the run until the user reviews again. The script's contents are not bound: like
 * a Runs panel start, the collector is the user's own project code.
 */
export const RUN_TARGET_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DEFAULT_COLLECTOR_TIMEOUT_MS = 120_000;
export const MAX_COLLECTOR_TIMEOUT_MS = 600_000;

export interface DescribedRunTarget {
  id: string;
  name: string;
  command: string;
  cwd: string | null;
  env: Record<string, string>;
}

export type DescribeResult = { ok: true; target: DescribedRunTarget } | { ok: false; message: string };
/** `output`: the latest run's bounded output, when it did not succeed. */
export type CollectorRunResult = { ok: true } | { ok: false; message: string; output?: string };

export function collectorTimeoutMs(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return DEFAULT_COLLECTOR_TIMEOUT_MS;
  return Math.min(Math.round(seconds * 1000), MAX_COLLECTOR_TIMEOUT_MS);
}

export function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const sorted = (env: Record<string, string>) => JSON.stringify(Object.entries(env).sort(([x], [y]) => x.localeCompare(y)));
  return sorted(a) === sorted(b);
}
