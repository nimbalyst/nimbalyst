import { randomUUID } from 'node:crypto';
import { defaultTreeAdapter, parse } from 'parse5';
import { app, BrowserWindow, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from 'electron';
import { mcpAppRecords, type McpAppRecord } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';
import { cancelMcpAppActions, MCP_APP_MAX_ARGUMENT_BYTES, type McpAppToolCall } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppActions';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server/ProviderFactory';
import type { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { TranscriptMigrationRepository } from '@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository';
import type { McpAppCall, McpAppCallReference, McpAppChange, McpAppData, McpAppDisplay, McpAppTabResult } from '../../shared/mcpAppDisplay';
import { MCP_APP_SESSIONS_ENDED, MCP_APP_THEME_UPDATE, MCP_APP_WHEEL } from '../../shared/mcpAppDisplay';
import { NO_WEBRTC_SCRIPT } from './noWebRtc';
import { safeHandle } from '../utils/ipcRegistry';
import { systemShell } from '../utils/systemShell';
import { onSessionDeleted, onSubtreeArchive } from '../services/sessionHierarchy';
import { onMcpAppMessagesReset } from '../services/ai/mcpAppMessageLimit';
import { defaultSessionRequestGuards } from './defaultSessionRequestGuards';
import { compileMcpAppCsp } from './mcpAppCsp';
import { MCP_APP_HOST, MCP_APP_SHELL, shouldBlockMcpAppNavigation } from './mcpAppNavigation';
import { watchRemoteMcpAppRequests } from './mcpAppRequestGuard';

interface AppFrame {
  display: McpAppDisplay;
  owner: WebContents;
  record: McpAppRecord;
  policy: string;
  colorScheme: 'light' | 'dark';
  admitResponse: boolean;
  responseServed: boolean;
  frameTreeNodeId?: number;
  frameRoutingId?: number;
  frameProcessId?: number;
  actions: AbortController;
  pendingActions: number;
  stopWatchingRequests?: () => void;
}

const frames = new Map<string, AppFrame>();
const schemePlacements = new WeakMap<McpAppRecord, { offset: number; hasScheme: boolean }>();
let ownerForWorkspace: (workspacePath: string) => WebContents | undefined = () => undefined;

function notify(owner: WebContents | undefined, change: McpAppChange): void {
  if (owner && !owner.isDestroyed()) owner.send('mcp-app:changed', change);
}

function endMcpAppSessions(sessionIds: string[]): void {
  if (!sessionIds.length) return;
  for (const sessionId of sessionIds) {
    mcpAppRecords.revokeSession(sessionId);
    cancelMcpAppActions(sessionId);
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(MCP_APP_SESSIONS_ENDED, sessionIds);
  }
}

function owns(event: IpcMainInvokeEvent, workspacePath: string): boolean {
  return event.senderFrame === event.sender.mainFrame
    && ownerForWorkspace(workspacePath) === event.sender;
}

function isCurrent(frame: AppFrame): boolean {
  const { owner, record } = frame;
  return !owner.isDestroyed()
    && ownerForWorkspace(record.workspacePath) === owner
    && mcpAppRecords.get(record.sessionId, record.callId) === record;
}

function retire(frame: AppFrame): void {
  frames.delete(frame.display.handle);
  frame.actions.abort(new Error('MCP App frame was revoked'));
  frame.stopWatchingRequests?.();
}

function matchesCall(record: McpAppRecord, call: McpAppCall): boolean {
  return record.sessionId === call.sessionId && record.callId === call.callId &&
    record.toolName === call.toolName && record.workspacePath === call.workspacePath;
}

function appProvider(sessionId: string) {
  return ProviderFactory.getProvider('claude-code', sessionId) as ClaudeCodeProvider | null;
}

function matchesDocument(frame: AppFrame, child: WebFrameMain): boolean {
  return child.url === frame.display.url && child.frameTreeNodeId === frame.frameTreeNodeId &&
    child.routingId === frame.frameRoutingId && child.processId === frame.frameProcessId;
}

function requireBoundFrame(call: McpAppCall, handle: string): AppFrame {
  const frame = frames.get(handle);
  if (!frame || !call?.workspacePath || !matchesCall(frame.record, call) || frame.frameTreeNodeId === undefined) {
    throw new Error('MCP App frame was revoked');
  }
  return frame;
}

function assertCurrentFrame(event: IpcMainInvokeEvent, frame: AppFrame): void {
  frame.actions.signal.throwIfAborted();
  if (frame.owner !== event.sender || !isCurrent(frame) || event.senderFrame !== event.sender.mainFrame ||
      !event.sender.mainFrame.frames.some(child => matchesDocument(frame, child))) {
    throw new Error('MCP App frame was revoked');
  }
}

/** The trusted renderer relays the RPC, but main owns the grant and document identity. */
export async function runMcpAppFrameAction<T>(event: IpcMainInvokeEvent, call: McpAppCall, handle: string,
  run: (record: McpAppRecord, assertCurrent: () => void, signal: AbortSignal) => Promise<T>): Promise<T> {
  const frame = requireBoundFrame(call, handle);
  const assertCurrent = () => {
    assertCurrentFrame(event, frame);
    if (!appProvider(frame.record.sessionId)?.supportsMcpAppTools()) {
      throw new Error('MCP App actions are unavailable for this session');
    }
  };
  assertCurrent();
  if (frame.pendingActions >= 4) throw new Error('This MCP App has too many pending actions');
  frame.pendingActions++;
  try {
    const value = await run(frame.record, assertCurrent, frame.actions.signal);
    assertCurrent();
    return value;
  } finally {
    frame.pendingActions--;
  }
}

function revoke(frame: AppFrame): void {
  retire(frame);
  notify(frame.owner, { sessionId: frame.record.sessionId, callId: frame.record.callId, handle: frame.display.handle });
}

function lookup(url: string): AppFrame | undefined {
  if (!url.startsWith(`${MCP_APP_SHELL}?`)) return;
  const handle = new URL(url).searchParams.get('handle');
  const frame = handle && frames.get(handle);
  return frame && frame.display.url === url ? frame : undefined;
}

function findSchemePlacement(html: string) {
  const start = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  const document = parse(html.slice(start), { sourceCodeLocationInfo: true });
  const root = document.childNodes.filter(defaultTreeAdapter.isElementNode).find(node => node.tagName === 'html');
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find(node => node.tagName === 'head');
  const hasScheme = head?.childNodes.some(node => defaultTreeAdapter.isElementNode(node) && node.tagName === 'meta' &&
    node.attrs.some(attr => attr.name === 'name' && attr.value.toLowerCase() === 'color-scheme'));
  const doctype = document.childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const offset = start + (head?.sourceCodeLocation?.startTag?.endOffset ??
    root?.sourceCodeLocation?.startTag?.endOffset ??
    doctype?.sourceCodeLocation?.endOffset ?? 0);
  return { offset, hasScheme: hasScheme ?? false };
}

// The frame floats over the transcript rather than inside its scroller, so a
// wheel the app cannot use would stop at the frame. Hand it to the host, which
// scrolls the transcript. Passive and after the app's own handlers.
export const MCP_APP_WHEEL_FORWARDER = `<script>
(() => {
  const scrolls = (el, dy) => {
    for (; el && el.nodeType === 1; el = el.parentElement) {
      if (!/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY) || el.scrollHeight <= el.clientHeight) continue;
      if (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
    }
    const root = document.scrollingElement;
    return !!root && (dy < 0 ? root.scrollTop > 0 : root.scrollTop + root.clientHeight < root.scrollHeight - 1);
  };
  window.addEventListener('wheel', event => {
    if (event.defaultPrevented || event.ctrlKey || !event.deltaY || scrolls(event.target, event.deltaY)) return;
    window.parent.postMessage({ type: '${MCP_APP_WHEEL}', deltaY: event.deltaY, deltaMode: event.deltaMode }, '*');
  }, { passive: true });
})();
</script>`;

function withHostColorScheme(record: McpAppRecord, colorScheme: 'light' | 'dark'): string {
  const html = record.html;
  let placement = schemePlacements.get(record);
  if (!placement) {
    placement = findSchemePlacement(html);
    schemePlacements.set(record, placement);
  }
  const { offset, hasScheme } = placement;
  if (hasScheme) return html.slice(0, offset) + NO_WEBRTC_SCRIPT + MCP_APP_WHEEL_FORWARDER + html.slice(offset);

  // Keep the original markup intact and update only the host's metadata.
  // Opaque sandboxed documents cannot read the embedding page's theme.
  const declaration = `<meta name="color-scheme" content="${colorScheme}"><script>
(() => {
  const scheme = document.currentScript.previousElementSibling;
  window.addEventListener('message', ({ source, data }) => {
    if (source === window.parent && data?.type === '${MCP_APP_THEME_UPDATE}' &&
        (data.theme === 'light' || data.theme === 'dark')) scheme.content = data.theme;
  });
})();
</script>`;
  return html.slice(0, offset) + NO_WEBRTC_SCRIPT + declaration + MCP_APP_WHEEL_FORWARDER + html.slice(offset);
}

export function mcpAppShellResponse(url: URL): Response | null {
  if (url.hostname !== MCP_APP_HOST) return null;
  const frame = lookup(url.href);
  if (!frame?.admitResponse || frame.responseServed || !isCurrent(frame)) {
    return new Response('Not found', { status: 404 });
  }
  frame.responseServed = true;
  if (frame.record.serverTransport === 'remote') {
    frame.stopWatchingRequests = watchRemoteMcpAppRequests(url.href, frame.owner.id,
      [...frame.display.connectDomains, ...frame.display.resourceDomains],
      () => frames.get(frame.display.handle) === frame && isCurrent(frame));
  }
  return new Response(withHostColorScheme(frame.record, frame.colorScheme), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': frame.policy,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-DNS-Prefetch-Control': 'off',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()',
    },
  });
}

function registerNavigationGuard(contents: WebContents): void {
  // Frame identities survive cross-document navigations. Also check the source
  // URL so an app can't initiate navigation of another frame or its parent.
  const bound = (frame: WebFrameMain | null | undefined) => {
    if (!frame) return undefined;
    return lookup(frame.url) ?? [...frames.values()].find(appFrame =>
      appFrame.owner === contents && appFrame.frameTreeNodeId === frame.frameTreeNodeId);
  };
  const block = (event: Electron.Event<{
    frame: WebFrameMain | null;
    initiator?: WebFrameMain | null;
  }>) => {
    const frame = bound(event.frame) ?? bound(event.initiator);
    if (!shouldBlockMcpAppNavigation(event, !!frame)) return;
    event.preventDefault();
    if (frame) {
      mcpAppRecords.forget(frame.record);
    }
  };
  contents.on('will-frame-navigate', block);
  contents.on('will-redirect', block);
  contents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) {
      for (const frame of frames.values()) if (frame.owner === contents) revoke(frame);
    }
  });
  contents.on('did-navigate-in-page', (_event, _url, main, processId, routingId) => {
    if (main) return;
    const frame = contents.mainFrame.framesInSubtree.find(candidate =>
      candidate.processId === processId && candidate.routingId === routingId);
    const appFrame = bound(frame);
    if (appFrame) mcpAppRecords.forget(appFrame.record);
  });
  contents.once('destroyed', () => {
    for (const frame of frames.values()) if (frame.owner === contents) retire(frame);
  });
}

export function installMcpAppNavigationGuard(): void {
  app.on('web-contents-created', (_event, contents) => registerNavigationGuard(contents));
}

export function registerMcpAppDisplay(resolveOwner: typeof ownerForWorkspace): void {
  // Only the bound window may navigate an iframe to this one-use shell.
  // In particular, a renderer fetch, main-frame navigation, or second load
  // must never receive the app document.
  const shellSource = `nim-preview://${MCP_APP_HOST}/`;
  defaultSessionRequestGuards.beforeRequest('mcp-app-shell', {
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
  ownerForWorkspace = resolveOwner;
  onMcpAppMessagesReset(sessionId => {
    const owners = new Set([...frames.values()].filter(frame => frame.record.sessionId === sessionId).map(frame => frame.owner));
    for (const owner of owners) {
      if (!owner.isDestroyed()) owner.send('mcp-app:message-limit', { sessionId });
    }
  });
  onSubtreeArchive(async (sessionIds, archived) => {
    if (archived) endMcpAppSessions(sessionIds);
  });
  onSessionDeleted(sessionId => endMcpAppSessions([sessionId]));

  mcpAppRecords.subscribe(({ workspacePath, sessionId, callId }, record) => {
    if (!record) {
      for (const frame of frames.values()) {
        if (frame.record.sessionId === sessionId && frame.record.callId === callId) revoke(frame);
      }
    }
    notify(ownerForWorkspace(workspacePath), { sessionId, callId });
  });

  safeHandle('mcp-app:tab-result', async (event, workspacePath: string, call: McpAppCallReference): Promise<McpAppTabResult | null> => {
    if (typeof workspacePath !== 'string' || !workspacePath || !owns(event, workspacePath) ||
        typeof call?.sessionId !== 'string' || !call.sessionId || typeof call.callId !== 'string' || !call.callId) return null;
    const session = await AISessionsRepository.get(call.sessionId);
    if (session?.workspacePath !== workspacePath || session.provider !== 'claude-code') return null;
    const tool = await TranscriptMigrationRepository.getService()
      .findToolCallByProviderId(call.sessionId, call.callId, session.provider);
    if (!tool || !owns(event, workspacePath)) return null;
    const { mcpServer, result } = tool.payload;
    return {
      serverName: typeof mcpServer === 'string' ? mcpServer : null,
      resultText: typeof result === 'string' ? result : null,
    };
  });

  safeHandle('mcp-app:open', (event, call: McpAppCall, theme?: unknown): McpAppDisplay | null => {
    if (!call || !call.workspacePath || !call.sessionId || !call.callId || !call.toolName) return null;
    if (!owns(event, call.workspacePath)) return null;
    const record = mcpAppRecords.get(call.sessionId, call.callId);
    if (!record || record.workspacePath !== call.workspacePath || record.toolName !== call.toolName) return null;
    const existing = [...frames.values()].find(frame => frame.record === record);
    if (existing) {
      if (existing.owner === event.sender) return existing.display;
      revoke(existing);
    }
    const handle = randomUUID();
    const { header, ...domains } = compileMcpAppCsp(record.csp, record.serverTransport);
    const display = {
      handle, url: `${MCP_APP_SHELL}?handle=${handle}${record.serverTransport === 'remote' ? '&network=remote' : ''}`,
      serverName: record.serverName,
      serverLabel: record.serverLabel, serverSource: record.serverSource, ...domains,
      serverTools: appProvider(record.sessionId)?.supportsMcpAppTools() === true,
    };
    frames.set(handle, { display, record, owner: event.sender, policy: header, colorScheme: theme === 'dark' ? 'dark' : 'light', admitResponse: false,
      responseServed: false, actions: new AbortController(), pendingActions: 0 });
    return display;
  });

  safeHandle('mcp-app:connect', (event, call: McpAppCall, handle: string): McpAppData | null => {
    if (!call?.workspacePath || !owns(event, call.workspacePath)) return null;
    const frame = frames.get(handle);
    if (!frame?.responseServed || frame.owner !== event.sender || !isCurrent(frame)) return null;
    const { record } = frame;
    if (!matchesCall(record, call)) return null;
    const document = event.sender.mainFrame.frames.find(child => child.url === frame.display.url);
    if (!document || (frame.frameTreeNodeId !== undefined && !matchesDocument(frame, document))) return null;
    frame.frameTreeNodeId = document.frameTreeNodeId;
    frame.frameRoutingId = document.routingId;
    frame.frameProcessId = document.processId;
    return { input: record.input, result: record.result };
  });

  safeHandle('mcp-app:call-tool', (event, call: McpAppCall, handle: string, input: McpAppToolCall) =>
    runMcpAppFrameAction(event, call, handle, async (record, assertCurrent, signal) => {
      if (typeof input?.name !== 'string' || !input.name || input.name.length > 512 ||
          (input.arguments !== undefined && (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments))) ||
          Buffer.byteLength(JSON.stringify(input.arguments ?? {})) > MCP_APP_MAX_ARGUMENT_BYTES) {
        throw new Error('Invalid or oversized MCP App tool arguments');
      }
      const provider = appProvider(record.sessionId);
      if (!provider?.supportsMcpAppTools()) throw new Error('MCP App tool calls are unavailable for this session');
      return provider.callAppTool(record, { name: input.name, arguments: input.arguments }, assertCurrent, signal);
    }));

  safeHandle('mcp-app:open-link', async (event, call: McpAppCall, handle: string, input: unknown) => {
    const frame = requireBoundFrame(call, handle);
    assertCurrentFrame(event, frame);
    let url: URL;
    try {
      if (typeof input !== 'string') throw new Error('Expected a URL');
      url = new URL(input);
    } catch {
      throw new Error('MCP App links require an absolute HTTP or HTTPS URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('MCP App links require an absolute HTTP or HTTPS URL');
    }
    // Use the transcript's system opener without console-link routing into a window.
    await systemShell.openExternal(url.href);
  });

  safeHandle('mcp-app:close', (event, call: McpAppCall, handle: string) => {
    if (!call?.workspacePath || !owns(event, call.workspacePath)) return;
    const frame = frames.get(handle);
    if (frame?.owner === event.sender && frame.record.sessionId === call.sessionId
      && frame.record.callId === call.callId && frame.record.workspacePath === call.workspacePath) retire(frame);
  });
}
