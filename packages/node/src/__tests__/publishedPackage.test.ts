// @vitest-environment node
/**
 * Properties of the published package's build that nothing else would show
 * until a host was installed from it. `scripts/verify-package.mjs` proves the
 * installed result; this is the part that is cheap enough for every run.
 */
import { isBuiltin } from 'node:module';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { decide, GROUPS, groupStatus } from '../../../../scripts/npm-publish-status.mjs';
import { resolveClaudeBinary } from '../host/nodeHost.js';
import { bundleHost, PUBLISHED_NAME, publishedManifest } from '../../scripts/build-package.mjs';

type Metafile = Awaited<ReturnType<typeof bundleHost>>;
const OUT = 'packages/node/package-dist';

describe('published package build', () => {
  let metafile: Metafile;
  beforeAll(async () => { metafile = await bundleHost({ write: false }); });

  /** Everything an output loads: itself, its static imports and, with `dynamic`, what it can import later. */
  function closure(entry: string, dynamic = false): Set<string> {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const item of metafile.outputs[file]?.imports ?? []) {
        if (dynamic || item.kind !== 'dynamic-import') visit(item.path);
      }
    };
    visit(entry);
    return seen;
  }
  const outputOf = (source: string) => Object.entries(metafile.outputs).find(([, output]) => output.entryPoint === source)![0];
  /** The source files whose code is in these outputs. */
  const sourcesIn = (files: Set<string>) => [...files]
    .flatMap((file) => Object.entries(metafile.outputs[file]?.inputs ?? {}))
    .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
    .map(([source]) => source);
  const packagesIn = (files: Set<string>) => [...files].filter((file) => !(file in metafile.outputs) && !isBuiltin(file));

  it('runs the bridge with nothing but the bridge', () => {
    // It starts on every ssh connect and must be able to say the host is down
    // whatever is wrong with the agents or the database. So this is a list of
    // what it may load, not of what it may not.
    const allowed = [
      'packages/node/src/bin/nimbalyst-node.ts',
      'packages/node/src/config.ts',
      'packages/node/src/serve/sshBridge.ts',
      'packages/node/src/serve/localSocket.ts',
      'packages/runtime/src/sync/hostSession/pipe.ts',
      // One file of the protocol, not the package: its index names every protocol there is.
      'packages/collab-protocol/src/hostSession.ts',
    ];
    // The command's own static imports load first, then the bridge's chunk and anything it can load later.
    const loaded = new Set([
      ...closure(`${OUT}/dist/bin/nimbalyst-node.js`),
      ...closure(outputOf('packages/node/src/serve/sshBridge.ts'), true),
    ]);
    expect(sourcesIn(loaded).filter((source) => !allowed.some((entry) => source.startsWith(entry)))).toEqual([]);
    expect(packagesIn(loaded)).toEqual([]);
    // The same walk does see the database and the agents for a host.
    const host = closure(outputOf('packages/node/src/serve/startLocalHost.ts'));
    expect(packagesIn(host)).toContain('better-sqlite3');
    expect(sourcesIn(host)).toEqual(expect.arrayContaining([
      'packages/node/src/db/migrations.ts',
      'packages/runtime/src/ai/server/SessionManager.ts',
      'packages/runtime/src/ai/server/providers/ClaudeCodeProvider.ts',
    ]));
  });

  it('puts every file two folders below the package root', () => {
    // The version (`../../package.json`), the package root and the schemas are found from the running file.
    for (const file of Object.keys(metafile.outputs)) {
      expect(path.posix.resolve('/', path.posix.dirname(file), '../..'), file).toBe(`/${OUT}`);
    }
  });

  it('declares what it imports and what it resolves by name, and nothing private', () => {
    const { dependencies, optionalDependencies } = publishedManifest(metafile);
    const declared = Object.entries({ ...dependencies, ...optionalDependencies });
    expect(Object.keys(dependencies)).toEqual(expect.arrayContaining([
      ...new Set(packagesIn(new Set(Object.values(metafile.outputs).flatMap((output) => output.imports.map((item) => item.path))))),
    ]));
    // Resolved by name at run time, so no import would reveal a missing one.
    expect(dependencies).toHaveProperty('@openai/codex');
    expect(optionalDependencies).toHaveProperty('@anthropic-ai/claude-agent-sdk-linux-x64');
    expect(declared.filter(([name, version]) => name.startsWith('@nimbalyst/') || !/^\d+\.\d+\.\d+$/.test(version))).toEqual([]);
  });

  it('finds Claude on glibc Linux, musl Linux and macOS, by names it declares', () => {
    const { optionalDependencies } = publishedManifest(metafile);
    /** The names tried, in order, on a machine where only `installed` was installed. */
    const lookUp = (platform: NodeJS.Platform, arch: string, installed: string) => {
      const tried: string[] = [];
      const found = resolveClaudeBinary(platform, arch, (specifier) => {
        tried.push(specifier);
        return specifier === installed ? `/modules/${specifier}` : undefined;
      });
      for (const specifier of tried) expect(optionalDependencies).toHaveProperty([path.posix.dirname(specifier)]);
      return { tried, found };
    };
    const linux = '@anthropic-ai/claude-agent-sdk-linux-arm64/claude';
    const musl = '@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude';
    const mac = '@anthropic-ai/claude-agent-sdk-darwin-arm64/claude';
    expect(lookUp('linux', 'arm64', linux)).toEqual({ tried: [linux], found: `/modules/${linux}` });
    expect(lookUp('linux', 'arm64', musl)).toEqual({ tried: [linux, musl], found: `/modules/${musl}` });
    expect(lookUp('darwin', 'arm64', mac)).toEqual({ tried: [mac], found: `/modules/${mac}` });
    expect(lookUp('darwin', 'arm64', 'nothing')).toEqual({ tried: [mac], found: undefined });
  });

  it('needs a publish when only the lockfile moved a dependency', async () => {
    const current = publishedManifest(metafile);
    const statusAgainst = (published: object) => groupStatus('host', { view: () => published });

    // What npm has if the lockfile moved the Codex SDK, and Codex with it, after the last publish.
    const older = { ...current, dependencies: { ...current.dependencies, '@openai/codex': '0.177.0', '@openai/codex-sdk': '0.177.0' } };
    const moved = [
      `@openai/codex 0.177.0 to ${current.dependencies['@openai/codex']}`,
      `@openai/codex-sdk 0.177.0 to ${current.dependencies['@openai/codex-sdk']}`,
    ];
    expect(await statusAgainst(older)).toMatchObject({ status: 'bump+publish', moved });
    expect(await statusAgainst(current)).toMatchObject({ moved: [] });

    // With no watched file changed, the moved versions decide it on their own.
    const unchanged = { localVersions: ['0.1.0'], published: '0.1.0', changed: false };
    expect(decide({ ...unchanged, moved })).toMatchObject({ status: 'bump+publish', note: expect.stringContaining('@openai/codex-sdk') });
    expect(decide({ ...unchanged, moved: [] }).status).toBe('up to date');
  });

  it('is built only from files the publish check watches', () => {
    const { watch, publishedNames } = GROUPS.host;
    const unwatched = Object.keys(metafile.inputs)
      .filter((file) => !watch.some((entry) => file === entry || file.startsWith(`${entry}/`)));
    expect(unwatched).toEqual([]);
    expect(publishedNames['packages/node']).toBe(PUBLISHED_NAME);
  });
});
