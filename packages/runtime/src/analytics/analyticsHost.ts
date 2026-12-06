/** Host-owned analytics, like the runtime's other process-wide host adapters. */
export type AnalyticsTrack = (name: string, props?: Record<string, unknown>) => void;
let host: AnalyticsTrack | undefined;
export function setAnalyticsHost(track: AnalyticsTrack | undefined): void { host = track; }
export function track(name: string, props?: Record<string, unknown>): void { host?.(name, props); }
