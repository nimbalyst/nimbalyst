import { packageManager } from './package-manager.mjs';

// Shared by the reporter, pre-push reuse policy, and CI runner. An invocation
// with extra filters, projects, shards, or retries is never a full-suite result.
export const fullSuiteArgs = ['--run', '--reporter=dot', '--reporter=./scripts/vitest-run-log-reporter.mjs', '--silent=passed-only'];
export const fullSuiteInvocation = fullSuiteArgs.join(' ');
export const isFullSuiteInvocation = (argv) => argv.join(' ') === fullSuiteInvocation;

const workspaceDeps = [[packageManager, 'run', 'build:workspace-deps']];
// The production bundle build plus its size budgets. Not part of the
// collab-bundle typecheck, which would otherwise set the whole typecheck's wall
// clock (~15s of ~22s, 2026-10-18). Vitest needs its dist: docsUiStoreBinding
// imports the built docs-ui entry.
const bundleBuild = [[packageManager, '--filter', '@nimbalyst/collab-bundle', 'run', 'check:bundle']];
const preparedTypecheck = [
  [packageManager, '--dir', 'packages/extensions/nimbalyst-memory/engine', 'run', 'build'],
  [packageManager, 'run', 'typecheck'],
];
export const tasks = {
  // Runtime declarations and the memory engine are prerequisites of discovered
  // workspace typechecks. Both the hook and CI use this inventory.
  'workspace-deps': workspaceDeps,
  'bundle-build': bundleBuild,
  typecheck: [
    ...workspaceDeps,
    [packageManager, '--filter', '@nimbalyst/runtime', 'run', 'build', '--logLevel', 'warn'],
    ...bundleBuild,
    ...preparedTypecheck,
  ],
  'typecheck-ready': preparedTypecheck,
  scripts: [
    ['node', '--test', '--test-reporter=dot', 'scripts/__tests__/*.test.mjs',
      'packages/electron/scripts/__tests__/*.test.mjs'],
    ['node', 'scripts/check-ui-invariants.mjs'],
    ['node', 'scripts/check-native-dialogs.mjs'],
    ['node', 'scripts/check-session-archive-writes.mjs'],
  ],
  sandbox: [[packageManager, 'run', 'test:cloudflare-sandbox']],
  'unit-build': [...workspaceDeps, ...bundleBuild],
  unit: [[packageManager, 'run', 'test:prepush']],
  transcript: [[packageManager, 'run', 'ios:build:transcript']],
};

// Deliberately small allowlist. Markdown under packages, .claude, or general
// docs can be fixtures, bundled prompts, or checked architectural contracts.
export function classifyChanges(files) {
  const docsOnly = files.length > 0 && files.every(file => ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'LICENSE'].includes(file));
  // Sandbox reads its package, container pins, protocol/runtime/node sources,
  // and root tooling. Only proven renderer-only edits bypass its extra gate.
  const rendererOnly = files.length > 0 && files.every(file =>
    /^packages\/electron\/src\/renderer\/.*\.(tsx?|css)$/.test(file));
  return { docsOnly, sandbox: !docsOnly && !rendererOnly };
}
