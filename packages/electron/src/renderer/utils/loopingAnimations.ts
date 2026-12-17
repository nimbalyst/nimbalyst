/**
 * Puts every looping CSS animation on one shared clock (#2191).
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

type AnimationLike = Pick<Animation, 'playState' | 'startTime' | 'effect'>;

function isRunningLoop(animation: AnimationLike): boolean {
  return animation.playState === 'running' && animation.effect?.getTiming().iterations === Infinity;
}

function snap(animations: Iterable<AnimationLike>): void {
  for (const animation of animations) {
    if (isRunningLoop(animation)) animation.startTime = 0;
  }
}

/** Lines up every running looping animation in the document. */
export function realignLoopingAnimations(doc: Pick<Document, 'getAnimations'> = document): void {
  snap(doc.getAnimations());
}

/** Lines up each looping animation as it starts. Returns a function that stops listening. */
export function installLoopingAnimationAlignment(doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'getAnimations'> = document): () => void {
  const onStart = (event: Event) => {
    const target = event.target as Element | null;
    if (target && typeof target.getAnimations === 'function') snap(target.getAnimations());
  };
  doc.addEventListener('animationstart', onStart, true);
  realignLoopingAnimations(doc);
  return () => doc.removeEventListener('animationstart', onStart, true);
}
