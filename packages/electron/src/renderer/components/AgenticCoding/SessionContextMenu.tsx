/**
 * SessionContextMenu - Shared context menu for session items across the app.
 *
 * Used by SessionListItem (session history sidebar), SessionKanbanCard (kanban board),
 * and SessionTab (workstream session tabs) to provide a consistent right-click menu.
 *
 * Menu items are shown conditionally based on which callbacks are provided.
 * Internal actions (copy ID, export, share, set phase) are always available.
 */
import React, { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { markSessionsReadAtom, markSessionsUnreadAtom, sessionRegistryAtom, sessionUnreadAtom } from '../../store/atoms/sessions';
import { MaterialSymbol, copyToClipboard } from '@nimbalyst/runtime';
import { sessionShareAtom, shareKeysAtom, removeSessionShareAtom, buildShareUrl } from '../../store';
import { setSessionPhaseAtom, SESSION_PHASE_COLUMNS } from '../../store/atoms/sessionKanban';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { dialogRef, DIALOG_IDS } from '../../dialogs';
import type { ShareDialogData } from '../../dialogs';
import { useFloatingMenu, FloatingPortal, virtualElement } from '../../hooks/useFloatingMenu';
import { sessionTreeRootId } from './sessionTreeModel';
import { useSessionTreeMove } from './useSessionTreeMove';

export interface SessionContextMenuProps {
  sessionId: string;
  title: string;
  position: { x: number; y: number };
  onClose: () => void;

  // Session metadata for conditional menu items
  isArchived?: boolean;
  isPinned?: boolean;
  /**
   * Row groups other sessions (a container or a session with children). Labels
   * do not use it: "Workstream" names only the container type, read from the registry.
   */
  isWorkstream?: boolean;
  isWorktreeSession?: boolean;
  detachWorkspacePath?: string;
  phase?: string | null;

  // Optional callbacks - menu items only shown when callback is provided
  onRename?: () => void;
  onPinToggle?: (isPinned: boolean) => void;
  onBranch?: () => void;
  onMoveUnder?: () => void;
  onMoveToWorkstream?: () => void;
  onArchive?: () => void;
  onUnarchive?: () => void;
  onDelete?: () => void;
  /** When part of a multiselect, how many items the action applies to */
  selectedCount?: number;
  /** How many sessions "Move to workstream..." moves (the multi-selection, or this row). */
  moveCount?: number;
  /**
   * Sessions "Mark as unread" / "Mark as read" applies to (the multi-selection,
   * or this row). The item is shown only when provided (#1201).
   */
  unreadToggleIds?: readonly string[];
}

export const SessionContextMenu: React.FC<SessionContextMenuProps> = ({
  sessionId,
  title,
  position,
  onClose,
  isArchived = false,
  isPinned = false,
  isWorktreeSession = false,
  detachWorkspacePath,
  phase,
  onRename,
  onPinToggle,
  onBranch,
  onMoveUnder,
  onMoveToWorkstream,
  onArchive,
  onUnarchive,
  onDelete,
  selectedCount = 1,
  moveCount = 1,
  unreadToggleIds,
}) => {
  const [showPhaseSubmenu, setShowPhaseSubmenu] = useState(false);
  const [submenuFlipped, setSubmenuFlipped] = useState(false);
  const submenuParentRef = useRef<HTMLDivElement>(null);
  // Delay closing the phase submenu so the pointer can cross the gap beside
  // "Set Phase", or cut diagonally over the rows below it, without closing it.
  // Same approach as FolderSubmenu in the git extension's BranchPicker.
  const phaseSubmenuCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPhaseSubmenuClose = useCallback(() => {
    if (phaseSubmenuCloseTimer.current) {
      clearTimeout(phaseSubmenuCloseTimer.current);
      phaseSubmenuCloseTimer.current = null;
    }
  }, []);
  const schedulePhaseSubmenuClose = useCallback(() => {
    cancelPhaseSubmenuClose();
    phaseSubmenuCloseTimer.current = setTimeout(() => setShowPhaseSubmenu(false), 200);
  }, [cancelPhaseSubmenuClose]);
  useEffect(() => cancelPhaseSubmenuClose, [cancelPhaseSubmenuClose]);
  const setSessionPhase = useSetAtom(setSessionPhaseAtom);
  // Derived primitives so the menu re-renders only when these answers change,
  // not on every registry update.
  const isContainer = useAtomValue(
    useMemo(() => atom((get) => get(sessionRegistryAtom).get(sessionId)?.sessionType === 'workstream'), [sessionId])
  );
  const hasParent = useAtomValue(
    useMemo(() => atom((get) => !!get(sessionRegistryAtom).get(sessionId)?.parentSessionId), [sessionId])
  );
  const rootIsWorkstream = useAtomValue(
    useMemo(() => atom((get) => {
      const registry = get(sessionRegistryAtom);
      return registry.get(sessionTreeRootId(sessionId, registry))?.sessionType === 'workstream';
    }), [sessionId])
  );
  const { isDraggable, move } = useSessionTreeMove(sessionId, detachWorkspacePath);
  const canDetach = isDraggable && hasParent;
  const isInWorkstream = canDetach && rootIsWorkstream;
  const rowNoun = isContainer ? 'Workstream' : isWorktreeSession ? 'Worktree' : 'Session';
  const isUnread = useAtomValue(sessionUnreadAtom(sessionId));
  const markUnread = useSetAtom(markSessionsUnreadAtom);
  const markRead = useSetAtom(markSessionsReadAtom);

  // Share state
  const shareInfo = useAtomValue(sessionShareAtom(sessionId));
  const shareKeys = useAtomValue(shareKeysAtom);
  const removeShare = useSetAtom(removeSessionShareAtom);
  const reference = useMemo(() => virtualElement(position.x, position.y), [position.x, position.y]);
  const isDevMode = import.meta.env.DEV || window.IS_DEV_MODE;

  const menu = useFloatingMenu({
    placement: 'right-start',
    reference,
    open: true,
    onOpenChange: (open) => { if (!open) onClose(); },
  });

  const menuItemClass = 'session-context-menu-item flex items-center gap-2 w-full px-2.5 py-2 bg-transparent border-none rounded text-[var(--nim-text)] text-[0.8125rem] cursor-pointer text-left transition-colors duration-150 hover:bg-[var(--nim-bg-hover)] [&_svg]:shrink-0';

  const handleAction = useCallback((e: React.MouseEvent, action: () => void) => {
    e.stopPropagation();
    onClose();
    action();
  }, [onClose]);

  const handleCopySessionId = useCallback((e: React.MouseEvent) => {
    handleAction(e, () => copyToClipboard(sessionId));
  }, [handleAction, sessionId]);

  const handleExportHtml = useCallback((e: React.MouseEvent) => {
    handleAction(e, () => {
      (window as any).electronAPI?.exportSessionToHtml({ sessionId });
    });
  }, [handleAction, sessionId]);

  const handleCopyTranscript = useCallback((e: React.MouseEvent) => {
    handleAction(e, () => {
      (window as any).electronAPI?.exportSessionToClipboard({ sessionId });
    });
  }, [handleAction, sessionId]);

  const handleShareLink = useCallback((e: React.MouseEvent) => {
    handleAction(e, () => {
      dialogRef.current?.open<ShareDialogData>(DIALOG_IDS.SHARE, {
        contentType: 'session',
        sessionId,
        title,
      });
    });
  }, [handleAction, sessionId, title]);

  const handleCopyShareLink = useCallback((e: React.MouseEvent) => {
    handleAction(e, () => {
      if (shareInfo) {
        const url = buildShareUrl(shareInfo.shareId, shareKeys.get(sessionId));
        copyToClipboard(url);
        errorNotificationService.showInfo('Share link copied', 'The share link has been copied to your clipboard.', { duration: 3000 });
      }
    });
  }, [handleAction, shareInfo, shareKeys, sessionId]);

  const handleUnshare = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    onClose();
    if (!shareInfo) return;
    try {
      const result = await (window as any).electronAPI?.deleteShare({
        shareId: shareInfo.shareId,
        sessionId,
        owningPersonalOrgId: shareInfo.owningPersonalOrgId,
      });
      if (result?.success) {
        removeShare(sessionId);
        errorNotificationService.showInfo('Session unshared', 'The share link has been removed.', { duration: 3000 });
      } else if (result?.error) {
        errorNotificationService.showError('Unshare failed', result.error);
      }
    } catch (error) {
      errorNotificationService.showError('Unshare failed', error instanceof Error ? error.message : 'An unexpected error occurred');
    }
  }, [onClose, shareInfo, sessionId, removeShare]);

  const handleForceReparseSession = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    onClose();

    try {
      const result = await window.electronAPI.invoke('transcript:force-reparse-session', sessionId);
      if (result?.success) {
        errorNotificationService.showInfo(
          'Transcript reprocessed',
          'Canonical transcript events were rebuilt for this session.',
          { duration: 3000 },
        );
      } else {
        errorNotificationService.showError(
          'Failed to reprocess transcript',
          result?.error || 'An unexpected error occurred',
        );
      }
    } catch (error) {
      errorNotificationService.showError(
        'Failed to reprocess transcript',
        error instanceof Error ? error.message : 'An unexpected error occurred',
      );
    }
  }, [onClose, sessionId]);

  return (
    <FloatingPortal>
      <div
        ref={menu.refs.setFloating}
        style={menu.floatingStyles}
        {...menu.getFloatingProps()}
        className="session-context-menu z-[1000] min-w-[140px] p-1 bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md shadow-[0_4px_12px_rgba(0,0,0,0.15)]"
        onClick={(e) => e.stopPropagation()}
        onMouseLeave={onClose}
      >
        {/* Group 1: Organize (most frequent) */}
        {onRename && (
          <button className={menuItemClass} onClick={(e) => handleAction(e, onRename)}>
            <MaterialSymbol icon="edit" size={14} />
            Rename
          </button>
        )}
        {onPinToggle && (
          <button className={menuItemClass} onClick={(e) => handleAction(e, () => onPinToggle(!isPinned))}>
            <MaterialSymbol icon="push_pin" size={14} />
            {isPinned ? 'Unpin' : 'Pin'}
          </button>
        )}
        {unreadToggleIds && unreadToggleIds.length > 0 && !isContainer && (
          <button
            className={menuItemClass}
            data-testid="session-context-menu-toggle-unread"
            onClick={(e) => handleAction(e, () => (isUnread ? markRead : markUnread)([...unreadToggleIds]))}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" style={{ color: isUnread ? 'var(--nim-text-muted)' : 'var(--nim-primary)' }}>
              {isUnread
                ? <circle cx="8" cy="8" r="4" fill="none" stroke="currentColor" strokeWidth="1.5" />
                : <circle cx="8" cy="8" r="4" fill="currentColor" />}
            </svg>
            {unreadToggleIds.length > 1
              ? `Mark ${unreadToggleIds.length} Sessions as ${isUnread ? 'read' : 'unread'}`
              : `Mark as ${isUnread ? 'read' : 'unread'}`}
          </button>
        )}
        {/* Set Phase submenu */}
        <div
          ref={submenuParentRef}
          className="relative"
          onMouseEnter={() => {
            cancelPhaseSubmenuClose();
            // Check if submenu would overflow right edge
            if (submenuParentRef.current) {
              const rect = submenuParentRef.current.getBoundingClientRect();
              const submenuWidth = 150; // min-w-[140px] + padding
              setSubmenuFlipped(rect.right + submenuWidth > window.innerWidth);
            }
            setShowPhaseSubmenu(true);
          }}
          onMouseLeave={schedulePhaseSubmenuClose}
        >
          <button
            className={menuItemClass}
            onClick={(e) => { e.stopPropagation(); setShowPhaseSubmenu(!showPhaseSubmenu); }}
          >
            <MaterialSymbol icon="view_kanban" size={14} />
            <span className="flex-1">Set Phase</span>
            {phase && (
              <span className="text-[10px] text-[var(--nim-text-faint)] ml-1">{phase}</span>
            )}
            <MaterialSymbol icon="chevron_right" size={12} />
          </button>
          {showPhaseSubmenu && (
            <div className={`absolute top-0 min-w-[140px] p-1 bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md shadow-[0_4px_12px_rgba(0,0,0,0.15)] z-[1001] ${submenuFlipped ? 'right-full mr-0.5' : 'left-full ml-0.5'}`}>
              {SESSION_PHASE_COLUMNS.map((col) => (
                <button
                  key={col.value}
                  className={`session-context-menu-item flex items-center gap-2 w-full px-2.5 py-2 bg-transparent border-none rounded text-[0.8125rem] cursor-pointer text-left transition-colors duration-150 hover:bg-[var(--nim-bg-hover)] [&_svg]:shrink-0 ${phase === col.value ? 'text-[var(--nim-primary)]' : 'text-[var(--nim-text)]'}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose();
                    setSessionPhase({ sessionId, phase: col.value });
                  }}
                >
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: col.color }} />
                  {col.label}
                  {phase === col.value && <MaterialSymbol icon="check" size={14} className="ml-auto" />}
                </button>
              ))}
              {phase && (
                <>
                  <div className="h-px bg-[var(--nim-border)] my-1" />
                  <button
                    className="session-context-menu-item flex items-center gap-2 w-full px-2.5 py-2 bg-transparent border-none rounded text-[var(--nim-text-faint)] text-[0.8125rem] cursor-pointer text-left transition-colors duration-150 hover:bg-[var(--nim-bg-hover)] [&_svg]:shrink-0"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClose();
                      window.electronAPI.invoke('sessions:update-session-metadata', sessionId, { phase: null });
                    }}
                  >
                    <MaterialSymbol icon="close" size={14} />
                    Remove from board
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Group 2: Branch / workstream actions */}
        {(onBranch || canDetach) && (
          <div className="h-px bg-[var(--nim-border)] my-1" />
        )}
        {onBranch && (
          <button className={menuItemClass} onClick={(e) => handleAction(e, onBranch)}>
            <MaterialSymbol icon="fork_right" size={14} />
            Branch conversation
          </button>
        )}
        {canDetach && (
          <button className={menuItemClass} onClick={(e) => handleAction(e, () => { void move(sessionId, null); })}>
            <MaterialSymbol icon="drive_file_move_rtl" size={14} />
            {isInWorkstream ? 'Remove from workstream' : 'Move to top level'}
          </button>
        )}

        {onMoveToWorkstream && (
          <button className={menuItemClass} onClick={(e) => handleAction(e, onMoveToWorkstream)}>
            <MaterialSymbol icon="folder" size={14} />
            {moveCount > 1 ? `Move ${moveCount} sessions to workstream...` : 'Move to workstream...'}
          </button>
        )}
        {onMoveUnder && <button className={menuItemClass} onClick={(e) => handleAction(e, onMoveUnder)}><MaterialSymbol icon="drive_file_move" size={14} />Move under...</button>}

        {/* Group 3: Copy to clipboard */}
        <div className="h-px bg-[var(--nim-border)] my-1" />
        <button className={menuItemClass} onClick={handleCopyTranscript}>
          <MaterialSymbol icon="assignment" size={14} />
          Copy transcript
        </button>
        <button className={menuItemClass} onClick={handleCopySessionId}>
          <MaterialSymbol icon="content_copy" size={14} />
          Copy Session ID
        </button>

        {/* Group 4: Share / export */}
        <div className="h-px bg-[var(--nim-border)] my-1" />
        {shareInfo ? (
          <>
            <button className={menuItemClass} onClick={handleCopyShareLink}>
              <MaterialSymbol icon="content_copy" size={14} />
              Copy share link
            </button>
            <button className={menuItemClass} onClick={handleUnshare}>
              <MaterialSymbol icon="link_off" size={14} />
              Unshare
            </button>
          </>
        ) : (
          <button className={menuItemClass} onClick={handleShareLink}>
            <MaterialSymbol icon="link" size={14} />
            Share link
          </button>
        )}
        <button className={menuItemClass} onClick={handleExportHtml}>
          <MaterialSymbol icon="download" size={14} />
          Export as HTML
        </button>

        {isDevMode && (
          <>
            <div className="h-px bg-[var(--nim-border)] my-1" />
            <button className={menuItemClass} onClick={handleForceReparseSession}>
              <MaterialSymbol icon="sync" size={14} />
              Reprocess transcript
            </button>
          </>
        )}

        {/* Group 5: Destructive actions */}
        {(onArchive || onUnarchive || onDelete) && (
          <div className="h-px bg-[var(--nim-border)] my-1" />
        )}
        {(onArchive || onUnarchive) && (
          <button
            className={menuItemClass}
            onClick={(e) => handleAction(e, () => {
              if (isArchived && onUnarchive) onUnarchive();
              else if (!isArchived && onArchive) onArchive();
            })}
          >
            {isArchived ? (
              <>
                <MaterialSymbol icon="unarchive" size={14} />
                Unarchive {selectedCount > 1 ? `${selectedCount} Sessions` : rowNoun}
              </>
            ) : (
              <>
                <MaterialSymbol icon="archive" size={14} />
                Archive {selectedCount > 1 ? `${selectedCount} Sessions` : rowNoun}
              </>
            )}
          </button>
        )}
        {onDelete && (
          <button
            className="session-context-menu-item destructive flex items-center gap-2 w-full px-2.5 py-2 bg-transparent border-none rounded text-[var(--nim-error)] text-[0.8125rem] cursor-pointer text-left transition-colors duration-150 hover:bg-[var(--nim-error)] hover:text-white [&_svg]:shrink-0"
            onClick={(e) => handleAction(e, onDelete)}
          >
            <MaterialSymbol icon="delete" size={14} />
            Delete
          </button>
        )}
      </div>
    </FloatingPortal>
  );
};
