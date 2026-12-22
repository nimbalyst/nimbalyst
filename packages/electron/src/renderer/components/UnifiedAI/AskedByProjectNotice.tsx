import React from 'react';
import { useAtomValue } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { sessionAskedByProjectAtom } from '../../store/atoms/sessions';

/**
 * Tells the user of a session started by another project's agent (ask_project)
 * what leaves it. They can type here, and a later answer may draw on it.
 */
export const AskedByProjectNotice: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const project = useAtomValue(sessionAskedByProjectAtom(sessionId));
  if (!project) return null;
  return (
    <div className="asked-by-project-notice flex items-start gap-2 px-3 py-2 text-xs text-[var(--nim-text-muted)] bg-[var(--nim-bg-secondary)] border-b border-[var(--nim-border)] select-text">
      <MaterialSymbol icon="forum" size={16} />
      <span>
        Shared with an agent in <strong className="font-medium text-[var(--nim-text)]">{project}</strong>.
        {' '}It gets the final response to each question it asks. Those responses can draw on anything in this session, including what you write.
      </span>
    </div>
  );
};
