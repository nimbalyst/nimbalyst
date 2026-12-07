import React, { useEffect, useReducer } from 'react';

/** Draw a radial tick for a live usage window; the parent SVG rotates the start to twelve o'clock. */
export function UsageRingTimeMarker({ resetsAt, durationMs, stale, radius = 12, strokeWidth = 3, testId }: {
  resetsAt: string | null | undefined; durationMs: number | null | undefined; stale: boolean;
  radius?: number; strokeWidth?: number; testId: string;
}) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(refresh, 60_000);
    const remaining = resetsAt ? Date.parse(resetsAt) - Date.now() : NaN;
    const expiry = Number.isFinite(remaining) && remaining > 0
      ? setTimeout(refresh, Math.min(remaining, 2 ** 31 - 1)) : null;
    return () => { clearInterval(timer); if (expiry !== null) clearTimeout(expiry); };
  }, [resetsAt]);
  const remaining = resetsAt ? Date.parse(resetsAt) - Date.now() : NaN;
  if (!Number.isFinite(remaining) || remaining <= 0 || !durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  const elapsed = Math.max(0, Math.min(1, 1 - remaining / durationMs));
  const angle = elapsed * 2 * Math.PI;
  const x = Math.cos(angle), y = Math.sin(angle);
  return <line x1={16 + (radius - strokeWidth / 2) * x} y1={16 + (radius - strokeWidth / 2) * y}
    x2={16 + (radius + strokeWidth / 2) * x} y2={16 + (radius + strokeWidth / 2) * y}
    stroke={stale ? 'var(--nim-text-muted)' : 'var(--nim-text)'} strokeWidth="1.2" data-testid={testId} />;
}
