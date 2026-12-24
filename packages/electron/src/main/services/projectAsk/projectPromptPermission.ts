/** Dispatch-time policy for delegated tasks; ordinary prompts and reports are unchanged. */
export interface ProjectPromptRow {
  documentContext?: { promptProvenance?: { origin?: string; originSessionId?: string } } | null;
}
type Authorize = (sessionId: string, sourceId: string) => Promise<() => boolean>;
// Boot queue recovery can run before the service is registered. Defer that
// attempt; absence of the policy must neither authorize nor discard the task.
let authorize: Authorize = async () => { throw new Error('Project delegation is not ready yet'); };
let rejected: (sessionId: string) => Promise<void> = async () => {};
export const PROJECT_TASK_REVOKED = 'Project delegation permission was removed before this task ran.';

export function setProjectPromptPermission(check: Authorize, onRejected: (sessionId: string) => Promise<void>): void {
  authorize = check;
  rejected = onRejected;
}

export async function projectPromptPermission(sessionId: string, row: ProjectPromptRow): Promise<() => boolean> {
  const source = row.documentContext?.promptProvenance;
  if (source?.origin !== 'project-question') return () => true;
  if (!source.originSessionId) return () => false;
  return authorize(sessionId, source.originSessionId);
}

export function reportRejectedProjectPrompt(sessionId: string): Promise<void> { return rejected(sessionId); }

export async function authorizedPendingProjectPrompts<T extends ProjectPromptRow & { id: string }>(
  sessionId: string,
  store: { listPending(id: string): Promise<T[]>; fail(id: string, error: string): Promise<void> },
): Promise<T[]> {
  const allowed: T[] = [];
  for (const row of await store.listPending(sessionId)) {
    if ((await projectPromptPermission(sessionId, row))()) allowed.push(row);
    else {
      await store.fail(row.id, PROJECT_TASK_REVOKED);
      await reportRejectedProjectPrompt(sessionId);
    }
  }
  return allowed;
}
