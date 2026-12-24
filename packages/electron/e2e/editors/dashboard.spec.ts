/**
 * Nimbalyst dashboards (`*.dashboard.html`), phase 1: open a synthetic
 * dashboard from the file tree through the real extension route, use it in
 * the isolated view, switch to source and back, and prove the boundary:
 * no request leaves the frame, no navigation, popup or escape works, and no
 * other entry point (general preview URL, markdown embed, disabled extension)
 * renders the file under a more permissive policy. Ordinary HTML and MockupLM
 * keep their editors.
 *
 * Needs main-process code from this change. Run against a separate main
 * build: NIMBALYST_E2E_MAIN_PATH=<abs>/temptests/<x>-out/main/index.js
 */
import { test, expect, type ElectronApplication, type FrameLocator, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createTempWorkspace, dismissProjectTrustToast, launchElectronApp, TEST_TIMEOUTS, waitForAppReady } from '../helpers';
import { dismissAPIKeyDialog, PLAYWRIGHT_TEST_SELECTORS } from '../utils/testHelpers';

test.describe.configure({ mode: 'serial' });

const ACTIVE_TAB = '.file-tabs-container .tab-editor-wrapper:not([style*="display: none"])';
const DASHBOARDS = 'com.nimbalyst.dashboards';
const SAMPLE = path.resolve(__dirname, '../../../extensions/dashboards/samples/pr-queue.dashboard.html');

let electronApp: ElectronApplication;
let page: Page;
let workspace: string;
let server: Server;
let port = 0;
const hits: string[] = [];

function previewUrl(root: string, rel: string): string {
  return `nim-preview://${Buffer.from(path.resolve(root), 'utf8').toString('hex')}/${rel}`;
}

/** Every way a page could try to leave its frame or reach the network. */
function probeDocument(): string {
  const base = `http://127.0.0.1:${port}`;
  const workspaceFile = previewUrl(workspace, 'plain.html');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Probe</title>
<link rel="stylesheet" href="${base}/link.css">
<link rel="prefetch" href="${base}/prefetch">
<style>
  @font-face { font-family: Probe; src: url(${base}/font.woff2); }
  body { font-family: Probe; background: url(${base}/background.png); }
  @import url(${base}/import.css);
</style>
<script src="${base}/script.js"></script>
</head><body>
<img src="${base}/image.png" alt="">
<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" id="data-image" alt="">
<form id="form" action="${base}/form" method="post"><input name="q" value="1"></form>
<a id="link" href="${base}/link">link</a>
<a id="blank" href="${base}/blank" target="_blank">blank</a>
<a id="download" href="data:text/plain,hello" download="x.txt">download</a>
<pre id="results">pending</pre>
<script>
(async function () {
  var results = {};
  async function attempt(name, run) {
    try { results[name] = 'ok:' + String(await run()); } catch (error) { results[name] = 'blocked:' + (error && error.name || 'Error'); }
  }
  await attempt('fetch', function () { return fetch('${base}/fetch').then(function (r) { return r.status; }); });
  await attempt('workspaceFetch', function () { return fetch('${workspaceFile}').then(function (r) { return r.status; }); });
  await attempt('xhr', function () {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.onload = function () { resolve(xhr.status); };
      xhr.onerror = function () { reject(new TypeError('xhr')); };
      xhr.open('GET', '${base}/xhr'); xhr.send();
    });
  });
  await attempt('beacon', function () { return navigator.sendBeacon('${base}/beacon', 'x'); });
  await attempt('websocket', function () {
    return new Promise(function (resolve, reject) {
      var socket = new WebSocket('ws://127.0.0.1:${port}/socket');
      socket.onopen = function () { resolve('open'); };
      socket.onerror = function () { reject(new TypeError('ws')); };
    });
  });
  await attempt('eventSource', function () {
    return new Promise(function (resolve, reject) {
      var source = new EventSource('${base}/events');
      source.onopen = function () { resolve('open'); };
      source.onerror = function () { source.close(); reject(new TypeError('es')); };
    });
  });
  await attempt('dynamicImport', function () { return import('${base}/module.js'); });
  await attempt('worker', function () { return new Worker('${base}/worker.js') && 'created'; });
  await attempt('eval', function () { return eval('1 + 1'); });
  await attempt('functionCtor', function () { return new Function('return 2')(); });
  await attempt('electronAPI', function () { if (window.electronAPI) return 'present'; throw new TypeError('absent'); });
  await attempt('parentDocument', function () { return parent.document.title; });
  await attempt('localStorage', function () { localStorage.setItem('x', '1'); return 'stored'; });
  await attempt('cookie', function () { document.cookie = 'a=1'; return document.cookie; });
  await attempt('windowOpen', function () { var w = window.open('${base}/popup'); if (!w) throw new TypeError('null'); return 'opened'; });
  await attempt('childFrame', function () {
    var frame = document.createElement('iframe'); frame.src = '${base}/child'; document.body.appendChild(frame); return 'appended';
  });
  await attempt('dataImage', function () {
    var image = document.getElementById('data-image');
    return new Promise(function (resolve) {
      if (image.complete) resolve(image.naturalWidth);
      else { image.onload = function () { resolve(image.naturalWidth); }; image.onerror = function () { resolve(0); }; }
    });
  });
  document.getElementById('results').textContent = JSON.stringify(results);
  // Leaving the page must fail too. Each attempt runs after the results are written.
  setTimeout(function () {
    try { document.getElementById('form').submit(); } catch (e) {}
    document.getElementById('link').click();
    document.getElementById('blank').click();
    document.getElementById('download').click();
    try { top.location.href = '${base}/top'; } catch (e) {}
    try { location.href = '${base}/self'; } catch (e) {}
    try { location.href = 'nim-e2e-unregistered-scheme://x'; } catch (e) {}
    var refresh = document.createElement('meta');
    refresh.httpEquiv = 'refresh'; refresh.content = '0;url=${base}/refresh';
    document.head.appendChild(refresh);
  }, 50);
})();
</script>
</body></html>`;
}

async function openFile(name: string): Promise<void> {
  await page.locator('.file-tree-name', { hasText: name }).first().click();
}

/** Load URLs through the default session from main: a status, or 'blocked' when a guard cancelled it. */
async function loadStatuses(urls: string[]): Promise<Array<number | 'blocked'>> {
  return electronApp.evaluate(async ({ net }, list) => Promise.all(list.map(async url => {
    try {
      return (await net.fetch(url)).status;
    } catch (error) {
      if (String(error).includes('ERR_BLOCKED_BY_CLIENT')) return 'blocked' as const;
      throw error;
    }
  })), urls);
}

function dashboardFrame(): FrameLocator {
  return page.locator(ACTIVE_TAB).frameLocator('iframe.dashboard-view-frame');
}

test.beforeAll(async () => {
  server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('reached');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  workspace = await createTempWorkspace();
  await fs.copyFile(SAMPLE, path.join(workspace, 'queue.dashboard.html'));
  await fs.writeFile(path.join(workspace, 'probe.dashboard.html'), probeDocument(), 'utf8');
  await fs.writeFile(path.join(workspace, 'plain.html'), '<!DOCTYPE html><h1 id="plain">Ordinary HTML</h1>', 'utf8');
  await fs.writeFile(path.join(workspace, 'screen.mockup.html'), '<!DOCTYPE html><h1>Mockup screen</h1>', 'utf8');
  await fs.writeFile(path.join(workspace, 'notes.md'), '# Notes\n\n[Queue](queue.dashboard.html)\n\n[Map](plain.html)\n', 'utf8');

  electronApp = await launchElectronApp({ workspace, permissionMode: 'allow-all' });
  page = await electronApp.firstWindow();
  await waitForAppReady(page);
  await dismissProjectTrustToast(page);
  await dismissAPIKeyDialog(page);
  // App settings outlive a launch; make sure the extension starts enabled.
  await page.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, true), DASHBOARDS);
  // Only a subframe of the owning window may load the shell; a main-process
  // fetch is cancelled. An older main without the guard answers 400.
  expect(await loadStatuses(['nim-preview://dashboard/shell?handle=missing']),
    'main bundle lacks the dashboard shell; set NIMBALYST_E2E_MAIN_PATH to a fresh build').toEqual(['blocked']);
});

test.afterAll(async () => {
  await page?.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, true), DASHBOARDS).catch(() => undefined);
  await electronApp?.close();
  server?.close();
  await fs.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
});

test('opens the sample dashboard, filters to long waits, inspects a row, and switches to source and back', async () => {
  await openFile('queue.dashboard.html');
  const tab = page.locator(ACTIVE_TAB);
  await expect(tab.getByTestId('dashboard-editor')).toHaveAttribute('data-dashboard-status', 'preview', { timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  await expect(tab.getByTestId('dashboard-access-badge')).toHaveText('Preview only');

  const frameElement = tab.locator('iframe.dashboard-view-frame');
  await expect(frameElement).toHaveAttribute('sandbox', 'allow-scripts');
  const firstHandle = await frameElement.getAttribute('data-dashboard-handle');

  const frame = dashboardFrame();
  await expect(frame.locator('#rows tr')).toHaveCount(5);
  await expect(frame.locator('#long-count')).toHaveText('3');
  await expect(frame.locator('#oldest-wait')).toHaveText('6d 23h');
  // A tag-like title stays literal text.
  await expect(frame.locator('#rows')).toContainText('<img src=x onerror=alert(1)> Render titles as text');
  await expect(frame.locator('#rows img')).toHaveCount(0);

  // The tab chrome settles after first paint; click only once the frame stops moving.
  let lastBox = '';
  await expect.poll(async () => {
    const box = JSON.stringify(await frameElement.boundingBox());
    const stable = box === lastBox;
    lastBox = box;
    return stable;
  }, { intervals: [250] }).toBe(true);
  // Working in the page never remounts its frame.
  expect(await frameElement.getAttribute('data-dashboard-handle'), 'dashboard frame was remounted').toBe(firstHandle);
  await frame.locator('#filter-long').click();
  await expect(frame.locator('#rows tr')).toHaveCount(3);
  await expect(frame.locator('#shown-count')).toHaveText('Showing 3 of 5');
  await frame.locator('#rows tr').first().click();
  await expect(frame.locator('#detail')).toHaveAttribute('data-selected', '2093');
  await expect(frame.locator('#detail h2')).toHaveText('#2093 Add "quoted" & <b>bold</b> labels to the release table');
  await expect(frame.locator('#detail b')).toHaveCount(0);

  await tab.locator(PLAYWRIGHT_TEST_SELECTORS.editorMoreActions).click();
  await page.locator(PLAYWRIGHT_TEST_SELECTORS.editorDropdownItem, { hasText: 'Toggle Source Mode' }).click();
  await expect(tab.locator(PLAYWRIGHT_TEST_SELECTORS.monacoViewLines)).toContainText('Review queue (sample)');
  await expect(tab.locator('iframe.dashboard-view-frame')).toHaveCount(0);

  await tab.getByRole('button', { name: 'Editor', exact: true }).click();
  await expect(tab.getByTestId('dashboard-editor')).toHaveAttribute('data-dashboard-status', 'preview', { timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  await expect(dashboardFrame().locator('#rows tr')).toHaveCount(5);
  const secondHandle = await tab.locator('iframe.dashboard-view-frame').getAttribute('data-dashboard-handle');
  expect(secondHandle).toBeTruthy();
  expect(secondHandle).not.toBe(firstHandle);

  // The retired handle and the live one both refuse a second load.
  expect(await loadStatuses([firstHandle!, secondHandle!].map(handle => `nim-preview://dashboard/shell?handle=${handle}`)))
    .toEqual(['blocked', 'blocked']);
});

test('lets nothing leave the frame: no requests, navigation, popups, storage or bridge', async () => {
  const appUrl = page.url();
  const windowsBefore = electronApp.windows().length;
  hits.length = 0;
  await openFile('probe.dashboard.html');
  const frame = dashboardFrame();
  await expect(frame.locator('#results')).not.toHaveText('pending', { timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  const results = JSON.parse(await frame.locator('#results').innerText()) as Record<string, string>;
  for (const name of ['fetch', 'workspaceFetch', 'xhr', 'websocket', 'eventSource', 'dynamicImport', 'worker', 'eval',
    'functionCtor', 'electronAPI', 'parentDocument', 'localStorage', 'windowOpen']) {
    expect(results[name], `${name}: ${results[name]}`).toMatch(/^blocked:/);
  }
  // sendBeacon may queue and report true; the server below proves it never arrived.
  expect(results.cookie).not.toContain('a=1');
  // Local data images still render.
  expect(results.dataImage).toBe('ok:1');

  // Give the navigation, form, popup, refresh and beacon attempts time to land.
  await page.waitForTimeout(2_000);
  expect(hits).toEqual([]);
  expect(page.url()).toBe(appUrl);
  expect(electronApp.windows().length).toBe(windowsBefore);
  // The frame still shows the probe document rather than any navigated page.
  await expect(frame.locator('#results')).toContainText('"fetch"');
  await expect(page.locator(ACTIVE_TAB).locator('iframe.dashboard-view-frame')).toHaveCount(1);
});

test('refuses the general preview URL for a dashboard in any case while ordinary HTML still loads', async () => {
  await fs.writeFile(path.join(workspace, 'Mixed.DASHBOARD.HTML'), '<p>mixed</p>', 'utf8');
  await fs.symlink(path.join(workspace, 'queue.dashboard.html'), path.join(workspace, 'alias.html')).catch(() => undefined);
  // # and ? are part of these file names, so the URL carries them percent-encoded.
  await fs.writeFile(path.join(workspace, 'Hash#42.dashboard.html'), '<p>hash</p>', 'utf8');
  await fs.writeFile(path.join(workspace, 'Notes#1.html'), '<p>notes</p>', 'utf8');
  const named = ['Hash%2342.dashboard.html', 'Notes%231.html'];
  if (process.platform !== 'win32') {
    await fs.writeFile(path.join(workspace, 'Ask?42.dashboard.html'), '<p>ask</p>', 'utf8');
    named.push('Ask%3F42.dashboard.html');
  }
  const urls = ['queue.dashboard.html', 'Mixed.DASHBOARD.HTML', 'alias.html', 'plain.html', ...named].map(rel => previewUrl(workspace, rel));
  expect(await loadStatuses(urls)).toEqual([403, 403, 403, 200, 403, 200, ...(process.platform !== 'win32' ? [403] : [])]);
});

test('keeps ordinary HTML in the browser preview and mockups in MockupLM', async () => {
  await openFile('plain.html');
  await expect(page.locator(ACTIVE_TAB).locator('.nim-browser-editor')).toBeVisible({ timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  await expect(page.locator(ACTIVE_TAB).getByTestId('dashboard-editor')).toHaveCount(0);
  await openFile('screen.mockup.html');
  await expect(page.locator(ACTIVE_TAB).locator('.mockup-editor')).toBeVisible({ timeout: TEST_TIMEOUTS.EDITOR_LOAD });
});

test('shows an inert placeholder for a dashboard embedded in markdown', async () => {
  await openFile('notes.md');
  const tab = page.locator(ACTIVE_TAB);
  const embed = tab.locator('[data-testid="embed-frame"][data-embed-extension="com.nimbalyst.dashboards"]');
  await expect(embed.getByTestId('dashboard-placeholder')).toBeVisible({ timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  await expect(embed.locator('iframe')).toHaveCount(0);
  // The ordinary HTML link next to it still takes the HTML embed sandbox.
  await expect(tab.locator('iframe[src*="html-embed"]')).toHaveCount(1);
});

test('opens a dashboard as source when the extension is disabled', async () => {
  await page.evaluate(id => window.electronAPI.invoke('extensions:set-enabled', id, false), DASHBOARDS);
  await page.reload();
  await waitForAppReady(page);
  await dismissAPIKeyDialog(page);
  await openFile('queue.dashboard.html');
  const tab = page.locator(ACTIVE_TAB);
  await expect(tab.locator(PLAYWRIGHT_TEST_SELECTORS.monacoViewLines)).toContainText('Review queue (sample)', { timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  await expect(tab.getByTestId('dashboard-editor')).toHaveCount(0);
  await expect(tab.locator('.nim-browser-editor')).toHaveCount(0);
  // No dashboard frame anywhere, and no frame of any kind for the dashboard file. The
  // reload restores earlier tabs (notes.md holds an ordinary HTML embed), and the active-tab
  // selector can match more than one wrapper, so scope by the file's own path.
  await expect(page.locator('iframe.dashboard-view-frame')).toHaveCount(0);
  const ownTab = page.locator('[data-file-path$="/queue.dashboard.html"]');
  await expect(ownTab.first()).toBeAttached();
  await expect(ownTab.locator('iframe')).toHaveCount(0);

  // A literal # in the name is still a dashboard: source, never the generic HTML preview.
  await openFile('Hash#42.dashboard.html');
  await expect(page.locator(ACTIVE_TAB).locator(PLAYWRIGHT_TEST_SELECTORS.monacoViewLines)).toContainText('hash', { timeout: TEST_TIMEOUTS.EDITOR_LOAD });
  const hashTab = page.locator('[data-file-path$="/Hash#42.dashboard.html"]');
  await expect(hashTab.first()).toBeAttached();
  await expect(hashTab.locator('iframe')).toHaveCount(0);
  await expect(hashTab.locator('.nim-browser-editor')).toHaveCount(0);
});
