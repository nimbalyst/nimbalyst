import { analyticsClient } from '../analytics/track';
import {
  validateSendWallEvent,
  type SendWallEventName,
  type SendWallProperties,
} from '../../shared/analytics/sendOutcomes';
import type { RendererAnalyticsClient } from './teamAnalytics';

/**
 * Renderer emitter for the send-wall contract. Validation happens before the
 * capture so a property that is not on the schema throws here rather than
 * shipping; a rejected payload is logged and dropped, never partially sent.
 */
export function captureSendWallEvent<E extends SendWallEventName>(
  client: RendererAnalyticsClient | null | undefined,
  event: E,
  properties: SendWallProperties<E>,
): boolean {
  if (!client) return false;
  try {
    const payload = validateSendWallEvent(event, properties);
    client.capture(payload.event, payload.properties);
    return true;
  } catch (error) {
    console.error('[send-wall analytics] Rejected event payload', { event, error });
    return false;
  }
}

export function trackSendWallEvent<E extends SendWallEventName>(
  event: E,
  properties: SendWallProperties<E>,
): boolean {
  return captureSendWallEvent(analyticsClient, event, properties);
}
