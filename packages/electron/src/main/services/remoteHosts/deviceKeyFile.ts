/**
 * This computer's own key for reaching hosts through Nimbalyst sync: one file,
 * made the first time something needs it. A host lets this key in, so whoever
 * has the file is this computer to every host it was let in to.
 *
 * It is read only when nobody else could have read or written it, and a file
 * that fails a check, will not decrypt or does not hold a key is left exactly
 * as it is: a new key would be a computer no host knows, and the old one may
 * be readable again when the keychain is. No Electron import; the platform's
 * keychain is passed in.
 */

import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { RelayKeyPair, decodeBase64Url } from '@nimbalyst/runtime/sync/hostSession/relay/keys';

export const DEVICE_KEY_FILE = 'remote-hosts-key.json';
const KEY_BYTES = 32;

/** The platform's keychain, when it has one that keeps a secret. */
export interface KeyVault {
  /** False too for a keychain that only looks like one (Linux with no secret service). */
  secure(): boolean;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
}

/** Why the key cannot be used. Names the file's problem and never its content. */
export class DeviceKeyError extends Error {
  constructor(problem: string) {
    super(`${DEVICE_KEY_FILE} ${problem}`);
    this.name = 'DeviceKeyError';
  }
}

/** Opened without following a link; checked on the open file. Null when there is none. */
function readOwned(file: string): string | null {
  let handle: number;
  try {
    handle = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EMLINK') throw new DeviceKeyError('is a symbolic link.');
    throw new DeviceKeyError(`cannot be opened (${code ?? 'unknown error'}).`);
  }
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile()) throw new DeviceKeyError('is not a regular file.');
    // Windows has neither owners nor mode bits here, and gets no protection from this.
    const uid = process.geteuid?.();
    if (uid !== undefined) {
      if (stat.uid !== uid) throw new DeviceKeyError('belongs to another user.');
      if ((stat.mode & 0o077) !== 0) throw new DeviceKeyError(`can be opened by other users of this computer (mode ${(stat.mode & 0o777).toString(8)}).`);
    }
    return readFileSync(handle, 'utf8');
  } finally {
    closeSync(handle);
  }
}

function parse(text: string, vault: KeyVault): RelayKeyPair {
  const read = (): { format?: unknown; storage?: unknown; data?: unknown } | null => {
    // The parser's own error can quote what it read.
    try { return JSON.parse(text); } catch { return null; }
  };
  const file = read();
  if (!file || file.format !== 1 || (file.storage !== 'safeStorage' && file.storage !== 'plain') || typeof file.data !== 'string') throw new DeviceKeyError('does not hold what it should.');
  let encoded = file.data;
  if (file.storage === 'safeStorage') {
    try { encoded = vault.decrypt(Buffer.from(file.data, 'base64')); } catch { throw new DeviceKeyError('could not be decrypted with this computer\'s keychain.'); }
  }
  const raw = decodeBase64Url(encoded, KEY_BYTES);
  if (!raw) throw new DeviceKeyError('does not hold what it should.');
  try { return RelayKeyPair.fromPrivate(raw); } finally { raw.fill(0); }
}

/** Puts `text` at `file` unless something is there already. */
function publish(file: string, text: string): void {
  const directory = path.dirname(file);
  const temp = path.join(directory, `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  const handle = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      writeFileSync(handle, text);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    try {
      linkSync(temp, file);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EEXIST') return;
      // A file system with no hard links.
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'].includes(code ?? '')) throw error;
      if (!existsSync(file)) renameSync(temp, file);
    }
  } finally {
    try { unlinkSync(temp); } catch { /* renamed */ }
  }
  let dir: number | null = null;
  try { dir = openSync(directory, 'r'); fsyncSync(dir); } catch { /* less certain to outlive a power cut, nothing else */ } finally {
    if (dir !== null) closeSync(dir);
  }
}

export interface DeviceKeyFile {
  /** The key, or null when none was made yet. Throws `DeviceKeyError`. */
  existing(): RelayKeyPair | null;
  /** The key, made now if there is none. Throws `DeviceKeyError`, or the error of a write that failed. */
  key(): RelayKeyPair;
}

export function createDeviceKeyFile(directory: string, vault: KeyVault): DeviceKeyFile {
  const file = path.join(directory, DEVICE_KEY_FILE);
  let known: RelayKeyPair | null = null;
  function existing(): RelayKeyPair | null {
    if (known) return known;
    const text = readOwned(file);
    return text === null ? null : (known = parse(text, vault));
  }
  return {
    existing,
    key() {
      const found = existing();
      if (found) return found;
      const raw = randomBytes(KEY_BYTES);
      const encoded = raw.toString('base64url');
      raw.fill(0);
      const secure = vault.secure();
      publish(file, `${JSON.stringify({ format: 1, storage: secure ? 'safeStorage' : 'plain', data: secure ? vault.encrypt(encoded).toString('base64') : encoded })}\n`);
      // As it is on disk, also when another process made one first.
      const made = existing();
      if (!made) throw new DeviceKeyError('could not be made.');
      return made;
    },
  };
}
