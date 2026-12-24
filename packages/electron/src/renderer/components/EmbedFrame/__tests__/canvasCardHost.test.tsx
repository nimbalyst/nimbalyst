/**
 * What a canvas card actually mounts.
 *
 * Two failures live here, and both are invisible on screen -- which is why
 * they need tests rather than a look at the board.
 *
 * A card pinned to a revision is styled as history and locked read-only by the
 * runtime, so it *looks* right whatever it mounts. If the host opens the live
 * room anyway, the card renders head under a "v3" label and two cards pinned to
 * two revisions are the same document twice, with nothing to say so. The
 * feature was exactly this broken while its unit test -- which asserted only
 * the reference metadata the pin writes -- passed.
 *
 * A file card that cools inside the two-second autosave debounce loses the
 * edit, because the timer is cleared and the warm host then refuses the write.
 * Zoom out after typing and the bytes are gone; nothing reports it.
 */
import React, { useEffect } from 'react';
import { atom } from 'jotai';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Doc } from 'yjs';

import type { EditorHost } from '@nimbalyst/runtime';

type WriteOutcome =
  | { kind: 'saved' }
  | { kind: 'conflict-preserved'; diskContent: string; preservedContentPath: string };
const writeFileToDisk =
  vi.fn<(path: string, text: string, lastKnownContent?: string) => Promise<WriteOutcome>>();
let diskRaw = 'on disk';
let fileWatchCallback: (() => void) | null = null;
const loadCanvasRevisionSnapshot = vi.fn();
const findRegistrationForFile = vi.fn();
const resolveCollaborativeEmbedRequest = vi.fn();

vi.mock('../../../hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'dark' }),
}));

vi.mock('@nimbalyst/runtime/store', () => ({
  store: {
    sub: (_atom: unknown, callback: () => void) => {
      fileWatchCallback = callback;
      return () => {
        fileWatchCallback = null;
      };
    },
  },
}));

vi.mock('../../../store/atoms/fileWatch', () => ({
  fileChangedOnDiskAtomFamily: (path: string) => atom(path),
}));

vi.mock('../../../store/atoms/openProjects', () => ({
  activeWorkspacePathAtom: atom<string | null>('/ws'),
}));

vi.mock('../../../store/atoms/collabDocuments', () => ({
  activeTeamOrgIdAtom: atom<string | null>('org-1'),
  sharedDocumentsAtom: atom([]),
}));

vi.mock('../../../services/CollaborativeEmbedProviderCache', () => ({
  collaborativeEmbedResourceKey: (request: { documentId: string }) =>
    `room:${request.documentId}`,
}));

vi.mock('../../CustomEditors/registry', () => ({
  customEditorRegistry: {
    findRegistrationForFile: (path: string) => findRegistrationForFile(path),
  },
}));

vi.mock('../embeddedFileIo', () => ({
  readFileFromDisk: async () => diskRaw,
  writeFileToDisk: (path: string, text: string, lastKnownContent?: string) =>
    writeFileToDisk(path, text, lastKnownContent),
  workspaceAbsolutePath: (path: string) => `/ws/${path}`,
}));

vi.mock('../resolveCollaborativeEmbedRequest', () => ({
  resolveCollaborativeEmbedRequest: (input: unknown) =>
    resolveCollaborativeEmbedRequest(input),
}));

// The live-room mount. Its presence in the tree is the whole assertion for a
// pinned card: it must not be there.
vi.mock('../CollaborativeEmbedEditor', () => ({
  CollaborativeEmbedEditor: () => <div data-testid="live-room" />,
}));

vi.mock('../canvasRevisionSnapshot', () => ({
  loadCanvasRevisionSnapshot: (request: unknown) =>
    loadCanvasRevisionSnapshot(request),
  CanvasRevisionSnapshotError: class extends Error {},
}));

// Narrowed to the two members the card reads. The real factory reaches the
// runtime barrel, the AI context store, and the editor-API registry, none of
// which this file is about.
vi.mock('../../TabEditor/collabExtensionHost', () => ({
  createCollabExtensionHost: (args: Record<string, unknown>) => args,
}));

// The real Excalidraw wrapper and lifecycle hook, over a stand-in library that
// does what the installed one does on teardown: `componentWillUnmount` empties
// the scene while the imperative API object stays reachable (#2131).
let excalidrawLibrary: {
  elements: Array<Record<string, unknown>>;
  appState: Record<string, unknown>;
  emit(): void;
} | null = null;
const teardownSequence: string[] = [];

vi.mock('@nimbalyst/extension-sdk', async () => {
  const { useEditorLifecycle } = await import(
    '../../../../../../extension-sdk/src/useEditorLifecycle'
  );
  return {
    useEditorLifecycle,
    useCollaborativeEditor: () => ({
      isCollaborative: false,
      status: 'disconnected',
      binding: null,
    }),
  };
});

vi.mock('@excalidraw/excalidraw', async () => {
  const ReactModule = await import('react');
  class StandInExcalidraw extends ReactModule.Component<any> {
    elements: Array<Record<string, unknown>> = [];
    appState: Record<string, unknown> = {};
    files: Record<string, unknown> = {};
    componentDidMount() {
      excalidrawLibrary = this;
      const data = this.props.initialData;
      this.elements = data.elements;
      this.appState = { ...data.appState, selectedElementIds: {} };
      this.files = data.files ?? {};
      this.props.excalidrawAPI({
        getSceneElements: () => this.elements,
        getAppState: () => this.appState,
        getFiles: () => this.files,
        updateScene: (next: { elements: Array<Record<string, unknown>>; appState: object }) => {
          this.elements = next.elements;
          this.appState = { ...this.appState, ...next.appState };
        },
      });
      this.emit();
    }
    emit() {
      this.props.onChange(this.elements, this.appState, this.files);
    }
    componentWillUnmount() {
      teardownSequence.push('library cleared scene');
      this.elements = [];
      this.files = {};
    }
    render() {
      return <div data-testid="excalidraw-canvas" />;
    }
  }
  return { Excalidraw: StandInExcalidraw, exportToBlob: vi.fn() };
});

const { CanvasCardHost } = await import('../CanvasCardHost');
const { ExcalidrawEditor } = await import(
  '../../../../../../extensions/excalidraw/src/components/ExcalidrawEditor'
);

/** Renders whichever content its host makes reachable, and nothing else. */
function BodyText({ host }: { host: EditorHost }) {
  const collaboration = (host as unknown as { collaboration?: { yDoc: Doc } })
    .collaboration;
  return (
    <div data-testid="card-body">
      {collaboration ? collaboration.yDoc.getText('body').toString() : ''}
    </div>
  );
}

const DOC_REGISTRATION = { component: BodyText, collaboration: { supported: true } };

function readyResolution() {
  return {
    status: 'ready' as const,
    editor: { kind: 'extension' as const, registration: DOC_REGISTRATION },
    displayName: 'Login',
    request: {
      workspacePath: '/ws',
      orgId: 'org-1',
      documentId: 'doc-9',
      title: 'Login',
      documentType: 'markdown',
      metadata: { metadataVersion: 2 as const, fileExtension: '.md', editorId: 'md' },
    },
  };
}

beforeEach(() => {
  diskRaw = 'on disk';
  writeFileToDisk.mockReset().mockResolvedValue({ kind: 'saved' });
  loadCanvasRevisionSnapshot.mockReset();
  findRegistrationForFile.mockReset();
  resolveCollaborativeEmbedRequest.mockReset().mockReturnValue(readyResolution());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pinned revision cards', () => {
  function snapshotDoc(text: string): Doc {
    const doc = new Doc();
    doc.getText('body').insert(0, text);
    return doc;
  }

  it('mounts the stored revision, not the live room', async () => {
    loadCanvasRevisionSnapshot.mockResolvedValue({
      doc: snapshotDoc('as of v3'),
      config: { teamMemberId: 'member-1', userName: 'Greg' },
    });

    render(
      <CanvasCardHost
        nodeId="node-1"
        reference={{
          kind: 'doc',
          uri: 'nimbalyst://doc/org-1/doc-9',
          revisionId: 'rev-3',
        }}
        label="Login v3"
        detail="warm"
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('card-body').textContent).toBe('as of v3'),
    );
    expect(screen.queryByTestId('live-room')).toBeNull();
    expect(loadCanvasRevisionSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        documentId: 'doc-9',
        revisionId: 'rev-3',
        documentType: 'markdown',
      }),
    );
  });

  it('still follows head for a card that names no revision', () => {
    render(
      <CanvasCardHost
        nodeId="node-1"
        reference={{ kind: 'doc', uri: 'nimbalyst://doc/org-1/doc-9' }}
        label="Login"
        detail="warm"
      />,
    );

    screen.getByTestId('live-room');
    expect(loadCanvasRevisionSnapshot).not.toHaveBeenCalled();
  });

  it('says why rather than rendering an empty document', async () => {
    loadCanvasRevisionSnapshot.mockRejectedValue(
      new Error('Past revisions of markdown documents cannot be shown yet.'),
    );

    render(
      <CanvasCardHost
        nodeId="node-1"
        reference={{
          kind: 'doc',
          uri: 'nimbalyst://doc/org-1/doc-9',
          revisionId: 'rev-3',
        }}
        label="Login v3"
        detail="warm"
      />,
    );

    await waitFor(() =>
      screen.getByText('Past revisions of markdown documents cannot be shown yet.'),
    );
    expect(screen.queryByTestId('card-body')).toBeNull();
  });
});

describe('file card autosave', () => {
  /** Marks itself dirty on mount and answers save requests with fixed bytes. */
  function DirtyEditor({ host }: { host: EditorHost }) {
    useEffect(() => {
      // Real editors load before they can be edited; the load is what gives
      // the host its conflict baseline.
      void host.loadContent().then(() => host.setDirty(true));
      return host.onSaveRequested(() => host.saveContent('edited bytes'));
    }, [host]);
    return <div data-testid="file-card" />;
  }

  beforeEach(() => {
    findRegistrationForFile.mockReturnValue({ component: DirtyEditor });
  });

  const fileCard = (detail: 'warm' | 'hot') => (
    <CanvasCardHost
      nodeId="node-1"
      reference={{ kind: 'file', path: 'notes.md' }}
      label="Notes"
      detail={detail}
    />
  );

  it('lands the bytes when a dirty card cools inside the debounce window', async () => {
    const view = render(fileCard('hot'));
    screen.getByTestId('file-card');
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    // No two-second tick has fired: the edit exists only in the extension.
    expect(writeFileToDisk).not.toHaveBeenCalled();

    view.rerender(fileCard('warm'));

    await waitFor(() =>
      expect(writeFileToDisk).toHaveBeenCalledWith('/ws/notes.md', 'edited bytes', 'on disk'),
    );
  });

  it('lands the bytes when the board closes on a dirty card', async () => {
    const view = render(fileCard('hot'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(writeFileToDisk).not.toHaveBeenCalled();

    view.unmount();

    await waitFor(() =>
      expect(writeFileToDisk).toHaveBeenCalledWith('/ws/notes.md', 'edited bytes', 'on disk'),
    );
  });

  it('does not write for a card that was never edited', async () => {
    findRegistrationForFile.mockReturnValue({
      component: () => <div data-testid="file-card" />,
    });
    const view = render(fileCard('hot'));
    view.rerender(fileCard('warm'));
    view.unmount();

    await Promise.resolve();
    expect(writeFileToDisk).not.toHaveBeenCalled();
  });
});

describe('excalidraw file cards (#2131)', () => {
  const drawing = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [{ id: 'shape', version: 1, type: 'rectangle', x: 0, y: 0, width: 80, height: 40 }],
    appState: { scrollX: 0, scrollY: 0, zoom: { value: 1 }, viewBackgroundColor: '#ffffff' },
    files: {},
  });

  const drawingCard = (detail: 'warm' | 'hot') => (
    <CanvasCardHost
      nodeId="node-1"
      reference={{ kind: 'file', path: 'drawing.excalidraw' }}
      label="Drawing"
      detail={detail}
    />
  );

  beforeEach(() => {
    diskRaw = drawing;
    teardownSequence.length = 0;
    excalidrawLibrary = null;
    findRegistrationForFile.mockReturnValue({ component: ExcalidrawEditor });
    writeFileToDisk.mockImplementation(async (_path, text) => {
      teardownSequence.push(`saved ${JSON.parse(text).elements.length} elements`);
      return { kind: 'saved' };
    });
  });

  afterEach(() => cleanup());

  async function mounted(detail: 'warm' | 'hot') {
    const view = render(drawingCard(detail));
    await waitFor(() => screen.getByTestId('excalidraw-canvas'));
    return view;
  }

  function zoomOutInside() {
    act(() => {
      const library = excalidrawLibrary!;
      library.appState = { ...library.appState, zoom: { value: 0.1 }, scrollX: 9000, scrollY: 8000 };
      library.emit();
    });
  }

  it('does not write when a warm card unmounts after a viewport-only change', async () => {
    const view = await mounted('warm');
    zoomOutInside();
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeFileToDisk).not.toHaveBeenCalled();
  });

  it('does not write when a hot card unmounts after only panning and zooming', async () => {
    const view = await mounted('hot');
    zoomOutInside();
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeFileToDisk).not.toHaveBeenCalled();
  });

  it('saves the edited scene, not the torn-down one, when a hot card unmounts', async () => {
    const view = await mounted('hot');
    act(() => {
      const library = excalidrawLibrary!;
      library.elements = [{ ...library.elements[0], version: 2 }];
      library.emit();
    });
    view.unmount();

    await waitFor(() => expect(writeFileToDisk).toHaveBeenCalledTimes(1));
    const [, text, lastKnownContent] = writeFileToDisk.mock.calls[0];
    expect(JSON.parse(text).elements).toHaveLength(1);
    // The write is checked against the bytes the card loaded, so a newer
    // external version on disk is a conflict, not a silent overwrite.
    expect(lastKnownContent).toBe(drawing);
  });

  it('advances the conflict baseline when the card reloads an external write', async () => {
    const view = await mounted('hot');
    const external = JSON.stringify({
      ...JSON.parse(drawing),
      elements: [{ id: 'external', version: 1, type: 'rectangle' }],
    });
    diskRaw = external;
    await act(async () => {
      fileWatchCallback!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      const library = excalidrawLibrary!;
      library.elements = [{ ...library.elements[0], version: 2 }];
      library.emit();
    });
    view.unmount();

    await waitFor(() => expect(writeFileToDisk).toHaveBeenCalledTimes(1));
    expect(writeFileToDisk.mock.calls[0][2]).toBe(external);
  });

  it('hands a refused write to the autosave retry instead of reporting success', async () => {
    // useEditorLifecycle swallows save errors; without the host rethrowing,
    // the controller took a conflict as a landed write and never retried or
    // showed the blocked strip.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileToDisk.mockRejectedValue(
      Object.assign(new Error('io'), { errorType: 'io' }),
    );
    const view = await mounted('hot');
    act(() => {
      const library = excalidrawLibrary!;
      library.elements = [{ ...library.elements[0], version: 2 }];
      library.emit();
    });
    view.rerender(drawingCard('warm'));

    await waitFor(() =>
      expect(errors).toHaveBeenCalledWith(
        expect.stringContaining('[CanvasCard] Autosave failed; retrying'),
        expect.anything(),
      ),
    );
  });

  it('shows the disk version after a refused write instead of retrying it', async () => {
    // Disk wins; main kept the card's edits beside the file. The card must
    // not keep retrying into the same conflict (one recovery copy per retry).
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const external = JSON.stringify({
      ...JSON.parse(drawing),
      elements: [{ id: 'external', version: 1, type: 'rectangle' }],
    });
    writeFileToDisk.mockResolvedValue({
      kind: 'conflict-preserved',
      diskContent: external,
      preservedContentPath: '/ws/drawing.excalidraw.nimbalyst-discarded-x',
    });
    const view = await mounted('hot');
    act(() => {
      const library = excalidrawLibrary!;
      library.elements = [{ ...library.elements[0], version: 2 }];
      library.emit();
    });
    view.rerender(drawingCard('warm'));

    await waitFor(() => expect(excalidrawLibrary!.elements[0].id).toBe('external'));
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeFileToDisk).toHaveBeenCalledTimes(1);
  });

  it('preserves unsaved edits before showing an external write the watcher delivered', async () => {
    // The watcher can beat the two-second autosave. Applying the external
    // scene straight away replaced the edits and cleared dirty, so they never
    // reached the save path that keeps a recovery copy.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const external = JSON.stringify({
      ...JSON.parse(drawing),
      elements: [{ id: 'external', version: 1, type: 'rectangle' }],
    });
    writeFileToDisk.mockResolvedValue({
      kind: 'conflict-preserved',
      diskContent: external,
      preservedContentPath: '/ws/drawing.excalidraw.nimbalyst-discarded-x',
    });
    await mounted('hot');
    act(() => {
      const library = excalidrawLibrary!;
      library.elements = [{ ...library.elements[0], version: 2 }];
      library.emit();
    });
    diskRaw = external;
    await act(async () => {
      fileWatchCallback!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(writeFileToDisk).toHaveBeenCalledTimes(1);
    const [, text, lastKnownContent] = writeFileToDisk.mock.calls[0];
    expect(JSON.parse(text).elements[0]).toMatchObject({ id: 'shape', version: 2 });
    expect(lastKnownContent).toBe(drawing);
    await waitFor(() => expect(excalidrawLibrary!.elements[0].id).toBe('external'));
  });

  it('keeps the old conflict baseline when an external write fails to load', async () => {
    // Otherwise the next save is verified against bytes the editor never
    // showed, and overwrites them with no recovery copy.
    const view = await mounted('hot');
    diskRaw = '{"type":"excalidraw","elements":[{"id":';
    await act(async () => {
      fileWatchCallback!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(excalidrawLibrary!.elements[0].id).toBe('shape');
    act(() => {
      const library = excalidrawLibrary!;
      library.elements = [{ ...library.elements[0], version: 2 }];
      library.emit();
    });
    view.unmount();

    await waitFor(() => expect(writeFileToDisk).toHaveBeenCalledTimes(1));
    expect(writeFileToDisk.mock.calls[0][2]).toBe(drawing);
  });

  it('backs off and then blocks when the disk version that won will not load', async () => {
    // The card keeps its edits and stays dirty. The failure has to reach the
    // autosave controller, or it saves (and main writes a recovery copy) on
    // every two-second tick forever with no strip.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileToDisk.mockResolvedValue({
      kind: 'conflict-preserved',
      diskContent: '{"type":"excalidraw","elements":[',
      preservedContentPath: '/ws/drawing.excalidraw.nimbalyst-discarded-x',
    });
    const view = await mounted('hot');
    act(() => {
      const library = excalidrawLibrary!;
      library.elements = [{ ...library.elements[0], version: 2 }];
      library.emit();
    });
    vi.useFakeTimers();
    try {
      // Cool and reheat so the autosave interval is created on the fake clock.
      // Cooling is the first attempt (an exit flush).
      await act(async () => view.rerender(drawingCard('warm')));
      await act(async () => view.rerender(drawingCard('hot')));
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      // One attempt plus the two backoff retries, then the latch.
      expect(writeFileToDisk).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('status').textContent).toContain('the file changed on disk');
      expect(excalidrawLibrary!.elements[0]).toMatchObject({ id: 'shape', version: 2 });
    } finally {
      vi.useRealTimers();
      view.unmount();
    }
  });

  it('treats malformed JSON as a load error instead of an empty drawing', async () => {
    diskRaw = '{"type":"excalidraw","elements":[{"id":';
    const view = render(drawingCard('hot'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('excalidraw-canvas')).toBeNull();
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeFileToDisk).not.toHaveBeenCalled();
  });
});
