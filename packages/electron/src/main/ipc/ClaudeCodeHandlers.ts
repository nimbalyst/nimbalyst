import { spawn } from 'child_process';
import fs from 'fs';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '../utils/logger';
import { setupClaudeCodeEnvironment, resolveClaudeCodeExecutablePath, resolveNativeBinaryPath, findOrphanedClaudeUpdateFiles, describeMissingClaudeRuntime } from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import { AnalyticsService } from "../services/analytics/AnalyticsService.ts";
import { safeHandle } from '../utils/ipcRegistry';
import { buildLayeredClaudeCliEnvironment, terminalCommandEnvAssignments } from '../services/ai/claudeCliEnvironment';

// Use IPC component logger for this file
const log = logger.ipc;
const analytics = AnalyticsService.getInstance();

/**
 * The command a terminal runs to start the bundled Claude CLI with the
 * layered environment. Terminal.app and Linux terminal servers do not inherit
 * our environment, so only the allow-listed, never-secret variables are
 * written out (see terminalCommandEnvAssignments), and the API keys a turn
 * scrubs are unset. Escaped for a double-quoted AppleScript
 * or `bash -c "..."` string.
 */
function buildTerminalLaunch(binaryPath: string, env: NodeJS.ProcessEnv): string {
  const launch = ['env', '-u', 'ANTHROPIC_API_KEY', '-u', 'OPENAI_API_KEY', ...terminalCommandEnvAssignments(env), shellQuote(binaryPath)].join(' ');
  return launch.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Wrap a path for safe inclusion in a POSIX shell command (handles spaces and quotes). */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Resolve the working directory to open the login terminal in. Falls back to
 * undefined (terminal's default cwd) when no valid project folder is supplied.
 */
function resolveLoginCwd(workspacePath?: string): string | undefined {
  if (!workspacePath || typeof workspacePath !== 'string') return undefined;
  try {
    if (fs.existsSync(workspacePath) && fs.statSync(workspacePath).isDirectory()) {
      return workspacePath;
    }
  } catch (err: any) {
    log.warn('[ClaudeCodeHandlers] Ignoring invalid login cwd:', workspacePath, err?.message);
  }
  return undefined;
}

/**
 * Register Claude Code related IPC handlers
 */
export function registerClaudeCodeHandlers() {
  // #1476: resolution attempts manifest-verified recovery before reporting a missing runtime.
  try {
    if (!resolveNativeBinaryPath()) {
      const orphans = findOrphanedClaudeUpdateFiles();
      log.error(
        `[ClaudeCodeHandlers] Bundled Claude runtime unavailable at startup: ${describeMissingClaudeRuntime()}` +
          (orphans.length > 0 ? ` Orphaned files: ${orphans.join(', ')}` : '')
      );
    }
  } catch (err: any) {
    log.error('[ClaudeCodeHandlers] Claude runtime integrity check failed:', err?.message);
  }

  // Check login status
  safeHandle('claude-code:check-login', async () => {
    try {
      // Setup environment for packaged builds
      const env = setupClaudeCodeEnvironment();

      // Resolve the SAME binary the run path uses (sdkOptionsBuilder ->
      // resolveClaudeAgentCliPath, allowSystemFallback: false). Verification must
      // NOT pass via a system/npm `claude` that the bundled-binary-only run path
      // cannot use -- otherwise the widget reports "logged in" while every message
      // fails (e.g. a Windows update left claude.exe.old.<ts> with no claude.exe).
      // See NIM-895. (This intentionally does not consult the per-workspace custom
      // path override: check-login is a global check with no workspace context.)
      const nativeBinaryPath = resolveClaudeCodeExecutablePath({
        pathValue: env.PATH,
        allowSystemFallback: false,
      });

      // No bundled binary => the run path can't launch either. Report the broken
      // state honestly instead of falling through to the SDK (which could
      // self-resolve a system install and falsely confirm login).
      if (!nativeBinaryPath) {
        log.error('[ClaudeCodeHandlers] Bundled Claude runtime not found; cannot verify login');
        analytics.sendEvent('check_claude_login_error');
        return {
          isLoggedIn: false,
          hasOAuthToken: false,
          isExpired: false,
          error: describeMissingClaudeRuntime(),
        };
      }

      // CRITICAL: pass env to options so the SDK can find credentials. This is
      // especially important on Intel Macs where HOME may not be set correctly in
      // packaged builds without explicitly passing the environment.
      const options: any = {
        env,
        pathToClaudeCodeExecutable: nativeBinaryPath,
      };

      // Call query with proper signature: { prompt, options }
      // Use empty string prompt - SDK will write it directly without async iteration
      const session = query({
        prompt: '',
        options
      });

      // Get account info
      const accountInfo = await session.accountInfo();

      // If we got account info, user is logged in
      if (accountInfo && accountInfo.email) {
        analytics.sendEvent('check_claude_login_status', { isLoggedIn: true });
        return {
          isLoggedIn: true,
          hasOAuthToken: true,
          isExpired: false,
          email: accountInfo.email,
          organization: accountInfo.organization,
          subscriptionType: accountInfo.subscriptionType,
          tokenSource: accountInfo.tokenSource,
          apiKeySource: accountInfo.apiKeySource
        };
      }

      // No account info means not logged in
      analytics.sendEvent('check_claude_login_status', { isLoggedIn: false });
      return {
        isLoggedIn: false,
        hasOAuthToken: false,
        isExpired: true
      };
    } catch (error: any) {
      log.error('[ClaudeCodeHandlers] Login check failed:', error.message);
      analytics.sendEvent('check_claude_login_error');

      return {
        isLoggedIn: false,
        hasOAuthToken: false,
        isExpired: true,
        error: error.message
      };
    }
  });

  // Handle claude login command
  safeHandle('claude-code:login', async (_event, workspacePath?: string) => {
    try {
      const platform = process.platform;
      analytics.sendEvent('do_claude_code_login', {platform: platform});
      // The bundled binary and the same layered environment a turn uses, so
      // the sign-in writes its credential where sessions read it. A system
      // `claude` may keep its credential under a different config dir.
      const env = await buildLayeredClaudeCliEnvironment();
      const binaryPath = resolveClaudeCodeExecutablePath({
        pathValue: env.PATH,
        allowSystemFallback: false,
      });
      if (!binaryPath) {
        const expectedPkg = `@anthropic-ai/claude-agent-sdk-${platform}-${process.arch}`;
        throw new Error(`Claude Agent SDK native binary not found (looking for ${expectedPkg}, arch=${process.arch}). Check main.log for details.`);
      }

      // Open the login terminal in the current project folder so the CLI's
      // /login lands in the same directory the user is working in.
      const cwd = resolveLoginCwd(workspacePath);
      const escapedLaunch = buildTerminalLaunch(binaryPath, env);

      if (platform === 'darwin') {
        const cdPrefix = cwd ? `cd ${shellQuote(cwd)} && ` : '';
        const script = `
tell application "Terminal"
  activate
  do script "${cdPrefix}clear && echo 'Claude Code Authentication' && echo '' && echo 'Type /login and press Enter to authenticate.' && echo 'Complete the OAuth flow in your browser when prompted.' && echo 'When finished, type /quit to exit and close this window.' && echo '' && ${escapedLaunch}"
end tell`;

        spawn('osascript', ['-e', script], {
          env,
          detached: true,
          stdio: 'ignore'
        }).unref();
      } else if (platform === 'win32') {
        spawn('cmd', ['/c', 'start', '"Claude Code Authentication"', 'cmd', '/k', `echo Claude Code Authentication && echo. && echo Type /login and press Enter to authenticate. && echo Complete the OAuth flow in your browser when prompted. && echo When finished, type /quit to exit and close this window. && echo. && "${binaryPath}"`], {
          env,
          detached: true,
          stdio: 'ignore',
          shell: true,
          ...(cwd ? { cwd } : {})
        }).unref();
      } else {
        const cdPrefix = cwd ? `cd ${shellQuote(cwd)}; ` : '';
        const terminals = ['gnome-terminal', 'konsole', 'xterm', 'x-terminal-emulator'];
        let terminalOpened = false;

        for (const terminal of terminals) {
          try {
            spawn(terminal, ['-e', `bash -c "${cdPrefix}clear; echo 'Claude Code Authentication'; echo ''; echo 'Type /login and press Enter to authenticate.'; echo 'Complete the OAuth flow in your browser when prompted.'; echo 'When finished, type /quit to exit.'; echo ''; ${escapedLaunch}"`], {
              env,
              detached: true,
              stdio: 'ignore',
              ...(cwd ? { cwd } : {})
            }).unref();
            terminalOpened = true;
            break;
          } catch (error) {
            // Terminal not available, try next one
          }
        }

        if (!terminalOpened) {
          throw new Error('No terminal emulator found. Please run "' + binaryPath + '" manually and type /login to authenticate.');
        }
      }

      return {
        success: true,
        message: 'Terminal window opened. Type /login and press Enter to authenticate, then click "Refresh Status" to verify.'
      };
    } catch (error) {
      log.error('[ClaudeCodeHandlers] Login error:', error);
      throw error;
    }
  });

  // Handle claude logout command
  safeHandle('claude-code:logout', async () => {
    try {
      const platform = process.platform;
      analytics.sendEvent('do_claude_code_logout', {platform: platform});
      const env = await buildLayeredClaudeCliEnvironment();
      const binaryPath = resolveClaudeCodeExecutablePath({
        pathValue: env.PATH,
        allowSystemFallback: false,
      });
      if (!binaryPath) {
        const expectedPkg = `@anthropic-ai/claude-agent-sdk-${platform}-${process.arch}`;
        throw new Error(`Claude Agent SDK native binary not found (looking for ${expectedPkg}, arch=${process.arch}). Check main.log for details.`);
      }
      const escapedLaunch = buildTerminalLaunch(binaryPath, env);

      if (platform === 'darwin') {
        const script = `
tell application "Terminal"
  activate
  do script "clear && echo 'Claude Code Logout' && echo '' && echo 'Type /logout and press Enter to logout:' && echo '' && ${escapedLaunch}"
end tell`;

        spawn('osascript', ['-e', script], {
          env,
          detached: true,
          stdio: 'ignore'
        }).unref();
      } else if (platform === 'win32') {
        spawn('cmd', ['/c', 'start', '"Claude Code Logout"', 'cmd', '/k', `"${binaryPath}"`], {
          env,
          detached: true,
          stdio: 'ignore',
          shell: true
        }).unref();
      } else {
        const terminals = ['gnome-terminal', 'konsole', 'xterm', 'x-terminal-emulator'];
        let terminalOpened = false;

        for (const terminal of terminals) {
          try {
            spawn(terminal, ['-e', `bash -c "clear; echo 'Claude Code Logout'; echo ''; echo 'Type /logout and press Enter to logout:'; echo ''; ${escapedLaunch}"`], {
              env,
              detached: true,
              stdio: 'ignore'
            }).unref();
            terminalOpened = true;
            break;
          } catch (error) {
            // Terminal not available, try next one
          }
        }

        if (!terminalOpened) {
          throw new Error('No terminal emulator found. Please run "' + binaryPath + '" manually and type /logout in your terminal.');
        }
      }

      return {
        success: true,
        message: 'Terminal window opened. Type /logout and press Enter to complete logout.'
      };
    } catch (error) {
      log.error('[ClaudeCodeHandlers] Logout error:', error);
      throw error;
    }
  });
}
