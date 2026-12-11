/**
 * Agent browser tab bridge (issue #1728).
 *
 * Keeps agent browser sessions visible as real Nimbalyst browser tabs inside
 * the calling agent's session strip instead of invisible off-screen windows:
 *
 *  - `browser.open_session` opens a background tab by default (`headless: true`
 *    without `foreground: true` keeps the purely headless path).
 *  - `foreground: true` opens the tab active and reveals the session's editor
 *    pane without stealing the user's current mode or selected session.
 *  - Self-chosen `sessionId` names (e.g. `"paypal-connect"`) act as per-agent
 *    aliases for the underlying `browser-virtual:<tabId>` session across all
 *    `browser.*` tools.
 *  - Calling `open_session({ sessionId, foreground: true })` on an existing
 *    headless session promotes it to a tab at its current URL in the same
 *    cookie jar and closes the old headless session.
 */

import { createHash, randomUUID } from 'crypto';
import type { BrowserWindow } from 'electron';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import {
  BrowserSessionService,
  lookupWorktreeProjectPath,
  normalizeBrowserProject,
  resolveBrowserJarProject,
  type BrowserNavigationState,
} from '../../services/BrowserSessionService';

export const AGENT_BROWSER_VIRTUAL_PREFIX = 'virtual://com.nimbalyst.browser/';

const BROWSER_EXTENSION_ID = 'com.nimbalyst.browser';

/**
 * Whether core may take over this tool call (open it as a tab, resolve its
 * session alias). Only the browser extension's own `browser.*` tools qualify:
 * matching on the name alone would also rewrite the arguments of another
 * extension's tool that happens to be named `browser.*`.
 */
export function isBrowserExtensionTool(tool: { name: string; extensionId?: string }): boolean {
  return tool.extensionId === BROWSER_EXTENSION_ID && tool.name.startsWith('browser.');
}

interface AgentBrowserTabMeta {
  tabId: string;
  title: string;
  agentSessionId?: string;
}

const NO_SESSION_ALIAS_BUCKET = '__no_session__';

/** Per-agent-session alias -> real BrowserSessionService sessionId. */
const aliasesByAgentSession = new Map<string, Map<string, string>>();

/** Metadata for live agent-opened browser tabs, keyed by real sessionId. */
const tabMetaByRealSessionId = new Map<string, AgentBrowserTabMeta>();

function aliasBucket(agentSessionId?: string): string {
  return agentSessionId?.trim() || NO_SESSION_ALIAS_BUCKET;
}

function getOrCreateBucket(agentSessionId?: string): Map<string, string> {
  const key = aliasBucket(agentSessionId);
  let bucket = aliasesByAgentSession.get(key);
  if (!bucket) {
    bucket = new Map();
    aliasesByAgentSession.set(key, bucket);
  }
  return bucket;
}

/** Resolve an agent-chosen session alias to its backing BrowserSessionService id. */
export function resolveBrowserAlias(agentSessionId: string | undefined, sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) return trimmed;
  // Aliases are scoped to the agent session that chose them. Calls with no
  // agent session share one bucket that sessioned calls never fall back to,
  // so one agent's name cannot steer another agent into its page.
  return aliasesByAgentSession.get(aliasBucket(agentSessionId))?.get(trimmed) ?? trimmed;
}

/** Remove an alias and any tab metadata when a browser session is closed. */
export function forgetBrowserAlias(agentSessionId: string | undefined, sessionId: string): void {
  const trimmed = sessionId.trim();
  if (!trimmed) return;
  const bucket = aliasesByAgentSession.get(aliasBucket(agentSessionId));
  const resolved = bucket?.get(trimmed) ?? trimmed;
  bucket?.delete(trimmed);
  if (bucket) {
    for (const [alias, realId] of bucket.entries()) {
      if (realId === resolved) bucket.delete(alias);
    }
    if (bucket.size === 0) aliasesByAgentSession.delete(aliasBucket(agentSessionId));
  }
  tabMetaByRealSessionId.delete(resolved);
}

/** Drop the tab metadata and every alias that points at an ended session. */
export function forgetBrowserSession(realSessionId: string): void {
  tabMetaByRealSessionId.delete(realSessionId);
  for (const [bucketKey, bucket] of aliasesByAgentSession) {
    for (const [alias, realId] of bucket) {
      if (realId === realSessionId) bucket.delete(alias);
    }
    if (bucket.size === 0) aliasesByAgentSession.delete(bucketKey);
  }
}

/** Format the tab title shown in the tab bar: `<session title> · <host>`. */
export function formatAgentBrowserTabTitle(sessionTitle: string | undefined, url: string): string {
  const cleanTitle = (sessionTitle ?? '').replace(/\s+/g, ' ').trim();
  const shortTitle = cleanTitle.length > 32 ? `${cleanTitle.slice(0, 31).trimEnd()}…` : cleanTitle;
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    host = '';
  }
  if (shortTitle && host) return `${shortTitle} · ${host}`;
  if (host) return `Agent · ${host}`;
  return shortTitle || 'Agent Browser';
}

export function buildAgentBrowserTabPath(opts: {
  tabId: string;
  url: string;
  title: string;
  agentSessionId?: string;
  foreground?: boolean;
  /** Root workstream whose editor strip owns the tab. */
  workstreamId?: string;
  /** Project whose saved state records the tab. */
  projectPath?: string;
}): string {
  const params = new URLSearchParams();
  params.set('url', opts.url);
  params.set('title', opts.title);
  params.set('agent', '1');
  if (opts.agentSessionId) params.set('session', opts.agentSessionId);
  if (opts.foreground) params.set('foreground', '1');
  if (opts.workstreamId) params.set('ws', opts.workstreamId);
  if (opts.projectPath) params.set('project', opts.projectPath);
  return `${AGENT_BROWSER_VIRTUAL_PREFIX}${opts.tabId}?${params.toString()}`;
}

export interface AgentBrowserOpenDeps {
  service?: Pick<
    BrowserSessionService,
    | 'hasSession'
    | 'isHeadlessSession'
    | 'getState'
    | 'getPartitionName'
    | 'getOwnerProject'
    | 'listSessionsOwnedBy'
    | 'createSession'
    | 'destroySession'
  >;
  getSessionTitle?: (agentSessionId: string) => Promise<string | undefined>;
  generateTabId?: () => string;
  lookupWorktreeProject?: (path: string) => Promise<string | null | undefined>;
  getSession?: (sessionId: string) => Promise<AgentTabSessionRow | null | undefined>;
  /** The window rail's own spelling of a project path (symlink and case aware), when a window has it. */
  railProjectPath?: (projectPath: string) => Promise<string | undefined>;
}

async function defaultRailProjectPath(projectPath: string): Promise<string | undefined> {
  const { findWorkspaceWindowMatch } = await import('../../window/WindowManager');
  return findWorkspaceWindowMatch(projectPath)?.matchedPath;
}

export interface AgentTabSessionRow {
  id: string;
  parentSessionId?: string | null;
  sessionType?: string;
  worktreeId?: string | null;
  workspacePath?: string;
}

/**
 * The workstream strip and project a new agent tab belongs to: the opening
 * session's root workstream (same rule as the session tree: stop at a blitz
 * parent or a worktree boundary) and that session's project, so the tab is
 * recorded in the right project's saved state whichever project is on screen.
 */
export async function resolveAgentTabOwner(
  agentSessionId: string | undefined,
  callerWorkspacePath: string | undefined,
  deps?: Pick<AgentBrowserOpenDeps, 'getSession' | 'lookupWorktreeProject' | 'railProjectPath'>,
): Promise<{ workstreamId?: string; projectPath?: string }> {
  const getSession =
    deps?.getSession ??
    (async (id: string) => (await AISessionsRepository.get(id)) as AgentTabSessionRow | null);
  const lookup = deps?.lookupWorktreeProject ?? lookupWorktreeProjectPath;
  if (!agentSessionId) {
    return { projectPath: await resolveBrowserJarProject(callerWorkspacePath, lookup) };
  }
  let rootId = agentSessionId;
  let sessionProject: string | undefined;
  try {
    let row = await getSession(agentSessionId);
    sessionProject = row?.workspacePath;
    const seen = new Set<string>([agentSessionId]);
    while (row?.parentSessionId && !seen.has(row.parentSessionId) && seen.size < 50) {
      const parent = await getSession(row.parentSessionId);
      if (!parent || parent.sessionType === 'blitz') break;
      if ((row.worktreeId ?? null) !== (parent.worktreeId ?? null)) break;
      seen.add(parent.id);
      rootId = parent.id;
      sessionProject = sessionProject || parent.workspacePath;
      row = parent;
    }
  } catch {
    // Unknown session: the tab goes to a workstream keyed by the session id.
  }
  const projectPath = await resolveBrowserJarProject(sessionProject || callerWorkspacePath, lookup);
  // The renderer compares this with the project path it loaded, which is the
  // window rail's spelling; use that spelling when a window has the project.
  let railPath: string | undefined;
  if (projectPath) {
    try {
      railPath = await (deps?.railProjectPath ?? defaultRailProjectPath)(projectPath);
    } catch {
      railPath = undefined;
    }
  }
  return { workstreamId: rootId, projectPath: railPath || projectPath };
}

export interface AgentBrowserOpenResult {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
}

function formatOpenResult(returnedSessionId: string, state: BrowserNavigationState): AgentBrowserOpenResult {
  const data = { sessionId: returnedSessionId, state };
  return {
    content: [
      {
        type: 'text',
        text: `Opened browser session ${returnedSessionId}\n\nData: ${JSON.stringify(data, null, 2)}`,
      },
    ],
    isError: false,
  };
}

function formatErrorResult(message: string): AgentBrowserOpenResult {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

async function lookupSessionTitle(
  agentSessionId: string | undefined,
  deps?: AgentBrowserOpenDeps,
): Promise<string | undefined> {
  if (!agentSessionId) return undefined;
  if (deps?.getSessionTitle) {
    return deps.getSessionTitle(agentSessionId);
  }
  try {
    const session = await AISessionsRepository.get(agentSessionId);
    return session?.title || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Real id of an agent's named headless session. Names are scoped per project
 * (worktrees map to their project), so agents in one project share a name and
 * agents in another project get their own session for the same name.
 */
export function headlessSessionIdFor(project: string | undefined, name: string): string {
  const normalized = normalizeBrowserProject(project);
  const key = normalized
    ? createHash('sha256').update(normalized).digest('hex').slice(0, 16)
    : 'none';
  return `agent-headless:${key}:${name}`;
}

type ScopingService = Pick<BrowserSessionService, 'hasSession' | 'getOwnerProject' | 'listSessionsOwnedBy'>;

/**
 * Resolve the session an agent's reference names, looking only within the
 * agent's project: its own tab aliases, then its project's headless names,
 * then the id as given. `foreign` is true when that names a live session of
 * another project (or a project's session for a caller with none).
 */
function resolveScopedSessionId(
  service: ScopingService,
  agentSessionId: string | undefined,
  project: string | undefined,
  ref: string,
): { id: string; foreign: boolean } {
  const alias = resolveBrowserAlias(agentSessionId, ref);
  let id = ref;
  if (alias !== ref && service.hasSession(alias)) {
    id = alias;
  } else {
    const scoped = headlessSessionIdFor(project, ref);
    if (service.hasSession(scoped)) id = scoped;
  }
  const foreign =
    service.hasSession(id) && service.getOwnerProject(id) !== normalizeBrowserProject(project);
  return { id, foreign };
}

/** Tools that read `sessionId` with `String(...)` rather than only as a string. */
const SESSION_ID_COERCING_TOOLS = new Set(['browser.close_session']);

/** Tools that never act on the editor of a document, so a missing `sessionId` needs no document check. */
const DOCUMENT_FREE_TOOLS = new Set([
  'browser.open_session',
  'browser.open_local_preview',
  'browser.list_sessions',
  'browser.close_session',
]);

/**
 * Keep an agent's browser tool call inside the agent's own project.
 *
 * Arguments are normalized once, the way the tool reads them, and the
 * normalized value is what goes on, so the check and the tool see one id:
 * `sessionId` is a string or absent (`close_session` coerces it with
 * `String`, the other tools ignore a non-string one), and `filePath` is a
 * string. Then: a session id that names another project's session is refused
 * as not found; with no session id, an agent browser tab the tool would
 * resolve to (`filePath`, else the agent's active document) must be the
 * caller's own, or it is refused;
 * `list_sessions` lists only the project's sessions; a named headless
 * `open_session` is given the project's id for that name.
 */
export async function scopeAgentBrowserToolCall(opts: {
  toolName: string;
  args: Record<string, unknown>;
  agentSessionId?: string;
  workspacePath?: string;
  /** The agent's active document, which the tool targets when no filePath is given. */
  activeFilePath?: string;
  deps?: Pick<AgentBrowserOpenDeps, 'lookupWorktreeProject'> & { service?: ScopingService };
}): Promise<{ args: Record<string, unknown> } | { result: AgentBrowserOpenResult }> {
  const { toolName, agentSessionId, deps } = opts;
  const service = deps?.service ?? BrowserSessionService.getInstance();
  const project = await resolveBrowserJarProject(
    opts.workspacePath,
    deps?.lookupWorktreeProject ?? lookupWorktreeProjectPath,
  );

  if (toolName === 'browser.list_sessions') {
    const data = { sessionIds: service.listSessionsOwnedBy(project) };
    return {
      result: {
        content: [{ type: 'text', text: `Browser sessions\n\nData: ${JSON.stringify(data, null, 2)}` }],
        isError: false,
      },
    };
  }

  const args: Record<string, unknown> = { ...opts.args };
  if ('sessionId' in args && typeof args.sessionId !== 'string') {
    if (SESSION_ID_COERCING_TOOLS.has(toolName)) {
      args.sessionId = String(args.sessionId ?? '');
    } else {
      delete args.sessionId;
    }
  }
  if ('filePath' in args && args.filePath !== undefined && typeof args.filePath !== 'string') {
    args.filePath = String(args.filePath ?? '');
  }

  const ref = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';

  if (!ref) {
    if (DOCUMENT_FREE_TOOLS.has(toolName)) return { args };
    const target =
      (typeof args.filePath === 'string' && args.filePath) || opts.activeFilePath || '';
    if (!target) return { args };
    const tabBase = target.startsWith(AGENT_BROWSER_VIRTUAL_PREFIX)
      ? target.slice(AGENT_BROWSER_VIRTUAL_PREFIX.length).split('?')[0]
      : '';
    // Any other document (a .browser.json or .html file anywhere) goes on:
    // which session it reaches is only known once the renderer resolves its
    // editor, and main refuses the tool's call on that session unless this
    // project owns it (`agentSessionRefusal` in BrowserSessionHandlers). A
    // folder test here wrongly refused a user-opened /tmp document whose
    // session this project owns and wrongly allowed a nested project's file.
    if (!tabBase) return { args };
    // An agent tab is refused here as well, before the bridge would mount
    // another project's tab editor to look up its session.
    const sid = `browser-virtual:${tabBase}`;
    const allowed =
      service.hasSession(sid) && service.getOwnerProject(sid) === normalizeBrowserProject(project);
    return allowed ? { args } : { result: formatErrorResult(`No browser session: ${target}`) };
  }

  if (toolName === 'browser.open_session') {
    // A name already resolving to this project's session reuses it;
    // anything else becomes this project's session for that name.
    const { id, foreign } = resolveScopedSessionId(service, agentSessionId, project, ref);
    const ownLive = service.hasSession(id) && !foreign;
    return { args: { ...args, sessionId: ownLive ? id : headlessSessionIdFor(project, ref) } };
  }

  const { id, foreign } = resolveScopedSessionId(service, agentSessionId, project, ref);
  if (foreign) {
    return { result: formatErrorResult(`No browser session: ${ref}`) };
  }
  return { args: { ...args, sessionId: id } };
}

/**
 * Intercept `browser.open_session` to open an agent browser tab in the
 * workspace window. Returns `null` only when the caller explicitly requested
 * `headless: true` without `foreground: true` (handled by the extension's
 * standard headless flow).
 */
export async function handleAgentBrowserOpenSession(opts: {
  args: Record<string, unknown>;
  agentSessionId?: string;
  /** Calling agent's project or worktree; selects the project's cookie jar. */
  workspacePath?: string;
  /** Workspace window the tab opens in; closing it ends the session. */
  targetWindow: BrowserWindow;
  deps?: AgentBrowserOpenDeps;
}): Promise<AgentBrowserOpenResult | null> {
  const { args, agentSessionId, targetWindow, deps } = opts;
  const foreground = args.foreground === true;
  const headless = args.headless === true;

  if (headless && !foreground) {
    return null;
  }
  const owner = await resolveAgentTabOwner(agentSessionId, opts.workspacePath, deps);

  const service = deps?.service ?? BrowserSessionService.getInstance();
  const requestedName = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  const callerProject = await resolveBrowserJarProject(
    opts.workspacePath,
    deps?.lookupWorktreeProject ?? lookupWorktreeProjectPath,
  );
  // The last await. From choosing the session below to acting on it there is
  // none, so the session reused, promoted or destroyed is the one whose owner
  // was just checked; one closed and recreated for another project while this
  // call waited is seen here as that project's (#1728).
  const sessionTitle = await lookupSessionTitle(agentSessionId, deps);
  // Only this project's sessions can be reused or promoted; a name that
  // points at another project's session opens a fresh tab instead.
  const scopedRef = requestedName
    ? resolveScopedSessionId(service, agentSessionId, callerProject, requestedName)
    : null;
  const resolvedId = scopedRef && !scopedRef.foreign ? scopedRef.id : '';
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  const viewport =
    typeof args.width === 'number' && typeof args.height === 'number'
      ? { width: args.width, height: args.height }
      : undefined;

  // Reuse or promote an existing live session referenced by name or real id.
  if (resolvedId && service.hasSession(resolvedId)) {
    const liveState = service.getState(resolvedId);
    if (service.isHeadlessSession(resolvedId) && foreground) {
      // Promote headless -> visible tab at its current URL, in the headless
      // session's own cookie jar so a login made there carries over.
      const promoteUrl = liveState?.url || url;
      if (!promoteUrl) {
        return formatErrorResult('url is required');
      }
      const tabId = deps?.generateTabId ? deps.generateTabId() : `agent-${randomUUID().slice(0, 8)}`;
      const realSessionId = `browser-virtual:${tabId}`;
      const title = formatAgentBrowserTabTitle(sessionTitle, promoteUrl);
      try {
        const state = service.createSession({
          sessionId: realSessionId,
          url: promoteUrl,
          agentOwned: true,
          viewport,
          ownerWindow: targetWindow,
          partitionName: service.getPartitionName(resolvedId) ?? undefined,
          workspacePath: service.getOwnerProject(resolvedId) ?? undefined,
        });
        service.destroySession(resolvedId);
        tabMetaByRealSessionId.set(realSessionId, { tabId, title, agentSessionId });
        if (requestedName) {
          getOrCreateBucket(agentSessionId).set(requestedName, realSessionId);
        }
        const tabPath = buildAgentBrowserTabPath({
          ...owner,
          tabId,
          url: promoteUrl,
          title,
          agentSessionId,
          foreground: true,
        });
        targetWindow.webContents.send('open-workspace-file', tabPath);
        return formatOpenResult(requestedName || realSessionId, state);
      } catch (err) {
        return formatErrorResult(err instanceof Error ? err.message : String(err));
      }
    }

    // Already a live tab session: keep its current page intact. Re-send with
    // foreground=1 when bringing it to the front.
    if (foreground) {
      const existingMeta = tabMetaByRealSessionId.get(resolvedId);
      const tabId =
        existingMeta?.tabId ??
        (resolvedId.startsWith('browser-virtual:')
          ? resolvedId.slice('browser-virtual:'.length)
          : '');
      if (tabId) {
        const currentUrl = liveState?.url || url || 'about:blank';
        const title =
          existingMeta?.title ||
          formatAgentBrowserTabTitle(sessionTitle, currentUrl);
        const tabPath = buildAgentBrowserTabPath({
          ...owner,
          tabId,
          url: currentUrl,
          title,
          agentSessionId: existingMeta?.agentSessionId ?? agentSessionId,
          foreground: true,
        });
        targetWindow.webContents.send('open-workspace-file', tabPath);
      }
    }
    if (liveState) {
      return formatOpenResult(requestedName || resolvedId, liveState);
    }
  }

  // Fresh agent-owned browser tab.
  if (!url) {
    return formatErrorResult('url is required');
  }

  const tabId = deps?.generateTabId ? deps.generateTabId() : `agent-${randomUUID().slice(0, 8)}`;
  const realSessionId = `browser-virtual:${tabId}`;
  const title = formatAgentBrowserTabTitle(sessionTitle, url);

  try {
    const workspacePath = callerProject;
    const state = service.createSession({
      sessionId: realSessionId,
      url,
      agentOwned: true,
      viewport,
      workspacePath,
      ownerWindow: targetWindow,
    });
    tabMetaByRealSessionId.set(realSessionId, { tabId, title, agentSessionId });
    if (requestedName) {
      getOrCreateBucket(agentSessionId).set(requestedName, realSessionId);
    }
    const tabPath = buildAgentBrowserTabPath({
          ...owner,
      tabId,
      url,
      title,
      agentSessionId,
      foreground,
    });
    targetWindow.webContents.send('open-workspace-file', tabPath);
    return formatOpenResult(requestedName || realSessionId, state);
  } catch (err) {
    return formatErrorResult(err instanceof Error ? err.message : String(err));
  }
}

/** Tests only: clear alias and tab-metadata registries. */
export function __resetAgentBrowserTabsForTests(): void {
  aliasesByAgentSession.clear();
  tabMetaByRealSessionId.clear();
}
