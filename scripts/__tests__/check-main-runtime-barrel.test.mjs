import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkMainRuntimeBarrel, findBarrelChains, resolveSpecifier, valueSpecifiers } from '../check-main-runtime-barrel.mjs';

test('counts value imports and skips type-only ones', () => {
  const source = [
    `import { AISessionsRepository } from '@nimbalyst/runtime';`,
    `import { STYTCH_CONFIG, type TeamJwt } from '@nimbalyst/runtime/config/stytch';`,
    `import type { SessionStore } from '@nimbalyst/runtime';`,
    `import { type PersonalJwt } from '@nimbalyst/runtime';`,
    `export type { DocumentRecord } from '@nimbalyst/runtime';`,
    `export { validateBackendModules } from '@nimbalyst/extension-sdk';`,
    `const later = () => import('./lazy');`,
  ].join('\n');
  assert.deepEqual(valueSpecifiers(source, 'a.ts'), [
    '@nimbalyst/runtime',
    '@nimbalyst/runtime/config/stytch',
    '@nimbalyst/extension-sdk',
    './lazy',
  ]);
});

test('resolves package directory indexes to native path identities', () => {
  const fromFile = fileURLToPath(import.meta.url);
  const root = path.resolve(path.dirname(fromFile), '..', '..');
  for (const name of ['extension-sdk', 'runtime']) {
    assert.equal(
      resolveSpecifier('@nimbalyst/' + name, fromFile),
      path.join(root, 'packages', name, 'src', 'index.ts'),
    );
  }
});

test('reports the chain when a file value-imports a barrel transitively', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'main-runtime-barrel-'));
  try {
    const entry = path.join(dir, 'entry.ts');
    writeFileSync(entry, `import { x } from './middle';\nexport const y = x;\n`);
    writeFileSync(path.join(dir, 'middle.ts'), `import { effectiveModulePermissions } from '@nimbalyst/extension-sdk';\nexport const x = effectiveModulePermissions;\n`);
    const { chains } = findBarrelChains([entry]);
    assert.deepEqual(chains.map((c) => c.barrel).sort(), [
      'packages/extension-sdk/src/index.ts',
      'packages/runtime/src/index.ts',
    ]);
    const sdk = chains.find((c) => c.barrel === 'packages/extension-sdk/src/index.ts');
    assert.equal(sdk.chain.length, 3);
    assert.match(sdk.chain[1], /middle\.ts$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the main and preload import closure reaches neither package barrel', () => {
  const { chains } = checkMainRuntimeBarrel();
  assert.deepEqual(chains, []);
});
