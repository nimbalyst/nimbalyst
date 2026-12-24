/**
 * Excalidraw Editor
 *
 * Custom editor for .excalidraw files that integrates with Nimbalyst's EditorHost API.
 * Uses useEditorLifecycle for load/save/echo detection lifecycle.
 * Excalidraw library owns all drawing state -- the hook never stores content in React state.
 */

import { useEffect, useLayoutEffect, useRef, useCallback, useState, forwardRef } from 'react';
import { Excalidraw, exportToBlob } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI, AppState, BinaryFiles } from '@excalidraw/excalidraw/types';
import {
  useEditorLifecycle,
  useCollaborativeEditor,
  type EditorHostProps,
} from '@nimbalyst/extension-sdk';
import * as Y from 'yjs';
import { ExcalidrawBinding } from '../collab/excalidrawBindings';
import { isExcalidrawYDocEmpty, seedExcalidrawYDoc } from '../collab/seed';
import type { ExcalidrawFile } from '../types';

// Excalidraw renders `theme='dark'` by applying an invert/hue-rotate FILTER
// (`--theme-filter: invert(93%) hue-rotate(180deg)`) over the ENTIRE canvas,
// including `viewBackgroundColor`. The persisted background must therefore
// always be the LIGHT-SPACE color (#ffffff); the dark canvas is produced by
// the filter at render time. Persisting a pre-darkened color like #1e1e1e
// double-inverts in dark theme -> a washed-out light/grey canvas (the bug).
const LIGHT_SPACE_DEFAULT_BG = '#ffffff';

// Coerce a stored background to light-space. Legacy/pre-darkened defaults we
// used to wrongly persist are mapped back to the canonical white so old docs
// render correctly and self-heal on the next save. Genuine user-chosen colors
// pass through untouched (Excalidraw's own theme filter handles those).
function normalizeViewBackground(color: string | undefined | null): string {
  if (!color) return LIGHT_SPACE_DEFAULT_BG;
  const c = color.toLowerCase();
  if (c === '#1e1e1e' || c === '#121212') return LIGHT_SPACE_DEFAULT_BG;
  return color;
}

// Material Symbols icon per Excalidraw element type, for the chat selection chip.
const ELEMENT_ICONS: Record<string, string> = {
  rectangle: 'rectangle',
  ellipse: 'circle',
  diamond: 'diamond',
  arrow: 'arrow_right_alt',
  line: 'horizontal_rule',
  text: 'title',
  freedraw: 'gesture',
  image: 'image',
  frame: 'crop_free',
};

/**
 * Build a label/description/icon for a single selected element so it can be
 * reported to the chat as an EditorContextItem.
 */
function describeElement(el: ExcalidrawElement): { label: string; description: string; icon: string } {
  const type = el.type;
  const icon = ELEMENT_ICONS[type] ?? 'category';
  const text = (el as { text?: string }).text;
  const shortId = el.id.slice(0, 4);
  const pos = `at (${Math.round(el.x)}, ${Math.round(el.y)})`;
  const size = `${Math.round(el.width)}x${Math.round(el.height)}`;
  if (type === 'text' && text) {
    const clipped = text.length > 24 ? `${text.slice(0, 24)}…` : text;
    return { label: `Text: ${clipped}`, description: `A text element "${text}" ${pos}.`, icon };
  }
  const label = `${type.charAt(0).toUpperCase()}${type.slice(1)} ${shortId}`;
  return { label, description: `A ${type} ${pos}, ${size}.`, icon };
}

// Default empty Excalidraw file
function createEmptyFile(bgColor: string): ExcalidrawFile {
  return {
    type: 'excalidraw',
    version: 2,
    source: 'https://excalidraw.com',
    elements: [],
    appState: {
      viewBackgroundColor: bgColor,
      collaborators: new Map(),
    },
    files: {},
  };
}

export const ExcalidrawEditor = forwardRef<any, EditorHostProps>(function ExcalidrawEditor({ host }, _ref) {
  const { filePath } = host;

  // The persisted background is always light-space; the app theme drives the
  // dark canvas via Excalidraw's `theme` prop (invert filter). So the default
  // is theme-independent -- never store a pre-darkened color.
  const defaultBgRef = useRef(LIGHT_SPACE_DEFAULT_BG);

  // Honor host.readOnly via Excalidraw's `viewModeEnabled` (hides toolbars
  // and disables editing while keeping pan/zoom). Reactive: subscribe to
  // host.onReadOnlyChanged so the embed's View/Edit chrome toggle flips
  // the canvas in place without forcing a remount.
  const [readOnly, setReadOnly] = useState<boolean>(host.readOnly ?? false);
  useEffect(() => {
    setReadOnly(host.readOnly ?? false);
    const unsub = host.onReadOnlyChanged?.((next) => {
      setReadOnly(next);
    });
    return unsub;
  }, [host]);

  // Excalidraw API reference (imperative -- the library owns all state)
  const excalidrawAPIRef = useRef<ExcalidrawImperativeAPI | null>(null);

  // Initial data for Excalidraw (set once on load, then Excalidraw owns it)
  const [initialData, setInitialData] = useState<{
    elements: ExcalidrawElement[];
    appState: Partial<AppState>;
    files: BinaryFiles;
  } | null>(null);

  // Track when we're programmatically updating the scene (to suppress onChange -> dirty)
  const isUpdatingFromExternalRef = useRef(false);

  // Signature of the last selection reported to the chat, so we only push when
  // the set of selected elements actually changes.
  const previousSelectionKeyRef = useRef<string>('');

  // Previous state for change detection
  // NOTE: Excalidraw reuses array references (mutates in place), so we track
  // element id -> version instead of array references
  const previousElementVersionsRef = useRef<Map<string, number>>(new Map());
  const previousFilesCountRef = useRef<number>(0);
  const previousAppStateRef = useRef<{
    scrollX: number;
    scrollY: number;
    zoom: number;
    viewBackgroundColor: string;
  } | null>(null);

  // Helper: update version tracking refs from parsed data
  const updateTrackingRefs = useCallback((data: ExcalidrawFile, _bgColor: string) => {
    const elements = data.elements as ExcalidrawElement[];
    const files = data.files || {};

    const versionMap = new Map<string, number>();
    for (const el of elements) {
      versionMap.set(el.id, el.version);
    }
    previousElementVersionsRef.current = versionMap;
    previousFilesCountRef.current = Object.keys(files).length;
    previousAppStateRef.current = {
      scrollX: data.appState?.scrollX ?? 0,
      scrollY: data.appState?.scrollY ?? 0,
      zoom: typeof data.appState?.zoom === 'object' ? data.appState.zoom.value : (data.appState?.zoom ?? 1),
      // Match the normalized value actually applied to the canvas so the first
      // onChange tick doesn't spuriously mark the doc dirty on open.
      viewBackgroundColor: normalizeViewBackground(data.appState?.viewBackgroundColor),
    };
  }, []);

  // useEditorLifecycle handles: loading, saving, echo detection, file changes, theme
  const { markDirty, isLoading, error, theme: hostTheme } = useEditorLifecycle<ExcalidrawFile>(host, {
    parse: (raw: string): ExcalidrawFile => {
      if (!raw) return createEmptyFile(defaultBgRef.current);
      // Malformed JSON is a load error, never an empty drawing: an empty scene
      // here is valid content that the next save writes over the file. A
      // partial external write is the usual source. On initial load the
      // editor shows the error; on a watcher reload the lifecycle hook drops
      // the change and keeps the current scene (#2131).
      return JSON.parse(raw);
    },

    serialize: (data: ExcalidrawFile): string => {
      return JSON.stringify(data, null, 2);
    },

    // Push: called on initial load and external file changes
    applyContent: (data: ExcalidrawFile) => {
      const bgColor = defaultBgRef.current;
      const elements = data.elements as ExcalidrawElement[];
      const files = data.files || {};
      // Coerce any pre-darkened stored background back to light-space so the
      // theme filter (not a double-baked color) produces the dark canvas.
      const bg = normalizeViewBackground(data.appState?.viewBackgroundColor);

      // COLLAB: the Y.Doc binding is the SOLE source of truth for canvas
      // content (it seeds from file content via useCollaborativeEditor and
      // paints from the shared doc). In collab mode host.loadContent() returns
      // '' so `data` here is an EMPTY scene -- pushing it would clear the
      // canvas, race the binding, and (because the binding's onChange has no
      // programmatic-clear guard) propagate the deletion up to the server,
      // wiping the shared doc. Never let lifecycle content writes touch a
      // collaborative canvas; just keep the change-tracking baseline in sync.
      if (host.collaboration) {
        updateTrackingRefs(data, bgColor);
        return;
      }

      const api = excalidrawAPIRef.current;
      if (api) {
        // External change after initial load -- update via imperative API
        isUpdatingFromExternalRef.current = true;
        try {
          api.updateScene({
            elements,
            appState: {
              ...(data.appState as any),
              viewBackgroundColor: bg,
            },
          });
        } finally {
          queueMicrotask(() => {
            isUpdatingFromExternalRef.current = false;
          });
        }
      } else {
        // Initial load -- set initial data for Excalidraw mount
        setInitialData({
          elements,
          appState: {
            collaborators: new Map(),
            ...data.appState,
            viewBackgroundColor: bg,
          },
          files,
        });
      }

      updateTrackingRefs(data, bgColor);
    },

    // Pull: called when host requests a save
    getCurrentContent: (): ExcalidrawFile => {
      const api = excalidrawAPIRef.current;
      if (!api || !initialSceneObservedRef.current) {
        // Throwing fails the save and keeps the page dirty; an empty file here
        // would overwrite a drawing that has not finished loading.
        throw new Error('Cannot save the drawing before the canvas is ready');
      }
      if (disposedRef.current) {
        // Excalidraw's componentWillUnmount empties the scene but leaves the
        // API object reachable, so a late save would serialize zero elements
        // over the file (#2131). Hosts flush before teardown; anything later
        // has nothing trustworthy to write.
        throw new Error('Cannot save the drawing after the canvas was torn down');
      }

      const appState = api.getAppState();
      return {
        type: 'excalidraw',
        version: 2,
        source: 'https://excalidraw.com',
        elements: api.getSceneElements(),
        appState: {
          // Persist light-space so a dark-theme session never writes a
          // pre-inverted color that would double-darken on reload.
          viewBackgroundColor: normalizeViewBackground(appState.viewBackgroundColor),
          scrollX: appState.scrollX,
          scrollY: appState.scrollY,
          zoom: appState.zoom,
        },
        files: api.getFiles(),
      };
    },
  });

  // Excalidraw only supports 'light' or 'dark'. The canvas is darkened by the
  // theme filter, NOT by the stored color, so defaultBgRef stays light-space.
  const theme = (hostTheme === 'dark' || hostTheme === 'crystal-dark') ? 'dark' : 'light';

  // The imperative API ref is published before Excalidraw finishes applying
  // initialData. Mounting a collaborative binding at that earlier boundary
  // lets the library's subsequent empty initialization clear a hydrated
  // offline canvas. Wait for the first editor onChange, which is the first
  // point at which both the API and Excalidraw's internal scene are ready.
  const excalidrawDomRef = useRef<HTMLDivElement | null>(null);
  const bindingRef = useRef<ExcalidrawBinding | null>(null);
  const initialSceneObservedRef = useRef(false);
  // Set in a layout cleanup, which runs before the Excalidraw child's
  // componentWillUnmount, so `getCurrentContent` can refuse the emptied scene.
  // Reset on setup for StrictMode's mount/unmount/mount.
  const disposedRef = useRef(false);
  useLayoutEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
    };
  }, []);
  const apiReadyResolversRef = useRef<Array<(api: ExcalidrawImperativeAPI) => void>>([]);
  const resolveApiReady = useCallback(() => {
    const api = excalidrawAPIRef.current;
    if (!api || !initialSceneObservedRef.current) return;
    const resolvers = apiReadyResolversRef.current;
    apiReadyResolversRef.current = [];
    for (const resolve of resolvers) resolve(api);
  }, []);
  const awaitExcalidrawApi = useCallback((): Promise<ExcalidrawImperativeAPI> => {
    if (excalidrawAPIRef.current && initialSceneObservedRef.current) {
      return Promise.resolve(excalidrawAPIRef.current);
    }
    return new Promise((resolve) => {
      apiReadyResolversRef.current.push(resolve);
    });
  }, []);

  // Mark as dirty only when elements actually change (not just view state)
  const onChange = useCallback((
    elements: readonly ExcalidrawElement[],
    appState: AppState,
    files: BinaryFiles,
  ) => {
    if (!initialSceneObservedRef.current) {
      initialSceneObservedRef.current = true;
      const api = excalidrawAPIRef.current;
      if (api && bindingRef.current && bindingRef.current.api !== api) {
        bindingRef.current.replaceApi(api);
      }
      resolveApiReady();
    }
    if (isUpdatingFromExternalRef.current) return;

    // Check if elements actually changed (version-based comparison)
    const prevVersions = previousElementVersionsRef.current;
    let elementsChanged = elements.length !== prevVersions.size;

    if (!elementsChanged) {
      for (const element of elements) {
        const prevVersion = prevVersions.get(element.id);
        if (prevVersion === undefined || prevVersion !== element.version) {
          elementsChanged = true;
          break;
        }
      }
    }

    // Check files
    const currFilesCount = Object.keys(files).length;
    const filesChanged = currFilesCount !== previousFilesCountRef.current;

    // Check saved appState. Background is part of the drawing; scroll and
    // zoom are where this view is looking.
    const prevAppState = previousAppStateRef.current;
    const zoomValue = typeof appState.zoom === 'object' ? appState.zoom.value : appState.zoom;
    const backgroundChanged = prevAppState === null ||
      prevAppState.viewBackgroundColor !== appState.viewBackgroundColor;
    const viewportChanged = prevAppState === null ||
      prevAppState.scrollX !== appState.scrollX ||
      prevAppState.scrollY !== appState.scrollY ||
      prevAppState.zoom !== zoomValue;

    // Update tracking refs
    const newVersions = new Map<string, number>();
    for (const element of elements) {
      newVersions.set(element.id, element.version);
    }
    previousElementVersionsRef.current = newVersions;
    previousFilesCountRef.current = currFilesCount;
    previousAppStateRef.current = {
      scrollX: appState.scrollX,
      scrollY: appState.scrollY,
      zoom: zoomValue,
      viewBackgroundColor: appState.viewBackgroundColor,
    };

    // A read-only view never has edits to save; marking it dirty is what let
    // a warm canvas card's exit flush write to disk (#2131). An embedded view
    // (canvas card, inline embed) is one of possibly several views of the
    // file, so its scroll and zoom are not the file's: persisting them
    // rewrites the drawing whenever the surrounding canvas resizes the card.
    // A tab still saves its viewport.
    const documentChanged = elementsChanged || filesChanged || backgroundChanged;
    const viewportCountsAsEdit = viewportChanged && !host.embedded;
    if (!host.readOnly && (documentChanged || viewportCountsAsEdit)) {
      markDirty();
    }

    // Report the current selection to the chat as removable context items.
    // Only push when the selected set changes to avoid redundant work.
    const selectedIds = Object.keys(appState.selectedElementIds || {}).filter(
      (id) => appState.selectedElementIds[id]
    );
    const byId = new Map(elements.map((element) => [element.id, element] as const));
    const selectedElements = selectedIds
      .map((id) => byId.get(id))
      .filter((element): element is ExcalidrawElement => !!element && !element.isDeleted);
    // Include element versions so moving/resizing/editing an already-selected
    // item refreshes the model-facing description. The host store preserves
    // dismissals while the selected ids themselves stay the same.
    const selectionKey = selectedElements
      .map((element) => `${element.id}:${element.version}`)
      .sort()
      .join(',');
    if (selectionKey !== previousSelectionKeyRef.current) {
      previousSelectionKeyRef.current = selectionKey;
      if (selectedElements.length === 0) {
        host.setEditorContextItems(null);
      } else {
        const items = selectedElements.map((el) => {
          const { label, description, icon } = describeElement(el);
          return { id: el.id, label, description, icon, groupLabel: 'shapes' };
        });
        host.setEditorContextItems(items.length > 0 ? items : null);
      }
    }
  }, [markDirty, host, resolveApiReady]);

  // ---- Collaborative wiring (no-op when host.collaboration is undefined) ---
  // The binding wraps the imperative Excalidraw API and routes local edits
  // into the shared Y.Doc + remote Y.Doc changes back onto the canvas. The
  // hook runs createBinding ONCE per host, after sync completes and after
  // first-time seeding (if needed).
  const {
    isCollaborative,
    status: collabStatus,
    binding: collabBinding,
  } = useCollaborativeEditor(host, {
    isEmpty: isExcalidrawYDocEmpty,
    initializeFromContent: seedExcalidrawYDoc,
    createBinding: async ({ yDoc, awareness }) => {
      const api = await awaitExcalidrawApi();
      const undoManager = new Y.UndoManager(yDoc.getArray('elements'));
      const binding = new ExcalidrawBinding(
        yDoc.getArray('elements'),
        yDoc.getMap('assets'),
        api,
        awareness,
        excalidrawDomRef.current
          ? { excalidrawDom: excalidrawDomRef.current, undoManager }
          : undefined,
        // Read live: a commenter's or demoted editor's write ends the session.
        { isReadOnly: () => host.readOnly === true },
      );
      bindingRef.current = binding;
      return {
        // Drained by the host before it reports a write complete, so an AI tool
        // cannot return success on a scene still inside the 50ms debounce.
        syncNow: () => binding.syncNow(),
        destroy: () => {
          binding.destroy();
          undoManager.destroy();
          bindingRef.current = null;
        },
      };
    },
  });
  // Forward pointer updates to awareness when in collab mode. Excalidraw's
  // onPointerUpdate fires very frequently; the binding internally throttles
  // through y-protocols / DocumentSyncProvider (~2Hz).
  const onPointerUpdate = useCallback(
    (payload: Parameters<NonNullable<Parameters<typeof Excalidraw>[0]['onPointerUpdate']>>[0]) => {
      bindingRef.current?.onPointerUpdate(payload);
    },
    [],
  );

  // Create a wrapper around the Excalidraw API that adds screenshot export capability.
  // This keeps Excalidraw-specific export logic in the extension rather than the host.
  const createWrappedAPI = useCallback((api: ExcalidrawImperativeAPI) => {
    return Object.create(api, {
      exportToPngBlob: {
        value: async (opts?: { padding?: number; maxWidthOrHeight?: number }) => {
          const elements = api.getSceneElements();
          const appState = api.getAppState();
          const files = api.getFiles();
          return exportToBlob({
            elements,
            appState: { ...appState, exportWithDarkMode: appState.theme === 'dark' },
            files,
            mimeType: 'image/png',
            exportPadding: opts?.padding ?? 20,
            maxWidthOrHeight: opts?.maxWidthOrHeight,
          });
        },
        writable: false,
        enumerable: true,
      },
    });
  }, []);

  // Register editor API for AI tool access via the central registry
  useEffect(() => {
    const api = excalidrawAPIRef.current;
    if (api) {
      host.registerEditorAPI(createWrappedAPI(api));
      return () => {
        host.registerEditorAPI(null);
      };
    }
    return undefined;
  }, [filePath, initialData, createWrappedAPI]); // Re-register when initialData changes (means API is set)

  if (isLoading) {
    return (
      <div className="excalidraw-editor w-full h-full flex items-center justify-center" data-theme={theme}>
        <div className="text-nim-muted">Loading diagram...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="excalidraw-editor w-full h-full flex items-center justify-center" data-theme={theme}>
        <div className="text-nim-error">
          Failed to load: {error.message}
        </div>
      </div>
    );
  }

  const viewModeEnabled = readOnly || (isCollaborative && !collabBinding);

  // Key by theme to force remount when theme changes. `viewModeEnabled`
  // does NOT force remount -- the Excalidraw library accepts it as a live
  // prop, so toggling it from the embed chrome flips toolbars on/off
  // without losing the canvas state.
  return (
    <div
      className="excalidraw-editor w-full h-full"
      data-theme={theme}
      ref={excalidrawDomRef}
      data-collab-status={isCollaborative ? collabStatus : undefined}
      data-collab-binding-ready={isCollaborative ? String(!!collabBinding) : undefined}
      // Cmd+D duplicates the selection here; without the claim the host's
      // capture-phase Collab-mode switch consumes it first (#1677). In view
      // mode nothing can be duplicated, so the host keeps the chord.
      data-claims-shortcuts={viewModeEnabled ? undefined : 'mod+d'}
    >
      <Excalidraw
        key={theme}
        onChange={onChange}
        onPointerUpdate={isCollaborative ? onPointerUpdate : undefined}
        excalidrawAPI={(api: any) => {
          if (api && api !== excalidrawAPIRef.current) {
            initialSceneObservedRef.current = false;
          }
          excalidrawAPIRef.current = api;
          if (api) {
            host.registerEditorAPI(createWrappedAPI(api));
            resolveApiReady();
          }
        }}
        initialData={initialData ?? undefined}
        theme={theme}
        // The host's hydration overlay clears as soon as transport/replica
        // hydration completes, a little before this extension's async binding
        // factory necessarily finishes. Keep the canvas non-editable during
        // that gap so no user gesture can occur without a Y.Doc listener.
        viewModeEnabled={viewModeEnabled}
      />
    </div>
  );
});
