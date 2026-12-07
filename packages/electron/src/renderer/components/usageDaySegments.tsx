/**
 * Splits a multi-day usage window (the 7-day weekly limit) into consecutive
 * 24-hour slices that start at the window start, so the progress bar shows one
 * slice per day of the window and the linear-pace usage at the end of each.
 */

import React from 'react';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_WINDOW_MS = 2 * DAY_MS;
const MAX_WINDOW_MS = 8 * DAY_MS;

export interface UsageDaySegment {
  startMs: number;
  endMs: number;
  /** Position of the segment start within the window, 0-100. */
  startPercent: number;
  /** Segment width as a share of the window, 0-100. */
  widthPercent: number;
  /** Linear-pace usage at the end of this segment, 0-100. */
  paceAtEndPercent: number;
  isToday: boolean;
  isPast: boolean;
}

/**
 * Returns one 24-hour segment per day in the window that ends at `resetsAt`,
 * or null when the window is not a multi-day window, the reset time is
 * invalid, or the window has already expired. Every segment starts at the same
 * time of day, so each one starts on a different weekday.
 */
export function usageDaySegments(
  resetsAt: string | null,
  windowDurationMs: number | null,
  nowMs: number,
): UsageDaySegment[] | null {
  if (!resetsAt || windowDurationMs === null || !Number.isFinite(windowDurationMs)) return null;
  if (windowDurationMs < MIN_WINDOW_MS || windowDurationMs > MAX_WINDOW_MS) return null;
  const endMs = Date.parse(resetsAt);
  if (!Number.isFinite(endMs) || endMs <= nowMs) return null;
  const startMs = endMs - windowDurationMs;
  const count = Math.round(windowDurationMs / DAY_MS);
  const sliceMs = windowDurationMs / count;

  return Array.from({ length: count }, (_, i) => {
    const segStart = startMs + i * sliceMs;
    const segEnd = i === count - 1 ? endMs : segStart + sliceMs;
    return {
      startMs: segStart,
      endMs: segEnd,
      startPercent: (i / count) * 100,
      widthPercent: 100 / count,
      paceAtEndPercent: ((i + 1) / count) * 100,
      isToday: nowMs >= segStart && nowMs < segEnd,
      isPast: segEnd <= nowMs,
    };
  });
}

function describeSegment(segment: UsageDaySegment): string {
  const fmt = (ms: number) => new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const pace = Math.round(segment.paceAtEndPercent);
  const verb = segment.isPast ? 'was' : 'is';
  return `${fmt(segment.startMs)} to ${fmt(segment.endMs)}: on-pace usage by the end ${verb} ${pace}%`;
}

/** Dark gray lines on the progress bar at each day boundary. Render inside the bar. */
export const UsageDayDividers: React.FC<{ segments: UsageDaySegment[] }> = ({ segments }) => (
  <>
    {segments.slice(1).map((segment) => (
      <div
        key={segment.startMs}
        className="absolute top-0 h-full w-px bg-nim-text-muted"
        style={{ left: `${segment.startPercent}%` }}
        data-testid="usage-day-divider"
      />
    ))}
  </>
);

/** Weekday labels under the progress bar; today is emphasized. */
export const UsageDayLabels: React.FC<{ segments: UsageDaySegment[] }> = ({ segments }) => (
  <div className="usage-day-labels relative h-3 mb-1 text-[9px] leading-3" data-testid="usage-day-labels">
    {segments.map((segment) => (
      <div
        key={segment.startMs}
        className={`absolute top-0 text-center overflow-hidden whitespace-nowrap ${
          segment.isToday ? 'text-nim font-semibold' : segment.isPast ? 'text-nim-faint' : 'text-nim-muted'
        }`}
        style={{ left: `${segment.startPercent}%`, width: `${segment.widthPercent}%` }}
        title={describeSegment(segment)}
      >
        {new Date(segment.startMs).toLocaleDateString(undefined, { weekday: 'short' })}
      </div>
    ))}
  </div>
);
