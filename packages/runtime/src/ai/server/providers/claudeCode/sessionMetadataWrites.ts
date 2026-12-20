/**
 * Session-metadata writes the Claude Code provider makes outside the turn's
 * own data path. Moved out of ClaudeCodeProvider unchanged. All are
 * best-effort: a failure here must never disturb the turn.
 */

import { sortTaskList, type TaskListItem } from './taskListReconstruct';
import { persistedTasks, pruneFinishedTasks, type TrackedSystemTask } from './systemTaskChunks';

async function sessionsRepository() {
  const { AISessionsRepository } = await import('../../../../storage/repositories/AISessionsRepository');
  return AISessionsRepository;
}

/**
 * Writes the task list. Only the `currentTasks` key is sent: the store merges
 * it in SQL, so the session row is neither read nor rewritten here.
 */
export async function persistCurrentTasks(sessionId: string, tasks: Map<string, TrackedSystemTask>, onChanged: () => void): Promise<void> {
  pruneFinishedTasks(tasks);
  try {
    const AISessionsRepository = await sessionsRepository();
    await AISessionsRepository.updateMetadata(sessionId, { metadata: { currentTasks: persistedTasks(tasks.values()) } });
    onChanged();
  } catch (error) {
    console.error('[CLAUDE-CODE] Failed to update session metadata with tasks:', error);
  }
}

/** Marks tasks persisted as 'running' by an earlier process as stopped, and applies the retention bound. */
export async function stopStaleRunningTasks(sessionId: string, onChanged: () => void): Promise<void> {
  try {
    const AISessionsRepository = await sessionsRepository();
    const currentSession = await AISessionsRepository.get(sessionId);
    const tasks = currentSession?.metadata?.currentTasks;
    if (Array.isArray(tasks) && tasks.some((t: any) => t.status === 'running')) {
      const cleaned = new Map<string, TrackedSystemTask>();
      for (const t of tasks) {
        if (t && typeof t.taskId === 'string') cleaned.set(t.taskId, t.status === 'running' ? { ...t, status: 'stopped' } : t);
      }
      await persistCurrentTasks(sessionId, cleaned, onChanged);
    }
  } catch {
    // Non-critical cleanup
  }
}

/** Seeds the per-instance task-list map from the persisted board. */
export async function hydrateTaskListItems(sessionId: string, items: Map<string, TaskListItem>): Promise<void> {
  try {
    const AISessionsRepository = await sessionsRepository();
    const currentSession = await AISessionsRepository.get(sessionId);
    const persisted = currentSession?.metadata?.currentTaskList;
    if (Array.isArray(persisted)) {
      for (const item of persisted as TaskListItem[]) {
        if (item && typeof item.id === 'string') items.set(item.id, item);
      }
    }
  } catch {
    // Non-critical hydration
  }
}

/**
 * Stores the agent's current todos; the change event makes the panel reload
 * them. Only the `currentTodos` key is sent, so a key another writer changed
 * meanwhile is not written back to an old value.
 */
export async function persistCurrentTodos(sessionId: string, todos: any[], onChanged: () => void): Promise<void> {
  try {
    const AISessionsRepository = await sessionsRepository();
    await AISessionsRepository.updateMetadata(sessionId, { metadata: { currentTodos: todos } });
    onChanged();
  } catch (error) {
    console.error('[CLAUDE-CODE] Failed to update session metadata with todos:', error);
    console.error('[CLAUDE-CODE] Error stack:', error instanceof Error ? error.stack : 'No stack trace');
  }
}

/**
 * Writes the task board, sorted by numeric id so it renders in creation order.
 * Only the `currentTaskList` key is sent; the store merges it in SQL.
 */
export async function persistCurrentTaskList(sessionId: string, items: Map<string, TaskListItem>, onChanged: () => void): Promise<void> {
  try {
    const AISessionsRepository = await sessionsRepository();
    await AISessionsRepository.updateMetadata(sessionId, { metadata: { currentTaskList: sortTaskList(items.values()) } });
    onChanged();
  } catch (error) {
    console.error('[CLAUDE-CODE] Failed to update session metadata with task list:', error);
  }
}
