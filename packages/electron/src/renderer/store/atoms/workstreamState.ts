/**
 * Unified Workstream State Management
 *
 * This module provides a single source of truth for all workstream-related state,
 * replacing the fragmented atomFamily approach that was prone to GC issues and
 * lacked persistence.
 *
 * Architecture:
 * - Single backing Map stores all workstream state
 * - atomFamily provides per-workstream read/write access
 * - Derived atoms enable selective subscriptions for performance
 * - Action atoms handle complex mutations
 * - Debounced persistence to workspace state
 *
 * @example
 * // Read workstream state
 * const state = useAtomValue(workstreamStateAtom(workstreamId));
 *
 * // Update specific field
 * const setState = useSetAtom(workstreamStateAtom(workstreamId));
 * setState({ activeChildId: childId });
 *
 * // Use derived atoms for selective subscriptions
 * const activeChild = useAtomValue(workstreamActiveChildAtom(workstreamId));
 */

import { atom } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import { store } from '@nimbalyst/runtime/store';
import { isSameWorkstreamResource } from '../../../shared/workstreamResourceAppend';
import { mcpAppTabId, type McpAppCallReference } from '../../../shared/mcpAppDisplay';
import { agentFilePlacementAtom, setAgentFilePlacementAtom } from './agentFilePlacement';
import { agentRightPanelVisibleAtom, rememberAgentRightPanelVisibleAtom } from './agentRightPanelVisibility';
import { extensionAgentPanelsAtom } from './extensionAgentPanels';

// ============================================================
// Utilities
// ============================================================

/**
 * Deep merge source into target, returning a new object.
 * Handles nested objects recursively. Arrays are replaced, not merged.
 * Used to merge persisted state with defaults so new fields are always present.
 *
 * STATE PERSISTENCE MIGRATION SAFETY:
 * When adding new fields to WorkstreamState:
 * 1. Add the field to the WorkstreamState interface
 * 2. Add a default value in createDefaultState()
 * That's it - this function automatically handles merging any field present in source.
 */
function deepMergeWorkstreamState(
  target: WorkstreamState,
  source: Partial<WorkstreamState> | undefined
): WorkstreamState {
  if (!source) return target;

  // Start with target defaults
  const result: WorkstreamState = { ...target };

  // Automatically merge any field from source that is defined
  // This avoids the need to manually enumerate fields and prevents
  // the bug where adding a new field requires updating this function
  for (const key of Object.keys(source) as (keyof WorkstreamState)[]) {
    if (source[key] !== undefined) {
      (result as any)[key] = source[key];
    }
  }

  result.treeExpanded = typeof result.treeExpanded === 'boolean' ? result.treeExpanded : null;
  result.rightPanelMode = savedRightPanelMode(result.rightPanelMode);
  const previousMode = savedRightPanelMode(result.lastAuxiliaryPanelMode);
  result.lastAuxiliaryPanelMode = previousMode === 'file-viewer' ? 'edited-files' : previousMode;
  result.fileViewerWidth = typeof result.fileViewerWidth === 'number' && Number.isFinite(result.fileViewerWidth)
    ? Math.max(150, result.fileViewerWidth) : null;
  result.overviewWidth = normalizeOverviewWidth(result.overviewWidth);
  result.overviewAutoSelected = result.overviewAutoSelected === true;
  result.rightPanelModePicked = result.rightPanelModePicked === true;
  return result;
}

// ============================================================
// Types
// ============================================================

/**
 * Type of workstream.
 * - single: A standalone session
 * - workstream: A parent session with multiple child sessions
 * - worktree: A session tied to a git worktree
 *
 * NOTE: Type is auto-detected based on session state:
 * - Has worktreeId → 'worktree'
 * - Has children → 'workstream'
 * - Neither → 'single'
 */
export type WorkstreamType = 'single' | 'workstream' | 'worktree';

/**
 * Layout mode for the workstream panel.
 * - editor: Editor area maximized, transcript hidden
 * - split: Both editor and transcript visible with adjustable ratio
 * - transcript: Transcript maximized, editor hidden (default)
 */
export type WorkstreamLayoutMode = 'editor' | 'split' | 'transcript';

/**
 * File scope mode for the Files Edited sidebar.
 * - current-changes: Show only files with uncommitted git changes
 * - session-files: Show all files touched in this session/workstream
 * - all-changes: Show all uncommitted files in the repository (default)
 */
export type FileScopeMode = 'current-changes' | 'session-files' | 'all-changes';

/**
 * Content displayed in the Agent mode right panel.
 * - edited-files: the existing navigable file tree
 * - review: collapsed inline diffs for the workstream's changes
 * - session-chat: a paired conversation that can inspect and interact with the active session
 * - overview: Progress, the run sheet of the selected session's coordinator, with live session state
 */
export type AgentRightPanelMode = 'edited-files' | 'review' | 'session-chat' | 'file-viewer' | 'overview'
  | `ext:${string}:${string}`;
export type AgentAuxiliaryPanelMode = Exclude<AgentRightPanelMode, 'file-viewer'>;

function isExtensionRightPanelMode(value: unknown): value is `ext:${string}:${string}` {
  return typeof value === 'string' && /^ext:.+:.+$/.test(value);
}

export function normalizeRightPanelMode(
  value: unknown,
  panels: readonly { id: AgentRightPanelMode }[] = [],
): AgentRightPanelMode {
  if (isExtensionRightPanelMode(value)) {
    return panels.some(panel => panel.id === value) ? value : 'edited-files';
  }
  return value === 'review' || value === 'session-chat' || value === 'file-viewer' || value === 'overview'
    ? value : 'edited-files';
}

// Keep the preference across startup and reloads, when the renderer may not have the bundle yet.
function savedRightPanelMode(value: unknown): AgentRightPanelMode {
  return isExtensionRightPanelMode(value) ? value : normalizeRightPanelMode(value);
}

/** Progress pane width before the operator resizes it. */
export const DEFAULT_OVERVIEW_WIDTH = 480;

function normalizeOverviewWidth(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(150, value) : null;
}

// ============================================================
// Workstream Resources (typed editor tabs)
// ============================================================

/**
 * Kind of resource that can occupy a workstream editor tab.
 * - file: a disk-backed file (canonical absolute path is the identity)
 * - tracker: a tracker item rendered as a host resource (not a fake file)
 * - feedbackRequest: a sent request's results, rendered as a host resource
 */
export type WorkstreamResourceKind = 'file' | 'tracker' | 'feedbackRequest' | 'mcpApp';

/**
 * A typed resource that can live in the shared workstream editor tab strip.
 * `resourceId` is the stable, unique tab key.
 *
 * File resources use their canonical absolute path as the id so all existing
 * path-based logic keeps working. Tracker resources use a `tracker://<itemId>`
 * scheme so they can never be mistaken for a file/virtual-document path.
 */
export type WorkstreamResource =
  | ({ kind: 'mcpApp'; resourceId: string } & McpAppCallReference)
  | {
      kind: 'file';
      /** Canonical absolute file path (also the resourceId). */
      resourceId: string;
      filePath: string;
    }
  | {
      kind: 'tracker';
      /** `tracker://<trackerItemId>`. */
      resourceId: string;
      trackerItemId: string;
    }
  | {
      kind: 'feedbackRequest';
      /** `virtual://feedback-request/<orgId>/<requestId>`, built by the tab module. */
      resourceId: string;
      orgId: string;
      requestId: string;
    };

/**
 * Per-tab UI/presentation state that is safe to persist alongside identity.
 * Never contains customer body content — only tracker IDs and UI flags.
 */
export interface WorkstreamTabPresentation {
  /** Content-focus layout toggle for a shared tracker body. */
  trackerContentFocus?: boolean;
}

/**
 * A persisted workstream editor tab: a typed resource plus optional UI state.
 */
export interface PersistedWorkstreamTab {
  resource: WorkstreamResource;
  presentation?: WorkstreamTabPresentation;
}

const TRACKER_RESOURCE_PREFIX = 'tracker://';

/** Build the resourceId for a tracker resource. */
export function trackerResourceId(trackerItemId: string): string {
  return `${TRACKER_RESOURCE_PREFIX}${trackerItemId}`;
}

/** True when a resourceId identifies a tracker resource (vs. a file path). */
export function isTrackerResourceId(resourceId: string): boolean {
  return resourceId.startsWith(TRACKER_RESOURCE_PREFIX);
}

/** Build a file resource descriptor. */
export function fileResource(filePath: string): WorkstreamResource {
  return { kind: 'file', resourceId: filePath, filePath };
}

/** Build a tracker resource descriptor. */
export function trackerResource(trackerItemId: string): WorkstreamResource {
  return { kind: 'tracker', resourceId: trackerResourceId(trackerItemId), trackerItemId };
}

export function mcpAppResource({ sessionId, callId }: McpAppCallReference): WorkstreamResource {
  return { kind: 'mcpApp', resourceId: mcpAppTabId({ sessionId, callId }), sessionId, callId };
}

/**
 * Build a feedback request resource descriptor.
 *
 * The tab uri is passed in rather than built here: its format belongs to the
 * feedback request tab module, and this module stays free of that dependency.
 * A distinct kind (rather than a file resource wearing a `virtual://` path)
 * keeps the request out of the file-centric derivations below — otherwise the
 * agent is handed the tab uri as the "current file" it is looking at.
 */
export function feedbackRequestResource(
  { resourceId, orgId, requestId }: { resourceId: string; orgId: string; requestId: string }
): WorkstreamResource {
  return { kind: 'feedbackRequest', resourceId, orgId, requestId };
}

/**
 * Complete state for a single workstream.
 * This is the single source of truth for all workstream-related state.
 */
export interface WorkstreamState {
  // ===== Identity =====
  /** Root session ID (workstream ID) */
  id: string;
  /** Type of workstream */
  type: WorkstreamType;

  // ===== Hierarchy (for workstreams) =====
  /** Child session IDs (empty for single sessions) */
  childSessionIds: string[];
  /** Currently active child session ID */
  activeChildId: string | null;

  // ===== Worktree Info (for worktrees) =====
  /** Worktree ID if this is a worktree session */
  worktreeId: string | null;
  /** Resolved worktree path (cached so it's available synchronously on remount) */
  worktreePath: string | null;

  /** Explicit sidebar expansion; null follows active/unread descendants. */
  treeExpanded: boolean | null;

  // ===== UI State (persisted per-workstream) =====
  /** Layout mode (split/editor/transcript) */
  layoutMode: WorkstreamLayoutMode;
  /** Split ratio (0-1), remembered when toggling back to split mode */
  splitRatio: number;
  /** Whether the files edited sidebar is visible */
  filesSidebarVisible: boolean;
  /** Content displayed in the Agent mode right panel */
  rightPanelMode: AgentRightPanelMode;
  lastAuxiliaryPanelMode: AgentAuxiliaryPanelMode;
  /** Null uses 45% of the available workstream width until resized. */
  fileViewerWidth: number | null;
  /** Progress pane width; null uses DEFAULT_OVERVIEW_WIDTH until resized. */
  overviewWidth: number | null;
  /**
   * True once the workstream's selected session first resolved to a confirmed
   * run sheet. That one time may switch an open panel on untouched Changes to
   * Progress (`offerProgressAtom`); never again, so a later choice holds.
   */
  overviewAutoSelected: boolean;
  /**
   * True once the operator chose a right-panel mode in the pane switcher or
   * the window menu. The one-time Progress selection never overrides that
   * choice, even one made before the session first had a run sheet.
   */
  rightPanelModePicked: boolean;
  /** Normal chat session paired with each source session in the right panel. */
  sessionChatSessionIds: Record<string, string>;

  // ===== Editor Tabs (within this workstream) =====
  /**
   * Open editor tabs as typed resources (files and trackers).
   * This is the single source of truth for the shared workstream tab strip.
   * Legacy `openFilePaths`/`activeFilePath` state migrates into `kind:'file'`
   * resources on load (see migrateWorkstreamResources).
   */
  openResources: PersistedWorkstreamTab[];
  /** resourceId of the currently active tab (file path or `tracker://<id>`). */
  activeResourceId: string | null;

  // ===== Git Commit State (for Manual/Smart mode) =====
  /** Files selected for commit (staged in UI) */
  stagedFiles: string[];
  /** Commit message being composed */
  commitMessage: string;
  /** Active AI proposal ID (when AI proposed a commit) */
  activeProposalId: string | null;

  // ===== Files Edited Sidebar Settings =====
  /** File scope mode for the Files Edited sidebar */
  fileScopeMode: FileScopeMode;
}

/**
 * Create default workstream state for a session ID.
 */
function createDefaultState(id: string, filesSidebarVisible: boolean): WorkstreamState {
  return {
    id,
    type: 'single',
    childSessionIds: [],
    activeChildId: null,
    worktreeId: null,
    worktreePath: null,
    treeExpanded: null,
    layoutMode: 'transcript', // Start with transcript maximized
    splitRatio: 0.5,
    filesSidebarVisible,
    rightPanelMode: 'edited-files',
    lastAuxiliaryPanelMode: 'edited-files',
    fileViewerWidth: null,
    overviewWidth: null,
    overviewAutoSelected: false,
    rightPanelModePicked: false,
    sessionChatSessionIds: {},
    openResources: [],
    activeResourceId: null,
    stagedFiles: [],
    commitMessage: '',
    activeProposalId: null,
    fileScopeMode: 'all-changes', // Default to showing all changes
  };
}

/**
 * Legacy persisted shape for workstream editor tabs (pre-typed-resources).
 * Older workspace state stored `openFilePaths`/`activeFilePath`; newer state
 * stores `openResources`/`activeResourceId`.
 */
interface LegacyWorkstreamTabState {
  openFilePaths?: unknown;
  activeFilePath?: unknown;
  openResources?: unknown;
  activeResourceId?: unknown;
}

/**
 * Normalize persisted tab state into typed resources.
 *
 * - If `openResources` already exists, defensively normalize its array shape.
 * - Otherwise migrate legacy `openFilePaths`/`activeFilePath` into `kind:'file'`
 *   resources, preserving order and the active tab.
 *
 * Exported for unit testing (state-persistence migration safety).
 */
export function migrateWorkstreamResources(
  raw: LegacyWorkstreamTabState | undefined | null
): { openResources: PersistedWorkstreamTab[]; activeResourceId: string | null } {
  if (!raw) return { openResources: [], activeResourceId: null };

  // Preferred path: already-typed resources. Normalize defensively so stale or
  // partially-written data can't crash the read.
  if (Array.isArray(raw.openResources)) {
    const openResources: PersistedWorkstreamTab[] = [];
    for (const entry of raw.openResources) {
      const resource = (entry as PersistedWorkstreamTab | undefined)?.resource;
      if (!resource || typeof resource.resourceId !== 'string') continue;
      if (resource.kind === 'file' && typeof (resource as { filePath?: unknown }).filePath === 'string') {
        openResources.push({
          resource: fileResource((resource as { filePath: string }).filePath),
          presentation: (entry as PersistedWorkstreamTab).presentation,
        });
      } else if (
        resource.kind === 'tracker' &&
        typeof (resource as { trackerItemId?: unknown }).trackerItemId === 'string'
      ) {
        openResources.push({
          resource: trackerResource((resource as { trackerItemId: string }).trackerItemId),
          presentation: (entry as PersistedWorkstreamTab).presentation,
        });
      } else if (resource.kind === 'mcpApp' &&
        typeof resource.sessionId === 'string' && resource.sessionId &&
        typeof resource.callId === 'string' && resource.callId) {
        openResources.push({ resource: mcpAppResource(resource) });
      } else if (
        resource.kind === 'feedbackRequest' &&
        typeof (resource as { orgId?: unknown }).orgId === 'string' &&
        typeof (resource as { requestId?: unknown }).requestId === 'string'
      ) {
        const persisted = resource as { resourceId: string; orgId: string; requestId: string };
        openResources.push({
          resource: feedbackRequestResource(persisted),
          presentation: (entry as PersistedWorkstreamTab).presentation,
        });
      }
    }
    const activeResourceId =
      typeof raw.activeResourceId === 'string' &&
      openResources.some((t) => t.resource.resourceId === raw.activeResourceId)
        ? raw.activeResourceId
        : (openResources.find((t) => t.resource.kind === 'file')?.resource.resourceId ?? null);
    return { openResources, activeResourceId };
  }

  // Legacy path: build file resources from openFilePaths.
  const legacyPaths = Array.isArray(raw.openFilePaths)
    ? (raw.openFilePaths.filter((p) => typeof p === 'string') as string[])
    : [];
  const openResources = legacyPaths.map((filePath) => ({ resource: fileResource(filePath) }));
  const legacyActive = typeof raw.activeFilePath === 'string' ? raw.activeFilePath : null;
  const activeResourceId =
    legacyActive && legacyPaths.includes(legacyActive)
      ? legacyActive
      : (legacyPaths[0] ?? null);
  return { openResources, activeResourceId };
}

// ============================================================
// Backing Store
// ============================================================

/**
 * Single Map storing all workstream state.
 * This persists for the app lifecycle and prevents GC issues.
 */
const workstreamStatesAtom = atom<Map<string, WorkstreamState>>(new Map());

/**
 * Flag indicating whether workspace workstream states have been loaded from disk.
 * Used to prevent race conditions where loadSessionChildrenAtom runs before
 * persisted state is restored.
 */
export const workstreamStatesLoadedAtom = atom<boolean>(false);

/** The project whose workstream states are in memory; null while they are being read. */
export const workstreamStatesProjectAtom = atom<string | null>(null);

/**
 * Whether the states of this particular project are loaded.
 * `workstreamStatesLoadedAtom` stays true after the window's first load, so on
 * a project switch it says nothing about the project being switched to.
 */
export const workstreamStatesLoadedForAtom = atomFamily((workspacePath: string) =>
  atom((get) => sameProjectPath(get(workstreamStatesProjectAtom), workspacePath))
);

// ============================================================
// Per-Workstream State Atom
// ============================================================

/**
 * Per-workstream state atom family.
 * Reads from and writes to the backing store.
 *
 * Usage:
 * - Read: get(workstreamStateAtom(id))
 * - Write: set(workstreamStateAtom(id), { field: value })
 *
 * Partial updates are supported - only provide the fields you want to change.
 */
export const workstreamStateAtom = atomFamily((workstreamId: string) =>
  atom(
    // Read
    (get) => {
      const map = get(workstreamStatesAtom);
      const stored = map.get(workstreamId);
      // Deep merge with defaults ensures all fields have values, even nested ones.
      // This handles old persisted state that's missing newly added fields.
      let state = deepMergeWorkstreamState(
        createDefaultState(workstreamId, get(agentRightPanelVisibleAtom)),
        stored
      );

      // Normalize/migrate editor tabs into typed resources. Legacy state stored
      // openFilePaths/activeFilePath; migrate it into kind:'file' resources so
      // downstream code only ever sees the typed-resource shape.
      const { openResources, activeResourceId } = migrateWorkstreamResources(
        stored as LegacyWorkstreamTabState | undefined
      );
      if (
        state.openResources !== openResources ||
        state.activeResourceId !== activeResourceId
      ) {
        state = { ...state, openResources, activeResourceId };
      }

      // Auto-determine type based on state if not explicitly set
      if (state.type === 'single') {
        if (state.worktreeId) {
          state = { ...state, type: 'worktree' };
        } else if (state.childSessionIds.length > 0) {
          state = { ...state, type: 'workstream' };
        }
      }

      return state;
    },
    // Write (supports partial updates)
    (get, set, update: Partial<WorkstreamState>) => {
      const map = new Map(get(workstreamStatesAtom));
      const current = map.get(workstreamId)
        ?? createDefaultState(workstreamId, get(agentRightPanelVisibleAtom));
      const updated = { ...current, ...update };
      // console.log(`[workstreamState] Updating workstream ${workstreamId}:`, JSON.stringify(update), '→', JSON.stringify(updated));
      map.set(workstreamId, updated);
      set(workstreamStatesAtom, map);

      // Schedule debounced persistence
      schedulePersist(workstreamId);
    }
  )
);

/**
 * Removes every open editor resource that `match` selects from every
 * workstream, moving the active tab to the last remaining one when the active
 * tab was removed. For tabs whose backing object ended while their strip was
 * not mounted. Returns the ids of the workstreams that changed.
 */
export function dropWorkstreamResources(match: (resourceId: string) => boolean): string[] {
  const changed: string[] = [];
  for (const workstreamId of [...store.get(workstreamStatesAtom).keys()]) {
    const state = store.get(workstreamStateAtom(workstreamId));
    const kept = state.openResources.filter((t) => !match(t.resource.resourceId));
    if (kept.length === state.openResources.length) continue;
    const activeGone = state.activeResourceId != null && match(state.activeResourceId);
    store.set(workstreamStateAtom(workstreamId), {
      openResources: kept,
      ...(activeGone ? { activeResourceId: kept[kept.length - 1]?.resource.resourceId ?? null } : {}),
    });
    changed.push(workstreamId);
  }
  return changed;
}

/**
 * Sets the explicit tree expansion of many parents in one store update, as
 * "Collapse all" / "Expand all" do. Parents already at the target are left
 * alone, and each changed parent persists through the usual debounced path.
 */
export const setTreeExpandedForAtom = atom(
  null,
  (get, set, { ids, expanded }: { ids: readonly string[]; expanded: boolean }) => {
    const current = get(workstreamStatesAtom);
    const map = new Map(current);
    const panelVisible = get(agentRightPanelVisibleAtom);
    const changed: string[] = [];
    for (const id of new Set(ids)) {
      const existing = map.get(id);
      if (existing?.treeExpanded === expanded) continue;
      map.set(id, { ...(existing ?? createDefaultState(id, panelVisible)), treeExpanded: expanded });
      changed.push(id);
    }
    if (!changed.length) return;
    set(workstreamStatesAtom, map);
    changed.forEach(schedulePersist);
  }
);

// ============================================================
// Derived Atoms (Read-Only Slices)
// ============================================================

/**
 * Workstream type (single/workstream/worktree).
 */
export const workstreamTypeAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).type)
);

/**
 * Active child session ID within a workstream.
 */
export const workstreamActiveChildAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).activeChildId)
);

/**
 * Child session IDs for a workstream.
 */
export const workstreamChildrenAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).childSessionIds)
);

/**
 * Layout mode for a workstream.
 */
export const workstreamLayoutModeAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).layoutMode)
);

/**
 * Split ratio for a workstream.
 */
export const workstreamSplitRatioAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).splitRatio)
);

/**
 * Files sidebar visibility for a workstream.
 */
export const workstreamFilesSidebarVisibleAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).filesSidebarVisible)
);

/**
 * Whether the Progress mode is available: the planning extension, which
 * switches run sheet features, is enabled. Kept current from the extension
 * loader by `plugins/registerRunSheetHost.ts`; false until extensions load.
 */
export const overviewPanelAvailableAtom = atom(false);

/**
 * Active content mode for the Agent right panel. A saved Progress or extension
 * mode stays in workstream state while its contribution is unavailable.
 */
export const workstreamRightPanelModeAtom = atomFamily((id: string) =>
  atom((get) => {
    const state = get(workstreamStateAtom(id));
    const mode = state.rightPanelMode === 'file-viewer' && get(agentFilePlacementAtom) === 'above'
      ? state.lastAuxiliaryPanelMode : state.rightPanelMode;
    if (mode === 'overview' && !get(overviewPanelAvailableAtom)) return 'edited-files';
    return normalizeRightPanelMode(mode, isExtensionRightPanelMode(mode) ? get(extensionAgentPanelsAtom) : []);
  })
);

/**
 * Normal chat sessions paired with source sessions in the Agent right panel.
 */
export const workstreamSessionChatIdsAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).sessionChatSessionIds)
);

/**
 * All open resources (files + trackers) in a workstream, in tab order.
 */
export const workstreamOpenResourcesAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).openResources)
);

/**
 * The active resource in a workstream (or null).
 */
export const workstreamActiveResourceAtom = atomFamily((id: string) =>
  atom((get) => {
    const state = get(workstreamStateAtom(id));
    if (!state.activeResourceId) return null;
    return (
      state.openResources.find((t) => t.resource.resourceId === state.activeResourceId) ?? null
    );
  })
);

/**
 * Open file paths in a workstream (file resources only).
 * Back-compat derivation for existing file-centric consumers.
 */
export const workstreamOpenFilesAtom = atomFamily((id: string) =>
  atom((get) =>
    get(workstreamStateAtom(id))
      .openResources.filter((t) => t.resource.kind === 'file')
      .map((t) => (t.resource as { filePath: string }).filePath)
  )
);

/**
 * Active file path in a workstream (null when the active resource is not a file).
 * Back-compat derivation for existing file-centric consumers.
 */
export const workstreamActiveFileAtom = atomFamily((id: string) =>
  atom((get) => {
    const active = get(workstreamActiveResourceAtom(id));
    return active?.resource.kind === 'file' ? active.resource.filePath : null;
  })
);

/**
 * Worktree ID for a workstream (null if not a worktree).
 */
export const workstreamWorktreeIdAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).worktreeId)
);

/**
 * Resolved worktree path for a workstream (null if not a worktree).
 * Cached in state so it's available synchronously on remount.
 */
export const workstreamWorktreePathAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).worktreePath)
);

/**
 * Whether a workstream has children (is a workstream parent).
 */
export const workstreamHasChildrenAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).childSessionIds.length > 0)
);

/**
 * Whether a workstream has any open file tabs.
 * Back-compat: file resources only.
 */
export const workstreamHasOpenFilesAtom = atomFamily((id: string) =>
  atom((get) =>
    get(workstreamStateAtom(id)).openResources.some((t) => t.resource.kind === 'file')
  )
);

/**
 * Whether a workstream has any open resource tabs (files OR trackers).
 * This is the atom that should gate the split/editor layout so a workstream
 * with only tracker tabs (no files) does not collapse to transcript-only.
 */
export const workstreamHasOpenResourcesAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).openResources.length > 0)
);

/**
 * Staged files for git commit in a workstream.
 */
export const workstreamStagedFilesAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).stagedFiles)
);

/**
 * Commit message being composed in a workstream.
 */
export const workstreamCommitMessageAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).commitMessage)
);

// activeProposalId atoms removed - git commit proposals handled by widget
// Widget renders directly from tool call data, no atoms needed

/**
 * File scope mode for the Files Edited sidebar in a workstream.
 */
export const workstreamFileScopeModeAtom = atomFamily((id: string) =>
  atom((get) => get(workstreamStateAtom(id)).fileScopeMode)
);

// ============================================================
// Worktree Session Tracking
// ============================================================

/**
 * Map of worktree ID -> last active session ID.
 * Tracks which session was most recently viewed for each worktree.
 * This enables returning to the last active session when clicking a worktree header.
 * This state is persisted to workspace state for continuity across app restarts.
 */
const worktreeActiveSessionMapAtom = atom<Map<string, string>>(new Map());

/**
 * Get the last active session ID for a worktree.
 */
export const worktreeActiveSessionAtom = atomFamily((worktreeId: string) =>
  atom((get) => get(worktreeActiveSessionMapAtom).get(worktreeId) ?? null)
);

// Debounce timer for worktree active session persistence
let worktreeActiveSessionPersistTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Schedule persistence of worktree active sessions.
 * Debounced to avoid excessive IPC calls when rapidly switching sessions.
 */
function scheduleWorktreeActiveSessionPersist(): void {
  if (!currentWorkspacePath) return;

  if (worktreeActiveSessionPersistTimer) {
    clearTimeout(worktreeActiveSessionPersistTimer);
  }

  worktreeActiveSessionPersistTimer = setTimeout(async () => {
    worktreeActiveSessionPersistTimer = null;

    try {
      const map = store.get(worktreeActiveSessionMapAtom);
      const worktreeActiveSessions: Record<string, string> = {};
      map.forEach((sessionId, worktreeId) => {
        worktreeActiveSessions[worktreeId] = sessionId;
      });

      await window.electronAPI.invoke('workspace:update-state', currentWorkspacePath!, {
        worktreeActiveSessions,
      });
    } catch (err) {
      console.error('[workstreamState] Failed to persist worktree active sessions:', err);
    }
  }, 500);
}

/**
 * Set the active session for a worktree.
 * Persisted to workspace state for continuity across app restarts.
 */
export const setWorktreeActiveSessionAtom = atom(
  null,
  (get, set, { worktreeId, sessionId }: { worktreeId: string; sessionId: string }) => {
    const map = new Map(get(worktreeActiveSessionMapAtom));
    map.set(worktreeId, sessionId);
    set(worktreeActiveSessionMapAtom, map);

    // Schedule debounced persistence
    scheduleWorktreeActiveSessionPersist();
  }
);

// ============================================================
// Action Atoms (Mutations)
// ============================================================

/**
 * Set the active child session within a workstream.
 */
export const setWorkstreamActiveChildAtom = atom(
  null,
  (get, set, { workstreamId, childId }: { workstreamId: string; childId: string }) => {
    set(workstreamStateAtom(workstreamId), { activeChildId: childId });
  }
);

/**
 * Set the layout mode for a workstream.
 */
export const setWorkstreamLayoutModeAtom = atom(
  null,
  (get, set, { workstreamId, mode }: { workstreamId: string; mode: WorkstreamLayoutMode }) => {
    set(workstreamStateAtom(workstreamId), { layoutMode: mode });
  }
);

/**
 * Set the split ratio for a workstream.
 */
export const setWorkstreamSplitRatioAtom = atom(
  null,
  (get, set, { workstreamId, ratio }: { workstreamId: string; ratio: number }) => {
    // Clamp ratio between 0.1 and 0.9 to prevent either panel from being too small
    const clampedRatio = Math.max(0.1, Math.min(0.9, ratio));
    set(workstreamStateAtom(workstreamId), { splitRatio: clampedRatio });
  }
);

/**
 * The user showed or hid the files sidebar. New sessions start the same way.
 */
export const toggleWorkstreamFilesSidebarAtom = atom(
  null,
  (get, set, workstreamId: string) => {
    const visible = !get(workstreamFilesSidebarVisibleAtom(workstreamId));
    set(workstreamStateAtom(workstreamId), { filesSidebarVisible: visible });
    set(rememberAgentRightPanelVisibleAtom, visible);
  }
);

/**
 * Select the content displayed in the Agent right panel.
 */
export const setWorkstreamRightPanelModeAtom = atom(
  null,
  (
    get,
    set,
    { workstreamId, mode }: { workstreamId: string; mode: AgentRightPanelMode }
  ) => {
    const previous = get(workstreamStateAtom(workstreamId));
    const previousMode = isExtensionRightPanelMode(previous.rightPanelMode)
      ? previous.rightPanelMode : get(workstreamRightPanelModeAtom(workstreamId));
    if (mode === 'file-viewer') set(setAgentFilePlacementAtom, 'right');
    set(workstreamStateAtom(workstreamId), {
      rightPanelMode: mode,
      lastAuxiliaryPanelMode: mode !== 'file-viewer' ? mode
        : previousMode !== 'file-viewer' ? previousMode : previous.lastAuxiliaryPanelMode,
    });
  }
);

/** Record that the operator picked a right-panel mode through the picker (see `rightPanelModePicked`). */
export const recordRightPanelPickAtom = atom(null, (get, set, workstreamId: string) => {
  if (get(workstreamStateAtom(workstreamId)).rightPanelModePicked) return;
  set(workstreamStateAtom(workstreamId), { rightPanelModePicked: true });
});

/**
 * Persist or clear the normal chat session paired with a source session.
 */
export const setWorkstreamSessionChatIdAtom = atom(
  null,
  (
    get,
    set,
    {
      workstreamId,
      targetSessionId,
      chatSessionId,
    }: {
      workstreamId: string;
      targetSessionId: string;
      chatSessionId: string | null;
    }
  ) => {
    const current = get(workstreamSessionChatIdsAtom(workstreamId));
    const next = { ...current };
    if (chatSessionId) {
      next[targetSessionId] = chatSessionId;
    } else {
      delete next[targetSessionId];
    }
    set(workstreamStateAtom(workstreamId), { sessionChatSessionIds: next });
  }
);

/**
 * Add a file to the workstream's open resources (or focus it if already open).
 */
export const addWorkstreamFileAtom = atom(
  null,
  (get, set, { workstreamId, filePath }: { workstreamId: string; filePath: string }) => {
    set(openWorkstreamResourceAtom, { workstreamId, resource: fileResource(filePath) });
  }
);

/**
 * Open a tracker as a workstream resource tab (or focus it if already open).
 */
export const addWorkstreamTrackerAtom = atom(
  null,
  (get, set, { workstreamId, trackerItemId }: { workstreamId: string; trackerItemId: string }) => {
    set(openWorkstreamResourceAtom, { workstreamId, resource: trackerResource(trackerItemId) });
  }
);

/**
 * Open a sent request's results as a workstream resource tab (or focus it if
 * already open). The caller supplies the tab uri as the resource id.
 */
export const addWorkstreamFeedbackRequestAtom = atom(
  null,
  (
    get,
    set,
    {
      workstreamId,
      resourceId,
      orgId,
      requestId,
    }: { workstreamId: string; resourceId: string; orgId: string; requestId: string }
  ) => {
    set(openWorkstreamResourceAtom, {
      workstreamId,
      resource: feedbackRequestResource({ resourceId, orgId, requestId }),
    });
  }
);

/**
 * Open (or focus) any typed resource in the workstream tab strip.
 * Opening an already-open resource focuses the existing tab rather than
 * duplicating it. This is the single primitive both file and tracker opens
 * route through.
 */
export const openWorkstreamResourceAtom = atom(
  null,
  (get, set, { workstreamId, resource }: { workstreamId: string; resource: WorkstreamResource }) => {
    const state = get(workstreamStateAtom(workstreamId));
    const existing = state.openResources.find(
      (t) => t.resource.resourceId === resource.resourceId
    );

    if (existing) {
      // Already open — just focus it.
      set(workstreamStateAtom(workstreamId), { activeResourceId: resource.resourceId });
      return;
    }

    set(workstreamStateAtom(workstreamId), {
      openResources: [...state.openResources, { resource }],
      activeResourceId: resource.resourceId,
    });
  }
);

/**
 * Close a resource tab by its resourceId. When the active tab is closed the
 * focus moves to the previous tab (or the first remaining tab).
 */
export const closeWorkstreamResourceAtom = atom(
  null,
  (get, set, { workstreamId, resourceId }: { workstreamId: string; resourceId: string }) => {
    const state = get(workstreamStateAtom(workstreamId));
    const closingIndex = state.openResources.findIndex(
      (t) => t.resource.resourceId === resourceId
    );
    if (closingIndex === -1) return;

    const newResources = state.openResources.filter(
      (t) => t.resource.resourceId !== resourceId
    );

    let newActiveId = state.activeResourceId;
    if (state.activeResourceId === resourceId) {
      // Prefer the neighbor to the left, else the new first tab, else null.
      const fallback = newResources[closingIndex - 1] ?? newResources[0];
      newActiveId = fallback?.resource.resourceId ?? null;
    }

    set(workstreamStateAtom(workstreamId), {
      openResources: newResources,
      activeResourceId: newActiveId,
    });
  }
);

/**
 * Close a file in the workstream's editor tabs (file resourceId == path).
 */
export const closeWorkstreamFileAtom = atom(
  null,
  (get, set, { workstreamId, filePath }: { workstreamId: string; filePath: string }) => {
    set(closeWorkstreamResourceAtom, { workstreamId, resourceId: filePath });
  }
);

/**
 * Set the active resource tab by resourceId.
 */
export const setWorkstreamActiveResourceAtom = atom(
  null,
  (get, set, { workstreamId, resourceId }: { workstreamId: string; resourceId: string | null }) => {
    set(workstreamStateAtom(workstreamId), { activeResourceId: resourceId });
  }
);

/**
 * Replace the full ordered resource list for a workstream from the live tab
 * strip. Used by WorkstreamEditorTabs, which now projects BOTH file and tracker
 * resources into TabsContext, so it owns the whole ordered set on each change.
 */
export const setWorkstreamResourcesAtom = atom(
  null,
  (
    get,
    set,
    {
      workstreamId,
      resources,
      activeResourceId,
    }: {
      workstreamId: string;
      resources: WorkstreamResource[];
      activeResourceId: string | null;
    }
  ) => {
    // Preserve existing per-tab presentation state (e.g. tracker content focus)
    // across this rebuild-from-tabs so the persist effect doesn't clobber it.
    const current = get(workstreamStateAtom(workstreamId));
    const prevPresentation = new Map(
      current.openResources.map((t) => [t.resource.resourceId, t.presentation])
    );
    set(workstreamStateAtom(workstreamId), {
      openResources: resources.map((resource) => {
        const presentation = prevPresentation.get(resource.resourceId);
        return presentation ? { resource, presentation } : { resource };
      }),
      activeResourceId,
    });
  }
);

/**
 * Set the content-focus flag for a tracker resource tab (per-tab presentation).
 * Persisted with the tab so focus survives close/reopen and app restart.
 */
export const setWorkstreamTrackerFocusAtom = atom(
  null,
  (
    get,
    set,
    { workstreamId, resourceId, focus }: { workstreamId: string; resourceId: string; focus: boolean }
  ) => {
    const state = get(workstreamStateAtom(workstreamId));
    const openResources = state.openResources.map((t) =>
      t.resource.resourceId === resourceId
        ? { ...t, presentation: { ...t.presentation, trackerContentFocus: focus } }
        : t
    );
    set(workstreamStateAtom(workstreamId), { openResources });
  }
);

/**
 * Read the persisted content-focus flag for one tracker tab. Keyed by
 * `${workstreamId}::${resourceId}` so consumers only re-render when THIS tab's
 * focus flips, not on unrelated workstream-state changes.
 */
export const workstreamTrackerFocusAtom = atomFamily((key: string) =>
  atom((get) => {
    const sep = key.indexOf('::');
    if (sep === -1) return false;
    const workstreamId = key.slice(0, sep);
    const resourceId = key.slice(sep + 2);
    const state = get(workstreamStateAtom(workstreamId));
    const tab = state.openResources.find((t) => t.resource.resourceId === resourceId);
    return tab?.presentation?.trackerContentFocus ?? false;
  })
);

/**
 * Replace the FILE resources of a workstream from the file-tabs component while
 * preserving any non-file (tracker) resources and their relative order.
 *
 * The file editor tabs component (WorkstreamEditorTabs) only knows about files;
 * it must not clobber tracker resources that live in the same strip. This
 * merges the given file list back into openResources: tracker tabs keep their
 * positions, files are reconciled to `filePaths` in order.
 */
export const setWorkstreamFileResourcesAtom = atom(
  null,
  (
    get,
    set,
    {
      workstreamId,
      filePaths,
      activeFilePath,
    }: { workstreamId: string; filePaths: string[]; activeFilePath: string | null }
  ) => {
    const state = get(workstreamStateAtom(workstreamId));
    const trackerTabs = state.openResources.filter((t) => t.resource.kind === 'tracker');
    const fileTabs: PersistedWorkstreamTab[] = filePaths.map((filePath) => ({
      resource: fileResource(filePath),
    }));

    // Keep tracker tabs first (they were opened via navigation), files after.
    // Ordering within each group is preserved; interleave polish is Slice 2.
    const openResources = [...trackerTabs, ...fileTabs];

    // Preserve an active tracker tab if one is set; otherwise follow the file.
    const activeIsTracker =
      state.activeResourceId != null && isTrackerResourceId(state.activeResourceId) &&
      trackerTabs.some((t) => t.resource.resourceId === state.activeResourceId);
    const activeResourceId = activeIsTracker
      ? state.activeResourceId
      : (activeFilePath ?? null);

    set(workstreamStateAtom(workstreamId), { openResources, activeResourceId });
  }
);

/**
 * Add a child session to a workstream.
 * Updates the parent's child list and the child's type.
 */
export const addWorkstreamChildAtom = atom(
  null,
  (get, set, { workstreamId, childId }: { workstreamId: string; childId: string }) => {
    const state = get(workstreamStateAtom(workstreamId));

    // Update parent
    set(workstreamStateAtom(workstreamId), {
      type: 'workstream',
      childSessionIds: [...state.childSessionIds, childId],
      activeChildId: childId, // Make new child active
    });
  }
);

// ===== Git Commit State Actions =====

/**
 * Set staged files for a workstream.
 */
export const setWorkstreamStagedFilesAtom = atom(
  null,
  (get, set, { workstreamId, files }: { workstreamId: string; files: string[] }) => {
    set(workstreamStateAtom(workstreamId), { stagedFiles: files });
  }
);

/**
 * Toggle a file's staged state in a workstream.
 */
export const toggleWorkstreamStagedFileAtom = atom(
  null,
  (get, set, { workstreamId, filePath }: { workstreamId: string; filePath: string }) => {
    const state = get(workstreamStateAtom(workstreamId));
    const isStaged = state.stagedFiles.includes(filePath);
    const newStaged = isStaged
      ? state.stagedFiles.filter(f => f !== filePath)
      : [...state.stagedFiles, filePath];
    set(workstreamStateAtom(workstreamId), { stagedFiles: newStaged });
  }
);

/**
 * Set commit message for a workstream.
 */
export const setWorkstreamCommitMessageAtom = atom(
  null,
  (get, set, { workstreamId, message }: { workstreamId: string; message: string }) => {
    set(workstreamStateAtom(workstreamId), { commitMessage: message });
  }
);

/**
 * Clear git commit state for a workstream (after successful commit).
 */
export const clearWorkstreamGitStateAtom = atom(
  null,
  (get, set, workstreamId: string) => {
    set(workstreamStateAtom(workstreamId), {
      stagedFiles: [],
      commitMessage: '',
      activeProposalId: null,
    });
  }
);

/**
 * Set file scope mode for a workstream.
 */
export const setWorkstreamFileScopeModeAtom = atom(
  null,
  (get, set, { workstreamId, mode }: { workstreamId: string; mode: FileScopeMode }) => {
    set(workstreamStateAtom(workstreamId), { fileScopeMode: mode });
  }
);

/**
 * Convert a single session into a workstream.
 * Creates the workstream structure and updates state.
 */
export const transferSessionStateToWrapperAtom = atom(
  null,
  (
    get,
    set,
    {
      sessionId,
      parentId,
      siblingId,
    }: { sessionId: string; parentId: string; siblingId?: string }
  ) => {
    // Get the current session's state to preserve UI settings
    const currentState = get(workstreamStateAtom(sessionId));

    // Create parent workstream state, inheriting UI settings from the original session.
    // When siblingId is omitted (drag-drop conversion) the original session is the only
    // child and becomes the active child.
    const childSessionIds = siblingId ? [sessionId, siblingId] : [sessionId];
    const activeChildId = siblingId ?? sessionId;
    set(workstreamStateAtom(parentId), {
      id: parentId,
      type: 'workstream',
      childSessionIds,
      activeChildId,
      worktreeId: null,
      worktreePath: null,
      // Inherit UI state from original session
      layoutMode: currentState.layoutMode,
      splitRatio: currentState.splitRatio,
      filesSidebarVisible: currentState.filesSidebarVisible,
      rightPanelMode: currentState.rightPanelMode,
      lastAuxiliaryPanelMode: currentState.lastAuxiliaryPanelMode,
      fileViewerWidth: currentState.fileViewerWidth,
      overviewWidth: currentState.overviewWidth,
      overviewAutoSelected: currentState.overviewAutoSelected,
      rightPanelModePicked: currentState.rightPanelModePicked,
      sessionChatSessionIds: currentState.sessionChatSessionIds,
      openResources: currentState.openResources,
      activeResourceId: currentState.activeResourceId,
      // Inherit git state from original session
      stagedFiles: currentState.stagedFiles,
      commitMessage: currentState.commitMessage,
      activeProposalId: currentState.activeProposalId,
      // Inherit sidebar settings from original session
      fileScopeMode: currentState.fileScopeMode,
    });

    // Clear the original session's state (it's now a child, state lives on parent)
    set(workstreamStateAtom(sessionId), {
      id: sessionId,
      type: 'single',
      childSessionIds: [],
      activeChildId: null,
      worktreeId: null,
      worktreePath: null,
      layoutMode: 'transcript',
      splitRatio: 0.5,
      filesSidebarVisible: true,
      rightPanelMode: 'edited-files',
      lastAuxiliaryPanelMode: 'edited-files',
      fileViewerWidth: null,
      overviewWidth: null,
      overviewAutoSelected: false,
      rightPanelModePicked: false,
      sessionChatSessionIds: {},
      openResources: [],
      activeResourceId: null,
      stagedFiles: [],
      commitMessage: '',
      activeProposalId: null,
      fileScopeMode: 'all-changes',
    });

    // Initialize sibling state (only when a sibling was created)
    if (siblingId) {
      set(workstreamStateAtom(siblingId), createDefaultState(siblingId, get(agentRightPanelVisibleAtom)));
    }
  }
);

/**
 * Clean up workstream state when a workstream is closed or deleted.
 */
export const cleanupWorkstreamAtom = atom(null, (get, set, workstreamId: string) => {
  // Remove from backing store
  const map = new Map(get(workstreamStatesAtom));
  map.delete(workstreamId);
  set(workstreamStatesAtom, map);

  // Clear persist timer
  const pending = pendingSaves.get(workstreamId);
  if (pending) {
    clearTimeout(pending.timer);
    pendingSaves.delete(workstreamId);
  }

  // Remove atom family instance
  workstreamStateAtom.remove(workstreamId);
});

// ============================================================
// Persistence
// ============================================================

// Track workspace path for persistence
let currentWorkspacePath: string | null = null;

// Debounced saves that have not run yet, per workstream
const pendingSaves = new Map<string, { timer: ReturnType<typeof setTimeout>; save: () => Promise<void> }>();

/** Run every debounced save now, while the states they read are still in memory. */
function flushPendingSaves(): void {
  for (const { timer, save } of [...pendingSaves.values()]) {
    clearTimeout(timer);
    void save();
  }
}

/**
 * Schedule persistence of workstream state.
 * Debounced to avoid excessive IPC calls during drag operations.
 */
function schedulePersist(workstreamId: string): void {
  if (!currentWorkspacePath) {
    throw new Error('[workstreamState] Cannot persist - initWorkstreamState not called');
  }
  const workspacePath = currentWorkspacePath;

  // Clear any existing timer for this workstream
  clearTimeout(pendingSaves.get(workstreamId)?.timer);

  // Schedule persistence
  const save = async () => {
    pendingSaves.delete(workstreamId);

    // While states are being read, or with another project's in memory, this
    // one reads as defaults and saving it would erase its stored tabs and layout.
    const loadedProject = store.get(workstreamStatesProjectAtom);
    if (loadedProject ? !sameProjectPath(loadedProject, workspacePath) : loadingWorkspacePath) return;

    try {
      const state = store.get(workstreamStateAtom(workstreamId));
      // console.log(`[workstreamState] Persisting workstream ${workstreamId}:`, JSON.stringify(state));
      // Send only this workstream's entry. Reading the whole workspace state
      // here and spreading every other entry back made each persist cost a
      // multi-megabyte round trip once enough workstreams had accumulated.
      await window.electronAPI.invoke('workspace:set-workstream-state', {
        workspacePath,
        workstreamId,
        state,
      });
      // console.log(`[workstreamState] Persist complete for ${workstreamId}`);
    } catch (err) {
      console.error('[workstreamState] Failed to persist state:', err);
    }
  };

  pendingSaves.set(workstreamId, { timer: setTimeout(save, 500), save });
}

// ============================================================
// Initialization
// ============================================================

/** The project whose workstream states are loaded in this window, if any. */
export function getLoadedWorkstreamProject(): string | null {
  return currentWorkspacePath;
}

/**
 * Append a tab to a workstream's saved state in a project whose states are
 * not loaded in this window. Main applies it in one step to the stored entry,
 * so concurrent appends (and a racing save of other fields) all survive, and
 * tells any window that has the project loaded so its own next save keeps the
 * tab. `matchBaseUri` treats a saved resource with that base as the same tab.
 */
export async function appendResourceToSavedWorkstream(
  projectPath: string,
  workstreamId: string,
  resourceId: string,
  matchBaseUri?: string,
): Promise<boolean> {
  const result = await window.electronAPI.invoke('workspace:append-workstream-resource', {
    workspacePath: projectPath,
    workstreamId,
    resourceId,
    matchBaseUri,
  });
  return result?.appended === true;
}

/** Project whose states are being read by `loadWorkstreamStates`, and appends that landed meanwhile. */
let loadingWorkspacePath: string | null = null;
let appendsDuringLoad: Array<{ workstreamId: string; resourceId: string; matchBaseUri?: string }> = [];

function sameProjectPath(a: string | null, b: string | null): boolean {
  const norm = (p: string | null) => (p ? p.replace(/[\\/]+$/, '') : p);
  return !!a && !!b && norm(a) === norm(b);
}

/** True while this window is reading `workspacePath`'s saved workstream states. */
export function isLoadingWorkstreamStates(workspacePath: string): boolean {
  return sameProjectPath(loadingWorkspacePath, workspacePath);
}

/**
 * Apply a tab main appended to `workspacePath`'s saved state to this window's
 * loaded copy, so this window's next save of that workstream keeps it. Queued
 * when the project's states are still being read, and ignored when another
 * project is loaded here.
 */
export function applyAppendedWorkstreamResource(
  workspacePath: string,
  workstreamId: string,
  resourceId: string,
  matchBaseUri?: string,
): void {
  if (isLoadingWorkstreamStates(workspacePath)) {
    appendsDuringLoad.push({ workstreamId, resourceId, matchBaseUri });
    return;
  }
  if (!sameProjectPath(currentWorkspacePath, workspacePath)) return;
  const state = store.get(workstreamStateAtom(workstreamId));
  if (state.openResources.some((t) => isSameWorkstreamResource(t.resource.resourceId, resourceId, matchBaseUri))) {
    return;
  }
  store.set(workstreamStateAtom(workstreamId), {
    openResources: [...state.openResources, { resource: fileResource(resourceId) }],
  });
}

/**
 * Initialize workstream state module with workspace path.
 * Call this when workspace path is known.
 */
export function initWorkstreamState(workspacePath: string): void {
  currentWorkspacePath = workspacePath;
}

// Identifies the newest load; older ones are ignored when they answer late.
let latestLoad = 0;

/**
 * Load all saved workstream states from workspace state.
 * Call this on app startup or workspace open.
 */
export async function loadWorkstreamStates(workspacePath: string): Promise<void> {
  flushPendingSaves();
  const load = ++latestLoad;
  currentWorkspacePath = workspacePath;
  loadingWorkspacePath = workspacePath;
  store.set(workstreamStatesProjectAtom, null);
  appendsDuringLoad = [];

  try {
    const workspaceState = await window.electronAPI.invoke('workspace:get-state', workspacePath, { pruneMcpAppTabs: true });
    if (load !== latestLoad) return;
    // console.log('[workstreamState] Full workspace state:', JSON.stringify(workspaceState, null, 2));

    // Load workstream states
    const saved = workspaceState?.workstreamStates ?? {};
    // console.log('[workstreamState] workstreamStates field:', JSON.stringify(saved, null, 2));

    const map = new Map<string, WorkstreamState>();
    for (const [id, state] of Object.entries(saved)) {
      map.set(id, state as WorkstreamState);
      // console.log('[workstreamState] Restored state for', id, ':', state);
    }
    store.set(workstreamStatesAtom, map);
    store.set(workstreamStatesProjectAtom, workspacePath);
    store.set(workstreamStatesLoadedAtom, true);
    if (loadingWorkspacePath === workspacePath) {
      loadingWorkspacePath = null;
      const pending = appendsDuringLoad;
      appendsDuringLoad = [];
      for (const a of pending) {
        applyAppendedWorkstreamResource(workspacePath, a.workstreamId, a.resourceId, a.matchBaseUri);
      }
    }

    // console.log('[workstreamState] Loaded states for', map.size, 'workstreams');

    // Load worktree active sessions
    const worktreeActiveSessions = workspaceState?.worktreeActiveSessions ?? {};
    const worktreeMap = new Map<string, string>();
    for (const [worktreeId, sessionId] of Object.entries(worktreeActiveSessions)) {
      worktreeMap.set(worktreeId, sessionId as string);
    }
    store.set(worktreeActiveSessionMapAtom, worktreeMap);
    // console.log('[workstreamState] Loaded active sessions for', worktreeMap.size, 'worktrees');
  } catch (err) {
    console.error('[workstreamState] Failed to load states:', err);
    if (load !== latestLoad) return;
    if (loadingWorkspacePath === workspacePath) loadingWorkspacePath = null;
    // Still mark as loaded so UI doesn't hang
    store.set(workstreamStatesProjectAtom, workspacePath);
    store.set(workstreamStatesLoadedAtom, true);
  }
}

/**
 * Load saved state for a specific workstream.
 * Call this when switching to or loading a workstream.
 *
 * IMPORTANT: Only restores UI state fields (layoutMode, splitRatio, etc.), NOT
 * hierarchy state (activeChildId, childSessionIds, type). Hierarchy state is
 * managed by loadSessionChildrenAtom and setWorkstreamActiveChildAtom to avoid
 * race conditions where persisted state overwrites in-flight updates.
 */
export async function loadWorkstreamState(workstreamId: string): Promise<void> {
  if (!currentWorkspacePath) return;

  try {
    const workspaceState = await window.electronAPI.invoke(
      'workspace:get-state',
      currentWorkspacePath,
      { pruneMcpAppTabs: true, workstreamId }
    );

    const saved = workspaceState?.workstreamStates?.[workstreamId];
    if (saved) {
      const map = new Map(store.get(workstreamStatesAtom));
      const current = map.get(workstreamId)
        ?? createDefaultState(workstreamId, store.get(agentRightPanelVisibleAtom));

      // Only restore UI state fields, preserve hierarchy state
      // This prevents race conditions where persisted state overwrites
      // activeChildId that was just set by setWorkstreamActiveChildAtom
      const { openResources, activeResourceId } = migrateWorkstreamResources(
        saved as LegacyWorkstreamTabState
      );
      const restored = deepMergeWorkstreamState(current, saved as WorkstreamState);
      const merged: WorkstreamState = {
        ...current,
        // UI state from persisted
        treeExpanded: restored.treeExpanded,
        layoutMode: (saved as WorkstreamState).layoutMode ?? current.layoutMode,
        splitRatio: (saved as WorkstreamState).splitRatio ?? current.splitRatio,
        filesSidebarVisible: (saved as WorkstreamState).filesSidebarVisible ?? current.filesSidebarVisible,
        rightPanelMode: savedRightPanelMode((saved as WorkstreamState).rightPanelMode ?? current.rightPanelMode),
        lastAuxiliaryPanelMode: restored.lastAuxiliaryPanelMode,
        fileViewerWidth: restored.fileViewerWidth,
        overviewWidth: restored.overviewWidth,
        overviewAutoSelected: restored.overviewAutoSelected,
        rightPanelModePicked: restored.rightPanelModePicked,
        sessionChatSessionIds:
          (saved as WorkstreamState).sessionChatSessionIds ?? current.sessionChatSessionIds,
        openResources,
        activeResourceId,
        // Cached worktree path (available synchronously on remount)
        worktreePath: (saved as WorkstreamState).worktreePath ?? current.worktreePath,
        // Hierarchy state preserved from current in-memory state
        // (id, type, childSessionIds, activeChildId, worktreeId)
      };

      map.set(workstreamId, merged);
      store.set(workstreamStatesAtom, map);
    }
  } catch (err) {
    console.error('[workstreamState] Failed to load state for', workstreamId, ':', err);
  }
}

/**
 * Persist a specific workstream state immediately (no debounce).
 * Use for critical state changes that need immediate persistence.
 */
export async function persistWorkstreamState(workstreamId: string): Promise<void> {
  if (!currentWorkspacePath) return;

  try {
    const state = store.get(workstreamStateAtom(workstreamId));
    const workspaceState = await window.electronAPI.invoke(
      'workspace:get-state',
      currentWorkspacePath
    );

    const existingStates = workspaceState?.workstreamStates ?? {};

    await window.electronAPI.invoke('workspace:update-state', currentWorkspacePath, {
      workstreamStates: {
        ...existingStates,
        [workstreamId]: state,
      },
    });
  } catch (err) {
    console.error('[workstreamState] Failed to persist state:', err);
  }
}
