import { useCallback, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import type { McpAppToolCardProps } from '@nimbalyst/runtime/ui/AgentTranscript/contributions/McpAppToolCardContext';
import { MCP_APP_TAB_NAVIGATE, type McpAppDisplay } from '../../../shared/mcpAppDisplay';
import { attachMcpApp, getMcpAppSnapshot, getMcpAppTab, subscribeMcpApp } from '../../services/mcpAppDisplays';

interface CardContentProps {
  display: McpAppDisplay | null;
  height: number;
  resultText: string | null;
  fallback: ReactNode;
  anchorRef?: Ref<HTMLDivElement>;
  messageLimitReached?: boolean;
  onOpenTab?: () => void;
}

export function McpAppCardContent({ display, height, resultText, fallback, anchorRef, messageLimitReached, onOpenTab }: CardContentProps) {
  if (!display) return fallback;
  const { serverName, serverLabel, serverSource } = display;
  const name = serverLabel && serverLabel !== serverName ? `${serverLabel} · ${serverName}` : serverName;
  return (
    <section className="mcp-app-card rich-transcript-tool-container mb-2 rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] overflow-hidden" aria-label={`MCP App from ${serverName}`}>
      <header className="px-2 py-1 text-sm">
        <div className="flex items-center justify-between gap-2">
          <strong>{serverSource ? `${name} (${serverSource})` : name}</strong>
          {onOpenTab && <McpAppHeaderButton onClick={onOpenTab}>Open in tab</McpAppHeaderButton>}
        </div>
        <McpAppNetworkInfo display={display} />
      </header>
      {messageLimitReached && (
        <div role="status" className="px-2 py-1 text-xs text-[var(--nim-text-muted)]">App message limit reached. Send a prompt to continue.</div>
      )}
      <div
        ref={anchorRef}
        data-testid="mcp-app-anchor"
        aria-owns={`mcp-app-${display.handle}`}
        style={{ height }}
      />
      {/* Below the anchor: opening it must not move the fixed-position frame. */}
      <McpAppTextResult text={resultText} collapsed />
    </section>
  );
}

export function McpAppNetworkInfo({ display }: { display: McpAppDisplay }) {
  const { connectDomains, resourceDomains, blockedConnectDomains, blockedResourceDomains } = display;
  return (
    <>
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
    </>
  );
}

export function McpAppHeaderButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" className="shrink-0 rounded border border-nim px-2 py-0.5 text-xs text-nim hover:bg-nim-hover" onClick={onClick}>{children}</button>;
}

export function McpAppCard({ workspacePath, sessionId, callId, toolName, enabled = true, resultText, fallback }: McpAppToolCardProps) {
  const subscribe = useCallback((listener: () => void) =>
    enabled ? subscribeMcpApp({ workspacePath, sessionId, callId, toolName }, listener) : () => {},
  [workspacePath, sessionId, callId, toolName, enabled]);
  const getSnapshot = useCallback(() =>
    enabled ? getMcpAppSnapshot({ workspacePath, sessionId, callId, toolName }) : null,
  [workspacePath, sessionId, callId, toolName, enabled]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  const getTab = useCallback(() => enabled ? getMcpAppTab({ sessionId, callId }) : null,
    [enabled, sessionId, callId]);
  const tab = useSyncExternalStore(subscribe, getTab);
  const hasDisplay = !!snapshot;
  const anchor = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    return hasDisplay && anchor.current
      ? attachMcpApp({ sessionId, callId }, anchor.current)
      : undefined;
  }, [sessionId, callId, hasDisplay]);

  const openTab = () => {
    window.dispatchEvent(new CustomEvent(MCP_APP_TAB_NAVIGATE, {
      detail: { call: { workspacePath, sessionId, callId, toolName }, resultText },
    }));
  };
  if (tab) {
    return (
      <section className="mcp-app-card rich-transcript-tool-container mb-2 rounded border border-nim overflow-hidden" aria-label={`MCP App from ${tab.serverName}`}>
        <header className="flex items-center justify-between gap-2 px-2 py-1 text-sm">
          <strong>{tab.serverName}</strong>
          <McpAppHeaderButton onClick={openTab}>Return to tab</McpAppHeaderButton>
        </header>
        <McpAppTextResult text={resultText} collapsed />
      </section>
    );
  }
  return (
    <McpAppCardContent
      display={snapshot?.display ?? null}
      height={snapshot?.height ?? 0}
      anchorRef={anchor}
      resultText={resultText}
      fallback={fallback}
      messageLimitReached={snapshot?.messageLimitReached}
      onOpenTab={openTab}
    />
  );
}

/** While the app is live the text result is what the model saw, often raw JSON,
 * so it stays collapsed. Where no app can show, it is the whole answer. */
export function McpAppTextResult({ text, collapsed = false }: { text: string | null; collapsed?: boolean }) {
  if (text === null) return null;
  const body = <pre className="px-2 py-1 m-0 select-text whitespace-pre-wrap break-words text-xs" data-testid="mcp-app-text-result">{text}</pre>;
  return collapsed ? (
    <details className="mcp-app-text-result border-t border-nim">
      <summary className="px-2 py-1 text-xs cursor-pointer text-[var(--nim-text-muted)]">Text result</summary>
      {body}
    </details>
  ) : body;
}
