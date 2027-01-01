import { realpathSync, statSync } from 'fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { setupClaudeCodeEnvironment } from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import {
  CLAUDE_CATALOG_PROVIDERS,
  setClaudeAgentModelCatalog,
  type ClaudeCatalogProvider,
  type ClaudeSdkModelInfo,
} from '@nimbalyst/runtime/ai/claudeAgentModelCatalog';
import { logger } from '../../utils/logger';
import { resolveClaudeExecutableForProvider } from './claudeExecutable';
import { resolveProviderEnabled } from './modelEnablementFilter';

/**
 * Loads the model list of each Claude agent (Claude Agent, Claude Code CLI) from
 * the binary that agent runs (`Query.supportedModels()`) into the shared catalog
 * (`@nimbalyst/runtime/ai/claudeAgentModelCatalog`).
 *
 * The answer comes from a short control-only SDK process, the same way the
 * settings login check reads `accountInfo()`: no prompt is sent and no turn
 * starts. A list is read once, then again only when the agent's binary changes.
 */

const LIST_TIMEOUT_MS = 30_000;

export interface ClaudeAgentModelCatalogLoaderDeps {
  resolveExecutable: (provider: ClaudeCatalogProvider) => string | undefined;
  /** Changes when the file behind `executable` does, e.g. after an update. */
  identify: (executable: string) => string;
  listModels: (executable: string) => Promise<readonly ClaudeSdkModelInfo[]>;
}

const loadedFrom = new Map<ClaudeCatalogProvider, string>();
const inFlight = new Map<ClaudeCatalogProvider, Promise<boolean>>();
const changeListeners = new Set<(provider: ClaudeCatalogProvider) => void>();

/** Run `listener` each time a load changes an agent's catalog. Returns an unsubscribe. */
export function onClaudeAgentModelCatalogChanged(listener: (provider: ClaudeCatalogProvider) => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** Resolved path, time and size: an update swaps a symlink or rewrites the file. */
function identifyFile(executable: string): string {
  const file = realpathSync(executable);
  const { mtimeMs, size } = statSync(file);
  return `${file}:${mtimeMs}:${size}`;
}

async function listModelsFromSdk(pathToClaudeCodeExecutable: string): Promise<readonly ClaudeSdkModelInfo[]> {
  const env = setupClaudeCodeEnvironment();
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
  resolveExecutable: resolveClaudeExecutableForProvider,
  identify: identifyFile,
  listModels: listModelsFromSdk,
};

async function load(provider: ClaudeCatalogProvider, deps: ClaudeAgentModelCatalogLoaderDeps): Promise<boolean> {
  try {
    const executable = deps.resolveExecutable(provider);
    if (!executable) return false;
    const identity = deps.identify(executable);
    if (loadedFrom.get(provider) === identity) return false;

    const models = await deps.listModels(executable);
    const changed = setClaudeAgentModelCatalog(models, provider);
    loadedFrom.set(provider, identity);
    logger.ai.info(`[ClaudeAgentModelCatalog] ${provider}: loaded ${models.length} models from ${executable}${changed ? ' (catalog changed)' : ''}`);
    if (changed) {
      for (const listener of changeListeners) {
        try {
          listener(provider);
        } catch (error) {
          logger.ai.error('[ClaudeAgentModelCatalog] change listener failed:', error);
        }
      }
    }
    return changed;
  } catch (error) {
    logger.ai.warn(`[ClaudeAgentModelCatalog] ${provider}: could not read models; keeping the current list:`,
      error instanceof Error ? error.message : error);
    return false;
  }
}

/**
 * Read an agent's list if its binary is new or changed since the last read.
 * Concurrent calls share one read. Resolves to whether the catalog changed;
 * never rejects. A failed read keeps the current list and is tried again on the
 * next call.
 */
export function refreshClaudeAgentModelCatalog(
  provider: ClaudeCatalogProvider,
  deps: ClaudeAgentModelCatalogLoaderDeps = defaultDeps,
): Promise<boolean> {
  const running = inFlight.get(provider);
  if (running) return running;
  const started = load(provider, deps).finally(() => inFlight.delete(provider));
  inFlight.set(provider, started);
  return started;
}

/** `refreshClaudeAgentModelCatalog` in the background for every enabled Claude agent. */
export function refreshEnabledClaudeCatalogs(providerSettings: Record<string, { enabled?: boolean } | undefined>): void {
  for (const provider of CLAUDE_CATALOG_PROVIDERS) {
    if (resolveProviderEnabled(provider, providerSettings[provider])) void refreshClaudeAgentModelCatalog(provider);
  }
}

/** Test hook: forget load state and listeners. */
export function resetClaudeAgentModelCatalogLoader(): void {
  loadedFrom.clear();
  inFlight.clear();
  changeListeners.clear();
}
