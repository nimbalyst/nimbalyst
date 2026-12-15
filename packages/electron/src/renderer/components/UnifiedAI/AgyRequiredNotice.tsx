/**
 * Notice at the top of a Gemini session's transcript when a turn could not
 * start because the Antigravity CLI is missing or signed out.
 *
 * Install opens a terminal in the session's project with Google's install
 * command typed in (the user presses Enter). Sign in runs `agy login`, which
 * opens the browser.
 */
import React, { useState } from 'react';
import { useAtom } from 'jotai';
import { agyActionRequiredAtom } from '../../store/atoms/sessionTranscript';
import { describeAgyInstallOutcome, openAgyInstallTerminal, runAgyLogin } from '../../services/agyInstall';

interface AgyRequiredNoticeProps {
  sessionId: string;
  workspacePath: string | null | undefined;
}

export const AgyRequiredNotice: React.FC<AgyRequiredNoticeProps> = ({ sessionId, workspacePath }) => {
  const [action, setAction] = useAtom(agyActionRequiredAtom(sessionId));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (!action) return null;

  const handleInstall = async () => {
    setBusy(true);
    try {
      setMessage(describeAgyInstallOutcome(await openAgyInstallTerminal(workspacePath)));
    } finally {
      setBusy(false);
    }
  };

  const handleSignIn = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await runAgyLogin();
      if (result.success) {
        setAction(null);
        return;
      }
      setMessage(result.error ?? 'Sign-in did not finish.');
    } finally {
      setBusy(false);
    }
  };

  const isInstall = action === 'install';

  return (
    <div
      className="agy-required-notice mx-3 mt-3 p-3 rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] flex flex-col gap-2"
      data-testid="agy-required-notice"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="text-sm font-medium text-[var(--nim-text)]">
          {isInstall ? 'Install the Antigravity CLI to use Gemini' : 'Sign in to the Antigravity CLI to use Gemini'}
        </div>
        <button
          type="button"
          className="text-[12px] text-[var(--nim-text-muted)] hover:text-[var(--nim-text)]"
          onClick={() => setAction(null)}
          aria-label="Dismiss"
        >
          Dismiss
        </button>
      </div>
      <p className="text-[13px] text-[var(--nim-text-muted)] leading-relaxed">
        {isInstall
          ? 'Gemini sessions run on Google’s Antigravity CLI. The button opens a terminal with the install command typed in; press Enter to run it, then send your message again.'
          : 'Signing in runs agy login, which opens your browser for Google sign-in. Send your message again afterwards.'}
      </p>
      <div>
        <button
          type="button"
          className="nim-btn-primary"
          disabled={busy}
          onClick={() => void (isInstall ? handleInstall() : handleSignIn())}
          data-testid={isInstall ? 'agy-required-install' : 'agy-required-sign-in'}
        >
          {isInstall
            ? busy ? 'Opening terminal...' : 'Install Antigravity CLI'
            : busy ? 'Waiting for browser sign-in...' : 'Sign in'}
        </button>
      </div>
      {message && (
        <p className="text-[12px] text-[var(--nim-text-muted)] select-text" data-testid="agy-required-message">{message}</p>
      )}
    </div>
  );
};
