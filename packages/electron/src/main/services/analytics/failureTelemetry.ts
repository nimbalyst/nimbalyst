/**
 * Events for failures that used to reach only the local log: a provider that
 * never started, a dead window, an uncaught main-process error, an extension
 * or MCP server that did not come up.
 *
 * Every property is a fixed category, number or boolean. Each signature is
 * reported a bounded number of times per app run, because the failures that
 * matter most here are the ones that repeat. Nothing in this file may throw:
 * callers are already handling a failure.
 */
import { AnalyticsService } from './AnalyticsService';
import { toStableAnalyticsCategory } from '../../../shared/analytics/eventContract';
import { extensionFailureProperties, type ExtensionFailureInput } from '../../../shared/analytics/extensionFailure';
import { classifyFailure } from '../../../shared/analytics/failureCause';
import { bundleLocation, safeErrorCode, safeErrorName } from '../../../shared/analytics/bundleLocation';

const reported = new Map<string, number>();
const MAX_SIGNATURES = 200;

function warnNotReported(error: unknown): void {
  try {
    console.warn('[failure telemetry] Could not report a failure:', error);
  } catch {
    // A broken stderr pipe makes console throw (#502).
  }
}

function report(send: () => void, signature: string, limit = 1): void {
  try {
    const count = reported.get(signature) ?? 0;
    if (count >= limit || (count === 0 && reported.size >= MAX_SIGNATURES)) return;
    reported.set(signature, count + 1);
    send();
  } catch (error) {
    warnNotReported(error);
  }
}

function failureProperties(error: unknown): { errorCategory: string; httpStatus?: number } {
  const { cause, httpStatus } = classifyFailure(error);
  return { errorCategory: cause, ...(httpStatus !== undefined && { httpStatus }) };
}

export type ProviderStartStage = 'initialize' | 'cli_not_installed' | 'cli_launch';

/** Not limited per run: like `ai_request_failed`, one event is one lost prompt. */
export function trackProviderStartFailed(provider: string, stage: ProviderStartStage, error: unknown): void {
  try {
    AnalyticsService.getInstance().sendEvent('ai_provider_start_failed', {
      provider: toStableAnalyticsCategory(provider),
      stage,
      ...(stage === 'cli_not_installed' ? { errorCategory: 'cli_missing' } : failureProperties(error)),
    });
  } catch (sendError) {
    warnNotReported(sendError);
  }
}

export function trackMainProcessError(error: unknown): void {
  const properties = {
    errorCategory: safeErrorName(error),
    errorCode: safeErrorCode(error),
    ...bundleLocation(error instanceof Error ? error.stack : undefined),
    uptimeBucket: uptimeBucket(process.uptime()),
  };
  const { errorCategory, errorCode, errorSource, errorLine } = properties;
  report(
    () => AnalyticsService.getInstance().sendEvent('main_process_error', properties),
    ['main', errorCategory, errorCode, errorSource, errorLine].join(':'),
  );
}

export function uptimeBucket(seconds: number): string {
  if (seconds < 60) return 'under_1m';
  if (seconds < 600) return 'under_10m';
  if (seconds < 3600) return 'under_1h';
  return 'over_1h';
}

export type AnalyticsWindowKind = 'main' | 'menu_bar_island';

export function trackWindowProcessGone(window: AnalyticsWindowKind, details: { reason?: string; exitCode?: number } | undefined): void {
  const reason = toStableAnalyticsCategory(details?.reason);
  if (reason === 'clean-exit') return;
  report(
    () => AnalyticsService.getInstance().sendEvent('window_process_gone', {
      window,
      reason,
      exitCode: typeof details?.exitCode === 'number' ? details.exitCode : -1,
      crashNumber: reported.get(`gone:${window}:${reason}`) ?? 1,
      uptimeBucket: uptimeBucket(process.uptime()),
    }),
    `gone:${window}:${reason}`,
    // Repeats are reported up to a point: a crash loop differs from one crash.
    5,
  );
}

export function trackWindowUnresponsive(window: AnalyticsWindowKind): void {
  report(
    () => AnalyticsService.getInstance().sendEvent('window_unresponsive', { window, uptimeBucket: uptimeBucket(process.uptime()) }),
    `unresponsive:${window}`,
    5,
  );
}

export function trackExtensionStartFailed(input: ExtensionFailureInput): void {
  report(
    () => AnalyticsService.getInstance().sendEvent('extension_start_failed', extensionFailureProperties(input)),
    // The real id stays in this map, so two third-party extensions both count.
    `extension:${input.extensionId}:${input.runtime}:${input.phase}`,
  );
}

export function trackMcpServerStartFailed(provider: string, server: { name: string; scope?: string; error?: string }): void {
  const serverKind = /^nimbalyst(?:-|$)/.test(server.name) ? 'nimbalyst'
    : server.scope === 'claudeai' ? 'claude_connector'
    : 'user';
  report(
    () => AnalyticsService.getInstance().sendEvent('mcp_server_start_failed', {
      provider: toStableAnalyticsCategory(provider),
      serverKind,
      ...failureProperties(server.error),
    }),
    `mcp:${provider}:${server.name}`,
  );
}

export function resetFailureTelemetryForTests(): void {
  reported.clear();
}
