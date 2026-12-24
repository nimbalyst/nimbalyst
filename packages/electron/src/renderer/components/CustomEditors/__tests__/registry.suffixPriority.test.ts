// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/logger', () => ({
  logger: { ui: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));

import { customEditorRegistry } from '../registry';

const component = (() => null) as unknown as React.FC<any>;

function register(name: string, extensions: string[], extensionId?: string) {
  customEditorRegistry.register({ extensions, component, name, extensionId } as any);
}

afterEach(() => {
  customEditorRegistry.unregister(['.html', '.mockup.html', '.md', '.calc.md', '.dashboard.html', '.v2.dashboard.html']);
});

describe('customEditorRegistry suffix priority', () => {
  it('routes a compound suffix to its owner even when another editor claims the generic suffix', () => {
    // The Browser extension claims *.html; without longest-key-wins it would
    // swallow every *.mockup.html file and open the wrong editor.
    register('Browser', ['.html']);
    register('MockupLM', ['.mockup.html']);

    expect(customEditorRegistry.findMatchForFile('/w/screen.mockup.html')).toMatchObject({
      key: '.mockup.html',
      registration: { name: 'MockupLM' },
    });
    expect(customEditorRegistry.findMatchForFile('/w/page.html')).toMatchObject({
      key: '.html',
      registration: { name: 'Browser' },
    });
  });

  it('is independent of registration order', () => {
    register('MockupLM', ['.mockup.html']);
    register('Browser', ['.html']);

    expect(customEditorRegistry.findMatchForFile('/w/screen.mockup.html')).toMatchObject({
      registration: { name: 'MockupLM' },
    });
  });

  it('opens a dashboard only in the dashboards viewer and otherwise as source', () => {
    register('Browser', ['.html'], 'com.nimbalyst.browser');
    // Dashboards extension disabled: the generic HTML preview must not take it.
    for (const path of ['/w/queue.dashboard.html', '/w/Queue.DASHBOARD.HTML', '/w/my.v2.dashboard.html',
      '/w/Queue#42.dashboard.html', '/w/Queue?42.dashboard.html', 'C:\\w\\Queue#42.dashboard.html']) {
      expect(customEditorRegistry.findMatchForFile(path), path).toBeUndefined();
    }
    // Another extension cannot claim the suffix either.
    register('Imposter', ['.dashboard.html', '.v2.dashboard.html'], 'com.example.imposter');
    expect(customEditorRegistry.findMatchForFile('/w/queue.dashboard.html')).toBeUndefined();
    expect(customEditorRegistry.findMatchForFile('/w/my.v2.dashboard.html')).toBeUndefined();
    register('Dashboard', ['.dashboard.html'], 'com.nimbalyst.dashboards');
    expect(customEditorRegistry.findMatchForFile('/w/Queue.DASHBOARD.HTML')).toMatchObject({
      key: '.dashboard.html',
      registration: { name: 'Dashboard' },
    });
    expect(customEditorRegistry.findMatchForFile('/w/page.html')).toMatchObject({ registration: { name: 'Browser' } });
  });
});
