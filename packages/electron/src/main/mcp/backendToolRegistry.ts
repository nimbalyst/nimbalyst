/**
 * Backend MCP tool registry (main process).
 *
 * Backend modules (utility-process) register MCP tools via the
 * `registerMcpTools` broker. Unlike renderer-declared extension tools (whose
 * handlers run in the renderer and are tracked in `mcpWorkspaceResolver`), these
 * tools are EXECUTED by the backend module itself: the host routes a call back
 * to the module over the typed RPC bridge (`PrivilegedExtensionHost.request`).
 *
 * This module is the in-memory catalog of those tools, keyed by the workspace
 * the registering module was started for. It is intentionally free of electron
 * imports so it can be unit-tested in isolation. The fan-out into the
 * coding-agent / voice tool surfaces and the execution routing live in
 * `httpServer.ts`, `VoiceModeService`, and `tools/backendToolHandler.ts`.
 */

/** A backend-module-provided MCP tool, as advertised + routed by the host. */
export interface BackendToolDefinition {
  /**
   * Advertised, namespaced name shown to agents (e.g.
   * `memory.search_project_knowledge`). Namespaced with the extension's short
   * name to avoid collisions across extensions.
   */
  name: string;
  /**
   * The RPC method name the backend module exposes in its `methods` map. The
   * host invokes this via `PrivilegedExtensionHost.request({ method })`.
   */
  method: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  extensionId: string;
  moduleId: string;
  /** When true, the tool is also exposed to the voice agent (OpenAI Realtime). */
  voiceAgent?: boolean;
  scope?: 'global' | 'editor';
  /**
   * Reachable only from the owning extension's renderer (`callBackendTool`).
   * Never listed to agents or the voice agent; agent lookups do not resolve it.
   */
  panelOnly?: boolean;
  /**
   * Which agent sessions see the tool. `'owned-sessions'` lists and runs it only
   * for sessions whose `metadata.sessionOwner.extensionId` is this extension
   * (see `filterBackendToolsForSession`); never for voice. Absent means `'all'`.
   */
  audience?: BackendToolAudience;
}

export type BackendToolAudience = 'all' | 'owned-sessions';

/** The raw per-tool shape a backend module sends over `registerMcpTools`. */
export interface RegisterBackendToolInput {
  name: string;
  description?: string;
  inputSchema?: unknown;
  voiceAgent?: boolean;
  scope?: 'global' | 'editor';
  panelOnly?: boolean;
  audience?: BackendToolAudience;
}

// Keyed by the workspacePath the registering module was started for.
const backendToolsByWorkspace = new Map<string, BackendToolDefinition[]>();

type ChangeNotifier = (workspacePath: string) => void;
let changeNotifier: ChangeNotifier | null = null;

/**
 * Register a notifier called whenever a workspace's backend tool set changes,
 * so the MCP layer can tell connected sessions to re-fetch their tool list.
 * Set once by `httpServer` at startup; kept here to avoid a hard dependency.
 */
export function setBackendToolsChangeNotifier(fn: ChangeNotifier | null): void {
  changeNotifier = fn;
}

/** Derive the extension short-name used to namespace advertised tool names. */
function extensionShortName(extensionId: string): string {
  const parts = extensionId.split('.');
  return parts[parts.length - 1] || extensionId;
}

function normalizeSchema(raw: unknown): BackendToolDefinition['inputSchema'] {
  const schema = (raw ?? {}) as {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return {
    type: 'object',
    properties: schema.properties ?? {},
    ...(Array.isArray(schema.required) && schema.required.length > 0
      ? { required: schema.required }
      : {}),
  };
}

/**
 * Replace the tool set a given (extensionId, moduleId) contributes for a
 * workspace. Re-registration is idempotent: prior tools from the same module
 * are dropped first, so a module that re-registers a smaller set doesn't leave
 * stale tools behind. Returns the advertised (namespaced) names registered.
 */
export function registerBackendTools(
  workspacePath: string,
  extensionId: string,
  moduleId: string,
  tools: RegisterBackendToolInput[]
): string[] {
  const shortName = extensionShortName(extensionId);
  const existing = backendToolsByWorkspace.get(workspacePath) ?? [];
  const kept = existing.filter(
    (t) => !(t.extensionId === extensionId && t.moduleId === moduleId)
  );
  const added: BackendToolDefinition[] = tools.map((t) => ({
    name: `${shortName}.${t.name}`,
    method: t.name,
    description: t.description ?? '',
    inputSchema: normalizeSchema(t.inputSchema),
    extensionId,
    moduleId,
    voiceAgent: t.voiceAgent === true && t.panelOnly !== true && t.audience !== 'owned-sessions',
    scope: t.scope ?? 'global',
    ...(t.panelOnly === true ? { panelOnly: true } : {}),
    ...(t.audience === 'owned-sessions' ? { audience: 'owned-sessions' as const } : {}),
  }));
  backendToolsByWorkspace.set(workspacePath, [...kept, ...added]);
  changeNotifier?.(workspacePath);
  return added.map((t) => t.name);
}

/** Remove a module's tools from one workspace (e.g. module stopped/crashed). */
export function clearBackendTools(
  workspacePath: string,
  extensionId: string,
  moduleId: string
): void {
  const existing = backendToolsByWorkspace.get(workspacePath);
  if (!existing) return;
  const kept = existing.filter(
    (t) => !(t.extensionId === extensionId && t.moduleId === moduleId)
  );
  if (kept.length > 0) {
    backendToolsByWorkspace.set(workspacePath, kept);
  } else {
    backendToolsByWorkspace.delete(workspacePath);
  }
  changeNotifier?.(workspacePath);
}

/**
 * Remove a module's tools across ALL workspaces. Used on disable/uninstall
 * where the caller may not know every workspace the module ran in.
 */
export function clearBackendToolsForModule(extensionId: string, moduleId: string): void {
  for (const workspacePath of Array.from(backendToolsByWorkspace.keys())) {
    clearBackendTools(workspacePath, extensionId, moduleId);
  }
}

/** Every backend tool registered for a workspace, panel-only ones included. */
function getAllBackendTools(workspacePath: string | undefined): BackendToolDefinition[] {
  if (!workspacePath) return [];
  return backendToolsByWorkspace.get(workspacePath) ?? [];
}

/** Backend tools on the agent surface for a workspace (panel-only tools excluded). */
export function getBackendTools(workspacePath: string | undefined): BackendToolDefinition[] {
  return getAllBackendTools(workspacePath).filter((t) => t.panelOnly !== true);
}

/** Backend tools opted in to the voice agent for a workspace. Voice has no owning session, so owned-session tools never appear. */
export function getVoiceEnabledBackendTools(
  workspacePath: string | undefined
): BackendToolDefinition[] {
  return getBackendTools(workspacePath).filter(
    (t) => t.voiceAgent === true && t.audience !== 'owned-sessions'
  );
}

/**
 * Whether a session owned by `ownerExtensionId` (null for an unowned session or
 * the voice agent) may see and call this tool.
 */
export function isBackendToolVisibleTo(
  tool: BackendToolDefinition,
  ownerExtensionId: string | null
): boolean {
  return tool.audience !== 'owned-sessions' || tool.extensionId === ownerExtensionId;
}

/**
 * Resolve an advertised tool name to its registry entry, tolerating name
 * sanitization (dots replaced with underscores by providers that disallow dots
 * — the same reversal `extensionToolHandler` does).
 */
export function findBackendTool(
  workspacePath: string | undefined,
  toolName: string,
  extensionId?: string
): BackendToolDefinition | undefined {
  const tools = getBackendTools(workspacePath);
  return findIn(extensionId ? tools.filter(tool => tool.extensionId === extensionId) : tools, toolName);
}

function findIn(tools: BackendToolDefinition[], toolName: string): BackendToolDefinition | undefined {
  const direct = tools.find((t) => t.name === toolName);
  if (direct) return direct;
  return tools.find((t) => t.name.includes('.') && t.name.replace(/\./g, '_') === toolName);
}

/**
 * Resolve a tool ONLY if it belongs to `callerExtensionId`. Returns undefined
 * for an unknown tool or one owned by a different extension.
 *
 * This is the isolation gate for the renderer->backend bridge: backend tools are
 * keyed by workspace, not by extension, so a bare name lookup would let one
 * enabled extension invoke another extension's backend tool (e.g.
 * `memory.delete_fact`). The IPC handler must use THIS, not `findBackendTool`,
 * for renderer-originated calls. (The trusted AI-agent / httpServer path is not
 * caller-scoped and continues to use `findBackendTool`.)
 */
export function findOwnedBackendTool(
  workspacePath: string | undefined,
  toolName: string,
  callerExtensionId: string
): BackendToolDefinition | undefined {
  // Includes panel-only tools: this is the extension's own renderer calling.
  const entry = findIn(getAllBackendTools(workspacePath), toolName);
  if (!entry || entry.extensionId !== callerExtensionId) return undefined;
  return entry;
}

/** The slice of `PrivilegedExtensionHost` that `waitForOwnedBackendTool` reads. */
export interface BackendModuleStateSource {
  list(): Array<{
    extensionId: string;
    moduleId: string;
    workspacePath: string;
    state: { status: string };
  }>;
  onStateChanged(
    listener: (handle: { extensionId: string; workspacePath: string; state: { status: string } }) => void
  ): () => void;
}

/** States after which a module will not register tools without a new start. */
const SETTLED_MODULE_STATUSES = new Set(['running', 'awaiting-trust', 'denied', 'crashed', 'stopped']);

/**
 * `findOwnedBackendTool`, but tolerant of a module that is still starting.
 *
 * Backend modules start one workspace at a time when windows open, so an
 * editor that mounts right away can call its own backend before the module has
 * registered tools for that project (#2074). While the caller has no tools in
 * this workspace and none of its modules there has settled, wait for a state
 * change (tools register before the module reports `running`) up to
 * `timeoutMs`. A caller that already has tools here, or whose modules have all
 * settled, gets the immediate answer.
 */
export async function waitForOwnedBackendTool(
  workspacePath: string,
  toolName: string,
  callerExtensionId: string,
  host: BackendModuleStateSource,
  timeoutMs: number
): Promise<BackendToolDefinition | undefined> {
  const lookup = () => findOwnedBackendTool(workspacePath, toolName, callerExtensionId);
  const shouldWait = () => {
    if (getAllBackendTools(workspacePath).some((t) => t.extensionId === callerExtensionId)) {
      return false;
    }
    const handles = host
      .list()
      .filter((h) => h.extensionId === callerExtensionId && h.workspacePath === workspacePath);
    // No handle yet means the workspace's start queue has not reached it.
    return handles.length === 0 || handles.some((h) => !SETTLED_MODULE_STATUSES.has(h.state.status));
  };

  const found = lookup();
  if (found || !shouldWait()) return found;

  return new Promise((resolve) => {
    let unsubscribe: () => void = () => {};
    const finish = (result: BackendToolDefinition | undefined) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(result);
    };
    const timer = setTimeout(() => finish(lookup()), timeoutMs);
    unsubscribe = host.onStateChanged((handle) => {
      if (handle.extensionId !== callerExtensionId || handle.workspacePath !== workspacePath) return;
      const entry = lookup();
      if (entry || !shouldWait()) finish(entry);
    });
  });
}

/** Test-only: clear the whole registry. */
export function _resetBackendToolRegistry(): void {
  backendToolsByWorkspace.clear();
  changeNotifier = null;
}
