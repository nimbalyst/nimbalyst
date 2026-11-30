import { release } from 'node:os';
import { PostHog } from 'posthog-node';
import { isAnalyticsSuppressedByEnv } from './analyticsSuppression';
import type { AnalyticsSink, AnalyticsProperties } from './AnalyticsSink';

const POSTHOG_PROJECT_PUBLIC_ID = 'phc_s3lQIILexwlGHvxrMBqti355xUgkRocjMXW4LjV0ATw';

/** Keep session-start delivery on its existing separate client. */
export class PostHogSink implements AnalyticsSink {
  private client: PostHog;
  private sessionTracker: PostHog;
  constructor(private distinctId: string) {
    const create = () => new PostHog(POSTHOG_PROJECT_PUBLIC_ID, {
      privacyMode: true,
      bootstrap: { distinctId },
      disableGeoip: false,
      enableExceptionAutocapture: false,
      before_send: (event) => isAnalyticsSuppressedByEnv() ? null : event,
    });
    this.client = create();
    this.sessionTracker = create();
  }
  track(event: string, properties?: AnalyticsProperties, context?: { renderer?: boolean }): void {
    const client = event === 'nimbalyst_session_start' ? this.sessionTracker : this.client;
    const platforms: Record<string, string> = { darwin: 'Mac OS X', win32: 'Windows', linux: 'Linux' };
    const os = platforms[process.platform] ?? process.platform;
    client.capture({ distinctId: this.distinctId, event, properties: context?.renderer ? {
      $os: os, $os_version: release(), $lib: 'posthog-node', ...properties,
    } : properties });
  }
  setTraits(set: AnalyticsProperties, setOnce?: AnalyticsProperties): void {
    this.track('$set', { $set: set, ...(setOnce ? { $set_once: setOnce } : {}) });
  }
  setSessionId(_id: string): void {}
  async setConsent(enabled: boolean): Promise<void> {
    if (enabled) await this.client.optIn();
    else {
      if (!isAnalyticsSuppressedByEnv()) await this.client.captureImmediate({ distinctId: this.distinctId, event: 'analytics_opt_out' });
      await this.client.optOut();
    }
  }
  async flush(): Promise<void> { await Promise.all([this.client.flush(), this.sessionTracker.flush()]); }
  async shutdown(): Promise<void> { await Promise.all([this.client.shutdown(), this.sessionTracker.shutdown()]); }
}
