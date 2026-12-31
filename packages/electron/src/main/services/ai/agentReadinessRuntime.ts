/**
 * Production wiring for agent readiness and the one-click Claude sign-in:
 * builds the Electron-bound dependencies and registers the IPC channels.
 * Called from registerSettingsHandlers so main/index.ts needs no change.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import { app, BrowserWindow, net, shell } from 'electron';
import { resolveClaudeCodeExecutablePath } from '@nimbalyst/runtime/electron/claudeCodeEnvironment';
import { resolveCodexBinaryPath } from '@nimbalyst/runtime/ai/server/protocols/codexAppServer/codexAppServerBinary';
import { resolvePackagedCodexBinaryPath } from '@nimbalyst/runtime/ai/server/providers/codex/codexBinaryPath';
import { AGENT_READINESS_CHANNELS, type ClaudeSignInState } from '../../../shared/agentReadiness';
import { safeHandle } from '../../utils/ipcRegistry';
import { logger } from '../../utils/logger';
import { hasReportedAgentReadiness, markAgentReadinessReported } from '../../utils/store';
import { AnalyticsService } from '../analytics/AnalyticsService';
import { getProviderCredentials } from '../credentials/providerCredentials';
import { getSettingsService } from '../SettingsService';
import { getEnhancedPath, getShellEnvironment } from '../shellEnvironment';
import {
  AgentReadinessService,
  connectHeadlessProbes,
  createFirstWindowShownGate,
  defaultHome,
  defaultReadFile,
  refreshHeadlessAgentAvailability,
  runClaudeAuthStatusProcess,
} from './agentReadiness';
import { buildLayeredClaudeCliEnvironment } from './claudeCliEnvironment';
import { refreshClaudeAgentModelCatalog } from './claudeAgentModelCatalogLoader';
import { AgentInstaller } from './onDemandAgents/AgentInstaller';
import { installAgentPackage } from './onDemandAgents/installAgentPackage';
import { getOnDemandAgent, onDemandAgentDir } from './onDemandAgents/onDemandAgents';
import { ClaudeSignInController } from './claudeSignIn';
import { resolveProviderApiKey } from './resolveProviderApiKey';
import type { AIServiceContext } from './ipc/AIServiceContext';

const STATIC_DEFAULT_PROVIDERS = ['claude-code', 'openai-codex', 'opencode', 'copilot-cli'] as const;

let service: AgentReadinessService | null = null;
let signIn: ClaudeSignInController | null = null;

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

function sendEvent(name: string, props: Record<string, unknown>): void {
  try {
    AnalyticsService.getInstance().sendEvent(name, props);
  } catch (error) {
    logger.ai.warn('[AgentReadiness] analytics failed:', error);
  }
}

export function getAgentReadinessService(): AgentReadinessService | null {
  return service;
}

export function registerAgentReadinessHandlers(ctx: AIServiceContext): void {
  const gate = createFirstWindowShownGate({ app, BrowserWindow });
  connectHeadlessProbes(gate, () => getEnhancedPath());

  const installer = new AgentInstaller({
    isOnDemand: (id) => !!getOnDemandAgent(id),
    install: (id, onProgress) => installAgentPackage(getOnDemandAgent(id)!, onDemandAgentDir(id)!, {
      // Electron's fetch follows the system proxy settings.
      fetch: (input, init) => net.fetch(input as string, init),
      onProgress,
    }),
    onChange: () => service?.republish(),
    onInstalled: (id) => {
      service?.recheck();
      if (id === 'claude-code') void refreshClaudeAgentModelCatalog({ force: true });
    },
    log: (message, error) => logger.ai.error(message, error),
  });

  service = new AgentReadinessService({
    platform: process.platform,
    home: defaultHome,
    processEnv: () => process.env,
    getEnhancedPath: () => getEnhancedPath(),
    getShellEnv: () => getShellEnvironment(),
    buildClaudeEnv: () => buildLayeredClaudeCliEnvironment(),
    // The live store, not the memoized normalized snapshot: an Enable click
    // writes through SettingsService, which does not invalidate that memo.
    // Untouched static-default providers take SettingsService's default
    // (Codex ships on there); detected ones fall through to detection.
    getProviderSettings: () => {
      const raw = ctx.getSettingsStore().get('providerSettings', {}) as Record<string, { enabled?: boolean } | undefined>;
      const merged = { ...raw };
      for (const id of STATIC_DEFAULT_PROVIDERS) {
        if (raw[id]?.enabled !== undefined) continue;
        try {
          const value = getSettingsService().get(`ai.provider.${id}` as never) as { enabled?: boolean } | undefined;
          if (typeof value?.enabled === 'boolean') merged[id] = { ...raw[id], enabled: value.enabled };
        } catch {
          // Unknown key: resolveProviderEnabled's default applies.
        }
      }
      return merged;
    },
    hasClaudeApiKey: () => {
      const settings = ctx.getNormalizedProviderSettings() as Record<string, { authMethod?: string } | undefined>;
      const authMethod = settings['claude-code']?.authMethod;
      if (authMethod !== 'api-key') return false;
      return !!resolveProviderApiKey(getProviderCredentials(), 'claude-code', undefined, authMethod);
    },
    resolveClaudeBinary: () => resolveClaudeCodeExecutablePath({ allowSystemFallback: false }),
    resolveCodexBinary: () => {
      try {
        return resolveCodexBinaryPath(() => resolvePackagedCodexBinaryPath());
      } catch {
        return undefined;
      }
    },
    getInstallState: (id) => installer.getState(id),
    runClaudeAuthStatus: runClaudeAuthStatusProcess,
    readFile: defaultReadFile,
    exists: (candidate) => fs.existsSync(candidate),
    refreshHeadless: (enhancedPath) => refreshHeadlessAgentAvailability(enhancedPath),
    whenFirstWindowShown: gate,
    broadcast,
    sendEvent,
    hasReportedReadiness: hasReportedAgentReadiness,
    markReadinessReported: markAgentReadinessReported,
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    log: (message, ...args) => logger.ai.info(message, ...args),
  });
  const readiness = service;

  signIn = new ClaudeSignInController({
    spawn: (command, args, options) => spawn(command, [...args], options),
    resolveBinary: () => resolveClaudeCodeExecutablePath({ allowSystemFallback: false }),
    buildEnv: () => buildLayeredClaudeCliEnvironment(),
    openExternal: (url) => shell.openExternal(url),
    recheck: async () => {
      await readiness.refresh({ force: true });
      return readiness.getSnapshot().agents.find((agent) => agent.id === 'claude-code')?.signedIn ?? 'unknown';
    },
    onState: (state: ClaudeSignInState) => broadcast(AGENT_READINESS_CHANNELS.claudeSignInChanged, state),
    sendEvent,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log: (message, ...args) => logger.ai.info(message, ...args),
    platform: process.platform,
  });
  const controller = signIn;
  app.on('will-quit', () => controller.dispose());

  safeHandle(AGENT_READINESS_CHANNELS.get, () => readiness.getSnapshot());
  safeHandle(AGENT_READINESS_CHANNELS.refresh, async () => {
    await readiness.refresh();
    return readiness.getSnapshot();
  });
  safeHandle(AGENT_READINESS_CHANNELS.install, (_event, id: unknown) => installer.install(String(id)));
  safeHandle(AGENT_READINESS_CHANNELS.claudeSignInStart, async (_event, params?: { surface?: unknown }) => {
    const surface = typeof params?.surface === 'string' && params.surface ? params.surface : 'unknown';
    return controller.start(surface);
  });
  safeHandle(AGENT_READINESS_CHANNELS.claudeSignInSubmitCode, (_event, code: unknown) => {
    if (typeof code !== 'string' || !code.trim()) throw new Error('A sign-in code is required');
    controller.submitCode(code);
  });
  safeHandle(AGENT_READINESS_CHANNELS.claudeSignInCancel, () => controller.cancel());
  safeHandle(AGENT_READINESS_CHANNELS.claudeSignInGet, () => controller.getState());
  safeHandle(AGENT_READINESS_CHANNELS.signInEvent, (_event, params?: { provider?: unknown; surface?: unknown; outcome?: unknown; reason?: unknown }) => {
    const provider = typeof params?.provider === 'string' ? params.provider : '';
    const surface = typeof params?.surface === 'string' ? params.surface : 'unknown';
    if (!provider) throw new Error('provider is required');
    if (params?.outcome === 'started') {
      readiness.noteSignInStarted(provider, surface);
      sendEvent('agent_sign_in_started', { provider, surface });
    } else if (params?.outcome === 'failed') {
      readiness.noteSignInEnded(provider);
      sendEvent('agent_sign_in_failed', {
        provider,
        surface,
        reason: typeof params.reason === 'string' ? params.reason : 'unknown',
      });
    } else {
      throw new Error('outcome must be started or failed');
    }
  });

  getSettingsService().subscribe((key) => {
    if (typeof key === 'string' && key.startsWith('ai.provider.')) readiness.republish();
  });

  readiness.start();
}
