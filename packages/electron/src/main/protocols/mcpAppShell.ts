import { randomUUID } from 'node:crypto';
import { app, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from 'electron';
import { mcpAppRecords, type McpAppRecord } from '@nimbalyst/runtime/ai/server/providers/claudeCode/mcpAppCapture';
import type { McpAppCall, McpAppChange, McpAppData, McpAppDisplay } from '../../shared/mcpAppDisplay';
import { safeHandle } from '../utils/ipcRegistry';
import { onSubtreeArchive } from '../services/sessionHierarchy';
import { defaultSessionRequestGuards } from './defaultSessionRequestGuards';
import { compileMcpAppCsp } from './mcpAppCsp';
import { MCP_APP_HOST, MCP_APP_SHELL, shouldBlockMcpAppNavigation } from './mcpAppNavigation';
import { watchRemoteMcpAppRequests } from './mcpAppRequestGuard';

interface AppFrame {
  display: McpAppDisplay;
  owner: WebContents;
  record: McpAppRecord;
  policy: string;
  admitResponse: boolean;
  responseServed: boolean;
  frameTreeNodeId?: number;
  stopWatchingRequests?: () => void;
}

const frames = new Map<string, AppFrame>();
let ownerForWorkspace: (workspacePath: string) => WebContents | undefined = () => undefined;

function notify(owner: WebContents | undefined, change: McpAppChange): void {
  if (owner && !owner.isDestroyed()) owner.send('mcp-app:changed', change);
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
  frame.stopWatchingRequests?.();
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
  return new Response(frame.record.html, {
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
  onSubtreeArchive(async (sessionIds, archived) => {
    if (archived) for (const sessionId of sessionIds) mcpAppRecords.revokeSession(sessionId);
  });

  mcpAppRecords.subscribe(({ workspacePath, sessionId, callId }, record) => {
    if (!record) {
      for (const frame of frames.values()) {
        if (frame.record.sessionId === sessionId && frame.record.callId === callId) revoke(frame);
      }
    }
    notify(ownerForWorkspace(workspacePath), { sessionId, callId });
  });

  safeHandle('mcp-app:open', (event, call: McpAppCall): McpAppDisplay | null => {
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
    };
    frames.set(handle, { display, record, owner: event.sender, policy: header, admitResponse: false, responseServed: false });
    return display;
  });

  safeHandle('mcp-app:connect', (event, call: McpAppCall, handle: string): McpAppData | null => {
    if (!call?.workspacePath || !owns(event, call.workspacePath)) return null;
    const frame = frames.get(handle);
    if (!frame?.responseServed || frame.owner !== event.sender || !isCurrent(frame)) return null;
    const { record } = frame;
    if (record.sessionId !== call.sessionId || record.callId !== call.callId
      || record.toolName !== call.toolName || record.workspacePath !== call.workspacePath) return null;
    const document = event.sender.mainFrame.frames.find(child => child.url === frame.display.url);
    if (!document || (frame.frameTreeNodeId !== undefined && frame.frameTreeNodeId !== document.frameTreeNodeId)) return null;
    frame.frameTreeNodeId = document.frameTreeNodeId;
    return { input: record.input, result: record.result };
  });

  safeHandle('mcp-app:close', (event, call: McpAppCall, handle: string) => {
    if (!call?.workspacePath || !owns(event, call.workspacePath)) return;
    const frame = frames.get(handle);
    if (frame?.owner === event.sender && frame.record.sessionId === call.sessionId
      && frame.record.callId === call.callId && frame.record.workspacePath === call.workspacePath) retire(frame);
  });
}
