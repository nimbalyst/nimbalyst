/**
 * ClaudeUsagePopover - Detailed usage information popover
 *
 * Shows session (5-hour, when the plan has one) and weekly (7-day) usage with
 * progress bars and reset times.
 */

import React, { useEffect, RefObject } from 'react';
import { limitRatio, formatLimitRatio, LIMIT_RATIO_EXPLANATION } from '../limitRatio';
import { usageDaySegments, UsageDayDividers, UsageDayLabels } from '../usageDaySegments';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { ProviderIcon } from '@nimbalyst/runtime/ui/icons/ProviderIcons';
import {
  claudeUsageAtom,
  claudeUsageSessionColorAtom,
  claudeUsageWeeklyColorAtom,
  formatResetTime,
} from '../../store/atoms/claudeUsageAtoms';
import { toggleGutterItemHiddenAtom } from '../../store/atoms/appSettings';
import { useFloatingMenu, FloatingPortal } from '../../hooks/useFloatingMenu';
import { WeeklyUsageHistory } from '../UsageHistory/WeeklyUsageHistory';

interface ClaudeUsagePopoverProps {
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
  windowDurationMs: number; // Duration of the window in milliseconds
}

/**
 * Calculate the percentage of time elapsed in the current window.
 * Returns a value between 0-100.
 */
function calculateTimeElapsedPercent(resetsAt: string | null, windowDurationMs: number): number | null {
  if (!resetsAt || !Number.isFinite(windowDurationMs) || windowDurationMs <= 0) return null;

  const resetTime = new Date(resetsAt).getTime();
  if (!Number.isFinite(resetTime)) return null;
  const now = Date.now();
  const windowStartTime = resetTime - windowDurationMs;
  const elapsedMs = now - windowStartTime;

  // Clamp to 0-100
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
  const ratio = limitRatio(remainingMs > 0 && remainingMs <= windowDurationMs ? timeElapsedPercent : null, utilization);
  const daySegments = usageDaySegments(resetsAt, windowDurationMs, Date.now());
  const isOverPacing = timeElapsedPercent !== null && utilization > timeElapsedPercent;

  return (
    <div className="claude-usage-section mb-4 last:mb-0">
      <div className="flex justify-between items-baseline mb-1">
        <div>
          <div className="text-[13px] font-semibold text-nim">{title}</div>
          <div className="text-[11px] text-nim-muted">{subtitle}</div>
        </div>
        <div className={`text-[16px] font-semibold ${colors.text}`}>
          {Math.round(utilization)}%
          <span className="block text-[10px] font-normal text-right">used</span>
        </div>
      </div>
      <div className={`relative h-1.5 bg-nim-tertiary rounded-full overflow-hidden ${daySegments ? 'mb-0.5' : 'mb-1.5'}`}>
        {/* Usage fill bar */}
        <div
          className={`h-full rounded-full transition-all duration-300 ${colors.bar}`}
          style={{ width: `${Math.min(utilization, 100)}%` }}
        />
        {daySegments && <UsageDayDividers segments={daySegments} />}
        {/* Pace marker - vertical line showing where you "should be" based on time elapsed */}
        {timeElapsedPercent !== null && <div
          className={`absolute top-0 h-full w-0.5 transition-all duration-300 ${isOverPacing ? 'bg-red-400' : 'bg-nim-text-muted'}`}
          style={{ left: `${timeElapsedPercent}%` }}
          title={`${Math.round(timeElapsedPercent)}% of window elapsed`}
        />}
      </div>
      {daySegments && <UsageDayLabels segments={daySegments} />}
      {!windowExpired && <div className="text-[11px] text-nim-muted" title={LIMIT_RATIO_EXPLANATION}>Limit ratio: {formatLimitRatio(ratio)}</div>}
      <div className="flex items-center gap-1 text-[11px] text-nim-muted">
        <MaterialSymbol icon="schedule" size={12} className="opacity-70" />
        <span>Resets in {formatResetTime(resetsAt)}{timeElapsedPercent !== null && !windowExpired ? ` [${Math.round(timeElapsedPercent)}% passed]` : ''}</span>
      </div>
    </div>
  );
};

export const ClaudeUsagePopover: React.FC<ClaudeUsagePopoverProps> = ({
  anchorRef,
  onClose,
  onRefresh,
}) => {
  const usage = useAtomValue(claudeUsageAtom);
  const sessionColor = useAtomValue(claudeUsageSessionColorAtom);
  const weeklyColor = useAtomValue(claudeUsageWeeklyColorAtom);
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

  return (
    <FloatingPortal>
      <div
        ref={menu.refs.setFloating}
        style={menu.floatingStyles}
        {...menu.getFloatingProps()}
        className="claude-usage-popover w-60 bg-nim-secondary border border-nim rounded-lg shadow-lg z-50 overflow-y-auto"
        data-testid="claude-usage-popover"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-nim">
          <div className="flex items-center gap-2">
            <ProviderIcon provider="claude-code" size={18} className="shrink-0 text-amber-500" />
            <span className="text-[14px] font-semibold text-nim">Claude Usage</span>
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
              {/* Some plans have no 5-hour limit; the API sends five_hour: null */}
              {usage.fiveHour && (
                <UsageSection
                  title="Session"
                  subtitle="5-hour window"
                  utilization={usage.fiveHour.utilization}
                  resetsAt={usage.fiveHour.resetsAt}
                  color={sessionColor as 'green' | 'yellow' | 'red' | 'muted'}
                  windowDurationMs={5 * 60 * 60 * 1000} // 5 hours
                />
              )}
              <UsageSection
                title="Weekly"
                subtitle="7-day window"
                utilization={usage.sevenDay.utilization}
                resetsAt={usage.sevenDay.resetsAt}
                color={weeklyColor as 'green' | 'yellow' | 'red' | 'muted'}
                windowDurationMs={7 * 24 * 60 * 60 * 1000} // 7 days
              />
              {usage.weeklyModelLimits?.map((limit, index) => (
                <UsageSection
                  key={`${limit.model}-${index}`}
                  title={`${limit.model} (Weekly)`}
                  subtitle="7-day window"
                  utilization={limit.utilization}
                  resetsAt={limit.resetsAt}
                  color={limit.utilization >= 80 ? 'red' : limit.utilization >= 50 ? 'yellow' : 'green'}
                  windowDurationMs={7 * 24 * 60 * 60 * 1000}
                />
              ))}
              {usage.sevenDayOpus && usage.sevenDayOpus.utilization > 0 &&
                !usage.weeklyModelLimits?.some(limit => limit.model.toLowerCase() === 'opus') && (
                <UsageSection
                  title="Opus (Weekly)"
                  subtitle="7-day window"
                  utilization={usage.sevenDayOpus.utilization}
                  resetsAt={usage.sevenDayOpus.resetsAt}
                  color={
                    usage.sevenDayOpus.utilization >= 80
                      ? 'red'
                      : usage.sevenDayOpus.utilization >= 50
                        ? 'yellow'
                        : 'green'
                  }
                  windowDurationMs={7 * 24 * 60 * 60 * 1000} // 7 days
                />
              )}
            </>
          )}
        </div>

        <WeeklyUsageHistory history={usage.weeklyHistory} />

        {/* Footer */}
        <div className="px-4 py-2 border-t border-nim flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            {usage.lastUpdated && (
              <span className="text-[10px] text-nim-faint">
                Updated {formatLastUpdated(usage.lastUpdated)}
              </span>
            )}
            <button
              onClick={() => {
                toggleGutterItemHidden({ id: 'claude-usage', hidden: true });
                onClose();
              }}
              className="text-[11px] text-nim-muted hover:text-nim transition-colors"
            >
              Disable
            </button>
          </div>
          <button
            onClick={() => window.electronAPI.openExternal('https://status.anthropic.com')}
            className="flex items-center gap-1 text-[11px] text-nim-muted hover:text-nim transition-colors"
          >
            <MaterialSymbol icon="open_in_new" size={12} />
            <span>Anthropic Status Page</span>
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
