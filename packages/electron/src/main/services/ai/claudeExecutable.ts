import { resolveClaudeCodeExecutablePath } from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import { getSettingsService } from '../SettingsService';

/**
 * The Claude binary for app-run commands that are not turns: the global
 * "Custom Claude Installation" if set, else the bundled one. Never falls back
 * to a system `claude` the user did not choose, because turns do not either.
 */
export function resolveClaudeExecutable(): string | undefined {
  return getSettingsService().get('ai.customClaudeCodePath')
    || resolveClaudeCodeExecutablePath({ allowSystemFallback: false });
}
