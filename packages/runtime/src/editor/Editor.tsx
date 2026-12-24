/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 */

import type { JSX } from 'react';
import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';

import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { HashtagPlugin } from '@lexical/react/LexicalHashtagPlugin';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { TablePlugin } from '@lexical/react/LexicalTablePlugin';
import { CAN_USE_DOM } from '@lexical/utils';
import type { LexicalEditor } from 'lexical';

import { $convertToEnhancedMarkdownString } from './markdown';

import { EXTERNAL_CONTENT_UPDATE_TAG } from './applyExternalMarkdown';
import { DEFAULT_EDITOR_CONFIG, type EditorConfig } from './EditorConfig';
import { getEditorTransformers } from './markdown';
import AutoEmbedPlugin from './plugins/AutoEmbedPlugin';
import CodeActionMenuPlugin from './plugins/CodeActionMenuPlugin';
import ComponentPickerPlugin from './plugins/ComponentPickerPlugin';
import DraggableBlockPlugin from './plugins/DraggableBlockPlugin';
import EmojiPickerPlugin from './plugins/EmojiPickerPlugin';
import FloatingLinkEditorPlugin from './plugins/FloatingLinkEditorPlugin';
import FloatingTextFormatToolbarPlugin from './plugins/FloatingTextFormatToolbarPlugin';
import { getImagePluginCallbacks, setImagePluginCallbacks } from './plugins/ImagesPlugin';
import { KanbanBoardPlugin } from './plugins/KanbanBoardPlugin';
import MarkdownShortcutPlugin from './plugins/MarkdownShortcutPlugin';
import ShortcutsPlugin from './plugins/ShortcutsPlugin';
import TableCellActionMenuPlugin from './plugins/TableActionMenuPlugin';
import TableCardLayoutPlugin from './plugins/TableCardLayoutPlugin';
import TableCellResizer from './plugins/TableCellResizer';
import TableHoverActionsPlugin from './plugins/TableHoverActionsPlugin';
import ToolbarPlugin from './plugins/ToolbarPlugin';
import TreeViewPlugin from './plugins/TreeViewPlugin';
import CommentsPlugin from './plugins/CommentPlugin';
import { getCommentToolbarActions } from './plugins/CommentPlugin/toolbarAction';
import { canAuthorComments, canEditCommentedBody, isCommentOnly } from './commenting/capabilities';
import type { CommentsConfig } from './commenting/types';
import type { FloatingTextToolbarAction } from './plugins/FloatingTextFormatToolbarPlugin/types';
import { SelectionAlwaysOnDisplay } from './plugins/SelectionAlwaysOnDisplayPlugin';
import ListEnterFormatClearPlugin from './plugins/ListEnterFormatClearPlugin';
import PageMarkEditorPlugin, { getPageMarkToolbarActions } from './plugins/PageMarkPlugin/PageMarkEditorPlugin';
import { CitationSourcesLine } from './plugins/CitationPlugin/CitationSourcesLine';
import ContentEditable from './ui/ContentEditable';
import { AnchorProvider } from './context/AnchorContext';
import { useRuntimeSettings } from './context/RuntimeSettingsContext';
import CodeHighlightPlugin from './plugins/CodeHighlightPlugin';
import { useExtensionEditorComponents } from './extensions/extensionEditorComponentsStore';
import { CollaborationPlugin } from '@lexical/react/LexicalCollaborationPlugin';

interface EditorProps {
  config?: EditorConfig;
}

/**
 * The floating toolbar's comment action, memoized so the toolbar does not see a
 * new array every render.
 *
 * The capability is deliberately *not* part of the memoized computation's
 * inputs by identity alone: hosts build `comments` once and keep it, so a
 * mid-session revocation (`serverAccess: 'revoked'` in the browser) changes what
 * `getCapabilities` answers while the config object stays the same. Memoizing on
 * that identity alone leaves "Add comment" on screen after commenting is gone --
 * the dispatch path refuses it, so the affordance is merely decorative, which is
 * worse than absent. Resolving the capability on every render and keying the
 * memo on the resulting boolean invalidates exactly when the answer flips and
 * never otherwise. Every host's resolver is a field read plus a small object
 * literal, so the per-render call is free.
 */
export function useCommentToolbarActions(
  comments: CommentsConfig | undefined,
  editor: Pick<LexicalEditor, 'dispatchCommand'>,
): FloatingTextToolbarAction[] {
  const canComment = canAuthorComments(comments);
  const commentOnly = isCommentOnly(comments);
  return useMemo(
    () => getCommentToolbarActions(comments, editor),
    [comments, editor, canComment, commentOnly],
  );
}

/**
 * Editor shell. Most plugins are now declared as `LexicalExtension`
 * dependencies in `NimbalystEditorExtensions.ts`; this component only
 * mounts React UI surfaces that genuinely need to live in the React tree
 * (toolbar, floating menus, table UI). Extension-contributed UI plugins
 * mount through `useExtensionEditorComponents()`.
 */
export default function Editor({ config = DEFAULT_EDITOR_CONFIG }: EditorProps): JSX.Element {
  const runtimeSettings = useRuntimeSettings();
  const {
    isCodeHighlighted,
    isRichText,
    shouldPreserveNewLinesInMarkdown,
    selectionAlwaysOnDisplay,
    markdownOnly,
    editable = true,
    onSaveRequest,
    showToolbar = false,
    forceFloatingToolbar = false,
  } = config;

  const placeholder = isRichText ? 'Enter some rich text...' : 'Enter some plain text...';

  const [floatingAnchorElem, setFloatingAnchorElem] = useState<HTMLDivElement | null>(null);
  const [isSmallWidthViewport, setIsSmallWidthViewport] = useState<boolean>(false);
  const [editor] = useLexicalComposerContext();
  const [activeEditor, setActiveEditor] = useState(editor);
  const [isLinkEditMode, setIsLinkEditMode] = useState<boolean>(false);

  const markdownTransformers = useMemo(
    () => config.markdownTransformers ?? getEditorTransformers(),
    [config.markdownTransformers],
  );

  // Image plugin uses module-level callback slots so the headless
  // ImagesExtension command handler doesn't need props. An editor mounted over
  // another (a popup with its own upload target) hands the slot back on unmount
  // so the editor underneath does not keep resolving through it.
  useEffect(() => {
    const previous = getImagePluginCallbacks();
    const mine = {
      onImageDoubleClick: config.onImageDoubleClick,
      onImageDragStart: config.onImageDragStart,
      onUploadAsset: config.onUploadAsset,
      resolveImageSrc: config.resolveImageSrc,
    };
    setImagePluginCallbacks(mine);
    return () => {
      if (getImagePluginCallbacks() === mine) setImagePluginCallbacks(previous);
    };
  }, [
    config.onImageDoubleClick,
    config.onImageDragStart,
    config.onUploadAsset,
    config.resolveImageSrc,
  ]);

  // Expose markdown content getter
  useEffect(() => {
    if (config.onGetContent) {
      const getContent = () =>
        editor.read(() => $convertToEnhancedMarkdownString(markdownTransformers));
      config.onGetContent(getContent);
    }
  }, [editor, config.onGetContent, markdownTransformers]);

  // Expose editor instance
  useEffect(() => {
    if (config.onEditorReady) {
      config.onEditorReady(editor);
    }
  }, [editor, config]);

  // Track whether initial load has completed to avoid false dirty state
  const hasCompletedInitialLoadRef = useRef(false);

  useEffect(() => {
    const removeUpdateListener = editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, tags }) => {
      if (dirtyElements.size === 0 && dirtyLeaves.size === 0) return;
      // Content that arrived from outside the editor (collaborator, file
      // watcher, agent) is not unsaved local work -- flagging it dirty would
      // schedule an autosave that writes the document straight back.
      if (tags.has(EXTERNAL_CONTENT_UPDATE_TAG)) return;
      if (!hasCompletedInitialLoadRef.current) {
        hasCompletedInitialLoadRef.current = true;
        return;
      }
      if (config.onDirtyChange) config.onDirtyChange(true);
    });
    return () => removeUpdateListener();
  }, [editor, config.onDirtyChange]);

  const cursorsContainerRef = useRef<HTMLElement | null>(null);
  const cursorFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const CURSOR_FADE_DELAY_MS = 3000;

  useEffect(() => {
    if (!config.collaboration) return;
    const container = cursorsContainerRef.current;
    if (!container) return;
    const observer = new MutationObserver(() => {
      container.classList.remove('collab-cursors-faded');
      if (cursorFadeTimerRef.current) clearTimeout(cursorFadeTimerRef.current);
      cursorFadeTimerRef.current = setTimeout(() => {
        container.classList.add('collab-cursors-faded');
      }, CURSOR_FADE_DELAY_MS);
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style'],
    });
    return () => {
      observer.disconnect();
      if (cursorFadeTimerRef.current) clearTimeout(cursorFadeTimerRef.current);
    };
  }, [config.collaboration]);

  const onRef = (_floatingAnchorElem: HTMLDivElement) => {
    if (_floatingAnchorElem !== null) {
      setFloatingAnchorElem(_floatingAnchorElem);
    }
  };

  useEffect(() => {
    const updateViewPortWidth = () => {
      const isNextSmallWidthViewport =
        CAN_USE_DOM && window.matchMedia('(max-width: 1025px)').matches;
      if (isNextSmallWidthViewport !== isSmallWidthViewport) {
        setIsSmallWidthViewport(isNextSmallWidthViewport);
      }
    };
    updateViewPortWidth();
    window.addEventListener('resize', updateViewPortWidth);
    return () => window.removeEventListener('resize', updateViewPortWidth);
  }, [isSmallWidthViewport]);

  // Renderer-contributed React plugins (DocumentLinkPlugin,
  // AIChatIntegrationPlugin, TrackerPlugin, etc.). Each is registered via
  // `registerExtensionEditorComponent` at app startup.
  const extensionEditorComponents = useExtensionEditorComponents();
  const commentToolbarActions = useCommentToolbarActions(config.comments, editor);
  const floatingTextToolbarActions = useMemo(
    () => [...commentToolbarActions, ...getPageMarkToolbarActions(editor)],
    [commentToolbarActions, editor],
  );

  return (
    <>
      {isRichText && editable && showToolbar && (
        <ToolbarPlugin
          editor={editor}
          activeEditor={activeEditor}
          setActiveEditor={setActiveEditor}
          setIsLinkEditMode={setIsLinkEditMode}
          markdownOnly={markdownOnly}
          shouldPreserveNewLinesInMarkdown={shouldPreserveNewLinesInMarkdown}
          isCodeHighlighted={isCodeHighlighted}
          markdownTransformers={markdownTransformers}
        />
      )}
      {isRichText && editable && (
        <ShortcutsPlugin
          editor={activeEditor}
          setIsLinkEditMode={setIsLinkEditMode}
          onSaveRequest={onSaveRequest}
        />
      )}
      <div
        className={`editor-container ${
          runtimeSettings.settings.showTreeView || config.showTreeView ? 'tree-view' : ''
        } ${!isRichText ? 'plain-text' : ''}`}
      >
        {selectionAlwaysOnDisplay && <SelectionAlwaysOnDisplay />}
        {floatingAnchorElem && <ComponentPickerPlugin anchorElem={floatingAnchorElem} />}
        <EmojiPickerPlugin />
        <AutoEmbedPlugin />
        <HashtagPlugin />

        {isRichText ? (
          <>
            {config.collaboration && (
              <CollaborationPlugin
                id="main"
                providerFactory={config.collaboration.providerFactory}
                // A body-locked user (commenter) must never seed an empty
                // document: that is a write to `root`, which the server refuses.
                shouldBootstrap={
                  config.collaboration.shouldBootstrap &&
                  canEditCommentedBody(config.comments)
                }
                username={config.collaboration.username}
                cursorColor={config.collaboration.cursorColor}
                cursorsContainerRef={cursorsContainerRef}
                initialEditorState={config.collaboration.initialEditorState}
              />
            )}
            <RichTextPlugin
              contentEditable={
                <div className="editor-scroller" ref={onRef}>
                  {config.documentHeader}
                  <div className="editor">
                    <ContentEditable placeholder={placeholder} />
                    {config.showCitationSourcesLine !== false && <CitationSourcesLine />}
                    {config.collaboration && (
                      <div
                        ref={cursorsContainerRef as React.RefObject<HTMLDivElement>}
                        className="collab-cursors-container"
                      />
                    )}
                  </div>
                </div>
              }
              ErrorBoundary={LexicalErrorBoundary}
            />
            <MarkdownShortcutPlugin />
            <ListEnterFormatClearPlugin />
            <PageMarkEditorPlugin />
            {isCodeHighlighted && (
              <Suspense fallback={null}>
                <CodeHighlightPlugin />
              </Suspense>
            )}
            <TablePlugin
              hasCellMerge={false}
              hasCellBackgroundColor={false}
              hasHorizontalScroll={true}
            />
            <TableCardLayoutPlugin />
            <TableCellResizer />
            {/* Owns link clicks too: a click opens the link, editing lives in its hover card. */}
            <FloatingLinkEditorPlugin
              isLinkEditMode={isLinkEditMode}
              setIsLinkEditMode={setIsLinkEditMode}
            />
            <KanbanBoardPlugin />

            {/*
              React UI surfaces contributed by extensions or the renderer
              shell. The headless plugin systems (nodes, transformers,
              commands) flow through `LexicalExtension` dependencies in
              `NimbalystEditorExtensions.ts`; this slot is only for
              components that genuinely need a React tree -- typeahead
              menus, dialog hosts, host-context-aware effect plugins.
            */}
            <AnchorProvider value={floatingAnchorElem}>
              {extensionEditorComponents.map(({ name, Component }) => (
                <Component key={name} />
              ))}
            </AnchorProvider>

            {floatingAnchorElem && (
              <TableCellActionMenuPlugin anchorElem={floatingAnchorElem} cellMerge={true} />
            )}
            {floatingAnchorElem && (forceFloatingToolbar || !isSmallWidthViewport) && (
              <>
                {!isSmallWidthViewport && <DraggableBlockPlugin anchorElem={floatingAnchorElem} />}
                <CodeActionMenuPlugin anchorElem={floatingAnchorElem} />
                <TableHoverActionsPlugin anchorElem={floatingAnchorElem} />
                <FloatingTextFormatToolbarPlugin
                  anchorElem={floatingAnchorElem}
                  setIsLinkEditMode={setIsLinkEditMode}
                  actions={floatingTextToolbarActions}
                />
              </>
            )}
            {floatingAnchorElem && config.comments && (
              <CommentsPlugin config={config.comments} anchorElem={floatingAnchorElem} />
            )}
          </>
        ) : (
          <>
            <PlainTextPlugin
              contentEditable={<ContentEditable placeholder={placeholder} />}
              ErrorBoundary={LexicalErrorBoundary}
            />
          </>
        )}
      </div>
      {(runtimeSettings.settings.showTreeView || config.showTreeView) && <TreeViewPlugin />}
    </>
  );
}
