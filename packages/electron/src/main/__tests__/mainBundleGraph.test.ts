// @vitest-environment node
/**
 * `guard-main-bundle-graph` in electron.vite.config.ts fails the main build
 * when renderer/editor modules enter its graph, but that build first runs at
 * `pnpm run dev` or `/restart`. A main-process import of
 * `@nimbalyst/runtime/editor/plugins/DecisionPlugin/decisionFence` was
 * committed with the suite green and then blocked a restart. This walks the
 * same entries through the same aliases with esbuild (well under a second) and
 * applies the same zero-budget policy, so the gate fails first.
 *
 * Third-party packages are left external: their specifiers are checked
 * against the policy (react-dom, @lexical/*, prismjs) but their internals are
 * not walked. Workspace packages without an alias are followed.
 */
import { build, type Plugin } from 'esbuild';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findMainBundleGraphViolations } from '../../../../../scripts/main-bundle-graph-policy.mjs';
import { mainProcessAliases, mainProcessEntries } from '../../../scripts/mainProcessGraph';

const electronDir = resolve(__dirname, '../../..');
const repoRoot = resolve(electronDir, '../..');

function aliasTarget(specifier: string): string | null {
  for (const { find, replacement } of mainProcessAliases(electronDir)) {
    if (typeof find === 'string') {
      // Vite string aliases match the specifier or any subpath of it.
      if (specifier === find || specifier.startsWith(`${find}/`)) {
        return replacement + specifier.slice(find.length);
      }
    } else if (find.test(specifier)) {
      return specifier.replace(find, replacement);
    }
  }
  return null;
}

async function mainGraphModuleIds(entryPoints: string[], stdin?: string): Promise<string[]> {
  const externals = new Set<string>();
  const viteResolution: Plugin = {
    name: 'vite-main-resolution',
    setup(pluginBuild) {
      // `?raw` / `?url` are Vite asset imports, not modules.
      pluginBuild.onResolve({ filter: /\?/ }, (args) => ({ path: args.path, external: true }));
      pluginBuild.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData?.aliased) return null;
        const target = aliasTarget(args.path);
        if (target) {
          const resolved = await pluginBuild.resolve(target, {
            kind: args.kind,
            resolveDir: args.resolveDir,
            pluginData: { aliased: true },
          });
          return resolved.errors.length > 0 ? { errors: resolved.errors } : { path: resolved.path };
        }
        if (args.path.startsWith('@nimbalyst/')) return null;
        externals.add(args.path);
        return { path: args.path, external: true };
      });
    },
  };
  const result = await build({
    entryPoints,
    stdin: stdin ? { contents: stdin, resolveDir: resolve(electronDir, 'src/main'), loader: 'ts' } : undefined,
    absWorkingDir: repoRoot,
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    outdir: resolve(repoRoot, 'temptests/main-bundle-graph-out'),
    logLevel: 'silent',
    loader: { '.sql': 'text', '.md': 'text' },
    plugins: [viteResolution],
  });
  return [
    ...Object.keys(result.metafile.inputs).map((input) => resolve(repoRoot, input)),
    ...[...externals].map((specifier) => `node_modules/${specifier}`),
  ];
}

describe('Electron main bundle graph', () => {
  it('stays within the zero budgets for renderer/editor modules', async () => {
    const moduleIds = await mainGraphModuleIds(Object.values(mainProcessEntries(electronDir)));
    // A walk that resolved nothing would pass vacuously.
    expect(moduleIds.length).toBeGreaterThan(500);
    expect(findMainBundleGraphViolations(moduleIds)).toEqual([]);
  });

  it('follows runtime subpath aliases into editor source', async () => {
    const moduleIds = await mainGraphModuleIds(
      [],
      "export * from '@nimbalyst/runtime/editor/EditorConfig';",
    );
    expect(findMainBundleGraphViolations(moduleIds).map(({ name }) => name)).toContain('runtime/src/editor');
  });
});
