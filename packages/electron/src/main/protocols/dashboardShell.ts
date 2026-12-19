/**
 * Isolated dashboard views (`*.dashboard.html`) and their host data channel.
 *
 * A dashboard is ordinary project HTML. The trusted renderer names the tab's
 * file; main resolves the canonical project and file paths, reads the bytes
 * from disk, hashes exactly those bytes, and binds a one-use
 * `nim-preview://dashboard` shell URL to that window, project, file, digest
 * and generation. The bytes are served once to a subframe of the owning
 * window with a host-controlled policy:
 *
 * - `sandbox allow-scripts` keeps the document in an opaque origin with no
 *   same-origin access, forms, popups, downloads or top navigation, even if
 *   the shell URL is opened directly.
 * - The CSP denies every network fetch, nested frame, worker, object, form
 *   target, base override and dynamic evaluation. Only the document's own
 *   inline scripts and styles, and data/blob images, run.
 * - Navigation guards block every navigation the frame starts or receives,
 *   and a request guard cancels any request still attributed to the frame.
 *
 * A host bootstrap script at the start of <head> gives the page
 * `window.nimbalystDashboard` (read and subscribe by alias). The renderer
 * relays its messages after checking they came from this frame's window;
 * here every call checks the sender is the owner's main frame, the view is
 * current, and the frame pinned at connect is still the live document.
 * `dashboards/dashboardViewAccess.ts` decides what a read returns.
 *
 * This shares the MCP App shell's mechanics (one-use admission, opaque origin,
 * request and navigation guards) but has a distinct owner: no conversation,
 * tool call or MCP server identity is involved.
 */
import { createHash, randomUUID } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { app, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from 'electron';
import {
  DASHBOARD_VIEW_HOST,
  DASHBOARD_VIEW_MAX_BYTES,
  DASHBOARD_REVOKED_EVENT,
  DASHBOARD_VIEW_SHELL,
  isDashboardFilePath,
  isDashboardViewUrl,
  type DashboardAccessState,
  type DashboardViewDisplay,
  type DashboardViewRequest,
} from '../../shared/dashboardView';
import { safeHandle } from '../utils/ipcRegistry';
import { defaultSessionRequestGuards } from './defaultSessionRequestGuards';
import { DASHBOARD_UNAVAILABLE, type DashboardSnapshot } from '../dashboards/dashboardAccess';
import type { DashboardGrantStore } from '../dashboards/dashboardGrantStore';
import { withDashboardBootstrap } from '../dashboards/dashboardPageBootstrap';
import { createDashboardAccess, type DashboardReportRead, type DashboardViewAccess } from '../dashboards/dashboardViewAccess';
import type { DashboardCollectorConsent } from '../dashboards/dashboardGrantStore';
import type { CollectorArtifacts, CollectorRunResult, DescribeResult } from '../dashboards/dashboardCollector';

export const DASHBOARD_VIEW_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  "media-src 'none'",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "manifest-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ') + ';';

const PERMISSIONS_POLICY = [
  'camera=()', 'microphone=()', 'geolocation=()', 'clipboard-read=()', 'clipboard-write=()',
  'display-capture=()', 'usb=()', 'serial=()', 'hid=()', 'bluetooth=()', 'payment=()',
].join(', ');

export interface DashboardViewDeps {
  store: () => DashboardGrantStore;
  reportsDirectory?: () => string;
  readReport: (workspacePath: string, path: string) => Promise<DashboardReportRead>;
  chooseReport: (owner: WebContents, alias: string) => Promise<string | null>;
  /** Run Manager targets named by `runTarget` in connections.json. */
  collectors?: {
    describe: (workspacePath: string, runTarget: string) => Promise<DescribeResult>;
    run: (workspacePath: string, consent: DashboardCollectorConsent, signal: AbortSignal) => Promise<CollectorRunResult>;
    scripts: (workspacePath: string, command: string, cwd: string | null) => Promise<CollectorArtifacts>;
  };
  extensionEnabled: () => boolean;
  /** Called after any extension enable/disable write, from any path (Settings, MCP tool). */
  onExtensionSettingsChanged?: (listener: () => void) => void;
  /** The project's own worktree-aware trust check for privileged modules. Absent means trusted. */
  workspaceTrusted?: (workspacePath: string) => Promise<boolean>;
  /** Called after any workspace trust write, for any project. */
  onWorkspaceTrustChanged?: (listener: () => void) => void;
  now?: () => Date;
}

interface DashboardFrame {
  display: DashboardViewDisplay;
  owner: WebContents;
  /** The project path as the window knows it, for the owner lookup. */
  workspacePath: string;
  /** Canonical (realpath) project and document paths. */
  projectPath: string;
  documentPath: string;
  /** Bytes to serve once, then dropped. */
  served: Buffer | null;
  /** SHA-256 of the authored file bytes. Grants bind to it. */
  digest: string;
  generation: number;
  admitResponse: boolean;
  responseServed: boolean;
  pinned?: { frameTreeNodeId: number; routingId: number; processId: number };
  access: DashboardViewAccess;
}

const frames = new Map<string, DashboardFrame>();
let generation = 0;
let ownerForWorkspace: (workspacePath: string) => WebContents | undefined = () => undefined;
let viewDeps: DashboardViewDeps | null = null;
const NETWORK_URLS = ['<all_urls>'];

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

function owns(event: IpcMainInvokeEvent, workspacePath: string): boolean {
  return event.senderFrame === event.sender.mainFrame && ownerForWorkspace(workspacePath) === event.sender;
}

function isCurrent(frame: DashboardFrame): boolean {
  return frames.get(frame.display.handle) === frame && !frame.owner.isDestroyed()
    && ownerForWorkspace(frame.workspacePath) === frame.owner && viewDeps?.extensionEnabled() !== false;
}

/** The pinned document is still this frame's live document in the owner window. */
function isBound(frame: DashboardFrame): boolean {
  const pinned = frame.pinned;
  return !!pinned && isCurrent(frame) && frame.owner.mainFrame.framesInSubtree.some(child =>
    child.url === frame.display.url && child.frameTreeNodeId === pinned.frameTreeNodeId
    && child.routingId === pinned.routingId && child.processId === pinned.processId);
}

/** The owner's main frame calling about its own current view, or undefined. */
function ownedFrame(event: IpcMainInvokeEvent, handle: unknown): DashboardFrame | undefined {
  if (typeof handle !== 'string') return undefined;
  const frame = frames.get(handle);
  if (!frame || frame.owner !== event.sender || event.senderFrame !== event.sender.mainFrame || !isCurrent(frame)) return undefined;
  return frame;
}

function lookup(url: string): DashboardFrame | undefined {
  if (!url.startsWith(`${DASHBOARD_VIEW_SHELL}?`)) return undefined;
  const handle = new URL(url).searchParams.get('handle');
  const frame = handle ? frames.get(handle) : undefined;
  return frame && frame.display.url === url ? frame : undefined;
}

const setNetworkUrls = defaultSessionRequestGuards.beforeRequest('dashboard-view-network', {
  urls: [],
  // Defense in depth behind the CSP: nothing a dashboard document starts may
  // leave the frame, including loopback, workspace preview and asset URLs.
  shouldCancel: details => isDashboardViewUrl(details.frame?.url),
});

function retire(frame: DashboardFrame): void {
  if (frames.get(frame.display.handle) !== frame) return;
  frames.delete(frame.display.handle);
  frame.served = null;
  frame.access.dispose();
  setNetworkUrls(frames.size ? NETWORK_URLS : []);
}

const UNTRUSTED_NOTICE = 'This project is not trusted, so dashboards get no project data. Trust the project to connect sources again.';
const TRUST_REVOKED_NOTICE = 'Project trust was revoked. The page was reloaded without its data.';

/**
 * Trust changed for some project. Each view re-asks the authoritative check for its own
 * workspace (a worktree resolves to its project there). A view that held data is retired
 * and remounted as a disconnected preview; a view with nothing to clear stays, blocked.
 */
async function recheckTrust(): Promise<void> {
  const check = viewDeps?.workspaceTrusted;
  if (!check) return;
  for (const frame of [...frames.values()]) {
    if (await check(frame.workspacePath)) continue;
    if (frames.get(frame.display.handle) !== frame) continue;
    if (!frame.access.holdsAccess()) {
      frame.access.revoke(UNTRUSTED_NOTICE);
      continue;
    }
    const { owner, display } = frame;
    retire(frame);
    if (!owner.isDestroyed()) owner.send(DASHBOARD_REVOKED_EVENT, { handle: display.handle, notice: TRUST_REVOKED_NOTICE, remount: true });
  }
}

const EXTENSION_OFF_NOTICE = 'The Dashboards extension was turned off. The page was closed and its data cleared.';

/**
 * Lost access: retire every live view in main (late results discarded, cached rows
 * dropped) and tell each owner to destroy its frame, so no private rows stay on screen.
 */
function revokeAllViews(notice: string): void {
  for (const frame of [...frames.values()]) {
    const { owner, display } = frame;
    retire(frame);
    if (!owner.isDestroyed()) owner.send(DASHBOARD_REVOKED_EVENT, { handle: display.handle, notice });
  }
}

/** The shell response for a `dashboard` host URL, or null for any other URL. */
export function dashboardShellResponse(url: URL): Response | null {
  if (url.hostname !== DASHBOARD_VIEW_HOST) return null;
  const frame = lookup(url.href);
  if (!frame?.admitResponse || frame.responseServed || !isCurrent(frame)) {
    return new Response('Not found', { status: 404 });
  }
  frame.responseServed = true;
  const body = frame.served;
  frame.served = null;
  if (!body) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(body), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': DASHBOARD_VIEW_CSP,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-DNS-Prefetch-Control': 'off',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': PERMISSIONS_POLICY,
    },
  });
}

function registerNavigationGuard(contents: WebContents): void {
  const isDashboard = (frame: WebFrameMain | null | undefined) => isDashboardViewUrl(frame?.url);
  const block = (event: Electron.Event<{ frame: WebFrameMain | null; initiator?: WebFrameMain | null }>) => {
    // A dashboard frame keeps its shell URL until it navigates, so both its
    // own navigations and any it initiates elsewhere are refused.
    if (isDashboard(event.frame) || isDashboard(event.initiator)) event.preventDefault();
  };
  contents.on('will-frame-navigate', block);
  contents.on('will-redirect', block);
  contents.on('did-start-navigation', (event: Electron.Event<{ isMainFrame: boolean; isSameDocument: boolean }>) => {
    if (!event.isMainFrame || event.isSameDocument) return;
    for (const frame of [...frames.values()]) if (frame.owner === contents) retire(frame);
  });
  contents.once('destroyed', () => {
    for (const frame of [...frames.values()]) if (frame.owner === contents) retire(frame);
  });
}

export function installDashboardNavigationGuard(): void {
  app.on('web-contents-created', (_event, contents) => registerNavigationGuard(contents));
}

async function readDocument(workspacePath: string, filePath: string): Promise<{
  projectPath: string; documentPath: string; bytes: Buffer; text: string;
} | null> {
  if (!isAbsolute(workspacePath) || !isAbsolute(filePath) || filePath.includes('\0')) return null;
  if (!isDashboardFilePath(filePath)) return null;
  const projectPath = await realpath(workspacePath).catch(() => null);
  const documentPath = await realpath(filePath).catch(() => null);
  // The canonical file must be a dashboard inside the canonical project, so a
  // link cannot point the view at another file or outside the project.
  if (!projectPath || !documentPath || !isDashboardFilePath(documentPath) || !inside(projectPath, documentPath)) return null;
  const handle = await open(documentPath, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > DASHBOARD_VIEW_MAX_BYTES) return null;
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const exact = bytes.subarray(0, offset);
    // Serve what was hashed: refuse bytes that would not decode to the same text.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(exact);
    return { projectPath, documentPath, bytes: exact, text };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

function sendIfCurrent(frame: DashboardFrame, channel: string, payload: unknown): void {
  if (isCurrent(frame)) frame.owner.send(channel, payload);
}

/**
 * Nimbalyst wrote this document and its grants now match `digest` (see
 * `dashboards/dashboardWriteAttribution.ts`). A view of those bytes that opened
 * before the grants moved picks them up; views of other bytes are unaffected.
 */
export function reloadDashboardGrants(documentPath: string, digest: string): void {
  for (const frame of [...frames.values()]) {
    if (frame.documentPath !== documentPath || frame.digest !== digest || !isCurrent(frame)) continue;
    void frame.access.reloadSaved().catch(error => console.error('[dashboardShell] reload of carried grants failed:', error));
  }
}

export function registerDashboardViews(resolveOwner: typeof ownerForWorkspace, deps: DashboardViewDeps): void {
  ownerForWorkspace = resolveOwner;
  viewDeps = deps;
  deps.onExtensionSettingsChanged?.(() => {
    if (!deps.extensionEnabled()) revokeAllViews(EXTENSION_OFF_NOTICE);
  });
  deps.onWorkspaceTrustChanged?.(() => {
    void recheckTrust().catch(error => console.error('[dashboardShell] trust recheck failed:', error));
  });
  const shellSource = `nim-preview://${DASHBOARD_VIEW_HOST}/`;
  // Only a subframe of the bound window may load the one-use shell, once.
  defaultSessionRequestGuards.beforeRequest('dashboard-view-shell', {
    urls: [`${shellSource}*`],
    matches: url => url.startsWith(shellSource),
    shouldCancel: details => {
      const frame = lookup(details.url);
      if (!frame || details.webContentsId !== frame.owner.id || details.resourceType !== 'subFrame'
        || frame.admitResponse || !isCurrent(frame)) return true;
      frame.admitResponse = true;
      return false;
    },
  });

  safeHandle('dashboard:open', async (event, request: DashboardViewRequest): Promise<DashboardViewDisplay | null> => {
    const { workspacePath, filePath } = request ?? {} as DashboardViewRequest;
    if (typeof workspacePath !== 'string' || typeof filePath !== 'string' || !owns(event, workspacePath)) return null;
    if (!deps.extensionEnabled()) return null;
    const document = await readDocument(workspacePath, filePath);
    if (!document || !owns(event, workspacePath)) return null;
    const handle = randomUUID();
    const display = { handle, url: `${DASHBOARD_VIEW_SHELL}?handle=${handle}` };
    const owner = event.sender;
    const digest = createHash('sha256').update(document.bytes).digest('hex');
    const frame: DashboardFrame = {
      display, owner, workspacePath, projectPath: document.projectPath, documentPath: document.documentPath,
      served: Buffer.from(withDashboardBootstrap(document.text), 'utf8'), digest, generation: ++generation,
      admitResponse: false, responseServed: false,
      access: undefined as unknown as DashboardViewAccess,
    };
    frame.access = createDashboardAccess({
      store: deps.store(),
      reportsDirectory: deps.reportsDirectory?.(),
      readReport: path => deps.readReport(workspacePath, path),
      chooseReport: alias => deps.chooseReport(owner, alias),
      ...(deps.collectors ? {
        collectors: {
          describe: (runTarget: string) => deps.collectors!.describe(workspacePath, runTarget),
          run: (consent: DashboardCollectorConsent, signal: AbortSignal) => deps.collectors!.run(workspacePath, consent, signal),
          scripts: (command: string, cwd: string | null) => deps.collectors!.scripts(workspacePath, command, cwd),
        },
      } : {}),
      now: deps.now ?? (() => new Date()),
      blockedReason: async () => {
        if (!deps.extensionEnabled()) return 'The Dashboards extension is turned off.';
        if (deps.workspaceTrusted && !(await deps.workspaceTrusted(workspacePath))) return UNTRUSTED_NOTICE;
        return null;
      },
    }).attach({
      handle,
      doc: { projectPath: document.projectPath, documentPath: document.documentPath, digest },
      isCurrent: () => isCurrent(frame),
      send: (channel, payload) => sendIfCurrent(frame, channel, payload),
    });
    frames.set(handle, frame);
    setNetworkUrls(NETWORK_URLS);
    return display;
  });

  // Pin the live document after it loads. Reads need it; a replaced or
  // navigated frame no longer matches.
  safeHandle('dashboard:connect', async (event, handle: unknown): Promise<DashboardAccessState | null> => {
    const frame = ownedFrame(event, handle);
    if (!frame?.responseServed) return null;
    const document = event.sender.mainFrame.framesInSubtree.find(child => child.url === frame.display.url);
    if (!document) return null;
    const pin = { frameTreeNodeId: document.frameTreeNodeId, routingId: document.routingId, processId: document.processId };
    if (frame.pinned && (frame.pinned.frameTreeNodeId !== pin.frameTreeNodeId || frame.pinned.routingId !== pin.routingId
      || frame.pinned.processId !== pin.processId)) return null;
    frame.pinned = pin;
    return frame.access.state();
  });

  safeHandle('dashboard:read', async (event, handle: unknown, alias: unknown): Promise<DashboardSnapshot> => {
    const frame = ownedFrame(event, handle);
    if (!frame || !isBound(frame)) return DASHBOARD_UNAVAILABLE;
    const snapshot = await frame.access.read(alias);
    // Check the owner again before delivery.
    return ownedFrame(event, handle) === frame && isBound(frame) ? snapshot : DASHBOARD_UNAVAILABLE;
  });

  safeHandle('dashboard:access', async (event, handle: unknown) => ownedFrame(event, handle)?.access.state() ?? null);

  safeHandle('dashboard:visibility', (event, handle: unknown, visible: unknown) => {
    ownedFrame(event, handle)?.access.setVisible(visible === true);
  });

  safeHandle('dashboard:choose-report', async (event, handle: unknown, alias: unknown, prepared: unknown) => {
    const frame = ownedFrame(event, handle);
    return frame ? frame.access.choose(alias, prepared === true) : { error: 'This dashboard was closed.' };
  });

  safeHandle('dashboard:cancel-review', (event, handle: unknown, alias: unknown) => {
    ownedFrame(event, handle)?.access.cancelReview(alias);
  });

  safeHandle('dashboard:grant', async (event, handle: unknown, alias: unknown, request: unknown) => {
    const frame = ownedFrame(event, handle);
    if (!frame) throw new Error('This dashboard was closed.');
    const { mode, fields, reviewId } = (request ?? {}) as { mode?: unknown; fields?: unknown; reviewId?: unknown };
    return frame.access.grant(alias, { mode, fields, reviewId });
  });

  safeHandle('dashboard:refresh', async (event, handle: unknown, alias: unknown) => {
    await ownedFrame(event, handle)?.access.refresh(alias);
  });

  safeHandle('dashboard:disconnect', async (event, handle: unknown, alias: unknown) => {
    const frame = ownedFrame(event, handle);
    if (!frame || typeof alias !== 'string') return;
    await frame.access.disconnect(alias);
    // Consent is per document and alias, not per tab: every other live view of the same
    // canonical document (any window, any bytes) loses this source as well.
    const notice = 'This source was disconnected in another view of this dashboard. The page was reloaded without its data.';
    for (const other of [...frames.values()]) {
      if (other === frame || other.projectPath !== frame.projectPath || other.documentPath !== frame.documentPath) continue;
      await other.access.revokeAlias(alias, notice);
    }
  });

  safeHandle('dashboard:close', (event, handle: unknown) => {
    if (typeof handle !== 'string') return;
    const frame = frames.get(handle);
    if (frame && frame.owner === event.sender) retire(frame);
  });
}
