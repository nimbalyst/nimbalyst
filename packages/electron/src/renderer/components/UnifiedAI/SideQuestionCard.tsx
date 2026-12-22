import React, { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MarkdownRenderer } from '@nimbalyst/runtime/ui/AgentTranscript/components/MarkdownRenderer';
import { dismissSideQuestionAtom, sessionSideQuestionAtom } from '../../store/atoms/sideQuestion';

/**
 * The `/btw` answer card above the composer. It is not a transcript row: the
 * question and answer disappear when dismissed and are never sent to the agent.
 */
export function SideQuestionCard({ sessionId }: { sessionId: string }) {
  const card = useAtomValue(sessionSideQuestionAtom(sessionId));
  const dismiss = useSetAtom(dismissSideQuestionAtom);
  const close = useCallback(() => dismiss(sessionId), [dismiss, sessionId]);
  const copy = useCallback(() => {
    if (card?.status === 'answered') void navigator.clipboard.writeText(card.answer).catch(() => {});
  }, [card]);

  if (!card) return null;
  return (
    <section
      className="side-question-card mx-3 my-2 rounded-md border border-nim bg-nim-secondary px-3 py-2 text-sm text-nim-primary"
      aria-label="Side question"
      aria-busy={card.status === 'pending'}
      data-testid="side-question-card"
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}
    >
      <div className="flex items-start gap-2">
        <span className="shrink-0 rounded bg-nim-tertiary px-1.5 text-xs font-medium text-nim-muted">btw</span>
        <p className="min-w-0 flex-1 select-text whitespace-pre-wrap break-words text-nim-muted">{card.question || '(no question)'}</p>
        {card.status === 'answered' && (
          <button type="button" className="text-xs text-nim-accent" onClick={copy}>Copy</button>
        )}
        <button type="button" className="text-xs text-nim-accent" onClick={close}>
          {card.status === 'pending' ? 'Cancel' : 'Dismiss'}
        </button>
      </div>
      <div className="mt-1 max-h-[60vh] overflow-y-auto select-text" role="status" aria-live="polite">
        {card.status === 'pending' && <p className="text-nim-muted">Thinking...</p>}
        {card.status === 'answered' && <MarkdownRenderer content={card.answer} />}
        {card.status === 'failed' && <p className="text-nim-error">{card.error}</p>}
      </div>
      <p className="mt-1 text-xs text-nim-faint">Not added to the conversation. The agent does not see this.</p>
    </section>
  );
}
