// @vitest-environment node
/**
 * Frontmatter must survive a rich-editor save byte for byte unless a field was
 * changed through the app (#1971, #1829). Load parses with js-yaml 3 (YAML 1.1)
 * and save used to re-dump the parsed object with js-yaml 4, which rewrote
 * `16:30` as `990`, dates as ISO timestamps, and so on.
 */

import { describe, it, expect } from 'vitest';
import { $getRoot, $isElementNode, $isTextNode, createEditor, type LexicalNode } from 'lexical';
import { ListNode, ListItemNode } from '@lexical/list';
import { HeadingNode, QuoteNode } from '@lexical/rich-text';
import { CodeNode } from '@lexical/code';
import { LinkNode } from '@lexical/link';
import { $convertFromEnhancedMarkdownString } from '../EnhancedMarkdownImport';
import { $convertToEnhancedMarkdownString } from '../EnhancedMarkdownExport';
import { CORE_TRANSFORMERS } from '../core-transformers';
import {
  $getFrontmatter,
  $setFrontmatter,
  buildFrontmatterReplacement,
  splitFrontmatterBlock,
  $restoreLoadedLineEndings,
} from '../FrontmatterUtils';
import { updateFieldInFrontmatter } from '../../../plugins/FrontmatterPlugin/fieldUtils';
import { applyFrontmatterUpdateIfNeeded } from '../../plugins/DiffPlugin/core/diffFrontmatter';

// Exact sample from #1971.
const ISSUE_1971_SAMPLE = `---
date: 2026-10-07
start: 16:30
organizer:
tags: [meeting, test]
id: "0123"
---

Escaped \\*not italic\\*

| A | B |
|:--|--:|
| [[Page\\|alias]] | 1 |

10. Ten
`;

const ISSUE_1971_BLOCK = `---
date: 2026-10-07
start: 16:30
organizer:
tags: [meeting, test]
id: "0123"
---
`;

function makeEditor() {
  return createEditor({
    nodes: [HeadingNode, QuoteNode, ListNode, ListItemNode, CodeNode, LinkNode],
    onError: (e) => { throw e; },
  });
}

function $firstTextNode(node: LexicalNode): LexicalNode | null {
  if ($isTextNode(node)) return node;
  if ($isElementNode(node)) {
    for (const child of node.getChildren()) {
      const found = $firstTextNode(child);
      if (found) return found;
    }
  }
  return null;
}

/** Load, optionally mutate, export: the rich-editor autosave path. */
function roundTrip(markdown: string, mutate?: () => void): string {
  const editor = makeEditor();
  let out = '';
  editor.update(() => {
    $convertFromEnhancedMarkdownString(markdown, CORE_TRANSFORMERS);
  }, { discrete: true });
  editor.update(() => {
    if (mutate) mutate();
  }, { discrete: true });
  editor.getEditorState().read(() => {
    out = $convertToEnhancedMarkdownString(CORE_TRANSFORMERS);
  });
  return out;
}

function $typeOneCharacter() {
  const text = $firstTextNode($getRoot());
  if (!text || !$isTextNode(text)) throw new Error('no text node');
  text.setTextContent(text.getTextContent() + 'x');
}

describe('frontmatter preservation on save (#1971)', () => {
  it('keeps the #1971 frontmatter bytes after a one-character body edit', () => {
    const out = roundTrip(ISSUE_1971_SAMPLE, $typeOneCharacter);
    expect(out.startsWith(ISSUE_1971_BLOCK)).toBe(true);
    // The blank line between the block and the body is part of what the user wrote.
    expect(out.startsWith(`${ISSUE_1971_BLOCK}\n`)).toBe(true);
  });

  it('rewrites only the edited key and leaves every other line byte-identical', () => {
    // The edited value keeps the quoting style it had on disk.
    const out = roundTrip(ISSUE_1971_SAMPLE, () => {
      $setFrontmatter({ ...$getFrontmatter(), id: 'abc' });
    });
    expect(splitFrontmatterBlock(out)?.block).toBe(`---
date: 2026-10-07
start: 16:30
organizer:
tags: [meeting, test]
id: "abc"
---
`);
  });

  it('appends an added key and keeps existing lines', () => {
    const out = roundTrip(ISSUE_1971_SAMPLE, () => {
      $setFrontmatter({ ...$getFrontmatter(), status: 'done' });
    });
    expect(splitFrontmatterBlock(out)?.block).toBe(`---
date: 2026-10-07
start: 16:30
organizer:
tags: [meeting, test]
id: "0123"
status: done
---
`);
  });

  it('removes only the removed key, including its continuation lines', () => {
    const md = `---
title: Plan
# a comment about owners
owners:
  - alice
  - bob
due: 2026-10-07
---
Body
`;
    const out = roundTrip(md, () => {
      const { owners: _owners, ...rest } = $getFrontmatter() ?? {};
      $setFrontmatter(rest);
    });
    expect(splitFrontmatterBlock(out)?.block).toBe(`---
title: Plan
# a comment about owners
due: 2026-10-07
---
`);
  });

  it('keeps an empty-value key untouched when another key changes', () => {
    const md = `---
organizer:
start: 16:30
title: Old
---
Body
`;
    const out = roundTrip(md, () => {
      $setFrontmatter({ ...$getFrontmatter(), title: 'New' });
    });
    expect(splitFrontmatterBlock(out)?.block).toBe(`---
organizer:
start: 16:30
title: New
---
`);
  });

  it('adds no frontmatter to a file without one', () => {
    const md = 'Just a body\n';
    const out = roundTrip(md, $typeOneCharacter);
    expect(out.startsWith('---')).toBe(false);
  });

  it('writes malformed YAML back untouched instead of dropping it', () => {
    const md = `---
title: [unclosed
: : bad
start: 16:30
---
Body text
`;
    const out = roundTrip(md, $typeOneCharacter);
    expect(out.startsWith(`---
title: [unclosed
: : bad
start: 16:30
---
`)).toBe(true);
    expect(out).toContain('Body textx');
  });

  it('writes back a block with no parsed fields untouched', () => {
    const md = `---
# only a comment
---
Body
`;
    const out = roundTrip(md, $typeOneCharacter);
    expect(out.startsWith('---\n# only a comment\n---\n')).toBe(true);
  });
});

describe('buildFrontmatterReplacement (agent frontmatter tools)', () => {
  it('preserves CRLF line endings and untouched lines', () => {
    const md = '---\r\nstart: 16:30\r\nid: "0123"\r\ntitle: Old\r\n---\r\nBody\r\n';
    const { oldText, newText } = buildFrontmatterReplacement(md, {
      start: 990, id: '0123', title: 'New',
    });
    expect(oldText).toBe('---\r\nstart: 16:30\r\nid: "0123"\r\ntitle: Old\r\n---\r\n');
    expect(newText).toBe('---\r\nstart: 16:30\r\nid: "0123"\r\ntitle: New\r\n---\r\n');
  });

  it('keeps a block that ends at end of file without a trailing newline', () => {
    const md = '---\na: 1\nb: 2\n---';
    const { oldText, newText } = buildFrontmatterReplacement(md, { a: 1, b: 3 });
    expect(oldText).toBe(md);
    expect(newText).toBe('---\na: 1\nb: 3\n---');
  });

  it('creates a block when the file has none', () => {
    const md = 'Body\n';
    const { oldText, newText } = buildFrontmatterReplacement(md, { status: 'done' });
    expect(oldText).toBe(md);
    expect(newText).toBe('---\nstatus: done\n---\n\nBody\n');
  });
});

describe('updateFieldInFrontmatter (properties panel)', () => {
  it('changes only the edited key in the #1971 sample', () => {
    const next = updateFieldInFrontmatter(ISSUE_1971_SAMPLE, 'organizer', 'Sam');
    expect(splitFrontmatterBlock(next)?.block).toBe(`---
date: 2026-10-07
start: 16:30
organizer: Sam
tags: [meeting, test]
id: "0123"
---
`);
    expect(splitFrontmatterBlock(next)?.body).toBe(splitFrontmatterBlock(ISSUE_1971_SAMPLE)?.body);
    expect(splitFrontmatterBlock(next)?.separator).toBe('\n');
  });

  it('rewrites only the parent key for a dot-notation edit', () => {
    const md = '---\nstart: 16:30\nauthor:\n  name: A\n  role: dev\n---\nBody\n';
    const next = updateFieldInFrontmatter(md, 'author.name', 'B');
    expect(next).toBe('---\nstart: 16:30\nauthor:\n  name: B\n  role: dev\n---\nBody\n');
  });
});

describe('frontmatter bytes through real import and export (#1971 review)', () => {
  it('writes CRLF frontmatter back byte for byte after a body edit', () => {
    const out = roundTrip('---\r\nstart: 16:30\r\n---\r\nBody', $typeOneCharacter);
    expect(out.startsWith('---\r\nstart: 16:30\r\n---\r\n')).toBe(true);
    expect(out).toContain('Bodyx');
  });

  it('keeps CRLF on untouched lines when a field is edited', () => {
    const out = roundTrip('---\r\nstart: 16:30\r\ntitle: Old\r\n---\r\n\r\nBody', () => {
      $setFrontmatter({ ...$getFrontmatter(), title: 'New' });
    });
    expect(out.startsWith('---\r\nstart: 16:30\r\ntitle: New\r\n---\r\n\r\n')).toBe(true);
  });

  it('keeps a leading BOM and the block after a body edit', () => {
    const out = roundTrip('﻿---\nstart: 16:30\n---\nBody', $typeOneCharacter);
    expect(out.startsWith('﻿---\nstart: 16:30\n---\n')).toBe(true);
    expect(out).toContain('Bodyx');
  });

  it('keeps a block with no newline after the closing delimiter', () => {
    const md = '---\nstart: 16:30\n---';
    expect(roundTrip(md)).toBe(md);
  });

  it('keeps CRLF frontmatter that arrives through an applied diff', () => {
    const editor = makeEditor();
    editor.update(() => {
      $convertFromEnhancedMarkdownString('---\nstart: 16:30\n---\nBody', CORE_TRANSFORMERS);
    }, { discrete: true });
    applyFrontmatterUpdateIfNeeded(editor, '---\nstart: 16:30\n---\nBody', '---\r\nstart: 16:30\r\nend: 17:00\r\n---\r\nBody');
    let out = '';
    editor.getEditorState().read(() => {
      out = $convertToEnhancedMarkdownString(CORE_TRANSFORMERS);
    });
    expect(out.startsWith('---\r\nstart: 16:30\r\nend: 17:00\r\n---\r\n')).toBe(true);
  });
});

describe('file line endings on a rich-editor save (#1971 review)', () => {
  /** Import, optional edit, export, then the disk-save step. */
  function saveRoundTrip(markdown: string, mutate?: () => void): { saved: string; exported: string } {
    const editor = makeEditor();
    editor.update(() => {
      $convertFromEnhancedMarkdownString(markdown, CORE_TRANSFORMERS);
    }, { discrete: true });
    editor.update(() => { if (mutate) mutate(); }, { discrete: true });
    let saved = '';
    let exported = '';
    editor.getEditorState().read(() => {
      exported = $convertToEnhancedMarkdownString(CORE_TRANSFORMERS);
      saved = $restoreLoadedLineEndings(exported);
    });
    return { saved, exported };
  }

  it('writes a uniformly CRLF file back with CRLF everywhere after one typed character', () => {
    const md = '---\r\nstart: 16:30\r\n---\r\n\r\n# Title\r\n\r\nBody one\r\n\r\n- a\r\n- b\r\n';
    const { saved } = saveRoundTrip(md, $typeOneCharacter);
    expect(saved).not.toMatch(/(^|[^\r])\n/);
    expect(saved.startsWith('---\r\nstart: 16:30\r\n---\r\n\r\n')).toBe(true);
    expect(saved).toContain('Titlex');
  });

  it('leaves an LF file and a mixed-ending file exactly as the export writes them today', () => {
    for (const md of ['---\nstart: 16:30\n---\n\nBody\n\nMore\n', '---\r\nstart: 16:30\r\n---\n\nBody\r\n\nMore\n']) {
      const { saved, exported } = saveRoundTrip(md, $typeOneCharacter);
      expect(saved).toBe(exported);
    }
  });

  it('keeps the export itself, used for diffs and copy, free of CRLF in the body', () => {
    const { exported } = saveRoundTrip('Body one\r\n\r\nBody two\r\n', $typeOneCharacter);
    expect(exported).not.toContain('\r');
  });
});
