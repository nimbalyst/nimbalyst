import {
  $getEditor,
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  $isTextNode,
  type EditorState,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  type TextNode,
} from 'lexical';
import { $getDiffState } from './DiffState';

export function $isDeletion(node: LexicalNode): boolean {
  return $getDiffState(node) === 'removed' || node.getType() === 'remove';
}

// Keep the original text outside serialized NodeState. In particular, an undo
// restores the same keys and can make an unsafe draft safe again. Never rewrite
// a node from this record: the changed text may be the only copy of a user edit.
const originals = new WeakMap<EditorState, ReadonlyMap<NodeKey, string>>();

export function hasDeletions(state: EditorState): boolean {
  return originals.has(state);
}

export function registerRemovedTextGuard(editor: LexicalEditor): () => void {
  // Undo and redo clone the state but reuse immutable node versions. A single
  // key can refer to either the original run or the join, depending on history.
  const textVersions = new WeakMap<TextNode, string>();

  function $recordJoins(previous: ReadonlyMap<NodeKey, string>, normalized: ReadonlySet<NodeKey>) {
    // Normalization retains the leftmost key. Walk the previous deletions in
    // document order and concatenate only their recorded originals. Trusting
    // the resulting node's text would hide edits made during the same update.
    let survivor: TextNode | null = null;
    let combined = '';
    for (const [key, text] of previous) {
      if (!normalized.has(key)) {
        survivor = null;
        continue;
      }
      const node = $getNodeByKey(key);
      if (node) {
        survivor = $isTextNode(node) && $isDeletion(node) ? node : null;
        combined = text;
      } else if (survivor) {
        combined += text;
        textVersions.set(survivor, combined);
      }
    }
  }

  function capture(state: EditorState, previous?: ReadonlyMap<NodeKey, string>) {
    const next = new Map<NodeKey, string>();
    state.read(() => {
      function visit(node: LexicalNode) {
        if ($isDeletion(node)) {
          const key = node.getKey();
          const version = $isTextNode(node) ? textVersions.get(node) : undefined;
          const original = version ?? previous?.get(key) ?? node.getTextContent();
          if ($isTextNode(node)) textVersions.set(node, original);
          next.set(key, original);
        } else if ($isElementNode(node)) {
          node.getChildren().forEach(visit);
        }
      }
      visit($getRoot());
    });
    if (next.size) originals.set(state, next);
  }

  const initial = editor.getEditorState();
  if (!originals.has(initial)) capture(initial);
  return editor.registerUpdateListener(({ editorState, prevEditorState, dirtyElements, dirtyLeaves, normalizedNodes }) => {
    const previous = originals.get(prevEditorState);
    // Restoring a history state may only mark the root dirty. For ordinary
    // typing reuse the record until a deletion appears, disappears or joins.
    const changed = editorState.read(() => {
      for (const key of normalizedNodes) {
        if (previous?.has(key)) {
          $recordJoins(previous, normalizedNodes);
          return true;
        }
      }
      if (dirtyElements.size === 1 && dirtyElements.has('root') && !dirtyLeaves.size) return true;
      const changedMark = (key: NodeKey) => {
        const node = $getNodeByKey(key);
        const original = previous?.get(key);
        if (!node || !$isDeletion(node)) return original !== undefined;
        if (original === undefined) return true;
        if ($isTextNode(node)) textVersions.set(node, original);
        return false;
      };
      for (const key of dirtyLeaves) if (changedMark(key)) return true;
      for (const key of dirtyElements.keys()) if (changedMark(key)) return true;
      return false;
    });
    if (changed) capture(editorState, previous);
    else if (previous) originals.set(editorState, previous);
  });
}

function $changed(original: ReadonlyMap<NodeKey, string>): boolean {
  for (const [key, text] of original) {
    const node = $getNodeByKey(key);
    if (node && $isDeletion(node) && node.getTextContent() !== text) return true;
  }
  return false;
}

/** Check the flushed live state before exporting or cloning into a scratch editor. */
export function hasEditedDeletions(state: EditorState): boolean {
  const original = originals.get(state);
  return !!original && state.read(() => $changed(original));
}

/** Include edits still in the current Lexical transaction. */
export function $cannotResolveDeletions(): boolean {
  const editor = $getEditor();
  const original = originals.get(editor.getEditorState());
  return !!original && (editor.isComposing() || $changed(original));
}
