/**
 * Start-page state that IPC handlers read without importing the window
 * modules (and their startup graph).
 */
let startPageSafeMode = false;

/** Launched with --safe-mode: the start page says saved windows were not restored. */
export function setStartPageSafeMode(enabled: boolean): void {
  startPageSafeMode = enabled;
}

export function isStartPageSafeMode(): boolean {
  return startPageSafeMode;
}

/**
 * The webContents of a start page opened from Developer > Show Dialogs as a
 * first-run preview: it renders as a new install would see it, whatever this
 * install's onboarding state and recent projects are. Keyed by webContents so
 * a reload keeps the preview and a start page opened later is a normal one.
 */
let firstRunPreviewWebContentsId: number | null = null;

export function setStartPageFirstRunPreview(webContentsId: number | null): void {
  firstRunPreviewWebContentsId = webContentsId;
}

export function isStartPageFirstRunPreview(webContentsId: number | undefined): boolean {
  return webContentsId !== undefined && firstRunPreviewWebContentsId === webContentsId;
}

/**
 * The webContents of a start page that is busy: Settings is open on it (team
 * invitation sign-in, agent sign-in). Adopting it would reload the window and
 * wipe that work, so project opens make a new window while it is set.
 */
let busyStartPageWebContentsId: number | null = null;

export function setStartPageBusy(webContentsId: number, busy: boolean): void {
  if (busy) busyStartPageWebContentsId = webContentsId;
  else if (busyStartPageWebContentsId === webContentsId) busyStartPageWebContentsId = null;
}

export function isStartPageBusy(webContentsId: number): boolean {
  return busyStartPageWebContentsId === webContentsId;
}
