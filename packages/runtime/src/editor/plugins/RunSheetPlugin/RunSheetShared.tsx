/**
 * Pieces every run sheet block shares: the frame with its Edit toggle, the
 * "could not be read" state and the owner chip.
 */

import React, { type JSX, type ReactNode } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { useLexicalEditable } from '@lexical/react/useLexicalEditable';
import { $getNodeByKey, type NodeKey } from 'lexical';

import { $isRunSheetBlockNode, type RunSheetBlockKind } from './RunSheetNodeCore';
import type { RunSheetSessionState } from './runSheetHost';
import { useFenceSourceDraft } from './fenceSourceDraft';
import { useRunSheetHost, useRunSheetSession } from './runSheetLive';

const KIND_LABEL: Record<RunSheetBlockKind, string> = { steps: 'Steps', findings: 'Findings', ship: 'Ship state' };

/** Writes the node's body; false when `next` declined (returned null) or the node is gone. */
export function writeBlockSource(editor: ReturnType<typeof useLexicalComposerContext>[0], nodeKey: NodeKey, next: (current: string) => string | null): boolean {
  let written = false;
  editor.update(() => {
    const node = $getNodeByKey(nodeKey);
    if (!$isRunSheetBlockNode(node)) return;
    const current = node.getSource();
    const value = next(current);
    if (value === null) return;
    written = true;
    if (value !== current) node.setSource(value);
  });
  return written;
}

/**
 * The block's outer frame. "Edit" swaps the widget for the fence body as
 * text, saved on blur, so the block can be changed without source mode.
 *
 * If the body changes underneath an open draft (an agent edit, the other
 * editor on the same file), saving does not overwrite it: the draft is kept
 * and the person chooses to replace the newer body or discard the draft.
 */
export function RunSheetFrame({
  kind,
  source,
  nodeKey,
  summary,
  children,
}: {
  kind: RunSheetBlockKind;
  source: string;
  nodeKey: NodeKey;
  summary?: ReactNode;
  children: ReactNode;
}): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const editable = useLexicalEditable();
  const { editing, draft, setDraft, conflict, start, save, replace, discard } = useFenceSourceDraft(source, (next, expected) =>
    writeBlockSource(editor, nodeKey, (current) => (expected === null || current === expected ? next : null)),
  );

  return (
    <div className={`run-sheet-block run-sheet-block--${kind}`} contentEditable={false} data-testid={`run-sheet-${kind}`}>
      <div className="run-sheet-head">
        <span className="run-sheet-kind">{KIND_LABEL[kind]}</span>
        <span className="run-sheet-summary">{summary}</span>
        {editable ? (
          <button
            type="button"
            className="run-sheet-edit"
            aria-label={editing ? 'Done' : `Edit ${KIND_LABEL[kind].toLowerCase()} source`}
            data-testid={`run-sheet-${kind}-edit`}
            onClick={() => (editing ? save() : start())}
          >
            {editing ? 'Done' : 'Edit'}
          </button>
        ) : null}
      </div>
      {conflict ? (
        <div className="run-sheet-edit-conflict" role="alert" data-testid="run-sheet-edit-conflict">
          <span>This block changed while you were editing it. Your draft is kept.</span>
          <button type="button" className="run-sheet-edit" onClick={replace} data-testid="run-sheet-edit-replace">
            Replace with my edit
          </button>
          <button type="button" className="run-sheet-edit" onClick={discard} data-testid="run-sheet-edit-discard">
            Discard my edit
          </button>
        </div>
      ) : null}
      {editing ? (
        <textarea
          className="run-sheet-source"
          value={draft}
          autoFocus
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => event.stopPropagation()}
        />
      ) : (
        children
      )}
    </div>
  );
}

/** A body that did not parse still renders, with its text, so the author can fix it. */
export function RunSheetBroken({ kind, source, error }: { kind: RunSheetBlockKind; source: string; error: string }): JSX.Element {
  return (
    <div className="run-sheet-broken" data-testid="run-sheet-broken">
      <div className="run-sheet-broken-note">
        {KIND_LABEL[kind]} could not be read. {error}
      </div>
      <pre className="run-sheet-broken-body select-text">{source}</pre>
    </div>
  );
}

const STATE_LABEL: Record<RunSheetSessionState, string> = {
  running: 'Running',
  waiting: 'Waiting for input',
  idle: 'Idle',
  error: 'Error',
  unknown: '',
};

function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) : id;
}

/**
 * Who owns a step or reviews a round. With a host it shows the session's
 * live state, title, model and effort, and opens the session on click.
 */
export function OwnerChip({ owner, filePath, role }: { owner: string; filePath: string | null; role?: string }): JSX.Element {
  const live = useRunSheetSession(owner, filePath);
  const host = useRunSheetHost();
  const isCoordinator = owner === 'this';
  const name = live?.title || (isCoordinator ? 'Coordinator' : shortId(owner));
  const model = [live?.model, live?.effort].filter(Boolean).join(' ');
  const state: RunSheetSessionState = live?.state ?? 'unknown';
  const missing = live !== null && !live.exists;
  const title = [role, name, model, STATE_LABEL[state], missing ? 'No such session on this device' : '', isCoordinator ? '' : owner]
    .filter(Boolean)
    .join(' · ');
  const content = (
    <>
      <i className="run-sheet-owner-dot" aria-hidden="true" />
      <span className="run-sheet-owner-name">{name}</span>
    </>
  );
  const className = `run-sheet-owner run-sheet-owner--${missing ? 'missing' : state}`;
  if (!host || missing) {
    return (
      <span className={className} title={title} data-testid="run-sheet-owner">
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={className}
      title={title}
      aria-label={title}
      data-testid="run-sheet-owner"
      onClick={() => host.openSession(owner, filePath ?? '')}
    >
      {content}
    </button>
  );
}

export function CheckGlyph(): JSX.Element {
  return (
    <svg width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 6.2 5 8.6 9.6 3.6" />
    </svg>
  );
}
