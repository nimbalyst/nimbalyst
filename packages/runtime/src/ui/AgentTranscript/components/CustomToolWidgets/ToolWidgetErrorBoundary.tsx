import React from 'react';

interface Props {
  children: React.ReactNode;
  toolName?: string;
  fallback?: React.ReactNode;
  resetKey?: unknown;
}

interface State {
  error: Error | null;
  showDetails: boolean;
  resetKey?: unknown;
}

export class ToolWidgetErrorBoundary extends React.Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { error: null, showDetails: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null :
      { error: null, showDetails: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'Unknown widget error') };
  }

  componentDidCatch(error: unknown, errorInfo: React.ErrorInfo): void {
    console.error(
      `[ToolWidgetErrorBoundary] Widget "${this.props.toolName ?? 'unknown'}" crashed:`,
      {
        error: error instanceof Error ? error.message : error,
        stack: error instanceof Error ? error.stack : undefined,
        componentStack: errorInfo.componentStack,
      }
    );
  }

  private reset = (): void => {
    this.setState({ error: null, showDetails: false });
  };

  private toggleDetails = (): void => {
    this.setState((s) => ({ showDetails: !s.showDetails }));
  };

  private copyError = async (): Promise<void> => {
    const err = this.state.error;
    if (!err) return;
    const text = `Tool widget: ${this.props.toolName ?? 'unknown'}\n${err.name}: ${err.message}\n${err.stack ?? ''}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // clipboard may be unavailable; swallow
    }
  };

  render(): React.ReactNode {
    const { error, showDetails } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;

    return (
      <div
        role="alert"
        style={{
          border: '1px solid var(--nim-error, #ef4444)',
          background: 'var(--nim-bg-tertiary)',
          borderRadius: '6px',
          padding: '8px 10px',
          color: 'var(--nim-text)',
          fontSize: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontWeight: 600, color: 'var(--nim-error, #ef4444)' }}>
            Widget failed to render
          </span>
          <span style={{ color: 'var(--nim-text-muted)', fontFamily: 'monospace', fontSize: '11px' }}>
            {this.props.toolName ?? 'unknown tool'}
          </span>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            onClick={this.toggleDetails}
            style={{
              background: 'transparent',
              border: '1px solid var(--nim-border)',
              color: 'var(--nim-text-muted)',
              borderRadius: '4px',
              fontSize: '11px',
              padding: '2px 8px',
              cursor: 'pointer',
            }}
          >
            {showDetails ? 'Hide details' : 'Show details'}
          </button>
          <button
            type="button"
            onClick={this.copyError}
            style={{
              background: 'transparent',
              border: '1px solid var(--nim-border)',
              color: 'var(--nim-text-muted)',
              borderRadius: '4px',
              fontSize: '11px',
              padding: '2px 8px',
              cursor: 'pointer',
            }}
          >
            Copy
          </button>
          <button
            type="button"
            onClick={this.reset}
            style={{
              background: 'transparent',
              border: '1px solid var(--nim-border)',
              color: 'var(--nim-text-muted)',
              borderRadius: '4px',
              fontSize: '11px',
              padding: '2px 8px',
              cursor: 'pointer',
            }}
          >
            Retry
          </button>
        </div>
        <div style={{ marginTop: '4px', color: 'var(--nim-text-muted)' }}>
          {error.message || 'Unknown error'}
        </div>
        {showDetails && error.stack && (
          <pre
            style={{
              marginTop: '6px',
              maxHeight: '200px',
              overflow: 'auto',
              fontSize: '10px',
              fontFamily: 'monospace',
              color: 'var(--nim-text-faint)',
              background: 'var(--nim-bg-secondary)',
              padding: '6px 8px',
              borderRadius: '4px',
              whiteSpace: 'pre-wrap',
            }}
          >
            {error.stack}
          </pre>
        )}
      </div>
    );
  }
}
