/**
 * A binary file opened from a transcript link or the file tree gets the
 * "Cannot Open File" warning, not a text tab of replacement characters that a
 * save would write back over it. Text files beside it still open.
 */

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import * as fs from 'fs/promises';
import * as path from 'path';
import { launchElectronApp, createTempWorkspace, waitForAppReady } from '../helpers';
import {
  createTestSession,
  insertUserPrompt,
  insertAssistantText,
  cleanupTestSessions,
} from '../utils/interactivePromptTestHelpers';
import { switchToAgentMode, switchToFilesMode, PLAYWRIGHT_TEST_SELECTORS } from '../utils/testHelpers';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const VISIBLE_TIMEOUT = 10_000;
const BINARY_WARNING = (name: string) => `Cannot open ${name}. It is a binary file, which Nimbalyst cannot show as text.`;

let electronApp: ElectronApplication;
let page: Page;
let workspacePath: string;

/** 4 KB with 16 NUL bytes spread through it, like the review's `.bin`. */
function binaryBytes(): Buffer {
  const bytes = Buffer.alloc(4096);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) % 256;
  return bytes;
}

test.beforeAll(async () => {
  workspacePath = await createTempWorkspace();
  await fs.writeFile(path.join(workspacePath, 'link-blob.bin'), binaryBytes());
  await fs.writeFile(path.join(workspacePath, 'tree-blob.bin'), binaryBytes());
  await fs.writeFile(path.join(workspacePath, 'link-notes.md'), '# Link notes\n\nnaïve café — 日本語\n', 'utf8');
  await fs.writeFile(path.join(workspacePath, 'tree-notes.md'), '# Tree notes\n\nrésumé — 日本語\n', 'utf8');

  electronApp = await launchElectronApp({
    workspace: workspacePath,
    permissionMode: 'allow-all',
    env: { PLAYWRIGHT_TEST: 'true' },
  });
  page = await electronApp.firstWindow();
  await waitForAppReady(page, 60_000);
});

test.afterAll(async () => {
  if (page) await cleanupTestSessions(page, workspacePath).catch(() => undefined);
  await electronApp?.close();
  await fs.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
});

test('a transcript link to a binary file warns instead of opening a text tab', async () => {
  const sessionId = await createTestSession(page, workspacePath, { title: 'Binary link' });
  await insertUserPrompt(page, sessionId, 'Links please');
  await insertAssistantText(page, sessionId, [
    'Files:',
    '',
    `- [BIN-LINK](${path.join(workspacePath, 'link-blob.bin')})`,
    `- [TEXT-LINK](${path.join(workspacePath, 'link-notes.md')})`,
    '',
  ].join('\n'));

  await switchToAgentMode(page);
  const sessionItem = page.locator(`#session-list-item-${sessionId}`);
  await expect(sessionItem).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await sessionItem.click();
  const assistant = page.locator('.rich-transcript-message.assistant').last();
  await expect(assistant).toContainText('TEXT-LINK', { timeout: VISIBLE_TIMEOUT });
  const workstreamTab = (name: string) => page.locator('.workstream-editor-tabs .tab-title', { hasText: name });

  await assistant.locator('a', { hasText: 'BIN-LINK' }).click();
  const toast = page.locator('.error-toast', { hasText: BINARY_WARNING('link-blob.bin') });
  await expect(toast).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await expect(toast).toContainText('Cannot Open File');
  await page.waitForTimeout(1000);
  await expect(workstreamTab('link-blob.bin')).toHaveCount(0);

  // Control: the same transcript opens a UTF-8 text file with its characters intact.
  await assistant.locator('a', { hasText: 'TEXT-LINK' }).click();
  await expect(workstreamTab('link-notes.md')).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await expect(page.getByText('naïve café — 日本語').first()).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await expect(workstreamTab('link-blob.bin')).toHaveCount(0);
});

test('a binary file clicked in the file tree warns instead of opening a text tab', async () => {
  await switchToFilesMode(page);
  const fileTab = (name: string) => page.locator('.file-tabs-container .tab-title', { hasText: name });
  const treeItem = (name: string) => page.locator(PLAYWRIGHT_TEST_SELECTORS.fileTreeItem, { hasText: name });

  await expect(treeItem('tree-blob.bin')).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await treeItem('tree-blob.bin').click();
  const toast = page.locator('.error-toast', { hasText: BINARY_WARNING('tree-blob.bin') });
  await expect(toast).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await expect(toast).toContainText('Cannot Open File');
  await page.waitForTimeout(1000);
  await expect(fileTab('tree-blob.bin')).toHaveCount(0);

  await treeItem('tree-notes.md').click();
  await expect(fileTab('tree-notes.md')).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await expect(page.getByText('résumé — 日本語').first()).toBeVisible({ timeout: VISIBLE_TIMEOUT });
});
