/**
 * The `findings` blocks in the same editor, read by the `steps` block so a
 * step with an unresolved finding against it shows as in a fix round.
 * Without a host, it reads the editor's own nodes and follows their mutations.
 */

import { useEffect, useState } from 'react';
import { $getNodeByKey, type LexicalEditor } from 'lexical';

import { isUnresolvedFinding, parseFindingsFence } from '../../../core/runSheet';
import { $isFindingsNode, FindingsNode } from './RunSheetNodeCore';

export interface StepFixRound {
  /** Unresolved findings against the step. */
  open: number;
  /** Highest round among them, when any names one. */
  round?: number;
}

export interface EditorFindingsSummary {
  /** Compared across updates so an unchanged summary keeps its identity. */
  key: string;
  fixRounds: ReadonlyMap<string, StepFixRound>;
}

const EMPTY: EditorFindingsSummary = { key: '', fixRounds: new Map() };

/** Pure: the summary of several `findings` bodies. Bodies that do not parse contribute nothing. */
export function summarizeFindingBodies(bodies: Iterable<string>): EditorFindingsSummary {
  const fixRounds = new Map<string, StepFixRound>();
  for (const body of bodies) {
    const parsed = parseFindingsFence(body);
    if (!parsed.ok) continue;
    for (const finding of parsed.value.items) {
      if (finding.step === undefined || !isUnresolvedFinding(finding)) continue;
      const entry = fixRounds.get(finding.step) ?? { open: 0 };
      entry.open += 1;
      if (finding.round !== undefined) entry.round = Math.max(entry.round ?? finding.round, finding.round);
      fixRounds.set(finding.step, entry);
    }
  }
  const sorted = [...fixRounds.entries()].sort(([a], [b]) => a.localeCompare(b));
  return {
    key: JSON.stringify(sorted),
    fixRounds: new Map(sorted),
  };
}

/** `enabled` false registers nothing and returns an empty summary. */
export function useEditorFindings(editor: LexicalEditor, enabled = true): EditorFindingsSummary {
  const [summary, setSummary] = useState<EditorFindingsSummary>(EMPTY);
  useEffect(() => {
    if (!enabled) {
      setSummary(EMPTY);
      return undefined;
    }
    const bodies = new Map<string, string>();
    const publish = () => {
      const next = summarizeFindingBodies(bodies.values());
      setSummary((prev) => (prev.key === next.key ? prev : next));
    };
    let unregister: () => void = () => {};
    try {
      unregister = editor.registerMutationListener(
        FindingsNode,
        (mutations) => {
          editor.getEditorState().read(() => {
            for (const [key, mutation] of mutations) {
              if (mutation === 'destroyed') {
                bodies.delete(key);
                continue;
              }
              const node = $getNodeByKey(key);
              if ($isFindingsNode(node)) bodies.set(key, node.getSource());
              else bodies.delete(key);
            }
          });
          publish();
        },
        { skipInitialization: false },
      );
    } catch (error) {
      // An editor without the run sheet extension has no findings to read.
      console.warn('[RunSheet] findings blocks are not registered in this editor', error);
    }
    return unregister;
  }, [editor, enabled]);
  return summary;
}
