import React from 'react';
import { useAtomValue } from 'jotai';
import { sessionListUnreadIdsAtom } from '../../store/atoms/sessions';

/**
 * Unread toggle in the session list filter bar, beside Archived (#1307).
 * Subscribes to the unread set itself so the list does not re-render when
 * only the count changes. With no unread sessions it shows only the dot.
 */
export function SessionListUnreadFilterButton({ scopeKey, active, onToggle }: {
  scopeKey: string;
  active: boolean;
  onToggle: () => void;
}) {
  const count = useAtomValue(sessionListUnreadIdsAtom(scopeKey)).length;
  const label = active ? 'Show all sessions' : 'Show only unread sessions';
  return (
    <button
      type="button"
      className={`session-history-unread-filter flex items-center justify-center gap-1 px-1.5 py-1 text-xs leading-none rounded border cursor-pointer transition-all duration-150 outline-none ${active
        ? 'bg-[var(--nim-primary)] border-[var(--nim-primary)] text-white hover:opacity-90'
        : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text-faint)] hover:bg-[var(--nim-bg-tertiary)] hover:border-[var(--nim-primary)] hover:text-[var(--nim-text)]'}`}
      onClick={onToggle}
      title={label}
      aria-label={label}
      aria-pressed={active}
      data-testid="session-list-unread-filter"
    >
      <svg width="12" height="12" viewBox="0 0 16 16" style={active ? undefined : { color: 'var(--nim-primary)' }} aria-hidden="true">
        <circle cx="8" cy="8" r="4" fill="currentColor" />
      </svg>
      {count > 0 && (
        <span className={`session-history-unread-count text-[11px] tabular-nums ${active ? '' : 'text-[var(--nim-text-muted)]'}`}>{count}</span>
      )}
    </button>
  );
}
