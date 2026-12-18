/**
 * Nimbalyst dashboards smoke test with the shipped maintainer example: a temporary
 * copy of samples/maintainer.dashboard.html, a synthetic tagged `reviews` report
 * chosen in the host toolbar, the review queue showing that report's rows, every
 * other source unavailable, and lost access (a changed declared source, then the
 * extension turned off) clearing what the page already shows.
 *
 * Needs main-process code from this change. Run against a separate main
 * build: NIMBALYST_E2E_MAIN_PATH=<abs>/temptests/<x>-out/main/index.js
 */
import { test, expect, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createTempWorkspace, dismissProjectTrustToast, launchElectronApp, TEST_TIMEOUTS, waitForAppReady } from '../helpers';
import { dismissAPIKeyDialog } from '../utils/testHelpers';
import { trustWorkspace } from '../utils/permissionTestHelpers';

test.describe.configure({ mode: 'serial' });

const ACTIVE_TAB = '.file-tabs-container .tab-editor-wrapper:not([style*="display: none"])';
const DASHBOARDS = 'com.nimbalyst.dashboards';
const EXAMPLE = path.resolve(__dirname, '../../../extensions/dashboards/samples/maintainer.dashboard.html');
const TARGET = 'github.com/example/demo';
/** Synthetic rows with numbers that never occur in the page's embedded samples. */
const ROWS = [
  { kind: 'pr', number: 7101, title: 'Synthetic queue item one', url: 'https://github.com/example/demo/pull/7101', waitingOn: 'maintainer', waitingHours: 120 },
  { kind: 'pr', number: 7102, title: 'Synthetic queue item two', url: 'https://github.com/example/demo/pull/7102', waitingOn: 'maintainer', waitingHours: 30 },
  // A long wait alone does not identify who should act next.
  { kind: 'pr', number: 7103, title: 'PR with no waitingOn field', waitingHours: 240 },
  { kind: 'issue', number: 7104, title: 'Issue with no waitingOn field', waitingHours: 300 },
];
const OTHER_CARDS = ['activity', 'work', 'versions', 'deps', 'news'];

let electronApp: ElectronApplication;
let page: Page;
let workspace: string;
let reportsDir: string;
let reportPath: string;

function report(target: string) {
  return { sourceTime: '2026-12-18T08:00:00Z', complete: true, rows: [{ kind: 'source', target }, ...ROWS] };
}

async function writeReport(value: unknown): Promise<void> {
  await fs.writeFile(`${reportPath}.tmp`, JSON.stringify(value), 'utf8');
  await fs.rename(`${reportPath}.tmp`, reportPath);
}

function tab() {
  return page.locator(ACTIVE_TAB);
}

async function frame(): Promise<Frame> {
  const handle = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  let found: Frame | undefined;
  await expect.poll(() => {
    found = page.frames().find(item => item.url() === `nim-preview://dashboard/shell?handle=${handle}`);
    return !!found;
  }).toBe(true);
  return found!;
}

const queueIds = (target: Frame) => target.locator('#queue [data-id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-id')));

async function approveReviews(): Promise<void> {
  const chip = tab().locator('[data-testid="dashboard-access-source"][data-alias="reviews"]');
  if (await chip.getAttribute('aria-expanded') !== 'true') await chip.click();
  await tab().getByRole('button', { name: 'Choose report…' }).click();
  const review = tab().getByTestId('dashboard-access-review');
  await expect(review.getByTestId('dashboard-access-review-target')).toHaveAttribute('data-target', TARGET);
  await review.getByRole('button', { name: 'Allow refresh' }).click();
  await expect(chip).toHaveAttribute('data-mode', 'refresh');
}

test.beforeAll(async () => {
  workspace = await createTempWorkspace();
  reportsDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'nimbalyst-maintainer-')));
  reportPath = path.join(reportsDir, 'reviews.json');
  await writeReport(report(TARGET));
  await fs.copyFile(EXAMPLE, path.join(workspace, 'morning.dashboard.html'));
  electronApp = await launchElectronApp({ workspace, permissionMode: 'allow-all' });
  page = await electronApp.firstWindow();
  await waitForAppReady(page);
  await dismissProjectTrustToast(page);
  await dismissAPIKeyDialog(page);
  await page.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, true), DASHBOARDS);
  await trustWorkspace(page, workspace);
  await electronApp.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
  }, reportPath);
});

test.afterAll(async () => {
  await page?.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, true), DASHBOARDS).catch(() => undefined);
  await electronApp?.close();
  await fs.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  await fs.rm(reportsDir, { recursive: true, force: true }).catch(() => undefined);
});

test('the maintainer example shows the approved reviews queue and every other source as unavailable', async () => {
  await page.locator('.file-tree-name', { hasText: 'morning.dashboard.html' }).first().click();
  await expect(tab().locator('iframe.dashboard-view-frame')).toHaveCount(1, { timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  const before = await frame();
  await expect(before.locator('body')).toHaveAttribute('data-mode', 'live');
  expect(await queueIds(before)).toEqual([]);
  for (const alias of ['reviews', 'work', 'adoption', 'releases', 'news']) {
    await expect(tab().locator(`[data-testid="dashboard-access-source"][data-alias="${alias}"]`)).toHaveAttribute('data-mode', 'none');
  }

  await approveReviews();
  const live = await frame();
  await expect.poll(() => queueIds(live)).toEqual(['pr:7101', 'pr:7102']);
  await expect(live.locator('#queue')).toContainText('Synthetic queue item one');
  await expect(live.locator('#sources [data-source="reviews"]')).toHaveAttribute('data-status', 'ok');
  for (const alias of ['work', 'adoption', 'releases', 'news']) {
    await expect(live.locator(`#sources [data-source="${alias}"]`)).toHaveAttribute('data-status', 'unavailable');
  }
  for (const card of OTHER_CARDS) await expect(live.locator(`#${card}`)).toHaveAttribute('data-state', 'unavailable');
  // The source row is the host's; the page never sees it.
  const delivered = await live.evaluate(() => (window as unknown as { nimbalystDashboard: { read(a: string): Promise<unknown> } })
    .nimbalystDashboard.read('reviews')) as { rows: Array<Record<string, unknown>> };
  expect(delivered.rows).toEqual(ROWS);
  expect(delivered.rows.some(row => 'target' in row)).toBe(false);
});

test('a changed declared target destroys the frame that showed the queue and needs review again', async () => {
  const handle = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  await writeReport(report('github.com/someone-else/repo'));
  await tab().getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle')).not.toBe(handle);
  expect(page.frames().some(item => item.url().includes(`handle=${handle}`))).toBe(false);
  await expect(tab().getByTestId('dashboard-access-view-notice')).toContainText('github.com/someone-else/repo');
  const fresh = await frame();
  await expect(fresh.locator('body')).toHaveAttribute('data-mode', 'live');
  expect(await queueIds(fresh)).toEqual([]);
  await expect(fresh.locator('body')).not.toContainText('Synthetic queue item');
  await expect(tab().locator('[data-testid="dashboard-access-source"][data-alias="reviews"]')).toHaveAttribute('data-mode', 'none');
});

test('turning the extension off removes the queue from the screen', async () => {
  await writeReport(report(TARGET));
  await approveReviews();
  await expect.poll(async () => queueIds(await frame())).toEqual(['pr:7101', 'pr:7102']);
  await page.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, false), DASHBOARDS);
  await expect(page.locator('iframe.dashboard-view-frame')).toHaveCount(0);
  await expect(tab().getByTestId('dashboard-access-view-notice')).toContainText('turned off');
  for (const item of page.frames()) expect(await item.content()).not.toContain('Synthetic queue item');
});
