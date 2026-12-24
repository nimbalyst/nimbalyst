import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import { MarkdownRenderer } from '../MarkdownRenderer';

const { render, screen, fireEvent } = rtl;

describe('MarkdownRenderer file-path autolinking', () => {
  // These links looked clickable but opened nothing (#1275).
  it.each([
    ['<C:\\Users\\Jane Doe\\inbox\\2026-08-16 run.md>', 'C:\\Users\\Jane Doe\\inbox\\2026-08-16 run.md', undefined],
    ['<C:\\My Report.md:12>', 'C:\\My Report.md', { line: 12 }],
    ['<inbox/2026-08-16 run.md>', 'inbox/2026-08-16 run.md', undefined],
    ['inbox/2026-08-16%20run.md#next-steps', 'inbox/2026-08-16 run.md', { anchor: 'next-steps' }],
    ['<../Shared Docs/plan (1).md:7>', '../Shared Docs/plan (1).md', { line: 7 }],
    ['<./Мои заметки/план.md>', 'Мои заметки/план.md', undefined],
  ])('opens a markdown link to %s', (destination, path, location) => {
    const onOpenFile = vi.fn();
    render(<MarkdownRenderer content={`[handoff](${destination})`} onOpenFile={onOpenFile} />);
    fireEvent.click(screen.getByText('handoff'));
    expect(onOpenFile).toHaveBeenCalledWith(path, location);
  });

  it.each(['<two words>', '<docs/some page>', 'https://example.com/My%20File.md', 'mailto:a@example.com'])(
    'does not open %s as a file',
    (destination) => {
      const onOpenFile = vi.fn();
      render(<MarkdownRenderer content={`[target](${destination})`} onOpenFile={onOpenFile} />);
      fireEvent.click(screen.getByText('target'));
      expect(onOpenFile).not.toHaveBeenCalled();
    },
  );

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
