// @vitest-environment node
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeRelayPublicKey } from '@nimbalyst/runtime/sync/hostSession/relay/keys';
import { createDeviceKeyFile, DEVICE_KEY_FILE, DeviceKeyError, type KeyVault } from '../deviceKeyFile';

let dir: string;
const file = () => join(dir, DEVICE_KEY_FILE);
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nimbalyst-device-key-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const vault = (secure = true): KeyVault => ({
  secure: () => secure,
  encrypt: (text) => Buffer.from(`locked:${text.split('').reverse().join('')}`),
  decrypt(data) { const text = data.toString(); if (!text.startsWith('locked:')) throw new Error(text); return text.slice(7).split('').reverse().join(''); },
});
const publicKey = (v = vault()) => encodeRelayPublicKey(createDeviceKeyFile(dir, v).key().publicKey);

describe('this computer\'s key', () => {
  it('is made only when it is needed, for this user only, and is the same one from then on', () => {
    const keys = createDeviceKeyFile(dir, vault());
    expect(keys.existing()).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
    const made = encodeRelayPublicKey(keys.key().publicKey);
    expect(publicKey()).toBe(made);
    expect(readdirSync(dir)).toEqual([DEVICE_KEY_FILE]);
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ format: 1, storage: 'safeStorage' });
    if (process.platform !== 'win32') expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it('is written as it is where the keychain keeps nothing secret', () => {
    const made = publicKey(vault(false));
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ storage: 'plain' });
    // Readable later too, whatever the keychain says of itself then.
    expect(publicKey(vault(true))).toBe(made);
  });

  const cases: Array<[string, () => void, RegExp]> = [
    ['other users can open', () => { publicKey(); chmodSync(file(), 0o644); }, /mode 644/],
    ['the owner\'s group can read', () => { publicKey(); chmodSync(file(), 0o640); }, /mode 640/],
    ['is a link', () => { publicKey(); const text = readFileSync(file()); rmSync(file()); writeFileSync(join(dir, 'real'), text, { mode: 0o600 }); symlinkSync(join(dir, 'real'), file()); }, /symbolic link/],
    ['is not JSON', () => writeFileSync(file(), 'SECRETISH{', { mode: 0o600 }), /does not hold/],
    ['holds something else', () => writeFileSync(file(), JSON.stringify({ format: 2, storage: 'plain', data: 'SECRETISH' }), { mode: 0o600 }), /does not hold/],
    ['is half a key', () => writeFileSync(file(), JSON.stringify({ format: 1, storage: 'plain', data: 'SECRETISH' }), { mode: 0o600 }), /does not hold/],
    ['the keychain cannot open', () => writeFileSync(file(), JSON.stringify({ format: 1, storage: 'safeStorage', data: Buffer.from('SECRETISH').toString('base64') }), { mode: 0o600 }), /keychain/],
  ];
  it.skipIf(process.platform === 'win32').each(cases)('a file that %s is refused, never replaced, and nothing in it is repeated', (_name, prepare, says) => {
    prepare();
    const before = readFileSync(file());
    const names = readdirSync(dir);
    const keys = createDeviceKeyFile(dir, vault());
    for (const use of [() => keys.existing(), () => keys.key()]) {
      let error: unknown;
      try { use(); } catch (thrown) { error = thrown; }
      expect(error).toBeInstanceOf(DeviceKeyError);
      expect(String(error)).toMatch(says);
      expect(String(error)).not.toContain('SECRETISH');
    }
    expect(readFileSync(file())).toEqual(before);
    expect(readdirSync(dir)).toEqual(names);
  });
});
