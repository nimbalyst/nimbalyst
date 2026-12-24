// @vitest-environment jsdom
/**
 * A Team or Personal dashboard page is source only: the dashboard's HTML
 * never runs in a page reader, which has no isolated dashboard viewer. The
 * html page editor would run it in a sandbox that allows remote assets and
 * popups.
 */
import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { EditorHost } from '@nimbalyst/runtime';

const monaco = vi.hoisted(() => ({ mounts: [] as Array<{ fileName: string; collab: unknown }> }));

vi.mock('@nimbalyst/runtime/editors/MonacoEditor', () => ({
  MonacoEditor: (props: { fileName: string; collab: unknown }) => {
    monaco.mounts.push({ fileName: props.fileName, collab: props.collab });
    return <div data-testid="monaco-source" />;
  },
}));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({
  MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} />,
}));

const { DashboardSourcePageEditor } = await import('../DashboardSourcePageEditor');

function host(overrides: Partial<EditorHost> = {}): EditorHost {
  return {
    fileName: 'Queue.dashboard.html',
    filePath: 'personal://page/D',
    embedded: false,
    loadContent: vi.fn(async () => '<script>parent.postMessage("ran", "*")</script>'),
    onFileChanged: vi.fn(() => () => {}),
    ...overrides,
  } as unknown as EditorHost;
}

describe('DashboardSourcePageEditor', () => {
  it('shows the source in Monaco bound to the page text, and never frames the HTML', () => {
    monaco.mounts.length = 0;
    const { container } = render(<DashboardSourcePageEditor host={host()} />);
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('[data-testid="monaco-source"]')).not.toBeNull();
    expect(monaco.mounts).toEqual([{ fileName: 'Queue.dashboard.html', collab: { textField: 'content' } }]);
  });

  it('shows only a placeholder when embedded, without reading the page', () => {
    monaco.mounts.length = 0;
    const embedded = host({ embedded: true });
    const { container } = render(<DashboardSourcePageEditor host={embedded} />);
    expect(container.querySelector('iframe')).toBeNull();
    expect(monaco.mounts).toEqual([]);
    expect(embedded.loadContent).not.toHaveBeenCalled();
    expect(container.textContent).toContain('dashboard');
  });
});
