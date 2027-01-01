import React, { useCallback, useEffect, useId, useState } from 'react';
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  cancelClaudeSignIn,
  claudeSignInDialogAtom,
  claudeSignInStateAtom,
  startClaudeSignInAtom,
  submitClaudeSignInCode,
} from '../../store/atoms/agentReadiness';
import { errorNotificationService } from '../../services/ErrorNotificationService';

/**
 * Dialog for the one-click Claude sign-in.
 *
 * Main runs `claude auth login --claudeai` in the background; this shows what
 * the user needs while it runs: the authorize link (in case the browser did
 * not open), a field for the code claude.ai shows when the browser cannot call
 * back, and "More sign-in options" for Console and SSO accounts, which opens
 * the existing terminal flow.
 *
 * Every surface that can start a sign-in renders a host; only the first
 * mounted host draws the dialog, so several surfaces on screen (a strip per
 * open session, the agents panel) never stack several dialogs.
 */
const claudeSignInHostsAtom = atom<string[]>([]);

export function ClaudeSignInDialogHost(_props: { surface?: string } = {}): React.ReactElement | null {
  const id = useId();
  const [hosts, setHosts] = useAtom(claudeSignInHostsAtom);
  const dialog = useAtomValue(claudeSignInDialogAtom);
  useEffect(() => {
    setHosts((current) => [...current, id]);
    return () => setHosts((current) => current.filter((hostId) => hostId !== id));
  }, [id, setHosts]);
  if (!dialog.open || hosts[0] !== id) return null;
  return <ClaudeSignInDialog />;
}

function ClaudeSignInDialog(): React.ReactElement {
  const [dialog, setDialog] = useAtom(claudeSignInDialogAtom);
  const state = useAtomValue(claudeSignInStateAtom);
  const startSignIn = useSetAtom(startClaudeSignInAtom);
  const [code, setCode] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const titleId = useId();

  const running = state.phase === 'starting' || state.phase === 'waiting-for-browser' || state.phase === 'verifying';

  const close = useCallback(() => {
    if (running) void cancelClaudeSignIn().catch(() => {});
    setDialog({ open: false, surface: '' });
  }, [running, setDialog]);

  useEffect(() => {
    if (state.phase !== 'succeeded') return;
    const timer = setTimeout(() => setDialog({ open: false, surface: '' }), 1200);
    return () => clearTimeout(timer);
  }, [state.phase, setDialog]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [close]);

  const handleSubmitCode = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = code.trim();
    if (!trimmed) return;
    setSubmittingCode(true);
    try {
      await submitClaudeSignInCode(trimmed);
      setCode('');
    } finally {
      setSubmittingCode(false);
    }
  };

  const openTerminalFlow = async () => {
    if (running) await cancelClaudeSignIn().catch(() => {});
    setDialog({ open: false, surface: '' });
    try {
      await window.electronAPI.invoke('claude-code:login');
    } catch (error) {
      console.error('[ClaudeSignInDialog] Terminal sign-in failed to open:', error);
      errorNotificationService.showError('Login failed', error instanceof Error ? error.message : String(error), { duration: 0 });
    }
  };

  const statusText = (() => {
    switch (state.phase) {
      case 'starting':
        return 'Starting sign-in...';
      case 'waiting-for-browser':
        return 'Approve the sign-in in your browser. This window updates when you are done.';
      case 'verifying':
        return 'Checking your sign-in...';
      case 'succeeded':
        return 'Signed in to Claude.';
      case 'failed':
        return state.error ? `Sign-in did not finish: ${state.error}` : 'Sign-in did not finish.';
      case 'cancelled':
        return 'Sign-in was cancelled.';
      default:
        return '';
    }
  })();

  return (
    <div className="claude-sign-in-dialog-overlay nim-overlay">
      <div
        className="claude-sign-in-dialog w-[calc(100%_-_32px)] max-w-[460px] rounded-xl border border-nim bg-nim p-6 shadow-[0_16px_48px_rgba(0,0,0,0.3)]"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="claude-sign-in-dialog"
      >
        <h2 id={titleId} className="m-0 mb-2 text-[17px] font-semibold text-nim">Sign in to Claude</h2>
        <p className="claude-sign-in-dialog-status m-0 mb-4 text-[13px] leading-[1.45] text-nim-muted" role="status" aria-live="polite">
          {statusText}
        </p>

        {state.authUrl && running && (
          <div className="claude-sign-in-dialog-link mb-4 text-[12.5px] text-nim-muted">
            If your browser did not open,{' '}
            <button
              type="button"
              className="cursor-pointer border-none bg-transparent p-0 text-nim-primary underline"
              onClick={() => { if (state.authUrl) void window.electronAPI.openExternal(state.authUrl); }}
            >
              open the sign-in page
            </button>
            .
          </div>
        )}

        {running && (
          <form className="claude-sign-in-dialog-code mb-4 flex flex-col gap-1.5" onSubmit={handleSubmitCode}>
            <label className="text-[12px] text-nim-muted" htmlFor={`${titleId}-code`}>
              If claude.ai shows you a code, paste it here
            </label>
            <div className="flex gap-2">
              <input
                id={`${titleId}-code`}
                className="nim-input min-w-0 flex-1 rounded-md border border-nim bg-nim-secondary px-2 py-1.5 text-[13px] text-nim"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                data-testid="claude-sign-in-code-input"
              />
              <button
                type="submit"
                className="cursor-pointer rounded-md border border-nim bg-nim-secondary px-3 py-1.5 text-[13px] text-nim disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!code.trim() || submittingCode}
              >
                Submit code
              </button>
            </div>
          </form>
        )}

        <div className="claude-sign-in-dialog-footer flex items-center justify-between gap-2">
          <button
            type="button"
            className="cursor-pointer border-none bg-transparent p-0 text-[13px] text-nim-faint hover:underline"
            onClick={openTerminalFlow}
            data-testid="claude-sign-in-more-options"
          >
            More sign-in options
          </button>
          <div className="flex gap-2">
            {(state.phase === 'failed' || state.phase === 'cancelled') && (
              <button
                type="button"
                className="cursor-pointer rounded-[7px] border-none bg-nim-primary px-4 py-2 text-[13.5px] font-medium text-nim-on-primary hover:bg-nim-primary-hover"
                onClick={() => { void startSignIn(dialog.surface); }}
              >
                Try again
              </button>
            )}
            <button
              type="button"
              className="cursor-pointer rounded-[7px] border border-nim bg-transparent px-4 py-2 text-[13.5px] font-medium text-nim-muted"
              onClick={close}
            >
              {running ? 'Cancel' : 'Close'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
