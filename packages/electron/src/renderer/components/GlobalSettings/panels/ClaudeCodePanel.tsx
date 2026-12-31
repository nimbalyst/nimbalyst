import { AgentInstallation } from './agentCli/AgentInstallation';
import { AgentPanel } from './agentCli/AgentPanel';
import { InlineCode, PanelSection, PanelText } from './agentCli/PanelSection';
import { AuthMethodPicker, SignedInBox } from './agentCli/SignIn';
import { UsageIndicatorToggle } from './agentCli/UsageIndicatorToggle';
import React, { useState, useEffect, useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { agentReadinessByIdAtom } from '../../../store/atoms/agentReadiness';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { ProviderConfig, Model } from '../../Settings/SettingsView';
import { SettingsToggle } from '../SettingsToggle';
import { AlphaBadge, SETTINGS_ALPHA_TOOLTIP } from '../../common/AlphaBadge';
import { errorNotificationService } from '../../../services/ErrorNotificationService';
import { AvailableModelsSection, type ModelEffortDefaultsProps } from './AvailableModelsSection';

/** Props for the sibling Claude Code CLI subsection. */
interface ClaudeCliBundle {
  config: ProviderConfig;
  availableModels: Model[];
  loading: boolean;
  onToggle: (enabled: boolean) => void;
  onModelVisibilityToggle: (modelId: string, visible: boolean) => void;
  onSetAllVisible: (visible: boolean) => void;
  /** Per-model default effort; absent in project scope. */
  effort?: ModelEffortDefaultsProps;
}

interface ClaudeCodePanelProps {
  config: ProviderConfig;
  apiKeys: Record<string, string>;
  availableModels: Model[];
  loading: boolean;
  onToggle: (enabled: boolean) => void;
  onApiKeyChange: (key: string, value: string) => void;
  /** Hidden-set (denylist) handlers for the SDK provider. `visible` = not hidden. */
  onModelVisibilityToggle: (modelId: string, visible: boolean) => void;
  onSetAllVisible: (visible: boolean) => void;
  /** Per-model default effort for the SDK provider; absent in project scope. */
  effort?: ModelEffortDefaultsProps;
  onTestConnection: () => Promise<void>;
  onConfigChange: (updates: Partial<ProviderConfig>) => void;
  /** The terminal-CLI provider (`claude-code-cli`), toggled independently. */
  cli: ClaudeCliBundle;
  /** Scope this panel is rendered for: 'user' edits global settings, 'project' edits the workspace override. */
  scope?: 'user' | 'project';
  /** Workspace path required when scope is 'project'. */
  workspacePath?: string;
}

type AuthMethod = 'login' | 'api-key';

export function ClaudeCodePanel({
  config,
  apiKeys,
  availableModels,
  loading,
  onToggle,
  onApiKeyChange,
  onModelVisibilityToggle,
  onSetAllVisible,
  effort,
  onTestConnection,
  onConfigChange,
  cli,
  scope = 'user',
  workspacePath,
}: ClaudeCodePanelProps) {
  // Prefer the project override path; otherwise fall back to the workspace
  // currently focused in this window so the login terminal opens in the project.
  const activeWorkspacePath = useAtomValue(activeWorkspacePathAtom);
  const loginCwd = workspacePath ?? activeWorkspacePath ?? undefined;
  const [loginStatus, setLoginStatus] = useState<{
    isLoggedIn: boolean;
    error?: string;
    hasOAuthToken: boolean;
    isExpired: boolean;
    expiresAt?: string;
    scopes?: string[];
    email?: string;
    organization?: string;
    subscriptionType?: string;
    tokenSource?: string;
    apiKeySource?: string;
  } | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [selectedAuthMethod, setSelectedAuthMethod] = useState<AuthMethod>(
    config.authMethod as AuthMethod || 'login'
  );

  // Environment variables state
  const [envVars, setEnvVars] = useState<Record<string, string>>({});
  const [isLoadingEnv, setIsLoadingEnv] = useState(true);
  const [newEnvKey, setNewEnvKey] = useState('');
  const [newEnvValue, setNewEnvValue] = useState('');
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');

  // Custom Claude executable path. In project scope, `customClaudeCodePath` reflects the
  // workspace override (empty string when no override is set, inheriting the global value);
  // `globalCustomClaudeCodePath` carries the inherited global value to surface as placeholder.
  const [customClaudeCodePath, setCustomClaudeCodePathState] = useState('');
  const [globalCustomClaudeCodePath, setGlobalCustomClaudeCodePath] = useState('');
  const [hasProjectPathOverride, setHasProjectPathOverride] = useState(false);

  // Agent teams toggle (experimental) - stored as env var in ~/.claude/settings.json
  const [agentTeamsEnabled, setAgentTeamsEnabled] = useState(false);

  // Plan tracking toggle - stores plans in nimbalyst-local/plans/ with tracking frontmatter
  const [planTrackingEnabled, setPlanTrackingEnabledState] = useState(true);


  // Load environment variables
  const loadEnvVars = useCallback(async () => {
    try {
      setIsLoadingEnv(true);
      const env = await window.electronAPI.claudeCode.getEnv();
      setEnvVars(env);
      // Sync agent teams toggle from env var
      setAgentTeamsEnabled(env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS === '1');
    } catch (error) {
      console.error('Failed to load env vars:', error);
    } finally {
      setIsLoadingEnv(false);
    }
  }, []);

  // Save environment variables
  const saveEnvVars = useCallback(async (newEnvVars: Record<string, string>) => {
    try {
      await window.electronAPI.claudeCode.setEnv(newEnvVars);
      setEnvVars(newEnvVars);
      // Keep agent teams toggle in sync
      setAgentTeamsEnabled(newEnvVars.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS === '1');
    } catch (error) {
      console.error('Failed to save env vars:', error);
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      errorNotificationService.showError('Failed to save environment variables', `Failed to save environment variables: ${errorMessage}`);
    }
  }, []);

  // Toggle agent teams env var
  const handleToggleAgentTeams = useCallback(async (enabled: boolean) => {
    const previousEnvVars = envVars;
    setAgentTeamsEnabled(enabled);
    const newEnvVars = { ...envVars };
    if (enabled) {
      newEnvVars.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1';
    } else {
      delete newEnvVars.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;
    }
    try {
      await window.electronAPI.claudeCode.setEnv(newEnvVars);
      setEnvVars(newEnvVars);
    } catch (error) {
      console.error('Failed to toggle agent teams:', error);
      setAgentTeamsEnabled(!enabled);
      setEnvVars(previousEnvVars);
    }
  }, [envVars]);

  const installed = useAtomValue(agentReadinessByIdAtom)['claude-code']?.installed;
  useEffect(() => {
    if (installed) void checkLoginStatus();
  }, [installed]);

  useEffect(() => {
    loadEnvVars();

    loadSettings();
    // loadSettings depends on scope/workspacePath; rerun when they change so the
    // project-scoped panel reflects the active workspace's override.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadEnvVars, scope, workspacePath]);

  const checkLoginStatus = async () => {
    try {
      const status = await window.electronAPI.invoke('claude-code:check-login');
      setLoginStatus(status);
    } catch (error) {
      console.error('Failed to check login status:', error);
      setLoginStatus({ isLoggedIn: false, hasOAuthToken: false, isExpired: true });
    }
  };

  // Load standalone binary setting and check availability
  const loadSettings = async () => {
    try {
      const settings = await window.electronAPI.aiGetSettings();
      const globalPath = settings?.customClaudeCodePath ?? '';
      setGlobalCustomClaudeCodePath(globalPath);
      setPlanTrackingEnabledState(settings?.planTrackingEnabled ?? true);

      if (scope === 'project' && workspacePath) {
        const result = await window.electronAPI.invoke('ai:getProjectSettings', workspacePath);
        const projectPath = result?.success ? result?.overrides?.customClaudeCodePath : undefined;
        if (projectPath !== undefined) {
          setHasProjectPathOverride(true);
          setCustomClaudeCodePathState(projectPath);
        } else {
          setHasProjectPathOverride(false);
          setCustomClaudeCodePathState('');
        }
      } else {
        setHasProjectPathOverride(false);
        setCustomClaudeCodePathState(globalPath);
      }
    } catch (error) {
      console.error('[ClaudeCodePanel] Failed to load settings:', error);
    }
  };

  // Save custom Claude Code path. In project scope this writes to the workspace override;
  // an empty string clears the override (the project then inherits the global value).
  const handleSaveCustomClaudeCodePath = async (newPath: string) => {
    const previousPath = customClaudeCodePath;
    const previousHasOverride = hasProjectPathOverride;
    setCustomClaudeCodePathState(newPath);

    // Guard against a project-scoped edit accidentally falling through to the
    // global save path when workspacePath has not been threaded in yet.
    if (scope === 'project' && !workspacePath) {
      console.error('[ClaudeCodePanel] Project scope requires workspacePath to save customClaudeCodePath; aborting.');
      setCustomClaudeCodePathState(previousPath);
      setHasProjectPathOverride(previousHasOverride);
      return;
    }

    try {
      if (scope === 'project' && workspacePath) {
        const current = await window.electronAPI.invoke('ai:getProjectSettings', workspacePath);
        const baseOverrides = (current?.success && current?.overrides) ? { ...current.overrides } : {};
        if (newPath === '') {
          delete baseOverrides.customClaudeCodePath;
          setHasProjectPathOverride(false);
        } else {
          baseOverrides.customClaudeCodePath = newPath;
          setHasProjectPathOverride(true);
        }
        const saveResult = await window.electronAPI.invoke('ai:saveProjectSettings', workspacePath, baseOverrides);
        if (!saveResult?.success) {
          throw new Error(saveResult?.error || 'Failed to save project override');
        }
      } else {
        // Per-key write via SettingsService -- structurally cannot clobber
        // sibling AI settings the way the old aiSaveSettings blob path could.
        await window.electronAPI.settingsSet('ai.customClaudeCodePath', newPath);
        setGlobalCustomClaudeCodePath(newPath);
      }
      void checkLoginStatus();
    } catch (error) {
      console.error('[ClaudeCodePanel] Failed to save custom Claude Code path:', error);
      setCustomClaudeCodePathState(previousPath);
      setHasProjectPathOverride(previousHasOverride);
    }
  };

  // Save plan tracking setting
  const handleSetPlanTrackingEnabled = async (enabled: boolean) => {
    setPlanTrackingEnabledState(enabled);
    try {
      // Send only the changed field -- ai:saveSettings handles partial updates
      await window.electronAPI.aiSaveSettings({ planTrackingEnabled: enabled });
    } catch (error) {
      console.error('[ClaudeCodePanel] Failed to save plan tracking setting:', error);
      setPlanTrackingEnabledState(!enabled);
    }
  };

  const handleLogin = async () => {
    setIsLoggingIn(true);
    try {
      const result = await window.electronAPI.invoke('claude-code:login', loginCwd);
      if (result.success) {
        errorNotificationService.showInfo(
          'Claude Code login',
          result.message || 'Login initiated! Please complete authentication in the Terminal window (you may have to type /login to complete the process), then click "Refresh Status" to verify.',
          { duration: 0 },
        );
      }
    } catch (error: any) {
      errorNotificationService.showError('Login failed', `Login failed: ${error.message || 'Unknown error'}`);
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    try {
      const result = await window.electronAPI.invoke('claude-code:logout');
      if (result.success) {
        errorNotificationService.showInfo(
          'Claude Code logout',
          result.message || 'Logout initiated! Please wait for the Terminal window to complete, then click "Refresh Status" to verify.',
          { duration: 0 },
        );
      }
    } catch (error: any) {
      errorNotificationService.showError('Logout failed', `Logout failed: ${error.message || 'Unknown error'}`);
    }
  };

  // Used by both the agent and the Claude Code CLI below, which has no built-in version.
  const withInstallation = (settings: React.ReactNode) => (
    <AgentInstallation
      agentId="claude-code"
      customPath={[customClaudeCodePath, handleSaveCustomClaudeCodePath]}
      inheritedPath={scope === 'project' ? globalCustomClaudeCodePath : undefined}
      builtIn={!!config.enabled}
    >
      <UsageIndicatorToggle
        agentId="claude-code"
        gutterItem="claude-usage"
        description="Display API usage limits in the navigation gutter"
        testId="claude-agent-usage-indicator-toggle"
      />
      <SettingsToggle
        variant="enable"
        settingId="claude-code.plan-tracking"
        description="Save plans to nimbalyst-local/plans/ with tracking frontmatter. When disabled, plans use Claude Code's default behavior."
        checked={planTrackingEnabled}
        onChange={handleSetPlanTrackingEnabled}
      />
      <SettingsToggle
        variant="enable"
        settingId="claude-code.agent-teams"
        description="Allow Claude to coordinate multiple agents working together as a team. Uses more tokens but enables parallel work."
        checked={agentTeamsEnabled}
        onChange={handleToggleAgentTeams}
      />
      {settings}
    </AgentInstallation>
  );

  // Each agent keeps its own list. The page shows the one that belongs to the installation above it.
  const list = config.enabled ? { config, availableModels, loading, onModelVisibilityToggle, onSetAllVisible, effort } : cli;
  const modelList = (
    <AvailableModelsSection
      settingId="claude-code.models"
      models={list.availableModels}
      hiddenModels={list.config.hiddenModels || []}
      loading={list.loading}
      onVisibilityToggle={list.onModelVisibilityToggle}
      onSetAllVisible={list.onSetAllVisible}
      effort={list.effort}
    />
  );

  return (
    <>
    <AgentPanel agentId="claude-code" enabled={config.enabled} onToggle={onToggle}>
      {withInstallation(<>
      <PanelSection title="Authentication Method" settingId="claude-code.auth">
        {loginStatus?.error && (
          <p className="mb-3 select-text text-sm text-[var(--nim-error)]" role="alert">{loginStatus.error}</p>
        )}
        <div className="api-key-section">
          <AuthMethodPicker
            methods={[{ id: 'login', label: 'Claude Plan (Recommended)' }, { id: 'api-key', label: 'API Key' }]}
            selected={selectedAuthMethod}
            onSelect={(authMethod) => {
              setSelectedAuthMethod(authMethod);
              onConfigChange({ authMethod });
            }}
          />

          {/* Claude Plan Authentication */}
          {selectedAuthMethod === 'login' && (
            <>
              {loginStatus?.isLoggedIn ? (
                <>
                  <SignedInBox
                    title="Authenticated with Claude Plan"
                    account={[loginStatus.email, loginStatus.organization].filter(Boolean).join(' • ')}
                    signOutLabel="Logout"
                    onRefresh={checkLoginStatus}
                    onSignOut={handleLogout}
                  />

                  {/* Switch Account Info */}
                  <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-4">
                    Need to use a different Claude account? Logout above and login again.
                  </p>
                </>
              ) : (
                <>
                  {/* Not Logged In State */}
                  <div className="mb-4 p-4 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded-lg">
                    <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
                      Authenticate with your Claude Pro or Team subscription. No API credits needed.
                    </p>
                    <div className="flex gap-2">
                      <button
                        className="nim-btn-primary flex-1"
                        onClick={handleLogin}
                        disabled={isLoggingIn}
                      >
                        {isLoggingIn ? 'Opening Login...' : 'Login with Claude Plan'}
                      </button>
                      <button className="nim-btn-secondary" onClick={checkLoginStatus}>
                        Refresh
                      </button>
                    </div>
                    <p className="text-[11px] leading-relaxed text-[var(--nim-text-faint)] mt-2">
                      Opens Terminal for OAuth authentication. You may have to type /login to complete the process.
                    </p>
                  </div>
                </>
              )}
            </>
          )}

          {/* API Key Authentication */}
          {selectedAuthMethod === 'api-key' && (
            <>
              <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-3">
                Use an Anthropic API key. Pay-per-use with API credits from your Anthropic account.
              </p>
              <div className="api-key-row flex gap-2 items-center">
                <input
                  type="password"
                  value={apiKeys['claude-code'] || ''}
                  onChange={(e) => onApiKeyChange('claude-code', e.target.value)}
                  onFocus={(e) => e.target.select()}
                  placeholder="sk-ant-..."
                  className="api-key-input flex-1 py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
                />
                {apiKeys['claude-code'] ? (
                  <button
                    className={`test-button inline-flex items-center justify-center py-2 px-4 rounded-md text-sm font-medium whitespace-nowrap cursor-pointer transition-all bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] ${
                      config.testStatus === 'testing' ? 'opacity-60 cursor-wait' : ''
                    } ${config.testStatus === 'success' ? 'text-[var(--nim-success)] border-[var(--nim-success)]' : ''} ${
                      config.testStatus === 'error' ? 'text-[var(--nim-error)] border-[var(--nim-error)]' : ''
                    }`}
                    onClick={onTestConnection}
                    disabled={config.testStatus === 'testing'}
                  >
                    {config.testStatus === 'testing' ? 'Testing...' :
                     config.testStatus === 'success' ? '✓ Connected' :
                     config.testStatus === 'error' ? '✗ Failed' : 'Test'}
                  </button>
                ) : null}
              </div>
              {config.testMessage && config.testStatus === 'error' && (
                <div className="test-error text-xs mt-2 text-[var(--nim-error)]">{config.testMessage}</div>
              )}
            </>
          )}
        </div>
      </PanelSection>

      {modelList}

      <PanelSection title="Tool Permissions">
        <PanelText>
          Tool permissions are now managed per-project. When Claude Agent attempts to use a tool,
          you'll be prompted to allow or deny the action.
        </PanelText>
        <PanelText>
          To view or modify allowed tools for a project, go to{' '}
          <strong className="font-medium text-[var(--nim-text)]">Project Settings &gt; Permissions</strong>.
        </PanelText>
      </PanelSection>

      {/* Environment Variables are user-level only (~/.claude/settings.json applies
          to every workspace). Hiding this section in the Project tab prevents users
          from believing they're setting a per-project value when they're really
          changing global state. See issue #185. */}
      {scope === 'user' && (
      <PanelSection title="Environment Variables" settingId="claude-code.env">
        <PanelText>
          Configure environment variables that will be set for all Claude Code sessions.
          These are stored in <InlineCode>~/.claude/settings.json</InlineCode> and apply to every project.
        </PanelText>

        {isLoadingEnv ? (
          <div className="text-sm text-[var(--nim-text-muted)]">Loading...</div>
        ) : (
          <>
            {/* Existing env vars list */}
            {Object.keys(envVars).length > 0 && (
              <div className="env-vars-list space-y-2 mb-4">
                {Object.entries(envVars).map(([key, value]) => (
                  <div key={key} className="env-var-row flex items-center gap-2">
                    {editingKey === key ? (
                      <>
                        <input
                          type="text"
                          value={key}
                          disabled
                          className="flex-1 py-1.5 px-2 rounded text-sm bg-[var(--nim-bg-tertiary)] border border-[var(--nim-border)] text-[var(--nim-text-muted)] font-mono"
                        />
                        <span className="text-[var(--nim-text-muted)]">=</span>
                        <input
                          type="text"
                          value={editingValue}
                          onChange={(e) => setEditingValue(e.target.value)}
                          className="flex-[2] py-1.5 px-2 rounded text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] font-mono focus:border-[var(--nim-primary)] outline-none"
                          autoFocus
                        />
                        <button
                          onClick={() => {
                            const newEnvVars = { ...envVars, [key]: editingValue };
                            saveEnvVars(newEnvVars);
                            setEditingKey(null);
                            setEditingValue('');
                          }}
                          className="py-1.5 px-3 rounded text-xs font-medium bg-[var(--nim-primary)] text-white hover:bg-[var(--nim-primary-hover)] transition-colors"
                        >
                          Save
                        </button>
                        <button
                          onClick={() => {
                            setEditingKey(null);
                            setEditingValue('');
                          }}
                          className="py-1.5 px-3 rounded text-xs font-medium bg-[var(--nim-bg-tertiary)] border border-[var(--nim-border)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] transition-colors"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="flex-1 py-1.5 px-2 rounded text-sm bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)] font-mono truncate">{key}</span>
                        <span className="text-[var(--nim-text-muted)]">=</span>
                        <span className="flex-[2] py-1.5 px-2 rounded text-sm bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)] font-mono truncate">{value}</span>
                        <button
                          onClick={() => {
                            setEditingKey(key);
                            setEditingValue(value);
                          }}
                          className="py-1.5 px-3 rounded text-xs font-medium bg-[var(--nim-bg-tertiary)] border border-[var(--nim-border)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] transition-colors"
                        >
                          Edit
                        </button>
                        <button
                          onClick={() => {
                            const newEnvVars = { ...envVars };
                            delete newEnvVars[key];
                            saveEnvVars(newEnvVars);
                          }}
                          className="py-1.5 px-3 rounded text-xs font-medium bg-[var(--nim-bg-tertiary)] border border-[var(--nim-border)] text-[var(--nim-error)] hover:bg-[rgba(239,68,68,0.1)] transition-colors"
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Add new env var form */}
            <div className="add-env-var flex items-center gap-2">
              <input
                type="text"
                value={newEnvKey}
                onChange={(e) => setNewEnvKey(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ''))}
                placeholder="VARIABLE_NAME"
                className="flex-1 py-1.5 px-2 rounded text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] font-mono focus:border-[var(--nim-primary)] outline-none"
              />
              <span className="text-[var(--nim-text-muted)]">=</span>
              <input
                type="text"
                value={newEnvValue}
                onChange={(e) => setNewEnvValue(e.target.value)}
                placeholder="value"
                className="flex-[2] py-1.5 px-2 rounded text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] font-mono focus:border-[var(--nim-primary)] outline-none"
              />
              <button
                onClick={() => {
                  if (newEnvKey && newEnvKey.trim()) {
                    const newEnvVars = { ...envVars, [newEnvKey.trim()]: newEnvValue };
                    saveEnvVars(newEnvVars);
                    setNewEnvKey('');
                    setNewEnvValue('');
                  }
                }}
                disabled={!newEnvKey.trim()}
                className="py-1.5 px-3 rounded text-xs font-medium bg-[var(--nim-primary)] text-white hover:bg-[var(--nim-primary-hover)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Add
              </button>
            </div>
          </>
        )}
      </PanelSection>
      )}
      </>)}
    </AgentPanel>

      {/* Claude Code CLI — a separate provider (`claude-code-cli`) that runs the
          genuine `claude` binary in a terminal. Off by default: it's a workflow
          preference, not a prerequisite for using a Claude subscription. Enabled
          and trimmed independently of the SDK above. */}
      <PanelSection title={<>Claude Code CLI <AlphaBadge size="sm" tooltip={SETTINGS_ALPHA_TOOLTIP} /></>}>
        <PanelText>
          For people who prefer working in the <InlineCode>claude</InlineCode> command-line tool itself. It runs the genuine CLI in a terminal instead of the agent above. You don&rsquo;t need this to use your Claude subscription: Claude Agent already runs on your subscription once you sign in with your Claude plan. Enable or disable this set independently of the SDK.
        </PanelText>

        <SettingsToggle
          variant="enable"
          settingId="claude-code.cli"
          checked={cli.config.enabled ?? false}
          onChange={(checked) => cli.onToggle(checked)}
        />

        {cli.config.enabled && !config.enabled && withInstallation(modelList)}
      </PanelSection>
    </>
  );
}
