/**
 * UsageIndicator - gutter ring for one provider's usage meter.
 *
 * The ring shows the snapshot's ring meter (Claude: the 5-hour session, or the
 * weekly limit on plans without one; Codex and Gemini: the most constrained
 * window) with a tick for the time elapsed in that window. Claude's other
 * limits are nested inside it, one ring each. With no ring meter
 * (an error, or limits unavailable) it shows "--" and the reason is in the
 * tooltip. Clicking opens the popover.
 */

import React, { useState, useRef, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { UsageRingTimeMarker } from '../UsageRingTimeMarker';
import { ringDashOffset, withRingGeometry } from '../usageRingGeometry';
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

const SINGLE_RING = { radius: 12, strokeWidth: 3, circumference: 2 * Math.PI * 12 };

const STROKE_CLASSES: Record<'green' | 'yellow' | 'red', string> = {
  green: 'stroke-green-500',
  yellow: 'stroke-yellow-500',
  red: 'stroke-red-500',
};

/** Nested rings: the account-wide weekly limit is blue, so it stands apart, and turns red when it is nearly used up. */
function nestedRingClass(meter: UsageMeter): string {
  const level = meter.severity ?? usageColor(meter.utilization);
  return meter.primary && level !== 'red' ? 'stroke-blue-500' : STROKE_CLASSES[level];
}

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
  const ringMeters = ring && snapshot ? (ui.nestedRings ? snapshot.meters.filter(meter => !meter.hidden) : [ring]) : [];
  const rings = ui.nestedRings
    ? withRingGeometry(ringMeters.map(meter => ({ ...meter, colorClass: nestedRingClass(meter) })))
    : ringMeters.map(meter => ({ ...meter, ...SINGLE_RING, colorClass: STROKE_CLASSES[usageColor(meter.utilization)] }));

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
          {rings.length === 0 && (
            <circle cx="16" cy="16" r={SINGLE_RING.radius} fill="none" className="stroke-nim-tertiary" strokeWidth={SINGLE_RING.strokeWidth} />
          )}
          {rings.map(item => {
            const testId = `${ui.gutterItemId}-time-marker`;
            return (
              <React.Fragment key={item.id}>
                <circle cx="16" cy="16" r={item.radius} fill="none" className="stroke-nim-tertiary" strokeWidth={item.strokeWidth} />
                <circle
                  cx="16"
                  cy="16"
                  r={item.radius}
                  fill="none"
                  className={item.colorClass}
                  strokeWidth={item.strokeWidth}
                  strokeLinecap="round"
                  strokeDasharray={item.circumference}
                  strokeDashoffset={ringDashOffset(item)}
                  style={{ transition: 'stroke-dashoffset 0.3s ease' }}
                  data-usage-label={item.label}
                />
                {item.windowMs !== null && (
                  <UsageRingTimeMarker
                    radius={item.radius}
                    strokeWidth={item.strokeWidth}
                    resetsAt={item.resetsAt}
                    durationMs={item.windowMs}
                    stale={Boolean(snapshot?.error)}
                    testId={item.id === ring?.id ? testId : `${testId}-${item.id}`}
                  />
                )}
              </React.Fragment>
            );
          })}
        </svg>
        <span className={`absolute inset-0 flex items-center justify-center font-semibold text-nim ${rings.length > 2 ? 'text-[8px]' : 'text-[9px]'}`}>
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
