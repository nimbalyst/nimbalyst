/**
 * Appending an editor tab to a saved workstream entry, shared by the main
 * process (which applies it in one step to the stored workspace state) and
 * the renderer (which applies the same rule to a loaded workstream).
 */

interface SavedTab {
  resource: { kind: string; resourceId: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** True when `saved` is `resourceId`, or the same tab when matched by `matchBaseUri` (ignoring the query). */
export function isSameWorkstreamResource(saved: string, resourceId: string, matchBaseUri?: string): boolean {
  if (saved === resourceId) return true;
  return !!matchBaseUri && (saved === matchBaseUri || saved.startsWith(`${matchBaseUri}?`));
}

/**
 * Return `entry` with a file resource for `resourceId` appended, unless an
 * equivalent resource is already open. The active tab is left alone. Legacy
 * entries that only have `openFilePaths` are converted to typed resources.
 */
export function appendResourceToWorkstreamEntry(
  entry: Record<string, unknown> | undefined | null,
  workstreamId: string,
  resourceId: string,
  matchBaseUri?: string,
): { entry: Record<string, unknown>; appended: boolean } {
  const base: Record<string, unknown> = entry ? { ...entry } : { id: workstreamId };
  let tabs: SavedTab[];
  if (Array.isArray(base.openResources)) {
    tabs = (base.openResources as SavedTab[]).filter((t) => typeof t?.resource?.resourceId === 'string');
  } else {
    const legacy = Array.isArray(base.openFilePaths) ? (base.openFilePaths as unknown[]) : [];
    tabs = legacy
      .filter((p): p is string => typeof p === 'string')
      .map((p) => ({ resource: { kind: 'file', resourceId: p, filePath: p } }));
  }
  if (tabs.some((t) => isSameWorkstreamResource(t.resource.resourceId, resourceId, matchBaseUri))) {
    return { entry: { ...base, openResources: tabs }, appended: false };
  }
  return {
    entry: {
      ...base,
      openResources: [...tabs, { resource: { kind: 'file', resourceId, filePath: resourceId } }],
    },
    appended: true,
  };
}
