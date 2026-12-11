import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { valueSpecifiers } from '../check-main-runtime-barrel.mjs';
import { undefinedTokens } from '../check-ui-invariants.mjs';

test('detects undefined references, ignores comments, and refuses missing definitions', () => {
  assert.deepEqual(undefinedTokens('var(--nim-typo) var( --nim-primary) /* var(--nim-comment) */', ':root { --nim-primary: red; }'), ['--nim-typo']);
  assert.throws(() => undefinedTokens('var(--nim-primary)', ''), /No canonical/);
});

test('extensions that bundle Floating UI declare their own dependency', () => {
  const extensions = fileURLToPath(new URL('../../packages/extensions/', import.meta.url));
  const missing = [];
  for (const file of globSync('*/src/**/*.{ts,tsx,js,jsx,mts,mjs}', { cwd: extensions, exclude: ['**/__tests__/**', '**/*.test.*', '**/*.spec.*'] })) {
    const source = readFileSync(path.join(extensions, file), 'utf8');
    if (!source.includes('@floating-ui/react')) continue;
    const imports = valueSpecifiers(source, file);
    if (!imports.some(name => name === '@floating-ui/react' || name.startsWith('@floating-ui/react/'))) continue;
    const extension = file.split(path.sep)[0];
    const manifest = JSON.parse(readFileSync(path.join(extensions, extension, 'package.json'), 'utf8'));
    const dependencies = [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies];
    if (!dependencies.some(group => group?.['@floating-ui/react'])) missing.push(file);
  }
  assert.deepEqual(missing, [], 'Declare @floating-ui/react in the importing extension package');
});
