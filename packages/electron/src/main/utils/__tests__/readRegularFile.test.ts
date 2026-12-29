// @vitest-environment node
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readRegularFile } from '../readRegularFile';

describe('readRegularFile', () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-regular-file-'));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns the content of a regular file', async () => {
    const file = path.join(dir, 'plain.txt');
    fs.writeFileSync(file, 'hello');

    await expect(readRegularFile(file)).resolves.toBe('hello');
  });

  it('rejects for a missing file', async () => {
    await expect(readRegularFile(path.join(dir, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns null for a directory', async () => {
    await expect(readRegularFile(dir)).resolves.toBeNull();
  });

  it.skipIf(process.platform === 'win32')('returns null for a FIFO without blocking', async () => {
    const fifo = path.join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);

    // More reads than libuv has threads, so a blocking read would stall the next fs call.
    await expect(Promise.all(Array.from({ length: 8 }, () => readRegularFile(fifo)))).resolves.toEqual(
      Array(8).fill(null),
    );
  }, 5000);
});
