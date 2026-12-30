/**
 * PR Review golden-path E2E (issue #307, Phase I).
 *
 * Stubs the GitHub CLI via NIMBALYST_GH_PATH (see e2e/_fixtures/mock-gh) so
 * the panel can be exercised without a GitHub account or network. The test
 * workspace has a github.com origin, which is what makes the PR-review gutter
 * button appear.
 *
 * Covered: gutter button -> pr-review mode -> PR #42 row -> detail panel
 * (Conversation) -> "Open in Worktree" action present, and the message it
 * shows when the pull request cannot be fetched.
 *
 * NOT covered here: actually creating the worktree (needs a fetchable origin
 * with a pull/N/head ref); the handler logic is exercised separately.
 *
 * Run (dev server must be up on :5273):
 *   npx playwright test e2e/pr-review/pr-review-golden-path.spec.ts --max-failures=1
 */

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { launchElectronApp, createTempWorkspace, TEST_TIMEOUTS } from '../helpers';
import { dismissAPIKeyDialog, waitForWorkspaceReady } from '../utils/testHelpers';
import * as fs from 'fs/promises';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  assertGitSandbox,
  FIXTURE_IDENTITY_ARGS,
  gitSandboxEnv,
  sandboxProcessGitEnv,
} from '../../src/main/services/testSupport/gitTestSandbox';

const MOCK_GH = path.resolve(__dirname, '../_fixtures/mock-gh/mock-gh.mjs');

/** Runs git in the scratch workspace, refusing if git resolves to any other repository. */
function git(repo: string, ...args: string[]): string {
  assertGitSandbox(repo);
  return execFileSync('git', args, { cwd: repo, env: gitSandboxEnv(), encoding: 'utf8', stdio: 'pipe' });
}

/** The GIT_* variables for the app: no global or system configuration, no discovery above the temp folder. */
function sandboxGitVariables(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(gitSandboxEnv()).filter((entry): entry is [string, string] =>
      entry[0].startsWith('GIT_') && entry[1] !== undefined),
  );
}

test.describe('PR review golden path', () => {
  test.describe.configure({ mode: 'serial' });

  let electronApp: ElectronApplication;
  let page: Page;
  let workspaceDir: string;
  // Git writes a trace into this folder if it can see the global configuration
  // or an inherited GIT_* variable set below. Staying empty shows that for the
  // spec's own git calls and the app's pull request fetch. It does not cover
  // every process the app starts: startup shell detection sources the user's
  // profile with only HOME set, so git run from there would leave no trace.
  let gitTraceDir: string;
  let restoreGitEnv: (() => void) | undefined;
  const { XDG_CONFIG_HOME: savedXdg, GIT_TRACE2_EVENT: savedTrace } = process.env;

  test.beforeAll(async () => {
    gitTraceDir = await createTempWorkspace();
    const xdgConfig = path.join(gitTraceDir, 'xdg');
    await fs.mkdir(path.join(xdgConfig, 'git'), { recursive: true });
    await fs.writeFile(
      path.join(xdgConfig, 'git', 'config'),
      `[trace2]\n\tnormalTarget = ${JSON.stringify(path.join(gitTraceDir, 'global-config.trace'))}\n`,
      'utf8',
    );
    process.env.XDG_CONFIG_HOME = xdgConfig;
    process.env.GIT_TRACE2_EVENT = path.join(gitTraceDir, 'inherited-env.trace');
    // The launcher passes process.env on to the app, so the inherited GIT_*
    // variables have to be gone from there too.
    restoreGitEnv = sandboxProcessGitEnv();

    workspaceDir = await createTempWorkspace();
    execFileSync('git', ['init', '--quiet', workspaceDir], { env: gitSandboxEnv(), stdio: 'pipe' });
    // The github.com origin is what gates the PR-review gutter button.
    git(workspaceDir, 'remote', 'add', 'origin', 'git@github.com:nimbalyst/test.git');
    await fs.writeFile(path.join(workspaceDir, 'README.md'), '# Test\n', 'utf8');
    git(workspaceDir, 'add', '.');
    git(workspaceDir, ...FIXTURE_IDENTITY_ARGS, 'commit', '-m', 'init');

    electronApp = await launchElectronApp({
      workspace: workspaceDir,
      env: { NIMBALYST_GH_PATH: MOCK_GH, ...sandboxGitVariables() },
    });
    page = await electronApp.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await dismissAPIKeyDialog(page);
    await waitForWorkspaceReady(page);
  });

  test.afterAll(async () => {
    if (electronApp) await electronApp.close();
    restoreGitEnv?.();
    for (const [key, value] of [['XDG_CONFIG_HOME', savedXdg], ['GIT_TRACE2_EVENT', savedTrace]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (workspaceDir) await fs.rm(workspaceDir, { recursive: true, force: true });
    if (gitTraceDir) await fs.rm(gitTraceDir, { recursive: true, force: true });
  });

  test('shows the PR-review gutter button and opens the mode', async () => {
    const button = page.locator('[data-testid="pr-review-mode-button"]');
    await expect(button).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
    await button.click();
    await expect(page.locator('[data-testid="pr-list"]')).toBeVisible({
      timeout: TEST_TIMEOUTS.TAB_SWITCH,
    });
  });

  test('lists PR #42 and opens its detail', async () => {
    const row = page.locator('[data-testid="pr-row"][data-pr-number="42"]');
    await expect(row).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
    await expect(row).toContainText('Add the answer to everything');

    await row.click();

    const detail = page.locator('[data-testid="pr-detail"]');
    await expect(detail).toBeVisible({ timeout: TEST_TIMEOUTS.TAB_SWITCH });
    await expect(detail).toContainText('Add the answer to everything');

    // Conversation tab is the default and should render the PR body.
    await expect(page.locator('[data-testid="pr-conversation-tab"]')).toBeVisible({
      timeout: TEST_TIMEOUTS.TAB_SWITCH,
    });

    // The worktree action is wired (Phase H) and present in the header.
    await expect(page.locator('[data-testid="pr-open-in-worktree"]')).toBeVisible();
  });

  test('switches to the Files Changed tab and renders a diff', async () => {
    await page.locator('[data-testid="pr-tab-files"]').click();
    await expect(page.locator('[data-testid="pr-files-tab"]')).toBeVisible({
      timeout: TEST_TIMEOUTS.TAB_SWITCH,
    });
    // The mock returns one changed file; the Monaco diff viewer should mount.
    await expect(page.locator('[data-testid="pr-files-tab"] .monaco-diff-viewer')).toBeVisible({
      timeout: TEST_TIMEOUTS.EDITOR_LOAD,
    });
  });

  test('uses theme colors without Prism backgrounds in the collapsed diff', async () => {
    await page.locator('[data-testid="pr-files-mode-patch"]').click();

    const operator = page.locator('.pr-diff-view .token.operator').first();
    await expect(operator).toBeVisible({ timeout: TEST_TIMEOUTS.EDITOR_LOAD });
    await expect(operator).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

    const colors = await operator.evaluate((element) => {
      const themeProbe = document.createElement('span');
      themeProbe.style.color = 'var(--nim-code-operator)';
      document.body.appendChild(themeProbe);
      const theme = getComputedStyle(themeProbe).color;
      themeProbe.remove();
      return {
        operator: getComputedStyle(element).color,
        theme,
      };
    });
    expect(colors.operator).toBe(colors.theme);
  });

  test('says why a pull request cannot be opened in a worktree, without git output', async () => {
    const open = page.locator('[data-testid="pr-open-in-worktree"]');

    // The panel read the list from origin; it now points at another repository.
    git(workspaceDir, 'remote', 'set-url', 'origin', 'https://github.com/nimbalyst/other.git');
    await open.click();
    await expect(page.getByText('Git remote "origin" no longer points at nimbalyst/test.')).toBeVisible({
      timeout: TEST_TIMEOUTS.TAB_SWITCH,
    });

    // Same repository, but the fetch fails and git quotes the URL.
    git(workspaceDir, 'remote', 'set-url', 'origin', 'https://example.invalid/nimbalyst/test.git?access_token=SYNTHETIC_MARKER');
    await open.click();
    await expect(page.getByText('Could not open this pull request in a worktree. Check your git remote connection')).toBeVisible({
      timeout: TEST_TIMEOUTS.EDITOR_LOAD,
    });
    await expect(page.locator('body')).not.toContainText('SYNTHETIC_MARKER');
    expect(git(workspaceDir, 'branch', '--list', 'pr-*')).toBe('');
    expect(await fs.readdir(gitTraceDir)).toEqual(['xdg']);
  });
});
