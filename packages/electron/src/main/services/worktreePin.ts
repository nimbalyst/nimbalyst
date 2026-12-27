/**
 * Worktree pins, from the desktop UI and from the phone.
 *
 * The pin lives on the worktree record, which does not sync. The phone draws a
 * worktree group as its oldest session, so that session carries the same pin to it.
 */

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { BrowserWindow } from 'electron';
import { getDatabase } from '../database/initialize';
import { createWorktreeStore } from './WorktreeStore';

function sendToWindows(channel: string, ...args: unknown[]): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, ...args);
  }
}

export async function setSessionPinned(sessionId: string, isPinned: boolean): Promise<void> {
  await AISessionsRepository.updateMetadata(sessionId, { isPinned } as any);
  sendToWindows('sessions:session-updated', sessionId, { isPinned });
}

export async function setWorktreePinned(worktreeId: string, isPinned: boolean): Promise<void> {
  const db = getDatabase();
  if (!db) throw new Error('Database not initialized');
  const store = createWorktreeStore(db);
  await store.updatePinned(worktreeId, isPinned);
  // Every surface showing this worktree (sidebar group, Agent mode header).
  sendToWindows('worktree:pinned-updated', { worktreeId, isPinned });

  const header = await store.getGroupHeader(worktreeId);
  if (header) await setSessionPinned(header.sessionId, isPinned);
}

/** A pin from the phone, where the row may stand for a worktree of several sessions. */
export async function setPinnedFromPhone(sessionId: string, isPinned: boolean): Promise<void> {
  const worktreeId = (await AISessionsRepository.get(sessionId))?.worktreeId;
  const db = worktreeId ? getDatabase() : null;
  if (worktreeId && db) {
    const header = await createWorktreeStore(db).getGroupHeader(worktreeId);
    if (header?.sessionId === sessionId && header.sessionCount > 1) {
      return setWorktreePinned(worktreeId, isPinned);
    }
  }
  await setSessionPinned(sessionId, isPinned);
}
