/**
 * The files the relay keeps in the state directory. One holds private keys and
 * one decides who is let in, so each is read only when nobody else could have
 * read or written it, and is never repaired: a file that fails a check turns
 * the relay off until a person has looked at it.
 *
 * Written beside and renamed over, under a name nobody can predict, and synced
 * with its directory. A file someone changed while the host runs is not
 * written over either.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

/** Why one of the relay's files cannot be used, in words for the person who has to fix it. */
export class RelayFileError extends Error {
  constructor(readonly file: string, problem: string) {
    super(`${file} ${problem}`);
    this.name = 'RelayFileError';
  }
}

/** The file's text, or null when there is no such file. */
function readOwned(file: string): string | null {
  let handle: number;
  try {
    // NONBLOCK so that a pipe put there cannot hold the host at open.
    handle = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EMLINK') throw new RelayFileError(file, 'is a symbolic link. Replace it with the file itself.');
    throw new RelayFileError(file, `cannot be opened (${code ?? (error as Error).message}).`);
  }
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile()) throw new RelayFileError(file, 'is not a regular file.');
    // Windows has neither owners nor mode bits here, and gets no protection from this.
    const uid = process.geteuid?.();
    if (uid !== undefined) {
      if (stat.uid !== uid) throw new RelayFileError(file, 'belongs to another user.');
      if ((stat.mode & 0o077) !== 0) {
        throw new RelayFileError(file, `can be opened by other users (mode ${(stat.mode & 0o777).toString(8)}). If nobody else has used it, run chmod 600 on it.`);
      }
    }
    return readFileSync(handle, 'utf8');
  } finally {
    closeSync(handle);
  }
}

const NO_DIRECTORY_SYNC: ReadonlySet<string | undefined> = new Set(['EINVAL', 'ENOTSUP', 'EROFS']);

function syncDirectory(directory: string): void {
  let handle: number;
  // Not every platform opens a directory. The rename is atomic there too, only not certain to outlive a power loss.
  try { handle = openSync(directory, 'r'); } catch { return; }
  try {
    fsyncSync(handle);
  } catch (error) {
    // Nor does every file system sync one.
    if (!NO_DIRECTORY_SYNC.has((error as NodeJS.ErrnoException).code)) throw error;
  } finally {
    closeSync(handle);
  }
}

/** One JSON file and what this process knows to be in it. */
export interface StateFile<T> {
  readonly path: string;
  /** What the file holds. Null: there is no file. */
  readonly value: T | null;
  /** Throws when the file fails a check, or is not what this process last read or wrote. */
  check(): void;
  /** Checks first, and then leaves a file that fails as it is. */
  write(value: T): void;
}

/**
 * Reads the file at once. `parse` returns null for content that is not what
 * this file holds. `onBad` hears of a check that fails later, before it throws.
 */
export function openStateFile<T>(stateDir: string, name: string, parse: (json: unknown) => T | null, onBad: (error: RelayFileError) => void): StateFile<T> {
  const file = path.join(stateDir, name);
  // A digest: one of these files is private keys, and there is no need for a second copy of them.
  const digestOf = (text: string | null) => (text === null ? null : createHash('sha256').update(text).digest('hex'));

  function load(): { value: T | null; digest: string | null } {
    const text = readOwned(file);
    if (text === null) return { value: null, digest: null };
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = undefined; }
    const value = json === undefined ? null : parse(json);
    if (value === null) throw new RelayFileError(file, 'does not hold what it should. Restore it from a copy, or move it away to start over.');
    return { value, digest: digestOf(text) };
  }

  let known = load();

  function check(): void {
    try {
      if (digestOf(readOwned(file)) !== known.digest) throw new RelayFileError(file, 'was changed while the host was running. Restart the host to use it as it is now.');
    } catch (error) {
      if (error instanceof RelayFileError) onBad(error);
      throw error;
    }
  }

  return {
    path: file,
    get value() { return known.value; },
    check,
    write(value) {
      check();
      const text = `${JSON.stringify(value, null, 2)}\n`;
      const temp = path.join(stateDir, `.${name}.${randomBytes(8).toString('hex')}.tmp`);
      const handle = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        try {
          writeFileSync(handle, text);
          fsyncSync(handle);
        } finally {
          closeSync(handle);
        }
        renameSync(temp, file);
      } catch (error) {
        try { unlinkSync(temp); } catch { /* It was renamed, or never written. The first error is the one to report. */ }
        throw error;
      }
      // From here the file is the new one, whatever becomes of the sync.
      known = { value, digest: digestOf(text) };
      syncDirectory(stateDir);
    },
  };
}
