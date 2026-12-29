import { dirname, isAbsolute, join, relative } from 'pathe';
export { getEmbedFilePathCandidates } from '../../../utils/markdownFilePathCandidates';

/** Missing files allow compatibility lookup; a failed probe must still reject. */
export async function findExistingEmbedFilePath(
  candidates: readonly string[],
  fileExists: (path: string) => Promise<boolean>,
): Promise<string | null> {
  for (const path of candidates) {
    if (await fileExists(path)) return path;
  }
  return null;
}

/** The picker knows the target, so emit an explicit path with no ambiguity. */
export function createEmbedFileHref(
  workspaceFilePath: string,
  documentPath: string | null,
  workspacePath: string | null,
): string {
  const path = workspaceFilePath.replace(/\\/g, '/');
  const absolutePath = isAbsolute(path) ? path : workspacePath ? join(workspacePath, path) : null;
  let href: string;
  if (absolutePath && documentPath && isAbsolute(documentPath)) {
    const documentRelative = relative(dirname(documentPath), absolutePath);
    // A different Windows drive cannot be represented by a relative path.
    href = isAbsolute(documentRelative) ? `file:///${documentRelative}`
      : documentRelative.startsWith('../') ? documentRelative : `./${documentRelative}`;
  } else {
    href = isAbsolute(path) ? `file://${path.startsWith('/') ? '' : '/'}${path}` : `/${path}`;
  }
  return href.split('/').map((part, index) => index === 0 && part === 'file:' ? part : encodeURIComponent(part)).join('/');
}
