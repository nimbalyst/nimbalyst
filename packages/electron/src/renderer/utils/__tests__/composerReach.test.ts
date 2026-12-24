// @vitest-environment node
import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const trackSendWallEvent = vi.hoisted(() => vi.fn());
vi.mock('../sendWallAnalytics', () => ({ trackSendWallEvent }));

import { observeComposerViewed, reportComposerTyped, resetComposerReachForTests } from '../composerReach';

let notify: (visible: boolean) => void;
beforeEach(() => {
  resetComposerReachForTests();
  trackSendWallEvent.mockClear();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      notify = (visible) => callback([{ isIntersecting: visible }]);
    }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

it('counts a composer as viewed only once it is visible', () => {
  observeComposerViewed({} as Element, 'agent_session');
  notify(false);
  expect(trackSendWallEvent).not.toHaveBeenCalled();
  notify(true);
  notify(true);
  expect(trackSendWallEvent.mock.calls).toEqual([['composer_viewed', { placement: 'agent_session' }]]);
});

it('counts typing once per placement, ignores blanks, and never lets typed outrun viewed', () => {
  reportComposerTyped('files_chat', '  ');
  reportComposerTyped('files_chat', 'h');
  reportComposerTyped('files_chat', 'hi');
  expect(trackSendWallEvent.mock.calls).toEqual([
    ['composer_viewed', { placement: 'files_chat' }],
    ['composer_typed', { placement: 'files_chat' }],
  ]);
});
