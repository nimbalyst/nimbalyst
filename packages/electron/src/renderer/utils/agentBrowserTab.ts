/**
 * Renderer-side helpers for agent-opened browser tabs (`virtual://com.nimbalyst.browser/<tabId>?...&agent=1`).
 *
 * Mirrors the two-path imperative open pattern used by tracker and feedback
 * request tabs:
 *  - Mounted workstream: dispatch a cancelable event so WorkstreamEditorTabs
 *    adds/focuses the tab directly inside its authoritative TabsContext.
 *  - Unmounted workstream (e.g. user is looking at another session or in Files
 *    mode): seed the tab into `workstreamStateAtom(workstreamId).openResources`
 *    (and reveal the editor pane only when `foreground` is true), without
 *    switching the user's current window mode or selected session.
 */

import { store } from '@nimbalyst/runtime/store';
import { revealWorkstreamEditorAtom } from '../store/atoms/agentFileViewer';
import {
  appendResourceToSavedWorkstream,
  applyAppendedWorkstreamResource,
  dropWorkstreamResources,
  isLoadingWorkstreamStates,
  fileResource,
  getLoadedWorkstreamProject,
  workstreamStateAtom,
} from '../store/atoms/workstreamState';

export const VIRTUAL_BROWSER_PREFIX = 'virtual://com.nimbalyst.browser/';

/** Dispatched at an already-mounted WorkstreamEditorTabs strip. */
export const AGENT_BROWSER_OPEN_EVENT = 'nimbalyst:workstream-open-browser';

/**
 * Dispatched when a browser session ended in main (agent `close_session`, the
 * idle reaper, or its window closing). A mounted tab strip holding the tab
 * closes it and calls preventDefault.
 */
export const AGENT_BROWSER_CLOSE_EVENT = 'nimbalyst:browser-session-ended';

export interface AgentBrowserCloseEventDetail {
  baseUri: string;
}

export interface AgentBrowserTabInfo {
  tabId: string;
  baseUri: string;
  agentSessionId: string | null;
  foreground: boolean;
}

export interface AgentBrowserOpenEventDetail {
  workstreamId: string;
  filePath: string;
  foreground: boolean;
}

/** Extract the query-free `virtual://com.nimbalyst.browser/<tabId>` identity, or null. */
export function virtualBrowserTabBaseUri(filePath: string): string | null {
  if (!filePath.startsWith(VIRTUAL_BROWSER_PREFIX)) return null;
  const q = filePath.indexOf('?');
  const base = q >= 0 ? filePath.slice(0, q) : filePath;
  return base.length > VIRTUAL_BROWSER_PREFIX.length ? base : null;
}

/** True when two paths point to the same virtual browser tab (ignoring query params like foreground=1). */
export function isSameVirtualBrowserTab(a: string, b: string): boolean {
  const baseA = virtualBrowserTabBaseUri(a);
  if (!baseA) return false;
  return baseA === virtualBrowserTabBaseUri(b);
}

/** Parse an agent-opened virtual browser tab URI, or return null for non-agent/non-browser paths. */
export function parseAgentBrowserTabPath(filePath: string): AgentBrowserTabInfo | null {
  const baseUri = virtualBrowserTabBaseUri(filePath);
  if (!baseUri) return null;
  const q = filePath.indexOf('?');
  if (q < 0) return null;
  const params = new URLSearchParams(filePath.slice(q + 1));
  if (params.get('agent') !== '1') return null;
  const tabId = baseUri.slice(VIRTUAL_BROWSER_PREFIX.length);
  const agentSessionId = params.get('session')?.trim() || null;
  const foreground = params.get('foreground') === '1';
  return { tabId, baseUri, agentSessionId, foreground };
}

/**
 * Route an agent-opened browser tab to its owning workstream without changing
 * the user's active mode or selected session.
 */
export function openAgentBrowserTabInWorkstream(
  detail: AgentBrowserOpenEventDetail,
): void {
  const { workstreamId, filePath, foreground } = detail;
  const event = new CustomEvent<AgentBrowserOpenEventDetail>(AGENT_BROWSER_OPEN_EVENT, {
    detail,
    cancelable: true,
  });
  window.dispatchEvent(event);
  if (event.defaultPrevented) {
    if (foreground) {
      store.set(revealWorkstreamEditorAtom, workstreamId);
    }
    return;
  }

  // While this window is still reading the project's saved states, a write
  // to live state would be replaced when the load lands; queue it instead so
  // it is applied on top of the loaded state.
  const loadedProject = getLoadedWorkstreamProject();
  if (loadedProject && isLoadingWorkstreamStates(loadedProject)) {
    applyAppendedWorkstreamResource(
      loadedProject,
      workstreamId,
      filePath,
      virtualBrowserTabBaseUri(filePath) ?? undefined,
    );
    if (foreground) store.set(revealWorkstreamEditorAtom, workstreamId);
    return;
  }

  // Workstream editor strip is not currently mounted (user is in another
  // session or another mode). Seed the tab into persisted workstream state so
  // it appears when the user opens that session.
  const state = store.get(workstreamStateAtom(workstreamId));
  const existing = state.openResources.find((t) =>
    isSameVirtualBrowserTab(t.resource.resourceId, filePath),
  );
  if (existing) {
    if (foreground) {
      store.set(workstreamStateAtom(workstreamId), {
        activeResourceId: existing.resource.resourceId,
      });
      store.set(revealWorkstreamEditorAtom, workstreamId);
    }
    return;
  }

  const nextResources = [...state.openResources, { resource: fileResource(filePath) }];
  store.set(workstreamStateAtom(workstreamId), {
    openResources: nextResources,
    ...(foreground ? { activeResourceId: filePath } : {}),
  });
  if (foreground) {
    store.set(revealWorkstreamEditorAtom, workstreamId);
  }
}

/**
 * Close the tab of a browser session that ended in main, so the tab does not
 * linger and recreate the page when it is next shown. Mounted strips close
 * their own tab; otherwise the tab is dropped from persisted workstream state.
 */
export function closeEndedBrowserSessionTab(browserSessionId: string): void {
  const prefix = 'browser-virtual:';
  if (!browserSessionId.startsWith(prefix)) return;
  const tabId = browserSessionId.slice(prefix.length);
  if (!tabId) return;
  const baseUri = `${VIRTUAL_BROWSER_PREFIX}${tabId}`;
  const event = new CustomEvent<AgentBrowserCloseEventDetail>(AGENT_BROWSER_CLOSE_EVENT, {
    detail: { baseUri },
    cancelable: true,
  });
  window.dispatchEvent(event);
  if (event.defaultPrevented) return;
  dropWorkstreamResources((resourceId) => virtualBrowserTabBaseUri(resourceId) === baseUri);
}

/** Subscribe to main's browser-session end events. Returns an unsubscribe. */
export function initAgentBrowserTabListeners(): () => void {
  const off = window.electronAPI?.on?.(
    'browser-session:destroyed',
    (payload: { sessionId?: string }) => {
      if (typeof payload?.sessionId === 'string') closeEndedBrowserSessionTab(payload.sessionId);
    },
  );
  // A tab main appended to a project's saved state: if that project is
  // loaded here, put it in the live state too so this window's saves keep it.
  const offAppended = window.electronAPI?.on?.(
    'workspace:workstream-resource-appended',
    (payload: { workspacePath?: string; workstreamId?: string; resourceId?: string; matchBaseUri?: string }) => {
      const { workspacePath, workstreamId, resourceId, matchBaseUri } = payload ?? {};
      if (!workspacePath || !workstreamId || !resourceId) return;
      const loaded = getLoadedWorkstreamProject();
      if (!isLoadingWorkstreamStates(workspacePath) && loaded === workspacePath) {
        openAgentBrowserTabInWorkstream({ workstreamId, filePath: resourceId, foreground: false });
        return;
      }
      applyAppendedWorkstreamResource(workspacePath, workstreamId, resourceId, matchBaseUri);
    },
  );
  return () => {
    if (typeof off === 'function') off();
    if (typeof offAppended === 'function') offAppended();
  };
}

/**
 * Place an agent-opened browser tab in the workstream of the agent session
 * that opened it. Main puts that workstream (`ws`) and its project
 * (`project`) in the path. When another project's states are loaded in this
 * window, the tab is written into the owning project's saved state, so it is
 * there when the user switches to that project; nothing on screen changes.
 */
export async function routeAgentBrowserTab(
  filePath: string,
  fallbackWorkstreamId: string,
): Promise<void> {
  const info = parseAgentBrowserTabPath(filePath);
  if (!info) return;
  const q = filePath.indexOf('?');
  const params = new URLSearchParams(q >= 0 ? filePath.slice(q + 1) : '');
  const workstreamId = params.get('ws')?.trim() || fallbackWorkstreamId;
  const projectPath = params.get('project')?.trim() || null;
  const loaded = getLoadedWorkstreamProject();
  if (projectPath && loaded && projectPath !== loaded) {
    await appendResourceToSavedWorkstream(
      projectPath,
      workstreamId,
      filePath,
      virtualBrowserTabBaseUri(filePath) ?? undefined,
    );
    return;
  }
  openAgentBrowserTabInWorkstream({ workstreamId, filePath, foreground: info.foreground });
}
