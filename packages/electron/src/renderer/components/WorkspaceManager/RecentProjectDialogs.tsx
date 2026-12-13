import React, { useEffect, useRef } from 'react';

export interface WorkspaceStats {
  fileCount: number | string;
  markdownCount: number | string;
  totalSize: number;
  recentFiles: string[];
}

export function formatSize(bytes: number): string {
  if (!bytes || isNaN(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const ICON_STYLE = { fontVariationSettings: "'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 20" };

export interface RenameProjectDialogProps {
  newName: string;
  error: string | null;
  stats: WorkspaceStats | null | undefined;
  busy: boolean;
  onChange: (name: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

/** Rename a recent project's folder on disk (the project migrates with it). */
export const RenameProjectDialog: React.FC<RenameProjectDialogProps> = ({ newName, error, stats, busy, onChange, onSubmit, onCancel }) => {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <div className="rename-project-dialog fixed inset-0 bg-black/50 flex items-center justify-center z-[3000]">
      <div role="dialog" aria-modal="true" aria-labelledby="rename-project-title" className="bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-lg shadow-xl p-5 w-[450px]">
        <h2 id="rename-project-title" className="text-lg font-semibold text-[var(--nim-text)] m-0 mb-3">Rename Project</h2>
        <div className="bg-[var(--nim-warning)]/10 border border-[var(--nim-warning)]/30 rounded-md p-3 mb-4 flex gap-2">
          <span className="material-symbols-outlined text-[18px] text-[var(--nim-warning)] shrink-0 mt-0.5" style={ICON_STYLE} aria-hidden="true">warning</span>
          <div className="text-[12px] text-[var(--nim-text-muted)]">
            <p className="m-0 mb-1 font-medium text-[var(--nim-text)]">This will rename the project folder on disk</p>
            <p className="m-0">All AI session history, file history, and settings will be migrated. This may take a while for large projects.</p>
            {stats && (
              <p className="m-0 mt-1 text-[var(--nim-text-faint)]">
                Project size: {stats.fileCount.toLocaleString()} files, {formatSize(stats.totalSize)}
              </p>
            )}
          </div>
        </div>
        <div className="mb-4">
          <label htmlFor="rename-project-input" className="block text-[13px] text-[var(--nim-text-muted)] mb-1">New name</label>
          <input
            id="rename-project-input"
            ref={inputRef}
            type="text"
            className="nim-input w-full"
            value={newName}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) onSubmit();
              else if (e.key === 'Escape') onCancel();
            }}
            disabled={busy}
          />
          {error && <p className="text-[12px] text-[var(--nim-error)] mt-1 m-0" role="alert">{error}</p>}
        </div>
        <div className="flex justify-end gap-2">
          <button className="btn nim-btn-secondary" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="btn nim-btn-primary" onClick={onSubmit} disabled={busy || !newName.trim()}>
            {busy ? 'Renaming...' : 'Rename'}
          </button>
        </div>
      </div>
    </div>
  );
};

export interface MoveProjectDialogProps {
  fromPath: string;
  toPath: string;
  stats: WorkspaceStats | null | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Confirm moving a recent project's folder to a new location. */
export const MoveProjectDialog: React.FC<MoveProjectDialogProps> = ({ fromPath, toPath, stats, onConfirm, onCancel }) => (
  <div className="move-project-dialog fixed inset-0 bg-black/50 flex items-center justify-center z-[3000]">
    <div role="dialog" aria-modal="true" aria-labelledby="move-project-title" className="bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-lg shadow-xl p-5 w-[500px]">
      <h2 id="move-project-title" className="text-lg font-semibold text-[var(--nim-text)] m-0 mb-3">Move Project</h2>
      <div className="bg-[var(--nim-warning)]/10 border border-[var(--nim-warning)]/30 rounded-md p-3 mb-4 flex gap-2">
        <span className="material-symbols-outlined text-[18px] text-[var(--nim-warning)] shrink-0 mt-0.5" style={ICON_STYLE} aria-hidden="true">warning</span>
        <div className="text-[12px] text-[var(--nim-text-muted)]">
          <p className="m-0 mb-1 font-medium text-[var(--nim-text)]">This will move the entire project folder</p>
          <p className="m-0">All project files will be copied to the new location, and all AI session history, file history, and settings will be migrated. This may take a while for large projects.</p>
        </div>
      </div>
      <div className="mb-4 space-y-2">
        <div>
          <div className="block text-[12px] text-[var(--nim-text-muted)] mb-0.5">From</div>
          <div className="text-[13px] text-[var(--nim-text)] bg-[var(--nim-bg-secondary)] px-3 py-2 rounded border border-[var(--nim-border)] font-mono overflow-hidden text-ellipsis select-text">{fromPath}</div>
        </div>
        <div>
          <div className="block text-[12px] text-[var(--nim-text-muted)] mb-0.5">To</div>
          <div className="text-[13px] text-[var(--nim-text)] bg-[var(--nim-bg-secondary)] px-3 py-2 rounded border border-[var(--nim-border)] font-mono overflow-hidden text-ellipsis select-text">{toPath}</div>
        </div>
        {stats && (
          <div className="flex gap-4 pt-2 text-[12px] text-[var(--nim-text-muted)]">
            <span>{stats.fileCount.toLocaleString()} files</span>
            <span>{formatSize(stats.totalSize)}</span>
          </div>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <button className="btn nim-btn-secondary" onClick={onCancel}>Cancel</button>
        <button className="btn nim-btn-primary" onClick={onConfirm}>Move Project</button>
      </div>
    </div>
  </div>
);
