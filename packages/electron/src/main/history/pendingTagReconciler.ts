/**
 * Gathers the facts {@link decidePendingTagFate} needs, applies its verdict,
 * and reports what it did.
 *
 * This is the read-path half of #1403. It runs on the renderer-facing IPC only
 * (`history:get-pending-tags`, `history:get-diff-baseline`), never on the
 * main-process paths that AI providers use while an edit is in flight — those
 * call `historyManager.getPendingTags` directly and must keep seeing the raw
 * row.
 *
 * Retiring flips `metadata.status` to `reviewed`; the row and its compressed
 * baseline stay in `document_history`. Nothing here deletes.
 */
import * as fs from 'fs';
import type { HistoryManager, HistoryTag } from '../HistoryManager';
import { getGitFactsForFile, UNKNOWN_GIT_FACTS } from './fileGitFacts';
import { isSessionSubscribedAnywhere } from '../file/WorkspaceEventBus';
import { logger } from '../utils/logger';
import {
  decidePendingTagFate,
  PENDING_TAG_RECONCILE_GRACE_MS,
  type PendingTagFateReason,
} from './pendingTagReconcile';

/**
 * Don't read a file into memory just to compare it with a baseline past this
 * size. A pending tag on something this large is vanishingly rare, and the
 * fallback (no disk content -> `keep`) is the safe direction.
 */
const MAX_DISK_COMPARE_BYTES = 10 * 1024 * 1024;

function readDiskContent(filePath: string): { fileExists: boolean; diskContent: string | null } {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { fileExists: false, diskContent: null };
    if (stat.size > MAX_DISK_COMPARE_BYTES) return { fileExists: true, diskContent: null };
    return { fileExists: true, diskContent: fs.readFileSync(filePath, 'utf-8') };
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { fileExists: false, diskContent: null };
    // Unreadable for some other reason (permissions, a device node). Don't
    // conclude anything from that.
    return { fileExists: true, diskContent: null };
  }
}

/**
 * Reconcile the pending tags for one file and return the ones that survive.
 *
 * Retire through the same manager that served the read so its pending-files
 * cache cannot keep serving the tag it just dropped.
 *
 * Retirements are logged with their reason so the distribution is visible in
 * `main.log` — the observability the destructive-paths rule asks for, and the
 * only way a later session can tell whether this is firing at all.
 */
export async function reconcilePendingTagsForFile(
  manager: HistoryManager,
  filePath: string,
): Promise<HistoryTag[]> {
  const tags = await manager.getPendingTags(filePath, { strict: true });
  if (tags.length === 0) return tags;

  const { fileExists, diskContent } = readDiskContent(filePath);

  // Only pay for git when content alone can't settle it. Every surviving tag
  // here already differs from disk, which is the case the git signal exists for.
  const needsGit = tags.some((tag) => diskContent === null || tag.content !== diskContent);
  const gitFacts = fileExists && needsGit ? await getGitFactsForFile(filePath) : UNKNOWN_GIT_FACTS;

  const now = Date.now();
  const survivors: HistoryTag[] = [];
  const retired: Array<{ tagId: string; reason: PendingTagFateReason }> = [];

  for (const tag of tags) {
    const createdAt = tag.createdAt?.getTime?.();
    // A tag with no usable timestamp reads as brand new, so the grace guard
    // keeps it. Never judge a tag we can't date.
    const ageMs = Number.isFinite(createdAt) ? now - (createdAt as number) : 0;

    const fate = decidePendingTagFate({
      baseline: tag.content,
      diskContent,
      fileExists,
      isTracked: gitFacts.isTracked,
      isUncommitted: gitFacts.isUncommitted,
      ageMs,
      sessionIsActive: tag.sessionId ? isSessionSubscribedAnywhere(tag.sessionId) : false,
      graceMs: PENDING_TAG_RECONCILE_GRACE_MS,
    });

    if (fate.action === 'keep') {
      survivors.push(tag);
      continue;
    }

    try {
      await manager.updateTagStatus(filePath, tag.id, 'reviewed');
      retired.push({ tagId: tag.id, reason: fate.reason });
    } catch (error) {
      // Failing to retire is harmless — the tag stays pending and we try again
      // on the next read. Keep showing it rather than hiding a live diff.
      logger.main.warn('[pendingTagReconciler] Failed to retire pending tag:', {
        filePath,
        tagId: tag.id,
        reason: fate.reason,
        error,
      });
      survivors.push(tag);
    }
  }

  if (retired.length > 0) {
    logger.main.info('[pendingTagReconciler] Retired stale pending tags:', {
      filePath,
      count: retired.length,
      reasons: retired.map((r) => r.reason),
    });
  }

  return survivors;
}
