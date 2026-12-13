import React, { useState, useEffect, useCallback, createContext, useContext } from 'react';

// Inject login widget styles once (for color-mix patterns)
const injectLoginWidgetStyles = () => {
  const styleId = 'login-required-widget-styles';
  if (document.getElementById(styleId)) return;

  const style = document.createElement('style');
  style.id = styleId;
  style.textContent = `
    .login-required-widget {
      background-color: color-mix(in srgb, var(--nim-error) 8%, transparent);
      border: 1px solid color-mix(in srgb, var(--nim-error) 25%, transparent);
    }
    .login-required-widget.logged-in {
      background-color: color-mix(in srgb, var(--nim-success) 10%, transparent);
      border: 1px solid color-mix(in srgb, var(--nim-success) 40%, transparent);
    }
    .login-status-message.success {
      background-color: color-mix(in srgb, var(--nim-success) 10%, transparent);
      border: 1px solid color-mix(in srgb, var(--nim-success) 40%, transparent);
    }
    .login-status-message.error {
      background-color: color-mix(in srgb, var(--nim-error) 10%, transparent);
      border: 1px solid color-mix(in srgb, var(--nim-error) 25%, transparent);
    }
    .login-required-widget.logged-in .login-account-info {
      color: color-mix(in srgb, var(--nim-success) 80%, var(--nim-text-muted));
    }
  `;
  document.head.appendChild(style);
};

/** Another agent that is known signed in, offered when Claude is not. */
export interface LoginReadyAgent {
  id: string;
  label: string;
  /** Start working with this agent (the host decides how: switch model or new session). */
  onUse: () => void;
}

/**
 * Sign-in actions the host app supplies. The runtime never reads host state
 * itself: Electron provides these through LoginRequiredActionsContext and
 * MessageSegment passes them to the widget as props.
 */
export interface LoginRequiredActions {
  /** One-click sign-in. When absent, the widget's primary button opens the terminal flow. */
  onSignIn?: () => void;
  /** Other agents that are known ready. */
  readyAgents?: LoginReadyAgent[];
}

export const LoginRequiredActionsContext = createContext<LoginRequiredActions | null>(null);

export function useLoginRequiredActions(): LoginRequiredActions | null {
  return useContext(LoginRequiredActionsContext);
}

interface LoginRequiredWidgetProps extends LoginRequiredActions {
  /** Project/worktree folder to open the login terminal in, if known. */
  workspacePath?: string;
}

export const LoginRequiredWidget: React.FC<LoginRequiredWidgetProps> = ({ workspacePath, onSignIn, readyAgents }) => {
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [loginStatus, setLoginStatus] = useState<{
    message: string;
    success: boolean;
    accountInfo?: {
      email?: string;
      organization?: string;
      subscriptionType?: string;
    };
  } | null>(null);

  // Inject styles on mount
  useEffect(() => {
    injectLoginWidgetStyles();
  }, []);

  const handleRefreshStatus = useCallback(async () => {
    setIsChecking(true);
    setLoginStatus(null);

    try {
      if (!window.electronAPI?.invoke) {
        setLoginStatus({
          message: 'Cannot access Electron API. Please restart the application.',
          success: false
        });
        setIsChecking(false);
        return;
      }

      const status = await window.electronAPI.invoke('claude-code:check-login');

      if (status.isLoggedIn) {
        setLoginStatus({
          message: 'Login successful! You can now use Claude Agent.',
          success: true,
          accountInfo: {
            email: status.email,
            organization: status.organization,
            subscriptionType: status.subscriptionType
          }
        });
      } else {
        setLoginStatus({
          message: status.error || 'Not logged in. Please complete the authentication flow.',
          success: false
        });
      }
    } catch (error: any) {
      setLoginStatus({
        message: `Failed to check status: ${error.message || 'Unknown error'}`,
        success: false
      });
    } finally {
      setIsChecking(false);
    }
  }, []);

  // Check login status when component mounts
  useEffect(() => {
    handleRefreshStatus();
  }, [handleRefreshStatus]);

  const handleLogin = async () => {
    setIsLoggingIn(true);
    setLoginStatus(null);

    try {
      // Check if we have the electronAPI available
      if (!window.electronAPI?.invoke) {
        setLoginStatus({
          message: 'Cannot access Electron API. Please restart the application.',
          success: false
        });
        setIsLoggingIn(false);
        return;
      }

      const result = await window.electronAPI.invoke('claude-code:login', workspacePath);

      if (result.success) {
        setLoginStatus({
          message: 'Login initiated! Complete authentication in the Terminal window (you may have to type /login to complete the process), then click "Check Status".',
          success: true
        });
      } else {
        setLoginStatus({
          message: result.error || 'Login failed. Please try again.',
          success: false
        });
      }
    } catch (error: any) {
      setLoginStatus({
        message: `Login failed: ${error.message || 'Unknown error'}`,
        success: false
      });
    } finally {
      setIsLoggingIn(false);
    }
  };

  const isLoggedIn = loginStatus?.success && loginStatus?.accountInfo;
  const loginButtonLabel = isLoggingIn
    ? 'Opening Login...'
    : onSignIn
      ? 'More sign-in options'
      : isLoggedIn
        ? 'Log In Again'
        : 'Log In';
  const statusButtonLabel = isChecking ? 'Checking...' : 'Check Status';

  return (
    <div className={`login-required-widget my-4 p-4 rounded-lg flex flex-col gap-4 ${isLoggedIn ? 'logged-in' : ''}`}>
      <div className="login-required-message text-[var(--nim-text)] text-sm leading-relaxed flex items-center gap-2">
        {isLoggedIn ? (
          <>
            <span className="login-status-icon success text-lg font-bold text-[var(--nim-success)]">&#10003;</span>
            <span className="font-medium text-[var(--nim-success)]">You are logged in and can continue your conversation</span>
          </>
        ) : (
          'An Anthropic account is required to use Claude Agent. Please login or create an account.'
        )}
      </div>

      {loginStatus && loginStatus.accountInfo && (
        <div className={`login-account-info text-xs flex flex-col gap-1 ${isLoggedIn ? 'pl-0' : 'pl-6'} text-[var(--nim-text-muted)]`}>
          {loginStatus.accountInfo.email && (
            <div>Account: {loginStatus.accountInfo.email}</div>
          )}
          {loginStatus.accountInfo.organization && (
            <div>Organization: {loginStatus.accountInfo.organization}</div>
          )}
        </div>
      )}

      {loginStatus && !loginStatus.success && (
        <div className="login-status-message error text-[0.85rem] p-4 rounded-md flex flex-col gap-2 leading-relaxed text-[var(--nim-error)]">
          <div className="login-status-header flex items-center gap-2">
            <span className="login-status-icon text-base">&#9888;</span>
            <span>{loginStatus.message}</span>
          </div>
          <div className="login-status-fallback text-[var(--nim-text-muted)]">
            Still stuck? Open a Claude Code terminal session and run <code className="px-1 py-0.5 rounded bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)]">/login</code> there, then click &ldquo;Check Status&rdquo;.
          </div>
        </div>
      )}

      <div className="login-actions grid gap-3 w-full" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))' }}>
        {onSignIn && !isLoggedIn && (
          <button
            onClick={onSignIn}
            className="login-sign-in-button w-full py-3 px-5 rounded-md text-sm font-semibold cursor-pointer transition-all border-none bg-[var(--nim-primary)] text-white whitespace-nowrap hover:bg-[var(--nim-primary-hover)]"
            data-testid="login-widget-sign-in"
          >
            Sign in
          </button>
        )}
        <button
          onClick={handleLogin}
          disabled={isLoggingIn}
          className={onSignIn
            ? 'login-button w-full py-3 px-5 rounded-md text-sm font-semibold cursor-pointer transition-all border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] whitespace-nowrap hover:bg-[var(--nim-bg-hover)] disabled:cursor-not-allowed disabled:opacity-60'
            : 'login-button w-full py-3 px-5 rounded-md text-sm font-semibold cursor-pointer transition-all border-none bg-[var(--nim-primary)] text-white whitespace-nowrap hover:bg-[var(--nim-primary-hover)] disabled:cursor-not-allowed disabled:bg-[var(--nim-text-faint)] disabled:opacity-60'}
        >
          {loginButtonLabel}
        </button>

        <button
          onClick={handleRefreshStatus}
          disabled={isChecking}
          className="status-button w-full py-3 px-5 rounded-md text-sm font-semibold cursor-pointer transition-all border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] whitespace-nowrap hover:bg-[var(--nim-bg-hover)] disabled:cursor-not-allowed disabled:bg-[var(--nim-bg-tertiary)] disabled:opacity-60"
        >
          {statusButtonLabel}
        </button>
      </div>

      {!isLoggedIn && readyAgents && readyAgents.length > 0 && (
        <div className="login-ready-agents flex flex-wrap items-center gap-2 text-[13px] text-[var(--nim-text-muted)]" data-testid="login-widget-ready-agents">
          <span>Or continue with an agent that is signed in:</span>
          {readyAgents.map((agent) => (
            <button
              key={agent.id}
              onClick={agent.onUse}
              className="login-ready-agent-button cursor-pointer rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] px-3 py-1.5 text-[13px] font-medium text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
            >
              Use {agent.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
