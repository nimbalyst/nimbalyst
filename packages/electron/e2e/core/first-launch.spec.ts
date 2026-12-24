/**
 * First launch: the path a new user takes.
 *
 * Launched with no --workspace and a fresh userData dir, so the app starts the
 * way it does for a new install: one window with no project, showing the start
 * page. Opening a folder from there turns that same window into the project.
 *
 * permissionMode 'none' leaves the opened folder never-configured, which is
 * what a new user's folder is (an explicit record would be a user choice).
 *
 * First-run completion (onboarding_completed) is skipped under PLAYWRIGHT and
 * is not observed here.
 */

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import * as fs from 'fs/promises';
import * as path from 'path';
import { launchElectronApp, createTempWorkspace, TEST_TIMEOUTS } from '../helpers';
import { PLAYWRIGHT_TEST_SELECTORS } from '../utils/testHelpers';

test.describe.configure({ mode: 'serial' });

let electronApp: ElectronApplication;
let page: Page;
let projectDir: string;
let profileRoot: string;

async function windowCount(): Promise<number> {
  return electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length
  );
}

test.beforeAll(async () => {
  projectDir = await createTempWorkspace();
  await fs.writeFile(path.join(projectDir, 'README.md'), '# My project\n', 'utf8');

  // A brand-new profile. NIMBALYST_USER_DATA_DIR alone does not isolate the app
  // settings store (it lands in the shared Electron appData folder and keeps
  // onboarding-completed and recents from earlier runs), so set userData and
  // appData before main loads, as project-rail-new-window.spec.ts does.
  profileRoot = await createTempWorkspace();
  const electronRoot = path.resolve(__dirname, '../..');
  const mainPath = process.env.NIMBALYST_E2E_MAIN_PATH ?? path.join(electronRoot, 'out/main/index.js');
  const launcher = path.join(profileRoot, 'launch.cjs');
  await fs.writeFile(launcher, `
    const { app } = require('electron');
    app.setPath('userData', ${JSON.stringify(path.join(profileRoot, 'profile'))});
    app.setPath('appData', ${JSON.stringify(profileRoot)});
    app.setAppPath(${JSON.stringify(electronRoot)});
    require(${JSON.stringify(mainPath)});
  `);

  electronApp = await launchElectronApp({
    mainPath: launcher,
    permissionMode: 'none',
    env: { NIMBALYST_USER_DATA_DIR: path.join(profileRoot, 'profile') },
  });
  page = await electronApp.firstWindow();
  await page.waitForLoadState('domcontentloaded');
});

test.afterAll(async () => {
  await electronApp?.close();
  await fs.rm(projectDir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(profileRoot, { recursive: true, force: true }).catch(() => {});
});

test('no project: one window with the start page, Open a folder, and setup with Developer preselected', async () => {
  const startPage = page.getByTestId('start-page');
  await expect(startPage).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
  expect(await windowCount()).toBe(1);

  await expect(startPage.getByRole('button', { name: 'Open a folder' })).toBeVisible();

  const setup = startPage.getByRole('radiogroup', { name: 'Choose a mode' });
  await expect(setup).toBeVisible();
  await expect(setup.getByRole('radio', { name: /^Developer/ })).toBeChecked();
  await expect(setup.getByRole('radio', { name: /^Standard/ })).not.toBeChecked();
});

test('More agents on the start page opens the real Settings in this window, application scope, and Back returns to the start page', async () => {
  const startPage = page.getByTestId('start-page');
  await startPage.getByTestId('agent-readiness-more-agents').click();

  const settings = page.locator(PLAYWRIGHT_TEST_SELECTORS.settingsView);
  await expect(settings).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
  await expect(startPage).toHaveCount(0);
  expect(await windowCount()).toBe(1);

  // Application scope is the selected tab (its only state marker is the
  // primary-colour class); Project is unavailable without a project.
  await expect(settings.getByTestId('settings-scope-application')).toHaveClass(/bg-\[var\(--nim-primary\)\]/);
  await expect(settings.getByTestId('settings-scope-project')).toBeDisabled();
  // The category "More agents" asks for (Claude Agent) rendered its real panel.
  await expect(settings.getByRole('main').getByRole('heading', { name: 'Claude Agent', level: 3 })).toBeVisible();

  await page.getByRole('button', { name: 'Back to projects' }).click();
  await expect(startPage).toBeVisible();
  await expect(settings).toHaveCount(0);
});

test('opening a folder from the start page turns the same window into the project, in Agent mode with a new session open', async () => {
  // Answer the native folder picker; the click below goes through the start
  // page's real "Open a folder" path (workspace-manager:open-folder-dialog).
  await electronApp.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, projectDir);

  const windowIdBefore = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.id);

  await page.getByTestId('start-page').getByRole('button', { name: 'Open a folder' }).click();

  // A project with no sessions opens the ordinary session view, not a screen of its own.
  await expect(page.getByTestId('agent-mode-chat-input')).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
  await expect(page.locator('.agent-mode-empty')).toHaveCount(0);
  await expect(page.locator(PLAYWRIGHT_TEST_SELECTORS.agentModeButton)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('start-page')).toHaveCount(0);

  // Same window, no second one.
  expect(await windowCount()).toBe(1);
  expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.id)).toBe(windowIdBefore);
  await expect.poll(() => page.evaluate(() => window.electronAPI.getInitialState()))
    .toMatchObject({ mode: 'workspace', workspacePath: projectDir });
});

test('a never-configured folder gets Agent-verified by default and a notice that leaves the composer free', async () => {
  // Default trust was applied as the default, not as a user choice.
  await expect.poll(() => page.evaluate(
    (folder) => window.electronAPI.invoke('permissions:getTrustState', folder),
    projectDir
  ), { timeout: 5000 }).toMatchObject({
    permissionMode: 'bypass-all',
    allowAllUsesClassifier: true,
    trustSource: 'default',
    hasOwnConfiguration: false,
  });

  const notice = page.locator(PLAYWRIGHT_TEST_SELECTORS.trustNotice);
  await expect(notice).toBeVisible({ timeout: 5000 });
  await expect(notice).toHaveAttribute('data-kind', 'default_applied');

  // The notice is not a modal and does not cover the composer: the new
  // session's input takes a click and typing while it shows.
  const input = page.getByTestId('agent-mode-chat-input');
  await input.click();
  await page.keyboard.type('Summarize this project');
  await expect(input).toHaveValue('Summarize this project');
  await expect(notice).toBeVisible();
});

test('a send from the launch popup in a folder with its own .mcp.json is held: needs_click notice on top, draft kept after dismiss', async () => {
  // Never configured, but ships its own MCP config: no automatic default, so
  // the first send is held until the user chooses.
  const mcpProject = await createTempWorkspace();
  await fs.writeFile(path.join(mcpProject, '.mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
  await fs.writeFile(path.join(mcpProject, 'README.md'), '# MCP project\n', 'utf8');

  try {
    // A project window is open, so this opens a second window.
    const opened = electronApp.waitForEvent('window');
    await page.evaluate((folder) => window.electronAPI.invoke('workspace-manager:open-workspace', folder), mcpProject);
    const mcpPage = await opened;
    await mcpPage.waitForLoadState('domcontentloaded');
    await expect(mcpPage.getByTestId('agent-mode-chat-input')).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });

    // Open the launch popup through the menu's IPC (File > New Session...).
    const mcpWindow = await electronApp.browserWindow(mcpPage);
    await mcpWindow.evaluate((win) => win.webContents.send('session-launch-popup-open'));
    const popupInput = mcpPage.getByTestId('session-launch-popup-input');
    await expect(popupInput).toBeVisible({ timeout: 5000 });

    const draft = 'Explain the MCP servers in this repo';
    await popupInput.fill(draft);
    await popupInput.press('Enter');

    const notice = mcpPage.locator(PLAYWRIGHT_TEST_SELECTORS.trustNotice);
    await expect(notice).toBeVisible({ timeout: 5000 });
    await expect(notice).toHaveAttribute('data-kind', 'needs_click');

    // The confirm button is on top at its own centre (not covered by the popup).
    const confirm = notice.locator(PLAYWRIGHT_TEST_SELECTORS.trustNoticeConfirm);
    const box = await confirm.boundingBox();
    expect(box).not.toBeNull();
    const confirmIsHit = await mcpPage.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return !!hit?.closest('[data-testid="project-trust-notice-confirm"]');
    }, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
    expect(confirmIsHit).toBe(true);

    // The send was held, not dropped: the popup is still open with the draft.
    await expect(popupInput).toBeVisible();
    await expect(popupInput).toHaveValue(draft);

    // Dismissing the notice cancels the held send but keeps the draft.
    await notice.locator(PLAYWRIGHT_TEST_SELECTORS.trustNoticeDismiss).click();
    await expect(notice).not.toBeVisible({ timeout: 3000 });
    await expect(popupInput).toBeVisible();
    await expect(popupInput).toHaveValue(draft);
  } finally {
    await fs.rm(mcpProject, { recursive: true, force: true }).catch(() => {});
  }
});
