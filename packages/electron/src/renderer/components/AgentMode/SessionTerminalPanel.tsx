import React, { useEffect, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { TerminalPanel } from '../Terminal/TerminalPanel';

interface Props {
  workspacePath: string;
  /** The session whose terminal this is. Each session has at most one. */
  sessionId: string | null;
  /** Worktree folder for a worktree session; otherwise the project folder is used. */
  cwd?: string;
  worktreeId?: string;
  /** Whether the right panel is on screen and showing this terminal. */
  visible: boolean;
}

type State =
  | { status: 'loading' }
  | { status: 'ready'; terminalId: string }
  | { status: 'error'; message: string };

/**
 * The Agent right panel's Terminal mode: a shell of the active session's own.
 * The main process creates it once per session and returns the same terminal
 * afterwards, so switching sessions and back reconnects to a running shell.
 */
export function SessionTerminalPanel({ workspacePath, sessionId, cwd, worktreeId, visible }: Props) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setState({ status: 'loading' });
    window.electronAPI.terminal
      .create(workspacePath, {
        cwd: cwd || workspacePath,
        worktreeId,
        title: 'Session terminal',
        source: 'session',
        sessionId,
      })
      .then((result) => {
        if (cancelled) return;
        if (result.success && result.terminalId) {
          setState({ status: 'ready', terminalId: result.terminalId });
        } else {
          setState({ status: 'error', message: result.error || 'The terminal could not start.' });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: 'error', message: String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [workspacePath, sessionId, cwd, worktreeId, attempt]);

  if (!sessionId) {
    return (
      <div className="h-full flex items-center justify-center px-6 text-center text-sm text-nim-muted">
        Select a session to open its terminal.
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 px-6 text-center text-sm text-nim-muted">
        <MaterialSymbol icon="error" size={28} className="text-nim-error" />
        <span>{state.message}</span>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          className="px-3 py-1.5 rounded border border-nim bg-nim-secondary text-xs text-nim cursor-pointer hover:bg-nim-hover"
        >
          Try again
        </button>
      </div>
    );
  }

  if (state.status === 'loading') {
    return (
      <div className="h-full flex items-center justify-center">
        <span className="w-5 h-5 border-2 border-nim border-t-nim-primary rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="session-terminal-panel h-full flex flex-col min-h-0" data-testid="session-terminal-panel">
      <TerminalPanel
        key={state.terminalId}
        terminalId={state.terminalId}
        workspacePath={workspacePath}
        isActive={visible}
        panelVisible={visible}
        autoFocus={visible}
      />
    </div>
  );
}
