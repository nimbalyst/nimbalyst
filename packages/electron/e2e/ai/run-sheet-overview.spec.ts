// Progress uses the ordinary editor, including autosave and conflict recovery.
import { test, expect, type ElectronApplication, type Page, type Locator } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createTempWorkspace, launchElectronApp, waitForAppReady } from '../helpers';
import { PLAYWRIGHT_TEST_SELECTORS, switchToAgentMode } from '../utils/testHelpers';

// Widget test ids from the run sheet and decision blocks, scoped to the panel.
const SEL = {
  overviewSheet: '.overview-sheet',
  step: '[data-testid="run-sheet-step"]',
  finding: (id: string) => `[data-testid="run-sheet-finding"][data-finding-id="${id}"]`,
  decision: (id: string) => `[data-testid="decision-block"][data-decision-id="${id}"]`,
};

const SESSION_TITLE = 'E7-X run sheet coordinator';

const DECISION_FENCE = [
  '```decision',
  'id: ship-scope',
  'ask: Ship both fixes together?',
  'description: Blocks the deploy; until answered nothing ships.',
  'options: [Ship both, Hold the deploy]',
  '```',
].join('\n');

const SHEET = `---
runSheet:
  allowed: [Commit own files by path]
  ask: [Push]
---
# Effort 99: overview fixture

Exercise every write the Progress pane can make.

## Plan

\`\`\`steps
stages: [built, reviewed, gated, committed]
acceptedAt: gated
items:
  - id: 1
    title: Fixture step
    owner: this
    stage: built
    evidence: Focused checks passed
    steps:
      - { title: First child, done: true }
      - { title: Second child }
\`\`\`

## Review

\`\`\`findings
items:
  - { id: R1, round: 1, step: 1, severity: blocker, state: open, text: First finding text }
  - { id: R2, round: 1, step: 1, severity: minor, state: open, text: Second finding text }
\`\`\`

## Questions and decisions

${DECISION_FENCE}

## After

Trailing prose that no action may move.
`;

let app: ElectronApplication;
let page: Page;
let workspace: string;
let sheetPath: string;
const coordinatorId = randomUUID();

test.setTimeout(90_000);

async function invoke(channel: string, ...args: unknown[]): Promise<any> {
  return page.evaluate(({ channel, args }) => (window as any).electronAPI.invoke(channel, ...args), { channel, args });
}

async function readSheet(): Promise<string> {
  return fs.readFile(sheetPath, 'utf8');
}

test.beforeAll(async () => {
  test.setTimeout(60_000);
  workspace = await createTempWorkspace();
  sheetPath = path.join(workspace, 'nimbalyst-local', 'orchestration', `${coordinatorId}.md`);
  await fs.writeFile(path.join(workspace, '.gitignore'), 'nimbalyst-local/\n');
  await fs.mkdir(path.dirname(sheetPath), { recursive: true });
  await fs.writeFile(sheetPath, SHEET, 'utf8');
  app = await launchElectronApp({ workspace, permissionMode: 'allow-all' });
  page = await app.firstWindow();
  await waitForAppReady(page);
});

test.afterAll(async () => {
  await app?.close();
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
});

test('Progress edits the shared document, preserves conflicts and respects pane choices', async () => {
  expect(await invoke('sessions:create', {
    session: { id: coordinatorId, title: SESSION_TITLE, provider: 'claude-code' }, workspaceId: workspace,
  })).toMatchObject({ success: true });
  const tagEdit = (before: string) => page.evaluate(async ({ root, file, session, id, before }) => {
    const history = (window as any).electronAPI.history;
    await history.createTag(root, file, id, before, session, id);
  }, { root: workspace, file: sheetPath, session: coordinatorId, id: randomUUID(), before });
  const pending = () => page.evaluate(async file =>
    (await (window as any).electronAPI.history.getPendingTags(file)).length, sheetPath);
  // The first edit was made while the document was closed.
  await tagEdit(SHEET.replace('Fixture step', 'Before opening'));
  expect(await pending()).toBeGreaterThan(0);
  await page.reload();
  await waitForAppReady(page);
  await switchToAgentMode(page);
  await page.locator(PLAYWRIGHT_TEST_SELECTORS.sessionListItem).filter({ hasText: SESSION_TITLE }).click();

  const modes = page.getByRole('tablist', { name: 'Right pane modes' });
  const progress = modes.getByRole('tab', { name: 'Progress' });
  const changes = modes.getByRole('tab', { name: 'Changes' });
  await expect(progress).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });

  // 1. The panel shows the sheet: steps, findings and the open question.
  const overview = page.locator(PLAYWRIGHT_TEST_SELECTORS.agentMode).locator(SEL.overviewSheet);
  await expect(overview.locator(SEL.step).filter({ hasText: 'Fixture step' })).toBeVisible({ timeout: 15_000 });
  await expect(overview.locator(SEL.finding('R1'))).toBeVisible();
  await expect(overview.locator(SEL.finding('R2'))).toBeVisible();
  const decision: Locator = overview.locator(SEL.decision('ship-scope'));
  await expect(decision.getByTestId('decision-answer')).toBeVisible();

  const status = overview.getByTestId('run-sheet-save-status');
  const editor = overview.locator('[contenteditable="true"]').first();
  await expect(editor).toBeVisible();
  await expect(overview.getByTestId('run-sheet-progress')).toContainText('0 of 1 complete');
  await expect(overview.getByTestId('run-sheet-progress')).toContainText('1 open question');

  await expect.poll(pending).toBe(0);
  await expect(overview.locator('.unified-diff-header')).toHaveCount(0);
  await expect(editor).not.toContainText('Before opening');
  const step = overview.locator(SEL.step);
  const proof = step.getByText('Focused checks passed');
  await expect(proof).toBeHidden();
  await step.getByText('Fixture step').click();
  await expect(proof).toBeVisible();
  await step.getByText('Fixture step').click();
  await expect(proof).toBeHidden();

  // A tagged edit while open should also arrive as ordinary document text.
  await tagEdit(SHEET);
  const updated = SHEET.replace('Trailing prose', 'Live agent edit. Trailing prose');
  await fs.writeFile(sheetPath, updated);
  await expect(editor).toContainText('Live agent edit.');
  await expect.poll(pending).toBe(0);
  await expect(overview.locator('.unified-diff-header')).toHaveCount(0);
  expect(await readSheet()).toBe(updated);

  const prose = editor.getByText('Exercise every write', { exact: false });
  await prose.dblclick({ position: { x: 93, y: 9 } });
  await expect(overview.locator('.floating-text-format-popup')).toBeVisible();
  await expect(page.locator('.selection-chip').filter({ hasText: 'Selection' }).first()).toBeVisible();
  expect(await page.evaluate(() => (window as any).__textSelectionFilePath)).toBe(sheetPath);
  await prose.click();
  const menuCommand = (command: string) => app.evaluate(({ BrowserWindow }, name) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send(name);
  }, command);
  await menuCommand('menu:find');
  await expect(overview.getByTestId('search-input')).toBeFocused();
  await page.keyboard.press('Escape');

  await decision.getByTestId('decision-option-row').filter({ hasText: 'Ship both' }).click();
  await decision.getByTestId('decision-answer').click();
  await expect(overview.getByTestId('decision-sealed')).toContainText('Ship both');
  await expect.poll(readSheet, { timeout: 10000 }).toContain('resolvedAt');
  await expect(status).toHaveText('Saved');
  await expect(overview.getByTestId('run-sheet-progress')).not.toContainText('open question');

  await overview.getByRole('checkbox', { name: 'Second child' }).click();
  const finding = overview.locator(SEL.finding('R1'));
  await finding.getByTestId('run-sheet-finding-close').click();
  await finding.getByTestId('run-sheet-finding-reason').fill('Not needed for this effort');
  await finding.getByTestId('run-sheet-finding-confirm').click();
  await expect.poll(readSheet, { timeout: 10000 }).toContain('Not needed for this effort');
  await overview.getByTestId('decision-reopen').click();
  await expect.poll(readSheet, { timeout: 10000 }).not.toContain('resolvedAt');
  await expect(overview.getByTestId('run-sheet-progress')).toContainText('1 open question');

  await editor.getByText('Trailing prose', { exact: false }).click();
  await page.keyboard.insertText('Local draft');
  await expect(status).toHaveText('Unsaved');
  const saved = await readSheet();
  expect(saved).toContain('Trailing prose');
  expect(saved).toMatch(/Second child.*done: true/);
  const incoming = saved.replace('Fixture step', 'Updated by coordinator').replace('Trailing prose', 'New prose');
  await tagEdit(saved);
  await fs.writeFile(sheetPath, incoming);
  const banner = overview.getByTestId('autosave-conflict-banner');
  await expect(banner).toBeVisible({ timeout: 10000 });
  await expect(editor).toContainText('Local draft');
  await expect.poll(pending).toBe(0);
  await expect(overview.locator('.unified-diff-header')).toHaveCount(0);
  expect(await readSheet()).toBe(incoming);
  await overview.getByTestId('autosave-conflict-banner-reload').click();
  await expect(editor).toContainText('New prose');
  await expect(overview.locator(SEL.step).filter({ hasText: 'Updated by coordinator' })).toBeVisible();
  await expect(banner).toBeHidden();
  await fs.unlink(sheetPath);
  await expect(changes).toHaveAttribute('aria-selected', 'true');
  await expect(progress).toHaveCount(0);
  // An old ledger at the right path is still not a run sheet.
  await fs.writeFile(sheetPath, '# Notes from an earlier effort');
  await expect(changes).toHaveAttribute('aria-selected', 'true');
  // If the coordinator converts a ledger while Files has it open, Reload
  // must copy even the text entered after the conflict notice appeared.
  await page.evaluate(({ sheetPath, coordinatorId }) => {
    window.dispatchEvent(new CustomEvent('nimbalyst:workstream-open-browser', {
      cancelable: true, detail: { workstreamId: coordinatorId, filePath: sheetPath, foreground: true },
    }));
  }, { sheetPath, coordinatorId });
  const files = page.locator('.agent-workstream-editor-area .tab-editor [contenteditable="true"]:visible').first();
  await files.getByText('Notes from an earlier effort').click();
  await page.keyboard.insertText('Draft');
  await fs.writeFile(sheetPath, saved);
  const reload = page.getByTestId('autosave-conflict-banner-reload');
  await expect(reload).toBeVisible();
  await files.click();
  await page.keyboard.insertText('BeforeReload');
  await reload.click();
  await expect(files).toContainText('Trailing prose');
  const history = await page.evaluate(async (path) => {
    const api = (window as any).electronAPI.history;
    const entries = await api.listSnapshots(path);
    return Promise.all(entries.map(async (entry: any) => api.loadSnapshot(path, entry.timestamp ?? entry.id)));
  }, sheetPath);
  expect(JSON.stringify(history)).toContain('BeforeReload');
  const more = page.getByTestId('agent-right-panel-more');
  const menu = page.getByTestId('agent-right-panel-more-menu');
  const pick = async (name: string) => {
    const tab = modes.getByRole('tab', { name });
    if (await tab.isVisible()) await tab.click();
    else {
      await more.click();
      await menu.getByRole('menuitem', { name }).click();
    }
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  };
  await expect(progress.or(more).first()).toBeVisible();
  if (await more.isVisible()) {
    await more.click();
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
  }
  await expect(changes).toHaveAttribute('aria-selected', 'true');
  await pick('Review');
  await pick('Progress');
  await expect(overview.locator(SEL.step).filter({ hasText: 'Fixture step' })).toBeVisible();

  // Both surfaces are mounted. A native Save reaches just the focused editor.
  await expect(files).toBeVisible();
  await page.evaluate(() => {
    document.addEventListener('nimbalyst-save', event => {
      const surface = (event.target as Element).closest('.overview-sheet') ? 'progress' : 'files';
      document.body.dataset.saves = (document.body.dataset.saves ?? '') + surface;
    }, true);
  });
  await editor.getByText('Trailing prose', { exact: false }).click();
  await page.keyboard.insertText('Recreated');
  await menuCommand('file-save');
  await expect(page.locator('body')).toHaveAttribute('data-saves', 'progress');
  await expect.poll(readSheet).toContain('Recreated');
  await expect(files).toContainText('Recreated');
  await files.getByText('Exercise every write', { exact: false }).click();
  await menuCommand('file-save');
  await expect(page.locator('body')).toHaveAttribute('data-saves', 'progressfiles');
  expect(await invoke('ai:listPendingPrompts', coordinatorId)).toEqual([]);
});
