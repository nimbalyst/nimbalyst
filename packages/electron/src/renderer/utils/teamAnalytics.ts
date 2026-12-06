import { analyticsClient } from '../analytics/track';
import {
  buildTeamAnalyticsCapture,
  type TeamAnalyticsEventName,
  type TeamAnalyticsProperties,
} from '../../shared/analytics/teamAnalytics';

export interface RendererAnalyticsClient {
  capture(event: string, properties?: Record<string, unknown>): unknown;
}

export function captureTeamAnalyticsEvent<E extends TeamAnalyticsEventName>(
  client: RendererAnalyticsClient | null | undefined,
  event: E,
  properties: TeamAnalyticsProperties<E>,
): boolean {
  if (!client) return false;
  try {
    const payload = buildTeamAnalyticsCapture(event, properties);
    client.capture(payload.event, payload.properties);
    return true;
  } catch (error) {
    console.error('[Teams analytics] Rejected event payload', { event, error });
    return false;
  }
}

export function trackTeamAnalyticsEvent<E extends TeamAnalyticsEventName>(
  event: E,
  properties: TeamAnalyticsProperties<E>,
): boolean {
  return captureTeamAnalyticsEvent(analyticsClient, event, properties);
}
