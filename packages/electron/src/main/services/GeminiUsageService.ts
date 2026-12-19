/**
 * GeminiUsageService - Gemini account quota, read from the Antigravity CLI.
 *
 * The source is `agy usage --json` through
 * `GeminiCodingAgentProvider.readUsage()`, which never throws and returns null
 * when the read fails. Each quota group ("Gemini Models", "Claude and GPT
 * models") has a weekly and a 5-hour bucket with a remaining fraction and a
 * reset time.
 *
 * Reading spawns `agy`, so the service runs no timer. It reads only when asked:
 * when the usage popover opens, after a Gemini turn completes, and once for the
 * first `gemini-usage:get` when agy is installed. Reads are throttled to one per
 * READ_THROTTLE_MS, concurrent requests share the one in flight, and a failed
 * read keeps the last snapshot instead of retrying.
 */

import { BrowserWindow } from 'electron';
import { logger } from '../utils/logger';
import { GeminiCodingAgentProvider } from '@nimbalyst/runtime/ai/server/providers/GeminiCodingAgentProvider';
import type { AgyUsageSnapshot } from '@nimbalyst/runtime/ai/server/providers/geminiAntigravity/agyUsage';
import { usageHistoryStore } from './UsageHistoryStore';
import { geminiUsageWeekSamples, type UsageWeekRecord } from '../../shared/usageHistory';

export const READ_THROTTLE_MS = 60 * 1000;

export const GEMINI_USAGE_NOT_INSTALLED_MESSAGE = 'Install the Antigravity CLI to see Gemini usage.';
export const GEMINI_USAGE_UNREADABLE_MESSAGE = 'The Antigravity CLI did not report usage. Check that you are signed in with `agy login`.';

export interface GeminiUsageBucket {
  /** `weekly` or `5h`, as agy reports it. */
  window: string;
  name: string;
  /** 0..1 */
  remainingFraction: number;
  resetsAt: string | null;
}

export interface GeminiUsageGroup {
  name: string;
  description?: string;
  buckets: GeminiUsageBucket[];
}

export interface GeminiUsageData {
  groups: GeminiUsageGroup[];
  available: boolean;
  /** When the groups were read from agy (0 when never read). */
  lastUpdated: number;
  /** Why the last read produced nothing. Set alongside stale groups when a later read failed. */
  error?: string;
  /** agy is not installed. The indicator stays hidden in this state. */
  notInstalled?: boolean;
  /** Recorded weekly readings, attached by the main process; see shared/usageHistory.ts. */
  weeklyHistory?: UsageWeekRecord[];
}

export interface GeminiUsageServiceDeps {
  readUsage: () => Promise<AgyUsageSnapshot | null>;
  isInstalled: () => boolean | Promise<boolean>;
  broadcast: (data: GeminiUsageData) => void;
  /** Records the weekly buckets and returns Gemini's stored history. */
  recordHistory?: (groups: GeminiUsageGroup[]) => UsageWeekRecord[];
  now?: () => number;
}

function convertSnapshot(snapshot: AgyUsageSnapshot): GeminiUsageGroup[] {
  return (snapshot.groups ?? []).map((group) => ({
    name: group.name,
    description: group.description,
    buckets: (group.buckets ?? [])
      .filter((b) => typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction))
      .map((b) => ({
        window: b.window,
        name: b.name,
        remainingFraction: Math.max(0, Math.min(1, b.remainingFraction)),
        resetsAt: b.resetTime ?? null,
      })),
  }));
}

export class GeminiUsageServiceImpl {
  private cachedUsage: GeminiUsageData | null = null;
  private lastReadAt = 0;
  private inFlight: Promise<GeminiUsageData> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: GeminiUsageServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  initialize(): void {
    logger.main.info('[GeminiUsageService] Initialized (reads on demand only)');
  }

  getCachedUsage(): GeminiUsageData | null {
    return this.cachedUsage;
  }

  /** A Gemini turn completed. */
  recordActivity(): Promise<GeminiUsageData> {
    return this.refresh();
  }

  /**
   * Read usage unless a read finished less than READ_THROTTLE_MS ago, in which
   * case the cached data is returned. Never throws.
   */
  refresh(): Promise<GeminiUsageData> {
    if (this.inFlight) return this.inFlight;
    if (this.cachedUsage && this.now() - this.lastReadAt < READ_THROTTLE_MS) {
      return Promise.resolve(this.cachedUsage);
    }
    this.inFlight = this.read().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  stop(): void {
    // No timers to clear; kept for the shutdown call site.
  }

  private async read(): Promise<GeminiUsageData> {
    this.lastReadAt = this.now();
    let next: GeminiUsageData;
    let installed = false;
    try {
      installed = await this.deps.isInstalled();
    } catch {
      installed = false;
    }
    if (!installed) {
      next = { groups: [], available: false, lastUpdated: 0, error: GEMINI_USAGE_NOT_INSTALLED_MESSAGE, notInstalled: true };
    } else {
      let snapshot: AgyUsageSnapshot | null = null;
      try {
        snapshot = await this.deps.readUsage();
      } catch (error) {
        logger.main.warn('[GeminiUsageService] agy usage read threw:', error);
      }
      if (snapshot) {
        const groups = convertSnapshot(snapshot);
        next = { groups, available: true, lastUpdated: snapshot.fetchedAt || this.now() };
        if (this.deps.recordHistory) {
          try {
            next.weeklyHistory = this.deps.recordHistory(groups);
          } catch (error) {
            logger.main.warn('[GeminiUsageService] Recording usage history failed:', error);
          }
        }
      } else if (this.cachedUsage && this.cachedUsage.groups.length > 0) {
        // Keep the last snapshot; say it is stale.
        next = { ...this.cachedUsage, error: GEMINI_USAGE_UNREADABLE_MESSAGE };
      } else {
        next = { groups: [], available: false, lastUpdated: 0, error: GEMINI_USAGE_UNREADABLE_MESSAGE };
      }
    }
    this.cachedUsage = next;
    this.deps.broadcast(next);
    return next;
  }
}

function broadcastToWindows(data: GeminiUsageData): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('gemini-usage:update', data);
  }
}

export const geminiUsageService = new GeminiUsageServiceImpl({
  readUsage: () => GeminiCodingAgentProvider.readUsage(),
  isInstalled: () => GeminiCodingAgentProvider.cliPath() !== null,
  broadcast: broadcastToWindows,
  recordHistory: (groups) => usageHistoryStore.record('gemini', geminiUsageWeekSamples({ groups })),
});
