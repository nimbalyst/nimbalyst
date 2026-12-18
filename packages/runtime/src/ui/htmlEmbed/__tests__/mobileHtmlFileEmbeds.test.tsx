/**
 * The iOS and Android editors render every `.html` link, and every `.html`
 * file opened on its own, through this embed. A dashboard runs only in the
 * desktop dashboard viewer, so here it never reaches the sandbox shell, which
 * allows remote assets and popups, and native is never asked for its bytes.
 */

import React from 'react';
import { expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

const captured = vi.hoisted(() => ({ renderEmbed: undefined as undefined | React.FC<any> }));
vi.mock('../../../editor/plugins/EmbedPlugin/EmbedPluginCallbacks', () => ({
  setEmbedPluginCallbacks: (callbacks: { renderEmbed: React.FC<any> }) => { captured.renderEmbed = callbacks.renderEmbed; },
}));
vi.mock('../../../editor/plugins/EmbedPlugin/embeddableExtensions', () => ({ setEmbeddableExtensions: vi.fn() }));

import { installMobileHtmlEmbeds } from '../mobileHtmlFileEmbeds';

it('shows a placeholder for a dashboard without reading or framing it', () => {
  const requestFile = vi.fn();
  installMobileHtmlEmbeds({ requestFile, shellUrl: 'about:blank', openLink: vi.fn() });
  const Embed = captured.renderEmbed!;
  for (const src of ['reports/queue.dashboard.html', 'Queue.DASHBOARD.HTML', 'Queue%2342.dashboard.html',
    'Queue%3F42.dashboard.html', 'queue.dashboard.html#top', 'queue.dashboard.html?v=2', 'queue.dashboard%2Ehtml']) {
    const view = render(<Embed src={src} label="Queue" attrs={{}} />);
    expect(view.container.querySelector('iframe')).toBeNull();
    expect(view.container.textContent).toContain('desktop');
    view.unmount();
  }
  expect(requestFile).not.toHaveBeenCalled();

  render(<Embed src="diagram.html" label="Diagram" attrs={{}} />);
  expect(requestFile).toHaveBeenCalledOnce();
});
