/**
 * A Local wiki page in the Wiki accepts an agent's edit instead of showing it
 * for review. Accepting used to replace the editor buffer with the agent's
 * content unconditionally, so typing inside the autosave window was dropped
 * with no notice and no copy.
 *
 * By the time this runs the agent's bytes are already on disk, so saving the
 * buffer first would overwrite the agent's edit. Instead, when the buffer
 * really holds unsaved content, it is kept: a history snapshot of it is taken,
 * the agent's diff is still accepted (disk and the tag agree on the agent's
 * content, as for a clean page), and the same conflict notice ordinary tabs
 * get is raised with the agent's content. The tab's own save baseline is left
 * at the pre-agent content, so the next autosave hits the existing conflict
 * path instead of writing over the agent's edit.
 */

export interface WikiAgentEditFacts {
  /** The tab's dirty flag. */
  isDirty: boolean;
  /** The serialized editor buffer, or null when it cannot be read. */
  buffer: string | null;
  /** What this tab last saved or loaded: the content disk held before the agent wrote. */
  savedBaseline: string;
  /** The agent's content, already on disk. */
  agentContent: string;
}

export type WikiAgentEditPlan =
  /** Nothing unsaved would be lost: show the agent's content, as before. */
  | { kind: 'apply' }
  /** The buffer holds typing that is neither on disk nor the agent's content. */
  | { kind: 'keep-buffer'; unsavedContent: string; agentContent: string };

export function planAgentEditForWikiPage(facts: WikiAgentEditFacts): WikiAgentEditPlan {
  const { isDirty, buffer, savedBaseline, agentContent } = facts;
  // The dirty flag alone is not evidence: typing that was undone leaves the
  // flag set over a buffer identical to disk.
  if (!isDirty || buffer === null) return { kind: 'apply' };
  if (buffer === savedBaseline || buffer === agentContent) return { kind: 'apply' };
  return { kind: 'keep-buffer', unsavedContent: buffer, agentContent };
}

export interface WikiAgentEditDeps {
  /** Accepts the pending agent diff in the DocumentModel. */
  resolveDiff(accepted: true): Promise<void>;
  clearPendingTag(): void;
  /**
   * Reads the live editor buffer, or null when it cannot be read. Read again
   * after resolving: typing during that await does not set the dirty flag,
   * because the dirty callback is suppressed while the diff guard is up.
   */
  readBuffer(): string | null;
  /** Replaces the editor buffer with content now on disk. */
  applyDiskContent(content: string): void;
  /** Writes a document history snapshot of the unsaved buffer. */
  snapshotUnsaved(content: string): Promise<void>;
  /**
   * Re-marks the tab dirty. Resolving clears every attachment's dirty flag in
   * the DocumentModel, which would let the next file change replace the buffer.
   */
  keepBufferDirty(): void;
  /** Raises the non-blocking conflict notice with the content now on disk. */
  showConflict(diskContent: string): void;
  warn(message: string, error?: unknown): void;
}

/** One retry, then give up: the buffer itself is never touched on this path. */
async function snapshotWithRetry(
  deps: Pick<WikiAgentEditDeps, 'snapshotUnsaved' | 'warn'>,
  content: string,
): Promise<void> {
  try {
    await deps.snapshotUnsaved(content);
    return;
  } catch (err) {
    deps.warn('Snapshot of unsaved typing failed, retrying once', err);
  }
  try {
    await deps.snapshotUnsaved(content);
  } catch (err) {
    deps.warn('Snapshot of unsaved typing failed twice; the buffer is still kept', err);
  }
}

function keepBuffer(deps: WikiAgentEditDeps, agentContent: string): void {
  deps.clearPendingTag();
  deps.keepBufferDirty();
  deps.showConflict(agentContent);
}

export async function acceptAgentEditForWikiPage(
  facts: WikiAgentEditFacts,
  deps: WikiAgentEditDeps,
): Promise<WikiAgentEditPlan> {
  const plan = planAgentEditForWikiPage(facts);

  if (plan.kind === 'apply') {
    await deps.resolveDiff(true);
    // Validate against the live buffer at the point of replacement. Nothing is
    // awaited between this read and applyDiskContent.
    const live = deps.readBuffer();
    if (
      live !== null &&
      live !== facts.buffer &&
      live !== facts.savedBaseline &&
      live !== facts.agentContent
    ) {
      deps.warn(
        `Typing landed while an agent edit was being accepted (${live.length} chars); keeping the buffer`,
      );
      keepBuffer(deps, facts.agentContent);
      await snapshotWithRetry(deps, live);
      return { kind: 'keep-buffer', unsavedContent: live, agentContent: facts.agentContent };
    }
    deps.clearPendingTag();
    deps.applyDiskContent(facts.agentContent);
    return plan;
  }

  // Say what is happening before acting, so a failure partway still leaves a trace.
  deps.warn(
    `Agent edit arrived over unsaved typing (${plan.unsavedContent.length} chars); keeping the buffer`,
  );
  // The copy comes first. A failed snapshot does not stop the rest: the
  // buffer itself is never touched on this path.
  await snapshotWithRetry(deps, plan.unsavedContent);
  await deps.resolveDiff(true);
  keepBuffer(deps, plan.agentContent);
  return plan;
}

export interface FollowedAgentEditConflictFacts {
  /** The serialized editor buffer, or null when it cannot be read. */
  buffer: string | null;
  /** What this tab last saved or loaded. */
  savedBaseline: string;
  /** The agent's content, already on disk. */
  agentContent: string;
}

/**
 * A run sheet got an agent's edit while this tab was dirty. The
 * DocumentModel already left the buffer and the save baseline alone, so the
 * next save hits the conflict check; this keeps a history copy of the typing
 * first, because Reload on the notice replaces the buffer, and then raises the
 * same conflict notice an ordinary external change gets.
 */
export async function keepDraftForFollowedAgentEdit(
  facts: FollowedAgentEditConflictFacts,
  deps: Pick<WikiAgentEditDeps, 'snapshotUnsaved' | 'showConflict' | 'warn'>,
): Promise<WikiAgentEditPlan> {
  const plan = planAgentEditForWikiPage({ isDirty: true, ...facts });
  if (plan.kind === 'keep-buffer') {
    deps.warn(
      `Agent edit arrived over unsaved typing (${plan.unsavedContent.length} chars); keeping the buffer`,
    );
    await snapshotWithRetry(deps, plan.unsavedContent);
  }
  deps.showConflict(facts.agentContent);
  return plan;
}
