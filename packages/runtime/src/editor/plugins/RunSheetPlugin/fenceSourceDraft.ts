/**
 * The draft behind a block's Edit toggle, shared by the run sheet blocks and
 * the 2x2 block. The fence body shows as text and is saved when the person
 * is done. If the body changes underneath the open draft (an agent edit, the
 * same file open in another editor), saving does not overwrite it: the draft
 * is kept and `conflict` is true until the person replaces the newer body or
 * discards the draft.
 *
 * The check happens twice: against the last rendered body, and inside the
 * write itself, against the node as it is in that editor update. A change
 * that reached the node before the block re-rendered is caught by the second.
 */

import { useEffect, useState } from 'react';

export interface FenceSourceDraft {
  editing: boolean;
  draft: string;
  setDraft(next: string): void;
  /** The body changed since the draft was opened. */
  conflict: boolean;
  start(): void;
  /** Writes the draft and closes, unless there is a conflict. */
  save(): void;
  /** Writes the draft over the newer body. */
  replace(): void;
  /** Drops the draft and closes. */
  discard(): void;
}

/**
 * Writes `next` into the node. With `expected`, only when the node's current
 * body equals it; null writes over whatever is there. Returns whether it wrote.
 */
export type FenceSourceWrite = (next: string, expected: string | null) => boolean;

export function useFenceSourceDraft(source: string, write: FenceSourceWrite): FenceSourceDraft {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(source);
  // The body the draft started from; a different `source` means it changed meanwhile.
  const [base, setBase] = useState(source);
  // The node differed from `base` when a save tried to write.
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (!editing) setDraft(source);
  }, [source, editing]);
  const conflict = editing && (source !== base || stale);

  return {
    editing,
    draft,
    setDraft,
    conflict,
    start: () => {
      setBase(source);
      setDraft(source);
      setStale(false);
      setEditing(true);
    },
    save: () => {
      if (conflict) return;
      if (draft !== base && !write(draft, base)) {
        setStale(true);
        return;
      }
      setEditing(false);
    },
    replace: () => {
      setEditing(false);
      write(draft, null);
    },
    discard: () => {
      setEditing(false);
      setDraft(source);
    },
  };
}
