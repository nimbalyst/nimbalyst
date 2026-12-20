import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import { MarkdownRenderer } from '../MarkdownRenderer';

const { render, screen, fireEvent } = rtl;

describe('MarkdownRenderer file-path autolinking', () => {
  it('autolinks a bare workspace-relative path and opens it on click', () => {
    const onOpenFile = vi.fn();
    render(
      <MarkdownRenderer
        content="Check packages/electron/src/foo.ts now"
        onOpenFile={onOpenFile}
      />,
    );

    const link = screen.getByText('packages/electron/src/foo.ts');
    expect(link.tagName).toBe('A');

    fireEvent.click(link);
    expect(onOpenFile).toHaveBeenCalledWith('packages/electron/src/foo.ts', undefined);
  });

  it('opens the WAV destination when an agent gives the clip a descriptive label', () => {
    const onOpenFile = vi.fn();
    render(<MarkdownRenderer content="Listen to [кусок 1](stage5b/piece1.wav)" onOpenFile={onOpenFile} />);
    fireEvent.click(screen.getByText('кусок 1'));
    expect(onOpenFile.mock.calls[0]?.[0]).toBe('stage5b/piece1.wav');
  });

  it('strips the :line:col suffix from the path and reports it as a location', () => {
    const onOpenFile = vi.fn();
    render(
      <MarkdownRenderer content="open src/a/foo.ts:42:7 here" onOpenFile={onOpenFile} />,
    );

    fireEvent.click(screen.getByText('src/a/foo.ts:42:7'));
    expect(onOpenFile).toHaveBeenCalledWith('src/a/foo.ts', { line: 42, column: 7 });
  });

  it('does not autolink when no onOpenFile handler is provided', () => {
    const { container } = render(
      <MarkdownRenderer content="Check packages/electron/src/foo.ts now" />,
    );
    expect(container.querySelector('a')).toBeNull();
  });

  it('autolinks a path inside inline code and opens it on click', () => {
    const onOpenFile = vi.fn();
    const { container } = render(
      <MarkdownRenderer content="run `packages/a/foo.ts`" onOpenFile={onOpenFile} />,
    );
    const link = screen.getByText('packages/a/foo.ts');
    expect(link.tagName).toBe('A');
    // Still rendered within inline code styling.
    expect(link.closest('code')).not.toBeNull();
    fireEvent.click(link);
    expect(onOpenFile).toHaveBeenCalledWith('packages/a/foo.ts', undefined);
  });

  // A markdown link with a relative href used to render as an external link
  // (`target="_blank"`), which the app's window-open guard denies: no tab, no
  // error. It now opens like an autolinked bare path.
  it('opens a markdown link with a relative file href in the app', () => {
    const onOpenFile = vi.fn();
    render(
      <MarkdownRenderer
        content="See [the plan](local-dev/plans/x.md:12) and [notes](./notes.md#todo)."
        onOpenFile={onOpenFile}
      />,
    );

    const plan = screen.getByText('the plan');
    expect(plan.getAttribute('target')).toBeNull();
    fireEvent.click(plan);
    expect(onOpenFile).toHaveBeenLastCalledWith('local-dev/plans/x.md', { line: 12 });

    fireEvent.click(screen.getByText('notes'));
    expect(onOpenFile).toHaveBeenLastCalledWith('notes.md', { anchor: 'todo' });
  });

  it('keeps a relative href that is not a file path an external link', () => {
    const onOpenFile = vi.fn();
    render(<MarkdownRenderer content="Read [the docs](docs) first." onOpenFile={onOpenFile} />);

    const link = screen.getByText('the docs');
    expect(link.getAttribute('target')).toBe('_blank');
    fireEvent.click(link);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('does NOT autolink paths inside fenced code blocks', () => {
    const onOpenFile = vi.fn();
    const { container } = render(
      <MarkdownRenderer
        content={'```\nedit packages/a/foo.ts here\n```'}
        onOpenFile={onOpenFile}
      />,
    );
    expect(container.querySelector('a')).toBeNull();
  });
});
