/**
 * UsagePopover - usage detail for one provider: every meter with its pace
 * marker, reset time and limit ratio, grouped under its quota group when it
 * has one, then provider-only detail, weekly history, and the footer.
 */

import React, { useEffect, RefObject } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { ProviderIcon } from '@nimbalyst/runtime/ui/icons/ProviderIcons';
import { limitRatio, formatLimitRatio, LIMIT_RATIO_EXPLANATION } from '../limitRatio';
import {
  formatLastUpdated,
  formatResetTime,
  providerUsageAtom,
  timeElapsedPercent,
} from '../../store/atoms/providerUsageAtoms';
import { toggleGutterItemHiddenAtom } from '../../store/atoms/appSettings';
import { useFloatingMenu, FloatingPortal } from '../../hooks/useFloatingMenu';
import { WeeklyUsageHistory } from '../UsageHistory/WeeklyUsageHistory';
import { usageColor, type UsageMeter, type UsageMeterGroup, type UsageProviderId } from '../../../shared/providerUsage';
import { USAGE_PROVIDER_UI } from './usageProviders';

interface UsagePopoverProps {
  provider: UsageProviderId;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}

const COLOR_CLASSES: Record<'green' | 'yellow' | 'red', { text: string; bar: string }> = {
  green: { text: 'text-green-500', bar: 'bg-green-500' },
  yellow: { text: 'text-yellow-500', bar: 'bg-yellow-500' },
  red: { text: 'text-red-500', bar: 'bg-red-500' },
};

export const UsageMeterRow: React.FC<{ meter: UsageMeter }> = ({ meter }) => {
  const { utilization, resetsAt, windowMs } = meter;
  const colors = COLOR_CLASSES[usageColor(utilization)];
  const elapsed = timeElapsedPercent(resetsAt, windowMs);
  const remainingMs = resetsAt ? Date.parse(resetsAt) - Date.now() : NaN;
  // A reset time in the past means the window has rolled over and the data is stale,
  // so the elapsed suffix and ratio would describe a window that no longer exists.
  const windowExpired = remainingMs <= 0;
  const ratio = limitRatio(windowMs !== null && remainingMs > 0 && remainingMs <= windowMs ? elapsed : null, utilization);
  const isOverPacing = elapsed !== null && utilization > elapsed;

  return (
    <div className="usage-meter mb-3 last:mb-0" data-meter-id={meter.id}>
      <div className="flex justify-between items-baseline gap-3 mb-1.5">
        <div className="min-w-0 text-[12px] leading-4 font-medium text-nim break-words">{meter.label}</div>
        <div className={`shrink-0 text-[14px] leading-5 tabular-nums font-semibold ${colors.text}`}>
          {meter.showRemaining ? `${Math.round(100 - utilization)}% left` : `${Math.round(utilization)}%`}
        </div>
      </div>
      <div className="relative h-1.5 bg-nim-tertiary rounded-full overflow-hidden mb-1.5">
        <div
          className={`h-full rounded-full transition-all duration-300 ${colors.bar}`}
          style={{ width: `${Math.min(utilization, 100)}%` }}
        />
        {/* Pace marker: where usage would be if spread evenly across the window */}
        {elapsed !== null && (
          <div
            className={`absolute top-0 h-full w-0.5 transition-all duration-300 ${isOverPacing ? 'bg-red-400' : 'bg-nim-text-muted'}`}
            style={{ left: `${elapsed}%` }}
            title={`${Math.round(elapsed)}% of window elapsed`}
          />
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] leading-4 text-nim-muted">
        {meter.subtitle && <span>{meter.subtitle}</span>}
        <span className="flex items-center gap-1">
          <MaterialSymbol icon="schedule" size={12} className="shrink-0 opacity-70" />
          <span>{resetsAt ? `Resets in ${formatResetTime(resetsAt)}${elapsed !== null && !windowExpired ? ` [${Math.round(elapsed)}% passed]` : ''}` : 'Reset time unavailable'}</span>
        </span>
      </div>
      {!windowExpired && <div className="text-[11px] text-nim-muted" title={LIMIT_RATIO_EXPLANATION}>Limit ratio: {formatLimitRatio(ratio)}</div>}
    </div>
  );
};

/** Consecutive meters with the same group name share one heading. */
function groupMeters(meters: UsageMeter[]): Array<{ group?: UsageMeterGroup; meters: UsageMeter[] }> {
  const sections: Array<{ group?: UsageMeterGroup; meters: UsageMeter[] }> = [];
  for (const meter of meters) {
    const last = sections[sections.length - 1];
    if (last && last.group?.name === meter.group?.name) last.meters.push(meter);
    else sections.push({ group: meter.group, meters: [meter] });
  }
  return sections;
}

export const UsagePopover: React.FC<UsagePopoverProps> = ({ provider, anchorRef, onClose, onRefresh }) => {
  const ui = USAGE_PROVIDER_UI[provider];
  const snapshot = useAtomValue(providerUsageAtom(provider));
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

  // Providers without a poll read when the popover opens; main throttles the read.
  useEffect(() => {
    if (ui.refreshOnOpen) void handleRefresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!snapshot) {
    return null;
  }

  const meters = snapshot.meters.filter(meter => !meter.hidden);
  const Extras = ui.Extras;

  return (
    <FloatingPortal>
      <div
        ref={menu.refs.setFloating}
        style={menu.floatingStyles}
        {...menu.getFloatingProps()}
        className="usage-popover w-72 max-w-[calc(100vw-16px)] max-h-[80vh] bg-nim-secondary border border-nim rounded-lg shadow-lg z-50 overflow-y-auto"
        data-testid={`${ui.gutterItemId}-popover`}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-nim">
          <div className="flex items-center gap-2">
            <ProviderIcon provider={ui.icon.provider} size={18} className={`shrink-0 ${ui.icon.className}`} />
            <span className="text-[14px] font-semibold text-nim">{ui.displayName} Usage</span>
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
          {snapshot.error && meters.length === 0 ? (
            <>
              <div className="text-[13px] text-nim-error">{snapshot.error}</div>
              {/* Provider detail can carry recovery for the error, so it renders here too. */}
              {Extras && <Extras snapshot={snapshot} />}
            </>
          ) : (
            <>
              {/* Stale meters kept after a failed read: say why they may be old. */}
              {snapshot.error && <div className="mb-3 text-[12px] text-nim-muted">{snapshot.error}</div>}
              {snapshot.notice && <div className="mb-3 text-[12px] text-nim-muted">{snapshot.notice}</div>}
              {groupMeters(meters).map((section, index) => (
                <div key={section.group?.name ?? `ungrouped-${index}`} className="usage-meter-group mb-4 last:mb-0">
                  {section.group && (
                    <>
                      <div className="text-[13px] font-semibold text-nim">{section.group.name}</div>
                      {section.group.description && (
                        <div className="text-[11px] text-nim-muted mb-2">{section.group.description}</div>
                      )}
                    </>
                  )}
                  {section.meters.map(meter => <UsageMeterRow key={meter.id} meter={meter} />)}
                </div>
              ))}
              {Extras && <Extras snapshot={snapshot} />}
            </>
          )}
        </div>

        <WeeklyUsageHistory history={snapshot.weeklyHistory} />

        <div className="px-4 py-2 border-t border-nim flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            {snapshot.lastUpdated > 0 ? (
              <span className="text-[10px] text-nim-faint">
                Updated {formatLastUpdated(snapshot.lastUpdated)}
              </span>
            ) : <span />}
            <button
              onClick={() => {
                toggleGutterItemHidden({ id: ui.gutterItemId, hidden: true });
                onClose();
              }}
              className="text-[11px] text-nim-muted hover:text-nim transition-colors"
            >
              {ui.hideLabel ?? 'Disable'}
            </button>
          </div>
          {ui.statusPage && (
            <button
              onClick={() => window.electronAPI.openExternal(ui.statusPage!.url)}
              className="flex items-center gap-1 text-[11px] text-nim-muted hover:text-nim transition-colors"
            >
              <MaterialSymbol icon="open_in_new" size={12} />
              <span>{ui.statusPage.label}</span>
            </button>
          )}
        </div>
      </div>
    </FloatingPortal>
  );
};
