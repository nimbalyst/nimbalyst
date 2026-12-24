import React from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { FileEditsSidebar } from '../FileEditsSidebar';
import type { FileEditSummary } from '../../types';

const fileEdits: FileEditSummary[] = [
  {
    filePath: '/workspace/src/app.ts',
    linkType: 'edited',
    linesAdded: 3,
    linesRemoved: 1,
    operation: 'edit',
  } as FileEditSummary,
];
const originalNavigatorPlatform = navigator.platform;

function renderSidebar() {
  return render(
    <FileEditsSidebar
      fileEdits={fileEdits}
      workspacePath="/workspace"
      onCopyPath={vi.fn()}
      onRevealInFinder={vi.fn()}
    />
  );
}

afterEach(() => {
  cleanup();
  Object.defineProperty(navigator, 'platform', {
    configurable: true,
    value: originalNavigatorPlatform,
  });
});

describe('FileEditsSidebar context menu positioning', () => {
  it('renders the context menu in a portal outside the sidebar so it escapes overflow containers', () => {
    const { container } = renderSidebar();

    fireEvent.contextMenu(screen.getByText('app.ts'), { clientX: 120, clientY: 200 });

    const menu = document.querySelector('.file-edits-sidebar__context-menu');
    expect(menu).not.toBeNull();
    // FloatingPortal renders to document.body, not inside the sidebar subtree.
    expect(container.contains(menu!)).toBe(false);
  });

  it('positions via floating-ui instead of hardcoding the cursor coordinates', () => {
    renderSidebar();

    // A cursor position far past the right/bottom edge would previously render the
    // menu at left: 5000px / top: 4000px and push it off screen.
    fireEvent.contextMenu(screen.getByText('app.ts'), { clientX: 5000, clientY: 4000 });

    const menu = document.querySelector('.file-edits-sidebar__context-menu') as HTMLElement;
    expect(menu).not.toBeNull();
    expect(menu.style.left).not.toBe('5000px');
    expect(menu.style.top).not.toBe('4000px');
    // floating-ui drives placement through its own positioning strategy.
    expect(menu.style.position).toBe('absolute');
  });
});

describe('FileEditsSidebar file browser label', () => {
  it.each([
    ['MacIntel', 'Show in Finder'],
    ['Win32', 'Show in Explorer'],
    ['Linux x86_64', 'Show in Folder'],
  ])('uses the platform-appropriate wording on %s', (platform, expectedLabel) => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
    renderSidebar();

    fireEvent.contextMenu(screen.getByText('app.ts'), { clientX: 120, clientY: 200 });

    screen.getByText(expectedLabel);
  });
});

describe('FileEditsSidebar git status requests (#1729)', () => {
  afterEach(() => {
    delete (window as any).electronAPI;
  });

  it('asks for a fresh status after an edit, and shares the snapshot on a git:status-changed refetch', async () => {
    const invoke = vi.fn().mockResolvedValue({ success: true, status: {} });
    let onStatusChanged: ((data: { workspacePath: string; repoPath?: string }) => void) | undefined;
    (window as any).electronAPI = {
      invoke,
      on: vi.fn((channel: string, handler: typeof onStatusChanged) => {
        if (channel === 'git:status-changed') onStatusChanged = handler;
        return () => {};
      }),
    };

    renderSidebar();
    expect(invoke).toHaveBeenCalledWith(
      'git:get-file-status', '/workspace', ['/workspace/src/app.ts'], { fresh: true },
    );

    invoke.mockClear();
    onStatusChanged!({ workspacePath: '/workspace', repoPath: '/workspace' });
    expect(invoke).toHaveBeenCalledWith(
      'git:get-file-status', '/workspace', ['/workspace/src/app.ts'], { fresh: false },
    );
  });
});

describe('FileEditsSidebar zero counts', () => {
  it.each([
    ['session-files', fileEdits],
    ['session-files', []],
    ['current-changes', []],
    ['all-changes', []],
  ] as const)('does not print a bare 0 in %s with %j', (scopeMode, edits) => {
    const { container } = render(
      <FileEditsSidebar
        fileEdits={[...edits]}
        workspacePath="/workspace"
        scopeMode={scopeMode}
        totalUncommittedCount={0}
        totalSessionFilesCount={0}
        onShowAllUncommitted={vi.fn()}
        onShowSessionFiles={vi.fn()}
      />
    );

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const texts: string[] = [];
    while (walker.nextNode()) texts.push(walker.currentNode.textContent ?? '');
    expect(texts).not.toContain('0');
  });
});
