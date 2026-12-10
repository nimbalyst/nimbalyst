/**
 * BrowserSessionService
 *
 * Main-process owner of native browser surfaces. Each session is backed by a
 * single `WebContentsView` which is attached as a child of a host BrowserWindow.
 * The renderer-side custom editor reserves a rectangle on its tab and asks this
 * service to position the WebContentsView over that rectangle. Bounds, focus,
 * navigation, and screenshot capture all live here -- the renderer never owns
 * the chromium surface directly.
 *
 * Why a host-level primitive instead of an iframe:
 *   - X-Frame-Options / CSP frame-ancestors break iframes for most real sites.
 *   - WebContentsView is a real Chromium browsing context with its own session
 *     partition, so we can run isolated navigation, capture full-page pixels,
 *     and (later) wire devtools without the renderer process being involved.
 *
 * Lifecycle:
 *   createSession() -> view created, navigated to URL (loads in background)
 *   attachToWindow() -> view installed as childView of a BrowserWindow + positioned
 *   setBounds() / detachFromWindow() -> renderer can reflow / unmount as tab changes
 *   destroySession() -> view torn down, webContents closed
 *
 * Coordinate systems: the renderer measures its placeholder in *its own* CSS
 * pixels, which shrink as the host window's zoom factor grows. A
 * WebContentsView is a sibling native view in the window's contentView tree,
 * so `view.setBounds` takes device-independent pixels relative to the window
 * content area and is unaffected by that zoom factor. This service converts
 * between the two (`dip = cssPx * zoomFactor`); callers always pass CSS pixels.
 */

import { WebContentsView, BrowserWindow, session as electronSession } from 'electron';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import { resolve as resolvePath } from 'path';
import { logger } from '../utils/logger';
import { ensureNimPreviewProtocolForSession } from '../protocols/nimPreviewProtocol';
import { PAGE_INFO_SCRIPT } from './browserPageInfoScript';
import { installMicrophoneGate } from '../mediaPermissionGate';

export interface BrowserSessionInitOptions {
  /** Stable session id chosen by the caller. */
  sessionId: string;
  /** Initial URL to load. May be a `nim-preview://`, `http(s)://`, or `about:blank` URL. */
  url: string;
  /**
   * Session partition. When omitted, the session uses its project's on-disk
   * cookie jar (see `workspacePath`), or the in-memory `'preview'` partition
   * when no project is known. Explicit plain names stay in-memory
   * (`browser-<name>`); explicit `persist:` prefixes are preserved as-is.
   */
  partition?: string;
  /**
   * Project the session belongs to. Selects the project's persistent cookie
   * jar when `partition` is omitted, so logins survive restarts without being
   * shared across projects.
   */
  workspacePath?: string;
  /**
   * Exact Chromium partition, used as-is. For recreating a session in the
   * jar of one that already exists (see `getPartitionName`). Wins over
   * `partition` and `workspacePath`.
   */
  partitionName?: string;
  /**
   * Agent-owned headless session. When true the view is never attached to a
   * visible window; hosting it in a hidden off-screen window keeps layout,
   * navigation, CDP screenshots, and DOM interaction working. Used by AI tools
   * that drive a browser without the user opening an editor tab.
   */
  headless?: boolean;
  /**
   * Agent-opened browser tab (`browser.open_session`). Starts parked in the
   * off-screen host window so navigation, screenshots, and CDP input work
   * before the user clicks the tab, re-parks when detached (e.g. tab or
   * session switch), and is reaped after idle inactivity while not visibly
   * attached.
   */
  agentOwned?: boolean;
  /**
   * Workspace window an agent-owned tab belongs to. The session is destroyed
   * when that window closes, even while it is parked off-screen.
   */
  ownerWindow?: BrowserWindow;
  /**
   * Logical viewport for a headless or initially parked agent session, in CSS
   * pixels. Defaults to a desktop preset. Once attached to an editor tab, the
   * size is driven by the editor placeholder's bounds.
   */
  viewport?: { width: number; height: number };
}

/** Default headless viewport when the caller doesn't specify one. */
const DEFAULT_HEADLESS_VIEWPORT = { width: 1280, height: 800 };

/**
 * How long a headless (agent-owned) session may sit unused before we reap it.
 *
 * Agents routinely forget to call `browser.close_session`, and a leaked headless
 * session keeps its WebContentsView and the shared host window alive for the
 * rest of the app run. Reaping idle sessions prevents unbounded memory growth.
 */
const HEADLESS_IDLE_TTL_MS = 5 * 60 * 1000;

/**
 * How long a hidden agent-opened browser tab may sit unused before we reap it.
 * Longer than headless sessions so forms/captchas survive switching away to
 * another session; never reaped while attached to a visible window.
 */
export const AGENT_TAB_IDLE_TTL_MS = 60 * 60 * 1000;

/** How often the reaper checks for idle headless sessions. */
const HEADLESS_REAP_INTERVAL_MS = 60 * 1000;

export interface BrowserSessionBounds {
  /** CSS pixels, relative to the host window's content area. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserNavigationState {
  sessionId: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Populated when the most recent navigation failed. */
  lastError?: { code: number; description: string };
}

interface SessionEntry {
  sessionId: string;
  partitionName: string;
  view: WebContentsView;
  hostWindow: BrowserWindow | null;
  /** Last bounds applied to the view, in device-independent pixels. */
  bounds: BrowserSessionBounds | null;
  /**
   * Last bounds the renderer asked for, in its CSS pixels. Kept so we can
   * re-derive device pixels when the host window's zoom factor changes without
   * waiting for the renderer to re-measure.
   */
  requestedBounds: BrowserSessionBounds | null;
  state: BrowserNavigationState;
  /** Agent-owned session parked in the shared off-screen host window. */
  headless: boolean;
  /** Agent-opened browser tab that parks off-screen when detached. */
  agentOwned: boolean;
  /** Window whose close destroys this agent-owned session, if any. */
  ownerWindowId: number | null;
  /** Normalized project the session was created for, or null for none. */
  ownerProject: string | null;
  /**
   * Set while an editor-backed view is moved into the shared off-screen host
   * window because its placeholder lies entirely outside `hostWindow` (e.g. an
   * editor that HiddenTabManager mounted for an AI tool). `hostWindow` stays the
   * owner so the view returns there once the placeholder is on screen again.
   */
  parkedIn: BrowserWindow | null;
  /** `Date.now()` of the last operation on this session; drives idle reaping. */
  lastUsedAt: number;
}

/** Minimal shape the idle reaper needs; keeps the decision unit-testable. */
export interface ReapCandidate {
  sessionId: string;
  headless: boolean;
  agentOwned?: boolean;
  attachedToVisibleWindow?: boolean;
  lastUsedAt: number;
}

/**
 * Pure-function reaper policy. Returns the ids of headless sessions that have
 * been idle for at least `ttlMs`, plus hidden agent-opened tabs idle for at
 * least `agentTabTtlMs`. Agent tabs currently attached to a visible window and
 * user-owned editor tabs are never reaped.
 */
export function selectIdleHeadlessSessions(
  candidates: ReapCandidate[],
  now: number,
  ttlMs: number,
  agentTabTtlMs: number = AGENT_TAB_IDLE_TTL_MS,
): string[] {
  return candidates
    .filter((c) => {
      if (c.headless) return now - c.lastUsedAt >= ttlMs;
      if (c.agentOwned && !c.attachedToVisibleWindow) {
        return now - c.lastUsedAt >= agentTabTtlMs;
      }
      return false;
    })
    .map((c) => c.sessionId);
}

/**
 * Converts renderer CSS pixels into the device-independent pixels
 * `WebContentsView.setBounds` expects. The host renderer's zoom factor scales
 * its own CSS pixel grid but not the window's content area, so a rect measured
 * at 125% zoom describes a region 1.25x larger (and further from the origin)
 * than its raw numbers suggest.
 */
export function scaleBoundsForZoom(
  bounds: BrowserSessionBounds,
  zoomFactor: number,
): BrowserSessionBounds {
  // A non-finite or non-positive factor means we can't trust the reading;
  // treat it as 1 rather than collapsing the view to nothing.
  const factor = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  if (factor === 1) return bounds;
  return {
    x: bounds.x * factor,
    y: bounds.y * factor,
    width: bounds.width * factor,
    height: bounds.height * factor,
  };
}

/**
 * Pure-function bounds clamper. Exposed for unit tests so we can verify that
 * a negative or oversized rect (which Electron silently accepts) is corrected
 * before we hand it to `view.setBounds`.
 */
export function clampBounds(
  bounds: BrowserSessionBounds,
  container: { width: number; height: number },
): BrowserSessionBounds {
  const x = Math.max(0, Math.floor(bounds.x));
  const y = Math.max(0, Math.floor(bounds.y));
  // Width/height are non-negative integers; if the requested rect extends past
  // the container we clip so we never produce a view with negative dims.
  const width = Math.max(0, Math.min(Math.floor(bounds.width), container.width - x));
  const height = Math.max(0, Math.min(Math.floor(bounds.height), container.height - y));
  return { x, y, width, height };
}

/**
 * True when `bounds` lies entirely above or left of the window's content area,
 * which is where hidden placeholders are parked (HiddenTabManager uses
 * -9999px). `clampBounds` would shift such a rect to the top-left corner and
 * paint the page over the window. A rect past the right or bottom edge needs
 * no special case: `clampBounds` already gives it zero size.
 */
export function liesAboveOrLeftOfWindow(bounds: BrowserSessionBounds): boolean {
  return bounds.x + bounds.width <= 0 || bounds.y + bounds.height <= 0;
}

/**
 * Pure-function URL allow-list. Centralized so the renderer-facing API and the
 * service implementation agree on what counts as a safe URL to navigate to.
 *
 * Allowed schemes:
 *   - `http:` / `https:` (remote pages -- iframe-blocking sites still load here
 *     because WebContentsView is not an iframe).
 *   - `nim-preview:` (workspace-served local HTML).
 *   - `about:blank` (used to clear the view).
 *
 * Explicitly blocked:
 *   - `file:` (workspace HTML must go through `nim-preview:` so we can enforce
 *     workspace scoping in one place).
 *   - `javascript:`, `data:` (XSS surface).
 */
export function isAllowedBrowserUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0) return false;
  if (url === 'about:blank') return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'http:' ||
    parsed.protocol === 'https:' ||
    parsed.protocol === 'nim-preview:'
  );
}

/**
 * The project whose cookie jar a session uses. A worktree path maps to its
 * parent project so a worktree session shares the project's logins. A failed
 * lookup keeps the given path: the jar is then the worktree's own, never
 * another project's.
 */
export async function resolveBrowserJarProject(
  workspacePath: string | undefined,
  lookupWorktreeProject: (path: string) => Promise<string | null | undefined>,
): Promise<string | undefined> {
  const path = workspacePath?.trim();
  if (!path) return undefined;
  try {
    return (await lookupWorktreeProject(path)) || path;
  } catch (err) {
    logger.main.warn(
      `[BrowserSessionService] worktree lookup failed for ${path}: ${(err as Error)?.message}`,
    );
    return path;
  }
}

/** Canonical form of a project path for ownership comparisons, or null for none. */
export function normalizeBrowserProject(project: string | null | undefined): string | null {
  const trimmed = project?.trim();
  return trimmed ? resolvePath(trimmed) : null;
}

/** Parent project of a worktree path, or null when the path is not a worktree. */
export async function lookupWorktreeProjectPath(path: string): Promise<string | null> {
  const { getDatabase } = await import('../database/initialize');
  const { createWorktreeStore } = await import('./WorktreeStore');
  const worktree = await createWorktreeStore(getDatabase()).getByPath(path);
  return worktree?.projectPath ?? null;
}

/**
 * Chromium partition for a session. An explicit `partition` wins. Otherwise a
 * session in a project gets that project's persistent jar, keyed by a hash of
 * the resolved project path, and a session with no project gets the in-memory
 * `browser-preview` partition it always had.
 */
export function resolveBrowserPartitionName(partition?: string, workspacePath?: string): string {
  const normalized = partition?.trim();
  if (normalized) {
    return normalized.startsWith('persist:') ? normalized : `browser-${normalized}`;
  }
  const project = workspacePath?.trim();
  if (project) {
    const key = createHash('sha256').update(resolvePath(project)).digest('hex').slice(0, 16);
    return `persist:browser-project-${key}`;
  }
  return 'browser-preview';
}

/**
 * Input for agent tools goes through the Chrome DevTools Protocol instead of
 * `webContents.sendInputEvent`. Electron documents that `sendInputEvent` needs
 * the window to have OS focus; headless sessions live in a `focusable: false`
 * host window and background tabs never have focus, so keystrokes were dropped
 * and `el.focus()` fired no focus event (editors such as Lexical then ignore
 * input). CDP input does not need window focus, and focus emulation makes the
 * page behave as focused -- the same approach Playwright takes.
 */
type CdpParams = Record<string, unknown>;

/** Bound on one input batch or screenshot attempt. */
const BROWSER_COMMAND_TIMEOUT_MS = 10_000;

/** `Input.dispatchKeyEvent` params that type `text`; `\n` (or `\r\n`) becomes Enter. */
export function keyEventsForText(text: string): CdpParams[] {
  const events: CdpParams[] = [];
  for (const ch of text.replace(/\r\n?/g, '\n')) {
    if (ch === '\n') {
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      events.push({ type: 'keyDown', ...enter, text: '\r', unmodifiedText: '\r' }, { type: 'keyUp', ...enter });
    } else {
      events.push({ type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }, { type: 'keyUp', key: ch });
    }
  }
  return events;
}

/**
 * Select-all + Delete for the focused field. macOS performs editing through
 * commands rather than key bindings, so they are passed explicitly there.
 */
export function clearEventsFor(platform: NodeJS.Platform): CdpParams[] {
  const mac = platform === 'darwin';
  const a = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mac ? 4 : 2 };
  const del = { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 };
  return [
    { type: 'rawKeyDown', ...a, ...(mac ? { commands: ['selectAll'] } : {}) },
    { type: 'keyUp', ...a },
    { type: 'rawKeyDown', ...del, ...(mac ? { commands: ['deleteForward'] } : {}) },
    { type: 'keyUp', ...del },
  ];
}

/** `Input.dispatchMouseEvent` params for a left click at CSS pixel (x, y). */
export function clickEvents(x: number, y: number): CdpParams[] {
  return [
    { type: 'mouseMoved', x, y },
    { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 },
  ];
}

async function withBrowserTimeout<T>(operation: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), BROWSER_COMMAND_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Sends events in order; rejects if the page does not answer in time. */
async function sendCdpInput(dbg: Electron.Debugger, method: string, events: CdpParams[]): Promise<void> {
  await withBrowserTimeout(
    Promise.all(events.map(e => dbg.sendCommand(method, e))),
    `${method} timed out after ${BROWSER_COMMAND_TIMEOUT_MS / 1000}s (is a page dialog open?)`,
  );
}

export class BrowserSessionService extends EventEmitter {
  private static instance: BrowserSessionService | null = null;

  private sessions = new Map<string, SessionEntry>();

  /**
   * Sessions track a single host window only; when that window is destroyed we
   * proactively tear the session down so we don't leak WebContentsView objects.
   * The map of teardown listeners is keyed by window id so we can detach on
   * `detachFromWindow` without leaving stale closures behind.
   */
  private windowCloseListeners = new Map<number, Set<string>>();

  /**
   * Shared host window for headless (agent-owned) sessions and for parked
   * editor-backed views whose placeholder is off screen. Created lazily with
   * `show: false` and never shown (`showInactive()` is never called) so AppKit
   * can never render it over the main window on macOS (#1597). Headless and
   * parked screenshots use CDP `Page.captureScreenshot`. Torn down when the
   * last headless or parked session goes away, or when the idle reaper
   * collects the last leaked headless session.
   */
  private headlessHostWindow: BrowserWindow | null = null;

  /** Interval that reaps idle headless sessions; only runs while any exist. */
  private headlessReapTimer: NodeJS.Timeout | null = null;

  private constructor() {
    super();
  }

  public static getInstance(): BrowserSessionService {
    if (!BrowserSessionService.instance) {
      BrowserSessionService.instance = new BrowserSessionService();
    }
    return BrowserSessionService.instance;
  }

  /**
   * Reset the singleton. Tests only.
   */
  public static __resetForTests(): void {
    if (BrowserSessionService.instance) {
      BrowserSessionService.instance.cleanup();
    }
    BrowserSessionService.instance = null;
  }

  // ============ SESSION LIFECYCLE ============

  public hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** The Chromium partition (cookie jar) a live session uses, or null. */
  public getPartitionName(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.partitionName ?? null;
  }

  /** The project a live session was created for, or null (none, or no such session). */
  public getOwnerProject(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.ownerProject ?? null;
  }

  /** Ids of the live sessions created for `project`; with no project, those created without one. */
  public listSessionsOwnedBy(project: string | undefined): string[] {
    const key = normalizeBrowserProject(project);
    return [...this.sessions.values()].filter((e) => e.ownerProject === key).map((e) => e.sessionId);
  }

  public isHeadlessSession(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.headless === true;
  }

  public listSessions(): string[] {
    return [...this.sessions.keys()];
  }

  public getState(sessionId: string): BrowserNavigationState | null {
    const entry = this.sessions.get(sessionId);
    return entry ? { ...entry.state } : null;
  }

  public createSession(opts: BrowserSessionInitOptions): BrowserNavigationState {
    const existing = this.sessions.get(opts.sessionId);
    if (existing) {
      // Only an explicit partition can conflict. A remounting tab that names
      // its project gets the live session, whose jar was chosen at creation.
      const requestedPartition = opts.partitionName
        ? opts.partitionName
        : opts.partition?.trim()
          ? resolveBrowserPartitionName(opts.partition)
          : existing.partitionName;
      if (existing.partitionName !== requestedPartition) {
        throw new Error(
          `Browser session ${opts.sessionId} already exists with different configuration`,
        );
      }
      // Return the live session even when only the URL differs: an agent may
      // have already navigated a tab before its editor component mounts (or
      // remounts after switching sessions) and calls createSession with the
      // tab's initial URL.
      existing.lastUsedAt = Date.now();
      logger.main.warn(`[BrowserSessionService] Reusing existing session: ${opts.sessionId}`);
      return { ...existing.state };
    }
    if (!isAllowedBrowserUrl(opts.url)) {
      throw new Error(`Disallowed browser URL: ${opts.url}`);
    }

    const partitionName =
      opts.partitionName || resolveBrowserPartitionName(opts.partition, opts.workspacePath);
    const ses = electronSession.fromPartition(partitionName);
    // Belt-and-suspenders with the global session-created hook: browsed web
    // content must remain microphone-denied even after Voice Mode is granted.
    installMicrophoneGate(ses, {
      allowWhenGranted: false,
      label: partitionName,
    });
    // Custom partitions do not inherit the default session's protocol
    // handlers; without this, nim-preview:// is an unknown scheme in the view
    // (issue #612).
    ensureNimPreviewProtocolForSession(ses);
    const headless = opts.headless === true;
    const agentOwned = !headless && opts.agentOwned === true;

    const view = new WebContentsView({
      webPreferences: {
        // No preload script: this view runs untrusted web content. Renderer
        // requests for IPC must go through the host BrowserWindow's preload.
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        session: ses,
      },
    });

    const entry: SessionEntry = {
      sessionId: opts.sessionId,
      partitionName,
      view,
      hostWindow: null,
      bounds: null,
      requestedBounds: null,
      headless,
      agentOwned,
      ownerWindowId: null,
      ownerProject: normalizeBrowserProject(opts.workspacePath),
      parkedIn: null,
      lastUsedAt: Date.now(),
      state: {
        sessionId: opts.sessionId,
        url: opts.url,
        title: '',
        isLoading: true,
        canGoBack: false,
        canGoForward: false,
      },
    };
    this.sessions.set(opts.sessionId, entry);

    this.wireWebContentsEvents(entry);

    if (headless) {
      // Host headless views in a shared hidden BrowserWindow so layout,
      // navigation, CDP screenshots, and input all work with a real viewport
      // without ever ordering a window onto the user's display.
      const vp = opts.viewport ?? DEFAULT_HEADLESS_VIEWPORT;
      const host = this.getOrCreateHeadlessHostWindow(vp);
      this.attachToWindow(opts.sessionId, host, { x: 0, y: 0, width: vp.width, height: vp.height });
      this.startHeadlessReaper();
    } else if (agentOwned) {
      // Park an agent-opened tab off-screen until its editor tab mounts and
      // attaches to the real workspace window, so navigation, screenshots, and
      // CDP input work immediately in the background.
      const vp = opts.viewport ?? DEFAULT_HEADLESS_VIEWPORT;
      this.parkDetachedAgentSession(entry, vp);
      this.startHeadlessReaper();
      if (opts.ownerWindow && !opts.ownerWindow.isDestroyed()) {
        // A parked tab has no host window of its own, so tie its life to the
        // workspace window that opened it.
        entry.ownerWindowId = opts.ownerWindow.id;
        this.installWindowCloseListener(opts.ownerWindow, opts.sessionId);
      }
    }

    // Kick off the initial load. We intentionally do not await -- the renderer
    // will see navigation events via the state-changed signal.
    void view.webContents.loadURL(opts.url).catch((err) => {
      // loadURL rejects on network errors / aborts; the will-fail-load handler
      // also fires, but logging here gives us a single error to grep.
      logger.main.warn(
        `[BrowserSessionService] loadURL failed for ${opts.sessionId}: ${(err as Error)?.message}`,
      );
    });

    logger.main.info(
      `[BrowserSessionService] Created session ${opts.sessionId} url=${opts.url} partition=${partitionName}`,
    );
    return { ...entry.state };
  }

  public destroySession(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;

    const wasParked = entry.parkedIn !== null;
    this.releaseParking(entry);
    if (entry.hostWindow && !entry.hostWindow.isDestroyed()) {
      if (!wasParked) {
        try {
          entry.hostWindow.contentView.removeChildView(entry.view);
        } catch (err) {
          // Throws if the view is not a child; we are tearing down regardless.
          logger.main.debug(
            `[BrowserSessionService] removeChildView during destroy threw for ${sessionId}: ${(err as Error)?.message}`,
          );
        }
      }
      this.removeWindowCloseListener(entry.hostWindow.id, sessionId);
    }

    try {
      // Release the CDP client cdpInput() attached before the renderer goes away.
      const dbg = entry.view.webContents.debugger;
      if (dbg.isAttached()) dbg.detach();
    } catch (err) {
      logger.main.debug(
        `[BrowserSessionService] debugger.detach threw for ${sessionId}: ${(err as Error)?.message}`,
      );
    }

    try {
      // close() on the view's webContents tears down the renderer process.
      entry.view.webContents.close();
    } catch (err) {
      logger.main.debug(
        `[BrowserSessionService] webContents.close threw for ${sessionId}: ${(err as Error)?.message}`,
      );
    }

    if (entry.ownerWindowId !== null) {
      this.removeWindowCloseListener(entry.ownerWindowId, sessionId);
    }
    this.sessions.delete(sessionId);
    this.maybeTeardownHeadlessHost();
    logger.main.info(`[BrowserSessionService] Destroyed session ${sessionId}`);
    // Lets the renderer close the session's tab and the MCP bridge drop its
    // aliases, whichever path ended it (close_session, reaper, window close).
    this.emit('session-destroyed', { sessionId });
  }

  // ============ ATTACH / DETACH ============

  public attachToWindow(
    sessionId: string,
    hostWindow: BrowserWindow,
    bounds: BrowserSessionBounds,
  ): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new Error(`No browser session: ${sessionId}`);
    }
    if (hostWindow.isDestroyed()) {
      throw new Error('Host window is destroyed');
    }

    // If we're already attached to a different window, detach first so we
    // never end up parented in two trees simultaneously.
    if (entry.hostWindow && entry.hostWindow !== hostWindow && !entry.hostWindow.isDestroyed()) {
      if (!entry.parkedIn) {
        try {
          entry.hostWindow.contentView.removeChildView(entry.view);
        } catch {
          // ignore -- detach is best-effort
        }
      }
      if (entry.hostWindow.id !== entry.ownerWindowId) {
        this.removeWindowCloseListener(entry.hostWindow.id, sessionId);
      }
    }

    // A parked view stays off screen until setBounds sees an on-screen rect.
    if (!entry.parkedIn) {
      hostWindow.contentView.addChildView(entry.view);
    }
    entry.hostWindow = hostWindow;
    entry.lastUsedAt = Date.now();
    this.installWindowCloseListener(hostWindow, sessionId);

    this.setBounds(sessionId, bounds);
  }

  public detachFromWindow(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry || !entry.hostWindow) return;
    const wasParked = entry.parkedIn !== null;
    const lastSize = entry.requestedBounds ?? entry.bounds ?? DEFAULT_HEADLESS_VIEWPORT;
    this.releaseParking(entry);
    if (!entry.hostWindow.isDestroyed()) {
      if (!wasParked) {
        try {
          entry.hostWindow.contentView.removeChildView(entry.view);
        } catch (err) {
          logger.main.debug(
            `[BrowserSessionService] detach removeChildView threw for ${sessionId}: ${(err as Error)?.message}`,
          );
        }
      }
      if (entry.hostWindow.id !== entry.ownerWindowId) {
        this.removeWindowCloseListener(entry.hostWindow.id, sessionId);
      }
    }
    entry.hostWindow = null;
    entry.bounds = null;
    entry.requestedBounds = null;
    if (entry.agentOwned && !entry.headless) {
      // Keep an agent-opened tab painting off-screen while hidden or unmounted
      // across tab/session switches so screenshots and CDP input keep working.
      this.parkDetachedAgentSession(entry, {
        width: Math.max(1, Math.floor(lastSize.width)),
        height: Math.max(1, Math.floor(lastSize.height)),
      });
      this.startHeadlessReaper();
      return;
    }
    if (wasParked) this.maybeTeardownHeadlessHost();
  }

  /** `bounds` are the renderer's CSS pixels; see the coordinate note up top. */
  public setBounds(sessionId: string, bounds: BrowserSessionBounds): void {
    const entry = this.sessions.get(sessionId);
    if (!entry || !entry.hostWindow || entry.hostWindow.isDestroyed()) return;

    entry.requestedBounds = bounds;
    const scaled = scaleBoundsForZoom(bounds, entry.hostWindow.webContents.getZoomFactor());
    if (!entry.headless && liesAboveOrLeftOfWindow(scaled)) {
      this.parkOffscreen(entry, scaled);
      return;
    }
    const [containerWidth, containerHeight] = entry.hostWindow.getContentSize();
    const clamped = clampBounds(scaled, { width: containerWidth, height: containerHeight });
    entry.bounds = clamped;
    entry.view.setBounds(clamped);
    if (entry.parkedIn) {
      this.releaseParking(entry);
      entry.hostWindow.contentView.addChildView(entry.view);
      this.maybeTeardownHeadlessHost();
    }
  }

  /**
   * Moves an editor-backed view whose placeholder is entirely off screen into
   * the shared hidden host window. Leaving it in its owner would paint the
   * page over the owner's top-left corner (see `liesAboveOrLeftOfWindow`), while
   * detaching it would leave it without a viewport for layout and AI screenshot
   * capture when HiddenTabManager mounts an editor off screen.
   */
  private parkOffscreen(entry: SessionEntry, scaled: BrowserSessionBounds): void {
    const owner = entry.hostWindow;
    if (!owner) return;
    const size = {
      width: Math.max(1, Math.floor(scaled.width)),
      height: Math.max(1, Math.floor(scaled.height)),
    };
    const host = this.getOrCreateHeadlessHostWindow(size);
    if (entry.parkedIn !== host) {
      if (entry.parkedIn) {
        this.releaseParking(entry);
      } else {
        try {
          owner.contentView.removeChildView(entry.view);
        } catch (err) {
          logger.main.debug(
            `[BrowserSessionService] park removeChildView threw for ${entry.sessionId}: ${(err as Error)?.message}`,
          );
        }
      }
      host.contentView.addChildView(entry.view);
      entry.parkedIn = host;
    }
    entry.bounds = { x: 0, y: 0, ...size };
    entry.view.setBounds(entry.bounds);
  }

  /** Parks a detached agent-owned tab view in the shared off-screen host window. */
  private parkDetachedAgentSession(
    entry: SessionEntry,
    viewport: { width: number; height: number },
  ): void {
    const size = {
      width: Math.max(1, Math.floor(viewport.width)),
      height: Math.max(1, Math.floor(viewport.height)),
    };
    const host = this.getOrCreateHeadlessHostWindow(size);
    if (entry.parkedIn !== host) {
      if (entry.parkedIn) this.releaseParking(entry);
      host.contentView.addChildView(entry.view);
      entry.parkedIn = host;
    }
    entry.bounds = { x: 0, y: 0, ...size };
    entry.requestedBounds = { x: 0, y: 0, ...size };
    entry.view.setBounds(entry.bounds);
  }

  /** Takes a parked view out of the off-screen host; the caller decides where it goes next. */
  private releaseParking(entry: SessionEntry): void {
    const host = entry.parkedIn;
    if (!host) return;
    entry.parkedIn = null;
    if (host.isDestroyed()) return;
    try {
      host.contentView.removeChildView(entry.view);
    } catch (err) {
      logger.main.debug(
        `[BrowserSessionService] unpark removeChildView threw for ${entry.sessionId}: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Re-applies the last requested bounds for every session hosted in `window`.
   *
   * Zooming usually reflows the renderer, so the placeholder re-measures and
   * pushes new bounds on its own -- but that path only fires when the CSS rect
   * actually changes, and it never fires for a session whose renderer is not
   * currently laying out. Called from the View menu's zoom commands so the
   * native view tracks the new factor either way.
   */
  public refreshBoundsForWindow(window: BrowserWindow): void {
    if (window.isDestroyed()) return;
    for (const entry of this.sessions.values()) {
      if (entry.hostWindow !== window || !entry.requestedBounds) continue;
      this.setBounds(entry.sessionId, entry.requestedBounds);
    }
  }

  // ============ NAVIGATION ============

  public navigate(sessionId: string, url: string): void {
    const entry = this.requireEntry(sessionId);
    if (!isAllowedBrowserUrl(url)) {
      throw new Error(`Disallowed browser URL: ${url}`);
    }
    entry.state.lastError = undefined;
    void entry.view.webContents.loadURL(url).catch((err) => {
      logger.main.warn(
        `[BrowserSessionService] navigate loadURL failed for ${sessionId}: ${(err as Error)?.message}`,
      );
    });
  }

  public reload(sessionId: string): void {
    const entry = this.requireEntry(sessionId);
    entry.view.webContents.reload();
  }

  public goBack(sessionId: string): void {
    const entry = this.requireEntry(sessionId);
    // webContents.navigationHistory.goBack was added in Electron 25+, but
    // canGoBack/goBack on webContents itself is the long-standing API.
    if (entry.view.webContents.navigationHistory.canGoBack()) {
      entry.view.webContents.navigationHistory.goBack();
    }
  }

  public goForward(sessionId: string): void {
    const entry = this.requireEntry(sessionId);
    if (entry.view.webContents.navigationHistory.canGoForward()) {
      entry.view.webContents.navigationHistory.goForward();
    }
  }

  // ============ SCREENSHOT ============

  public async captureScreenshot(sessionId: string): Promise<Buffer> {
    const entry = this.requireEntry(sessionId);
    const wc = entry.view.webContents;
    if (!entry.headless && entry.parkedIn == null) return (await wc.capturePage()).toPNG();

    // Hidden views may have no native display surface. Try CDP without enabling input focus.
    try {
      const dbg = this.attachDebugger(entry);
      const shot = await withBrowserTimeout(
        dbg.sendCommand('Page.captureScreenshot', { format: 'png' }),
        'Page.captureScreenshot timed out',
      );
      const png = Buffer.from(shot?.data ?? '', 'base64');
      if (png.length === 0) throw new Error('CDP returned no pixels');
      return png;
    } catch (cdpError) {
      logger.main.warn(`[BrowserSessionService] CDP screenshot failed for ${sessionId}, trying capturePage(): ${cdpError}`);
      try {
        const image = await withBrowserTimeout(wc.capturePage(), 'capturePage timed out');
        const png = image.toPNG();
        if (image.isEmpty() || png.length === 0) throw new Error('capturePage returned no pixels');
        return png;
      } catch (nativeError) {
        throw new Error(`Screenshot failed for ${sessionId}: ${cdpError}; fallback: ${nativeError}`);
      }
    }
  }

  // ============ INTERACTION (agentic control) ============

  /**
   * Run arbitrary JavaScript in the page and return its (serializable) result.
   * `userGesture: true` lets the script do gesture-gated things like focus().
   * This is the powerful, trust-the-agent primitive; the page is whatever the
   * session navigated to, still subject to the URL allow-list.
   */
  public async evaluate(sessionId: string, script: string): Promise<unknown> {
    const entry = this.requireEntry(sessionId);
    await this.cdpInput(entry); // focus() in the script then fires real focus events
    return await entry.view.webContents.executeJavaScript(script, true);
  }

  /**
   * Snapshot of the page for an agent: url, title, a truncated text dump, and an
   * indexed list of interactive elements. Each interactive element is tagged
   * in-page with `data-nim-idx` so a follow-up `click({ index })` can target it
   * without the agent needing CSS selectors.
   *
   * Form-control values are deliberately absent from the result -- see the
   * header of `browserPageInfoScript.ts` for why.
   */
  public async getPageInfo(sessionId: string): Promise<unknown> {
    const entry = this.requireEntry(sessionId);
    return await entry.view.webContents.executeJavaScript(PAGE_INFO_SCRIPT, true);
  }

  /**
   * Resolve an interaction target to a viewport point in CSS pixels, scrolling
   * it into view first. Accepts a CSS selector or a `data-nim-idx` index from a
   * prior getPageInfo(). Returns null if the element can't be found.
   */
  private async resolveTargetPoint(
    entry: SessionEntry,
    target: { selector?: string; index?: number },
  ): Promise<{ x: number; y: number } | null> {
    const locator =
      typeof target.index === 'number'
        ? `document.querySelector('[data-nim-idx="' + ${JSON.stringify(String(target.index))} + '"]')`
        : `document.querySelector(${JSON.stringify(target.selector ?? '')})`;
    const script = `(() => {
      const el = ${locator};
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`;
    const point = (await entry.view.webContents.executeJavaScript(script, true)) as
      | { x: number; y: number }
      | null;
    return point;
  }

  /**
   * Click via real Chromium input events so framework handlers fire. Target can
   * be a selector, a getPageInfo index, or explicit CSS-pixel coordinates.
   */
  public async click(
    sessionId: string,
    target: { selector?: string; index?: number; x?: number; y?: number },
  ): Promise<void> {
    const entry = this.requireEntry(sessionId);
    const dbg = await this.cdpInput(entry);
    let point: { x: number; y: number } | null;
    if (typeof target.x === 'number' && typeof target.y === 'number') {
      point = { x: target.x, y: target.y };
    } else {
      point = await this.resolveTargetPoint(entry, target);
    }
    if (!point) {
      throw new Error('Click target not found');
    }
    const wc = entry.view.webContents;
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    if (dbg) {
      await sendCdpInput(dbg, 'Input.dispatchMouseEvent', clickEvents(x, y));
      return;
    }
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }

  /**
   * Type text into an element. Focuses the target (selector or index), optionally
   * clears it, then sends real character events so controlled inputs (React et al)
   * see genuine input. If no target is given, types into whatever has focus.
   */
  public async type(
    sessionId: string,
    args: { selector?: string; index?: number; text: string; clear?: boolean },
  ): Promise<void> {
    const entry = this.requireEntry(sessionId);
    const wc = entry.view.webContents;
    const dbg = await this.cdpInput(entry);

    if (args.selector !== undefined || typeof args.index === 'number') {
      const locator =
        typeof args.index === 'number'
          ? `document.querySelector('[data-nim-idx="' + ${JSON.stringify(String(args.index))} + '"]')`
          : `document.querySelector(${JSON.stringify(args.selector ?? '')})`;
      const focused = (await wc.executeJavaScript(
        `(() => { const el = ${locator}; if (!el) return false; el.focus(); ${
          args.clear ? "if ('value' in el) el.value = ''; else el.textContent = '';" : ''
        } return true; })()`,
        true,
      )) as boolean;
      if (!focused) {
        throw new Error('Type target not found');
      }
    } else if (args.clear && dbg) {
      await sendCdpInput(dbg, 'Input.dispatchKeyEvent', clearEventsFor(process.platform));
    } else if (args.clear) {
      // Clear the currently-focused field via select-all + delete.
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control', 'meta'] });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control', 'meta'] });
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Delete' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Delete' });
    }

    if (dbg) {
      await sendCdpInput(dbg, 'Input.dispatchKeyEvent', keyEventsForText(args.text));
      return;
    }
    for (const ch of args.text) {
      wc.sendInputEvent({ type: 'char', keyCode: ch });
    }
  }

  /** Scroll the page (or a selector's container) by a delta or to an element. */
  public async scroll(
    sessionId: string,
    args: { selector?: string; index?: number; dx?: number; dy?: number },
  ): Promise<void> {
    const entry = this.requireEntry(sessionId);
    if (args.selector !== undefined || typeof args.index === 'number') {
      await this.resolveTargetPoint(entry, args); // scrollIntoView side effect
      return;
    }
    const dx = Number(args.dx) || 0;
    const dy = Number(args.dy) || 0;
    await entry.view.webContents.executeJavaScript(
      `window.scrollBy(${dx}, ${dy}); true;`,
      true,
    );
  }

  // ============ INTERNAL ============

  private attachDebugger(entry: SessionEntry): Electron.Debugger {
    const dbg = entry.view.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    return dbg;
  }

  /**
   * Attach the debugger once per session and enable focus emulation (idempotent,
   * survives navigation). Returns null when CDP is unavailable -- e.g. DevTools
   * already claimed the debugger -- so callers fall back to `sendInputEvent`.
   */
  private async cdpInput(entry: SessionEntry): Promise<Electron.Debugger | null> {
    try {
      const dbg = this.attachDebugger(entry);
      await sendCdpInput(dbg, 'Emulation.setFocusEmulationEnabled', [{ enabled: true }]);
      return dbg;
    } catch (err) {
      logger.main.warn(
        `[BrowserSessionService] CDP input unavailable for ${entry.sessionId}, using sendInputEvent: ${(err as Error)?.message}`,
      );
      return null;
    }
  }

  /**
   * Lazily create the shared off-screen host window for headless sessions.
   * Sized to fit the largest requested viewport and parked off all displays.
   */
  private getOrCreateHeadlessHostWindow(viewport: { width: number; height: number }): BrowserWindow {
    if (this.headlessHostWindow && !this.headlessHostWindow.isDestroyed()) {
      // Grow the host if a later session needs a bigger viewport.
      const [w, h] = this.headlessHostWindow.getContentSize();
      if (viewport.width > w || viewport.height > h) {
        this.headlessHostWindow.setContentSize(
          Math.max(w, viewport.width),
          Math.max(h, viewport.height),
        );
      }
      return this.headlessHostWindow;
    }

    const win = new BrowserWindow({
      width: viewport.width,
      height: viewport.height,
      // Requested off-display for Windows/Linux. On macOS, AppKit constrains
      // any ordered-in window back onto a real display, so this window is kept
      // permanently hidden (`show: false`, never calling `showInactive()`),
      // eliminating the intermittent macOS overlay bug (#1597).
      x: -32000,
      y: -32000,
      show: false,
      opacity: 0,
      focusable: false,
      skipTaskbar: true,
      frame: false,
    });
    // Defense in depth: never call `showInactive()` or `setAlwaysOnTop()`.
    // Because the window is never ordered onto a display, AppKit can never
    // paint it over the main window and never adds it to the Cmd+` window
    // cycle. Headless and parked views capture screenshots via CDP
    // `Page.captureScreenshot` instead of `capturePage()`.
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    win.setContentSize(viewport.width, viewport.height);

    win.once('closed', () => {
      if (this.headlessHostWindow === win) this.headlessHostWindow = null;
    });

    this.headlessHostWindow = win;
    logger.main.info(
      `[BrowserSessionService] Created headless host window at ${JSON.stringify(win.getBounds())} (hidden, opacity 0)`,
    );
    return win;
  }

  /** Destroy the headless host window once no headless or parked sessions remain. */
  private maybeTeardownHeadlessHost(): void {
    if (!this.headlessHostWindow) return;
    const stillInUse = [...this.sessions.values()].some(
      (e) => e.headless || (e.parkedIn !== null && !e.parkedIn.isDestroyed()),
    );
    if (stillInUse) return;
    this.stopHeadlessReaper();
    if (!this.headlessHostWindow.isDestroyed()) {
      this.headlessHostWindow.destroy();
    }
    this.headlessHostWindow = null;
  }

  /**
   * Start the idle reaper if it isn't already running. Every operation routes
   * through `requireEntry`, which refreshes `lastUsedAt`, so an actively-driven
   * session is never reaped mid-use.
   */
  private startHeadlessReaper(): void {
    if (this.headlessReapTimer) return;
    this.headlessReapTimer = setInterval(() => {
      this.reapIdleHeadlessSessions();
    }, HEADLESS_REAP_INTERVAL_MS);
    // Don't hold the event loop open on our account.
    this.headlessReapTimer.unref?.();
  }

  private stopHeadlessReaper(): void {
    if (!this.headlessReapTimer) return;
    clearInterval(this.headlessReapTimer);
    this.headlessReapTimer = null;
  }

  /** Destroy headless sessions and hidden agent tabs that have gone untouched past their idle TTL. */
  private reapIdleHeadlessSessions(): void {
    const expired = selectIdleHeadlessSessions(
      [...this.sessions.values()].map((e) => ({
        sessionId: e.sessionId,
        headless: e.headless,
        agentOwned: e.agentOwned,
        attachedToVisibleWindow: e.hostWindow !== null && e.parkedIn === null,
        lastUsedAt: e.lastUsedAt,
      })),
      Date.now(),
      HEADLESS_IDLE_TTL_MS,
      AGENT_TAB_IDLE_TTL_MS,
    );
    for (const sessionId of expired) {
      logger.main.info(
        `[BrowserSessionService] Reaping idle agent browser session ${sessionId}`,
      );
      this.destroySession(sessionId);
    }
    if (![...this.sessions.values()].some((e) => e.headless || e.agentOwned)) {
      this.stopHeadlessReaper();
    }
  }

  private requireEntry(sessionId: string): SessionEntry {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new Error(`No browser session: ${sessionId}`);
    }
    // Any operation counts as use and pushes back the idle deadline.
    entry.lastUsedAt = Date.now();
    return entry;
  }

  private wireWebContentsEvents(entry: SessionEntry): void {
    const wc = entry.view.webContents;

    const emitStateChanged = (): void => {
      if (!this.sessions.has(entry.sessionId)) return;
      this.emit('state-changed', { ...entry.state });
    };

    wc.on('did-start-loading', () => {
      entry.state.isLoading = true;
      emitStateChanged();
    });
    wc.on('did-stop-loading', () => {
      entry.state.isLoading = false;
      entry.state.canGoBack = wc.navigationHistory.canGoBack();
      entry.state.canGoForward = wc.navigationHistory.canGoForward();
      emitStateChanged();
    });
    wc.on('did-navigate', (_event, url) => {
      entry.state.url = url;
      entry.state.canGoBack = wc.navigationHistory.canGoBack();
      entry.state.canGoForward = wc.navigationHistory.canGoForward();
      emitStateChanged();
    });
    wc.on('did-navigate-in-page', (_event, url) => {
      entry.state.url = url;
      entry.state.canGoBack = wc.navigationHistory.canGoBack();
      entry.state.canGoForward = wc.navigationHistory.canGoForward();
      emitStateChanged();
    });
    wc.on('page-title-updated', (_event, title) => {
      entry.state.title = title;
      emitStateChanged();
    });
    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // Subframe failures (ads, third-party iframes) shouldn't disturb the
      // editor's surfaced state. Only flag failures of the main document.
      if (!isMainFrame) return;
      // -3 is ERR_ABORTED, which happens for any normal navigation away from a
      // pending load; surfacing it as a "failure" would be misleading.
      if (errorCode === -3) return;
      entry.state.lastError = {
        code: errorCode,
        description: errorDescription || 'Navigation failed',
      };
      entry.state.url = validatedURL || entry.state.url;
      entry.state.isLoading = false;
      emitStateChanged();
    });

    // Open `target=_blank` and any window.open() calls externally rather than
    // in a popup we don't own.
    wc.setWindowOpenHandler(({ url }) => {
      this.emit('external-navigation-requested', { sessionId: entry.sessionId, url });
      return { action: 'deny' };
    });
  }

  private installWindowCloseListener(hostWindow: BrowserWindow, sessionId: string): void {
    const windowId = hostWindow.id;
    let sessionsForWindow = this.windowCloseListeners.get(windowId);
    if (!sessionsForWindow) {
      sessionsForWindow = new Set();
      this.windowCloseListeners.set(windowId, sessionsForWindow);
      hostWindow.once('closed', () => {
        const sessions = this.windowCloseListeners.get(windowId);
        if (!sessions) return;
        for (const id of sessions) {
          // The window is gone; treat as detach + destroy. We can't call
          // contentView.removeChildView because the window is destroyed.
          const entry = this.sessions.get(id);
          if (entry) {
            entry.hostWindow = null;
            entry.bounds = null;
            this.destroySession(id);
          }
        }
        this.windowCloseListeners.delete(windowId);
      });
    }
    sessionsForWindow.add(sessionId);
  }

  private removeWindowCloseListener(windowId: number, sessionId: string): void {
    const sessions = this.windowCloseListeners.get(windowId);
    if (!sessions) return;
    sessions.delete(sessionId);
    if (sessions.size === 0) {
      this.windowCloseListeners.delete(windowId);
    }
  }

  public cleanup(): void {
    this.stopHeadlessReaper();
    for (const sessionId of [...this.sessions.keys()]) {
      this.destroySession(sessionId);
    }
    this.windowCloseListeners.clear();
  }
}
