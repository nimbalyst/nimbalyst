/**
 * CodexUsagePopover - Detailed Codex usage information popover
 *
 * Shows the account's current duration-labelled usage windows and reset times.
 */

import React, { useEffect, RefObject } from 'react';
import { limitRatio, formatLimitRatio, LIMIT_RATIO_EXPLANATION } from '../limitRatio';
import { usageDaySegments, UsageDayDividers, UsageDayLabels } from '../usageDaySegments';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import {
  codexUsageColor,
  codexUsageAtom,
  formatCodexWindowLabel,
  formatCodexWindowSubtitle,
  formatResetTime,
  getCodexUsageWindows,
} from '../../store/atoms/codexUsageAtoms';
import { toggleGutterItemHiddenAtom } from '../../store/atoms/appSettings';
import { useFloatingMenu, FloatingPortal } from '../../hooks/useFloatingMenu';
import { WeeklyUsageHistory } from '../UsageHistory/WeeklyUsageHistory';

interface CodexUsagePopoverProps {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}

interface UsageSectionProps {
  title: string;
  subtitle: string;
  utilization: number;
  resetsAt: string | null;
  color: 'green' | 'yellow' | 'red' | 'muted';
  windowDurationMs: number | null;
}

function calculateTimeElapsedPercent(resetsAt: string | null, windowDurationMs: number | null): number | null {
  if (!resetsAt || !Number.isFinite(windowDurationMs) || !windowDurationMs || windowDurationMs <= 0) return null;

  const resetTime = new Date(resetsAt).getTime();
  if (!Number.isFinite(resetTime)) return null;
  const now = Date.now();
  const windowStartTime = resetTime - windowDurationMs;
  const elapsedMs = now - windowStartTime;

  const percent = (elapsedMs / windowDurationMs) * 100;
  return Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
}

const UsageSection: React.FC<UsageSectionProps> = ({
  title,
  subtitle,
  utilization,
  resetsAt,
  color,
  windowDurationMs,
}) => {
  const colorClasses: Record<string, { text: string; bar: string }> = {
    green: { text: 'text-green-500', bar: 'bg-green-500' },
    yellow: { text: 'text-yellow-500', bar: 'bg-yellow-500' },
    red: { text: 'text-red-500', bar: 'bg-red-500' },
    muted: { text: 'text-nim-muted', bar: 'bg-nim-muted' },
  };

  const colors = colorClasses[color] || colorClasses.muted;
  const timeElapsedPercent = calculateTimeElapsedPercent(resetsAt, windowDurationMs);
  const remainingMs = resetsAt ? Date.parse(resetsAt) - Date.now() : NaN;
  // A reset time in the past means the window has rolled over and the data is stale,
  // so the elapsed suffix and ratio would describe a window that no longer exists.
  const windowExpired = remainingMs <= 0;
  const ratio = limitRatio(windowDurationMs !== null && remainingMs > 0 && remainingMs <= windowDurationMs ? timeElapsedPercent : null, utilization);
  const daySegments = usageDaySegments(resetsAt, windowDurationMs, Date.now());
  const isOverPacing = timeElapsedPercent !== null && utilization > timeElapsedPercent;

  return (
    <div className="codex-usage-section mb-3 last:mb-0">
      <div className="flex justify-between items-baseline gap-3 mb-1.5">
        <div className="min-w-0 text-[12px] leading-4 font-medium text-nim break-words">{title}</div>
        <div className={`shrink-0 text-[14px] leading-5 tabular-nums font-semibold ${colors.text}`}>
          {Math.round(utilization)}%
        </div>
      </div>
      <div className={`relative h-1.5 bg-nim-tertiary rounded-full overflow-hidden ${daySegments ? 'mb-0.5' : 'mb-1.5'}`}>
        <div
          className={`h-full rounded-full transition-all duration-300 ${colors.bar}`}
          style={{ width: `${Math.min(utilization, 100)}%` }}
        />
        {daySegments && <UsageDayDividers segments={daySegments} />}
        {timeElapsedPercent !== null && (
          <div
            className={`absolute top-0 h-full w-0.5 transition-all duration-300 ${isOverPacing ? 'bg-red-400' : 'bg-nim-text-muted'}`}
            style={{ left: `${timeElapsedPercent}%` }}
            title={`${Math.round(timeElapsedPercent)}% of window elapsed`}
          />
        )}
      </div>
      {daySegments && <UsageDayLabels segments={daySegments} />}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] leading-4 text-nim-muted">
        <span>{subtitle}</span>
        <span className="flex items-center gap-1">
          <MaterialSymbol icon="schedule" size={12} className="shrink-0 opacity-70" />
          <span>{resetsAt ? `Resets in ${formatResetTime(resetsAt)}${timeElapsedPercent !== null && !windowExpired ? ` [${Math.round(timeElapsedPercent)}% passed]` : ''}` : 'Reset time unavailable'}</span>
        </span>
      </div>
      {!windowExpired && <div className="text-[11px] text-nim-muted" title={LIMIT_RATIO_EXPLANATION}>Limit ratio: {formatLimitRatio(ratio)}</div>}
    </div>
  );
};

export const CodexUsagePopover: React.FC<CodexUsagePopoverProps> = ({
  anchorRef,
  onClose,
  onRefresh,
}) => {
  const usage = useAtomValue(codexUsageAtom);
  const toggleGutterItemHidden = useSetAtom(toggleGutterItemHiddenAtom);
  const [isRefreshing, setIsRefreshing] = React.useState(false);

  const menu = useFloatingMenu({
    placement: 'right-end',
    open: true,
    onOpenChange: (open) => { if (!open) onClose(); },
  });

  // Set the anchor element as the position reference
  useEffect(() => {
    if (anchorRef.current) {
      menu.refs.setReference(anchorRef.current);
    }
  }, [anchorRef, menu.refs]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setIsRefreshing(false);
    }
  };

  if (!usage) {
    return null;
  }

  const limitsAvailable = usage.limitsAvailable ?? true;
  const windowEntries = getCodexUsageWindows(usage);

  return (
    <FloatingPortal>
      <div
        ref={menu.refs.setFloating}
        style={menu.floatingStyles}
        {...menu.getFloatingProps()}
        className="codex-usage-popover w-80 max-w-[calc(100vw-16px)] bg-nim-secondary border border-nim rounded-lg shadow-lg z-50 overflow-y-auto"
        data-testid="codex-usage-popover"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-nim">
          <div className="flex items-center gap-2">
            {/* OpenAI-style icon */}
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="currentColor"
              className="text-emerald-500"
            >
              <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
            </svg>
            <span className="text-[13px] leading-5 font-semibold text-nim">Codex Usage</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="p-1 rounded hover:bg-nim-tertiary text-nim-muted hover:text-nim transition-colors disabled:opacity-50"
              aria-label="Refresh usage"
            >
              <MaterialSymbol icon="refresh" size={14} className={isRefreshing ? 'animate-spin' : ''} />
            </button>
            <button
              onClick={onClose}
              className="p-1 rounded hover:bg-nim-tertiary text-nim-muted hover:text-nim transition-colors"
              aria-label="Close"
            >
              <MaterialSymbol icon="close" size={14} />
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="px-4 py-3">
          {usage.error ? (
            <div className="text-[13px] text-nim-error">{usage.error}</div>
          ) : (
            <>
              {!limitsAvailable && windowEntries.length === 0 && (
                <div className="mb-3 text-[12px] text-nim-muted">
                  Usage detected, but Codex limits are unavailable in recent session data.
                </div>
              )}
              {windowEntries.map(({ limit, window }) => {
                const durationLabel = formatCodexWindowLabel(window);
                const title = limit.name ? `${limit.name} · ${durationLabel}` : durationLabel;
                return (
                  <UsageSection
                    key={`${limit.id}:${window.slot}`}
                    title={title}
                    subtitle={formatCodexWindowSubtitle(window)}
                    utilization={window.usedPercent}
                    resetsAt={window.resetsAt}
                    color={codexUsageColor(window.usedPercent)}
                    windowDurationMs={window.windowDurationMins === null
                      ? null
                      : window.windowDurationMins * 60 * 1000}
                  />
                );
              })}
              {(usage.rateLimitResetCredits?.availableCount ?? 0) > 0 && (
                <div className="mb-3 last:mb-0 rounded-md bg-nim-tertiary px-3 py-2 text-[11px] leading-4 text-nim-muted">
                  <span className="font-semibold text-nim">
                    {usage.rateLimitResetCredits?.availableCount} full reset{usage.rateLimitResetCredits?.availableCount === 1 ? '' : 's'} available
                  </span>
                  <div className="mt-0.5">Redeem from Codex account usage when needed.</div>
                </div>
              )}
            </>
          )}
        </div>

        <WeeklyUsageHistory history={usage.weeklyHistory} />

        {/* Footer */}
        <div className="px-4 py-2 border-t border-nim flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            {usage.lastUpdated && (
              <span className="text-[11px] text-nim-faint">
                Updated {formatLastUpdated(usage.lastUpdated)}
              </span>
            )}
            <button
              onClick={() => {
                toggleGutterItemHidden({ id: 'codex-usage', hidden: true });
                onClose();
              }}
              className="text-[11px] text-nim-muted hover:text-nim transition-colors"
            >
              Disable
            </button>
          </div>
          <button
            onClick={() => window.electronAPI.openExternal('https://status.openai.com')}
            className="flex items-center gap-1 text-[11px] text-nim-muted hover:text-nim transition-colors"
          >
            <MaterialSymbol icon="open_in_new" size={12} />
            <span>OpenAI Status Page</span>
          </button>
        </div>
      </div>
    </FloatingPortal>
  );
};

function formatLastUpdated(timestamp: number): string {
  const now = Date.now();
  const diffMs = now - timestamp;
  const diffSeconds = Math.floor(diffMs / 1000);
  const diffMinutes = Math.floor(diffSeconds / 60);

  if (diffSeconds < 60) {
    return 'just now';
  }
  if (diffMinutes < 60) {
    return `${diffMinutes} minute${diffMinutes === 1 ? '' : 's'} ago`;
  }
  const diffHours = Math.floor(diffMinutes / 60);
  return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
}
