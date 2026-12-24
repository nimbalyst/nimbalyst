/**
 * Build the published form of the agent host: `@nimbalyst/agent-host`, in
 * `packages/node/package-dist/`.
 *
 * `packages/node` itself is private and stays that way. Its `tsc` build imports
 * `@nimbalyst/runtime`, which is not on npm, and the sandbox image depends on
 * that build's exact layout. This is a second output from the same source.
 *
 * What is bundled and what is not:
 *
 * - Every `@nimbalyst/*` import is compiled in from this checkout's SOURCE, not
 *   from `dist-node`. A clean clone needs no build before this one, and a stale
 *   `dist-node` cannot end up in a published package.
 * - Every third-party import stays an import, and becomes a dependency at the
 *   version pnpm-lock.yaml has for the workspace that imports it. The list is
 *   read off the build output, so an import added to the host's closure becomes
 *   a dependency without anyone remembering to list it. Leaving them out also
 *   keeps the Claude Agent SDK (not ours to redistribute) and CommonJS packages
 *   that call `require` out of an ESM bundle.
 *
 * Every output file sits exactly two directories below the package root
 * (`dist/bin/`, `dist/chunks/`). The host finds its own package.json, package
 * root and schema folder at `../..` from the running file, which is where they
 * are from the workspace's `dist/serve/` and `dist/host/` too.
 *
 * Splitting is required, not an optimization: `bridge` starts on every ssh
 * connect and must not load the database driver or the agent runtime. In one
 * file their imports would be the entry's own.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLISHED_NAME = '@nimbalyst/agent-host';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageDir, '../..');
const runtimeDir = path.join(repoRoot, 'packages/runtime');
const schemaSource = path.join(repoRoot, 'packages/electron/src/main/database/sqlite/schemas');
export const DEFAULT_OUT_DIR = path.join(packageDir, 'package-dist');

// Both are declared by @nimbalyst/runtime, whose code this compiles.
const runtimeRequire = createRequire(path.join(runtimeDir, 'package.json'));

/** `@nimbalyst/*` imports resolve to source; anything unlisted fails the build rather than becoming a dependency nobody can install. */
const workspaceSource = {
  name: 'nimbalyst-workspace-source',
  setup(build) {
    build.onResolve({ filter: /^@nimbalyst\// }, ({ path: specifier }) => {
      if (specifier === '@nimbalyst/collab-protocol') {
        // That package declares itself free of side effects. Resolving it here hides its package.json from the bundler,
        // so it is said again: otherwise every command loads every file its index names, the bridge included.
        return { path: path.join(repoRoot, 'packages/collab-protocol/src/index.ts'), sideEffects: false };
      }
      const subpath = /^@nimbalyst\/runtime\/(.+)$/.exec(specifier)?.[1];
      const file = subpath && path.join(runtimeDir, 'src', `${subpath}.ts`);
      if (file && existsSync(file)) return { path: file };
      return { errors: [{ text: `${specifier} has no source mapping in packages/node/scripts/build-package.mjs` }] };
    });
  },
};

/** Compile the command into `<outDir>/dist`. Returns esbuild's metafile. `write: false` leaves the disk alone. */
export async function bundleHost({ outDir = DEFAULT_OUT_DIR, write = true } = {}) {
  const { build } = runtimeRequire('esbuild');
  const { metafile } = await build({
    absWorkingDir: repoRoot,
    entryPoints: { 'nimbalyst-node': path.join(packageDir, 'src/bin/nimbalyst-node.ts') },
    outdir: path.join(outDir, 'dist'),
    entryNames: 'bin/[name]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    plugins: [workspaceSource],
    metafile: true,
    write,
    logLevel: 'warning',
  });
  return metafile;
}

/** `@scope/name/sub` and `name/sub` to the package name. */
function packageNameOf(specifier) {
  return specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
}

/** Third-party packages the output imports, each with the workspace directories whose source imports it. */
export function externalPackages(metafile) {
  const importers = new Map();
  for (const { imports } of Object.values(metafile.outputs)) {
    for (const { path: specifier, external } of imports) {
      if (external && !isBuiltin(specifier)) importers.set(packageNameOf(specifier), new Set());
    }
  }
  // `inputs` alone would not do: it also lists type-only imports, which the output does not have.
  for (const [input, { imports }] of Object.entries(metafile.inputs)) {
    for (const { path: specifier, external } of imports) {
      if (external) importers.get(packageNameOf(specifier))?.add(input.split('/').slice(0, 2).join('/'));
    }
  }
  return importers;
}

function readLockfile() {
  const { parseAllDocuments } = runtimeRequire('yaml');
  // pnpm writes its own tooling's lock as a first document.
  const lock = parseAllDocuments(readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8'))
    .map((document) => document.toJS())
    .find((document) => document?.importers?.['packages/node']);
  if (!lock) throw new Error('pnpm-lock.yaml has no packages/node importer');
  return lock;
}

/**
 * The published package's dependencies, at exact lockfile versions.
 *
 * Two are not imports. The host resolves the agents' executables by package
 * name from its own location, and under pnpm's strict node_modules a package
 * can only resolve what it declares itself:
 * - `@openai/codex`, which carries the per-platform Codex packages.
 * - The Claude Agent SDK's per-platform packages, as optional dependencies;
 *   the package manager installs only the one for the machine's os/cpu/libc.
 */
export function publishedDependencies(metafile, lock = readLockfile()) {
  const dependencies = {};
  const lockKeys = {};
  for (const [name, importers] of externalPackages(metafile)) {
    const found = new Set([...importers].map((dir) => lock.importers[dir]?.dependencies?.[name]?.version));
    const [version] = found;
    if (found.size !== 1 || !version) {
      throw new Error(`${name} is imported by ${[...importers].join(', ')} but the lockfile has ${[...found].join(', ')} for it; it needs one version`);
    }
    lockKeys[name] = `${name}@${version}`;
    // `4.104.0(ws@8.23.0)(zod@4.6.7)` to `4.104.0`.
    dependencies[name] = version.split('(')[0];
  }

  const codex = lock.snapshots[lockKeys['@openai/codex-sdk']]?.dependencies?.['@openai/codex'];
  if (!codex) throw new Error('the lockfile has no @openai/codex under @openai/codex-sdk; the host could not find Codex');
  dependencies['@openai/codex'] = codex;

  const claudePackages = lock.snapshots[lockKeys['@anthropic-ai/claude-agent-sdk']]?.optionalDependencies;
  if (!claudePackages) throw new Error('the lockfile has no per-platform packages under @anthropic-ai/claude-agent-sdk; the host could not find Claude');

  const sorted = (record) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { dependencies: sorted(dependencies), optionalDependencies: sorted(claudePackages) };
}

export function publishedManifest(metafile) {
  const source = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  return {
    name: PUBLISHED_NAME,
    version: source.version,
    description: 'Run Claude Code and Codex sessions on a machine that Nimbalyst reaches over SSH',
    license: source.license,
    repository: { type: 'git', url: 'git+https://github.com/nimbalyst/nimbalyst.git', directory: 'packages/node' },
    type: 'module',
    bin: { 'nimbalyst-node': 'dist/bin/nimbalyst-node.js' },
    // The releases with Node-API 10, which better-sqlite3's prebuilt binaries
    // need (nodejs.org/api/n-api.html, version matrix). npm warns below it and
    // installs anyway; the host itself says so when it opens its database.
    engines: { node: '^22.14.0 || >=23.6.0' },
    publishConfig: { access: 'public' },
    ...publishedDependencies(metafile),
  };
}

export async function buildPackage(outDir = DEFAULT_OUT_DIR) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const metafile = await bundleHost({ outDir });
  const manifest = publishedManifest(metafile);
  writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  cpSync(schemaSource, path.join(outDir, 'schemas'), { recursive: true, filter: (from) => from === schemaSource || from.endsWith('.sql') });
  copyFileSync(path.join(packageDir, 'README.md'), path.join(outDir, 'README.md'));
  copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(outDir, 'LICENSE'));
  for (const file of readdirSync(packageDir).filter((name) => name.endsWith('.example.json'))) {
    copyFileSync(path.join(packageDir, file), path.join(outDir, file));
  }
  return { outDir, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outDir, manifest } = await buildPackage();
  console.log(`${manifest.name}@${manifest.version} staged in ${path.relative(process.cwd(), outDir) || '.'}`);
  console.log(`  ${readdirSync(path.join(outDir, 'schemas')).length} schema files`);
  console.log(`  dependencies: ${Object.entries(manifest.dependencies).map((entry) => entry.join('@')).join(', ')}`);
}
