import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { ProviderConfig, Model } from '../../Settings/SettingsView';
import { AvailableModelsSection, type ModelEffortDefaultsProps } from './AvailableModelsSection';
import { SettingsToggle } from '../SettingsToggle';
import { AlphaBadge, SETTINGS_ALPHA_TOOLTIP } from '../../common/AlphaBadge';
import {
  describeAgyInstallOutcome,
  getAgyInstallCommand,
  openAgyInstallTerminal,
  readAgyLoginStatus,
  runAgyLogin,
  type AgyLoginStatus,
} from '../../../services/agyInstall';

/**
 * Settings panel for the Gemini agent, which runs on Google's Antigravity CLI
 * (`agy acp`).
 *
 * It answers what every provider pane answers: is the CLI installed (and if
 * not, how to install it), are you signed in, and what happens to your files.
 * Install opens a terminal with Google's install command typed in; Nimbalyst
 * never runs the script itself. Sign-in runs `agy login`, which opens the
 * browser.
 */

type InstallStatus = 'checking' | 'installed' | 'not-installed';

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

const AGY_DOCS_URL = 'https://antigravity.google/docs/getting-started?tab=cli';

/** Install block: the terminal action plus the command as selectable text. */
export function AgyInstallBlock({ workspacePath }: { workspacePath: string | null | undefined }) {
  const [command, setCommand] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getAgyInstallCommand().then((c) => {
      if (!cancelled) setCommand(c);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleInstall = async () => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(describeAgyInstallOutcome(await openAgyInstallTerminal(workspacePath)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="agy-install-block">
      <button
        className="nim-btn-primary"
        onClick={() => void handleInstall()}
        disabled={busy}
        data-testid="gemini-install-agy"
      >
        {busy ? 'Opening terminal...' : 'Install Antigravity CLI'}
      </button>
      {command && (
        <code className="block text-[12px] text-[var(--nim-code-text)] bg-[var(--nim-code-bg)] px-3 py-2 rounded mt-2 select-text break-all">
          {command}
        </code>
      )}
      {message && (
        <p className="text-[12px] text-[var(--nim-text-muted)] mt-2 leading-relaxed" data-testid="gemini-install-message">
          {message}
        </p>
      )}
    </div>
  );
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
    <div className="agy-sign-in-section mt-3" data-testid="gemini-sign-in-section">
      {status === null ? (
        <p className="text-[13px] text-[var(--nim-text-muted)]">Checking sign-in...</p>
      ) : status.signedIn ? (
        <div className="flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-[var(--nim-success)] shrink-0" />
          <span className="text-[13px] text-[var(--nim-text)] select-text" data-testid="gemini-sign-in-status">
            {status.email ? `Signed in as ${status.email}` : 'Signed in'}
          </span>
        </div>
      ) : (
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="w-2 h-2 rounded-full bg-[var(--nim-warning)] shrink-0" />
            <span className="text-[13px] text-[var(--nim-text)]" data-testid="gemini-sign-in-status">Not signed in</span>
          </div>
          <button
            className="nim-btn-primary"
            onClick={() => void handleSignIn()}
            disabled={signingIn}
            data-testid="gemini-sign-in"
          >
            {signingIn ? 'Waiting for browser sign-in...' : 'Sign in'}
          </button>
          <p className="text-[12px] text-[var(--nim-text-muted)] mt-2 leading-relaxed">
            Runs <code>agy login</code>, which opens your browser for Google sign-in.
          </p>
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
  const workspacePath = useAtomValue(activeWorkspacePathAtom);
  const [status, setStatus] = useState<InstallStatus>('checking');
  const [installPath, setInstallPath] = useState<string | null>(null);

  const check = useCallback(async () => {
    try {
      const availability = await window.electronAPI.aiGetHeadlessAgentAvailability?.();
      const gemini = availability?.['antigravity-gemini-agent'];
      setInstallPath(gemini?.executablePath ?? null);
      setStatus(gemini?.installed ? 'installed' : 'not-installed');
    } catch {
      setStatus('not-installed');
    }
  }, []);

  useEffect(() => {
    void check();
    // The user installs from a terminal; pick it up when they come back.
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [check]);

  return (
    <div className="provider-panel gemini-provider-panel flex flex-col">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)] flex items-center gap-2">
          Gemini
          <AlphaBadge size="sm" tooltip={SETTINGS_ALPHA_TOOLTIP} />
        </h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Gemini sessions run on Google&apos;s Antigravity CLI (<code>agy</code>). Sign in with <code>agy login</code>.
        </p>
      </div>

      <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)]">
        <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">
          Antigravity CLI
        </h4>

        {status === 'checking' && (
          <p className="text-[13px] text-[var(--nim-text-muted)]">Looking for the Antigravity CLI...</p>
        )}

        {status === 'installed' && (
          <div>
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[var(--nim-success)] shrink-0" />
              <span className="text-[13px] text-[var(--nim-text)]">Installed</span>
            </div>
            {installPath && (
              <code className="block text-[12px] text-[var(--nim-code-text)] bg-[var(--nim-code-bg)] px-3 py-2 rounded mt-2 select-text break-all">
                {installPath}
              </code>
            )}
            <AgySignInSection />
          </div>
        )}

        {status === 'not-installed' && (
          <div>
            <div className="flex items-center gap-2 mb-2">
              <span className="w-2 h-2 rounded-full bg-[var(--nim-warning)] shrink-0" />
              <span className="text-[13px] text-[var(--nim-text)]">Not installed</span>
            </div>
            <p className="text-[13px] text-[var(--nim-text-muted)] mb-3 leading-relaxed">
              Install the Antigravity CLI to use Gemini. The button opens a terminal with Google&apos;s install command typed in; press Enter to run it.
            </p>
            <AgyInstallBlock workspacePath={workspacePath} />
            <button
              className="nim-btn-secondary mt-3"
              onClick={() => void check()}
            >
              Check again
            </button>
          </div>
        )}

        <p className="text-[13px] text-[var(--nim-text-muted)] mt-3 leading-relaxed">
          See{' '}
          <a
            href={AGY_DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--nim-primary)] hover:underline"
          >
            Google&apos;s Antigravity CLI quickstart
          </a>
          .
        </p>
      </div>

      <SettingsToggle
        variant="enable"
        settingId="antigravity-gemini-agent.enabled"
        checked={config.enabled || false}
        onChange={onToggle}
      />

      {status === 'installed' && (
        <p className="text-[13px] text-[var(--nim-text-muted)] mt-2 leading-relaxed">
          On by default because the Antigravity CLI is installed. Turning it off here is remembered.
        </p>
      )}

      {config.enabled && (
        <>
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

          <div className="provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
            <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Usage</h4>
            <p className="text-[13px] text-[var(--nim-text-muted)] leading-relaxed">
              The usage indicator shows your account&apos;s weekly and 5-hour Gemini quota as the Antigravity CLI reports it.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
