/**
 * Unsubmitted answers to decision blocks, kept outside React so they survive
 * the block remounting. An editor that re-applies the file's markdown when an
 * agent edits it remounts every block; without this, editing a step above a
 * question would wipe a half-made answer below it.
 *
 * Keyed by page, the block's id as shown and `decisionQuestionFingerprint`:
 * the id tells apart two blocks that ask the same thing, and the fingerprint
 * makes a rewritten question start empty. A block written without an id is
 * keyed by the id derived from its question, which is the same on every open;
 * two such blocks with the same wording derive the same id, so the block passes
 * a null id and is not cached. In memory only, per window, bounded; nothing is
 * persisted.
 */

import type { DecisionResolvedValue, FeedbackAnswer } from "@nimbalyst/collab-protocol";

export interface DecisionDraftSnapshot {
  /** The selection or text in the answer control. */
  draft?: FeedbackAnswer;
  /** The written conclusion on a rating's seal bar. */
  conclusion: string;
  /** Whether the seal bar was open, and the outcome picked in it. */
  sealing: boolean;
  sealOutcome?: DecisionResolvedValue;
}

/** Which block a draft belongs to. Not cached when any part is null. */
export interface DecisionDraftKey {
  filePath: string | null;
  /** The block's id as shown (written or derived); null when another block in the page shows the same one. */
  blockId: string | null;
  fingerprint: string;
}

/** Enough for every open question in a few sheets; the oldest goes first. */
const MAX_ENTRIES = 200;

const drafts = new Map<string, DecisionDraftSnapshot>();

function keyOf({ filePath, blockId, fingerprint }: DecisionDraftKey): string | null {
  return filePath === null || blockId === null ? null : JSON.stringify([filePath, blockId, fingerprint]);
}

export function readDecisionDraft(key: DecisionDraftKey): DecisionDraftSnapshot | undefined {
  const id = keyOf(key);
  return id === null ? undefined : drafts.get(id);
}

export function writeDecisionDraft(key: DecisionDraftKey, snapshot: DecisionDraftSnapshot): void {
  const id = keyOf(key);
  if (id === null) return;
  drafts.delete(id);
  drafts.set(id, snapshot);
  while (drafts.size > MAX_ENTRIES) {
    const oldest = drafts.keys().next().value;
    if (oldest === undefined) break;
    drafts.delete(oldest);
  }
}

export function clearDecisionDraft(key: DecisionDraftKey): void {
  const id = keyOf(key);
  if (id !== null) drafts.delete(id);
}

/**
 * Drops drafts written for an earlier wording of this block's question and
 * says whether any was dropped while the current wording has none, so the
 * block can tell the person their answer was not carried over. `replaced` is
 * the key the same mounted block had before its question was rewritten in
 * place (its derived id may have changed with the question); besides it, any
 * draft on this page under the same block id with another fingerprint counts.
 */
export function takeReplacedDecisionDraft(key: DecisionDraftKey, replaced: DecisionDraftKey | null): boolean {
  let dropped = false;
  const replacedId = replaced && replaced.fingerprint !== key.fingerprint ? keyOf(replaced) : null;
  if (replacedId !== null && drafts.delete(replacedId)) dropped = true;
  if (key.filePath !== null && key.blockId !== null) {
    for (const id of [...drafts.keys()]) {
      const [filePath, blockId, fingerprint] = JSON.parse(id) as [string, string, string];
      if (filePath === key.filePath && blockId === key.blockId && fingerprint !== key.fingerprint) {
        drafts.delete(id);
        dropped = true;
      }
    }
  }
  const current = keyOf(key);
  return dropped && (current === null || !drafts.has(current));
}
