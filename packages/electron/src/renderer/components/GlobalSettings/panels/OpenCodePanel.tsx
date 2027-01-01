import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ProviderConfig } from '../../Settings/SettingsView';
import { SettingsToggle } from '../SettingsToggle';
import type { OpenCodeFileConfig } from '@nimbalyst/runtime/ai/server';
import { AgentInstallation } from './agentCli/AgentInstallation';
import { AgentPanel } from './agentCli/AgentPanel';
import { InlineCode, PanelSection, PanelText } from './agentCli/PanelSection';
import { OpenCodeModelsSection } from './OpenCodeModelsSection';

interface OpenCodePanelProps {
  config: ProviderConfig;
  apiKeys: Record<string, string>;
  availableModels: any[];
  loading: boolean;
  onToggle: (enabled: boolean) => void;
  onApiKeyChange: (key: string, value: string) => void;
  onModelToggle: (modelId: string, enabled: boolean) => void;
  onSelectAllModels: (selectAll: boolean) => void;
  onTestConnection: () => Promise<void>;
  onConfigChange: (updates: Partial<ProviderConfig>) => void;
  /** Directory OpenCode discovers providers for. */
  workspacePath?: string;
  onModelVisibilityToggle: (modelId: string, visible: boolean) => void;
  onSetVisibilityForModels: (modelIds: string[], visible: boolean) => void;
}

type LMStudioStatus = 'idle' | 'configuring' | 'success' | 'error';

interface OpenCodeConfigReadResponse {
  success: boolean;
  config?: OpenCodeFileConfig | null;
  configPath?: string;
  error?: string;
}

interface OpenCodeConfigMergeResponse {
  success: boolean;
  config?: OpenCodeFileConfig;
  error?: string;
}

interface OpenCodeLMStudioResponse {
  success: boolean;
  config?: OpenCodeFileConfig;
  modelIds?: string[];
  error?: string;
}

export function OpenCodePanel({
  config,
  apiKeys,
  onToggle,
  onApiKeyChange,
  onTestConnection,
  workspacePath,
  onModelVisibilityToggle,
  onSetVisibilityForModels,
}: OpenCodePanelProps) {
  const [openCodeConfig, setOpenCodeConfig] = useState<OpenCodeFileConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [lmStudioStatus, setLmStudioStatus] = useState<LMStudioStatus>('idle');
  const [lmStudioMessage, setLmStudioMessage] = useState<string | null>(null);

  const existingBridgeBaseUrl = openCodeConfig?.provider?.lmstudio?.options?.baseURL as string | undefined;

  // The LM Studio bridge URL field. Default to LM Studio's standard local port;
  // if opencode.json already contains a bridge entry we seed from that exactly
  // once via the ref guard so an async config load doesn't cause a render loop.
  const [lmStudioBaseUrl, setLmStudioBaseUrl] = useState<string>('http://127.0.0.1:1234');
  const seededFromConfig = useRef(false);
  useEffect(() => {
    if (seededFromConfig.current) return;
    if (existingBridgeBaseUrl) {
      setLmStudioBaseUrl(existingBridgeBaseUrl.replace(/\/v\d+\/?$/, ''));
      seededFromConfig.current = true;
    }
  }, [existingBridgeBaseUrl]);

  const refreshOpenCodeConfig = useCallback(async () => {
    try {
      const response = await window.electronAPI.invoke('opencode-config:read') as OpenCodeConfigReadResponse;
      if (response.success) {
        setOpenCodeConfig(response.config ?? null);
        setConfigError(null);
      } else {
        setConfigError(response.error ?? 'Failed to read OpenCode config');
      }
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    refreshOpenCodeConfig();
  }, [refreshOpenCodeConfig]);

  const persistConfigPatch = async (patch: Partial<OpenCodeFileConfig>): Promise<boolean> => {
    try {
      const response = await window.electronAPI.invoke('opencode-config:merge', patch) as OpenCodeConfigMergeResponse;
      if (response.success && response.config) {
        setOpenCodeConfig(response.config);
        setConfigError(null);
        return true;
      }
      setConfigError(response.error ?? 'Failed to update OpenCode config');
      return false;
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleModelChange = async (modelId: string) => {
    if (!modelId) {
      await persistConfigPatch({ model: null as unknown as string });
      return;
    }
    await persistConfigPatch({ model: modelId });
  };

  const handleAutoUpdateToggle = async (enabled: boolean) => {
    // OpenCode's `autoupdate` is true by default. Only write the field when
    // the user opts out -- a missing field means "default behavior".
    await persistConfigPatch({ autoupdate: enabled });
  };

  const handleConnectLMStudio = async () => {
    setLmStudioStatus('configuring');
    setLmStudioMessage(null);
    try {
      const response = await window.electronAPI.invoke('opencode-config:upsert-lmstudio', {
        baseUrl: lmStudioBaseUrl,
        modelIds: [],
        autoDiscoverModels: true,
        displayName: 'LM Studio (local)',
      }) as OpenCodeLMStudioResponse;
      if (response.success && response.config) {
        setOpenCodeConfig(response.config);
        setLmStudioStatus('success');
        const count = response.modelIds?.length ?? 0;
        setLmStudioMessage(
          `Configured ${count} ${count === 1 ? 'model' : 'models'} from LM Studio. Use "Discover models" above to add them to the picker.`
        );
      } else {
        setLmStudioStatus('error');
        setLmStudioMessage(response.error ?? 'Failed to configure LM Studio bridge');
      }
    } catch (err) {
      setLmStudioStatus('error');
      setLmStudioMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnectLMStudio = async () => {
    setLmStudioStatus('configuring');
    try {
      const response = await window.electronAPI.invoke('opencode-config:remove-lmstudio') as OpenCodeConfigMergeResponse;
      if (response.success) {
        setOpenCodeConfig(response.config ?? null);
        setLmStudioStatus('idle');
        setLmStudioMessage(null);
      } else {
        setLmStudioStatus('error');
        setLmStudioMessage(response.error ?? 'Failed to remove LM Studio bridge');
      }
    } catch (err) {
      setLmStudioStatus('error');
      setLmStudioMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const selectedModel = openCodeConfig?.model ?? '';
  const lmStudioBridgeConfigured = !!openCodeConfig?.provider?.lmstudio;
  const lmStudioBridgeModelCount = openCodeConfig?.provider?.lmstudio?.models
    ? Object.keys(openCodeConfig.provider.lmstudio.models).length
    : 0;
  const autoUpdateOptedOut = openCodeConfig?.autoupdate === false;

  return (
    <AgentPanel agentId="opencode" enabled={config.enabled} onToggle={onToggle}>
      <AgentInstallation agentId="opencode">
        <OpenCodeModelsSection
          workspacePath={workspacePath}
          hiddenModels={config.hiddenModels || []}
          selectedModelId={selectedModel}
          onSelectModel={(modelId) => { void handleModelChange(modelId); }}
          onVisibilityToggle={onModelVisibilityToggle}
          onSetVisibilityForModels={onSetVisibilityForModels}
        />

        <PanelSection title="LM Studio integration" settingId="opencode.lm-studio">
          <PanelText>
            Point at a running LM Studio server and Nimbalyst will query <InlineCode>/v1/models</InlineCode>,
            then write a <InlineCode>provider.lmstudio</InlineCode> block into your <InlineCode>opencode.json</InlineCode>.
            You don't need to enable LM Studio as a separate Nimbalyst chat provider.
          </PanelText>
          <div className="flex items-center gap-2 flex-wrap mb-2">
            <input
              data-testid="opencode-lmstudio-base-url"
              type="text"
              value={lmStudioBaseUrl}
              onChange={(e) => { setLmStudioBaseUrl(e.target.value); seededFromConfig.current = true; }}
              onFocus={(e) => e.target.select()}
              placeholder="http://127.0.0.1:1234"
              className="flex-1 min-w-[220px] py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
            />
            <button
              data-testid="opencode-lmstudio-connect"
              className="inline-flex items-center justify-center py-2 px-4 rounded-md text-sm font-medium cursor-pointer transition-all bg-[var(--nim-primary)] text-white border border-[var(--nim-primary)] hover:opacity-90 disabled:opacity-60 disabled:cursor-wait"
              onClick={handleConnectLMStudio}
              disabled={lmStudioStatus === 'configuring' || !lmStudioBaseUrl.trim()}
            >
              {lmStudioStatus === 'configuring' ? 'Configuring...' : (lmStudioBridgeConfigured ? 'Refresh' : 'Connect')}
            </button>
            {lmStudioBridgeConfigured && (
              <button
                data-testid="opencode-lmstudio-disconnect"
                className="inline-flex items-center justify-center py-2 px-4 rounded-md text-sm font-medium cursor-pointer transition-all bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)]"
                onClick={handleDisconnectLMStudio}
                disabled={lmStudioStatus === 'configuring'}
              >
                Remove
              </button>
            )}
          </div>
          {lmStudioBridgeConfigured && (
            <p className="text-xs text-[var(--nim-text-muted)]">
              Bridge active with {lmStudioBridgeModelCount} {lmStudioBridgeModelCount === 1 ? 'model' : 'models'}. Select one above to use it as the default.
            </p>
          )}
          {lmStudioMessage && (
            <div className={`text-xs mt-2 ${lmStudioStatus === 'error' ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text-muted)]'}`}>
              {lmStudioMessage}
            </div>
          )}
        </PanelSection>

        <PanelSection title="Updates">
          <SettingsToggle
            variant="enable"
            settingId="opencode.auto-update"
            checked={autoUpdateOptedOut}
            onChange={(checked) => handleAutoUpdateToggle(!checked)}
          />
          <p className="text-xs text-[var(--nim-text-muted)] mt-2 leading-relaxed">
            When on, OpenCode will not auto-upgrade itself between sessions. Useful if you want
            version stability while debugging.
          </p>
        </PanelSection>

        <PanelSection title={<>API Configuration <span className="text-xs font-normal text-[var(--nim-text-muted)]">(optional)</span></>} settingId="opencode.api">
          <PanelText>
            OpenCode reads provider API keys from its own config and from environment variables.
            Setting a key here is optional and is only used by Nimbalyst's connection test.
          </PanelText>
          <div className="api-key-section mt-4">
            <div className="api-key-row flex gap-2 items-center">
              <input
                type="password"
                value={apiKeys['opencode'] || ''}
                onChange={(e) => onApiKeyChange('opencode', e.target.value)}
                onFocus={(e) => e.target.select()}
                placeholder="API key (optional)"
                className="api-key-input flex-1 py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]"
              />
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
                 config.testStatus === 'success' ? 'Connected' :
                 config.testStatus === 'error' ? 'Failed' : 'Test'}
              </button>
            </div>
            {config.testMessage && config.testStatus === 'error' && (
              <div className="test-error text-xs mt-2 text-[var(--nim-error)]">{config.testMessage}</div>
            )}
          </div>
        </PanelSection>

        {configError && (
          <div className="provider-panel-section py-2 text-xs text-[var(--nim-error)]">
            {configError}
          </div>
        )}
      </AgentInstallation>
    </AgentPanel>
  );
}
