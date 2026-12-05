import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { getEmbedFilePathCandidates, isAudioFileLink } from '@nimbalyst/runtime/utils/markdownFilePathCandidates';

export function containsLinkPath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export async function resolveMarkdownLinkTarget(href: string, documentPath: string, root: string) {
  const candidates = getEmbedFilePathCandidates(href, dirname(documentPath), root);
  return resolveFileLinkCandidates(candidates, root, href);
}

export async function resolveFileLinkCandidates(candidates: string[], root: string, href: string) {
  const realRoot = await realpath(root);
  for (const candidate of candidates) {
    if (!containsLinkPath(root, candidate)) continue;
    try {
      const canonical = await realpath(candidate);
      if (!containsLinkPath(realRoot, canonical)) throw new Error('File is outside the project: ' + candidate);
      if ((await stat(canonical)).isFile()) {
        const isAudio = [candidate, canonical].every(isAudioFileLink);
        return { path: candidate, isAudio };
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  throw new Error('File not found in project: ' + (candidates[0] ?? href));
}
