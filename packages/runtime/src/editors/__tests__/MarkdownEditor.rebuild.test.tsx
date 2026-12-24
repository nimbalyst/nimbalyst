import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { $createParagraphNode, $createTextNode, $getRoot, defineExtension, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('monaco-editor', () => ({}));
vi.mock('@monaco-editor/react', () => ({
  default: () => null,
  DiffEditor: () => null,
  loader: { config() {} },
}));

import type { EditorHost } from '../../extensions/editorHost';
import { setExtensionLexicalExtension } from '../../editor/extensions/extensionLexicalExtensionsStore';
import { MarkdownEditor } from '../MarkdownEditor';

const PROBE = 'rebuild-test-probe';
const publish = () => setExtensionLexicalExtension(PROBE, defineExtension({ name: PROBE }));

let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const Observer = class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal('ResizeObserver', Observer);
  vi.stubGlobal('IntersectionObserver', Observer);
  vi.stubGlobal('matchMedia', () => ({
    matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  publish();
});

afterEach(async () => {
  await act(async () => root.unmount());
  setExtensionLexicalExtension(PROBE, undefined);
  vi.unstubAllGlobals();
});

// The host's last-saved text survives a rebuild, so reverting to the mounted
// text is saved over the file with no conflict.
it.each([
  ['typed text', 'original\n'],
  ['text typed into an empty file', ''],
  ['frontmatter and CRLF line endings', '---\r\ntitle: Page\r\n---\r\n\r\noriginal\r\n'],
])('keeps %s when an extension change rebuilds the editor', async (_name, loaded) => {
  let editor!: LexicalEditor;
  let save!: () => Promise<void>;
  const saved: string[] = [];
  const host = {
    filePath: '/ws/page.md',
    theme: 'light',
    loadContent: async () => loaded,
    saveContent: async (content: string) => { saved.push(content); },
    onSaveRequested: (callback: () => Promise<void>) => { save = callback; return () => {}; },
    onFileChanged: () => () => {},
    setDirty: () => {},
    openHistory: () => {},
  } as unknown as EditorHost;

  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => {
    root.render(<MarkdownEditor host={host} onEditorReady={(ready) => { editor = ready; }} />);
  });
  await vi.waitFor(() => expect(editor).toBeDefined());
  const original = editor;

  await act(async () => {
    editor.update(() => {
      $getRoot().append($createParagraphNode().append($createTextNode('typed later')));
    }, { discrete: true });
  });
  await save();
  await act(async () => publish());
  expect(editor).not.toBe(original);
  await save();

  expect(saved[0]).toContain('typed later');
  expect(saved[1]).toBe(saved[0]);
});
