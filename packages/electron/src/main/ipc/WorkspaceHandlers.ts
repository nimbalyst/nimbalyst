import { BrowserWindow, shell } from 'electron';
import { appendResourceToWorkstreamEntry } from '../../shared/workstreamResourceAppend';
import { copyImageToClipboard, copyTextToClipboard, readTextFromClipboard } from '../utils/systemClipboard';
import { systemShell } from '../utils/systemShell';
import { readWindowsClipboardImage } from '../utils/windowsClipboard';
import { readFileSync, readdirSync, statSync, existsSync, promises as fsPromises } from 'fs';
import { join, basename, dirname, extname } from 'path';
import * as path from 'path';
import { exec, spawn } from 'child_process';
import { promisify } from 'util';
import { AnalyticsService } from '../services/analytics/AnalyticsService';
import { openWorkspaceFile, openFile } from '../file/FileOpener';
import { getTextOpenRefusal } from '../file/textFileGuard';
import { fuzzyMatchPath } from '@nimbalyst/runtime/utils/fuzzyMatch';
import { parseFileMask, matchesFileMask } from '@nimbalyst/extension-sdk/file-mask';
import { getSyncId, removeFileFromIndex } from '../services/DocSyncService';

const { writeFile, mkdir, rename, unlink, rmdir, copyFile, readFile, rm, stat, cp } = fsPromises;

const execAsync = promisify(exec);
import { windowStates, getWindowId, createWindow, markRecentlyDeleted, clearRecentlyDeleted } from '../window/WindowManager';
// Aliased: this module has a local `windows` (BrowserWindow[]) further down.
import {
    syncRepresentedFilename,
    windows as windowsById,
    getWindowProjectPaths,
    resolveActiveWorkspacePath,
    resolveProjectForFile,
} from '../window/windowState';
import { WORKSPACE_ACTIVATE_CHANNEL } from '../window/workspaceWindowMatch';
import { startFileWatcher, stopFileWatcher } from '../file/FileWatcher';
import { getFolderContents, getFolderListing, listFolderFilesRecursive } from '../utils/FileTree';
import { decodeTextFileBuffer } from '../utils/textEncoding';
import { isStreamedVideo } from '../utils/fileFilters';
import { addNimAssetFile } from '../protocols/nimAssetProtocol';
import {
    getWorkspaceRecentFiles,
    addWorkspaceRecentFile,
    store,
    getWorkspaceState,
    getWorkspaceRoots,
    setWorkspaceState,
    updateWorkspaceState,
    getAppSetting
} from '../utils/store';
import { loadFileIntoWindow } from '../file/FileOperations';
import { isBlockedByExistingPath } from '../file/destinationConflict';
import { safeHandle, safeOn } from '../utils/ipcRegistry';
import {
    getLocalKeyPrefixConfig,
    reassignLocalKeyPrefix,
} from '../services/tracker/localKeyAllocator';
import { workspaceLocalKeyStore } from '../services/tracker/workspaceLocalKeyStore';
import { database } from '../database/PGLiteDatabaseWorker';
import { findWorkspaceFiles, listContentSearchRoots, searchFileContent } from '../file/QuickOpenFileScanner';
import { quickOpenFileNameCache } from '../file/QuickOpenFileNameCache';
import { notifyContentModeChanged } from '../menu/menuShortcuts';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { findEndedMcpAppSessions, pruneEndedMcpAppTabs } from '../utils/workstreamStatePrune';
import { containsLinkPath, resolveFileLinkCandidates, resolveMarkdownLinkTarget } from '../file/markdownLinkTarget';
import { hasCustomEditor } from '../extensions/RegisteredFileTypes';
import { createWorktreeStore } from '../services/WorktreeStore';

/**
 * Deep merge utility for workspace state updates.
 * Recursively merges objects, replacing primitives and arrays.
 *
 * @param target - The target object to merge into
 * @param source - The source object to merge from
 */
function deepMerge(target: any, source: any): void {
    // console.log('[WorkspaceHandlers] deepMerge called with source:', JSON.stringify(source).substring(0, 300));
    for (const key in source) {
        if (source.hasOwnProperty(key)) {
            const sourceValue = source[key];
            const targetValue = target[key];

            // If both are plain objects, merge recursively
            if (
                sourceValue &&
                typeof sourceValue === 'object' &&
                !Array.isArray(sourceValue) &&
                targetValue &&
                typeof targetValue === 'object' &&
                !Array.isArray(targetValue)
            ) {
                deepMerge(targetValue, sourceValue);
            } else {
                // Otherwise, replace the value (primitives, arrays, null, etc.)
                target[key] = sourceValue;
            }
        }
    }
}

// Helper function to get file type from extension
function getFileType(filePath: string): string {
    const lowerPath = filePath.toLowerCase();
    // Check for compound extensions first
    if (lowerPath.endsWith('.mockup.html')) {
        return 'mockup';
    }
    const ext = extname(filePath).toLowerCase();
    const typeMap: Record<string, string> = {
        '.md': 'markdown',
        '.markdown': 'markdown',
        '.txt': 'text',
    };
    return typeMap[ext] || 'other';
}

interface QuickOpenFileNameSearchOptions {
    fileMask?: string | null;
}

function shouldIncludeQuickOpenCacheItem(
    item: { path: string; type: 'file' | 'directory' },
    maskPatterns: RegExp[]
): boolean {
    if (maskPatterns.length === 0) return true;
    if (item.type === 'directory') return false;
    return matchesFileMask(item.path, maskPatterns);
}

export function registerWorkspaceHandlers() {
    const analytics = AnalyticsService.getInstance();
    // Get folder contents
    safeHandle('get-folder-contents', async (event, dirPath: string) => {
        return await getFolderContents(dirPath);
    });

    // Refresh folder contents (for when user expands a folder)
    safeHandle('refresh-folder-contents', async (event, folderPath: string) => {
        return await getFolderContents(folderPath);
    });

    // One level of a folder, or null when it is gone (watcher folder updates).
    safeHandle('get-folder-listing', async (event, folderPath: string) => {
        if (typeof folderPath !== 'string' || !folderPath) throw new Error('get-folder-listing requires a folderPath');
        return await getFolderListing(folderPath);
    });

    // Every file under a folder, uncapped per-directory, for "Share Folder to Team".
    safeHandle('get-folder-files-recursive', async (event, folderPath: string) => {
        return await listFolderFilesRecursive(folderPath);
    });

    // Create new file
    safeHandle('create-file', async (event, filePath: string, content: string = '') => {
        try {
            await writeFile(filePath, content, 'utf-8');

            // Track file creation from menu
            analytics.sendEvent('file_created', {
                creationType: 'new_file_menu',
                fileType: getFileType(filePath)
            });

            return { success: true, filePath };
        } catch (error: any) {
            console.error('Error creating file:', error);
            return { success: false, error: error.message };
        }
    });

    // Create new folder
    safeHandle('create-folder', async (event, folderPath: string) => {
        try {
            await mkdir(folderPath, { recursive: true });
            return { success: true, folderPath };
        } catch (error: any) {
            console.error('Error creating folder:', error);
            return { success: false, error: error.message };
        }
    });

    // Read file content (without changing watcher or state)
    // Options:
    //   - encoding: 'utf-8' (default), 'latin1', 'ascii', etc., or 'binary' for base64, or 'auto' to auto-detect
    //   - binary: true to force binary/base64 reading (auto-detected by extension if not specified)
    safeHandle('read-file-content', async (event, filePath: string, options?: { encoding?: BufferEncoding | 'binary' | 'auto'; binary?: boolean; skipVideoContent?: boolean }) => {
        // Skip virtual files - they don't exist on disk
        if (filePath.startsWith('virtual://')) {
            return null;
        }

        if (!existsSync(filePath)) {
            // console.log('[READ_FILE] File does not exist:', filePath);
            return null;
        }

        try {
            const forceBinary = options?.binary || options?.encoding === 'binary';

            addNimAssetFile(filePath);

            // Opening or reconciling a video tab only needs a live file. The player requests byte ranges separately.
            if (options?.skipVideoContent && !forceBinary && isStreamedVideo(filePath)) {
                return { success: true, content: '', isBinary: true };
            }

            // Auto-detect binary files by extension if not explicitly specified
            let isBinary = forceBinary;
            if (!forceBinary) {
                const ext = extname(filePath).toLowerCase();
                const binaryExtensions = ['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.zip', '.tar', '.gz', '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.mov', '.m4v', '.webm', '.ogv', '.mkv', '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.webp', '.avif', '.heic'];
                isBinary = binaryExtensions.includes(ext);
            }

            if (isBinary) {
                // Read binary files as base64
                const buffer = readFileSync(filePath);
                const content = buffer.toString('base64');
                return { success: true, content, isBinary: true };
            } else {
                // Never read a binary or oversized file whole into a string,
                // whichever path asked for it as text.
                const textRefusal = await getTextOpenRefusal(filePath);
                if (textRefusal) {
                    return { success: false, error: textRefusal };
                }

                // Read text files - auto-detect encoding or use specified encoding
                if (options?.encoding === 'auto' || !options?.encoding) {
                    // Prefer UTF-8 whenever the bytes are valid UTF-8 (matching the
                    // save path, which always writes UTF-8). Only genuinely non-UTF-8
                    // files fall back to chardet detection. This avoids chardet
                    // misclassifying mostly-ASCII UTF-8 markdown (em dashes, curly
                    // quotes) as windows-1252 -> latin1 -> `â` mojibake + reload loop
                    // (GitHub #794, NIM-1575).
                    const buffer = readFileSync(filePath);
                    const { content, encoding } = decodeTextFileBuffer(buffer);
                    return { success: true, content, isBinary: false, detectedEncoding: encoding };
                }

                const encoding: BufferEncoding =
                    options.encoding !== 'binary' ? (options.encoding as BufferEncoding) : 'utf-8';
                const content = readFileSync(filePath, encoding);
                return { success: true, content, isBinary: false, detectedEncoding: encoding };
            }
        } catch (error: any) {
            console.error('[READ_FILE] Failed to read file:', filePath, error);
            return { success: false, error: error.message };
        }
    });

    // Agent-mode opens add a tab without FileOpener; they ask this first so a
    // binary or oversized file gets the same refusal instead of a text tab.
    safeHandle('check-file-opens-in-editor', async (_event, filePath: string) => {
        if (!filePath) {
            throw new Error('check-file-opens-in-editor requires a filePath');
        }
        const error = await getTextOpenRefusal(filePath);
        return error ? { success: false, error } : { success: true };
    });

    // Switch workspace file - uses unified FileOpener API
    safeHandle('switch-workspace-file', async (event, filePath: string) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window) {
            console.error('[SWITCH_FILE] No window found for event sender');
            return null;
        }

        // Skip virtual files - they don't exist on disk
        if (filePath.startsWith('virtual://')) {
            return null;
        }

        try {
            const windowId = getWindowId(window);
            const state = windowId !== null ? windowStates.get(windowId) : null;

            // Use unified FileOpener API with skipFileWatcher=true
            // File watchers are managed separately by start-watching-file/stop-watching-file
            // when tabs are opened/closed, not when switching between them
            // The file's own rail project, which need not be the window's
            // first one; openFile records the recent file under it.
            const fileWorkspacePath = resolveProjectForFile(state ?? undefined, filePath)
                ?? resolveActiveWorkspacePath(state ?? undefined);
            const result = await openFile({
                filePath,
                workspacePath: fileWorkspacePath || undefined,
                source: 'tab_switch',
                targetWindow: window,
                skipFileWatcher: true,  // Tabs manage their own watchers
                skipAnalytics: true      // Don't track tab switches as file opens
            });

            return {
                filePath: result.filePath,
                content: result.content
            };
        } catch (error) {
            console.error('[SWITCH_FILE] Error switching workspace file:', error);
            const errorMessage = error instanceof Error ? error.message : 'Failed to open file';
            return { error: errorMessage };
        }
    });

    // Build file name cache for quick open, one entry per workspace root so a
    // detached folder's files leave the index with it.
    safeHandle('build-quick-open-cache', async (event, workspacePath: string) => {
        try {
            const roots = getWorkspaceRoots(workspacePath);
            let fileCount = 0;
            for (const rootPath of roots) {
                const cache = await quickOpenFileNameCache.get(rootPath, true);
                fileCount += cache.length;
            }
            return { success: true, fileCount };
        } catch (error) {
            console.error('Error building quick open cache:', error);
            return { success: false, error: String(error) };
        }
    });

    // Search workspace file names only (fast, uses cache)
    // Supports fuzzy matching with CamelCase abbreviations (e.g., "ClaCoPro" matches "ClaudeCodeProvider")
    safeHandle('search-workspace-file-names', async (
        event,
        workspacePath: string,
        query: string,
        options?: QuickOpenFileNameSearchOptions
    ) => {
        try {
            const trimmedQuery = query.trim();
            const maskPatterns = parseFileMask(options?.fileMask);

            // Union the per-root caches: quick open spans every root the
            // workspace shows, in root order. A clone nested in a root is
            // scanned from that root (#1449) and again when it is also attached
            // as a root of its own, so keep each path once.
            const roots = getWorkspaceRoots(workspacePath);
            const seenPaths = new Set<string>();
            const cache = (await Promise.all(roots.map(rootPath => quickOpenFileNameCache.get(rootPath))))
                .flat()
                .filter(item => {
                    if (seenPaths.has(item.path)) return false;
                    seenPaths.add(item.path);
                    return true;
                });
            if (cache.length === 0) {
                return [];
            }

            // Empty query: return top-level items sorted by path depth then alphabetically
            if (!trimmedQuery) {
                const sorted = [...cache]
                    .sort((a, b) => {
                        const depthA = a.path.split('/').length;
                        const depthB = b.path.split('/').length;
                        if (depthA !== depthB) return depthA - depthB;
                        return a.path.localeCompare(b.path);
                    })
                    .slice(0, 50);
                return sorted.map(item => ({
                    path: path.normalize(item.path),
                    isFileNameMatch: true,
                    matches: [],
                    score: 0,
                    type: item.type,
                }));
            }

            // Use fuzzy matching for better search experience
            // Supports: substring, CamelCase abbreviation (ClaCoPro), delimiter-separated (tra-bug)
            const scoredResults = cache
                .filter(item => shouldIncludeQuickOpenCacheItem(item, maskPatterns))
                .map(item => {
                    const match = fuzzyMatchPath(trimmedQuery, item.path);
                    return {
                        item,
                        match,
                    };
                })
                .filter(r => r.match.matches)
                .sort((a, b) => b.match.score - a.match.score)
                .slice(0, 50);

            const results = scoredResults.map(r => ({
                // Normalize path separators to platform-native format
                path: path.normalize(r.item.path),
                isFileNameMatch: true,
                matches: [],
                score: r.match.score,
                type: r.item.type,
            }));

            return results;
        } catch (error) {
            console.error('Error searching file names:', error);
            return [];
        }
    });

    // Search workspace file content using ripgrep (slower)
    safeHandle('search-workspace-file-content', async (event, workspacePath: string, query: string) => {
        try {
            const trimmedQuery = query.trim();
            if (!trimmedQuery) return [];

            return await searchFileContent(await listContentSearchRoots(getWorkspaceRoots(workspacePath)), trimmedQuery);
        } catch (error) {
            console.error('Error searching file content:', error);
            return [];
        }
    });

    // Legacy handler that combines both (for backward compatibility)
    safeHandle('search-workspace-files', async (event, workspacePath: string, query: string) => {
        try {
            const trimmedQuery = query.trim();
            if (!trimmedQuery) return [];

            const allResults: any[] = [];

            // First, search file names using ripgrep --files
            try {
                const perRoot = await Promise.all(
                    getWorkspaceRoots(workspacePath).map(rootPath => findWorkspaceFiles(rootPath)),
                );
                const allFiles = Array.from(new Set(perRoot.flat()));
                const queryLower = trimmedQuery.toLowerCase();
                const matchingFiles = allFiles
                    .filter(file => basename(file).toLowerCase().includes(queryLower))
                    .slice(0, 50);

                for (const file of matchingFiles) {
                    allResults.push({
                        path: file,
                        isFileNameMatch: true,
                        matches: []
                    });
                }
            } catch (e) {
                // Ignore file name search errors
            }

            // Then search content using ripgrep
            try {
                const contentMatches = await searchFileContent(
                    await listContentSearchRoots(getWorkspaceRoots(workspacePath)),
                    trimmedQuery,
                    { typeArgs: ['--type', 'md'] },
                );
                for (const data of contentMatches) {
                    const existing = allResults.find(r => r.path === data.path);
                    if (existing) {
                        existing.matches = data.matches;
                        existing.isContentMatch = true;
                    } else {
                        allResults.push(data);
                    }
                }
            } catch (error: any) {
                console.error('Error executing ripgrep:', error);
                console.error('[SEARCH] Error details:', error.message, error.code);
            }

            // Sort by relevance: files matching both name and content first
            allResults.sort((a, b) => {
                const aScore = (a.isFileNameMatch ? 2 : 0) + (a.isContentMatch ? 1 : 0);
                const bScore = (b.isFileNameMatch ? 2 : 0) + (b.isContentMatch ? 1 : 0);
                return bScore - aScore;
            });

            return allResults.slice(0, 50);

        } catch (error) {
            console.error('Error searching workspace files:', error);
            return [];
        }
    });

    // Get recent workspace files.
    //
    // Pre-#188 (single-workspace-per-window) this resolved the workspace from
    // BrowserWindow state. After the multi-project rail landed, a single
    // window can have multiple workspaces pinned and the caller knows which
    // one it cares about; falling back to window state caused Cmd+O Quick Open
    // and the @-mention picker to pull "recent files" from whichever workspace
    // the window happened to be tracking last, which leaks files from other
    // pinned workspaces into the picker. See #301 (Quick Open) and #304
    // (@-mention shows alphabetical instead of recents because the cross-
    // workspace recent list failed its path-prefix filter and fell through to
    // the alphabetical search path).
    //
    // The renderer now passes workspacePath explicitly. The window-state
    // fallback stays for backwards compatibility with any older renderer
    // bundle that may still hit this channel without the parameter.
    safeHandle('get-recent-workspace-files', async (event, workspacePath?: string) => {
        let scope = workspacePath;

        if (!scope) {
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window) return [];

            const windowId = getWindowId(window);
            if (windowId === null) return [];

            const activeWorkspacePath = resolveActiveWorkspacePath(windowStates.get(windowId));
            if (!activeWorkspacePath) return [];
            scope = activeWorkspacePath;
        }

        // Get recent files for this workspace from store
        const workspaceRecentFiles = getWorkspaceRecentFiles(scope);

        // Ensure it's an array before filtering
        if (!Array.isArray(workspaceRecentFiles)) {
            console.error('[WorkspaceHandlers] workspaceRecentFiles is not an array:', workspaceRecentFiles);
            return [];
        }

        // Filter to only existing files. No extra cut here: the store already
        // caps the list, and the @-mention picker should show all of it (#303).
        return workspaceRecentFiles.filter(filePath => existsSync(filePath));
    });

    // Add to workspace recent files
    safeOn('add-to-workspace-recent-files', async (event, filePath: string) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window) return;

        const windowId = getWindowId(window);
        if (windowId === null) return;

        const state = windowStates.get(windowId);
        const workspacePath = resolveProjectForFile(state, filePath) ?? resolveActiveWorkspacePath(state);
        if (!workspacePath) return;

        addWorkspaceRecentFile(workspacePath, filePath);
    });

    // Get entire workspace state - no routing, no BS
    safeHandle('workspace:get-state', async (event, workspacePath: string, options?: { pruneMcpAppTabs?: boolean; workstreamId?: string }) => {
        let state = getWorkspaceState(workspacePath);
        if (options?.pruneMcpAppTabs && state.workstreamStates) {
            const { workstreamId } = options;
            const candidates = workstreamId === undefined
                ? Object.values(state.workstreamStates) : [state.workstreamStates[workstreamId]];
            try {
                const ended = await findEndedMcpAppSessions(candidates, ids => AISessionsRepository.getMany(ids));
                if (ended.size) {
                    // The lookup can overlap layout writes. Apply the removals to the latest state.
                    state = getWorkspaceState(workspacePath);
                    if (state.workstreamStates && pruneEndedMcpAppTabs(state.workstreamStates, ended, workstreamId)) {
                        state = setWorkspaceState(workspacePath, state);
                    }
                }
            } catch (error) {
                console.warn('[WorkspaceHandlers] Could not validate saved MCP App tabs:', error);
            }
        }
        for (const config of Object.values(state.aiProviderOverrides?.providers ?? {})) delete config.apiKey;
        return state;
    });

    /**
     * Write one workstream's UI state without round-tripping the whole bag.
     *
     * The renderer used to read the ENTIRE workspace state over IPC, spread
     * every existing workstreamStates entry into a new object, and send all of
     * them back on each debounced persist. With thousands of accumulated
     * entries that made dragging a splitter cost a multi-megabyte read plus a
     * multi-megabyte write. Merging by id in main keeps the payload to one
     * entry; deletions are still possible by passing a null state.
     */
    safeHandle('workspace:set-workstream-state', async (
        _event,
        payload: { workspacePath: string; workstreamId: string; state: unknown },
    ) => {
        if (!payload || typeof payload.workspacePath !== 'string' || payload.workspacePath.trim().length === 0) {
            throw new Error('workspace:set-workstream-state requires workspacePath');
        }
        if (typeof payload.workstreamId !== 'string' || payload.workstreamId.trim().length === 0) {
            throw new Error('workspace:set-workstream-state requires workstreamId');
        }
        updateWorkspaceState(payload.workspacePath, (state) => {
            const next = { ...(state.workstreamStates ?? {}) };
            if (payload.state === null || payload.state === undefined) {
                delete next[payload.workstreamId];
            } else {
                next[payload.workstreamId] = payload.state;
            }
            state.workstreamStates = next;
        });
        return { success: true };
    });

    /**
     * Append one tab to a workstream's saved state in a single step (#1728).
     * Agent browser tabs for a project not loaded in the calling window land
     * here; doing the read-modify-write in main keeps concurrent appends and
     * a racing save of the entry from dropping each other. Windows that have
     * the project loaded are told, so their next save of the entry keeps it.
     */
    safeHandle('workspace:append-workstream-resource', async (
        _event,
        payload: { workspacePath: string; workstreamId: string; resourceId: string; matchBaseUri?: string },
    ) => {
        if (!payload || typeof payload.workspacePath !== 'string' || payload.workspacePath.trim().length === 0) {
            throw new Error('workspace:append-workstream-resource requires workspacePath');
        }
        if (typeof payload.workstreamId !== 'string' || payload.workstreamId.trim().length === 0) {
            throw new Error('workspace:append-workstream-resource requires workstreamId');
        }
        if (typeof payload.resourceId !== 'string' || payload.resourceId.length === 0) {
            throw new Error('workspace:append-workstream-resource requires resourceId');
        }
        let appended = false;
        updateWorkspaceState(payload.workspacePath, (state) => {
            const current = (state.workstreamStates ?? {}) as Record<string, Record<string, unknown> | undefined>;
            const result = appendResourceToWorkstreamEntry(
                current[payload.workstreamId],
                payload.workstreamId,
                payload.resourceId,
                payload.matchBaseUri,
            );
            appended = result.appended;
            state.workstreamStates = { ...current, [payload.workstreamId]: result.entry } as typeof state.workstreamStates;
        });
        if (appended) {
            for (const win of BrowserWindow.getAllWindows()) {
                if (win.isDestroyed()) continue;
                win.webContents.send('workspace:workstream-resource-appended', {
                    workspacePath: payload.workspacePath,
                    workstreamId: payload.workstreamId,
                    resourceId: payload.resourceId,
                    matchBaseUri: payload.matchBaseUri,
                });
            }
        }
        return { success: true, appended };
    });

    safeHandle('tracker-local-key:get-prefix-config', async (_event, workspacePath: string) => {
        if (typeof workspacePath !== 'string' || workspacePath.trim().length === 0) {
            throw new Error('tracker-local-key:get-prefix-config requires workspacePath');
        }
        const teamPrefix = getWorkspaceState(workspacePath).issueKeyPrefix;
        return getLocalKeyPrefixConfig(workspaceLocalKeyStore, workspacePath, teamPrefix);
    });

    safeHandle('tracker-local-key:set-prefix', async (_event, payload: {
        workspacePath: string;
        prefix: string;
    }) => {
        if (!payload || typeof payload.workspacePath !== 'string' || payload.workspacePath.trim().length === 0) {
            throw new Error('tracker-local-key:set-prefix requires workspacePath');
        }
        if (typeof payload.prefix !== 'string') {
            throw new Error('tracker-local-key:set-prefix requires prefix');
        }
        const teamPrefix = getWorkspaceState(payload.workspacePath).issueKeyPrefix;
        // Moves any numbers already issued onto the new letters, so a project
        // that auto-pinned a prefix it never chose is not stuck with it.
        return reassignLocalKeyPrefix(
            database,
            workspaceLocalKeyStore,
            payload.workspacePath,
            payload.prefix,
            teamPrefix,
        );
    });

    // Update workspace state - takes partial update, merges atomically with deep merge
    safeHandle('workspace:update-state', async (event, workspacePath: string, updates: any) => {
        if (Object.values(updates?.aiProviderOverrides?.providers ?? {}).some((config: any) => config && 'apiKey' in config)) throw new Error('Use the provider credential API to change keys.');
        if (
            updates
            && (
                Object.prototype.hasOwnProperty.call(updates, 'localKeyPrefix')
                || Object.prototype.hasOwnProperty.call(updates, 'localKeyCounter')
            )
        ) {
            throw new Error('Local tracker numbering state must be changed through the validated tracker-local-key API.');
        }
        const updated = updateWorkspaceState(workspacePath, (state) => {
            // Extension storage writes carry the complete cache. Replace this one
            // field so deletions survive; deepMerge intentionally preserves keys.
            if (updates && Object.prototype.hasOwnProperty.call(updates, 'extensionStorage')) {
                const { extensionStorage, ...remainingUpdates } = updates;
                deepMerge(state, remainingUpdates);
                Object.assign(state, { extensionStorage });
                return;
            }
            deepMerge(state, updates);
        });
        // Cmd+N's accelerator follows the mode's own switch (New File or New Session).
        if (updates && Object.prototype.hasOwnProperty.call(updates, 'activeMode')) notifyContentModeChanged();
        for (const config of Object.values(updated.aiProviderOverrides?.providers ?? {})) delete config.apiKey;
        return updated;
    });

    // File operations for workspace files
    safeHandle('rename-file', async (event, oldPath: string, newName: string) => {

        try {
            const newPath = join(dirname(oldPath), newName);

            if (await isBlockedByExistingPath(oldPath, newPath)) {
                return { success: false, error: 'File already exists' };
            }

            // Stop watching before rename to prevent false delete detection
            for (const [windowId, state] of windowStates) {
                if (state?.filePath === oldPath) {
                    console.log('[RENAME] Stopping file watcher before rename for:', oldPath);
                    stopFileWatcher(windowId);
                }
            }

            await rename(oldPath, newPath);

            // Prevent autosave from recreating the file at the old path.
            // Lifecycle-bound: cleared via editor:released-deleted-path IPC
            // when no editor still holds the path AND a fresh load has been
            // observed. A 5-minute absolute fallback runs in WindowManager.
            markRecentlyDeleted(oldPath);

            // Update windows that have this file open
            for (const [windowId, state] of windowStates) {
                if (state?.filePath === oldPath) {
                    state.filePath = newPath;
                    // Update represented filename for macOS
                    const window = BrowserWindow.getAllWindows().find(w => w.id === windowId);
                    if (window) {
                        if (process.platform === 'darwin') {
                            window.setRepresentedFilename(newPath);
                        }
                        // Start watching the renamed file
                        console.log('[RENAME] Starting file watcher after rename for:', newPath);
                        startFileWatcher(window, newPath);
                    }
                }
            }

            // Notify all windows about the file rename
            BrowserWindow.getAllWindows().forEach(window => {
                window.webContents.send('file-renamed', { oldPath, newPath });
            });

            // Track file rename
            analytics.sendEvent('file_renamed', {
                fileType: getFileType(newPath)
            });

            return { success: true, newPath };
        } catch (error: any) {
            console.error('Error renaming file:', error);
            return { success: false, error: error.message };
        }
    });

    safeHandle('delete-file', async (event, filePath: string) => {

        try {
            const stats = await stat(filePath);
            const isDirectory = stats.isDirectory();

            // Compute syncId before trashing so we can remove from file index
            let deletedSyncId: string | null = null;
            if (!isDirectory && filePath.endsWith('.md')) {
              const window = BrowserWindow.fromWebContents(event.sender);
              const wId = window ? getWindowId(window) : null;
              const ownerPath = wId !== null ? resolveProjectForFile(windowStates.get(wId), filePath) : null;
              if (ownerPath) {
                deletedSyncId = getSyncId(filePath, ownerPath);
              }
            }

            // Move to system trash (Recycle Bin on Windows, Trash on macOS/Linux)
            // so the user can recover accidentally deleted files
            await shell.trashItem(filePath);

            if (!isDirectory) {
                // Prevent autosave from recreating the file. Lifecycle-bound:
                // cleared via editor:released-deleted-path IPC when no editor
                // still holds the path AND a fresh load has been observed.
                // A 5-minute absolute fallback runs in WindowManager.
                markRecentlyDeleted(filePath);

                // Remove from file index if it had a syncId
                if (deletedSyncId) {
                  removeFileFromIndex(deletedSyncId);
                }
            }

            // Track file deletion (only for files, not directories)
            if (!isDirectory) {
                analytics.sendEvent('file_deleted', {
                    fileType: getFileType(filePath),
                    source: 'workspace_tree'
                });
            }

            // Clear file path for windows that have this file open
            for (const [windowId, state] of windowStates) {
                if (state?.filePath === filePath) {
                    state.filePath = null;
                    state.documentEdited = false;
                    // #1375: Clearing window state is not enough — the
                    // represented file is OS-level and would keep pointing at
                    // a file that is now in the trash.
                    syncRepresentedFilename(windowsById.get(windowId), null);
                }
            }

            // Notify all windows about the file deletion
            console.log('[MAIN] Sending file-deleted event for:', filePath);
            const windows = BrowserWindow.getAllWindows();
            console.log('[MAIN] Number of windows to notify:', windows.length);
            windows.forEach((window, index) => {
                console.log(`[MAIN] Sending file-deleted to window ${index}`);
                window.webContents.send('file-deleted', { filePath });
            });

            return { success: true };
        } catch (error: any) {
            console.error('Error deleting file:', error);
            return { success: false, error: error.message };
        }
    });

    // Renderer signals that an editor has fully released a previously-deleted
    // path AND observed a fresh `loadContent()` (so the path is "live" again).
    // We can safely drop the recentlyDeleted entry.
    safeOn('editor:released-deleted-path', (_event, filePath: string) => {
        if (typeof filePath === 'string' && filePath.length > 0) {
            clearRecentlyDeleted(filePath);
        }
    });

    // Move file/folder
    safeHandle('move-file', async (event, sourcePath: string, targetPath: string) => {

        try {
            // Check if source exists
            const sourceStats = await stat(sourcePath);

            // Check if target is a directory
            let destinationPath = targetPath;
            try {
                const targetStats = await stat(targetPath);
                if (targetStats.isDirectory()) {
                    // If target is a directory, move source into it
                    destinationPath = join(targetPath, basename(sourcePath));
                }
            } catch {
                // Target doesn't exist, use it as the new path
            }

            // rename() would silently replace a same-name file at the target.
            if (await isBlockedByExistingPath(sourcePath, destinationPath)) {
                return { success: false, error: `"${basename(destinationPath)}" already exists at the destination` };
            }

            // Update windows that have this file open - BEFORE the move
            // This prevents the file watcher from detecting an unlink event
            if (!sourceStats.isDirectory()) {
                for (const [windowId, state] of windowStates) {
                    if (state?.filePath === sourcePath) {
                        // Stop watching the old file BEFORE moving
                        console.log('[MOVE] Stopping file watcher before move for:', sourcePath);
                        stopFileWatcher(windowId);
                    }
                }
            }

            // Perform the move
            await rename(sourcePath, destinationPath);

            // Prevent autosave from recreating the file at the old path.
            // Lifecycle-bound; see comment above markRecentlyDeleted.
            if (!sourceStats.isDirectory()) {
                markRecentlyDeleted(sourcePath);
            }

            // Update windows that have this file open - AFTER the move
            if (!sourceStats.isDirectory()) {
                for (const [windowId, state] of windowStates) {
                    if (state?.filePath === sourcePath) {
                        // Update the file path
                        state.filePath = destinationPath;

                        // Update represented filename for macOS
                        const window = BrowserWindow.getAllWindows().find(w => w.id === windowId);
                        if (window) {
                            if (process.platform === 'darwin') {
                                window.setRepresentedFilename(destinationPath);
                            }
                            // Start watching the new file
                            console.log('[MOVE] Starting file watcher after move for:', destinationPath);
                            startFileWatcher(window, destinationPath);
                        }
                    }
                }
            }

            // Notify all windows about the file move
            BrowserWindow.getAllWindows().forEach(window => {
                window.webContents.send('file-moved', { sourcePath, destinationPath });
            });

            return { success: true, newPath: destinationPath };
        } catch (error: any) {
            console.error('Error moving file:', error);
            return { success: false, error: error.message };
        }
    });

    // Copy file/folder
    safeHandle('copy-file', async (event, sourcePath: string, targetPath: string) => {

        try {
            // Check if source exists
            const sourceStats = await stat(sourcePath);

            // Check if target is a directory
            let destinationPath = targetPath;
            try {
                const targetStats = await stat(targetPath);
                if (targetStats.isDirectory()) {
                    // If target is a directory, copy source into it
                    let destName = basename(sourcePath);
                    destinationPath = join(targetPath, destName);

                    // Check if file already exists and generate unique name
                    let counter = 1;
                    const nameWithoutExt = basename(sourcePath, extname(sourcePath));
                    const ext = extname(sourcePath);

                    while (existsSync(destinationPath)) {
                        destName = `${nameWithoutExt} copy${counter > 1 ? ' ' + counter : ''}${ext}`;
                        destinationPath = join(targetPath, destName);
                        counter++;
                    }
                }
            } catch {
                // Target doesn't exist, use it as the new path
            }

            // Perform the copy
            await cp(sourcePath, destinationPath, { recursive: true });

            // Notify all windows about the file copy
            BrowserWindow.getAllWindows().forEach(window => {
                window.webContents.send('file-copied', { sourcePath, destinationPath });
            });

            return { success: true, newPath: destinationPath };
        } catch (error: any) {
            console.error('Error copying file:', error);
            return { success: false, error: error.message };
        }
    });

    function openInProject(window: BrowserWindow, absoluteFilePath: string, workspacePath: string) {
        const windowId = getWindowId(window);
        const state = windowId !== null ? windowStates.get(windowId) : undefined;
        const railWorkspacePath = workspacePath && state && getWindowProjectPaths(state).includes(workspacePath)
            ? workspacePath : undefined;
        if (railWorkspacePath && railWorkspacePath !== resolveActiveWorkspacePath(state)) {
            // The open waits for that project's editor, so bring it on screen.
            window.webContents.send(WORKSPACE_ACTIVATE_CHANNEL, { workspacePath: railWorkspacePath });
        }
        window.webContents.send('open-document', railWorkspacePath
            ? { path: absoluteFilePath, workspacePath: railWorkspacePath }
            : { path: absoluteFilePath });
    }

    safeHandle('workspace:open-file', async (event, options: { workspacePath: string; filePath: string }) => {
        try {
            const { workspacePath, filePath } = options;

            // Resolve workspace-relative paths (e.g. from git status) against workspacePath
            const absoluteFilePath = path.isAbsolute(filePath)
                ? filePath
                : workspacePath
                    ? path.join(workspacePath, filePath)
                    : filePath;

            // Send open-document event to the renderer to trigger handleWorkspaceFileSelect
            // which handles tab creation via switchWorkspaceFile (returns file content)
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window) {
                throw new Error('No window found for event sender');
            }
            // Name the rail project so the open lands in that project's
            // editor, not whichever one is on screen. A root outside the rail
            // (an attached folder) has no editor of its own, so it is omitted.
            openInProject(window, absoluteFilePath, workspacePath);

            return { success: true };
        } catch (error: any) {
            console.error('Error opening file in workspace:', error);
            return { success: false, error: error.message };
        }
    });

    safeHandle('markdown:file-link', async (event, href: string, documentPath: string, action: 'open' | 'resolve' | 'open-transcript-audio') => {
        const win = BrowserWindow.fromWebContents(event.sender);
        const id = win && getWindowId(win);
        const state = id != null ? windowStates.get(id) : undefined;
        if (!win || !state || !path.isAbsolute(documentPath)) throw new Error('Cannot identify project for ' + documentPath);
        const projects = getWindowProjectPaths(state);
        const roots = projects.flatMap(project => [project, ...getWorkspaceRoots(project)]);
        let worktreeRoots: string[] | undefined;
        const findRoot = async (file: string): Promise<string | undefined> => {
            const longest = (paths: string[]) =>
                paths.filter(root => containsLinkPath(root, file)).sort((a, b) => b.length - a.length)[0];
            const root = longest(roots);
            if (root) return root;
            if (!worktreeRoots) {
                const trees = createWorktreeStore(database);
                const lists = await Promise.all(projects.map(project => trees.list(project)));
                worktreeRoots = lists.flat().map(tree => tree.path);
            }
            return longest(worktreeRoots);
        };

        const fromTranscript = action === 'open-transcript-audio';
        const sourceRoot = await findRoot(documentPath);
        let target;
        if (fromTranscript) {
            if (!sourceRoot) throw new Error('Cannot identify project for ' + documentPath);
            if (!path.isAbsolute(href)) throw new Error('Expected an absolute file path');
            target = await resolveFileLinkCandidates([href], sourceRoot, href);
        } else {
            target = await resolveMarkdownLinkTarget(href, documentPath, sourceRoot, findRoot);
        }
        if (action === 'open' || fromTranscript) {
            if (target.isAudio && !hasCustomEditor(target.path)) {
                if (target.root !== sourceRoot) {
                    throw new Error('Audio linked from outside this project is not played automatically. Right-click the link to choose an action.');
                }
                const reason = await systemShell.openPath(target.path);
                if (reason) throw new Error(target.path + ': ' + reason);
                if (fromTranscript) return true;
            } else if (fromTranscript) {
                if (!target.isAudio) throw new Error('Not an audio file: ' + target.path);
                return false;
            } else {
                openInProject(win, target.path, target.root);
            }
        }
        return target.path;
    });

    safeHandle('open-in-default-app', async (event, filePath: string) => {
        try {
            // Open file in the OS default application
            const result = await systemShell.openPath(filePath);
            if (result) {
                // openPath returns an error string if it failed, empty string on success
                return { success: false, error: result };
            }
            return { success: true };
        } catch (error: any) {
            console.error('Error opening file in default app:', error);
            return { success: false, error: error.message };
        }
    });


    safeHandle('copy-to-clipboard', async (_event, text: string) => copyTextToClipboard(text));

    safeHandle('copy-image-to-clipboard', async (_event, payload: { filePath?: string; dataUrl?: string }) =>
        copyImageToClipboard(payload));

    safeHandle('read-from-clipboard', async () => readTextFromClipboard());

    safeHandle('read-image-from-windows-clipboard', async () => {
        return readWindowsClipboardImage();
    });

    safeHandle('show-in-finder', async (event, filePath: string) => {

        try {
            systemShell.showItemInFolder(filePath);
            return { success: true };
        } catch (error: any) {
            console.error('Error showing in finder:', error);
            return { success: false, error: error.message };
        }
    });

    // Open file/folder in external editor
    safeHandle('open-in-external-editor', async (event, filePath: string) => {
        if (!filePath) {
            return { success: false, error: 'File path is required' };
        }

        const editorType = getAppSetting('externalEditorType') as string | undefined;
        const customPath = getAppSetting('externalEditorCustomPath') as string | undefined;

        if (!editorType || editorType === 'none') {
            return { success: false, error: 'No external editor configured' };
        }

        // Map editor type to command
        const editorCommands: Record<string, string> = {
            vscode: 'code',
            cursor: 'cursor',
            webstorm: 'webstorm',
            sublime: 'subl',
            vim: 'vim',
            nvim: 'nvim',
        };

        let command: string;
        if (editorType === 'custom') {
            if (!customPath) {
                return { success: false, error: 'Custom editor path not configured' };
            }
            command = customPath;
        } else {
            command = editorCommands[editorType];
            if (!command) {
                return { success: false, error: `Unknown editor type: ${editorType}` };
            }
        }

        try {
            // For terminal-based editors (vim, nvim), we need special handling
            const isTerminalEditor = editorType === 'vim' || editorType === 'nvim';

            if (isTerminalEditor && process.platform === 'darwin') {
                // On macOS, open terminal with the editor
                // Use osascript to open Terminal.app with the command
                const escapedPath = filePath.replace(/'/g, "'\\''");
                const script = `tell application "Terminal"
                    activate
                    do script "${command} '${escapedPath}'"
                end tell`;
                spawn('osascript', ['-e', script], {
                    detached: true,
                    stdio: 'ignore',
                }).unref();
            } else {
                // For GUI editors, spawn directly
                const child = spawn(command, [filePath], {
                    detached: true,
                    stdio: 'ignore',
                });
                child.unref();
            }

            // Track analytics
            const analytics = AnalyticsService.getInstance();
            const fileExt = extname(filePath).toLowerCase();
            const isDirectory = existsSync(filePath) && statSync(filePath).isDirectory();
            analytics.sendEvent('file_opened_in_external_editor', {
                editor_type: editorType,
                file_extension: isDirectory ? 'directory' : fileExt,
                is_directory: isDirectory,
            });

            return { success: true };
        } catch (error: any) {
            console.error('Error opening file in external editor:', error);
            return { success: false, error: error.message || 'Failed to open external editor' };
        }
    });

    // Plan Status Agent Session Integration
    safeHandle('plan-status:launch-agent-session', async (event, options: { workspacePath: string; planDocumentPath: string }) => {
        try {
            const { workspacePath, planDocumentPath } = options;

            // Find the workspace window for this workspace path
            let targetWindow: BrowserWindow | null = null;
            for (const [windowId, state] of windowStates) {
                if (state?.workspacePath === workspacePath && state.mode === 'workspace') {
                    const window = BrowserWindow.getAllWindows().find(w => getWindowId(w) === windowId);
                    if (window && !window.isDestroyed()) {
                        targetWindow = window;
                        break;
                    }
                }
            }

            // If no workspace window found, use the current window
            if (!targetWindow) {
                targetWindow = BrowserWindow.fromWebContents(event.sender);
            }

            if (!targetWindow) {
                console.error('[PlanStatus] No window found to launch agent session');
                return { success: false, error: 'No window found' };
            }

            // Switch to agent mode in the project window
            targetWindow.focus();
            targetWindow.webContents.send('set-content-mode', 'agent');

            // Insert the plan file reference into the agent input
            if (planDocumentPath) {
                targetWindow.webContents.send('agent:insert-plan-reference', planDocumentPath);
            }

            return { success: true, sessionId: null };
        } catch (error: any) {
            console.error('[PlanStatus] Error launching agent session:', error);
            return { success: false, error: error.message };
        }
    });

    safeHandle('plan-status:open-agent-session', async (event, options: { sessionId: string; workspacePath: string; planDocumentPath?: string }) => {
        try {
            const { sessionId, workspacePath, planDocumentPath } = options;

            // Find the workspace window for this workspace path
            let targetWindow: BrowserWindow | null = null;
            for (const [windowId, state] of windowStates) {
                if (state?.workspacePath === workspacePath && state.mode === 'workspace') {
                    const window = BrowserWindow.getAllWindows().find(w => getWindowId(w) === windowId);
                    if (window && !window.isDestroyed()) {
                        targetWindow = window;
                        break;
                    }
                }
            }

            // If no workspace window found, use the current window
            if (!targetWindow) {
                targetWindow = BrowserWindow.fromWebContents(event.sender);
            }

            if (!targetWindow) {
                console.error('[PlanStatus] No window found to open agent session');
                return { success: false, error: 'No window found' };
            }

            // Switch to agent mode in the project window
            targetWindow.focus();
            targetWindow.webContents.send('set-content-mode', 'agent');
            // TODO: Load the specific session ID once agent panel supports it
            // targetWindow.webContents.send('agent:load-session', sessionId);

            return { success: true };
        } catch (error: any) {
            console.error('[PlanStatus] Error opening agent session:', error);
            return { success: false, error: error.message };
        }
    });

    safeHandle('plan-status:notify-session-created', async (event, options: { sessionId: string; planDocumentPath: string }) => {
        try {
            const { sessionId, planDocumentPath } = options;

            // Notify all workspace windows about the new session
            BrowserWindow.getAllWindows().forEach(window => {
                if (!window.isDestroyed()) {
                    window.webContents.send('plan-status:agent-session-created', sessionId, planDocumentPath);
                }
            });

            return { success: true };
        } catch (error: any) {
            console.error('[PlanStatus] Error notifying session created:', error);
            return { success: false, error: error.message };
        }
    });

    // Agentic coding state has been moved to unified workspace state
    // Use workspace:get-state and workspace:update-state instead
}
