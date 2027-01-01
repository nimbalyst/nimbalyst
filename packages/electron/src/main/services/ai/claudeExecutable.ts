import os from 'os';
import { existsSync } from 'fs';
import type { ClaudeCatalogProvider } from '@nimbalyst/runtime/ai/claudeAgentModelCatalog';
import { resolveClaudeCodeExecutablePath } from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import { getSettingsService } from '../SettingsService';
import { getEnhancedPath } from '../shellEnvironment';
import { resolveClaudeExecutablePath } from './claudeExecutableResolver';

/**
 * The Claude binary for app-run commands that are not turns: the global
 * "Custom Claude Installation" if set, else the bundled one. Never falls back
 * to a system `claude` the user did not choose, because turns do not either.
 */
export function resolveClaudeExecutable(): string | undefined {
  return getSettingsService().get('ai.customClaudeCodePath')
    || resolveClaudeCodeExecutablePath({ allowSystemFallback: false });
}

/**
 * The binary a Claude agent runs outside any project: Claude Agent uses
 * `resolveClaudeExecutable`, the CLI the `claude` its sessions launch.
 * Undefined when there is none.
 */
export function resolveClaudeExecutableForProvider(provider: ClaudeCatalogProvider): string | undefined {
  if (provider === 'claude-code') return resolveClaudeExecutable();
  const executable = resolveClaudeExecutablePath({
    customPath: getSettingsService().get('ai.customClaudeCodePath'),
    homedir: os.homedir(),
    pathExists: existsSync,
    enhancedPath: getEnhancedPath(),
  });
  // The bare command means no install was found.
  return executable === 'claude' ? undefined : executable;
}
