const POLL_MS = 50;
const MAX_ATTEMPTS = 40;
/** A page can show a switch before the settings that depend on it have loaded. */
const FALLBACK_AFTER = 10;
const HIGHLIGHT_MS = 1600;
const CONTROL = 'input, select, textarea, button';

let cancelPending: (() => void) | null = null;

const find = (anchor: string) =>
  document.querySelector<HTMLElement>(`[data-setting-id="${anchor}"], [data-testid="${anchor}"]`);

/**
 * Scroll the setting with id `anchor` (or the element with that data-testid)
 * into view once the settings page that owns it has rendered. Polls because the
 * page mounts on a later React commit. A new call cancels the previous one, so
 * a slow page never scrolls or takes focus after the user has asked for
 * something else.
 *
 * `fallback` is the control that has to be on before `anchor` is shown. It is
 * revealed instead when `anchor` stays away.
 */
export function revealSettingAnchor(anchor: string | undefined, focusControl = false, fallback?: string): void {
  cancelPending?.();
  cancelPending = null;
  if (!anchor) return;

  let attempts = 0;
  let fallbackSeen = 0;
  let timer: ReturnType<typeof setTimeout>;
  const attempt = () => {
    let element = find(anchor);
    if (!element && fallback) {
      const instead = find(fallback);
      if (instead && fallbackSeen++ >= FALLBACK_AFTER) element = instead;
    }
    if (!element) {
      if (attempts++ < MAX_ATTEMPTS) timer = setTimeout(attempt, POLL_MS);
      return;
    }
    cancelPending = null;
    element.scrollIntoView({ behavior: 'smooth', block: focusControl ? 'center' : 'start' });
    if (!focusControl) return;
    // A radio group is entered on its checked option, as with the Tab key.
    const control = element.querySelector<HTMLElement>('input[type="radio"]:checked')
      ?? (element.matches(CONTROL) ? element : element.querySelector<HTMLElement>(CONTROL));
    control?.focus({ preventScroll: true });
    element.setAttribute('data-setting-revealed', '');
    setTimeout(() => element.removeAttribute('data-setting-revealed'), HIGHLIGHT_MS);
  };
  timer = setTimeout(attempt, POLL_MS);
  cancelPending = () => clearTimeout(timer);
}
