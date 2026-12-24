import { normalizePath } from '../../shared/pathUtils';
import type { PendingCleared, ReviewAttachment, ReviewRequest, ReviewResponse } from '../../shared/ipc/bulkReview';
import { DocumentModelRegistry } from './document-model/DocumentModelRegistry';
import { errorNotificationService } from './ErrorNotificationService';

export interface BulkReviewParticipant {
  inspect(): { tagId: string | null; dirty: boolean; busy: boolean; revision: number };
  keep(tagId: string, revision: number): Promise<boolean>;
  cleared(tagId: string, revision: number): Promise<void>;
}

// Registration identity distinguishes a remount at the same path and revision.
const participants = new Map<string, Map<string, BulkReviewParticipant>>();

export function registerBulkReviewParticipant(filePath: string, participant: BulkReviewParticipant): () => void {
  const path = normalizePath(filePath);
  const id = crypto.randomUUID();
  const entries = participants.get(path) ?? new Map<string, BulkReviewParticipant>();
  participants.set(path, entries);
  entries.set(id, participant);
  return () => {
    if (entries.delete(id) && !entries.size) participants.delete(path);
  };
}

function inspect(filePath: string): ReviewAttachment[] | null {
  try {
    const path = normalizePath(filePath);
    // Main can verify root aliases on disk. The renderer cannot prove that
    // two differently spelled model keys share a draft or a review identity.
    const folded = path.toLowerCase();
    const ambiguous = (key: string) => key !== path && key.toLowerCase() === folded;
    if (Array.from(participants.keys()).some(ambiguous) ||
      DocumentModelRegistry.getRegisteredPaths().map(normalizePath).some(ambiguous)) return null;
    const entries = participants.get(path);
    const editors = Array.from(entries ?? [], ([id, participant]) => ({ ...participant.inspect(), id }));
    // A model without a presenter (hydrating, hidden or unmounting) is not a
    // closed document. Never allow main to clear it on a missing registration.
    const model = DocumentModelRegistry.getState(filePath);
    if (model && (model.attachCount > editors.length ||
      (model.isDirty && !editors.some(e => e.dirty || e.busy)))) return null;
    return editors;
  } catch {
    return null;
  }
}

export async function handleBulkReview(request: ReviewRequest): Promise<ReviewResponse> {
  if (request.expiresAt <= Date.now()) return false;
  if (request.kind === 'inspect') return request.files.map(inspect);
  const { target, owner } = request;
  const entries = participants.get(normalizePath(target.filePath));
  const participant = entries?.get(owner.id);
  const live = inspect(target.filePath);
  const current = live?.find(editor => editor.id === owner.id);
  if (!participant || !current || current.revision !== owner.revision || current.dirty !== owner.dirty ||
    live?.some(editor => editor.busy || editor.tagId !== target.tagId || (editor.id !== owner.id && editor.dirty))) {
    return false;
  }
  return participant.keep(target.tagId, owner.revision);
}

const acknowledged = new WeakMap<BulkReviewParticipant, string>();

export function handlePendingCleared(event: PendingCleared): void {
  // A legacy path-only broadcast never authorizes changing an editor.
  for (const { filePath, tagId, recipients } of event.completed ?? []) {
    const entries = participants.get(normalizePath(filePath));
    for (const { id, revision } of recipients) {
      const participant = entries?.get(id);
      if (!participant || acknowledged.get(participant) === tagId) continue;
      const state = participant.inspect();
      if (state.busy || state.dirty || state.tagId !== tagId || state.revision !== revision) continue;
      acknowledged.set(participant, tagId);
      // The participant checks the revision again after any asynchronous read.
      void participant.cleared(tagId, revision).catch(() => {
        acknowledged.delete(participant);
        errorNotificationService.showWarning('Review update failed', 'Check the open document before continuing.');
      });
    }
  }
}

export async function keepSessionReviews(workspacePath: string, sessionIds: string[]): Promise<void> {
  const results = await Promise.allSettled([...new Set(sessionIds)].map(async sessionId =>
    window.electronAPI.history.clearPendingForSession(workspacePath, sessionId)));
  if (results.some(result => result.status === 'rejected')) {
    errorNotificationService.showError('Keep All failed', 'Check the pending reviews and try again.');
    return;
  }
  const skipped = results.flatMap(result => result.status === 'fulfilled' ? result.value.skippedFiles : []);
  if (skipped.length) {
    errorNotificationService.showWarning('Keep All incomplete',
      `Could not confirm ${skipped.length} file${skipped.length === 1 ? '' : 's'}. Check the open editors and try again.`,
      { allowDuplicate: true });
  }
}
