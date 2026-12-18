import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import type { TranscriptViewMessage } from '../../../ai/server/transcript/TranscriptProjector';
import type { ExtensionToolCallIdentity } from '../../../ai/server/transcript/parsers/extensionToolRows';
import { sanitizeExtensionMcpToolName } from '../../../ai/server/services/mcpTopology';
import { getExtensionPlatformService, hasExtensionPlatformService } from '../../../extensions/ExtensionPlatformService';
import { extensionToolWaitsRevisionAtom } from '../../../store/atoms/extensionToolWaits';
import { interactiveWidgetHostAtom } from '../../../store/atoms/interactiveWidgetHost';
import { isExtensionTranscriptToolWidget } from './TranscriptToolWidgetContributions';
import { useTranscriptToolWidgetRegistryVersion } from './useTranscriptToolWidgets';

export function getExtensionToolTurnStartSequence(
  messages: readonly TranscriptViewMessage[],
  isProcessing: boolean | undefined,
  ownsExtensionToolTurn: boolean | undefined,
): number | undefined {
  if (!isProcessing || !ownsExtensionToolTurn) return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.type !== 'user_message' || message.inheritedFrom || message.promptOrigin === 'steer') continue;
    // Until the new prompt persists, an unresolved tool from the interrupted
    // turn still appears after the previous persisted prompt.
    return message.optimistic ? undefined : message.sequence;
  }
  return undefined;
}

interface ExtensionToolWidgetContextValue {
  sessionId: string;
  turnStartSequence?: number;
  /** Null until the current subscription has a workspace snapshot. */
  backendDispatchNames?: ReadonlySet<string> | null;
  ownsWindow: boolean;
  ownershipRevision?: number;
  registerAnswerWidget?(waitId: string): () => void;
}

export const ExtensionToolWidgetContext = createContext<ExtensionToolWidgetContextValue | null>(null);
const MountedExtensionToolAnswers = createContext<ReadonlyMap<string, number>>(new Map());

export function getExtensionToolIpc() {
  return typeof window === 'undefined' ? undefined : (window as Window & { electronAPI?: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  } }).electronAPI;
}

export function useExtensionToolResponse(
  sessionId: string,
  identity: ExtensionToolCallIdentity | undefined,
  ownershipRevision: number | undefined,
) {
  const api = getExtensionToolIpc();
  const { version, callId, waitId, extensionId, toolName, codexTurnId, codexEditGroupId } = identity ?? {};
  const scope = useMemo(() => ({ sessionId, api, identity: version && callId && waitId && extensionId && toolName
    ? { version, callId, waitId, extensionId, toolName, codexTurnId, codexEditGroupId } : undefined,
  }), [sessionId, api, version, callId, waitId, extensionId, toolName, codexTurnId, codexEditGroupId]);
  const [confirmed, setConfirmed] = useState<typeof scope>();
  useEffect(() => {
    if (!identity || !api) return;
    let active = true;
    void api.invoke('mcp:extension-tool-awaiting', sessionId, identity).then(allowed => {
      if (active) setConfirmed(allowed === true ? scope : undefined);
    }).catch(error => {
      if (active) console.error('[ExtensionToolWidget] Could not confirm the awaiting tool call:', error);
    });
    return () => { active = false; };
  }, [scope, api, identity, sessionId, ownershipRevision]);

  return useMemo(() => {
    if (confirmed !== scope || !scope.api || !scope.identity) return undefined;
    const answer = async (channel: string, value: unknown) => {
      const receipt = await scope.api!.invoke(channel, scope.sessionId, scope.identity, value) as { accepted?: boolean } | undefined;
      if (!receipt?.accepted) throw new Error('This tool call is no longer accepting input.');
    };
    return {
      submit: (value: unknown) => answer('mcp:extension-tool-submit', value),
      cancel: (reason?: string) => answer('mcp:extension-tool-cancel', reason),
    };
  }, [confirmed, scope]);
}

export function ExtensionToolCancel({ sessionId, identity, inline = false }: {
  sessionId: string; identity: ExtensionToolCallIdentity; inline?: boolean;
}) {
  const context = useContext(ExtensionToolWidgetContext);
  const host = useExtensionToolResponse(sessionId, identity, context?.ownershipRevision);
  const [error, setError] = useState<string>();
  const register = context?.registerAnswerWidget;
  useEffect(() => inline && host ? register?.(identity.waitId) : undefined, [inline, host, identity.waitId, register]);
  if (!host) return null;
  return <div className="extension-tool-fallback shrink-0 flex items-center gap-3 border-t border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] px-4 py-2"
    data-testid="extension-tool-fallback">
    <span className="min-w-0 flex-1 truncate" title={identity.toolName}>{inline ? 'Waiting for input' : identity.toolName}</span>
    <button type="button" className="shrink-0 rounded border border-[var(--nim-border)] px-2 py-1"
      onClick={() => { void host.cancel().catch(error => setError(error instanceof Error ? error.message : String(error))); }}>
      Cancel
    </button>
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function ExtensionToolFallbackFooter() {
  const context = useContext(ExtensionToolWidgetContext);
  const mounted = useContext(MountedExtensionToolAnswers);
  const sessionId = context?.sessionId;
  const waitsRevision = useAtomValue(extensionToolWaitsRevisionAtom(sessionId ?? ''));
  const ownershipRevision = context?.ownershipRevision;
  const [snapshot, setSnapshot] = useState<{ sessionId: string; identities: ExtensionToolCallIdentity[] }>();
  const api = getExtensionToolIpc();

  useEffect(() => {
    if (!sessionId || !api) return;
    let active = true;
    void api.invoke('mcp:extension-tool-waits', sessionId).then(value => {
      if (active && Array.isArray(value)) setSnapshot({ sessionId, identities: value });
    }).catch(error => {
      if (active) console.error('[ExtensionToolWidget] Could not load pending tool calls:', error);
    });
    return () => { active = false; };
  }, [api, sessionId, ownershipRevision, waitsRevision]);

  if (!sessionId || snapshot?.sessionId !== sessionId) return null;
  return <>{snapshot.identities.filter(identity => !mounted.has(identity.waitId)).map(identity =>
    <ExtensionToolCancel key={identity.waitId} sessionId={sessionId} identity={identity} />)}</>;
}

const CATALOG_RETRY_DELAYS_MS = [100, 300];

export function ExtensionToolWidgetProvider({
  sessionId, workspacePath, turnStartSequence, children,
}: {
  sessionId: string;
  workspacePath?: string;
  turnStartSequence?: number;
  children: ReactNode;
}) {
  const names = useTranscriptToolWidgetRegistryVersion();
  const hasWidgets = names.some(isExtensionTranscriptToolWidget);
  const platform = hasExtensionPlatformService() ? getExtensionPlatformService() : undefined;
  // A resubscription gets a fresh identity before its effects run, so a
  // render can never use the last subscription's snapshot.
  const subscription = useMemo(
    () => hasWidgets ? { platform, workspacePath } : undefined,
    [hasWidgets, platform, workspacePath],
  );
  const [ownershipRevision, setOwnershipRevision] = useState(0);
  const [mounted, setMounted] = useState<ReadonlyMap<string, number>>(new Map());
  const registerAnswerWidget = useCallback((waitId: string) => {
    const change = (delta: number) => setMounted(previous => {
      const next = new Map(previous);
      const count = (next.get(waitId) ?? 0) + delta;
      if (count > 0) next.set(waitId, count);
      else next.delete(waitId);
      return next;
    });
    change(1);
    return () => change(-1);
  }, []);
  const [catalog, setCatalog] = useState<{
    subscription: NonNullable<typeof subscription>;
    generation: number;
    names: ReadonlySet<string>;
  }>();

  useEffect(() => {
    if (!subscription) return;
    const { platform, workspacePath } = subscription;
    let generation = 0;
    let canonicalWorkspacePath: string | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const checkOwnership = () => setOwnershipRevision(previous => previous + 1);

    const publish = (request: number, toolNames?: string[]) => {
      const next = new Set(toolNames?.map(sanitizeExtensionMcpToolName));
      setCatalog(previous => {
        if (previous?.subscription === subscription &&
          (previous.generation > request || toolNames === undefined)) return previous;
        const unchanged = previous?.subscription === subscription &&
          previous.names.size === next.size && [...next].every(name => previous.names.has(name));
        return { subscription, generation: request, names: unchanged ? previous.names : next };
      });
    };

    const fetchCatalog = async (request: number, attempt: number): Promise<void> => {
      if (!workspacePath || !platform?.getBackendTranscriptToolCatalog) return;
      try {
        const snapshot = await platform.getBackendTranscriptToolCatalog(workspacePath);
        if (request !== generation) return;
        const previousWorkspacePath = canonicalWorkspacePath ?? workspacePath;
        canonicalWorkspacePath = snapshot.workspacePath;
        if (canonicalWorkspacePath !== previousWorkspacePath) checkOwnership();
        publish(request, snapshot.names);
      } catch (error) {
        if (request !== generation) return;
        const delay = CATALOG_RETRY_DELAYS_MS[attempt];
        if (delay !== undefined) {
          retryTimer = setTimeout(() => void fetchCatalog(request, attempt + 1), delay);
          return;
        }
        console.error('[ExtensionToolWidget] Failed to load the workspace tool catalog after retries:', error);
        publish(request);
      }
    };

    const refresh = () => {
      clearTimeout(retryTimer);
      void fetchCatalog(++generation, 0);
    };
    const unsubscribe = platform?.subscribeToTranscriptToolCatalog?.((change, changedWorkspacePath) => {
      // Main normally sends the resolved project key, but the original path
      // can still be the routing key for a worktree.
      const relevant = canonicalWorkspacePath === undefined ||
        changedWorkspacePath === canonicalWorkspacePath || changedWorkspacePath === workspacePath;
      if (!relevant) return;
      if (change === 'ownership') checkOwnership();
      else refresh();
    });
    window.addEventListener('focus', checkOwnership);
    refresh();
    return () => {
      generation++;
      clearTimeout(retryTimer);
      unsubscribe?.();
      window.removeEventListener('focus', checkOwnership);
    };
  }, [subscription]);
  useEffect(() => {
    if (subscription || !getExtensionToolIpc()) return;
    const checkOwnership = () => setOwnershipRevision(previous => previous + 1);
    window.addEventListener('focus', checkOwnership);
    return () => window.removeEventListener('focus', checkOwnership);
  }, [subscription]);

  const sessionHost = useAtomValue(interactiveWidgetHostAtom(sessionId));
  // Confirmations survive rechecks within a turn. A new turn must confirm
  // ownership again since the routing target may have changed while idle.
  const ownership = useMemo(
    () => ({ subscription, sessionId, sessionHost, turnStartSequence }),
    [subscription, sessionId, sessionHost, turnStartSequence],
  );
  const needsOwnership = hasWidgets && turnStartSequence !== undefined;
  const [confirmed, setConfirmed] = useState<{ scope: typeof ownership; ownsWindow: boolean }>();
  useEffect(() => {
    if (!needsOwnership || !ownership.sessionHost?.ownsExtensionToolWindow) return;
    let current = true;
    ownership.sessionHost.ownsExtensionToolWindow().then(ownsWindow => {
      if (current) setConfirmed({ scope: ownership, ownsWindow });
    }).catch(error => {
      if (current) console.error('[ExtensionToolWidget] Failed to resolve tool window:', error);
    });
    return () => { current = false; };
  }, [needsOwnership, ownership, ownershipRevision]);

  const backendDispatchNames = !platform?.getBackendTranscriptToolCatalog ? undefined :
    catalog?.subscription === subscription ? catalog?.names ?? null : null;
  const ownsWindow = confirmed?.scope === ownership && confirmed.ownsWindow;
  const value = useMemo(() => ({
    sessionId, turnStartSequence, backendDispatchNames, ownsWindow, ownershipRevision, registerAnswerWidget,
  }), [sessionId, turnStartSequence, backendDispatchNames, ownsWindow, ownershipRevision, registerAnswerWidget]);

  return <ExtensionToolWidgetContext.Provider value={value}>
    <MountedExtensionToolAnswers.Provider value={mounted}>{children}</MountedExtensionToolAnswers.Provider>
  </ExtensionToolWidgetContext.Provider>;
}
