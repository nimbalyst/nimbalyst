import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useFloating,
  offset,
  flip,
  shift,
  useDismiss,
  useRole,
  useInteractions,
  FloatingPortal,
  type VirtualElement,
} from '@floating-ui/react';
import { windowControlsClearance } from '@nimbalyst/runtime/ui/floating/windowControlsClearance';
import { useAtomValue } from 'jotai';
import { projectMoveJobsAtom } from '../../store/atoms/projectMoves';
import { AgentReadinessPanel } from '../AgentReadiness/AgentReadinessPanel';
import { FirstRunModeChoice, FirstRunReferral } from './FirstRunSetup';
import { MoveProjectDialog, RenameProjectDialog, type WorkspaceStats } from './RecentProjectDialogs';
import {
  trackProjectOpenCancelled,
  trackProjectOpenStarted,
  trackStartPageShown,
  type ProjectOpenMethod,
} from './startPageAnalytics';

const MOVE_PHASE_LABELS: Record<NonNullable<ProjectMoveJob['phase']>, string> = {
  backup: 'Backing up database',
  moving: 'Moving files',
  'moving-worktrees': 'Moving worktrees',
  database: 'Updating sessions and history',
  'repairing-worktrees': 'Relinking worktrees',
};

const ICON_STYLE = { fontVariationSettings: "'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 20" };

export interface RecentProject {
  path: string;
  name: string;
  lastOpened: number | string;
  exists: boolean;
}

/** Higher is a better match; name matches beat path matches. 0 is no match. */
export function scoreRecentProject(project: Pick<RecentProject, 'name' | 'path'>, query: string): number {
  const name = project.name.toLowerCase();
  const path = project.path.toLowerCase();
  const q = query.toLowerCase();
  if (name === q) return 100;
  if (name.startsWith(q)) return 80;
  const wordBoundary = new RegExp(`(?:^|[\\s_-])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
  if (wordBoundary.test(name)) return 60;
  if (name.includes(q)) return 40;
  if (path.includes(q)) return 20;
  return 0;
}

export function formatLastOpened(timestamp: number | string | undefined, now: Date = new Date()): string {
  if (!timestamp) return 'Unknown';
  let ts = typeof timestamp === 'string' ? parseInt(timestamp, 10) : timestamp;
  // Unix seconds (10 digits) rather than JS milliseconds (13).
  if (ts && ts < 10000000000) ts = ts * 1000;
  if (!ts || isNaN(ts)) return 'Unknown';
  const date = new Date(ts);
  if (isNaN(date.getTime())) return 'Unknown';
  const days = Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24));
  if (days < 0) return date.toLocaleDateString();
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 30) {
    const weeks = Math.floor(days / 7);
    return `${weeks} week${weeks > 1 ? 's' : ''} ago`;
  }
  return date.toLocaleDateString();
}

interface MenuState {
  project: RecentProject;
  /** Right-click position, or null when opened from the row's menu button. */
  point: { x: number; y: number } | null;
  anchor: HTMLElement | null;
}

export interface StartPageProps {
  /** First-run setup shows until this install's first project opens. */
  setupPending: boolean;
  safeMode?: boolean;
  /**
   * Developer preview of the first launch: recent projects are not loaded and
   * the view is not reported, so it looks like a new install without counting
   * as one.
   */
  firstRunPreview?: boolean;
}

/**
 * The start page: what a window shows before it has a project. Choosing a
 * project here binds this same window to it.
 */
export const StartPage: React.FC<StartPageProps> = ({ setupPending, safeMode = false, firstRunPreview = false }) => {
  const [recents, setRecents] = useState<RecentProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renameDialog, setRenameDialog] = useState<{ project: RecentProject; newName: string; error: string | null; stats: WorkspaceStats | null } | null>(null);
  const [moveDialog, setMoveDialog] = useState<{ project: RecentProject; destinationPath: string; stats: WorkspaceStats | null } | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const shownReported = useRef(false);

  const moveJobs = useAtomValue(projectMoveJobsAtom);
  const [dismissedMoves, setDismissedMoves] = useState<Set<string>>(() => new Set());
  const handledMoveResults = useRef(new Set<string>());
  const isMoving = (projectPath: string) => moveJobs[projectPath]?.status === 'running';

  const loadRecents = useCallback(async () => {
    if (firstRunPreview) {
      setLoading(false);
      return;
    }
    try {
      const result = await window.electronAPI.workspaceManager.getRecentWorkspaces();
      setRecents(Array.isArray(result) ? result : []);
    } catch (error) {
      console.error('[StartPage] Failed to load recent projects:', error);
    } finally {
      setLoading(false);
    }
  }, [firstRunPreview]);

  useEffect(() => {
    window.electronAPI.setTitle?.('Nimbalyst');
    void loadRecents();
  }, [loadRecents]);

  useEffect(() => {
    if (loading || shownReported.current || firstRunPreview) return;
    shownReported.current = true;
    trackStartPageShown(setupPending, recents.length);
  }, [loading, setupPending, recents.length, firstRunPreview]);

  // A finished background move is handled once: refresh on success, surface
  // the error on failure.
  useEffect(() => {
    for (const job of Object.values(moveJobs)) {
      const key = `${job.oldPath}->${job.newPath}`;
      if (job.status === 'running' || handledMoveResults.current.has(key)) continue;
      handledMoveResults.current.add(key);
      if (job.status === 'failed') {
        setOperationError(job.error || 'Failed to move project');
        continue;
      }
      void loadRecents();
    }
  }, [moveJobs, loadRecents]);

  const filtered = useMemo(() => {
    if (!searchQuery) return recents;
    return recents
      .map((project) => ({ project, score: scoreRecentProject(project, searchQuery) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .map(({ project }) => project);
  }, [recents, searchQuery]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [searchQuery]);

  // ---- Opening -------------------------------------------------------------

  const openProject = useCallback(async (projectPath: string, method: Exclude<ProjectOpenMethod, 'tutorial'>) => {
    if (isMoving(projectPath)) return;
    try {
      const result = await window.electronAPI.workspaceManager.openWorkspace(projectPath, { method });
      if (!result?.success) {
        setOperationError(result?.error || 'Could not open the project.');
      }
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moveJobs]);

  const handleOpenFolder = async () => {
    trackProjectOpenStarted('open_folder');
    const result = await window.electronAPI.workspaceManager.openFolderDialog();
    if (!result.success) {
      trackProjectOpenCancelled('open_folder');
      return;
    }
    await openProject(result.path, 'open_folder');
  };

  const handleNewProject = async () => {
    trackProjectOpenStarted('new_project');
    const result = await window.electronAPI.workspaceManager.createWorkspaceDialog();
    if (!result.success) {
      if ('error' in result && result.error) setOperationError(result.error);
      else trackProjectOpenCancelled('new_project');
      return;
    }
    await openProject(result.path, 'new_project');
  };

  const handleOpenRecent = async (project: RecentProject) => {
    trackProjectOpenStarted('recent');
    await openProject(project.path, 'recent');
  };

  const handleTutorial = async () => {
    trackProjectOpenStarted('tutorial');
    setBusyLabel('Opening the tutorial...');
    try {
      const result = await window.electronAPI.tutorial.start('start_page');
      if (!result.success) setOperationError(result.error);
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyLabel(null);
    }
  };

  // ---- Drag and drop --------------------------------------------------------

  const draggingFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

  const handleDrop = async (e: React.DragEvent) => {
    if (!draggingFiles(e)) return;
    e.preventDefault();
    setIsDragging(false);
    const item = e.dataTransfer.items?.[0];
    const file = e.dataTransfer.files?.[0];
    const entry = item?.webkitGetAsEntry?.();
    if (!file || (entry && !entry.isDirectory)) {
      setOperationError('Drop a folder to open it as a project.');
      return;
    }
    const folderPath = window.electronAPI.getPathForFile(file);
    if (!folderPath) return;
    trackProjectOpenStarted('drag_drop');
    await openProject(folderPath, 'drag_drop');
  };

  // ---- Recent project menu -------------------------------------------------

  const { refs: menuRefs, floatingStyles: menuStyles, context: menuContext } = useFloating({
    open: menu !== null,
    onOpenChange: (open) => {
      if (!open) setMenu(null);
    },
    placement: 'bottom-start',
    middleware: [offset(2), flip({ padding: 8 }), shift({ padding: 8 }), windowControlsClearance()],
  });
  const { getFloatingProps } = useInteractions([useDismiss(menuContext), useRole(menuContext, { role: 'menu' })]);

  useEffect(() => {
    if (!menu) {
      menuRefs.setPositionReference(null);
      return;
    }
    if (menu.point) {
      const { x, y } = menu.point;
      const virtual: VirtualElement = { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) };
      menuRefs.setPositionReference(virtual);
    } else {
      menuRefs.setPositionReference(menu.anchor);
    }
  }, [menu, menuRefs]);

  const openRename = async (project: RecentProject) => {
    const canMove = await window.electronAPI.projectMigration.canMove(project.path);
    if (!canMove.canMove) {
      setOperationError(canMove.reason || 'Cannot rename project');
      return;
    }
    let stats: WorkspaceStats | null = null;
    try {
      stats = await window.electronAPI.workspaceManager.getWorkspaceStats(project.path);
    } catch {
      // Stats are optional.
    }
    setRenameDialog({ project, newName: project.name, error: null, stats });
  };

  const openMove = async (project: RecentProject) => {
    const canMove = await window.electronAPI.projectMigration.canMove(project.path);
    if (!canMove.canMove) {
      setOperationError(canMove.reason || 'Cannot move project');
      return;
    }
    const result = await window.electronAPI.workspaceManager.openFolderDialog();
    if (!result.success || !result.path) return;
    let stats: WorkspaceStats | null = null;
    try {
      stats = await window.electronAPI.workspaceManager.getWorkspaceStats(project.path);
    } catch {
      // Stats are optional.
    }
    setMoveDialog({ project, destinationPath: `${result.path}/${project.name}`, stats });
  };

  const removeFromRecent = async (project: RecentProject) => {
    try {
      await window.electronAPI.workspaceManager.removeRecent(project.path);
      await loadRecents();
    } catch (error) {
      console.error('[StartPage] Failed to remove from recent:', error);
    }
  };

  const runMenuAction = async (action: 'open' | 'rename' | 'move' | 'remove') => {
    const project = menu?.project;
    setMenu(null);
    if (!project) return;
    if (action === 'open') await handleOpenRecent(project);
    else if (action === 'rename') await openRename(project);
    else if (action === 'move') await openMove(project);
    else await removeFromRecent(project);
  };

  const submitRename = async () => {
    if (!renameDialog) return;
    const newName = renameDialog.newName.trim();
    if (!newName) return;
    if (newName === renameDialog.project.name) {
      setRenameDialog(null);
      return;
    }
    if (/[<>:"/\\|?*\x00-\x1f]/.test(newName)) {
      setRenameDialog({ ...renameDialog, error: 'Name contains invalid characters' });
      return;
    }
    setBusyLabel('Renaming project...');
    try {
      const result = await window.electronAPI.projectMigration.rename(renameDialog.project.path, newName);
      if (result.success) {
        setRenameDialog(null);
        if (result.warnings?.length) setOperationError(result.warnings.join(' '));
        await loadRecents();
      } else {
        setRenameDialog({ ...renameDialog, error: result.error || 'Failed to rename project' });
      }
    } catch (error) {
      setRenameDialog({ ...renameDialog, error: error instanceof Error ? error.message : 'Failed to rename project' });
    } finally {
      setBusyLabel(null);
    }
  };

  // Starts the move and returns; progress arrives through projectMoveJobsAtom.
  const confirmMove = async () => {
    if (!moveDialog) return;
    const { project, destinationPath } = moveDialog;
    setMoveDialog(null);
    try {
      const started = await window.electronAPI.projectMigration.move(project.path, destinationPath);
      if (!started.started) setOperationError(started.error || 'Failed to move project');
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : 'Failed to move project');
    }
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedIndex((i) => Math.min(i + 1, Math.max(filtered.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const project = filtered[highlightedIndex];
      if (project) void handleOpenRecent(project);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setSearchQuery('');
    }
  };

  // ---- Render ---------------------------------------------------------------

  const hasRecents = recents.length > 0;
  const isFirstLaunchLook = setupPending && !hasRecents;

  const recentSection = hasRecents && (
    <section className="start-page-recents" aria-labelledby="start-page-recents-title">
      <h3 id="start-page-recents-title" className="m-0 mb-1 text-[12px] font-semibold uppercase tracking-[0.04em] text-[var(--nim-text-faint)]">
        Recent projects
      </h3>
      <div className="rounded-lg border border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] p-2">
        <input
          type="search"
          aria-label="Search recent projects"
          className="nim-input w-full mb-2"
          placeholder="Search projects..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          autoFocus={!setupPending}
        />
        {filtered.length === 0 ? (
          <p className="m-0 p-3 text-center text-[13px] text-[var(--nim-text-faint)]">No matching projects</p>
        ) : (
          <ul className="start-page-recent-list nim-scrollbar m-0 p-0 list-none max-h-[264px] overflow-y-auto">
            {filtered.map((project, index) => {
              const moving = isMoving(project.path);
              return (
                <li
                  key={project.path}
                  className={`start-page-recent-row group flex items-center gap-1 rounded ${index === highlightedIndex && searchQuery ? 'bg-[var(--nim-bg-hover)]' : ''}`}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ project, point: { x: e.clientX, y: e.clientY }, anchor: null });
                  }}
                >
                  <button
                    type="button"
                    className="flex flex-1 min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-[var(--nim-bg-hover)] disabled:cursor-default disabled:opacity-60"
                    onClick={() => void handleOpenRecent(project)}
                    disabled={moving}
                  >
                    <span className="material-symbols-outlined text-[20px] text-[var(--nim-text-muted)]" style={ICON_STYLE} aria-hidden="true">folder</span>
                    <span className="flex-1 min-w-0">
                      <span className="block truncate text-[13px] font-medium text-[var(--nim-text)]">{project.name}</span>
                      <span className="block truncate text-[11px] text-[var(--nim-text-muted)]">
                        {moving ? `Moving to ${moveJobs[project.path].newPath}...` : project.path}
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--nim-text-faint)]">{formatLastOpened(project.lastOpened)}</span>
                  </button>
                  <button
                    type="button"
                    className="start-page-recent-menu-button shrink-0 rounded p-1 text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
                    aria-label={`Actions for ${project.name}`}
                    aria-haspopup="menu"
                    aria-expanded={menu?.project.path === project.path}
                    onClick={(e) => setMenu({ project, point: null, anchor: e.currentTarget })}
                  >
                    <span className="material-symbols-outlined text-[18px]" style={ICON_STYLE} aria-hidden="true">more_horiz</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );

  const legalText = (
    <p className="start-page-fineprint m-0 text-[11px] leading-relaxed text-[var(--nim-text-faint)]">
      We collect usage data to improve Nimbalyst. No prompts or content is ever collected. You can opt out of analytics any time in Settings.
      {' '}By continuing, you agree to our{' '}
      <a href="https://nimbalyst.com/terms-of-service" target="_blank" rel="noopener noreferrer" className="text-[var(--nim-primary)] hover:underline">Terms of Service</a>
      {' '}and{' '}
      <a href="https://nimbalyst.com/privacy-policy" target="_blank" rel="noopener noreferrer" className="text-[var(--nim-primary)] hover:underline">Privacy Policy</a>.
    </p>
  );

  return (
    <div
      className="start-page relative h-screen w-full overflow-hidden bg-[var(--nim-bg)] text-[var(--nim-text)]"
      data-testid="start-page"
      onDragEnter={(e) => {
        if (draggingFiles(e)) setIsDragging(true);
      }}
      onDragOver={(e) => {
        if (!draggingFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (!e.relatedTarget || !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setIsDragging(false);
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      {/* Title bar: draggable, clear of the window controls. */}
      <div className="start-page-titlebar absolute top-0 left-0 right-0 h-[38px] [-webkit-app-region:drag]" aria-hidden="true" />

      {safeMode && (
        <div className="start-page-safe-mode absolute top-[38px] left-0 right-0 z-10 flex items-center justify-center gap-2 border-b border-[var(--nim-warning)] bg-[var(--nim-bg-secondary)] px-4 py-2 text-sm" role="status">
          <strong>Safe mode:</strong>
          <span>Saved windows were not restored. Open a project to resume normal session saving, or relaunch without <code>--safe-mode</code>.</span>
        </div>
      )}

      <main className="nim-scrollbar h-full overflow-y-auto pt-[38px]">
        <div className="mx-auto flex max-w-[600px] flex-col gap-5 px-6 pt-8 pb-10">
          {/* A div, not <header>: the editor stylesheet colours `header h1` #333. */}
          <div className="start-page-header">
            <div className="flex items-center gap-2.5 mb-2">
              <img src="./icon.png" alt="" className="w-8 h-8 shrink-0 object-contain" />
              <h1 className="m-0 text-[22px] font-semibold tracking-tight text-[var(--nim-text)]">{isFirstLaunchLook ? 'Welcome to Nimbalyst' : 'Projects'}</h1>
            </div>
            <p className="m-0 text-[14px] text-[var(--nim-text-muted)]">
              {isFirstLaunchLook
                ? <>Everything in Nimbalyst lives in a <strong className="text-[var(--nim-text)]">project</strong>: a folder on your computer. For code, that is your repository.</>
                : 'A project is a folder on your computer. For code, that is your repository.'}
            </p>
          </div>

          <div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn nim-btn-primary" onClick={() => void handleOpenFolder()} autoFocus={!hasRecents}>
                <span className="material-symbols-outlined text-[18px]" style={ICON_STYLE} aria-hidden="true">folder_open</span>
                Open a folder
              </button>
              <button type="button" className="btn nim-btn-secondary" onClick={() => void handleNewProject()}>
                <span className="material-symbols-outlined text-[18px]" style={ICON_STYLE} aria-hidden="true">add</span>
                New project
              </button>
            </div>
            <p className="m-0 mt-2 text-[12px] text-[var(--nim-text-faint)]">Or drop a folder anywhere on this window.</p>
          </div>

          {recentSection}

          {setupPending && <FirstRunModeChoice />}

          <AgentReadinessPanel />

          {/* Apart from the mode choice on purpose: this one is a question for
              us, so it sits with the note about usage data. */}
          {setupPending && (
            <div className="flex flex-col gap-2">
              <FirstRunReferral />
              {legalText}
            </div>
          )}

          {firstRunPreview && (
            <p className="start-page-preview-note m-0 text-[12px] text-[var(--nim-text-faint)]" data-testid="start-page-preview-note">
              Developer preview of the first launch. Recent projects are hidden; close this window to get the normal start page.
            </p>
          )}

          <footer className="pt-1">
            <button
              type="button"
              className="start-page-tutorial-link inline-flex items-center gap-1 bg-transparent border-0 p-0 text-[13px] text-[var(--nim-primary)] hover:underline cursor-pointer disabled:opacity-60"
              data-testid="start-page-tutorial-link"
              onClick={() => void handleTutorial()}
              disabled={busyLabel !== null}
            >
              <span className="material-symbols-outlined text-[16px]" style={ICON_STYLE} aria-hidden="true">play_arrow</span>
              Take the tutorial
            </button>
          </footer>
        </div>
      </main>

      {isDragging && (
        <div className="start-page-drop-overlay pointer-events-none absolute inset-x-0 bottom-0 top-[38px] z-20 flex items-center justify-center bg-[color-mix(in_srgb,var(--nim-bg)_80%,transparent)]">
          <div className="flex flex-col items-center gap-2 rounded-xl border-2 border-dashed border-[var(--nim-primary)] px-10 py-8">
            <span className="material-symbols-outlined text-[36px] text-[var(--nim-primary)]" style={ICON_STYLE} aria-hidden="true">drive_folder_upload</span>
            <span className="text-[14px] font-medium">Drop to open this folder as a project</span>
          </div>
        </div>
      )}

      {menu && (
        <FloatingPortal>
          <div
            ref={menuRefs.setFloating}
            className="start-page-recent-menu bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md shadow-lg py-1 min-w-[180px] z-[2000]"
            style={menuStyles}
            {...getFloatingProps()}
          >
            {([
              ['open', 'folder_open', 'Open Project'],
              ['rename', 'edit', 'Rename...'],
              ['move', 'drive_file_move', 'Move to...'],
              ['remove', 'close', 'Remove from Recent'],
            ] as const).map(([action, icon, label]) => (
              <React.Fragment key={action}>
                {(action === 'rename' || action === 'remove') && <div className="border-t border-[var(--nim-border)] my-1" role="separator" />}
                <button
                  type="button"
                  role="menuitem"
                  className={`w-full px-3 py-1.5 text-left text-[13px] hover:bg-[var(--nim-bg-hover)] flex items-center gap-2 ${action === 'remove' ? 'text-[var(--nim-error)]' : 'text-[var(--nim-text)]'}`}
                  onClick={() => void runMenuAction(action)}
                >
                  <span className="material-symbols-outlined text-[16px]" style={ICON_STYLE} aria-hidden="true">{icon}</span>
                  {label}
                </button>
              </React.Fragment>
            ))}
          </div>
        </FloatingPortal>
      )}

      {renameDialog && (
        <RenameProjectDialog
          newName={renameDialog.newName}
          error={renameDialog.error}
          stats={renameDialog.stats}
          busy={busyLabel !== null}
          onChange={(newName) => setRenameDialog({ ...renameDialog, newName, error: null })}
          onSubmit={() => void submitRename()}
          onCancel={() => setRenameDialog(null)}
        />
      )}

      {moveDialog && (
        <MoveProjectDialog
          fromPath={moveDialog.project.path}
          toPath={moveDialog.destinationPath}
          stats={moveDialog.stats}
          onConfirm={() => void confirmMove()}
          onCancel={() => setMoveDialog(null)}
        />
      )}

      {operationError && (
        <div className="start-page-error fixed bottom-4 right-4 bg-[var(--nim-error)] text-white px-4 py-3 rounded-lg shadow-lg z-[3000] flex items-center gap-3 max-w-[400px]" role="alert">
          <span className="text-[13px] flex-1 select-text">{operationError}</span>
          <button type="button" className="text-white/80 hover:text-white" aria-label="Dismiss" onClick={() => setOperationError(null)}>
            <span className="material-symbols-outlined text-[18px]" style={ICON_STYLE} aria-hidden="true">close</span>
          </button>
        </div>
      )}

      {Object.values(moveJobs).some((job) => job.status === 'running' || (job.warnings?.length && !dismissedMoves.has(job.oldPath))) && (
        <div className="project-move-status fixed bottom-4 left-4 z-[3000] flex flex-col gap-2 max-w-[420px]" role="status">
          {Object.values(moveJobs).map((job) => {
            if (job.status === 'running') {
              return (
                <div key={job.oldPath} className="project-move-status-item bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-lg shadow-lg px-4 py-3 flex items-center gap-3">
                  <div className="w-4 h-4 shrink-0 border-2 border-[var(--nim-border)] border-t-[var(--nim-primary)] rounded-full animate-spin" />
                  <div className="min-w-0 select-text">
                    <div className="text-[13px] truncate">Moving {job.oldPath.split(/[\\/]/).pop()}</div>
                    <div className="text-[11px] text-[var(--nim-text-muted)]">{job.phase ? MOVE_PHASE_LABELS[job.phase] : 'Starting'}...</div>
                  </div>
                </div>
              );
            }
            if (job.status === 'succeeded' && job.warnings?.length && !dismissedMoves.has(job.oldPath)) {
              return (
                <div key={job.oldPath} className="project-move-status-item bg-[var(--nim-bg)] border border-[var(--nim-warning)] rounded-lg shadow-lg px-4 py-3 flex items-start gap-3">
                  <span className="text-[13px] flex-1 select-text">{job.warnings.join(' ')}</span>
                  <button type="button" aria-label="Dismiss" className="text-[var(--nim-text-muted)] hover:text-[var(--nim-text)]" onClick={() => setDismissedMoves((prev) => new Set(prev).add(job.oldPath))}>
                    <span className="material-symbols-outlined text-[18px]" style={ICON_STYLE} aria-hidden="true">close</span>
                  </button>
                </div>
              );
            }
            return null;
          })}
        </div>
      )}

      {busyLabel && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-[4000]" role="status">
          <div className="bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-lg shadow-xl p-6 flex items-center gap-3">
            <div className="w-5 h-5 border-2 border-[var(--nim-border)] border-t-[var(--nim-primary)] rounded-full animate-spin" />
            <span className="text-[14px]">{busyLabel}</span>
          </div>
        </div>
      )}
    </div>
  );
};
