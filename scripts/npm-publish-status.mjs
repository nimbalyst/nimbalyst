#!/usr/bin/env node
// Which npm packages this repo publishes need a new release, and why.
//
// For each release group it compares the local version with the registry and
// lists the commits (and uncommitted files) since the last publish that touch
// what the package is built from. The baseline is the published `gitHead` when
// npm recorded one, else the commit at the version's publish time (a hand
// `npm publish <tarball>` records no gitHead), which can be off by a commit.
//
// npm is run from the OS temp dir: inside this repo the root package.json's
// devEngines (pnpm only) makes every npm command fail.
//
//   node scripts/npm-publish-status.mjs [cli|sdk|host] [--json]

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Release groups. Packages in a group share one version and one workflow.
 * `watch` is everything the published files are built from; collab-client and
 * the runtime editor reach wiki-web through the prebuilt collab-bundle, so a
 * change there may not change wiki-web (it can over-report, never under-report).
 * `publishedNames` is for a package published under another name than its
 * workspace has. `generatedManifests` is for a package whose dependency versions
 * are worked out when it is built: it returns the package.json a build would
 * publish now, which is compared with the published one.
 */
export const GROUPS = {
  cli: {
    workflow: 'publish-cli.yml',
    packages: ['packages/cli', 'packages/wiki-web'],
    watch: [
      'packages/cli/src', 'packages/cli/scripts', 'packages/cli/package.json', 'packages/cli/README.md',
      'packages/local-wiki/src', 'packages/tracker-core/src', 'packages/collab-protocol/src',
      'packages/wiki-web/src', 'packages/wiki-web/index.html', 'packages/wiki-web/vite.config.ts', 'packages/wiki-web/package.json',
      'packages/collab-bundle/src', 'packages/collab-client/src', 'packages/runtime/src/editor',
    ],
  },
  sdk: {
    workflow: 'publish-extension-sdk.yml',
    packages: ['packages/extension-sdk'],
    watch: ['packages/extension-sdk/src', 'packages/extension-sdk/package.json', 'packages/extension-sdk/README.md', 'packages/extension-sdk/CHANGELOG.md'],
  },
  // Built from the private workspace package by packages/node/scripts/build-package.mjs.
  // publishedPackage.test.ts checks that every source file in the bundle is watched here.
  // Its dependency versions come from pnpm-lock.yaml. Watching that file would report
  // a publish for nearly every dependency change in the repository, so the
  // versions themselves are compared.
  host: {
    workflow: 'publish-node.yml',
    packages: ['packages/node'],
    publishedNames: { 'packages/node': '@nimbalyst/agent-host' },
    generatedManifests: {
      'packages/node': async () => {
        const { bundleHost, publishedManifest } = await import('../packages/node/scripts/build-package.mjs');
        return publishedManifest(await bundleHost({ write: false }));
      },
    },
    watch: [
      'packages/node/src', 'packages/node/scripts/build-package.mjs', 'packages/node/package.json', 'packages/node/README.md',
      'packages/node/*.example.json', 'packages/electron/src/main/database/sqlite/schemas', 'packages/collab-protocol/src',
      'packages/runtime/package.json', 'packages/runtime/src/ai', 'packages/runtime/src/auth', 'packages/runtime/src/core',
      'packages/runtime/src/electron', 'packages/runtime/src/host', 'packages/runtime/src/storage', 'packages/runtime/src/sync',
      'packages/runtime/src/utils',
    ],
  },
};

function run(cmd, args, options = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...options }).trimEnd();
  } catch {
    return null;
  }
}

function npmView(name) {
  const out = run('npm', ['view', name, '--json'], { cwd: tmpdir() });
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function compareVersions(a, b) {
  const pa = a.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/**
 * The release decision from the facts. `published` is the registry's latest
 * version or null; `changed` is whether anything watched moved since then, and
 * `moved` is what `movedDependencies` found.
 */
export function decide({ localVersions, published, changed, moved = [] }) {
  const versions = [...new Set(localVersions)];
  if (versions.length > 1) return { status: 'VERSIONS DIFFER', note: `the group must share one version; local has ${versions.join(', ')}` };
  const [local] = versions;
  if (published === null) return { status: 'never published', note: 'the first version is published by hand (see RELEASING.md)' };
  const order = compareVersions(local, published);
  if (order < 0) return { status: 'LOCAL BEHIND NPM', note: `local ${local} is older than published ${published}` };
  if (order > 0) return { status: 'publish (already bumped)', note: `local ${local}, npm ${published}` };
  const why = [changed && 'the source changed since', moved.length > 0 && `its dependencies moved since: ${moved.join(', ')}`].filter(Boolean);
  return why.length > 0 ? { status: 'bump+publish', note: `${local} is published and ${why.join('; ')}` } : { status: 'up to date', note: `${local}` };
}

/** Dependencies, optional ones included, whose versions differ between the manifest a build would publish and the published one. */
export function movedDependencies(generated, published) {
  const now = { ...generated.dependencies, ...generated.optionalDependencies };
  const then = { ...published.dependencies, ...published.optionalDependencies };
  return [...new Set([...Object.keys(then), ...Object.keys(now)])].sort()
    .filter((name) => now[name] !== then[name])
    .map((name) => `${name} ${then[name] ?? 'absent'} to ${now[name] ?? 'absent'}`);
}

function baselineCommit(meta, version) {
  if (meta?.gitHead && run('git', ['cat-file', '-e', `${meta.gitHead}^{commit}`], { cwd: REPO_ROOT }) !== null) {
    return { sha: meta.gitHead, how: 'published gitHead' };
  }
  const at = meta?.time?.[version];
  if (!at) return null;
  const sha = run('git', ['rev-list', '-1', `--before=${at}`, 'HEAD'], { cwd: REPO_ROOT });
  return sha ? { sha, how: `last commit before the publish time (${at}), estimated` } : null;
}

/** `view` stands in for the registry in tests. */
export async function groupStatus(key, { view = npmView } = {}) {
  const group = GROUPS[key];
  const pkgs = group.packages.map((dir) => {
    const json = JSON.parse(readFileSync(path.join(REPO_ROOT, dir, 'package.json'), 'utf8'));
    const name = group.publishedNames?.[dir] ?? json.name;
    const meta = view(name);
    return { dir, name, version: json.version, published: meta?.version ?? null, meta };
  });
  // The group's baseline: the oldest of its packages' last publishes, so nothing is missed.
  const lead = pkgs[0];
  const baseline = lead.published ? baselineCommit(lead.meta, lead.published) : null;
  const commits = baseline
    ? (run('git', ['log', '--oneline', `${baseline.sha}..HEAD`, '--', ...group.watch], { cwd: REPO_ROOT }) ?? '').split('\n').filter(Boolean)
    : [];
  const uncommitted = (run('git', ['status', '--porcelain', '--', ...group.watch], { cwd: REPO_ROOT }) ?? '').split('\n').filter(Boolean);
  const published = pkgs.every((p) => p.published) ? pkgs.map((p) => p.published).sort(compareVersions)[0] : null;
  const moved = [];
  for (const { dir, published: isPublished, meta } of pkgs) {
    const generate = group.generatedManifests?.[dir];
    if (generate && isPublished) moved.push(...movedDependencies(await generate(), meta));
  }
  const decision = decide({ localVersions: pkgs.map((p) => p.version), published, changed: commits.length > 0 || uncommitted.length > 0, moved });
  return {
    group: key,
    workflow: group.workflow,
    packages: pkgs.map(({ name, version, published: p }) => ({ name, local: version, npm: p })),
    baseline,
    commits,
    uncommitted,
    moved,
    ...decision,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const keys = args.filter((a) => !a.startsWith('--'));
  const results = await Promise.all((keys.length ? keys : Object.keys(GROUPS)).map((key) => {
    if (!GROUPS[key]) {
      console.error(`Unknown group '${key}'. Known: ${Object.keys(GROUPS).join(', ')}`);
      process.exit(2);
    }
    return groupStatus(key);
  }));
  if (args.includes('--json')) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const r of results) {
      console.log(`\n${r.group}: ${r.status} (${r.note})  [workflow ${r.workflow}]`);
      for (const p of r.packages) console.log(`  ${p.name}  local ${p.local}  npm ${p.npm ?? '-'}`);
      if (r.baseline) console.log(`  baseline ${r.baseline.sha.slice(0, 9)} (${r.baseline.how})`);
      if (r.commits.length) console.log(`  ${r.commits.length} commit(s) since:\n    ${r.commits.slice(0, 30).join('\n    ')}${r.commits.length > 30 ? '\n    ...' : ''}`);
      if (r.moved.length) console.log(`  dependency versions moved since:\n    ${r.moved.join('\n    ')}`);
      if (r.uncommitted.length) console.log(`  UNCOMMITTED:\n    ${r.uncommitted.join('\n    ')}`);
    }
  }
}
