export type AnalyticsProperties = Record<string, any>;
export interface AnalyticsSink {
  track(name: string, props?: AnalyticsProperties, context?: { renderer?: boolean }): void;
  setTraits(set: AnalyticsProperties, setOnce?: AnalyticsProperties): void;
  setSessionId(id: string): void;
  setConsent(enabled: boolean): void | Promise<void>;
  flush(): void | Promise<unknown>;
  shutdown(): void | Promise<unknown>;
}
