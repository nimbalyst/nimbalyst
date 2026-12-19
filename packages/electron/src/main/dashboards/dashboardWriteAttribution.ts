/**
 * Keep dashboard access across writes Nimbalyst itself makes.
 *
 * A grant binds to the SHA-256 of the document's bytes, so any edit returns the
 * page to preview. When this installation wrote the new bytes, the grant moves
 * from the bytes the write replaced to the bytes it wrote (`carryForward`). Two
 * writers qualify:
 *
 * - An editor save (`save-file` IPC). The canonical document and its projects are
 *   bound and the old bytes read before the write. Afterwards the file must hold
 *   exactly the UTF-8 bytes the save supplied, at the same canonical path. The
 *   grant moves to those supplied bytes, never to whatever a later read finds.
 * - An agent's Edit, Write or MultiEdit tool call (Claude Code pre/post tool hooks,
 *   via `agentToolActivity`). Identity and old bytes are bound when the tool is about
 *   to run. The grant moves only on a provider-reported success for the same call, if
 *   the path still resolves to the same canonical document and the new bytes are
 *   exactly that tool input applied to the old bytes. Failure, denial or
 *   cancellation clears the pending call.
 *
 * In both cases the old bytes must be the approved ones, and only grants of the
 * bound projects move. Everything else disconnects as before: git pull or checkout,
 * project sync, a Team or Personal copy, another editor, and agent writes this
 * module cannot verify (shell commands, Codex patches, the external Claude CLI).
 *
 * Why this is safe enough: the frame has no egress, and an agent that can write
 * the page can already read the reports directly. See the dashboards plan,
 * "Usability pass", option A.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { isDashboardFilePath } from '@nimbalyst/runtime/utils/dashboardFiles';
import type { DashboardGrantStore, DashboardOwnedDocument } from './dashboardGrantStore';

const MAX_BYTES = 8 * 1024 * 1024;
const PENDING_TTL_MS = 30 * 60_000;
const MAX_PENDING = 64;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface Edit { old_string?: unknown; new_string?: unknown; replace_all?: unknown }

function applyEdit(text: string, edit: Edit): string | null {
  const { old_string: from, new_string: to } = edit;
  if (typeof from !== 'string' || typeof to !== 'string' || !from || from === to) return null;
  const first = text.indexOf(from);
  if (first < 0) return null;
  if (edit.replace_all === true) return text.split(from).join(to);
  // The tool refuses an ambiguous single replacement, so it wrote nothing we can expect.
  if (text.indexOf(from, first + from.length) >= 0) return null;
  return text.slice(0, first) + to + text.slice(first + from.length);
}

/**
 * The file text an agent file tool produces from `before`, or null when the tool is
 * not a plain file edit or its effect cannot be computed exactly. Null never carries access.
 */
export function expectedAgentEditResult(toolName: string, input: unknown, before: string): string | null {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (toolName === 'Write') return typeof args.content === 'string' ? args.content : null;
  if (toolName === 'Edit') return applyEdit(before, args as Edit);
  if (toolName === 'MultiEdit') {
    if (!Array.isArray(args.edits) || !args.edits.length) return null;
    let text: string | null = before;
    for (const edit of args.edits) {
      text = text === null ? null : applyEdit(text, (edit ?? {}) as Edit);
    }
    return text;
  }
  return null;
}

function readBytes(path: string): Buffer | null {
  try {
    const bytes = readFileSync(path);
    return bytes.length <= MAX_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

function canonical(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * The canonical document a path names right now, and the canonical projects that
 * contain it among `projects`. Null when it is not a dashboard inside one of them.
 */
export function bindDashboardDocument(filePath: string, projects: Array<string | null | undefined>): DashboardOwnedDocument | null {
  if (!isDashboardFilePath(filePath)) return null;
  const documentPath = canonical(filePath);
  if (!documentPath || !isDashboardFilePath(documentPath)) return null;
  const projectPaths = [...new Set(projects.filter((p): p is string => !!p).map(canonical).filter((p): p is string => !!p))]
    .filter(project => {
      const rel = relative(project, documentPath);
      return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
    });
  return projectPaths.length ? { projectPaths, documentPath } : null;
}

export interface DashboardWriteAttributionDeps {
  store: () => DashboardGrantStore;
  now?: () => Date;
  /** Grants for `documentPath` now match `digest`; live views of those bytes reload them. */
  onCarried?: (documentPath: string, digest: string) => void;
}

/** An owned write in progress: what it writes over, and where. */
export interface DashboardWriteBinding {
  filePath: string;
  identity: DashboardOwnedDocument;
  before: Buffer;
}

interface PendingTool extends DashboardWriteBinding {
  toolName: string;
  input: unknown;
  startedAt: number;
}

export function createDashboardWriteAttribution(deps: DashboardWriteAttributionDeps) {
  const pending = new Map<string, PendingTool>();
  const now = () => (deps.now ?? (() => new Date()))();

  /** Bind identity and the current bytes before an owned write. Null when there is nothing to carry. */
  function begin(filePath: string, projects: Array<string | null | undefined>): DashboardWriteBinding | null {
    const identity = bindDashboardDocument(filePath, projects);
    if (!identity) return null;
    const before = readBytes(identity.documentPath);
    return before ? { filePath, identity, before } : null;
  }

  /**
   * The owned write produced `written`. Carry only if the path still names the bound
   * document and the file holds exactly `written` now.
   */
  async function complete(binding: DashboardWriteBinding, written: Buffer, via: 'editor' | 'agent'): Promise<number> {
    if (canonical(binding.filePath) !== binding.identity.documentPath) return 0;
    const observed = readBytes(binding.identity.documentPath);
    if (!observed || !observed.equals(written)) return 0;
    const from = sha256(binding.before);
    const to = sha256(written);
    if (from === to) return 0;
    const moved = await deps.store().carryForward(binding.identity, from, to, { at: now().toISOString(), via });
    if (moved) deps.onCarried?.(binding.identity.documentPath, to);
    return moved;
  }

  function prune(at: number): void {
    for (const [key, item] of pending) if (at - item.startedAt > PENDING_TTL_MS) pending.delete(key);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string);
  }

  return {
    /** Editor save, step 1: synchronous, immediately before the write. */
    beginEditorSave(filePath: string, projects: Array<string | null | undefined>): DashboardWriteBinding | null {
      return begin(filePath, projects);
    },

    /** Editor save, step 2: the save wrote `content` as UTF-8. */
    finishEditorSave(binding: DashboardWriteBinding, content: string): Promise<number> {
      return complete(binding, Buffer.from(content, 'utf8'), 'editor');
    },

    /** An agent tool is about to run. Synchronous: runs inside the pre-tool hook. */
    agentToolStarted(sessionId: string, toolUseId: string | undefined, toolName: string, input: unknown, workspacePath: string): void {
      if (!toolUseId || !EDIT_TOOLS.has(toolName)) return;
      const raw = (input as { file_path?: unknown } | null)?.file_path;
      if (typeof raw !== 'string' || !raw) return;
      const binding = begin(isAbsolute(raw) ? raw : resolve(workspacePath, raw), [workspacePath]);
      if (!binding) return;
      const at = Date.now();
      prune(at);
      pending.set(`${sessionId}\u0000${toolUseId}`, { ...binding, toolName, input, startedAt: at });
    },

    /**
     * The provider reported the call finished. Only `succeeded` can carry access, and only
     * for an exactly verified edit; any other outcome forgets the call.
     */
    async agentToolFinished(sessionId: string, toolUseId: string | undefined, outcome: 'succeeded' | 'failed'): Promise<void> {
      if (!toolUseId) return;
      const key = `${sessionId}\u0000${toolUseId}`;
      const item = pending.get(key);
      if (!item) return;
      pending.delete(key);
      if (outcome !== 'succeeded') return;
      let beforeText: string;
      try {
        beforeText = new TextDecoder('utf-8', { fatal: true }).decode(item.before);
      } catch {
        return;
      }
      const expected = expectedAgentEditResult(item.toolName, item.input, beforeText);
      if (expected === null) return;
      await complete(item, Buffer.from(expected, 'utf8'), 'agent');
    },

    /** Calls awaiting completion, for tests. */
    pendingCount: () => pending.size,
  };
}

export type DashboardWriteAttribution = ReturnType<typeof createDashboardWriteAttribution>;
