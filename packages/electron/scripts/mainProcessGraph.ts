/**
 * The Electron main process's Rollup entries and resolve aliases, shared by
 * `electron.vite.config.ts` and `src/main/__tests__/mainBundleGraph.test.ts`.
 *
 * The config's `guard-main-bundle-graph` plugin fails the main build when
 * renderer/editor modules enter the graph, but that build first runs at
 * `pnpm run dev` or `/restart`. The test walks the same entries through the
 * same aliases so the gate catches a bad import before the dev loop does.
 * Keeping both on this one list is what makes the test mean anything.
 */
import { resolve } from 'node:path';

export interface MainProcessAlias {
  find: string | RegExp;
  replacement: string;
}

/**
 * `@nimbalyst/extension-sdk` is not a declared dependency of this package, so a
 * subpath import would otherwise resolve through the workspace symlink into
 * `dist/` and silently serve a stale build. Point the subpaths this app imports
 * at source, matching what tsconfig's `paths` already typechecks against.
 */
export function extensionSdkSourceSubpaths(electronDir: string): MainProcessAlias[] {
  const extensionSdkSrcDir = resolve(electronDir, '../extension-sdk/src');
  return [
    { find: /^@nimbalyst\/extension-sdk\/git-operation-log$/, replacement: resolve(extensionSdkSrcDir, 'gitOperationLog.ts') },
    // Main-process code imports the narrow entry by name so unit tests, which
    // resolve the bare specifier to the full SDK barrel, skip its React side.
    { find: /^@nimbalyst\/extension-sdk\/electronMain$/, replacement: resolve(extensionSdkSrcDir, 'electronMain.ts') },
  ];
}

export function mainProcessAliases(electronDir: string): MainProcessAlias[] {
  const runtimeSrcDir = resolve(electronDir, '../runtime/src');
  return [
    // Keep Electron main off the public runtime barrel. In development,
    // watching that barrel's renderer/editor/extension-loader modules
    // restarted Electron and reloaded every workspace window even when no
    // main-process runtime value had changed.
    { find: /^@nimbalyst\/runtime$/, replacement: resolve(runtimeSrcDir, 'electronMain.ts') },
    // Explicit subpath imports still resolve straight to runtime source.
    { find: '@nimbalyst/runtime', replacement: runtimeSrcDir },
    { find: '@nimbalyst/tracker-core', replacement: resolve(electronDir, '../tracker-core/src') },
    { find: '@nimbalyst/tracker-schema', replacement: resolve(electronDir, '../tracker-schema/src') },
    { find: '@nimbalyst/tracker-engine', replacement: resolve(electronDir, '../tracker-engine/src') },
    { find: '@nimbalyst/collab-protocol', replacement: resolve(electronDir, '../collab-protocol/src') },
    // The Local wiki library, from source like the other workspace packages.
    { find: /^@nimbalyst\/local-wiki$/, replacement: resolve(electronDir, '../local-wiki/src/index.ts') },
    // The public SDK barrel includes renderer hooks which import the public
    // runtime barrel. Main only needs validation and protocol helpers.
    { find: /^@nimbalyst\/extension-sdk$/, replacement: resolve(electronDir, '../extension-sdk/src/electronMain.ts') },
    ...extensionSdkSourceSubpaths(electronDir),
  ];
}

export function mainProcessEntries(electronDir: string): Record<string, string> {
  return {
    // Use bootstrap.ts as entry point to handle user-data-dir before any imports
    index: resolve(electronDir, 'src/main/bootstrap.ts'),
    // Backend bootstrap for privileged extension modules. Loaded by
    // utilityProcess.fork() and worker_threads.Worker() at runtime;
    // it MUST be a standalone entry, not pulled into the main chunk.
    extensionBackendBootstrap: resolve(electronDir, 'src/main/extensions/extensionBackendBootstrap.ts'),
    // The git runner utility process (services/git/gitRunnerService.ts).
    // A standalone entry for the same reason.
    gitRunner: resolve(electronDir, 'src/main/services/git/gitRunnerEntry.ts'),
  };
}
