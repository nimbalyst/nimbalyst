/**
 * GeminiUsageIndicator - Circular progress indicator for Gemini usage
 *
 * Displays the most-used Antigravity CLI quota bucket as a ring in the
 * navigation gutter. Clicking opens a popover with every group. With no data
 * the ring shows "--" and the reason is in the tooltip.
 */

import React, { useState, useRef, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import {
  geminiUsageAtom,
  geminiUsageAvailableAtom,
  mostConstrainedBucket,
  bucketUtilization,
  utilizationColor,
  formatResetTime,
} from '../../store/atoms/geminiUsageAtoms';
import { GeminiUsagePopover } from './GeminiUsagePopover';
import { refreshGeminiUsage } from '../../store/listeners/geminiUsageListeners';

const RING_RADIUS = 12;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

interface GeminiUsageIndicatorProps {
  className?: string;
}

export const GeminiUsageIndicator: React.FC<GeminiUsageIndicatorProps> = ({ className }) => {
  const usage = useAtomValue(geminiUsageAtom);
  const isAvailable = useAtomValue(geminiUsageAvailableAtom);

  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleClick = useCallback(() => {
    setIsPopoverOpen((prev) => !prev);
  }, []);

  const handleRefresh = useCallback(async () => {
    await refreshGeminiUsage();
  }, []);

  if (!isAvailable) {
    return null;
  }

  const bucket = mostConstrainedBucket(usage);
  const limitsAvailable = bucket !== null;
  const utilization = bucketUtilization(bucket);
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - utilization / 100);

  const colorClasses: Record<string, string> = {
    green: 'stroke-green-500',
    yellow: 'stroke-yellow-500',
    red: 'stroke-red-500',
    muted: 'stroke-nim-muted',
  };
  const strokeColor = colorClasses[limitsAvailable ? utilizationColor(utilization) : 'muted'];

  const tooltipContent = bucket
    ? `Gemini: ${Math.round(utilization)}% of ${bucket.name} used (resets ${formatResetTime(bucket.resetsAt)})`
    : usage?.error || 'Gemini usage unavailable';

  return (
    <div className={`relative ${className || ''}`}>
      <button
        ref={buttonRef}
        onClick={handleClick}
        title={tooltipContent}
        className="relative w-9 h-9 flex items-center justify-center bg-transparent border-none rounded-md cursor-pointer transition-all duration-150 p-0 hover:bg-nim-tertiary active:scale-95 focus-visible:outline-2 focus-visible:outline-[var(--nim-primary)] focus-visible:outline-offset-2"
        aria-label="Gemini Usage"
        data-testid="gemini-usage-indicator"
      >
        <svg
          width="32"
          height="32"
          viewBox="0 0 32 32"
          className="transform -rotate-90"
        >
          {/* Background ring */}
          <circle
            cx="16"
            cy="16"
            r={RING_RADIUS}
            fill="none"
            className="stroke-nim-tertiary"
            strokeWidth="3"
          />
          {/* Progress ring */}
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
        </svg>
        {/* Percentage text */}
        <span className="absolute inset-0 flex items-center justify-center text-[9px] font-semibold text-nim">
          {limitsAvailable ? `${Math.round(utilization)}%` : '--'}
        </span>
      </button>

      {isPopoverOpen && (
        <GeminiUsagePopover
          anchorRef={buttonRef}
          onClose={() => setIsPopoverOpen(false)}
          onRefresh={handleRefresh}
        />
      )}
    </div>
  );
};
