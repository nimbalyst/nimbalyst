/**
 * Which question tool call ids have a widget mounted right now. Read by
 * PendingQuestionFallback to log a pending prompt that never got a form
 * (#2126). Counts, not a set: a fallback and a row widget can overlap for one
 * commit.
 */

import { useEffect } from 'react';

const mountedQuestionWidgets = new Map<string, number>();

export function useRegisterQuestionWidget(id: string): void {
  useEffect(() => {
    if (!id) return;
    mountedQuestionWidgets.set(id, (mountedQuestionWidgets.get(id) ?? 0) + 1);
    return () => {
      const next = (mountedQuestionWidgets.get(id) ?? 1) - 1;
      if (next <= 0) mountedQuestionWidgets.delete(id);
      else mountedQuestionWidgets.set(id, next);
    };
  }, [id]);
}

export function mountedQuestionWidgetCount(id: string): number {
  return mountedQuestionWidgets.get(id) ?? 0;
}
