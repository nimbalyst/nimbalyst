import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MarkdownRenderer } from '../MarkdownRenderer';

const { renderMermaid } = vi.hoisted(() => ({ renderMermaid: vi.fn() }));
vi.mock('../../../../editor/plugins/MermaidPlugin/mermaidRender', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../editor/plugins/MermaidPlugin/mermaidRender')>()),
  renderMermaid,
}));

const CLOSED = 'Flow:\n\n```mermaid\ngraph TD\nA-->B\n```\n';

describe('MarkdownRenderer mermaid fences (#1904)', () => {
  beforeEach(() => {
    renderMermaid.mockReset();
  });

  it('draws a closed fence as a diagram, and toggles to the source', async () => {
    renderMermaid.mockResolvedValue({ svg: '<svg data-testid="drawn"></svg>' });
    render(<MarkdownRenderer content={CLOSED} />);
    await act(async () => {});
    expect(renderMermaid).toHaveBeenCalledTimes(1);
    expect(renderMermaid.mock.calls[0][1]).toBe('graph TD\nA-->B');
    expect(screen.getByTestId('drawn')).not.toBeNull();
    fireEvent.click(screen.getByTestId('transcript-mermaid-toggle'));
    expect(screen.queryByTestId('drawn')).toBeNull();
    expect(screen.getByTestId('transcript-mermaid-source').textContent).toBe('graph TD\nA-->B');
  });

  it('holds the last height on remount only for the same diagram width until the new render finishes', async () => {
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const diagram = CLOSED.replace('A-->B', 'Remount-->Test');
    const block = () => screen.getByTestId('transcript-mermaid-block');
    try {
      measure.mockReturnValue(new DOMRect(0, 0, 400, 123.5));
      renderMermaid.mockResolvedValue({ svg: '<svg></svg>' });
      const first = render(<MarkdownRenderer content={diagram} />);
      await act(async () => {});
      first.unmount();

      const second = render(<MarkdownRenderer content={diagram} />);
      expect(block().style.height).toBe('123.5px');
      await act(async () => {});
      expect(block().style.height).toBe('');
      second.unmount();

      measure.mockReturnValue(new DOMRect(0, 0, 480, 100));
      render(<MarkdownRenderer content={diagram} />);
      expect(block().style.height).toBe('');
      await act(async () => {});
    } finally {
      measure.mockRestore();
    }
  });

  it('opens the drawn diagram larger', async () => {
    renderMermaid.mockResolvedValue({ svg: '<svg data-testid="drawn"></svg>' });
    render(<MarkdownRenderer content={CLOSED} />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('transcript-mermaid-open-larger'));
    expect(screen.getByTestId('mermaid-diagram-modal-body').querySelector('svg')).not.toBeNull();
  });

  it('shows the source and the parse error when the diagram fails to parse', async () => {
    renderMermaid.mockRejectedValue({ str: 'Parse error on line 2' });
    render(<MarkdownRenderer content={CLOSED} />);
    await act(async () => {});
    expect(screen.getByTestId('transcript-mermaid-error').textContent).toContain('Parse error on line 2');
    expect(screen.getByTestId('transcript-mermaid-source').textContent).toBe('graph TD\nA-->B');
  });

  it('does not render a fence that is still streaming, then renders once it closes', async () => {
    renderMermaid.mockResolvedValue({ svg: '<svg data-testid="drawn"></svg>' });
    const view = render(<MarkdownRenderer content={'Flow:\n\n```mermaid\ngraph TD\nA-->'} />);
    await act(async () => {});
    view.rerender(<MarkdownRenderer content={'Flow:\n\n```mermaid\ngraph TD\nA-->B'} />);
    await act(async () => {});
    expect(renderMermaid).not.toHaveBeenCalled();
    expect(screen.getByTestId('transcript-mermaid-source').textContent).toBe('graph TD\nA-->B');
    view.rerender(<MarkdownRenderer content={CLOSED} />);
    await act(async () => {});
    expect(renderMermaid).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('drawn')).not.toBeNull();
  });
});
