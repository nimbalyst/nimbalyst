import { useCallback, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import type { McpAppToolCardProps } from '@nimbalyst/runtime/ui/AgentTranscript/contributions/McpAppToolCardContext';
import type { McpAppDisplay } from '../../../shared/mcpAppDisplay';
import { attachMcpApp, getMcpAppSnapshot, subscribeMcpApp } from '../../services/mcpAppDisplays';

interface CardContentProps {
  display: McpAppDisplay | null;
  height: number;
  resultText: string | null;
  fallback: ReactNode;
  anchorRef?: Ref<HTMLDivElement>;
  messageLimitReached?: boolean;
}

export function McpAppCardContent({ display, height, resultText, fallback, anchorRef, messageLimitReached }: CardContentProps) {
  if (!display) return fallback;
  const { serverName, serverLabel, serverSource, connectDomains, resourceDomains, blockedConnectDomains, blockedResourceDomains } = display;
  const name = serverLabel && serverLabel !== serverName ? `${serverLabel} · ${serverName}` : serverName;
  return (
    <section className="mcp-app-card rich-transcript-tool-container mb-2 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] overflow-hidden" aria-label={`MCP App from ${serverName}`}>
      <header className="px-2 py-1 text-sm">
        <strong>{serverSource ? `${name} (${serverSource})` : name}</strong>
        {connectDomains.length > 0 && (
          <div className="text-xs break-all text-[var(--nim-text-muted)]">Connects to {connectDomains.join(', ')}</div>
        )}
        {resourceDomains.length > 0 && (
          <div className="text-xs break-all text-[var(--nim-text-muted)]">Loads resources from {resourceDomains.join(', ')}</div>
        )}
        {blockedConnectDomains.length > 0 && (
          <div className="text-xs break-all text-[var(--nim-text-muted)]">Blocked connections to {blockedConnectDomains.join(', ')}</div>
        )}
        {blockedResourceDomains.length > 0 && (
          <div className="text-xs break-all text-[var(--nim-text-muted)]">Blocked resources from {blockedResourceDomains.join(', ')}</div>
        )}
        {!connectDomains.length && !resourceDomains.length && (
          <div className="text-xs text-[var(--nim-text-muted)]">No network domains</div>
        )}
      </header>
      {messageLimitReached && (
        <div role="status" className="px-2 py-1 text-xs text-[var(--nim-text-muted)]">App message limit reached. Send a prompt to continue.</div>
      )}
      {resultText !== null && (
        <pre className="px-2 py-1 m-0 select-text whitespace-pre-wrap break-words text-xs" data-testid="mcp-app-text-result">{resultText}</pre>
      )}
      <div
        ref={anchorRef}
        data-testid="mcp-app-anchor"
        aria-owns={`mcp-app-${display.handle}`}
        style={{ height }}
      />
    </section>
  );
}

export function McpAppCard({ workspacePath, sessionId, callId, toolName, enabled = true, resultText, fallback }: McpAppToolCardProps) {
  const subscribe = useCallback((listener: () => void) =>
    enabled ? subscribeMcpApp({ workspacePath, sessionId, callId, toolName }, listener) : () => {},
  [workspacePath, sessionId, callId, toolName, enabled]);
  const getSnapshot = useCallback(() =>
    enabled ? getMcpAppSnapshot({ workspacePath, sessionId, callId, toolName }) : null,
  [workspacePath, sessionId, callId, toolName, enabled]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  const hasDisplay = !!snapshot;
  const anchor = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    return hasDisplay && anchor.current
      ? attachMcpApp({ workspacePath, sessionId, callId, toolName }, anchor.current)
      : undefined;
  }, [workspacePath, sessionId, callId, toolName, hasDisplay]);

  return (
    <McpAppCardContent
      display={snapshot?.display ?? null}
      height={snapshot?.height ?? 0}
      anchorRef={anchor}
      resultText={resultText}
      fallback={fallback}
      messageLimitReached={snapshot?.messageLimitReached}
    />
  );
}
