import React from 'react';
import { settingAnchor, type SettingId } from '../../../Settings/settingsControls';

/** A titled block on an agent's settings page. */
export function PanelSection({ title, settingId, className = '', testId, children }: {
  title: React.ReactNode;
  settingId?: SettingId;
  className?: string;
  testId?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div
      {...settingAnchor(settingId)}
      data-testid={testId}
      className={`${className} provider-panel-section mb-4 border-b border-[var(--nim-border)] py-4 last:mb-0 last:border-b-0 last:pb-0`}
    >
      <h4 className="provider-panel-section-title mb-3 flex items-center gap-2 text-base font-semibold text-[var(--nim-text)]">{title}</h4>
      {children}
    </div>
  );
}

/** Muted text on an agent's settings page. */
export function PanelText({ children }: { children: React.ReactNode }): React.ReactElement {
  return <p className="mb-3 text-[13px] leading-relaxed text-[var(--nim-text-muted)] last:mb-0">{children}</p>;
}

export function InlineCode({ children }: { children: React.ReactNode }): React.ReactElement {
  return <code className="select-text rounded bg-[var(--nim-code-bg)] px-1 text-[var(--nim-code-text)]">{children}</code>;
}

/** A line of state: green when all is well, amber when something is missing, no dot while unknown. */
export function StatusRow({ ok, testId, children }: { ok?: boolean; testId?: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div className="flex items-center gap-2 text-[13px] text-[var(--nim-text)]" role="status">
      {ok !== undefined && (
        <span className={`h-2 w-2 shrink-0 rounded-full ${ok ? 'bg-[var(--nim-success)]' : 'bg-[var(--nim-warning)]'}`} />
      )}
      <span className="select-text" data-testid={testId}>{children}</span>
    </div>
  );
}
