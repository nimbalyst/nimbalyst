/**
 * IPC handlers for BrowserSessionService.
 *
 * Channels:
 *   browser-session:create        -> { sessionId, url, partition? } => state
 *   browser-session:destroy       -> { sessionId } => void
 *   browser-session:attach        -> { sessionId, bounds }
 *   browser-session:detach        -> { sessionId }
 *   browser-session:set-bounds    -> { sessionId, bounds }
 *   browser-session:navigate      -> { sessionId, url }
 *   browser-session:reload        -> { sessionId }
 *   browser-session:go-back       -> { sessionId }
 *   browser-session:go-forward    -> { sessionId }
 *   browser-session:screenshot    -> { sessionId } => { imageBase64 }
 *   browser-session:get-state     -> { sessionId } => state | null
 *
 * Event (main -> renderer, broadcast to host window of the session):
 *   browser-session:state-changed -> state
 *   browser-session:external-nav  -> { sessionId, url }
 *   browser-session:destroyed     -> { sessionId } (tab strips close its tab)
 *
 * The renderer drives the lifecycle: the browser editor component owns a
 * placeholder div, observes its bounding rect, and calls attach + set-bounds
 * as it appears / resizes. Detach + destroy happen on unmount.
 */

import { BrowserWindow } from 'electron';
import { relative, isAbsolute, resolve, join } from 'path';
import { mkdir, writeFile } from 'fs/promises';
import {
  BrowserSessionService,
  lookupWorktreeProjectPath,
  normalizeBrowserProject,
  resolveBrowserJarProject,
  type BrowserSessionBounds,
  type BrowserNavigationState,
} from '../services/BrowserSessionService';
import {
  encodeNimPreviewUrl,
  getNimPreviewWorkspaceRoots,
  previewPathsEqual,
  previewPathInsideRoot,
} from '../protocols/nimPreviewProtocol';
import { logger } from '../utils/logger';
import { safeHandle } from '../utils/ipcRegistry';
import { forgetBrowserSession } from '../mcp/tools/agentBrowserTabs';
import { resolveActiveWorkspacePathForWindowId, getWindowIdForWindow } from '../window/windowState';

export const BROWSER_TRANSCRIPT_IMAGE_DIRNAME = 'transcript-images';

interface CreatePayload {
  sessionId: string;
  agentCaller?: AgentBrowserCaller;
  url: string;
  partition?: string;
  headless?: boolean;
  viewport?: { width: number; height: number };
  /** Project the tab is open in; selects that project's cookie jar. */
  workspacePath?: string;
  /** Agent-opened tab mounted or restored by the renderer. */
  agentOwned?: boolean;
  /** Created by an agent tool call (any mode); selects the jar rule for agents. */
  createdByAgent?: boolean;
}

interface BoundsPayload {
  sessionId: string;
  bounds: BrowserSessionBounds;
}

interface SessionIdPayload {
  sessionId: string;
  agentCaller?: AgentBrowserCaller;
}

interface NavigatePayload {
  sessionId: string;
  url: string;
}

export function getBrowserTranscriptImageDir(workspacePath: string): string {
  return join(resolve(workspacePath), '.nimbalyst', BROWSER_TRANSCRIPT_IMAGE_DIRNAME);
}

/**
 * Which cookie jar a renderer-requested session gets. A session an agent
 * created (headless, or an agent-owned tab) uses only the project the request
 * names, the calling agent's own, and the in-memory partition when it names
 * none; never the project the window happens to show. An agent's explicit
 * `partition` is ignored: no agent tool exposes one, and honouring it would
 * let an agent name another project's jar. A user tab keeps its explicit
 * partition, else the project it was opened in, else the window's project.
 */
export function browserJarForCreate(
  payload: Pick<CreatePayload, 'partition' | 'workspacePath' | 'headless' | 'agentOwned' | 'createdByAgent'>,
  senderProject: string | undefined,
): { partition?: string; workspacePath?: string } {
  const requested = payload.workspacePath?.trim() || undefined;
  if (payload.headless === true || payload.agentOwned === true || payload.createdByAgent === true) {
    return { workspacePath: requested };
  }
  return { partition: payload.partition, workspacePath: requested || senderProject };
}

/**
 * Present on every browser IPC call an agent's browser tool makes (the browser
 * extension's `agentBrowserClient` adds it), naming the calling agent's
 * project or worktree. Absent on the user's own actions (editor tab, toolbar).
 */
export interface AgentBrowserCaller {
  workspacePath?: string;
}

type AgentAccessService = Pick<BrowserSessionService, 'hasSession' | 'getOwnerProject'>;

/** An agent-made call's resolved project (normalized; null for none). */
export interface AgentScope {
  project: string | null;
}

/**
 * The project of an agent-made call, or null for a call that is not
 * agent-made (no `agentCaller`). This is the only await in the check; callers
 * resolve it first and then decide with `agentSessionRefusal`, which does not
 * await, immediately before touching the session.
 */
export async function resolveAgentScope(
  payload: { agentCaller?: AgentBrowserCaller } | undefined,
  lookupWorktreeProject: (path: string) => Promise<string | null | undefined> = lookupWorktreeProjectPath,
): Promise<AgentScope | null> {
  if (!payload || payload.agentCaller === undefined) return null;
  const caller = payload.agentCaller;
  const callerPath = typeof caller?.workspacePath === 'string' ? caller.workspacePath : undefined;
  return { project: normalizeBrowserProject(await resolveBrowserJarProject(callerPath, lookupWorktreeProject)) };
}

/**
 * The one check every agent-made browser action passes through (#1728): an
 * agent may act only on a live session its own project owns (worktrees map to
 * their project; an agent with no project only on sessions with no owner).
 * This runs where the session is finally known, after alias, headless-name,
 * file-path and active-document resolution, so no way of choosing the session
 * can lead around it. It is synchronous so that nothing can change the
 * session between this decision and the action that follows it: a handler
 * that awaits before touching the session calls it again after its last
 * await. Returns the refusal error, or null when the call may proceed (always
 * for calls that are not agent-made). `allowNew` lets a create of an id with
 * no live session through; the jar rule decides its project.
 */
export function agentSessionRefusal(
  service: AgentAccessService,
  sessionId: unknown,
  scope: AgentScope | null,
  opts?: { allowNew?: boolean },
): string | null {
  if (!scope) return null;
  const id = typeof sessionId === 'string' ? sessionId : '';
  const refusal = `No browser session: ${id || String(sessionId ?? '')}`;
  if (!id) return refusal;
  if (!service.hasSession(id)) return opts?.allowNew ? null : refusal;
  return service.getOwnerProject(id) === scope.project ? null : refusal;
}

/**
 * Creates whose project resolution is still pending, by session id. A
 * `browser-session:destroy` for such an id (the user closed the tab while it
 * was opening) cancels them, since there is no session yet to destroy.
 */
export class PendingBrowserCreates {
  private pending = new Map<string, Set<{ cancelled: boolean }>>();

  begin(sessionId: string): { cancelled: boolean } {
    const token = { cancelled: false };
    let set = this.pending.get(sessionId);
    if (!set) {
      set = new Set();
      this.pending.set(sessionId, set);
    }
    set.add(token);
    return token;
  }

  end(sessionId: string, token: { cancelled: boolean }): void {
    const set = this.pending.get(sessionId);
    set?.delete(token);
    if (set && set.size === 0) this.pending.delete(sessionId);
  }

  /** Cancels pending creates for the id; true when there were any. */
  cancel(sessionId: string): boolean {
    const set = this.pending.get(sessionId);
    if (!set || set.size === 0) return false;
    for (const token of set) token.cancelled = true;
    return true;
  }
}

/**
 * Runs `prepare` (async project resolution), then `create`, unless the
 * session was closed in between; a create that resolves after its tab closed
 * must not leave a live page that no tab owns.
 */
export async function createUnlessClosed<P, R>(
  pending: PendingBrowserCreates,
  sessionId: string,
  prepare: () => Promise<P>,
  create: (prepared: P) => R,
): Promise<{ closed: true } | { closed: false; value: R }> {
  const token = pending.begin(sessionId);
  try {
    const prepared = await prepare();
    if (token.cancelled) return { closed: true };
    return { closed: false, value: create(prepared) };
  } finally {
    pending.end(sessionId, token);
  }
}

function senderActiveProject(sender: Electron.WebContents): string | undefined {
  return resolveActiveWorkspacePathForWindowId(getWindowIdForWindow(BrowserWindow.fromWebContents(sender)));
}

function broadcastSessionDestroyed(payload: { sessionId: string }): void {
  forgetBrowserSession(payload.sessionId);
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('browser-session:destroyed', payload);
  }
}

function broadcastState(state: BrowserNavigationState): void {
  // Broadcast to all renderer windows. The renderer-side central listener
  // filters by sessionId so unrelated windows ignore the event cheaply.
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('browser-session:state-changed', state);
  }
}

function broadcastExternalNav(payload: { sessionId: string; url: string }): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('browser-session:external-nav', payload);
  }
}

let listenersWired = false;

export function registerBrowserSessionHandlers(): void {
  const service = BrowserSessionService.getInstance();

  if (!listenersWired) {
    service.on('state-changed', broadcastState);
    service.on('external-navigation-requested', broadcastExternalNav);
    service.on('session-destroyed', broadcastSessionDestroyed);
    listenersWired = true;
  }

  const pendingCreates = new PendingBrowserCreates();

  // Every channel that acts on an existing session registers through this, so
  // an agent-made call is checked against the session's owner before the
  // handler runs (#1728). The handler is called with no await after the
  // check, and every handler except create touches the session (the service
  // takes the session's entry synchronously) before its own first await;
  // create awaits first and checks again with `scope` immediately before
  // reaching the service.
  const handleSession = <P extends { sessionId?: unknown; agentCaller?: AgentBrowserCaller }>(
    channel: string,
    handler: (event: Electron.IpcMainInvokeEvent, payload: P, scope: AgentScope | null) => Promise<unknown>,
    opts?: { allowNew?: boolean },
  ): void => {
    safeHandle(channel, async (event, payload: P) => {
      const scope = await resolveAgentScope(payload);
      const refusal = agentSessionRefusal(service, payload?.sessionId, scope, opts);
      if (refusal) return { success: false, error: refusal };
      return handler(event, payload, scope);
    });
  };

  handleSession('browser-session:create', async (event, payload: CreatePayload, scope) => {
    if (!payload?.sessionId || !payload?.url) {
      return { success: false, error: 'sessionId and url are required' };
    }
    try {
      const jar = browserJarForCreate(payload, senderActiveProject(event.sender));
      const outcome = await createUnlessClosed(
        pendingCreates,
        payload.sessionId,
        () => resolveBrowserJarProject(jar.workspacePath, lookupWorktreeProjectPath),
        (workspacePath) => {
          // Decided again after the last await, immediately before the
          // service: the id may have been created meanwhile by another
          // project's call, and the service would hand back that session.
          const refusal = agentSessionRefusal(service, payload.sessionId, scope, { allowNew: true });
          if (refusal) return { refusal };
          return {
            state: service.createSession({
              sessionId: payload.sessionId,
              url: payload.url,
              partition: jar.partition,
              workspacePath,
              agentOwned: payload.agentOwned === true,
              ownerWindow:
                payload.agentOwned === true
                  ? (BrowserWindow.fromWebContents(event.sender) ?? undefined)
                  : undefined,
              headless: payload.headless,
              viewport: payload.viewport,
            }),
          };
        },
      );
      if (outcome.closed) {
        return { success: false, error: 'Browser tab was closed before its page opened' };
      }
      if ('refusal' in outcome.value) {
        return { success: false, error: outcome.value.refusal };
      }
      return { success: true, state: outcome.value.state };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.main.warn(`[BrowserSessionHandlers] create failed: ${message}`);
      return { success: false, error: message };
    }
  }, { allowNew: true });

  handleSession('browser-session:destroy', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    pendingCreates.cancel(payload.sessionId);
    service.destroySession(payload.sessionId);
    return { success: true };
  });

  handleSession('browser-session:attach', async (event, payload: BoundsPayload) => {
    if (!payload?.sessionId || !payload?.bounds) {
      return { success: false, error: 'sessionId and bounds are required' };
    }
    const hostWindow = BrowserWindow.fromWebContents(event.sender);
    if (!hostWindow || hostWindow.isDestroyed()) {
      return { success: false, error: 'Host window not available' };
    }
    try {
      service.attachToWindow(payload.sessionId, hostWindow, payload.bounds);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: message };
    }
  });

  handleSession('browser-session:detach', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    service.detachFromWindow(payload.sessionId);
    return { success: true };
  });

  handleSession('browser-session:set-bounds', async (_event, payload: BoundsPayload) => {
    if (!payload?.sessionId || !payload?.bounds) {
      return { success: false, error: 'sessionId and bounds are required' };
    }
    service.setBounds(payload.sessionId, payload.bounds);
    return { success: true };
  });

  handleSession('browser-session:navigate', async (_event, payload: NavigatePayload) => {
    if (!payload?.sessionId || !payload?.url) {
      return { success: false, error: 'sessionId and url are required' };
    }
    try {
      service.navigate(payload.sessionId, payload.url);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: message };
    }
  });

  handleSession('browser-session:reload', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    try {
      service.reload(payload.sessionId);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handleSession('browser-session:go-back', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    try {
      service.goBack(payload.sessionId);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handleSession('browser-session:go-forward', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    try {
      service.goForward(payload.sessionId);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handleSession('browser-session:screenshot', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    try {
      const buffer = await service.captureScreenshot(payload.sessionId);
      return {
        success: true,
        imageBase64: buffer.toString('base64'),
        mimeType: 'image/png',
      };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Encode a workspace-relative or absolute filesystem path into a
   // `nim-preview://` URL the browser session can navigate to. Rejects paths
   // outside any registered workspace root so the renderer can't trick us
   // into building a URL we'd refuse to serve at request time.
  safeHandle(
    'browser-session:build-preview-url',
    async (_event, payload: { filePath: string; workspacePath?: string }) => {
      if (!payload?.filePath) {
        return { success: false, error: 'filePath is required' };
      }
      if (!isAbsolute(payload.filePath)) {
        return { success: false, error: 'filePath must be absolute' };
      }
      const resolvedFile = resolve(payload.filePath);
      const roots = getNimPreviewWorkspaceRoots();
      let matchedRoot: string | null = null;
      if (payload.workspacePath) {
        const candidate = resolve(payload.workspacePath);
        // Match against the registered root (not the caller's spelling) so the
        // encoded root always equals an allowlisted entry, even when drive
        // letter or path casing differs on Windows (issue #612).
        const registered = roots.find((r) => previewPathsEqual(r, candidate));
        if (registered && previewPathInsideRoot(registered, resolvedFile)) {
          matchedRoot = registered;
        }
      }
      if (!matchedRoot) {
        for (const root of roots) {
          if (previewPathInsideRoot(root, resolvedFile)) {
            matchedRoot = root;
            break;
          }
        }
      }
      if (!matchedRoot) {
        return { success: false, error: 'File is not under any active workspace root' };
      }
      const rel = relative(matchedRoot, resolvedFile);
      return {
        success: true,
        url: encodeNimPreviewUrl(matchedRoot, rel),
      };
    },
  );

  handleSession('browser-session:get-state', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    return { success: true, state: service.getState(payload.sessionId) };
  });

  safeHandle('browser-session:list-sessions', async (_event, payload?: { agentCaller?: AgentBrowserCaller }) => {
    if (payload?.agentCaller !== undefined) {
      const scope = await resolveAgentScope(payload);
      return { success: true, sessionIds: service.listSessionsOwnedBy(scope?.project ?? undefined) };
    }
    return { success: true, sessionIds: service.listSessions() };
  });

  // Capture a screenshot and write it to a PNG file under the workspace,
  // returning the absolute path. Used by the agent screenshot tool so large
  // base64 blobs never travel through the renderer or the tool result.
  handleSession(
    'browser-session:screenshot-to-file',
    async (_event, payload: { sessionId: string; workspacePath: string; label?: string }) => {
      if (!payload?.sessionId || !payload?.workspacePath) {
        return { success: false, error: 'sessionId and workspacePath are required' };
      }
      if (!isAbsolute(payload.workspacePath)) {
        return { success: false, error: 'workspacePath must be absolute' };
      }
      try {
        const buffer = await service.captureScreenshot(payload.sessionId);
        // Persist transcript-linked screenshots in a durable .nimbalyst
        // subdirectory instead of the transient browser-shots path.
        const dir = getBrowserTranscriptImageDir(payload.workspacePath);
        await mkdir(dir, { recursive: true });
        const safeLabel = (payload.label || payload.sessionId)
          .replace(/[^a-zA-Z0-9_-]+/g, '-')
          .slice(0, 60);
        const filePath = join(dir, `${safeLabel}-${Date.now()}.png`);
        await writeFile(filePath, buffer);
        return { success: true, path: filePath };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // ---- Interaction (agentic control) ----

  handleSession(
    'browser-session:evaluate',
    async (_event, payload: { sessionId: string; script: string }) => {
      if (!payload?.sessionId || typeof payload?.script !== 'string') {
        return { success: false, error: 'sessionId and script are required' };
      }
      try {
        const result = await service.evaluate(payload.sessionId, payload.script);
        return { success: true, result };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  handleSession('browser-session:get-page-info', async (_event, payload: SessionIdPayload) => {
    if (!payload?.sessionId) {
      return { success: false, error: 'sessionId is required' };
    }
    try {
      const info = await service.getPageInfo(payload.sessionId);
      return { success: true, info };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  handleSession(
    'browser-session:click',
    async (
      _event,
      payload: { sessionId: string; selector?: string; index?: number; x?: number; y?: number },
    ) => {
      if (!payload?.sessionId) {
        return { success: false, error: 'sessionId is required' };
      }
      try {
        await service.click(payload.sessionId, payload);
        return { success: true };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  handleSession(
    'browser-session:type',
    async (
      _event,
      payload: { sessionId: string; selector?: string; index?: number; text: string; clear?: boolean },
    ) => {
      if (!payload?.sessionId || typeof payload?.text !== 'string') {
        return { success: false, error: 'sessionId and text are required' };
      }
      try {
        await service.type(payload.sessionId, payload);
        return { success: true };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  handleSession(
    'browser-session:scroll',
    async (
      _event,
      payload: { sessionId: string; selector?: string; index?: number; dx?: number; dy?: number },
    ) => {
      if (!payload?.sessionId) {
        return { success: false, error: 'sessionId is required' };
      }
      try {
        await service.scroll(payload.sessionId, payload);
        return { success: true };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  logger.main.info('[BrowserSessionHandlers] handlers registered');
}
