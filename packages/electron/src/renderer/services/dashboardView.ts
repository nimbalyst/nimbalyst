/**
 * The renderer half of the isolated dashboard view. Main binds a one-use
 * shell URL to this window, the tab's project and file, and the exact bytes
 * on disk (see `main/protocols/dashboardShell.ts`); this module owns the
 * frame, the host toolbar above it, and the page channel.
 *
 * The iframe is sandboxed with scripts only, so its document lives in an
 * opaque origin with no access to this window, `electronAPI`, storage or the
 * network. Page messages are accepted only when they come from this frame's
 * own window, with origin "null", for the current generation, in the
 * bootstrap's shape; each becomes one main-process call naming the view's
 * handle. Main decides what comes back. Every mount is a new generation: the
 * previous frame is removed and its handle closed before the next one exists.
 */
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DashboardViewHandle, DashboardViewOptions } from '@nimbalyst/runtime';
import {
  DASHBOARD_ACCESS_CHANGED_EVENT,
  DASHBOARD_ACCESS_EVENT,
  DASHBOARD_PAGE_CHANNEL,
  DASHBOARD_REVOKED_EVENT,
  DASHBOARD_SNAPSHOT_EVENT,
  type DashboardAccessState,
  type DashboardReportReview,
  type DashboardViewDisplay,
  type DashboardViewRequest,
} from '../../shared/dashboardView';
import { DashboardAccessBar, type DashboardAccessActions } from '../components/Dashboard/DashboardAccessBar';

export const DASHBOARD_VIEW_FRAME_CLASS = 'dashboard-view-frame';
const MAX_PENDING_READS = 32;
/** Main tracks at most this many aliases per view (DASHBOARD_LIMITS.aliasesPerView). */
const MAX_SUBSCRIBED_ALIASES = 16;
const ALIAS = /^[a-z][a-z0-9_-]{0,31}$/;
const UNAVAILABLE = { status: 'unavailable' } as const;

export interface DashboardViewBridge {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on?(channel: string, listener: (payload: unknown) => void): () => void;
}

export interface DashboardViewHostOptions {
  bridge?: DashboardViewBridge;
  getVisible?: () => boolean;
  subscribeVisibility?: (callback: (visible: boolean) => void) => () => void;
  /** Show how the document changed (its local history). Absent where history is unavailable. */
  viewChanges?: () => void;
}

interface LiveView {
  handle: string;
  onSnapshot(alias: string, snapshot: unknown): void;
  onAccess(state: DashboardAccessState): void;
  onAccessChanged(alias: string, notice: string): void;
  onRevoked(notice: string, remount: boolean): void;
}

const live = new Map<string, LiveView>();
const listening = new WeakSet<object>();

/** One listener per event for the window; dispatched by handle. */
function listen(bridge: DashboardViewBridge): void {
  if (!bridge.on || listening.has(bridge)) return;
  listening.add(bridge);
  bridge.on(DASHBOARD_SNAPSHOT_EVENT, payload => {
    const { handle, alias, snapshot } = (payload ?? {}) as { handle?: string; alias?: string; snapshot?: unknown };
    if (typeof handle === 'string' && typeof alias === 'string') live.get(handle)?.onSnapshot(alias, snapshot);
  });
  bridge.on(DASHBOARD_ACCESS_EVENT, payload => {
    const state = payload as DashboardAccessState | undefined;
    if (state && typeof state.handle === 'string') live.get(state.handle)?.onAccess(state);
  });
  bridge.on(DASHBOARD_ACCESS_CHANGED_EVENT, payload => {
    const { handle, alias, notice } = (payload ?? {}) as { handle?: string; alias?: string; notice?: string };
    if (typeof handle === 'string' && typeof alias === 'string') live.get(handle)?.onAccessChanged(alias, String(notice ?? ''));
  });
  bridge.on(DASHBOARD_REVOKED_EVENT, payload => {
    const { handle, notice, remount } = (payload ?? {}) as { handle?: string; notice?: string; remount?: boolean };
    if (typeof handle === 'string') live.get(handle)?.onRevoked(String(notice ?? ''), remount === true);
  });
}

const mounted = new WeakMap<HTMLElement, DashboardViewHandle>();

export function mountDashboardView(
  container: HTMLElement,
  scope: DashboardViewRequest,
  options: DashboardViewOptions,
  host: DashboardViewHostOptions = {},
): DashboardViewHandle {
  mounted.get(container)?.dispose();
  const bridge = host.bridge ?? (window.electronAPI as unknown as DashboardViewBridge);
  listen(bridge);

  const root = document.createElement('div');
  root.className = 'dashboard-view flex flex-col w-full h-full min-h-0';
  const barHost = document.createElement('div');
  // The toolbar scrolls within at most half the tab, so the page keeps room even when a long
  // review or field list would otherwise fill a narrow tab.
  barHost.className = 'dashboard-view-toolbar shrink-0 max-h-[50%] overflow-y-auto';
  const body = document.createElement('div');
  body.className = 'dashboard-view-body flex-1 min-h-0 relative';
  root.append(barHost, body);
  container.appendChild(root);

  let disposed = false;
  let handle: string | null = null;
  let iframe: HTMLIFrameElement | null = null;
  let access: DashboardAccessState | null = null;
  let notice: string | null = null;
  /** The alias the view notice is about, or null when it is about the whole view. */
  let noticeAlias: string | null = null;
  // The frame was destroyed for lost access and nothing replaced it.
  let closed = false;
  let pendingReads = 0;
  // The page's first messages arrive before the frame's load event; hold them
  // until main has pinned this document.
  let connected: Promise<boolean> = Promise.resolve(false);
  let markConnected: (ok: boolean) => void = () => undefined;
  let subscribed = new Set<string>();
  let bar: Root | null = null;
  let firstReady = true;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });

  const call = <T>(channel: string, ...args: unknown[]) => bridge.invoke(channel, ...args) as Promise<T>;
  const isCurrent = (expected: string) => !disposed && handle === expected;

  const actions: DashboardAccessActions = {
    choose: (alias, prepared = false) => handle ? call<DashboardReportReview | { error: string }>('dashboard:choose-report', handle, alias, prepared)
      : Promise.resolve({ error: 'This dashboard is not open.' }),
    cancelReview: alias => { if (handle) void call('dashboard:cancel-review', handle, alias); },
    grant: async (alias, mode, fields, reviewId) => {
      if (!handle) return;
      const next = await call<DashboardAccessState>('dashboard:grant', handle, alias, { mode, fields, reviewId });
      if (!next || next.handle !== handle) return;
      // A successful grant makes a notice about losing this source, or the whole view, obsolete.
      // Notices about other sources, per-source errors and the host's blocked reason come from main and stay.
      if (notice && (noticeAlias === alias || noticeAlias === null)) {
        notice = null;
        noticeAlias = null;
      }
      setAccess(next);
    },
    refresh: alias => { if (handle) void call('dashboard:refresh', handle, alias); },
    disconnect: alias => {
      const current = handle;
      if (!current) return;
      void call('dashboard:disconnect', current, alias).finally(() => {
        if (!isCurrent(current)) return;
        notice = `Disconnected ${alias}. The page was reloaded without its data.`;
        noticeAlias = alias;
        // Destroy the frame that held the data before mounting a clean one.
        void start();
      });
    },
    reload: () => { if (!disposed) void start(); },
    ...(host.viewChanges ? { viewChanges: host.viewChanges } : {}),
  };

  function render(): void {
    if (disposed) return;
    bar ??= createRoot(barHost);
    bar.render(createElement(DashboardAccessBar, { key: access?.handle, state: access, notice, closed, actions }));
  }

  function setAccess(next: DashboardAccessState): void {
    access = next;
    render();
  }

  function post(message: Record<string, unknown>): void {
    iframe?.contentWindow?.postMessage({ channel: DASHBOARD_PAGE_CHANNEL, ...message }, '*');
  }

  /** Every page-driven dispatch to main goes through here and the pending-read bound. */
  function dispatchRead(current: string, alias: string, done: (snapshot: unknown) => void): void {
    pendingReads++;
    void connected.then(ok => (ok && isCurrent(current) ? call('dashboard:read', current, alias) : UNAVAILABLE))
      .catch(() => UNAVAILABLE).then(snapshot => {
        // A retired frame reset the count; its late replies must not lower the new frame's.
        if (!isCurrent(current)) return;
        pendingReads--;
        done(snapshot ?? UNAVAILABLE);
      });
  }

  const onMessage = (event: MessageEvent) => {
    const current = handle;
    if (!current || !iframe || event.source !== iframe.contentWindow || event.origin !== 'null') return;
    const data = event.data as { channel?: unknown; type?: unknown; id?: unknown; alias?: unknown } | null;
    if (!data || typeof data !== 'object' || data.channel !== DASHBOARD_PAGE_CHANNEL) return;
    const alias = typeof data.alias === 'string' && ALIAS.test(data.alias) ? data.alias : null;
    if (data.type === 'read' && Number.isSafeInteger(data.id)) {
      const id = data.id as number;
      if (!alias || pendingReads >= MAX_PENDING_READS) {
        post({ type: 'result', id, snapshot: UNAVAILABLE });
        return;
      }
      dispatchRead(current, alias, snapshot => post({ type: 'result', id, snapshot }));
    } else if (data.type === 'subscribe' && alias) {
      // One registration per alias, at most as many aliases as main tracks, inside the same bound.
      if (subscribed.has(alias) || subscribed.size >= MAX_SUBSCRIBED_ALIASES || pendingReads >= MAX_PENDING_READS) return;
      subscribed.add(alias);
      // Registers the request with the host; updates arrive as snapshot events.
      dispatchRead(current, alias, () => undefined);
    } else if (data.type === 'unsubscribe' && alias) {
      subscribed.delete(alias);
    }
  };
  window.addEventListener('message', onMessage);

  const view: LiveView = {
    handle: '',
    onSnapshot(alias, snapshot) {
      if (handle && subscribed.has(alias)) post({ type: 'update', alias, snapshot: snapshot ?? UNAVAILABLE });
    },
    onAccess: setAccess,
    // Main already stopped delivery and dropped the grant; retire the frame that held the data.
    onAccessChanged(alias, message) {
      if (!handle) return;
      notice = message || `Access to ${alias} changed. The page was reloaded without its data.`;
      noticeAlias = alias;
      void start();
    },
    // Main already retired the view and dropped its data. Destroy the frame that shows it
    // now; do not mount another until the user asks, since access is gone.
    onRevoked(message, remount) {
      if (!handle) return;
      retireFrame();
      access = null;
      if (remount) {
        // Main already dropped the data; the preview itself needs no access.
        notice = message || 'Access to this dashboard was lost. The page was reloaded without its data.';
        noticeAlias = null;
        render();
        void start();
        return;
      }
      closed = true;
      notice = message || 'Access to this dashboard was lost. The page was closed and its data cleared.';
      noticeAlias = null;
      render();
    },
  };

  function retireFrame(): void {
    if (handle) {
      live.delete(handle);
      void call('dashboard:close', handle);
    }
    handle = null;
    markConnected(false);
    iframe?.remove();
    iframe = null;
    pendingReads = 0;
    subscribed = new Set();
  }

  async function start(): Promise<void> {
    retireFrame();
    const display = await call<DashboardViewDisplay | null>('dashboard:open', { workspacePath: scope.workspacePath, filePath: scope.filePath });
    if (!display) {
      if (firstReady) rejectReady(new Error('This dashboard cannot be previewed here.'));
      else if (closed) render();
      return;
    }
    if (disposed) {
      void call('dashboard:close', display.handle);
      return;
    }
    retireFrame();
    closed = false;
    handle = display.handle;
    live.set(display.handle, view);
    connected = new Promise(resolve => { markConnected = resolve; });
    const frame = document.createElement('iframe');
    frame.className = DASHBOARD_VIEW_FRAME_CLASS;
    frame.title = options.title || 'Dashboard preview';
    frame.setAttribute('sandbox', 'allow-scripts');
    // No feature delegation: the frame gets no camera, clipboard, fullscreen, etc.
    frame.setAttribute('allow', '');
    frame.referrerPolicy = 'no-referrer';
    frame.dataset.dashboardHandle = display.handle;
    Object.assign(frame.style, { width: '100%', height: '100%', border: '0', display: 'block' });
    frame.addEventListener('load', () => {
      const current = display.handle;
      void call<DashboardAccessState | null>('dashboard:connect', current).then(async state => {
        if (!isCurrent(current) || !state) {
          markConnected(false);
          return;
        }
        setAccess(state);
        await call('dashboard:visibility', current, host.getVisible?.() ?? true);
        markConnected(true);
      }, () => markConnected(false));
    }, { once: true });
    frame.src = display.url;
    iframe = frame;
    body.appendChild(frame);
    render();
    if (firstReady) {
      firstReady = false;
      resolveReady();
    }
  }

  const stopVisibility = host.subscribeVisibility?.(visible => {
    if (handle) void call('dashboard:visibility', handle, visible);
  });

  void start().catch((error: unknown) => {
    if (firstReady) rejectReady(error instanceof Error ? error : new Error(String(error)));
  });

  const handleApi: DashboardViewHandle = {
    ready,
    dispose() {
      if (disposed) return;
      retireFrame();
      disposed = true;
      window.removeEventListener('message', onMessage);
      stopVisibility?.();
      const toUnmount = bar;
      bar = null;
      // Unmount after the current React commit; the container belongs to the extension's tree.
      queueMicrotask(() => toUnmount?.unmount());
      root.remove();
      if (mounted.get(container) === handleApi) mounted.delete(container);
    },
  };
  mounted.set(container, handleApi);
  return handleApi;
}
