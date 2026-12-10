/**
 * Archive / unarchive / pin / unpin for `update_session_board` (#1931, #1940).
 *
 * Scoped like `send_prompt`: any session stored under the caller's workspace.
 * Archiving releases the providers of the archived subtree, as the app's own
 * archive does (`sessions:update-metadata`), except the caller's: a session
 * archiving itself or an ancestor keeps its current turn so the tool result
 * can be returned.
 */

import { sameWorkspaceIdentity } from '../utils/workspaceIdentity';

export interface SessionArchivePinDeps {
  getSession(sessionId: string): Promise<{ workspacePath?: string | null } | null>;
  updateMetadata(sessionId: string, update: { isArchived?: boolean; isPinned?: boolean }): Promise<void>;
  /** Ids of the session and all its descendants. */
  readSubtreeIds(sessionId: string, workspacePath: string): Promise<string[]>;
  destroyProvider(sessionId: string): void;
  broadcast(sessionId: string, update: Record<string, unknown>): void;
}

export interface SessionArchivePinRequest {
  sessionId: string;
  callerSessionId: string;
  workspaceId: string;
  archived?: boolean;
  pinned?: boolean;
}

/** Applies the change and returns short result phrases ("archived", "pinned"). */
export async function applySessionArchivePin(
  deps: SessionArchivePinDeps,
  request: SessionArchivePinRequest,
): Promise<string[]> {
  const { sessionId, callerSessionId, workspaceId, archived, pinned } = request;
  const session = await deps.getSession(sessionId);
  if (!session || !sameWorkspaceIdentity(session.workspacePath, workspaceId)) {
    throw new Error(`Session ${sessionId} not found`);
  }

  const update: { isArchived?: boolean; isPinned?: boolean } = {};
  if (archived !== undefined) update.isArchived = archived;
  if (pinned !== undefined) update.isPinned = pinned;
  await deps.updateMetadata(sessionId, update);

  if (archived === true) {
    const ids = session.workspacePath
      ? await deps.readSubtreeIds(sessionId, session.workspacePath)
      : [sessionId];
    for (const id of ids) {
      if (id === callerSessionId) continue;
      try {
        deps.destroyProvider(id);
      } catch (error) {
        console.error(`[update_session_board] Failed to destroy provider for archived session ${id}:`, error);
      }
    }
  }

  deps.broadcast(sessionId, update);

  const parts: string[] = [];
  if (archived !== undefined) parts.push(archived ? 'archived' : 'unarchived');
  if (pinned !== undefined) parts.push(pinned ? 'pinned' : 'unpinned');
  return parts;
}
