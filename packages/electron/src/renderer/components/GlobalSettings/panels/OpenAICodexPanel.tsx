import { CodexWindowsSandboxSection } from './CodexWindowsSandboxSection';
import { AgentInstallation } from './agentCli/AgentInstallation';
import { AgentPanel } from './agentCli/AgentPanel';
import { PanelSection } from './agentCli/PanelSection';
import { AuthMethodPicker, SignedInBox } from './agentCli/SignIn';
import { UsageIndicatorToggle } from './agentCli/UsageIndicatorToggle';
import { useCustomCliPath } from './agentCli/useAgentCli';
import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { ProviderConfig, Model } from '../../Settings/SettingsView';
import { agentReadinessByIdAtom } from '../../../store/atoms/agentReadiness';
import { openAICodexAuthVersionAtom } from '../../../store/atoms/openAICodexAuth';
import { AvailableModelsSection, type ModelEffortDefaultsProps } from './AvailableModelsSection';

interface OpenAICodexPanelProps {
  config: ProviderConfig;
  apiKeys: Record<string, string>;
  availableModels: Model[];
  loading: boolean;
  onToggle: (enabled: boolean) => void;
  onApiKeyChange: (key: string, value: string) => void;
  onModelToggle: (modelId: string, enabled: boolean) => void;
  onSelectAllModels: (selectAll: boolean) => void;
  onTestConnection: () => Promise<void>;
  onConfigChange: (updates: Partial<ProviderConfig>) => void;
  /** Hidden-set (denylist) handlers. `visible` = not hidden. */
  onModelVisibilityToggle: (modelId: string, visible: boolean) => void;
  onSetAllVisible: (visible: boolean) => void;
  /** Per-model default effort; absent in project scope. */
  effort?: ModelEffortDefaultsProps;
}

type AuthMethod = 'chatgpt' | 'api-key';

interface CodexAuthStatus {
  installed: boolean;
  isLoggedIn: boolean;
  authMode: 'apikey' | 'chatgpt' | 'chatgptAuthTokens' | null;
  email: string | null;
  planType: string | null;
  message: string;
  error?: string;
}

export function OpenAICodexPanel({
  config,
  onToggle,
  availableModels,
  loading,
  onModelVisibilityToggle,
  onSetAllVisible,
  effort,
}: OpenAICodexPanelProps) {
  const [authStatus, setAuthStatus] = useState<CodexAuthStatus | null>(null);
  const [authBusy, setAuthBusy] = useState<'checking' | 'chatgpt' | 'apikey' | 'logout' | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [pendingApiKey, setPendingApiKey] = useState('');
  const [selectedAuthMethod, setSelectedAuthMethod] = useState<AuthMethod>('chatgpt');

  const checkStatus = useCallback(async () => {
    setAuthBusy('checking');
    setAuthError(null);
    try {
      const result = await window.electronAPI.invoke('openai-codex:check-login') as CodexAuthStatus;
      setAuthStatus(result);
      if (result.error) setAuthError(result.error);
      if (result.authMode === 'apikey') setSelectedAuthMethod('api-key');
      else if (result.authMode === 'chatgpt') setSelectedAuthMethod('chatgpt');
    } catch (err: any) {
      setAuthError(err?.message ?? 'Failed to check Codex auth status');
    } finally {
      setAuthBusy(null);
    }
  }, []);

  // Re-check whenever the central listener reports the CLI's auth state moved
  // (login/logout writes auth.json outside the app). Counter-atom pattern from
  // docs/IPC_LISTENERS.md -- this panel must not subscribe to IPC itself.
  const authVersion = useAtomValue(openAICodexAuthVersionAtom);
  const [customPath] = useCustomCliPath('openai-codex');
  const installed = useAtomValue(agentReadinessByIdAtom)['openai-codex']?.installed;
  useEffect(() => {
    if (!config.enabled || !installed) return;
    checkStatus();
  }, [config.enabled, installed, checkStatus, authVersion, customPath]);

  const handleChatGptLogin = async () => {
    setAuthBusy('chatgpt');
    setAuthError(null);
    try {
      const result = await window.electronAPI.invoke('openai-codex:login-chatgpt') as { success: boolean; error?: string };
      if (!result.success) {
        setAuthError(result.error ?? 'Login failed');
      }
    } catch (err: any) {
      setAuthError(err?.message ?? 'Login failed');
    } finally {
      setAuthBusy(null);
    }
  };

  const handleApiKeyLogin = async () => {
    if (!pendingApiKey.trim()) {
      setAuthError('Enter an API key first');
      return;
    }
    setAuthBusy('apikey');
    setAuthError(null);
    try {
      const result = await window.electronAPI.invoke('openai-codex:login-apikey', pendingApiKey.trim()) as { success: boolean; error?: string };
      if (!result.success) {
        setAuthError(result.error ?? 'Login failed');
      } else {
        setPendingApiKey('');
        await checkStatus();
      }
    } catch (err: any) {
      setAuthError(err?.message ?? 'Login failed');
    } finally {
      setAuthBusy(null);
    }
  };

  const handleLogout = async () => {
    setAuthBusy('logout');
    setAuthError(null);
    try {
      const result = await window.electronAPI.invoke('openai-codex:logout') as { success: boolean; error?: string };
      if (!result.success) {
        setAuthError(result.error ?? 'Logout failed');
      } else {
        await checkStatus();
      }
    } catch (err: any) {
      setAuthError(err?.message ?? 'Logout failed');
    } finally {
      setAuthBusy(null);
    }
  };

  const isLoggedIn = !!authStatus?.isLoggedIn;
  const account = [authStatus?.email, authStatus?.planType].filter(Boolean).join(' • ');

  return (
    <AgentPanel agentId="openai-codex" enabled={config.enabled} onToggle={onToggle}>
      <AgentInstallation agentId="openai-codex">
        <UsageIndicatorToggle agentId="openai-codex" gutterItem="codex-usage" description="Display Codex usage limits in the navigation gutter" />

        {process.platform === 'win32' && <CodexWindowsSandboxSection />}

        <AvailableModelsSection
          settingId="openai-codex.models"
          models={availableModels}
          hiddenModels={config.hiddenModels || []}
          loading={loading}
          onVisibilityToggle={onModelVisibilityToggle}
          onSetAllVisible={onSetAllVisible}
          effort={effort}
        />

        <PanelSection title="Sign In" settingId="openai-codex.sign-in" className="codex-auth-section" testId="codex-auth-section">
          {isLoggedIn ? (
            <SignedInBox
              title={authStatus?.authMode === 'chatgpt' ? 'Signed in with ChatGPT' : authStatus?.authMode === 'apikey' ? 'Signed in with API key' : 'Signed in'}
              account={account}
              busy={authBusy !== null}
              signOutLabel={authBusy === 'logout' ? 'Signing out…' : 'Sign out'}
              signOutTestId="codex-logout"
              onRefresh={checkStatus}
              onSignOut={handleLogout}
            />
          ) : (
            <>
              <AuthMethodPicker
                methods={[
                  { id: 'chatgpt', label: 'ChatGPT (Recommended)', testId: 'codex-auth-method-chatgpt' },
                  { id: 'api-key', label: 'API Key', testId: 'codex-auth-method-apikey' },
                ]}
                selected={selectedAuthMethod}
                onSelect={setSelectedAuthMethod}
              />

              {selectedAuthMethod === 'chatgpt' && (
                <div className="mb-4 p-4 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded-lg">
                  <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
                    Authenticate with your ChatGPT Pro, Plus, or Team subscription. No API credits needed.
                  </p>
                  <div className="flex gap-2">
                    <button
                      className="nim-btn-primary flex-1"
                      onClick={handleChatGptLogin}
                      disabled={authBusy !== null}
                      data-testid="codex-login-chatgpt"
                    >
                      {authBusy === 'chatgpt' ? 'Opening browser…' : 'Sign in with ChatGPT'}
                    </button>
                    <button
                      className="nim-btn-secondary"
                      onClick={checkStatus}
                      disabled={authBusy !== null}
                    >
                      Refresh
                    </button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-[var(--nim-text-faint)] mt-2">
                    Opens your default browser. Complete the OpenAI sign-in flow; Nimbalyst updates automatically when you return.
                  </p>
                </div>
              )}

              {selectedAuthMethod === 'api-key' && (
                <div className="mb-4 p-4 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded-lg">
                  <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
                    Use an OpenAI API key. Pay-per-use with API credits — more expensive than the ChatGPT subscription path.
                  </p>
                  <div className="api-key-row flex gap-2 items-center">
                    <input
                      type="password"
                      value={pendingApiKey}
                      onChange={(e) => setPendingApiKey(e.target.value)}
                      onFocus={(e) => e.target.select()}
                      placeholder="sk-..."
                      className="api-key-input flex-1 py-2 px-3 rounded-md bg-[var(--nim-bg)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
                      data-testid="codex-apikey-input"
                    />
                    <button
                      className="nim-btn-primary"
                      onClick={handleApiKeyLogin}
                      disabled={authBusy !== null || !pendingApiKey.trim()}
                      data-testid="codex-login-apikey"
                    >
                      {authBusy === 'apikey' ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-[var(--nim-text-faint)] mt-2">
                    Stored by Codex in <code>~/.codex/auth.json</code>, not in Nimbalyst settings.
                  </p>
                </div>
              )}
            </>
          )}

          {authError && (
            <p className="text-xs text-[var(--nim-error)] mt-2" data-testid="codex-auth-error">{authError}</p>
          )}
        </PanelSection>
      </AgentInstallation>
    </AgentPanel>
  );
}
