/** What the parts of the Remote hosts page share: its classes, and the Copy button. */

import React, { useCallback, useEffect, useState } from 'react';
import { HOST_CONTROLS } from '../../../../shared/remoteHostSentences';
import type { RemoteHostLine, RemoteHostNoticeTone } from './remoteHostCardView';

export const headingClass = 'text-[13px] font-semibold text-[var(--nim-text)] mb-1';
export const hintClass = 'text-[12px] leading-relaxed text-[var(--nim-text-muted)]';
export const textClass = 'text-[12px] leading-relaxed text-[var(--nim-text)]';
export const linkClass = 'text-[12px] text-[var(--nim-link)] hover:text-[var(--nim-link-hover)] disabled:opacity-50';
export const buttonClass =
  'px-3 py-1.5 text-[13px] rounded-md border border-[var(--nim-border)] bg-[var(--nim-bg)] text-[var(--nim-text)] hover:border-[var(--nim-primary)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors';
export const primaryButtonClass =
  'px-3 py-1.5 text-[13px] rounded-md bg-[var(--nim-primary)] text-[var(--nim-on-primary)] hover:bg-[var(--nim-primary-hover)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors';
export const inputClass =
  'w-full px-2.5 py-1.5 text-[13px] bg-[var(--nim-bg)] border border-[var(--nim-border)] rounded-md text-[var(--nim-text)] outline-none focus:border-[var(--nim-border-focus)]';

export const TONE_CLASS: Record<RemoteHostLine['tone'], string> = {
  ready: 'text-[var(--nim-success)]',
  pending: 'text-[var(--nim-text-muted)]',
  problem: 'text-[var(--nim-error)]',
  muted: 'text-[var(--nim-text-muted)]',
};

/** Puts a line at the top of the page's Hosts section. */
export type AddNotice = (text: string, tone: RemoteHostNoticeTone) => void;

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // IPC prefixes a thrown error with the channel; the person needs main's own words.
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/** `what`: what is copied, for its label; the text itself unless it is too long to be read out. */
export function CopyButton({ text, what = text, primary = false }: { text: string; what?: string; primary?: boolean }): React.ReactElement {
  // Each successful copy counts up; the effect owns the timer that resets it, so a later copy restarts it, leaving
  // cancels it, and nothing is scheduled by a copy that finishes after the card is gone.
  const [copies, setCopies] = useState(0);
  useEffect(() => {
    if (copies === 0) return undefined;
    const timer = setTimeout(() => setCopies(0), 1_500);
    return () => clearTimeout(timer);
  }, [copies]);
  const copy = useCallback(() => {
    void navigator.clipboard.writeText(text).then(() => setCopies((n) => n + 1), () => setCopies(0));
  }, [text]);
  return <button type="button" className={primary ? primaryButtonClass : buttonClass} onClick={copy} aria-label={`Copy ${what}`}>{copies > 0 ? 'Copied' : HOST_CONTROLS.copy}</button>;
}

export function CopyCommand({ command }: { command: string }): React.ReactElement {
  return (
    <div className="remote-host-command flex items-center gap-2 mt-1">
      <code className="remote-host-command-text select-text">{command}</code>
      <CopyButton text={command} />
    </div>
  );
}
