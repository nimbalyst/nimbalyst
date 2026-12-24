import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type {
  BulkReviewResult, PendingCleared, ReviewAttachment, ReviewRequest, ReviewResponse, ReviewTarget,
} from '../../shared/ipc/bulkReview';
import { getProjectWindows } from '../window/windowState';
import { dirtyEditorRegistry } from '../services/DirtyEditorRegistry';
import { logger } from '../utils/logger';

export interface CapturedReview extends ReviewTarget { id: number }
interface Editor extends ReviewAttachment { sender: WebContents }
interface Candidate {
  target: CapturedReview;
  editors: Editor[];
  owner?: Editor;
  committed?: boolean;
}

// Shared by the IPC manager and background workspace maintenance. A second
// action must not treat an outstanding save as an unattended file.
const reserved = new Set<string>();
const saves = new Map<string, Candidate>();
const replies = new Map<string, { sender: WebContents; finish: (response: ReviewResponse) => void }>();

export function receiveReviewResponse(sender: WebContents, requestId: string, response: ReviewResponse): void {
  const pending = replies.get(requestId);
  if (pending?.sender === sender) pending.finish(response);
}

function ask(sender: WebContents, request: ReviewRequest): Promise<ReviewResponse> {
  return new Promise(resolve => {
    const finish = (response: ReviewResponse) => {
      clearTimeout(timer);
      replies.delete(request.requestId);
      resolve(response);
    };
    const timer = setTimeout(() => finish(false), Math.max(0, request.expiresAt - Date.now()));
    replies.set(request.requestId, { sender, finish });
    try {
      sender.send('history:bulk-review', request);
    } catch {
      finish(false);
    }
  });
}

// A tab can be open from another project's attached folder or worktree.
// Probe all document windows (including hidden windows), never utility windows.
async function inspect(files: string[]): Promise<(Editor[] | null)[]> {
  const senders = getProjectWindows().map(window => window.webContents);
  const responses = await Promise.all(senders.map(sender => ask(sender, {
    kind: 'inspect', files, requestId: randomUUID(), expiresAt: Date.now() + 3000,
  })));
  const current = getProjectWindows();
  if (current.length !== senders.length || current.some(w => !senders.includes(w.webContents))) {
    return files.map(() => null);
  }
  return files.map((_, index) => {
    const editors: Editor[] = [];
    for (const [i, response] of responses.entries()) {
      const entries = Array.isArray(response) && response.length === files.length && response[index];
      if (!Array.isArray(entries)) return null;
      for (const entry of entries) {
        if (!entry?.id || !Number.isSafeInteger(entry.revision)
          || typeof entry.dirty !== 'boolean' || typeof entry.busy !== 'boolean') return null;
        editors.push({ ...entry, sender: senders[i] });
      }
    }
    return editors;
  });
}

function unchanged(candidate: Candidate, current: Editor[] | null, saving = false): boolean {
  const { editors, owner, target } = candidate;
  if (!current || current.length !== editors.length) return false;
  if (!owner?.dirty && !saving && dirtyEditorRegistry.isDirty(target.filePath)) return false;
  return editors.every(previous => {
    const live = current.find(editor => editor.sender === previous.sender && editor.id === previous.id);
    if (!live || live.tagId !== target.tagId) return false;
    // The owner's DocumentModel protects typing during its own save. Its busy
    // flag and revision may now differ. Every other attachment must be stable.
    if (saving && previous === owner) return true;
    // Siblings in this window share the owner's resolving DocumentModel.
    const sharedSave = saving && previous.sender === owner?.sender;
    return (sharedSave || !live.busy) && live.dirty === previous.dirty && live.revision === previous.revision;
  });
}

/** Re-check peers immediately before the owner's normal reviewed-tag IPC. */
export async function reviewFromEditor(
  sender: WebContents, filePath: string, tagId: string, requestId: string | undefined,
  persist: (capture?: CapturedReview) => Promise<void>,
): Promise<void> {
  if (!requestId && !reserved.has(filePath)) return persist();
  if (!requestId) throw new Error('Keep All is in progress');
  const candidate = saves.get(requestId);
  if (!candidate || candidate.owner?.sender !== sender || candidate.target.filePath !== filePath
    || candidate.target.tagId !== tagId || !unchanged(candidate, (await inspect([filePath]))[0], true)
    || saves.get(requestId) !== candidate || !replies.has(requestId)) {
    throw new Error('Keep All expired or another editor changed');
  }
  await persist(candidate.target);
  candidate.committed = true;
}

async function keep(candidate: Candidate, owner: Editor): Promise<boolean> {
  const requestId = randomUUID();
  saves.set(requestId, candidate);
  try {
    const { sender, ...attachment } = owner;
    await ask(sender, {
      kind: 'keep', requestId, expiresAt: Date.now() + 15000,
      target: candidate.target, owner: attachment,
    });
    // The editor may still have newer typing after the reviewed bytes
    // committed. Only main's guarded database receipt establishes completion.
    return candidate.committed === true;
  } finally {
    saves.delete(requestId);
  }
}

export async function coordinateBulkReview(
  workspacePath: string,
  sessionId: string | undefined,
  rows: CapturedReview[],
  reviewUnowned: (files: CapturedReview[]) => Promise<Set<number>>,
): Promise<BulkReviewResult> {
  const targets = rows.filter(row => row.tagId && row.sessionId && !reserved.has(row.filePath));
  for (const target of targets) reserved.add(target.filePath);
  const completed: PendingCleared['completed'] = [];
  let writeError: unknown;
  function record({ target, owner, editors }: Candidate) {
    const recipients = editors.filter(e => e !== owner).map(({ id, revision }) => ({ id, revision }));
    const { filePath, sessionId, tagId } = target;
    completed.push({ filePath, sessionId, tagId, recipients });
  }

  try {
    if (targets.length) {
      const files = targets.map(t => t.filePath);
      const first = await inspect(files);
      const candidates: Candidate[] = [];
      targets.forEach((target, i) => {
        const editors = first[i];
        if (!editors || editors.some(e => e.busy || e.tagId !== target.tagId)) return;
        const dirty = editors.filter(e => e.dirty);
        // Workspace maintenance may dismiss clean reviews, never save a draft.
        if (dirty.length > 1 || (!sessionId && dirty.length)) return;
        const owner = sessionId ? dirty[0] ?? editors[0] : undefined;
        candidates.push({ target, editors, owner });
      });
      // Bound SQL parameters and refresh ownership after the first round trip.
      for (let start = 0; start < candidates.length; start += 100) {
        const batch = candidates.slice(start, start + 100);
        const current = await inspect(batch.map(c => c.target.filePath));
        const ready = batch.filter((c, i) => unchanged(c, current[i]));
        const unowned = ready.filter(c => !c.owner);
        const operations = ready.map(async candidate => {
          if (candidate.owner && await keep(candidate, candidate.owner)) record(candidate);
        });
        if (unowned.length) {
          operations.push(reviewUnowned(unowned.map(c => c.target)).then(ids => {
            for (const candidate of unowned) if (ids.has(candidate.target.id)) record(candidate);
          }).catch(error => {
            writeError = error;
            logger.main.error('[HistoryManager] Failed to review pending files', error);
          }));
        }
        await Promise.all(operations);
      }
    }
    if (writeError && !completed.length) throw writeError;
    const cleared = new Set(completed.map(c => c.filePath));
    const clearedFiles = [...cleared];
    const skippedFiles = rows.filter(row => !cleared.has(row.filePath)).map(row => row.filePath);
    if (completed.length) {
      const event: PendingCleared = { workspacePath, sessionId, completed, clearedFiles };
      for (const window of getProjectWindows()) {
        try {
          window.webContents.send('history:pending-cleared', event);
        } catch (error) {
          logger.main.warn('[HistoryManager] Could not notify a window of completed reviews', error);
        }
      }
    }
    return { count: cleared.size, clearedFiles, skippedFiles };
  } finally {
    for (const target of targets) reserved.delete(target.filePath);
  }
}
