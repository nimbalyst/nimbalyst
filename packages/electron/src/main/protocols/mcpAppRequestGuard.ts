import { session } from 'electron';
import { defaultSessionRequestGuards } from './defaultSessionRequestGuards';
import { isBlockedMcpAppHost, isPublicMcpAppAddress } from './mcpAppCsp';
import { MCP_APP_SHELL } from './mcpAppNavigation';

const NETWORK_URLS = ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'];
const RETIRED_SHELL_GRACE_MS = 2_000;

interface RemoteShell {
  windowId: number;
  hosts: string[];
  current?: () => boolean;
  expiresAt?: number;
}

interface ProtectedRequest {
  candidates: RemoteShell[];
  attributed: boolean;
  filter: string;
  cancelCheck?: () => void;
}

const shells = new Map<string, RemoteShell>();
const requests = new Map<number, ProtectedRequest>();
const resolving = new Map<string, Promise<boolean>>();
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

function isCurrent(shell: RemoteShell): boolean {
  return shell.current?.() === true;
}

function requestIsCurrent(request: ProtectedRequest): boolean {
  return request.candidates.every(isCurrent);
}

function blocksAddress(hostname: string): boolean | Promise<boolean> {
  if (isBlockedMcpAppHost(hostname)) return true;
  const host = hostname.replace(/^\[|\]$/g, '');
  const existing = resolving.get(host);
  if (existing) return existing;
  // Electron has no connect-time hook. This resolver result cannot be pinned
  // to the subsequent browser request. Share only concurrent checks.
  const check = session.defaultSession.resolveHost(host).then(
    ({ endpoints }) => !endpoints.length || endpoints.some(({ address }) => !isPublicMcpAppAddress(address)),
    () => true,
  ).finally(() => resolving.delete(host));
  resolving.set(host, check);
  return check;
}

function declaringShells(host: string, windowId?: number): RemoteShell[] {
  return [...shells.values()].filter(shell => (windowId === undefined || shell.windowId === windowId) &&
    shell.hosts.some(source => source.startsWith('*.') ? host.endsWith(source.slice(1)) : host === source));
}

function shouldCancel(details: Electron.OnBeforeRequestListenerDetails): boolean | Promise<boolean> {
  const url = new URL(details.url);
  const id = details.id;
  const filter = `${url.protocol}//${url.hostname}/*`;
  let request = requests.get(id);
  if (!request) {
    const source = details.frame?.url;
    const shell = source && shells.get(source);
    if (shell) {
      if (details.webContentsId !== shell.windowId || !isCurrent(shell)) return true;
      request = { candidates: [shell], attributed: true, filter };
    } else {
      if (source?.startsWith(`${MCP_APP_SHELL}?`) && new URL(source).searchParams.get('network') === 'remote') return true;
      const { webContentsId, initiatorOrigin } = details;
      if (source || initiatorOrigin !== 'null') return false;
      // Electron can still report the opaque initiator after the frame host
      // disappears. A window ID narrows the candidate shells when available.
      const candidates = declaringShells(url.hostname, webContentsId);
      if (!candidates.length) return false;
      if (!candidates.every(isCurrent)) return true;
      request = { candidates, attributed: false, filter };
    }
    requests.set(id, request);
    updateListeners();
  } else if (request.filter !== filter) {
    request.filter = filter;
    updateListeners();
  }
  if (!requestIsCurrent(request) || (request.attributed && url.protocol !== 'https:' && url.protocol !== 'wss:')) {
    finishRequest(id);
    return true;
  }
  const blocked = blocksAddress(url.hostname);
  if (typeof blocked === 'boolean') {
    if (blocked) finishRequest(id);
    return blocked;
  }
  const checking = request;
  return new Promise<boolean>(resolve => {
    const settle = (cancel: boolean) => {
      if (requests.get(id) !== checking) return;
      if (cancel || !requestIsCurrent(checking)) {
        finishRequest(id);
      } else {
        checking.cancelCheck = undefined;
        resolve(false);
      }
    };
    checking.cancelCheck = () => resolve(true);
    void blocked.then(settle, () => settle(true));
  });
}

function finishRequest(id: number): void {
  const request = requests.get(id);
  if (!request) return;
  requests.delete(id);
  request.cancelCheck?.();
  updateListeners();
}

function rejectRetired({ id }: { id: number }): boolean {
  const request = requests.get(id);
  if (!request || requestIsCurrent(request)) return false;
  finishRequest(id);
  return true;
}

const guard = 'remote-mcp-app-network';
const setBeforeRequestUrls = defaultSessionRequestGuards.beforeRequest(guard, {
  urls: [],
  matches: url => /^(?:https?|wss?):\/\//.test(url),
  shouldCancel,
});
const setBeforeSendUrls = defaultSessionRequestGuards.beforeSendHeaders(guard, { urls: [], shouldCancel: rejectRetired });
const setHeadersReceivedUrls = defaultSessionRequestGuards.headersReceived(guard, { urls: [], shouldCancel: rejectRetired });
const finished = ({ id }: { id: number }) => finishRequest(id);
const setCompletedUrls = defaultSessionRequestGuards.completed(guard, { urls: [], observe: finished });
const setErrorUrls = defaultSessionRequestGuards.errorOccurred(guard, { urls: [], observe: finished });

function updateListeners(): void {
  setBeforeRequestUrls(shells.size || requests.size ? NETWORK_URLS : []);
  const hosts = [...new Set([...requests.values()].map(request => request.filter))].sort();
  setBeforeSendUrls(hosts);
  setHeadersReceivedUrls(hosts);
  // Electron derives the event URL from its current redirect state. A terminal
  // event can fall outside our network filters after a scheme change. Observe
  // all terminal URLs only while there are requests to release by ID.
  const terminalUrls = hosts.length ? ['<all_urls>'] : [];
  setCompletedUrls(terminalUrls);
  setErrorUrls(terminalUrls);
}

function updateShells(): void {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = undefined;
  const now = Date.now();
  let nextExpiry = Infinity;
  for (const [url, shell] of shells) {
    if (shell.expiresAt === undefined) continue;
    if (shell.expiresAt <= now) shells.delete(url);
    else nextExpiry = Math.min(nextExpiry, shell.expiresAt);
  }
  if (nextExpiry !== Infinity) {
    expiryTimer = setTimeout(updateShells, nextExpiry - now);
    expiryTimer.unref();
  }
  updateListeners();
}

export function watchRemoteMcpAppRequests(
  url: string, windowId: number, sources: readonly string[], current: () => boolean,
): () => void {
  const shell: RemoteShell = { windowId, hosts: sources.map(source => new URL(source).hostname), current };
  shells.set(url, shell);
  updateShells();
  return () => {
    if (shell.expiresAt !== undefined) return;
    shell.expiresAt = Date.now() + RETIRED_SHELL_GRACE_MS;
    shell.current = undefined;
    for (const [id, request] of requests) {
      if (request.cancelCheck && request.candidates.includes(shell)) finishRequest(id);
    }
    updateShells();
  };
}
