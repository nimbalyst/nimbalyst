/**
 * Show issues that still need action. Keep review history behind a disclosure.
 *
 * Each finding offers Accept, Close and Reopen with an optional one-line
 * reason in an editable editor, which writes the block's own node. A
 * read-only editor (the phone, the web console) draws the block as text.
 */

import React, { useEffect, useMemo, useState, type JSX } from 'react';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { useLexicalEditable } from '@lexical/react/useLexicalEditable';
import type { NodeKey } from 'lexical';

import { isUnresolvedFinding, parseFindingsFence, runSheetEditTargets, setFindingState } from '../../../core/runSheet';
import type { RunSheetFinding, RunSheetFindingState } from '../../../core/runSheetTypes';
import { OwnerChip, RunSheetBroken, RunSheetFrame, writeBlockSource } from './RunSheetShared';

const NO_FINDINGS: RunSheetFinding[] = [];

const STATE_LABEL: Record<RunSheetFinding['state'], string> = {
  open: 'open',
  accepted: 'accepted',
  fixed: 'fixed, unverified',
  verified: 'verified',
  closed: 'closed',
  'wont-fix': "won't fix",
};

const ACTIONS: { state: RunSheetFindingState; label: string; offered: (finding: RunSheetFinding) => boolean }[] = [
  { state: 'accepted', label: 'Accept', offered: (finding) => finding.state === 'open' },
  { state: 'closed', label: 'Close', offered: (finding) => isUnresolvedFinding(finding) },
  { state: 'open', label: 'Reopen', offered: (finding) => finding.state !== 'open' },
];

/** What the row hands up when a person confirms an action. */
type FindingAction = (finding: RunSheetFinding, state: RunSheetFindingState, reason: string) => void;

function FindingActions({
  finding,
  error,
  onAct,
}: {
  finding: RunSheetFinding;
  error: string | undefined;
  onAct: FindingAction;
}): JSX.Element {
  // The action picked, waiting for its optional reason.
  const [picked, setPicked] = useState<(typeof ACTIONS)[number] | null>(null);
  const [reason, setReason] = useState('');
  const close = () => {
    setPicked(null);
    setReason('');
  };
  const confirm = () => {
    if (!picked) return;
    onAct(finding, picked.state, reason);
    close();
  };
  return (
    <div className="run-sheet-finding-actions" data-testid="run-sheet-finding-actions">
      {picked ? (
        <span className="run-sheet-finding-form">
          <input
            className="run-sheet-finding-reason-input"
            value={reason}
            placeholder="Reason (optional)"
            autoFocus
            onChange={(event) => setReason(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') confirm();
              if (event.key === 'Escape') close();
            }}
            data-testid="run-sheet-finding-reason"
          />
          <button type="button" className="run-sheet-edit" onClick={confirm} data-testid="run-sheet-finding-confirm">
            {picked.label}
          </button>
          <button type="button" className="run-sheet-edit" onClick={close}>
            Cancel
          </button>
        </span>
      ) : (
        ACTIONS.filter((action) => action.offered(finding)).map((action) => (
          <button
            key={action.state}
            type="button"
            className="run-sheet-edit"
            onClick={() => setPicked(action)}
            data-testid={`run-sheet-finding-${action.label.toLowerCase()}`}
          >
            {action.label}
          </button>
        ))
      )}
      {error ? (
        <span className="run-sheet-action-error" role="alert" data-testid="run-sheet-action-error">
          {error}
        </span>
      ) : null}
    </div>
  );
}

function FindingRow({
  finding,
  actions,
}: {
  finding: RunSheetFinding;
  /** Absent where the view cannot change this finding. */
  actions?: { error: string | undefined; onAct: FindingAction };
}): JSX.Element {
  const unresolved = isUnresolvedFinding(finding);
  const disposition = [finding.by === 'user' ? (finding.state === 'open' ? 'reopened by you' : `${STATE_LABEL[finding.state]} by you`) : STATE_LABEL[finding.state], finding.step ? `step ${finding.step}` : '', finding.round !== undefined ? `round ${finding.round}` : '']
    .filter(Boolean)
    .join(' · ');
  return (
    <li className={`run-sheet-finding${unresolved ? ' run-sheet-finding--open' : ''}`} data-finding-id={finding.id} data-testid="run-sheet-finding">
      <span className="run-sheet-finding-id">{finding.id}</span>
      <span className="run-sheet-finding-text select-text">
        {finding.severity ? <span className={`run-sheet-severity run-sheet-severity--${finding.severity === 'blocker' ? 'blocker' : 'other'}`}>{finding.severity}</span> : null}
        {finding.text}
        {finding.reason ? <span className="run-sheet-finding-reason select-text">{finding.reason}</span> : null}
      </span>
      <span className="run-sheet-finding-state">{disposition}</span>
      {actions ? <FindingActions finding={finding} {...actions} /> : null}
    </li>
  );
}

const CANNOT_WRITE_FINDING = 'This finding is written in a layout that cannot be changed from here. Edit the block to change it.';
const FINDING_CHANGED = 'This finding changed before your change was saved.';

function findingKey(id: string): string {
  return `finding:${id}`;
}

/**
 * Per finding, the row's actions, or none where the view cannot write that
 * finding (a read-only editor, or a layout that cannot change in place).
 */
function useFindingActions(source: string, nodeKey: NodeKey, items: RunSheetFinding[], editable: boolean) {
  const [editor] = useLexicalComposerContext();
  // A refusal shows beside its finding until the block's content next changes.
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  useEffect(() => setErrors({}), [source]);
  const writable = useMemo(() => {
    const out = new Set<string>();
    if (!editable) return out;
    const targets = runSheetEditTargets(source);
    for (const finding of items) {
      const probe = finding.state === 'open' ? 'closed' : 'open';
      if (targets.finding(finding.id, { state: probe, by: 'user' }) !== null) out.add(finding.id);
    }
    return out;
  }, [editable, items, source]);

  const onAct: FindingAction = (finding, state, reason) => {
    const key = findingKey(finding.id);
    const line = reason.replace(/\s+/g, ' ').trim();
    if (!editable) return;
    let refusal: string | null = null;
    const written = writeBlockSource(editor, nodeKey, (current) => {
      const live = parseFindingsFence(current);
      const now = live.ok ? live.value.items.find((item) => item.id === finding.id) : undefined;
      if (!now || now.state !== finding.state || now.text !== finding.text) {
        refusal = FINDING_CHANGED;
        return null;
      }
      const next = setFindingState(current, finding.id, { state, by: 'user', ...(line ? { reason: line } : {}) });
      if (next === null) refusal = CANNOT_WRITE_FINDING;
      return next;
    });
    setErrors((prev) => {
      if (written) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: refusal ?? FINDING_CHANGED };
    });
  };

  return (finding: RunSheetFinding) =>
    writable.has(finding.id) ? { error: errors[findingKey(finding.id)], onAct } : undefined;
}

export function FindingsBlock({
  source,
  nodeKey,
  filePath,
}: {
  source: string;
  nodeKey: NodeKey;
  filePath: string | null;
}): JSX.Element {
  const editable = useLexicalEditable();
  const parsed = useMemo(() => parseFindingsFence(source), [source]);
  const [showResolved, setShowResolved] = useState(false);
  const actionsFor = useFindingActions(source, nodeKey, parsed.ok ? parsed.value.items : NO_FINDINGS, editable);

  if (!parsed.ok) {
    return (
      <RunSheetFrame kind="findings" source={source} nodeKey={nodeKey}>
        <RunSheetBroken kind="findings" source={source} error={parsed.error} />
      </RunSheetFrame>
    );
  }

  const { items, reviewer } = parsed.value;
  const unresolved = items.filter(isUnresolvedFinding);
  const resolved = items.filter((finding) => !isUnresolvedFinding(finding));
  return (
    <RunSheetFrame
      kind="findings"
      source={source}
      nodeKey={nodeKey}
      summary={
        <>
          {items.length === 0 ? 'None yet' : null}
          {unresolved.length ? <span className="run-sheet-warning">{unresolved.length} open</span> : null}
          {resolved.length ? (
            <button type="button" className="run-sheet-edit" onClick={() => setShowResolved(!showResolved)} aria-expanded={showResolved}>
              {showResolved ? 'Hide resolved' : `${resolved.length} resolved`}
            </button>
          ) : null}
          {reviewer ? <OwnerChip owner={reviewer} filePath={filePath} role="Reviewer" /> : null}
        </>
      }
    >
      {unresolved.length > 0 ? (
        <ul className="run-sheet-findings">
          {unresolved.map((finding) => (
            <FindingRow key={finding.id} finding={finding} actions={actionsFor(finding)} />
          ))}
        </ul>
      ) : null}
      {showResolved && resolved.length > 0 ? (
        <ul className="run-sheet-findings run-sheet-findings--resolved">
          {resolved.map((finding) => (
            <FindingRow key={finding.id} finding={finding} actions={actionsFor(finding)} />
          ))}
        </ul>
      ) : null}
    </RunSheetFrame>
  );
}
