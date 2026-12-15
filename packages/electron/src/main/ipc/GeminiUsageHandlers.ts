/**
 * IPC handlers for the Gemini usage meter and the Antigravity CLI sign-in.
 */

import { app } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import { logger } from '../utils/logger';
import { safeHandle } from '../utils/ipcRegistry';
import { geminiUsageService, GeminiUsageData } from '../services/GeminiUsageService';
import { getEnhancedPath } from '../services/shellEnvironment';
import { AgyAccount, buildAgyLoginEnv } from '../services/agyAccount';
import { GeminiCodingAgentProvider } from '@nimbalyst/runtime/ai/server/providers/GeminiCodingAgentProvider';
import type { AgyLoginStatus } from '@nimbalyst/runtime/ai/server/providers/geminiAntigravity/agyUsage';

export interface GeminiCliLoginStatus extends AgyLoginStatus {
  installed: boolean;
}

/** The detached login child leads its own process group on POSIX; signal the group. */
function killLoginChild(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      /* fall back to the child alone */
    }
  }
  child.kill(signal);
}

const agyAccount = new AgyAccount({
  cliPath: () => GeminiCodingAgentProvider.cliPath(),
  // Detached, no shell: `agy login` opens the browser itself and exits when
  // the OAuth round trip completes.
  spawnLogin: (cliPath) =>
    spawn(cliPath, ['login'], {
      detached: true,
      shell: false,
      stdio: 'ignore',
      env: buildAgyLoginEnv(process.env, getEnhancedPath()),
    }),
  killChild: killLoginChild,
  readLoginStatus: () => GeminiCodingAgentProvider.readLoginStatus(),
});

export function registerGeminiUsageHandlers(): void {
  safeHandle('gemini-usage:get', async (): Promise<GeminiUsageData | null> => {
    try {
      return geminiUsageService.getCachedUsage() ?? (await geminiUsageService.refresh());
    } catch (error) {
      logger.main.error('[GeminiUsageHandlers] Error getting usage:', error);
      return null;
    }
  });

  // Throttled inside the service; the popover calls this when it opens.
  safeHandle('gemini-usage:refresh', async (): Promise<GeminiUsageData> => {
    return geminiUsageService.refresh();
  });

  safeHandle('gemini-agy:login-status', async (): Promise<GeminiCliLoginStatus> => {
    if (!GeminiCodingAgentProvider.cliPath()) return { installed: false, signedIn: false };
    return { installed: true, ...(await agyAccount.loginStatus()) };
  });

  safeHandle('gemini-agy:login', () => agyAccount.login());

  app.on('will-quit', () => agyAccount.stop());

  logger.main.info('[GeminiUsageHandlers] Gemini usage IPC handlers registered');
}
