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

export type QuestionWidgetSource = 'row' | 'fallback';

/** Set to `fallback` around the widgets PendingQuestionFallback draws. */
export const QuestionWidgetSourceContext = createContext<QuestionWidgetSource>('row');

const rowMounts = new Map<string, number>();
const fallbackMounts = new Map<string, number>();
const listeners = new Set<() => void>();
let version = 0;

function bump(map: Map<string, number>, id: string, delta: number): void {
  const next = (map.get(id) ?? 0) + delta;
  if (next <= 0) map.delete(id);
  else map.set(id, next);
  version++;
  for (const listener of listeners) listener();
}

export function useRegisterQuestionWidget(id: string): void {
  const source = useContext(QuestionWidgetSourceContext);
  useLayoutEffect(() => {
    if (!id) return;
    const map = source === 'fallback' ? fallbackMounts : rowMounts;
    bump(map, id, 1);
    return () => bump(map, id, -1);
  }, [id, source]);
}

export function rowQuestionWidgetCount(id: string): number {
  return rowMounts.get(id) ?? 0;
}

export function mountedQuestionWidgetCount(id: string): number {
  return rowQuestionWidgetCount(id) + (fallbackMounts.get(id) ?? 0);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders the caller whenever any question widget mounts or unmounts. */
export function useQuestionWidgetMountsVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}
