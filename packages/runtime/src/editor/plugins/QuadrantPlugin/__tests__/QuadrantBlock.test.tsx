/**
 * Text left open in the 2x2 block's Edit must not overwrite a body that
 * changed underneath it (an agent edit, the same file open in another tab).
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const testNode = vi.hoisted(() => ({
  source: '',
  getSource() {
    return this.source;
  },
  setSource(next: string) {
    this.source = next;
  },
}));

vi.mock('lexical', async (importOriginal) => ({
  ...(await importOriginal<typeof import('lexical')>()),
  $getNodeByKey: () => testNode,
}));

vi.mock('@lexical/react/LexicalComposerContext', () => ({
  useLexicalComposerContext: () => [{ update: (fn: () => void) => fn(), getRootElement: () => null }],
}));

vi.mock('@lexical/react/useLexicalEditable', () => ({ useLexicalEditable: () => true }));

vi.mock('../QuadrantNodeCore', () => ({ $isQuadrantNode: (node: unknown) => node === testNode }));

// The grip and the chart are not under test; jsdom has no canvas.
vi.mock('../../../ui/BlockResizer', () => ({ default: () => null }));
vi.mock('../../../../ui/quadrant/QuadrantChart', () => ({ DEFAULT_QUADRANT_HEIGHT: 240, QuadrantChart: () => null }));

import { QuadrantBlock } from '../QuadrantBlock';

const MINE = 'x: Low -> High\n- Mine: 0.2, 0.8';
const THEIRS = 'x: Low -> High\n- Theirs: 0.7, 0.3';

afterEach(() => {
  testNode.source = '';
});

describe('QuadrantBlock Edit', () => {
  it('keeps the draft and asks instead of overwriting a body that changed while it was open', () => {
    testNode.source = 'x: Low -> High';
    const { rerender } = render(<QuadrantBlock source={testNode.source} nodeKey="q1" />);
    fireEvent.click(screen.getByTestId('quadrant-block-edit'));
    fireEvent.change(screen.getByTestId('quadrant-block-source'), { target: { value: MINE } });

    testNode.source = THEIRS;
    rerender(<QuadrantBlock source={THEIRS} nodeKey="q1" />);
    fireEvent.blur(screen.getByTestId('quadrant-block-source'));

    expect(testNode.source).toBe(THEIRS);
    expect((screen.getByTestId('quadrant-block-source') as HTMLTextAreaElement).value).toBe(MINE);

    fireEvent.click(screen.getByTestId('quadrant-block-edit-discard'));
    expect(testNode.source).toBe(THEIRS);
    expect(screen.queryByTestId('quadrant-block-source')).toBeNull();
  });

  it('does not overwrite a node that changed before the block re-rendered', () => {
    testNode.source = 'x: Low -> High';
    render(<QuadrantBlock source={testNode.source} nodeKey="q1" />);
    fireEvent.click(screen.getByTestId('quadrant-block-edit'));
    fireEvent.change(screen.getByTestId('quadrant-block-source'), { target: { value: MINE } });
    testNode.source = THEIRS;
    fireEvent.blur(screen.getByTestId('quadrant-block-source'));
    expect(testNode.source).toBe(THEIRS);
    expect(screen.getByTestId('quadrant-block-edit-conflict')).toHaveProperty('textContent', expect.stringContaining('Your draft is kept'));
  });

  it('replaces the newer body only when the person chooses to', () => {
    testNode.source = 'x: Low -> High';
    const { rerender } = render(<QuadrantBlock source={testNode.source} nodeKey="q1" />);
    fireEvent.click(screen.getByTestId('quadrant-block-edit'));
    fireEvent.change(screen.getByTestId('quadrant-block-source'), { target: { value: MINE } });
    testNode.source = THEIRS;
    rerender(<QuadrantBlock source={THEIRS} nodeKey="q1" />);

    fireEvent.click(screen.getByTestId('quadrant-block-edit-replace'));
    expect(testNode.source).toBe(MINE);
  });
});
