import {
  $getNodeByKey, $getRoot, COMMAND_PRIORITY_HIGH, type EditorState, type LexicalEditor, type LexicalNode,
} from 'lexical';
import { EXTERNAL_CONTENT_UPDATE_TAG } from '@nimbalyst/runtime/editor/applyExternalMarkdown';
import { $restoreLoadedLineEndings } from '@nimbalyst/runtime/editor/markdown/FrontmatterUtils';
import { hasEditedDeletions } from '@nimbalyst/runtime/editor/plugins/DiffPlugin/core/removedTextGuard';
import type { Transformer } from '@lexical/markdown';
import {
  $convertFromEnhancedMarkdownString,
  $convertToEnhancedMarkdownString,
  createHeadlessEditorFromEditor,
} from '@nimbalyst/runtime/editor/markdown';
import {
  $approveDiffs, $rejectDiffs, $approveChangeGroup, $rejectChangeGroup, $clearResidualDiffMarkers,
  $hasDiffNodes, groupDiffChanges, APPROVE_DIFF_COMMAND, REJECT_DIFF_COMMAND,
} from '@nimbalyst/runtime/editor/plugins/DiffPlugin/core/exports';
import type { DiffResolutionRequest, DiffState, DocumentModelEditorHandle } from '../../services/document-model/types';

export interface LexicalReviewResolution {
  accepted: boolean;
  request: DiffResolutionRequest;
  /** The editor's export at resolution time. */
  editorContent: string;
}

/**
 * Decide what a Lexical review that just ran out of groups writes to disk.
 *
 * The editor's export is not the file: Lexical re-dumps front matter, moves
 * emphasis around inline math and pads table separators, so writing it rewrote
 * every untouched line on Keep All and Revert All (#1734). The reviewed bytes
 * are on hand -- the agent's write and the pre-edit baseline -- so when the
 * buffer is exactly what one of them loads as, the model writes those bytes and
 * the editor reloads from disk.
 *
 * The check runs here, at resolution, against the buffer as it is now. Typing
 * at any earlier moment -- while the diff settled, between the click and this
 * call -- is in the buffer and fails the match, and so are mixed per-group
 * decisions. Those write the editor export, the only record of them.
 *
 * Accepting has a second candidate: Keep All replayed on the diff tree as it
 * rendered. The diff renderer itself can mangle `$` content, so an accepted
 * buffer need not match a fresh parse of the agent's bytes even untouched.
 * Rejecting has no such candidate: a replayed reject would keep text typed
 * into the baseline before the diff applied, which the baseline bytes lack.
 */
export function lexicalReviewResolution(input: {
  editorContent: string;
  /** The model generation that was live when the decision arrived. */
  decidedGeneration: number | undefined;
  /** Exports the buffer would have if it held exactly the agent's bytes; nulls are skipped. */
  acceptedExports: Array<string | null>;
  /** The export of the baseline bytes once loaded; null when unavailable. */
  baselineBytesExport: string | null;
}): Omit<LexicalReviewResolution, 'editorContent'> {
  const { editorContent, decidedGeneration: generation, acceptedExports, baselineBytesExport } = input;
  const isAccepted = acceptedExports.includes(editorContent);
  const isRejected = baselineBytesExport !== null && editorContent === baselineBytesExport;
  // Matching both means Lexical cannot tell the decisions apart.
  if (generation !== undefined && isAccepted !== isRejected) {
    return { accepted: isAccepted, request: { generation } };
  }
  return { accepted: true, request: { finalContent: editorContent, generation } };
}

/** The diff tree of one review generation, captured with no editable gap after it rendered. */
export interface RenderedLexicalReview {
  generation: number;
  state: EditorState;
}

/** Call synchronously after the diff command: `read` flushes its pending update first. */
export function captureRenderedReview(editor: LexicalEditor, generation: number): RenderedLexicalReview {
  return { generation, state: editor.read(() => editor.getEditorState()) };
}

/** Keep All replayed on a scratch copy of the rendered diff tree. */
function exportAfterKeepAll(editor: LexicalEditor, rendered: RenderedLexicalReview, transformers: Transformer[]): string | null {
  try {
    const scratch = createHeadlessEditorFromEditor(editor);
    scratch.setEditorState(scratch.parseEditorState(rendered.state.toJSON()));
    scratch.update(() => $approveDiffs(), { discrete: true });
    return scratch.getEditorState().read(() => $convertToEnhancedMarkdownString(transformers));
  } catch {
    return null;
  }
}

/** How `markdown` exports after loading it the way a reload does, in a scratch editor. */
function exportAsLoaded(editor: LexicalEditor, markdown: string, transformers: Transformer[]): string | null {
  try {
    const scratch = createHeadlessEditorFromEditor(editor);
    scratch.update(() => {
      $convertFromEnhancedMarkdownString(markdown, transformers);
    }, { discrete: true });
    return scratch.getEditorState().read(() => $convertToEnhancedMarkdownString(transformers));
  } catch {
    return null;
  }
}

/** `lexicalReviewResolution` for a live editor and the model's diff state. */
export function resolveLexicalReview(
  editor: LexicalEditor,
  transformers: Transformer[],
  diff: { oldContent: string; newContent: string } | null | undefined,
  decidedGeneration: number | undefined,
  rendered: RenderedLexicalReview | null,
): LexicalReviewResolution {
  const { state, composing, editedDeletion } = readReviewInput(editor);
  if (composing || editedDeletion) throw new Error('Cannot export unfinished review input');
  const editorContent = state.read(() => $convertToEnhancedMarkdownString(transformers));
  const plan = lexicalReviewResolution({
    editorContent,
    decidedGeneration,
    acceptedExports: diff ? [
      exportAsLoaded(editor, diff.newContent, transformers),
      rendered && rendered.generation === decidedGeneration ? exportAfterKeepAll(editor, rendered, transformers) : null,
    ] : [],
    baselineBytesExport: diff ? exportAsLoaded(editor, diff.oldContent, transformers) : null,
  });
  return { ...plan, editorContent };
}

/** Claim before DiffExtension removes the markers and posts its delayed clear. */
export function registerReviewCommands(
  editor: LexicalEditor,
  claim: (accepted: boolean) => boolean,
  onEdit?: () => void,
): () => void {
  const keep = editor.registerCommand(APPROVE_DIFF_COMMAND, () => claim(true), COMMAND_PRIORITY_HIGH);
  const revert = editor.registerCommand(REJECT_DIFF_COMMAND, () => claim(false), COMMAND_PRIORITY_HIGH);
  const updates = onEdit && editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, tags }) => {
    if (!tags.has(EXTERNAL_CONTENT_UPDATE_TAG) && (dirtyElements.size || dirtyLeaves.size)) onEdit();
  });
  return () => { keep(); revert(); updates?.(); };
}

/** The deletion record is keyed by live EditorState. A clone loses it. */
export function readReviewInput(editor: LexicalEditor) {
  const state = editor.read(() => editor.getEditorState());
  return { state, composing: editor.isComposing(), editedDeletion: hasEditedDeletions(state) };
}

export function reviewDraft(state: EditorState, transformers: Transformer[]): string {
  // If an input method bypassed deletion protection, an ordinary Markdown
  // export filters out the very text that needs recovery.
  if (hasEditedDeletions(state)) return state.read(() => $getRoot().getTextContent());
  return state.read(() => $restoreLoadedLineEndings($convertToEnhancedMarkdownString(transformers)));
}

type HistoryStore = Pick<typeof window.electronAPI.history, 'createSnapshot' | 'listSnapshots' | 'loadSnapshot'>;

export async function verifyReviewDraft(
  filePath: string,
  draft: string,
  history: HistoryStore = window.electronAPI.history,
): Promise<void> {
  await history.createSnapshot(filePath, draft, 'manual', 'Draft before review decision');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(draft));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const snapshot = (await history.listSnapshots(filePath)).find(item => item.baseMarkdownHash === hash);
  if (!snapshot || await history.loadSnapshot(filePath, snapshot.timestamp) !== draft) {
    throw new Error('Could not verify the review draft in local history');
  }
}

interface ReviewDecision {
  accepted: boolean;
  nodes?: LexicalNode[];
}

function projectDecision(editor: LexicalEditor, state: EditorState, { accepted, nodes }: ReviewDecision) {
  const scratch = createHeadlessEditorFromEditor(editor);
  // Immutable Lexical states share keys, so group decisions can address the
  // original nodes without round-tripping through JSON or changing the live tree.
  scratch.setEditorState(state.clone(null));
  if (nodes) {
    const group = groupDiffChanges(scratch).find(candidate =>
      candidate.nodes.length === nodes.length &&
      candidate.nodes.every((node, i) => node.getKey() === nodes[i].getKey()));
    if (!group) throw new Error('Review group has changed');
    (accepted ? $approveChangeGroup : $rejectChangeGroup)(scratch, group.nodes);
    if (groupDiffChanges(scratch).length === 0) $clearResidualDiffMarkers(scratch);
  } else {
    scratch.update(accepted ? $approveDiffs : $rejectDiffs, { discrete: true });
  }
  return scratch;
}

/** One decision, one model transaction. Keep the marked editor intact until both halves land. */
export async function saveLexicalReview(input: ReviewDecision & {
  editor: LexicalEditor;
  transformers: Transformer[];
  handle: DocumentModelEditorHandle;
  /** A concurrent Revert can already have retired the tag when the user keeps a conflicted draft. */
  diff: DiffState | null;
  rendered: RenderedLexicalReview | null;
  dirty: boolean;
  conflict?: { diskContent: string; confirmOverwrite(): Promise<boolean> };
  fallback?: { confirmDiscard(): Promise<boolean>; reload(content: string): void };
  attached(): boolean;
  unchanged(): boolean;
  snapshot(draft: string): Promise<void>;
  rotate(baseline: string, operationId: string): Promise<string>;
  committed(content: string, remaining: DiffState | null, newerEdits: boolean, conflict: boolean): void;
}): Promise<boolean> {
  const { editor, handle, diff, transformers } = input;
  const { state: captured, composing, editedDeletion } = readReviewInput(editor);
  if (composing) return false;
  if (editedDeletion || input.dirty || input.conflict) await input.snapshot(reviewDraft(captured, transformers));
  const canCommit = () => {
    if (!input.attached()) return true; // A detached tab has no live input to replace.
    const live = readReviewInput(editor);
    return !live.composing && !live.editedDeletion;
  };
  const isCurrent = () => input.attached() && canCommit() && input.unchanged();
  if (editedDeletion || !isCurrent()) return false;

  if (input.conflict) {
    if (!input.accepted || input.nodes) return false;
    await input.snapshot(input.conflict.diskContent);
    if (!isCurrent() || !await input.conflict.confirmOverwrite() || !isCurrent()) return false;
  } else if (!diff) {
    return false;
  } else if (input.fallback && (!input.dirty || !input.accepted)) {
    // A large file has no marked tree to revert selectively. The baseline
    // replaces the whole buffer, including typing, only with explicit consent.
    if (input.dirty && (!await input.fallback.confirmDiscard() || !isCurrent())) return false;
    const { reload } = input.fallback;
    let saved = false;
    await handle.resolveDiff(input.accepted, {
      generation: diff.generation, tagId: diff.tagId, canCommit, isCurrent,
      onCommitted: content => {
        if (!input.attached()) return;
        const newer = !isCurrent();
        input.committed(content, null, newer, newer && !input.accepted);
        if (!newer && !input.accepted) reload(content);
        saved = !newer;
      },
    });
    return saved;
  }

  const scratch = projectDecision(editor, captured, input);
  const projected = scratch.getEditorState();
  const partial = projected.read(() => $hasDiffNodes(scratch));
  if (partial && !input.nodes) throw new Error('Review still has unresolved changes');
  let accepted = input.accepted;
  const request: DiffResolutionRequest = {
    generation: diff?.generation, tagId: diff?.tagId,
    isCurrent, canCommit,
  };
  if (input.conflict) {
    request.confirmedDiskContent = input.conflict.diskContent;
    request.finalContent = reviewDraft(projected, transformers);
  } else if (diff && partial) {
    const newBaseline = projected.read(() =>
      $restoreLoadedLineEndings($convertToEnhancedMarkdownString(transformers, { rejectMode: true })));
    const operationId = crypto.randomUUID();
    request.finalContent = reviewDraft(projected, transformers);
    request.partial = { newBaseline, rotateTag: () => input.rotate(newBaseline, operationId) };
  } else if (diff) {
    const plan = resolveLexicalReview(scratch, transformers, diff, diff.generation, input.rendered);
    accepted = plan.accepted;
    if (plan.request.finalContent !== undefined) {
      request.finalContent = projected.read(() => $restoreLoadedLineEndings(plan.editorContent));
    }
  }

  let durable = false;
  request.onCommitted = (content, remaining) => {
    if (!input.attached()) return;
    const { state: current, composing, editedDeletion } = readReviewInput(editor);
    const newer = !input.unchanged();
    let conflict = false;
    try {
      if (composing || editedDeletion) throw new Error('Draft changed during review');
      if (newer) {
        // Never replay an old state. A reject can remove new input inside a
        // green node, so require that the affected nodes are still identical.
        if (!input.accepted && (!input.nodes || input.nodes.some(node =>
          captured.read(() => $getNodeByKey(node.getKey())) !== current.read(() => $getNodeByKey(node.getKey()))))) {
          throw new Error('Draft changed during review');
        }
        const updated = projectDecision(editor, current, input);
        editor.setEditorState(updated.getEditorState(), { tag: EXTERNAL_CONTENT_UPDATE_TAG });
      } else {
        editor.setEditorState(projected, { tag: EXTERNAL_CONTENT_UPDATE_TAG });
      }
    } catch {
      conflict = true;
    }
    input.committed(content, remaining, newer, conflict);
    durable = !newer && !conflict && !remaining;
  };
  await handle.resolveDiff(accepted, request);
  return durable;
}
