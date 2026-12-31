// @vitest-environment node
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../utils/store', () => ({ getAppSetting: vi.fn() }));

import { ShellDetector } from '../ShellDetector';

let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shell-'))); });
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

// bash ignores --rcfile when it is started as `sh`, so the terminal never reports its prompt.
it.skipIf(process.platform === 'win32')('starts bash under its own name when sh is a link to it', () => {
  fs.writeFileSync(path.join(dir, 'bash'), '');
  fs.symlinkSync('bash', path.join(dir, 'sh'));
  vi.stubEnv('SHELL', path.join(dir, 'sh'));
  expect(ShellDetector.getDefaultShell()).toMatchObject({ path: path.join(dir, 'bash'), name: 'bash', bootstrapMode: 'bash' });
});

it.skipIf(process.platform === 'win32')('keeps any other shell as it is', () => {
  for (const name of ['sh', 'fish']) {
    fs.writeFileSync(path.join(dir, name), '');
    vi.stubEnv('SHELL', path.join(dir, name));
    expect(ShellDetector.getDefaultShell()).toMatchObject({ path: path.join(dir, name), name });
  }
});
