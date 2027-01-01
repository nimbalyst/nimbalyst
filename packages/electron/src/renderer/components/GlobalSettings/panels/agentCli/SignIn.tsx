import React from 'react';

const SMALL_BUTTON = 'btn-small py-1.5 px-3 rounded text-xs font-medium cursor-pointer transition-all bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]';

/** One button per way to sign in; the selected one is highlighted. */
export function AuthMethodPicker<T extends string>({ methods, selected, onSelect }: {
  methods: readonly { id: T; label: string; testId?: string }[];
  selected: T;
  onSelect: (method: T) => void;
}): React.ReactElement {
  return (
    <div className="auth-method-buttons mb-4 flex gap-2">
      {methods.map(({ id, label, testId }) => (
        <button
          key={id}
          className={`auth-method-button flex-1 py-2.5 px-4 rounded-md text-[13px] font-medium cursor-pointer transition-all border ${
            selected === id
              ? 'border-2 border-[var(--nim-primary)] bg-[rgba(59,130,246,0.1)] text-[var(--nim-primary)]'
              : 'border-[var(--nim-border)] bg-[var(--nim-bg-secondary)] text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-border-focus)]'
          }`}
          onClick={() => onSelect(id)}
          data-testid={testId}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** The account in use, with Refresh and sign-out buttons. */
export function SignedInBox({ title, account, busy, signOutLabel, signOutTestId, onRefresh, onSignOut }: {
  title: string;
  account?: string;
  busy?: boolean;
  signOutLabel: string;
  signOutTestId?: string;
  onRefresh: () => void;
  onSignOut: () => void;
}): React.ReactElement {
  return (
    <div className="status-box-success mb-4 py-3.5 px-4 rounded-lg text-[13px] flex items-center gap-3 justify-between bg-[rgba(16,185,129,0.08)] border border-[rgba(16,185,129,0.2)]">
      <div className="flex items-center gap-3 flex-1">
        <span className="status-box-icon text-xl leading-none shrink-0 text-[var(--nim-success)]">✓</span>
        <div className="status-box-content flex flex-col gap-1 flex-1">
          <span className="status-box-title font-semibold text-sm text-[var(--nim-text)]">{title}</span>
          {account && <span className="status-box-subtitle text-xs text-[var(--nim-text-muted)]">{account}</span>}
        </div>
      </div>
      <div className="status-box-actions flex gap-2 shrink-0">
        <button className={SMALL_BUTTON} onClick={onRefresh} disabled={busy}>Refresh</button>
        <button className={SMALL_BUTTON} onClick={onSignOut} disabled={busy} data-testid={signOutTestId}>{signOutLabel}</button>
      </div>
    </div>
  );
}
