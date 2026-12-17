import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createTempWorkspace, launchElectronApp, waitForAppReady } from '../helpers';
import { getPendingTags } from '../utils/aiToolSimulator';
import { openFileFromTree, PLAYWRIGHT_TEST_SELECTORS } from '../utils/testHelpers';

test('session Keep All saves one draft across windows and leaves divergent drafts pending', async () => {
  test.setTimeout(90_000);
  const workspace = await createTempWorkspace();
  const single = path.join(workspace, 'one-draft.md');
  const divergent = path.join(workspace, 'two-drafts.md');
  const original = '# Review\n\nThe slow fox runs home today.\n\nNotes.';
  const proposed = original.replace('slow', 'fast');
  const sessionId = 'two-window-review';
  let app: ElectronApplication | undefined;
  try {
    for (const file of [single, divergent]) await fs.writeFile(file, original);
    app = await launchElectronApp({ workspace });
    const first = await app.firstWindow();
    await waitForAppReady(first, 30_000);
    const opened = app.waitForEvent('window');
    await first.evaluate(dir => window.electronAPI.invoke(
      'workspace-manager:open-workspace', dir, { forceNewWindow: true },
    ), workspace);
    const second = await opened;
    await waitForAppReady(second, 30_000);

    const tab = (page: Page, file: string) =>
      page.locator(`.file-tabs-container .multi-editor-instance[data-file-path="${file}"]`);
    const editor = (page: Page, file: string) => tab(page, file).locator('.editor [contenteditable="true"]').first();
    const keep = (page: Page, file: string) => tab(page, file).locator(PLAYWRIGHT_TEST_SELECTORS.diffAcceptAllButton);
    async function append(page: Page, file: string, marker: string) {
      await page.bringToFront();
      await editor(page, file).getByText('Notes.', { exact: true }).click();
      await page.keyboard.press('End');
      await page.keyboard.type(marker);
      await expect(editor(page, file)).toContainText(marker);
    }

    for (const file of [single, divergent]) {
      await first.evaluate(({ workspace, file, original, sessionId }) =>
        window.electronAPI.history.createTag(workspace, file, `tag-${file.split('/').pop()}`, original, sessionId, 'synthetic-edit'),
      { workspace, file, original, sessionId });
      await fs.writeFile(file, proposed);
      for (const page of [first, second]) {
        await openFileFromTree(page, file);
        await expect(keep(page, file)).toBeVisible();
      }
      await append(first, file, ' First window.');
    }
    await append(second, divergent, ' Second window.');
    const pending = await getPendingTags(app, divergent);
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe('tag-two-drafts.md');

    const result = await second.evaluate(({ workspace, sessionId }) =>
      window.electronAPI.history.clearPendingForSession(workspace, sessionId), { workspace, sessionId });
    expect(result.clearedFiles).toEqual([single]);
    expect(result.skippedFiles).toEqual([divergent]);
    expect(await getPendingTags(app, single)).toEqual([]);
    expect(await fs.readFile(single, 'utf8')).toContain('Notes. First window.');
    expect(await fs.readFile(divergent, 'utf8')).toBe(proposed);
    expect((await getPendingTags(app, divergent)).map(tag => tag.id)).toEqual([pending[0].id]);
    for (const page of [first, second]) {
      await expect(keep(page, divergent)).toBeVisible();
      await expect(editor(page, divergent)).toContainText(page === first ? 'Notes. First window.' : 'Notes. Second window.');
      await openFileFromTree(page, single);
      await expect(keep(page, single)).toHaveCount(0);
      await expect(editor(page, single)).toContainText('Notes. First window.');
      await expect(editor(page, single)).toContainText('The fast fox runs home today.');
    }
  } finally {
    await app?.close();
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
