import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LinkNode } from '@lexical/link';
import { $convertFromMarkdownString } from '@lexical/markdown';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { ClickableLinkPlugin } from '@lexical/react/LexicalClickableLinkPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DocumentService } from '../../../core/DocumentService';
import { CORE_TRANSFORMERS } from '../../../editor/markdown/core-transformers';
import { DocumentLinkPlugin } from '../index';
import { setWorkspaceFileLinkOpener } from '../../../editor/utils/workspaceLinkNavigation';
import { DocumentReferenceNode, DocumentReferenceTransformer } from '../DocumentLinkNode';

function TypeaheadStub(): null {
  return null;
}

const TUTORIAL_README_TAIL =
  'Use this workspace as a reference.\n\n[Open the project manager](nimbalyst://action/open-project-manager)\n';

function renderMarkdown(
  markdown: string,
  documentService: Partial<DocumentService> = {},
  onFileContextMenu?: (href: string, x: number, y: number) => void,
  referenceChips = false,
) {
  return render(
    <LexicalComposer
      initialConfig={{
        namespace: 'document-link-action-markdown-test',
        nodes: [LinkNode, DocumentReferenceNode],
        onError: (error) => {
          throw error;
        },
        editorState: () => {
          $convertFromMarkdownString(markdown, referenceChips
            ? [DocumentReferenceTransformer, ...CORE_TRANSFORMERS]
            : CORE_TRANSFORMERS);
        },
      }}
    >
      <RichTextPlugin
        contentEditable={<ContentEditable />}
        placeholder={null}
        ErrorBoundary={LexicalErrorBoundary}
      />
      {/* The real editor ships ClickableLinkPlugin; its window.open is what
          sends an unhandled action link out to the OS / default browser. */}
      <ClickableLinkPlugin />
      <DocumentLinkPlugin
        documentService={documentService as DocumentService}
        TypeaheadMenuPlugin={TypeaheadStub}
        triggerFn={() => null}
        onFileContextMenu={onFileContextMenu}
      />
    </LexicalComposer>,
  );
}

describe('workspace file links imported from markdown', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setWorkspaceFileLinkOpener(null);
  });

  it('routes the editor click to the same host opener as the floating link editor', async () => {
    const open = vi.fn();
    setWorkspaceFileLinkOpener(open);
    renderMarkdown('[Recording](./Mic-full.wav)', {
      openDocument: vi.fn(), getDocumentByPath: vi.fn().mockResolvedValue(null),
    });
    fireEvent.click(await screen.findByRole('link', { name: 'Recording' }));
    expect(open).toHaveBeenCalledExactlyOnceWith('./Mic-full.wav', null);
  });

  it('offers file actions on a reference chip and opens the same authored path on click', async () => {
    const open = vi.fn();
    const menu = vi.fn();
    setWorkspaceFileLinkOpener(open);
    renderMarkdown('[Interview](Interview.wav)', {}, menu, true);
    const chip = await screen.findByText('Interview');
    expect(chip.closest('.document-reference')).not.toBeNull();
    fireEvent.contextMenu(chip, { clientX: 10, clientY: 20 });
    expect(menu).toHaveBeenCalledExactlyOnceWith('Interview.wav', 10, 20);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(chip);
    expect(open).toHaveBeenCalledExactlyOnceWith('Interview.wav', null);
  });

  it('claims the local file menu synchronously and leaves prose, web links and text selections alone', async () => {
    const menu = vi.fn();
    renderMarkdown('Read [Recording](./Mic.wav) or [Website](https://example.org).', {}, menu);
    const link = await screen.findByRole('link', { name: 'Recording' });
    const paragraph = link.parentElement!;
    fireEvent.mouseOver(link);
    expect(link.title).toContain('Right-click');
    expect(fireEvent.contextMenu(link, { clientX: 12, clientY: 34 })).toBe(false);
    expect(menu).toHaveBeenCalledExactlyOnceWith('./Mic.wav', 12, 34);
    expect(fireEvent.contextMenu(screen.getByRole('link', { name: 'Website' }))).toBe(true);
    expect(fireEvent.contextMenu(paragraph)).toBe(true);
    const range = document.createRange();
    range.selectNodeContents(link);
    window.getSelection()!.addRange(range);
    try {
      expect(fireEvent.contextMenu(link)).toBe(true);
    } finally {
      window.getSelection()!.removeAllRanges();
    }
    expect(menu).toHaveBeenCalledTimes(1);
  });

  // Lexical's `formatUrl` rewrites a bare relative path (no leading `./`) to
  // `https://<path>` when it builds the anchor, which made the renderer's
  // external-link handler open the user's browser instead of the file.
  it('keeps a bare relative path in the rendered href', async () => {
    renderMarkdown('Open the [dashboard mockup](design/dashboard.mockup.html).\n');

    const link = await waitFor(() =>
      screen.getByRole('link', { name: 'dashboard mockup' }),
    );

    expect(link.getAttribute('href')).toBe('design/dashboard.mockup.html');
  });

  it('keeps a dot-relative path in the rendered href', async () => {
    renderMarkdown('See the [revenue data](../data/revenue.csv).\n');

    const link = await waitFor(() =>
      screen.getByRole('link', { name: 'revenue data' }),
    );

    expect(link.getAttribute('href')).toBe('../data/revenue.csv');
  });

  it('opens the workspace file instead of letting the link navigate', async () => {
    const openDocument = vi.fn().mockResolvedValue(undefined);
    const getDocumentByPath = vi.fn().mockResolvedValue(null);
    const open = vi.fn();
    vi.stubGlobal('open', open);

    renderMarkdown('Open the [dashboard mockup](design/dashboard.mockup.html).\n', {
      openDocument,
      getDocumentByPath,
    });

    const link = await waitFor(() =>
      screen.getByRole('link', { name: 'dashboard mockup' }),
    );
    fireEvent.click(link);

    await waitFor(() => expect(openDocument).toHaveBeenCalled());
    expect(openDocument.mock.calls[0][1]).toMatchObject({
      path: 'design/dashboard.mockup.html',
    });
    expect(open).not.toHaveBeenCalled();
  });

  it('leaves real web links alone', async () => {
    renderMarkdown('Read the [docs](https://docs.nimbalyst.com/).\n');

    const link = await waitFor(() => screen.getByRole('link', { name: 'docs' }));

    expect(link.getAttribute('href')).toBe('https://docs.nimbalyst.com/');
  });
});

describe('app action links imported from markdown', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('dispatches the action instead of letting ClickableLinkPlugin open a window', async () => {
    const send = vi.fn();
    const open = vi.fn();
    vi.stubGlobal('electronAPI', { send });
    vi.stubGlobal('open', open);

    renderMarkdown(TUTORIAL_README_TAIL);

    const link = await waitFor(() =>
      screen.getByRole('link', { name: 'Open the project manager' }),
    );

    fireEvent.click(link);

    expect(send).toHaveBeenCalledWith(
      'app-action:dispatch',
      'nimbalyst://action/open-project-manager',
    );
    expect(open).not.toHaveBeenCalled();
  });
});
