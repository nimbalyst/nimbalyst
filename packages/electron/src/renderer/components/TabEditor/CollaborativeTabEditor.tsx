/**
 * CollaborativeTabEditor
 *
 * Tab shell for collaborative documents backed by DocumentSyncProvider.
 * No autosave, no file watcher, no history snapshots, no conflict dialog --
 * content syncs via Y.Doc over the encrypted WebSocket.
 *
 * The shell owns the DocumentSyncProvider lifecycle (creation, destruction,
 * key-rotation re-resolve, asset service, status/awareness atom wiring) and
 * dispatches to a branch component based on the document's logical type:
 *
 *   - 'markdown'  -> MarkdownCollabBranch: Lexical + CollabLexicalProvider +
 *                    LexicalDiffHeaderAdapter. The legacy code path; stays
 *                    special-cased and is not migrated onto the SDK hook.
 *   - 'excalidraw' / 'mindmap' / etc.
 *                 -> ExtensionCollabBranch: looks up the custom editor
 *                    registration whose manifest declares
 *                    `collaboration.supported: true`, builds an EditorHost
 *                    with `host.collaboration` populated, and renders the
 *                    extension component. The extension uses the SDK's
 *                    `useCollaborativeEditor` hook to wire its binding.
 *
 * State management:
 * - Connection status uses a Jotai atom family (keyed by filePath) so status
 *   changes never re-render the editor or its parent. Only the status bar
 *   subscribes to the atom.
 * - Awareness uses a Jotai atom family so only the avatar component re-renders
 *   when remote users join/leave/move cursors.
 * - Provider readiness uses a ref + one-time state flip (false -> true) that
 *   gates the initial editor mount. After that, no more re-renders.
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MarkdownEditor, MonacoEditor, DocumentPathProvider } from '@nimbalyst/runtime';
import { $convertFromEnhancedMarkdownString, getEditorTransformers, type CommentsConfig } from '@nimbalyst/runtime/editor';
import {
  getElectronCollabDocsSession,
  getTeamSyncProvider,
  getSharedDocumentsForScopeKey,
  sharedDocumentsAtom,
  sharedFoldersAtom,
} from '../../store/atoms/collabDocuments';
import { buildCollabUri } from '@nimbalyst/collab-protocol';
import { FixedTabHeaderContainer, FixedTabHeaderRegistry } from '@nimbalyst/runtime/plugins/shared/fixedTabHeader';
import { LexicalDiffHeaderAdapter } from '../UnifiedDiffHeader';
import { PageInfoPanel } from '../PageInfo/PageInfoPanel';
import { useDocumentDecisionsConfig } from './useDocumentDecisionsConfig';
import { DecisionOutline } from '@nimbalyst/runtime/editor/plugins/DecisionPlugin/DecisionOutline';
import { DocumentSyncProvider, CollabHistoryClient, LocalDocumentReplica, type DocumentSyncStatus } from '@nimbalyst/runtime/sync';
import { CollabHydrationWatch, type CollabHydrationFailure } from './collabHydrationWatch';
import { CollabLexicalProvider } from '@nimbalyst/runtime/collab-lexical';
import { createRevisionAdapterFromCollabContent } from '@nimbalyst/runtime/sync';
import { historyDialogFileAtom } from '../../store/atoms/historyDialog';
import {
  collabHistoryControllerBumpAtom,
  registerCollabHistoryController,
  type CollabHistoryController,
} from '../../store/atoms/collabHistoryControllers';
import { $getRoot, $setSelection, type LexicalEditor } from 'lexical';
import type { EditorHost, ExtensionStorage } from '@nimbalyst/runtime';
import type { CollabDocumentConfig } from '../../utils/collabDocumentOpener';
import { resolveCollabConfigForUri } from '../../utils/collabDocumentOpener';
import { collabPresenceName } from '../../utils/collabPresenceName';
import { store, editorDirtyAtom, makeEditorKey, themeIdAtom } from '@nimbalyst/runtime/store';
import type { Doc } from 'yjs';
import type { Provider } from '@lexical/yjs';
import {
  collabAwarenessAtom,
  collabProductStatusAtom,
  type RemoteUser,
} from '../../store/atoms/collabEditor';
import { documentSyncRegistry } from '../../store/atoms/documentSyncRegistry';
import { CollabAssetService } from '../../services/CollabAssetService';
import { notifyDocumentCommentRecipients } from '../../services/documentCommentNotifier';
import { ElectronLocalReplicaStore } from '../../services/ElectronLocalReplicaStore';
import {
  buildDocumentReplicaCacheKey,
  getDocumentReplicaCache,
  type DocumentReplicaAcquisition,
  type DocumentReplicaCacheListener,
} from '../../services/DocumentReplicaCache';
import {
  markCollabRenderFailed,
  publishCollabTransportState,
  resetCollabDocumentState,
  setCollabOutboxState,
  setCollabReplicaState,
} from '../../store/listeners/collabStateListeners';
import { closeActiveTabRequestAtom } from '../../store/atoms/appCommands';
// dialogRef, not useDialog: TabContent mounts this component in a separate
// React root (one per tab), so the app-root DialogProvider context is not
// reachable through the tree. The module-level ref is the cross-root path.
import { dialogRef } from '../../contexts/DialogContext';
import { findPageEditorRegistration } from '../HtmlPage/htmlPageRegistration';
import type { CustomEditorRegistration } from '../CustomEditors/types';
import {
  resolveCollabEditorAvailability,
  type CollabEditorAvailability,
} from './collabEditorAvailability';
import { MissingCollabEditorNotice } from './MissingCollabEditorNotice';
import { useCollabLocalOrigin } from '../../hooks/useCollabLocalOrigin';
import { useLexicalSelectionContext } from '../../hooks/useLexicalSelectionContext';
import { teamMemberDisplayName } from '../../utils/teamMemberDisplayName';
import { SearchReplaceStateManager, isLexicalSearchEditor } from '@nimbalyst/runtime/plugins/SearchReplace';
import { hasEditorFind, registerEditorFindHandler } from './editorFindCommand';
import { registerEditorRevealHandler } from './editorRevealCommand';
import { revealMarkdownHeading } from '@nimbalyst/runtime/editor/markdown/revealMarkdownHeading';
import { markDocViewed } from '../../hooks/useDocUnread';
import { recordDocOpened } from '../../store/atoms/collabDiscovery';
import { exportCollabRecoveryPlaintext, getCollabContentAdapter } from '@nimbalyst/collab-adapters';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { UnifiedEditorHeaderBar } from './UnifiedEditorHeaderBar';
import type { DocumentSessionActions } from './DocumentSessionControl';
import {
  CollabDocumentHeaderMeta,
  CollabRecoveryBanner,
  CollabRenderFailureBanner,
} from './CollabDocumentHeaderMeta';
import { CollabPlainPageHeader } from '../CollabMode/CollabPlainPageHeader';
import { usePageMenuItems } from '../CollabMode/usePageMenuItems';
import {
  getSharedDocumentDisplayPath,
  getSharedDocumentDisplayPathWithFallback,
} from '../CollabMode/collabTree';
import {
  createCollaborationContext,
  createCollabExtensionHost,
  createExtensionAwarenessBridge,
  createReadOnlySignal,
  disposeCollaborationContext,
  getHostedCollaborationComments,
  notifyCollabStatus,
} from './collabExtensionHost';
import type { CollaborationCommentsHostConfig } from './collaborationCommentsService';
import {
  CollabCommentsPanelDock,
  useCollabCommentsPanel,
} from './CollabCommentsPanelDock';
import { createCommentPanelOpener } from './collabCommentPanelRequests';
import { hasCollabReplicaPreloadSupport } from '../../store/listeners/collabReplicaListeners';
import { getCollaborativeDocumentTypeCatalog } from '../../services/CollaborativeDocumentTypeCatalog';
import { getCodeCollabExportFileName } from '../../utils/CodeCollabContentAdapter';
import { CollaborationHealthAttemptTracker } from '../../../shared/analytics/collaborationHealth';
import {
  bucketDuration,
  bucketItemCount,
  bucketRetryCount,
  toStableAnalyticsCategory,
} from '../../../shared/analytics/teamAnalytics';
import { trackTeamAnalyticsEvent } from '../../utils/teamAnalytics';
import { resolveDocumentCommentCapabilities } from '../../../../../collab-bundle/src/editor/commenting';
import {
  COMMENT_NOT_SAVED_MESSAGE,
  COMMENT_NOT_SAVED_TITLE,
  COMMENT_REFUSAL_STOPPED_MESSAGE,
  bodyCommentCapabilitiesWithVerdict,
  commentRefusalPlan,
  extensionCommentCapabilities,
  resolveTeamBodyCommentCapabilities,
  useDocumentServerAccess,
  useTeamBodyCommentCapabilities,
} from '../../services/teamBodyCommentCapabilities';
import { createHostDictationSlot } from '../../dictation/dictationTargets';

interface CollaborativeTabEditorProps {
  /** The collab:// URI for this document */
  filePath: string;
  /** Document title for display */
  fileName: string;
  /** Whether this tab is currently active */
  isActive: boolean;
  /** Collaboration connection config */
  collabConfig: CollabDocumentConfig;
  /** Local project folder this tab is open in, for extension editors (#1299). */
  workspacePath?: string;
  /** Dirty state callback */
  onDirtyChange?: (isDirty: boolean) => void;
  /** Callback when getContent function is available */
  onGetContentReady?: (getContentFn: () => string) => void;
  /** Callback when manual save function is ready */
  onManualSaveReady?: (saveFn: () => Promise<void>) => void;
  /** What the header-bar session chip may do with this document's sessions */
  documentSessionActions?: DocumentSessionActions;
}

// Generate a random color for cursor display
function randomCursorColor(): string {
  const colors = [
    '#E05555', '#2BA89A', '#3A8FD6', '#D97706',
    '#9B59B6', '#E06B8F', '#3B82F6', '#16A34A',
  ];
  return colors[Math.floor(Math.random() * colors.length)];
}

const AUTO_REVISION_POLL_MS = 30_000;
const AUTO_REVISION_IDLE_MS = 60_000;
const AUTO_REVISION_MIN_INTERVAL_MS = 5 * 60 * 1000;

function normalizeSnapshotBytes(snapshot: Uint8Array | ArrayBuffer): Uint8Array {
  return snapshot instanceof Uint8Array ? snapshot : new Uint8Array(snapshot);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ---------------------------------------------------------------------------
// Hydration gate overlay (NIM-949)
//
// Shared docs (especially server-only ones with no local file backing) must not
// present a blank, EDITABLE surface before the room hydrates -- typing into an
// unloaded doc is how a transient auth/connection blip became real lost work.
// Until first hydration we cover the editor with a non-interactive overlay that
// blocks pointer input and shows a loading/reconnecting state. Subscribes to the
// status atom directly so its text stays live without re-rendering the editor.
// ---------------------------------------------------------------------------

const CollabHydrationOverlay: React.FC<{
  filePath: string;
  /** The page cannot load (refused, unreachable, or failed to open): say so, with Retry. */
  failure: CollabHydrationFailure | null;
  onRetry: () => void;
}> = ({ filePath, failure, onRetry }) => {
  const status = useAtomValue(collabProductStatusAtom(filePath));
  if (failure) {
    return (
      <div
        className="collab-hydration-overlay collab-hydration-failed absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 text-nim-muted"
        style={{ background: 'var(--nim-bg)' }}
        role="alert"
        data-testid="collab-hydration-failed"
      >
        <span className="material-symbols-outlined" style={{ fontSize: '24px' }}>
          {failure.kind === 'no-access' ? 'lock' : 'cloud_off'}
        </span>
        <span className="text-sm text-nim select-text">{failure.message}</span>
        <button
          type="button"
          className="px-3 py-1 rounded border border-nim bg-transparent text-nim text-sm cursor-pointer hover:bg-nim-hover"
          onClick={onRetry}
        >
          Retry
        </button>
      </div>
    );
  }
  return (
    <div
      className="collab-hydration-overlay absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 text-nim-muted"
      style={{ background: 'var(--nim-bg)', cursor: 'progress' }}
      // Block all pointer interaction with the un-hydrated editor beneath.
      onPointerDownCapture={(e) => { e.preventDefault(); e.stopPropagation(); }}
    >
      <span className="material-symbols-outlined animate-spin" style={{ fontSize: '20px' }}>progress_activity</span>
      <span className="text-sm">
        {status.kind === 'local-copy-damaged'
          ? status.label
          : status.kind === 'local-saving-unavailable'
            ? status.label
            : 'Loading from server…'}
      </span>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export const CollaborativeTabEditor: React.FC<CollaborativeTabEditorProps> = ({
  filePath,
  fileName,
  isActive,
  collabConfig: initialCollabConfig,
  workspacePath,
  onDirtyChange,
  onGetContentReady,
  onManualSaveReady,
  documentSessionActions,
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [activeConfig, setActiveConfig] = useState(initialCollabConfig);
  const activeConfigRef = useRef(initialCollabConfig);
  const syncProviderRef = useRef<DocumentSyncProvider | null>(null);
  const replicaRef = useRef<LocalDocumentReplica | null>(null);
  const replicaAcquisitionRef = useRef<DocumentReplicaAcquisition | null>(null);
  const collabProviderRef = useRef<CollabLexicalProvider | null>(null);
  const getContentRef = useRef<(() => string) | null>(null);
  const lexicalEditorRef = useRef<LexicalEditor | null>(null);
  const monacoEditorRef = useRef<unknown>(null);
  const historyControllerRef = useRef<CollabHistoryController | null>(null);
  const bootstrapEnsuredRef = useRef(false);
  const bootstrapInFlightRef = useRef(false);
  const lastObservedSnapshotHashRef = useRef<string | null>(null);
  const lastObservedSnapshotAtRef = useRef<number>(Date.now());
  const lastRecordedRevisionHashRef = useRef<string | null>(null);
  const lastAutoRevisionAtRef = useRef(0);
  const firstLocalEditTrackedRef = useRef(false);
  const setHistoryDialogFile = useSetAtom(historyDialogFileAtom);
  const bumpHistoryControllers = useSetAtom(collabHistoryControllerBumpAtom);
  const isActiveRef = useRef(isActive);
  const docIndexUpdatedAtRef = useRef<number | null>(null);
  const sharedDocuments = useAtomValue(sharedDocumentsAtom);
  const sharedFolders = useAtomValue(sharedFoldersAtom);
  const sharedDisplayPath = useMemo(() => {
    const fallbackPath = getSharedDocumentDisplayPath({
      documentId: activeConfig.documentId,
      title: activeConfig.displayPath || activeConfig.title || fileName,
      parentFolderId: null,
    }, []);
    const currentDocument = sharedDocuments.find(
      document => document.documentId === activeConfig.documentId,
    );
    if (currentDocument) {
      return getSharedDocumentDisplayPathWithFallback(
        currentDocument,
        sharedFolders,
        fallbackPath,
      );
    }
    return fallbackPath;
  }, [activeConfig.displayPath, activeConfig.documentId, activeConfig.title, fileName, sharedDocuments, sharedFolders]);
  const cursorColor = useMemo(() => randomCursorColor(), []);
  const assetService = useMemo(() => new CollabAssetService(activeConfig), [activeConfig]);
  const localOrigin = useCollabLocalOrigin(
    activeConfig.scope.scopeKey,
    activeConfig.documentId,
    activeConfig.documentType ?? 'markdown',
  );
  const offlineReplicaEnabled = hasCollabReplicaPreloadSupport();
  const recordOfflineMetric = useCallback((event: {
    metric: string;
    [property: string]: string | number | boolean | null;
  }) => {
    // console.info('[CollabOfflineMetric]', JSON.stringify(event));
  }, []);

  useEffect(() => {
    activeConfigRef.current = activeConfig;
  }, [activeConfig]);
  // Captured Lexical editor instance -- needed by FixedTabHeader plugins
  // (search/replace, the unified diff header, etc.) when the agent applies edits.
  const [lexicalEditor, setLexicalEditor] = useState<any | null>(null);

  // Publish the user's text selection into the AI "+ selection" context, the
  // same as the non-collab markdown editor. Without this a selection in a
  // shared document never reached the agent session (only markdown collab docs
  // have a Lexical surface; code/extension collab branches opt out).
  useLexicalSelectionContext({
    editor: lexicalEditor,
    filePath,
    isActive,
    enabled: (activeConfig.documentType ?? 'markdown') === 'markdown',
  });

  useEffect(() => {
    historyControllerRef.current = null;
    bootstrapEnsuredRef.current = false;
    bootstrapInFlightRef.current = false;
    lastObservedSnapshotHashRef.current = null;
    lastObservedSnapshotAtRef.current = Date.now();
    lastRecordedRevisionHashRef.current = null;
    lastAutoRevisionAtRef.current = 0;
    firstLocalEditTrackedRef.current = false;
  }, [activeConfig.orgId, activeConfig.documentId, filePath]);

  const recordFirstLocalEdit = useCallback(() => {
    if (firstLocalEditTrackedRef.current) return;
    firstLocalEditTrackedRef.current = true;
    const status = syncProviderRef.current?.getStatus();
    // The open seam requires a source, so this fallback should be unreachable.
    // It resolves to `restart_restore` rather than `home` deliberately:
    // restart_restore is excluded from the activation and retention funnels, so
    // an unattributed edit can never inflate them.
    const source = activeConfig.analyticsSource ?? 'restart_restore';
    trackTeamAnalyticsEvent('collab_document_first_edited', {
      surface: 'desktop',
      source,
      actorType: activeConfig.analyticsActorType ?? (source === 'agent_tool' ? 'agent' : 'user'),
      documentType: toStableAnalyticsCategory(activeConfig.documentType ?? 'markdown'),
      editorCategory: activeConfig.editorId?.startsWith('builtin.monaco')
        ? 'monaco'
        : activeConfig.editorId?.startsWith('builtin.lexical') || (activeConfig.documentType ?? 'markdown') === 'markdown'
          ? 'lexical'
          : 'extension',
      connectionPath: source === 'restart_restore' ? 'resume' : 'initial',
      wasOffline: status !== 'connected' && status !== 'replaying',
    });
  }, [activeConfig]);

  useEffect(() => {
    const doc = sharedDocuments.find((entry) => entry.documentId === activeConfig.documentId);
    docIndexUpdatedAtRef.current = doc?.updatedAt ?? null;
  }, [sharedDocuments, activeConfig.documentId]);

  const getDocReadWatermark = useCallback((provider: DocumentSyncProvider | null): number | null => {
    const contentUpdatedAt = provider?.getLastUpdatedAt() ?? null;
    const indexUpdatedAt = docIndexUpdatedAtRef.current;
    const watermark = Math.max(contentUpdatedAt ?? 0, indexUpdatedAt ?? 0);
    return watermark > 0 ? watermark : null;
  }, []);

  const createHistoryClient = useCallback(() => new CollabHistoryClient({
    serverUrl: activeConfig.serverUrl,
    getJwt: activeConfig.getJwt,
    urlExtraQuery: activeConfig.urlExtraQuery,
    orgId: activeConfig.orgId,
    documentId: activeConfig.documentId,
  }), [activeConfig]);

  const createRevisionFromCurrentSnapshot = useCallback(async (
    revisionKind: 'bootstrap' | 'manual' | 'auto',
    options: { skipIfLatestMatches?: boolean } = {}
  ): Promise<boolean> => {
    const controller = historyControllerRef.current;
    if (!controller?.exportSnapshot) return false;
    if (controller.getStatus() !== 'connected') return false;

    const snapshot = normalizeSnapshotBytes(await controller.exportSnapshot());
    // An empty snapshot has nothing to record, and the server rejects a revision
    // with an empty encryptedSnapshot (400 "payload.encryptedSnapshot is
    // required"). This happens when the body never hydrated (e.g. an undecodable
    // snapshot left the Y.Doc blank) -- don't push a bootstrap/auto revision for
    // it. See NIM-959.
    if (snapshot.length === 0) return false;
    const contentHash = await sha256Hex(snapshot);
    if (options.skipIfLatestMatches && contentHash === lastRecordedRevisionHashRef.current) {
      lastObservedSnapshotHashRef.current = contentHash;
      lastObservedSnapshotAtRef.current = Date.now();
      return false;
    }

    await controller.client.createRevision({
      revisionKind,
      editorType: controller.editorType,
      contentFormat: controller.contentFormat,
      plaintext: snapshot,
      basisSequence: controller.getBasisSequence(),
    });

    const now = Date.now();
    lastObservedSnapshotHashRef.current = contentHash;
    lastObservedSnapshotAtRef.current = now;
    lastRecordedRevisionHashRef.current = contentHash;
    if (revisionKind === 'auto') {
      lastAutoRevisionAtRef.current = now;
    }
    return true;
  }, []);

  const runManualSave = useCallback(async (): Promise<void> => {
    try {
      await createRevisionFromCurrentSnapshot('manual');
    } catch (error) {
      console.warn('[CollaborativeTabEditor] Failed to create manual revision', error);
    }
  }, [createRevisionFromCurrentSnapshot]);

  const ensureBootstrapRevision = useCallback(async (): Promise<void> => {
    const controller = historyControllerRef.current;
    if (!controller?.exportSnapshot) return;
    if (controller.getStatus() !== 'connected') return;
    if (bootstrapEnsuredRef.current || bootstrapInFlightRef.current) return;

    bootstrapInFlightRef.current = true;
    try {
      const response = await controller.client.listRevisions({ limit: 1 });
      const latestRevision = response.revisions[0] ?? null;
      if (latestRevision) {
        bootstrapEnsuredRef.current = true;
        lastRecordedRevisionHashRef.current = latestRevision.contentHash;
        lastObservedSnapshotHashRef.current = latestRevision.contentHash;
        lastObservedSnapshotAtRef.current = Date.now();
        if (latestRevision.revisionKind === 'auto') {
          lastAutoRevisionAtRef.current = latestRevision.createdAt;
        }
        return;
      }

      await createRevisionFromCurrentSnapshot('bootstrap');
      bootstrapEnsuredRef.current = true;
    } catch (error) {
      console.warn('[CollaborativeTabEditor] Failed to ensure bootstrap revision', error);
    } finally {
      bootstrapInFlightRef.current = false;
    }
  }, [createRevisionFromCurrentSnapshot]);

   // Increments each time a fresh CollabLexicalProvider is ready; 0 = not
  // ready. Also used as the editor subtree's key so every (re)acquisition
  // mounts a fresh CollaborationPlugin. The previous ref+forceUpdate gate
  // let HMR re-renders slip through with a destroyed/nulled provider
  // (CollaborationPlugin guards its init with an internal ref, so a stale
  // plugin instance keeps using the dead provider -- same trap
  // useTrackerContentCollab's providerEpoch solves).
  const [providerEpoch, setProviderEpoch] = useState(0);
  // NIM-949: flips false->true the first time the room hydrates (status reaches
  // 'connected'/'replaying'). Drives the hydration-gate overlay. One-time flip.
  const [hasHydrated, setHasHydrated] = useState(false);
  const hasHydratedRef = useRef(false);
  // Until hydration: whether the room cannot connect, as opposed to being slow.
  const [hydrationFailure, setHydrationFailure] = useState<CollabHydrationFailure | null>(null);
  const hydrationWatchRef = useRef(new CollabHydrationWatch());
  // Bumped by Retry when there is no provider to reconnect (opening it failed).
  const [openAttempt, setOpenAttempt] = useState(0);
  useEffect(() => {
    hasHydratedRef.current = hasHydrated;
  }, [hasHydrated]);

  // Create the DocumentSyncProvider and CollabLexicalProvider on mount.
  // IMPORTANT: We do NOT call connect() here. CollaborationPlugin calls
  // provider.connect() itself after registering its onSync listener.
  // If we connect early, the sync event fires before the listener is
  // registered and the bootstrap / initial content seeding is missed.
  useEffect(() => {
    isActiveRef.current = isActive;
    if (window.electronAPI?.setDocumentEdited) {
      window.electronAPI.setDocumentEdited(
        isActive && !!replicaRef.current && replicaRef.current.getOutboxState() !== 'clean'
      );
    }
    // Switching to this doc (already synced) marks it read and counts as a
    // genuine open (drives the "Recent" list).
    if (isActive && activeConfig.orgId && syncProviderRef.current?.isSynced()) {
      void markDocViewed(
        activeConfig.documentId,
        activeConfig.orgId,
        getDocReadWatermark(syncProviderRef.current),
      );
      recordDocOpened(activeConfig.scope, activeConfig.documentId);
    }
  }, [isActive, activeConfig.documentId, activeConfig.orgId, getDocReadWatermark]);

  useEffect(() => {
    // console.log('[CollaborativeTabEditor] Acquiring replica, initialContent:', !!activeConfig.initialContent);
    setProviderEpoch(0);
    setHasHydrated(false);
    setHydrationFailure(null);
    const hydrationWatch = new CollabHydrationWatch();
    hydrationWatchRef.current = hydrationWatch;
    const observeHydration = (status: DocumentSyncStatus, provider: DocumentSyncProvider | null) => {
      const failure = hydrationWatch.observe(status, provider?.getLastAuthRejectionStatus() ?? null);
      if (failure) setHydrationFailure(failure);
    };
    resetCollabDocumentState(filePath);
    const tabOpenedAt = performance.now();
    const healthTracker = new CollaborationHealthAttemptTracker(
      'document',
      'server_managed',
      () => performance.now(),
    );
    healthTracker.start(
      activeConfig.analyticsSource === 'restart_restore' ? 'resume' : 'initial',
      !!activeConfig.pendingUpdateBase64,
    );
    const observeHealth = (
      status: 'disconnected' | 'connecting' | 'syncing' | 'replaying' | 'offline-unsynced' | 'connected' | 'error',
    ) => {
      const properties = healthTracker.observe(status);
      if (properties) trackTeamAnalyticsEvent('collab_sync_attempt_completed', properties);
    };
    let outboxCycle: { startedAt: number; itemCount: number; retryCount: number; lastState: string } | null = null;
    // Every local edit enqueues an outbox entry, so an active editing session
    // completes a pending -> clean cycle every few seconds. Report at most one
    // cycle per document per cooldown; the cooldown applies to successes and
    // failures alike so the replay failure-rate alert stays unbiased.
    const OUTBOX_REPORT_COOLDOWN_MS = 5 * 60 * 1000;
    let lastOutboxReportAt: number | null = null;
    const observeOutbox = (state: 'clean' | 'pending' | 'replaying' | 'rejected') => {
      if (outboxCycle?.lastState === state) return;
      const count = replicaRef.current?.getOutboxEntryCount() ?? (state === 'clean' ? 0 : 1);
      if (state === 'pending' || state === 'replaying') {
        if (!outboxCycle) {
          outboxCycle = { startedAt: performance.now(), itemCount: count, retryCount: 0, lastState: state };
        } else {
          if (state === 'replaying' && outboxCycle.lastState !== 'replaying') outboxCycle.retryCount += 1;
          outboxCycle.itemCount = Math.max(outboxCycle.itemCount, count);
          outboxCycle.lastState = state;
        }
        return;
      }
      if (!outboxCycle) return;
      const cycle = outboxCycle;
      outboxCycle = null;
      const completedAt = performance.now();
      if (lastOutboxReportAt !== null && completedAt - lastOutboxReportAt < OUTBOX_REPORT_COOLDOWN_MS) return;
      lastOutboxReportAt = completedAt;
      trackTeamAnalyticsEvent('collab_outbox_replay_completed', {
        surface: 'desktop',
        resourceType: 'document',
        outcome: state === 'clean' ? 'success' : 'failed',
        ...(state === 'rejected' ? { errorCategory: 'rejected' as const } : {}),
        itemCountBucket: bucketItemCount(cycle.itemCount),
        durationCategory: bucketDuration(completedAt - cycle.startedAt),
        retryCountBucket: bucketRetryCount(cycle.retryCount),
      });
    };
    let interactiveRecorded = false;
    let caughtUpRecorded = false;
    const recordInteractive = (source: 'local_replica' | 'server_hydration') => {
      if (interactiveRecorded) return;
      interactiveRecorded = true;
      recordOfflineMetric({ metric: 'first_paint_source', source });
      recordOfflineMetric({
        metric: 'time_to_interactive',
        source,
        durationMs: Math.round(performance.now() - tabOpenedAt),
      });
    };
    if (!offlineReplicaEnabled) {
      // Compatibility path for the staged rollout. It intentionally keeps the
      // legacy collabPendingUpdates writer and starts from server hydration;
      // no durable cursor, cache, headless drain, or asset outbox is assumed.
      setCollabReplicaState(filePath, 'ready');
      const syncProvider = new DocumentSyncProvider({
        serverUrl: activeConfig.serverUrl,
        getJwt: activeConfig.getJwt,
        orgId: activeConfig.orgId,
        teamMemberId: activeConfig.teamMemberId,
        documentId: activeConfig.documentId,
        createWebSocket: activeConfig.createWebSocket,
        onContentChanged: (yDoc) => {
          const adapter = getCollabContentAdapter(activeConfig.documentType ?? 'markdown');
          if (!adapter) return;
          try {
            const plaintext = exportCollabRecoveryPlaintext(adapter, yDoc);
            if (plaintext === null) return;
            void window.electronAPI.collabBackup.contentChanged({
              workspacePath: activeConfig.scope.scopeKey,
              documentId: activeConfig.documentId,
              documentType: activeConfig.documentType ?? 'markdown',
              title: activeConfig.title,
              plaintext,
              kind: 'document',
            });
          } catch (error) {
            console.warn('[CollaborativeTabEditor] Backup serialization failed:', error);
          }
        },
        // A remote update applied to the Y.Doc but threw while rendering. The
        // socket stays open and presence keeps flowing, so nothing else marks
        // this document as degraded.
        onEditorBindingError: (error) => {
          console.error('[CollaborativeTabEditor] Editor binding failed to render a remote update:', error);
          markCollabRenderFailed(filePath);
        },
        onStatusChange: (status) => {
          observeHealth(status);
          observeHydration(status, syncProvider);
          publishCollabTransportState(filePath, status);
          setCollabOutboxState(
            filePath,
            status === 'replaying'
              ? 'replaying'
              : status === 'offline-unsynced'
                ? 'pending'
                : 'clean',
          );
          if (status === 'connected' || status === 'replaying') {
            setHasHydrated(true);
            recordInteractive('server_hydration');
          }
          collabProviderRef.current?.handleStatusChange(status);
          notifyCollabStatus(syncProvider, status);
          if (status === 'connected') {
            if (!caughtUpRecorded) {
              caughtUpRecorded = true;
              recordOfflineMetric({
                metric: 'time_to_caught_up',
                durationMs: Math.round(performance.now() - tabOpenedAt),
              });
            }
            void ensureBootstrapRevision();
          }
        },
        initialPendingUpdateBase64: activeConfig.pendingUpdateBase64,
        onPendingUpdateChange: async (pendingUpdateBase64) => {
          await window.electronAPI.documentSync.setPendingUpdate(
            activeConfig.scope.scopeKey,
            activeConfig.orgId,
            activeConfig.documentId,
            pendingUpdateBase64,
          );
        },
        onLocalUpdate: recordFirstLocalEdit,
        onRemoteUpdate: (origin) => collabProviderRef.current?.handleRemoteUpdate(origin),
        onOfflineMetric: recordOfflineMetric,
      });
      const awarenessUnsub = syncProvider.onAwarenessChange((states) => {
        const users = new Map<string, RemoteUser>();
        for (const [userId, state] of states) {
          users.set(userId, { name: state.user.name, color: state.user.color });
        }
        store.set(collabAwarenessAtom(filePath), users);
      });
      const collabProvider = new CollabLexicalProvider(syncProvider, {
        deferInitialSync: true,
      });
      syncProviderRef.current = syncProvider;
      collabProviderRef.current = collabProvider;
      documentSyncRegistry.register(syncProvider);
      setProviderEpoch((epoch) => epoch + 1);
      return () => {
        awarenessUnsub();
        documentSyncRegistry.unregister(syncProvider);
        collabProviderRef.current?.destroy();
        syncProvider.destroy();
        syncProviderRef.current = null;
        collabProviderRef.current = null;
        resetCollabDocumentState(filePath);
      };
    }
    let cancelled = false;
    let awarenessUnsub: (() => void) | null = null;
    let acquisition: DocumentReplicaAcquisition | null = null;
    const replicaIdentity = {
      accountId: activeConfig.accountId,
      orgId: activeConfig.orgId,
      documentId: activeConfig.documentId,
    };
    const cacheKey = buildDocumentReplicaCacheKey(replicaIdentity);

    const listener: DocumentReplicaCacheListener = {
      onReplicaStateChange: (state) => {
        setCollabReplicaState(filePath, state);
        const replica = replicaRef.current;
        if (state === 'ready' && replica?.wasHydratedFromStore()) {
          setHasHydrated(true);
        }
      },
      onOutboxStateChange: (state) => {
        observeOutbox(state);
        setCollabOutboxState(filePath, state);
        if (isActiveRef.current && window.electronAPI?.setDocumentEdited) {
          window.electronAPI.setDocumentEdited(state !== 'clean');
        }
      },
      onTransportStateChange: (status) => {
        observeHealth(status);
        observeHydration(status, syncProviderRef.current);
        // console.log('[CollaborativeTabEditor] Transport status change:', status);
        publishCollabTransportState(filePath, status);
        if (status === 'connected' || status === 'replaying') {
          setHasHydrated(true);
          recordInteractive('server_hydration');
        }
        collabProviderRef.current?.handleStatusChange(status);
        if (syncProviderRef.current) {
          notifyCollabStatus(syncProviderRef.current, status);
        }
        if (status === 'connected') {
          if (!caughtUpRecorded) {
            caughtUpRecorded = true;
            recordOfflineMetric({
              metric: 'time_to_caught_up',
              durationMs: Math.round(performance.now() - tabOpenedAt),
            });
          }
          void ensureBootstrapRevision();
          if (isActiveRef.current && activeConfig.orgId && syncProviderRef.current) {
            void markDocViewed(
              activeConfig.documentId,
              activeConfig.orgId,
              getDocReadWatermark(syncProviderRef.current),
            );
            recordDocOpened(activeConfig.scope, activeConfig.documentId);
          }
        }
      },
      onRemoteUpdate: (origin) => {
        collabProviderRef.current?.handleRemoteUpdate(origin);
      },
    };

    void getDocumentReplicaCache().acquire(
      cacheKey,
      async (events) => {
        const attachmentId = crypto.randomUUID();
        const providerAttached = window.electronAPI.documentSync.setReplicaProviderAttached(
          replicaIdentity,
          attachmentId,
          true,
        );
        const detachProvider = async () => {
          try {
            await window.electronAPI.documentSync.setReplicaProviderAttached(
              replicaIdentity,
              attachmentId,
              false,
            );
          } catch (error) {
            console.warn('[CollaborativeTabEditor] Replica-provider detach failed:', error);
          }
        };
        const replica = new LocalDocumentReplica({
          identity: replicaIdentity,
          documentType: activeConfig.documentType ?? 'markdown',
          store: new ElectronLocalReplicaStore(activeConfig.scope.scopeKey),
          onReplicaStateChange: events.onReplicaStateChange,
          onOutboxStateChange: events.onOutboxStateChange,
          onOfflineMetric: recordOfflineMetric,
        });

        try {
          const hydrationStartedAt = performance.now();
          await Promise.all([replica.whenReady, providerAttached]);
          recordOfflineMetric({
            metric: 'replica_hydration',
            hit: replica.wasHydratedFromStore(),
            durationMs: Math.round(performance.now() - hydrationStartedAt),
          });
          const syncProvider = new DocumentSyncProvider({
            replica,
            serverUrl: activeConfig.serverUrl,
            getJwt: activeConfig.getJwt,
            orgId: activeConfig.orgId,
            teamMemberId: activeConfig.teamMemberId,
            documentId: activeConfig.documentId,
            createWebSocket: activeConfig.createWebSocket,
            onContentChanged: (yDoc) => {
              const adapter = getCollabContentAdapter(activeConfig.documentType ?? 'markdown');
              if (!adapter) return;
              try {
                const plaintext = exportCollabRecoveryPlaintext(adapter, yDoc);
                if (plaintext === null) {
                  console.warn('[CollaborativeTabEditor] Backup skipped: adapter export is not UTF-8 plaintext');
                  return;
                }
                void window.electronAPI.collabBackup.contentChanged({
                  workspacePath: activeConfig.scope.scopeKey,
                  documentId: activeConfig.documentId,
                  documentType: activeConfig.documentType ?? 'markdown',
                  title: activeConfig.title,
                  plaintext,
                  kind: 'document',
                });
              } catch (error) {
                console.warn('[CollaborativeTabEditor] Backup serialization failed:', error);
              }
            },
            // See the sibling handler above: a binding failure is otherwise
            // invisible because transport and outbox both stay healthy.
            onEditorBindingError: (error) => {
              console.error('[CollaborativeTabEditor] Editor binding failed to render a remote update:', error);
              markCollabRenderFailed(filePath);
            },
            onLocalUpdate: recordFirstLocalEdit,
            onStatusChange: events.onTransportStateChange,
            onOfflineMetric: recordOfflineMetric,
            initialPendingUpdateBase64: activeConfig.pendingUpdateBase64,
            onPendingUpdateChange: async (pendingUpdateBase64) => {
              if (replica.getState() !== 'unavailable') return;
              await window.electronAPI.documentSync.setPendingUpdate(
                activeConfig.scope.scopeKey,
                activeConfig.orgId,
                activeConfig.documentId,
                pendingUpdateBase64,
              );
            },
            onRemoteUpdate: events.onRemoteUpdate,
          });
          return { replica, syncProvider, detachProvider };
        } catch (error) {
          await replica.destroy().catch(() => {});
          await detachProvider();
          throw error;
        }
      },
      listener,
    ).then((nextAcquisition) => {
      if (cancelled) {
        nextAcquisition.release();
        return;
      }
      acquisition = nextAcquisition;
      replicaAcquisitionRef.current = nextAcquisition;
      replicaRef.current = nextAcquisition.replica;
      syncProviderRef.current = nextAcquisition.syncProvider;
      if (
        nextAcquisition.replica.wasHydratedFromStore() &&
        nextAcquisition.replica.getState() === 'ready'
      ) {
        setHasHydrated(true);
        recordInteractive('local_replica');
      }

      awarenessUnsub = nextAcquisition.syncProvider.onAwarenessChange((states) => {
        const users = new Map<string, RemoteUser>();
        for (const [userId, state] of states) {
          users.set(userId, { name: state.user.name, color: state.user.color });
        }
        store.set(collabAwarenessAtom(filePath), users);
      });

      const collabProvider = new CollabLexicalProvider(nextAcquisition.syncProvider, {
        // A durable local hit is immediately bindable. A first open still waits
        // for the server's explicit room-state response before bootstrapping.
        deferInitialSync: !(
          nextAcquisition.replica.wasHydratedFromStore() &&
          nextAcquisition.replica.getState() === 'ready'
        ),
      });
      collabProviderRef.current = collabProvider;
      // A warm provider may already be connected before this new Lexical
      // adapter exists. Re-publish its current status so the adapter and the
      // CollaborationPlugin catch-up path cannot leave an empty doc blank.
      collabProvider.handleStatusChange(nextAcquisition.syncProvider.getStatus());
      documentSyncRegistry.register(nextAcquisition.syncProvider);
      setProviderEpoch((epoch) => epoch + 1);
    }).catch((error) => {
      const properties = healthTracker.observe('error', error);
      if (properties) trackTeamAnalyticsEvent('collab_sync_attempt_completed', properties);
      console.error('[CollaborativeTabEditor] Failed to acquire local replica/provider:', error);
      if (!cancelled) {
        setProviderEpoch(0);
        setCollabReplicaState(filePath, 'unavailable');
        setHydrationFailure({
          kind: 'open-failed',
          message: `This page could not be opened: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    });

    return () => {
      cancelled = true;
      awarenessUnsub?.();
      if (acquisition) {
        documentSyncRegistry.unregister(acquisition.syncProvider);
        acquisition.release();
      }
      if (replicaAcquisitionRef.current === acquisition) {
        replicaAcquisitionRef.current = null;
      }
      syncProviderRef.current = null;
      replicaRef.current = null;
      collabProviderRef.current?.destroy();
      collabProviderRef.current = null;
      if (isActiveRef.current && window.electronAPI?.setDocumentEdited) {
        window.electronAPI.setDocumentEdited(false);
      }
      resetCollabDocumentState(filePath);
      store.set(collabAwarenessAtom(filePath), new Map());
    };
  }, [activeConfig, ensureBootstrapRevision, filePath, getDocReadWatermark, offlineReplicaEnabled, recordFirstLocalEdit, recordOfflineMetric, openAttempt]);

  const retryHydration = useCallback(() => {
    hydrationWatchRef.current.reset();
    setHydrationFailure(null);
    const provider = syncProviderRef.current;
    if (provider) provider.reconnectNow();
    else setOpenAttempt((attempt) => attempt + 1);
  }, []);

  // Build the provider factory for CollaborationPlugin
  // This function is called by CollaborationPlugin with a doc ID and yjsDocMap.
  // We return our adapter which already has the Y.Doc from DocumentSyncProvider.
  const providerFactory = useCallback((id: string, yjsDocMap: Map<string, Doc>): Provider => {
    // console.log('[CollaborativeTabEditor] providerFactory called, id:', id, 'providerReady:', !!collabProviderRef.current);
    const provider = collabProviderRef.current;
    if (!provider) {
      throw new Error('[CollaborativeTabEditor] CollabLexicalProvider not initialized');
    }

    // A new CollaborationPlugin binding is mounting on this (possibly reused)
    // provider. Give it a fresh empty editorDoc so connect()'s replay paints --
    // binding onto a previously-claimed, already-populated editorDoc renders
    // blank (NIM-1826).
    provider.prepareForBinding();

    // Register our Y.Doc in the yjsDocMap so CollaborationPlugin can find it
    const ydoc = provider.getYDoc();
    yjsDocMap.set(id, ydoc);
    // console.log('[CollaborativeTabEditor] Y.Doc registered in yjsDocMap');

    return provider;
  }, []);

  // Memoize the collaboration config for MarkdownEditor so that
  // re-renders never cascade through to Lexical/CollaborationPlugin.
  const collaborationMemoConfig = useMemo(() => ({
    providerFactory,
    shouldBootstrap: !!activeConfig.initialContent,
    initialContent: activeConfig.initialContent,
    username: collabPresenceName(activeConfig),
    cursorColor,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [providerFactory, activeConfig.initialContent, activeConfig.userName, activeConfig.userEmail, activeConfig.teamMemberId, cursorColor]);

  // Document comments config for the markdown collab branch. Comments live in
  // the same shared Y.Doc (top-level `comments` array); `onMention` / `onReply`
  // route notifications to the org-scoped TeamInboxRoom over the team
  // connection (see documentCommentNotifier).
  const decisionsMemoConfig = useDocumentDecisionsConfig(activeConfig, hasHydrated, collabProviderRef, syncProviderRef);

  // A `project-commenter` reads and comments but never writes the body; every
  // other role keeps the open answer (see teamBodyCommentCapabilities). The
  // room's sync verdict, once it arrives, outranks the local projection.
  const projectedBodyCapabilities = useTeamBodyCommentCapabilities(
    activeConfig.orgId,
    activeConfig.scope.indexConfig.teamProjectId,
  );
  // Reloads caused by a refused commenter update, per document; capped so a
  // client that trips the refusal on every mount cannot loop.
  const commentRefusalReloadsRef = useRef({ documentId: activeConfig.documentId, count: 0 });
  if (commentRefusalReloadsRef.current.documentId !== activeConfig.documentId) {
    commentRefusalReloadsRef.current = { documentId: activeConfig.documentId, count: 0 };
  }
  const handleCommentUpdateRefused = useCallback(() => {
    const reloads = commentRefusalReloadsRef.current;
    if (commentRefusalPlan(reloads.count) === 'stop') {
      errorNotificationService.showError(COMMENT_NOT_SAVED_TITLE, COMMENT_REFUSAL_STOPPED_MESSAGE);
      return;
    }
    reloads.count += 1;
    void (async () => {
      // The refused update is in the local Y.Doc and replica; reopening on
      // them would resend state the room can never integrate. Discard the
      // local copy (its outbox is rejected, nothing unsent survives that the
      // room would accept) and reopen with a fresh Y.Doc and clientID.
      const acquisition = replicaAcquisitionRef.current;
      if (acquisition) {
        try {
          await acquisition.discardLocalCopy();
          await acquisition.supersede();
        } catch (error) {
          console.error('[CollaborativeTabEditor] Could not discard the refused local copy:', error);
          errorNotificationService.showError(COMMENT_NOT_SAVED_TITLE, COMMENT_REFUSAL_STOPPED_MESSAGE);
          return;
        }
      }
      errorNotificationService.showWarning(COMMENT_NOT_SAVED_TITLE, COMMENT_NOT_SAVED_MESSAGE);
      setOpenAttempt((attempt) => attempt + 1);
    })();
  }, []);
  const serverAccessVerdict = useDocumentServerAccess(
    providerEpoch > 0 ? syncProviderRef.current : null,
    handleCommentUpdateRefused,
  );
  const bodyCommentCapabilities = useMemo(
    () => bodyCommentCapabilitiesWithVerdict(projectedBodyCapabilities, serverAccessVerdict),
    [projectedBodyCapabilities, serverAccessVerdict],
  );

  const commentsMemoConfig = useMemo<CommentsConfig>(() => ({
    getYDoc: () => collabProviderRef.current?.getYDoc() ?? null,
    // Reaching this mounted editor means the document sync lifecycle already
    // authorized the current user. Team roster ids are not a document
    // capability source and can differ from the auth subject id.
    getCapabilities: () => bodyCommentCapabilities,
    isHydrated: () => hasHydratedRef.current,
    currentUser: {
      id: activeConfig.teamMemberId,
      name: activeConfig.userName || activeConfig.userEmail || activeConfig.teamMemberId,
    },
    getMembers: () => {
      const teamProvider = getTeamSyncProvider(activeConfig.scope);
      const members = teamProvider?.getTeamState()?.members ?? [];
      return members
        .filter((m) => m.userId !== activeConfig.teamMemberId)
        .map((m) => ({
          userId: m.userId,
          name: teamMemberDisplayName(m),
          email: m.email,
          personalOrgId: m.personalOrgId,
        }));
    },
    documentTitle: activeConfig.title,
    documentId: activeConfig.documentId,
    documentUri: buildCollabUri(activeConfig.orgId, activeConfig.documentId),
    onMention: (recipientUserIds, payload) => {
      notifyDocumentCommentRecipients({
        workspacePath: activeConfig.scope.scopeKey,
        documentId: activeConfig.documentId,
        reason: 'mention',
        recipientUserIds,
        payload,
      });
    },
    onReply: (recipientUserIds, payload) => {
      notifyDocumentCommentRecipients({
        workspacePath: activeConfig.scope.scopeKey,
        documentId: activeConfig.documentId,
        reason: 'reply',
        recipientUserIds,
        payload,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [
    activeConfig.teamMemberId,
    activeConfig.userName,
    activeConfig.userEmail,
    activeConfig.scope.scopeKey,
    activeConfig.title,
    activeConfig.documentId,
    activeConfig.orgId,
    bodyCommentCapabilities,
  ]);

  const markdownConfig = useMemo(() => ({
    // A page's title and type row scroll with its body, as on a typed page.
    documentHeader: <CollabPlainPageHeader scope={activeConfig.scope} documentId={activeConfig.documentId} />,
    showCitationSourcesLine: false, // listed in Page info
    onUploadAsset: (file: File) => assetService.uploadFile(file),
    // NIM-1683: intentionally do NOT wire onAssetReferencesRemoved. Deleting an
    // asset the moment it leaves the *current* editor state is data-loss --
    // revision history and undo / cut-paste still reference the same
    // `collab-asset://` URI. Asset lifetime is tied to document lifetime; the
    // server reclaims all of a doc's blobs only when the document itself is
    // deleted. Leaving this unset keeps the asset-GC extension idle.
  }), [assetService, activeConfig.scope, activeConfig.documentId]);

  // Create a minimal EditorHost for collaboration mode
  // Most operations are no-ops since content syncs via Y.Doc
  const editorHost = useMemo((): EditorHost => {
    const editorKey = makeEditorKey(filePath);

    // No-op storage for collaborative docs
    const storage: ExtensionStorage = {
      get: () => undefined,
      set: async () => {},
      delete: async () => {},
      getGlobal: () => undefined,
      setGlobal: async () => {},
      deleteGlobal: async () => {},
      getSecret: async () => undefined,
      setSecret: async () => {},
      deleteSecret: async () => {},
    };

    return {
      filePath,
      fileName,
      get theme() { return 'auto'; },
      get isActive() { return isActive; },
      workspaceId: undefined,

      onThemeChanged: () => () => {},

      // Content loading: return initial content if seeding, otherwise empty.
      // CollaborationPlugin hydrates from Y.Doc when shouldBootstrap is false.
      async loadContent(): Promise<string> {
        return activeConfig.initialContent || '';
      },

      async loadBinaryContent(): Promise<ArrayBuffer> {
        return new ArrayBuffer(0);
      },

      // File change: no-op. Changes come through Y.Doc.
      onFileChanged(): () => void {
        return () => {};
      },

      // Dirty state: write to Jotai atom
      setDirty(isDirty: boolean): void {
        store.set(editorDirtyAtom(editorKey), isDirty);
        onDirtyChange?.(isDirty);
      },

      // Save: no-op. Content syncs via Y.Doc.
      async saveContent(): Promise<void> {
        // No disk saves for collaborative documents
      },

      // Save request: no-op subscription
      onSaveRequested(): () => void {
        return () => {};
      },

      openHistory(): void {
        setHistoryDialogFile(filePath);
      },

      storage,

      setEditorContext(): void {},
      setEditorContextItems(): void {},

      registerEditorAPI(): void {},

      registerDictationTarget: createHostDictationSlot(`collab-editor:${filePath}`),

      registerMenuItems(): void {},
    };
  }, [filePath, fileName, isActive, onDirtyChange, setHistoryDialogFile]);

  // Expose manual save as "save a shared revision". This keeps Cmd/Ctrl+S
  // meaningful in collaboration mode even though there is no local disk save.
  useEffect(() => {
    if (onManualSaveReady) {
      onManualSaveReady(runManualSave);
    }
  }, [onManualSaveReady, runManualSave]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    // Capture-phase listener so Cmd/Ctrl+S inside the collab editor records
    // a manual revision before Lexical's own keybinding swallows the event.
    // The parent TabEditor also wires Cmd+S via onManualSaveReady, but its
    // React handler runs on bubble and Lexical can stop propagation before
    // it fires.
    const isMac = /Mac/i.test(navigator.userAgent);
    const onKeyDown = (event: KeyboardEvent) => {
      const isAppModifier = isMac ? event.metaKey : event.ctrlKey;
      if (!isAppModifier || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      void runManualSave();
    };

    root.addEventListener('keydown', onKeyDown, true);
    return () => root.removeEventListener('keydown', onKeyDown, true);
  }, [runManualSave]);

  // Periodic auto snapshots for collaborative docs. We watch the current
  // editor snapshot on a low-frequency loop, mark when content last changed,
  // and only emit an `auto` revision after the document has been idle for a
  // bit and the latest content is not already represented by a known revision.
  useEffect(() => {
    let cancelled = false;
    // Guard against overlapping ticks: exportSnapshot + sha256 + POST can
    // exceed the poll interval, and two concurrent ticks would race on the
    // bookkeeping refs (idle timer, last-recorded hash).
    let running = false;

    const tick = async () => {
      if (running) return;
      const controller = historyControllerRef.current;
      if (!controller?.exportSnapshot) return;
      if (controller.getStatus() !== 'connected') return;
      if (!bootstrapEnsuredRef.current) return;

      running = true;
      try {
        const snapshot = normalizeSnapshotBytes(await controller.exportSnapshot());
        if (cancelled) return;

        // An empty snapshot base64-encodes to '', which the revisions endpoint
        // rejects ("payload.encryptedSnapshot is required"). Because the failed
        // POST never records the revision, the idle doc would retry every poll
        // forever. Skip empty snapshots entirely.
        if (snapshot.byteLength === 0) return;

        const contentHash = await sha256Hex(snapshot);
        if (cancelled) return;

        if (contentHash !== lastObservedSnapshotHashRef.current) {
          lastObservedSnapshotHashRef.current = contentHash;
          lastObservedSnapshotAtRef.current = Date.now();
          return;
        }

        const now = Date.now();
        if (now - lastObservedSnapshotAtRef.current < AUTO_REVISION_IDLE_MS) return;
        if (now - lastAutoRevisionAtRef.current < AUTO_REVISION_MIN_INTERVAL_MS) return;
        if (contentHash === lastRecordedRevisionHashRef.current) return;

        try {
          await controller.client.createRevision({
            revisionKind: 'auto',
            editorType: controller.editorType,
            contentFormat: controller.contentFormat,
            plaintext: snapshot,
            basisSequence: controller.getBasisSequence(),
          });
          if (cancelled) return;
          lastRecordedRevisionHashRef.current = contentHash;
          lastAutoRevisionAtRef.current = now;
        } catch (error) {
          console.warn('[CollaborativeTabEditor] Failed to create auto revision', error);
        }
      } finally {
        running = false;
      }
    };

    void tick();
    const intervalId = window.setInterval(() => {
      void tick();
    }, AUTO_REVISION_POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [activeConfig.documentId, activeConfig.orgId]);

  // Decrement the main-side collab-asset:// registry refcount on unmount
  // and on every activeConfig swap (key rotation re-resolves config, which
  // re-calls document-sync:open and bumps the refcount). Pairing the
  // close with each activeConfig assignment keeps the counter balanced.
  useEffect(() => {
    const documentId = activeConfig.documentId;
    return () => {
      void window.electronAPI.documentSync.closeDoc(documentId).catch(err => {
        console.warn('[CollaborativeTabEditor] close-doc failed', err);
      });
    };
  }, [activeConfig]);

  // ---- Branch selection ---------------------------------------------------
  const documentType = activeConfig.documentType ?? 'markdown';

  useEffect(() => {
    return registerEditorFindHandler(filePath, () => {
      const monacoWrapper = monacoEditorRef.current;
      if (hasEditorFind(monacoWrapper)) {
        monacoWrapper.openFind();
      } else if (isLexicalSearchEditor(lexicalEditorRef.current)) {
        SearchReplaceStateManager.openAndFocus(filePath);
      }
    });
  }, [filePath]);

  // A `#heading` link to this document (#2084): scroll to the heading once
  // its editor has it. Collab content arrives asynchronously, so the heading
  // element may not exist yet when the request drains -- poll briefly for it,
  // the same way the settings anchor scroll polls for its panel.
  useEffect(() => {
    return registerEditorRevealHandler(filePath, ({ anchor }) => {
      if (!anchor) return;
      let attempts = 0;
      const tryReveal = () => {
        const editor = lexicalEditorRef.current;
        if (editor && revealMarkdownHeading({ editor, anchor })) return;
        if (attempts++ < 20) setTimeout(tryReveal, 100);
      };
      tryReveal();
    });
  }, [filePath]);
  // Why an extension editor is (un)available. The unavailable cases are kept
  // distinct so the recipient is told which extension the document needs --
  // see collabEditorAvailability.ts.
  const editorAvailability: CollabEditorAvailability | null = useMemo(() => {
    if (documentType === 'markdown' || documentType === 'code') return null;
    return resolveCollabEditorAvailability({
      documentType,
      fileName,
      fileExtension: activeConfig.fileExtension,
      title: activeConfig.title,
      editorId: activeConfig.editorId,
      findRegistration: (name) => findPageEditorRegistration(name, { documentType, editorId: activeConfig.editorId }),
    });
  }, [documentType, fileName, activeConfig.editorId, activeConfig.fileExtension, activeConfig.title]);

  const extensionRegistration: CustomEditorRegistration | null =
    editorAvailability?.kind === 'ready' ? editorAvailability.registration : null;
  // Manual resync ("Re-upload to Shared Doc"). For an OPEN custom-editor collab
  // doc we MUST write through the live renderer connection: the default IPC
  // path opens a throwaway main-process provider that connects -> writes ->
  // disconnects, and the collab room (Durable Object) can evict before durably
  // persisting when no client stays connected, so the upload is silently lost.
  // The open editor's provider stays connected, so applying the local file via
  // the live Y.Doc both repaints the canvas (the binding observes the change)
  // and durably syncs to the server. Falls back to the IPC when the doc isn't
  // open or is markdown (which has its own bootstrap path).
  const handleReuploadFromLocal = useCallback(async () => {
    const provider = syncProviderRef.current;
    if (documentType !== 'markdown' && provider) {
      try {
        const adapter = getCollabContentAdapter(documentType);
        const originRes = await window.electronAPI?.documentSync?.getLocalOrigin?.(
          activeConfig.scope.scopeKey,
          activeConfig.documentId,
        );
        const localPath = originRes?.binding?.resolvedPath;
        if (adapter?.applyFromFile && localPath && window.electronAPI?.readFileContent) {
          const fileRes = await window.electronAPI.readFileContent(localPath);
          if (fileRes?.success && typeof fileRes.content === 'string') {
            adapter.applyFromFile(provider.getYDoc(), fileRes.content);
            // Durably persist to the server before reporting success -- a
            // timed-out flush means a teammate / reopen may still see the old
            // room, so surface that instead of a false "updated" toast.
            const acked = await provider.flushWithAck(8000);
            console.log(
              `[CollaborativeTabEditor] live re-upload flushed: acked=${acked} type=${documentType} doc=${activeConfig.documentId} bytes=${fileRes.content.length}`,
            );
            if (!acked) {
              errorNotificationService.showError(
                'Re-upload not confirmed',
                'The push was sent but the server did not confirm persisting it. Check your connection and retry.',
              );
              return;
            }
            errorNotificationService.showInfo(
              'Shared document updated',
              'Pushed the current local file into the shared document.',
              { duration: 4000 },
            );
            await localOrigin.refresh();
            return;
          }
        }
      } catch (err) {
        console.error('[CollaborativeTabEditor] live re-upload failed; falling back to IPC', err);
      }
    }
    // Doc not open / not a custom editor -> main-process re-upload.
    void localOrigin.reuploadFromLocalSource();
  }, [documentType, activeConfig, localOrigin]);

  const handleSaveCodeCopy = useCallback(async (): Promise<void> => {
    const provider = syncProviderRef.current;
    const adapter = getCollabContentAdapter('code');
    if (!provider || !adapter) {
      errorNotificationService.showError(
        'Could not save a copy',
        'The collaborative code exporter is unavailable.',
      );
      return;
    }

    const preferredSuffix = activeConfig.fileExtension || adapter.fileExtensions[0] || '.txt';
    const defaultFileName = getCodeCollabExportFileName(
      activeConfig.title || fileName || 'document',
      activeConfig.fileExtension,
    );
    const content = adapter.exportToFile(provider.getYDoc());
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const result = await window.electronAPI.invoke('document-sync:export-to-file', {
      documentType: 'code',
      defaultFileName,
      fileExtensions: Array.from(new Set([preferredSuffix, ...adapter.fileExtensions])),
      bytes,
    }) as { success: boolean; cancelled?: boolean; error?: string };

    if (!result.success && !result.cancelled) {
      errorNotificationService.showError(
        'Could not save a copy',
        result.error ?? 'The file could not be exported.',
      );
    }
  }, [activeConfig.fileExtension, activeConfig.title, fileName]);

  const pageMenuItems = usePageMenuItems({
    lane: 'team',
    session: getElectronCollabDocsSession(activeConfig.scope),
    page: (documentType === 'markdown' && sharedDocuments.find((document) => document.documentId === activeConfig.documentId)) || null,
    canMoveAcross: true,
  });
  const collabActionItems = useMemo(() => {
    const busy = localOrigin.busyAction !== null;
    // Local-source actions only once a local file is linked; until then, only linking one.
    const linked = localOrigin.binding;
    const pageItems = pageMenuItems.map(({ label, icon, onSelect, destructive, dividerBefore }) => ({ label, icon, onClick: onSelect, destructive, dividerBefore }));
    const treeItems = pageItems.filter((item) => !item.destructive);
    return [
      // Trash stays last, after the local-source actions.
      ...treeItems,
      ...(documentType === 'code' ? [{ label: 'Save a Copy', icon: 'download', disabled: !hasHydrated, onClick: () => { void handleSaveCodeCopy(); } }] : []),
      ...(linked ? [
        { label: 'Open Local Source', icon: 'folder_open', dividerBefore: treeItems.length > 0, disabled: !localOrigin.hasResolvedBinding || busy, onClick: () => { void localOrigin.openLocalSource(); } },
        { label: 'Update from Local Source', icon: 'upload', disabled: busy, onClick: () => { void handleReuploadFromLocal(); } },
      ] : []),
      { label: linked ? 'Relink Local Source' : 'Link Local Source', icon: 'link', dividerBefore: !linked && treeItems.length > 0, disabled: busy, onClick: () => { void localOrigin.relinkLocalSource(); } },
      ...(linked ? [{ label: 'Clear Local Source', icon: 'link_off', disabled: busy, onClick: () => { void localOrigin.clearLocalSource(); } }] : []),
      ...pageItems.filter((item) => item.destructive),
    ];
  }, [documentType, handleSaveCodeCopy, hasHydrated, localOrigin, handleReuploadFromLocal, pageMenuItems]);
  const handleLexicalEditorReady = useCallback((editor: any) => {
    setLexicalEditor((prev: any) => (prev === editor ? prev : editor));
    lexicalEditorRef.current = editor ?? null;
    setTimeout(() => {
      FixedTabHeaderRegistry.getInstance().notifyChange();
    }, 150);
  }, []);

  const handleGetContentReady = useCallback((fn: () => string) => {
    getContentRef.current = fn;
    onGetContentReady?.(fn);
  }, [onGetContentReady]);

  const handleCopyCurrentDocument = useCallback(async (): Promise<void> => {
    try {
      let plaintext = getContentRef.current?.() ?? null;
      if (plaintext === null) {
        const replica = replicaRef.current;
        const adapter = getCollabContentAdapter(activeConfig.documentType ?? 'markdown');
        if (!replica || !adapter) throw new Error('No plaintext exporter is available');
        plaintext = exportCollabRecoveryPlaintext(adapter, replica.getYDoc());
      }
      if (plaintext === null) throw new Error('This editor cannot export UTF-8 text');
      await window.electronAPI.copyToClipboard(plaintext);
      errorNotificationService.showInfo(
        'Current document copied',
        'The complete current document was copied so the unsent edits can be preserved.',
        { duration: 4000 },
      );
    } catch (error) {
      errorNotificationService.showError(
        'Could not copy current document',
        error instanceof Error ? error.message : String(error),
      );
    }
  }, [activeConfig.documentType]);

  const handleDiscardLocalCopy = useCallback(async (): Promise<void> => {
    const confirm = dialogRef.current?.confirm;
    if (!confirm) {
      console.error('[CollaborativeTabEditor] DialogProvider not mounted; refusing destructive discard');
      return;
    }
    const confirmed = await confirm({
      title: 'Discard local copy?',
      message: 'This permanently deletes the local replica and its unuploaded edits, then closes the document. This cannot be undone.',
      confirmLabel: 'Discard and close',
      cancelLabel: 'Keep local copy',
      destructive: true,
    });
    if (!confirmed) return;
    try {
      const acquisition = replicaAcquisitionRef.current;
      if (!acquisition) throw new Error('The local replica is no longer attached');
      await acquisition.discardLocalCopy();
      store.set(closeActiveTabRequestAtom, (value) => value + 1);
    } catch (error) {
      errorNotificationService.showError(
        'Could not discard local copy',
        error instanceof Error ? error.message : String(error),
      );
    }
  }, []);

  // Publish a per-tab history controller so the CollabHistoryDialog can
  // list / load / create revisions against the live document key without
  // re-resolving config or threading callbacks through Jotai.
  useEffect(() => {
    if (documentType !== 'markdown') return;
    const syncProvider = syncProviderRef.current;
    if (!syncProvider) return;
    if (!lexicalEditor) return;

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const controller: CollabHistoryController = {
      client: createHistoryClient(),
      editorType: 'markdown',
      contentFormat: 'markdown',
      previewKind: 'text',
      exportSnapshot: () => {
        const getContent = getContentRef.current;
        const markdown = getContent ? getContent() : '';
        return encoder.encode(markdown);
      },
      applySnapshot: (plaintext: Uint8Array) => {
        const editor = lexicalEditorRef.current;
        if (!editor) return;
        const markdown = decoder.decode(plaintext);
        editor.update(() => {
          // Clearing a selected node without moving selection first makes
          // Lexical throw "selection has been lost ..." (NIM-2005).
          $setSelection(null);
          const root = $getRoot();
          root.clear();
          $convertFromEnhancedMarkdownString(markdown, getEditorTransformers());
        });
      },
      getBasisSequence: () => syncProvider.getLastSeq(),
      getStatus: () => syncProvider.getStatus(),
      waitForPendingWrites: (timeoutMs?: number) => syncProvider.waitForPendingWrites(timeoutMs),
    };
    historyControllerRef.current = controller;

    const unregister = registerCollabHistoryController(
      filePath,
      controller,
      () => bumpHistoryControllers()
    );
    void ensureBootstrapRevision();

    return () => {
      if (historyControllerRef.current === controller) {
        historyControllerRef.current = null;
      }
      unregister();
    };
  }, [bumpHistoryControllers, createHistoryClient, documentType, ensureBootstrapRevision, filePath, lexicalEditor]);

  return (
    <div ref={rootRef} data-file-path={filePath} className="collaborative-tab-editor" style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <UnifiedEditorHeaderBar
        filePath={filePath}
        fileName={fileName}
        workspaceId={activeConfig.scope.scopeKey}
        isMarkdown={documentType === 'markdown'}
        lexicalEditor={documentType === 'markdown' ? (lexicalEditor ?? undefined) : undefined}
        breadcrumbContent={(
          <CollabDocumentHeaderMeta filePath={filePath} displayPath={sharedDisplayPath} scope={activeConfig.scope} documentId={activeConfig.documentId} />
        )}
        showShareLinkButton={false}
        showSharedDocButton={false}
        showHistoryAction={true}
        showPageInfoAction={documentType === 'markdown'}
        showCommonFileActions={false}
        showDocumentTypeAction={false}
        sharedDocumentLinkTarget={{
          documentId: activeConfig.documentId,
          orgId: activeConfig.orgId,
          teamProjectId: activeConfig.scope.indexConfig.teamProjectId,
        }}
        extraActionItems={collabActionItems}
        documentSessionActions={documentSessionActions}
      />

      <CollabRecoveryBanner
        filePath={filePath}
        onCopyCurrentDocument={handleCopyCurrentDocument}
        onDiscardLocalCopy={handleDiscardLocalCopy}
      />

      <CollabRenderFailureBanner filePath={filePath} />

      {/* Editor area */}
      <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column', position: 'relative' }}>
        {/* NIM-949: gate editing until the room hydrates, so a server-only doc
            never presents a blank editable surface during a connection/auth blip. */}
        {(providerEpoch > 0 || hydrationFailure) && !hasHydrated && (
          <CollabHydrationOverlay filePath={filePath} failure={hydrationFailure} onRetry={retryHydration} />
        )}
        {providerEpoch === 0 ? (
          <div className="flex items-center justify-center h-full text-nim-muted">
            Connecting to document...
          </div>
        ) : documentType === 'markdown' ? (
          // Keyed by providerEpoch: a re-acquisition (HMR, key rotation) must
          // mount a FRESH CollaborationPlugin -- a surviving instance keeps
          // the destroyed provider via its one-time-init guard.
          <DocumentPathProvider key={providerEpoch} documentPath={filePath}>
            <FixedTabHeaderContainer
              filePath={filePath}
              fileName={fileName}
              editor={lexicalEditor ?? undefined}
            />
            <DecisionOutline editor={lexicalEditor} />
            {/* Agent edits land in shared documents as final text; this bar
                only shows for pending diffs older builds wrote into the room. */}
            <LexicalDiffHeaderAdapter
              editor={lexicalEditor ?? undefined}
              filePath={filePath}
              fileName={fileName}
            />
            <div className="flex min-h-0 flex-1">
              <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                <MarkdownEditor
                  host={editorHost}
                  config={markdownConfig}
                  onGetContent={handleGetContentReady}
                  onEditorReady={handleLexicalEditorReady}
                  collaborationConfig={collaborationMemoConfig}
                  commentsConfig={commentsMemoConfig}
                  decisionsConfig={decisionsMemoConfig}
                />
              </div>
              {/* A shared page has no frontmatter: Page info lists its sources. */}
              <PageInfoPanel editor={lexicalEditor ?? null} />
            </div>
          </DocumentPathProvider>
        ) : documentType === 'code' && syncProviderRef.current ? (
          <MonacoCollabBranch
            key={providerEpoch}
            bodyReadOnly={bodyCommentCapabilities.editBody === false}
            syncProvider={syncProviderRef.current}
            filePath={filePath}
            fileName={fileName}
            isActive={isActive}
            activeConfig={activeConfig}
            workspacePath={workspacePath}
            createHistoryClient={createHistoryClient}
            onHistoryControllerChange={(controller) => {
              historyControllerRef.current = controller;
              if (controller?.exportSnapshot) {
                void ensureBootstrapRevision();
              }
            }}
            onEditorReady={(editor) => {
              monacoEditorRef.current = editor;
            }}
            onDirtyChange={onDirtyChange}
          />
        ) : extensionRegistration && syncProviderRef.current ? (
          <ExtensionCollabBranch
            key={providerEpoch}
            bodyReadOnly={bodyCommentCapabilities.editBody === false}
            registration={extensionRegistration}
            syncProvider={syncProviderRef.current}
            filePath={filePath}
            fileName={fileName}
            isActive={isActive}
            activeConfig={activeConfig}
            workspacePath={workspacePath}
            createHistoryClient={createHistoryClient}
            onHistoryControllerChange={(controller) => {
              historyControllerRef.current = controller;
              if (controller?.exportSnapshot) {
                void ensureBootstrapRevision();
              }
            }}
            onDirtyChange={onDirtyChange}
          />
        ) : editorAvailability && editorAvailability.kind !== 'ready' ? (
          <MissingCollabEditorNotice
            availability={editorAvailability}
            documentType={documentType}
          />
        ) : (
          <div className="flex items-center justify-center h-full text-nim-muted">
            No editor available for document type: {documentType}
          </div>
        )}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Built-in Monaco branch (text/code)
// ---------------------------------------------------------------------------

interface MonacoCollabBranchProps {
  /**
   * The body is not writable for this user (a commenter or viewer, by the
   * room's verdict or the project role). Non-markdown pages give such a user a
   * read-only editor with no commenting in v1: any write outside `comments`
   * from a commenter ends the session.
   */
  bodyReadOnly: boolean;
  syncProvider: DocumentSyncProvider;
  filePath: string;
  fileName: string;
  isActive: boolean;
  activeConfig: CollabDocumentConfig;
  workspacePath?: string;
  createHistoryClient: () => CollabHistoryClient;
  onHistoryControllerChange: (controller: CollabHistoryController | null) => void;
  onEditorReady?: (editor: unknown) => void;
  onDirtyChange?: (isDirty: boolean) => void;
}

const MonacoCollabBranch: React.FC<MonacoCollabBranchProps> = ({
  bodyReadOnly,
  syncProvider,
  filePath,
  fileName,
  isActive,
  activeConfig,
  workspacePath,
  createHistoryClient,
  onHistoryControllerChange,
  onEditorReady,
  onDirtyChange,
}) => {
  const setHistoryDialogFile = useSetAtom(historyDialogFileAtom);
  const bumpHistoryControllers = useSetAtom(collabHistoryControllerBumpAtom);
  const unregisterControllerRef = useRef<(() => void) | null>(null);

  const syntheticName = useMemo(() => {
    const catalog = getCollaborativeDocumentTypeCatalog();
    const suffix = activeConfig.fileExtension
      ?? catalog.inferFileExtension('code', fileName)
      ?? catalog.inferFileExtension('code', activeConfig.title)
      ?? '.txt';
    return `document${suffix}`;
  }, [activeConfig.fileExtension, activeConfig.title, fileName]);

  const bridgeRef = useRef<ReturnType<typeof createExtensionAwarenessBridge> | null>(null);
  if (!bridgeRef.current) {
    bridgeRef.current = createExtensionAwarenessBridge({
      syncProvider,
      yDoc: syncProvider.getYDoc(),
      user: {
        id: activeConfig.teamMemberId,
        name: collabPresenceName(activeConfig),
        color: '#3A8FD6',
      },
    });
  }
  useEffect(() => {
    return () => {
      bridgeRef.current?.destroy();
      bridgeRef.current = null;
    };
  }, []);

  useEffect(() => {
    void syncProvider.connect().catch((error) => {
      console.error('[MonacoCollabBranch] Failed to connect DocumentSyncProvider:', {
        documentId: activeConfig.documentId,
        error,
      });
    });
  }, [syncProvider, activeConfig.documentId]);

  const collaboration = useMemo(
    () => createCollaborationContext({
      syncProvider,
      awareness: bridgeRef.current!.awareness,
      activeConfig,
    }),
    [activeConfig, syncProvider],
  );

  useEffect(() => {
    const adapter = createRevisionAdapterFromCollabContent({
      documentType: 'code',
      getYDoc: () => syncProvider.getYDoc(),
    });
    const controller: CollabHistoryController = {
      client: createHistoryClient(),
      editorType: 'code',
      contentFormat: adapter?.contentFormat ?? 'code',
      previewKind: adapter?.previewKind ?? 'metadata-only',
      exportSnapshot: adapter ? () => adapter.exportRevisionSnapshot() : undefined,
      applySnapshot: adapter ? (bytes) => adapter.restoreRevisionSnapshot(bytes) : undefined,
      getBasisSequence: () => syncProvider.getLastSeq(),
      getStatus: () => syncProvider.getStatus(),
      waitForPendingWrites: (timeoutMs?: number) => syncProvider.waitForPendingWrites(timeoutMs),
    };

    onHistoryControllerChange(controller);
    unregisterControllerRef.current = registerCollabHistoryController(
      filePath,
      controller,
      () => bumpHistoryControllers(),
    );

    return () => {
      onHistoryControllerChange(null);
      unregisterControllerRef.current?.();
      unregisterControllerRef.current = null;
    };
  }, [bumpHistoryControllers, createHistoryClient, filePath, onHistoryControllerChange, syncProvider]);

  // Live read-only flag: the host object is not rebuilt when it changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const readOnlySignal = useMemo(
    () => createReadOnlySignal(bodyReadOnly, () => syncProvider.getServerAccessVerdict()?.canWrite === false),
    [],
  );
  useEffect(() => { readOnlySignal.set(bodyReadOnly); }, [bodyReadOnly, readOnlySignal]);
  const themeChangeCallbackRef = useRef<((theme: string) => void) | null>(null);
  useEffect(() => {
    const unsubscribe = store.sub(themeIdAtom, () => {
      const next = store.get(themeIdAtom);
      themeChangeCallbackRef.current?.(next);
    });
    return unsubscribe;
  }, []);

  const hostWithCollaboration = useMemo(
    () => createCollabExtensionHost({
      filePath,
      fileName,
      isActive,
      workspaceId: activeConfig.scope.scopeKey,
      workspacePath,
      activeConfig,
      collaboration,
      onDirtyChange,
      onOpenHistory: () => setHistoryDialogFile(filePath),
      getTheme: () => store.get(themeIdAtom),
      readOnlySignal,
      subscribeToThemeChanges: (callback) => {
        themeChangeCallbackRef.current = callback;
        return () => {
          if (themeChangeCallbackRef.current === callback) {
            themeChangeCallbackRef.current = null;
          }
        };
      },
    }),
    [activeConfig, collaboration, fileName, filePath, isActive, workspacePath, onDirtyChange, setHistoryDialogFile],
  );

  return (
    <DocumentPathProvider documentPath={filePath}>
      <div className="monaco-collab-branch" style={{ flex: 1, overflow: 'hidden' }}>
        <MonacoEditor
          host={hostWithCollaboration}
          fileName={syntheticName}
          config={{ isActive }}
          collab={{ textField: 'content' }}
          onEditorReady={onEditorReady}
        />
      </div>
    </DocumentPathProvider>
  );
};

// ---------------------------------------------------------------------------
// Extension branch (Excalidraw, Mindmap, etc.)
// ---------------------------------------------------------------------------

interface ExtensionCollabBranchProps {
  /**
   * The body is not writable for this user (a commenter or viewer, by the
   * room's verdict or the project role). Non-markdown pages give such a user a
   * read-only editor with no commenting in v1: any write outside `comments`
   * from a commenter ends the session.
   */
  bodyReadOnly: boolean;
  registration: CustomEditorRegistration;
  syncProvider: DocumentSyncProvider;
  filePath: string;
  fileName: string;
  isActive: boolean;
  activeConfig: CollabDocumentConfig;
  /** Local project folder the tab is open in, for the extension host (#1299). */
  workspacePath?: string;
  createHistoryClient: () => CollabHistoryClient;
  onHistoryControllerChange: (controller: CollabHistoryController | null) => void;
  onDirtyChange?: (isDirty: boolean) => void;
}

type DocumentCommentAccessSource = {
  canAccess(input: {
    orgId?: string | null;
    projectId?: string | null;
    action: 'view' | 'comment' | 'edit' | 'admin';
  }): Promise<{ allowed: boolean }>;
};

function getDocumentCommentAccessSource():
  | DocumentCommentAccessSource
  | undefined {
  return (
    window.electronAPI as ElectronAPI & {
      org?: DocumentCommentAccessSource;
    }
  ).org;
}

const ExtensionCollabBranch: React.FC<ExtensionCollabBranchProps> = ({
  bodyReadOnly,
  registration,
  syncProvider,
  filePath,
  fileName,
  isActive,
  activeConfig,
  workspacePath,
  createHistoryClient,
  onHistoryControllerChange,
  onDirtyChange,
}) => {
  const setHistoryDialogFile = useSetAtom(historyDialogFileAtom);
  const bumpHistoryControllers = useSetAtom(collabHistoryControllerBumpAtom);
  const commentInstanceId = useId();
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const adapterRef = useRef<import('@nimbalyst/runtime').RevisionSnapshotAdapter | null>(null);
  const unregisterControllerRef = useRef<(() => void) | null>(null);

  const publishHistoryController = useCallback((adapter: import('@nimbalyst/runtime').RevisionSnapshotAdapter | null) => {
    unregisterControllerRef.current?.();
    unregisterControllerRef.current = null;

    // Fallback: if the extension didn't supply a per-tab snapshot adapter,
    // try to synthesise one from the registered CollabContentAdapter for
    // this documentType. This is the "fold" in
    // design/Collaboration/collab-content-adapter.md -- extensions that
    // register a content adapter get history support for free.
    const effectiveAdapter =
      adapter ??
      (activeConfig.documentType
        ? createRevisionAdapterFromCollabContent({
            documentType: activeConfig.documentType,
            getYDoc: () => syncProvider.getYDoc(),
          })
        : null);

    const controller: CollabHistoryController = {
      client: createHistoryClient(),
      editorType: activeConfig.documentType ?? 'custom',
      contentFormat: effectiveAdapter?.contentFormat ?? (activeConfig.documentType ?? 'metadata-only'),
      previewKind: effectiveAdapter?.previewKind ?? 'metadata-only',
      exportSnapshot: effectiveAdapter ? () => effectiveAdapter.exportRevisionSnapshot() : undefined,
      applySnapshot: effectiveAdapter ? (bytes) => effectiveAdapter.restoreRevisionSnapshot(bytes) : undefined,
      getBasisSequence: () => syncProvider.getLastSeq(),
      getStatus: () => syncProvider.getStatus(),
      waitForPendingWrites: (timeoutMs?: number) => syncProvider.waitForPendingWrites(timeoutMs),
    };

    onHistoryControllerChange(controller);
    unregisterControllerRef.current = registerCollabHistoryController(
      filePath,
      controller,
      () => bumpHistoryControllers()
    );
  }, [activeConfig.documentType, bumpHistoryControllers, createHistoryClient, filePath, onHistoryControllerChange, syncProvider]);
  // Build the y-protocols Awareness + DocumentSync bridge.
  // Created once per provider instance; recreated when activeConfig changes
  // (which already recreates the syncProvider above).
  const bridgeRef = useRef<ReturnType<typeof createExtensionAwarenessBridge> | null>(null);
  if (!bridgeRef.current) {
    bridgeRef.current = createExtensionAwarenessBridge({
      syncProvider,
      yDoc: syncProvider.getYDoc(),
      user: {
        id: activeConfig.teamMemberId,
        name: collabPresenceName(activeConfig),
        color: '#3A8FD6',
      },
    });
  }
  useEffect(() => {
    return () => {
      bridgeRef.current?.destroy();
      bridgeRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Markdown collaboration is connected by Lexical's CollaborationPlugin via
  // CollabLexicalProvider.connect(). Custom editors bypass that plugin, so the
  // host must explicitly connect the shared DocumentSyncProvider here.
  useEffect(() => {
    void syncProvider.connect().catch((error) => {
      console.error('[ExtensionCollabBranch] Failed to connect DocumentSyncProvider:', {
        documentId: activeConfig.documentId,
        error,
      });
    });
  }, [syncProvider, activeConfig.documentId]);

  useEffect(() => {
    if (!adapterRef.current) {
      publishHistoryController(null);
    }
  }, [publishHistoryController]);

  const commentsHostConfig = useMemo<
    CollaborationCommentsHostConfig | undefined
  >(() => {
    if (typeof getDocumentCommentAccessSource()?.canAccess !== 'function') {
      return undefined;
    }
    const documentUri = buildCollabUri(
      activeConfig.orgId,
      activeConfig.documentId,
    );
    const currentUser = {
      id: activeConfig.teamMemberId,
      name:
        activeConfig.userName ||
        activeConfig.userEmail ||
        activeConfig.teamMemberId,
    };
    return {
      currentUser,
      documentId: activeConfig.documentId,
      documentTitle: activeConfig.title,
      documentUri,
      instanceId: commentInstanceId,
      isActive: () => isActiveRef.current,
      isVisible: () => isActiveRef.current,
      isHydrated: () => syncProvider.isSynced(),
      getMembers: () => {
        const teamProvider = getTeamSyncProvider(activeConfig.scope);
        return (teamProvider?.getTeamState()?.members ?? [])
          .filter((member) => member.userId !== currentUser.id)
          .map((member) => ({
            userId: member.userId,
            name: teamMemberDisplayName(member),
            email: member.email,
            personalOrgId: member.personalOrgId,
          }));
      },
      resolveCapabilities: async () => {
        const canAccess = getDocumentCommentAccessSource()?.canAccess;
        const document = getSharedDocumentsForScopeKey(
          activeConfig.scope.scopeKey,
        ).find(
          (candidate) => candidate.documentId === activeConfig.documentId,
        );
        if (typeof canAccess !== 'function' || !document) {
          return { read: false, comment: false };
        }
        const accessInput = {
          orgId: activeConfig.orgId,
          projectId: document.teamProjectId,
        };
        const [base, projected] = await Promise.all([
          resolveDocumentCommentCapabilities(canAccess, accessInput),
          resolveTeamBodyCommentCapabilities(canAccess, accessInput),
        ]);
        // Body rights come from the room's verdict when it has one (the
        // server is the authority), else from the project role.
        const body = bodyCommentCapabilitiesWithVerdict(
          projected,
          syncProvider.getServerAccessVerdict(),
        );
        return extensionCommentCapabilities(base, body);
      },
      onMention: (recipientUserIds, payload) => {
        notifyDocumentCommentRecipients({
          workspacePath: activeConfig.scope.scopeKey,
          documentId: activeConfig.documentId,
          reason: 'mention',
          recipientUserIds,
          payload,
        });
      },
      onReply: (recipientUserIds, payload) => {
        notifyDocumentCommentRecipients({
          workspacePath: activeConfig.scope.scopeKey,
          documentId: activeConfig.documentId,
          reason: 'reply',
          recipientUserIds,
          payload,
        });
      },
      // This branch always mounts the host-owned comments pane below, so
      // `openPanel` is honest here. A host that cannot show one leaves this
      // undefined and the SDK method stays absent rather than a silent no-op.
      onOpenPanel: createCommentPanelOpener(documentUri),
    };
  }, [activeConfig, commentInstanceId, syncProvider]);

  const collaboration = useMemo(
    () =>
      createCollaborationContext({
        syncProvider,
        awareness: bridgeRef.current!.awareness,
        activeConfig,
        comments: commentsHostConfig,
        onRevisionAdapterChange: (adapter) => {
          adapterRef.current = adapter;
          publishHistoryController(adapter);
        },
      }),
    [activeConfig, commentsHostConfig, publishHistoryController, syncProvider]
  );

  useEffect(
    () => () => disposeCollaborationContext(collaboration),
    [collaboration],
  );

  // Tear down the controller when the branch unmounts.
  useEffect(() => {
    return () => {
      onHistoryControllerChange(null);
      unregisterControllerRef.current?.();
      unregisterControllerRef.current = null;
    };
  }, [onHistoryControllerChange]);

  // Theme bridge for the extension host. The host reads the current
  // theme via `getTheme()` (always fresh, no host recreate) and
  // subscribes to theme changes through `subscribeToThemeChanges`.
  // Mirrors how TabEditor wires non-collab custom editors.
  // Live read-only flag: the host object is not rebuilt when it changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const readOnlySignal = useMemo(
    () => createReadOnlySignal(bodyReadOnly, () => syncProvider.getServerAccessVerdict()?.canWrite === false),
    [],
  );
  useEffect(() => { readOnlySignal.set(bodyReadOnly); }, [bodyReadOnly, readOnlySignal]);
  const themeChangeCallbackRef = useRef<((theme: string) => void) | null>(null);
  useEffect(() => {
    const unsubscribe = store.sub(themeIdAtom, () => {
      const next = store.get(themeIdAtom);
      themeChangeCallbackRef.current?.(next);
    });
    return unsubscribe;
  }, []);

  const host = useMemo(
    () =>
      createCollabExtensionHost({
        filePath,
        fileName,
        isActive,
        workspaceId: activeConfig.scope.scopeKey,
        workspacePath,
        activeConfig,
        collaboration,
        onDirtyChange,
        onOpenHistory: () => setHistoryDialogFile(filePath),
        getTheme: () => store.get(themeIdAtom),
        readOnlySignal,
        subscribeToThemeChanges: (callback) => {
          themeChangeCallbackRef.current = callback;
          return () => {
            if (themeChangeCallbackRef.current === callback) {
              themeChangeCallbackRef.current = null;
            }
          };
        },
      }),
    [filePath, fileName, isActive, workspacePath, activeConfig, collaboration, onDirtyChange, setHistoryDialogFile]
  );

  // The comments pane is the platform's, not the extension's: it mounts beside
  // whatever the extension renders whenever this host can honestly provide
  // comment authority for the document. The extension contributes only its
  // anchor adapter and its own markers.
  const hostedComments = useMemo(
    () => getHostedCollaborationComments(collaboration) ?? null,
    [collaboration],
  );
  // The body's writability feeds the extension's comment capabilities
  // (`editBody`, and `comment: false` on these pages when it is locked).
  useEffect(() => {
    void hostedComments?.refreshCapabilities();
  }, [bodyReadOnly, hostedComments]);
  const commentPanel = useCollabCommentsPanel({
    documentUri: commentsHostConfig?.documentUri ?? '',
    panelSource: hostedComments?.panelSource ?? null,
  });

  const ExtensionEditor = registration.component;
  return (
    <DocumentPathProvider documentPath={filePath}>
      <div
        className="extension-collab-branch"
        style={{ flex: 1, minWidth: 0, display: 'flex', overflow: 'hidden' }}
      >
        <div
          className="extension-collab-branch-editor"
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <ExtensionEditor host={host} />
        </div>
        {hostedComments && (
          <CollabCommentsPanelDock
            hosted={hostedComments}
            panel={commentPanel}
          />
        )}
      </div>
    </DocumentPathProvider>
  );
};
