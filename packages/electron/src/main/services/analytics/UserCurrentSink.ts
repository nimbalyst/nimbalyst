import { join } from 'node:path';
import { app } from 'electron';
import { createMainClient } from '@usercurrent/sdk-electron';
import { logger } from '../../utils/logger';
import { USER_CURRENT_ENDPOINT, USER_CURRENT_KEYS } from './userCurrentConstants';
import type { AnalyticsSink, AnalyticsProperties } from './AnalyticsSink';

export class UserCurrentSink implements AnalyticsSink {
  private client?: ReturnType<typeof createMainClient>;
  constructor(anonymousId: string, usageConsent: boolean, development: boolean) {
    const key = USER_CURRENT_KEYS[development ? 'development' : 'production'];
    if (!key) {
      logger.analytics.warn('[Analytics] UserCurrent public key is empty; sink disabled');
      return;
    }
    this.client = createMainClient({ directory: join(app.getPath('userData'), 'usercurrent'), endpoint: USER_CURRENT_ENDPOINT, key, anonymousId, usageConsent, appVersion: app.getVersion() });
  }
  track(name: string, props?: AnalyticsProperties): void { this.client?.track(name, props); }
  setTraits(set: AnalyticsProperties, setOnce?: AnalyticsProperties): void { this.client?.setTraits(set, setOnce); }
  setSessionId(id: string): void { this.client?.setSessionId(id); }
  setConsent(enabled: boolean): void { this.client?.setUsageConsent(enabled); }
  flush() { return this.client?.flush(); }
  shutdown() { return this.client?.shutdown(); }
}
