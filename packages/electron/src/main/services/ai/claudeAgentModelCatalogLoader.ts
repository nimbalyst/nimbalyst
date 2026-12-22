import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  resolveClaudeCodeExecutablePath,
  setupClaudeCodeEnvironment,
} from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import {
  setClaudeAgentModelCatalog,
  type ClaudeSdkModelInfo,
} from '@nimbalyst/runtime/ai/claudeAgentModelCatalog';
import { logger } from '../../utils/logger';

/**
 * Loads the Claude Agent model list from the bundled SDK
 * (`Query.supportedModels()`) into the shared catalog
 * (`@nimbalyst/runtime/ai/claudeAgentModelCatalog`).
 *
 * The answer comes from a short control-only SDK process, the same way the
 * settings login check reads `accountInfo()`: no prompt is sent and no turn
 * starts. It is cached for an hour; Settings forces a fresh read.
 */

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const LIST_TIMEOUT_MS = 30_000;

export interface ClaudeAgentModelCatalogLoaderDeps {
  listModels: () => Promise<readonly ClaudeSdkModelInfo[]>;
  now: () => number;
}

let lastLoadedAt = 0;
let inFlight: Promise<boolean> | null = null;
const changeListeners = new Set<() => void>();

/** Run `listener` each time a load changes the catalog. Returns an unsubscribe. */
export function onClaudeAgentModelCatalogChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

async function listModelsFromSdk(): Promise<readonly ClaudeSdkModelInfo[]> {
  const env = setupClaudeCodeEnvironment();
  // The same bundled binary a turn runs, so the list matches what can run.
  const pathToClaudeCodeExecutable = resolveClaudeCodeExecutablePath({
    pathValue: env.PATH,
    allowSystemFallback: false,
  });
  if (!pathToClaudeCodeExecutable) throw new Error('Bundled Claude runtime not found');

  const session = query({ prompt: '', options: { env, pathToClaudeCodeExecutable, persistSession: false } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      session.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`supportedModels() timed out after ${LIST_TIMEOUT_MS} ms`)), LIST_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    session.close();
  }
}

const defaultDeps: ClaudeAgentModelCatalogLoaderDeps = {
  listModels: listModelsFromSdk,
  now: () => Date.now(),
};

/**
 * Refresh the catalog from the SDK unless it was loaded within the last hour
 * (`force` skips that check). Concurrent calls share one SDK read. Resolves to
 * whether the catalog changed; never rejects — on failure the previous catalog,
 * or the static fallback, stays in use.
 */
export function refreshClaudeAgentModelCatalog(
  options: { force?: boolean } = {},
  deps: ClaudeAgentModelCatalogLoaderDeps = defaultDeps,
): Promise<boolean> {
  if (inFlight) return inFlight;
  if (!options.force && lastLoadedAt > 0 && deps.now() - lastLoadedAt < REFRESH_INTERVAL_MS) {
    return Promise.resolve(false);
  }
  inFlight = (async () => {
    try {
      const models = await deps.listModels();
      const changed = setClaudeAgentModelCatalog(models);
      lastLoadedAt = deps.now();
      logger.ai.info(`[ClaudeAgentModelCatalog] Loaded ${models.length} models from the SDK${changed ? ' (catalog changed)' : ''}`);
      if (changed) {
        for (const listener of changeListeners) {
          try {
            listener();
          } catch (error) {
            logger.ai.error('[ClaudeAgentModelCatalog] change listener failed:', error);
          }
        }
      }
      return changed;
    } catch (error) {
      logger.ai.warn('[ClaudeAgentModelCatalog] Could not read models from the SDK; keeping the current list:',
        error instanceof Error ? error.message : error);
      return false;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Test hook: forget load state and listeners. */
export function resetClaudeAgentModelCatalogLoader(): void {
  lastLoadedAt = 0;
  inFlight = null;
  changeListeners.clear();
}
