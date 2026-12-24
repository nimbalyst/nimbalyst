/**
 * IPC handlers for the Antigravity CLI sign-in. The Gemini usage meter is
 * served by ProviderUsageHandlers.ts.
 */

import { app } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import { logger } from '../utils/logger';
import { safeHandle } from '../utils/ipcRegistry';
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

export function registerGeminiAgyHandlers(): void {
  safeHandle('gemini-agy:login-status', async (): Promise<GeminiCliLoginStatus> => {
    if (!GeminiCodingAgentProvider.cliPath()) return { installed: false, signedIn: false };
    return { installed: true, ...(await agyAccount.loginStatus()) };
  });

  safeHandle('gemini-agy:login', () => agyAccount.login());

  app.on('will-quit', () => agyAccount.stop());

  logger.main.info('[GeminiAgyHandlers] Antigravity CLI sign-in IPC handlers registered');
}
