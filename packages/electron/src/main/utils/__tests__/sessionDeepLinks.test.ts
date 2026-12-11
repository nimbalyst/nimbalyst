// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { parseSessionDeepLink, planSessionDeepLinkOpen } from '../sessionDeepLinks';

describe('session deep links', () => {
  it('parses the host form and the empty-host form', () => {
    expect(parseSessionDeepLink('nimbalyst://session/0b6f3c1e-2d4a-4b8e-9f10-7a1c2d3e4f50')).toEqual({
      sessionId: '0b6f3c1e-2d4a-4b8e-9f10-7a1c2d3e4f50',
    });
    expect(parseSessionDeepLink('nimbalyst:///session/abc_123')).toEqual({ sessionId: 'abc_123' });
    expect(parseSessionDeepLink('nimbalyst://session/abc_123/')).toEqual({ sessionId: 'abc_123' });
  });

  it('rejects a missing or malformed id, extra segments, fragments and other hosts', () => {
    for (const url of [
      'nimbalyst://session',
      'nimbalyst://session/',
      'nimbalyst://session/a/b',
      'nimbalyst://session/..',
      'nimbalyst://session/%2E%2E%2Fx',
      'nimbalyst://session/has%20space',
      'nimbalyst://session/abc#frag',
      `nimbalyst://session/${'a'.repeat(129)}`,
      'nimbalyst://sessions/abc',
      'https://session/abc',
      'not a url',
    ]) {
      expect(parseSessionDeepLink(url)).toBeNull();
    }
  });

  it('opens a session that exists locally in its own workspace', () => {
    expect(planSessionDeepLinkOpen('s1', { workspacePath: '/ws/project' }, '/ws/front')).toEqual({
      action: 'open', sessionId: 's1', workspacePath: '/ws/project',
    });
  });

  // Unknown ids open nothing and change nothing: the frontmost project window
  // shows its existing "could not be found" warning, or nothing happens when
  // no project window is open.
  it('reports an unknown session in the frontmost project window, or does nothing without one', () => {
    expect(planSessionDeepLinkOpen('s2', null, '/ws/front')).toEqual({ action: 'not-found', sessionId: 's2', workspacePath: '/ws/front' });
    expect(planSessionDeepLinkOpen('s2', { workspacePath: '  ' }, '/ws/front')).toEqual({ action: 'not-found', sessionId: 's2', workspacePath: '/ws/front' });
    expect(planSessionDeepLinkOpen('s2', null, null)).toEqual({ action: 'ignore' });
  });
});
