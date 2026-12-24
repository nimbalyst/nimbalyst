// @vitest-environment node
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getPGliteTemplateDir } from '../pgliteTemplate';

const STATE_KEY = Symbol.for('nimbalyst.test.pgliteTemplate');
const forgetTemplate = () => {
  delete (globalThis as unknown as Record<symbol, unknown>)[STATE_KEY];
};

let sandbox: string;
let realTmpdir: string | undefined;

beforeEach(() => {
  // The template lives under os.tmpdir(); point that at a sandbox so this
  // test never touches the template the rest of the suite is using.
  realTmpdir = process.env.TMPDIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-pglite-template-test-'));
  process.env.TMPDIR = sandbox;
  forgetTemplate();
});

afterEach(() => {
  if (realTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmpdir;
  forgetTemplate();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

it('rebuilds a template whose files were removed but whose directories remain', async () => {
  // The OS temp cleaner deletes files it has not seen read for a few days and
  // leaves the directories. That left a non-empty folder with no PG_VERSION,
  // which the rename that publishes a fresh build could not replace, so every
  // PGLite test failed until someone deleted the folder by hand.
  const templateDir = await getPGliteTemplateDir();
  expect(fs.realpathSync(path.dirname(templateDir))).toBe(fs.realpathSync(sandbox));
  for (const entry of fs.readdirSync(templateDir, { withFileTypes: true })) {
    if (entry.isFile()) fs.rmSync(path.join(templateDir, entry.name));
  }
  expect(fs.readdirSync(templateDir).length).toBeGreaterThan(0);
  forgetTemplate();

  const rebuilt = await getPGliteTemplateDir();

  expect(rebuilt).toBe(templateDir);
  expect(fs.existsSync(path.join(rebuilt, 'PG_VERSION'))).toBe(true);
  // Nothing left behind next to the template.
  expect(fs.readdirSync(sandbox)).toEqual([path.basename(templateDir)]);
});
