// @vitest-environment node
/**
 * The run sheet model: what the coordinator writes, read back as data the
 * panel can display.
 */

import { describe, expect, it } from 'vitest';

import {
  parseFindingsFence,
  parseRunSheet,
  parseShipFence,
  parseStepsFence,
  rollupRunSheet,
  scanMarkdownFences,
  runSheetEditTargets,
  setFindingState,
  setStepChildDone,
} from '../runSheet';
import type { RunSheetDoc } from '../runSheetTypes';

const STEPS = `stages: [built, reviewed, gated, committed]
acceptedAt: gated
items:
  - id: 2
    title: Server column and mark-only batch
    owner: 26a852c5
    stage: gated
    evidence: 35 unit and 3 integration, red then green
    files: [packages/collabv3/src/IndexRoom.ts, packages/collabv3/src/sessionIndexUpsert.ts]
  - id: 3.10
    title: Contract and desktop sync
    owner: 4ff08375
    stage: built
    steps:
      - { title: Mark-only batch send and ack, done: true }
      - { title: "R8: explicit mark requests survive a trailing mirror" }
      - title: Block form child
        done: false
      - Bare child`;

const FIXTURE = `---
runSheet:
  plan: nimbalyst-local/plans/orchestration-overview-panel.md
  allowed: [Commit own files by path]
  ask: [Push, Restart, Release]
---
# Effort 5: orchestration overview

Build the run sheet blocks, the Overview right panel
that shows a run sheet.

Starting revision: eef9c3855.

## Plan

\`\`\`steps
stages: [built, reviewed, gated, committed]
acceptedAt: gated
items:
  - id: 1
    title: Contracts
    owner: this
    stage: planned
  - id: 2
    title: Runtime blocks
    stage: built
\`\`\`

## Review

\`\`\`findings
items: []
\`\`\`

## Ship state

\`\`\`ship
- repo: stravu-editor
  gate: { result: not run }
  commit: none
  deploy: n/a
\`\`\`

## Questions

\`\`\`decision
id: dcn-1
ask: Deploy both?
options: [Deploy both, Hold the deploy]
\`\`\`

\`\`\`decision
id: dcn-2
ask: Keep the old dashboard?
resolved: keep
resolvedBy: Greg
\`\`\`

\`\`\`steps
items: not a list
\`\`\`
`;

describe('fence parsers', () => {
  it('reads a steps block, keeping ids, children and evidence as written', () => {
    const parsed = parseStepsFence(STEPS);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.stages).toEqual(['built', 'reviewed', 'gated', 'committed']);
    expect(parsed.value.acceptedAt).toBe('gated');
    expect(parsed.value.items.map((step) => step.id)).toEqual(['2', '3.10']);
    expect(parsed.value.items[0].evidence).toBe('35 unit and 3 integration, red then green');
    expect(parsed.value.items[1].steps).toEqual([
      { title: 'Mark-only batch send and ack', done: true },
      { title: 'R8: explicit mark requests survive a trailing mirror', done: false },
      { title: 'Block form child', done: false },
      { title: 'Bare child', done: false },
    ]);
  });

  it('reads whole percentages and ignores bad estimates without losing the checklist', () => {
    const values = ['0', '70', '100', '-1', '101', '3.5', 'abc', '70%'];
    const parsed = parseStepsFence('stages: [started, done]\nitems:\n' +
      values.map((value, id) => `  - {id: ${id}, progress: ${value}}`).join('\n'));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.items.map(step => step.progress)).toEqual([0, 70, 100, undefined, undefined, undefined, undefined, undefined]);
  });

  it('keeps an unquoted gate time and an all-digit commit id as strings', () => {
    const parsed = parseShipFence(`repos:
  - repo: nimbalyst-collab
    gate: { result: green, at: 2026-12-13T19:58, summary: "175 files, 1,577 tests" }
    commit: 0034015
    deploy: waiting`);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.repos[0]).toEqual({
      repo: 'nimbalyst-collab',
      gate: { result: 'green', at: '2026-12-13T19:58', summary: '175 files, 1,577 tests' },
      commit: '0034015',
      deploy: 'waiting',
    });
  });

  it('reads a bare list of repositories as a ship block', () => {
    const parsed = parseShipFence('- repo: a\n  gate: { result: red }\n  commit: 1234567');
    expect(parsed).toEqual({ ok: true, value: { repos: [{ repo: 'a', gate: { result: 'red' }, commit: '1234567' }] } });
  });

  it('reads findings with rounds as numbers and step ids as strings', () => {
    const parsed = parseFindingsFence(`reviewer: 7e2a5963
items:
  - { id: R8, round: 3, step: 3, severity: blocker, state: open, text: Explicit mark request pruned }
  - { id: R5, round: 1, severity: contract, state: closed, by: user, text: Old-server fallback }`);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value.reviewer).toBe('7e2a5963');
    expect(parsed.value.items[0]).toEqual({ id: 'R8', round: 3, step: '3', severity: 'blocker', state: 'open', text: 'Explicit mark request pruned' });
    expect(parsed.value.items[1].by).toBe('user');
  });

  it('returns an error instead of throwing for bodies it cannot read', () => {
    expect(parseStepsFence('items: [').ok).toBe(false);
    expect(parseStepsFence('items: []').ok).toBe(false);
    expect(parseStepsFence('stages: [a]\nacceptedAt: b').ok).toBe(false);
    expect(parseStepsFence('stages: [a]\nitems:\n  - title: no id').ok).toBe(false);
    expect(parseFindingsFence('items:\n  - { id: R1, state: done }').ok).toBe(false);
    expect(parseShipFence('just text').ok).toBe(false);
  });
});

describe('parseRunSheet', () => {
  it('reads the frontmatter, title, goal, every block and the questions of a real sheet', () => {
    const doc = parseRunSheet(FIXTURE);
    expect(doc.isRunSheet).toBe(true);
    expect(doc.frontmatter).toEqual({
      plan: 'nimbalyst-local/plans/orchestration-overview-panel.md',
      allowed: ['Commit own files by path'],
      ask: ['Push', 'Restart', 'Release'],
    });
    expect(doc.title).toBe('Effort 5: orchestration overview');
    expect(doc.goal).toBe('Build the run sheet blocks, the Overview right panel that shows a run sheet.');
    expect(doc.steps).toHaveLength(1);
    expect(doc.steps[0].items[0]).toMatchObject({ id: '1', owner: 'this', stage: 'planned' });
    expect(doc.findings).toEqual([{ items: [] }]);
    expect(doc.ship[0].repos[0]).toEqual({ repo: 'stravu-editor', gate: { result: 'not run' }, commit: 'none', deploy: 'n/a' });
    expect(doc.questions).toEqual([
      { id: 'dcn-1', ask: 'Deploy both?', sealed: false },
      { id: 'dcn-2', ask: 'Keep the old dashboard?', sealed: true },
    ]);
    expect(doc.errors).toHaveLength(1);
    expect(doc.errors[0].block).toBe('steps');
  });

  it('reads a sheet with no steps block and a file that is not a run sheet', () => {
    const doc = parseRunSheet('# Notes\n\nJust prose.\n\n```findings\nitems: []\n```\n');
    expect(doc.isRunSheet).toBe(false);
    expect(doc.steps).toEqual([]);
    const rollup = rollupRunSheet(doc);
    expect(rollup.totalSteps).toBe(0);
    expect(rollup.steps).toEqual([]);
  });
});

describe('rollupRunSheet', () => {
  it('counts completed outcomes without averaging estimates or bypassing blockers and custom gates', () => {
    const doc = parseRunSheet(`\`\`\`steps
stages: [started, done]
items:
  - {id: a, progress: 70}
  - {id: b, stage: started, progress: 100}
  - {id: c, stage: done, progress: 30}
  - {id: d, stage: blocked, progress: 100}
  - {id: e, progress: 100}
\`\`\`
\`\`\`findings
items:
  - {id: R1, step: e, state: open, text: Check output}
\`\`\`
\`\`\`steps
stages: [built, gated, committed]
acceptedAt: gated
items:
  - {id: f, stage: built, progress: 100}
\`\`\``);
    const rollup = rollupRunSheet(doc);
    expect(rollup.acceptedSteps).toBe(2);
    expect(rollup.steps.filter(step => step.accepted).map(step => step.id)).toEqual(['b', 'c']);
    expect(rollup.steps[0].progress).toBe(70);
  });

  it('counts accepted steps per block against that block’s own stages and acceptedAt', () => {
    const doc = parseRunSheet(`# E

\`\`\`steps
${STEPS}
\`\`\`

\`\`\`steps
stages: [drafted, edited, published]
items:
  - { id: a, title: Draft, stage: edited }
  - { id: b, title: Publish, stage: published }
\`\`\`

\`\`\`findings
items:
  - { id: R1, round: 1, step: 2, state: closed, text: x }
  - { id: R2, round: 1, state: verified, text: x }
  - { id: R3, round: 2, step: 3.10, state: open, text: x }
\`\`\`
`);
    const rollup = rollupRunSheet(doc);
    expect(rollup.steps.map((step) => [step.id, step.reached, step.stageCount, step.accepted, step.inFixRound])).toEqual([
      ['2', 3, 4, true, false],
      ['3.10', 1, 4, false, true],
      // No acceptedAt: the last stage is the accepted one.
      ['a', 2, 3, false, false],
      ['b', 3, 3, true, false],
    ]);
    expect(rollup).toMatchObject({ totalSteps: 4, acceptedSteps: 2, fixRoundSteps: 1, unresolvedFindings: 1, resolvedFindings: 2 });
    expect(rollup.findingsByRound).toEqual([{ round: 1, count: 2 }, { round: 2, count: 1 }]);
  });
});

it('counts a completed checklist item again only after its finding is resolved', () => {
  const sheet = parseRunSheet(`\`\`\`steps
stages: [started, done]
items:
  - {id: a, title: Merge, stage: done}
  - {id: b, title: Review, stage: started}
\`\`\`

\`\`\`findings
items:
  - {id: R1, step: a, state: fixed, text: Check output}
\`\`\``);
  expect(rollupRunSheet(sheet).acceptedSteps).toBe(0);
  sheet.findings[0].items[0].state = 'verified';
  expect(rollupRunSheet(sheet).acceptedSteps).toBe(1);
});

describe('run sheet edit targets', () => {
  it('refuses duplicate ids in both controls and writes', () => {
    const body = 'stages: [built]\nitems:\n  - {id: A, steps: [one]}\n  - {id: A, steps: [two]}';
    const targets = runSheetEditTargets(body);
    expect(targets.child('A', 0, true)).toBeNull();
    expect(targets.finding('A', { state: 'closed' })).toBeNull();
    expect(setStepChildDone(body, 'A', 0, true)).toBeNull();
  });

  it('does not offer controls where the field has no scalar to replace', () => {
    const body = 'items:\n  - id: A\n    state:\n    steps:\n      - title: x\n        done:\n  - id: B\n    by:';
    const targets = runSheetEditTargets(body);
    expect(targets.child('A', 0, true)).toBeNull();
    for (const id of ['A', 'B']) expect(targets.finding(id, { state: 'closed', by: 'user' })).toBeNull();
  });

  it.each(['\n', '\r\n'])('preserves the line ending before a final reason (%j)', newline => {
    const body = ['items:', '  - id: A', '    state: closed', '    reason: done'].join(newline);
    expect(setFindingState(body, 'A', { state: 'open', by: 'user' })).toBe(
      ['items:', '  - id: A', '    state: open', '    by: user'].join(newline),
    );
  });
});

describe('setStepChildDone', () => {
  const changedLines = (a: string, b: string) => {
    const left = a.split('\n');
    const right = b.split('\n');
    return right.map((line, index) => (line === left[index] ? null : index)).filter((index) => index !== null);
  };

  it('flips a flow child’s done in place, changing only that line', () => {
    const next = setStepChildDone(STEPS, '3.10', 0, false) as string;
    expect(changedLines(STEPS, next)).toEqual([14]);
    expect(next.split('\n')[14]).toBe('      - { title: Mark-only batch send and ack, done: false }');
  });

  it('adds done to a flow child that has none', () => {
    const next = setStepChildDone(STEPS, '3.10', 1, true) as string;
    expect(changedLines(STEPS, next)).toEqual([15]);
    expect(next.split('\n')[15]).toBe('      - { title: "R8: explicit mark requests survive a trailing mirror", done: true }');
  });

  it('edits a block child’s done line and rewrites a bare title as one line', () => {
    const block = setStepChildDone(STEPS, '3.10', 2, true) as string;
    expect(changedLines(STEPS, block)).toEqual([17]);
    expect(block.split('\n')[17]).toBe('        done: true');
    const bare = setStepChildDone(STEPS, '3.10', 3, true) as string;
    expect(changedLines(STEPS, bare)).toEqual([18]);
    const parsed = parseStepsFence(bare);
    expect(parsed.ok && parsed.value.items[1].steps?.[3]).toEqual({ title: 'Bare child', done: true });
  });

  const childDone = (body: string | null, stepId: string, index: number) => {
    if (body === null) return null;
    const parsed = parseStepsFence(body);
    return parsed.ok ? parsed.value.items.find((step) => step.id === stepId)?.steps?.[index]?.done : null;
  };

  it('writes into a flow-style steps list, on one line or several', () => {
    const one = 'stages: [a]\nitems:\n  - id: 1\n    title: T\n    steps: [{ title: First, done: true }, Second, { title: "Third, quoted" }]';
    const second = setStepChildDone(one, '1', 1, true) as string;
    expect(changedLines(one, second)).toEqual([4]);
    expect(childDone(second, '1', 1)).toBe(true);
    const third = setStepChildDone(one, '1', 2, true) as string;
    expect(third.split('\n')[4]).toBe('    steps: [{ title: First, done: true }, Second, { title: "Third, quoted", done: true }]');
    expect(childDone(setStepChildDone(one, '1', 0, false), '1', 0)).toBe(false);

    const multi = 'stages: [a]\nitems:\n  - id: 1\n    steps: [\n      { title: A },\n      { title: B, done: false }  # note\n    ]';
    const flipped = setStepChildDone(multi, '1', 1, true) as string;
    expect(changedLines(multi, flipped)).toEqual([5]);
    expect(flipped.split('\n')[5]).toBe('      { title: B, done: true }  # note');
  });

  it('writes into a flow-style parent mapping', () => {
    const body = 'stages: [a]\nitems:\n  - { id: 1, title: T, steps: [{ title: A }, { title: B, done: true }] }\n  - { id: 2, title: U }';
    const next = setStepChildDone(body, '1', 0, true) as string;
    expect(changedLines(body, next)).toEqual([2]);
    expect(childDone(next, '1', 0)).toBe(true);
    expect(childDone(setStepChildDone(body, '1', 1, false), '1', 1)).toBe(false);
  });

  it('changes only the child’s own done key, never a nested one', () => {
    const body = 'stages: [a]\nitems:\n  - id: 1\n    steps:\n      - { title: Child, future: { done: false } }';
    const next = setStepChildDone(body, '1', 0, true) as string;
    expect(next.split('\n')[4]).toBe('      - { title: Child, future: { done: false }, done: true }');
    expect(childDone(next, '1', 0)).toBe(true);
  });

  it('keeps a comment between done: and its value, or declines', () => {
    const flow = 'stages: [built]\nitems: [{id: 1, steps: [{title: Child, done: # operator rationale\n false}]}]';
    const next = setStepChildDone(flow, '1', 0, true);
    expect(next).toBe('stages: [built]\nitems: [{id: 1, steps: [{title: Child, done: # operator rationale\n true}]}]');

    const block = 'stages: [built]\nitems:\n  - id: 1\n    steps:\n      - title: Child\n        done: # why\n          false';
    // The value sits on the next line, so this is not a one-scalar edit: decline, and the checkbox is disabled.
    expect(setStepChildDone(block, '1', 0, true)).toBeNull();
  });

  it('uses YAML source positions for quoted keys and preserves a trailing comment and CRLF', () => {
    const body = 'stages: [a]\r\nitems:\r\n  - id: 1\r\n    steps:\r\n      - "title": A # keep this\r\n';
    expect(setStepChildDone(body, '1', 0, true)).toBe(body + '        done: true\r\n');
  });

  it('refuses to change an anchored child also used in another field', () => {
    const body = 'stages: [a]\nitems:\n  - id: 1\n    steps:\n      - &child { title: A, done: false }\nextra: *child';
    expect(setStepChildDone(body, '1', 0, true)).toBeNull();
  });

  it('returns null for a missing step or child, and the body unchanged when already set', () => {
    expect(setStepChildDone(STEPS, '9', 0, true)).toBeNull();
    expect(setStepChildDone(STEPS, '3.10', 7, true)).toBeNull();
    expect(setStepChildDone(STEPS, '2', 0, true)).toBeNull();
    expect(setStepChildDone(STEPS, '3.10', 0, true)).toBe(STEPS);
  });
});

describe('scanMarkdownFences', () => {
  it('returns each fence with 0-based body spans into the file lines, LF and CRLF alike', () => {
    const lf = '---\nrunSheet: {}\n---\n# T\n\n```decision\nid: a\nask: Q?\n```\n\n````steps\nstages: [x]\n```\nitems: []\n````\n';
    const fences = scanMarkdownFences(lf);
    expect(fences).toEqual([
      { language: 'decision', body: 'id: a\nask: Q?', openLine: 5, bodyStartLine: 6, bodyEndLine: 8, closeLine: 8 },
      { language: 'steps', body: 'stages: [x]\n```\nitems: []', openLine: 10, bodyStartLine: 11, bodyEndLine: 14, closeLine: 14 },
    ]);
    const lines = lf.split(/\r?\n/);
    expect(lines.slice(fences[0].bodyStartLine, fences[0].bodyEndLine).join('\n')).toBe(fences[0].body);
    expect(scanMarkdownFences(lf.replace(/\n/g, '\r\n'))).toEqual(fences);
  });

  it('reads tilde fences and runs an unclosed fence to the end of the file', () => {
    expect(scanMarkdownFences('~~~ship\nrepos: []\n```\n~~~\nafter\n~~~~decision\nask: Open?')).toEqual([
      { language: 'ship', body: 'repos: []\n```', openLine: 0, bodyStartLine: 1, bodyEndLine: 3, closeLine: 3 },
      { language: 'decision', body: 'ask: Open?', openLine: 5, bodyStartLine: 6, bodyEndLine: 7, closeLine: null },
    ]);
  });
});
