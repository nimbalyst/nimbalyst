/**
 * What a reader of the run sheet blocks cannot see from the fence alone: a
 * checkbox writes back into exactly one line, the host's live state lands on
 * the right step and follows the host being set or cleared, and a finding
 * against a step changes that step's row.
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

interface TestNode {
  kind: 'steps' | 'findings' | 'ship';
  source: string;
  getSource(): string;
  setSource(next: string): void;
}

const editorState = vi.hoisted(() => ({
  nodes: new Map<string, TestNode>(),
  root: null as HTMLElement | null,
  mutationListeners: new Set<(mutations: Map<string, string>) => void>(),
  editable: true,
}));

vi.mock('lexical', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lexical')>()),
  $getNodeByKey: (key: string) => editorState.nodes.get(key) ?? null,
}));

vi.mock('@lexical/react/LexicalComposerContext', () => {
  const editor = {
    update: (fn: () => void) => fn(),
    getEditorState: () => ({ read: <T,>(fn: () => T) => fn() }),
    getRootElement: () => editorState.root,
    registerRootListener: (listener: (element: HTMLElement | null) => void) => {
      listener(editorState.root);
      return () => {};
    },
    registerMutationListener: (_klass: unknown, listener: (mutations: Map<string, string>) => void) => {
      const initial = new Map<string, string>();
      for (const [key, node] of editorState.nodes) if (node.kind === 'findings') initial.set(key, 'created');
      listener(initial);
      editorState.mutationListeners.add(listener);
      return () => editorState.mutationListeners.delete(listener);
    },
  };
  return { useLexicalComposerContext: () => [editor] };
});

vi.mock('@lexical/react/useLexicalEditable', () => ({ useLexicalEditable: () => editorState.editable }));

vi.mock('../RunSheetNodeCore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../RunSheetNodeCore')>()),
  $isRunSheetBlockNode: (node: unknown) => [...editorState.nodes.values()].includes(node as TestNode),
  $isFindingsNode: (node: unknown) => (node as TestNode | null)?.kind === 'findings',
}));

import { RunSheetBlock } from '../RunSheetBlock';
import { setRunSheetHost, type RunSheetHost, type RunSheetSessionLive } from '../runSheetHost';

const STEPS = `stages: [built, reviewed, gated, committed]
acceptedAt: gated
items:
  - id: 2
    title: Server column
    owner: s-server
    stage: gated
  - id: 3
    title: Contract and desktop sync
    owner: this
    stage: built
    steps:
      - { title: Mark-only batch send and ack, done: true }
      - { title: Explicit mark requests survive }`;

function addNode(key: string, kind: TestNode['kind'], source: string): TestNode {
  const node: TestNode = {
    kind,
    source,
    getSource() {
      return this.source;
    },
    setSource(next: string) {
      this.source = next;
    },
  };
  editorState.nodes.set(key, node);
  return node;
}

function renderBlock(kind: TestNode['kind'], source: string, key = 'k1') {
  addNode(key, kind, source);
  return render(<RunSheetBlock kind={kind} source={source} nodeKey={key} />);
}

function mutateFindings(key: string, source: string) {
  const node = editorState.nodes.get(key) ?? addNode(key, 'findings', source);
  node.source = source;
  act(() => editorState.mutationListeners.forEach((listener) => listener(new Map([[key, 'updated']]))));
}

function onPage(path: string) {
  const page = document.createElement('div');
  page.setAttribute('data-file-path', path);
  editorState.root = document.createElement('div');
  page.appendChild(editorState.root);
}

function makeHost(sessions: Record<string, RunSheetSessionLive>) {
  const sessionUnsubscribes = vi.fn();
  const host: RunSheetHost = {
    // Stable per owner, as useSyncExternalStore requires.
    getSession: (owner) => (sessions[owner] ??= { sessionId: owner, exists: true, state: 'unknown' }),
    subscribeSession: vi.fn(() => sessionUnsubscribes),
    openSession: vi.fn(),
  };
  return { host, sessionUnsubscribes };
}

const PATH = '/ws/nimbalyst-local/orchestration/c1.md';

afterEach(() => {
  act(() => setRunSheetHost(null));
  editorState.editable = true;
  editorState.root = null;
  editorState.nodes.clear();
  editorState.mutationListeners.clear();
});

describe('run sheet blocks', () => {
  it('writes a checked child step back into its one line of the fence', () => {
    renderBlock('steps', STEPS);
    const checks = screen.getAllByTestId('run-sheet-child-check') as HTMLInputElement[];
    expect(checks.map((check) => check.checked)).toEqual([true, false]);

    fireEvent.click(checks[1]);

    const before = STEPS.split('\n');
    const after = (editorState.nodes.get('k1') as TestNode).source.split('\n');
    expect(after.filter((line, index) => line !== before[index])).toEqual([
      '      - { title: Explicit mark requests survive, done: true }',
    ]);
  });

  it('shows estimates on active steps, keeping completion, blockers and requests for input visible', () => {
    onPage(PATH);
    const source = `stages: [started, done]
items:
  - {id: a, title: Export, progress: 70}
  - {id: b, title: Check, stage: started}
  - {id: c, title: Publish, progress: 100}
  - {id: d, title: Confirm, stage: blocked, progress: 60}
  - {id: e, title: Review, owner: reviewer, stage: started, progress: 40}`;
    renderBlock('steps', source);
    const [active, unknown, complete, blocked, review] = screen.getAllByTestId('run-sheet-step');
    expect(active.textContent).toContain('70%');
    expect(unknown.textContent).toContain('In progress');
    expect(complete.getAttribute('data-state')).toBe('accepted');
    expect(complete.textContent).not.toContain('%');
    expect(blocked.textContent).toContain('Blocked');
    expect(blocked.textContent).not.toContain('%');
    expect(review.textContent).toContain('40%');
    const { host } = makeHost({ reviewer: { sessionId: 'reviewer', exists: true, state: 'waiting' } });
    act(() => setRunSheetHost(host));
    expect(review.textContent).toContain('Needs input');
    expect(review.textContent).not.toContain('%');
    act(() => setRunSheetHost(null));
    expect(review.textContent).toContain('40%');
    expect(editorState.nodes.get('k1')?.source).toBe(source);
  });

  it('disables a child checkbox whose layout cannot be written back', () => {
    renderBlock('steps', 'stages: [a]\nkids: &kids\n  - { title: Shared }\nitems:\n  - id: 1\n    title: T\n    steps: *kids');
    const check = screen.getByTestId('run-sheet-child-check') as HTMLInputElement;
    expect(check.disabled).toBe(true);
    expect(check.title).toMatch(/Edit the block/);
  });

  it('shows the raw body when the fence cannot be read', () => {
    renderBlock('steps', 'items: [');
    expect(screen.getByTestId('run-sheet-broken').textContent).toContain('items: [');
  });

  it('inspects a step without writing to the sheet or exposing the other steps', () => {
    const source = STEPS.replace('stage: gated', 'stage: gated\n    evidence: 15 tests passed');
    renderBlock('steps', source);
    const [server, client] = screen.getAllByTestId('run-sheet-step');
    const details = server.querySelector('details')!;
    expect(details?.open).toBe(false);
    fireEvent.click(server.querySelector('summary')!);
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('15 tests passed');
    expect(client.querySelector('details')?.open).toBe(false);
    fireEvent.click(server.querySelector('summary')!);
    expect(details.open).toBe(false);
    expect(editorState.nodes.get('k1')?.source).toBe(source);
  });

  it('opens the owner session on click', () => {
    onPage(PATH);
    const { host } = makeHost(
      { 's-server': { sessionId: 's-server', exists: true, title: 'Server', model: 'Opus', effort: 'medium', state: 'running' } },
    );
    setRunSheetHost(host);
    renderBlock('steps', STEPS);

    const [server] = screen.getAllByTestId('run-sheet-step');
    fireEvent.click(server.querySelector('summary')!);
    fireEvent.click(server.querySelector('[data-testid="run-sheet-owner"]') as HTMLElement);
    expect(host.openSession).toHaveBeenCalledWith('s-server', PATH);
  });

  it('follows the host being set and cleared without a remount, in two editors at once', () => {
    onPage(PATH);
    addNode('k2', 'steps', STEPS);
    render(
      <>
        <RunSheetBlock kind="steps" source={STEPS} nodeKey="k1" />
        <RunSheetBlock kind="steps" source={STEPS} nodeKey="k2" />
      </>,
    );
    addNode('k1', 'steps', STEPS);
    const chipTags = () => screen.getAllByTestId('run-sheet-owner').map((chip) => chip.tagName);
    expect(chipTags()).toEqual(['SPAN', 'SPAN', 'SPAN', 'SPAN']);

    const { host, sessionUnsubscribes } = makeHost(
      { 's-server': { sessionId: 's-server', exists: true, title: 'Server', state: 'running' } },
    );
    act(() => setRunSheetHost(host));
    expect(chipTags()).toEqual(['BUTTON', 'BUTTON', 'BUTTON', 'BUTTON']);
    expect(screen.getAllByText('Server')).toHaveLength(2);

    act(() => setRunSheetHost(null));
    expect(chipTags()).toEqual(['SPAN', 'SPAN', 'SPAN', 'SPAN']);
    expect(screen.queryByText('Server')).toBeNull();
    // Every session subscription (two rows per block, two step rows each, plus StepRow's own read) was released.
    expect(sessionUnsubscribes.mock.calls.length).toBe((host.subscribeSession as ReturnType<typeof vi.fn>).mock.calls.length);
  });

  it('marks a step with an unresolved finding as in a fix round, even past the accepted stage, with no host', () => {
    addNode('f1', 'findings', 'items:\n  - { id: R8, round: 3, step: 2, state: open, text: Pruned }');
    renderBlock('steps', STEPS.replace('stage: built', 'stage: built\n    progress: 60'));
    const [server, contract] = screen.getAllByTestId('run-sheet-step');
    expect(server.getAttribute('data-state')).toBe('fix');
    expect(server.textContent).toContain('Fix round 3, 1 open finding');
    expect(contract.getAttribute('data-state')).toBe('active');

    mutateFindings('f1', 'items:\n  - { id: R8, round: 3, step: 2, state: verified, text: Pruned }');
    expect(screen.getAllByTestId('run-sheet-step')[0].getAttribute('data-state')).toBe('accepted');

    expect(contract.textContent).toContain('60%');
    mutateFindings('f2', 'items:\n  - { id: R9, step: 3, state: fixed, text: Again }');
    expect(screen.getAllByTestId('run-sheet-step')[1].getAttribute('data-state')).toBe('fix');
    expect(contract.textContent).not.toContain('60%');
  });

  it('does not let an open Edit draft overwrite a body that changed meanwhile', () => {
    const { rerender } = renderBlock('ship', 'repos: []');
    fireEvent.click(screen.getByTestId('run-sheet-ship-edit'));
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'repos:\n  - repo: mine' } });

    const node = editorState.nodes.get('k1') as TestNode;
    node.source = 'repos:\n  - repo: theirs';
    rerender(<RunSheetBlock kind="ship" source={node.source} nodeKey="k1" />);
    fireEvent.blur(screen.getByRole('textbox'));

    expect(node.source).toBe('repos:\n  - repo: theirs');
    expect(screen.getByTestId('run-sheet-edit-conflict')).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('repos:\n  - repo: mine');

    fireEvent.click(screen.getByTestId('run-sheet-edit-replace'));
    expect(node.source).toBe('repos:\n  - repo: mine');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('does not overwrite a node that changed before the block re-rendered', () => {
    renderBlock('ship', 'repos: []');
    fireEvent.click(screen.getByTestId('run-sheet-ship-edit'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'repos:\n  - repo: mine' } });
    const node = editorState.nodes.get('k1') as TestNode;
    node.source = 'repos:\n  - repo: theirs';
    fireEvent.blur(screen.getByRole('textbox'));
    expect(node.source).toBe('repos:\n  - repo: theirs');
    expect(screen.getByTestId('run-sheet-edit-conflict')).toHaveProperty('textContent', expect.stringContaining('Your draft is kept'));
  });

  describe('actions', () => {
    const FINDINGS = 'items:\n  - { id: R8, step: 3, state: open, text: Pruned }\n  - { id: R5, state: closed, by: user, reason: Not real, text: Old }';

    it('offers no action in a read-only editor, with or without a host', () => {
      onPage(PATH);
      editorState.editable = false;
      renderBlock('findings', FINDINGS);
      renderBlock('steps', STEPS, 'k2');
      const noActions = () => {
        expect(screen.queryByTestId('run-sheet-finding-actions')).toBeNull();
        expect((screen.getAllByTestId('run-sheet-child-check') as HTMLInputElement[]).every((check) => check.disabled)).toBe(true);
      };
      noActions();
      act(() => setRunSheetHost(makeHost({}).host));
      noActions();
    });

    it('does not tick a child that was renamed in the node before the block re-rendered', () => {
      onPage(PATH);
      renderBlock('steps', STEPS);
      const node = editorState.nodes.get('k1') as TestNode;
      const renamed = STEPS.replace('{ title: Explicit mark requests survive }', '{ title: Something else }');
      node.source = renamed;
      fireEvent.click((screen.getAllByTestId('run-sheet-child-check') as HTMLInputElement[])[1]);
      expect(node.source).toBe(renamed);
      expect(screen.getByTestId('run-sheet-action-error')).toHaveProperty('textContent', 'This child changed before your change was saved.');
    });

    it('does not write a finding whose text changed in the node before the block re-rendered', () => {
      onPage(PATH);
      renderBlock('findings', FINDINGS);
      const node = editorState.nodes.get('k1') as TestNode;
      node.source = FINDINGS.replace('text: Pruned }', 'text: Something else }');
      fireEvent.click(screen.getByTestId('run-sheet-finding-close'));
      fireEvent.click(screen.getByTestId('run-sheet-finding-confirm'));
      expect(node.source).toBe(FINDINGS.replace('text: Pruned }', 'text: Something else }'));
      expect(screen.getByTestId('run-sheet-action-error')).toHaveProperty('textContent', 'This finding changed before your change was saved.');
    });

    it('writes a finding state into its own node in an editable document', () => {
      onPage(PATH);
      setRunSheetHost(makeHost({}).host);
      renderBlock('findings', FINDINGS);
      fireEvent.click(screen.getByTestId('run-sheet-finding-close'));
      fireEvent.change(screen.getByTestId('run-sheet-finding-reason'), { target: { value: 'Covered by R5' } });
      fireEvent.click(screen.getByTestId('run-sheet-finding-confirm'));
      expect((editorState.nodes.get('k1') as TestNode).source).toBe(
        'items:\n  - { id: R8, step: 3, state: closed, text: Pruned, by: user, reason: Covered by R5 }\n  - { id: R5, state: closed, by: user, reason: Not real, text: Old }',
      );
    });
  });
});
