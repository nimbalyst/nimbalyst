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
