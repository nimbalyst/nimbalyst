/**
 * Which question tool call ids have a widget mounted right now (#2126).
 *
 * PendingQuestionFallback draws a form for a prompt main is waiting on only
 * while no transcript row widget for that id is mounted: a row that exists but
 * is collapsed, virtualized away or filtered out does not count. The fallback's
 * own widgets register as `fallback` so they never hide themselves.
 *
 * Registration runs in a layout effect and notifies subscribers, so a row
 * widget that mounts hides the fallback in the same commit, before paint.
 */

import { createContext, useContext, useLayoutEffect, useSyncExternalStore } from 'react';
import { getCodexToolLookupAliases, parseCodexToolLookupId } from '../../../../ai/server/toolLookupIds';

export type QuestionWidgetSource = 'row' | 'fallback';

/** Set to `fallback` around the widgets PendingQuestionFallback draws. */
export const QuestionWidgetSourceContext = createContext<QuestionWidgetSource>('row');

const rowMounts = new Map<string, number>();
const listeners = new Set<() => void>();
let version = 0;

function updateMounts(keys: string[], delta: number): void {
  for (const key of keys) {
    const next = (rowMounts.get(key) ?? 0) + delta;
    if (next <= 0) rowMounts.delete(key);
    else rowMounts.set(key, next);
  }
  version++;
  for (const listener of listeners) listener();
}

function isUniqueCallId(id: string): boolean {
  return id.startsWith('exec-') || id.startsWith('call_');
}

// The MCP waiter uses the raw call id before a transcript row even exists.
// Share local edits and submission state for unique Codex calls, but keep
// turn-scoped keys for reusable ids such as item_0. IPC always uses the
// original widget id.
export function questionStateKey(sessionId: string, id: string): string {
  const raw = parseCodexToolLookupId(id)?.itemId ?? id;
  return isUniqueCallId(raw) ? JSON.stringify([sessionId, raw]) : id;
}

export function useRegisterQuestionWidget(sessionId: string, id: string, pending: boolean): void {
  const source = useContext(QuestionWidgetSourceContext);
  useLayoutEffect(() => {
    if (!id || source === 'fallback') return;
    // Keep the exact match through completion while the pending list catches
    // up. A closed row must not claim a reusable alias from a later turn.
    const keys = getCodexToolLookupAliases(id)
      .filter(alias => alias === id || pending || isUniqueCallId(alias))
      .map(alias => JSON.stringify([sessionId, alias]));
    updateMounts(keys, 1);
    return () => updateMounts(keys, -1);
  }, [sessionId, id, pending, source]);
}

export function rowQuestionWidgetCount(sessionId: string, id: string): number {
  return rowMounts.get(JSON.stringify([sessionId, id])) ?? 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders the caller whenever any question widget mounts or unmounts. */
export function useQuestionWidgetMountsVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}
