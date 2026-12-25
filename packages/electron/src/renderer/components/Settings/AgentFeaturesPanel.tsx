import { track } from '../../analytics/track';
import React, { useCallback, useEffect, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import {
  advancedSettingsAtom,
  setAdvancedSettingsAtom,
  aiDebugSettingsAtom,
  setAIDebugSettingsAtom,
} from '../../store/atoms/appSettings';
import { autoCommitEnabledAtom, setAutoCommitEnabledAtom } from '../../store/atoms/autoCommitAtoms';
import { settingAtom } from '../../store/atoms/settingAtomFamily';
import { ALPHA_FEATURES, type AlphaFeatureTag } from '../../../shared/alphaFeatures';
import { AlphaBadge, SETTINGS_ALPHA_TOOLTIP } from '../common/AlphaBadge';
import { SettingsToggle } from '../GlobalSettings/SettingsToggle';
import { SETTINGS_CONTROLS, settingAnchor, type SettingId } from './settingsControls';
import { BUSY_SEND_OPTIONS, CHILD_REPORTING_OPTIONS, setUsageLimitAutoResume } from './settingsEdits';

const AGENT_FEATURE_TAGS = [
  'super-loops',
  'blitz',
  'meta-agent',
] as const satisfies readonly AlphaFeatureTag[];

interface WorkflowSourceSettings {
  workspaceClaudeCompatibilityEnabled: boolean;
  includeProjectClaudeSources: boolean;
  includeUserClaudeSources: boolean;
  extensionWorkflowsEnabled: boolean;
}

interface WorkflowExportSettings {
  codexEnabled: boolean;
  claudeGeneratedExtensionWorkflowsEnabled: boolean;
}

type AttachmentStagingMode = 'temp' | 'workspace' | 'custom';

/**
 * Whole-number setting edited as text and committed on blur or Enter, so a
 * half-typed value never reaches main. Anything below 1 reverts (#1931, #2102).
 */
function SpawnLimitInput({
  settingId,
  description,
  value,
  onCommit,
  testId,
}: {
  settingId: SettingId;
  description: string;
  value: number;
  onCommit: (value: number) => void;
  testId: string;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const parsed = Number(draft);
    if (Number.isInteger(parsed) && parsed >= 1) {
      if (parsed !== value) onCommit(parsed);
    } else {
      setDraft(String(value));
    }
  };
  return (
    <div {...settingAnchor(settingId)} className="agent-spawn-limit flex items-start justify-between gap-4 py-3">
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-[var(--nim-text)] leading-tight">{SETTINGS_CONTROLS[settingId].title}</div>
        <div className="text-xs text-[var(--nim-text-muted)] leading-snug mt-0.5">{description}</div>
      </div>
      <input
        type="number"
        min={1}
        step={1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
        className="w-24 py-1.5 px-3 rounded-md text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
        data-testid={testId}
      />
    </div>
  );
}

export function AgentFeaturesPanel() {
  const [externalSessionFollowEnabled, setExternalSessionFollowEnabled] = useAtom(settingAtom('app.externalSessionFollowEnabled'));
  const [maxConcurrentChildSessions, setMaxConcurrentChildSessions] = useAtom(settingAtom('agent.maxConcurrentChildSessions'));
  const [maxLifetimeChildSessions, setMaxLifetimeChildSessions] = useAtom(settingAtom('agent.maxLifetimeChildSessions'));
  const [childReportingMode, setChildReportingMode] = useAtom(settingAtom('ai.childReportingMode'));
  const [settings] = useAtom(advancedSettingsAtom);
  const [, updateSettings] = useAtom(setAdvancedSettingsAtom);
  const { alphaFeatures } = settings;

  const autoCommitEnabled = useAtomValue(autoCommitEnabledAtom);
  const setAutoCommitEnabled = useSetAtom(setAutoCommitEnabledAtom);
  const usageLimitAutoResumeEnabled = useAtomValue(settingAtom('ai.usageLimitAutoResumeEnabled'));

  const [showMcpSessionStatus, setShowMcpSessionStatus] = useAtom(
    settingAtom('ai.showMcpSessionStatus'),
  ) as [boolean, (value: boolean) => void];
  const [busySendBehavior, setBusySendBehavior] = useAtom(settingAtom('ai.busySendBehavior'));

  const [chatShowMessageTimes, setChatShowMessageTimes] = useAtom(
    settingAtom('ai.chatShowMessageTimes'),
  ) as [boolean, (value: boolean) => void];

  const [promptSuggestionsEnabled, setPromptSuggestionsEnabled] = useAtom(
    settingAtom('ai.promptSuggestionsEnabled'),
  ) as [boolean, (value: boolean) => void];

  const [claudeInChromeEnabled, setClaudeInChromeEnabled] = useAtom(
    settingAtom('ai.claudeInChromeEnabled'),
  ) as [boolean, (value: boolean) => void];

  const [aiDebugSettings] = useAtom(aiDebugSettingsAtom);
  const [, updateAIDebugSettings] = useAtom(setAIDebugSettingsAtom);
  const { showToolCalls, chatShowToolCalls, aiDebugLogging } = aiDebugSettings;
  const [workflowSettingsLoading, setWorkflowSettingsLoading] = useState(false);
  const [preferredAgentLanguage, setPreferredAgentLanguage] = useState<string>('');
  const [apiUpstreamUrl, setApiUpstreamUrl] = useState<string>('');
  const [apiUpstreamError, setApiUpstreamError] = useState<string | null>(null);
  const [attachmentStagingMode, setAttachmentStagingMode] = useState<AttachmentStagingMode>('temp');
  const [persistedAttachmentStagingMode, setPersistedAttachmentStagingMode] = useState<AttachmentStagingMode>('temp');
  const [attachmentCustomPath, setAttachmentCustomPath] = useState('');
  const [attachmentStagingError, setAttachmentStagingError] = useState<string | null>(null);
  const [currentWorkspacePath, setCurrentWorkspacePath] = useState<string | null>(null);
  const [offerAttachmentGitignore, setOfferAttachmentGitignore] = useState(false);
  const [addAttachmentGitignore, setAddAttachmentGitignore] = useState(true);
  const [workflowSourceSettings, setWorkflowSourceSettings] = useState<WorkflowSourceSettings>({
    workspaceClaudeCompatibilityEnabled: false,
    includeProjectClaudeSources: false,
    includeUserClaudeSources: false,
    extensionWorkflowsEnabled: false,
  });
  const [workflowExportSettings, setWorkflowExportSettings] = useState<WorkflowExportSettings>({
    codexEnabled: false,
    claudeGeneratedExtensionWorkflowsEnabled: false,
  });

  const isDevelopment = import.meta.env.DEV;

  const handleAlphaToggle = (tag: AlphaFeatureTag, enabled: boolean) => {
    updateSettings({
      alphaFeatures: { ...alphaFeatures, [tag]: enabled },
    });
    track('alpha_feature_toggled', {
      feature_tag: tag,
      enabled,
      source: 'agent_features_panel',
    });
  };

  const features = AGENT_FEATURE_TAGS
    .map((tag) => ALPHA_FEATURES.find((f) => f.tag === tag))
    .filter((f): f is (typeof ALPHA_FEATURES)[number] => f != null);

  useEffect(() => {
    const loadAgentWorkflowSettings = async () => {
      try {
        const settings = await window.electronAPI.claudeCode.getSettings();
        const workflowSettings = await window.electronAPI.agentWorkflows.getSettings();
        setApiUpstreamUrl(settings.apiUpstreamUrl ?? '');
        setWorkflowSourceSettings({
          workspaceClaudeCompatibilityEnabled: workflowSettings.sourceSettings.workspaceClaudeCompatibilityEnabled,
          includeProjectClaudeSources: workflowSettings.sourceSettings.includeProjectClaudeSources ?? settings.projectCommandsEnabled,
          includeUserClaudeSources: workflowSettings.sourceSettings.includeUserClaudeSources ?? settings.userCommandsEnabled,
          extensionWorkflowsEnabled: workflowSettings.sourceSettings.extensionWorkflowsEnabled,
        });
        setWorkflowExportSettings(workflowSettings.exportSettings);
      } catch (err) {
        console.error('Failed to load agent workflow settings:', err);
      }
    };

    loadAgentWorkflowSettings();
  }, []);

  useEffect(() => {
    const loadAttachmentSettings = async () => {
      try {
        const [config, workspace] = await Promise.all([
          window.electronAPI.invoke('attachment-staging:get-settings'),
          window.electronAPI.invoke('workspace:get-current'),
        ]) as [
          { mode: AttachmentStagingMode; customPath?: string },
          { path?: string } | null,
        ];
        setAttachmentStagingMode(config.mode);
        setPersistedAttachmentStagingMode(config.mode);
        setAttachmentCustomPath(config.customPath ?? '');
        const workspacePath = workspace?.path ?? null;
        setCurrentWorkspacePath(workspacePath);
        if (workspacePath) {
          const status = await window.electronAPI.invoke(
            'attachment:workspace-staging-status',
            workspacePath,
          ) as { shouldOffer: boolean };
          setOfferAttachmentGitignore(status.shouldOffer);
        }
      } catch (err) {
        console.error('Failed to load attachment staging settings:', err);
      }
    };
    void loadAttachmentSettings();
  }, []);

  const saveAttachmentStaging = useCallback(async (
    mode: AttachmentStagingMode,
    customPath = attachmentCustomPath,
  ) => {
    setAttachmentStagingError(null);
    try {
      const saved = await window.electronAPI.invoke('attachment-staging:set-settings', {
        mode,
        ...(mode === 'custom' ? { customPath } : {}),
      }) as { mode: AttachmentStagingMode; customPath?: string };
      setAttachmentStagingMode(saved.mode);
      setPersistedAttachmentStagingMode(saved.mode);
      setAttachmentCustomPath(saved.customPath ?? customPath);
      if (mode === 'workspace' && addAttachmentGitignore && offerAttachmentGitignore && currentWorkspacePath) {
        await window.electronAPI.invoke('attachment:append-workspace-gitignore', currentWorkspacePath);
        setOfferAttachmentGitignore(false);
      }
    } catch (err) {
      setAttachmentStagingError(err instanceof Error ? err.message : String(err));
    }
  }, [addAttachmentGitignore, attachmentCustomPath, currentWorkspacePath, offerAttachmentGitignore]);

  useEffect(() => {
    const loadPreferredAgentLanguage = async () => {
      try {
        const language = await window.electronAPI.invoke('preferred-agent-language:get');
        setPreferredAgentLanguage(typeof language === 'string' ? language : '');
      } catch (err) {
        console.error('Failed to load preferred agent language:', err);
      }
    };
    loadPreferredAgentLanguage();
  }, []);

  const handlePreferredAgentLanguageChange = useCallback(async (value: string) => {
    setPreferredAgentLanguage(value);
    try {
      await window.electronAPI.invoke('preferred-agent-language:set', value);
    } catch (err) {
      console.error('Failed to save preferred agent language:', err);
    }
  }, []);

  // Persist on blur (not per-keystroke) so a half-typed URL doesn't flash a
  // validation error. The main process re-validates (loopback-only) and returns
  // the error to surface inline; a value it rejects is NOT saved.
  const handleApiUpstreamBlur = useCallback(async () => {
    try {
      const result = await window.electronAPI.claudeCode.setApiUpstreamUrl(apiUpstreamUrl);
      if (result.success) {
        setApiUpstreamError(null);
      } else {
        setApiUpstreamError(result.error);
      }
    } catch (err) {
      setApiUpstreamError(err instanceof Error ? err.message : 'Failed to save upstream URL');
    }
  }, [apiUpstreamUrl]);

  const handleWorkflowSourceToggle = useCallback(async (
    key: keyof WorkflowSourceSettings,
    enabled: boolean,
  ) => {
    setWorkflowSettingsLoading(true);
    try {
      const next = await window.electronAPI.agentWorkflows.setSourceSettings({ [key]: enabled });
      setWorkflowSourceSettings(next);
    } catch (err) {
      console.error('Failed to update workflow source settings:', err);
    } finally {
      setWorkflowSettingsLoading(false);
    }
  }, []);

  const handleWorkflowExportToggle = useCallback(async (
    key: keyof WorkflowExportSettings,
    enabled: boolean,
  ) => {
    setWorkflowSettingsLoading(true);
    try {
      const next = await window.electronAPI.agentWorkflows.setExportSettings({ [key]: enabled });
      setWorkflowExportSettings(next);
    } catch (err) {
      console.error('Failed to update workflow export settings:', err);
    } finally {
      setWorkflowSettingsLoading(false);
    }
  }, []);

  return (
    <div className="provider-panel flex flex-col">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)]">
          Agent Features
        </h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Settings that control how agent sessions behave.
        </p>
      </div>

      <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]">
        <SettingsToggle
          checked={autoCommitEnabled}
          onChange={(checked) => {
            setAutoCommitEnabled(checked);
            track('auto_commit_toggled', { enabled: checked });
          }}
          settingId="agent-features.auto-commit"
          description="Automatically approve when Claude proposes git commits."
        />

        <SettingsToggle
          checked={usageLimitAutoResumeEnabled}
          onChange={(checked) => {
            setUsageLimitAutoResume(checked).catch((error: unknown) => {
              console.error('[AgentFeaturesPanel] Failed to set usage-limit auto-resume:', error);
            });
          }}
          settingId="agent-features.usage-limit-resume"
          description="When a Claude usage limit stops a session, continue it automatically once the limit resets."
          testId="usage-limit-auto-resume-toggle"
        />

        <SettingsToggle
          checked={externalSessionFollowEnabled}
          onChange={setExternalSessionFollowEnabled}
          settingId="agent-features.follow-external"
          description="Automatically follow Claude Code and Codex CLI sessions in open workspaces and their worktrees only. Off by default."
          testId="external-session-follow-setting"
        />

        <SettingsToggle
          checked={showMcpSessionStatus}
          onChange={(checked) => setShowMcpSessionStatus(checked)}
          settingId="agent-features.mcp-status"
          description="Show a chip in the session header listing this session's MCP servers, which are connected, and which never reached it."
          testId="show-mcp-session-status-toggle"
        />

        <SettingsToggle
          checked={promptSuggestionsEnabled}
          onChange={(checked) => setPromptSuggestionsEnabled(checked)}
          settingId="agent-features.prompt-suggestions"
          description="After a Claude Code turn you started, show a predicted next prompt in the input. Press Tab to fill it in, then Enter to send. Each suggestion is one extra model call that reuses the conversation cache."
          testId="prompt-suggestions-toggle"
        />

        <SettingsToggle
          checked={claudeInChromeEnabled}
          onChange={(checked) => setClaudeInChromeEnabled(checked)}
          settingId="agent-features.claude-in-chrome"
          description="Let Claude Code sessions control your Chrome browser through the Claude in Chrome extension. Requires the extension to be installed and signed in. Applies to new sessions; existing sessions pick it up on their next message."
          testId="claude-in-chrome-toggle"
        />

        <div {...settingAnchor('agent-features.busy-send')} className="agent-busy-send-behavior flex items-start justify-between gap-4 py-3">
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-[var(--nim-text)] leading-tight">
              Sending while the agent is working
            </div>
            <div className="text-xs text-[var(--nim-text-muted)] leading-snug mt-0.5">
              What the send key does while a turn is running. Claude Agent and Codex (app-server) can accept text during a turn. Attachments and unsupported providers use the queue in this mode. Cmd/Ctrl+Shift+Enter always queues.
            </div>
          </div>
          <select
            value={busySendBehavior}
            onChange={(e) => setBusySendBehavior(e.target.value as typeof busySendBehavior)}
            className="py-1.5 px-3 rounded-md text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            data-testid="busy-send-behavior-select"
          >
            {BUSY_SEND_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>

        <div {...settingAnchor('agent-features.preferred-language')} className="agent-preferred-language flex items-start justify-between gap-4 py-3">
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-[var(--nim-text)] leading-tight">
              Preferred Agent Language
            </div>
            <div className="text-xs text-[var(--nim-text-muted)] leading-snug mt-0.5">
              Preferred language for AI-generated session names (e.g. "Japanese", "ja", "Spanish"). Leave blank to let the agent pick based on the conversation.
            </div>
          </div>
          <input
            type="text"
            value={preferredAgentLanguage}
            onChange={(e) => handlePreferredAgentLanguageChange(e.target.value)}
            placeholder="e.g. ja"
            className="w-40 py-1.5 px-3 rounded-md text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            data-testid="preferred-agent-language-input"
          />
        </div>

        <SpawnLimitInput
          settingId="agent-features.max-concurrent-children"
          description="How many sessions one agent can have running at once through spawn_session or create_session. Default 4."
          value={maxConcurrentChildSessions}
          onCommit={setMaxConcurrentChildSessions}
          testId="max-concurrent-child-sessions-input"
        />

        <SpawnLimitInput
          settingId="agent-features.max-lifetime-children"
          description="How many sessions one agent can create in total. Archived child sessions do not count. Default 50."
          value={maxLifetimeChildSessions}
          onCommit={setMaxLifetimeChildSessions}
          testId="max-lifetime-child-sessions-input"
        />

        <div {...settingAnchor('agent-features.child-reporting')} className="agent-child-reporting-mode flex items-start justify-between gap-4 py-3">
          <div className="flex-1 min-w-0">
            <label htmlFor="child-reporting-mode" className="block text-sm font-medium text-[var(--nim-text)] leading-tight">
              Child Session Reporting
            </label>
            <div id="child-reporting-help" className="text-xs text-[var(--nim-text-muted)] leading-snug mt-0.5">
              Automatic lets opted-in child sessions send updates and wake their parent. Manual requires an explicit message.
            </div>
          </div>
          <select
            id="child-reporting-mode"
            aria-describedby="child-reporting-help"
            value={childReportingMode}
            onChange={(e) => setChildReportingMode(e.target.value === 'manual' ? 'manual' : 'automatic')}
            className="py-1.5 px-3 rounded-md text-sm bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            data-testid="child-reporting-mode-select"
          >
            {CHILD_REPORTING_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>

        <div
          {...settingAnchor('agent-features.attachment-staging')}
          className="attachment-staging-settings mt-3 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3"
          data-testid="attachment-staging-settings"
        >
          <div className="text-sm font-semibold text-[var(--nim-text)]">Attachment staging directory</div>
          <p className="mb-3 mt-1 text-xs leading-relaxed text-[var(--nim-text-muted)]">
            Choose where files are placed before an agent reads them. OS temporary storage keeps current behavior; workspace storage avoids broad AppData deny rules.
          </p>
          <div className="flex flex-col gap-2">
            {([
              ['temp', 'OS temporary directory'],
              ['workspace', 'nimbalyst-local/attachments/ in each workspace'],
              ['custom', 'Custom absolute directory'],
            ] as Array<[AttachmentStagingMode, string]>).map(([mode, label]) => (
              <label key={mode} className="flex cursor-pointer items-center gap-2 text-sm text-[var(--nim-text)]">
                <input
                  type="radio"
                  name="attachment-staging-mode"
                  checked={attachmentStagingMode === mode}
                  onChange={() => {
                    setAttachmentStagingMode(mode);
                    if (mode === 'temp') {
                      void saveAttachmentStaging(mode);
                    } else if (mode === 'custom' && attachmentCustomPath.trim()) {
                      void saveAttachmentStaging(mode);
                    } else if (mode === 'workspace' && !offerAttachmentGitignore) {
                      void saveAttachmentStaging(mode);
                    }
                  }}
                />
                {label}
              </label>
            ))}
          </div>
          {attachmentStagingMode === 'custom' && (
            <input
              type="text"
              value={attachmentCustomPath}
              onChange={(event) => setAttachmentCustomPath(event.target.value)}
              onBlur={() => { if (attachmentCustomPath.trim()) void saveAttachmentStaging('custom', attachmentCustomPath); }}
              placeholder="C:\\Nimbalyst\\attachments or /path/to/attachments"
              spellCheck={false}
              className="mt-3 w-full rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg)] px-3 py-1.5 text-sm text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            />
          )}
          {attachmentStagingMode === 'workspace' && offerAttachmentGitignore && currentWorkspacePath && (
            <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm text-[var(--nim-text-muted)]">
              <input
                type="checkbox"
                checked={addAttachmentGitignore}
                onChange={(event) => setAddAttachmentGitignore(event.target.checked)}
              />
              Add nimbalyst-local/attachments/ to this workspace&apos;s .gitignore
            </label>
          )}
          {attachmentStagingMode === 'workspace' &&
            (persistedAttachmentStagingMode !== 'workspace' || offerAttachmentGitignore) && (
              <button
                type="button"
                className="nim-btn-primary mt-3"
                onClick={() => void saveAttachmentStaging('workspace')}
              >
                Apply workspace staging
              </button>
            )}
          {attachmentStagingError && (
            <p className="select-text mb-0 mt-2 text-xs text-[var(--nim-error)]">{attachmentStagingError}</p>
          )}
        </div>
      </div>

      <div className="provider-panel-section">
        <div className="flex items-center gap-2 mb-2">
          <h4 className="provider-panel-section-title text-base font-semibold text-[var(--nim-text)] m-0">Experimental</h4>
          <AlphaBadge size="sm" tooltip={SETTINGS_ALPHA_TOOLTIP} />
        </div>

        <div className="flex items-start gap-2 p-3 mb-3 rounded border border-[var(--nim-warning)]/30 bg-[var(--nim-warning)]/10">
          <MaterialSymbol icon="science" size={16} className="text-[var(--nim-warning)] shrink-0 mt-0.5" />
          <p className="m-0 text-[13px] text-[var(--nim-text)] leading-snug">
            These features may change, regress, or be removed. Some require a restart to take full effect.
          </p>
        </div>

        <div {...settingAnchor('agent-features.api-upstream')} className="claude-api-upstream mb-4 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3">
          <h5 className="text-sm font-semibold mb-1.5 text-[var(--nim-text)]">
            Custom Claude API upstream
          </h5>
          <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-2">
            Route the Claude Code CLI's API traffic through a local proxy (e.g. a token-compression
            layer, gateway, or cache) before it reaches Anthropic. Leave blank to connect directly.
            A base path is honored — e.g. <code>http://127.0.0.1:8787/anthropic</code>.
          </p>
          <div className="flex items-start gap-2 p-2 mb-2 rounded border border-[var(--nim-warning)]/30 bg-[var(--nim-warning)]/10">
            <MaterialSymbol icon="lock" size={14} className="text-[var(--nim-warning)] shrink-0 mt-0.5" />
            <p className="m-0 text-[12px] text-[var(--nim-text)] leading-snug">
              This host receives your subscription token and full prompt content, so only loopback
              addresses (<code>127.0.0.1</code>, <code>localhost</code>) are allowed. Restart sessions to apply.
            </p>
          </div>
          <input
            type="text"
            value={apiUpstreamUrl}
            onChange={(e) => {
              setApiUpstreamUrl(e.target.value);
              if (apiUpstreamError) setApiUpstreamError(null);
            }}
            onBlur={handleApiUpstreamBlur}
            placeholder="http://127.0.0.1:8787/anthropic"
            spellCheck={false}
            className="w-full py-1.5 px-3 rounded-md text-sm bg-[var(--nim-bg)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
            data-testid="claude-api-upstream-input"
          />
          {apiUpstreamError && (
            <p className="claude-api-upstream-error mt-1.5 text-xs text-[var(--nim-error)] leading-snug">
              {apiUpstreamError}
            </p>
          )}
        </div>

        <div className="mb-4 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-3">
          <h5 className="text-sm font-semibold mb-1.5 text-[var(--nim-text)]">
            Agent skills and commands compatibility
          </h5>
          <p className="text-xs leading-relaxed text-[var(--nim-text-muted)] mb-2">
            Control which command and skill sources feed the shared picker and which generated compatibility exports are written for Claude Code and Codex.
          </p>

          <div className="border-b border-[var(--nim-border)] mb-2">
            <SettingsToggle
              checked={workflowSourceSettings.workspaceClaudeCompatibilityEnabled}
              onChange={(checked) => handleWorkflowSourceToggle('workspaceClaudeCompatibilityEnabled', checked)}
              disabled={workflowSettingsLoading}
              settingId="agent-features.workflows-claude-compat"
              description="Import project and user .claude commands and skills into the shared workflow registry."
            />
            <SettingsToggle
              checked={workflowSourceSettings.includeProjectClaudeSources}
              onChange={(checked) => handleWorkflowSourceToggle('includeProjectClaudeSources', checked)}
              disabled={workflowSettingsLoading || !workflowSourceSettings.workspaceClaudeCompatibilityEnabled}
              settingId="agent-features.workflows-project"
              description="Include .claude/commands and .claude/skills from the current workspace."
            />
            <SettingsToggle
              checked={workflowSourceSettings.includeUserClaudeSources}
              onChange={(checked) => handleWorkflowSourceToggle('includeUserClaudeSources', checked)}
              disabled={workflowSettingsLoading || !workflowSourceSettings.workspaceClaudeCompatibilityEnabled}
              settingId="agent-features.workflows-user"
              description="Include ~/.claude commands and skills when you want user-level compatibility in the picker and exports."
            />
            <SettingsToggle
              checked={workflowSourceSettings.extensionWorkflowsEnabled}
              onChange={(checked) => handleWorkflowSourceToggle('extensionWorkflowsEnabled', checked)}
              disabled={workflowSettingsLoading}
              settingId="agent-features.workflows-extensions"
              description="Load provider-neutral agentWorkflows contributions and legacy Claude plugin workflows from enabled extensions."
            />
          </div>

          <div>
            <SettingsToggle
              checked={workflowExportSettings.codexEnabled}
              onChange={(checked) => handleWorkflowExportToggle('codexEnabled', checked)}
              disabled={workflowSettingsLoading}
              settingId="agent-features.export-codex"
              description="Export registry workflows into .agents/skills/.nimbalyst-generated before Codex turns."
            />
            <SettingsToggle
              checked={workflowExportSettings.claudeGeneratedExtensionWorkflowsEnabled}
              onChange={(checked) => handleWorkflowExportToggle('claudeGeneratedExtensionWorkflowsEnabled', checked)}
              disabled={workflowSettingsLoading}
              settingId="agent-features.export-claude"
              description="Generate Claude plugin shims for extension agentWorkflows under .claude/plugins/.nimbalyst-generated."
            />
          </div>
        </div>

        {features.map((feature) => (
          <SettingsToggle
            key={feature.tag}
            checked={alphaFeatures[feature.tag] ?? false}
            onChange={(checked) => handleAlphaToggle(feature.tag, checked)}
            settingId={`agent-features.${feature.tag as (typeof AGENT_FEATURE_TAGS)[number]}`}
            description={feature.description}
          />
        ))}

        <SettingsToggle
          checked={chatShowToolCalls}
          onChange={(checked) => updateAIDebugSettings({ chatShowToolCalls: checked })}
          settingId="agent-features.chat-tool-calls"
          description="Display tool call rows in the AI chat view. Turn off to hide tool activity and see only the conversational messages."
        />

        <SettingsToggle
          checked={chatShowMessageTimes}
          onChange={setChatShowMessageTimes}
          settingId="agent-features.message-times"
          description="Show each message's time in the right margin of the AI chat view, not only on the first message of a group."
        />
      </div>

      {isDevelopment && (
        <div className="provider-panel-section py-4 mt-4 border-t border-[var(--nim-border)]">
          <h4 className="provider-panel-section-title text-base font-semibold mb-2 text-[var(--nim-text)]">Developer Options</h4>
          <p className="text-sm leading-relaxed text-[var(--nim-text-muted)] mb-2">
            Only available in development mode.
          </p>

          <SettingsToggle
            checked={showToolCalls}
            onChange={(checked) => updateAIDebugSettings({ showToolCalls: checked })}
            settingId="agent-features.all-tool-calls"
            description="Display all MCP tool calls in the AI chat sidebar, including Edit/applyDiff calls."
          />

          <SettingsToggle
            checked={aiDebugLogging}
            onChange={(checked) => updateAIDebugSettings({ aiDebugLogging: checked })}
            settingId="agent-features.debug-logging"
            description="Capture detailed logs of all AI editing operations including LLM requests/responses."
          />

        </div>
      )}
    </div>
  );
}
