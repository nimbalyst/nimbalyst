import { track } from '../../analytics/track';
import { useSessionSelectionFallback } from '../../hooks/useSessionSelectionFallback';
import { createCommittedRankBuilder, createSessionOrder, getLiveSessionOrderTimestamp } from './sessionHistoryOrder';
import {selectedMachineAtom} from '../../store/atoms/remoteMachines';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { activeFileRepoPathAtom } from '../../store/atoms/workspaceRepos';
import {
  setTitleBarCreateMenuAtom,
  type TitleBarCreateMenuItem,
} from '../../store/atoms/titleBarCreate';
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso';
import { CollapsibleGroup } from './CollapsibleGroup';
import { HostSessionGroups } from './HostSessionGroups';
import { WorktreeBaseBranchPicker } from './WorktreeBaseBranchPicker';
import { SessionListItem } from './SessionListItem';
import { SessionTreeRow, readTreeExpanded, sessionTreeSearchExpandAtom, useVisibleSessionTreeRows, type VisibleSessionTreeRow } from './SessionTree.tsx';
import { bulkTreeExpand, searchExpandEntries, searchExpandKey, titleSearchMatcher, titleSearchReveal, visibleSessionTreeIds, sessionTreeRootId, rendersAsSessionTree, treeParentIds } from './sessionTreeModel';
import { resolveSessionArchiveSelection, sessionArchiveSubtreeIds } from './sessionArchiveSelection';
import { WorkstreamGroup } from './WorkstreamGroup';
import { BlitzGroup } from './BlitzGroup';
import { SuperLoopGroup } from './SuperLoopGroup';
import { NewSuperLoopDialog } from './NewSuperLoopDialog';
import { ArchiveProgress } from './ArchiveProgress';
import { IndexBuildDialog } from './IndexBuildDialog';
import { ArchiveWorktreeDialog } from '../AgentMode/ArchiveWorktreeDialog';
import { useArchiveWorktreeDialog } from '../../hooks/useArchiveWorktreeDialog';
import { requestConfirmation } from '../../dialogs/requestConfirmation';
import { getTimeGroupKey, TimeGroupKey } from '../../utils/dateFormatting';
import { getFileName } from '../../utils/pathUtils';
import { saveSessionArchived } from '../../utils/saveSessionArchived';
import { withSlowCheckNotice } from '../../utils/withSlowCheckNotice';
import { KeyboardShortcuts, getShortcutDisplay } from '../../../shared/KeyboardShortcuts';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import {
  sessionListRootAtom,
  sessionListLoadingAtom,
  showArchivedSessionsAtom,
  refreshSessionListAtom,
  updateSessionStoreAtom,
  removeSessionFullAtom,
  sessionRegistryAtom,
  viewModeAtom,
  setViewModeAtom,
  worktreeActiveSessionAtom,
  addSessionFullAtom,
  type SessionMeta,
} from '../../store';
import { alphaFeatureEnabledAtom, worktreesFeatureAvailableAtom } from '../../store/atoms/appSettings';
import { activeWorkspacePathAtom } from '../../store/atoms/openProjects';
import { useGitRepoProbe } from '../../hooks/useGitRepoProbe';
import { setTreeExpandedForAtom } from '../../store/atoms/workstreamState';
import { refreshSessionCountsAtom, activeSessionIdAtom as globalActiveSessionIdAtom, sessionPinnedUpdateAtom, createWorkstreamAtom, sessionListUnreadIdsAtom } from '../../store/atoms/sessions';
import { collapsedGroupsAtom, compactRowsAtom, setCompactRowsAtom, showContextUsageAtom, setShowContextUsageAtom, sortOrderAtom, setCollapsedGroupsAtom, setSortOrderAtom, manualSessionOrderAtom, updateManualSessionOrderAtom, type SessionListSortOrder } from '../../store/atoms/agentMode';
import { compareManualOrder, manualOrderRanks, seedManualOrder } from './sessionHistoryOrder';
import {
  recentlyRenamedSessionAtom,
  selectSessionActionAtom,
  selectChildSessionActionAtom,
  deleteSessionActionAtom,
  archiveSessionActionAtom,
  deselectArchivedSessionActionAtom,
  renameSessionActionAtom,
  branchSessionActionAtom,
  createNewSessionActionAtom,
  createNewWorktreeSessionActionAtom,
  addSessionToWorktreeActionAtom,
  openNewBlitzDialogActionAtom,
  requestSessionQuickOpenActionAtom,
} from '../../store/actions/sessionHistoryActions';
import { worktreeDisplayNameUpdateAtom, worktreePinnedUpdateAtom } from '../../store/atoms/worktrees';
import { blitzCreatedAtom, blitzDisplayNameUpdateAtom } from '../../store/atoms/blitz';
import { superLoopListAtom, upsertSuperLoopAtom, removeSuperLoopAtom } from '../../store/atoms/superLoop';
import { useSuperLoopDialog } from '../../hooks/useSuperLoop';
import { workspaceSessionTurnActivityAtom } from '../../store/atoms/sessionActivity';
import { SESSION_PHASE_COLUMNS, sessionKanbanTagsAtom, type SessionPhase } from '../../store/atoms/sessionKanban';
import {
  isWorkstreamParentSession,
  matchesSessionListPhases,
  matchesSessionListTag,
  SESSION_LIST_VIRTUAL_TAGS,
  sessionListHiddenPhasesAtom,
  sessionListTagFilterAtom,
  sessionListUnreadOnlyAtom,
  unreadRootIds,
  VIRTUAL_TAG_WORKSTREAMS,
  VIRTUAL_TAG_WORKTREE,
} from '../../store/atoms/sessionListFilter';
import { SessionListUnreadFilterButton } from './SessionListUnreadFilterButton';
import type { SuperLoop } from '../../../shared/types/superLoop';
import { store } from '@nimbalyst/runtime/store';
import { createMetaAgentSession } from '../../utils/metaAgentUtils';
import { HelpTooltip } from '../../help';
import { AlphaBadge } from '../common/AlphaBadge';
import { defaultAgentModelAtom } from '../../store/atoms/appSettings';
import { runWorkspaceGuardedRequest, useResetOnWorkspaceChange } from './useResetOnWorkspaceChange';
import { projectAppearanceAtom } from '../../store/atoms/projectAppearance';
import { WorkspaceSummaryHeader, generateWorkspaceAccentColor } from '../WorkspaceSummaryHeader';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { FloatingPortal, useFloatingMenu } from '../../hooks/useFloatingMenu';
import {
  patchWorkstreamChildPin,
  reconcileSessionPinToggle,
  workstreamChildrenNeedRefresh,
  countRegistryDescendants,
} from './workstreamChildPinReconciliation';
import './SessionHistory.css';

// SessionItem is the shared SessionMeta type from the store atoms.
type SessionItem = SessionMeta;

interface WorktreeData {
  id: string;
  name: string;
  displayName?: string;
  path: string;
  branch: string;
  base_branch?: string;
  createdAt?: number;
  isPinned?: boolean; // Whether this worktree is pinned to the top
  isArchived?: boolean; // Whether this worktree is archived
}

interface BlitzData {
  id: string;
  prompt: string;
  displayName?: string;
  isPinned?: boolean;
  isArchived?: boolean;
  createdAt?: number;
}

interface WorktreeWithStatus extends WorktreeData {
  gitStatus?: {
    ahead?: number;
    behind?: number;
    uncommitted?: boolean;
  };
}

type SessionListGroupKey = TimeGroupKey | 'Pinned' | 'Meta Agent' | typeof MANUAL_GROUP_KEY;

type UnifiedListItem =
  | { type: 'session'; session: SessionItem; timestamp: number; rank: number; isWorktreeSession?: boolean }
  | { type: 'workstream'; session: SessionItem; sessions: SessionItem[]; timestamp: number; rank: number }
  | { type: 'worktree'; worktreeId: string; sessions: SessionItem[]; timestamp: number; rank: number }
  | { type: 'blitz'; blitzId: string; worktrees: { worktreeId: string; sessions: SessionItem[] }[]; timestamp: number; rank: number }
  | { type: 'superLoop'; loop: SuperLoop; timestamp: number; rank: number }
;

/** Stable identity for virtual list keys; index keys remount rows whenever the list re-sorts. */
function unifiedItemId(item: UnifiedListItem): string {
  switch (item.type) {
    case 'session':
    case 'workstream':
      return item.session.id;
    case 'worktree':
      return item.worktreeId;
    case 'blitz':
      return item.blitzId;
    case 'superLoop':
      return item.loop.id;
  }
}

// Search filter options for content search
type SearchTimeRange = '7d' | '30d' | '90d' | 'all';
type SearchDirection = 'all' | 'input' | 'output';

interface SearchFilters {
  timeRange: SearchTimeRange;
  direction: SearchDirection;
}

const ORDER_THROTTLE_MS = 3000;

const SORT_LABELS: Record<SessionListSortOrder, string> = {
  updated: 'Last Updated',
  created: 'Created',
  manual: 'Manual',
};

/** The single group that replaces the date groups while sorted by Manual (#2028). */
const MANUAL_GROUP_KEY = 'Sessions';

const NO_UNREAD_IDS: string[] = [];
const NO_UNREAD_IDS_ATOM = atom(NO_UNREAD_IDS);

const DEFAULT_SEARCH_FILTERS: SearchFilters = {
  timeRange: '30d',  // Default to last 30 days for performance
  direction: 'all',
};

const TIME_RANGE_LABELS: Record<SearchTimeRange, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  'all': 'All time',
};

const DIRECTION_LABELS: Record<SearchDirection, string> = {
  'all': 'All messages',
  'input': 'User prompts only',
  'output': 'Assistant only',
};


function mapsHaveSameKeys(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const key of a.keys()) {
    if (!b.has(key)) return false;
  }
  return true;
}

function mapsHaveEqualEntries(a: Map<string, number>, b: Map<string, number>): boolean {
  if (!mapsHaveSameKeys(a, b)) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function compareNumbersDesc(a: number, b: number): number {
  return b - a;
}

function compareUnifiedItems(a: UnifiedListItem, b: UnifiedListItem) {
  const timestampDiff = compareNumbersDesc(a.timestamp, b.timestamp);
  if (timestampDiff !== 0) return timestampDiff;
  const rankDiff = a.rank - b.rank;
  if (rankDiff !== 0) return rankDiff;
  return a.type.localeCompare(b.type);
}


/**
 * SessionHistory takes no props. All inputs come from Jotai atoms:
 *   - `activeWorkspacePathAtom` for the current workspace
 *   - `globalActiveSessionIdAtom` for the selected session
 *   - `collapsedGroupsAtom` / `sortOrderAtom` for user preferences
 *   - `useGitRepoProbe(workspacePath)` for the New Worktree button
 *   - `recentlyRenamedSessionAtom` for the rename-cache patch signal
 *   - The action atoms in `sessionHistoryActions.ts` for every handler
 *
 * `mode` defaults to `'agent'`. The previous chat-mode discriminator is no
 * longer wired through this component (the chat surface lives elsewhere
 * now); we keep the constant for code paths that still branch on it.
 */
const SessionHistoryComponent: React.FC = () => {
  const workspacePath = useAtomValue(activeWorkspacePathAtom) ?? '';
  const activeSessionId = useAtomValue(globalActiveSessionIdAtom);
  const collapsedGroups = useAtomValue(collapsedGroupsAtom);
  const controlledSortOrder = useAtomValue(sortOrderAtom);
  const compactRows = useAtomValue(compactRowsAtom);
  const setCompactRows = useSetAtom(setCompactRowsAtom);
  const showContextUsage = useAtomValue(showContextUsageAtom);
  const setShowContextUsage = useSetAtom(setShowContextUsageAtom);
  const setCollapsedGroupsAction = useSetAtom(setCollapsedGroupsAtom);
  const setSortOrderAction = useSetAtom(setSortOrderAtom);
  const onCollapsedGroupsChange = setCollapsedGroupsAction;
  const onSortOrderChange = setSortOrderAction;
  // `undefined` until the probe resolves. Gate on an explicit `false` so a
  // not-yet-answered probe never reads as "not a git repository".
  const isGitRepo = useGitRepoProbe(workspacePath);
  const isNotGitRepo = isGitRepo === false;
  const isWorktreesFeatureAvailable = useAtomValue(worktreesFeatureAvailableAtom);
  // The repo a new worktree branches from -- the same one `createWorktreeSession`
  // sends as `sourceFolderPath`, so the offered bases exist in that repo.
  const activeFileRepoPath = useAtomValue(activeFileRepoPathAtom);
  const worktreeSourceRepoPath = activeFileRepoPath ?? workspacePath;
  const isBlitzAlphaAvailable = useAtomValue(alphaFeatureEnabledAtom('blitz'));

  const renamedSession = useAtomValue(recentlyRenamedSessionAtom);
  // Workstream rename / update signals are not currently broadcast through
  // atoms; the relevant effects below treat null as "no patch needed".
  // `as ... | null` cast keeps the union type so TypeScript doesn't narrow
  // away the property accesses inside the (always-skipped) effect bodies.
  const renamedWorktree = null as { worktreeId: string; displayName: string } | null;
  const updatedSession = null as { id: string; timestamp: number } | null;
  const refreshTrigger = undefined as number | undefined;
  const loadedSessionIds: string[] = [];
  const mode: 'chat' | 'agent' = 'agent';

  // Action-atom setters. `useSetAtom` returns identity-stable setters so
  // these can be passed to children or used in effect deps without
  // creating churn.
  const dispatchSelectSession = useSetAtom(selectSessionActionAtom);
  const dispatchSelectChildSession = useSetAtom(selectChildSessionActionAtom);
  const dispatchDeleteSession = useSetAtom(deleteSessionActionAtom);
  const dispatchArchiveSession = useSetAtom(archiveSessionActionAtom);
  const dispatchDeselectArchivedSession = useSetAtom(deselectArchivedSessionActionAtom);
  const dispatchRenameSession = useSetAtom(renameSessionActionAtom);
  const dispatchBranchSession = useSetAtom(branchSessionActionAtom);
  const dispatchCreateNewSession = useSetAtom(createNewSessionActionAtom);
  const dispatchCreateNewWorktreeSession = useSetAtom(createNewWorktreeSessionActionAtom);
  const dispatchAddSessionToWorktree = useSetAtom(addSessionToWorktreeActionAtom);
  const dispatchOpenNewBlitzDialog = useSetAtom(openNewBlitzDialogActionAtom);
  const dispatchRequestQuickOpen = useSetAtom(requestSessionQuickOpenActionAtom);

  // Adapter callbacks for the existing rendering code that still expects
  // single-arg / multi-arg shapes from the old prop interface.
  //
  // The explicit `: Type | undefined` annotations preserve the optional
  // shape the JSX below was written against (`{onSessionDelete && ...}`,
  // `onSessionRename ? () => ... : undefined`, etc.). Without them
  // TypeScript would narrow these to "always defined" and flag every
  // existing guard as a tautology (TS2774).
  const onSessionSelect: ((sessionId: string) => void) | undefined = useCallback((sessionId: string) => {
    void dispatchSelectSession(sessionId);
  }, [dispatchSelectSession]);
  const onChildSessionSelect: ((childSessionId: string, parentId: string, parentType: 'workstream' | 'worktree') => void) | undefined = useCallback(
    (childSessionId: string, parentId: string, parentType: 'workstream' | 'worktree') => {
      void dispatchSelectChildSession({ childSessionId, parentId, parentType });
    },
    [dispatchSelectChildSession],
  );
  const onSessionDelete: ((sessionId: string) => void) | undefined = useCallback((sessionId: string) => {
    void dispatchDeleteSession(sessionId);
  }, [dispatchDeleteSession]);
  // This runs after an archive is already saved, so it must not send a second archive request.
  const onSessionArchive: ((sessionId: string) => void) | undefined = useCallback((sessionId: string) => {
    dispatchDeselectArchivedSession(sessionId);
  }, [dispatchDeselectArchivedSession]);
  const onSessionRename: ((sessionId: string, newName: string) => void) | undefined = useCallback((sessionId: string, newName: string) => {
    void dispatchRenameSession({ sessionId, newName });
  }, [dispatchRenameSession]);
  const onSessionBranch: ((sessionId: string) => void) | undefined = useCallback((sessionId: string) => {
    void dispatchBranchSession(sessionId);
  }, [dispatchBranchSession]);
  const onNewSession: (() => void) | undefined = useCallback(() => {
    void dispatchCreateNewSession({ launchSource: 'session_history', intoSelectedWorkstream: true });
  }, [dispatchCreateNewSession]);
  const dispatchCreateWorkstream = useSetAtom(createWorkstreamAtom);
  const onNewWorkstream = useCallback(() => {
    if (!workspacePath) return;
    void dispatchCreateWorkstream({ workspacePath, select: true, rename: true });
  }, [dispatchCreateWorkstream, workspacePath]);
  const onNewWorktreeSession: ((options?: { baseBranch?: string; name?: string }) => void | Promise<void>) | undefined = isWorktreesFeatureAvailable
    ? async (options?: { baseBranch?: string; name?: string }) => {
        await dispatchCreateNewWorktreeSession(options);
      }
    : undefined;
  const onAddSessionToWorktree: ((worktreeId: string) => void) | undefined = isWorktreesFeatureAvailable
    ? (worktreeId: string) => { void dispatchAddSessionToWorktree(worktreeId); }
    : undefined;
  const onNewBlitz: (() => void) | undefined = isBlitzAlphaAvailable
    ? () => { void dispatchOpenNewBlitzDialog(); }
    : undefined;
  const onOpenQuickSearch: (() => void) | undefined = useCallback(() => {
    dispatchRequestQuickOpen();
  }, [dispatchRequestQuickOpen]);

  // The following ex-props are no longer wired (the chat-mode surface and
  // terminal/import buttons live elsewhere). Local placeholders keep the
  // rendered code below typecheckable without re-introducing prop drilling.
  // `as ... | undefined` casts preserve the union so the existing
  // `onCallback && onCallback()` guards in the JSX still type-check.
  const onNewTerminal = undefined as (() => void) | undefined;
  const onAddTerminalToWorktree = undefined as ((worktreeId: string) => void) | undefined;
  const onWorktreeFilesMode = undefined as ((worktreeId: string) => void) | undefined;
  const onWorktreeChangesMode = undefined as ((worktreeId: string) => void) | undefined;
  const onImportSessions = undefined as (() => void) | undefined;

  // === Atom subscriptions for session list ===
  // Use sessionListRootAtom to only show root sessions (not children of workstreams)
  const selectedRemoteHost = useAtomValue(selectedMachineAtom(workspacePath));
  const allSessionsFromAtom = useAtomValue(sessionListRootAtom);
  const atomLoading = useAtomValue(sessionListLoadingAtom);
  const showArchivedAtom = useAtomValue(showArchivedSessionsAtom);
  const setShowArchivedAtom = useSetAtom(showArchivedSessionsAtom);
  const refreshSessions = useSetAtom(refreshSessionListAtom);
  const updateSessionStore = useSetAtom(updateSessionStoreAtom);
  const removeSessionFromAtom = useSetAtom(removeSessionFullAtom);

  const isSuperLoopsAlphaEnabled = useAtomValue(alphaFeatureEnabledAtom('super-loops'));
  // Super Loops is gated by its alpha feature alone (like Meta Agent), not by
  // developer mode. The worktree it creates still requires a git repo, which is
  // enforced on the New Super Loop button (disabled when isNotGitRepo).
  const isSuperLoopsAvailable = isSuperLoopsAlphaEnabled;
  const isMetaAgentEnabled = useAtomValue(alphaFeatureEnabledAtom('meta-agent'));

  // === Super Loop state ===
  const localSuperLoops = useAtomValue(superLoopListAtom);
  const superLoops = useMemo(() => selectedRemoteHost ? [] : localSuperLoops, [selectedRemoteHost, localSuperLoops]);
  const upsertSuperLoop = useSetAtom(upsertSuperLoopAtom);
  const removeSuperLoop = useSetAtom(removeSuperLoopAtom);
  const { openDialog: openSuperLoopDialog } = useSuperLoopDialog();

  // === Meta-agent session creation ===
  const defaultAgentModel = useAtomValue(defaultAgentModelAtom);
  const addSession = useSetAtom(addSessionFullAtom);

  const handleNewMetaAgent = async () => {
    try {
      const result = await createMetaAgentSession(workspacePath, defaultAgentModel);
      if (result) {
        const now = Date.now();
        addSession({
          id: result.id,
          title: 'Meta Agent',
          createdAt: now,
          updatedAt: now,
          provider: result.provider,
          model: defaultAgentModel,
          sessionType: 'session',
          agentRole: 'meta-agent',
          messageCount: 0,
          workspaceId: workspacePath,
          isArchived: false,
          isPinned: false,
          parentSessionId: null,
          worktreeId: null,
          childCount: 0,
          uncommittedCount: 0,
        });
        onSessionSelect(result.id);
      }
    } catch (error) {
      console.error('[SessionHistory] Failed to create meta-agent session:', error);
    }
  };

  // Get the session registry to look up parent session IDs
  const sessionRegistry = useAtomValue(sessionRegistryAtom);
  const workspaceTurnActivity = useAtomValue(workspaceSessionTurnActivityAtom(workspacePath));

  // Get the parent session ID of the active session (if it's a child)
  const activeSessionParentId = activeSessionId
    ? sessionRegistry.get(activeSessionId)?.parentSessionId ?? null
    : null;

  // Use atom sessions directly - no conversion needed
  const allSessions = allSessionsFromAtom;

  // Count of sessions matching the iOS project list definition: same workspace,
  // not archived, not workstream/blitz containers. iOS counts all sessions (incl.
  // children), so we count from the registry rather than from sessionListRootAtom
  // which only contains roots + blitz children. We reuse the existing
  // `sessionRegistry` subscription above instead of subscribing twice — a
  // second `useAtomValue(sessionRegistryAtom)` here used to be one of the
  // identity-churn surfaces flagged in the render trace.
  const iosMatchCount = useMemo(() => {
    let count = 0;
    for (const s of sessionRegistry.values()) {
      if (s.workspaceId !== workspacePath || (s.remoteHostDeviceId ?? '') !== selectedRemoteHost) continue;
      if (s.isArchived) continue;
      if (s.sessionType === 'workstream' || s.sessionType === 'blitz') continue;
      count++;
    }
    return count;
  }, [sessionRegistry, workspacePath, selectedRemoteHost]);

  const [sessions, setSessions] = useState<SessionItem[]>([]); // Filtered sessions to display
  const loading = atomLoading && allSessions.length === 0; // Only show loading on initial load
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  // Use controlled sort order from props if provided, otherwise use internal state
  const [internalSortOrder, setInternalSortOrder] = useState<SessionListSortOrder>('updated');
  const sortBy = controlledSortOrder ?? internalSortOrder;
  const setSortBy = onSortOrderChange ?? setInternalSortOrder;
  // Manual (#2028) orders rows by hand; anything that still needs a time (new
  // rows above the saved order, child components) uses creation time, so
  // activity never moves a row.
  const timeSortBy: 'updated' | 'created' = sortBy === 'manual' ? 'created' : sortBy;
  const manualOrder = useAtomValue(manualSessionOrderAtom);
  const updateManualOrder = useSetAtom(updateManualSessionOrderAtom);
  const [sortDropdownOpen, setSortDropdownOpen] = useState(false);
  const newDropdownMenu = useFloatingMenu({ placement: 'bottom-end', offsetPx: 4 });
  const [worktreeBaseBranchPickerOpen, setWorktreeBaseBranchPickerOpen] = useState(false);
  const [contentSearchTriggered, setContentSearchTriggered] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  // Use atom for showArchived state
  const showArchived = showArchivedAtom;
  const setShowArchived = setShowArchivedAtom;
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());
  // One array per selection change, so memoized rows only repaint when it changes.
  const selectedSessionIdList = useMemo(() => [...selectedSessionIds], [selectedSessionIds]);
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(new Set()); // Format: "blitz:id", "worktree:id", "workstream:id", "superloop:id"
  const lastSelectedIdRef = useRef<string | null>(null); // For shift+click range selection
  // Tracks the last searchQuery|tagFilter|mode combination the title-filter effect ran for, so
  // it can tell a real user-driven filter change apart from an unrelated `allSessions` reference
  // change (see the effect below and bug_session_search_contents_reset_to_zero.md).
  const prevSessionFilterKeyRef = useRef<string>('');
  const [worktreeCache, setWorktreeCache] = useState<Map<string, WorktreeWithStatus>>(new Map()); // Cache worktree data
  const [workstreamChildrenCache, setWorkstreamChildrenCache] = useState<Map<string, SessionItem[]>>(new Map()); // Cache workstream children
  const [blitzCache, setBlitzCache] = useState<Map<string, BlitzData>>(new Map()); // Cache blitz data
  const pendingWorkstreamChildrenFetchesRef = useRef<Set<string>>(new Set());
  // childCount each cached children list was fetched for, keyed `${id}|${showArchived}`.
  const workstreamChildrenFetchedForRef = useRef<Map<string, number>>(new Map());
  // Mirrors `workstreamChildrenCache` so the workstream-children fetch
  // effect below can read the current cache without putting it in deps
  // (which previously formed a self-trigger loop: setCache -> dep change ->
  // effect re-runs -> setCache -> ...).
  const workstreamChildrenCacheRef = useRef(workstreamChildrenCache);
  useEffect(() => {
    workstreamChildrenCacheRef.current = workstreamChildrenCache;
  }, [workstreamChildrenCache]);
  const orderThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const orderLastCommittedAtRef = useRef(0);
  const orderPendingMapRef = useRef<Map<string, number> | null>(null);
  const orderStrategyKeyRef = useRef(`${mode}:${timeSortBy}`);
  // Same pattern for the throttled display order map; the throttle effect
  // both writes this state and needs to read the latest value for an
  // equality check. Without the ref it re-fires every time it commits.
  const displayOrderTimestampMapRef = useRef<Map<string, number>>(new Map());

  // View mode persisted via agentMode atoms
  const viewMode = useAtomValue(viewModeAtom);
  const setViewMode = useSetAtom(setViewModeAtom);

  // FTS index build dialog state
  const [showIndexDialog, setShowIndexDialog] = useState(false);
  const [indexMessageCount, setIndexMessageCount] = useState(0);

  const [isIndexBuilding, setIsIndexBuilding] = useState(false);
  const [pendingSearchQuery, setPendingSearchQuery] = useState<string | null>(null); // Query to run after index build
  const [searchFilters, setSearchFilters] = useState<SearchFilters>(DEFAULT_SEARCH_FILTERS);
  const [showSearchFilters, setShowSearchFilters] = useState(false);
  const searchFiltersRef = useRef<HTMLDivElement>(null);
  // Clearing searchQuery changes the filter key, so the filter effect below also drops content-search results.
  const trackWorkspaceRequest = useResetOnWorkspaceChange(workspacePath, () => {
    setSearchQuery('');
    setContentSearchTriggered(false);
    setIsSearching(false);
    setError(null);
    setPendingSearchQuery(null);
    setSearchFilters(DEFAULT_SEARCH_FILTERS);
  });

  // Tag filter state (parity with Kanban tag picker; session-only, no persistence)
  const allWorkspaceTags = useAtomValue(sessionKanbanTagsAtom);
  const tagFilter = useAtomValue(sessionListTagFilterAtom);
  const setTagFilter = useSetAtom(sessionListTagFilterAtom);
  const [showTagDropdown, setShowTagDropdown] = useState(false);
  const [tagQuery, setTagQuery] = useState('');
  const [highlightedTagIndex, setHighlightedTagIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tagDropdownRef = useRef<HTMLDivElement>(null);
  const searchTrackDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Tags available for selection: exclude already-active tags, optionally narrow by typed query.
  // Virtual tags match structural session groups and are not persisted on sessions.
  const filteredTagOptions = useMemo(() => {
    const activeSet = new Set(tagFilter.tags);
    const q = tagQuery.toLowerCase();
    const virtuals: { name: string; count: number }[] = [];
    if (!activeSet.has(VIRTUAL_TAG_WORKTREE)) {
      let worktreeCount = 0;
      for (const s of allSessions) if (s.worktreeId) worktreeCount++;
      if (worktreeCount > 0) {
        virtuals.push({ name: VIRTUAL_TAG_WORKTREE, count: worktreeCount });
      }
    }
    if (!activeSet.has(VIRTUAL_TAG_WORKSTREAMS)) {
      let workstreamCount = 0;
      for (const s of allSessions) if (isWorkstreamParentSession(s)) workstreamCount++;
      if (workstreamCount > 0) {
        virtuals.push({ name: VIRTUAL_TAG_WORKSTREAMS, count: workstreamCount });
      }
    }
    const real = allWorkspaceTags.filter(
      t => !activeSet.has(t.name) && !SESSION_LIST_VIRTUAL_TAGS.has(t.name),
    );
    return [...virtuals, ...real].filter(
      t => !q || t.name.toLowerCase().includes(q),
    );
  }, [allWorkspaceTags, allSessions, tagFilter.tags, tagQuery]);

  const addTagFilter = (tag: string) => {
    if (!tagFilter.tags.includes(tag)) {
      const next = [...tagFilter.tags, tag];
      setTagFilter({ tags: next });
      track('session_list_filter_applied', {
        filterType: 'tag',
        activeTagCount: next.length,
      });
    }
    setTagQuery('');
    setShowTagDropdown(false);
    setHighlightedTagIndex(0);
  };

  const removeTagFilter = (tag: string) => {
    setTagFilter({ tags: tagFilter.tags.filter(t => t !== tag) });
  };

  // Phase visibility toggles (session-only)
  const hiddenPhases = useAtomValue(sessionListHiddenPhasesAtom);
  const setHiddenPhases = useSetAtom(sessionListHiddenPhasesAtom);

  // Unread filter (#1307). The list subscribes to the unread set only while the
  // filter is on; the toggle button subscribes on its own for its count.
  const unreadOnly = useAtomValue(sessionListUnreadOnlyAtom);
  const setUnreadOnly = useSetAtom(sessionListUnreadOnlyAtom);
  const unreadScopeKey = JSON.stringify({ workspacePath, remoteHostDeviceId: selectedRemoteHost ?? '', includeArchived: showArchived });
  const unreadIdsWhileFiltering = useAtomValue(unreadOnly ? sessionListUnreadIdsAtom(unreadScopeKey) : NO_UNREAD_IDS_ATOM);
  // The selected session stays listed after opening it clears its unread flag.
  const unreadRoots = useMemo(
    () => unreadRootIds(activeSessionId ? [...unreadIdsWhileFiltering, activeSessionId] : unreadIdsWhileFiltering, sessionRegistry),
    [unreadIdsWhileFiltering, activeSessionId, sessionRegistry],
  );
  const unreadRootsKey = unreadOnly ? [...unreadRoots].sort().join(',') : '';

  const togglePhaseFilter = (phase: SessionPhase) => {
    setHiddenPhases(prev => prev.includes(phase) ? prev.filter(p => p !== phase) : [...prev, phase]);
  };

  // Archive worktree dialog hook
  const {
    dialogState: archiveWorktreeDialogState,
    showDialog: showArchiveWorktreeDialog,
    closeDialog: closeArchiveWorktreeDialog,
    confirmArchive: confirmArchiveWorktree,
  } = useArchiveWorktreeDialog();

  // Bulk archive dialog state (for multi-select worktree archive)
  const [bulkArchiveState, setBulkArchiveState] = useState<{
    worktreeIds: string[];
    regularSessionIds: string[];
    blitzIds: string[];
    superLoopIds: string[];
    workstreamIds: string[];
    totalWorktreeCount: number; // Total affected worktrees (including from blitzes/superloops)
    hasUncommittedChanges: boolean;
    uncommittedFileCount: number;
    uncommittedWorktreeCount: number;
    hasUnmergedChanges: boolean;
    unmergedCommitCount: number;
    unmergedWorktreeCount: number;
  } | null>(null);

  // Track scroll position to restore after refresh
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollContainerEl, setScrollContainerEl] = useState<HTMLDivElement | null>(null);
  const scrollContainerCallbackRef = useCallback((node: HTMLDivElement | null) => {
    scrollContainerRef.current = node;
    setScrollContainerEl(node);
  }, []);
  const scrollPositionRef = useRef<number>(0);

  // Save scroll position on scroll
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = () => {
      scrollPositionRef.current = container.scrollTop;
    };

    container.addEventListener('scroll', handleScroll, { passive: true });
    return () => container.removeEventListener('scroll', handleScroll);
  }, []);

  // Extract workspace name from path
  const workspaceName = getFileName(workspacePath) || 'Workspace';
  const projectAppearance = useAtomValue(projectAppearanceAtom(workspacePath)).snapshot?.appearance;
  const workspaceColor = projectAppearance?.color || generateWorkspaceAccentColor(workspacePath);
  const useThrottledTurnOrdering = mode === 'agent' && timeSortBy === 'updated';
  const liveOrderTimestampMap = useMemo(() => {
    const timestamps = new Map<string, number>();
    for (const session of sessionRegistry.values()) {
      timestamps.set(session.id, getLiveSessionOrderTimestamp(session, {
        sortBy: timeSortBy,
        mode,
        turnActivity: workspaceTurnActivity,
      }));
    }
    return timestamps;
  }, [sessionRegistry, timeSortBy, mode, workspaceTurnActivity]);
  const [displayOrderTimestampMap, setDisplayOrderTimestampMapState] = useState<Map<string, number>>(() => {
    // Initialize ref to mirror state from the start so the throttle effect
    // can compare without an initial null window.
    displayOrderTimestampMapRef.current = liveOrderTimestampMap;
    return liveOrderTimestampMap;
  });
  // Wrapper that keeps the ref in sync. The throttle effect below reads
  // the ref instead of subscribing to `displayOrderTimestampMap` so it
  // does not re-fire every time it commits its own state.
  const setDisplayOrderTimestampMap = useCallback((next: Map<string, number>) => {
    displayOrderTimestampMapRef.current = next;
    setDisplayOrderTimestampMapState(next);
  }, []);
  const [displayOrderRankMap, setDisplayOrderRankMap] = useState<Map<string, number>>(() => {
    const rankedSessions = Array.from(sessionRegistry.values())
      .sort((a, b) => {
        const timestampDiff = compareNumbersDesc(
          liveOrderTimestampMap.get(a.id) ?? 0,
          liveOrderTimestampMap.get(b.id) ?? 0,
        );
        if (timestampDiff !== 0) return timestampDiff;
        const createdDiff = compareNumbersDesc(a.createdAt, b.createdAt);
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
      });
    return new Map(rankedSessions.map((session, index) => [session.id, index]));
  });
  // Create comparators outside this render scope so cached functions cannot
  // keep older session-panel renders alive through each other's closures.
  const buildCommittedRankMap = useMemo(
    () => createCommittedRankBuilder(sessionRegistry, displayOrderRankMap),
    [sessionRegistry, displayOrderRankMap],
  );
  const { getDisplayedOrderTimestamp, getDisplayedOrderRank, compareSessionOrder } = useMemo(
    () => createSessionOrder({ sortBy: timeSortBy, mode, workspaceTurnActivity, useThrottledTurnOrdering, displayOrderTimestampMap, displayOrderRankMap }),
    [timeSortBy, mode, workspaceTurnActivity, useThrottledTurnOrdering, displayOrderTimestampMap, displayOrderRankMap],
  );

  // Load all sessions - now just triggers atom refresh
  // The atom handles IPC calls and state updates
  const loadAllSessions = useCallback(async () => {
    setError(null);
    try {
      await refreshSessions();
      // Restore scroll position after update
      requestAnimationFrame(() => {
        if (scrollContainerRef.current && scrollPositionRef.current > 0) {
          scrollContainerRef.current.scrollTop = scrollPositionRef.current;
        }
      });
    } catch (err) {
      console.error('[SessionHistory] Failed to load sessions:', err);
      setError('Failed to load sessions');
    }
  }, [refreshSessions]);

  // Execute the actual search query
  const executeSearch = async (query: string, filters: SearchFilters = searchFilters) => {
    setIsSearching(true);
    setError(null);
    await runWorkspaceGuardedRequest({
      isCurrent: trackWorkspaceRequest(),
      request: () => window.electronAPI.invoke('sessions:search', workspacePath, query.trim(), {
        includeArchived: showArchived,
        timeRange: filters.timeRange,
        direction: filters.direction,
      }),
      onResult: (result) => {
        if (result.success && Array.isArray(result.sessions)) {
          let searchResults: SessionItem[] = result.sessions.map((s: any) => ({
            id: s.id,
            title: s.title || 'Untitled Session',
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            provider: s.provider || 'claude',
            model: s.model,
            sessionType: s.sessionType || 'session',
            messageCount: s.messageCount || 0,
            isArchived: s.isArchived || false,
            isPinned: s.isPinned || false,
            worktreeId: s.worktreeId || null,
            childCount: s.childCount || 0,
            uncommittedCount: s.uncommittedCount || 0,
            parentSessionId: s.parentSessionId || null,
            workspaceId: s.workspaceId || workspacePath,
          }));

          // Filter out worktree sessions in non-agent mode
          if (mode !== 'agent') {
            searchResults = searchResults.filter((session: SessionItem) => !session.worktreeId);
          }

          setSessions(searchResults);
        }
      },
      onError: (err) => {
        console.error('[SessionHistory] Failed to search sessions:', err);
        setError('Failed to search sessions');
      },
      onSettled: () => setIsSearching(false),
    });
  };

  // Search message content in database (heavy operation)
  // Checks if FTS index exists and prompts user to build if needed for large databases
  const searchMessageContent = (query: string) => runWorkspaceGuardedRequest({
    isCurrent: trackWorkspaceRequest(),
    // Check FTS index status before searching
    request: () => window.electronAPI.ai.getFtsIndexStatus(workspacePath),
    onResult: async ({ indexExists, messageCount }) => {
      // If index doesn't exist and database is large, prompt user to build
      if (!indexExists && messageCount > 5000) {
        setIndexMessageCount(messageCount);
        setPendingSearchQuery(query);
        setShowIndexDialog(true);
        return;
      }

      // Otherwise proceed with search
      await executeSearch(query);
    },
    onError: (err) => {
      console.error('[SessionHistory] Failed to search sessions:', err);
      setError('Failed to search sessions');
    },
  });

  // Load all sessions on mount and when refreshTrigger or showArchived changes
  useEffect(() => {
    loadAllSessions();
  }, [loadAllSessions, refreshTrigger, showArchived]);

  // Update uncommittedCount for affected sessions when commits are detected
  // The tree and its children both render badges from the session registry.
  useEffect(() => {
    if (!workspacePath) return;
    return window.electronAPI?.git?.onCommitDetected?.((data: { workspacePath: string }) => {
      if (data.workspacePath === workspacePath) void store.set(refreshSessionCountsAtom, workspacePath);
    });
  }, [workspacePath]);

  // Title search also matches sessions nested under a root: the root stays in the list
  // and the ancestors of each nested match open for as long as the query is active.
  const titleReveal = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return query ? titleSearchReveal(sessionRegistry, titleSearchMatcher(query, showArchived)) : null;
  }, [searchQuery, sessionRegistry, showArchived]);
  const expandKey = searchExpandKey(searchQuery, titleReveal && !contentSearchTriggered ? titleReveal.expandIds : null);
  const setSearchExpand = useSetAtom(sessionTreeSearchExpandAtom);
  useEffect(() => {
    setSearchExpand(searchExpandEntries(expandKey));
  }, [expandKey, setSearchExpand]);
  useEffect(() => () => setSearchExpand(new Map()), [setSearchExpand]);

  // Session list refresh is now handled by centralized listener in sessionListListeners.ts
  // Components just read from sessionListAtom which updates automatically

  // Client-side title filtering (instant, no database query)
  // Note: Archived session filtering is handled by sessionListRootAtom based on showArchivedSessionsAtom
  //
  // Bug fix (Temp/yogi_v0681/bug_session_search_contents_reset_to_zero.md): this effect used to
  // unconditionally reset `contentSearchTriggered` and overwrite `sessions` with a title-only
  // re-filter every time `allSessions` changed reference -- which happens on ANY session's
  // metadata update anywhere in the workspace, not just the one being searched. That silently
  // cancelled an active content search and reset the visible results to zero within seconds of
  // unrelated background session activity. `prevSessionFilterKeyRef` tracks only the inputs a
  // user action can actually change (searchQuery/tagFilter/mode); when none of those changed and
  // a content search is active, this effect leaves `sessions` (already populated by
  // executeSearch) alone instead of clobbering it.
  useEffect(() => {
    const filterKey = `${searchQuery}|${tagFilter.tags.join(',')}|${hiddenPhases.join(',')}|${mode}|${unreadRootsKey}`;
    const userFilterInputsChanged = prevSessionFilterKeyRef.current !== filterKey;
    prevSessionFilterKeyRef.current = filterKey;

    if (contentSearchTriggered && !userFilterInputsChanged) {
      return;
    }

    // Reset content search trigger when the query/tags/mode actually change.
    setContentSearchTriggered(false);

    // Filter out sessions that belong to worktrees (they're shown in WorktreeGroup instead)
    // But keep standalone worktree sessions that should appear as WorktreeSingle
    const sessionsToFilter = allSessions;

    const activeTags = tagFilter.tags;
    const hasTagFilter = activeTags.length > 0;
    const titleQuery = searchQuery.trim().toLowerCase();
    const hasTitleQuery = titleQuery.length > 0;
    const hasPhaseFilter = hiddenPhases.length > 0;

    if (!hasTitleQuery && !hasTagFilter && !hasPhaseFilter && !unreadOnly) {
      // No filters - show all sessions (filtered by mode)
      setSessions([...sessionsToFilter].sort(compareSessionOrder));
      return;
    }

    // Filter sessions by title (case-insensitive) AND tags (OR within tags) AND phase.
    const filtered = sessionsToFilter.filter(session => {
      if (unreadOnly && !unreadRoots.has(session.id)) {
        return false;
      }
      if (hasPhaseFilter && !matchesSessionListPhases(session, hiddenPhases, sessionRegistry)) {
        return false;
      }
      if (hasTitleQuery && !(session.title ?? '').toLowerCase().includes(titleQuery) && !titleReveal?.rootIds.has(session.id)) {
        return false;
      }
      if (hasTagFilter) {
        const matchesAny = activeTags.some(t => matchesSessionListTag(session, t, sessionRegistry));
        if (!matchesAny) return false;
      }
      return true;
    });
    setSessions(filtered.sort(compareSessionOrder));
  }, [searchQuery, tagFilter.tags, hiddenPhases, allSessions, mode, compareSessionOrder, sessionRegistry, contentSearchTriggered, titleReveal, unreadOnly, unreadRoots, unreadRootsKey]);

  useEffect(() => {
    const commitOrderMap = (nextMap: Map<string, number>) => {
      orderPendingMapRef.current = null;
      orderLastCommittedAtRef.current = Date.now();
      setDisplayOrderTimestampMap(nextMap);
      setDisplayOrderRankMap(buildCommittedRankMap(nextMap));
    };
    const strategyKey = `${mode}:${timeSortBy}`;
    const strategyChanged = orderStrategyKeyRef.current !== strategyKey;
    orderStrategyKeyRef.current = strategyKey;

    if (!useThrottledTurnOrdering) {
      if (orderThrottleTimerRef.current) {
        clearTimeout(orderThrottleTimerRef.current);
        orderThrottleTimerRef.current = null;
      }
      // Guard the commit the same way the throttled path does below (#924).
      // `commitOrderMap` sets `displayOrderRankMap`, and `buildCommittedRankMap`
      // — which depends on that state and is in this effect's deps — gets a new
      // identity on every commit, re-running this effect. Without an equality
      // check that is an unconditional setState → dep-change → setState loop
      // (React #185), which crashed the app whenever sortOrder was 'created'.
      const currentDisplayMap = displayOrderTimestampMapRef.current;
      if (!mapsHaveEqualEntries(currentDisplayMap, liveOrderTimestampMap)) {
        commitOrderMap(liveOrderTimestampMap);
      }
      return;
    }

    // Read current display map from the ref so we don't subscribe to it
    // (the effect commits the map below, and resubscribing would form a
    // self-trigger loop).
    const currentDisplayMap = displayOrderTimestampMapRef.current;
    if (mapsHaveEqualEntries(currentDisplayMap, liveOrderTimestampMap)) {
      return;
    }

    if (strategyChanged) {
      if (orderThrottleTimerRef.current) {
        clearTimeout(orderThrottleTimerRef.current);
        orderThrottleTimerRef.current = null;
      }
      commitOrderMap(liveOrderTimestampMap);
      return;
    }

    // Membership changes should be reflected immediately. The throttle is only
    // for reshuffling the existing visible items during bursts of session activity.
    if (!mapsHaveSameKeys(currentDisplayMap, liveOrderTimestampMap)) {
      if (orderThrottleTimerRef.current) {
        clearTimeout(orderThrottleTimerRef.current);
        orderThrottleTimerRef.current = null;
      }
      commitOrderMap(liveOrderTimestampMap);
      return;
    }

    const now = Date.now();
    const elapsed = now - orderLastCommittedAtRef.current;
    if (orderLastCommittedAtRef.current === 0 || elapsed >= ORDER_THROTTLE_MS) {
      if (orderThrottleTimerRef.current) {
        clearTimeout(orderThrottleTimerRef.current);
        orderThrottleTimerRef.current = null;
      }
      commitOrderMap(liveOrderTimestampMap);
      return;
    }

    orderPendingMapRef.current = liveOrderTimestampMap;
    if (!orderThrottleTimerRef.current) {
      orderThrottleTimerRef.current = setTimeout(() => {
        orderThrottleTimerRef.current = null;
        const pendingMap = orderPendingMapRef.current;
        if (pendingMap) {
          commitOrderMap(pendingMap);
        }
      }, ORDER_THROTTLE_MS - elapsed);
    }
    // NOTE: deliberately omitting `displayOrderTimestampMap` from deps —
    // we read it via `displayOrderTimestampMapRef` and writing to state
    // would otherwise re-trigger this effect on every commit.
  }, [buildCommittedRankMap, liveOrderTimestampMap, useThrottledTurnOrdering, mode, timeSortBy]);

  useEffect(() => {
    return () => {
      if (orderThrottleTimerRef.current) {
        clearTimeout(orderThrottleTimerRef.current);
        orderThrottleTimerRef.current = null;
      }
    };
  }, []);

  useSessionSelectionFallback(workspacePath, activeSessionId, sessions[0]?.id, onSessionSelect);

  // Function to trigger content search (database query for message content)
  const searchMessageContents = () => {
    if (!searchQuery.trim() || contentSearchTriggered) {
      return; // Don't search if already triggered or no query
    }
    setContentSearchTriggered(true);
    searchMessageContent(searchQuery);
  };

  // Close search filters dropdown on click outside
  useEffect(() => {
    if (!showSearchFilters) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (searchFiltersRef.current && !searchFiltersRef.current.contains(event.target as Node)) {
        setShowSearchFilters(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showSearchFilters]);

  // Close tag dropdown on click outside
  useEffect(() => {
    if (!showTagDropdown) return;

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const inDropdown = tagDropdownRef.current?.contains(target);
      const inInput = searchInputRef.current?.contains(target);
      if (!inDropdown && !inInput) {
        setShowTagDropdown(false);
        setTagQuery('');
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showTagDropdown]);

  // Clean up search-track debounce timer on unmount
  useEffect(() => () => {
    if (searchTrackDebounceRef.current) clearTimeout(searchTrackDebounceRef.current);
  }, []);

  // Handle user choosing to build FTS index
  const handleBuildIndex = async () => {
    setIsIndexBuilding(true);
    try {
      const result = await window.electronAPI.ai.buildFtsIndex();
      if (result.success) {
        // console.log('[SessionHistory] FTS index built successfully');
        // Run the pending search now that index is built
        if (pendingSearchQuery) {
          await executeSearch(pendingSearchQuery);
        }
      } else {
        console.error('[SessionHistory] Failed to build FTS index:', result.error);
        setError('Failed to build search index');
      }
    } catch (err) {
      console.error('[SessionHistory] Failed to build FTS index:', err);
      setError('Failed to build search index');
    } finally {
      setIsIndexBuilding(false);
      setShowIndexDialog(false);
      setPendingSearchQuery(null);
    }
  };

  // Handle user skipping index build
  const handleSkipIndex = async () => {
    setShowIndexDialog(false);
    // Still run the search, just slower
    if (pendingSearchQuery) {
      await executeSearch(pendingSearchQuery);
    }
    setPendingSearchQuery(null);
  };

  // Note: Visual indicators (processing, unread, pending) are now applied in the
  // allSessions useMemo above, which depends on the status props. The filtering
  // effect updates `sessions` whenever `allSessions` changes, so no separate
  // effect is needed.

  // Update session title when renamed (efficient update without database reload)
  useEffect(() => {
    if (renamedSession) {
      setSessions(prevSessions => prevSessions.map(session => {
        if (session.id === renamedSession.id) {
          return { ...session, title: renamedSession.title };
        }
        return session;
      }));

      // Also update workstream children cache if this is a child session
      // This ensures renamed children show updated names immediately
      setWorkstreamChildrenCache(prev => {
        const updated = new Map(prev);
        let cacheUpdated = false;

        for (const [parentId, children] of prev.entries()) {
          const childIndex = children.findIndex(c => c.id === renamedSession.id);
          if (childIndex !== -1) {
            const updatedChildren = [...children];
            updatedChildren[childIndex] = {
              ...updatedChildren[childIndex],
              title: renamedSession.title
            };
            updated.set(parentId, updatedChildren);
            cacheUpdated = true;
            break;
          }
        }

        return cacheUpdated ? updated : prev;
      });
    }
  }, [renamedSession]);

  // Update worktree display name when first session in worktree is named
  useEffect(() => {
    if (renamedWorktree) {
      setWorktreeCache(prev => {
        const existing = prev.get(renamedWorktree.worktreeId);
        if (existing) {
          const updated = new Map(prev);
          updated.set(renamedWorktree.worktreeId, {
            ...existing,
            displayName: renamedWorktree.displayName
          });
          return updated;
        }
        return prev;
      });
    }
  }, [renamedWorktree]);

  // React to worktree display-name updates broadcast by main. The IPC event
  // is handled centrally in store/listeners/worktreeListeners.ts which writes
  // worktreeDisplayNameUpdateAtom; we merge the update into our local cache
  // when the worktree is one we know about, skipping the initial-mount value.
  const worktreeDisplayNameUpdate = useAtomValue(worktreeDisplayNameUpdateAtom);
  const initialWorktreeDisplayNameUpdateRef = useRef(worktreeDisplayNameUpdate);
  useEffect(() => {
    if (!workspacePath) return;
    if (worktreeDisplayNameUpdate === initialWorktreeDisplayNameUpdateRef.current) return;
    if (!worktreeDisplayNameUpdate) return;
    const { worktreeId, displayName } = worktreeDisplayNameUpdate.payload;
    setWorktreeCache(prev => {
      const existing = prev.get(worktreeId);
      if (!existing) return prev;
      const updated = new Map(prev);
      updated.set(worktreeId, { ...existing, displayName });
      return updated;
    });
  }, [worktreeDisplayNameUpdate, workspacePath]);

  // React to worktree pin updates broadcast by main (same central-listener
  // route as display names) so pinning from the Agent mode header moves the
  // group in this list.
  const worktreePinnedUpdate = useAtomValue(worktreePinnedUpdateAtom);
  const initialWorktreePinnedUpdateRef = useRef(worktreePinnedUpdate);
  useEffect(() => {
    if (!workspacePath) return;
    if (worktreePinnedUpdate === initialWorktreePinnedUpdateRef.current) return;
    if (!worktreePinnedUpdate) return;
    const { worktreeId, isPinned } = worktreePinnedUpdate.payload;
    setWorktreeCache(prev => {
      const existing = prev.get(worktreeId);
      if (!existing || existing.isPinned === isPinned) return prev;
      const updated = new Map(prev);
      updated.set(worktreeId, { ...existing, isPinned });
      return updated;
    });
  }, [worktreePinnedUpdate, workspacePath]);

  // React to session pin toggles performed on another surface (the Agent mode
  // header). Renderer-only: this list is local state, not an atom.
  const sessionPinnedUpdate = useAtomValue(sessionPinnedUpdateAtom);
  const initialSessionPinnedUpdateRef = useRef(sessionPinnedUpdate);
  useEffect(() => {
    if (sessionPinnedUpdate === initialSessionPinnedUpdateRef.current) return;
    if (!sessionPinnedUpdate) return;
    const { sessionId, isPinned } = sessionPinnedUpdate.payload;
    setSessions(prev => prev.map(session => session.id === sessionId ? { ...session, isPinned } : session));
    setWorkstreamChildrenCache(prev => patchWorkstreamChildPin(prev, sessionId, isPinned));
  }, [sessionPinnedUpdate]);

  // React to blitz display-name updates broadcast by main. The IPC event is
  // handled centrally in store/listeners/blitzListeners.ts which writes
  // blitzDisplayNameUpdateAtom; we merge the update into our local cache when
  // the blitz is one we know about, skipping the initial-mount value.
  const blitzDisplayNameUpdate = useAtomValue(blitzDisplayNameUpdateAtom);
  const initialBlitzDisplayNameUpdateRef = useRef(blitzDisplayNameUpdate);
  useEffect(() => {
    if (!workspacePath) return;
    if (blitzDisplayNameUpdate === initialBlitzDisplayNameUpdateRef.current) return;
    if (!blitzDisplayNameUpdate) return;
    const { blitzId, displayName } = blitzDisplayNameUpdate.payload;
    setBlitzCache(prev => {
      const existing = prev.get(blitzId);
      if (!existing) return prev;
      const updated = new Map(prev);
      updated.set(blitzId, { ...existing, displayName });
      return updated;
    });
  }, [blitzDisplayNameUpdate, workspacePath]);

  // Update session timestamp when updated (efficient update without database reload)
  useEffect(() => {
    if (updatedSession) {
      setSessions(prevSessions => prevSessions.map(session => {
        if (session.id === updatedSession.id) {
          return { ...session, updatedAt: updatedSession.timestamp };
        }
        return session;
      }));
    }
  }, [updatedSession]);

  const handleToggleGroup = (groupName: string) => {
    if (collapsedGroups.includes(groupName)) {
      onCollapsedGroupsChange(collapsedGroups.filter(g => g !== groupName));
    } else {
      onCollapsedGroupsChange([...collapsedGroups, groupName]);
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (onSessionDelete) {
      onSessionDelete(sessionId);
      // Reload sessions after delete
      await loadAllSessions();
    }
  };

  const handleArchiveSession = async (sessionId: string) => {
    // The action saves the archive, shows any error, updates the store and clears the selection.
    const archivedIds = await dispatchArchiveSession(sessionId);
    if (archivedIds.length > 0) {
      setSessions(prev => prev.filter(s => !archivedIds.includes(s.id)));
    }
  };

  // Clean up UI state after a worktree archive (used by both auto-archive and dialog confirm paths)
  const cleanupAfterWorktreeArchive = (worktreeId: string) => {
    const worktreeSessions = allSessions.filter(s => s.worktreeId === worktreeId);
    worktreeSessions.forEach(session => {
      removeSessionFromAtom(session.id);
    });
    setSessions(prev => prev.filter(s => s.worktreeId !== worktreeId));
    worktreeSessions.forEach(session => {
      if (onSessionArchive) {
        onSessionArchive(session.id);
      }
    });
    setWorktreeCache(prev => {
      const newCache = new Map(prev);
      newCache.delete(worktreeId);
      return newCache;
    });
    const superLoop = superLoops.find(loop => loop.worktreeId === worktreeId);
    if (superLoop) {
      removeSuperLoop(superLoop.id);
    }
  };

  // Archive worktree: auto-archives if clean, otherwise shows confirmation dialog
  const handleArchiveWorktree = async (worktreeId: string) => {
    // Get worktree info from cache
    const worktreeData = worktreeCache.get(worktreeId);
    const worktreeName = worktreeData?.displayName || worktreeData?.name || worktreeData?.path?.split('/').pop() || 'worktree';
    const worktreePath = worktreeData?.path || '';

    const autoArchived = await showArchiveWorktreeDialog({
      worktreeId,
      worktreeName,
      worktreePath,
      workspacePath,
    });

    if (autoArchived) {
      cleanupAfterWorktreeArchive(worktreeId);
    }
  };

  const handleCleanGitignored = async (worktreeId: string) => {
    const worktreeData = worktreeCache.get(worktreeId);
    if (!worktreeData?.path) return;

    const worktreeName = worktreeData.displayName || worktreeData.name || 'worktree';

    try {
      const preview = await window.electronAPI.worktreeListGitignored(worktreeData.path);
      if (!preview.success || preview.count === 0) return;

      const confirmed = await requestConfirmation({
        title: 'Clean Gitignored Files',
        message: `Remove ${preview.count} gitignored ${preview.count === 1 ? 'item' : 'items'} from "${worktreeName}"?\n\nThis includes files like node_modules and build artifacts that can be regenerated.`,
        confirmLabel: 'Remove',
        destructive: true,
      });
      if (!confirmed) return;

      const result = await window.electronAPI.worktreeCleanGitignored(worktreeData.path);
      if (result.success) {
        errorNotificationService.showInfo('Gitignored Files Removed', `Removed ${result.count} gitignored ${result.count === 1 ? 'item' : 'items'} from "${worktreeName}".`);
      } else {
        console.error('[SessionHistory] Failed to clean gitignored files:', result.error);
        errorNotificationService.showError('Clean Failed', `Failed to clean gitignored files: ${result.error}`);
      }
    } catch (error) {
      console.error('[SessionHistory] Failed to clean gitignored files:', error);
    }
  };

  // Handle archive confirmation from the dialog
  const handleConfirmArchiveWorktree = async () => {
    if (!archiveWorktreeDialogState) return;

    const worktreeId = archiveWorktreeDialogState.worktreeId;

    await confirmArchiveWorktree(workspacePath, () => {
      cleanupAfterWorktreeArchive(worktreeId);
    });
  };

  const handleUnarchiveSession = async (sessionId: string) => {
    if (!(await saveSessionArchived(sessionId, false))) return;
    // Update atom state immediately for instant feedback (optimistic update)
    const restoredIds = new Set(sessionArchiveSubtreeIds(sessionRegistry, [sessionId]));
    restoredIds.forEach(id => updateSessionStore({ sessionId: id, updates: { isArchived: false } }));
    // Also update filtered list for immediate feedback
    setSessions(prev => prev.map(s => restoredIds.has(s.id) ? { ...s, isArchived: false } : s));
  };

  const toggleShowArchived = async () => {
    const newValue = !showArchived;
    setShowArchived(newValue);
    // Need to refresh from database since archived sessions may not be loaded yet
    // Pass the new value explicitly to avoid race condition with atom update
    await refreshSessions(newValue);
  };

  // Clear selection when clicking elsewhere
  const clearSelection = () => {
    setSelectedSessionIds(new Set());
    setSelectedGroupIds(new Set());
    lastSelectedIdRef.current = null;
  };

  // Refs for shift-click range selection. Using refs instead of state means handleSessionClick
  // has a stable identity and memoized child components won't hold stale references.
  const visualOrderRef = useRef<() => string[]>(() => []);
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  // Handle session click with multi-select support
  // Stable callback: reads all volatile state from refs so memoized children never hold a stale reference.
  const handleSessionClick = (sessionId: string, e: Pick<React.MouseEvent, 'metaKey' | 'ctrlKey' | 'shiftKey'>) => {
    const isMetaKey = e.metaKey || e.ctrlKey;
    const isShiftKey = e.shiftKey;

    if (isMetaKey) {
      // Cmd/Ctrl+click: toggle selection
      const currentActiveId = activeSessionIdRef.current;
      setSelectedSessionIds(prev => {
        const next = new Set(prev);
        if (prev.size === 0 && currentActiveId && currentActiveId !== sessionId) {
          next.add(currentActiveId);
        }
        if (next.has(sessionId)) {
          next.delete(sessionId);
        } else {
          next.add(sessionId);
        }
        return next;
      });
      lastSelectedIdRef.current = sessionId;
    } else if (isShiftKey) {
      // Shift+click: range selection
      const anchorId = lastSelectedIdRef.current || activeSessionIdRef.current;
      if (anchorId) {
        const ids = visualOrderRef.current();
        const anchorIndex = ids.indexOf(anchorId);
        const currentIndex = ids.indexOf(sessionId);

        // console.log(`[SessionHistory] shift-click debug: anchor=${anchorId.slice(0, 8)} (${lastSelectedIdRef.current ? 'lastSelectedId' : 'activeSessionId'}) anchorIdx=${anchorIndex} target=${sessionId.slice(0, 8)} targetIdx=${currentIndex} totalIds=${ids.length} range=${anchorIndex !== -1 && currentIndex !== -1 ? Math.abs(currentIndex - anchorIndex) + 1 : 'N/A'}`);

        if (anchorIndex !== -1 && currentIndex !== -1) {
          const start = Math.min(anchorIndex, currentIndex);
          const end = Math.max(anchorIndex, currentIndex);
          const rangeIds = ids.slice(start, end + 1);

          setSelectedSessionIds(new Set(rangeIds));
          lastSelectedIdRef.current = sessionId;
        }
      } else {
        setSelectedSessionIds(new Set([sessionId]));
        lastSelectedIdRef.current = sessionId;
      }
    } else {
      // Regular click: clear multi-selection and navigate to session.
      setSelectedSessionIds(new Set());
      setSelectedGroupIds(new Set());
      lastSelectedIdRef.current = sessionId;
      onSessionSelect(sessionId);
    }
  };

  // Determine the group key that the currently active session belongs to.
  // Used to auto-include the "focused" group when starting multi-select from empty.
  const activeGroupKey = useMemo(() => {
    if (!activeSessionId) return null;
    const activeSession = allSessions.find(s => s.id === activeSessionId);
    if (!activeSession) return null;

    if (activeSession.worktreeId) {
      // Check if this worktree belongs to a blitz by looking at ALL sessions in the worktree
      // (the active session itself may not have parentSessionId, e.g. a later session in the worktree)
      const blitzParentId = allSessions.find(
        s => s.worktreeId === activeSession.worktreeId && s.parentSessionId && blitzCache.has(s.parentSessionId)
      )?.parentSessionId;
      if (blitzParentId) {
        return `blitz:${blitzParentId}`;
      }

      // Super loop
      const superLoop = superLoops.find(l => l.worktreeId === activeSession.worktreeId);
      if (superLoop) {
        return `superloop:${superLoop.id}`;
      }

      // Multi-session worktree group (single-session worktrees are flat items, not groups)
      const siblingCount = sessions.filter(s => s.worktreeId === activeSession.worktreeId).length;
      if (siblingCount > 1) {
        return `worktree:${activeSession.worktreeId}`;
      }
    }

    // Non-worktree blitz child (e.g. analysis sessions without worktreeId)
    if (activeSession.parentSessionId && blitzCache.has(activeSession.parentSessionId)) {
      return `blitz:${activeSession.parentSessionId}`;
    }

    const treeRootId = sessionTreeRootId(activeSession.id, sessionRegistry);
    if (treeRootId !== activeSession.id && !activeSession.worktreeId) return `workstream:${treeRootId}`;

    // Workstream (has children, no worktreeId)
    if (!activeSession.worktreeId && (activeSession.childCount ?? 0) > 0) {
      return `workstream:${activeSession.id}`;
    }

    return null;
  }, [activeSessionId, allSessions, blitzCache, superLoops, sessions, sessionRegistry]);

  // Handle Cmd+click on group headers (blitz, worktree, workstream, superloop)
  const handleGroupMultiSelect = (groupKey: string) => {
    setSelectedGroupIds(prev => {
      const next = new Set(prev);
      // When starting multi-select from empty, include the currently active group
      // so the user doesn't lose the visually-highlighted active group from the selection
      if (prev.size === 0 && activeGroupKey && activeGroupKey !== groupKey) {
        next.add(activeGroupKey);
      }
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  };

  // Perform the actual bulk archive (called directly or after dialog confirmation)
  const performBulkArchive = async (params: {
    worktreeIds: string[];
    regularSessionIds: string[];
    blitzIds: string[];
    superLoopIds: string[];
    workstreamIds: string[];
  }) => {
    const { worktreeIds, regularSessionIds, blitzIds, superLoopIds, workstreamIds } = params;

    // Archive blitz groups via blitz:archive
    for (const blitzId of blitzIds) {
      try {
        // Find all worktrees belonging to this blitz
        const blitzWorktreeIds = new Set<string>();
        for (const session of allSessions) {
          if (session.parentSessionId === blitzId && session.worktreeId) {
            blitzWorktreeIds.add(session.worktreeId);
          }
        }

        await window.electronAPI.invoke('blitz:archive', blitzId, workspacePath);

        // Optimistic UI cleanup
        const allBlitzWorktreeSessions = allSessions.filter(
          s => s.worktreeId && blitzWorktreeIds.has(s.worktreeId)
        );
        allBlitzWorktreeSessions.forEach(session => removeSessionFromAtom(session.id));
        removeSessionFromAtom(blitzId);
        setSessions(prev => prev.filter(s =>
          s.id !== blitzId && s.parentSessionId !== blitzId && !(s.worktreeId && blitzWorktreeIds.has(s.worktreeId))
        ));
        allBlitzWorktreeSessions.forEach(session => {
          if (onSessionArchive) onSessionArchive(session.id);
        });
        setWorktreeCache(prev => {
          const newCache = new Map(prev);
          for (const wId of blitzWorktreeIds) newCache.delete(wId);
          return newCache;
        });
        for (const wId of blitzWorktreeIds) {
          const superLoop = superLoops.find(loop => loop.worktreeId === wId);
          if (superLoop) removeSuperLoop(superLoop.id);
        }
        setBlitzCache(prev => {
          const updated = new Map(prev);
          const blitz = updated.get(blitzId);
          if (blitz) updated.set(blitzId, { ...blitz, isArchived: true });
          return updated;
        });
      } catch (error) {
        console.error('[SessionHistory] Failed to archive blitz:', error);
      }
    }

    // Archive super loops via worktree:archive (they own a dedicated worktree)
    for (const loopId of superLoopIds) {
      const loop = superLoops.find(l => l.id === loopId);
      if (loop) {
        try {
          const result = await window.electronAPI.worktreeArchive(loop.worktreeId, workspacePath);
          if (result.success) {
            cleanupAfterWorktreeArchive(loop.worktreeId);
          }
        } catch (error) {
          console.error('[SessionHistory] Failed to archive super loop:', error);
        }
      }
    }

    // Archive worktree sessions via worktree:archive (proper cleanup path)
    for (const worktreeId of worktreeIds) {
      try {
        const result = await window.electronAPI.worktreeArchive(worktreeId, workspacePath);
        if (result.success) {
          cleanupAfterWorktreeArchive(worktreeId);
        } else {
          console.error('[SessionHistory] Failed to archive worktree:', result.error);
        }
      } catch (error) {
        console.error('[SessionHistory] Failed to archive worktree:', error);
      }
    }

    // The server archives each selected subtree. Reconcile all descendants only
    // after success, so nested tabs close and rejected requests stay visible.
    const archivedIds: string[] = [];
    for (const id of [...regularSessionIds, ...workstreamIds]) {
      if (!(await saveSessionArchived(id, true))) continue;
      archivedIds.push(...sessionArchiveSubtreeIds(sessionRegistry, [id]));
    }
    if (archivedIds.length > 0) {
      archivedIds.forEach(id => updateSessionStore({ sessionId: id, updates: { isArchived: true } }));
      setSessions(prev => prev.filter(s => !archivedIds.includes(s.id)));
      archivedIds.forEach(id => onSessionArchive?.(id));
    }

    clearSelection();
  };

  // Collect all worktree IDs from selected items (sessions, groups, blitzes, super loops)
  const collectAllWorktreeIds = (params: {
    worktreeIds: string[];
    blitzIds: string[];
    superLoopIds: string[];
  }): string[] => {
    const allIds = new Set(params.worktreeIds);

    // Blitzes have child worktrees
    for (const blitzId of params.blitzIds) {
      for (const session of allSessions) {
        if (session.parentSessionId === blitzId && session.worktreeId) {
          allIds.add(session.worktreeId);
        }
      }
    }

    // Super loops own a dedicated worktree
    for (const loopId of params.superLoopIds) {
      const loop = superLoops.find(l => l.id === loopId);
      if (loop) {
        allIds.add(loop.worktreeId);
      }
    }

    return Array.from(allIds);
  };

  // Bulk archive all selected items (sessions + groups)
  const handleBulkArchive = async () => {
    const archiveParams = resolveSessionArchiveSelection(sessionRegistry, selectedSessionIds, selectedGroupIds);

    // Collect all worktree IDs that will be archived (including from blitzes and super loops)
    const allWorktreeIds = collectAllWorktreeIds(archiveParams);

    // If no worktrees involved, archive directly without worktree status check
    if (allWorktreeIds.length === 0) {
      await performBulkArchive(archiveParams);
      return;
    }

    // Fetch status for each worktree to check for warnings
    // One notice covers the whole batch if the checks run long (#282).
    const worktreeStatuses = await withSlowCheckNotice(
      Promise.all(
        allWorktreeIds.map(async worktreeId => {
          const worktreeData = worktreeCache.get(worktreeId);
          if (!worktreeData?.path) {
            return { worktreeId, clean: true, hasUncommittedChanges: false, uncommittedFileCount: 0, hasUnmergedChanges: false, unmergedCommitCount: 0 };
          }

          try {
            const result = await window.electronAPI.worktreeGetStatus(worktreeData.path, { fetchFirst: true });
            if (result.success && result.status) {
              const isMerged = result.status.isMerged ?? false;
              const hasUncommitted = result.status.hasUncommittedChanges;
              const hasUnmerged = !isMerged;
              return {
                worktreeId,
                clean: !hasUncommitted && !hasUnmerged,
                hasUncommittedChanges: hasUncommitted,
                uncommittedFileCount: result.status.modifiedFileCount || 0,
                hasUnmergedChanges: hasUnmerged,
                unmergedCommitCount: result.status.uniqueCommitsAhead ?? result.status.commitsAhead ?? 0,
              };
            }
          } catch (error) {
            console.error('[SessionHistory] Failed to get worktree status:', error);
          }

          // Conservative: treat as dirty on error so dialog shows
          return { worktreeId, clean: false, hasUncommittedChanges: false, uncommittedFileCount: 0, hasUnmergedChanges: true, unmergedCommitCount: 0 };
        })
      ),
      'Checking for unsaved work',
      `Checking ${allWorktreeIds.length} worktree${allWorktreeIds.length === 1 ? '' : 's'} before archiving...`,
    );

    const dirtyWorktrees = worktreeStatuses.filter(s => !s.clean);

    if (dirtyWorktrees.length === 0) {
      // All clean, auto-archive without dialog
      await performBulkArchive(archiveParams);
      return;
    }

    // Aggregate warnings and show one dialog
    const totalUncommittedFiles = worktreeStatuses.reduce((sum, s) => sum + s.uncommittedFileCount, 0);
    const uncommittedCount = worktreeStatuses.filter(s => s.hasUncommittedChanges).length;
    const totalUnmergedCommits = worktreeStatuses.reduce((sum, s) => sum + s.unmergedCommitCount, 0);
    const unmergedCount = worktreeStatuses.filter(s => s.hasUnmergedChanges).length;

    setBulkArchiveState({
      ...archiveParams,
      totalWorktreeCount: allWorktreeIds.length,
      hasUncommittedChanges: uncommittedCount > 0,
      uncommittedFileCount: totalUncommittedFiles,
      uncommittedWorktreeCount: uncommittedCount,
      hasUnmergedChanges: unmergedCount > 0,
      unmergedCommitCount: totalUnmergedCommits,
      unmergedWorktreeCount: unmergedCount,
    });
  };

  // Handle confirmation from bulk archive dialog
  const handleConfirmBulkArchive = async () => {
    if (!bulkArchiveState) return;
    const { hasUncommittedChanges: _, uncommittedFileCount: _1, uncommittedWorktreeCount: _2,
            hasUnmergedChanges: _3, unmergedCommitCount: _4, unmergedWorktreeCount: _5,
            totalWorktreeCount: _6, ...archiveParams } = bulkArchiveState;
    await performBulkArchive(archiveParams);
    setBulkArchiveState(null);
  };

  const handleCancelBulkArchive = () => {
    setBulkArchiveState(null);
  };

  // Bulk unarchive selected sessions
  const handleBulkUnarchive = async () => {
    const selectedIds = Array.from(selectedSessionIds);
    const saved = await Promise.all(selectedIds.map(sessionId => saveSessionArchived(sessionId, false)));
    // Only restore the sessions the backend actually saved (failures already showed an error)
    const savedIds = selectedIds.filter((_, index) => saved[index]);
    // Update atom state for each unarchived session
    const restoredIds = new Set(sessionArchiveSubtreeIds(sessionRegistry, savedIds));
    restoredIds.forEach(sessionId => {
      updateSessionStore({ sessionId, updates: { isArchived: false } });
    });
    setSessions(prev => prev.map(s => restoredIds.has(s.id) ? { ...s, isArchived: false } : s));
    clearSelection();
  };

  // Bulk delete selected sessions
  const handleBulkDelete = async () => {
    if (!onSessionDelete) return;

    const count = selectedSessionIds.size;
    const confirmed = await requestConfirmation({
      title: 'Delete Sessions',
      message: `Are you sure you want to permanently delete ${count} session${count > 1 ? 's' : ''}? This cannot be undone.`,
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!confirmed) return;

    for (const sessionId of selectedSessionIds) {
      await onSessionDelete(sessionId);
    }
    await loadAllSessions();
    clearSelection();
  };

  // Toggle pin status for a session
  const handleSessionPinToggle = async (sessionId: string, isPinned: boolean) => {
    try {
      await reconcileSessionPinToggle({
        sessionId,
        isPinned,
        invoke: (channel, ...args) => window.electronAPI.invoke(channel, ...args),
        updateSessionStore,
        setSessions,
        setWorkstreamChildrenCache,
      });
    } catch (error) {
      console.error('[SessionHistory] Failed to toggle session pin:', error);
    }
  };

  // Toggle pin status for a worktree
  const handleWorktreePinToggle = async (worktreeId: string, isPinned: boolean) => {
    try {
      await window.electronAPI.invoke('worktree:update-pinned', worktreeId, isPinned);
      // Update worktree cache
      setWorktreeCache(prev => {
        const updated = new Map(prev);
        const worktree = updated.get(worktreeId);
        if (worktree) {
          updated.set(worktreeId, { ...worktree, isPinned });
        }
        return updated;
      });
    } catch (error) {
      console.error('[SessionHistory] Failed to toggle worktree pin:', error);
    }
  };

  // Rename a worktree
  const handleWorktreeRename = async (worktreeId: string, newName: string) => {
    try {
      await window.electronAPI.invoke('worktree:update-display-name', worktreeId, newName);
      // Update worktree cache
      setWorktreeCache(prev => {
        const updated = new Map(prev);
        const worktree = updated.get(worktreeId);
        if (worktree) {
          updated.set(worktreeId, { ...worktree, displayName: newName });
        }
        return updated;
      });
    } catch (error) {
      console.error('[SessionHistory] Failed to rename worktree:', error);
    }
  };

  // Rename a blitz
  const handleBlitzRename = async (blitzId: string, newName: string) => {
    try {
      await window.electronAPI.invoke('blitz:update-display-name', blitzId, newName);
      setBlitzCache(prev => {
        const updated = new Map(prev);
        const blitz = updated.get(blitzId);
        if (blitz) {
          updated.set(blitzId, { ...blitz, displayName: newName });
        }
        return updated;
      });
    } catch (error) {
      console.error('[SessionHistory] Failed to rename blitz:', error);
    }
  };

  // Toggle pin status for a blitz
  const handleBlitzPinToggle = async (blitzId: string, isPinned: boolean) => {
    try {
      await window.electronAPI.invoke('blitz:update-pinned', blitzId, isPinned);
      setBlitzCache(prev => {
        const updated = new Map(prev);
        const blitz = updated.get(blitzId);
        if (blitz) {
          updated.set(blitzId, { ...blitz, isPinned });
        }
        return updated;
      });
    } catch (error) {
      console.error('[SessionHistory] Failed to toggle blitz pin:', error);
    }
  };

  // Archive a blitz and all its worktrees
  const handleBlitzArchive = async (blitzId: string) => {
    try {
      // Find all worktrees and sessions belonging to this blitz
      const blitzWorktreeIds = new Set<string>();
      const blitzSessions: typeof allSessions = [];
      for (const session of allSessions) {
        if (session.parentSessionId === blitzId) {
          blitzSessions.push(session);
          if (session.worktreeId) {
            blitzWorktreeIds.add(session.worktreeId);
          }
        }
      }

      await window.electronAPI.invoke('blitz:archive', blitzId, workspacePath);

      // Also find sessions that live on blitz worktrees but aren't direct blitz children
      // (e.g., sessions manually added to a blitz worktree later)
      const allBlitzWorktreeSessions = allSessions.filter(
        s => s.worktreeId && blitzWorktreeIds.has(s.worktreeId)
      );

      // Optimistic UI updates - remove all sessions on blitz worktrees from atom state
      allBlitzWorktreeSessions.forEach(session => {
        removeSessionFromAtom(session.id);
      });
      // Also remove the blitz session itself from the atom
      removeSessionFromAtom(blitzId);
      // Remove from filtered list
      setSessions(prev => prev.filter(s =>
        s.parentSessionId !== blitzId && !(s.worktreeId && blitzWorktreeIds.has(s.worktreeId))
      ));

      // Notify parent to close tabs for archived sessions
      allBlitzWorktreeSessions.forEach(session => {
        if (onSessionArchive) {
          onSessionArchive(session.id);
        }
      });

      // Remove worktrees from cache
      setWorktreeCache(prev => {
        const newCache = new Map(prev);
        for (const worktreeId of blitzWorktreeIds) {
          newCache.delete(worktreeId);
        }
        return newCache;
      });

      // Clean up any super loops tied to these worktrees
      for (const worktreeId of blitzWorktreeIds) {
        const superLoop = superLoops.find(loop => loop.worktreeId === worktreeId);
        if (superLoop) {
          removeSuperLoop(superLoop.id);
        }
      }

      // Update blitz cache
      setBlitzCache(prev => {
        const updated = new Map(prev);
        const blitz = updated.get(blitzId);
        if (blitz) {
          updated.set(blitzId, { ...blitz, isArchived: true });
        }
        return updated;
      });
    } catch (error) {
      console.error('[SessionHistory] Failed to archive blitz:', error);
    }
  };

  // Archive all worktrees in a blitz except the one to keep
  const handleArchiveOtherBlitzWorktrees = async (blitzId: string, keepWorktreeId: string) => {
    try {
      // Find worktree IDs belonging to this blitz from sessions with parentSessionId === blitzId
      const blitzWorktreeIds = new Set<string>();
      for (const session of sessions) {
        if (session.parentSessionId === blitzId && session.worktreeId && session.worktreeId !== keepWorktreeId) {
          const worktreeData = worktreeCache.get(session.worktreeId);
          if (!worktreeData?.isArchived) {
            blitzWorktreeIds.add(session.worktreeId);
          }
        }
      }

      // Archive each one
      for (const worktreeId of blitzWorktreeIds) {
        await window.electronAPI.worktreeArchive(worktreeId, workspacePath);
      }

      // Update worktree cache to mark them as archived
      setWorktreeCache(prev => {
        const updated = new Map(prev);
        for (const worktreeId of blitzWorktreeIds) {
          const wt = updated.get(worktreeId);
          if (wt) {
            updated.set(worktreeId, { ...wt, isArchived: true });
          }
        }
        return updated;
      });
    } catch (error) {
      console.error('[SessionHistory] Failed to archive other blitz worktrees:', error);
    }
  };

  // Super Loop handlers
  const handleSuperLoopUpdate = async (
    loopId: string,
    updates: { title?: string; isArchived?: boolean; isPinned?: boolean }
  ) => {
    try {
      const result = await window.electronAPI.invoke('super-loop:update', loopId, updates);
      if (result.success && result.loop) {
        upsertSuperLoop(result.loop);
      }
    } catch (error) {
      console.error('[SessionHistory] Failed to update super loop:', error);
    }
  };

  const handleSuperLoopArchive = async (loop: SuperLoop) => {
    // Super loops own a dedicated worktree - archive via the worktree archive dialog
    // which queues deletion of the actual git worktree
    try {
      const result = await window.electronAPI.invoke('worktree:get', loop.worktreeId);
      if (!result.success || !result.worktree) {
        console.error('[SessionHistory] Failed to get worktree for super loop:', result.error);
        return;
      }
      const wt = result.worktree;
      const autoArchived = await showArchiveWorktreeDialog({
        worktreeId: wt.id,
        worktreeName: wt.displayName || wt.name || wt.path?.split('/').pop() || 'worktree',
        worktreePath: wt.path,
        workspacePath,
      });
      if (autoArchived) {
        cleanupAfterWorktreeArchive(wt.id);
      }
    } catch (error) {
      console.error('[SessionHistory] Failed to archive super loop:', error);
    }
  };

  const handleSuperLoopRename = (loopId: string, newName: string) => {
    handleSuperLoopUpdate(loopId, { title: newName });
  };

  const handleSuperLoopPinToggle = (loopId: string, isPinned: boolean) => {
    handleSuperLoopUpdate(loopId, { isPinned });
  };

  const toggleSortDropdown = () => {
    setSortDropdownOpen(!sortDropdownOpen);
  };

  const selectSortOption = (option: SessionListSortOrder) => {
    if (option === 'manual' && sortBy !== 'manual') {
      // A saved order is restored; with none, the order on screen becomes it.
      const shown: string[] = [];
      for (const entry of flatVirtuosoItems) {
        if (entry.kind === 'item') shown.push(unifiedItemId(entry.item));
        else if (entry.kind === 'tree-row') shown.push(entry.row.node.session.id);
      }
      // Switch once the saved order (possibly another window's) is in place.
      setSortDropdownOpen(false);
      void updateManualOrder((saved) => seedManualOrder(saved, shown)).finally(() => setSortBy('manual'));
      return;
    }
    setSortBy(option);
    setSortDropdownOpen(false);
  };

  const sortButtonIcon = sortBy === 'manual' ? (
    <svg width="14" height="14" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <g fill="currentColor"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></g>
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M8 2V14M8 14L4 10M8 14L12 10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  );
  const manualSortOption = (
    <button
      className={`session-history-sort-option session-history-sort-manual flex items-center justify-between w-full px-3 py-2 text-[13px] border-none text-[var(--nim-text)] cursor-pointer transition-colors duration-150 text-left gap-2 hover:bg-[var(--nim-bg-hover)] [&>span]:flex-1 [&_svg]:shrink-0 [&_svg]:text-[var(--nim-primary)] ${sortBy === 'manual' ? 'bg-[var(--nim-bg-selected)] font-medium' : ''}`}
      onClick={() => selectSortOption('manual')}
      data-testid="session-list-sort-manual"
    >
      <span>Manual</span>
      {sortBy === 'manual' && (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
      )}
    </button>
  );

  const toggleNewDropdown = () => {
    newDropdownMenu.setIsOpen(!newDropdownMenu.isOpen);
  };

  // Open the worktree picker modal. It drives creation by calling
  // onNewWorktreeSession({ baseBranch, name }).
  const openWorktreeBaseBranchPicker = () => {
    if (isNotGitRepo || !onNewWorktreeSession) return;
    newDropdownMenu.setIsOpen(false);
    setWorktreeBaseBranchPickerOpen(true);
  };

  // Publish the session variants for the title bar's left create control. The
  // gating (git availability, alpha flags) stays here with the handlers it
  // guards; the bar only renders what this hands it.
  const setTitleBarCreateMenu = useSetAtom(setTitleBarCreateMenuAtom);
  // Handlers go through a ref and the effect depends only on primitives.
  // Depending on the callbacks directly re-published on every render --
  // openWorktreeBaseBranchPicker closes over useFloatingMenu's return value,
  // which is a fresh object each time -- and writing the atom re-rendered App,
  // which re-rendered this, which republished: "Maximum update depth exceeded".
  const createHandlersRef = useRef({
    onNewSession,
    onNewWorkstream,
    onNewBlitz,
    onNewTerminal,
    openWorktreeBaseBranchPicker,
    openSuperLoopDialog,
    handleNewMetaAgent,
  });
  createHandlersRef.current = {
    onNewSession,
    onNewWorkstream,
    onNewBlitz,
    onNewTerminal,
    openWorktreeBaseBranchPicker,
    openSuperLoopDialog,
    handleNewMetaAgent,
  };

  const hasWorktreeOption = Boolean(onNewWorktreeSession);
  const hasBlitzOption = Boolean(onNewBlitz);
  const hasTerminalOption = Boolean(onNewTerminal);

  useEffect(() => {
    const items: TitleBarCreateMenuItem[] = [{
      id: 'workstream',
      label: 'New Workstream',
      icon: 'create_new_folder',
      testId: 'new-workstream-button',
      onSelect: () => createHandlersRef.current.onNewWorkstream(),
    }];
    if (hasWorktreeOption) {
      items.push({
        id: 'worktree',
        label: 'New Worktree',
        icon: 'account_tree',
        testId: 'new-worktree-session-button',
        trailing: getShortcutDisplay(KeyboardShortcuts.window.newWorktree),
        disabled: isNotGitRepo,
        disabledReason: 'Worktrees require a git repository',
        onSelect: () => createHandlersRef.current.openWorktreeBaseBranchPicker(),
      });
    }
    if (hasBlitzOption) {
      items.push({
        id: 'blitz',
        label: 'New Blitz',
        icon: 'bolt',
        testId: 'new-blitz-button',
        disabled: isNotGitRepo,
        disabledReason: 'Blitz requires a git repository',
        onSelect: () => createHandlersRef.current.onNewBlitz?.(),
      });
    }
    if (hasTerminalOption) {
      items.push({
        id: 'terminal',
        label: 'New Terminal',
        icon: 'terminal',
        testId: 'new-terminal-button',
        onSelect: () => createHandlersRef.current.onNewTerminal?.(),
      });
    }
    if (isSuperLoopsAvailable) {
      items.push({
        id: 'super-loop',
        label: 'New Super Loop',
        icon: 'all_inclusive',
        testId: 'new-super-loop-button',
        disabled: isNotGitRepo,
        disabledReason: 'Super Loops require a git repository',
        onSelect: () => createHandlersRef.current.openSuperLoopDialog(),
      });
    }
    if (isMetaAgentEnabled) {
      items.push({
        id: 'meta-agent',
        label: 'New Meta Agent',
        icon: 'hub',
        testId: 'new-meta-agent-button',
        onSelect: () => { void createHandlersRef.current.handleNewMetaAgent(); },
      });
    }

    setTitleBarCreateMenu('agent', {
      mode: 'agent',
      menuTestId: 'new-dropdown-button',
      primaryTrailing: getShortcutDisplay(KeyboardShortcuts.file.newSession),
      items: selectedRemoteHost ? items.map(item => ({...item, disabled: true, disabledReason: 'This operation is not available on the selected remote machine.'})) : items,
      destination: selectedRemoteHost ? 'Selected remote machine' : null,
      onPrimary: () => createHandlersRef.current.onNewSession?.(),
    });
    return () => setTitleBarCreateMenu('agent', null);
  }, [
    setTitleBarCreateMenu,
    selectedRemoteHost,
    hasWorktreeOption,
    hasBlitzOption,
    hasTerminalOption,
    isSuperLoopsAvailable,
    isMetaAgentEnabled,
    isNotGitRepo,
  ]);

  // Handle new button click - if only one option available, trigger it directly
  const handleNewButtonClick = () => {
    // Count the atom-gated alpha items (Meta Agent, Super Loop) alongside the
    // prop callbacks so enabling an alpha feature opens the dropdown instead of
    // firing New Session directly. Without this, standard mode never shows the
    // menu even when alpha options are available.
    const availableOptions = [
      onNewSession,
      onNewWorktreeSession,
      onNewBlitz,
      onNewTerminal,
      isSuperLoopsAvailable || null,
      isMetaAgentEnabled || null,
    ].filter(Boolean);
    if (availableOptions.length === 1) {
      // Only one option available, trigger it directly. `onNewSession` is
      // always defined (it dispatches the create-new-session action atom),
      // so it wins by default; the worktree/terminal branches stay for the
      // future case where `onNewSession` is gated.
      onNewSession();
    } else {
      // Multiple options, show dropdown
      toggleNewDropdown();
    }
  };

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (sortDropdownOpen && !target.closest('.session-history-sort-dropdown')) {
        setSortDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [sortDropdownOpen]);

  // One pass over the registry: each session's tree root, and the non-root members of
  // each tree. Scanning the registry once per workstream was quadratic in session count.
  const sessionTreeIndex = useMemo(() => {
    const rootOf = new Map<string, string>();
    const membersByRoot = new Map<string, SessionItem[]>();
    for (const session of sessionRegistry.values()) {
      const rootId = sessionTreeRootId(session.id, sessionRegistry);
      rootOf.set(session.id, rootId);
      if (rootId === session.id) continue;
      const members = membersByRoot.get(rootId);
      if (members) members.push(session);
      else membersByRoot.set(rootId, [session]);
    }
    return { rootOf, membersByRoot };
  }, [sessionRegistry]);

  // Group worktree sessions by worktreeId and compute worktree timestamps
  const worktreeGroupsData = useMemo(() => {
    const groups = new Map<string, { sessions: SessionItem[]; timestamp: number }>();
    const allowedRoots = new Set(sessions.map(session => session.id));
    for (const session of sessionRegistry.values()) {
      if (!allowedRoots.has(sessionTreeIndex.rootOf.get(session.id) ?? session.id)) continue;
      if (!showArchived && session.isArchived) continue;
      if (session.worktreeId) {
        const existing = groups.get(session.worktreeId);
        if (existing) {
          existing.sessions.push(session);
          // For 'updated', track the latest session update. For 'created', we'll use worktree.createdAt later
          if (timeSortBy === 'updated') {
            const sessionTimestamp = getDisplayedOrderTimestamp(session);
            existing.timestamp = Math.max(existing.timestamp, sessionTimestamp);
          }
        } else {
          // Initial timestamp (will be replaced with worktree.createdAt for 'created' sort)
          const initialTimestamp = timeSortBy === 'updated' ? getDisplayedOrderTimestamp(session) : 0;
          groups.set(session.worktreeId, { sessions: [session], timestamp: initialTimestamp });
        }
      }
    }

    return groups;
  }, [sessions, timeSortBy, sessionRegistry, sessionTreeIndex, showArchived, getDisplayedOrderTimestamp]);

  // Get all worktree IDs for batch fetching
  const sortedWorktreeIds = useMemo(() => {
    return Array.from(worktreeGroupsData.keys());
  }, [worktreeGroupsData]);

  // Build unified time-grouped data with both sessions and worktrees interleaved
  const groupedItems = useMemo(() => {
    const timestampField = timeSortBy === 'updated' ? 'updatedAt' : 'createdAt';
    const items: UnifiedListItem[] = [];
    const pinnedItems: UnifiedListItem[] = [];
    // Add regular sessions and workstreams (those without worktreeId)
    for (const session of sessions) {
      // Skip blitz sessions - they're rendered via BlitzGroup, not as individual items
      if (session.sessionType === 'blitz') continue;

      if (!session.worktreeId) {
        // A tree row: it has children, or it is a workstream container (even empty).
        const isWorkstream = rendersAsSessionTree(session);
        if (isWorkstream) {
          // Create workstream item with cached children (or empty array if not loaded yet)
          const cachedChildren = (sessionTreeIndex.membersByRoot.get(session.id) ?? []).filter(child => showArchived || !child.isArchived);

          // For workstreams, use the maximum updatedAt from all children for sorting
          // This ensures workstreams appear based on their most recent activity
          let timestamp: number;
          if (timestampField === 'updatedAt' && cachedChildren.length > 0) {
            timestamp = Math.max(getDisplayedOrderTimestamp(session), ...cachedChildren.map(child => getDisplayedOrderTimestamp(child)));
          } else {
            timestamp = timestampField === 'updatedAt' ? getDisplayedOrderTimestamp(session) : session.createdAt;
          }

          const rank = Math.min(
            getDisplayedOrderRank(session.id),
            ...cachedChildren.map(child => getDisplayedOrderRank(child.id)),
          );
          const item = { type: 'workstream' as const, session, sessions: cachedChildren, timestamp, rank };

          if (session.isPinned) {
            pinnedItems.push(item);
          } else {
            items.push(item);
          }
        } else {
          const timestamp = timestampField === 'updatedAt' ? getDisplayedOrderTimestamp(session) : session.createdAt;
          // Regular session
          const item = { type: 'session' as const, session, timestamp, rank: getDisplayedOrderRank(session.id) };

          if (session.isPinned) {
            pinnedItems.push(item);
          } else {
            items.push(item);
          }
        }
      }
    }

    // Exclude worktrees that belong to Super Loops - those are rendered via SuperLoopGroup
    const superLoopWorktreeIds = new Set(superLoops.map(loop => loop.worktreeId));

    // Group blitz worktrees by blitz parent session ID, keep standalone worktrees separate
    const blitzWorktrees = new Map<string, { worktreeId: string; sessions: SessionItem[] }[]>();
    const standaloneWorktrees: [string, { sessions: SessionItem[]; timestamp: number }][] = [];

    for (const [worktreeId, data] of worktreeGroupsData) {
      // Skip worktrees that belong to Super Loops
      if (superLoopWorktreeIds.has(worktreeId)) {
        continue;
      }



      // Check if any session in this worktree has a parentSessionId pointing to a blitz session
      const blitzParentId = data.sessions.find(s => s.parentSessionId && blitzCache.has(s.parentSessionId))?.parentSessionId;
      if (blitzParentId) {
        // This worktree belongs to a blitz
        const existing = blitzWorktrees.get(blitzParentId) || [];
        existing.push({ worktreeId, sessions: data.sessions });
        blitzWorktrees.set(blitzParentId, existing);
      } else {
        standaloneWorktrees.push([worktreeId, data]);
      }
    }

    // Also pick up blitz children that have no worktreeId (e.g., analysis sessions)
    for (const session of sessions) {
      if (session.sessionType === 'blitz') continue; // Skip blitz parent
      if (session.worktreeId) continue; // Already handled via worktreeGroupsData
      if (!session.parentSessionId) continue;
      if (!blitzCache.has(session.parentSessionId)) continue;

      const blitzId = session.parentSessionId;
      const existing = blitzWorktrees.get(blitzId) || [];
      existing.push({ worktreeId: `analysis-${session.id}`, sessions: [session] });
      blitzWorktrees.set(blitzId, existing);
    }

    // Sort blitz worktrees by creation time (oldest first) for stable ordering
    for (const worktrees of blitzWorktrees.values()) {
      worktrees.sort((a, b) => {
        const aMin = Math.min(...a.sessions.map(s => s.createdAt));
        const bMin = Math.min(...b.sessions.map(s => s.createdAt));
        return aMin - bMin;
      });
    }

    // Add blitz groups (skip archived blitzes when not showing archived)
    for (const [blitzId, worktrees] of blitzWorktrees) {
      const blitzData = blitzCache.get(blitzId);
      if (!showArchived && blitzData?.isArchived) continue;

      // Use the most recent session timestamp for the blitz group
      const allSessions = worktrees.flatMap(w => w.sessions);
      let timestamp = Math.max(...allSessions.map(s =>
        timestampField === 'updatedAt' ? getDisplayedOrderTimestamp(s) : s.createdAt
      ));
      if (timeSortBy === 'created' && blitzData?.createdAt) {
        timestamp = blitzData.createdAt;
      }

      const rank = Math.min(...allSessions.map(s => getDisplayedOrderRank(s.id)));
      const item = { type: 'blitz' as const, blitzId, worktrees, timestamp, rank };

      if (blitzData?.isPinned) {
        pinnedItems.push(item);
      } else {
        items.push(item);
      }
    }

    // Add standalone worktree groups as single items (only if they have 2+ sessions)
    // Single-session worktrees are displayed as flat session items
    for (const [worktreeId, data] of standaloneWorktrees) {
      if (data.sessions.length === 1) {
        // Single session in worktree - display as a regular session item (flat, not grouped)
        // but with the worktree icon to indicate it's a worktree session
        const session = data.sessions[0];
        const timestamp = timestampField === 'updatedAt' ? getDisplayedOrderTimestamp(session) : session.createdAt;
        const item = {
          type: 'session' as const,
          session,
          timestamp,
          rank: getDisplayedOrderRank(session.id),
          isWorktreeSession: true
        };

        if (session.isPinned) {
          pinnedItems.push(item);
        } else {
          items.push(item);
        }
      } else {
        // Multiple sessions in worktree - display as a worktree group hierarchy
        // For 'created' sort, use the worktree's actual creation time, not the latest session time
        let timestamp = data.timestamp;
        if (timeSortBy === 'created') {
          const worktreeData = worktreeCache.get(worktreeId);
          timestamp = worktreeData?.createdAt || 0;
        }
        const rank = Math.min(...data.sessions.map(s => getDisplayedOrderRank(s.id)));
        const item = { type: 'worktree' as const, worktreeId, sessions: data.sessions, timestamp, rank };

        const worktreeData = worktreeCache.get(worktreeId);
        if (worktreeData?.isPinned) {
          pinnedItems.push(item);
        } else {
          items.push(item);
        }
      }
    }

    // Add Super Loops as grouped items
    for (const loop of superLoops) {
      const timestamp = timestampField === 'updatedAt' ? loop.updatedAt : loop.createdAt;
      const loopSessions = worktreeGroupsData.get(loop.worktreeId)?.sessions ?? [];
      const rank = loopSessions.length > 0
        ? Math.min(...loopSessions.map(session => getDisplayedOrderRank(session.id)))
        : Number.MAX_SAFE_INTEGER;
      const item = { type: 'superLoop' as const, loop, timestamp, rank };
      if (loop.isPinned) {
        pinnedItems.push(item);
      } else {
        items.push(item);
      }
    }

    // Group non-pinned items into time buckets
    const groups: Record<TimeGroupKey, UnifiedListItem[]> = {
      'Today': [],
      'Yesterday': [],
      'This Week': [],
      'Last Week': [],
      'This Month': [],
      'Last Month': [],
      'Older': []
    };

    if (sortBy === 'manual') {
      // Pinned, then one group in the saved order; new rows (not saved yet) on top.
      const ranks = manualOrderRanks(manualOrder);
      const compareManual = (a: UnifiedListItem, b: UnifiedListItem) =>
        compareManualOrder(ranks, { id: unifiedItemId(a), createdAt: a.timestamp }, { id: unifiedItemId(b), createdAt: b.timestamp });
      pinnedItems.sort(compareManual);
      items.sort(compareManual);
      const manualResult: Record<string, UnifiedListItem[]> = {};
      if (pinnedItems.length > 0) manualResult['Pinned'] = pinnedItems;
      if (items.length > 0) manualResult[MANUAL_GROUP_KEY] = items;
      return manualResult as Record<SessionListGroupKey, UnifiedListItem[]>;
    }

    for (const item of items) {
      const groupKey = getTimeGroupKey(item.timestamp);
      groups[groupKey].push(item);
    }

    // Sort items within each group by timestamp (newest first)
    for (const groupKey of Object.keys(groups) as TimeGroupKey[]) {
      groups[groupKey].sort(compareUnifiedItems);
    }

    // Sort pinned items by timestamp (newest first)
    pinnedItems.sort(compareUnifiedItems);

    // Build pinned and time groups
    const result: Record<string, UnifiedListItem[]> = {};

    // Meta-agent sessions always appear at the very top


    // If we have pinned items, add them as a "Pinned" group
    if (pinnedItems.length > 0) {
      result['Pinned'] = pinnedItems;
    }

    // Add time-based groups
    for (const [groupKey, groupItems] of Object.entries(groups)) {
      if (groupItems.length > 0) {
        result[groupKey] = groupItems;
      }
    }

    return result as Record<SessionListGroupKey, UnifiedListItem[]>;
  }, [sessions, worktreeGroupsData, timeSortBy, sortBy, manualOrder, worktreeCache, workstreamChildrenCache, sessionTreeIndex, blitzCache, superLoops, showArchived, isMetaAgentEnabled, getDisplayedOrderRank, getDisplayedOrderTimestamp, compareSessionOrder, compareUnifiedItems]);

  const groupKeys = useMemo(
    () => Object.keys(groupedItems) as SessionListGroupKey[],
    [groupedItems],
  );

  // Flatten groups and their visible items into a single array for Virtuoso.
  // Group headers are included as items; collapsed groups omit their children.
  // Workstream trees are flattened to one Virtuoso item per visible row.
  type FlatVirtuosoItem =
    | { kind: 'group-header'; key: string; groupKey: string; itemCount: number; isExpanded: boolean }
    | { kind: 'item'; key: string; groupKey: string; item: UnifiedListItem }
    | { kind: 'tree-row'; key: string; groupKey: string; row: VisibleSessionTreeRow };

  const workstreamTrees = useMemo(() => {
    const trees: { key: string; rows: SessionItem[] }[] = [];
    for (const groupKey of groupKeys) {
      if (collapsedGroups.includes(groupKey)) continue;
      for (const item of groupedItems[groupKey]) {
        if (item.type !== 'workstream') continue;
        const root = sessionRegistry.get(item.session.id) ?? item.session;
        trees.push({ key: item.session.id, rows: [root, ...item.sessions] });
      }
    }
    return trees;
  }, [groupKeys, groupedItems, collapsedGroups, sessionRegistry]);
  const workstreamTreeRows = useVisibleSessionTreeRows(workstreamTrees, activeSessionId, workspacePath);

  // Every parent with children in the list, expanded or not, for Collapse all / Expand all.
  const allTreeParentIds = useMemo(() => {
    const ids: string[] = [];
    for (const groupKey of groupKeys) {
      for (const item of groupedItems[groupKey]) {
        if (item.type === 'workstream') {
          const root = sessionRegistry.get(item.session.id) ?? item.session;
          ids.push(...treeParentIds([root, ...item.sessions]));
        } else if (item.type === 'worktree') {
          ids.push(...treeParentIds(item.sessions));
        }
      }
    }
    return ids;
  }, [groupKeys, groupedItems, sessionRegistry]);
  const setTreeExpandedFor = useSetAtom(setTreeExpandedForAtom);
  const setAllTreesExpanded = useCallback((expanded: boolean) => {
    const next = bulkTreeExpand(allTreeParentIds, store.get(sessionTreeSearchExpandAtom), expanded);
    setTreeExpandedFor({ ids: next.persistIds, expanded });
    setSearchExpand(next.overrides);
  }, [setTreeExpandedFor, setSearchExpand, allTreeParentIds]);

  const flatVirtuosoItems = useMemo(() => {
    const flat: FlatVirtuosoItem[] = [];
    for (const groupKey of groupKeys) {
      const items = groupedItems[groupKey];
      const isExpanded = !collapsedGroups.includes(groupKey);
      flat.push({ kind: 'group-header', key: `group:${groupKey}`, groupKey, itemCount: items.length, isExpanded });
      if (isExpanded) {
        for (const item of items) {
          if (item.type === 'workstream') {
            for (const row of workstreamTreeRows.get(item.session.id) ?? []) {
              flat.push({ kind: 'tree-row', key: `tree:${row.node.session.id}`, groupKey, row });
            }
            continue;
          }
          flat.push({ kind: 'item', key: `${item.type}:${unifiedItemId(item)}`, groupKey, item });
        }
      }
    }
    return flat;
  }, [groupKeys, groupedItems, collapsedGroups, workstreamTreeRows]);

  // Keep visual order ref in sync with the flattened list for shift-click range selection.
  // Must include ALL visible session IDs in exact visual order -- including sessions nested
  // inside worktree, workstream, blitz, superLoop groups.
  visualOrderRef.current = () => {
    const ids: string[] = [];
    const treeOrder = (rows: SessionItem[]) => visibleSessionTreeIds(rows.map(row => ({...row, updatedAt: Math.max(row.updatedAt, workspaceTurnActivity.get(row.id) ?? 0)})), node =>
      readTreeExpanded(store.get, { id: node.session.id, ids: node.ids }, activeSessionId)
    );
    for (const entry of flatVirtuosoItems) {
      if (entry.kind === 'tree-row') {
        ids.push(entry.row.node.session.id);
        continue;
      }
      if (entry.kind !== 'item') continue;
      const item = entry.item;
      switch (item.type) {
        case 'session':
          ids.push(item.session.id);
          break;
        case 'workstream':
          break;
        case 'worktree':
          if (!collapsedGroups.includes(`worktree:${item.worktreeId}`)) ids.push(...treeOrder(item.sessions));
          break;
        case 'blitz':
          for (const wt of item.worktrees) {
            for (const s of wt.sessions) ids.push(s.id);
          }
          break;
        case 'superLoop': {
          // SuperLoop wraps a worktree -- get its sessions from worktreeGroupsData
          const loopSessions = worktreeGroupsData.get(item.loop.worktreeId);
          if (loopSessions) {
            for (const s of loopSessions.sessions) ids.push(s.id);
          }
          break;
        }

      }
    }
    // console.log('[SessionHistory] visualOrderRef updated:', ids.length, 'session IDs (from', flatVirtuosoItems.filter(e => e.kind === 'item').length, 'items). First 5:', ids.slice(0, 5).map(id => id.slice(0, 8)));
    return ids;
  };

  // Ref for Virtuoso to support scroll-to-active
  const virtuosoRef = useRef<VirtuosoHandle>(null);

  // Batch fetch all worktree data when sortedWorktreeIds changes (prevents N+1 query problem)
  useEffect(() => {
    const missingWorktreeIds = sortedWorktreeIds.filter(id => !worktreeCache.has(id));

    if (missingWorktreeIds.length === 0) {
      return;
    }

    const fetchBatch = async () => {
      try {
        const result = await window.electronAPI.invoke('worktree:get-batch', missingWorktreeIds);

        if (result.success && result.worktrees) {
          // Update cache with all fetched worktrees at once
          setWorktreeCache(prev => {
            const updated = new Map(prev);
            for (const [worktreeId, worktreeData] of Object.entries(result.worktrees)) {
              updated.set(worktreeId, worktreeData as WorktreeWithStatus);
            }
            return updated;
          });
        }
      } catch (err) {
        console.error('[SessionHistory] Failed to batch fetch worktrees:', err);
      }
    };

    fetchBatch();
  }, [sortedWorktreeIds, worktreeCache]);

  // Fetch blitz sessions (ai_sessions with session_type='blitz') for this workspace
  const fetchBlitzes = useCallback(async () => {
    if (!workspacePath) return;
    try {
      const result = await window.electronAPI.invoke('blitz:list', workspacePath);
      if (result.success && result.blitzes) {
        setBlitzCache(prev => {
          const updated = new Map(prev);
          for (const blitz of result.blitzes) {
            updated.set(blitz.id, {
              id: blitz.id,
              prompt: blitz.prompt,
              displayName: blitz.displayName,
              isPinned: blitz.isPinned,
              isArchived: blitz.isArchived,
              createdAt: blitz.createdAt,
            });
          }
          return updated;
        });
      }
    } catch (err) {
      console.error('[SessionHistory] Failed to fetch blitzes:', err);
    }
  }, [workspacePath]);

  // Initial fetch on workspace change.
  useEffect(() => {
    if (!workspacePath) return;
    fetchBlitzes();
  }, [workspacePath, fetchBlitzes]);

  // Re-fetch when a `blitz:created` event arrives for this workspace. The
  // IPC event is handled centrally in store/listeners/blitzListeners.ts which
  // writes blitzCreatedAtom; we skip the initial-mount value so we don't
  // double-fetch alongside the effect above.
  const blitzCreated = useAtomValue(blitzCreatedAtom);
  const initialBlitzCreatedRef = useRef(blitzCreated);
  useEffect(() => {
    if (!workspacePath) return;
    if (blitzCreated === initialBlitzCreatedRef.current) return;
    if (!blitzCreated || blitzCreated.payload.workspacePath !== workspacePath) return;
    fetchBlitzes();
  }, [blitzCreated, workspacePath, fetchBlitzes]);

  // Fetch children for expanded workstreams.
  //
  // No `isMounted` short-circuit on purpose: pendingWorkstreamChildrenFetchesRef
  // already dedupes concurrent fetches for the same sessionId, and setState
  // on an actually-unmounted component is a no-op in React 18+.
  //
  // We deliberately do NOT subscribe to `sessionRegistry` or
  // `workstreamChildrenCache` in this effect's deps. Both atoms / state
  // values churn frequently from unrelated activity (streamed messages,
  // status indicators) and putting them in deps formed a self-trigger
  // loop: setCache -> dep change -> effect re-runs -> set... etc.
  //
  // Instead we read them via refs (`workstreamChildrenCacheRef`) and
  // `store.get(sessionRegistryAtom)`. The effect now only re-runs on
  // structural changes -- when the workstream `sessions` list, the
  // `collapsedGroups` user preference, the workspace, or the archive
  // filter change -- which is what actually matters for "do we need to
  // fetch more children right now".
  useEffect(() => {
    const cache = workstreamChildrenCacheRef.current;
    const registrySnapshot = store.get(sessionRegistryAtom);
    const registryDescendants = countRegistryDescendants(registrySnapshot);

    // Find workstream sessions whose subtree is not already in the registry
    const workstreamSessionsNeedingFetch = sessions.filter(s =>
      (s.childCount ?? 0) > 0 &&
      !pendingWorkstreamChildrenFetchesRef.current.has(s.id) &&
      workstreamChildrenNeedRefresh(
        cache.get(s.id),
        s.descendantCount ?? s.childCount ?? 0,
        registrySnapshot,
        registryDescendants.get(s.id),
        workstreamChildrenFetchedForRef.current.get(`${s.id}|${showArchived}`),
      )
    );

    if (workstreamSessionsNeedingFetch.length === 0) {
      return;
    }

    const fetchChildren = async () => {
      const sessionIds = workstreamSessionsNeedingFetch.map(session => session.id);
      sessionIds.forEach(sessionId => pendingWorkstreamChildrenFetchesRef.current.add(sessionId));

      try {
        // At most four in flight: an unbounded burst queued dozens of calls
        // behind the database worker and stalled sessions:list for seconds.
        const fetchOne = async (session: SessionItem) => {
            try {
              const result = await window.electronAPI.invoke(
                'sessions:list-children',
                session.id,
                workspacePath,
                { includeArchived: showArchived, includeUncommittedCounts: false }
              );
              if (!result.success || !Array.isArray(result.children)) {
                return null;
              }

              const children: SessionItem[] = result.children.map((c: any) => ({
                id: c.id,
                title: c.title || 'Untitled Session',
                createdAt: c.createdAt,
                updatedAt: c.updatedAt,
                provider: c.provider || 'claude',
                model: c.model,
                sessionType: c.sessionType || 'session',
                mode: c.mode || null,
                messageCount: c.messageCount || 0,
                workspaceId: workspacePath,
                isArchived: c.isArchived || false,
                isPinned: c.isPinned || false,
                worktreeId: c.worktreeId || null,
                parentSessionId: c.parentSessionId || null,
                childCount: c.childCount || 0,
                descendantCount: c.descendantCount || 0,
                createdBySessionId: c.createdBySessionId || null,
                uncommittedCount: store.get(sessionRegistryAtom).get(c.id)?.uncommittedCount ?? c.uncommittedCount ?? 0,
                // Metadata fields for TrackerPanel and kanban
                ...(c.phase && { phase: c.phase }),
                ...(c.tags && { tags: c.tags }),
                ...(c.linkedTrackerItemIds && { linkedTrackerItemIds: c.linkedTrackerItemIds }),
              }));

              workstreamChildrenFetchedForRef.current.set(`${session.id}|${showArchived}`, session.descendantCount ?? session.childCount ?? 0);
              return { sessionId: session.id, children };
            } catch (err) {
              console.error(`[SessionHistory] Failed to fetch children for workstream ${session.id}:`, err);
              return null;
            }
        };
        const results: Array<{ sessionId: string; children: SessionItem[] } | null> = [];
        const queue = [...workstreamSessionsNeedingFetch];
        await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
          for (let next = queue.shift(); next; next = queue.shift()) results.push(await fetchOne(next));
        }));

        const successfulResults = results.filter((result): result is { sessionId: string; children: SessionItem[] } => result !== null);
        if (successfulResults.length === 0) {
          return;
        }

        setWorkstreamChildrenCache(prev => {
          const updated = new Map(prev);
          for (const result of successfulResults) {
            updated.set(result.sessionId, result.children);
          }
          return updated;
        });

        // Only mutate the registry atom for children that are genuinely
        // missing. The other paths (sessions:list, session-updated) already
        // keep existing entries in sync, and unconditionally re-setting the
        // atom Map every fetch makes every subscriber re-render -- which
        // brought the renderer back into a re-render loop here.
        // GitHub #1887: a fetch for a project this window has since left must
        // not add that project's sessions to the shared registry.
        if (store.get(activeWorkspacePathAtom) !== workspacePath) return;
        const currentRegistry = store.get(sessionRegistryAtom);
        let nextRegistry: Map<string, SessionMeta> | null = null;
        for (const result of successfulResults) {
          for (const child of result.children) {
            if (!currentRegistry.has(child.id)) {
              if (!nextRegistry) nextRegistry = new Map(currentRegistry);
              nextRegistry.set(child.id, child);
            }
          }
        }
        if (nextRegistry) {
          store.set(sessionRegistryAtom, nextRegistry);
        }
      } finally {
        sessionIds.forEach(sessionId => pendingWorkstreamChildrenFetchesRef.current.delete(sessionId));
      }
    };

    fetchChildren();
    // NOTE: `workstreamChildrenCache` and `sessionRegistry` are intentionally
    // omitted from deps — they're read via refs / store.get inside the
    // effect. Including them caused a self-trigger loop (this effect both
    // sets the cache and writes the registry atom).
  }, [sessions, collapsedGroups, workspacePath, showArchived]);

  if (loading) {
    return (
      <div className="session-history flex flex-col h-full bg-[var(--nim-bg)] overflow-hidden">
        <div className="workspace-color-accent h-[3px] w-full opacity-90 shrink-0" style={{ backgroundColor: workspaceColor }} />
        <WorkspaceSummaryHeader showMachineSelector
          workspacePath={workspacePath}
          workspaceName={workspaceName}
          showAccent={false}
          actions={
            <>
            {onOpenQuickSearch && (
              <HelpTooltip testId="session-quick-search-button">
                <button
                  className="session-history-search-button flex items-center justify-center p-1.5 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded text-[var(--nim-text)] cursor-pointer transition-colors duration-150 shrink-0 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] active:bg-[var(--nim-bg-tertiary)] [&_svg]:block"
                  data-testid="session-quick-search-button"
                  onClick={onOpenQuickSearch}
                  aria-label="Search sessions"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5"/>
                    <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </button>
              </HelpTooltip>
            )}
            {onImportSessions && (
              <button
                className="session-history-import-button flex items-center justify-center p-1.5 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded text-[var(--nim-text)] cursor-pointer transition-colors duration-150 shrink-0 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] active:bg-[var(--nim-bg-tertiary)] [&_svg]:block"
                data-testid="import-sessions-button"
                onClick={onImportSessions}
                title="Import Claude Agent sessions"
                aria-label="Import sessions"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M13.5 8.5V12.5C13.5 13.0523 13.0523 13.5 12.5 13.5H3.5C2.94772 13.5 2.5 13.0523 2.5 12.5V8.5M8 2.5V10.5M8 10.5L5.5 8M8 10.5L10.5 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
            )}
            </>
          }
        />
        <div className="session-history-section-label px-3 py-1.5 text-[11px] font-semibold text-[var(--nim-text-faint)] uppercase tracking-wider border-b border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] shrink-0">Agent Sessions</div>
        <div className="session-history-search px-3 py-2 border-b border-[var(--nim-border)] shrink-0 relative">
          <input
            type="text"
            className="session-history-search-input nim-input w-full pl-3 pr-9 py-2 text-[13px] text-[var(--nim-text)] bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded outline-none transition-colors duration-150 placeholder:text-[var(--nim-text-faint)] focus:border-[var(--nim-primary)] focus:bg-[var(--nim-bg)]"
            placeholder="Search sessions..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search sessions"
          />
          {searchQuery && (
            <button
              type="button"
              className="session-history-search-clear absolute right-5 top-1/2 -translate-y-1/2 flex items-center justify-center w-5 h-5 rounded text-[var(--nim-text-muted)] bg-transparent border-none cursor-pointer transition-colors duration-150 hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              title="Clear search"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
            </button>
          )}
        </div>
        <div className="session-history-filters flex items-center px-3 py-2 border-b border-[var(--nim-border)] gap-1.5 shrink-0">
          <div className="session-history-sort-dropdown ml-auto relative">
            <button
              className={`session-history-sort-button flex items-center justify-center px-1.5 py-1 text-xs rounded border bg-[var(--nim-bg-secondary)] cursor-pointer transition-all duration-150 outline-none hover:bg-[var(--nim-bg-tertiary)] hover:border-[var(--nim-primary)] hover:text-[var(--nim-text)] [&_svg]:block ${sortBy === 'manual' ? 'border-[var(--nim-primary)] text-[var(--nim-primary)]' : 'border-[var(--nim-border)] text-[var(--nim-text-muted)]'}`}
              onClick={toggleSortDropdown}
              title={`Sorted by: ${SORT_LABELS[sortBy]}`}
              aria-label="Sort sessions"
            >
              {sortButtonIcon}
            </button>
            {sortDropdownOpen && (
              <div className="session-history-sort-menu absolute top-[calc(100%+4px)] right-0 min-w-[140px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded overflow-hidden z-[100] shadow-[0_4px_12px_rgba(0,0,0,0.15)]">
                <button
                  className={`session-history-sort-option flex items-center justify-between w-full px-3 py-2 text-[13px] border-none text-[var(--nim-text)] cursor-pointer transition-colors duration-150 text-left gap-2 hover:bg-[var(--nim-bg-hover)] [&>span]:flex-1 [&_svg]:shrink-0 [&_svg]:text-[var(--nim-primary)] ${sortBy === 'updated' ? 'bg-[var(--nim-bg-selected)] font-medium' : ''}`}
                  onClick={() => selectSortOption('updated')}
                >
                  <span>Last Updated</span>
                  {sortBy === 'updated' && (
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                      <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  )}
                </button>
                <button
                  className={`session-history-sort-option flex items-center justify-between w-full px-3 py-2 text-[13px] border-none text-[var(--nim-text)] cursor-pointer transition-colors duration-150 text-left gap-2 hover:bg-[var(--nim-bg-hover)] [&>span]:flex-1 [&_svg]:shrink-0 [&_svg]:text-[var(--nim-primary)] ${sortBy === 'created' ? 'bg-[var(--nim-bg-selected)] font-medium' : ''}`}
                  onClick={() => selectSortOption('created')}
                >
                  <span>Created</span>
                  {sortBy === 'created' && (
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                      <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  )}
                </button>
                {manualSortOption}
              </div>
            )}
          </div>
        </div>
        <div className="session-history-loading flex flex-col items-center justify-center px-4 py-8 text-center text-[var(--nim-text-faint)] text-[13px]">
          <span>Searching sessions...</span>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="session-history flex flex-col h-full bg-[var(--nim-bg)] overflow-hidden">
        <div className="workspace-color-accent h-[3px] w-full opacity-90 shrink-0" style={{ backgroundColor: workspaceColor }} />
        <WorkspaceSummaryHeader showMachineSelector
          workspacePath={workspacePath}
          workspaceName={workspaceName}
          showAccent={false}
          actions={
            <>
            </>
          }
        />
        <div className="session-history-section-label px-3 py-1.5 text-[11px] font-semibold text-[var(--nim-text-faint)] uppercase tracking-wider border-b border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] shrink-0">Agent Sessions</div>
        <div className="session-history-error flex flex-col items-center justify-center px-4 py-8 text-center text-[var(--nim-error)] text-[13px]">
          <span>{error}</span>
        </div>
      </div>
    );
  }

  // Check if we have an active search query
  const hasSearchQuery = searchQuery.trim().length > 0;
  const hasTagFilter = tagFilter.tags.length > 0;
  // Only counts when there are sessions for the toggles to hide, so a workspace
  // with no sessions still gets the plain empty state.
  const hasPhaseFilter = hiddenPhases.length > 0 && allSessions.length > 0;
  const hasUnreadFilter = unreadOnly && allSessions.length > 0;

  // Pre-render the "new session / worktree / terminal / blitz" dropdown so that
  // both the empty-state early-return AND the main return can mount it. Before
  // #306 this JSX lived only inside the main return; clicking the + button when
  // all sessions were archived (so the empty-state branch fired) opened the
  // dropdown state but the JSX never rendered, and the user saw nothing happen
  // unless they used Ctrl+N. Rendering the menu through FloatingPortal keeps the
  // placement stable across either return path while escaping clipped ancestors.

  const worktreeBaseBranchPickerPortal = onNewWorktreeSession && (
    <WorktreeBaseBranchPicker
      isOpen={worktreeBaseBranchPickerOpen}
      repoPath={worktreeSourceRepoPath}
      workspacePath={workspacePath}
      onCreate={async ({ baseBranch, name }) => {
        // Await the parent's create handler so the picker can keep its
        // submitting state until creation actually resolves (and surface
        // any error inline without losing the user's input).
        await onNewWorktreeSession({ baseBranch, name });
        setWorktreeBaseBranchPickerOpen(false);
      }}
      onCancel={() => setWorktreeBaseBranchPickerOpen(false)}
    />
  );

  if (sessions.length === 0 && !hasSearchQuery && !hasTagFilter && !hasPhaseFilter && !hasUnreadFilter) {
    // No sessions at all - show simple empty state without search.
    // When a search or tag filter is active we fall through to the main render so
    // the search input and tag chips stay mounted -- otherwise the user can't
    // clear a filter that hides every session (e.g. after archiving the last
    // session with the filtered tag). See GitHub #470 / NIM-675.
    return (
      <div className="session-history flex flex-col h-full bg-[var(--nim-bg)] overflow-hidden">
        <div className="workspace-color-accent h-[3px] w-full opacity-90 shrink-0" style={{ backgroundColor: workspaceColor }} />
        <WorkspaceSummaryHeader showMachineSelector
          workspacePath={workspacePath}
          workspaceName={workspaceName}
          showAccent={false}
          actions={
            <>
              {onImportSessions && (
                <button
                  className="session-history-import-button flex items-center justify-center p-1.5 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded text-[var(--nim-text)] cursor-pointer transition-colors duration-150 shrink-0 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] active:bg-[var(--nim-bg-tertiary)] [&_svg]:block"
                  data-testid="import-sessions-button"
                  onClick={onImportSessions}
                  title="Import Claude Agent sessions"
                  aria-label="Import sessions"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M13.5 8.5V12.5C13.5 13.0523 13.0523 13.5 12.5 13.5H3.5C2.94772 13.5 2.5 13.0523 2.5 12.5V8.5M8 2.5V10.5M8 10.5L5.5 8M8 10.5L10.5 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </button>
              )}
              {onNewTerminal && (
                <button
                  className="session-history-new-terminal-button flex items-center justify-center p-1.5 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded text-[var(--nim-text)] cursor-pointer transition-colors duration-150 shrink-0 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] active:bg-[var(--nim-bg-tertiary)] [&_svg]:block"
                  data-testid="new-terminal-button"
                  onClick={() => onNewTerminal()}
                  title="New terminal"
                  aria-label="Create new terminal"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M3 5L7 9L3 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    <path d="M9 13H13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </button>
              )}
            </>
          }
        />
        <div className="session-history-section-label px-3 py-1.5 text-[11px] font-semibold text-[var(--nim-text-faint)] uppercase tracking-wider border-b border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] shrink-0">Agent Sessions</div>
        <div className="session-history-empty flex flex-col items-center justify-center px-4 py-8 text-center text-[var(--nim-text-faint)] text-[13px]">
          <p className="my-1">No sessions yet</p>
          <p className="session-history-empty-hint my-1 text-xs text-[var(--nim-text-faint)]">
            Create a new session to get started
          </p>
        </div>
        <HostSessionGroups workspacePath={workspacePath} query="" otherFilterActive={false} scrolls />
        {/* Mount the new-session dropdown here too. Without this, clicking +
            in the empty state opens the dropdown state but the JSX is missing
            from this return path - the previous render site was only in the
            main return below. See #306. */}
        {worktreeBaseBranchPickerPortal}
      </div>
    );
  }

  return (
    <div className="session-history flex flex-col h-full bg-[var(--nim-bg)] overflow-hidden">
      <div className="workspace-color-accent h-[3px] w-full opacity-90 shrink-0" style={{ backgroundColor: workspaceColor }} />
      <WorkspaceSummaryHeader showMachineSelector
        workspacePath={workspacePath}
        workspaceName={workspaceName}
        showAccent={false}
        actions={
          <>
          <HelpTooltip testId="session-kanban-button">
            <button
              className={`flex items-center gap-1 px-2 py-1.5 text-[11px] font-semibold rounded border cursor-pointer transition-all duration-150 shrink-0 ${viewMode === 'kanban' ? 'bg-[var(--nim-primary)] border-[var(--nim-primary)] text-white hover:opacity-90' : 'bg-[var(--nim-bg-secondary)] border-[var(--nim-border)] text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] hover:text-[var(--nim-text)]'}`}
              data-testid="session-kanban-button"
              onClick={() => {
                const newMode = viewMode === 'kanban' ? 'list' : 'kanban';
                track('session_view_mode_switched', {
                  fromMode: viewMode,
                  toMode: newMode,
                });
                setViewMode(newMode);
              }}
              aria-label={viewMode === 'kanban' ? 'Switch to list view' : 'Switch to kanban view'}
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect x="1.5" y="2" width="3.5" height="12" rx="0.75" stroke="currentColor" strokeWidth="1.25"/>
                <rect x="6.25" y="2" width="3.5" height="8" rx="0.75" stroke="currentColor" strokeWidth="1.25"/>
                <rect x="11" y="2" width="3.5" height="10" rx="0.75" stroke="currentColor" strokeWidth="1.25"/>
              </svg>
              Kanban
            </button>
          </HelpTooltip>
          {onOpenQuickSearch && (
            <HelpTooltip testId="session-quick-search-button">
              <button
                className="session-history-search-button flex items-center justify-center p-1.5 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded text-[var(--nim-text)] cursor-pointer transition-colors duration-150 shrink-0 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] active:bg-[var(--nim-bg-tertiary)] [&_svg]:block"
                data-testid="session-quick-search-button"
                onClick={onOpenQuickSearch}
                aria-label="Search sessions"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5"/>
                  <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                </svg>
              </button>
            </HelpTooltip>
          )}
          {onImportSessions && (
            <button
              className="session-history-import-button flex items-center justify-center p-1.5 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded text-[var(--nim-text)] cursor-pointer transition-colors duration-150 shrink-0 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] active:bg-[var(--nim-bg-tertiary)] [&_svg]:block"
              data-testid="import-sessions-button"
              onClick={onImportSessions}
              title="Import Claude Agent sessions"
              aria-label="Import sessions"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M13.5 8.5V12.5C13.5 13.0523 13.0523 13.5 12.5 13.5H3.5C2.94772 13.5 2.5 13.0523 2.5 12.5V8.5M8 2.5V10.5M8 10.5L5.5 8M8 10.5L10.5 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
          )}
          </>
        }
      />
      <div className="session-history-section-label px-3 py-1.5 text-[11px] font-semibold text-[var(--nim-text-faint)] uppercase tracking-wider border-b border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] shrink-0">Agent Sessions</div>
      <div className="session-history-search px-3 py-2 border-b border-[var(--nim-border)] shrink-0 relative z-10">
        <input
          ref={searchInputRef}
          type="text"
          className="session-history-search-input nim-input w-full px-3 py-2 pr-14 text-[13px] text-[var(--nim-text)] bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded outline-none transition-colors duration-150 placeholder:text-[var(--nim-text-faint)] focus:border-[var(--nim-primary)] focus:bg-[var(--nim-bg)]"
          placeholder="Search or type # to filter by tag..."
          value={showTagDropdown
            ? (searchQuery ? searchQuery + ' ' : '') + '#' + tagQuery
            : searchQuery}
          onChange={(e) => {
            const value = e.target.value;
            const hashIndex = value.lastIndexOf('#');
            if (hashIndex >= 0) {
              // Tag-picker mode: text before the last '#' is the title search,
              // text after it is the tag query.
              setSearchQuery(value.slice(0, hashIndex).trim());
              setTagQuery(value.slice(hashIndex + 1));
              setShowTagDropdown(true);
              setHighlightedTagIndex(0);
            } else {
              setSearchQuery(value);
              setShowTagDropdown(false);
              setTagQuery('');
              // Debounced posthog tracking for search-mode filters
              if (searchTrackDebounceRef.current) clearTimeout(searchTrackDebounceRef.current);
              if (value.trim()) {
                searchTrackDebounceRef.current = setTimeout(() => {
                  track('session_list_filter_applied', {
                    filterType: 'search',
                    activeTagCount: tagFilter.tags.length,
                  });
                }, 1000);
              }
            }
          }}
          onKeyDown={(e) => {
            if (showTagDropdown) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlightedTagIndex(i => Math.min(i + 1, filteredTagOptions.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlightedTagIndex(i => Math.max(i - 1, 0));
              } else if (e.key === 'Enter' || e.key === 'Tab') {
                if (filteredTagOptions.length > 0) {
                  e.preventDefault();
                  addTagFilter(filteredTagOptions[highlightedTagIndex].name);
                }
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setShowTagDropdown(false);
                setTagQuery('');
              } else if (e.key === 'Backspace' && tagQuery.length === 0) {
                // Backspace at empty tag query closes tag mode rather than nuking the title text
                e.preventDefault();
                setShowTagDropdown(false);
              }
              return;
            }
            if (e.key === 'Tab' && searchQuery && !contentSearchTriggered) {
              e.preventDefault();
              searchMessageContents();
            } else if (e.key === 'Backspace' && searchQuery.length === 0 && tagFilter.tags.length > 0) {
              // Backspace on empty input pops the most recent tag chip
              e.preventDefault();
              removeTagFilter(tagFilter.tags[tagFilter.tags.length - 1]);
            }
          }}
          onFocus={() => {
            if (tagQuery) setShowTagDropdown(true);
          }}
          aria-label="Search sessions or filter by tag"
        />
        {(searchQuery || tagFilter.tags.length > 0 || showTagDropdown) && (
          <button
            type="button"
            className="session-history-search-clear absolute right-5 top-1/2 -translate-y-1/2 flex items-center justify-center w-5 h-5 rounded text-[var(--nim-text-muted)] bg-transparent border-none cursor-pointer transition-colors duration-150 hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
            onClick={() => {
              setSearchQuery('');
              setTagQuery('');
              setShowTagDropdown(false);
              if (tagFilter.tags.length > 0) setTagFilter({ tags: [] });
            }}
            aria-label="Clear search and tag filters"
            title="Clear search and tag filters"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
            </svg>
          </button>
        )}
        {/* Tag typeahead dropdown */}
        {showTagDropdown && (
          <div
            ref={tagDropdownRef}
            className="session-history-tag-dropdown absolute left-3 right-3 top-full mt-1 bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded shadow-lg z-[100] max-h-[220px] overflow-y-auto"
            data-testid="session-list-tag-dropdown"
          >
            {filteredTagOptions.length > 0 ? (
              filteredTagOptions.slice(0, 15).map((tag, i) => (
                <button
                  key={tag.name}
                  type="button"
                  className={`w-full text-left px-3 py-1.5 text-[12px] flex items-center justify-between cursor-pointer transition-colors ${
                    i === highlightedTagIndex
                      ? 'bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)]'
                      : 'text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-tertiary)]'
                  }`}
                  onMouseEnter={() => setHighlightedTagIndex(i)}
                  onClick={() => addTagFilter(tag.name)}
                >
                  <span>#{tag.name}</span>
                  <span className="text-[var(--nim-text-faint)] text-[11px] tabular-nums">{tag.count}</span>
                </button>
              ))
            ) : (
              <div className="px-3 py-2 text-[12px] text-[var(--nim-text-faint)] italic">
                {tagQuery ? 'No matching tags' : 'No tags in this workspace yet'}
              </div>
            )}
          </div>
        )}
        {isSearching && (
          <div className="session-history-search-status absolute right-12 top-1/2 -translate-y-1/2 text-xs text-[var(--nim-text-faint)] pointer-events-none">
            {contentSearchTriggered ? 'Searching messages...' : 'Searching...'}
          </div>
        )}
        {!isSearching && searchQuery && !contentSearchTriggered && (
          <button
            className="session-history-content-search-hint absolute right-12 top-1/2 -translate-y-1/2 text-xs text-[var(--nim-text-muted)] bg-transparent border-none cursor-pointer flex items-center gap-1 px-2 py-1 rounded transition-colors duration-150 hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-primary)]"
            onClick={searchMessageContents}
            title="Press Tab to search message contents"
          >
            ⇥ Search contents
          </button>
        )}
        {/* Search filters dropdown - only visible when content search is active */}
        {contentSearchTriggered && searchQuery && (
          <div className="absolute right-12 top-1/2 -translate-y-1/2" ref={searchFiltersRef}>
            <button
              className={`flex items-center justify-center w-5 h-5 rounded transition-all duration-150 ${
                showSearchFilters || searchFilters.timeRange !== '30d' || searchFilters.direction !== 'all'
                  ? 'bg-[var(--nim-primary)] text-white'
                  : 'text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]'
              }`}
              onClick={() => setShowSearchFilters(!showSearchFilters)}
              title="Search filters"
              aria-label="Search filters"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M2 4h12M4 8h8M6 12h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
            </button>
            {showSearchFilters && (
              <div className="absolute right-0 top-full mt-1 z-[100] min-w-[160px] bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] rounded-lg shadow-lg overflow-hidden">
                <div className="px-3 py-2 text-xs font-medium text-[var(--nim-text-muted)] border-b border-[var(--nim-border)]">
                  Time Range
                </div>
                {(Object.entries(TIME_RANGE_LABELS) as [SearchTimeRange, string][]).map(([value, label]) => (
                  <button
                    key={value}
                    className={`w-full px-3 py-2 text-left text-sm transition-colors ${
                      searchFilters.timeRange === value
                        ? 'bg-[var(--nim-bg-selected)] text-[var(--nim-primary)]'
                        : 'text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]'
                    }`}
                    onClick={() => {
                      const newFilters = { ...searchFilters, timeRange: value };
                      setSearchFilters(newFilters);
                      executeSearch(searchQuery, newFilters);
                    }}
                  >
                    {label}
                    {searchFilters.timeRange === value && <span className="float-right">✓</span>}
                  </button>
                ))}
                <div className="px-3 py-2 text-xs font-medium text-[var(--nim-text-muted)] border-t border-b border-[var(--nim-border)]">
                  Message Type
                </div>
                {(Object.entries(DIRECTION_LABELS) as [SearchDirection, string][]).map(([value, label]) => (
                  <button
                    key={value}
                    className={`w-full px-3 py-2 text-left text-sm transition-colors ${
                      searchFilters.direction === value
                        ? 'bg-[var(--nim-bg-selected)] text-[var(--nim-primary)]'
                        : 'text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]'
                    }`}
                    onClick={() => {
                      const newFilters = { ...searchFilters, direction: value };
                      setSearchFilters(newFilters);
                      executeSearch(searchQuery, newFilters);
                    }}
                  >
                    {label}
                    {searchFilters.direction === value && <span className="float-right">✓</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {/* Active tag filter chips - wraps below the input when present */}
        {tagFilter.tags.length > 0 && (
          <div
            className="session-history-tag-chips flex flex-wrap gap-1 mt-2"
            data-testid="session-list-tag-chips"
          >
            {tagFilter.tags.map(tag => (
              <button
                key={tag}
                type="button"
                className="session-history-tag-chip flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] border cursor-pointer bg-blue-400/[0.12] border-blue-400/30 text-blue-400 hover:bg-blue-400/[0.18]"
                onClick={() => removeTagFilter(tag)}
                title={`Remove #${tag} filter`}
                data-testid={`session-list-tag-chip-${tag}`}
              >
                #{tag}
                <MaterialSymbol icon="close" size={12} />
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="session-history-filters flex items-center px-3 py-2 border-b border-[var(--nim-border)] gap-1.5 shrink-0">
        <button
          className={`session-history-archive-filter flex items-center justify-center px-1.5 py-1 text-xs rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text-faint)] cursor-pointer transition-all duration-150 outline-none hover:bg-[var(--nim-bg-tertiary)] hover:border-[var(--nim-primary)] hover:text-[var(--nim-text)] [&_svg]:block ${showArchived ? 'bg-[var(--nim-primary)] border-[var(--nim-primary)] text-white hover:opacity-90' : ''}`}
          onClick={toggleShowArchived}
          title={showArchived ? 'Hide archived sessions' : 'Show archived sessions'}
          aria-label={showArchived ? 'Hide archived sessions' : 'Show archived sessions'}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M2 5h12M4 5v8a1 1 0 001 1h6a1 1 0 001-1V5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
            <path d="M6 8h4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
          </svg>
        </button>
        <SessionListUnreadFilterButton scopeKey={unreadScopeKey} active={unreadOnly} onToggle={() => setUnreadOnly(!unreadOnly)} />
        {allTreeParentIds.length > 0 && (
          <>
        <button
          className="session-history-collapse-all flex items-center justify-center px-1 py-1 text-xs rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text-faint)] cursor-pointer transition-all duration-150 outline-none hover:bg-[var(--nim-bg-tertiary)] hover:border-[var(--nim-primary)] hover:text-[var(--nim-text)]"
          onClick={() => setAllTreesExpanded(false)}
          title="Collapse all"
          aria-label="Collapse all"
        >
          <MaterialSymbol icon="unfold_less" size={14} />
        </button>
        <button
          className="session-history-expand-all flex items-center justify-center px-1 py-1 text-xs rounded border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text-faint)] cursor-pointer transition-all duration-150 outline-none hover:bg-[var(--nim-bg-tertiary)] hover:border-[var(--nim-primary)] hover:text-[var(--nim-text)]"
          onClick={() => setAllTreesExpanded(true)}
          title="Expand all"
          aria-label="Expand all"
        >
          <MaterialSymbol icon="unfold_more" size={14} />
        </button>
          </>
        )}
        {(() => {
          const hasFilter = searchQuery.trim().length > 0 || tagFilter.tags.length > 0 || hasPhaseFilter || hasUnreadFilter;
          const visibleCount = sessions.length;
          const totalLabel = `${iosMatchCount} non-archived session${iosMatchCount === 1 ? '' : 's'} in this workspace (matches the iOS project list count)`;
          const title = hasFilter
            ? `${visibleCount} of ${iosMatchCount} visible after current filters -- ${totalLabel}`
            : totalLabel;
          return (
            <span
              className="session-history-match-count text-[11px] text-[var(--nim-text-faint)] tabular-nums"
              title={title}
              data-testid="session-list-match-count"
            >
              {hasFilter
                ? `${visibleCount} of ${iosMatchCount} session${iosMatchCount === 1 ? '' : 's'}`
                : `${iosMatchCount} session${iosMatchCount === 1 ? '' : 's'}`}
            </span>
          );
        })()}
        <div className="session-history-sort-dropdown ml-auto relative">
          <button
            className={`session-history-sort-button flex items-center justify-center px-1.5 py-1 text-xs rounded border bg-[var(--nim-bg-secondary)] cursor-pointer transition-all duration-150 outline-none hover:bg-[var(--nim-bg-tertiary)] hover:border-[var(--nim-primary)] hover:text-[var(--nim-text)] [&_svg]:block ${sortBy === 'manual' ? 'border-[var(--nim-primary)] text-[var(--nim-primary)]' : 'border-[var(--nim-border)] text-[var(--nim-text-muted)]'}`}
            onClick={toggleSortDropdown}
            title={`Sorted by: ${SORT_LABELS[sortBy]}`}
            aria-label="Sort sessions"
          >
            {sortButtonIcon}
          </button>
          {sortDropdownOpen && (
            <div className="session-history-sort-menu absolute top-[calc(100%+4px)] right-0 min-w-[140px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded overflow-hidden z-[100] shadow-[0_4px_12px_rgba(0,0,0,0.15)]">
              <button
                className={`session-history-sort-option flex items-center justify-between w-full px-3 py-2 text-[13px] border-none text-[var(--nim-text)] cursor-pointer transition-colors duration-150 text-left gap-2 hover:bg-[var(--nim-bg-hover)] [&>span]:flex-1 [&_svg]:shrink-0 [&_svg]:text-[var(--nim-primary)] ${sortBy === 'updated' ? 'bg-[var(--nim-bg-selected)] font-medium' : ''}`}
                onClick={() => selectSortOption('updated')}
              >
                <span>Last Updated</span>
                {sortBy === 'updated' && (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                )}
              </button>
              <button
                className={`session-history-sort-option flex items-center justify-between w-full px-3 py-2 text-[13px] border-none text-[var(--nim-text)] cursor-pointer transition-colors duration-150 text-left gap-2 hover:bg-[var(--nim-bg-hover)] [&>span]:flex-1 [&_svg]:shrink-0 [&_svg]:text-[var(--nim-primary)] ${sortBy === 'created' ? 'bg-[var(--nim-bg-selected)] font-medium' : ''}`}
                onClick={() => selectSortOption('created')}
              >
                <span>Created</span>
                {sortBy === 'created' && (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                )}
              </button>
              {manualSortOption}
              <div className="session-history-sort-divider border-t border-[var(--nim-border)]" />
              <button
                className={`session-history-compact-option flex items-center justify-between w-full px-3 py-2 text-[13px] border-none text-[var(--nim-text)] cursor-pointer transition-colors duration-150 text-left gap-2 hover:bg-[var(--nim-bg-hover)] [&>span]:flex-1 [&_svg]:shrink-0 [&_svg]:text-[var(--nim-primary)] ${compactRows ? 'bg-[var(--nim-bg-selected)] font-medium' : ''}`}
                onClick={() => { setCompactRows(!compactRows); setSortDropdownOpen(false); }}
                role="menuitemcheckbox"
                aria-checked={compactRows}
              >
                <span>Compact rows</span>
                {compactRows && (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                )}
              </button>
              <button
                className={`session-history-context-usage-option flex items-center justify-between w-full px-3 py-2 text-[13px] border-none text-[var(--nim-text)] cursor-pointer transition-colors duration-150 text-left gap-2 hover:bg-[var(--nim-bg-hover)] [&>span]:flex-1 [&_svg]:shrink-0 [&_svg]:text-[var(--nim-primary)] ${showContextUsage ? 'bg-[var(--nim-bg-selected)] font-medium' : ''}`}
                onClick={() => { setShowContextUsage(!showContextUsage); setSortDropdownOpen(false); }}
                role="menuitemcheckbox"
                aria-checked={showContextUsage}
              >
                <span>Show context usage</span>
                {showContextUsage && (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path d="M13 4L6 11L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                )}
              </button>
            </div>
          )}
        </div>
      </div>
      <div
        className="session-history-phase-filters flex flex-wrap items-center px-3 py-1.5 border-b border-[var(--nim-border)] gap-1 shrink-0"
        data-testid="session-list-phase-filters"
      >
        {SESSION_PHASE_COLUMNS.map(col => {
          const visible = !hiddenPhases.includes(col.value);
          return (
            <button
              key={col.value}
              type="button"
              className={`session-history-phase-filter flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded border cursor-pointer transition-colors duration-150 outline-none ${visible ? 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-tertiary)]' : 'border-dashed border-[var(--nim-border)] bg-transparent text-[var(--nim-text-faint)] hover:text-[var(--nim-text-muted)]'}`}
              onClick={() => togglePhaseFilter(col.value)}
              aria-pressed={visible}
              title={visible ? `Hide ${col.label.toLowerCase()} sessions` : `Show ${col.label.toLowerCase()} sessions`}
              data-testid={`session-list-phase-filter-${col.value}`}
            >
              <span
                className="session-history-phase-filter-dot w-1.5 h-1.5 rounded-full shrink-0 border"
                style={{ borderColor: col.color, backgroundColor: visible ? col.color : 'transparent' }}
              />
              {col.label}
            </button>
          );
        })}
      </div>
      {(selectedSessionIds.size > 0 || selectedGroupIds.size > 0) && (
        <div className="session-history-bulk-actions flex items-center justify-between px-3 py-2 bg-[var(--nim-bg-selected)] border-b border-[var(--nim-border)] gap-2">
          <span className="session-history-bulk-count text-xs font-medium text-[var(--nim-text)]">{selectedSessionIds.size + selectedGroupIds.size} selected</span>
          <div className="session-history-bulk-buttons flex gap-1.5">
            {showArchived ? (
              <button className="session-history-bulk-button flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] cursor-pointer transition-all duration-150 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] [&_svg]:shrink-0" onClick={handleBulkUnarchive} title="Unarchive selected">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M2 5h12M4 5v8a1 1 0 001 1h6a1 1 0 001-1V5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
                  <path d="M8 11V7M6 9l2-2 2 2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Unarchive
              </button>
            ) : (
              <button className="session-history-bulk-button flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] cursor-pointer transition-all duration-150 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] [&_svg]:shrink-0" onClick={handleBulkArchive} title="Archive selected">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M2 5h12M4 5v8a1 1 0 001 1h6a1 1 0 001-1V5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
                  <path d="M8 7v4M6 9l2 2 2-2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Archive
              </button>
            )}
            {(
              <button className="session-history-bulk-button flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-error)] cursor-pointer transition-all duration-150 hover:bg-[var(--nim-error)] hover:border-[var(--nim-error)] hover:text-white [&_svg]:shrink-0" onClick={handleBulkDelete} title="Delete selected">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M2 4h12M5.333 4V2.667A.667.667 0 016 2h4a.667.667 0 01.667.667V4M12.667 4v9.333a1.333 1.333 0 01-1.334 1.334H4.667a1.333 1.333 0 01-1.334-1.334V4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
                Delete
              </button>
            )}
            <button className="session-history-bulk-button flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] cursor-pointer transition-all duration-150 hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] [&_svg]:shrink-0" onClick={clearSelection} title="Clear selection">
              Cancel
            </button>
          </div>
        </div>
      )}
      {/* No scroll-smooth here: Virtuoso corrects scrollTop as rows are measured, and an
          animated correction reads back mid-flight, which makes the list jump. */}
      <div className="session-history-list nim-scrollbar flex-1 overflow-y-auto overflow-x-hidden py-2" ref={scrollContainerCallbackRef}>
        {groupKeys.length === 0 && hasUnreadFilter && !hasSearchQuery && !hasTagFilter && !hasPhaseFilter ? (
          <div className="session-history-empty session-history-unread-empty flex flex-col items-center justify-center px-4 py-8 text-center text-[var(--nim-text-faint)] text-[13px]">
            <p className="my-1">No unread sessions</p>
            <p className="session-history-empty-hint my-1 text-xs text-[var(--nim-text-faint)]">
              <button
                className="session-history-clear-search-link bg-transparent border-none text-[var(--nim-primary)] cursor-pointer underline p-0 text-inherit font-inherit hover:opacity-80"
                onClick={() => setUnreadOnly(false)}
                type="button"
              >
                Show all sessions
              </button>
            </p>
          </div>
        ) : groupKeys.length === 0 && (hasSearchQuery || hasTagFilter || hasPhaseFilter || hasUnreadFilter) ? (
          // No results for the active search/tag/phase filter - offer a clear affordance
          <div className="session-history-empty flex flex-col items-center justify-center px-4 py-8 text-center text-[var(--nim-text-faint)] text-[13px]">
            <p className="my-1">No matching sessions found</p>
            <p className="session-history-empty-hint my-1 text-xs text-[var(--nim-text-faint)]">
              {hasSearchQuery && hasTagFilter ? 'Adjust your search or ' : hasSearchQuery ? 'Try a different search term or ' : hasTagFilter ? 'Remove the active tag filter or ' : 'Every session is in a hidden phase -- '}
              <button
                className="session-history-clear-search-link bg-transparent border-none text-[var(--nim-primary)] cursor-pointer underline p-0 text-inherit font-inherit hover:opacity-80"
                onClick={() => {
                  setSearchQuery('');
                  if (hasTagFilter) setTagFilter({ tags: [] });
                  if (!hasSearchQuery && !hasTagFilter) setHiddenPhases([]);
                  if (hasUnreadFilter) setUnreadOnly(false);
                }}
                type="button"
              >
                {hasSearchQuery && hasTagFilter ? 'clear search and tags' : hasSearchQuery ? 'clear search' : hasTagFilter ? 'clear tag filter' : 'show all phases'}
              </button>
            </p>
          </div>
        ) : (
          /* Virtualized list view - flat Virtuoso list with group headers as items */
          flatVirtuosoItems.length > 0 && scrollContainerEl ? (
            <Virtuoso
              ref={virtuosoRef}
              customScrollParent={scrollContainerEl}
              totalCount={flatVirtuosoItems.length}
              computeItemKey={(index) => flatVirtuosoItems[index]?.key ?? index}
              defaultItemHeight={46}
              overscan={400}
              itemContent={(index) => {
                const entry = flatVirtuosoItems[index];
                if (entry.kind === 'tree-row') {
                  return (
                    <SessionTreeRow
                      {...entry.row}
                      activeSessionId={activeSessionId}
                      projectPath={workspacePath}
                      onSessionSelect={handleSessionClick}
                      onSessionDelete={handleDeleteSession}
                      onSessionArchive={handleArchiveSession}
                      onSessionUnarchive={handleUnarchiveSession}
                      onSessionPinToggle={handleSessionPinToggle}
                      onSessionRename={onSessionRename}
                      onSessionBranch={onSessionBranch}
                      selectedSessionIds={selectedSessionIds}
                    />
                  );
                }
                if (entry.kind === 'group-header') {
                  // Render inline group header (same markup as CollapsibleGroup).
                  // Padding, not margin: Virtuoso measures the item box, and a child
                  // margin collapses outside it.
                  return (
                    <div className="collapsible-group pb-1">
                      <button
                        className="collapsible-group-header flex items-center gap-2 w-full py-2 px-3 bg-transparent border-none cursor-pointer text-xs font-semibold text-nim-muted text-left transition-colors duration-150 hover:bg-nim-hover"
                        onClick={() => handleToggleGroup(entry.groupKey)}
                        aria-expanded={entry.isExpanded}
                        aria-label={`${entry.groupKey} group, ${entry.isExpanded ? 'expanded' : 'collapsed'}`}
                      >
                        <MaterialSymbol
                          icon="chevron_right"
                          size={12}
                          className={`collapsible-group-chevron shrink-0 text-nim-faint transition-transform duration-200 ${entry.isExpanded ? 'rotate-90' : ''}`}
                        />
                        <span className="collapsible-group-title flex-1 overflow-hidden text-ellipsis whitespace-nowrap uppercase tracking-wide">{entry.groupKey}</span>
                        <span className="collapsible-group-count shrink-0 text-[0.625rem] text-nim-faint font-normal">{entry.itemCount}</span>
                      </button>
                    </div>
                  );
                }

                // Render the appropriate item type
                const item = entry.item;
                if (item.type === 'blitz') {
                  const blitzData = blitzCache.get(item.blitzId);
                  const isBlitzExpanded = !collapsedGroups.includes(`blitz:${item.blitzId}`);
                  const allSessionIds = item.worktrees.flatMap(w => w.sessions.map(s => s.id));
                  const isBlitzActive = allSessionIds.includes(activeSessionId || '');

                  return (
                    <BlitzGroup
                      blitzId={item.blitzId}
                      title={blitzData?.displayName || (blitzData?.prompt ? blitzData.prompt.slice(0, 60) + (blitzData.prompt.length > 60 ? '...' : '') : 'Loading...')}
                      isExpanded={isBlitzExpanded}
                      isActive={isBlitzActive}
                      isPinned={blitzData?.isPinned}
                      isArchived={blitzData?.isArchived}
                      isSelected={selectedGroupIds.has(`blitz:${item.blitzId}`)}
                      onToggle={() => handleToggleGroup(`blitz:${item.blitzId}`)}
                      onMultiSelect={() => handleGroupMultiSelect(`blitz:${item.blitzId}`)}
                      worktrees={item.worktrees.map(w => ({
                        worktreeId: w.worktreeId,
                        sessions: w.sessions,
                        worktreeData: worktreeCache.get(w.worktreeId),
                      }))}
                      activeSessionId={activeSessionId}
                      onSessionSelect={handleSessionClick}
                      worktreeCache={worktreeCache}
                      collapsedGroups={collapsedGroups}
                      onToggleWorktreeGroup={handleToggleGroup}
                      onBlitzRename={handleBlitzRename}
                      onBlitzPinToggle={handleBlitzPinToggle}
                      onBlitzArchive={handleBlitzArchive}
                      onArchiveOtherWorktrees={handleArchiveOtherBlitzWorktrees}
                      onWorktreeRename={handleWorktreeRename}
                      onWorktreeArchive={handleArchiveWorktree}
                      onWorktreeCleanGitignored={handleCleanGitignored}
                      onSessionRename={onSessionRename}
                    />
                  );
                }
                if (item.type === 'worktree') {
                  const worktreeData = worktreeCache.get(item.worktreeId);
                  const isWorktreeExpanded = !collapsedGroups.includes(`worktree:${item.worktreeId}`);

                  return (
                    <WorkstreamGroup
                      type="worktree"
                      projectPath={workspacePath}
                      id={item.worktreeId}
                      title={worktreeData?.displayName || worktreeData?.name || 'Loading...'}
                      isExpanded={isWorktreeExpanded}
                      isActive={item.sessions.some(s => s.id === activeSessionId)}
                      isSelected={selectedGroupIds.has(`worktree:${item.worktreeId}`)}
                      onToggle={() => handleToggleGroup(`worktree:${item.worktreeId}`)}
                      onMultiSelect={() => handleGroupMultiSelect(`worktree:${item.worktreeId}`)}
                      onSelect={() => {
                        clearSelection();
                        const lastActiveSessionId = store.get(worktreeActiveSessionAtom(item.worktreeId));
                        const sessionToSelect = lastActiveSessionId
                          ? item.sessions.find(s => s.id === lastActiveSessionId)
                          : null;
                        const targetSession = sessionToSelect || item.sessions[0];
                        if (targetSession) {
                          lastSelectedIdRef.current = targetSession.id;
                          onSessionSelect(targetSession.id);
                        }
                      }}
                      sessions={item.sessions}
                      sortBy={timeSortBy}
                      activeSessionId={activeSessionId}
                      onSessionSelect={handleSessionClick}
                      onChildSessionSelect={onChildSessionSelect}
                      onSessionDelete={handleDeleteSession}
                      onSessionArchive={handleArchiveSession}
                      onSessionUnarchive={handleUnarchiveSession}
                      onSessionPinToggle={handleSessionPinToggle}
                      onSessionRename={onSessionRename}
                      onSessionBranch={onSessionBranch}
                      worktree={worktreeData || { id: item.worktreeId, name: 'Loading...', path: '', branch: '' }}
                      gitStatus={worktreeData?.gitStatus}
                      onWorktreePinToggle={handleWorktreePinToggle}
                      onWorktreeArchive={handleArchiveWorktree}
                      onWorktreeRename={handleWorktreeRename}
                      onWorktreeCleanGitignored={handleCleanGitignored}
                      onFilesMode={onWorktreeFilesMode}
                      onChangesMode={onWorktreeChangesMode}
                      onAddSession={onAddSessionToWorktree}
                      onAddTerminal={onAddTerminalToWorktree}
                    />
                  );
                }
                if (item.type === 'workstream') {
                  const session = item.session;
                  const isWorkstreamExpanded = !collapsedGroups.includes(`workstream:${session.id}`);
                  const isWorkstreamActive = session.id === activeSessionId ||
                                             (activeSessionParentId === session.id);

                  return (
                    <WorkstreamGroup
                      type="workstream"
                      id={session.id}
                      title={session.title || 'Untitled Workstream'}
                      isExpanded={isWorkstreamExpanded}
                      isActive={isWorkstreamActive}
                      isSelected={selectedGroupIds.has(`workstream:${session.id}`)}
                      onToggle={() => handleToggleGroup(`workstream:${session.id}`)}
                      onMultiSelect={() => handleGroupMultiSelect(`workstream:${session.id}`)}
                      onSelect={() => { clearSelection(); lastSelectedIdRef.current = session.id; onSessionSelect(session.id); }}
                      sessions={item.sessions}
                      sortBy={timeSortBy}
                      activeSessionId={activeSessionId}
                      onSessionSelect={handleSessionClick}
                      onChildSessionSelect={onChildSessionSelect}
                      onSessionDelete={handleDeleteSession}
                      onSessionArchive={handleArchiveSession}
                      onSessionUnarchive={handleUnarchiveSession}
                      onSessionPinToggle={handleSessionPinToggle}
                      onSessionRename={onSessionRename}
                      onSessionBranch={onSessionBranch}
                      provider={session.provider}
                      isPinned={session.isPinned}
                      isArchived={session.isArchived}
                      childCount={session.childCount}
                      projectPath={session.workspaceId}
                      onWorkstreamArchive={handleArchiveSession}
                      onWorkstreamPinToggle={handleSessionPinToggle}
                    />
                  );
                }
                if (item.type === 'superLoop') {
                  const isSuperExpanded = !collapsedGroups.includes(`super-loop:${item.loop.id}`);
                  const superWorktreeSessions = worktreeGroupsData.get(item.loop.worktreeId);
                  const isSuperActive = superWorktreeSessions
                    ? superWorktreeSessions.sessions.some(s => s.id === activeSessionId)
                    : false;

                  return (
                    <SuperLoopGroup
                      loopId={item.loop.id}
                      loop={item.loop}
                      isExpanded={isSuperExpanded}
                      isActive={isSuperActive}
                      isSelected={selectedGroupIds.has(`superloop:${item.loop.id}`)}
                      onToggle={() => handleToggleGroup(`super-loop:${item.loop.id}`)}
                      onMultiSelect={() => handleGroupMultiSelect(`superloop:${item.loop.id}`)}
                      activeSessionId={activeSessionId}
                      onSessionSelect={handleSessionClick}
                      onArchive={() => handleSuperLoopArchive(item.loop)}
                      onRename={(newName) => handleSuperLoopRename(item.loop.id, newName)}
                      onPinToggle={(isPinned) => handleSuperLoopPinToggle(item.loop.id, isPinned)}
                    />
                  );
                }
                // Regular session
                const session = item.session;
                return (
                  <SessionListItem
                    id={session.id}
                    title={session.title || 'Untitled Session'}
                    createdAt={session.createdAt}
                    updatedAt={session.updatedAt}
                    isActive={session.id === activeSessionId}
                    isLoaded={loadedSessionIds.includes(session.id)}
                    isArchived={session.isArchived}
                    isPinned={session.isPinned}
                    isSelected={selectedSessionIds.has(session.id)}
                    selectedCount={selectedSessionIds.has(session.id) ? selectedSessionIds.size : 1}
                    selectedSessionIds={selectedSessionIds.has(session.id) ? selectedSessionIdList : undefined}
                    sortBy={timeSortBy}
                    onClick={(e) => handleSessionClick(session.id, e)}
                    onDelete={() => handleDeleteSession(session.id)}
                    onArchive={selectedSessionIds.size > 1 && selectedSessionIds.has(session.id)
                      ? handleBulkArchive
                      : item.isWorktreeSession && session.worktreeId
                        ? () => handleArchiveWorktree(session.worktreeId!)
                        : () => handleArchiveSession(session.id)}
                    onUnarchive={() => handleUnarchiveSession(session.id)}
                    onRename={(newName: string) => onSessionRename(session.id, newName)}
                    onPinToggle={(isPinned) => handleSessionPinToggle(session.id, isPinned)}
                    onBranch={() => onSessionBranch(session.id)}
                    provider={session.provider}
                    model={session.model}
                    messageCount={session.messageCount}
                    sessionType={session.sessionType}
                    isWorkstream={false}
                    isWorktreeSession={item.isWorktreeSession}
                    parentSessionId={session.parentSessionId}
                    projectPath={session.workspaceId}
                    uncommittedCount={session.uncommittedCount}
                    branchedAt={session.branchedAt}
                    phase={session.phase}
                    compact={compactRows}
                  />
                );
              }}
            />
          ) : null
        )}
        <HostSessionGroups workspacePath={workspacePath} query={searchQuery} otherFilterActive={hasTagFilter || hasPhaseFilter || hasUnreadFilter} />
      </div>

      <ArchiveProgress />
      <IndexBuildDialog
        isOpen={showIndexDialog}
        messageCount={indexMessageCount}
        isBuilding={isIndexBuilding}
        onBuild={handleBuildIndex}
        onSkip={handleSkipIndex}
      />

      {/* Archive worktree confirmation dialog (single) */}
      {archiveWorktreeDialogState && (
        <ArchiveWorktreeDialog
          worktreeName={archiveWorktreeDialogState.worktreeName}
          onArchive={handleConfirmArchiveWorktree}
          onKeep={closeArchiveWorktreeDialog}
          hasUncommittedChanges={archiveWorktreeDialogState.hasUncommittedChanges}
          uncommittedFileCount={archiveWorktreeDialogState.uncommittedFileCount}
          hasUnmergedChanges={archiveWorktreeDialogState.hasUnmergedChanges}
          unmergedCommitCount={archiveWorktreeDialogState.unmergedCommitCount}
        />
      )}

      {/* Bulk archive worktree confirmation dialog */}
      {bulkArchiveState && (
        <ArchiveWorktreeDialog
          worktreeCount={bulkArchiveState.totalWorktreeCount}
          worktreeName={bulkArchiveState.totalWorktreeCount === 1 && bulkArchiveState.worktreeIds.length === 1
            ? (worktreeCache.get(bulkArchiveState.worktreeIds[0])?.displayName
              || worktreeCache.get(bulkArchiveState.worktreeIds[0])?.name
              || 'worktree')
            : undefined}
          onArchive={handleConfirmBulkArchive}
          onKeep={handleCancelBulkArchive}
          hasUncommittedChanges={bulkArchiveState.hasUncommittedChanges}
          uncommittedFileCount={bulkArchiveState.uncommittedFileCount}
          uncommittedWorktreeCount={bulkArchiveState.uncommittedWorktreeCount}
          hasUnmergedChanges={bulkArchiveState.hasUnmergedChanges}
          unmergedCommitCount={bulkArchiveState.unmergedCommitCount}
          unmergedWorktreeCount={bulkArchiveState.unmergedWorktreeCount}
        />
      )}

      {/* New Super Loop dialog */}
      <NewSuperLoopDialog workspacePath={workspacePath} />
      {worktreeBaseBranchPickerPortal}
    </div>
  );
};

// SessionHistory has no props — all state comes from atoms — so there's
// nothing for a React.memo equality function to compare. The previous
// hand-rolled memo comparator (workspacePath/activeSessionId/sortOrder/...
// equality checks) was exactly the "if you need React.memo you have the
// wrong architecture" smell from packages/electron/CLAUDE.md.
export const SessionHistory = SessionHistoryComponent;
