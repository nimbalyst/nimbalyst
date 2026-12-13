import { join } from 'path';
import { readdir } from 'fs/promises';
import { resolveEntryType } from '../utils/FileTree';
import { shouldExcludeDir, shouldExcludePath } from '../utils/fileFilters';

/**
 * All files in a workspace under a file budget and a depth budget. Returns
 * `limited: true` when either budget ran out, so every count taken from the
 * result is a lower bound (see workspaceScanCounts.ts).
 */
export async function getWorkspaceFiles(
  workspacePath: string,
  relativePath: string = '',
  maxFiles: number = 10000,
  maxDepth: number = 10,
  currentDepth: number = 0
): Promise<{ files: string[]; limited: boolean }> {
  const files: string[] = [];
  let limited = false;

  if (currentDepth >= maxDepth) {
    console.warn(`[WorkspaceScan] Max depth ${maxDepth} reached for ${workspacePath}`);
    return { files, limited: true };
  }

  const fullPath = join(workspacePath, relativePath);

  try {
    const items = await readdir(fullPath, { withFileTypes: true });

    for (const item of items) {
      if (files.length >= maxFiles) {
        console.warn(`[WorkspaceScan] Max files ${maxFiles} reached for ${workspacePath}`);
        limited = true;
        break;
      }

      if (item.name === '.DS_Store') continue;

      const itemPath = join(relativePath, item.name);

      const resolved = await resolveEntryType(item, join(workspacePath, itemPath));
      if (!resolved) continue; // Broken symlink
      const { isDir, isFile } = resolved;

      if (isDir) {
        if (shouldExcludeDir(item.name) || shouldExcludePath(join(workspacePath, itemPath))) continue;
        const result = await getWorkspaceFiles(workspacePath, itemPath, maxFiles - files.length, maxDepth, currentDepth + 1);
        files.push(...result.files);
        if (result.limited) {
          limited = true;
          break;
        }
      } else if (isFile) {
        files.push(itemPath);
      }
    }
  } catch (error) {
    console.error('[WorkspaceScan] Error reading directory:', fullPath, error);
  }

  return { files, limited };
}

export async function hasSubfolders(workspacePath: string): Promise<boolean> {
  try {
    const entries = await readdir(workspacePath, { withFileTypes: true });
    return entries.some(entry => entry.isDirectory() && !entry.name.startsWith('.'));
  } catch {
    return false;
  }
}

/** Bucketed file count for analytics. */
export function bucketFileCount(count: number): string {
  if (count <= 10) return '1-10';
  if (count <= 50) return '11-50';
  if (count <= 100) return '51-100';
  return '100+';
}
