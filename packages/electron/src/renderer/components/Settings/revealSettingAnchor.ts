const POLL_MS = 50;
const MAX_ATTEMPTS = 40;
const HIGHLIGHT_MS = 1600;

let cancelPending: (() => void) | null = null;

/**
 * Scroll the element with data-testid `anchor` into view once the settings
 * panel that owns it has rendered. Polls because the panel mounts on a later
 * React commit. A new call cancels the previous one, so a slow panel never
 * scrolls or takes focus after the user has asked for something else.
 */
export function revealSettingAnchor(anchor: string | undefined, focusControl = false): void {
  cancelPending?.();
  cancelPending = null;
  if (!anchor) return;

  let attempts = 0;
  let timer: ReturnType<typeof setTimeout>;
  const attempt = () => {
    const element = document.querySelector(`[data-testid="${anchor}"]`);
    if (!(element instanceof HTMLElement)) {
      if (attempts++ < MAX_ATTEMPTS) timer = setTimeout(attempt, POLL_MS);
      return;
    }
    cancelPending = null;
    element.scrollIntoView({ behavior: 'smooth', block: focusControl ? 'center' : 'start' });
    if (!focusControl) return;
    // A radio group is entered on its checked option, as with the Tab key.
    const control = element.querySelector<HTMLElement>('input[type="radio"]:checked')
      ?? element.querySelector<HTMLElement>('input, select, textarea, button');
    control?.focus({ preventScroll: true });
    element.setAttribute('data-setting-revealed', '');
    setTimeout(() => element.removeAttribute('data-setting-revealed'), HIGHLIGHT_MS);
  };
  timer = setTimeout(attempt, POLL_MS);
  cancelPending = () => clearTimeout(timer);
}
