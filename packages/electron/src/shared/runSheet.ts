export const RUN_SHEET_FEATURE_EXTENSION_ID = 'com.nimbalyst.planning';

/** Folder, relative to a workspace or worktree root, that holds run sheets. */
export const RUN_SHEET_DIR = 'nimbalyst-local/orchestration';

export interface RunSheetResolution {
  coordinatorSessionId: string;
  /** Absolute path of the sheet file. */
  filePath: string;
}

/** Files examined in order, including missing sheets that would take precedence. */
export type RunSheetResolveResult = { candidatePaths: string[] } & (RunSheetResolution | { filePath: null });

export interface RunSheetResolveRequest {
  workspacePath: string;
  sessionId: string;
}

export const RUN_SHEET_CHANNELS = {
  /** invoke: (RunSheetResolveRequest) => RunSheetResolveResult */
  resolve: 'run-sheet:resolve',
} as const;

/**
 * The coordinator session id a sheet path names, or null when the path is not
 * `.../nimbalyst-local/orchestration/<id>.md`. String-only so the renderer can
 * use it without importing Node path helpers.
 */
export function runSheetCoordinatorIdFromPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const match = /[\\/]nimbalyst-local[\\/]orchestration[\\/]([^\\/]+)\.md$/.exec(filePath);
  return match ? match[1] : null;
}

/** True when `head` starts with frontmatter that has a top-level `runSheet` key. */
export function hasRunSheetFrontmatter(head: string): boolean {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(head);
  return !!match && /^runSheet[ \t]*:/m.test(match[1]);
}

// Recognize the same documents in Files and Progress, including on startup
// before session metadata and extensions have loaded.
export function isRunSheetDocument(filePath: string, content: string | ArrayBuffer): boolean {
  return runSheetCoordinatorIdFromPath(filePath) !== null
    && typeof content === 'string' && hasRunSheetFrontmatter(content);
}
