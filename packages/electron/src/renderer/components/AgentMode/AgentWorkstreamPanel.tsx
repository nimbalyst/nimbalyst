/**
 * AgentWorkstreamPanel - The right side of AgentMode.
 *
 * Displays the selected workstream which could be:
 * - A single session
 * - A workstream (parent + child sessions)
 * - A worktree (worktree + associated sessions)
 *
 * Layout:
 * - WorkstreamHeader (title, provider icon, processing state, layout controls)
 * - WorkstreamEditorTabs (top - file editors for the entire workstream)
 * - WorkstreamSessionTabs (bottom - session tabs + AgentSessionPanel)
 * - FilesEditedSidebar (right - shows files edited by AI)
 *
 * File editing is at the WORKSTREAM level, not per-session.
 * Clicking a file in any session's sidebar opens it in the workstream editor tabs.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useImperativeHandle, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { getWorktreeNameFromPath } from '../../utils/pathUtils';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  useFloating,
  offset,
  flip,
  shift,
  FloatingPortal,
  useClick,
  useDismiss,
  useRole,
  useInteractions,
} from '@floating-ui/react';
import { windowControlsClearance } from '@nimbalyst/runtime/ui/floating/windowControlsClearance';
import {
  ProviderIcon,
  MaterialSymbol,
  SearchReplaceStateManager,
} from '@nimbalyst/runtime';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import type { TranscriptFileLocation } from '@nimbalyst/runtime/ui/AgentTranscript/components/MarkdownRenderer';
import { revealEditorPosition } from '../TabEditor/editorRevealCommand';
import { openFileAsWikiPage } from '../../utils/agentEditedPage';
import { confirmFileOpensInEditor } from '../../utils/workspaceFileOperations';
import { AgentWorkstreamLayout } from './AgentWorkstreamLayout';
import { agentFilePlacementAtom } from '../../store/atoms/agentFilePlacement';
import { fileViewerWidthAtom, revealWorkstreamEditorAtom, selectAgentRightPanelModeAtom } from '../../store/atoms/agentFileViewer';
import { WorkstreamEditorTabs, type WorkstreamEditorTabsRef } from './WorkstreamEditorTabs';
import { usePushRepresentedFile } from '../../hooks/useRepresentedFileSync';
import { resolveRepresentedFile } from '../../utils/representedFile';
import { saveSessionArchived } from '../../utils/saveSessionArchived';
import { WorkstreamSessionTabs } from './WorkstreamSessionTabs';
import { stepWorkstreamSessionTabAtom } from '../../store/actions/workstreamSessionTabNavigation';
import { FilesEditedSidebar } from './FilesEditedSidebar';
import { AgentReviewPanel } from './AgentReviewPanel';
import { OverviewPanel } from './Overview/OverviewPanel';
import { useProgressActivation, useWorkstreamRunSheet } from './Overview/useOverviewAutoSelect';
import { AgentRightPanelSwitcher } from './AgentRightPanelSwitcher';
import { availableAgentRightPanelModes } from './agentRightPanelOptions';
import { extensionAgentPanelsAtom } from '../../store/atoms/extensionAgentPanels';
import { ExtensionAgentPanel } from './ExtensionAgentPanel';
import { ErrorBoundary } from '../ErrorBoundary';
import { overviewWidthAtom } from '../../store/atoms/runSheet';
import { DEFAULT_OVERVIEW_WIDTH } from '../../store/atoms/workstreamState';
import { ChatSidebar } from '../ChatSidebar/ChatSidebar';
import { LayoutControls } from '../UnifiedAI/LayoutControls';
import { ActiveSessionMcpStatusChip } from '../AgenticCoding/McpSessionStatusChip';
import { WorktreeIcon } from '../common/WorktreeIcon';
import { toggleWorkstreamHeaderPin } from './workstreamHeaderPin';
import {
  worktreeRecordAtom,
  setWorktreeRecordAtom,
  patchWorktreeRecordAtom,
} from '../../store/atoms/worktrees';
import {
  workstreamSessionsAtom,
  workstreamTitleAtom,
  workstreamProcessingAtom,
  workstreamTagsAtom,
  sessionArchivedAtom,
  sessionStoreAtom,
  sessionRegistryAtom,
  sessionParentIdDerivedAtom,
  sessionWorktreeIdAtom,
  loadSessionChildrenAtom,
  loadSessionDataAtom,
  updateSessionStoreAtom,
  setActiveSessionInWorkstreamAtom,
  refreshSessionListAtom,
  publishSessionPinnedUpdateAtom,
  type WorkstreamType,
} from '../../store';
import {
  workstreamStateAtom,
  workstreamActiveChildAtom,
  workstreamLayoutModeAtom,
  workstreamSplitRatioAtom,
  workstreamFilesSidebarVisibleAtom,
  workstreamRightPanelModeAtom,
  workstreamSessionChatIdsAtom,
  workstreamHasOpenResourcesAtom,
  setWorkstreamLayoutModeAtom,
  setWorkstreamSplitRatioAtom,
  setWorkstreamSessionChatIdAtom,
  toggleWorkstreamFilesSidebarAtom,
  loadWorkstreamState,
  workstreamStatesLoadedAtom,
  workstreamWorktreePathAtom,
  workstreamActiveFileAtom,
  type WorkstreamLayoutMode,
  type AgentRightPanelMode,
} from '../../store/atoms/workstreamState';
import {
  filesEditedWidthAtom,
  setFilesEditedWidthAtom,
  clampAgentRightPanelWidth,
  sessionHistoryCollapsedAtom,
  toggleSessionHistoryCollapsedAtom,
} from '../../store/atoms/agentMode';
import { useEditorMaximize } from '../../hooks/useEditorMaximize';
import { useResizeDragShield } from '../../hooks/useResizeDragShield';
import { ArchiveWorktreeDialog } from './ArchiveWorktreeDialog';
import { useArchiveWorktreeDialog } from '../../hooks/useArchiveWorktreeDialog';
import { detectFileType, type SerializableDocumentContext } from '../../hooks/useDocumentContext';
import { getTextSelection, useSelectedTextPath } from '../UnifiedAI/TextSelectionIndicator';
import { terminalListAtom, terminalListWorkspaceAtom, terminalsForWorkspace, setActiveTerminal, loadTerminals } from '../../store/atoms/terminals';
import {
  sessionKanbanTagsAtom,
  setSessionTagsAtom,
} from '../../store/atoms/sessionKanban';
import { defaultAgentModelAtom } from '../../store/atoms/appSettings';

export interface AgentWorkstreamPanelRef {
  closeActiveTab: () => void;
  /** View > Next/Previous Tab: the session tabs, unless the editor tabs have focus (#1671). */
  stepTab: (offset: -1 | 1) => void;
  toggleEditorMaximized: () => void;
}

export interface AgentWorkstreamPanelProps {
  workspacePath: string;
  workstreamId: string;
  workstreamType: WorkstreamType;
  isActive: boolean;
  onFileOpen?: (filePath: string) => Promise<void>;
  onAddSessionToWorktree?: (worktreeId: string) => Promise<void>;
  onCreateWorktreeSession?: (worktreeId: string) => Promise<string | null>;
  /** Callback when a worktree is archived */
  onWorktreeArchived?: () => void;
  /** Whether the workspace is a git repository */
  isGitRepo?: boolean;
  /** Open a session in agent mode (navigates to session tab) */
  onSwitchToAgentMode?: (planDocumentPath?: string, sessionId?: string) => void;
  /** Open a session in the chat sidebar */
  onOpenSessionInChat?: (sessionId: string) => void;
}

const pairedChatCreationPromises = new Map<string, Promise<string | null>>();

function sessionMentionDraft(sessionId: string, sessionTitle: string): string {
  const safeTitle = (sessionTitle.trim() || 'Session')
    .replace(/[\r\n[\]]+/g, ' ')
    .trim();
  return `Regarding @@[${safeTitle}](${sessionId}): `;
}

async function createPairedStandardChat({
  workspacePath,
  targetSessionId,
  targetSessionTitle,
  defaultModel,
}: {
  workspacePath: string;
  targetSessionId: string;
  targetSessionTitle: string;
  defaultModel: string | null;
}): Promise<string | null> {
  const chatSessionId = crypto.randomUUID();
  const modelId = defaultModel ? ModelIdentifier.tryParse(defaultModel) : null;
  const provider = modelId?.provider || 'claude-code';
  const cleanTitle = targetSessionTitle.trim() || 'Session';
  const result = await window.electronAPI.invoke('sessions:create', {
    session: {
      id: chatSessionId,
      provider,
      model: defaultModel,
      title: `Chat with ${cleanTitle}`.slice(0, 120),
    },
    workspaceId: workspacePath,
  });

  if (!result?.success) return null;

  try {
    await window.electronAPI.invoke(
      'sessions:update-draft-input',
      chatSessionId,
      sessionMentionDraft(targetSessionId, cleanTitle),
    );
  } catch (error) {
    // The session already exists. Preserve its pairing even if draft seeding
    // races a reconnect; creating a replacement would leave duplicate chats.
    console.warn('[AgentWorkstreamPanel] Failed to seed paired chat draft:', error);
  }
  return chatSessionId;
}

/**
 * Tag pill row that fits as many tags as the container allows on a single line.
 * Overflowing tags collapse into a "+N" pill that opens a floating dropdown.
 *
 * Measurement runs in a hidden layer that mirrors the real pill widths, so the
 * visible row never has to render-then-clip the overflowing pills.
 */
const TAG_PILL_CLASS = "group flex items-center gap-0.5 text-[10px] font-medium leading-none pl-1.5 pr-1 py-0.5 rounded-full whitespace-nowrap cursor-default text-nim-faint bg-[color-mix(in_srgb,var(--nim-text)_8%,transparent)]";
const TAG_OVERFLOW_PILL_CLASS = "flex items-center gap-0.5 text-[10px] font-medium leading-none px-1.5 py-0.5 rounded-full whitespace-nowrap cursor-pointer text-nim-faint bg-[color-mix(in_srgb,var(--nim-text)_8%,transparent)] hover:bg-[color-mix(in_srgb,var(--nim-text)_14%,transparent)] border-none";

const WorkstreamHeaderTagsRow: React.FC<{ workstreamId: string }> = ({ workstreamId }) => {
  const tags = useAtomValue(workstreamTagsAtom(workstreamId));
  const allTags = useAtomValue(sessionKanbanTagsAtom);
  const registry = useAtomValue(sessionRegistryAtom);
  const setSessionTags = useSetAtom(setSessionTagsAtom);

  const rootTags = registry.get(workstreamId)?.tags ?? [];

  const [isEditingTags, setIsEditingTags] = useState(false);
  const [tagInput, setTagInput] = useState('');
  const tagInputRef = useRef<HTMLInputElement>(null);
  const tagDropdownRef = useRef<HTMLDivElement>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [visibleCount, setVisibleCount] = useState(tags.length);

  const [overflowOpen, setOverflowOpen] = useState(false);
  const { refs: overflowRefs, floatingStyles: overflowFloatingStyles, context: overflowContext } = useFloating({
    open: overflowOpen,
    onOpenChange: setOverflowOpen,
    placement: 'bottom-end',
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 }), windowControlsClearance()],
  });
  const overflowClick = useClick(overflowContext);
  const overflowDismiss = useDismiss(overflowContext);
  const overflowRole = useRole(overflowContext, { role: 'menu' });
  const { getReferenceProps: getOverflowReferenceProps, getFloatingProps: getOverflowFloatingProps } = useInteractions([overflowClick, overflowDismiss, overflowRole]);

  // Close the suggestions dropdown when clicking outside the input.
  useEffect(() => {
    if (!isEditingTags) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        tagDropdownRef.current && !tagDropdownRef.current.contains(e.target as Node) &&
        tagInputRef.current && !tagInputRef.current.contains(e.target as Node)
      ) {
        setIsEditingTags(false);
        setTagInput('');
      }
    };
    const handleEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsEditingTags(false);
        setTagInput('');
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isEditingTags]);

  useEffect(() => {
    if (isEditingTags && tagInputRef.current) {
      tagInputRef.current.focus();
    }
  }, [isEditingTags]);

  const handleAddTag = useCallback((tag: string) => {
    const trimmed = tag.trim().toLowerCase();
    if (!trimmed || rootTags.includes(trimmed)) return;
    setSessionTags({ sessionId: workstreamId, tags: [...rootTags, trimmed] });
    setTagInput('');
  }, [workstreamId, rootTags, setSessionTags]);

  const handleRemoveTag = useCallback((tag: string) => {
    setSessionTags({ sessionId: workstreamId, tags: rootTags.filter(t => t !== tag) });
  }, [workstreamId, rootTags, setSessionTags]);

  const handleTagInputKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'Enter' && tagInput.trim()) {
      e.preventDefault();
      handleAddTag(tagInput);
    } else if (e.key === 'Backspace' && !tagInput && rootTags.length > 0) {
      handleRemoveTag(rootTags[rootTags.length - 1]);
    } else if (e.key === 'Escape') {
      setIsEditingTags(false);
      setTagInput('');
    }
  }, [tagInput, rootTags, handleAddTag, handleRemoveTag]);

  const filteredSuggestions = React.useMemo(() => {
    if (!tagInput.trim()) return [];
    const q = tagInput.trim().toLowerCase();
    return allTags
      .filter(t => t.name.toLowerCase().includes(q) && !tags.includes(t.name))
      .slice(0, 5);
  }, [tagInput, allTags, tags]);

  // Content key so the layout effect only re-runs when tag contents change.
  const tagsKey = tags.join('\u0000');

  useLayoutEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    if (!container || !measure) return;

    const compute = () => {
      const containerWidth = container.clientWidth;
      if (containerWidth <= 0) return;

      const tagEls = Array.from(measure.querySelectorAll<HTMLElement>('[data-measure-tag]'));
      const overflowEl = measure.querySelector<HTMLElement>('[data-measure-overflow]');
      const trailingEl = measure.querySelector<HTMLElement>('[data-measure-trailing]');

      const GAP = 4; // matches gap-1
      const trailingWidth = trailingEl ? trailingEl.offsetWidth + GAP : 0;
      const overflowWidth = overflowEl ? overflowEl.offsetWidth + GAP : 0;

      let used = 0;
      let count = 0;
      for (let i = 0; i < tagEls.length; i++) {
        const w = tagEls[i].offsetWidth;
        const gap = count > 0 ? GAP : 0;
        const remaining = tagEls.length - i - 1;
        const overflowReserve = remaining > 0 ? overflowWidth : 0;
        if (used + gap + w + overflowReserve + trailingWidth > containerWidth) break;
        used += gap + w;
        count++;
      }

      setVisibleCount(count);
    };

    const ro = new ResizeObserver(compute);
    ro.observe(container);
    compute();
    return () => ro.disconnect();
  }, [tagsKey, isEditingTags]);

  const visibleTags = tags.slice(0, visibleCount);
  const hiddenTags = tags.slice(visibleCount);
  const hasOverflow = hiddenTags.length > 0;

  const renderTrailing = () => (
    isEditingTags ? (
      <div className="relative">
        <input
          ref={tagInputRef}
          type="text"
          className="text-[10px] leading-none py-0.5 px-1.5 rounded-full border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] outline-none w-[80px]"
          placeholder="add tag..."
          value={tagInput}
          onChange={(e) => setTagInput(e.target.value)}
          onKeyDown={handleTagInputKeyDown}
          onBlur={() => {
            setTimeout(() => {
              setIsEditingTags(false);
              setTagInput('');
            }, 150);
          }}
        />
        {filteredSuggestions.length > 0 && (
          <div
            ref={tagDropdownRef}
            className="absolute top-full left-0 mt-1 min-w-[120px] rounded-md z-[10000] py-0.5 text-[11px] bg-nim border border-nim shadow-[0_4px_12px_rgba(0,0,0,0.3)]"
          >
            {filteredSuggestions.map(s => (
              <div
                key={s.name}
                className="px-2 py-1 cursor-pointer text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
                onMouseDown={(e) => { e.preventDefault(); handleAddTag(s.name); }}
              >
                {s.name} <span className="text-[var(--nim-text-faint)]">({s.count})</span>
              </div>
            ))}
          </div>
        )}
      </div>
    ) : (
      <button
        className="flex items-center justify-center w-4 h-4 rounded-full border border-dashed border-[var(--nim-border)] bg-transparent cursor-pointer text-[var(--nim-text-faint)] hover:border-[var(--nim-text-faint)] hover:text-[var(--nim-text-muted)] transition-colors duration-100"
        onClick={() => setIsEditingTags(true)}
        title="Add tag"
      >
        <MaterialSymbol icon="add" size={10} />
      </button>
    )
  );

  return (
    <div
      ref={containerRef}
      className="workstream-header-tags flex-1 self-stretch flex items-center gap-1 flex-nowrap overflow-hidden min-w-0 relative"
    >
      {/* Hidden measurement layer. Mirrors visible-pill sizes without taking layout space. */}
      <div
        ref={measureRef}
        aria-hidden
        className="flex items-center gap-1 absolute left-0 top-0 pointer-events-none invisible"
      >
        {tags.map(tag => (
          <span key={tag} data-measure-tag className={TAG_PILL_CLASS}>
            {tag}
            <span className="flex items-center justify-center w-3 h-3 rounded-full">
              <MaterialSymbol icon="close" size={10} />
            </span>
          </span>
        ))}
        {tags.length > 0 && (
          <span data-measure-overflow className={TAG_OVERFLOW_PILL_CLASS}>
            +{tags.length}
          </span>
        )}
        <div data-measure-trailing>
          {isEditingTags ? (
            <span className="inline-block w-[80px] h-[18px] rounded-full border border-[var(--nim-border)]" />
          ) : (
            <span className="flex items-center justify-center w-4 h-4 rounded-full border border-dashed border-[var(--nim-border)]">
              <MaterialSymbol icon="add" size={10} />
            </span>
          )}
        </div>
      </div>

      {visibleTags.map(tag => (
        <span key={tag} className={TAG_PILL_CLASS}>
          {tag}
          <button
            className="opacity-0 group-hover:opacity-100 flex items-center justify-center w-3 h-3 rounded-full border-none bg-transparent cursor-pointer text-[var(--nim-text-faint)] hover:text-[var(--nim-text)] transition-opacity duration-100"
            onClick={() => handleRemoveTag(tag)}
            title={`Remove tag "${tag}"`}
          >
            <MaterialSymbol icon="close" size={10} />
          </button>
        </span>
      ))}

      {hasOverflow && (
        <>
          <button
            ref={overflowRefs.setReference}
            {...getOverflowReferenceProps()}
            className={TAG_OVERFLOW_PILL_CLASS}
            title={`Show ${hiddenTags.length} more tag${hiddenTags.length === 1 ? '' : 's'}`}
          >
            +{hiddenTags.length}
          </button>
          {overflowOpen && (
            <FloatingPortal>
              <div
                ref={overflowRefs.setFloating}
                style={overflowFloatingStyles}
                {...getOverflowFloatingProps()}
                className="z-[10000] min-w-[140px] max-h-[300px] overflow-y-auto rounded-md py-1 bg-nim border border-nim shadow-[0_4px_12px_rgba(0,0,0,0.3)]"
              >
                {hiddenTags.map(tag => (
                  <div
                    key={tag}
                    className="group flex items-center justify-between gap-2 px-2 py-1 text-[11px] text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
                  >
                    <span className="truncate">{tag}</span>
                    <button
                      className="flex items-center justify-center w-4 h-4 rounded-full opacity-0 group-hover:opacity-100 text-[var(--nim-text-faint)] hover:text-[var(--nim-text)] bg-transparent border-none cursor-pointer"
                      onClick={() => handleRemoveTag(tag)}
                      title={`Remove tag "${tag}"`}
                    >
                      <MaterialSymbol icon="close" size={10} />
                    </button>
                  </div>
                ))}
              </div>
            </FloatingPortal>
          )}
        </>
      )}

      {renderTrailing()}
    </div>
  );
};

/**
 * atomFamily key used when the workstream is not a worktree. The family needs a
 * string, and this never resolves to a record.
 */
const NO_WORKTREE_KEY = '__no_worktree__';

/**
 * Header showing workstream title, provider icon, processing state, and layout controls.
 * Subscribes to atoms directly for isolated re-renders.
 */
const WorkstreamHeader: React.FC<{
  workstreamId: string;
  workspacePath: string;
  /**
   * The session currently in view — the workstream's active child, or the
   * workstream itself when it is a solo session. Per-session chrome (today:
   * the MCP status chip) keys off this rather than workstreamId, since a
   * workstream's tabs can be on different providers.
   */
  activeSessionId?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
  onArchiveStatusChange?: () => void;
  onOpenTerminal?: () => void;
  onCreateNewTerminal?: () => void;
  onShowArchiveDialog?: () => void;
  /** Set while the right pane is hidden and the session has a run sheet. */
  onShowProgress?: () => void;
}> = React.memo(({ workstreamId, workspacePath, activeSessionId, worktreeId, worktreePath, onArchiveStatusChange, onOpenTerminal, onCreateNewTerminal, onShowArchiveDialog, onShowProgress }) => {
  const title = useAtomValue(workstreamTitleAtom(workstreamId));
  const isProcessing = useAtomValue(workstreamProcessingAtom(workstreamId));
  const sessionData = useAtomValue(sessionStoreAtom(workstreamId));
  const layoutMode = useAtomValue(workstreamLayoutModeAtom(workstreamId));
  const filePlacement = useAtomValue(agentFilePlacementAtom);
  const hasTabs = useAtomValue(workstreamHasOpenResourcesAtom(workstreamId));
  const sessions = useAtomValue(workstreamSessionsAtom(workstreamId));
  const [isArchived, setIsArchived] = useAtom(sessionArchivedAtom(workstreamId));
  const worktreeRecord = useAtomValue(worktreeRecordAtom(worktreeId ?? NO_WORKTREE_KEY));
  const setLayoutMode = useSetAtom(setWorkstreamLayoutModeAtom);
  const updateSessionStore = useSetAtom(updateSessionStoreAtom);
  const patchWorktreeRecord = useSetAtom(patchWorktreeRecordAtom);
  const publishSessionPinnedUpdate = useSetAtom(publishSessionPinnedUpdateAtom);

  // Inline editing state
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(title ?? '');
  const inputRef = useRef<HTMLInputElement>(null);

  // Terminal button context menu state
  const [terminalContextMenu, setTerminalContextMenu] = useState<{ x: number; y: number } | null>(null);
  const terminalContextMenuRef = useRef<HTMLDivElement>(null);

  // Close context menu when clicking outside
  useEffect(() => {
    if (!terminalContextMenu) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (terminalContextMenuRef.current && !terminalContextMenuRef.current.contains(e.target as Node)) {
        setTerminalContextMenu(null);
      }
    };

    const handleEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTerminalContextMenu(null);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [terminalContextMenu]);

  const handleTerminalContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setTerminalContextMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const handleNewTerminalClick = useCallback(() => {
    setTerminalContextMenu(null);
    onCreateNewTerminal?.();
  }, [onCreateNewTerminal]);

  // A workstream has children if there are multiple sessions
  const hasChildren = sessions.length > 1;

  // Focus input when editing starts
  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  // Update edit value when title changes externally
  useEffect(() => {
    if (!isEditing) {
      setEditValue(title ?? '');
    }
  }, [title, isEditing]);

  const handleTitleClick = useCallback(() => {
    setEditValue(title ?? '');
    setIsEditing(true);
  }, [title]);

  const handleRenameSubmit = useCallback(async () => {
    const trimmedValue = editValue.trim();
    if (trimmedValue && trimmedValue !== title) {
      try {
        const result = await window.electronAPI.invoke('sessions:update-metadata', workstreamId, { title: trimmedValue });
        if (result.success) {
          const now = Date.now();
          // Update session with new title (syncs both sessionStoreAtom and sessionRegistryAtom)
          updateSessionStore({ sessionId: workstreamId, updates: { title: trimmedValue, updatedAt: now } });
        } else {
          console.error('[WorkstreamHeader] Failed to rename session:', result.error);
        }
      } catch (err) {
        console.error('[WorkstreamHeader] Error renaming session:', err);
      }
    }
    setIsEditing(false);
  }, [editValue, title, workstreamId, updateSessionStore]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      handleRenameSubmit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setEditValue(title ?? '');
      setIsEditing(false);
    }
  }, [handleRenameSubmit, title]);

  const handleLayoutChange = useCallback((mode: WorkstreamLayoutMode) => {
    setLayoutMode({ workstreamId, mode });
  }, [workstreamId, setLayoutMode]);

  // Determine session type label for archive and pin buttons
  const getSessionTypeLabel = useCallback(() => {
    if (worktreeId) return 'Worktree';
    if (hasChildren) return 'Workstream';
    return 'Session';
  }, [worktreeId, hasChildren]);

  // The header title stays the session title, so the chip shows the worktree's
  // own name (its directory/branch slug) — the one piece of worktree identity
  // that appears nowhere else in Agent mode. Falls back to the cached path so
  // the chip is populated before `worktree:get` resolves.
  const worktreeChipName = worktreeId
    ? (worktreeRecord?.name || (worktreePath ? getWorktreeNameFromPath(worktreePath, '') : ''))
    : '';

  // Pin state lives on the worktree record for worktrees and on the session
  // record otherwise — the same split the sidebar context menus use.
  const isPinned = worktreeId ? (worktreeRecord?.isPinned ?? false) : (sessionData?.isPinned ?? false);

  const handlePinToggle = useCallback(async () => {
    try {
      await toggleWorkstreamHeaderPin({
        workstreamId,
        worktreeId,
        isPinned: !isPinned,
        invoke: window.electronAPI.invoke,
        patchWorktreeRecord,
        updateSessionStore,
        publishSessionPinnedUpdate,
      });
    } catch (error) {
      console.error('[WorkstreamHeader] Failed to toggle pin:', error);
    }
  }, [isPinned, worktreeId, workstreamId, patchWorktreeRecord, updateSessionStore, publishSessionPinnedUpdate]);

  const handleArchive = useCallback(async () => {
    // For worktrees, show confirmation dialog first
    if (worktreeId && onShowArchiveDialog) {
      onShowArchiveDialog();
      return;
    }

    if (!(await saveSessionArchived(workstreamId, true))) return;
    setIsArchived(true);
    // Update atom state for immediate UI feedback across all components
    updateSessionStore({ sessionId: workstreamId, updates: { isArchived: true } });
    onArchiveStatusChange?.();
  }, [workstreamId, worktreeId, onArchiveStatusChange, onShowArchiveDialog, updateSessionStore]);

  const handleUnarchive = useCallback(async () => {
    if (!(await saveSessionArchived(workstreamId, false))) return;
    setIsArchived(false);
    // Update atom state for immediate UI feedback across all components
    updateSessionStore({ sessionId: workstreamId, updates: { isArchived: false } });
    onArchiveStatusChange?.();
  }, [workstreamId, onArchiveStatusChange, updateSessionStore]);

  return (
    <div className="workstream-header shrink-0 h-14 px-4 border-b border-[var(--nim-border)] bg-[var(--nim-bg)]">
      <div className="workstream-header-main flex items-center gap-3 h-full">
        <div className="workstream-header-icon shrink-0 text-[var(--nim-text-muted)]" title={getSessionTypeLabel()}>
          {worktreeId ? (
            <WorktreeIcon size={20} />
          ) : hasChildren ? (
            <MaterialSymbol icon="account_tree" size={20} />
          ) : (
            <ProviderIcon provider={sessionData?.provider || 'claude-code'} size={20} />
          )}
        </div>

        <div className="workstream-header-content flex flex-col min-w-0 flex-1 gap-0.5 items-start">
          {isEditing ? (
            <input
              ref={inputRef}
              type="text"
              className="workstream-header-title-input text-sm font-semibold text-[var(--nim-text)] bg-[var(--nim-bg-secondary)] border border-[var(--nim-border-accent)] rounded py-0.5 px-1 m-0 outline-none w-full min-w-[150px] max-w-[500px]"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={handleRenameSubmit}
              onKeyDown={handleKeyDown}
            />
          ) : (
            <h2
              className="workstream-header-title max-w-full m-0 text-sm font-semibold text-[var(--nim-text)] whitespace-nowrap overflow-hidden text-ellipsis leading-tight cursor-pointer py-0.5 px-1 rounded transition-colors duration-150 hover:bg-[var(--nim-bg-hover)]"
              onClick={handleTitleClick}
              title="Click to rename"
            >
              {title}
            </h2>
          )}
          <div className="workstream-header-meta-row flex items-center gap-1.5 w-full min-w-0">
            {worktreeChipName && (
              <span
                className="workstream-header-worktree-chip shrink-0 flex items-center gap-1 max-w-[14rem] px-1.5 py-px rounded text-[0.625rem] font-medium text-[var(--nim-text-muted)] bg-[var(--nim-bg-secondary)] whitespace-nowrap overflow-hidden text-ellipsis"
                title={worktreePath ? `Worktree: ${worktreeChipName}\n${worktreePath}` : `Worktree: ${worktreeChipName}`}
              >
                <WorktreeIcon size={10} />
                {worktreeChipName}
              </span>
            )}
            <WorkstreamHeaderTagsRow workstreamId={workstreamId} />
          </div>
        </div>

        {isProcessing && (
          <div className="workstream-header-processing shrink-0 flex items-center justify-center">
            <span className="workstream-header-spinner w-4 h-4 border-2 border-[var(--nim-border)] border-t-[var(--nim-primary)] rounded-full animate-spin" />
          </div>
        )}

        {/* MCP servers for the session currently in view. Hides itself for
            providers with no MCP status channel and for sessions that have not
            run a turn yet, so a healthy or irrelevant session shows nothing. */}
        {activeSessionId && <ActiveSessionMcpStatusChip sessionId={activeSessionId} />}

        {onShowProgress && (
          <button
            type="button"
            className="workstream-progress-shortcut flex items-center gap-1.5 h-8 px-2 rounded text-[var(--nim-text-muted)] text-[11px] font-medium cursor-pointer border-none bg-transparent hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
            onClick={onShowProgress}
            title="Open Progress in the right pane"
            data-testid="workstream-progress-shortcut"
          >
            <MaterialSymbol icon="space_dashboard" size={16} />
            Progress
          </button>
        )}

        {/* Terminal button - only show for worktree sessions, positioned before layout controls */}
        {worktreeId && onOpenTerminal && (
          <button
            className="workstream-terminal-btn w-8 h-8 flex items-center justify-center rounded text-[var(--nim-text-faint)] cursor-pointer border-none bg-transparent hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text-muted)] mr-2"
            onClick={onOpenTerminal}
            onContextMenu={handleTerminalContextMenu}
            title="Open terminal in worktree"
          >
            <MaterialSymbol icon="terminal" size={20} />
          </button>
        )}

        {/* Terminal button context menu */}
        {terminalContextMenu && (
          <div
            ref={terminalContextMenuRef}
            className="fixed p-1 min-w-[140px] rounded-md z-[10000] text-[13px] backdrop-blur-[10px] shadow-[0_4px_12px_rgba(0,0,0,0.15)] dark:shadow-[0_4px_20px_rgba(0,0,0,0.5)]"
            style={{
              left: terminalContextMenu.x,
              top: terminalContextMenu.y,
              background: 'var(--nim-bg)',
              border: '1px solid var(--nim-border)',
            }}
          >
            <div
              className="flex items-center gap-2.5 px-3 py-1.5 rounded cursor-pointer transition-colors text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
              onClick={handleNewTerminalClick}
            >
              <MaterialSymbol icon="add" size={18} />
              <span>New Terminal</span>
            </div>
          </div>
        )}

        {/* Layout controls - shared component with Files/Agent labels */}
        {filePlacement === 'above' && (
          <LayoutControls mode={layoutMode} hasTabs={hasTabs} onModeChange={handleLayoutChange} />
        )}

        {/* Pin/Unpin toggle - routes to the worktree or the session per type */}
        <button
          className={`workstream-pin-button w-8 h-8 flex items-center justify-center rounded cursor-pointer border-none bg-transparent hover:bg-[var(--nim-bg-hover)] ${
            isPinned ? 'text-[var(--nim-primary)]' : 'text-[var(--nim-text-faint)] hover:text-[var(--nim-text-muted)]'
          }`}
          onClick={handlePinToggle}
          aria-pressed={isPinned}
          title={`${isPinned ? 'Unpin' : 'Pin'} ${getSessionTypeLabel().toLowerCase()}`}
        >
          <MaterialSymbol icon="push_pin" size={18} fill={isPinned} />
        </button>

        {/* Archive/Unarchive button */}
        <button
          className="workstream-archive-button flex items-center gap-1.5 h-8 px-2 rounded text-[var(--nim-text-faint)] text-[11px] font-medium cursor-pointer border-none bg-transparent hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text-muted)]"
          onClick={isArchived ? handleUnarchive : handleArchive}
          title={isArchived ? `Unarchive ${getSessionTypeLabel().toLowerCase()}` : `Archive ${getSessionTypeLabel().toLowerCase()}`}
        >
          <MaterialSymbol icon={isArchived ? 'unarchive' : 'archive'} size={18} />
          <span>{isArchived ? `Unarchive ${getSessionTypeLabel()}` : `Archive ${getSessionTypeLabel()}`}</span>
        </button>

      </div>
    </div>
  );
});

WorkstreamHeader.displayName = 'WorkstreamHeader';

/**
 * AgentWorkstreamPanel renders the selected workstream.
 *
 * File clicks open in the workstream-level editor tabs, not per-session.
 */
export const AgentWorkstreamPanel = React.memo(React.forwardRef<AgentWorkstreamPanelRef, AgentWorkstreamPanelProps>(({
  workspacePath,
  workstreamId,
  workstreamType,
  isActive,
  onFileOpen,
  onAddSessionToWorktree,
  onCreateWorktreeSession,
  onWorktreeArchived,
  isGitRepo = false,
  onSwitchToAgentMode,
  onOpenSessionInChat,
}, ref) => {
  // Ref to the workstream editor tabs for opening files
  const editorTabsRef = useRef<WorkstreamEditorTabsRef>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const rightPanelRef = useRef<HTMLDivElement>(null);

  // Get sessions in this workstream
  const sessions = useAtomValue(workstreamSessionsAtom(workstreamId));
  const activeSessionId = useAtomValue(workstreamActiveChildAtom(workstreamId));
  const setActiveSession = useSetAtom(setActiveSessionInWorkstreamAtom);

  // Worktree state - read cached worktree path from atom (available synchronously on remount)
  const worktreePath = useAtomValue(workstreamWorktreePathAtom(workstreamId));
  const setWorkstreamState = useSetAtom(workstreamStateAtom(workstreamId));
  const sessionParentId = useAtomValue(sessionParentIdDerivedAtom(workstreamId));
  const sessionWorktreeId = useAtomValue(sessionWorktreeIdAtom(workstreamId));
  const worktreeRecord = useAtomValue(worktreeRecordAtom(sessionWorktreeId ?? NO_WORKTREE_KEY));
  const setWorktreeRecord = useSetAtom(setWorktreeRecordAtom);

  // Debug: log when activeSessionId changes
  // useEffect(() => {
  //   console.log(`[AgentWorkstreamPanel] activeSessionId changed for ${workstreamId}:`, activeSessionId);
  // }, [workstreamId, activeSessionId]);

  // Layout state (persisted via workstreamStateAtom)
  const layoutMode = useAtomValue(workstreamLayoutModeAtom(workstreamId));
  const filePlacement = useAtomValue(agentFilePlacementAtom);
  const sidebarVisible = useAtomValue(workstreamFilesSidebarVisibleAtom(workstreamId));
  const rightPanelMode = useAtomValue(workstreamRightPanelModeAtom(workstreamId));
  const sessionChatSessionIds = useAtomValue(workstreamSessionChatIdsAtom(workstreamId));
  const splitRatio = useAtomValue(workstreamSplitRatioAtom(workstreamId));
  const hasTabs = useAtomValue(workstreamHasOpenResourcesAtom(workstreamId));
  const toggleSidebar = useSetAtom(toggleWorkstreamFilesSidebarAtom);
  const setSplitRatio = useSetAtom(setWorkstreamSplitRatioAtom);
  const setLayoutMode = useSetAtom(setWorkstreamLayoutModeAtom);
  const setSessionChatId = useSetAtom(setWorkstreamSessionChatIdAtom);
  const refreshSessions = useSetAtom(refreshSessionListAtom);
  const defaultModel = useAtomValue(defaultAgentModelAtom);

  // Files sidebar width (project-level state from agentMode)
  const auxiliaryWidth = useAtomValue(filesEditedWidthAtom);
  const fileViewerWidth = useAtomValue(fileViewerWidthAtom(workstreamId));
  const overviewWidth = useAtomValue(overviewWidthAtom(workstreamId));
  const viewerSelected = rightPanelMode === 'file-viewer';
  const overviewSelected = rightPanelMode === 'overview';
  const sidebarWidth = viewerSelected ? (fileViewerWidth ?? '45%')
    : overviewSelected ? (overviewWidth ?? DEFAULT_OVERVIEW_WIDTH) : auxiliaryWidth;
  const revealEditor = useSetAtom(revealWorkstreamEditorAtom);
  const worktreePathReady = !sessionWorktreeId || !!worktreePath;
  const showEditorTabs = worktreePathReady && (layoutMode === 'editor' || (filePlacement === 'right'
    ? sidebarVisible && viewerSelected : layoutMode === 'split'));
  const setSidebarWidth = useSetAtom(setFilesEditedWidthAtom);
  const chatTargetId = activeSessionId || (workstreamType === 'session' ? workstreamId : null);
  const chatTargetSession = useAtomValue(sessionStoreAtom(chatTargetId || '__no_chat_target__'));
  const chatTargetTitle = chatTargetSession?.title || 'Session';
  const chatSessionId = chatTargetId ? sessionChatSessionIds[chatTargetId] ?? null : null;
  useProgressActivation(workstreamId, workspacePath, isActive);
  const progress = useWorkstreamRunSheet(workspacePath, workstreamId);
  const selectRightPanelMode = useSetAtom(selectAgentRightPanelModeAtom);
  const extensionPanels = useAtomValue(extensionAgentPanelsAtom);
  const selectedExtensionPanel = extensionPanels.find(panel => panel.id === rightPanelMode);
  const rightPanelModes = useMemo(() => availableAgentRightPanelModes({
    selected: rightPanelMode,
    filesOnRight: filePlacement === 'right',
    lookup: progress.lookup,
    extensionPanels,
  }), [rightPanelMode, filePlacement, progress.lookup, extensionPanels]);
  const handleSelectRightPanelMode = useCallback(
    (mode: AgentRightPanelMode) => selectRightPanelMode({ workstreamId, mode }),
    [selectRightPanelMode, workstreamId],
  );
  // Closed-pane shortcut: a labeled way back to Progress from the header.
  const showProgressShortcut = !sidebarVisible && progress.lookup.status === 'found';
  const handleShowProgress = useCallback(
    () => selectRightPanelMode({ workstreamId, mode: 'overview' }),
    [selectRightPanelMode, workstreamId],
  );
  const [chatCreationError, setChatCreationError] = useState<string | null>(null);
  const [chatCreationAttempt, setChatCreationAttempt] = useState(0);

  const handleChatSessionChange = useCallback((nextChatSessionId: string | null) => {
    if (!chatTargetId) return;
    setSessionChatId({
      workstreamId,
      targetSessionId: chatTargetId,
      chatSessionId: nextChatSessionId,
    });
  }, [chatTargetId, setSessionChatId, workstreamId]);

  useEffect(() => {
    if (
      !isActive
      || !sidebarVisible
      || rightPanelMode !== 'session-chat'
      || !chatTargetId
      || chatSessionId
    ) {
      return;
    }

    let cancelled = false;
    const creationKey = `${workspacePath}\0${workstreamId}\0${chatTargetId}`;
    let creation = pairedChatCreationPromises.get(creationKey);
    if (!creation) {
      creation = createPairedStandardChat({
        workspacePath,
        targetSessionId: chatTargetId,
        targetSessionTitle: chatTargetTitle,
        defaultModel,
      });
      pairedChatCreationPromises.set(creationKey, creation);
      const clearCreation = () => {
        if (pairedChatCreationPromises.get(creationKey) === creation) {
          pairedChatCreationPromises.delete(creationKey);
        }
      };
      void creation.then(clearCreation, clearCreation);
    }

    setChatCreationError(null);
    void creation
      .then((createdSessionId) => {
        if (!createdSessionId) {
          if (!cancelled) {
            setChatCreationError('Could not open a chat for this session.');
          }
          return;
        }
        // Persist the target pairing even if the panel remounted or the user
        // switched sessions while creation was in flight.
        setSessionChatId({
          workstreamId,
          targetSessionId: chatTargetId,
          chatSessionId: createdSessionId,
        });
        refreshSessions();
      })
      .catch((error) => {
        console.error('[AgentWorkstreamPanel] Failed to create paired chat:', error);
        if (!cancelled) {
          setChatCreationError('Could not open a chat for this session.');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    chatCreationAttempt,
    chatSessionId,
    chatTargetId,
    chatTargetTitle,
    defaultModel,
    isActive,
    refreshSessions,
    rightPanelMode,
    setSessionChatId,
    sidebarVisible,
    workspacePath,
    workstreamId,
  ]);

  // Session store for updating archived state
  const updateSessionStore = useSetAtom(updateSessionStoreAtom);

  // Session history collapse (global agent-mode sidebar) for full-window maximize
  const sessionHistoryCollapsed = useAtomValue(sessionHistoryCollapsedAtom);
  const toggleSessionHistory = useSetAtom(toggleSessionHistoryCollapsedAtom);

  // Double-click a tab to maximize the editor to the whole window: hide the
  // transcript (layoutMode 'editor'), the files-edited sidebar, and the
  // session-history sidebar. Second double-click restores the exact prior
  // layout, including a viewer docked on the right.
  const { isMaximized: isEditorMaximized, toggle: toggleEditorMaximized, clearMaximize: clearEditorMaximized } =
    useEditorMaximize<{ layoutMode: WorkstreamLayoutMode; filesSidebar: boolean; historyCollapsed: boolean }>({
      scopeKey: workstreamId,
      snapshot: () => ({ layoutMode, filesSidebar: sidebarVisible, historyCollapsed: sessionHistoryCollapsed }),
      maximize: () => {
        setLayoutMode({ workstreamId, mode: 'editor' });
        // Not the toggle: maximizing is not a choice about new sessions.
        if (sidebarVisible) setWorkstreamState({ filesSidebarVisible: false });
        if (!sessionHistoryCollapsed) toggleSessionHistory();
      },
      restore: (snap) => {
        setLayoutMode({ workstreamId, mode: snap.layoutMode });
        if (sidebarVisible !== snap.filesSidebar) setWorkstreamState({ filesSidebarVisible: snap.filesSidebar });
        if (sessionHistoryCollapsed !== snap.historyCollapsed) toggleSessionHistory();
      },
    });

  // Drop the stale restore snapshot if the maximized layout is broken by a
  // manual panel toggle (or the auto-switch to transcript when the last tab
  // closes), so the next double-click re-maximizes from the current layout.
  useEffect(() => {
    if (isEditorMaximized && !(layoutMode === 'editor' && !sidebarVisible && sessionHistoryCollapsed)) {
      clearEditorMaximized();
    }
  }, [isEditorMaximized, layoutMode, sidebarVisible, sessionHistoryCollapsed, clearEditorMaximized]);

  // Load persisted state when workstream changes
  useEffect(() => {
    loadWorkstreamState(workstreamId);
  }, [workstreamId]);

  // Collapse only after the last live tab closes. A hidden, mounted editor can
  // receive an open before its tab mirror updates; an empty snapshot during
  // that transition must not undo the reveal.
  const previouslyHadTabs = useRef(hasTabs);
  useEffect(() => {
    if (previouslyHadTabs.current && !hasTabs) {
      setLayoutMode({ workstreamId, mode: 'transcript' });
    }
    previouslyHadTabs.current = hasTabs;
  }, [hasTabs, workstreamId, setLayoutMode]);

  // Load session data and children when workstream changes
  // This is critical for workstreams with child sessions to work properly
  const loadSessionData = useSetAtom(loadSessionDataAtom);
  const loadSessionChildren = useSetAtom(loadSessionChildrenAtom);

  // Get session data to check if it's been loaded
  const sessionDataLoaded = useAtomValue(sessionStoreAtom(workstreamId));

  // Wait for workstream states to be loaded from disk before loading children
  // This prevents race conditions where children load before persisted activeChildId is restored
  const workstreamStatesLoaded = useAtomValue(workstreamStatesLoadedAtom);

  // Track which workstreams have had their children loaded to prevent re-loading
  // on session data updates (which would reset activeChildId and cause focus stealing)
  const childrenLoadedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!workstreamId || !workspacePath) return;

    // Load session data if not already loaded
    // sessionDataLoaded is null when no data has been fetched yet
    if (sessionDataLoaded === null) {
      // console.log('[AgentWorkstreamPanel] Session data not loaded, fetching for:', workstreamId);
      loadSessionData({ sessionId: workstreamId, workspacePath });
    }
  }, [workstreamId, workspacePath, sessionDataLoaded, loadSessionData]);

  useEffect(() => {
    // Wait for both session data AND workstream states to be loaded before loading children
    // This ensures persisted activeChildId is available when loadSessionChildrenAtom runs
    if (!workstreamId || !workspacePath || sessionDataLoaded === null || !workstreamStatesLoaded) {
      // console.log('[AgentWorkstreamPanel] Children effect - waiting for:', {
      //   workstreamId: !!workstreamId,
      //   workspacePath: !!workspacePath,
      //   sessionDataLoaded: sessionDataLoaded !== null,
      //   workstreamStatesLoaded,
      // });
      return;
    }

    // Only load children once per workstream to prevent focus stealing
    // When session data updates (e.g., new messages), we don't want to reload children
    // because loadSessionChildrenAtom resets activeChildId which causes the active tab to change
    if (childrenLoadedRef.current.has(workstreamId)) {
      return;
    }

    // Load child sessions for this workstream
    // This populates sessionChildrenAtom which workstreamSessionsAtom depends on
    // sessionParentId === null means this IS a root session (not a child of another session)
    if (sessionParentId === null) {
      // This is a root session - load its children
      // console.log('[AgentWorkstreamPanel] Loading children for root session:', workstreamId);
      loadSessionChildren({ parentSessionId: workstreamId, workspacePath });
      childrenLoadedRef.current.add(workstreamId);
    }
  }, [workstreamId, workspacePath, sessionDataLoaded, sessionParentId, workstreamStatesLoaded, loadSessionChildren]);

  // Resolve the worktree if this is a worktree session and not yet cached.
  // `worktreePath` is persisted with the workstream, but the record (name, pin
  // state) is renderer-only, so a fresh launch needs the fetch even when the
  // path is already known.
  useEffect(() => {
    if (!sessionWorktreeId) {
      if (worktreePath) {
        setWorkstreamState({ worktreePath: null });
      }
      return;
    }

    if (worktreePath && worktreeRecord) return;

    (async () => {
      try {
        const result = await window.electronAPI.invoke('worktree:get', sessionWorktreeId);
        if (result?.success && result.worktree) {
          const worktree = result.worktree;
          if (!worktreePath) {
            setWorkstreamState({ worktreePath: worktree.path });
          }
          setWorktreeRecord({
            id: sessionWorktreeId,
            name: worktree.name,
            displayName: worktree.displayName ?? null,
            path: worktree.path,
            isPinned: worktree.isPinned ?? false,
          });
        } else {
          console.error('[AgentWorkstreamPanel] Failed to resolve worktree:', result?.error);
        }
      } catch (error) {
        console.error('[AgentWorkstreamPanel] Error resolving worktree:', error);
      }
    })();
  }, [sessionWorktreeId, worktreePath, worktreeRecord, setWorkstreamState, setWorktreeRecord]);

  // Local state for drag states
  const [isDraggingVertical, setIsDraggingVertical] = useState(false);
  const [isDraggingSidebar, setIsDraggingSidebar] = useState(false);

  // Archive worktree dialog hook
  const {
    dialogState: archiveDialogState,
    showDialog: showArchiveDialog,
    closeDialog: closeArchiveDialog,
    confirmArchive,
  } = useArchiveWorktreeDialog();

  // Ref for the content container (used for resize calculations)
  const verticalResizeRef = useRef({ startY: 0, startRatio: splitRatio, containerHeight: 0 });
  const sidebarResizeRef = useRef({
    startX: 0,
    startWidth: auxiliaryWidth,
    availableWidth: 0,
  });

  // Ref for the editor area to check focus
  const editorAreaRef = useRef<HTMLDivElement>(null);

  // Ref for the session/transcript area to check focus
  const sessionAreaRef = useRef<HTMLDivElement>(null);

  // Track which panel (editor vs session) was last clicked/focused.
  // Used by CMD+F to determine where to route find, since document.activeElement
  // is unreliable (e.g., clicking a tab bar or non-focusable area doesn't set activeElement
  // inside the editor area). Defaults to 'session' since that's the primary panel.
  const lastFocusedPanelRef = useRef<'editor' | 'session'>('session');

  // For single sessions, activeSessionId should be the session itself
  // For workstreams, activeSessionId should be one of the children
  // We trust the atom state - no fallback that masks bugs

  const handleSessionSelect = useCallback((sessionId: string) => {
    setActiveSession({ workstreamId, sessionId });
  }, [workstreamId, setActiveSession]);

  // Archive a child session
  const handleSessionArchive = useCallback(async (sessionId: string) => {
    if (!(await saveSessionArchived(sessionId, true))) return;
    updateSessionStore({ sessionId, updates: { isArchived: true } });
  }, [updateSessionStore]);

  // Unarchive a child session
  const handleSessionUnarchive = useCallback(async (sessionId: string) => {
    if (!(await saveSessionArchived(sessionId, false))) return;
    updateSessionStore({ sessionId, updates: { isArchived: false } });
  }, [updateSessionStore]);

  // Rename a session
  // If this is a worktree with only one session, also rename the worktree to keep them in sync
  const handleSessionRename = useCallback(async (sessionId: string, newName: string) => {
    try {
      console.log('[AgentWorkstreamPanel] Renaming session', { sessionId, newName, sessionWorktreeId, sessionsLength: sessions.length });
      const result = await window.electronAPI.invoke('sessions:update-metadata', sessionId, { title: newName });
      if (result.success) {
        const now = Date.now();
        updateSessionStore({ sessionId, updates: { title: newName, updatedAt: now } });

        // If this is a single-session worktree, also rename the worktree
        if (sessionWorktreeId && sessions.length === 1) {
          console.log('[AgentWorkstreamPanel] Also renaming worktree', { sessionWorktreeId, newName });
          const worktreeResult = await window.electronAPI.invoke('worktree:update-display-name', sessionWorktreeId, newName);
          console.log('[AgentWorkstreamPanel] Worktree rename result', worktreeResult);
        }
      } else {
        console.error('[AgentWorkstreamPanel] Failed to rename session:', result.error);
      }
    } catch (error) {
      console.error('[AgentWorkstreamPanel] Error renaming session:', error);
    }
  }, [updateSessionStore, sessionWorktreeId, sessions.length]);

  // Track pending file open when switching to split mode. Carries the line
  // location too, so a `file.md:653` link survives the layout flip.
  const pendingFileOpenRef = useRef<{ filePath: string; location?: TranscriptFileLocation } | null>(null);

  // File clicks open in the workstream editor tabs, except a Local wiki page,
  // which opens in Pages.
  const handleFileClick = useCallback(async (filePath: string, location?: TranscriptFileLocation) => {
    if (await openFileAsWikiPage(filePath, workspacePath, 'agent_tool')) {
      if (location) revealEditorPosition(filePath, location);
      return;
    }
    // A binary or oversized file gets a warning, not a revealed editor.
    if (!(await confirmFileOpensInEditor(filePath))) return;
    // Show the editor before opening: an already-open file scrolls to the line at
    // once, and scrolling does nothing while the editor area is `display: none`.
    flushSync(() => revealEditor(workstreamId));
    if (editorTabsRef.current) {
      // Editor is mounted, open the file directly
      editorTabsRef.current.openFile(filePath, location);
    } else {
      // The worktree path is still resolving; replay after its editor mounts.
      pendingFileOpenRef.current = { filePath, location };
    }
  }, [workspacePath, workstreamId, revealEditor]);

  // Get document context from the workstream editor tabs (for AI selection/file context)
  // This is called on-demand when sending a message to capture fresh selection state
  const progressPath = sidebarVisible && overviewSelected && progress.lookup.status === 'found' && !progress.lookup.stale
    ? progress.lookup.filePath : null;
  const getDocumentContext = useCallback(async (): Promise<SerializableDocumentContext> => {
    const selection = getTextSelection();
    const activeTab = progressPath && (!showEditorTabs || selection?.filePath === progressPath)
      ? { filePath: progressPath, content: undefined }
      : showEditorTabs ? editorTabsRef.current?.getActiveTab() : null;
    if (!activeTab) {
      return {
        filePath: undefined,
        content: undefined,
        fileType: undefined,
        textSelection: undefined,
        textSelectionTimestamp: undefined,
      };
    }

    const fileType = detectFileType(activeTab.filePath);

    // Get text selection if it matches the current file
    const textSelectionData = selection;
    const textSelection = textSelectionData && textSelectionData.filePath === activeTab.filePath
      ? textSelectionData
      : undefined;

    // Get mockup fields if viewing a mockup
    const mockupSelection = fileType === 'mockup' ? (window as any).__mockupSelectedElement : undefined;
    const mockupDrawing = fileType === 'mockup' ? (window as any).__mockupDrawing : undefined;

    return {
      filePath: activeTab.filePath,
      content: activeTab.content,
      fileType,
      textSelection,
      textSelectionTimestamp: textSelection?.timestamp,
      mockupSelection,
      mockupDrawing,
    };
  }, [showEditorTabs, progressPath]);

  // Archive dialog handler
  const handleShowArchiveDialog = useCallback(async () => {
    if (!sessionWorktreeId || !worktreePath) return;
    const autoArchived = await showArchiveDialog({
      worktreeId: sessionWorktreeId,
      worktreeName: getWorktreeNameFromPath(worktreePath, 'worktree'),
      worktreePath,
      workspacePath,
    });
    if (autoArchived) {
      onWorktreeArchived?.();
    }
  }, [sessionWorktreeId, worktreePath, showArchiveDialog, workspacePath, onWorktreeArchived]);

  const handleConfirmArchive = useCallback(async () => {
    await confirmArchive(workspacePath, onWorktreeArchived);
  }, [workspacePath, onWorktreeArchived, confirmArchive]);

  // Get terminal list for checking existing terminals. Right after a project
  // switch the shared list still holds the old project's terminals (#1818).
  const loadedTerminals = useAtomValue(terminalListAtom);
  const terminalListWorkspace = useAtomValue(terminalListWorkspaceAtom);
  const terminals = terminalsForWorkspace(loadedTerminals, terminalListWorkspace, workspacePath);

  // Open a terminal in the worktree directory (reuses existing if available)
  const handleOpenTerminal = useCallback(async () => {
    if (!sessionWorktreeId || !worktreePath) return;

    // Check if there's already a terminal for this worktree
    const existingTerminal = terminals.find(t => t.worktreeId === sessionWorktreeId);
    if (existingTerminal) {
      // Reuse existing terminal - activate it and show panel
      setActiveTerminal(existingTerminal.id);
      await window.electronAPI.terminal.setActive(workspacePath, existingTerminal.id);
      window.dispatchEvent(new CustomEvent('terminal:show'));
      // Dispatch event to trigger focus animation on the terminal tab
      window.dispatchEvent(new CustomEvent('terminal:focused', {
        detail: { terminalId: existingTerminal.id }
      }));
      return;
    }

    // No existing terminal, create a new one
    try {
      const result = await window.electronAPI.terminal.create(workspacePath, {
        cwd: worktreePath,
        worktreeId: sessionWorktreeId,
        title: `Terminal (${getWorktreeNameFromPath(worktreePath)})`,
        source: 'worktree',
      });

      if (result.success && result.terminalId) {
        // Dispatch event to notify TerminalBottomPanel about the new terminal
        window.dispatchEvent(new CustomEvent('terminal:created', {
          detail: { terminalId: result.terminalId }
        }));
        // Dispatch event to notify App.tsx to show terminal panel
        window.dispatchEvent(new CustomEvent('terminal:show'));
      }
    } catch (error) {
      console.error('[AgentWorkstreamPanel] Failed to create terminal:', error);
    }
  }, [workspacePath, sessionWorktreeId, worktreePath, terminals]);

  // Create a new terminal (for right-click context menu)
  const handleCreateNewTerminal = useCallback(async () => {
    if (!sessionWorktreeId || !worktreePath) return;

    try {
      const result = await window.electronAPI.terminal.create(workspacePath, {
        cwd: worktreePath,
        worktreeId: sessionWorktreeId,
        title: `Terminal (${getWorktreeNameFromPath(worktreePath)})`,
        source: 'worktree',
      });

      if (result.success && result.terminalId) {
        window.dispatchEvent(new CustomEvent('terminal:created', {
          detail: { terminalId: result.terminalId }
        }));
        window.dispatchEvent(new CustomEvent('terminal:show'));
      }
    } catch (error) {
      console.error('[AgentWorkstreamPanel] Failed to create terminal:', error);
    }
  }, [workspacePath, sessionWorktreeId, worktreePath]);

  // Determine what to show based on layout mode
  // Editor tabs are shown in editor and split modes, but wait for worktree path to resolve
  // before rendering (TabContent captures workspaceId permanently on first render)
  // Session tabs are always shown - in editor mode, the transcript is collapsed but tabs + input remain visible
  const showSessionTabs = true;
  // Collapse the transcript content (hide messages) when in editor mode
  const collapseTranscript = layoutMode === 'editor';

  // Reactive file path of the active workstream editor tab, so the agent chat
  // scopes its "+ selection" chips to the file the user is actually looking at.
  // SelectionChips shows a chip only when currentFilePath matches the selection's
  // filePath (no most-recent fallback — that leaked a selection across modes).
  // The editor tabs live inside WorkstreamEditorTabs' own TabsProvider; the active
  // file is mirrored to workstreamState, so workstreamActiveFileAtom is null when
  // the active tab is a tracker (not a file) or nothing is open. Empty when the
  // editor area is hidden (transcript-only view) so a stale selection can't leak.
  // The send path still uses getDocumentContext for the fresh selection.
  const activeEditorFile = useAtomValue(workstreamActiveFileAtom(workstreamId));
  // Stable object identity (only changes when the active file does) so the memoized
  // WorkstreamSessionTabs / AgentSessionPanel aren't re-rendered every parent render.
  const selectionPath = useSelectedTextPath();
  const contextPath = progressPath && (!showEditorTabs || selectionPath === progressPath)
    ? progressPath : showEditorTabs ? activeEditorFile : null;
  const sessionDocumentContext = React.useMemo(
    () => ({ filePath: contextPath ?? '' }),
    [contextPath]
  );

  // #1375: report the visible document to macOS as this window's AXDocument.
  // Visibility belongs to the layout; hidden editors remain mounted to preserve state.
  usePushRepresentedFile(
    isActive,
    showEditorTabs ? resolveRepresentedFile(activeEditorFile) : null
  );

  // Open pending file once editor mounts after layout mode change
  useEffect(() => {
    const pending = pendingFileOpenRef.current;
    if (pending && showEditorTabs && editorTabsRef.current) {
      editorTabsRef.current.openFile(pending.filePath, pending.location);
      pendingFileOpenRef.current = null;
    }
  }, [showEditorTabs]); // Re-run when editor becomes visible

  // Resizers use a host-level shield so pointer input cannot be swallowed by
  // an iframe-backed editor in the workstream's top tab area.
  const startVerticalResizeDrag = useResizeDragShield({
    cursor: 'ns-resize',
    onMove: (event) => {
      const { startY, startRatio, containerHeight } = verticalResizeRef.current;
      const deltaY = event.clientY - startY;
      const currentHeight = startRatio * containerHeight;
      const newHeight = currentHeight + deltaY;
      const newRatio = newHeight / containerHeight;
      const clampedRatio = Math.max(0.1, Math.min(0.9, newRatio));
      setSplitRatio({ workstreamId, ratio: clampedRatio });
    },
    onEnd: () => {
      setIsDraggingVertical(false);
    },
  });

  const handleVerticalResizeStart = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const container = panelRef.current;
    if (!container) return;
    verticalResizeRef.current = {
      startY: event.clientY,
      startRatio: splitRatio,
      containerHeight: container.getBoundingClientRect().height,
    };
    setIsDraggingVertical(true);
    startVerticalResizeDrag(event);
  }, [splitRatio, startVerticalResizeDrag]);

  // Sidebar resizer (between content and sidebar)
  const startSidebarResizeDrag = useResizeDragShield({
    cursor: 'ew-resize',
    onMove: (event) => {
      const deltaX = sidebarResizeRef.current.startX - event.clientX;
      const newWidth = sidebarResizeRef.current.startWidth + deltaX;
      const width = clampAgentRightPanelWidth(newWidth, sidebarResizeRef.current.availableWidth);
      if (viewerSelected) setWorkstreamState({ fileViewerWidth: width });
      else if (overviewSelected) setWorkstreamState({ overviewWidth: width });
      else setSidebarWidth(width);
    },
    onEnd: () => {
      setIsDraggingSidebar(false);
    },
  });

  const handleSidebarResizeStart = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const availableWidth = panelRef.current?.getBoundingClientRect().width ?? auxiliaryWidth;
    const renderedPanel = viewerSelected ? editorAreaRef.current : rightPanelRef.current;
    const renderedWidth = renderedPanel?.getBoundingClientRect().width ?? auxiliaryWidth;
    sidebarResizeRef.current = {
      startX: event.clientX,
      startWidth: renderedWidth,
      availableWidth,
    };
    setIsDraggingSidebar(true);
    startSidebarResizeDrag(event);
  }, [auxiliaryWidth, viewerSelected, startSidebarResizeDrag]);

  // Track which panel was last clicked to route CMD+F correctly.
  // document.activeElement is unreliable because clicking tab bars, non-focusable
  // areas, or scrolling in the editor area doesn't necessarily move activeElement
  // into that area. mousedown on the panel container is a reliable proxy.
  useEffect(() => {
    const editorArea = editorAreaRef.current;
    const sessionArea = sessionAreaRef.current;

    const handleEditorClick = () => { lastFocusedPanelRef.current = 'editor'; };
    const handleSessionClick = () => { lastFocusedPanelRef.current = 'session'; };

    editorArea?.addEventListener('mousedown', handleEditorClick, true);
    sessionArea?.addEventListener('mousedown', handleSessionClick, true);

    return () => {
      editorArea?.removeEventListener('mousedown', handleEditorClick, true);
      sessionArea?.removeEventListener('mousedown', handleSessionClick, true);
    };
  }, [showEditorTabs, showSessionTabs]);

  // Trigger find in the active editor. Two strategies based on editor type:
  // - Monaco: dispatch synthetic Cmd+F keydown to its internal textarea, which
  //   Monaco's keybinding system processes to open its built-in find widget.
  // - Lexical: use SearchReplaceStateManager.openAndFocus() directly (same as Files mode).
  //   We can't use synthetic keydown because Lexical's SearchReplacePlugin checks
  //   isEditorActive (based on React state), which won't be true synchronously
  //   after focusing the contenteditable.
  const triggerEditorFind = useCallback(() => {
    const editorArea = editorAreaRef.current;
    if (!editorArea) {
      console.log('[AgentWorkstreamPanel] triggerEditorFind: no editorArea ref');
      return;
    }

    const monacoTextarea = editorArea.querySelector<HTMLTextAreaElement>('.monaco-editor .inputarea textarea');

    if (monacoTextarea) {
      console.log('[AgentWorkstreamPanel] triggerEditorFind: dispatching to Monaco textarea');
      monacoTextarea.focus();
      monacoTextarea.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'f', code: 'KeyF', metaKey: true,
        bubbles: true, cancelable: true,
      }));
    } else {
      // Lexical or other editor - use SearchReplaceStateManager
      const activeFilePath = editorTabsRef.current?.getActiveFilePath();
      if (activeFilePath) {
        console.log('[AgentWorkstreamPanel] triggerEditorFind: opening SearchReplaceStateManager for', activeFilePath);
        SearchReplaceStateManager.openAndFocus(activeFilePath);
      } else {
        console.log('[AgentWorkstreamPanel] triggerEditorFind: no active file path');
      }
    }
  }, []);

  // Dispatch find-next/find-prev keyboard events to the active editor.
  // These only work when the editor already has focus (find dialog is open).
  const dispatchEditorKeyEvent = useCallback((key: string, code: string, meta: boolean, shift = false) => {
    const editorArea = editorAreaRef.current;
    if (!editorArea) return;

    const monacoTextarea = editorArea.querySelector<HTMLTextAreaElement>('.monaco-editor .inputarea textarea');
    const target = monacoTextarea || document;

    target.dispatchEvent(new KeyboardEvent('keydown', {
      key, code, metaKey: meta, shiftKey: shift,
      bubbles: true, cancelable: true,
    }));
  }, []);

  // Handle CMD+F routing based on which panel was last interacted with.
  // Editor panel: triggerEditorFind handles Monaco vs Lexical differently.
  // Session panel: dispatch transcript:find CustomEvent.
  useEffect(() => {
    if (!isActive) return;
    const focusedProgress = () => document.activeElement?.closest('.overview-sheet') ? progressPath : null;
    const handleFind = () => {
      const sheet = focusedProgress();
      if (sheet) return SearchReplaceStateManager.openAndFocus(sheet);
      const activeFilePath = editorTabsRef.current?.getActiveFilePath();
      const editorIsTarget = showEditorTabs && lastFocusedPanelRef.current === 'editor' && activeFilePath;

      console.log('[AgentWorkstreamPanel] handleFind: lastFocusedPanel=' + lastFocusedPanelRef.current +
        ' activeFilePath=' + activeFilePath + ' activeSessionId=' + activeSessionId);

      if (editorIsTarget) {
        triggerEditorFind();
      } else if (activeSessionId) {
        window.dispatchEvent(new CustomEvent('transcript:find', {
          detail: { sessionId: activeSessionId }
        }));
      }
    };

    // An open Lexical find bar takes Find Next / Previous directly; it has no
    // Cmd+G key handler, so the synthetic keydown only reaches Monaco (#1578).
    const navigateEditorFind = (activeFilePath: string, direction: 'next' | 'previous') => {
      if (!SearchReplaceStateManager.navigate(activeFilePath, direction)) {
        dispatchEditorKeyEvent('g', 'KeyG', true, direction === 'previous');
      }
    };

    const handleFindNext = () => {
      const sheet = focusedProgress();
      if (sheet) {
        SearchReplaceStateManager.navigate(sheet, 'next');
        return;
      }
      const activeFilePath = editorTabsRef.current?.getActiveFilePath();
      if (showEditorTabs && lastFocusedPanelRef.current === 'editor' && activeFilePath) {
        navigateEditorFind(activeFilePath, 'next');
      } else if (activeSessionId) {
        window.dispatchEvent(new CustomEvent('transcript:find-next', {
          detail: { sessionId: activeSessionId }
        }));
      }
    };

    const handleFindPrevious = () => {
      const sheet = focusedProgress();
      if (sheet) {
        SearchReplaceStateManager.navigate(sheet, 'previous');
        return;
      }
      const activeFilePath = editorTabsRef.current?.getActiveFilePath();
      if (showEditorTabs && lastFocusedPanelRef.current === 'editor' && activeFilePath) {
        navigateEditorFind(activeFilePath, 'previous');
      }
    };

    window.addEventListener('menu:find', handleFind);
    window.addEventListener('menu:find-next', handleFindNext);
    window.addEventListener('menu:find-previous', handleFindPrevious);

    return () => {
      window.removeEventListener('menu:find', handleFind);
      window.removeEventListener('menu:find-next', handleFindNext);
      window.removeEventListener('menu:find-previous', handleFindPrevious);
    };
  }, [isActive, activeSessionId, showEditorTabs, progressPath, triggerEditorFind, dispatchEditorKeyEvent]);

  // The editor tabs take View > Next/Previous Tab only after the editor panel
  // was last clicked, the same rule Cmd+W and find use; otherwise the session
  // tabs do (#1671).
  const editorOwnsTabNavigation = useCallback(
    () => showEditorTabs && lastFocusedPanelRef.current === 'editor',
    [showEditorTabs],
  );
  const stepSessionTab = useSetAtom(stepWorkstreamSessionTabAtom);

  // Expose ref methods
  useImperativeHandle(ref, () => ({
    stepTab: (offset: -1 | 1) => {
      if (editorOwnsTabNavigation()) return;
      stepSessionTab({ workstreamId, offset });
    },
    closeActiveTab: () => {
      // Only close editor tabs if the editor panel was last focused
      if (showEditorTabs && lastFocusedPanelRef.current === 'editor' && editorTabsRef.current) {
        editorTabsRef.current.closeActiveTab();
      }
      // If transcript has focus, do nothing - we don't want to close AI sessions with CMD+W
    },
    // Menu/shortcut path for the same action as double-clicking a tab. With no
    // editor tab open, maximizing would force layoutMode 'editor' only for the
    // auto-collapse effect to bounce it back to the transcript, so only the
    // restore direction stays live.
    toggleEditorMaximized: () => {
      if (isEditorMaximized || hasTabs) toggleEditorMaximized();
    },
  }), [isEditorMaximized, hasTabs, showEditorTabs, toggleEditorMaximized, editorOwnsTabNavigation, stepSessionTab, workstreamId]);

  return (
    <>
      <AgentWorkstreamLayout
        panelRef={panelRef} editorRef={editorAreaRef} sessionRef={sessionAreaRef} rightPanelRef={rightPanelRef}
        placement={filePlacement} layoutMode={layoutMode} editorVisible={showEditorTabs}
        sidebarVisible={sidebarVisible} viewerSelected={viewerSelected} sidebarWidth={sidebarWidth}
        splitRatio={splitRatio} draggingVertical={isDraggingVertical} draggingSidebar={isDraggingSidebar}
        onVerticalResize={handleVerticalResizeStart} onSidebarResize={handleSidebarResizeStart}
        header={
          <WorkstreamHeader
            workstreamId={workstreamId}
            workspacePath={workspacePath}
            activeSessionId={chatTargetId}
            worktreeId={sessionWorktreeId}
            worktreePath={worktreePath}
            onOpenTerminal={sessionWorktreeId ? handleOpenTerminal : undefined}
            onCreateNewTerminal={sessionWorktreeId ? handleCreateNewTerminal : undefined}
            onShowArchiveDialog={sessionWorktreeId ? handleShowArchiveDialog : undefined}
            onArchiveStatusChange={onWorktreeArchived}
            onShowProgress={showProgressShortcut ? handleShowProgress : undefined}
          />
        }
        switcher={
          <AgentRightPanelSwitcher
            modes={rightPanelModes}
            extensionPanels={extensionPanels}
            selected={rightPanelMode}
            onSelect={handleSelectRightPanelMode}
            onHide={() => toggleSidebar(workstreamId)}
          />
        }
        editor={worktreePathReady ? (
          <WorkstreamEditorTabs
            key={workstreamId}
            ref={editorTabsRef}
            workstreamId={workstreamId}
            workspacePath={workspacePath}
            basePath={worktreePath || workspacePath}
            isActive={isActive && showEditorTabs}
            ownsTabNavigation={editorOwnsTabNavigation}
            onSwitchToAgentMode={onSwitchToAgentMode}
            onOpenSessionInChat={onOpenSessionInChat}
            onTabDoubleClick={toggleEditorMaximized}
            onBeforeMove={isEditorMaximized ? toggleEditorMaximized : undefined}
          />
        ) : null}
        transcript={
          <WorkstreamSessionTabs
            workspacePath={workspacePath}
            workstreamId={workstreamId}
            sessions={sessions}
            activeSessionId={activeSessionId}
            onSessionSelect={handleSessionSelect}
            onFileClick={handleFileClick}
            worktreeId={sessionWorktreeId}
            onAddSessionToWorktree={onAddSessionToWorktree}
            onCreateWorktreeSession={onCreateWorktreeSession}
            onSessionArchive={handleSessionArchive}
            onSessionUnarchive={handleSessionUnarchive}
            onSessionRename={handleSessionRename}
            documentContext={sessionDocumentContext}
            getDocumentContext={getDocumentContext}
            collapseTranscript={collapseTranscript}
          />
        }
        sidebar={<>
          <OverviewPanel
            workspacePath={workspacePath}
            sessionId={progress.sessionId}
            lookup={progress.lookup}
            visible={sidebarVisible && overviewSelected}
          />
          {sidebarVisible && <>
          {selectedExtensionPanel && (
            chatTargetId ? (
              <ErrorBoundary key={JSON.stringify([selectedExtensionPanel.id, workspacePath, chatTargetId])}>
                <ExtensionAgentPanel panel={selectedExtensionPanel} sessionId={chatTargetId} workspacePath={workspacePath} />
              </ErrorBoundary>
            ) : (
              <div className="p-4 text-sm text-nim-muted">Select a session to open this panel.</div>
            )
          )}
          {rightPanelMode === 'edited-files' && (
            <FilesEditedSidebar
              workstreamId={workstreamId}
              activeSessionId={activeSessionId}
              workspacePath={workspacePath}
              onFileClick={handleFileClick}
              onOpenInFilesMode={onFileOpen}
              width="100%"
              worktreeId={sessionWorktreeId}
              worktreePath={worktreePath}
              onWorktreeArchived={onWorktreeArchived}
              isGitRepo={isGitRepo}
            />
          )}
          {rightPanelMode === 'review' && (
            <AgentReviewPanel
              workstreamId={workstreamId}
              activeSessionId={activeSessionId}
              workspacePath={workspacePath}
              width="100%"
              worktreeId={sessionWorktreeId}
              worktreePath={worktreePath}
            />
          )}
          {rightPanelMode === 'session-chat' && (
            chatTargetId && chatSessionId ? (
              <ChatSidebar
                workspacePath={workspacePath}
                isActive={isActive}
                sessionId={chatSessionId}
                onSessionIdChange={handleChatSessionChange}
                autoInitializeSession={false}
                newSessionTitle={`Chat with ${chatTargetTitle}`.slice(0, 120)}
                newSessionDraft={sessionMentionDraft(chatTargetId, chatTargetTitle)}
                linkedSession={{ id: chatTargetId, title: chatTargetTitle }}
                onFileOpen={handleFileClick}
              />
            ) : (
              <div className="h-full flex flex-col items-center justify-center gap-3 px-6 text-center text-sm text-nim-muted">
                {chatCreationError ? (
                  <>
                    <MaterialSymbol icon="error" size={28} className="text-nim-error" />
                    <span>{chatCreationError}</span>
                    <button
                      type="button"
                      onClick={() => setChatCreationAttempt((attempt) => attempt + 1)}
                      className="px-3 py-1.5 rounded border border-nim bg-nim-secondary text-xs text-nim cursor-pointer hover:bg-nim-hover"
                    >
                      Try again
                    </button>
                  </>
                ) : (
                  <>
                    <span className="w-5 h-5 border-2 border-nim border-t-nim-primary rounded-full animate-spin" />
                    <span>{chatTargetId ? 'Opening chat…' : 'Select a session to start chatting.'}</span>
                  </>
                )}
              </div>
            )
          )}
          </>}
        </>}
      />
      {/* Archive worktree confirmation dialog */}
      {archiveDialogState && (
        <ArchiveWorktreeDialog
          worktreeName={archiveDialogState.worktreeName}
          onArchive={handleConfirmArchive}
          onKeep={closeArchiveDialog}
          hasUncommittedChanges={archiveDialogState.hasUncommittedChanges}
          uncommittedFileCount={archiveDialogState.uncommittedFileCount}
          hasUnmergedChanges={archiveDialogState.hasUnmergedChanges}
          unmergedCommitCount={archiveDialogState.unmergedCommitCount}
        />
      )}
    </>
  );
}));

AgentWorkstreamPanel.displayName = 'AgentWorkstreamPanel';
