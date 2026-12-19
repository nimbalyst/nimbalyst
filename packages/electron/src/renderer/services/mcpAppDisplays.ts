import { AppBridge, type McpUiHostContext, type McpUiStyles, type McpUiStyleVariableKey } from '@modelcontextprotocol/ext-apps/app-bridge';
import { ContentBlockSchema } from '@modelcontextprotocol/sdk/types.js';
import { isDarkThemeAtom, store } from '@nimbalyst/runtime/store';
import type { McpAppCall, McpAppCallReference, McpAppChange, McpAppData, McpAppDisplay, McpAppTabResult } from '../../shared/mcpAppDisplay';
import { MCP_APP_THEME_UPDATE, MCP_APP_WHEEL } from '../../shared/mcpAppDisplay';
import { acceptsMcpAppMessage, createMcpAppTransport, mountMcpAppFrame, scrollFromMcpAppWheel, watchMcpAppAnchor, type McpAppFramePosition } from './mcpAppFrame';

interface Snapshot {
  display: McpAppDisplay;
  height: number;
  messageLimitReached?: boolean;
}

interface DisplayEntry {
  call: McpAppCall;
  listeners: Set<() => void>;
  tab?: McpAppTabResult & { serverName: string; live: boolean };
  snapshot: Snapshot | null;
  frame?: ReturnType<typeof mountMcpAppFrame>;
  teardown?: (immediate: boolean) => Promise<void>;
  retiring?: Promise<void>;
  generation: number;
  messageLimitReached?: boolean;
  requestPending: boolean;
  needsRefresh: boolean;
  revokedHandle?: string;
  anchor?: HTMLElement;
  position?: McpAppFramePosition;
  /** The app's last reported height, reused when a retired frame reopens. */
  height?: number;
}

const entries = new Map<string, DisplayEntry>();
const tabListeners = new Map<string, Set<() => void>>();
const misses = new Set<string>();
const hiddenFrames = new Map<DisplayEntry, ReturnType<typeof setTimeout>>();
const MAX_HIDDEN_FRAMES = 4;
const DEFAULT_APP_HEIGHT = 240;
// The card grows to the app's content so the transcript is the only scroller.
// This bound only stops a runaway size report; past it the app scrolls itself.
const MAX_APP_HEIGHT = 10_000;
const HIDDEN_FRAME_TIMEOUT_MS = 30_000;
const MAX_CACHED_MISSES = 512;
const key = ({ sessionId, callId }: Pick<McpAppCall, 'sessionId' | 'callId'>) => JSON.stringify([sessionId, callId]);

function publish(entry: DisplayEntry, snapshot: Snapshot | null): void {
  entry.snapshot = snapshot;
  for (const listener of entry.listeners) listener();
  for (const listener of tabListeners.get(key(entry.call)) ?? []) listener();
}

function prune(entry: DisplayEntry): void {
  if (!entry.tab && !entry.listeners.size && !entry.frame && !entry.requestPending && !entry.retiring) {
    entries.delete(key(entry.call));
  }
}

function hasOwnerListener(entry: DisplayEntry): boolean {
  return entry.tab ? entry.tab.live && !!tabListeners.get(key(entry.call))?.size : entry.listeners.size > 0;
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

function close(entry: DisplayEntry, reason: 'hidden' | 'revoked' | 'failed' | 'handoff'): void {
  const handle = entry.snapshot?.display.handle;
  if (!handle) return;
  clearHidden(entry);
  const disposed = entry.teardown?.(reason === 'revoked');
  entry.teardown = undefined;
  entry.frame = undefined;
  if (reason !== 'revoked') retireGrant(entry, handle, disposed);
  if ((reason === 'revoked' || reason === 'failed') && entry.tab) entry.tab = { ...entry.tab, live: false };
  // Keep a mounted anchor so scrolling back can request a fresh handle even
  // when the virtualizer kept the row in its overscan range.
  if (reason !== 'hidden' || !entry.anchor) publish(entry, null);
  prune(entry);
}

function retireGrant(entry: DisplayEntry, handle: string, disposed?: Promise<void>): void {
  const revoked = window.electronAPI.invoke('mcp-app:close', entry.call, handle);
  entry.retiring = Promise.all([disposed, revoked]).then(() => {
    entry.retiring = undefined;
    if (entry.needsRefresh) {
      entry.needsRefresh = false;
      refresh(entry);
    }
    prune(entry);
  }).catch(() => {
    // Keep the replacement blocked if main did not confirm retirement.
    prune(entry);
  });
}

const hostThemeVariables = {
  '--color-background-primary': '--nim-bg',
  '--color-background-secondary': '--nim-bg-secondary',
  '--color-background-tertiary': '--nim-bg-tertiary',
  '--color-text-primary': '--nim-text',
  '--color-text-secondary': '--nim-text-muted',
  '--color-text-tertiary': '--nim-text-faint',
  '--color-text-disabled': '--nim-text-disabled',
  '--color-text-info': '--nim-info',
  '--color-text-danger': '--nim-error',
  '--color-text-success': '--nim-success',
  '--color-text-warning': '--nim-warning',
  '--color-border-primary': '--nim-border',
  '--color-ring-primary': '--nim-border-focus',
} satisfies Partial<Record<McpUiStyleVariableKey, string>>;
const hostThemeKeys = Object.keys(hostThemeVariables) as (keyof typeof hostThemeVariables)[];

function appliedColorScheme(root: HTMLElement): 'light' | 'dark' {
  const isDark = root.classList.contains('dark-theme') ||
    (!root.classList.contains('light-theme') && store.get(isDarkThemeAtom));
  return isDark ? 'dark' : 'light';
}

function readHostTheme(root: HTMLElement) {
  const computed = getComputedStyle(root);
  const variables = {} as McpUiStyles;
  for (const key of hostThemeKeys) {
    const value = computed.getPropertyValue(hostThemeVariables[key]).trim();
    if (value) variables[key] = value;
  }
  return {
    theme: appliedColorScheme(root),
    styles: { variables },
    displayMode: 'inline',
    availableDisplayModes: ['inline'],
    // Flexible height up to the card's bound. Without it, apps fall back to
    // their own small cap and scroll inside the transcript.
    containerDimensions: { maxHeight: MAX_APP_HEIGHT },
  } satisfies McpUiHostContext;
}

function openFrame(entry: DisplayEntry, display: McpAppDisplay): void {
  entry.frame = mountMcpAppFrame(`MCP App · ${display.serverName}`, iframe => {
    iframe.id = `mcp-app-${display.handle}`;
    const source = iframe.contentWindow;
    if (!source) {
      queueMicrotask(() => {
        if (entry.snapshot?.display.handle === display.handle) close(entry, 'failed');
      });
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
    const root = document.documentElement;
    const hostContext = readHostTheme(root);
    let lastBridgeTheme = hostContext;
    let lastShellScheme: typeof hostContext.theme | undefined;
    iframe.style.colorScheme = hostContext.theme;
    const bridge = new AppBridge(null, { name: 'Nimbalyst', version: '1.0.0' }, {
      openLinks: {},
      ...(display.serverTools && { serverTools: {}, message: { text: {} } }),
    }, {
      hostContext,
    });
    const updateTheme = () => {
      if (!current()) return;
      const context = readHostTheme(root);
      if (iframe.style.colorScheme !== context.theme) iframe.style.colorScheme = context.theme;
      if (documentLoaded && lastShellScheme !== context.theme) {
        lastShellScheme = context.theme;
        source.postMessage({ type: MCP_APP_THEME_UPDATE, theme: context.theme }, '*');
      }
      if (initialized && (lastBridgeTheme.theme !== context.theme ||
          hostThemeKeys.some(key => lastBridgeTheme.styles.variables[key] !== context.styles.variables[key]))) {
        lastBridgeTheme = context;
        bridge.setHostContext(context);
      }
    };
    // Read the applied DOM theme. File and extension themes can resolve their
    // colors after the theme ID changes, including between two dark themes.
    const themeObserver = new MutationObserver(updateTheme);
    themeObserver.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
    bridge.onrequestdisplaymode = async () => ({ mode: 'inline' });
    bridge.onopenlink = async ({ url }) => {
      if (!current() || !connected) return { isError: true };
      try {
        await window.electronAPI.invoke('mcp-app:open-link', entry.call, display.handle, url);
        return current() ? {} : { isError: true };
      } catch {
        return { isError: true };
      }
    };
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
      const size = Math.max(80, Math.min(MAX_APP_HEIGHT, Math.ceil(height)));
      entry.height = size;
      if (entry.snapshot && size !== entry.snapshot.height) publish(entry, { ...entry.snapshot, height: size });
    };
    // AppBridge handles ui/initialize. Private data is released only after the
    // guest acknowledges it, and main has verified the committed shell frame.
    bridge.oninitialized = () => {
      if (!current() || initialized) return;
      initialized = true;
      updateTheme();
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
    const loaded = () => {
      if (documentLoaded) {
        // Electron blocks navigation. Treat any second load as a second
        // generation even if it still has the same WindowProxy.
        listening = false;
        close(entry, 'failed');
        return;
      }
      documentLoaded = true;
      updateTheme();
    };
    const wheel = (event: MessageEvent) => {
      if (acceptsMcpAppMessage(event, source, listening && current() && source === iframe.contentWindow) &&
          event.data?.type === MCP_APP_WHEEL) scrollFromMcpAppWheel(entry.anchor, event.data);
    };
    window.addEventListener('message', wheel);
    entry.teardown = async immediate => {
      clearTimeout(initTimer);
      revoked = true;
      iframe.style.display = 'none';
      iframe.removeEventListener('load', loaded);
      window.removeEventListener('message', wheel);
      themeObserver.disconnect();
      const frame = entry.frame;
      if (immediate) {
        listening = false;
        void bridge.close().catch(() => {});
        frame?.dispose();
        return;
      }
      if (listening && initialized) {
        await bridge.teardownResource({}, { timeout: 200 }).catch(() => {});
      }
      listening = false;
      void bridge.close().catch(() => {});
      frame?.dispose();
    };
    void bridge.connect(transport).then(() => {
      if (current()) {
        iframe.addEventListener('load', loaded);
        iframe.src = display.url;
      }
    }).catch(() => { if (current()) close(entry, 'failed'); });
  });
  publish(entry, { display, height: entry.height ?? DEFAULT_APP_HEIGHT, messageLimitReached: entry.messageLimitReached });
  updateVisibility(entry);
}

function refresh(entry: DisplayEntry): void {
  const id = key(entry.call);
  if (!hasOwnerListener(entry) || entry.frame || misses.has(id)) return;
  if (entry.requestPending || entry.retiring) {
    entry.needsRefresh = true;
    return;
  }
  entry.requestPending = true;
  const generation = entry.generation;
  void window.electronAPI.invoke('mcp-app:open', entry.call, appliedColorScheme(document.documentElement)).then((display: McpAppDisplay | null) => {
    if (generation !== entry.generation) {
      if (display) retireGrant(entry, display.handle);
      return;
    }
    if (!display) {
      if (entry.tab) entry.tab = { ...entry.tab, live: false };
      if (entry.snapshot || entry.tab) publish(entry, null);
      if (!entry.needsRefresh) {
        if (misses.size >= MAX_CACHED_MISSES) {
          const oldest = misses.values().next().value;
          if (oldest !== undefined) misses.delete(oldest);
        }
        misses.add(id);
      }
      return;
    }
    if (entry.revokedHandle === display.handle) {
      if (entry.tab) {
        entry.tab = { ...entry.tab, live: false };
        publish(entry, null);
      }
      return;
    }
    if (hasOwnerListener(entry)) openFrame(entry, display);
    else retireGrant(entry, display.handle);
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
    if (entry.call.sessionId !== sessionId || (handle && snapshot?.display.handle !== handle)) continue;
    const messageLimitReached = Boolean(handle);
    entry.messageLimitReached = messageLimitReached;
    if (snapshot && messageLimitReached !== Boolean(snapshot.messageLimitReached)) publish(entry, { ...snapshot, messageLimitReached });
  }
}

export function subscribeMcpApp(call: McpAppCall, listener: () => void): () => void {
  const id = key(call);
  let entry = entries.get(id);
  if (!entry) {
    entry = { call, listeners: new Set(), snapshot: null, requestPending: false, needsRefresh: false, generation: 0 };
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
  return entry.tab ? null : entry.snapshot;
}

function switchOwner(entry: DisplayEntry): void {
  entry.generation++;
  entry.anchor = undefined;
  entry.position = null;
  if (entry.frame) close(entry, 'handoff');
  else publish(entry, null);
  refresh(entry);
}

export function moveMcpAppToTab(call: McpAppCall, resultText: string | null = null): string | null {
  const entry = entries.get(key(call));
  if (!entry || entry.call.workspacePath !== call.workspacePath || entry.call.toolName !== call.toolName) return null;
  if (entry.tab) return entry.tab.serverName;
  if (!entry.snapshot) return null;
  const { serverName } = entry.snapshot.display;
  entry.tab = { serverName, resultText, live: true };
  switchOwner(entry);
  return serverName;
}

export function getMcpAppTab(call: McpAppCallReference): McpAppTabResult | null {
  return entries.get(key(call))?.tab ?? null;
}

export function closeMcpAppTab(call: McpAppCallReference): void {
  const entry = entries.get(key(call));
  if (!entry?.tab) return;
  entry.tab = undefined;
  switchOwner(entry);
  prune(entry);
}

export function closeMcpAppTabsForSessions(sessionIds: ReadonlySet<string>): void {
  for (const entry of entries.values()) {
    if (sessionIds.has(entry.call.sessionId)) closeMcpAppTab(entry.call);
  }
}

export function subscribeMcpAppTab(call: McpAppCallReference, listener: () => void): () => void {
  const id = key(call);
  const listeners = tabListeners.get(id) ?? new Set();
  tabListeners.set(id, listeners);
  listeners.add(listener);
  const entry = entries.get(id);
  if (entry?.tab) refresh(entry);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) tabListeners.delete(id);
  };
}

export function getMcpAppTabSnapshot(call: McpAppCallReference): Snapshot | null {
  const entry = entries.get(key(call));
  return entry?.tab?.live ? entry.snapshot : null;
}

export function attachMcpApp(call: McpAppCallReference, anchor: HTMLElement, surface: 'card' | 'tab' = 'card'): (() => void) | undefined {
  const entry = entries.get(key(call));
  if (!entry || !entry.snapshot || Boolean(entry.tab) !== (surface === 'tab')) return;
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
