/**
 * File Mention Atoms
 *
 * Provides Jotai-based state management for file mentions in AIInput.
 * Components subscribe directly to these atoms instead of receiving props.
 *
 * Uses the ripgrep-based QuickOpen file cache for searching, which covers
 * all workspace files without the document service's scan limit.
 *
 * This approach follows the React State Architecture Guidelines:
 * - No prop drilling through multiple component layers
 * - AIInput subscribes directly to atoms internally
 * - Workspace-scoped: all sessions in a workspace share the same file list
 */

import { atom } from 'jotai';
import { atomFamily } from '../debug/atomFamilyRegistry';
import { getFileIcon } from '@nimbalyst/runtime/ui/icons/fileIcons';
import type { TypeaheadOption } from '../../components/Typeahead/GenericTypeahead';
import { isPathInsideWorkspace } from './workspacePathPrefix';
import { createRequestSequence } from '../listeners/requestSequence';

// ============================================================
// Types
// ============================================================

export interface FileMentionReference {
  documentId: string;
  name: string;
  path: string;
  workspace?: string;
}

interface FileSearchResult {
  path: string;
  isFileNameMatch: boolean;
  matches: unknown[];
  score: number;
  type?: 'file' | 'directory';
}

// ============================================================
// Base Atoms
// ============================================================

/**
 * Loading state for file search
 */
export const documentsLoadingAtom = atomFamily((workspacePath: string) =>
  atom<boolean>(false)
);

/**
 * Search results from the ripgrep-based QuickOpen file search.
 * Stored as TypeaheadOption[] ready for display.
 */
export const fileMentionOptionsAtom = atomFamily((workspacePath: string) =>
  atom<TypeaheadOption[]>([])
);

/** Drop cached search state for a workspace path. */
export function pruneFileMentionWorkspaceState(workspacePath: string): void {
  documentsLoadingAtom.remove(workspacePath);
  fileMentionOptionsAtom.remove(workspacePath);
}

// ============================================================
// Helpers
// ============================================================

/**
 * Get the filename from a path
 */
function getFileName(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}


/**
 * Get relative path by stripping the workspace prefix.
 */
function getRelativePath(absolutePath: string, workspacePath: string): string {
  if (absolutePath.startsWith(workspacePath)) {
    return absolutePath.slice(workspacePath.length + 1);
  }
  return absolutePath;
}

/**
 * Truncate a path for display, keeping the most relevant parts visible.
 */
function truncatePath(path: string, maxLength: number = 40): string {
  if (!path || path.length <= maxLength) return path;

  const parts = path.split('/');
  if (parts.length <= 2) return path;

  // Always keep the last 2-3 parts (closest to the file)
  const keepParts = parts.slice(-3);
  const truncated = '...' + keepParts.join('/');

  if (truncated.length <= maxLength) return truncated;

  // If still too long, keep fewer parts
  const fewerParts = parts.slice(-2);
  return '...' + fewerParts.join('/');
}

/**
 * Get the directory path (without filename) from a full path
 */
function getDirectoryPath(fullPath: string): string {
  const parts = fullPath.split('/');
  if (parts.length <= 1) return '';
  return parts.slice(0, -1).join('/');
}

/**
 * Build a TypeaheadOption for a file from its absolute path.
 */
function fileToOption(absolutePath: string, workspacePath: string): TypeaheadOption {
  const relativePath = getRelativePath(absolutePath, workspacePath);
  const fileName = getFileName(relativePath);
  const dirPath = getDirectoryPath(relativePath);
  const truncatedPath = truncatePath(dirPath);

  return {
    id: relativePath,
    label: fileName,
    description: truncatedPath || undefined,
    icon: getFileIcon(fileName, 18),
    data: {
      id: relativePath,
      name: fileName,
      path: relativePath,
    }
  };
}

/**
 * Convert search results to TypeaheadOption format.
 */
function resultsToOptions(results: FileSearchResult[], workspacePath: string): TypeaheadOption[] {
  return results.map(result => {
    const relativePath = getRelativePath(result.path, workspacePath);
    const isDirectory = result.type === 'directory';

    if (isDirectory) {
      const dirName = getFileName(relativePath);
      const parentPath = getDirectoryPath(relativePath);
      const truncatedPath = truncatePath(parentPath);
      return {
        id: relativePath,
        label: dirName + '/',
        description: truncatedPath || undefined,
        icon: 'folder',
        data: {
          id: relativePath,
          name: dirName,
          path: relativePath,
          type: 'directory',
        }
      };
    }

    return fileToOption(result.path, workspacePath);
  });
}

// ============================================================
// Action Atoms
// ============================================================

/**
 * One token per workspace: the @-mention list, Quick Open and the card picker
 * all write the same options atom, so only the newest search may.
 */
const fileMentionSearches = createRequestSequence();

/**
 * Search for files matching a query using the ripgrep-based QuickOpen cache.
 * Results are stored directly in fileMentionOptionsAtom.
 */
export const searchFileMentionAtom = atom(
  null,
  async (get, set, { workspacePath, query, signal }: { workspacePath: string; query: string; signal?: AbortSignal }) => {
    const api = (window as any).electronAPI || (window as any).electron;
    if (!api?.searchWorkspaceFileNames || signal?.aborted) return;

    const token = fileMentionSearches.next(workspacePath);
    const isLatest = () => fileMentionSearches.isLatest(workspacePath, token);
    // An older picker closing must not cancel a newer picker's request.
    const cancel = () => {
      if (!isLatest()) return;
      fileMentionSearches.bump(workspacePath);
      set(documentsLoadingAtom(workspacePath), false);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    set(documentsLoadingAtom(workspacePath), true);

    try {
      // On empty query, show recently viewed files instead of the alphabetical
      // top-level listing. Once the user types, fall back to ripgrep search.
      //
      // Two bugs were here pre-#301/#304:
      //   1. `getRecentWorkspaceFiles()` was called with no argument, so the
      //      main process fell back to window-state which (with the multi-
      //      project rail in #188) could point at a different workspace than
      //      the @-mention context's. Recents came back from the wrong
      //      workspace.
      //   2. The path-prefix filter used `workspacePath + '/'`, which is
      //      wrong on Windows where paths separate on `\`. Even when the
      //      recents WERE from this workspace, the filter dropped them all
      //      on Windows, fell through to the ripgrep search, and the empty-
      //      query path returned alphabetical results.
      //
      // Fix: pass workspacePath explicitly so the IPC scopes correctly, and
      // use a platform-aware prefix check that accepts the workspace path
      // followed by either `/` or `\`.
      if (!query && api.getRecentWorkspaceFiles) {
        try {
          const recent: string[] = await api.getRecentWorkspaceFiles(workspacePath);
          if (Array.isArray(recent) && recent.length > 0) {
            const inWorkspace = recent.filter(p => isPathInsideWorkspace(p, workspacePath));
            if (inWorkspace.length > 0) {
              if (!isLatest()) return;
              set(
                fileMentionOptionsAtom(workspacePath),
                inWorkspace.map(p => fileToOption(p, workspacePath))
              );
              return;
            }
          }
        } catch (err) {
          console.error('[fileMention] Failed to load recent files:', err);
          // Fall through to the ripgrep search below
        }
      }

      // Main owns cache freshness, including scans invalidated by file watcher events.
      if (!isLatest()) return;
      const results: FileSearchResult[] = await api.searchWorkspaceFileNames(workspacePath, query);

      if (Array.isArray(results) && isLatest()) {
        set(fileMentionOptionsAtom(workspacePath), resultsToOptions(results, workspacePath));
      }
    } catch (err) {
      console.error('[fileMention] Search failed:', err);
    } finally {
      signal?.removeEventListener('abort', cancel);
      // An older search finishing must not clear the loading state of a newer one.
      if (isLatest()) set(documentsLoadingAtom(workspacePath), false);
    }
  }
);

/**
 * Handle file mention selection.
 * Returns the reference for the selected file.
 */
export const selectFileMentionAtom = atom(
  null,
  (get, set, option: TypeaheadOption): FileMentionReference | null => {
    const data = option.data as { id: string; name: string; path: string; workspace?: string } | null;
    if (!data) return null;

    return {
      documentId: data.id,
      name: data.name,
      path: data.path,
      workspace: data.workspace
    };
  }
);

/**
 * Clear file mention search state for a workspace.
 */
export const clearFileMentionSearchAtom = atom(
  null,
  (get, set, workspacePath: string) => {
    fileMentionSearches.bump(workspacePath);
    set(documentsLoadingAtom(workspacePath), false);
    set(fileMentionOptionsAtom(workspacePath), []);
  }
);
