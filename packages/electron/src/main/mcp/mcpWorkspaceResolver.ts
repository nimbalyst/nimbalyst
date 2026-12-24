import { BrowserWindow } from "electron";
import { readFileSync } from "fs";
import * as path from "path";
import { extensionShortNameFromId } from "@nimbalyst/runtime/ai/server/services/mcpTopology";
import type { ExtensionMcpServerRegistration } from "@nimbalyst/runtime/ai/server/services/McpConfigService";
import { findWindowByWorkspace } from "../window/WindowManager";
import { notifyWorkspaceWindowAvailable } from "../window/workspaceWindowAvailability";
import {
  getBackendTools as registryGetBackendTools,
  getVoiceEnabledBackendTools as registryGetVoiceBackendTools,
  type BackendToolDefinition,
} from "./backendToolRegistry";

// Store document state PER SESSION to avoid cross-window contamination
export const documentStateBySession = new Map<string, any>();

// Map workspace paths to window IDs for routing
// This is populated when we receive document state updates
export const workspaceToWindowMap = new Map<string, number>();

type TranscriptToolChange = 'ownership' | 'catalog';
let transcriptToolChangeListener: ((change: TranscriptToolChange, workspacePath: string) => void) | undefined;

export function setTranscriptToolChangeListener(listener: typeof transcriptToolChangeListener): void {
  transcriptToolChangeListener = listener;
}

export function notifyTranscriptToolCatalogChanged(workspacePath: string): void {
  transcriptToolChangeListener?.('catalog', workspacePath);
}

function setWorkspaceToolWindow(workspacePath: string, windowId: number): void {
  if (workspaceToWindowMap.get(workspacePath) === windowId) return;
  workspaceToWindowMap.set(workspacePath, windowId);
  transcriptToolChangeListener?.('ownership', workspacePath);
}

// Cache for worktree path -> project path resolution
// This avoids repeated database lookups for the same worktree
const worktreeToProjectPathCache = new Map<string, string | null>();

// Extension tools registered from renderer
export interface ExtensionToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, any>;
    required?: string[];
  };
  extensionId: string;
  scope: "global" | "editor";
  editorFilePatterns?: string[];
  /** When true, the tool is also exposed to the voice agent (OpenAI Realtime). */
  voiceAgent?: boolean;
  interactive?: boolean | { timeoutMs?: number };
  hasTranscriptWidget?: boolean;
}
const extensionToolsByWorkspace = new Map<string, ExtensionToolDefinition[]>();

/**
 * Find the window ID for a given workspace path, resolving worktree paths to their parent project.
 *
 * When Claude Code runs in a worktree, the workspacePath is the worktree directory
 * (e.g., /Users/foo/repo_worktrees/gentle-flame), but the window is registered under
 * the parent project path (e.g., /Users/foo/repo). This function handles that resolution.
 *
 * @param workspacePath The workspace path (may be a worktree path or regular workspace)
 * @returns The window ID if found, or null if no window is found
 */
export async function findWindowIdForWorkspacePath(
  workspacePath: string
): Promise<number | null> {
  // First try direct lookup - this works for regular workspaces
  let windowId = workspaceToWindowMap.get(workspacePath);
  if (windowId !== undefined) {
    return windowId;
  }

  // Try findWindowByWorkspace directly
  let targetWindow = findWindowByWorkspace(workspacePath);
  if (targetWindow && !targetWindow.isDestroyed()) {
    // Cache the mapping for future lookups
    setWorkspaceToolWindow(workspacePath, targetWindow.id);
    return targetWindow.id;
  }

  // Check if this might be a worktree path
  // First check cache to avoid repeated DB lookups
  if (worktreeToProjectPathCache.has(workspacePath)) {
    const cachedProjectPath = worktreeToProjectPathCache.get(workspacePath);
    if (cachedProjectPath) {
      windowId = workspaceToWindowMap.get(cachedProjectPath);
      if (windowId !== undefined) {
        return windowId;
      }
      targetWindow = findWindowByWorkspace(cachedProjectPath);
      if (targetWindow && !targetWindow.isDestroyed()) {
        setWorkspaceToolWindow(cachedProjectPath, targetWindow.id);
        return targetWindow.id;
      }
    }
    // cachedProjectPath is null means we already checked and it's not a worktree
    return null;
  }

  // Query the database to check if this is a worktree path
  try {
    const { getDatabase } = await import("../database/initialize");
    const { createWorktreeStore } = await import("../services/WorktreeStore");
    const db = getDatabase();
    const worktreeStore = createWorktreeStore(db);
    const worktree = await worktreeStore.getByPath(workspacePath);

    if (worktree) {
      // It's a worktree - use the project path
      const projectPath = worktree.projectPath;
      worktreeToProjectPathCache.set(workspacePath, projectPath);
      console.log(
        `[MCP Server] Resolved worktree path ${workspacePath} -> project path ${projectPath}`
      );

      windowId = workspaceToWindowMap.get(projectPath);
      if (windowId !== undefined) {
        return windowId;
      }
      targetWindow = findWindowByWorkspace(projectPath);
      if (targetWindow && !targetWindow.isDestroyed()) {
      setWorkspaceToolWindow(projectPath, targetWindow.id);
        return targetWindow.id;
      }
    } else {
      // Not a worktree - cache the negative result
      worktreeToProjectPathCache.set(workspacePath, null);
    }
  } catch (error) {
    console.warn("[MCP Server] Error checking worktree path:", error);
    // Don't cache errors - they might be transient
  }

  return null;
}

/**
 * Find the correct window for a given file path by matching the workspace
 * This is critical for multi-window support - we need to send IPC to the window that has the file open
 *
 * Uses workspace path as the canonical identifier since it's stable across app restarts,
 * unlike windowId which changes every time.
 */
export async function findWindowForFilePath(
  filePath: string | undefined
): Promise<BrowserWindow | null> {
  if (!filePath) {
    throw new Error(
      "[MCP Server] CRITICAL: No file path provided to findWindowForFilePath, cannot determine target window"
    );
  }

  // First, find which workspace this file belongs to
  let targetWorkspacePath: string | undefined;
  for (const [sessionId, state] of documentStateBySession.entries()) {
    if (state?.filePath === filePath) {
      if (!state?.workspacePath) {
        // This should never happen because updateDocumentState throws if workspacePath is missing
        throw new Error(
          `[MCP Server] CRITICAL: Found matching file ${filePath} but NO WORKSPACE PATH in state! This should be impossible - updateDocumentState should have thrown. State keys: ${Object.keys(
            state || {}
          ).join(", ")}`
        );
      }

      targetWorkspacePath = state.workspacePath;
      break;
    }
  }

  if (!targetWorkspacePath) {
    const availableSessions = Array.from(documentStateBySession.entries())
      .map(([id, state]) => `${id}: ${state?.filePath || "NO FILE"}`)
      .join(", ");
    throw new Error(
      `[MCP Server] CRITICAL: Could not determine workspace for file: ${filePath}. Available sessions (${documentStateBySession.size}): ${availableSessions}`
    );
  }

  // Look up the window ID for this workspace path (resolves worktree paths to parent project)
  const windowId = await findWindowIdForWorkspacePath(targetWorkspacePath);
  if (!windowId) {
    const availableWorkspaces = Array.from(workspaceToWindowMap.entries())
      .map(([path, id]) => `${path} -> window ${id}`)
      .join(", ");
    throw new Error(
      `[MCP Server] CRITICAL: No window registered for workspace: ${targetWorkspacePath}. Available workspaces: ${
        availableWorkspaces || "NONE"
      }`
    );
  }

  // Get the window by ID
  const window = BrowserWindow.fromId(windowId);
  if (!window) {
    // Clean up stale mapping
    if (workspaceToWindowMap.delete(targetWorkspacePath)) {
      transcriptToolChangeListener?.('ownership', targetWorkspacePath);
    }
    throw new Error(
      `[MCP Server] CRITICAL: Window ${windowId} for workspace ${targetWorkspacePath} no longer exists (window was closed)`
    );
  }

  return window;
}

/**
 * Update document state for a session. Validates workspacePath is present.
 * Notifies MCP client to re-fetch tools if file path changed.
 */
export function updateDocumentState(
  state: any,
  sessionId: string | undefined,
  serverByNimbalystSession: Map<string, any>
) {
  if (!sessionId) {
    sessionId = "default";
  }

  // CRITICAL: Workspace path is REQUIRED for routing
  if (!state?.workspacePath) {
    const error = new Error(
      `[MCP Server] CRITICAL: No workspacePath in document state for session ${sessionId}! Cannot route MCP tools without workspace path. State keys: ${Object.keys(
        state || {}
      ).join(", ")}`
    );
    console.error(error.message);
    throw error;
  }

  // Check if file path changed - if so, the available editor-scoped tools may have changed
  const previousState = documentStateBySession.get(sessionId);
  const filePathChanged = previousState?.filePath !== state?.filePath;

  // Store state with sessionId included so handlers can access it from the value
  documentStateBySession.set(sessionId, { ...state, sessionId });

  // Notify the MCP client that the tool list may have changed
  if (filePathChanged) {
    const server = serverByNimbalystSession.get(sessionId);
    if (server) {
      server.sendToolListChanged().catch(() => {
        // Ignore errors - client may have disconnected
      });
    }
  }
}

/**
 * Register a workspace path to window mapping
 */
export function registerWorkspaceWindow(
  workspacePath: string,
  windowId: number
) {
  const isNew = !workspaceToWindowMap.has(workspacePath);
  setWorkspaceToolWindow(workspacePath, windowId);

  // Wake anything deferred on "no window for this workspace" — notably queued
  // prompts that arrived from mobile while the project was closed (#962).
  notifyWorkspaceWindowAvailable(workspacePath);

  // First time we see a window for this workspace? Re-check any wakeups
  // that were waiting for it. Imported lazily to avoid circular imports
  // between the MCP layer and the services layer.
  if (isNew) {
    void (async () => {
      try {
        const { SessionWakeupScheduler } = await import('../services/SessionWakeupScheduler');
        await SessionWakeupScheduler.getInstance().onWorkspaceOpened(workspacePath);
      } catch {
        // Scheduler may not be configured yet during early startup; safe to ignore.
      }
    })();
  }
}

/**
 * Snapshot the workspace paths that currently have a window registered. Used by
 * the backend-module lifecycle to decide which workspaces a module should run
 * in (per-workspace keying). De-duplicated; best-effort (reflects what the MCP
 * routing layer has been told about, which is exactly the set where backend
 * tools need to resolve).
 */
export function getRegisteredWorkspacePaths(): string[] {
  return Array.from(workspaceToWindowMap.keys());
}

/**
 * Remove a window from the workspace mapping when it's closed
 */
export function unregisterWindow(windowId: number) {
  for (const [
    workspacePath,
    mappedWindowId,
  ] of workspaceToWindowMap.entries()) {
    if (mappedWindowId === windowId) {
      workspaceToWindowMap.delete(workspacePath);
      transcriptToolChangeListener?.('ownership', workspacePath);
    }
  }
}

/**
 * Register extension tools from a workspace window.
 * Notifies all connected MCP sessions for this workspace to re-fetch their tool list.
 * This includes sessions connected via worktree paths that resolve to this workspace.
 */
export function registerExtensionTools(
  workspacePath: string,
  tools: ExtensionToolDefinition[],
  serversByWorkspace: Map<string, Set<any>>
) {
  extensionToolsByWorkspace.set(workspacePath, tools);

  // Notify connected MCP sessions that the tool list has changed.
  for (const [connectedPath, servers] of serversByWorkspace) {
    const resolvedPath = resolveExtensionToolsWorkspacePathSync(connectedPath);
    if (resolvedPath === workspacePath) {
      for (const server of servers) {
        server.sendToolListChanged().catch(() => {
          // Ignore errors - client may have disconnected
        });
      }
    }
  }
}

/**
 * Unregister extension tools for a workspace (when window closes)
 */
export function unregisterExtensionTools(workspacePath: string) {
  extensionToolsByWorkspace.delete(workspacePath);
}

/**
 * Resolve a workspace path to the path under which extension tools are registered (sync).
 */
function resolveExtensionToolsWorkspacePathSync(
  workspacePath: string
): string {
  // Direct lookup first
  if (extensionToolsByWorkspace.has(workspacePath)) {
    return workspacePath;
  }

  // Check if this is a worktree path that maps to a project path
  const projectPath = worktreeToProjectPathCache.get(workspacePath);
  if (projectPath && extensionToolsByWorkspace.has(projectPath)) {
    return projectPath;
  }

  // Cold cache (#2081): a session's MCP config is built synchronously before
  // any MCP connection has run the async worktree lookup, so the first session
  // in a worktree got no extension servers. Read the project from the
  // worktree's own .git file, and warm the database cache for later calls.
  // The .git answer is consulted whenever the database has no project for the
  // path, including when it answered null (a worktree it never recorded), so
  // tools advertised by the first lookup stay resolvable at dispatch.
  if (!projectPath) {
    if (!worktreeToProjectPathCache.has(workspacePath)) warmWorktreeProjectPathCache(workspacePath);
    const gitProjectPath = projectPathFromGitWorktreeFile(workspacePath);
    if (
      gitProjectPath &&
      (extensionToolsByWorkspace.has(gitProjectPath) || registryGetBackendTools(gitProjectPath).length > 0)
    ) {
      return gitProjectPath;
    }
  }

  return workspacePath;
}

const worktreeLookupsInFlight = new Set<string>();

/** Fire-and-forget database lookup that fills worktreeToProjectPathCache. */
function warmWorktreeProjectPathCache(workspacePath: string): void {
  if (worktreeLookupsInFlight.has(workspacePath)) return;
  worktreeLookupsInFlight.add(workspacePath);
  void (async () => {
    try {
      const { getDatabase } = await import("../database/initialize");
      const { createWorktreeStore } = await import("../services/WorktreeStore");
      const worktree = await createWorktreeStore(getDatabase()).getByPath(workspacePath);
      if (!worktreeToProjectPathCache.has(workspacePath)) {
        worktreeToProjectPathCache.set(workspacePath, worktree ? worktree.projectPath : null);
      }
    } catch {
      // Transient database errors are not cached; the next call tries again.
    } finally {
      worktreeLookupsInFlight.delete(workspacePath);
    }
  })();
}

// Worktree path -> main checkout path read from the worktree's .git file, or
// null when the path is not a linked git worktree. Kept apart from
// worktreeToProjectPathCache, which holds only the database's answer.
const gitWorktreeProjectPathCache = new Map<string, string | null>();

/**
 * The main checkout of a linked git worktree, read from files only: the
 * worktree's `.git` file names `<repo>/.git/worktrees/<name>`, whose
 * `commondir` names the shared `.git` folder. No git process, and the answer
 * (including "not a worktree") is cached, so the two small synchronous reads
 * happen at most once per path for the life of the process (#2081). They are
 * synchronous because the MCP config loader that needs them is synchronous.
 */
function projectPathFromGitWorktreeFile(workspacePath: string): string | null {
  if (gitWorktreeProjectPathCache.has(workspacePath)) {
    return gitWorktreeProjectPathCache.get(workspacePath) ?? null;
  }
  let projectPath: string | null = null;
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(path.join(workspacePath, ".git"), "utf8"));
    if (match) {
      const gitDir = path.resolve(workspacePath, match[1].trim());
      let commonDir = path.dirname(path.dirname(gitDir));
      try {
        commonDir = path.resolve(gitDir, readFileSync(path.join(gitDir, "commondir"), "utf8").trim());
      } catch {
        // Older layouts have no commondir file; <common>/worktrees/<name> is the default.
      }
      if (path.basename(commonDir) === ".git") projectPath = path.dirname(commonDir);
    }
  } catch {
    // No .git file (a plain folder, or the main checkout with a .git folder).
  }
  gitWorktreeProjectPathCache.set(workspacePath, projectPath);
  return projectPath;
}

/**
 * Resolve a workspace path to the path under which extension tools are registered.
 * Falls back to async database lookup if the cache doesn't have the mapping yet.
 */
async function resolveExtensionToolsWorkspacePath(
  workspacePath: string
): Promise<string> {
  // Try synchronous resolution first (cache hit)
  const syncResolved = resolveExtensionToolsWorkspacePathSync(workspacePath);
  if (syncResolved !== workspacePath || extensionToolsByWorkspace.has(workspacePath)) {
    return syncResolved;
  }

  // Cache miss - try async DB lookup for worktree resolution
  try {
    const { getDatabase } = await import("../database/initialize");
    const { createWorktreeStore } = await import("../services/WorktreeStore");
    const db = getDatabase();
    const worktreeStore = createWorktreeStore(db);
    const worktree = await worktreeStore.getByPath(workspacePath);

    if (worktree) {
      const projectPath = worktree.projectPath;
      worktreeToProjectPathCache.set(workspacePath, projectPath);
      if (extensionToolsByWorkspace.has(projectPath)) {
        return projectPath;
      }
    } else {
      worktreeToProjectPathCache.set(workspacePath, null);
    }
  } catch (error) {
    // Don't fail tool listing because of DB errors
  }

  return workspacePath;
}

/**
 * Get available extension tools for a given file path.
 * Filters based on scope and file patterns.
 */
export async function getAvailableExtensionTools(
  workspacePath: string | undefined,
  filePath: string | undefined
): Promise<ExtensionToolDefinition[]> {
  if (!workspacePath) {
    console.log(
      "[MCP Server] getAvailableExtensionTools: No workspacePath provided, returning empty array"
    );
    return [];
  }

  // Resolve worktree paths to the project path where tools are registered
  const resolvedPath = await resolveExtensionToolsWorkspacePath(workspacePath);
  const tools = extensionToolsByWorkspace.get(resolvedPath) || [];

  if (tools.length === 0) {
    console.log(
      `[MCP Server] getAvailableExtensionTools: No tools registered for workspace: ${workspacePath}${resolvedPath !== workspacePath ? ` (resolved to: ${resolvedPath})` : ""}`
    );
    return [];
  }

  // Return all tools -- both global and editor-scoped.
  // Inject a `filePath` parameter so the agent can target any file,
  // not just the currently active one.
  const enriched = tools.map((tool) => {
    // Inject filePath parameter if not already present
    const hasFilePath = tool.inputSchema.properties?.filePath;
    if (hasFilePath) {
      return tool;
    }

    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          filePath: {
            type: "string",
            description:
              "Absolute path to the file to operate on, or a Team page's uri (collab://...) from createSharedDoc, importFileToPages or listPages to edit that shared page.",
          },
        },
        // #1885: optional on global tools. Requiring it made agents pass a
        // workspace folder to tools such as browser_open_session. Routing uses
        // the session's workspacePath; filePath only sets activeFilePath.
        required: tool.scope === "global"
          ? tool.inputSchema.required
          : [...(tool.inputSchema.required || []), "filePath"],
      },
    };
  });

  return enriched;
}

/**
 * Get the extension tools opted in to the voice agent (`voiceAgent: true`) for a
 * workspace. Resolves worktree paths to their project path. Unlike
 * getAvailableExtensionTools this does NOT inject a `filePath` parameter -- voice
 * tools are global/self-contained, and dispatch resolves the active file from
 * session state when needed. Returns the registered (namespaced, dotted) tool
 * definitions; the voice tool bridge converts them to Realtime schemas.
 */
export async function getVoiceEnabledExtensionTools(
  workspacePath: string | undefined
): Promise<ExtensionToolDefinition[]> {
  if (!workspacePath) return [];
  const resolvedPath = await resolveExtensionToolsWorkspacePath(workspacePath);
  const tools = extensionToolsByWorkspace.get(resolvedPath) || [];
  return tools.filter((t) => t.voiceAgent === true);
}

/**
 * Backend-module-registered MCP tools for a workspace (resolves worktree paths
 * to the project path the module was started for). These are executed by the
 * backend module via `handleBackendTool`, not the renderer.
 */
export async function getAvailableBackendTools(
  workspacePath: string | undefined,
  _filePath?: string | undefined
): Promise<BackendToolDefinition[]> {
  if (!workspacePath) return [];
  return (await getBackendToolCatalogForWorkspace(workspacePath)).tools;
}

export async function getBackendToolCatalogForWorkspace(workspacePath: string): Promise<{
  workspacePath: string;
  tools: BackendToolDefinition[];
}> {
  const resolvedPath = await resolveExtensionToolsWorkspacePath(workspacePath);
  return { workspacePath: resolvedPath, tools: registryGetBackendTools(resolvedPath) };
}

/**
 * Resolve a (possibly worktree) workspace path to the project path under which
 * backend tools / modules are keyed. Use before a registry lookup or a
 * `PrivilegedExtensionHost.request` so worktree sessions reach the module the
 * parent project started.
 */
export async function resolveBackendWorkspacePath(
  workspacePath: string
): Promise<string> {
  return resolveExtensionToolsWorkspacePath(workspacePath);
}

/** Backend tools opted in to the voice agent for a workspace (worktree-aware). */
export async function getVoiceEnabledBackendToolsForWorkspace(
  workspacePath: string | undefined
): Promise<BackendToolDefinition[]> {
  if (!workspacePath) return [];
  const resolvedPath = await resolveExtensionToolsWorkspacePath(workspacePath);
  return registryGetVoiceBackendTools(resolvedPath);
}

/**
 * Distinct short-names of extensions that currently contribute MCP tools for a
 * workspace (e.g. `['excalidraw', 'slides']`). Each becomes its own deferred
 * `nimbalyst-<ext>` MCP server (MCP consolidation Phase 3). Includes extensions
 * that contribute tools ONLY via a backend module (e.g. the memory engine), so
 * those get an endpoint even without any renderer-declared `aiTools`.
 *
 * Synchronous (reads the in-memory registries) so it can be called from
 * `getMcpServersConfig`. Resolves worktree paths to their project path via the
 * sync cache; an un-cached worktree returns the project's tools only after the
 * first async resolution elsewhere has warmed the cache.
 */
export function getActiveExtensionShortNames(
  workspacePath: string | undefined
): string[] {
  return getActiveExtensionMcpServers(workspacePath).map(server => server.shortName);
}

export function getActiveExtensionMcpServers(workspacePath?: string): ExtensionMcpServerRegistration[] {
  if (!workspacePath) return [];
  const resolvedPath = resolveExtensionToolsWorkspacePathSync(workspacePath);
  const servers = new Map<string, boolean>();
  const addFrom = (extensionId: string, interactive: boolean) => {
    const shortName = extensionShortNameFromId(extensionId);
    if (shortName) servers.set(shortName, interactive || servers.get(shortName) === true);
  };
  for (const tool of extensionToolsByWorkspace.get(resolvedPath) || []) {
    addFrom(tool.extensionId, !!tool.interactive);
  }
  for (const tool of registryGetBackendTools(resolvedPath)) {
    addFrom(tool.extensionId, false);
  }
  return Array.from(servers, ([shortName, interactive]) => ({ shortName, interactive }));
}

/**
 * Register workspace mapping for a new connection (fire-and-forget).
 */
export function registerWorkspaceMappingForConnection(
  workspacePath: string | undefined
): void {
  if (!workspacePath) {
    return;
  }

  findWindowIdForWorkspacePath(workspacePath)
    .then((windowId) => {
      if (windowId) {
        setWorkspaceToolWindow(workspacePath, windowId);
      }
    })
    .catch((err) => {
      console.warn(
        "[MCP Server] Failed to register workspace window mapping:",
        err
      );
    });
}
