import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

type JsonObject = Record<string, unknown>;

export interface McpAppServer {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  source?: string;
  scope?: string;
  config?: unknown;
  serverInfo?: { name: string; version: string };
  tools?: { name: string; _meta?: JsonObject }[];
}

interface AppQuery {
  mcpServerStatus(): Promise<McpAppServer[]>;
  readMcpResource(server: string, uri: string): Promise<{ contents: {
    uri: string; mimeType?: string; text?: string; _meta?: JsonObject;
  }[] }>;
}

interface SessionScope {
  sessionId: string;
  workspacePath: string;
}

interface CallScope extends SessionScope {
  callId: string;
  toolName: string;
}

interface Descriptor {
  serverName: string;
  serverSource?: string;
  serverLabel?: string;
  serverIdentity: string;
  serverTransport: 'stdio' | 'remote';
  resourceUri: string;
}

export interface McpAppToolResult {
  content: JsonObject[];
  structuredContent?: JsonObject;
  _meta?: JsonObject;
  isError?: boolean;
}

export interface McpAppRecord extends CallScope, Descriptor {
  html: string;
  csp?: JsonObject;
  input: JsonObject;
  result: McpAppToolResult;
}

interface Entry {
  scope: CallScope;
  generation: symbol;
  record?: McpAppRecord;
}

const normalizeName = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
const recordKey = (sessionId: string, callId: string) => JSON.stringify([sessionId, callId]);
const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const object = (value: unknown) => isObject(value) ? value : undefined;
const isMcpUse = (name: unknown): name is string => typeof name === 'string' && name.startsWith('mcp__');
const fingerprint = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function mcpAppServerIdentity(server: McpAppServer): string {
  // Status configuration may contain credentials. Retain only its fingerprint.
  return fingerprint([server.name, server.source, server.scope, server.config]);
}

/** Main-process memory. Entries include unfinished captures, so those are bounded too. */
export class McpAppRecords {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(scope: CallScope, record?: McpAppRecord) => void>();
  private readonly configs = new Map<string, Map<string, string>>();
  private readonly sessionListeners = new Map<string, Set<() => void>>();

  constructor(private readonly maxEntries = 32, readonly maxRecordBytes = 1024 * 1024) {}

  subscribe(listener: (scope: CallScope, record?: McpAppRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get(sessionId: string, callId: string): McpAppRecord | undefined {
    return this.entries.get(recordKey(sessionId, callId))?.record;
  }

  begin(scope: CallScope, generation: symbol): Entry | undefined {
    const key = recordKey(scope.sessionId, scope.callId);
    const previous = this.entries.get(key);
    if (previous?.generation === generation) return;
    if (previous) this.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.delete(oldest);
    }
    const entry = { scope, generation };
    this.entries.set(key, entry);
    return entry;
  }

  has(entry: Entry): boolean {
    return this.entries.get(recordKey(entry.scope.sessionId, entry.scope.callId)) === entry;
  }

  publish(entry: Entry, record: McpAppRecord): void {
    if (!this.has(entry)) return;
    const bytes = Buffer.byteLength(record.html) + Buffer.byteLength(JSON.stringify({ ...record, html: '' }));
    if (bytes > this.maxRecordBytes) {
      this.discard(entry);
      return;
    }
    entry.record = record;
    this.notify(entry.scope, record);
  }

  discard(entry: Entry): void {
    if (this.has(entry)) this.delete(recordKey(entry.scope.sessionId, entry.scope.callId));
  }

  forget(record: McpAppRecord): void {
    if (this.get(record.sessionId, record.callId) === record) this.delete(recordKey(record.sessionId, record.callId));
  }

  revokeSession(sessionId: string): void {
    for (const listener of this.sessionListeners.get(sessionId) ?? []) listener();
    this.revoke(entry => entry.scope.sessionId === sessionId);
  }

  onSessionRevoked(sessionId: string, listener: () => void): () => void {
    const listeners = this.sessionListeners.get(sessionId) ?? new Set<() => void>();
    listeners.add(listener);
    this.sessionListeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.sessionListeners.delete(sessionId);
    };
  }

  revokeGeneration(generation: symbol): void {
    this.revoke(entry => entry.generation === generation);
  }

  revokeServer(serverName: string, sessionId?: string): void {
    const prefix = `mcp__${normalizeName(serverName)}__`;
    this.revoke(entry => (!sessionId || entry.scope.sessionId === sessionId) &&
      (entry.record ? entry.record.serverName === serverName : entry.scope.toolName.startsWith(prefix)));
  }

  activeWorkspaces(): string[] {
    return [...new Set([...this.entries.values()].map(entry => entry.scope.workspacePath))];
  }

  reconcileConfig(workspacePath: string, config: Record<string, unknown>): void {
    const current = new Map(Object.entries(config).map(([name, definition]) => [name, fingerprint(definition)]));
    const previous = this.configs.get(workspacePath);
    this.configs.delete(workspacePath);
    this.configs.set(workspacePath, current);
    if (this.configs.size > this.maxEntries) {
      const oldest = this.configs.keys().next().value;
      if (oldest !== undefined) this.configs.delete(oldest);
    }
    if (!previous) return;
    const changedPrefixes = [...new Set([...previous.keys(), ...current.keys()])]
      .filter(name => previous.get(name) !== current.get(name))
      .map(name => `mcp__${normalizeName(name)}__`);
    this.revoke(entry => entry.scope.workspacePath === workspacePath &&
      changedPrefixes.some(prefix => entry.scope.toolName.startsWith(prefix)));
  }

  reconcileServers(sessionId: string, statuses: McpAppServer[]): void {
    const connected = new Map(statuses.filter(server => server.status === 'connected')
      .map(server => [server.name, mcpAppServerIdentity(server)]));
    this.revoke(({ scope, record }) => scope.sessionId === sessionId && !!record
      && connected.has(record.serverName) && connected.get(record.serverName) !== record.serverIdentity);
  }

  private revoke(matches: (entry: Entry) => boolean): void {
    for (const [key, entry] of this.entries) {
      if (matches(entry)) this.delete(key);
    }
  }

  private delete(key: string): void {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (entry?.record) this.notify(entry.scope);
  }

  private notify(scope: CallScope, record?: McpAppRecord): void {
    for (const listener of this.listeners) listener(scope, record);
  }
}

export const mcpAppRecords = new McpAppRecords();

function resolveDescriptor(name: string, servers: McpAppServer[]): Descriptor | undefined {
  // Resolve against configured server names before tools, so normalization
  // collisions are refused even if only one server declares an app.
  const matched = servers.filter(server => name.startsWith(`mcp__${normalizeName(server.name)}__`));
  if (matched.length !== 1 || matched[0].status !== 'connected') return;
  const [server] = matched;
  const shortName = name.slice(`mcp__${normalizeName(server.name)}__`.length);
  const tools = server.tools?.filter(tool => normalizeName(tool.name) === shortName);
  if (tools?.length !== 1) return;
  const ui = object(tools[0]._meta?.ui);
  const visibility = ui?.visibility;
  // Display follows the original model call. App visibility governs whether
  // the guest can call this tool itself.
  if (visibility != null && (!Array.isArray(visibility) || !visibility.includes('model'))) return;
  const uri = ui?.resourceUri ?? tools[0]._meta?.['ui/resourceUri'];
  if (typeof uri !== 'string' || !uri.startsWith('ui://') || uri.length > 2048) return;
  const config = object(server.config);
  return {
    serverName: server.name, serverSource: server.source ?? server.scope,
    serverLabel: server.serverInfo?.name, serverIdentity: mcpAppServerIdentity(server), resourceUri: uri,
    serverTransport: config?.type === 'stdio' || (config?.type === undefined && typeof config?.command === 'string')
      ? 'stdio' : 'remote',
  };
}

function resultFor(block: JsonObject, sidecar: unknown): McpAppToolResult {
  const privateResult = object(sidecar);
  const rawContent = privateResult?.content ?? (Array.isArray(sidecar) ? sidecar : block.content);
  const content = typeof rawContent === 'string'
    ? [{ type: 'text', text: rawContent }]
    : (Array.isArray(rawContent) ? rawContent : []).filter(isObject).map(item => {
      const source = object(item.source);
      // Model-facing Claude results use a different wrapper for base64 images.
      if (item.type === 'image' && source?.type === 'base64') {
        return { type: 'image', mimeType: source.media_type, data: source.data };
      }
      return item;
    });
  return {
    content,
    ...(isObject(privateResult?.structuredContent) && { structuredContent: privateResult.structuredContent }),
    ...(isObject(privateResult?._meta) && { _meta: privateResult._meta }),
    ...(block.is_error === true && { isError: true }),
  };
}

interface PendingCapture {
  scope: CallScope;
  entry?: Entry;
  input: JsonObject;
  result?: McpAppToolResult;
  resource?: Descriptor & { html: string; csp?: JsonObject };
  done?: Promise<void>;
  cancel?: () => void;
}

const MAX_CONCURRENT_READS = 8;
const MAX_DISCOVERY_CANDIDATES = 32;
const MAX_DISCOVERY_MISSES = 128;
const RESOURCE_TIMEOUT_MS = 4000;

/** One observer for one SDK Query, including a query adopted by a follow-up turn. */
export class ClaudeMcpAppCapture {
  private readonly generation = Symbol();
  private supported = false;
  private retired = false;
  private readonly calls = new Map<string, PendingCapture>();
  private readonly reads = new Set<Promise<unknown>>();
  private statusRequest?: Promise<McpAppServer[]>;
  private catalogTools = new Set<string>();
  private apps = new Map<string, Descriptor>();
  private readonly discoveryMisses = new Set<string>();
  private readonly unsubscribeSession: () => void;
  private canCapture?: Promise<boolean>;

  constructor(
    private readonly records: McpAppRecords,
    private readonly scope: SessionScope,
    private readonly query: AppQuery,
    private readonly checkCanCapture: () => Promise<boolean> = async () => true,
  ) {
    this.unsubscribeSession = records.onSessionRevoked(scope.sessionId, () => this.abort());
  }

  /** Share discovery with the provider's existing health check. */
  refreshStatuses(reason: 'poll' | 'miss' = 'poll'): Promise<McpAppServer[]> {
    if (reason === 'poll') this.discoveryMisses.clear();
    if (this.statusRequest) return this.statusRequest;
    this.statusRequest = this.query.mcpServerStatus().then(servers => {
      if (!this.supported || this.retired) return servers;
      const catalogTools = new Set<string>();
      const apps = new Map<string, Descriptor>();
      for (const server of servers) {
        for (const tool of server.tools ?? []) {
          const name = `mcp__${normalizeName(server.name)}__${normalizeName(tool.name)}`;
          catalogTools.add(name);
          this.discoveryMisses.delete(name);
          if (!tool._meta?.ui && !tool._meta?.['ui/resourceUri']) continue;
          const descriptor = resolveDescriptor(name, servers);
          if (descriptor) apps.set(name, descriptor);
        }
      }
      this.catalogTools = catalogTools;
      this.apps = apps;
      return servers;
    }).finally(() => { this.statusRequest = undefined; });
    return this.statusRequest;
  }

  observe(raw: unknown): void {
    const frame = object(raw);
    if (!frame || this.retired) return;
    if (frame.type === 'system' && frame.subtype === 'init') {
      const capabilities = Array.isArray(frame.capabilities) ? frame.capabilities : [];
      this.supported = capabilities.includes('mcp_tool_ui_meta_v1') && capabilities.includes('mcp_read_resource_v1');
      if (!this.supported) {
        this.dropAll();
        this.catalogTools.clear();
        this.discoveryMisses.clear();
        this.apps.clear();
        this.records.revokeGeneration(this.generation);
      } else if (!Array.isArray(frame.mcp_servers) || frame.mcp_servers.length > 0) {
        void this.refreshStatuses().catch(() => {});
      }
      return;
    }
    if (!this.supported || frame.isReplay === true) return;
    const content = object(frame.message)?.content;
    if (!Array.isArray(content)) return;
    if (frame.type === 'assistant') {
      for (const block of content) {
        if (block?.type === 'tool_use' && typeof block.id === 'string' && isMcpUse(block.name)) {
          this.start(block.id, block.name, object(block.input) ?? {});
        }
      }
    } else if (frame.type === 'user') {
      const results = content.filter(block => block?.type === 'tool_result');
      for (const block of results) {
        const pending = this.calls.get(block.tool_use_id);
        if (!pending || pending.result) continue;
        const result = resultFor(block, results.length === 1 ? frame.tool_use_result : undefined);
        if (Buffer.byteLength(JSON.stringify(result)) > this.records.maxRecordBytes) {
          this.drop(pending);
          continue;
        }
        pending.result = result;
        this.publishIfReady(pending);
      }
    }
  }

  /** Keep stdin alive for reads whose original tool result is already present. */
  finishTurn(): Promise<void> | undefined {
    for (const call of this.calls.values()) if (!call.result) this.drop(call);
    if (this.calls.size) return this.settle().finally(() => this.retire());
    this.retire();
    return undefined;
  }

  private retire(): void {
    this.retired = true;
    this.unsubscribeSession();
    this.apps.clear();
    this.catalogTools.clear();
    this.discoveryMisses.clear();
  }

  abort(): void {
    this.retire();
    this.dropAll();
    this.records.revokeGeneration(this.generation);
  }

  private dropAll(): void {
    for (const call of this.calls.values()) this.drop(call);
  }

  async settle(): Promise<void> {
    await Promise.all([...this.calls.values()].map(call => call.done));
  }

  private start(callId: string, toolName: string, input: JsonObject): void {
    const hasApp = this.apps.has(toolName);
    if (!hasApp && (this.catalogTools.has(toolName) ||
        (!this.statusRequest && this.discoveryMisses.has(toolName)))) return;
    if (this.calls.has(callId) || this.calls.size >= MAX_DISCOVERY_CANDIDATES ||
        this.reads.size >= MAX_CONCURRENT_READS || Buffer.byteLength(JSON.stringify(input)) > this.records.maxRecordBytes) return;
    const pending: PendingCapture = { scope: { ...this.scope, callId, toolName }, input };
    this.calls.set(callId, pending);
    pending.done = this.load(pending, hasApp);
  }

  private async load(pending: PendingCapture, hasApp: boolean): Promise<void> {
    const loadResource = async () => {
      const name = pending.scope.toolName;
      if (!hasApp) await this.refreshStatuses('miss');
      if (!this.active(pending)) return;
      const descriptor = this.apps.get(name);
      if (!descriptor) {
        if (!this.catalogTools.has(name)) {
          this.discoveryMisses.add(name);
          if (this.discoveryMisses.size > MAX_DISCOVERY_MISSES) {
            const oldest = this.discoveryMisses.values().next().value;
            if (oldest !== undefined) this.discoveryMisses.delete(oldest);
          }
        }
        return;
      }
      pending.entry = this.records.begin(pending.scope, this.generation);
      if (!pending.entry) return;
      const canCapture = await (this.canCapture ??= this.checkCanCapture());
      const latest = this.apps.get(pending.scope.toolName);
      if (!canCapture || !this.active(pending) || latest?.serverIdentity !== descriptor.serverIdentity ||
          latest.resourceUri !== descriptor.resourceUri || this.reads.size >= MAX_CONCURRENT_READS) return;
      const rpc = this.query.readMcpResource(descriptor.serverName, descriptor.resourceUri);
      this.reads.add(rpc);
      // A presentation timeout cannot cancel the SDK request. Reserve its slot
      // until the transport actually replies or rejects.
      const release = () => this.reads.delete(rpc);
      void rpc.then(release, release);
      const response = await rpc;
      if (!this.active(pending)) return;
      const item = response.contents.find(item => item.uri === descriptor.resourceUri
        && /^text\/html\s*;\s*profile\s*=\s*"?mcp-app"?$/i.test(item.mimeType ?? '')
        && typeof item.text === 'string');
      if (!item || typeof item.text !== 'string' || Buffer.byteLength(item.text) > this.records.maxRecordBytes) return;
      return { ...descriptor, html: item.text, csp: object(object(item._meta?.ui)?.csp) };
    };
    const timeout = new AbortController();
    try {
      pending.resource = await Promise.race([
        loadResource(),
        delay(RESOURCE_TIMEOUT_MS, undefined, { signal: timeout.signal, ref: false }),
        new Promise<undefined>(resolve => { pending.cancel = () => resolve(undefined); }),
      ]);
      if (!pending.resource) this.drop(pending);
      else this.publishIfReady(pending);
    } catch {
      // Closed query, disconnected server or unavailable resource: keep the text result.
      this.drop(pending);
    } finally {
      timeout.abort();
      pending.cancel = undefined;
    }
  }

  private active(pending: PendingCapture): boolean {
    return this.supported && !this.retired && this.calls.get(pending.scope.callId) === pending &&
      (!pending.entry || this.records.has(pending.entry));
  }

  private publishIfReady(pending: PendingCapture): void {
    if (!this.active(pending) || !pending.entry || !pending.resource || !pending.result) return;
    this.calls.delete(pending.scope.callId);
    this.records.publish(pending.entry, {
      ...pending.entry.scope, ...pending.resource, input: pending.input, result: pending.result,
    });
  }

  private drop(pending: PendingCapture): void {
    if (this.calls.get(pending.scope.callId) === pending) this.calls.delete(pending.scope.callId);
    pending.cancel?.();
    if (pending.entry) this.records.discard(pending.entry);
    pending.input = {};
    pending.result = undefined;
    pending.resource = undefined;
  }
}
