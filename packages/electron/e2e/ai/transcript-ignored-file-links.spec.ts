/**
 * Transcript file links, by folder kind and by transcript view.
 *
 * Agents often write reports into a folder the project keeps out of git, by
 * `.gitignore` or only by `.git/info/exclude`, and link them from the chat. A
 * link to one of those files must open it the same as a link to a tracked
 * file, in an agent session and in a meta-agent session. The meta-agent view
 * used to drop every markdown file link.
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

/** Sessions and transcripts render from the database a moment after seeding. */
const VISIBLE_TIMEOUT = 10_000;

/** Folder kind -> folder path inside the workspace. */
const FOLDERS = {
  'info-exclude': 'local-dev/plans',
  gitignore: 'gi-ignored',
  tracked: 'tracked',
} as const;

type FolderKind = keyof typeof FOLDERS;

/** One link per folder kind and per href form, each to its own file. */
const LINKS: Array<{ kind: FolderKind; form: 'absolute' | 'relative-bare'; name: string }> = [];
for (const kind of Object.keys(FOLDERS) as FolderKind[]) {
  for (const form of ['absolute', 'relative-bare'] as const) {
    LINKS.push({ kind, form, name: `${kind}-${form}`.toUpperCase() });
  }
}

let electronApp: ElectronApplication;
let page: Page;
let workspacePath: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: workspacePath, stdio: 'ignore' });
}

test.beforeAll(async () => {
  workspacePath = await createTempWorkspace();
  git('init', '-q');
  git('config', 'user.email', 'e2e@example.com');
  git('config', 'user.name', 'E2E');
  await fs.writeFile(path.join(workspacePath, '.gitignore'), '/gi-ignored/\n', 'utf8');
  await fs.appendFile(path.join(workspacePath, '.git', 'info', 'exclude'), '/local-dev/\n', 'utf8');
  await writeLinkFiles('');
  git('add', '.gitignore', 'tracked');
  git('commit', '-q', '-m', 'init');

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

async function writeLinkFiles(suffix: string): Promise<void> {
  for (const link of LINKS) {
    const dir = path.join(workspacePath, FOLDERS[link.kind]);
    await fs.mkdir(dir, { recursive: true });
    const name = `${link.name}${suffix}`;
    await fs.writeFile(path.join(dir, `${name}.md`), `# ${name}\n\nBody of ${name}.\n`, 'utf8');
  }
}

function linkMarkdown(suffix: string): string {
  return LINKS.map((link) => {
    const relative = `${FOLDERS[link.kind]}/${link.name}${suffix}.md`;
    return link.form === 'absolute'
      ? `- [${link.name}${suffix}](${path.join(workspacePath, relative)})`
      : `- see \`${relative}\``;
  }).join('\n');
}

/**
 * Click every link in the last assistant message and soft-assert that a tab
 * titled with the file name opens inside `tabScope`. `reenter` runs before each
 * click, for views that leave the transcript when a file opens.
 */
async function clickLinks(suffix: string, tabScope: string, reenter?: () => Promise<void>): Promise<void> {
  for (const link of LINKS) {
    await reenter?.();
    const name = `${link.name}${suffix}`;
    const assistant = page.locator('.rich-transcript-message.assistant').last();
    await expect(assistant).toContainText(name, { timeout: VISIBLE_TIMEOUT });
    await assistant.locator('a', { hasText: name }).click();
    const tab = page.locator(`${tabScope} .tab-title`, { hasText: `${name}.md` });
    await expect.soft(tab, `${link.kind} / ${link.form} link opens a tab`).toBeVisible({ timeout: 5000 });
  }
}

async function seedSession(title: string, suffix: string, agentRole?: 'meta-agent'): Promise<string> {
  let sessionId: string;
  if (agentRole) {
    sessionId = crypto.randomUUID();
    const result = await page.evaluate(async ({ id, workspaceId, title }) => {
      return await (window as any).electronAPI.invoke('test:insert-session', {
        id, workspaceId, title, provider: 'claude-code', model: 'claude-code:opus', agentRole: 'meta-agent',
      });
    }, { id: sessionId, workspaceId: workspacePath, title });
    if (!result?.success) throw new Error(`Failed to create meta-agent session: ${result?.error}`);
  } else {
    sessionId = await createTestSession(page, workspacePath, { title });
  }
  await insertUserPrompt(page, sessionId, 'Where are the reports?');
  await insertAssistantText(page, sessionId, `Reports:\n\n${linkMarkdown(suffix)}\n`);
  return sessionId;
}

async function attachScreenshot(name: string): Promise<void> {
  const shot = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path: shot });
  await test.info().attach(name, { path: shot, contentType: 'image/png' });
}

test('agent session links open a tab for files in info/exclude, .gitignore and tracked folders', async () => {
  const sessionId = await seedSession('Ignored links', '');
  const sessionItem = page.locator(`#session-list-item-${sessionId}`);
  await expect(sessionItem).toBeVisible({ timeout: VISIBLE_TIMEOUT });
  await sessionItem.click();
  await clickLinks('', '.workstream-editor-tabs');
  await attachScreenshot('agent-session-links');
});

// The meta-agent view has no editor of its own: a link opens the file in the
// Files editor, as the transcript's tool cards already did.
test('meta-agent session links open the file in the Files editor', async () => {
  await writeLinkFiles('-META');
  await seedSession('Coordinator links', '-META', 'meta-agent');
  const sessionItem = page.getByText('Coordinator links').first();
  await clickLinks('-META', '.file-tabs-container', async () => {
    await switchToAgentMode(page);
    await expect(sessionItem).toBeVisible({ timeout: VISIBLE_TIMEOUT });
    await sessionItem.click();
  });
  await attachScreenshot('meta-agent-session-links');
});
