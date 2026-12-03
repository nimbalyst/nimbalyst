import { isAbsolute, join, normalize } from 'pathe';

/** Ordered paths: Markdown semantics first, then the old embed convention. */
export function getEmbedFilePathCandidates(
  href: string,
  documentDir: string | null,
  workspacePath: string | null,
): string[] {
  if (!href) return [];
  let path: string;
  try {
    if (/^file:\/\//i.test(href)) {
      const url = new URL(href);
      path = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname !== 'localhost') path = `//${url.hostname}${path}`;
      if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
      return [normalize(path)];
    }
    path = decodeURIComponent(href.split(/[?#]/, 1)[0]).replace(/\\/g, '/');
  } catch {
    return [];
  }
  if (!path) return [];
  if (/^[a-z]:\//i.test(path) || path.startsWith('//')) return [normalize(path)];
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return [];

  const hostDir = documentDir && isAbsolute(documentDir) ? documentDir : null;
  let candidates: (string | null)[];
  if (path.startsWith('/')) {
    candidates = [workspacePath ? join(workspacePath, path.slice(1)) : null, normalize(path)];
  } else if (path.startsWith('./') || path.startsWith('../')) {
    candidates = [hostDir ? join(hostDir, path) : null];
  } else {
    candidates = [hostDir ? join(hostDir, path) : null, workspacePath ? join(workspacePath, path) : null];
  }
  return [...new Set(candidates.filter((candidate): candidate is string => candidate !== null))];
}

export function isAudioFileLink(path: string): boolean {
  return /\.(wav|mp3|flac|m4a|aac|ogg)$/i.test(path);
}
