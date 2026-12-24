// @vitest-environment node
/**
 * The Dashboards examples and collectors ship next to the extension's claude-plugin
 * in a packaged app; their tests, fixtures and shims do not. This runs electron-builder's
 * own matcher for the real `build.extraResources` entry and builder-util's `walk`, which
 * is what `copyDir` uses when packaging.
 *
 * Generated output (dist/) does not exist on a fresh checkout or in CI's unit job, so the
 * exact shipped set is checked against a temporary fixture tree through the same entry,
 * with only its `from` pointed at the fixture. The real tree is checked for committed files.
 */
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getFileMatchers } from 'app-builder-lib/out/fileMatcher';
import { walk } from 'builder-util/out/fs';

const ELECTRON = resolve(__dirname, '../../../..');
const EXTENSIONS = resolve(ELECTRON, '../extensions');
const config = JSON.parse(readFileSync(join(ELECTRON, 'package.json'), 'utf8')).build;

/** The real extraResources entry that copies ../extensions, optionally pointed elsewhere. */
function extensionsFilter(from = EXTENSIONS) {
  const entry = config.extraResources.find((item: { from?: string }) => typeof item === 'object' && item.from === '../extensions');
  if (!entry) throw new Error('No extraResources entry copies ../extensions');
  const matchers = getFileMatchers({ ...config, extraResources: [{ ...entry, from: relative(ELECTRON, from) }] }, 'extraResources', '/resources', {
    macroExpander: pattern => pattern,
    customBuildOptions: {},
    globalOutDir: join(ELECTRON, 'release'),
    defaultSrc: ELECTRON,
  }) ?? [];
  const matcher = matchers.find(item => item.from === from);
  if (!matcher) throw new Error('matcher not built');
  return matcher.createFilter();
}

async function shipped(root: string, extension: string): Promise<string[]> {
  const base = join(root, extension);
  const files = await walk(base, extensionsFilter(root));
  return files.map(file => relative(base, file).split(sep).join('/')).sort();
}

let fixture = '';
const DASHBOARD_FILES = [
  'manifest.json', 'package.json', 'tsconfig.json', 'vite.config.ts', 'vitest.config.ts',
  'dist/index.js', 'dist/backend.js', 'dist/style.css',
  'claude-plugin/.claude-plugin/plugin.json', 'claude-plugin/skills/dashboard/SKILL.md',
  'samples/maintainer.dashboard.html', 'samples/pr-queue.dashboard.html', 'samples/browser-check.mjs',
  'samples/fixtures/reviews.json', 'samples/fixtures/build-sample-reports.mjs', 'samples/__tests__/page.test.ts',
  'collectors/README.md', 'collectors/github-reviews.mjs', 'collectors/lib/report.mjs',
  'collectors/test/github-reviews.test.mjs', 'collectors/test/bin/gh', 'collectors/test/fixtures/gh/pr-open.json',
  'src/index.tsx', 'src/backend/readReport.ts', 'node_modules/dep/index.js',
];

beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'dashboard-packaging-'));
  const files = [...DASHBOARD_FILES.map(file => `dashboards/${file}`),
    'animation/manifest.json', 'animation/dist/index.js', 'animation/samples/demo.anim.json', 'animation/collectors/x.mjs'];
  for (const file of files) {
    await mkdir(dirname(join(fixture, file)), { recursive: true });
    await writeFile(join(fixture, file), 'x');
  }
});
afterAll(async () => {
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

it('ships exactly the runtime, plugin, examples and collectors of the dashboards extension', async () => {
  expect(await shipped(fixture, 'dashboards')).toEqual([
    'claude-plugin/.claude-plugin/plugin.json',
    'claude-plugin/skills/dashboard/SKILL.md',
    'collectors/README.md',
    'collectors/github-reviews.mjs',
    'collectors/lib/report.mjs',
    'dist/backend.js',
    'dist/index.js',
    'dist/style.css',
    'manifest.json',
    'package.json',
    'samples/maintainer.dashboard.html',
    'samples/pr-queue.dashboard.html',
  ]);
  // Another extension keeps shipping only its runtime files.
  expect(await shipped(fixture, 'animation')).toEqual(['dist/index.js', 'manifest.json']);
});

it('ships the committed examples, collectors and skill from the real tree', async () => {
  const files = await shipped(EXTENSIONS, 'dashboards');
  expect(files).toEqual(expect.arrayContaining([
    'manifest.json',
    'package.json',
    'claude-plugin/.claude-plugin/plugin.json',
    'claude-plugin/skills/dashboard/SKILL.md',
    'samples/pr-queue.dashboard.html',
    'samples/maintainer.dashboard.html',
    'collectors/README.md',
    'collectors/github-reviews.mjs',
    'collectors/lib/report.mjs',
  ]));
  for (const file of files.filter(item => !item.startsWith('dist/'))) {
    expect(file, file).toMatch(/^(manifest\.json|package\.json|claude-plugin\/.+|samples\/[^/]+\.dashboard\.html|collectors\/[^/]+\.mjs|collectors\/lib\/[^/]+\.mjs|collectors\/README\.md)$/);
  }
});
