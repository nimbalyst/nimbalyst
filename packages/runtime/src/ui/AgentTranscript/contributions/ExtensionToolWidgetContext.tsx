import { createContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import type { TranscriptViewMessage } from '../../../ai/server/transcript/TranscriptProjector';
import { sanitizeExtensionMcpToolName } from '../../../ai/server/services/mcpTopology';
import { getExtensionPlatformService, hasExtensionPlatformService } from '../../../extensions/ExtensionPlatformService';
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
}

export const ExtensionToolWidgetContext = createContext<ExtensionToolWidgetContextValue | null>(null);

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
    sessionId, turnStartSequence, backendDispatchNames, ownsWindow,
  }), [sessionId, turnStartSequence, backendDispatchNames, ownsWindow]);

  return <ExtensionToolWidgetContext.Provider value={value}>{children}</ExtensionToolWidgetContext.Provider>;
}
