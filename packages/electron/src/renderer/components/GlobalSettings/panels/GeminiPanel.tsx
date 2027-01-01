import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AgentInstallation } from './agentCli/AgentInstallation';
import { AgentPanel } from './agentCli/AgentPanel';
import { InlineCode, PanelSection, PanelText, StatusRow } from './agentCli/PanelSection';
import { ProviderConfig, Model } from '../../Settings/SettingsView';
import { AvailableModelsSection, type ModelEffortDefaultsProps } from './AvailableModelsSection';
import { readAgyLoginStatus, runAgyLogin, type AgyLoginStatus } from '../../../services/agyInstall';

/**
 * Settings panel for the Gemini agent, which runs on Google's Antigravity CLI
 * (`agy acp`).
 *
 * Sign-in runs `agy login`, which opens the browser.
 */

interface GeminiPanelProps {
  config: ProviderConfig;
  onToggle: (enabled: boolean) => void;
  /** The provider's models, for the visibility and default-effort list. */
  availableModels?: Model[];
  loading?: boolean;
  onModelVisibilityToggle?: (modelId: string, visible: boolean) => void;
  onSetAllVisible?: (visible: boolean) => void;
  /** Per-model default effort; absent in project scope. */
  effort?: ModelEffortDefaultsProps;
}

function AgySignInSection() {
  const [status, setStatus] = useState<AgyLoginStatus | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Focus checks overlap; only the newest request may set the status.
  const requestSeq = useRef(0);
  const check = useCallback(async () => {
    const seq = ++requestSeq.current;
    const next = await readAgyLoginStatus();
    if (seq === requestSeq.current) setStatus(next);
  }, []);

  useEffect(() => {
    void check();
    // Re-check when the user comes back from the browser sign-in.
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [check]);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
    try {
      const result = await runAgyLogin();
      if (!result.success && result.error) setError(result.error);
      await check();
    } finally {
      setSigningIn(false);
    }
  };

  return (
    <div className="agy-sign-in-section" data-testid="gemini-sign-in-section">
      <StatusRow ok={status?.signedIn} testId="gemini-sign-in-status">
        {!status ? 'Checking sign-in...' : !status.signedIn ? 'Not signed in' : status.email ? `Signed in as ${status.email}` : 'Signed in'}
      </StatusRow>
      {status?.signedIn === false && (
        <div className="mt-2">
          <button
            className="nim-btn-primary mb-2"
            onClick={() => void handleSignIn()}
            disabled={signingIn}
            data-testid="gemini-sign-in"
          >
            {signingIn ? 'Waiting for browser sign-in...' : 'Sign in'}
          </button>
          <PanelText>Runs <InlineCode>agy login</InlineCode>, which opens your browser for Google sign-in.</PanelText>
        </div>
      )}
      {error && (
        <p className="text-[12px] text-[var(--nim-error)] mt-2" data-testid="gemini-sign-in-error">{error}</p>
      )}
    </div>
  );
}

export function GeminiPanel({
  config,
  onToggle,
  availableModels,
  loading = false,
  onModelVisibilityToggle,
  onSetAllVisible,
  effort,
}: GeminiPanelProps) {
  return (
    <AgentPanel agentId="antigravity-gemini-agent" enabled={config.enabled} onToggle={onToggle}>
      <AgentInstallation agentId="antigravity-gemini-agent" signIn={<AgySignInSection />}>
        {availableModels && onModelVisibilityToggle && onSetAllVisible && (
          <AvailableModelsSection
            settingId="antigravity-gemini-agent.models"
            models={availableModels}
            hiddenModels={config.hiddenModels || []}
            loading={loading}
            onVisibilityToggle={onModelVisibilityToggle}
            onSetAllVisible={onSetAllVisible}
            effort={effort}
          />
        )}
        <PanelSection title="Usage">
          <PanelText>
            The usage indicator shows your account&apos;s weekly and 5-hour Gemini quota as the Antigravity CLI reports it.
          </PanelText>
        </PanelSection>
      </AgentInstallation>
    </AgentPanel>
  );
}
