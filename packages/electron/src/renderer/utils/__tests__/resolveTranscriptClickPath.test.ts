// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openTranscriptFile, resolveTranscriptClickPath } from '../resolveTranscriptClickPath';
import {
  registerEditorRevealHandler,
  resetEditorRevealCommand,
} from '../../components/TabEditor/editorRevealCommand';

describe('resolveTranscriptClickPath', () => {
  const base = '/Users/me/project';

  it('joins a workspace-relative path against the base dir', () => {
    expect(resolveTranscriptClickPath('nimbalyst-local/plans/foo.md', base)).toBe(
      '/Users/me/project/nimbalyst-local/plans/foo.md',
    );
  });

  it('resolves against the worktree path when that is the base', () => {
    expect(
      resolveTranscriptClickPath('src/a/foo.ts', '/Users/me/project_worktrees/jade-spark'),
    ).toBe('/Users/me/project_worktrees/jade-spark/src/a/foo.ts');
  });

  it('leaves POSIX absolute paths unchanged', () => {
    expect(resolveTranscriptClickPath('/Users/me/project/src/foo.ts', base)).toBe(
      '/Users/me/project/src/foo.ts',
    );
  });

  it('leaves Windows absolute paths unchanged', () => {
    expect(resolveTranscriptClickPath('C:\\proj\\foo.ts', 'C:\\proj')).toBe('C:\\proj\\foo.ts');
    expect(resolveTranscriptClickPath('C:/proj/foo.ts', 'C:/proj')).toBe('C:/proj/foo.ts');
  });

  it('leaves UNC absolute paths unchanged', () => {
    expect(resolveTranscriptClickPath('\\\\server\\share\\foo.ts', base)).toBe(
      '\\\\server\\share\\foo.ts',
    );
  });

  it('trims a trailing separator on the base dir', () => {
    expect(resolveTranscriptClickPath('src/foo.ts', '/Users/me/project/')).toBe(
      '/Users/me/project/src/foo.ts',
    );
  });

  it('returns the path unchanged when no base dir is available', () => {
    expect(resolveTranscriptClickPath('src/foo.ts', undefined)).toBe('src/foo.ts');
  });
});

describe('openTranscriptFile', () => {
  const base = '/Users/me/project';

  afterEach(() => resetEditorRevealCommand());

  function openers(onFileClick?: (filePath: string, location?: { line?: number }) => void) {
    return { onFileClick, openInWorkspace: vi.fn() };
  }

  /** Fails if a reveal request is armed for `filePath` in the real registry. */
  function expectNoQueuedReveal(filePath: string): void {
    const reveal = vi.fn();
    registerEditorRevealHandler(filePath, reveal);
    expect(reveal).not.toHaveBeenCalled();
  }

  it('hands the resolved path and location to the surface that shows files', () => {
    const onFileClick = vi.fn();
    const o = openers(onFileClick);
    openTranscriptFile('local-dev/plans/REPORT.md', { line: 12 }, base, o);
    expect(onFileClick).toHaveBeenCalledWith('/Users/me/project/local-dev/plans/REPORT.md', { line: 12 });
    expect(o.openInWorkspace).not.toHaveBeenCalled();
    expectNoQueuedReveal('/Users/me/project/local-dev/plans/REPORT.md');
  });

  // The meta-agent view renders the transcript with no onFileClick; its
  // markdown file links used to be dropped without a trace.
  it('opens the file in the workspace when the surface has no file handler', () => {
    const o = openers();
    openTranscriptFile('/Users/me/project/local-dev/plans/REPORT.md', undefined, base, o);
    expect(o.openInWorkspace).toHaveBeenCalledWith('/Users/me/project/local-dev/plans/REPORT.md');
    expectNoQueuedReveal('/Users/me/project/local-dev/plans/REPORT.md');
  });

  // ADV-R1-1: a reveal queued here was used up by the Files editor while Files
  // mode was still hidden, so the link opened at the top anyway. The fallback
  // opens the file and does not claim the line or heading.
  it('opens the file at the top, with no line or heading reveal, when the surface has no file handler', () => {
    const o = openers();
    openTranscriptFile('docs/guide.md', { line: 40, anchor: 'install' }, base, o);
    expect(o.openInWorkspace).toHaveBeenCalledTimes(1);
    expect(o.openInWorkspace).toHaveBeenCalledWith('/Users/me/project/docs/guide.md');
    expectNoQueuedReveal('/Users/me/project/docs/guide.md');
  });
});
