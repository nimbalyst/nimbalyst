import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { McpAppCallReference, McpAppTabResult } from '../../../shared/mcpAppDisplay';
import { attachMcpApp, getMcpAppTab, getMcpAppTabSnapshot, subscribeMcpAppTab } from '../../services/mcpAppDisplays';
import { McpAppHeaderButton, McpAppNetworkInfo, McpAppTextResult } from './McpAppCard';

interface Props {
  call: McpAppCallReference;
  workspacePath: string;
  onBackToConversation: () => void;
  onResolveServerName?: (serverName: string) => void;
}

export function McpAppTab({ call, workspacePath, onBackToConversation, onResolveServerName }: Props) {
  const subscribe = useCallback((listener: () => void) => subscribeMcpAppTab(call, listener), [call]);
  const getSnapshot = useCallback(() => getMcpAppTabSnapshot(call), [call]);
  const getOwner = useCallback(() => getMcpAppTab(call), [call]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  const owner = useSyncExternalStore(subscribe, getOwner);
  const [history, setHistory] = useState<McpAppTabResult | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const hasFrame = Boolean(snapshot);

  useEffect(() => {
    if (owner) return;
    let current = true;
    void window.electronAPI.invoke('mcp-app:tab-result', workspacePath, call).then((result: McpAppTabResult | null) => {
      if (!current) return;
      setHistory(result);
      if (result?.serverName) onResolveServerName?.(result.serverName);
    }).catch(() => {});
    return () => { current = false; };
  }, [call, workspacePath, owner, onResolveServerName]);

  useLayoutEffect(() => {
    return hasFrame && anchor.current ? attachMcpApp(call, anchor.current, 'tab') : undefined;
  }, [call, hasFrame]);

  const result = owner ?? history;
  return (
    <section aria-label="MCP App tab" className="flex h-full min-h-0 flex-col overflow-auto">
      <header className="shrink-0 border-b border-nim px-3 py-2 text-sm">
        <div className="flex items-center justify-between gap-2">
          <strong>{result?.serverName ?? 'MCP App'}</strong>
          <McpAppHeaderButton onClick={onBackToConversation}>Back to conversation</McpAppHeaderButton>
        </div>
        {snapshot && <McpAppNetworkInfo display={snapshot.display} />}
        {snapshot?.messageLimitReached && (
          <div role="status" className="text-xs text-nim-muted">App message limit reached. Send a prompt to continue.</div>
        )}
      </header>
      <McpAppTextResult text={result?.resultText ?? null} />
      {snapshot && (
        <div ref={anchor} className="min-h-[80px] flex-1" data-testid="mcp-app-tab-anchor" aria-owns={`mcp-app-${snapshot.display.handle}`} />
      )}
    </section>
  );
}
