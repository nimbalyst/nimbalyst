import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

import { selectionState } from '../GlobalSettings/panels/projectSyncSelection';
import type { MobileProjectSync } from './useMobileProjectSync';

/** "Select all" / "Deselect all" for the Only selected projects checklist. */
export function MobileProjectSelectAll({ sync }: { sync: MobileProjectSync }) {
  const allPaths = sync.projects.map((project) => project.path);
  if (allPaths.length === 0 || sync.mode !== 'selected') return null;
  const state = selectionState(sync.enabledProjects, allPaths);
  return (
    <button
      type="button"
      onClick={() => void sync.applyProjectSync('mobile', allPaths, state !== 'all')}
      className="mobile-project-select-all rounded border border-nim bg-transparent px-2 py-0.5 text-[11px] text-nim-muted hover:bg-nim-hover hover:text-nim"
      data-testid="sync-project-select-all"
    >
      {state === 'all' ? 'Deselect all' : 'Select all'}
    </button>
  );
}

/** "1 of 4 selected": every enabled project, against the listed projects, as the old page counted. */
export function mobileProjectSelectionSummary(sync: MobileProjectSync): string {
  return `${sync.enabledProjects.length} of ${sync.projects.length} selected`;
}

/**
 * The projects the phone can reach. One checkbox per project, plus the
 * alpha-only Docs checkbox with its live status. Under All projects a box
 * is checked unless the project is excluded; under Only selected it is
 * checked when the project is selected. `applyProjectSync` writes the
 * matching list for the mode.
 */
export function MobileProjectChecklist({
  sync,
  currentWorkspacePath,
}: {
  sync: MobileProjectSync;
  currentWorkspacePath?: string | null;
}) {
  const { projects, docSyncEnabledProjects, docSyncStatus, isAlpha, applyProjectSync } = sync;

  if (projects.length === 0) {
    return (
      <p className="mobile-project-checklist-empty m-0 rounded-lg border border-dashed border-nim px-3 py-2 text-[12px] text-nim-faint">
        No projects yet. Open a project to make it available on your phone.
      </p>
    );
  }

  return (
    <div className="mobile-project-checklist">
      <ul
        className="sync-project-select-list m-0 list-none overflow-hidden rounded-lg border border-nim bg-nim-secondary p-0"
        data-testid="sync-project-select-list"
      >
        {projects.map((project) => {
          const mobileEnabled = sync.isOnPhone(project.path);
          const excluded = sync.mode === 'all' && !mobileEnabled;
          const docSyncEnabled = docSyncEnabledProjects.includes(project.path);
          const status = docSyncStatus[project.path];
          const isCurrent = project.path === currentWorkspacePath;
          return (
            <li
              key={project.path}
              className="sync-project-row border-b border-[var(--nim-border)] last:border-b-0"
              data-testid="sync-project-row"
              data-project-path={project.path}
            >
              <div className="flex items-center gap-2 px-2.5 py-1.5">
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={mobileEnabled}
                    onChange={(event) => void applyProjectSync('mobile', [project.path], event.target.checked)}
                    className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--nim-primary)]"
                    aria-label={`Sync ${project.name} to mobile`}
                  />
                  <span className={`truncate text-[13px] ${mobileEnabled ? 'text-nim' : 'text-nim-muted'}`}>{project.name}</span>
                  {(isCurrent || excluded) && (
                    <span className="ml-auto shrink-0 text-[10px] text-nim-faint">
                      {excluded ? 'Not on your phone' : 'Current project'}
                    </span>
                  )}
                </label>
                {isAlpha && docSyncEnabled && status && (
                  status.pending ? (
                    <span className="flex shrink-0 items-center gap-1 text-[10px] text-nim-faint" title="Starting document sync">
                      <MaterialSymbol icon="progress_activity" size={12} className="animate-spin" />
                      Syncing...
                    </span>
                  ) : status.error ? (
                    <span className="flex shrink-0 items-center gap-1 text-[10px] text-nim-error" title={status.error}>
                      <MaterialSymbol icon="error" size={12} />
                      Error
                    </span>
                  ) : status.connected ? (
                    <span
                      className="flex shrink-0 items-center gap-1 text-[10px] text-nim-faint"
                      title={`Document sync connected (${status.fileCount ?? 0} files)`}
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-nim-success" />
                      {status.fileCount ?? 0} docs
                    </span>
                  ) : (
                    <span className="flex shrink-0 items-center gap-1 text-[10px] text-nim-warning" title="Document sync is enabled but not connected">
                      <span className="h-1.5 w-1.5 rounded-full bg-nim-warning" />
                      Not connected
                    </span>
                  )
                )}
                {isAlpha && (
                  <label className="flex shrink-0 cursor-pointer items-center gap-1" title="Sync .md files to mobile">
                    <input
                      type="checkbox"
                      checked={docSyncEnabled}
                      disabled={status?.pending}
                      onChange={(event) => void applyProjectSync('docs', [project.path], event.target.checked)}
                      className="h-3 w-3 cursor-pointer accent-[var(--nim-primary)]"
                      aria-label={`Sync documents in ${project.name}`}
                    />
                    <span className="text-[10px] text-nim-faint">Docs</span>
                  </label>
                )}
              </div>
              {isAlpha && status?.error && (
                <p className="m-0 px-2.5 pb-1.5 text-[10px] text-nim-error">{status.error}</p>
              )}
            </li>
          );
        })}
      </ul>
      {isAlpha && (
        <p className="m-0 mt-1.5 text-[11px] text-nim-faint">Docs also syncs each project&rsquo;s .md files.</p>
      )}
    </div>
  );
}
