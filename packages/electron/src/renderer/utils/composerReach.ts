import { trackSendWallEvent } from './sendWallAnalytics';
import type { ComposerPlacement } from '../../shared/analytics/sendOutcomes';

/**
 * The two steps between opening a project and pressing send: the message box
 * was on screen, and something was typed in it. Each is sent once per window
 * load and placement, which is enough for a per-install funnel.
 */
const sent = new Set<string>();

function once(event: 'composer_viewed' | 'composer_typed', placement: ComposerPlacement): void {
  const key = `${event}:${placement}`;
  if (sent.has(key)) return;
  sent.add(key);
  trackSendWallEvent(event, { placement });
}

export function reportComposerViewed(placement: ComposerPlacement): void {
  once('composer_viewed', placement);
}

/** Call with the draft after a user edit. Typing implies the box was seen. */
export function reportComposerTyped(placement: ComposerPlacement, draft: string): void {
  if (!draft.trim()) return;
  once('composer_viewed', placement);
  once('composer_typed', placement);
}

/**
 * Report `composer_viewed` when `element` is first really visible. Mode panels
 * stay mounted while hidden, so mounting alone does not mean it was seen.
 */
export function observeComposerViewed(element: Element, placement: ComposerPlacement): () => void {
  if (sent.has(`composer_viewed:${placement}`) || typeof IntersectionObserver === 'undefined') return () => {};
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    observer.disconnect();
    reportComposerViewed(placement);
  });
  observer.observe(element);
  return () => observer.disconnect();
}

export function resetComposerReachForTests(): void {
  sent.clear();
}
