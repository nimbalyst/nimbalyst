import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalNode } from 'lexical';
import { $convertFromEnhancedMarkdownString } from '@nimbalyst/runtime/editor/markdown';
import {
  createTestEditor, MARKDOWN_TEST_TRANSFORMERS as transformers,
} from '@nimbalyst/runtime/editor/plugins/DiffPlugin/__tests__/utils/testConfig';
import {
  $setDiffState, applyMarkdownReplace, CLEAR_DIFF_TAG_COMMAND, groupDiffChanges,
} from '@nimbalyst/runtime/editor/plugins/DiffPlugin/core/exports';
import { LexicalDiffHeaderAdapter } from '../../UnifiedDiffHeader/LexicalDiffHeaderAdapter';
import { DocumentModel } from '../../../services/document-model/DocumentModel';
import { registerReviewCommands, saveLexicalReview } from '../lexicalReviewResolution';
import { resolveDiffAutosaveGate, resolveManualSaveReviewGate } from '../resolveDiffAutosaveGate';
import { resolveSaveAttempt } from '../resolveSaveAttempt';
import { registerRemovedTextGuard } from '@nimbalyst/runtime/editor/plugins/DiffPlugin/core/removedTextGuard';
import { EXTERNAL_CONTENT_UPDATE_TAG } from '@nimbalyst/runtime/editor/applyExternalMarkdown';
import { registerBulkReviewParticipant, handleBulkReview } from '../../../services/bulkReview';

vi.mock('../../../services/document-model/DocumentModelRegistry', () => ({
  DocumentModelRegistry: { getState: () => null, getRegisteredPaths: () => [] },
}));
vi.mock('../../../services/ErrorNotificationService', () => ({ errorNotificationService: {} }));

vi.mock('../../../analytics/track', () => ({ track: vi.fn() }));
vi.mock('@nimbalyst/runtime/ui/icons/ProviderIcons', () => ({ ProviderIcon: () => null }));

afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each(['manual', 'bulk', 'partial'])('preserves an edit inside a deletion on %s approval', async route => {
  const target = { filePath: '/unsafe.md', tagId: 'pending', sessionId: 'session' };
  const save = vi.fn(async () => {});
  const updateTagStatus = vi.fn(async () => {});
  const model = new DocumentModel(target.filePath, {
    load: async () => 'new', save, onExternalChange: () => () => {}, dispose: () => {},
  }, {
    updateTagStatus, autosaveInterval: 0, autosaveDebounce: 0,
    getPendingTags: async () => [{ id: target.tagId, sessionId: target.sessionId }],
    getDiffBaseline: async () => ({ content: 'old' }),
  });
  const handle = model.attach();
  handle.onDiffRequested(state => handle.completeDiffApply({ generation: state.generation, outcome: 'applied' }));
  await model.ensureInitialized('new');
  const editor = createTestEditor();
  const dispose = registerRemovedTextGuard(editor);
  editor.update(() => {
    const removed = $createTextNode('old');
    $setDiffState(removed, 'removed');
    const added = $createTextNode('new');
    $setDiffState(added, 'added');
    $getRoot().append($createParagraphNode().append(removed, added));
  }, { discrete: true });
  const nodes = groupDiffChanges(editor)[0].nodes;
  const snapshot = vi.fn(async (_draft: string) => {});
  const rotate = vi.fn();
  const decide = () => saveLexicalReview({
    editor, transformers, handle, diff: model.getDiffState()!, accepted: true,
    nodes: route === 'partial' ? nodes : undefined,
    rendered: null, dirty: model.isDirty(), attached: () => true, unchanged: () => true,
    snapshot, rotate, committed: vi.fn(),
  });
  const unregister = registerBulkReviewParticipant(target.filePath, {
    inspect: () => ({ tagId: target.tagId, dirty: model.isDirty(), busy: false, revision: 1 }),
    keep: decide, cleared: vi.fn(),
  });
  try {
    // Leave this update pending. Reading the last committed state would miss it.
    editor.update(() => { $getRoot().getAllTextNodes()[0].setTextContent('bypassed input'); });
    handle.setDirty(true);
    if (route === 'bulk') {
      const request = { requestId: 'attempt', expiresAt: Date.now() + 5000 };
      const result = await handleBulkReview({ ...request, kind: 'inspect', files: [target.filePath] });
      if (!Array.isArray(result) || !result[0]?.[0]) throw new Error('Missing participant');
      expect(await handleBulkReview({ ...request, kind: 'keep', target, owner: result[0][0] })).toBe(false);
    } else {
      if (route === 'manual') {
        expect(resolveManualSaveReviewGate({
          hasPendingTag: true, resolutionInFlight: false, resolutionIncomplete: false,
          applyInFlight: false, presentation: 'inline',
        }).kind).toBe('resolve-then-save');
      }
      expect(await decide()).toBe(false);
    }
    expect(snapshot.mock.calls[0][0]).toContain('bypassed input');
    expect(editor.read(() => $getRoot().getTextContent())).toContain('bypassed input');
    expect(model.isDirty()).toBe(true);
    expect(model.getDiffState()?.tagId).toBe(target.tagId);
    expect(save).not.toHaveBeenCalled();
    expect(rotate).not.toHaveBeenCalled();
    expect(updateTagStatus).not.toHaveBeenCalled();
  } finally {
    unregister();
    dispose();
    model.dispose();
  }
});

it('counts the first local keystroke after a tagged reload even if the ordinary dirty hook ignored it', () => {
  const editor = createTestEditor();
  const edited = vi.fn();
  const unregister = registerReviewCommands(editor, () => true, edited);
  try {
    editor.update(() => {
      $getRoot().append($createParagraphNode().append($createTextNode('accepted')));
    }, { discrete: true, tag: EXTERNAL_CONTENT_UPDATE_TAG });
    expect(edited).not.toHaveBeenCalled();
    editor.update(() => { $getRoot().getAllTextNodes()[0].setTextContent('accepted!'); });
    editor.read(() => {});
    expect(edited).toHaveBeenCalledTimes(1);
  } finally {
    unregister();
  }
});

it('holds clean Cmd+S after acceptance while the watcher catches up, but protects a real edit', async () => {
  const filePath = '/reopened.md';
  const accepted = 'GENERATION Foxtrot\n';
  let disk = accepted;
  const model = new DocumentModel(filePath, {
    load: async () => disk, onExternalChange: () => () => {}, dispose: () => {},
    save: async (bytes, expected) => {
      if (expected !== disk) throw new Error('stale');
      disk = String(bytes);
    },
  }, {
    updateTagStatus: async () => {}, getPendingTags: async () => [{ id: 'pending', sessionId: 'session' }],
    getDiffBaseline: async () => ({ content: 'GENERATION Zeroth\n' }),
  });
  const handle = model.attach();
  handle.onDiffRequested(state => handle.completeDiffApply({ generation: state.generation, outcome: 'applied' }));
  try {
    await model.ensureInitialized(disk);
    expect(resolveManualSaveReviewGate({
      hasPendingTag: true, cleanMarkdown: !model.isDirty(), presentation: 'inline',
      applyInFlight: false, resolutionInFlight: false, resolutionIncomplete: false,
    }).kind).toBe('resolve-then-save');
    await handle.resolveDiff(true, { tagId: 'pending', generation: model.getDiffState()!.generation });
    expect(model.getDiffState()).toBeNull();
    expect(model.isDirty()).toBe(false);

    // The second write is on disk, but the watcher hasn't delivered it yet.
    disk = 'GENERATION Juliett\n';
    const confirmOverwrite = vi.fn(async () => false);
    const preserveConflict = vi.fn(async () => {});
    const saveFile = vi.fn(async (_content: string, path: string, expected: string | undefined) => ({
      success: expected === disk, conflict: expected !== disk, filePath: path, diskContent: disk,
    }));
    const cmdS = async (contentToSave: string) => {
      const decision = resolveManualSaveReviewGate({
        hasPendingTag: false, cleanMarkdown: !model.isDirty(), justReviewed: true, presentation: 'none',
        applyInFlight: false, resolutionInFlight: false, resolutionIncomplete: false,
      });
      if (decision.kind !== 'save') return;
      return resolveSaveAttempt({
        contentToSave, filePath, expectedDiskContent: accepted, snapshotType: 'manual',
      }, { saveFile, confirmOverwrite, preserveConflict });
    };
    // Even an export normalized differently from the exact reviewed bytes is clean.
    await cmdS(accepted.trimEnd());
    expect(confirmOverwrite).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
    handle.setDirty(true);
    const draft = accepted + 'My new paragraph';
    expect(await cmdS(draft)).toMatchObject({ kind: 'autosave-conflict', baseline: accepted });
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(preserveConflict).toHaveBeenCalledWith(draft, disk);
    expect(confirmOverwrite).toHaveBeenCalledTimes(1);
    expect(model.isDirty()).toBe(true);
  } finally {
    model.dispose();
  }
});

it.each(['Revert', 'Keep'])('claims Keep All through autosave and a late clear after %s', async action => {
  vi.useFakeTimers();
  const baseline = 'Old first.\n\nSeparator.\n\nOld last.';
  let disk = 'New first.\n\nSeparator.\n\nNew last.';
  const save = vi.fn(async (content: string | ArrayBuffer, expected?: string) => {
    if (disk !== expected) throw new Error('stale');
    disk = String(content);
  });
  const updateTagStatus = vi.fn(async () => {});
  const model = new DocumentModel('/fixture.md', {
    load: async () => disk, save, onExternalChange: () => () => {}, dispose: () => {},
  }, {
    autosaveInterval: 50, autosaveDebounce: 0, updateTagStatus,
    getPendingTags: async () => [{ id: 'original', sessionId: 'session' }],
    getDiffBaseline: async () => ({ content: baseline }),
  });
  const editor = createTestEditor();
  const handle = model.attach();
  handle.onDiffRequested(state => handle.completeDiffApply({ generation: state.generation, outcome: 'applied' }));
  await model.ensureInitialized(disk);
  editor.update(() => $convertFromEnhancedMarkdownString(baseline, transformers), { discrete: true });
  applyMarkdownReplace(editor, baseline, [{ oldText: baseline, newText: disk }], transformers);
  editor.read(() => {});
  let done: Promise<boolean> | undefined;
  let resume!: () => void;
  const history = new Promise<void>(resolve => { resume = resolve; });
  const claim = (accepted: boolean, nodes?: LexicalNode[]) => {
    done = Promise.resolve().then(() => saveLexicalReview({
      editor, transformers, handle, diff: model.getDiffState()!, accepted, nodes,
      rendered: null, dirty: model.isDirty(), attached: () => true, unchanged: () => true,
      snapshot: () => nodes ? Promise.resolve() : history, rotate: async () => 'rotated', committed: () => {},
    }));
    return true;
  };
  const unregister = registerReviewCommands(editor, claim);
  const tick = vi.fn(() => {
    const decision = resolveDiffAutosaveGate({
      hasPendingTag: true, resolutionInFlight: model.isResolutionInFlight(), presentation: 'inline',
      hasDiffNodes: groupDiffChanges(editor).length > 0, modelDiskContent: model.getDiffState()?.newContent ?? null,
    });
    expect(decision.kind).toBe('skip');
  });
  handle.onSaveRequested(tick);
  try {
    render(<LexicalDiffHeaderAdapter filePath="/fixture.md" fileName="fixture.md" editor={editor} claimGroup={claim} />);
    if (action === 'Keep') {
      act(() => {
        editor.update(() => {
          $getRoot().append($createParagraphNode().append($createTextNode('typed-before')));
        }, { discrete: true });
        handle.setDirty(true);
      });
    }
    await act(async () => {
      fireEvent.click(screen.getByTitle(`${action} this change`));
      await done;
    });
    expect(disk).toContain(action === 'Keep' ? 'New first.' : 'Old first.');
    if (action === 'Keep') expect(disk).toContain('typed-before');
    act(() => {
      editor.update(() => {
        $getRoot().getAllTextNodes().reverse().find(n => n.getTextContent().includes('New'))!.setTextContent('green-edit');
        $getRoot().append($createParagraphNode().append($createTextNode('section-edit')));
      }, { discrete: true });
      handle.setDirty(true);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('diff-keep-all'));
      await vi.advanceTimersByTimeAsync(100);
      editor.dispatchCommand(CLEAR_DIFF_TAG_COMMAND, undefined);
    });
    expect(tick).toHaveBeenCalled();
    expect(groupDiffChanges(editor)).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => { resume(); await done; });
    expect(disk).toContain(action === 'Keep' ? 'New first.' : 'Old first.');
    if (action === 'Keep') expect(disk.match(/typed-before/g)).toHaveLength(1);
    expect(disk.match(/green-edit/g)).toHaveLength(1);
    expect(disk.match(/section-edit/g)).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(2);
    expect(updateTagStatus).toHaveBeenCalledWith('/fixture.md', 'rotated', 'reviewed');
    expect(model.isDirty()).toBe(false);
    expect(model.getDiffState()).toBeNull();
  } finally {
    unregister();
    model.dispose();
  }
});
