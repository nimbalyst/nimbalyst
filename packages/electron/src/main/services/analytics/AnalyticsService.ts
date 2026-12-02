import { v7 as uuidv7 } from 'uuid';
import { isDeepStrictEqual } from 'node:util';
import { boundedAnalyticsShutdown } from './boundedAnalyticsShutdown';
import Store from "../../utils/privateSettingsStore";
import { PostHogSink } from './PostHogSink';
import { UserCurrentSink } from './UserCurrentSink';
import type { AnalyticsSink } from './AnalyticsSink';
import {ulid} from "ulid";
import {logger} from "../../utils/logger";
import {app} from "electron";
import {getAnalyticsProvider, getReleaseChannel, isAnalyticsEnabled, setAnalyticsEnabled} from "../../utils/store";
import {isGitAvailable} from "../../utils/gitUtils";
import {bucketDaysSinceInstall, bucketLaunchNumber, decideLaunch, type BuildType} from "./launchAttribution";
import {dailyActiveProperties, decideDailyActive} from "./dailyActiveHeartbeat";
import {isAnalyticsSuppressedByEnv} from "./analyticsSuppression";



type AnalyticsSettings = {
  analyticsEnabled: boolean;
  analyticsId: string;
  /**
   * Install-scoped launch attribution. Lives here rather than in the app store
   * so it shares the analytics store's lifetime — it goes away when the user
   * removes the app, which is the point. This is deliberately NOT a
   * machine-scoped identifier: nothing here survives an uninstall, so it cannot
   * be used to re-link a user who chose to leave.
   */
  firstLaunchAt?: string;
  launchCount?: number;
  /**
   * Lifetime count of agent sessions this install has created, for
   * `create_ai_session`'s ordinal bucket. Same lifetime and same reasoning as
   * the two above; it is a local integer and is never transmitted raw.
   */
  sessionsCreated?: number;
  /**
   * Local calendar date of the last `daily_active` heartbeat, so a restart
   * partway through a day does not emit a second one. See
   * `dailyActiveHeartbeat.ts`.
   */
  lastDailyActiveDate?: string;
}

export type { BuildType } from './launchAttribution';

/**
 * Main-process analytics router. Renderer callers use renderer/analytics/track over IPC.
 */
export class AnalyticsService {

  private log =
    logger.analytics ??
    logger.ai ??
    ({
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    } as const);

  private static instance?: AnalyticsService;

  public static getInstance(): AnalyticsService {
    return this.instance ??= new AnalyticsService();
  }

  private constructor() {}

  private settingsStore?: Store<AnalyticsSettings>;
  private postHogSink?: AnalyticsSink;
  private userCurrentSink?: AnalyticsSink;
  private initialized = false;
  private shuttingDown?: Promise<void>;
  private lastActivityAt = 0;
  private hasRendererLoaded = false;
  private lastTraits = new Map<string, unknown>();
  private lastOnceTraits = new Map<string, unknown>();
  private distinctId?: string;
  private sessionId?: string;
  private isDevInstallation: boolean = process.env.NODE_ENV?.toLowerCase() === 'development';
  private isOfficialBuild: boolean = process.env.OFFICIAL_BUILD === 'true';
  private launchAttribution?: { launchNumber: number; daysSinceInstall: number };

  public init(): void {
    if (this.initialized) return;
    this.initialized = true;
    const provider = getAnalyticsProvider();
    if (provider !== 'usercurrent') this.postHogSink = new PostHogSink(this.getDistinctId());
    if (provider !== 'posthog') {
      try {
        this.userCurrentSink = new UserCurrentSink(this.getDistinctId(), this.allowedToSendAnalytics(), !this.isOfficialBuild);
      } catch (error) {
        this.log.warn('[Analytics] UserCurrent initialization failed; continuing without that sink', { error });
      }
    }
  }

  private ensureSession(emitStart = true): void {
    const now = Date.now();
    if (!this.sessionId || now - this.lastActivityAt >= 30 * 60 * 1000) this.setSessionId(uuidv7({ msecs: now }), emitStart && this.hasRendererLoaded);
    this.lastActivityAt = now;
  }

  public sendEvent(eventName: string, properties?: Record<string | number, any>, options?: { posthog?: boolean; renderer?: boolean }): void {
    this.init();
    if (this.shuttingDown || !eventName || !this.allowedToSendAnalytics()) return;
    this.ensureSession();
    const props = {
      '$session_id': this.sessionId,
      nimbalyst_version: app.getVersion(),
      ...this.releaseAttribution(),
      is_dev_user: !this.isOfficialBuild,
      ...properties,
      ...(!this.isOfficialBuild ? { $set_once: { is_dev_user: true, ...properties?.$set_once } } : {}),
    };
    if (options?.posthog !== false) this.postHogSink?.track(eventName, props, { renderer: options?.renderer });
    this.sendToUserCurrent(eventName, props);
  }

  private withoutEmail(props: Record<string, any> = {}): Record<string, any> {
    const { email: _email, ...safe } = props;
    return safe;
  }

  private sendToUserCurrent(name: string, props: Record<string, any>): void {
    const { $set, $set_once, $session_id: _session, email: _email, ...eventProps } = props;
    if (!this.userCurrentSink) return;
    if (typeof _session === 'string') this.userCurrentSink.setSessionId(_session);
    try {
      if ($set || $set_once) this.sendUserCurrentTraits($set, $set_once);
      this.userCurrentSink.track(name, eventProps);
    } finally {
      if (this.sessionId) this.userCurrentSink.setSessionId(this.sessionId);
    }
  }

  public setTraits(set: Record<string, any>, setOnce?: Record<string, any>): void {
    this.init();
    if (!this.allowedToSendAnalytics()) return;
    this.ensureSession();
    this.postHogSink?.setTraits(set, setOnce);
    this.sendUserCurrentTraits(set, setOnce);
  }

  private sendUserCurrentTraits(set?: Record<string, any>, setOnce?: Record<string, any>): void {
    if (!this.userCurrentSink) return;
    const changed = (values: Record<string, any> | undefined, previous: Map<string, unknown>) =>
      Object.fromEntries(Object.entries(this.withoutEmail(values)).filter(([key, value]) => !previous.has(key) || !isDeepStrictEqual(previous.get(key), value)));
    const nextSet = changed(set, this.lastTraits);
    const nextOnce = changed(setOnce, this.lastOnceTraits);
    if (!Object.keys(nextSet).length && !Object.keys(nextOnce).length) return;
    this.userCurrentSink.setTraits(nextSet, Object.keys(nextOnce).length ? nextOnce : undefined);
    for (const [key, value] of Object.entries(nextSet)) this.lastTraits.set(key, structuredClone(value));
    for (const [key, value] of Object.entries(nextOnce)) this.lastOnceTraits.set(key, structuredClone(value));
  }

  /** One notification per renderer bootstrap, including reloads of a window. */
  public rendererLoaded(): void {
    this.init();
    this.hasRendererLoaded = true;
    if (this.shuttingDown || !this.allowedToSendAnalytics()) return;
    // Suppress the rotation's emission here: this load itself is the one start.
    this.ensureSession(false);
    this.emitSessionStart();
  }

  /**
   * Does this install consent to remote-configuration telemetry?
   *
   * Deliberately stricter than `allowedToSendAnalytics`, which fails *open*
   * when the settings store cannot be read. Used to gate migration rollout
   * telemetry, where an unreadable setting must not be treated as consent.
   */
  public canEvaluateRemoteConfig(): boolean {
    if (isAnalyticsSuppressedByEnv()) return false;
    try {
      return isAnalyticsEnabled();
    } catch (error) {
      this.log.warn('[Analytics] Could not read analytics consent; treating remote config as unavailable', { error });
      return false;
    }
  }

  public async optIn(): Promise<void> {
    this.init();
    this.log.info('Processing analytics opt-in');

    setAnalyticsEnabled(true);
    if (this.allowedToSendAnalytics()) {
      await Promise.all([this.postHogSink?.setConsent(true), this.userCurrentSink?.setConsent(true)]);
      this.ensureSession();
      if (this.sessionId) this.userCurrentSink?.setSessionId(this.sessionId);
      this.postHogSink?.track('$opt_in', { $session_id: this.sessionId, nimbalyst_version: app.getVersion(), ...this.releaseAttribution() }, { renderer: true });
    }
  }

  public async optOut(): Promise<void> {
    this.init();
    setAnalyticsEnabled(false);
    this.lastTraits.clear();
    this.lastOnceTraits.clear();
    await Promise.all([this.postHogSink?.setConsent(false), this.userCurrentSink?.setConsent(false)]);
  }

  /**
   * Start a main-owned session shared by every renderer and sink.
   */
  public setSessionId(sessionId: string, emitStart = true): void {
    // this.log.info(`Setting analytics session ID: ${sessionId}, previous session ID: ${this.sessionId}, official build: ${this.isOfficialBuild}`);
    this.sessionId = sessionId;
    this.lastActivityAt = Date.now();
    this.postHogSink?.setSessionId(sessionId);
    this.userCurrentSink?.setSessionId(sessionId);

    if (emitStart) this.emitSessionStart();
  }

  private emitSessionStart(): void {
    if (!this.allowedToSendAnalytics()) return;
    // Preserve a start on every window load and subsequent idle rotation.
    const { launchNumber, daysSinceInstall } = this.recordLaunch();
    const eventProperties: Record<string | number, any> = {
      '$session_id': this.sessionId,
      'has_git_installed': isGitAvailable(),
      'nimbalyst_version': app.getVersion(),
      ...this.releaseAttribution(),
      'launch_number': bucketLaunchNumber(launchNumber),
      'days_since_install': bucketDaysSinceInstall(daysSinceInstall),
      $set: {
        'nimbalyst_version': app.getVersion(),
        'cpu_arch': process.arch,
      }
    };

    // Mark users as dev users if they've ever used a non-official build
    // This uses $set_once which only sets the property if it doesn't already exist
    // Once someone is marked as a dev user, they remain marked even on official builds
    if (!this.isOfficialBuild) {
      eventProperties.$set_once = {
        'is_dev_user': true
      }
    }

    // Also track whether this is a dev installation (NODE_ENV=development)
    if (this.isDevInstallation) {
      eventProperties.$set_once = {
        ...eventProperties.$set_once,
        'is_dev_install': true
      }
    }

    eventProperties.is_dev_user = !this.isOfficialBuild;
    this.postHogSink?.track('nimbalyst_session_start', eventProperties);
    this.sendToUserCurrent('nimbalyst_session_start', eventProperties);
  }

  /**
   * Emit `daily_active` if this install has not already emitted one today.
   *
   * Safe and cheap to call often — callers are expected to invoke this from any
   * human-presence signal rather than to reason about whether it is due. Every
   * call past the first in a day is a string comparison.
   *
   * Call sites must be genuine human activity. A timer that fires regardless of
   * whether anyone is at the machine would recreate the inflated DAU this event
   * exists to replace; see the header of `dailyActiveHeartbeat.ts`.
   */
  public maybeEmitDailyActive(now: Date = new Date()): void {
    if (!this.allowedToSendAnalytics()) return;

    const store = this.getSettingsStore();
    const decision = decideDailyActive(
      { lastDailyActiveDate: store.get('lastDailyActiveDate') },
      now,
    );
    if (!decision.shouldEmit) return;

    // Persist BEFORE capturing. `capture` is fire-and-forget into a batching
    // queue, so a throw or a crash after it would leave the date unwritten and
    // re-emit on the next focus, turning one event per day into one per focus.
    store.set('lastDailyActiveDate', decision.next.lastDailyActiveDate);

    const { daysSinceInstall } = this.recordLaunch();
    this.sendEvent('daily_active', dailyActiveProperties({
      version: app.getVersion(), platform: process.platform, cpuArch: process.arch,
      daysSinceInstall, localDate: decision.localDate, nowIso: now.toISOString(),
    }));
  }

  public async flush(): Promise<void> {
    await Promise.all([this.postHogSink?.flush(), this.userCurrentSink?.flush()]);
  }

  public destroy(): Promise<void> {
    return this.shuttingDown ??= boundedAnalyticsShutdown(() => Promise.allSettled([
      Promise.resolve().then(() => this.postHogSink?.shutdown()),
      Promise.resolve().then(() => this.userCurrentSink?.shutdown()),
    ]).then(results => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    })).then(outcome => {
      if (outcome !== 'complete') this.log.warn('[Analytics] Shutdown did not complete', { outcome });
    });
  }

  public allowedToSendAnalytics(): boolean {
    // Checked before the setting so the renderer, which takes its consent from
    // here, stays silent too.
    if (isAnalyticsSuppressedByEnv()) return false;
    // Check if user has enabled analytics in settings
    try {
      const enabled = isAnalyticsEnabled();
      return enabled;
    } catch (error) {
      this.log.error('[Analytics] Error checking analytics enabled state', { error });
      // Fail open - if we can't read the setting, allow analytics
      // This ensures analytics works even if store initialization fails
      return true;
    }
  }

  public getDistinctId(): string {
    return this.distinctId ??= this.getSettingsStore().get('analyticsId');
  }

  /**
   * Release attribution, on every event.
   *
   * `nimbalyst_version` was already an event property here, but `build_type`
   * was only recoverable from the `is_dev_user` person property — which is
   * `$set_once` and sticky forever, so a user who ever ran a dev build has
   * every later official-build event indistinguishable from their dev ones.
   * A per-event value is what actually lets a funnel exclude dev traffic.
   */
  public buildType(): BuildType {
    if (this.isDevInstallation) return 'dev';
    return this.isOfficialBuild ? 'official' : 'local';
  }

  /** Same values the main process stamps, for the renderer to register. */
  public releaseAttributionForRenderer(): { release_channel: string; build_type: string } {
    const { release_channel, build_type } = this.releaseAttribution();
    return { release_channel: release_channel ?? 'unknown', build_type };
  }

  private releaseAttribution(): { release_channel?: string; build_type: string } {
    try {
      return {
        'release_channel': getReleaseChannel(),
        'build_type': this.buildType(),
      };
    } catch (error) {
      // Never let a store read failure drop an event.
      this.log.warn('[Analytics] Could not resolve release attribution', { error });
      return { 'build_type': this.buildType() };
    }
  }

  /**
   * Increment and read this install's launch attribution.
   *
   * Memoized per process so idle session rotation does not count as a new launch.
   */
  private recordLaunch(): { launchNumber: number; daysSinceInstall: number } {
    if (this.launchAttribution) return this.launchAttribution;
    const store = this.getSettingsStore();
    const { next, launchNumber, daysSinceInstall } = decideLaunch(
      { firstLaunchAt: store.get('firstLaunchAt'), launchCount: store.get('launchCount') },
      Date.now(),
    );
    store.set('firstLaunchAt', next.firstLaunchAt);
    store.set('launchCount', next.launchCount);
    return this.launchAttribution = { launchNumber, daysSinceInstall };
  }

  /**
   * Increment and read this install's lifetime session-creation count.
   *
   * A persisted counter rather than a `COUNT(*)` over `ai_sessions` on purpose:
   * the number is wanted on every single create, and a per-create aggregate
   * query is exactly the N+1 shape this codebase keeps having to remove.
   *
   * Deliberately NOT memoized the way `recordLaunch` is -- that one must count
   * launches rather than windows, whereas every creation here is its own
   * ordinal.
   */
  public nextSessionOrdinal(): number {
    const store = this.getSettingsStore();
    const ordinal = (store.get('sessionsCreated') ?? 0) + 1;
    store.set('sessionsCreated', ordinal);
    return ordinal;
  }

  private getSettingsStore(): Store<AnalyticsSettings> {
    return this.settingsStore ??= new Store({
      name: 'analytics-settings',
      defaults: {
        analyticsEnabled: true,
        analyticsId: `nimbalyst_${ulid()}`
      }
    });
  }

}
