import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { getEmbedFilePathCandidates, isAudioFileLink } from '@nimbalyst/runtime/utils/markdownFilePathCandidates';

export function containsLinkPath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export async function resolveMarkdownLinkTarget(
  href: string,
  documentPath: string,
  sourceRoot: string | undefined,
  findRoot?: (file: string) => Promise<string | undefined>,
) {
  const dir = dirname(documentPath);
  // A Windows path without a drive would depend on the process's current drive.
  const fullyQualified = (file: string) => resolve(file) === normalize(file);
  const [candidate] = getEmbedFilePathCandidates(href, dir, null);
  if (sourceRoot) {
    const candidates = getEmbedFilePathCandidates(href, dir, sourceRoot).filter(fullyQualified);
    // Tabs use native paths. Keep the transcript's literal player path out of this conversion.
    const local = await findFileLink(candidates.map(normalize), sourceRoot);
    if (local) return local;
    if (!candidate || !findRoot || containsLinkPath(sourceRoot, candidate)) {
      throw new Error('File not found in project: ' + (candidates[0] ?? href));
    }
  }

  // Only the authored path can cross roots. Never try another project's root fallback.
  const root = candidate && fullyQualified(candidate) && await findRoot?.(candidate);
  if (!root) throw new Error('File is not in a project open in this window: ' + (candidate || href));
  return resolveFileLinkCandidates([normalize(candidate)], root, href);
}

export async function resolveFileLinkCandidates(candidates: string[], root: string, href: string) {
  const target = await findFileLink(candidates, root);
  if (!target) throw new Error('File not found in project: ' + (candidates[0] ?? href));
  return target;
}

async function findFileLink(candidates: string[], root: string) {
  const realRoot = await realpath(root);
  for (const candidate of candidates) {
    if (!containsLinkPath(root, candidate)) continue;
    try {
      const canonical = await realpath(candidate);
      if (!containsLinkPath(realRoot, canonical)) throw new Error('File is outside the project: ' + candidate);
      if ((await stat(canonical)).isFile()) {
        const isAudio = [candidate, canonical].every(isAudioFileLink);
        return { path: candidate, isAudio, root };
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return null;
}
