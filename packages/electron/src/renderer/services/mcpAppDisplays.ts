import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { ContentBlockSchema } from '@modelcontextprotocol/sdk/types.js';
import { isDarkThemeAtom, store } from '@nimbalyst/runtime/store';
import type { McpAppCall, McpAppChange, McpAppData, McpAppDisplay } from '../../shared/mcpAppDisplay';
import { createMcpAppTransport, mountMcpAppFrame, watchMcpAppAnchor, type McpAppFramePosition } from './mcpAppFrame';

interface Snapshot {
  display: McpAppDisplay;
  height: number;
  messageLimitReached?: boolean;
}

interface DisplayEntry {
  call: McpAppCall;
  listeners: Set<() => void>;
  snapshot: Snapshot | null;
  frame?: ReturnType<typeof mountMcpAppFrame>;
  teardown?: (immediate: boolean) => void;
  requestPending: boolean;
  needsRefresh: boolean;
  revokedHandle?: string;
  anchor?: HTMLElement;
  position?: McpAppFramePosition;
}

const entries = new Map<string, DisplayEntry>();
const misses = new Set<string>();
const hiddenFrames = new Map<DisplayEntry, ReturnType<typeof setTimeout>>();
const MAX_HIDDEN_FRAMES = 4;
const HIDDEN_FRAME_TIMEOUT_MS = 30_000;
const MAX_CACHED_MISSES = 512;
const key = ({ sessionId, callId }: Pick<McpAppCall, 'sessionId' | 'callId'>) => JSON.stringify([sessionId, callId]);

function publish(entry: DisplayEntry, snapshot: Snapshot | null): void {
  entry.snapshot = snapshot;
  for (const listener of entry.listeners) listener();
}

function prune(entry: DisplayEntry): void {
  if (!entry.listeners.size && !entry.frame && !entry.requestPending) entries.delete(key(entry.call));
}

function clearHidden(entry: DisplayEntry): void {
  const timer = hiddenFrames.get(entry);
  if (timer !== undefined) clearTimeout(timer);
  hiddenFrames.delete(entry);
}

function updateVisibility(entry: DisplayEntry): void {
  entry.frame?.position(entry.position ?? null);
  if (entry.position || !entry.frame) {
    clearHidden(entry);
    return;
  }
  if (hiddenFrames.has(entry)) return;
  hiddenFrames.set(entry, setTimeout(() => close(entry, 'hidden'), HIDDEN_FRAME_TIMEOUT_MS));
  if (hiddenFrames.size > MAX_HIDDEN_FRAMES) {
    const oldest = hiddenFrames.keys().next().value;
    if (oldest) close(oldest, 'hidden');
  }
}

function close(entry: DisplayEntry, reason: 'hidden' | 'revoked' | 'failed'): void {
  const handle = entry.snapshot?.display.handle;
  if (!handle) return;
  clearHidden(entry);
  entry.teardown?.(reason === 'revoked');
  entry.teardown = undefined;
  entry.frame = undefined;
  // Keep a mounted anchor so scrolling back can request a fresh handle even
  // when the virtualizer kept the row in its overscan range.
  if (reason !== 'hidden' || !entry.anchor) publish(entry, null);
  if (reason !== 'revoked') void window.electronAPI.invoke('mcp-app:close', entry.call, handle).catch(() => {});
  prune(entry);
}

const theme = () => store.get(isDarkThemeAtom) ? 'dark' as const : 'light' as const;

function openFrame(entry: DisplayEntry, display: McpAppDisplay): void {
  entry.frame = mountMcpAppFrame(`MCP App · ${display.serverName}`, iframe => {
    iframe.id = `mcp-app-${display.handle}`;
    const source = iframe.contentWindow;
    if (!source) {
      queueMicrotask(() => close(entry, 'failed'));
      return;
    }
    let revoked = false;
    let listening = true;
    let initialized = false;
    let connected = false;
    let documentLoaded = false;
    const initTimer = setTimeout(() => { if (current()) close(entry, 'failed'); }, 5000);
    const current = () => !revoked && entry.snapshot?.display.handle === display.handle;
    const transport = createMcpAppTransport(source, () => listening && source === iframe.contentWindow);
    const bridge = new AppBridge(null, { name: 'Nimbalyst', version: '1.0.0' }, {
      ...(display.serverTools && { serverTools: {}, message: { text: {} } }),
    }, {
      hostContext: { theme: theme(), displayMode: 'inline', availableDisplayModes: ['inline'] },
    });
    bridge.onrequestdisplaymode = async () => ({ mode: 'inline' });
    if (display.serverTools) {
      bridge.oncalltool = async ({ name, arguments: args }) => {
        try {
          if (!current() || !connected) throw new Error('MCP App frame is unavailable');
          const result: McpAppData['result'] = await window.electronAPI.invoke('mcp-app:call-tool', entry.call, display.handle, { name, arguments: args });
          if (!current()) throw new Error('MCP App frame was revoked');
          const content = result.content.flatMap(block => {
            const parsed = ContentBlockSchema.safeParse(block);
            return parsed.success ? [parsed.data] : [];
          });
          return { ...result, content };
        } catch (error) {
          const message = error instanceof Error ? error.message.slice(0, 2048) : 'MCP App tool call failed';
          return { isError: true, content: [{ type: 'text', text: message }] };
        }
      };
      bridge.onmessage = async ({ role, content }) => {
        if (!current() || !connected) return { isError: true };
        try {
          const result = await window.electronAPI.invoke('mcp-app:message', entry.call, display.handle, { role, content }) as { isError?: boolean };
          return !current() || result.isError ? { isError: true } : {};
        } catch {
          return { isError: true };
        }
      };
    }
    bridge.onsizechange = ({ height }) => {
      if (!current() || !initialized || typeof height !== 'number' || !Number.isFinite(height)) return;
      const size = Math.max(80, Math.min(720, Math.ceil(height)));
      if (entry.snapshot && size !== entry.snapshot.height) publish(entry, { ...entry.snapshot, height: size });
    };
    // AppBridge handles ui/initialize. Private data is released only after the
    // guest acknowledges it, and main has verified the committed shell frame.
    bridge.oninitialized = () => {
      if (!current() || initialized) return;
      initialized = true;
      void (async () => {
        const data: McpAppData | null = await window.electronAPI.invoke('mcp-app:connect', entry.call, display.handle);
        if (!current()) return;
        if (!data) {
          close(entry, 'failed');
          return;
        }
        connected = true;
        clearTimeout(initTimer);
        await bridge.sendToolInput({ arguments: data.input });
        const content = data.result.content.flatMap(block => {
          const parsed = ContentBlockSchema.safeParse(block);
          return parsed.success ? [parsed.data] : [];
        });
        if (current()) await bridge.sendToolResult({ ...data.result, content });
      })().catch(() => { if (current()) close(entry, 'failed'); });
    };
    const unsubscribeTheme = store.sub(isDarkThemeAtom, () => {
      if (current() && initialized) bridge.setHostContext({ theme: theme() });
    });
    const loaded = () => {
      if (documentLoaded) {
        // Electron blocks navigation. Treat any second load as a second
        // generation even if it still has the same WindowProxy.
        listening = false;
        close(entry, 'failed');
      }
      documentLoaded = true;
    };
    entry.teardown = immediate => {
      clearTimeout(initTimer);
      revoked = true;
      iframe.style.display = 'none';
      iframe.removeEventListener('load', loaded);
      unsubscribeTheme();
      const frame = entry.frame;
      if (immediate) {
        listening = false;
        void bridge.close().catch(() => {});
        frame?.dispose();
        return;
      }
      const request = listening && initialized
        ? bridge.teardownResource({}, { timeout: 200 }).catch(() => {})
        : Promise.resolve();
      void request.finally(() => {
        listening = false;
        void bridge.close().catch(() => {});
        frame?.dispose();
      });
    };
    void bridge.connect(transport).then(() => {
      if (current()) {
        iframe.addEventListener('load', loaded);
        iframe.src = display.url;
      }
    }).catch(() => { if (current()) close(entry, 'failed'); });
  });
  publish(entry, { display, height: 240 });
  updateVisibility(entry);
}

function refresh(entry: DisplayEntry): void {
  const id = key(entry.call);
  if (!entry.listeners.size || entry.frame || misses.has(id)) return;
  if (entry.requestPending) {
    entry.needsRefresh = true;
    return;
  }
  entry.requestPending = true;
  void window.electronAPI.invoke('mcp-app:open', entry.call).then((display: McpAppDisplay | null) => {
    if (!display) {
      if (entry.snapshot) publish(entry, null);
      if (!entry.needsRefresh) {
        if (misses.size >= MAX_CACHED_MISSES) {
          const oldest = misses.values().next().value;
          if (oldest !== undefined) misses.delete(oldest);
        }
        misses.add(id);
      }
      return;
    }
    if (entry.revokedHandle === display.handle) return;
    if (entry.listeners.size) openFrame(entry, display);
    else void window.electronAPI.invoke('mcp-app:close', entry.call, display.handle).catch(() => {});
  }).catch(() => {
    // A window can outlive the main bundle it was built for during development.
    // The ordinary transcript remains available if the display endpoint fails.
  }).finally(() => {
    entry.requestPending = false;
    if (entry.needsRefresh) {
      entry.needsRefresh = false;
      refresh(entry);
    }
    prune(entry);
  });
}

export function onMcpAppChange(change: McpAppChange): void {
  const id = key(change);
  if (!change.handle) misses.delete(id);
  const entry = entries.get(id);
  if (!entry) return;
  if (change.handle) entry.revokedHandle = change.handle;
  if (change.handle && change.handle === entry.snapshot?.display.handle) close(entry, 'revoked');
  if (!change.handle) refresh(entry);
}

export function onMcpAppMessageLimit({ sessionId, handle }: { sessionId: string; handle?: string }): void {
  for (const entry of entries.values()) {
    const snapshot = entry.snapshot;
    if (entry.call.sessionId !== sessionId || !snapshot || (handle && snapshot.display.handle !== handle)) continue;
    const messageLimitReached = Boolean(handle);
    if (messageLimitReached !== Boolean(snapshot.messageLimitReached)) publish(entry, { ...snapshot, messageLimitReached });
  }
}

export function subscribeMcpApp(call: McpAppCall, listener: () => void): () => void {
  const id = key(call);
  let entry = entries.get(id);
  if (!entry) {
    entry = { call, listeners: new Set(), snapshot: null, requestPending: false, needsRefresh: false };
    entries.set(id, entry);
  }
  const watching = entry;
  watching.listeners.add(listener);
  refresh(watching);
  return () => {
    watching.listeners.delete(listener);
    prune(watching);
  };
}

export function getMcpAppSnapshot(call: McpAppCall): Snapshot | null {
  const entry = entries.get(key(call));
  if (entry?.call.workspacePath !== call.workspacePath || entry.call.toolName !== call.toolName) return null;
  return entry.snapshot;
}

export function attachMcpApp(call: McpAppCall, anchor: HTMLElement): (() => void) | undefined {
  const entry = entries.get(key(call));
  if (!entry || !entry.snapshot) return;
  entry.anchor = anchor;
  const unwatch = watchMcpAppAnchor(anchor, position => {
    if (entry.anchor !== anchor) return;
    entry.position = position;
    updateVisibility(entry);
    if (position && !entry.frame && !entry.requestPending) refresh(entry);
  });
  return () => {
    unwatch();
    if (entry.anchor !== anchor) return;
    entry.anchor = undefined;
    entry.position = null;
    updateVisibility(entry);
  };
}
