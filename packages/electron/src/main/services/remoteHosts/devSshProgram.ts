/**
 * A development-only stand-in for the `ssh` program, for checking the host
 * route on one machine without an SSH server. Held in memory in the main
 * process only: never written to settings or the host list, gone when the app
 * quits, and refused outright in a packaged app (the setter throws and the
 * getter answers null whatever was set). A custom ssh program for real use
 * would be its own design; this is not it.
 */

import { existsSync, statSync } from 'node:fs';
import * as path from 'node:path';

let program: string | null = null;
let setupPackage: string | null = null;

/** Set (or clear, with null) the stand-in. `isPackaged` is `app.isPackaged`. */
export function setDevSshProgram(file: string | null, isPackaged: boolean): void {
  if (isPackaged) throw new Error('A stand-in ssh program can only be set in a development build.');
  if (file === null) { program = null; return; }
  if (typeof file !== 'string' || !path.isAbsolute(file) || !existsSync(file) || !statSync(file).isFile()) {
    throw new Error('The stand-in ssh program must be an absolute path to an existing file.');
  }
  program = file;
}

/** The stand-in, or null: always null in a packaged app. */
export function devSshProgram(isPackaged: boolean): string | null {
  return isPackaged ? null : program;
}

/**
 * What `install` gives the remote machine's npm instead of the published
 * package: a tarball's path on that machine (`/...` or `~/...`), or any npm
 * spec. Held and refused like the stand-in ssh program above.
 */
export function setDevSetupPackage(spec: string | null, isPackaged: boolean): void {
  if (isPackaged) throw new Error('Another host package can only be set in a development build.');
  if (spec !== null && (typeof spec !== 'string' || !spec.trim() || /[\u0000-\u001f\u007f]/.test(spec))) throw new Error('The host package must be an npm package spec or a path on the remote machine.');
  setupPackage = spec;
}

/** That package, or null for the published one: always null in a packaged app. */
export function devSetupPackage(isPackaged: boolean): string | null {
  return isPackaged ? null : setupPackage;
}
