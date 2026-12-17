/**
 * Aligns looping CSS animations on the document timeline (#2191).
 *
 * Looping indicators are stepped to ~10 fps (tailwind.config.ts, index.css), but
 * each CSS animation keeps its own clock from the moment its element mounted, so
 * their 100 ms ticks land on different frames and the window still presented
 * ~30-37 frames a second. Setting a loop's startTime to 0 once puts its ticks on
 * the shared 100 ms grid of the document timeline; CSS keeps running it from there.
 *
 * A paused loop is left alone: setting startTime on a paused animation resumes it,
 * which would defeat the background pause. realignLoopingAnimations() is called
 * when the window regains focus to line up loops that were paused.
 */

function snap(animations: Iterable<Animation>, timeline: DocumentTimeline): void {
  for (const animation of animations) {
    if (!(animation instanceof CSSAnimation) || animation.timeline !== timeline) continue;
    if (animation.playState !== 'running' || animation.effect?.getTiming().iterations !== Infinity) continue;
    try {
      animation.startTime = 0;
    } catch {
      // A loop that cannot be retimed can keep its own clock without affecting the rest.
      continue;
    }
  }
}

/** Leave script-driven animations and scroll timelines under their owner's control. */
export function realignLoopingAnimations(doc: Document = document): void {
  snap(doc.getAnimations(), doc.timeline);
}

/** Lines up each looping animation as it starts. Returns a function that stops listening. */
export function installLoopingAnimationAlignment(doc: Document = document): () => void {
  const onStart = (event: Event) => {
    const target = event.target as Element | null;
    if (target && typeof target.getAnimations === 'function') snap(target.getAnimations(), doc.timeline);
  };
  realignLoopingAnimations(doc);
  doc.addEventListener('animationstart', onStart, true);
  return () => doc.removeEventListener('animationstart', onStart, true);
}
