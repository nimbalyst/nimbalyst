import type { ExtensionManifest } from '@nimbalyst/extension-sdk';

export interface ManifestForGating {
  id?: string;
  defaultEnabled?: boolean;
  requiredReleaseChannel?: ExtensionManifest['requiredReleaseChannel'];
  contributions?: Pick<NonNullable<ExtensionManifest['contributions']>, 'agentPanels'>;
  /** The legacy boolean permissions and the renderer-side catalog IDs. */
  permissions?: {
    filesystem?: boolean;
    ai?: boolean;
    network?: boolean;
    catalog?: string[];
  };
}

let manifests = new Map<string, Promise<ManifestForGating | null>>();

export function invalidateExtensionManifestCache(): void {
  manifests = new Map();
}

export async function getCachedExtensionManifest(
  extensionId: string,
  readManifest: (id: string) => Promise<ManifestForGating | null>,
): Promise<ManifestForGating | null> {
  const snapshot = manifests;
  const pending = snapshot.get(extensionId) ?? readManifest(extensionId);
  snapshot.set(extensionId, pending);

  let manifest: ManifestForGating | null = null;
  try {
    manifest = await pending;
  } finally {
    // Retry misses and failures so a later discovery can register the extension.
    if (!manifest && snapshot.get(extensionId) === pending) snapshot.delete(extensionId);
  }
  // A scan started before a lifecycle change can have read the old installation.
  return snapshot === manifests ? manifest : getCachedExtensionManifest(extensionId, readManifest);
}
