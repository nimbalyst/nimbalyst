/**
 * A Nimbalyst dashboard is an ordinary HTML file whose name ends in
 * `.dashboard.html`, compared without regard to case. The suffix selects the
 * isolated dashboard viewer and nothing else. Every surface that would render
 * HTML (embeds, transcript previews, diff and history views, the general
 * workspace preview) checks this first so a dashboard never runs under a more
 * permissive HTML policy than its own viewer.
 */
const DASHBOARD_SUFFIX = '.dashboard.html';

/**
 * A filesystem path or file name, taken literally. `#` and `?` are ordinary
 * file name characters here (`Queue#42.dashboard.html` is a dashboard), so
 * nothing is stripped. Use `isDashboardFileReference` for a link or URL.
 */
export function isDashboardFilePath(path: string | null | undefined): boolean {
  if (typeof path !== 'string' || !path) return false;
  return path.toLowerCase().endsWith(DASHBOARD_SUFFIX);
}

/**
 * A link target as written in a document (relative URL reference): its query
 * and fragment are not part of the file name, and percent-escapes are decoded,
 * so `Queue%2342.dashboard.html#top` names the file `Queue#42.dashboard.html`.
 */
export function isDashboardFileReference(reference: string | null | undefined): boolean {
  if (typeof reference !== 'string' || !reference) return false;
  const path = reference.split(/[?#]/, 1)[0];
  if (isDashboardFilePath(path)) return true;
  try {
    return isDashboardFilePath(decodeURIComponent(path));
  } catch {
    return false;
  }
}

/** The only extension whose editor may open a dashboard. */
export const DASHBOARDS_EXTENSION_ID = 'com.nimbalyst.dashboards';
