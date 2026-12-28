import { isAbsolute } from 'path';
import {
  resolveAttachmentStagingRoot, resolveSavedAttachmentDirectory,
  resolveWorkspaceAttachmentStagingDirectory,
} from '../services/attachments/attachmentStagingRoot';
import { getAttachmentStagingConfig } from '../utils/store';
import { addSavedImageRoot } from './nimAssetProtocol';

/** Register paths before the first attachment IPC, without creating folders or probing a custom drive. */
export function registerProjectAttachmentAssetRoots(workspacePath: string): void {
  if (!isAbsolute(workspacePath)) return;
  const current = getAttachmentStagingConfig();
  // Temp is also the fallback when the configured directory isn't writable.
  const temp = { mode: 'temp' } as const;
  const configs = current.mode === 'custom' ? [current, temp] : [temp];
  for (const config of configs) {
    const deps = { config, ensureWritable: () => {} };
    const project = resolveWorkspaceAttachmentStagingDirectory(workspacePath, deps);
    const base = resolveAttachmentStagingRoot(workspacePath, deps);
    addSavedImageRoot(workspacePath, base, resolveSavedAttachmentDirectory(project));
  }
}
