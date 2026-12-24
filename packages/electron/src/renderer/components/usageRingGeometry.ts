/**
 * Shared geometry for nested usage rings in the navigation gutter.
 *
 * Each provider that has more than one limit window (for example a session
 * window and a weekly window) draws one concentric ring per window, outermost
 * first, so every window and its own reset stays visible at a glance.
 */

const OUTER_RING_RADIUS = 14;
const INNER_RING_RADIUS = 8.5;
const MAX_RADIAL_STEP = 4;
const MAX_RING_STROKE_WIDTH = 2.5;

interface RingGeometry {
  radius: number;
  strokeWidth: number;
  circumference: number;
}

export function withRingGeometry<T>(rings: T[]): Array<T & RingGeometry> {
  if (rings.length === 0) return [];
  const radialStep = rings.length === 1
    ? 0
    : Math.min(MAX_RADIAL_STEP, (OUTER_RING_RADIUS - INNER_RING_RADIUS) / (rings.length - 1));
  const strokeWidth = rings.length === 1
    ? MAX_RING_STROKE_WIDTH
    : Math.min(MAX_RING_STROKE_WIDTH, radialStep * 0.7);

  return rings.map((ring, index) => {
    const radius = OUTER_RING_RADIUS - radialStep * index;
    return { ...ring, radius, strokeWidth, circumference: 2 * Math.PI * radius };
  });
}

export function ringDashOffset(ring: Pick<RingGeometry, 'circumference'> & { utilization: number }): number {
  return ring.circumference * (1 - Math.min(100, Math.max(0, ring.utilization)) / 100);
}
