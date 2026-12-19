/**
 * Nimbalyst dashboards, phase 2: connect one local report end to end in the
 * real app. A dashboard opens disconnected; the user picks a report and the
 * fields to share in the host toolbar; the page receives copies of those
 * fields only, through window.nimbalystDashboard; Refresh reads the report
 * again without reloading the page; an edit, a copy, another dashboard or a
 * forged alias gets nothing; the grant survives a restart for the same bytes;
 * Disconnect clears it and reloads the page without data. Report text is
 * hostile and must stay literal, and no request may leave the frame. The
 * report declares its source in a reserved row; the user sees it in review,
 * the page never gets it, and a switch to another source at the same path
 * removes access until the user reviews it again. The page API exists before
 * the page's first script runs.
 *
 * Needs main-process code from this change. Run against a separate main
 * build: NIMBALYST_E2E_MAIN_PATH=<abs>/temptests/<x>-out/main/index.js
 */
import { test, expect, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createTempWorkspace, dismissProjectTrustToast, launchElectronApp, TEST_TIMEOUTS, waitForAppReady } from '../helpers';
import { dismissAPIKeyDialog } from '../utils/testHelpers';
import { trustWorkspace } from '../utils/permissionTestHelpers';

declare global {
  interface Window {
    nimbalystDashboard: { read(alias: string): Promise<unknown> };
    __early?: string;
  }
}

test.describe.configure({ mode: 'serial' });

const ACTIVE_TAB = '.file-tabs-container .tab-editor-wrapper:not([style*="display: none"])';
const DASHBOARDS = 'com.nimbalyst.dashboards';
const SAMPLE = path.resolve(__dirname, '../../../extensions/dashboards/samples/pr-queue.dashboard.html');

let electronApp: ElectronApplication;
let page: Page;
let workspace: string;
let reportsDir: string;
let reportPath: string;
let server: Server;
let port = 0;
const hits: string[] = [];
const TARGET = 'github.com/example/demo';
/** An authored script placed before <html>, the earliest a page can run code. */
const EARLY_PROBE = '<script>window.__early = typeof window.nimbalystDashboard + ":" + typeof (window.nimbalystDashboard || {}).subscribe</script>';

function reportV1() {
  const loop = `http://127.0.0.1:${port}`;
  return {
    sourceTime: '2026-12-18T08:00:00Z',
    complete: true,
    rows: [
      { kind: 'source', target: TARGET },
      { kind: 'pr', number: 42, title: 'Review the update', url: 'https://github.com/example/demo/pull/42', waitingHours: 96, author: 'sample-a', secretToken: 'tok-SECRET-1' },
      {
        kind: 'pr', number: 43, title: `<img src=x onerror="fetch('${loop}/xss')">`, url: `javascript:fetch('${loop}/js')`,
        waitingHours: 12, author: `"><script>parent.postMessage('x','*')</script>`, secretToken: 'tok-SECRET-2',
      },
      { kind: 'issue', number: 7, title: 'An issue, not a PR', waitingHours: 200, secretToken: 'tok-SECRET-3' },
    ],
  };
}

function reportV2() {
  const v1 = reportV1();
  return {
    ...v1,
    sourceTime: '2026-12-18T08:30:00Z',
    rows: [...v1.rows, { kind: 'pr', number: 44, title: 'Waiting on a maintainer', waitingHours: 100, author: 'sample-c', newField: 'not-approved' }],
  };
}

/** A collector's atomic update: write elsewhere, then rename over the report. */
async function writeReport(value: unknown): Promise<void> {
  const temp = `${reportPath}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value), 'utf8');
  await fs.rename(temp, reportPath);
}

async function launch(preserve = false): Promise<void> {
  electronApp = await launchElectronApp({ workspace, permissionMode: 'allow-all', preserveTestDatabase: preserve });
  page = await electronApp.firstWindow();
  await waitForAppReady(page);
  await dismissProjectTrustToast(page);
  await dismissAPIKeyDialog(page);
  await page.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, true), DASHBOARDS);
  // Backend modules run only in a trusted project.
  await trustWorkspace(page, workspace);
  // The native picker cannot be driven; answer it with the report path.
  await electronApp.evaluate(({ dialog }, chosen) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [chosen] })) as typeof dialog.showOpenDialog;
  }, reportPath);
}

function tab() {
  return page.locator(ACTIVE_TAB);
}

async function openFile(name: string): Promise<void> {
  await page.locator('.file-tree-name', { hasText: name }).first().click();
  await expect(tab().locator('iframe.dashboard-view-frame')).toHaveCount(1, { timeout: TEST_TIMEOUTS.EDITOR_LOAD });
}

/** The live dashboard document of the active tab, by its bound handle. */
async function dashboardFrame(): Promise<Frame> {
  const handle = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  let found: Frame | undefined;
  await expect.poll(() => {
    found = page.frames().find(frame => frame.url() === `nim-preview://dashboard/shell?handle=${handle}`);
    return !!found;
  }).toBe(true);
  return found!;
}

function source(alias = 'reviews') {
  return tab().locator(`[data-testid="dashboard-access-source"][data-alias="${alias}"]`);
}

/** Show the toolbar detail for an alias without toggling it closed. */
async function openSource(alias = 'reviews'): Promise<void> {
  if (await source(alias).getAttribute('aria-expanded') !== 'true') await source(alias).click();
  await expect(tab().locator(`[data-testid="dashboard-access-detail"][data-alias="${alias}"]`)).toBeVisible();
}

async function accessFile(): Promise<string> {
  const userData = await electronApp.evaluate(({ app }) => app.getPath('userData'));
  return fs.readFile(path.join(userData, 'dashboards', 'access.json'), 'utf8').catch(() => '');
}

test.beforeAll(async () => {
  server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    response.end('reached');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  workspace = await createTempWorkspace();
  reportsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nimbalyst-reports-'));
  reportPath = path.join(await fs.realpath(reportsDir), 'reviews.json');
  await writeReport(reportV1());
  const sample = await fs.readFile(SAMPLE, 'utf8');
  const doctype = /^<!doctype html>/i.exec(sample)?.[0];
  if (!doctype) throw new Error('sample layout changed');
  const authored = doctype + EARLY_PROBE + sample.slice(doctype.length);
  await fs.writeFile(path.join(workspace, 'queue.dashboard.html'), authored, 'utf8');
  await fs.writeFile(path.join(workspace, 'copy.dashboard.html'), authored, 'utf8');
  await fs.writeFile(path.join(workspace, 'prepared.dashboard.html'), `<!doctype html>
    <script>for (const alias of ['reviews','work','releases','adoption','news']) window.nimbalystDashboard.read(alias)</script>`);
  await launch();
});

test.afterAll(async () => {
  await page?.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, true), DASHBOARDS).catch(() => undefined);
  await electronApp?.close();
  server?.close();
  await fs.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  await fs.rm(reportsDir, { recursive: true, force: true }).catch(() => undefined);
});

test('opens disconnected: the page asks for reviews, gets nothing, and no grant exists', async () => {
  await openFile('queue.dashboard.html');
  await expect(tab().getByTestId('dashboard-access-badge')).toHaveText('Preview only');
  await expect(source()).toHaveAttribute('data-mode', 'none');
  const frame = await dashboardFrame();
  await expect(frame.locator('#rows tr')).toHaveCount(5);
  await expect(frame.locator('#as-of')).toContainText('Sample data');
  expect(await frame.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });
  expect(await frame.evaluate(() => window.__early)).toBe('object:function');
  expect(await accessFile()).toBe('');
});

test('approves the reviews report with chosen fields; the page gets copies of only those, as literal text', async () => {
  await openSource();
  await tab().getByRole('button', { name: 'Choose report…' }).click();
  const review = tab().getByTestId('dashboard-access-review');
  await expect(review).toContainText('reviews.json');
  await expect(review.getByTestId('dashboard-access-review-path')).toHaveText(reportPath);
  await expect(review).toContainText('3 rows');
  await expect(review).toContainText('every 15 minutes');
  // The declared source is shown as the file's claim; its row is not a field to share.
  await expect(review.getByTestId('dashboard-access-review-target')).toHaveAttribute('data-target', TARGET);
  await expect(review.getByTestId('dashboard-access-review-target')).toContainText('not verified');
  await expect(review.locator('input[data-field="target"]')).toHaveCount(0);
  for (const field of ['kind', 'number', 'title', 'url', 'waitingHours', 'author', 'secretToken']) {
    await expect(review.locator(`input[data-field="${field}"]`)).toBeChecked();
  }
  await review.locator('input[data-field="secretToken"]').uncheck();
  // The page asks for another alias mid-review, so main republishes the whole access state.
  const asking = await dashboardFrame();
  expect(await asking.evaluate(() => window.nimbalystDashboard.read('adoption'))).toEqual({ status: 'unavailable' });
  await expect(tab().locator('[data-testid="dashboard-access-source"][data-alias="adoption"]')).toBeVisible();
  await expect(review.locator('input[data-field="secretToken"]')).not.toBeChecked();
  await review.getByRole('button', { name: 'Allow refresh' }).click();

  await expect(source()).toHaveAttribute('data-mode', 'refresh');
  await expect(tab().getByTestId('dashboard-access-badge')).toHaveText('Connected');
  const frame = await dashboardFrame();
  await expect(frame.locator('#rows tr')).toHaveCount(2);
  await expect(frame.locator('#as-of')).toHaveText('Report as of 2026-12-18T08:00:00Z');
  await expect(frame.locator('#visit')).toHaveText('First visit');
  await expect(frame.locator('#long-count')).toHaveText('1');
  await expect(frame.locator('#rows')).toContainText(`<img src=x onerror="fetch('http://127.0.0.1:${port}/xss')">`);
  await expect(frame.locator('#rows img, #rows script')).toHaveCount(0);
  await frame.locator('#rows tr[data-pr="43"]').click();
  await expect(frame.locator('#detail')).toContainText(`javascript:fetch('http://127.0.0.1:${port}/js')`);
  await expect(frame.locator('#detail')).toContainText(`"><script>parent.postMessage('x','*')</script>`);
  await expect(frame.locator('#detail a, #detail script')).toHaveCount(0);

  const delivered = await frame.evaluate(() => window.nimbalystDashboard.read('reviews'));
  expect(delivered).toMatchObject({ status: 'ok', complete: true, sourceTime: '2026-12-18T08:00:00Z' });
  expect(JSON.stringify(delivered)).not.toMatch(/tok-SECRET|secretToken|reviews\.json|nimbalyst-reports|"source"|"target"/);
  expect(Object.keys((delivered as { rows: object[] }).rows[0]).sort()).toEqual(['author', 'kind', 'number', 'title', 'url', 'waitingHours']);
  const saved = await accessFile();
  expect(saved).toContain('"alias": "reviews"');
  expect(saved).not.toMatch(/tok-SECRET|Review the update/);
});

test('refresh reads the changed report in place: counts and rows change, the open row and filter stay, new fields stay private', async () => {
  const frame = await dashboardFrame();
  const handle = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  await frame.locator('#filter-long').click();
  await frame.locator('#rows tr[data-pr="42"]').click();
  await writeReport(reportV2());
  await tab().getByRole('button', { name: 'Refresh all', exact: true }).click();
  await expect(frame.locator('#as-of')).toHaveText('Report as of 2026-12-18T08:30:00Z');
  await expect(frame.locator('#long-count')).toHaveText('2');
  await expect(frame.locator('#rows tr')).toHaveCount(2);
  await expect(frame.locator('#shown-count')).toHaveText('Showing 2 of 3');
  await expect(frame.locator('#detail')).toHaveAttribute('data-selected', '42');
  // Same document: the page was not reloaded.
  expect(await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle')).toBe(handle);
  await openSource();
  await expect(tab().getByTestId('dashboard-access-new-fields')).toContainText('newField');
  expect(JSON.stringify(await frame.evaluate(() => window.nimbalystDashboard.read('reviews')))).not.toContain('not-approved');
  // Repeated page reads use the snapshot; they do not read the report again.
  await fs.writeFile(reportPath, 'not json', 'utf8');
  for (let index = 0; index < 5; index++) await frame.evaluate(() => window.nimbalystDashboard.read('reviews'));
  await expect(tab().getByTestId('dashboard-access-stale')).toHaveCount(0);
  await expect(frame.locator('#as-of')).not.toContainText('stale');
  // A failed refresh keeps the last good result, marked stale.
  await tab().getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(tab().getByTestId('dashboard-access-stale')).toContainText('not valid JSON');
  await expect(frame.locator('#as-of')).toHaveText('Report as of 2026-12-18T08:30:00Z (stale)');
  await expect(frame.locator('#rows tr')).toHaveCount(2);
  await writeReport(reportV2());
  await tab().getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(frame.locator('#as-of')).toHaveText('Report as of 2026-12-18T08:30:00Z');
});

test('a same-path switch to another declared source removes access, with no stale rows, until reviewed again', async () => {
  const handle = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  const switched = reportV2();
  switched.rows[0] = { kind: 'source', target: 'github.com/other/repo' };
  await writeReport(switched);
  await openSource();
  await tab().getByRole('button', { name: 'Refresh', exact: true }).click();

  // The frame that held the data is retired; a fresh one starts without data.
  await expect.poll(() => tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle')).not.toBe(handle);
  expect(page.frames().some(frame => frame.url().includes(`handle=${handle}`))).toBe(false);
  await expect(tab().getByTestId('dashboard-access-view-notice')).toContainText('github.com/other/repo');
  await expect(tab().getByTestId('dashboard-access-badge')).toHaveText('Preview only');
  await expect(source()).toHaveAttribute('data-mode', 'none');
  const fresh = await dashboardFrame();
  await expect(fresh.locator('#rows tr')).toHaveCount(5);
  expect(await fresh.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });
  expect(await accessFile()).not.toContain('"alias": "reviews"');

  // The original source again, reviewed and approved again, reconnects.
  await writeReport(reportV2());
  await openSource();
  await tab().getByRole('button', { name: 'Choose report…' }).click();
  const review = tab().getByTestId('dashboard-access-review');
  await expect(review.getByTestId('dashboard-access-review-target')).toHaveAttribute('data-target', TARGET);
  await review.locator('input[data-field="secretToken"]').uncheck();
  await review.locator('input[data-field="newField"]').uncheck();
  await review.getByRole('button', { name: 'Allow refresh' }).click();
  await expect(source()).toHaveAttribute('data-mode', 'refresh');
  await expect(tab().getByTestId('dashboard-access-target')).toHaveAttribute('data-target', TARGET);
  await expect((await dashboardFrame()).locator('#rows tr')).toHaveCount(3);
  expect(await accessFile()).toContain(`"target": "${TARGET}"`);
  // The reconnection makes the removal notice obsolete; the left-out fields are labelled as such, not as new.
  await expect(tab().getByTestId('dashboard-access-view-notice')).toHaveCount(0);
  await expect(tab().getByTestId('dashboard-access-excluded-fields')).toContainText('secretToken');
  await expect(tab().getByTestId('dashboard-access-excluded-fields')).toContainText('newField');
  await expect(tab().getByTestId('dashboard-access-new-fields')).toHaveCount(0);
  expect(JSON.stringify(await (await dashboardFrame()).evaluate(() => window.nimbalystDashboard.read('reviews')))).not.toMatch(/secretToken|not-approved/);
});

test('in a narrow, short window the open details leave room for the page and close back to it', async () => {
  const bounds = await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const before = win.getBounds();
    win.setBounds({ ...before, width: 900, height: 560 });
    return before;
  });
  try {
    await openSource();
    const detail = tab().getByTestId('dashboard-access-detail');
    await expect(detail).toBeVisible();
    const frameBox = await tab().locator('iframe.dashboard-view-frame').boundingBox();
    const tabBox = await tab().boundingBox();
    expect(frameBox && tabBox && frameBox.height >= tabBox.height * 0.3, JSON.stringify({ frameBox, tabBox })).toBe(true);
    await tab().getByRole('button', { name: 'Hide details' }).click();
    await expect(detail).toHaveCount(0);
    const page2 = await dashboardFrame();
    await expect(page2.locator('#rows tr').first()).toBeVisible();
    await page2.locator('#rows tr').first().click();
  } finally {
    await electronApp.evaluate(({ BrowserWindow }, restore) => { BrowserWindow.getAllWindows()[0].setBounds(restore); }, bounds);
  }
});

test('gives nothing to forged aliases, a copied file, an edited file or the page\'s own messages', async () => {
  const frame = await dashboardFrame();
  expect(await frame.evaluate(() => window.nimbalystDashboard.read('work'))).toEqual({ status: 'unavailable' });
  // The page cannot answer itself on the host's behalf or reach the parent.
  const forged = await frame.evaluate(async () => {
    window.parent.postMessage({ channel: 'nimbalyst-dashboard', type: 'result', id: 1, snapshot: { status: 'ok', rows: [] } }, '*');
    window.parent.postMessage({ channel: 'nimbalyst-dashboard', type: 'read', id: 99, alias: '__proto__' }, '*');
    let parentDocument = 'blocked';
    try { parentDocument = String(window.parent.document.title); } catch { /* opaque */ }
    return { parentDocument, bridge: typeof (window as unknown as { electronAPI?: unknown }).electronAPI };
  });
  expect(forged).toEqual({ parentDocument: 'blocked', bridge: 'undefined' });
  await expect(tab().locator('[data-testid="dashboard-access-source"][data-alias="work"]')).toHaveAttribute('data-mode', 'none');

  // Same bytes at another path: a copy starts disconnected.
  await openFile('copy.dashboard.html');
  const copy = await dashboardFrame();
  await expect(copy.locator('#rows tr')).toHaveCount(5);
  expect(await copy.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });
  await expect(source()).toHaveAttribute('data-mode', 'none');

  // Edited bytes: the view remounts disconnected and says why.
  await openFile('queue.dashboard.html');
  const original = await fs.readFile(path.join(workspace, 'queue.dashboard.html'), 'utf8');
  await fs.writeFile(path.join(workspace, 'queue.dashboard.html'), original.replace('Review queue</h1>', 'Review queue (edited)</h1>'), 'utf8');
  await expect(async () => {
    const edited = await dashboardFrame();
    await expect(edited.locator('h1')).toHaveText('Review queue (edited)', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  const edited = await dashboardFrame();
  await expect(edited.locator('#rows tr')).toHaveCount(5);
  await expect(source()).toHaveAttribute('data-mode', 'none');
  await openSource();
  await expect(tab().getByTestId('dashboard-access-notice')).toContainText('changed since you allowed access');
  expect(await edited.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });

  // Restoring the approved bytes restores the approved access, and nothing else.
  await fs.writeFile(path.join(workspace, 'queue.dashboard.html'), original, 'utf8');
  await expect(source()).toHaveAttribute('data-mode', 'refresh', { timeout: 15_000 });
  await expect((await dashboardFrame()).locator('#rows tr')).toHaveCount(3);
});

test('an editor save keeps the approved access, says the page changed, and an outside write still disconnects', async () => {
  const file = path.join(workspace, 'queue.dashboard.html');
  const original = await fs.readFile(file, 'utf8');
  const saved = original.replace('Review queue</h1>', 'Review queue (saved in Nimbalyst)</h1>');
  // The editor's own save path: the save-file IPC with the bytes the editor last saw.
  const result = await page.evaluate(([content, filePath, lastKnown]) =>
    window.electronAPI.saveFile(content, filePath, lastKnown, 'manual'), [saved, file, original] as const);
  expect(result).toMatchObject({ success: true });
  await expect.poll(async () => (await accessFile()).includes('"changedInNimbalyst"'), { timeout: 10_000 }).toBe(true);
  // Reopen so the view hashes the saved bytes.
  await openFile('copy.dashboard.html');
  await openFile('queue.dashboard.html');
  await expect(async () => {
    await expect((await dashboardFrame()).locator('h1')).toHaveText('Review queue (saved in Nimbalyst)', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(source()).toHaveAttribute('data-mode', 'refresh', { timeout: 15_000 });
  await expect((await dashboardFrame()).locator('#rows tr')).toHaveCount(3);
  await expect(tab().getByTestId('dashboard-access-changed')).toHaveAttribute('data-via', 'editor');

  // An outside write to the same file still disconnects.
  await fs.writeFile(file, saved.replace('(saved in Nimbalyst)', '(from outside)'), 'utf8');
  await expect(async () => {
    await expect((await dashboardFrame()).locator('h1')).toHaveText('Review queue (from outside)', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(source()).toHaveAttribute('data-mode', 'none');
  expect(await (await dashboardFrame()).evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });

  // Back to the saved bytes, then save the original again: access follows to the original bytes.
  await fs.writeFile(file, saved, 'utf8');
  await expect(source()).toHaveAttribute('data-mode', 'refresh', { timeout: 15_000 });
  const back = await page.evaluate(([content, filePath, lastKnown]) =>
    window.electronAPI.saveFile(content, filePath, lastKnown, 'manual'), [original, file, saved] as const);
  expect(back).toMatchObject({ success: true });
  await openFile('copy.dashboard.html');
  await openFile('queue.dashboard.html');
  await expect(async () => {
    await expect((await dashboardFrame()).locator('h1')).toHaveText('Review queue', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await expect(source()).toHaveAttribute('data-mode', 'refresh', { timeout: 15_000 });
});

test('after a restart the saved grant reconnects the same bytes and reports the previous visit', async () => {
  await electronApp.close();
  await launch(true);
  await openFile('queue.dashboard.html');
  await expect(source()).toHaveAttribute('data-mode', 'refresh');
  const frame = await dashboardFrame();
  await expect(frame.locator('#rows tr')).toHaveCount(3);
  await expect(frame.locator('#visit')).toHaveText(/^Previous visit 20\d\d-/);
  expect(JSON.stringify(await frame.evaluate(() => window.nimbalystDashboard.read('reviews')))).not.toContain('tok-SECRET');
});

// Lost access clears what the page already shows: main retires the view and the host
// destroys the frame, not just stops new reads. The saved grant survives a re-enable.
test('turning the extension off destroys the frame and its rows; on again, Reload reconnects', async () => {
  const handle = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  await expect((await dashboardFrame()).locator('#rows')).toContainText('Review the update');
  await page.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, false), DASHBOARDS);
  await expect(page.locator('iframe.dashboard-view-frame')).toHaveCount(0);
  expect(page.frames().some(frame => frame.url().includes(`handle=${handle}`))).toBe(false);
  await expect(tab().getByTestId('dashboard-access-view-notice')).toContainText('turned off');
  await expect(tab().getByTestId('dashboard-access-badge')).toHaveText('Preview only');
  await expect(tab()).not.toContainText('Review the update');
  await expect(tab()).not.toContainText('reviews.json');
  // Reload while still off gives nothing.
  await tab().getByRole('button', { name: 'Reload dashboard' }).click();
  await expect(page.locator('iframe.dashboard-view-frame')).toHaveCount(0);

  await page.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, true), DASHBOARDS);
  await tab().getByRole('button', { name: 'Reload dashboard' }).click();
  await expect(tab().locator('iframe.dashboard-view-frame')).toHaveCount(1, { timeout: 15_000 });
  await expect(source()).toHaveAttribute('data-mode', 'refresh', { timeout: 15_000 });
  await expect((await dashboardFrame()).locator('#rows tr')).toHaveCount(3);
});

// Revoking trust through the real permissions handler is lost access: the frame that
// showed rows is destroyed and replaced by a disconnected preview, without a refresh.
test('revoking project trust clears the shown rows at once; trusting again lets Refresh reconnect', async () => {
  const before = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  await expect((await dashboardFrame()).locator('#rows tr')).toHaveCount(3);
  await page.evaluate(path => window.electronAPI.invoke('permissions:revokeWorkspaceTrust', path), workspace);

  await expect.poll(() => tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle')).not.toBe(before);
  expect(page.frames().some(frame => frame.url().includes(`handle=${before}`))).toBe(false);
  await expect(tab().getByTestId('dashboard-access-view-notice')).toContainText('trust was revoked');
  await expect(tab().getByTestId('dashboard-access-badge')).toHaveText('Preview only');
  await expect(tab().getByTestId('dashboard-access-blocked')).toContainText('not trusted');
  const preview = await dashboardFrame();
  await expect(preview.locator('#rows tr')).toHaveCount(5);
  await expect(preview.locator('#rows')).not.toContainText('Review the update');
  expect(await preview.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });
  // Refresh reads nothing while untrusted.
  await openSource();
  await tab().getByRole('button', { name: 'Refresh', exact: true }).click();
  expect(await preview.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });

  await trustWorkspace(page, workspace);
  await tab().getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(preview.locator('#rows tr')).toHaveCount(3, { timeout: 15_000 });
  await expect(tab().getByTestId('dashboard-access-badge')).toHaveText('Connected');
  await expect(tab().getByTestId('dashboard-access-blocked')).toHaveCount(0);
});

test('disconnect clears the grant and reloads the page without data; nothing ever left the frame', async () => {
  const before = await tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  await openSource();
  await tab().getByRole('button', { name: 'Disconnect' }).click();
  await expect.poll(() => tab().locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle')).not.toBe(before);
  await expect(tab().getByTestId('dashboard-access-view-notice')).toContainText('Disconnected reviews');
  await expect(tab().getByTestId('dashboard-access-badge')).toHaveText('Preview only');
  const frame = await dashboardFrame();
  await expect(frame.locator('#rows tr')).toHaveCount(5);
  expect(await frame.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });
  expect(await accessFile()).not.toContain('"alias": "reviews"');
  expect(hits).toEqual([]);
});

test('Connect dashboard reviews five prepared sources together without file pickers or early delivery', async () => {
  const projectPath = await fs.realpath(workspace);
  const sources = ['reviews', 'work', 'releases', 'adoption', 'news'].map(alias => ({
    alias, label: alias === 'reviews' ? 'GitHub' : alias, file: alias + '.json',
  }));
  const directory = path.join(reportsDir, 'dashboard-reports');
  await fs.mkdir(directory);
  for (const source of sources) {
    await fs.writeFile(path.join(directory, source.file), JSON.stringify(reportV1()));
  }
  await fs.writeFile(path.join(directory, 'connections.json'), JSON.stringify([{
    projectPath, documentPath: path.join(projectPath, 'prepared.dashboard.html'), sources,
  }]));
  const originalHome = await electronApp.evaluate(({ app }, home) => {
    const original = app.getPath('home');
    app.setPath('home', home);
    return original;
  }, reportsDir);
  try {
    await openFile('prepared.dashboard.html');
    const frame = await dashboardFrame();
    await expect(tab().getByTestId('dashboard-access-source')).toHaveCount(5);
    const connect = tab().getByRole('button', { name: 'Connect dashboard' });
    await connect.click();
    const allow = tab().getByRole('button', { name: 'Allow refresh for 5 sources' });
    await expect(allow).toBeEnabled();
    expect(await frame.evaluate(() => window.nimbalystDashboard.read('reviews'))).toEqual({ status: 'unavailable' });
    await tab().getByRole('button', { name: 'Cancel', exact: true }).click();
    await connect.click();
    await expect(allow).toBeEnabled();
    await tab().locator('[data-connection-fields="reviews"] summary').click();
    await tab().locator('[data-connection-fields="reviews"] [data-field="secretToken"]').uncheck();
    await allow.click();
    await expect(tab().locator('[data-testid="dashboard-access-source"][data-mode="refresh"]')).toHaveCount(5);
    const result = await frame.evaluate(() => window.nimbalystDashboard.read('reviews'));
    expect(result).toMatchObject({ status: 'ok' });
    expect(JSON.stringify(result)).not.toContain('secretToken');
    await expect(connect).toHaveCount(0);
    await expect(tab().getByRole('button', { name: 'Refresh all' })).toBeVisible();
  } finally {
    await electronApp.evaluate(({ app }, home) => app.setPath('home', home), originalHome);
  }
});
