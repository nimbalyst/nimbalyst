/**
 * SessionReferenceChip icon + navigation contract.
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { SessionReferenceChip } from '../SessionReferenceChip';
import { sessionRefMapAtom, type SessionRefMeta } from '../sessionRefAtoms';

const { render, screen, fireEvent, cleanup } = rtl;

const SESSION_ID = '9b1f2a44-1c22-4f0e-9a10-1234567890ab';

function renderChip(meta?: SessionRefMeta, onOpen?: (id: string) => void) {
  const store = createStore();
  if (meta) store.set(sessionRefMapAtom, new Map([[meta.id, meta]]));
  return render(
    <JotaiProvider store={store}>
      <SessionReferenceChip sessionId={SESSION_ID} onOpen={onOpen} />
    </JotaiProvider>,
  );
}

afterEach(cleanup);

/** Select `node`'s contents, fire a copy, and return what went to text/plain. */
function copySelectionOf(node: Node): string | undefined {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const written: Record<string, string> = {};
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { setData: (type: string, value: string) => { written[type] = value; } },
  });
  node.dispatchEvent(event);
  return written['text/plain'];
}

describe('SessionReferenceChip', () => {
  it('renders the session provider glyph instead of the generic icon', () => {
    renderChip({ id: SESSION_ID, title: 'PR 978 contribution review', provider: 'claude-code' });

    const icon = document.querySelector('.session-reference-chip-icon');
    expect(icon?.getAttribute('data-provider')).toBe('claude-code');
    // `claude-code` is a custom brand SVG, not a material-symbols ligature.
    expect(icon?.querySelector('svg')).toBeTruthy();
    expect(icon?.textContent).not.toContain('forum');
    screen.getByText('PR 978 contribution review');
  });

  it('falls back to the generic forum glyph when the provider is unknown', () => {
    renderChip({ id: SESSION_ID, title: 'Untitled session' });

    const icon = document.querySelector('.session-reference-chip-icon');
    expect(icon?.textContent).toBe('forum');
  });

  it('uses the host-supplied open handler instead of the window event', () => {
    const onOpen = vi.fn();
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    renderChip({ id: SESSION_ID, title: 'PR 978 contribution review' }, onOpen);

    fireEvent.click(screen.getByText('PR 978 contribution review'));

    expect(onOpen).toHaveBeenCalledWith(SESSION_ID);
    expect(
      dispatch.mock.calls.some(([event]) => (event as CustomEvent).type === 'open-ai-session'),
    ).toBe(false);
    dispatch.mockRestore();
  });

  it('dispatches open-ai-session when no handler is supplied', () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    renderChip({ id: SESSION_ID, title: 'PR 978 contribution review' });

    fireEvent.click(screen.getByText('PR 978 contribution review'));

    expect(
      dispatch.mock.calls.some(([event]) => (event as CustomEvent).type === 'open-ai-session'),
    ).toBe(true);
    dispatch.mockRestore();
  });

  // Copied chips used to reach the prompt as their label ("Title\nPlanning"),
  // which names no session. They copy as the mention the composer sends.
  it('copies as a session mention, not its visible title and phase', () => {
    const store = createStore();
    store.set(sessionRefMapAtom, new Map([[SESSION_ID, { id: SESSION_ID, title: 'Scan-to-model leaps brainstorming', phase: 'planning' }]]));
    const { container } = render(
      <JotaiProvider store={store}>
        <p>See <SessionReferenceChip sessionId={SESSION_ID} /> next</p>
      </JotaiProvider>,
    );

    expect(copySelectionOf(container.querySelector('p')!)).toBe(
      `See @@[Scan-to-model leaps brainstorming](${SESSION_ID}) next`,
    );
  });

  it('copies a sent mention, rendered as "@@" plus a chip, as one mention', () => {
    const store = createStore();
    store.set(sessionRefMapAtom, new Map([[SESSION_ID, { id: SESSION_ID, title: 'Floor scan', phase: 'planning' }]]));
    const { container } = render(
      <JotaiProvider store={store}>
        <p>ask @@<SessionReferenceChip sessionId={SESSION_ID} /></p>
      </JotaiProvider>,
    );

    expect(copySelectionOf(container.querySelector('p')!)).toBe(`ask @@[Floor scan](${SESSION_ID})`);
  });

  it('leaves a copy that contains no chip to the browser', () => {
    const { container } = render(<p>plain text</p>);
    expect(copySelectionOf(container.querySelector('p')!)).toBeUndefined();
  });
});
