/**
 * IPC handlers for the provider usage meters (Claude, Codex, Gemini).
 *
 * Channels, each taking the provider id:
 * - `provider-usage:get`      cached snapshot, or a first read when there is none
 * - `provider-usage:refresh`  force a read (Gemini's is throttled in its service)
 * - `provider-usage:activity` a message was sent; wakes the polling services
 * Services broadcast `provider-usage:update` with the snapshot, which carries
 * its provider.
 *
 * Each service keeps its own source and refresh policy: Claude and Codex poll
 * every 30 minutes while active, Gemini reads only on demand because each read
 * spawns `agy`.
 */

import type { IpcMainInvokeEvent } from 'electron';
import { logger } from '../utils/logger';
import { safeHandle } from '../utils/ipcRegistry';
import { activeOllamaWorkspace, ollamaUsage, registerOllamaUsageSettingsHandlers } from './OllamaUsageHandlers';
import { claudeUsageService } from '../services/ClaudeUsageService';
import { codexUsageService } from '../services/CodexUsageService';
import { geminiUsageService } from '../services/GeminiUsageService';
import { claudeUsageSnapshot } from '../../shared/claudeUsage';
import { codexUsageSnapshot } from '../../shared/codexUsage';
import { geminiUsageSnapshot } from '../../shared/geminiUsage';
import { USAGE_PROVIDER_IDS, type ProviderUsageSnapshot, type UsageProviderId } from '../../shared/providerUsage';
import { ollamaUsageSnapshot } from '../../shared/ollamaAccountUsage';

export interface ProviderUsageSource {
  getSnapshot: () => ProviderUsageSnapshot | null;
  refresh: () => Promise<ProviderUsageSnapshot>;
  recordActivity: () => Promise<void>;
}

type AppUsageProvider = Exclude<UsageProviderId, 'ollama'>;

const SOURCES: Record<AppUsageProvider, ProviderUsageSource> = {
  claude: {
    getSnapshot: () => {
      const cached = claudeUsageService.getCachedUsage();
      return cached ? claudeUsageSnapshot(cached) : null;
    },
    refresh: async () => claudeUsageSnapshot(await claudeUsageService.refresh()),
    recordActivity: () => claudeUsageService.recordActivity(),
  },
  codex: {
    getSnapshot: () => {
      const cached = codexUsageService.getCachedUsage();
      return cached ? codexUsageSnapshot(cached) : null;
    },
    refresh: async () => codexUsageSnapshot(await codexUsageService.refresh()),
    recordActivity: () => codexUsageService.recordActivity(),
  },
  gemini: {
    getSnapshot: () => {
      const cached = geminiUsageService.getCachedUsage();
      return cached ? geminiUsageSnapshot(cached) : null;
    },
    // Throttled inside the service; the popover calls this when it opens.
    refresh: async () => geminiUsageSnapshot(await geminiUsageService.refresh()),
    recordActivity: async () => {
      await geminiUsageService.recordActivity();
    },
  },
};

function source(provider: AppUsageProvider): ProviderUsageSource {
  if (typeof provider !== 'string' || !(USAGE_PROVIDER_IDS as readonly string[]).includes(provider)) {
    throw new Error(`Unknown usage provider: ${String(provider)}`);
  }
  return SOURCES[provider];
}

async function readProjectUsage(event: IpcMainInvokeEvent, requestedWorkspace: unknown): Promise<ProviderUsageSnapshot | null> {
  const workspace = activeOllamaWorkspace(event);
  if (!workspace || workspace !== requestedWorkspace) return null;
  const snapshot = await ollamaUsage.get(workspace).catch(() => ollamaUsageSnapshot(null, null, 0));
  return activeOllamaWorkspace(event) === workspace ? snapshot : null;
}

export function registerProviderUsageHandlers(): void {
  registerOllamaUsageSettingsHandlers();
  safeHandle('provider-usage:get', async (event, provider: UsageProviderId, workspace?: unknown): Promise<ProviderUsageSnapshot | null> => {
    if (provider === 'ollama') return readProjectUsage(event, workspace);
    const usage = source(provider);
    try {
      // No cached data: do an initial read so the indicator can show.
      return usage.getSnapshot() ?? (await usage.refresh());
    } catch (error) {
      logger.main.error(`[ProviderUsageHandlers] Error getting ${provider} usage:`, error);
      return null;
    }
  });

  safeHandle('provider-usage:refresh', async (event, provider: UsageProviderId, workspace?: unknown): Promise<ProviderUsageSnapshot | null> => {
    if (provider === 'ollama') return readProjectUsage(event, workspace);
    const usage = source(provider);
    try {
      return await usage.refresh();
    } catch (error) {
      logger.main.error(`[ProviderUsageHandlers] Error refreshing ${provider} usage:`, error);
      throw error;
    }
  });

  safeHandle('provider-usage:activity', async (_event, provider: UsageProviderId): Promise<void> => {
    if (provider === 'ollama') return;
    const usage = source(provider);
    try {
      await usage.recordActivity();
    } catch (error) {
      logger.main.error(`[ProviderUsageHandlers] Error recording ${provider} activity:`, error);
    }
  });

  logger.main.info('[ProviderUsageHandlers] Provider usage IPC handlers registered');
}
