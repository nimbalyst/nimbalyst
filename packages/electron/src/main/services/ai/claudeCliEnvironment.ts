/**
 * The environment for app-run Claude CLI commands that are not turns: the
 * readiness probe (`claude auth status`), the one-click sign-in
 * (`claude auth login`), and the terminal sign-in/sign-out flows.
 *
 * Same layers as a real turn (process env, login-shell env, `~/.claude`
 * settings env, API keys scrubbed, updater off, enhanced PATH, Windows HOME
 * from USERPROFILE) so a sign-in writes its credential where sessions read it.
 */

import { buildClaudeCliAuxiliaryEnvironment } from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import { ClaudeSettingsManager } from '../ClaudeSettingsManager';
import { getEnhancedPath, getShellEnvironment } from '../shellEnvironment';
import { logger } from '../../utils/logger';

export async function buildLayeredClaudeCliEnvironment(): Promise<NodeJS.ProcessEnv> {
  let settingsEnv: Record<string, string> = {};
  try {
    settingsEnv = await ClaudeSettingsManager.getInstance().getUserLevelEnv();
  } catch (error) {
    logger.ai.warn('[ClaudeCliEnvironment] Could not read Claude settings env:', error);
  }
  let shellEnv: Record<string, string> | null = null;
  try {
    shellEnv = getShellEnvironment();
  } catch {
    shellEnv = null;
  }
  let enhancedPath: string | undefined;
  try {
    enhancedPath = getEnhancedPath();
  } catch {
    enhancedPath = undefined;
  }
  return buildClaudeCliAuxiliaryEnvironment({
    processEnv: process.env,
    shellEnv,
    settingsEnv,
    enhancedPath,
  });
}

/**
 * The only variables whose values are written into a terminal command line.
 * Terminal.app echoes the command into the window and its scrollback, so a
 * value on the command line is visible to anyone who looks at the screen.
 * This is an allow-list of names whose values are never secret: where the CLI
 * keeps its credential, and our own updater switches. Everything else (proxy
 * URLs, provider selection, base URLs, tokens) is left to the login shell the
 * terminal starts, and the CLI applies `~/.claude/settings.json` env itself.
 * On Linux the terminal also receives the full environment through spawn's
 * `env` option, which never appears in the arguments.
 */
const TERMINAL_COMMAND_ENV_ALLOW_LIST = ['CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'DISABLE_UPDATES'] as const;

/** True when `value` looks like a URL that carries a username or password. */
function carriesUrlCredentials(value: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(value)) return true;
  try {
    const url = new URL(value);
    return url.username !== '' || url.password !== '';
  } catch {
    return false;
  }
}

/**
 * `KEY='value'` assignments (POSIX-quoted) for the allow-listed variables of
 * `env`, for use after `env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY`. A value
 * that carries URL credentials or a line break is dropped.
 */
export function terminalCommandEnvAssignments(env: NodeJS.ProcessEnv): string[] {
  const assignments: string[] = [];
  for (const key of TERMINAL_COMMAND_ENV_ALLOW_LIST) {
    const value = env[key];
    if (value === undefined || value === '') continue;
    if (/[\r\n]/.test(value) || carriesUrlCredentials(value)) continue;
    assignments.push(`${key}='${value.replace(/'/g, `'\\''`)}'`);
  }
  return assignments;
}
