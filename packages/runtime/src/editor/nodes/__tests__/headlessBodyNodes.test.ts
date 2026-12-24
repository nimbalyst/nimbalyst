// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { createHeadlessEditor } from '@lexical/headless';
import { $getRoot } from 'lexical';

import HeadlessBodyNodes from '../headlessBodyNodes';
// Side-effect: populate the transformer set (core + built-in extensions) so
// getEditorTransformers() returns the same list MainBodyDocService uses.
import '../../extensions/registerBuiltinExtensions';
import { getEditorTransformers } from '../../markdown';
import { $convertFromEnhancedMarkdownString } from '../../markdown/EnhancedMarkdownImport';

// A representative GitHub issue body: bullet + ordered lists, a link, inline
// and fenced code, a heading, and a horizontal rule -- the exact shapes that
// previously threw "Node list is not registered" and left the body empty.
const GITHUB_MARKDOWN = `### Describe the bug

The thing breaks. Steps:

- first
- second
  - nested

1. one
2. two

See [the docs](https://example.com/docs) and \`inlineCode\`.

\`\`\`ts
const x = 1;
\`\`\`

\`\`\`decision
id: dcn-7f3a2c
ask: Do we ship the fix in this release?
type: confirm
\`\`\`

\`\`\`steps
stages: [built, committed]
items:
  - { id: 1, title: Ship it, stage: built }
\`\`\`

---

Done.`;

describe('HeadlessBodyNodes', () => {
  it('converts list/link/code/hr markdown without an unregistered-node error', () => {
    const errors: Error[] = [];
    const editor = createHeadlessEditor({
      namespace: 'headless-body-test',
      nodes: [...HeadlessBodyNodes],
      onError: (err: Error) => errors.push(err),
    });

    editor.update(
      () => {
        $convertFromEnhancedMarkdownString(GITHUB_MARKDOWN, getEditorTransformers(), undefined, true, false);
      },
      { discrete: true }
    );

    // No "Node <type> is not registered" errors leaked during conversion.
    const notRegistered = errors.filter((e) => /not registered/i.test(e.message));
    expect(notRegistered).toEqual([]);

    // And the body actually parsed into multiple block nodes (not empty).
    let childCount = 0;
    let hasList = false;
    let hasDecision = false;
    let hasSteps = false;
    editor.getEditorState().read(() => {
      const children = $getRoot().getChildren();
      childCount = children.length;
      hasList = children.some((c) => c.getType() === 'list');
      hasDecision = children.some((c) => c.getType() === 'decision');
      hasSteps = children.some((c) => c.getType() === 'steps');
    });
    expect(childCount).toBeGreaterThan(3);
    expect(hasList).toBe(true);
    // A decision can live in a tracker item body, which the main process seeds
    // through this headless path -- so an unregistered DecisionNode here would
    // blank the body rather than degrade it.
    expect(hasDecision).toBe(true);
    // Run sheet blocks reach a body the same way, through the editor's own transformer set.
    expect(hasSteps).toBe(true);
  });

  it('registers page marks and citations, which an agent or teammate can write into any body', () => {
    const errors: Error[] = [];
    const editor = createHeadlessEditor({
      namespace: 'headless-body-test',
      nodes: [...HeadlessBodyNodes],
      onError: (err: Error) => errors.push(err),
    });
    const markdown = '[Ship it.[GH](nimbalyst://cite/s/prompt/p "by=Greg")]{decided by="Greg"} and [Docs](https://x.dev "cite")';
    editor.update(() => {
      $convertFromEnhancedMarkdownString(markdown, getEditorTransformers(), undefined, true, false);
    }, { discrete: true });
    expect(errors.filter((e) => /not registered/i.test(e.message))).toEqual([]);
    const json = JSON.stringify(editor.getEditorState().toJSON());
    expect(json).toContain('"type":"page-mark"');
    expect(json.match(/"type":"citation"/g)).toHaveLength(2);
  });
});
