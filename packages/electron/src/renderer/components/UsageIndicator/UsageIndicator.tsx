/**
 * UsageIndicator - gutter ring for one provider's usage meter.
 *
 * The ring shows the snapshot's ring meter (Claude: the 5-hour session, or the
 * weekly limit on plans without one; Codex and Gemini: the most constrained
 * window) with a tick for the time elapsed in that window. With no ring meter
 * (an error, or limits unavailable) it shows "--" and the reason is in the
 * tooltip. Clicking opens the popover.
 */

import React, { useState, useRef, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { UsageRingTimeMarker } from '../UsageRingTimeMarker';
import { UsagePopover } from './UsagePopover';
import { USAGE_PROVIDER_UI } from './usageProviders';
import { formatResetTime, providerUsageAtom } from '../../store/atoms/providerUsageAtoms';
import { refreshProviderUsage } from '../../store/listeners/providerUsageListeners';
import {
  ringMeter,
  usageColor,
  type ProviderUsageSnapshot,
  type UsageMeter,
  type UsageProviderId,
} from '../../../shared/providerUsage';

const RING_RADIUS = 12;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const STROKE_CLASSES: Record<'green' | 'yellow' | 'red' | 'muted', string> = {
  green: 'stroke-green-500',
  yellow: 'stroke-yellow-500',
  red: 'stroke-red-500',
  muted: 'stroke-nim-muted',
};

function meterLine(meter: UsageMeter): string {
  const label = meter.group ? `${meter.group.name} · ${meter.label}` : meter.label;
  return `${label}: ${Math.round(meter.utilization)}% used (resets ${formatResetTime(meter.resetsAt)})`;
}

/** One line per visible meter, ring meter first; the error follows stale meters. */
export function usageTooltip(displayName: string, snapshot: ProviderUsageSnapshot | null): string {
  const ring = ringMeter(snapshot);
  if (!snapshot) return `${displayName} usage unavailable`;
  if (!ring) {
    if (snapshot.error) return `${displayName} usage unavailable: ${snapshot.error}`;
    if (snapshot.notice) return `${displayName} usage: ${snapshot.notice}`;
    return `${displayName} usage (limits unavailable)`;
  }
  const others = snapshot.meters.filter(meter => !meter.hidden && meter.id !== ring.id);
  return [meterLine(ring), ...others.map(meterLine), ...(snapshot.error ? [snapshot.error] : [])].join('\n');
}

export const UsageIndicator: React.FC<{ provider: UsageProviderId; className?: string }> = ({ provider, className }) => {
  const ui = USAGE_PROVIDER_UI[provider];
  const snapshot = useAtomValue(providerUsageAtom(provider));

  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleClick = useCallback(() => {
    setIsPopoverOpen((prev) => !prev);
  }, []);

  const handleRefresh = useCallback(async () => {
    await refreshProviderUsage(provider);
  }, [provider]);

  if (!ui.isVisible(snapshot)) {
    return null;
  }

  const ring = ringMeter(snapshot);
  const utilization = ring?.utilization ?? 0;
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - utilization / 100);
  const strokeColor = STROKE_CLASSES[ring ? usageColor(utilization) : 'muted'];

  return (
    <div className={`usage-indicator relative ${className || ''}`}>
      <button
        ref={buttonRef}
        onClick={handleClick}
        title={usageTooltip(ui.displayName, snapshot)}
        className="relative w-9 h-9 flex items-center justify-center bg-transparent border-none rounded-md cursor-pointer transition-all duration-150 p-0 hover:bg-nim-tertiary active:scale-95 focus-visible:outline-2 focus-visible:outline-[var(--nim-primary)] focus-visible:outline-offset-2"
        aria-label={`${ui.displayName} Usage`}
        data-testid={`${ui.gutterItemId}-indicator`}
      >
        <svg width="32" height="32" viewBox="0 0 32 32" className="transform -rotate-90">
          <circle cx="16" cy="16" r={RING_RADIUS} fill="none" className="stroke-nim-tertiary" strokeWidth="3" />
          <circle
            cx="16"
            cy="16"
            r={RING_RADIUS}
            fill="none"
            className={strokeColor}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeDashoffset}
            style={{ transition: 'stroke-dashoffset 0.3s ease' }}
          />
          {ring && (
            <UsageRingTimeMarker
              radius={RING_RADIUS}
              resetsAt={ring.resetsAt}
              durationMs={ring.windowMs}
              stale={Boolean(snapshot?.error)}
              testId={`${ui.gutterItemId}-time-marker`}
            />
          )}
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-[9px] font-semibold text-nim">
          {ring ? `${Math.round(utilization)}%` : '--'}
        </span>
      </button>

      {isPopoverOpen && (
        <UsagePopover
          provider={provider}
          anchorRef={buttonRef}
          onClose={() => setIsPopoverOpen(false)}
          onRefresh={handleRefresh}
        />
      )}
    </div>
  );
};
