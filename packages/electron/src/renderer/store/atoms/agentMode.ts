/**
 * Agent Mode State Atoms
 *
 * Centralized state management for agent mode layout and UI state.
 * This replaces useState variables in AgenticPanel that were causing
 * unnecessary re-renders and prop drilling.
 *
 * Pattern: "blob atom" - single atom for related state, derived atoms for slices.
 *
 * @example
 * // Read layout values
 * const width = useAtomValue(sessionHistoryWidthAtom);
 *
 * // Update layout
 * const updateLayout = useSetAtom(setAgentModeLayoutAtom);
 * updateLayout({ sessionHistoryWidth: 300 });
 */

import { atom } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import { store } from '@nimbalyst/runtime/store';
import { selectedWorkstreamAtom, type WorkstreamType } from './sessions';
import { sessionStoreAtom } from './sessions';
import { activeWorkspacePathAtom } from './openProjects';
import type { TeammateInfo } from '../../components/AgentMode/TeammatePanel';

// ============================================================
// Types
// ============================================================

export type SessionListSortOrder = 'updated' | 'created' | 'manual';

/**
 * Layout state for agent mode session history panel.
 * This shape is used both at runtime and for persistence.
 */
export interface SessionHistoryLayout {
  width: number;
  collapsed: boolean;
  preCollapseWidth?: number;
  collapsedGroups: string[];
  sortOrder: SessionListSortOrder;
  /**
   * Row keys in the order the user dragged them while sorted by Manual (#2028).
   * Kept when switching back to a date sort so choosing Manual again restores it.
   */
  manualOrder: string[];
  viewMode: 'list' | 'kanban';
  /** One line per session row instead of title plus a metadata line. */
  compactRows: boolean;
  /** Thin context-window fill bar under each session title. */
  showContextUsage: boolean;
}

/**
 * Full agent mode layout state.
 * This shape is used both at runtime and for persistence.
 */
export interface AgentModeLayout {
  sessionHistoryLayout: SessionHistoryLayout;
  /** Shared width for the Agent right panel (Edited Files, Review, or Chat). */
  filesEditedWidth: number;
  todoPanelCollapsed: boolean;
  taskListPanelCollapsed: boolean;
  teammatePanelCollapsed: boolean;
  agentPanelCollapsed: boolean;
  trackerPanelCollapsed: boolean;
  /** Whether the meta-agent "Delegated Sessions" dashboard is collapsed. */
  metaAgentDashboardCollapsed: boolean;
}

export const MIN_AGENT_RIGHT_PANEL_WIDTH = 150;
export const MIN_AGENT_MAIN_PANEL_WIDTH = 96;

/**
 * Keep the resizable Agent right panel inside the current workstream width
 * while allowing it to occupy nearly the full surface for wide reviews/chats.
 */
export function clampAgentRightPanelWidth(width: number, availableWidth: number): number {
  const maxWidth = Math.max(
    MIN_AGENT_RIGHT_PANEL_WIDTH,
    availableWidth - MIN_AGENT_MAIN_PANEL_WIDTH,
  );
  return Math.max(MIN_AGENT_RIGHT_PANEL_WIDTH, Math.min(maxWidth, width));
}

// ============================================================
// Main Layout Atom
// ============================================================

const DEFAULT_SESSION_HISTORY_LAYOUT: SessionHistoryLayout = {
  width: 240,
  collapsed: false,
  preCollapseWidth: undefined,
  collapsedGroups: [],
  sortOrder: 'updated',
  manualOrder: [],
  viewMode: 'list',
  compactRows: false,
  showContextUsage: false,
};

const DEFAULT_LAYOUT: AgentModeLayout = {
  sessionHistoryLayout: DEFAULT_SESSION_HISTORY_LAYOUT,
  filesEditedWidth: 256,
  todoPanelCollapsed: false,
  taskListPanelCollapsed: false,
  teammatePanelCollapsed: false,
  agentPanelCollapsed: false,
  trackerPanelCollapsed: false,
  metaAgentDashboardCollapsed: false,
};

/**
 * Deep merge persisted state with defaults.
 * Handles missing fields from old persisted data.
 */
export function mergeWithDefaults(persisted: Partial<AgentModeLayout> | undefined): AgentModeLayout {
  const sessionHistoryLayout: SessionHistoryLayout = {
    ...DEFAULT_SESSION_HISTORY_LAYOUT,
    ...persisted?.sessionHistoryLayout,
    // The retired 'card' view mode coerces to 'list' on load.
    viewMode: persisted?.sessionHistoryLayout?.viewMode === 'kanban' ? 'kanban' : 'list',
    // Escape hatch (#924): a persisted sortOrder that crashes the panel would
    // otherwise brick the workspace on every launch with no in-app recovery.
    // Coerce any value other than the known ones back to 'updated'.
    sortOrder: persisted?.sessionHistoryLayout?.sortOrder === 'created' || persisted?.sessionHistoryLayout?.sortOrder === 'manual'
      ? persisted.sessionHistoryLayout.sortOrder
      : 'updated',
    manualOrder: Array.isArray(persisted?.sessionHistoryLayout?.manualOrder)
      ? persisted.sessionHistoryLayout.manualOrder.filter((id): id is string => typeof id === 'string')
      : [],
    compactRows: persisted?.sessionHistoryLayout?.compactRows === true,
    showContextUsage: persisted?.sessionHistoryLayout?.showContextUsage === true,
  };
  // Only pick known layout fields from persisted data.
  // agenticCodingWindowState stores both layout AND selectedWorkstream at the same level.
  // Blindly spreading ...persisted would pull selectedWorkstream into the layout object,
  // and schedulePersist would write it back, overwriting newer selections.
  return {
    sessionHistoryLayout,
    filesEditedWidth: persisted?.filesEditedWidth ?? DEFAULT_LAYOUT.filesEditedWidth,
    todoPanelCollapsed: persisted?.todoPanelCollapsed ?? DEFAULT_LAYOUT.todoPanelCollapsed,
    taskListPanelCollapsed: persisted?.taskListPanelCollapsed ?? DEFAULT_LAYOUT.taskListPanelCollapsed,
    teammatePanelCollapsed: persisted?.teammatePanelCollapsed ?? DEFAULT_LAYOUT.teammatePanelCollapsed,
    agentPanelCollapsed: persisted?.agentPanelCollapsed ?? DEFAULT_LAYOUT.agentPanelCollapsed,
    trackerPanelCollapsed: persisted?.trackerPanelCollapsed ?? DEFAULT_LAYOUT.trackerPanelCollapsed,
    metaAgentDashboardCollapsed:
      persisted?.metaAgentDashboardCollapsed ?? DEFAULT_LAYOUT.metaAgentDashboardCollapsed,
  };
}

/**
 * Per-workspace agent mode layout. Keep-warm switching needs each open
 * project to retain its own layout while inactive, so the layout state is
 * keyed by workspace path.
 */
export const agentModeLayoutAtomFamily = atomFamily((_workspacePath: string) =>
  atom<AgentModeLayout>(DEFAULT_LAYOUT)
);

/** Drop the cached layout slot for a workspace (called on rail close). */
export function pruneAgentModeWorkspaceState(workspacePath: string): void {
  agentModeLayoutAtomFamily.remove(workspacePath);
}

/**
 * Read+write proxy that resolves to the active workspace's layout slot.
 * Existing callers that import `agentModeLayoutAtom` keep working — the
 * proxy reads/writes the family entry for whatever path is in
 * `activeWorkspacePathAtom`.
 */
export const agentModeLayoutAtom = atom<AgentModeLayout, [AgentModeLayout], void>(
  (get) => {
    const path = get(activeWorkspacePathAtom);
    if (!path) return DEFAULT_LAYOUT;
    return get(agentModeLayoutAtomFamily(path));
  },
  (get, set, value: AgentModeLayout) => {
    const path = get(activeWorkspacePathAtom);
    if (!path) return;
    set(agentModeLayoutAtomFamily(path), value);
  }
);

// ============================================================
// Derived Atoms (read-only slices)
// ============================================================

/** Session history panel width */
export const sessionHistoryWidthAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.width
);

/** Whether session history is collapsed */
export const sessionHistoryCollapsedAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.collapsed
);

/** Agent right panel width (legacy persistence field name). */
export const filesEditedWidthAtom = atom(
  (get) => get(agentModeLayoutAtom).filesEditedWidth
);

/** Collapsed group keys */
export const collapsedGroupsAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.collapsedGroups
);

/** Sort order for sessions */
export const sortOrderAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.sortOrder
);

/** Saved manual row order for the session list (#2028) */
export const manualSessionOrderAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.manualOrder
);

/** Whether session rows render on a single line */
export const compactRowsAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.compactRows
);

/** Whether session rows show a context-window fill bar */
export const showContextUsageAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.showContextUsage
);

/** View mode for session history (list or kanban) */
export const viewModeAtom = atom(
  (get) => get(agentModeLayoutAtom).sessionHistoryLayout.viewMode
);

/** Whether the todo panel is collapsed */
export const todoPanelCollapsedAtom = atom(
  (get) => get(agentModeLayoutAtom).todoPanelCollapsed
);

/** Whether the task-list panel is collapsed */
export const taskListPanelCollapsedAtom = atom(
  (get) => get(agentModeLayoutAtom).taskListPanelCollapsed
);

/** Whether the teammate panel is collapsed */
export const teammatePanelCollapsedAtom = atom(
  (get) => get(agentModeLayoutAtom).teammatePanelCollapsed
);

/** Whether the agent panel is collapsed */
export const agentPanelCollapsedAtom = atom(
  (get) => get(agentModeLayoutAtom).agentPanelCollapsed
);

/** Whether the tracker panel is collapsed */
export const trackerPanelCollapsedAtom = atom(
  (get) => get(agentModeLayoutAtom).trackerPanelCollapsed
);

/** Whether the meta-agent delegated-sessions dashboard is collapsed */
export const metaAgentDashboardCollapsedAtom = atom(
  (get) => get(agentModeLayoutAtom).metaAgentDashboardCollapsed
);

/** Per-session derived atom for current teammates from session metadata */
export const sessionTeammatesAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const session = get(sessionStoreAtom(sessionId));
    const raw = session?.metadata?.currentTeammates;
    return Array.isArray(raw) ? raw as TeammateInfo[] : [];
  })
);

/** Task info from SDK-native sub-agents (task_started/task_progress/task_notification) */
export interface TaskInfo {
  taskId: string;
  description: string;
  taskType?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt: number;
  toolUseId?: string;
  toolCount: number;
  tokenCount: number;
  durationMs: number;
  lastToolName?: string;
  summary?: string;
}

/** Per-session derived atom for SDK-native sub-agent tasks from session metadata */
export const sessionTasksAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const session = get(sessionStoreAtom(sessionId));
    const raw = session?.metadata?.currentTasks;
    return Array.isArray(raw) ? raw as TaskInfo[] : [];
  })
);

/** One item in the SDK-native task list (TaskCreate/TaskUpdate). Distinct from
 *  TaskInfo (sub-agent telemetry) — this is the shared, dependency-aware queue. */
export interface TaskListItem {
  id: string;
  subject: string;
  description?: string;
  activeForm?: string;
  status: 'pending' | 'in_progress' | 'completed';
  owner?: string;
  blocks?: string[];
  blockedBy?: string[];
}

/** Per-session derived atom for the SDK-native task list from session metadata */
export const sessionTaskListAtom = atomFamily((sessionId: string) =>
  atom((get) => {
    const session = get(sessionStoreAtom(sessionId));
    const raw = session?.metadata?.currentTaskList;
    return Array.isArray(raw) ? raw as TaskListItem[] : [];
  })
);

/** Write-only atom to request scrolling to a teammate's spawn point in the transcript.
 *  Set by TeammatePanel on click, consumed by RichTranscriptView.  */
export const scrollToTeammateAtom = atom<{ sessionId: string; agentId: string } | null>(null);

/** Write-only atom to request scrolling to a specific message in the transcript.
 *  Set by PromptQuickOpen on select, consumed by SessionTranscript.  */
export const scrollToMessageAtom = atom<{ sessionId: string; timestamp: number } | null>(null);

/** Write-only atom to request navigating to a session by ID.
 *  Set by MarkdownRenderer link clicks (@@session references), consumed by AgentMode.  */
export const requestOpenSessionAtom = atom<string | null>(null);

// ============================================================
// Debounced Persistence
// ============================================================

// Per-workspace persist timers so a write to project A is not cancelled when
// the user switches to project B before the debounce fires.
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

function schedulePersist(workspacePath: string, layout: AgentModeLayout): void {
  const existing = persistTimers.get(workspacePath);
  if (existing) {
    clearTimeout(existing);
  }

  const timer = setTimeout(async () => {
    persistTimers.delete(workspacePath);
    try {
      const state = { agenticCodingWindowState: layout };
      await window.electronAPI.invoke('workspace:update-state', workspacePath, state);
    } catch (err) {
      console.error('[agentMode] Failed to persist layout:', err);
    }
  }, 500);

  persistTimers.set(workspacePath, timer);
}

// ============================================================
// Setter Atoms
// ============================================================

/**
 * Update session history layout with partial values.
 */
export const setSessionHistoryLayoutAtom = atom(
  null,
  (get, set, updates: Partial<SessionHistoryLayout>) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout: AgentModeLayout = {
      ...current,
      sessionHistoryLayout: { ...current.sessionHistoryLayout, ...updates },
    };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Update agent mode layout (top-level fields only).
 * For sessionHistoryLayout updates, use setSessionHistoryLayoutAtom.
 */
export const setAgentModeLayoutAtom = atom(
  null,
  (get, set, updates: { filesEditedWidth?: number }) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout = { ...current, ...updates };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Set session history width.
 */
export const setSessionHistoryWidthAtom = atom(
  null,
  (get, set, width: number) => {
    set(setSessionHistoryLayoutAtom, { width });
  }
);

/**
 * Set the Agent right panel width.
 */
export const setFilesEditedWidthAtom = atom(
  null,
  (get, set, width: number) => {
    // The rendered workstream applies the real, viewport-aware upper bound.
    // Keep only a generous corruption guard here so wide persisted panels are
    // not truncated back to the legacy 500px maximum.
    const clampedWidth = Math.max(MIN_AGENT_RIGHT_PANEL_WIDTH, Math.min(10_000, width));
    set(setAgentModeLayoutAtom, { filesEditedWidth: clampedWidth });
  }
);

/**
 * Toggle a collapsed group.
 */
export const toggleCollapsedGroupAtom = atom(
  null,
  (get, set, groupKey: string) => {
    const current = get(collapsedGroupsAtom);
    const isCollapsed = current.includes(groupKey);
    const newGroups = isCollapsed
      ? current.filter((g) => g !== groupKey)
      : [...current, groupKey];
    set(setSessionHistoryLayoutAtom, { collapsedGroups: newGroups });
  }
);

/**
 * Set collapsed groups directly.
 */
export const setCollapsedGroupsAtom = atom(
  null,
  (get, set, groups: string[]) => {
    set(setSessionHistoryLayoutAtom, { collapsedGroups: groups });
  }
);

/**
 * Set sort order.
 */
export const setSortOrderAtom = atom(
  null,
  (get, set, sortOrder: SessionListSortOrder) => {
    set(setSessionHistoryLayoutAtom, { sortOrder });
  }
);

/**
 * Replace the saved manual row order (#2028). Persisted with the rest of the
 * layout in workspace state; it is not stored in the database and does not sync.
 */
export const setManualSessionOrderAtom = atom(
  null,
  (_get, set, manualOrder: string[]) => {
    set(setSessionHistoryLayoutAtom, { manualOrder });
  }
);

/**
 * Toggle single-line session rows.
 */
export const setCompactRowsAtom = atom(
  null,
  (_get, set, compactRows: boolean) => {
    set(setSessionHistoryLayoutAtom, { compactRows });
  }
);

/**
 * Toggle the context-window fill bar on session rows.
 */
export const setShowContextUsageAtom = atom(
  null,
  (_get, set, showContextUsage: boolean) => {
    set(setSessionHistoryLayoutAtom, { showContextUsage });
  }
);

/**
 * Set view mode.
 */
export const setViewModeAtom = atom(
  null,
  (get, set, viewMode: 'list' | 'kanban') => {
    set(setSessionHistoryLayoutAtom, { viewMode });
  }
);

/**
 * Toggle todo panel collapsed state.
 */
export const toggleTodoPanelCollapsedAtom = atom(
  null,
  (get, set) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout = { ...current, todoPanelCollapsed: !current.todoPanelCollapsed };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Toggle the meta-agent delegated-sessions dashboard collapsed state.
 */
export const toggleMetaAgentDashboardCollapsedAtom = atom(
  null,
  (get, set) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout = {
      ...current,
      metaAgentDashboardCollapsed: !current.metaAgentDashboardCollapsed,
    };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Toggle task-list panel collapsed state.
 */
export const toggleTaskListPanelCollapsedAtom = atom(
  null,
  (get, set) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout = { ...current, taskListPanelCollapsed: !current.taskListPanelCollapsed };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Toggle teammate panel collapsed state.
 */
export const toggleTeammatePanelCollapsedAtom = atom(
  null,
  (get, set) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout = { ...current, teammatePanelCollapsed: !current.teammatePanelCollapsed };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Toggle agent panel collapsed state.
 */
export const toggleAgentPanelCollapsedAtom = atom(
  null,
  (get, set) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout = { ...current, agentPanelCollapsed: !current.agentPanelCollapsed };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Toggle tracker panel collapsed state.
 */
export const toggleTrackerPanelCollapsedAtom = atom(
  null,
  (get, set) => {
    const workspacePath = get(activeWorkspacePathAtom);
    const current = get(agentModeLayoutAtom);
    const newLayout = { ...current, trackerPanelCollapsed: !current.trackerPanelCollapsed };

    set(agentModeLayoutAtom, newLayout);

    if (!workspacePath) {
      console.warn('[agentMode] Cannot persist layout - no active workspace');
      return;
    }
    schedulePersist(workspacePath, newLayout);
  }
);

/**
 * Toggle session history collapsed state.
 * Preserves the width when collapsing and restores it when expanding.
 */
export const toggleSessionHistoryCollapsedAtom = atom(
  null,
  (get, set) => {
    const layout = get(agentModeLayoutAtom).sessionHistoryLayout;
    if (layout.collapsed) {
      // Expanding - restore previous width
      set(setSessionHistoryLayoutAtom, {
        collapsed: false,
        width: layout.preCollapseWidth ?? DEFAULT_SESSION_HISTORY_LAYOUT.width,
      });
    } else {
      // Collapsing - save current width
      set(setSessionHistoryLayoutAtom, {
        collapsed: true,
        preCollapseWidth: layout.width,
      });
    }
  }
);

/** Expand session history without toggling it closed if the action is repeated. */
export const ensureSessionHistoryVisibleAtom = atom(
  null,
  (get, set) => {
    const layout = get(agentModeLayoutAtom).sessionHistoryLayout;
    if (!layout.collapsed) return;
    set(setSessionHistoryLayoutAtom, {
      collapsed: false,
      width: layout.preCollapseWidth ?? DEFAULT_SESSION_HISTORY_LAYOUT.width,
    });
  },
);

// ============================================================
// Initialization
// ============================================================

// Count overlapping rail and AgentMode restores independently for each project.
export const pendingAgentModeRestoresAtom = atomFamily((_workspacePath: string) => atom(0));

/**
 * Initialize agent mode layout from workspace state.
 * Call this when workspace path is known (typically in useEffect).
 * Restores layout settings and selected workstream.
 *
 * @param workspacePath The workspace whose layout should be loaded.
 * @param options.setActive When true (default), this workspace becomes the
 *   active path for the window. Pass `false` to warm-load a project for the
 *   project rail without stealing focus from the currently visible project.
 */
export async function initAgentModeLayout(
  workspacePath: string,
  options: { setActive?: boolean } = {}
): Promise<void> {
  const pending = pendingAgentModeRestoresAtom(workspacePath);
  store.set(pending, count => count + 1);
  const { setActive = true } = options;
  if (setActive) {
    store.set(activeWorkspacePathAtom, workspacePath);
  }

  // A rail switch runs this restore while a notification click may already
  // be selecting a session in the same project. If the selection moved while
  // `workspace:get-state` was in flight, the persisted value is older than it
  // and must not overwrite it.
  const selectionBeforeLoad = store.get(selectedWorkstreamAtom(workspacePath));

  try {
    const workspaceState = await window.electronAPI.invoke(
      'workspace:get-state',
      workspacePath
    );
    const agenticState = workspaceState?.agenticCodingWindowState;
    const persisted = agenticState as Partial<AgentModeLayout> | undefined;

    const restoredLayout = mergeWithDefaults(persisted);
    store.set(agentModeLayoutAtomFamily(workspacePath), restoredLayout);

    if (
      agenticState?.selectedWorkstream &&
      store.get(selectedWorkstreamAtom(workspacePath)) === selectionBeforeLoad
    ) {
      const selection = agenticState.selectedWorkstream as { type: WorkstreamType; id: string };
      store.set(selectedWorkstreamAtom(workspacePath), selection);
    }
  } catch (err) {
    console.error('[agentMode] Failed to load layout:', err);
  } finally {
    store.set(pending, count => count - 1);
  }
}
