import { useCallback, useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { AGENT_READINESS_CHANNELS } from '../../../shared/agentReadiness';
import { refreshAgentReadiness, startClaudeSignInAtom } from '../../store/atoms/agentReadiness';
import { openAICodexAuthVersionAtom } from '../../store/atoms/openAICodexAuth';
import { navigateToSettingsAtom } from '../../store/atoms/settingsNavigation';
import { setWindowModeAtom } from '../../store/atoms/windowMode';
import type { SettingsCategory } from '../Settings/SettingsSidebar';

/**
 * Tell main a non-Claude sign-in started or failed, so it can fire
 * `agent_sign_in_started` / `agent_sign_in_failed` and, when the agent's
 * readiness flips to signed in, `agent_sign_in_completed`. Claude's background
 * sign-in reports its own events from main.
 */
export function noteAgentSignInEvent(event: {
  provider: string;
  surface: string;
  outcome: 'started' | 'failed';
  reason?: string;
}): void {
  void window.electronAPI?.invoke(AGENT_READINESS_CHANNELS.signInEvent, event).catch(() => {});
}

/**
 * Re-check readiness when the window regains focus (the user may have signed
 * in from a terminal) and when the Codex auth file changes. Main coalesces
 * and rate-limits refreshes, so several surfaces calling this is cheap.
 */
export function useRefreshReadinessOnFocus(): void {
  const codexAuthVersion = useAtomValue(openAICodexAuthVersionAtom);
  const initialCodexVersion = useRef(codexAuthVersion);
  useEffect(() => {
    if (codexAuthVersion === initialCodexVersion.current) return;
    void refreshAgentReadiness();
  }, [codexAuthVersion]);

  useEffect(() => {
    const onFocus = () => { void refreshAgentReadiness(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
}

/**
 * Sign in to an agent from any surface. Claude runs the background sign-in
 * and opens its dialog; Codex starts its existing ChatGPT browser flow; any
 * other agent opens its settings panel. Returns whether a Codex flow is now
 * waiting on the browser (callers show "Waiting...").
 */
export function useAgentSignIn(surface: string): (agentId: string) => Promise<boolean> {
  const startClaudeSignIn = useSetAtom(startClaudeSignInAtom);
  const navigateToSettings = useSetAtom(navigateToSettingsAtom);
  const setWindowMode = useSetAtom(setWindowModeAtom);
  return useCallback(async (agentId: string) => {
    if (agentId === 'claude-code') {
      void startClaudeSignIn(surface);
      return false;
    }
    if (agentId === 'openai-codex') {
      noteAgentSignInEvent({ provider: agentId, surface, outcome: 'started' });
      const result = await window.electronAPI.invoke('openai-codex:login-chatgpt').catch((error: unknown) => ({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }));
      if (!result?.success) {
        noteAgentSignInEvent({ provider: agentId, surface, outcome: 'failed', reason: 'start_failed' });
        return false;
      }
      return true;
    }
    navigateToSettings({ category: agentId as SettingsCategory, scope: 'application' });
    setWindowMode('settings');
    return false;
  }, [surface, startClaudeSignIn, navigateToSettings, setWindowMode]);
}
