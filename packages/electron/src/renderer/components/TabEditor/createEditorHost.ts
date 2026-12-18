/**
 * EditorHost Factory
 *
 * Creates an EditorHost instance for custom editors.
 * This bridges the EditorHost interface (from runtime) to TabEditor's machinery.
 */

import type {
  EditorHost,
  EditorContext,
  EditorContextItem,
  DiffConfig,
  DiffResult,
  ExtensionStorage,
  EditorMenuItem,
  EditorHostFileSystem,
} from '@nimbalyst/runtime';
import { createEditorAPIOwnerToken, registerEditorAPI, unregisterEditorAPI } from '@nimbalyst/runtime';
import { normalizeExternalHttpsUrl } from './externalUrl';
import { createHostDictationSlot } from '../../dictation/dictationTargets';
import { nimAssetUrl } from '../../utils/assetUrl';

export interface EditorHostOptions {
  /** Instance-local API notifications; never look up another tab's buffer. */
  onEditorAPIChange?: (api: unknown | null) => void;
  /** Absolute path to the file being edited */
  filePath: string;

  /** File name (for display) */
  fileName: string;

  /** Get current theme value */
  getTheme: () => string;

  /** Subscribe to theme changes */
  subscribeToThemeChanges: (callback: (theme: string) => void) => () => void;

  /** Whether this editor's tab is active */
  isActive: boolean;

  /** Current on-screen visibility (see EditorHost.visible). */
  getVisible?: () => boolean;

  /** Subscribe to visibility changes. Returns an unsubscribe fn. */
  subscribeToVisibilityChanges?: (callback: (visible: boolean) => void) => () => void;

  /** Workspace identifier (if in a workspace) */
  workspaceId?: string;

  /** Read file content from disk as string */
  readFile: (path: string) => Promise<string>;

  /** Read file content from disk as binary */
  readBinaryFile: (path: string) => Promise<ArrayBuffer>;

  /** Subscribe to file changes. Returns the new content when file changes on disk. */
  subscribeToFileChanges: (
    callback: (newContent: string) => void
  ) => () => void;

  /** Report dirty state change to host */
  onDirtyChange: (isDirty: boolean) => void;

  /** Save content to disk */
  saveContent: (content: string | ArrayBuffer) => Promise<void>;

  /** Subscribe to save requests from host */
  subscribeToSaveRequests: (callback: () => void | Promise<void>) => () => void;

  /** Trigger an immediate save (bypasses auto-save timer). Used after AI tool execution. */
  triggerSave?: () => void;

  /** Open history dialog */
  openHistory: () => void;

  /** Host-backed project filesystem (read / compare-and-swap write / change subscription). */
  fs?: EditorHostFileSystem;

  /** Open an already host-reviewed URL outside the renderer. */
  openExternal?: (url: string) => Promise<void>;

  /** Mount the isolated view of this tab's dashboard. Only dashboard file tabs pass it. */
  mountDashboardView?: EditorHost['mountDashboardView'];

  /** Optional: Subscribe to diff requests */
  subscribeToDiffRequests?: (
    callback: (config: DiffConfig) => void
  ) => () => void;

  /** Optional: Report diff result */
  reportDiffResult?: (result: DiffResult) => Promise<void>;

  /** Optional: Check if diff mode is active */
  isDiffModeActive?: () => boolean;

  /** Optional: Subscribe to diff being cleared externally */
  subscribeToDiffCleared?: (callback: () => void) => () => void;

  /** Optional: Subscribe to the app's Find command (see EditorHost.onFindRequested) */
  subscribeToFindRequests?: (callback: () => void) => () => void;

  // ============ SOURCE MODE (OPTIONAL) ============

  /** Whether this editor supports source mode */
  supportsSourceMode?: boolean;

  /** Toggle source mode on/off */
  toggleSourceMode?: () => void;

  /** Subscribe to source mode changes */
  subscribeToSourceModeChanges?: (
    callback: (isSourceMode: boolean) => void
  ) => () => void;

  /** Check if source mode is currently active */
  isSourceModeActive?: () => boolean;

  // ============ CONFIGURATION (OPTIONAL) ============

  /** Get a configuration value for the extension */
  getConfig?: <T>(key: string, defaultValue?: T) => T;

  // ============ STORAGE ============

  /** Extension storage instance for persisting state */
  storage: ExtensionStorage;

  // ============ EDITOR CONTEXT ============

  /** Callback when extension pushes context to the chat */
  onEditorContextChanged?: (context: EditorContext | null) => void;

  /** Callback when extension pushes a list of selected items to the chat */
  onEditorContextItemsChanged?: (items: EditorContextItem[] | null) => void;

  // ============ MENU ITEMS ============

  /** Callback when extension registers menu items for the header bar */
  onMenuItemsChanged?: (items: EditorMenuItem[]) => void;
}

/**
 * Create an EditorHost instance from TabEditor options.
 *
 * This factory creates a host object that implements the EditorHost interface
 * by wiring up to TabEditor's existing save/load/watch machinery.
 */
let dictationHostSequence = 0;

export function createEditorHost(options: EditorHostOptions): EditorHost {
  const editorAPIOwnerToken = createEditorAPIOwnerToken(`visible:${options.filePath}`);
  const dictationSlot = createHostDictationSlot(`editor:${options.filePath}:${++dictationHostSequence}`);
  return {
    // ============ FILE INFO ============
    filePath: options.filePath,
    fileName: options.fileName,
    // Use getters for reactive properties that can change after creation
    get theme() { return options.getTheme(); },
    get isActive() { return options.isActive; },
    get visible() { return options.getVisible ? options.getVisible() : true; },
    workspaceId: options.workspaceId,
    // A local tab's workspaceId is its project folder.
    workspacePath: options.workspaceId,

    onVisibilityChanged: options.subscribeToVisibilityChanges
      ? (callback: (visible: boolean) => void) => options.subscribeToVisibilityChanges!(callback)
      : undefined,

    // ============ THEME CHANGES ============
    onThemeChanged(callback: (theme: string) => void): () => void {
      return options.subscribeToThemeChanges(callback);
    },

    // ============ CONTENT LOADING ============
    async loadContent(): Promise<string> {
      return options.readFile(options.filePath);
    },

    async loadBinaryContent(): Promise<ArrayBuffer> {
      return options.readBinaryFile(options.filePath);
    },

    // ============ FILE CHANGE NOTIFICATIONS ============
    onFileChanged(callback: (newContent: string) => void): () => void {
      return options.subscribeToFileChanges(callback);
    },

    // ============ DIRTY STATE ============
    setDirty(isDirty: boolean): void {
      options.onDirtyChange(isDirty);
    },

    // ============ SAVING ============
    async saveContent(content: string | ArrayBuffer): Promise<void> {
      // Virtual (fileless) tabs have no disk backing; swallow saves so editors
      // that call saveContent on a virtual path don't hit the disk save IPC.
      if (options.filePath.startsWith('virtual://')) return;
      return options.saveContent(content);
    },

    // ============ SAVE REQUESTS ============
    onSaveRequested(callback: () => void | Promise<void>): () => void {
      return options.subscribeToSaveRequests(callback);
    },

    // ============ HISTORY ============
    openHistory(): void {
      options.openHistory();
    },

    fs: options.fs,

    openExternal: options.openExternal
      ? async (url: string): Promise<void> => {
          await options.openExternal!(normalizeExternalHttpsUrl(url));
        }
      : undefined,

    mountDashboardView: options.mountDashboardView,

    // ============ ASSET URL ============
    // Virtual tabs have no file behind them, so there is nothing to serve.
    // `nim-asset://` itself re-validates the path against the allowlisted
    // roots, so minting a URL here grants no access on its own.
    getAssetUrl(): string | null {
      if (options.filePath.startsWith('virtual://')) return null;
      return nimAssetUrl(options.filePath);
    },

    // ============ DIFF MODE (OPTIONAL) ============
    onDiffRequested: options.subscribeToDiffRequests
      ? (callback: (config: DiffConfig) => void) => options.subscribeToDiffRequests!(callback)
      : undefined,

    reportDiffResult: options.reportDiffResult
      ? (result: DiffResult) => {
          options.reportDiffResult!(result);
        }
      : undefined,

    isDiffModeActive: options.isDiffModeActive,

    onDiffCleared: options.subscribeToDiffCleared
      ? (callback: () => void) => options.subscribeToDiffCleared!(callback)
      : undefined,

    // ============ FIND (OPTIONAL) ============
    onFindRequested: options.subscribeToFindRequests
      ? (callback: () => void) => options.subscribeToFindRequests!(callback)
      : undefined,

    // ============ SOURCE MODE (OPTIONAL) ============
    supportsSourceMode: options.supportsSourceMode,

    toggleSourceMode: options.toggleSourceMode,

    onSourceModeChanged: options.subscribeToSourceModeChanges
      ? (callback: (isSourceMode: boolean) => void) =>
          options.subscribeToSourceModeChanges!(callback)
      : undefined,

    isSourceModeActive: options.isSourceModeActive,

    // ============ CONFIGURATION (OPTIONAL) ============
    getConfig: options.getConfig,

    // ============ STORAGE ============
    storage: options.storage,

    // ============ EDITOR CONTEXT ============
    setEditorContext(context: EditorContext | null): void {
      options.onEditorContextChanged?.(context);
    },

    setEditorContextItems(items: EditorContextItem[] | null): void {
      options.onEditorContextItemsChanged?.(items);
    },

    // ============ EDITOR API REGISTRATION ============
    registerEditorAPI(api: unknown | null): void {
      options.onEditorAPIChange?.(api);
      if (api) {
        registerEditorAPI(options.filePath, api, options.triggerSave, {
          ownerToken: editorAPIOwnerToken,
          priority: 'visible',
        });
      } else {
        unregisterEditorAPI(options.filePath, editorAPIOwnerToken);
      }
    },

    // ============ DICTATION ============
    registerDictationTarget: dictationSlot,

    // ============ MENU ITEMS ============
    registerMenuItems(items: EditorMenuItem[]): void {
      options.onMenuItemsChanged?.(items);
    },
  };
}
