/**
 * Markdown links with a relative href in an agent session's transcript.
 *
 * Agents write reports into a folder the project keeps out of git and link
 * them relative to the project (`[REPORT.md](local-dev/plans/REPORT.md)`).
 * Such a link did nothing: it rendered as an external link, and the app's
 * window-open guard denies a same-origin URL. It must open the file the way an
 * absolute link to the same file does.
 */

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  launchElectronApp,
  createTempWorkspace,
  waitForAppReady,
} from '../helpers';
import {
  createTestSession,
  insertUserPrompt,
  insertAssistantText,
  cleanupTestSessions,
} from '../utils/interactivePromptTestHelpers';
import { switchToAgentMode } from '../utils/testHelpers';

test.describe.configure({ mode: 'serial' });

/** Sessions and transcripts render from the database a moment after seeding. */
const VISIBLE_TIMEOUT = 10_000;
/** The folder the agent writes reports into, ignored by `.gitignore`. */
const PLANS = 'local-dev/plans';
const TABS = '.workstream-editor-tabs';

let electronApp: ElectronApplication;
let page: Page;
let workspacePath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: workspacePath, stdio: 'ignore' });
}

async function writePlan(name: string): Promise<void> {
  await fs.writeFile(path.join(workspacePath, PLANS, name), `# ${name}\n\nBody of ${name}.\n`, 'utf8');
}

test.beforeAll(async () => {
  workspacePath = await createTempWorkspace();
  git('init', '-q');
  await fs.writeFile(path.join(workspacePath, '.gitignore'), '/local-dev/\n', 'utf8');
  await fs.mkdir(path.join(workspacePath, PLANS), { recursive: true });
  for (const name of ['REL-PLAN.md', 'DOT-NOTES.md', 'HEADING.md']) {
    await writePlan(name);
  }

  electronApp = await launchElectronApp({
    workspace: workspacePath,
    permissionMode: 'allow-all',
    env: { PLAYWRIGHT_TEST: 'true' },
  });
  page = await electronApp.firstWindow();
  await waitForAppReady(page, 60_000);
  await switchToAgentMode(page);
});

test.afterAll(async () => {
  if (page) {
    await cleanupTestSessions(page, workspacePath).catch(() => undefined);
  }
  await electronApp?.close();
  await fs.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
});

async function openSeededSession(title: string, markdown: string): Promise<void> {
  const sessionId = await createTestSession(page, workspacePath, { title });
  await insertUserPrompt(page, sessionId, 'Where are the reports?');
  await insertAssistantText(page, sessionId, markdown);
  const sessionItem = page.locator(`#session-list-item-${sessionId}`);
  await expect(sessionItem).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await sessionItem.click();
  await expect(page.locator('.rich-transcript-message.assistant').last()).toContainText(
    'Reports',
    { timeout: VISIBLE_TIMEOUT },
  );
}

async function clickLink(text: string): Promise<void> {
  await page
    .locator('.rich-transcript-message.assistant')
    .last()
    .locator('a', { hasText: new RegExp(`^${text}$`) })
    .click();
}

function tab(fileName: string) {
  return page.locator(`${TABS} .tab-title`, { hasText: fileName });
}

async function attachScreenshot(name: string): Promise<void> {
  const shot = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path: shot });
  await test.info().attach(name, { path: shot, contentType: 'image/png' });
}

test('relative file links open a tab like absolute links', async () => {
  const dotNotesAbsolute = path.join(workspacePath, PLANS, 'DOT-NOTES.md');
  await openSeededSession(
    'Relative links',
    [
      'Reports:',
      '',
      `- [REL-PLAN](${PLANS}/REL-PLAN.md)`,
      `- [DOT-NOTES](./${PLANS}/DOT-NOTES.md)`,
      `- [DOT-NOTES-ABSOLUTE](${dotNotesAbsolute})`,
      `- [HEADING](${PLANS}/HEADING.md#body)`,
      '',
    ].join('\n'),
  );

  await clickLink('REL-PLAN');
  await expect.soft(tab('REL-PLAN.md'), 'relative link opens a tab').toBeVisible({ timeout: 5000 });

  await clickLink('DOT-NOTES');
  await expect.soft(tab('DOT-NOTES.md'), './ link opens a tab').toBeVisible({ timeout: 5000 });
  // The same file through its absolute path reuses that tab.
  await clickLink('DOT-NOTES-ABSOLUTE');
  await expect.soft(tab('DOT-NOTES.md'), './ and absolute links share one tab').toHaveCount(1);

  await clickLink('HEADING');
  await expect.soft(tab('HEADING.md'), 'relative link with #heading opens a tab').toBeVisible({ timeout: 5000 });

  // Nothing leaked to a new window.
  expect.soft(electronApp.windows().length, 'no extra window').toBe(1);
  await attachScreenshot('relative-links');
});

// A link to a file that is not there must say so, as an absolute link does,
// not do nothing.
test('a relative link to a missing file reports it like an absolute one', async () => {
  const absoluteMissing = path.join(workspacePath, PLANS, 'MISSING-ABS.md');
  await openSeededSession(
    'Missing links',
    [
      'Reports:',
      '',
      `- [MISSING-ABS](${absoluteMissing})`,
      `- [MISSING-REL](${PLANS}/MISSING-REL.md)`,
      '',
    ].join('\n'),
  );

  // A toast naming the file, or a tab for it: whichever an absolute link gives.
  const notice = (name: string) =>
    page.locator('.error-toast', { hasText: name }).or(tab(name)).first();
  // What the user sees, with the file name taken out so the two links compare.
  const seen = async (name: string) => {
    const toasts = await page.locator('.error-toast', { hasText: name }).allInnerTexts();
    return {
      toasts: toasts.map((text) => text.replaceAll(name, '<file>')),
      tabs: await tab(name).count(),
    };
  };

  await clickLink('MISSING-ABS');
  await expect(notice('MISSING-ABS.md'), 'an absolute link to a missing file shows something').toBeVisible({
    timeout: 5000,
  });
  const absolute = await seen('MISSING-ABS.md');
  console.log(`[relative-links] absolute missing link shows ${JSON.stringify(absolute)}`);

  await clickLink('MISSING-REL');
  await expect(notice('MISSING-REL.md'), 'a relative link to a missing file shows something').toBeVisible({
    timeout: 5000,
  });
  await attachScreenshot('missing-links');
  const relative = await seen('MISSING-REL.md');
  console.log(`[relative-links] relative missing link shows ${JSON.stringify(relative)}`);
  // Same toast, down to the folder it looked in.
  expect(relative).toEqual(absolute);
});
