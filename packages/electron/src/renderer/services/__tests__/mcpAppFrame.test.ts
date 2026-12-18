import { afterEach, describe, expect, it, vi } from 'vitest';
import { acceptsMcpAppMessage, mountMcpAppFrame, watchMcpAppAnchor } from '../mcpAppFrame';

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('MCP App frame', () => {
  it('refuses siblings, nonopaque documents and messages for retired generations', () => {
    const app = {} as Window;
    const sibling = {} as Window;
    expect(acceptsMcpAppMessage({ source: app, origin: 'null' }, app, true)).toBe(true);
    expect(acceptsMcpAppMessage({ source: sibling, origin: 'null' }, app, true)).toBe(false);
    expect(acceptsMcpAppMessage({ source: app, origin: 'https://example.test' }, app, true)).toBe(false);
    expect(acceptsMcpAppMessage({ source: app, origin: 'null' }, app, false)).toBe(false);
  });

  it('keeps the same browsing context across virtual row and workstream remounts', () => {
    const start = vi.fn();
    const app = mountMcpAppFrame('Fixture', start);
    const originalWindow = app.iframe.contentWindow;
    const originalParent = app.iframe.parentNode;
    for (let i = 0; i < 3; i++) {
      const anchor = document.createElement('div');
      document.body.appendChild(anchor);
      const detach = watchMcpAppAnchor(anchor, app.position);
      detach();
      anchor.remove();
      expect(app.iframe.contentWindow).toBe(originalWindow);
      expect(app.iframe.parentNode).toBe(originalParent);
      expect(app.iframe.style.display).toBe('none');
    }
    expect(start).toHaveBeenCalledTimes(1);
    app.dispose();
    expect(app.iframe.isConnected).toBe(false);
  });

  it('updates only the scrolled container and coalesces its events into one frame', () => {
    vi.useFakeTimers();
    const frame = mountMcpAppFrame('Fixture', vi.fn());
    const container = document.createElement('section');
    const unrelatedContainer = document.createElement('section');
    const anchor = document.createElement('div');
    const unrelatedAnchor = document.createElement('div');
    document.body.append(container, unrelatedContainer);
    container.append(anchor);
    unrelatedContainer.append(unrelatedAnchor);
    const unrelatedBounds = vi.spyOn(unrelatedAnchor, 'getBoundingClientRect');
    const bounds = vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(5, 80, 200, 80));
    const remove = watchMcpAppAnchor(anchor, frame.position);
    const removeUnrelated = watchMcpAppAnchor(unrelatedAnchor, vi.fn());
    try {
      expect(frame.iframe.style.top).toBe('80px');
      bounds.mockClear().mockReturnValue(new DOMRect(5, 40, 200, 80));
      unrelatedBounds.mockClear();
      container.dispatchEvent(new Event('scroll'));
      container.dispatchEvent(new Event('scroll'));
      expect(bounds).not.toHaveBeenCalled();
      vi.advanceTimersToNextFrame();
      expect(bounds).toHaveBeenCalledTimes(1);
      expect(unrelatedBounds).not.toHaveBeenCalled();
      expect(frame.iframe.style.top).toBe('40px');
    } finally {
      remove();
      removeUnrelated();
      frame.dispose();
    }
  });
});
