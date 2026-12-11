import { AnalyticsService } from './AnalyticsService';

/** Apply the setting to the main router and both providers. */
export async function applyAnalyticsEnabled(enabled: boolean): Promise<void> {
  const analytics = AnalyticsService.getInstance();
  if (enabled) await analytics.optIn();
  else await analytics.optOut();
}
