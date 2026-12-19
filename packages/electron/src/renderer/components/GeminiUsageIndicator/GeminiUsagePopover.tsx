/**
 * GeminiUsagePopover - Gemini account quota from the Antigravity CLI.
 *
 * One section per quota group agy reports ("Gemini Models", "Claude and GPT
 * models"), each with its weekly and 5-hour remaining quota and reset time.
 * Opening the popover asks main for a fresh read, which main throttles to one
 * `agy usage` run per minute.
 */

import React, { useEffect, RefObject } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import {
  geminiUsageAtom,
  bucketUtilization,
  utilizationColor,
  formatResetTime,
  type GeminiUsageBucket,
} from '../../store/atoms/geminiUsageAtoms';
import { toggleGutterItemHiddenAtom } from '../../store/atoms/appSettings';
import { useFloatingMenu, FloatingPortal } from '../../hooks/useFloatingMenu';
import { WeeklyUsageHistory } from '../UsageHistory/WeeklyUsageHistory';

interface GeminiUsagePopoverProps {
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}

const WINDOW_LABELS: Record<string, string> = { weekly: 'Weekly', '5h': '5-hour' };

const colorClasses: Record<string, { text: string; bar: string }> = {
  green: { text: 'text-green-500', bar: 'bg-green-500' },
  yellow: { text: 'text-yellow-500', bar: 'bg-yellow-500' },
  red: { text: 'text-red-500', bar: 'bg-red-500' },
};

const BucketRow: React.FC<{ bucket: GeminiUsageBucket }> = ({ bucket }) => {
  const utilization = bucketUtilization(bucket);
  const colors = colorClasses[utilizationColor(utilization)];
  const remaining = Math.round(bucket.remainingFraction * 100);
  return (
    <div className="gemini-usage-bucket mb-2.5 last:mb-0">
      <div className="flex justify-between items-baseline mb-1">
        <span className="text-[12px] text-nim">{WINDOW_LABELS[bucket.window] ?? bucket.name}</span>
        <span className={`text-[13px] font-semibold ${colors.text}`}>{remaining}% left</span>
      </div>
      <div className="h-1.5 bg-nim-tertiary rounded-full overflow-hidden mb-1">
        <div
          className={`h-full rounded-full transition-all duration-300 ${colors.bar}`}
          style={{ width: `${Math.min(utilization, 100)}%` }}
        />
      </div>
      <div className="flex items-center gap-1 text-[11px] text-nim-muted">
        <MaterialSymbol icon="schedule" size={12} className="opacity-70" />
        <span>Resets in {formatResetTime(bucket.resetsAt)}</span>
      </div>
    </div>
  );
};

export const GeminiUsagePopover: React.FC<GeminiUsagePopoverProps> = ({
  anchorRef,
  onClose,
  onRefresh,
}) => {
  const usage = useAtomValue(geminiUsageAtom);
  const toggleGutterItemHidden = useSetAtom(toggleGutterItemHiddenAtom);
  const [isRefreshing, setIsRefreshing] = React.useState(false);

  const menu = useFloatingMenu({
    placement: 'right-end',
    open: true,
    onOpenChange: (open) => { if (!open) onClose(); },
  });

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

  // Opening the popover is one of the two read triggers (the other is a
  // completed Gemini turn). Main throttles the read.
  useEffect(() => {
    void handleRefresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!usage) {
    return null;
  }

  const groups = usage.groups.filter((g) => g.buckets.length > 0);

  return (
    <FloatingPortal>
      <div
        ref={menu.refs.setFloating}
        style={menu.floatingStyles}
        {...menu.getFloatingProps()}
        className="gemini-usage-popover w-72 max-h-[80vh] bg-nim-secondary border border-nim rounded-lg shadow-lg z-50 overflow-y-auto"
        data-testid="gemini-usage-popover"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-nim">
          <div className="flex items-center gap-2">
            <span className="text-blue-500 flex items-center">
              <MaterialSymbol icon="gemini" size={18} />
            </span>
            <span className="text-[14px] font-semibold text-nim">Gemini Usage</span>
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

        <div className="px-4 py-3 select-text">
          {usage.error && (
            <div className={`text-[12px] text-nim-muted ${groups.length > 0 ? 'mb-3' : ''}`}>
              {usage.error}
            </div>
          )}
          {groups.map((group) => (
            <div key={group.name} className="gemini-usage-section mb-4 last:mb-0">
              <div className="text-[13px] font-semibold text-nim">{group.name}</div>
              {group.description && (
                <div className="text-[11px] text-nim-muted mb-2">{group.description}</div>
              )}
              {group.buckets.map((bucket) => (
                <BucketRow key={`${bucket.window}:${bucket.name}`} bucket={bucket} />
              ))}
            </div>
          ))}
        </div>

        <WeeklyUsageHistory history={usage.weeklyHistory} />

        <div className="px-4 py-2 border-t border-nim flex items-center justify-between">
          {usage.lastUpdated > 0 ? (
            <span className="text-[10px] text-nim-faint">
              Updated {formatLastUpdated(usage.lastUpdated)}
            </span>
          ) : <span />}
          <button
            onClick={() => {
              toggleGutterItemHidden({ id: 'gemini-usage', hidden: true });
              onClose();
            }}
            className="text-[11px] text-nim-muted hover:text-nim transition-colors"
          >
            Disable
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
